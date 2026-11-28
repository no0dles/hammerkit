import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { applyChanges, ChangeQueue, getRunNetwork, isInside, readInput, syncServices } from './run-worker'

const changes: FileChanges = { dir: '/staged/1/files', written: ['a.ts'], deleted: [], restart: false }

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

describe('applyChanges', () => {
  let staging: string
  beforeEach(() => {
    staging = mkdtempSync(join(tmpdir(), 'hammerkit-worker-'))
  })
  afterEach(() => {
    rmSync(staging, { recursive: true, force: true })
  })

  // a batch the server staged: the folder of the batch, its files folder inside it
  function batch(name: string): { staging: string; changes: FileChanges } {
    const folder = join(staging, 'run_1', name)
    mkdirSync(join(folder, 'files'), { recursive: true })
    writeFileSync(join(folder, 'files', 'a.ts'), 'A')
    return {
      staging: join(staging, 'run_1'),
      changes: { dir: join(folder, 'files'), written: ['a.ts'], deleted: [], restart: false },
    }
  }

  it('applies the batch, then removes its folder', async () => {
    const { staging: root, changes: batched } = batch('1')
    const sync = vi.fn(async () => undefined)
    const log = vi.fn()
    await applyChanges(JSON.stringify({ staging: root, changes: batched }), sync, log)
    expect(sync).toHaveBeenCalledWith(batched)
    expect(existsSync(join(root, '1'))).toBe(false)
    expect(log).not.toHaveBeenCalled()
  })

  it('logs a line that does not parse, and applies nothing', async () => {
    const sync = vi.fn(async () => undefined)
    const log = vi.fn()
    await applyChanges('{not json', sync, log)
    await applyChanges(JSON.stringify({ staging, changes: { dir: '/x', written: [], deleted: [] } }), sync, log)
    expect(sync).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be read'))
    // the batch it names is outside the staging folder: it is left where it is
    expect(log).toHaveBeenCalledWith(expect.stringContaining('is left where it is'))
  })

  it('removes the batch of a line that does not match the schema, when it is in the staging folder', async () => {
    const { staging: root, changes: batched } = batch('6')
    const log = vi.fn()
    // no `restart` field: the line is refused, but the folder it names is the server's to remove
    const refused = { staging: root, changes: { dir: batched.dir, written: [], deleted: [] } }
    await applyChanges(JSON.stringify(refused), async () => undefined, log)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('could not be read'))
    expect(existsSync(join(root, '6'))).toBe(false)
  })

  it('logs it when no service of the run is up, and removes the batch anyway', async () => {
    const { staging: root, changes: batched } = batch('2')
    const log = vi.fn()
    await applyChanges(JSON.stringify({ staging: root, changes: batched }), undefined, log)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('no service of the run is up'))
    expect(existsSync(join(root, '2'))).toBe(false)
  })

  it('logs a sync error and removes the batch', async () => {
    const { staging: root, changes: batched } = batch('3')
    const log = vi.fn()
    await applyChanges(
      JSON.stringify({ staging: root, changes: batched }),
      async () => {
        throw new Error('pod gone')
      },
      log
    )
    expect(log).toHaveBeenCalledWith(expect.stringContaining('pod gone'))
    expect(existsSync(join(root, '3'))).toBe(false)
  })

  it('does not remove a folder outside the staging folder of the run', async () => {
    const { changes: batched } = batch('4')
    const outside = join(staging, 'run_1', '4')
    const log = vi.fn()
    await applyChanges(
      JSON.stringify({ staging: join(staging, 'other'), changes: batched }),
      async () => undefined,
      log
    )
    expect(existsSync(outside)).toBe(true)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('is not in the staging folder'))
  })

  it('does not remove a folder that a path climbs out of the staging folder to', async () => {
    const { staging: root } = batch('5')
    const log = vi.fn()
    const escape = { dir: join(root, '..', 'escape', 'files'), written: [], deleted: [], restart: false }
    await applyChanges(JSON.stringify({ staging: root, changes: escape }), async () => undefined, log)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('is not in the staging folder'))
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

describe('isInside', () => {
  it('is true for a folder inside the root, and false for the root, a sibling or a climb out', () => {
    expect(isInside('/staging/run_1', '/staging/run_1/3')).toBe(true)
    expect(isInside('/staging/run_1', '/staging/run_1')).toBe(false)
    expect(isInside('/staging/run_1', '/staging/run_2/3')).toBe(false)
    expect(isInside('/staging/run_1', '/staging/run_1/../x')).toBe(false)
    expect(isInside('/staging/run_1', '/staging/run_1/..x')).toBe(true)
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
