import { describe, expect, it } from 'vitest'
import { Environment } from '../../../executer/environment'
import { createRegistryCacheBackend } from '../registry-cache-backend'
import { assertMayWrite, pushCredentialFor } from './push-credentials'

const REPOSITORY = 'ghcr.io/corp/cache'
const push = { repository: REPOSITORY, username: 'ci', password: 'secret-token' }

// what a server run has: hosted, with the credential only for a trusted run
const serverRun = (cachePush?: typeof push) => ({ hosted: { catalog: {}, cachePush } }) as unknown as Environment
const localRun = {} as Environment

describe('pushCredentialFor', () => {
  it('gives the server credential for the one repository it is configured for', () => {
    expect(pushCredentialFor(serverRun(push), REPOSITORY)).toEqual({ username: 'ci', password: 'secret-token' })
  })

  it('gives nothing to a build file that names another repository', () => {
    expect(pushCredentialFor(serverRun(push), 'ghcr.io/evil/cache')).toBeNull()
  })

  it('matches the same registry and repository however the build file writes them', () => {
    expect(pushCredentialFor(serverRun(push), 'https://ghcr.io/corp/cache/')).toEqual({
      username: 'ci',
      password: 'secret-token',
    })
    expect(pushCredentialFor(serverRun(push), 'ghcr.io/corp/cache2')).toBeNull()
    expect(pushCredentialFor(serverRun(push), 'not a reference:tag')).toBeNull()
  })

  it('gives nothing to a run without the credential, such as an untrusted one', () => {
    expect(pushCredentialFor(serverRun(), REPOSITORY)).toBeNull()
  })
})

describe('assertMayWrite', () => {
  it('refuses a server run any write to a registry it holds no credential for', () => {
    expect(() => assertMayWrite(serverRun(), REPOSITORY)).toThrow(/this server writes ghcr.io\/corp\/cache only/)
    expect(() => assertMayWrite(serverRun(push), 'ghcr.io/evil/cache')).toThrow(/this server writes/)
  })

  it('allows a server run the write to the registry its credential is for', () => {
    expect(() => assertMayWrite(serverRun(push), REPOSITORY)).not.toThrow()
  })

  it('leaves a run outside of a server to the logins of its docker config, as before', () => {
    expect(() => assertMayWrite(localRun, 'ghcr.io/any/cache')).not.toThrow()
  })
})

describe('registry cache backend writes', () => {
  const backend = createRegistryCacheBackend({ type: 'registry', repository: REPOSITORY })

  it('refuses to push, clear or remove on a server run without the credential, before any request', async () => {
    const untrusted = serverRun()
    await expect(backend.push('a'.repeat(40), 'k', '/tmp/x', untrusted)).rejects.toThrow(/this server writes/)
    await expect(backend.clear?.('a'.repeat(40), untrusted)).rejects.toThrow(/this server writes/)
    await expect(backend.remove?.('a'.repeat(40), 'k', untrusted)).rejects.toThrow(/this server writes/)
  })

  it('refuses a trusted run pushing to a registry its credential is not for', async () => {
    const other = createRegistryCacheBackend({ type: 'registry', repository: 'ghcr.io/evil/cache' })
    await expect(other.push('a'.repeat(40), 'k', '/tmp/x', serverRun(push))).rejects.toThrow(/this server writes/)
  })
})
