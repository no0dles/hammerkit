import { describe, expect, it, vi } from 'vitest'
import { Principal } from './oauth'
import { approverCovers, decideRun, getGrant, Grant, refuseEntries, RunDecisionInput } from './policy'
import { Account, Entitlement } from './server-config'

const IDP = 'https://idp.corp'
const alice: Principal = { iss: IDP, sub: 'alice', groups: ['eng'], claims: {} }
const STRIPE = 'op:op://payments/stripe-*'
const CARDS = 'op:op://payments/cards-*'

describe('the entries an entitlement gives an account', () => {
  const lists: Entitlement[] = [
    { subject: { iss: IDP, sub: 'alice' }, accounts: { payments: { level: 'use', secrets: [STRIPE] } }, repos: [] },
    { group: { iss: IDP, name: 'eng' }, accounts: { payments: { level: 'request', secrets: [CARDS] } }, repos: [] },
  ]

  it('unites the lists of the entitlements that name an account, and the level is still the one given', () => {
    const grant = getGrant(lists, alice)
    expect(grant.entries).toEqual({ payments: [STRIPE, CARDS] })
    expect(grant.accounts).toEqual({ payments: 'use' })
  })

  it('gives every entry of the account when one of the entitlements names no list', () => {
    const open: Entitlement = { subject: { iss: IDP, sub: 'alice' }, accounts: { payments: 'request' }, repos: [] }
    expect(getGrant([...lists, open], alice).entries).toEqual({ payments: null })
    expect(getGrant([open, ...lists], alice).entries).toEqual({ payments: null })
  })

  it('names no entries for an account no matching entitlement names', () => {
    expect(getGrant(lists, { iss: IDP, sub: 'bob', groups: [], claims: {} }).entries).toEqual({})
  })
})

describe('decideRun and the entries an account reads', () => {
  const catalog: { [name: string]: Account } = {
    payments: { providers: { op: { env: {} } }, secrets: [STRIPE] },
    other: { providers: { op: { env: {} } } },
  }
  const grant = (entries: Grant['entries'] = {}): Grant => ({
    accounts: { payments: 'use', other: 'request' },
    repos: ['github.com/corp/*'],
    builds: 'run',
    sandboxes: [],
    endpoints: [],
    checks: false,
    observe: false,
    priorityClasses: [],
    matched: [0],
    entries,
  })
  const input = (over: Partial<RunDecisionInput>): RunDecisionInput => ({
    grant: grant(),
    accounts: ['payments'],
    catalog,
    source: { type: 'ref', repo: 'github.com/corp/payments', ref: 'main' },
    approvable: () => true,
    readable: () => true,
    entries: { payments: ['op:op://payments/stripe-live'] },
    ...over,
  })

  it('runs an entry that the list of the account and the list of the caller both allow', () => {
    expect(decideRun(input({ grant: grant({ payments: [STRIPE] }) }))).toEqual({ type: 'run' })
  })

  it('refuses an entry outside the list of the account, by its name and the account', () => {
    expect(decideRun(input({ entries: { payments: ['op:op://payments/cards-1'] } }))).toEqual({
      type: 'refuse',
      status: 403,
      error: 'the account payments does not allow op:op://payments/cards-1, its entries are op:op://payments/stripe-*',
    })
  })

  it('refuses an entry outside the list of the caller, and says which entries they have', () => {
    expect(decideRun(input({ grant: grant({ payments: [CARDS] }) }))).toEqual({
      type: 'refuse',
      status: 403,
      error:
        'you may not read op:op://payments/stripe-live as payments, your entries of it are op:op://payments/cards-*',
    })
  })

  it('refuses a ref with an empty level for an account with a list', () => {
    const refused = decideRun(input({ entries: { payments: ['op:op://payments//stripe-1'] } }))
    expect(refused).toEqual({
      type: 'refuse',
      status: 403,
      error: 'op:op://payments//stripe-1 is refused for payments: its ref has an empty, . or .. level or starts with -',
    })
  })

  it('takes any entry of an account with no list, as it always did', () => {
    expect(decideRun(input({ accounts: ['other'], entries: { other: ['op:../anything'] } }))).toEqual({
      type: 'approval',
      accounts: ['other'],
    })
  })

  it('asks the approvers whether they cover the entries of a request, and says nobody can when none does', () => {
    const approvable = vi.fn((account: string, entries: string[]) => entries.every((entry) => entry.startsWith('gsm:')))
    expect(decideRun(input({ accounts: ['other'], entries: { other: ['op:x'] }, approvable }))).toEqual({
      type: 'refuse',
      status: 409,
      error: 'nobody can approve other, no entitlement uses it',
    })
    expect(approvable).toHaveBeenCalledWith('other', ['op:x'])
  })
})

