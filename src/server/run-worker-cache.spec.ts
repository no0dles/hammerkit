import { describe, expect, it } from 'vitest'
import { createRunSecrets, getRunHosted, WorkerInput } from './run-worker'

const credential = { repository: 'ghcr.io/corp/cache', username: 'ci', password: 'secret-token' }
const input = (patch: Partial<WorkerInput>) => patch as WorkerInput

describe('the cache credential of a run in its process', () => {
  it('masks the password in what the run logs', () => {
    const secrets = createRunSecrets(input({ cachePush: credential }))
    expect(secrets.redact('the registry token is secret-token')).not.toContain('secret-token')
  })

  it('hands the hosted policy the credential only when the server sent one', () => {
    const plain = getRunHosted(input({ catalog: {} as never }), {} as never)
    expect(plain.cachePush).toBeUndefined()
    expect(plain.cacheRegistries).toEqual([])

    const pushing = getRunHosted(input({ catalog: {} as never, cachePush: credential }), {} as never)
    expect(pushing.cachePush).toEqual(credential)
  })

  it('hands it the registries the server allows, and no others', () => {
    const hosted = getRunHosted(input({ catalog: {} as never, cacheRegistries: ['ghcr.io'] }), {} as never)
    expect(hosted.cacheRegistries).toEqual(['ghcr.io'])
  })
})
