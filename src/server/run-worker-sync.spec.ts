import { Readable } from 'stream'
import { describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { tarFiles } from '../utils/tar-files'
import { applyChanges, ChangeQueue, getRunNetwork, parseChanges, readInput, syncServices } from './run-worker'

const archive = tarFiles([{ path: 'a.ts', mode: 0o644, content: Buffer.from('A') }])
const changes: FileChanges = { archive, written: ['a.ts'], deleted: [], restart: false }

describe('syncServices', () => {
  // a planned tree with a service per name, each runtime says what it was handed
  function tree(names: string[], handed: { name: string; restart: boolean }[]) {
    const services = Object.fromEntries(
      names.map((name) => [
        name,
        {
          name,
          runtime: {
            syncFiles: async (received: FileChanges) => {
              handed.push({ name, restart: received.restart })
            },
          },
        },
      ])
    )
    return { tasks: {}, services } as any
  }

  it('hands the changed files to the services that are up, and restarts only those the run names', async () => {
    const handed: { name: string; restart: boolean }[] = []
    await syncServices(tree(['web', 'api', 'db'], handed), { services: ['web', 'api'], restart: ['api'] }, changes)
    // the db is not up in this run: it is not handed anything
    expect(handed).toEqual([
      { name: 'web', restart: false },
      { name: 'api', restart: true },
    ])
  })

  it('tells no service to restart when the run lists no restart', async () => {
    const handed: { name: string; restart: boolean }[] = []
    await syncServices(tree(['web'], handed), { services: ['web'] }, changes)
    expect(handed).toEqual([{ name: 'web', restart: false }])
  })

  it('keeps syncing the other services when one fails, and says every failure at the end', async () => {
    const handed: string[] = []
    const services = {
      web: { name: 'web', runtime: { syncFiles: async () => Promise.reject(new Error('no pod')) } },
      api: { name: 'api', runtime: { syncFiles: async () => void handed.push('api') } },
      db: { name: 'db', runtime: { syncFiles: async () => Promise.reject(new Error('quota')) } },
    }
    const error = await syncServices({ tasks: {}, services } as any, { services: ['web', 'api', 'db'] }, changes).catch(
      (e) => e
    )
    expect(handed).toEqual(['api'])
    expect(error.message).toContain('web: no pod')
    expect(error.message).toContain('db: quota')
  })
})

describe('parseChanges', () => {
  it('reads a sync line back into the changes, with the archive as bytes', () => {
    const line = JSON.stringify({ ...changes, archive: archive.toString('base64') })
    const parsed = parseChanges(line)
    expect(parsed?.archive.equals(archive)).toBe(true)
    expect(parsed).toMatchObject({ written: ['a.ts'], deleted: [], restart: false })
  })

  it('refuses a line that does not parse, or does not match the schema', () => {
    expect(parseChanges('{not json')).toBeUndefined()
    expect(parseChanges(JSON.stringify({ archive: '', written: [], deleted: [] }))).toBeUndefined()
    expect(
      parseChanges(JSON.stringify({ archive: '', written: [], deleted: [], restart: false, dir: '/x' }))
    ).toBeUndefined()
  })
})

describe('applyChanges', () => {
  it('applies the batch to the services that are up', async () => {
    const sync = vi.fn(async () => undefined)
    const log = vi.fn()
    await applyChanges(JSON.stringify({ ...changes, archive: archive.toString('base64') }), sync, log)
    expect(sync).toHaveBeenCalledWith(expect.objectContaining({ written: ['a.ts'], restart: false }))
    expect(log).not.toHaveBeenCalled()
  })

  it('logs a line that does not parse, and applies nothing', async () => {
    const sync = vi.fn(async () => undefined)
    const log = vi.fn()
    await applyChanges('{not json', sync, log)
    expect(sync).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be read'))
  })

  it('logs it when no service of the run is up, and applies nothing', async () => {
    const log = vi.fn()
    await applyChanges(JSON.stringify({ ...changes, archive: archive.toString('base64') }), undefined, log)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no service of the run is up'))
  })

  it('logs a sync error, and goes on with the next batch', async () => {
    const log = vi.fn()
    await applyChanges(
      JSON.stringify({ ...changes, archive: archive.toString('base64') }),
      async () => {
        throw new Error('pod gone')
      },
      log
    )
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pod gone'))
  })
})

describe('a batch that is not applied', () => {
  const line = JSON.stringify({ ...changes, archive: archive.toString('base64') })

  it('is reported as failed when the services fail to take it', async () => {
    const failed = vi.fn()
    await applyChanges(
      line,
      async () => {
        throw new Error('pod gone')
      },
      vi.fn(),
      failed
    )
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it('is reported as failed when no service of the run is up to take it', async () => {
    const failed = vi.fn()
    await applyChanges(line, undefined, vi.fn(), failed)
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it('is not reported when the services took it', async () => {
    const failed = vi.fn()
    await applyChanges(line, async () => undefined, vi.fn(), failed)
    expect(failed).not.toHaveBeenCalled()
  })
})

describe('ChangeQueue', () => {
  it('applies the batches in the order they came, and goes on after one that fails', async () => {
    const applied: string[] = []
    const failed: unknown[] = []
    const queue = new ChangeQueue(
      async (request) => {
        await new Promise((resolve) => setTimeout(resolve, request === 'slow' ? 20 : 0))
        if (request === 'bad') {
          throw new Error('bad batch')
        }
        applied.push(request)
      },
      (e) => failed.push(e)
    )
    queue.push('slow')
    queue.push('bad')
    await queue.push('after')
    expect(applied).toEqual(['slow', 'after'])
    expect(failed).toHaveLength(1)
  })
})

describe('readInput of a sync line', () => {
  it('hands the json of each sync line to the sync callback, and keeps the first line as the input', async () => {
    const synced: string[] = []
    const stdin = Readable.from(['{"task":"up"}\n', 'sync {"a":1}\n', 'sync {"b":2}\n'])
    const reader = readInput(
      stdin,
      () => undefined,
      (changes) => synced.push(changes)
    )
    const ended = new Promise<void>((resolve) => reader.onEnd(resolve))
    expect(await reader.input).toBe('{"task":"up"}')
    await ended
    expect(synced).toEqual(['{"a":1}', '{"b":2}'])
  })
})

describe('getRunNetwork of a run from a sandbox', () => {
  // the ceiling of the services is the lower of sandboxes.network and runs.network, in the worker
  it('takes the lower of the two, whichever is lower', () => {
    expect(getRunNetwork({ network: 'open', sandboxNetwork: 'none' } as any)).toEqual(
      getRunNetwork({ sandboxNetwork: 'none' } as any)
    )
    expect(getRunNetwork({ network: 'none', sandboxNetwork: 'open' } as any)).toEqual(
      getRunNetwork({ network: 'none' } as any)
    )
  })
})