describe('approverCovers', () => {
  const catalog: { [name: string]: Account } = {
    payments: { providers: { op: { env: {} } }, secrets: [STRIPE, CARDS] },
  }
  const LIVE = 'op:op://payments/stripe-live'
  const CARD = 'op:op://payments/cards-1'

  it('covers the entries the list of its approver and the account allow', () => {
    const entitlements: Entitlement[] = [
      { subject: { iss: IDP, sub: 'alice' }, accounts: { payments: { level: 'use', secrets: [STRIPE] } }, repos: [] },
    ]
    expect(approverCovers(entitlements, catalog, 'payments', [LIVE])).toBe(true)
    expect(approverCovers(entitlements, catalog, 'payments', [CARD])).toBe(false)
    expect(approverCovers(entitlements, catalog, 'payments', [])).toBe(true)
  })

  it('counts the union of two entitlements of one person, which cover the entries together and not apart', () => {
    const entitlements: Entitlement[] = [
      { subject: { iss: IDP, sub: 'frank' }, accounts: { payments: { level: 'use', secrets: [STRIPE] } }, repos: [] },
      { group: { iss: IDP, name: 'leads' }, accounts: { payments: { level: 'use', secrets: [CARDS] } }, repos: [] },
    ]
    // each entitlement alone covers one of the two entries only
    expect(approverCovers(entitlements.slice(0, 1), catalog, 'payments', [LIVE, CARD])).toBe(false)
    expect(approverCovers(entitlements.slice(1), catalog, 'payments', [LIVE, CARD])).toBe(false)
    // one person matches both, so their union covers both
    expect(approverCovers(entitlements, catalog, 'payments', [LIVE, CARD])).toBe(true)
  })

  it('does not count two entitlements of two different people as one approver', () => {
    const entitlements: Entitlement[] = [
      { subject: { iss: IDP, sub: 'frank' }, accounts: { payments: { level: 'use', secrets: [STRIPE] } }, repos: [] },
      { subject: { iss: IDP, sub: 'hank' }, accounts: { payments: { level: 'use', secrets: [CARDS] } }, repos: [] },
    ]
    expect(approverCovers(entitlements, catalog, 'payments', [LIVE, CARD])).toBe(false)
  })

  it('does not count an entitlement that only requests the account, nor one that names no list when the account has one', () => {
    const requests: Entitlement[] = [
      { subject: { iss: IDP, sub: 'alice' }, accounts: { payments: 'request' }, repos: [] },
    ]
    expect(approverCovers(requests, catalog, 'payments', [])).toBe(false)
    // the account's own list still applies to an approver whose entitlement names none
    const open: Entitlement[] = [{ subject: { iss: IDP, sub: 'alice' }, accounts: { payments: 'use' }, repos: [] }]
    expect(approverCovers(open, catalog, 'payments', ['op:op://other/x'])).toBe(false)
    expect(approverCovers(open, catalog, 'payments', [LIVE])).toBe(true)
  })
})

