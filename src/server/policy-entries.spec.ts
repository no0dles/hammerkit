import { describe, expect, it, vi } from 'vitest'
import { Principal } from './oauth'
import { decideRun, getGrant, Grant, refuseEntries, RunDecisionInput, usesAccountForEntries } from './policy'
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
    expect(refused).toMatchObject({ type: 'refuse', status: 403 })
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

describe('usesAccountForEntries', () => {
  const entitlement: Entitlement = {
    subject: { iss: IDP, sub: 'alice' },
    accounts: { payments: { level: 'use', secrets: [STRIPE] } },
    repos: [],
  }
  const catalog: { [name: string]: Account } = { payments: { providers: { op: { env: {} } }, secrets: [STRIPE] } }

  it('covers the entries its list and the list of the account allow', () => {
    expect(usesAccountForEntries(entitlement, catalog, 'payments', ['op:op://payments/stripe-live'])).toBe(true)
    expect(usesAccountForEntries(entitlement, catalog, 'payments', ['op:op://payments/cards-1'])).toBe(false)
    expect(usesAccountForEntries(entitlement, catalog, 'payments', [])).toBe(true)
  })

  it('does not cover what it only requests, nor an account it does not name', () => {
    const requests: Entitlement = { ...entitlement, accounts: { payments: 'request' } }
    expect(usesAccountForEntries(requests, catalog, 'payments', [])).toBe(false)
    expect(usesAccountForEntries(entitlement, catalog, 'other', [])).toBe(false)
    expect(usesAccountForEntries(entitlement, catalog, 'constructor', [])).toBe(false)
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
