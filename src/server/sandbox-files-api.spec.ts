import { createServer, Server } from 'http'
import { AddressInfo } from 'net'
import { GitOutputTooLarge } from './git-checkout'
import { handleSandboxFiles } from './sandbox-files-api'
import { Sandbox, SandboxError, SandboxRegistry } from './sandboxes'

describe('sandbox files api', () => {
  let server: Server
  let url: string

  const sandbox: Sandbox = {
    id: 'sbx_test',
    owner: { iss: 'https://idp.corp', sub: 'alice' },
    repo: 'github.com/corp/payments',
    ref: 'main',
    commit: 'a'.repeat(40),
    bytes: 0,
    createdAt: '2026-10-13T00:00:00.000Z',
    lastUsedAt: '2026-10-13T00:00:00.000Z',
  }

  beforeEach(async () => {
    // a registry whose changes are larger than the server answers
    const sandboxes = {
      read: async () => {
        throw new GitOutputTooLarge('unable to read sandbox sbx_test: git printed more than 67108864 bytes')
      },
    } as unknown as SandboxRegistry
    server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://localhost')
      const principal = { iss: sandbox.owner.iss, sub: sandbox.owner.sub, groups: [], claims: {} }
      handleSandboxFiles(sandboxes, () => undefined, principal, sandbox, 'changes', undefined, req, res, parsed).catch(
        () => {
          res.writeHead(500)
          res.end()
        }
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())))

  it('answers 413 for changes too large to answer', async () => {
    for (const format of ['summary', 'diff', 'patch']) {
      const response = await fetch(`${url}/changes?format=${format}`)
      expect(response.status).toBe(413)
      expect(((await response.json()) as { error: string }).error).toMatch(/too large to answer/)
    }
  })
})

describe('sandbox files api of a patch with ifHash', () => {
  let server: Server
  let url: string
  // the ops of each batch the registry was asked to apply
  let batches: unknown[][]

  const sandbox: Sandbox = {
    id: 'sbx_test',
    owner: { iss: 'https://idp.corp', sub: 'alice' },
    repo: 'github.com/corp/payments',
    ref: 'main',
    commit: 'a'.repeat(40),
    bytes: 0,
    createdAt: '2026-10-13T00:00:00.000Z',
    lastUsedAt: '2026-10-13T00:00:00.000Z',
  }
  const patch = '*** Begin Patch\n*** Update File: README.md\n@@\n-hello world\n+hello sandbox\n*** End Patch'
  const hash = 'a'.repeat(64)

  beforeEach(async () => {
    batches = []
    const sandboxes = {
      edit: async (_principal: unknown, _id: string, ops: unknown[]) => {
        batches.push(ops)
        return []
      },
    } as unknown as SandboxRegistry
    server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://localhost')
      const principal = { iss: sandbox.owner.iss, sub: sandbox.owner.sub, groups: [], claims: {} }
      handleSandboxFiles(sandboxes, () => undefined, principal, sandbox, 'edits', undefined, req, res, parsed).catch(
        (e) => {
          // the server answers a refused request with its status, as the sandboxes api does
          const status = e instanceof SandboxError ? e.status : 500
          res.writeHead(status, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: e instanceof Error ? e.message : 'error' }))
        }
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())))

  function edit(ifHash: unknown) {
    return fetch(`${url}/edits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ops: [{ op: 'patch', patch, ifHash }] }),
    })
  }

  it('accepts an ifHash of sha256 values, by path', async () => {
    const response = await edit({ 'README.md': hash })
    expect(response.status).toBe(200)
    expect(batches).toEqual([[{ op: 'patch', patch, ifHash: { 'README.md': hash } }]])
  })

  it('refuses an ifHash value that is not a sha256 with 400, and applies nothing', async () => {
    const response = await edit({ 'README.md': 'not-a-hash' })
    expect(response.status).toBe(400)
    expect(batches).toEqual([])
  })

  it('refuses an ifHash of more than 1000 files with 400', async () => {
    const many = Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [`file-${i}.txt`, hash]))
    const response = await edit(many)
    expect(response.status).toBe(400)
    expect(batches).toEqual([])
  })

  it('refuses an ifHash path of more than 4096 characters with 400', async () => {
    const response = await edit({ [`${'d/'.repeat(2100)}a.txt`]: hash })
    expect(response.status).toBe(400)
    expect(batches).toEqual([])
  })
})