describe('refuseEntries', () => {
  const catalog: { [name: string]: Account } = { payments: { providers: { op: { env: {} } }, secrets: [STRIPE] } }
  const grant = (accounts: Grant['accounts'], entries: Grant['entries'] = {}): Grant => ({
    accounts,
    repos: [],
    builds: 'run',
    sandboxes: [],
    endpoints: [],
    priorityClasses: [],
    checks: false,
    observe: false,
    matched: [0],
    entries,
  })

  it('refuses a run whose entries its owner may not read now, and says so for the owner', () => {
    expect(
      refuseEntries(grant({ payments: 'use' }, { payments: [CARDS] }), catalog, ['payments'], {
        payments: ['op:op://payments/stripe-live'],
      })
    ).toBe('you may not read op:op://payments/stripe-live as payments, your entries of it are op:op://payments/cards-*')
  })

  it('refuses a run of an account its owner has no level on any more', () => {
    expect(refuseEntries(grant({}), catalog, ['payments'], { payments: [] })).toBe(
      'you may no longer use the account payments'
    )
  })

  it('refuses nothing that still fits', () => {
    expect(
      refuseEntries(grant({ payments: 'use' }), catalog, ['payments'], { payments: ['op:op://payments/stripe-live'] })
    ).toBeUndefined()
  })
})

describe('approverCovers and the requester', () => {
  const catalog: { [name: string]: Account } = {
    payments: { providers: { op: { env: {} } }, secrets: [STRIPE, CARDS] },
  }
  // gina asks for payments (request, no list) and leads may use them with the cards only
  const entitlements: Entitlement[] = [
    { subject: { iss: IDP, sub: 'gina' }, accounts: { payments: 'request' }, repos: [] },
    { group: { iss: IDP, name: 'leads' }, accounts: { payments: { level: 'use', secrets: [CARDS] } }, repos: [] },
  ]
  const ENTRY = 'op:op://payments/stripe-live'

  it('does not count the requester as an approver of their own request, through a group they are in', () => {
    // gina in leads would cover the stripe entries, but she decides nothing of her own run
    expect(approverCovers(entitlements, catalog, 'payments', [ENTRY], { iss: IDP, sub: 'gina' })).toBe(false)
    // asked by somebody else, gina in leads is an approver who may decide it, as a person of another run
    expect(approverCovers(entitlements, catalog, 'payments', [ENTRY], { iss: IDP, sub: 'ivy' })).toBe(true)
  })
})

describe('approverCovers without any list', () => {
  // an account with no `secrets`, and no entitlement that gives it one: an approver is anybody who uses it
  const plain: { [name: string]: Account } = { ops: { providers: { op: { env: {} } } } }
  const requests: Entitlement[] = [{ subject: { iss: IDP, sub: 'alice' }, accounts: { ops: 'request' }, repos: [] }]

  it('gives the answer of the rule it always had: nobody without a use, and anybody with one', () => {
    expect(approverCovers(requests, plain, 'ops', ['op:anything'])).toBe(false)
    const withUse: Entitlement[] = [
      ...requests,
      { subject: { iss: IDP, sub: 'bob' }, accounts: { ops: { level: 'use' } }, repos: [] },
    ]
    expect(approverCovers(withUse, plain, 'ops', ['op:anything'])).toBe(true)
  })
})

describe('approverCovers above the cap', () => {
  it('names no approver, rather than counting the combinations of more entitlements than the config allows', () => {
    const catalog: { [name: string]: Account } = { payments: { providers: { op: { env: {} } }, secrets: [STRIPE] } }
    // 40 entitlements that name the account with a list: the config refuses them, and the check does not loop
    const many: Entitlement[] = Array.from({ length: 40 }, (_, index) => ({
      subject: { iss: IDP, sub: `person${index}` },
      accounts: { payments: { level: 'use', secrets: [STRIPE] } },
      repos: [],
    }))
    expect(approverCovers(many, catalog, 'payments', ['op:op://payments/stripe-live'])).toBe(false)
  })
})
