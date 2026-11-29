import { describe, expect, it } from 'vitest'
import { cachePushOf, cacheRegistriesOf } from './cache-push'
import type { Run } from './runs'
import { serverConfigSchema, type ServerConfig } from './server-config'

const IDP = 'https://idp.example'
const SHA = 'a'.repeat(40)

// a publisher, who may publish build files and run them, and a runner who only runs
const entitlements = [
  { subject: { iss: IDP, sub: 'pascal' }, accounts: {}, repos: ['github.com/corp/*'], builds: 'publish' },
  { subject: { iss: IDP, sub: 'agent' }, accounts: {}, repos: ['github.com/corp/*'], builds: 'run' },
]

const rule = {
  repo: 'github.com/corp/app',
  refs: ['main', 'release/*'],
  registry: { repository: 'ghcr.io/corp/cache', username: 'ci', passwordEnv: 'CACHE_TOKEN' },
}

const config = { entitlements, cache: { push: [rule] } } as unknown as Pick<ServerConfig, 'entitlements' | 'cache'>

const env = { CACHE_TOKEN: 'secret-token' }

function runOf(sub: string, source: Run['source']): Pick<Run, 'source' | 'owner'> {
  return { source, owner: { iss: IDP, sub } }
}

// a ref that resolved as a branch of the repository at its commit, when the server pinned it
const main = { type: 'ref', repo: 'github.com/corp/app', ref: 'main', commit: SHA, branch: true } as const

describe('cache.push in the server config', () => {
  const parse = (cache: object, runs: object = {}) =>
    serverConfigSchema.safeParse({ issuers: [{ issuer: IDP, audience: 'hammerkit' }], cache, runs })

  it('takes a rule, and nothing is pushed without one', () => {
    expect(parse({ push: [rule] }).success).toBe(true)
    const empty = parse({})
    expect(empty.success ? empty.data.cache.push : null).toEqual([])
  })

  it('refuses a password written in the config, which names only a variable of the environment', () => {
    expect(parse({ push: [{ ...rule, registry: { ...rule.registry, password: 'x' } }] }).success).toBe(false)
    expect(parse({ push: [{ ...rule, registry: { ...rule.registry, passwordEnv: 'CACHE TOKEN' } }] }).success).toBe(
      false
    )
  })

  it('refuses a rule that names no branch, which would push from nowhere', () => {
    expect(parse({ push: [{ ...rule, refs: [] }] }).success).toBe(false)
  })

  it('refuses a registry the server would read over http, or one it can not parse', () => {
    const with_ = (repository: string) => ({ ...rule, registry: { ...rule.registry, repository } })
    expect(parse({ push: [with_('localhost:5000/corp/cache')] }).success).toBe(false)
    expect(parse({ push: [with_('ghcr.io/corp/cache:latest')] }).success).toBe(false)
    expect(parse({ push: [with_('ghcr.io/corp/cache')] }).success).toBe(true)
  })

  it('refuses a password variable that runs see, in runs.env.allow or runs.env.set', () => {
    expect(parse({ push: [rule] }, { env: { allow: ['CACHE_TOKEN'] } }).success).toBe(false)
    expect(parse({ push: [rule] }, { env: { set: { CACHE_TOKEN: 'x' } } }).success).toBe(false)
    expect(parse({ push: [rule] }, { env: { allow: ['PATH'] } }).success).toBe(true)
  })
})

describe('cacheRegistriesOf', () => {
  it('lists the operator registries and the registry of each push rule, once each', () => {
    const cache = {
      registries: ['registry.example.com'],
      push: [rule, { ...rule, registry: { ...rule.registry, repository: 'ghcr.io/corp/other' } }],
    }
    expect(cacheRegistriesOf({ cache } as unknown as Pick<ServerConfig, 'cache'>)).toEqual([
      'registry.example.com',
      'ghcr.io',
    ])
  })
})

describe('cachePushOf', () => {
  it('gives a trusted run of a configured branch the credential of its registry, from the server environment', () => {
    expect(cachePushOf(runOf('pascal', main), config, env)).toEqual({
      repository: 'ghcr.io/corp/cache',
      username: 'ci',
      password: 'secret-token',
    })
  })

  it('gives the same to a release branch that the pattern covers', () => {
    const release = { ...main, ref: 'release/2.1.0' }
    expect(cachePushOf(runOf('pascal', release), config, env)?.repository).toBe('ghcr.io/corp/cache')
  })

  it('never pushes for a run from a branch the rules do not name, such as an agent branch', () => {
    expect(cachePushOf(runOf('pascal', { ...main, ref: 'agent/tri-1' }), config, env)).toBeNull()
  })

  it('never pushes for a run from a commit, which is no branch', () => {
    expect(cachePushOf(runOf('pascal', { ...main, ref: SHA }), config, env)).toBeNull()
  })

  it('never pushes for a ref that resolved as a tag, even when its name matches a branch pattern', () => {
    // release/9 is a tag here: the server pinned it without the branch flag
    const tag = { type: 'ref', repo: 'github.com/corp/app', ref: 'release/9', commit: SHA } as const
    expect(cachePushOf(runOf('pascal', tag), config, env)).toBeNull()
    expect(cachePushOf(runOf('pascal', { ...tag, branch: undefined }), config, env)).toBeNull()
  })

  it('never pushes for a run of a repository no rule covers', () => {
    expect(cachePushOf(runOf('pascal', { ...main, repo: 'github.com/corp/other' }), config, env)).toBeNull()
  })

  it('never pushes for a caller who may only run, however trusted the branch', () => {
    expect(cachePushOf(runOf('agent', main), config, env)).toBeNull()
  })

  it('never pushes for a caller whose grant was revoked, as their entitlement is gone', () => {
    const revoked = { ...config, entitlements: [] } as unknown as Pick<ServerConfig, 'entitlements' | 'cache'>
    expect(cachePushOf(runOf('pascal', main), revoked, env)).toBeNull()
  })

  it('never pushes for a sandbox, whatever its branch', () => {
    const sandbox = { type: 'sandbox', id: 's1', repo: 'github.com/corp/app', commit: SHA, tree: SHA } as const
    expect(cachePushOf(runOf('pascal', sandbox), config, env)).toBeNull()
  })

  it('never pushes for an upload', () => {
    expect(cachePushOf(runOf('pascal', { type: 'upload', snapshot: SHA }), config, env)).toBeNull()
  })

  it('never pushes without the password its rule names in the server environment', () => {
    expect(cachePushOf(runOf('pascal', main), config, {})).toBeNull()
    expect(cachePushOf(runOf('pascal', main), config, { CACHE_TOKEN: '' })).toBeNull()
  })

  it('never pushes when no rule is configured', () => {
    expect(cachePushOf(runOf('pascal', main), { ...config, cache: { registries: [], push: [] } }, env)).toBeNull()
  })

  it('takes the first rule that covers the run, when two do', () => {
    const second = { ...rule, registry: { ...rule.registry, repository: 'ghcr.io/corp/other', passwordEnv: 'OTHER' } }
    const both = { ...config, cache: { push: [rule, second] } } as unknown as typeof config
    expect(cachePushOf(runOf('pascal', main), both, { ...env, OTHER: 'x' })?.repository).toBe('ghcr.io/corp/cache')
  })
})
