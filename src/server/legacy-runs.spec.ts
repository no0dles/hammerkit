import { refusedByOwner } from './owner-lists'
import { entriesRefusal, canUse, getGrant } from './policy'
import { RunRegistry, Run } from './runs'
import { refuseWake } from './server'
import { REPO } from '../testing/repos'
import { serverConfigSchema } from './server-config'

// A run stored before its entries were: it has its plan, and no `entries`. Its entries are read from the
// plan (see admittedEntries), and checked against its owner's lists, as a run with stored entries is.
const IDP = 'https://idp.corp'
const config = serverConfigSchema.parse({
  issuers: [{ issuer: IDP, audience: 'hammerkit' }],
  secretProviders: { echo: { command: ['echo', '{{ref}}'] } },
  accounts: { payments: { providers: { echo: { env: {} } }, secrets: ['echo:pay-*'] } },
  entitlements: [
    // alice owns the run and may use the account with no list of her own
    { subject: { iss: IDP, sub: 'alice' }, accounts: { payments: 'use' }, repos: ['github.com/corp/*'], builds: 'run' },
    // dana approves, and may read `echo:pay-other` only
    {
      subject: { iss: IDP, sub: 'dana' },
      accounts: { payments: { level: 'use', secrets: ['echo:pay-other'] } },
      repos: ['github.com/corp/*'],
      builds: 'run',
    },
    // gina approves, and may read every entry of the account
    {
      subject: { iss: IDP, sub: 'gina' },
      accounts: { payments: { level: 'use', secrets: ['echo:pay-*'] } },
      repos: ['github.com/corp/*'],
      builds: 'run',
    },
  ],
})

const plan = { deploy: { secrets: [{ from: 'echo:pay-live', account: 'payments' }] } }

// the run as stored before its entries: no `entries`, the plan and the accounts it had
const legacy = (over: Partial<Run> = {}): Run =>
  ({
    id: 'run_legacy',
    state: 'awaiting-approval',
    tasks: ['deploy'],
    accounts: ['payments'],
    plan,
    owner: { iss: IDP, sub: 'alice', groups: [], claims: {} },
    source: { type: 'ref', repo: REPO, ref: 'main', commit: 'a'.repeat(40) },
    ...over,
  }) as unknown as Run

describe('a run stored without its entries', () => {
  it('is refused by its owner when the entries of its plan are not theirs to read now', () => {
    // dana owns nothing here: the run is alice's, with dana in no list of hers
    expect(
      refusedByOwner(config, legacy({ owner: { iss: IDP, sub: 'dana', groups: [], claims: {} } } as Partial<Run>))
    ).toBe(
      'its owner dana may no longer run it: they may not read echo:pay-live as payments, your entries of it are echo:pay-other'
    )
  })

  it('is not refused by an owner whose list covers the entries of its plan', () => {
    expect(refusedByOwner(config, legacy())).toBeUndefined()
  })

  it('does not wake for an owner whose list no longer covers its plan, and wakes for one whose list covers it', () => {
    const dana = legacy({ owner: { iss: IDP, sub: 'dana', groups: [], claims: {} } } as Partial<Run>)
    expect(refuseWake(config, { readable: () => true }, dana)).toBe(
      'its owner dana may no longer run it: they may not read echo:pay-live as payments, your entries of it are echo:pay-other'
    )
    const gina = legacy({ owner: { iss: IDP, sub: 'gina', groups: [], claims: {} } } as Partial<Run>)
    expect(refuseWake(config, { readable: () => true }, gina)).toBeUndefined()
  })

  it('is approved only by an approver whose list covers the entries of its plan', async () => {
    const registry = new RunRegistry({ executor: { execute: async () => undefined } })
    const grant = (sub: string) => getGrant(config.entitlements, { iss: IDP, sub, groups: [], claims: {} })
    // who may approve: uses the account, and whose lists cover the entries it reads
    const canDecide = (sub: string) => (account: string, entries: string[]) =>
      canUse(grant(sub), account) && entriesRefusal(grant(sub), config.accounts, account, entries) === undefined
    const submitted = registry.submit(
      { iss: IDP, sub: 'alice' },
      {
        definition: 'sha256:' + 'a'.repeat(64),
        tasks: ['deploy'],
        accounts: ['payments'],
        plan,
        source: { type: 'ref', repo: REPO, ref: 'main', commit: 'a'.repeat(40) },
        options: {},
      } as any,
      ['payments']
    )
    expect(submitted.state).toBe('awaiting-approval')
    // dana uses the account, but her list does not cover the run: she can not decide it
    expect(registry.decide({ iss: IDP, sub: 'dana' }, submitted.id, 'approved', canDecide('dana')).status).toBe(
      'not-found'
    )
    // gina's list does, and the run is approved
    const approved = registry.decide({ iss: IDP, sub: 'gina' }, submitted.id, 'approved', canDecide('gina'))
    expect(approved.status).toBe('ok')
  })
})
