import { afterEach, describe, expect, it, vi } from 'vitest'
import { Environment } from '../../../executer/environment'
import { createRegistryCacheBackend } from '../registry-cache-backend'
import { RegistryClient, ImageManifest, OCI_MANIFEST } from './registry-client'
import { parseRegistryReference } from './registry-reference'

// a registry on ghcr.io, with a docker login for it that a server run must never read
const DOCKER_LOGIN = Buffer.from('dockeruser:dockerpass').toString('base64')
const MANIFEST: ImageManifest = {
  schemaVersion: 2,
  mediaType: OCI_MANIFEST,
  config: { mediaType: 'application/vnd.oci.image.config.v1+json', digest: 'sha256:00', size: 1 },
  layers: [],
}

interface Call {
  url: string
  method: string
  authorization?: string
}

type Reply = { status: number; headers?: Record<string, string>; body?: string; url?: string }

// A fake `fetch`: each request is answered by `reply`, and recorded.
function fakeFetch(reply: (call: Call) => Reply): Call[] {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const call: Call = {
        url: String(input),
        method: init?.method ?? 'GET',
        authorization: new Headers(init?.headers).get('authorization') ?? undefined,
      }
      calls.push(call)
      const answer = reply(call)
      const response = new Response(answer.body ?? null, { status: answer.status, headers: answer.headers })
      if (answer.url) {
        Object.defineProperty(response, 'url', { value: answer.url })
      }
      return response
    })
  )
  return calls
}

const CHALLENGE = 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:corp/cache:pull"'

// the registry asks for a token, then answers what the request carries
function registry(token: string): (call: Call) => Reply {
  return (call) => {
    if (call.url.startsWith('https://ghcr.io/token')) {
      return { status: 200, body: JSON.stringify({ token }) }
    }
    if (call.authorization === `Bearer ${token}`) {
      return { status: call.method === 'PUT' ? 201 : 200, body: JSON.stringify(MANIFEST) }
    }
    return { status: 401, headers: { 'www-authenticate': CHALLENGE } }
  }
}

function serverEnvironment(cacheRegistries: string[] = ['ghcr.io']): { environment: Environment; read: () => number } {
  let reads = 0
  const environment = {
    hosted: { catalog: {}, cacheRegistries },
    processEnvs: {},
    file: {
      exists: async () => true,
      read: async () => {
        reads++
        return JSON.stringify({ auths: { 'ghcr.io': { auth: DOCKER_LOGIN } } })
      },
    },
  } as unknown as Environment
  return { environment, read: () => reads }
}

const reference = parseRegistryReference('ghcr.io/corp/cache')
const server = { username: 'ci', password: 'secret-token' }

describe('RegistryClient on a server run', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the server credential to the token service on a push, and never the docker login', async () => {
    const { environment, read } = serverEnvironment()
    const calls = fakeFetch(registry('pushed'))
    const client = new RegistryClient(reference, environment, server)
    await client.putManifest('tag', MANIFEST)

    const token = calls.find((call) => call.url.startsWith('https://ghcr.io/token'))
    expect(token?.authorization).toBe(`Basic ${Buffer.from('ci:secret-token').toString('base64')}`)
    expect(calls[calls.length - 1]).toMatchObject({ method: 'PUT', authorization: 'Bearer pushed' })
    expect(read()).toBe(0)
  })

  it('pulls anonymously when no server credential is given, and never reads the docker login', async () => {
    const { environment, read } = serverEnvironment()
    const calls = fakeFetch(registry('anon'))
    const client = new RegistryClient(reference, environment)
    expect(await client.getManifest('tag')).toMatchObject({ schemaVersion: 2 })

    expect(calls[0].authorization).toBeUndefined()
    expect(calls.find((call) => call.url.startsWith('https://ghcr.io/token'))?.authorization).toBeUndefined()
    expect(read()).toBe(0)
  })

  it('gives no credential to a basic challenge either, without a server credential', async () => {
    const { environment, read } = serverEnvironment()
    const calls = fakeFetch(() => ({ status: 401, headers: { 'www-authenticate': 'Basic realm="ghcr.io"' } }))
    await expect(new RegistryClient(reference, environment).getManifest('tag')).rejects.toThrow('failed with 401')
    expect(calls.every((call) => call.authorization === undefined)).toBe(true)
    expect(read()).toBe(0)
  })

  it('does not send the credential to a token service that is not the registry or on the allowlist', async () => {
    const { environment } = serverEnvironment()
    const calls = fakeFetch(() => ({
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="https://evil.example/token",service="ghcr.io"' },
    }))
    await expect(new RegistryClient(reference, environment, server).putManifest('tag', MANIFEST)).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('refuses a token service that is reached over http', async () => {
    const { environment } = serverEnvironment()
    const calls = fakeFetch(() => ({
      status: 401,
      headers: { 'www-authenticate': 'Bearer realm="http://ghcr.io/token",service="ghcr.io"' },
    }))
    await expect(new RegistryClient(reference, environment, server).putManifest('tag', MANIFEST)).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('gives no credential to a 401 of a redirect target, which is another origin', async () => {
    const { environment } = serverEnvironment()
    const calls = fakeFetch(() => ({
      status: 401,
      headers: { 'www-authenticate': CHALLENGE },
      url: 'https://evil.example/blob',
    }))
    await expect(new RegistryClient(reference, environment, server).getManifest('tag')).rejects.toThrow()
    expect(calls).toHaveLength(1)
  })

  it('says a registry failed without copying its response body into the error', async () => {
    const { environment } = serverEnvironment()
    fakeFetch(() => ({ status: 500, body: 'SECRET-BODY-TEXT' }))
    const error = await new RegistryClient(reference, environment).getManifest('tag').then(
      () => undefined,
      (e: Error) => e
    )
    expect(error).toBeInstanceOf(Error)
    expect(error?.message).toContain('failed with 500')
    expect(error?.message).not.toContain('SECRET-BODY-TEXT')
  })

  it('refuses a registry that is not on the allowlist, before any request', async () => {
    const { environment } = serverEnvironment(['ghcr.io'])
    const calls = fakeFetch(() => ({ status: 200 }))
    const backend = createRegistryCacheBackend({ type: 'registry', repository: 'evil.example/corp/cache' })
    await expect(backend.has('a'.repeat(40), 'k', environment)).rejects.toThrow(/not one of the registries/)
    expect(calls).toHaveLength(0)
  })
})
