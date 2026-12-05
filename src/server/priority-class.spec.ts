import { getGrant } from './policy'
import { highestPriorityClass, runPriorityClass, sandboxPriorityClass } from './priority-class'
import { entitlementSchema, serverConfigSchema } from './server-config'

const IDP = 'https://idp.corp'
const alice = { iss: IDP, sub: 'alice', groups: [], claims: {} }
const bob = { iss: IDP, sub: 'bob', groups: [], claims: {} }

const issuers = [{ issuer: IDP, audience: 'hammerkit' }]

// the entitlements as the config reads them, with their defaults
const parseEntitlements = (list: object[]) => list.map((entitlement) => entitlementSchema.parse(entitlement))

describe('priority classes of a server', () => {
  const issues = (config: object) => {
    const parsed = serverConfigSchema.safeParse({ issuers, ...config })
    return parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)
  }
  const kubernetes = { type: 'kubernetes', priorityClasses: ['hk-high', 'hk-low'] }

  it('parses a config without priority classes as it did', () => {
    expect(issues({ backend: { type: 'kubernetes' } })).toEqual([])
    expect(
      issues({
        accounts: { prod: {} },
        entitlements: [{ subject: { iss: IDP, sub: 'alice' }, accounts: { prod: 'use' } }],
      })
    ).toEqual([])
  })

  it('takes a priority class of an entitlement and of an account that backend.priorityClasses lists', () => {
    expect(
      issues({
        backend: kubernetes,
        accounts: { prod: { priorityClass: 'hk-high' } },
        entitlements: [{ subject: { iss: IDP, sub: 'alice' }, accounts: { prod: 'use' }, priorityClass: 'hk-low' }],
      })
    ).toEqual([])
  })

  it('refuses a priority class that backend.priorityClasses does not list', () => {
    expect(
      issues({
        backend: kubernetes,
        entitlements: [{ subject: { iss: IDP, sub: 'alice' }, builds: 'run', priorityClass: 'hk-urgent' }],
        accounts: { prod: { priorityClass: 'hk-other' } },
      })
    ).toEqual([
      'entitlements.0.priorityClass: the priority class hk-urgent is not in backend.priorityClasses',
      'accounts.prod.priorityClass: the priority class hk-other is not in backend.priorityClasses',
    ])
  })

  it('refuses priority classes without a kubernetes backend', () => {
    expect(
      issues({
        backend: { type: 'host' },
        entitlements: [{ subject: { iss: IDP, sub: 'alice' }, builds: 'run', priorityClass: 'hk-high' }],
      })
    ).toEqual(['entitlements.0.priorityClass: priority classes are for backend.type: kubernetes'])
    // the host backend takes no list of them: its schema is strict
    expect(issues({ backend: { type: 'host', priorityClasses: ['hk-high'] } })).toEqual([
      "backend: Unrecognized key(s) in object: 'priorityClasses'",
    ])
  })

  it('refuses a class named twice', () => {
    expect(issues({ backend: { type: 'kubernetes', priorityClasses: ['hk-high', 'hk-high'] } })).toEqual([
      'backend.priorityClasses.1: the priority class hk-high is listed twice',
    ])
  })
})

describe('the priority class of a run', () => {
  const order = ['hk-high', 'hk-mid', 'hk-low']

  it('is the highest of the classes it is given, by the order of the list', () => {
    expect(highestPriorityClass(order, [undefined, 'hk-low', 'hk-high'])).toBe('hk-high')
    expect(highestPriorityClass(order, ['hk-low', 'hk-mid'])).toBe('hk-mid')
  })

  it('is none when no class is given', () => {
    expect(highestPriorityClass(order, [])).toBeUndefined()
    expect(highestPriorityClass(order, [undefined])).toBeUndefined()
    expect(highestPriorityClass(undefined, ['hk-high'])).toBeUndefined()
  })

  it('takes the highest of the entitlements of the caller and the accounts the run uses', () => {
    const entitlements = parseEntitlements([
      { subject: { iss: IDP, sub: 'alice' }, accounts: { prod: 'use' }, priorityClass: 'hk-low' },
      { subject: { iss: IDP, sub: 'alice' }, builds: 'run', priorityClass: 'hk-mid' },
      { subject: { iss: IDP, sub: 'bob' }, builds: 'run', priorityClass: 'hk-high' },
    ])
    const grant = getGrant(entitlements, alice)
    expect(grant.priorityClasses).toEqual(['hk-low', 'hk-mid'])
    const catalog = { prod: { priorityClass: 'hk-high' }, staging: {} }
    // an account of a higher class than the entitlements wins
    expect(runPriorityClass(order, grant, ['prod'], catalog)).toBe('hk-high')
    // without it, the highest entitlement does
    expect(runPriorityClass(order, grant, ['staging'], catalog)).toBe('hk-mid')
  })

  it('gives the files pod of a sandbox the highest class of its owner’s entitlements, not the accounts', () => {
    const entitlements = parseEntitlements([
      { subject: { iss: IDP, sub: 'alice' }, accounts: { prod: 'use' }, priorityClass: 'hk-high' },
      { subject: { iss: IDP, sub: 'alice' }, builds: 'run', priorityClass: 'hk-mid' },
    ])
    expect(sandboxPriorityClass(order, entitlements, { iss: IDP, sub: 'alice' })).toBe('hk-high')
    expect(sandboxPriorityClass(order, entitlements.slice(1), { iss: IDP, sub: 'alice' })).toBe('hk-mid')
    expect(sandboxPriorityClass(order, entitlements, { iss: IDP, sub: 'bob' })).toBeUndefined()
  })

  it('is none for a caller with no classes', () => {
    const grant = getGrant(parseEntitlements([{ subject: { iss: IDP, sub: 'alice' }, builds: 'run' }]), bob)
    expect(runPriorityClass(order, grant, [], {})).toBeUndefined()
  })
})
