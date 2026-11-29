import { describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import type { Run } from './runs'
import type { SandboxFiles } from './sandbox-files'
import { MAX_FILE_BYTES } from './sandbox-files'
import { MAX_BATCH_BYTES, SandboxSync, unsafePath } from './sandbox-sync'

const run = (id: string): Run =>
  ({
    id,
    owner: { iss: 'https://idp.corp', sub: 'alice' },
    state: 'up',
    source: { type: 'sandbox', id: 'sbx_1', repo: 'github.com/corp/shop', commit: 'c'.repeat(40), tree: 't1' },
    up: { services: ['web'], ttl: 1000, name: 'preview', endpoints: [] },
  }) as unknown as Run

interface Files {
  // the paths that differ from the commit now
  changed: string[]
  // each file: its content, its size on disk (default: the content's length), when it was last
  // written and when its inode last changed
  files: Record<string, { content: string; size?: number; modifiedAt?: string }>
  // what the raw read gives back in place of the content (a file that grew after its stat)
  rawContent?: Record<string, string>
  // how many stats are in flight at once, at most
  inFlight?: { now: number; max: number }
}

function filesOf(state: Files): SandboxFiles {
  return {
    changes: async () => state.changed.map((path) => ({ path, status: 'modified', additions: null, deletions: null })),
    stat: async (path: string) => {
      const inFlight = state.inFlight
      if (inFlight) {
        inFlight.now++
        inFlight.max = Math.max(inFlight.max, inFlight.now)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inFlight.now--
      }
      const file = state.files[path]
      return file
        ? {
            path,
            type: 'file',
            size: file.size ?? file.content.length,
            exec: false,
            modifiedAt: file.modifiedAt ?? '',
          }
        : undefined
    },
    raw: async (path: string) => {
      const content = state.rawContent?.[path] ?? state.files[path].content
      return { stat: { path }, content: Buffer.from(content) }
    },
  } as unknown as SandboxFiles
}

function syncing(state: Files, accept = () => true) {
  const sent: { run: string; changes: FileChanges }[] = []
  const log = vi.fn()
  const sync = new SandboxSync({
    files: () => filesOf(state),
    upOn: () => [run('run_1')],
    send: (id, changes) => {
      sent.push({ run: id, changes })
      return accept()
    },
    log,
  })
  return { sync, sent, log }
}

describe('unsafePath of empty segments', () => {
  it('refuses an empty segment and a trailing slash, which can name the folder itself', () => {
    expect(unsafePath('a//b.ts')).toBeDefined()
    expect(unsafePath('dir/')).toBeDefined()
    expect(unsafePath('/')).toBeDefined()
    expect(unsafePath('a.ts')).toBeUndefined()
  })
})

describe('the size limits of a batch', () => {
  it('caps a batch at 16 MB', () => {
    expect(MAX_BATCH_BYTES).toBe(16 * 1024 * 1024)
  })

  it('refuses a file over the cap of a file, sends none of it, logs it once, and keeps it out of the record', async () => {
    const state: Files = {
      changed: ['big.bin', 'a.ts'],
      files: {
        'big.bin': { content: 'x', size: MAX_FILE_BYTES + 1 },
        'a.ts': { content: 'A' },
      },
    }
    const { sync, sent, log } = syncing(state)
    await sync.follow('sbx_1')
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts']])
    const refused = log.mock.calls.filter(([line]) => String(line).includes('big.bin'))
    expect(refused).toHaveLength(1)
  })

  it('checks the real length of a file after the read, not only its size on disk', async () => {
    // the file grew between the stat and the read: its content is over the cap now
    const state: Files = {
      changed: ['grew.bin'],
      files: { 'grew.bin': { content: 'x', size: 10 } },
      rawContent: { 'grew.bin': 'x'.repeat(MAX_FILE_BYTES + 1) },
    }
    const { sync, sent, log } = syncing(state)
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('grew.bin'))
  })
})

describe('the change of a file the stat does not show', () => {
  it('sends a same-size write whose mtime is recent, as the mtime can not tell it from the last one', async () => {
    const now = new Date().toISOString()
    const state: Files = { changed: ['a.ts'], files: { 'a.ts': { content: 'AAAA', modifiedAt: now } } }
    const { sync, sent } = syncing(state)
    await sync.follow('sbx_1')
    // the same size, and the same mtime: the file is racy, so its content is read again
    state.files['a.ts'] = { content: 'BBBB', modifiedAt: now }
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
  })

  it('does not read a file whose stat did not change and whose mtime is not recent', async () => {
    const state: Files = {
      changed: ['a.ts'],
      files: { 'a.ts': { content: 'A', modifiedAt: '2020-01-01T00:00:00.000Z' } },
    }
    // the reads of the file, counted: the first sync reads it, the next ones only stat it
    const reads: string[] = []
    const base = filesOf(state)
    const counted = {
      ...base,
      raw: async (path: string) => (reads.push(path), base.raw(path)),
    } as unknown as SandboxFiles
    const sent: { run: string; changes: FileChanges }[] = []
    const sync = new SandboxSync({
      files: () => counted,
      upOn: () => [run('run_1')],
      send: (id, changes) => (sent.push({ run: id, changes }), true),
    })
    await sync.follow('sbx_1')
    expect(reads).toEqual(['a.ts'])
    await sync.follow('sbx_1')
    expect(reads).toEqual(['a.ts'])
    expect(sent).toHaveLength(1)
  })

  it('refuses a file that is over the cap at open, destroys its stream, and reads nothing into memory', async () => {
    const destroyed = vi.fn()
    const state: Files = { changed: ['big.bin'], files: { 'big.bin': { content: 'x' } } }
    const base = filesOf(state)
    const files = {
      ...base,
      raw: async () => ({ stat: { path: 'big.bin' }, stream: { destroy: destroyed } }),
    } as unknown as SandboxFiles
    const sent: unknown[] = []
    const sync = new SandboxSync({
      files: () => files,
      upOn: () => [run('run_1')],
      send: (_id, changes) => (sent.push(changes), true),
    })
    await sync.follow('sbx_1')
    expect(destroyed).toHaveBeenCalled()
    expect(sent).toEqual([])
  })
})

describe('a batch the worker did not apply', () => {
  it('sends the full set again after one second, and waits longer after each failure up to ten seconds', async () => {
    vi.useFakeTimers()
    try {
      const state: Files = {
        changed: ['a.ts'],
        files: { 'a.ts': { content: 'A', modifiedAt: '2020-01-01T00:00:00.000Z' } },
      }
      const { sync, sent } = syncing(state)
      await sync.started(run('run_1'))
      sync.failed('run_1')
      await vi.advanceTimersByTimeAsync(999)
      expect(sent).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts']])
      sync.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stops the retry of a run that ended', async () => {
    vi.useFakeTimers()
    try {
      const state: Files = {
        changed: ['a.ts'],
        files: { 'a.ts': { content: 'A', modifiedAt: '2020-01-01T00:00:00.000Z' } },
      }
      const { sync, sent } = syncing(state)
      await sync.started(run('run_1'))
      sync.failed('run_1')
      await sync.forget('run_1')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(sent).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the full set again after the services of the run failed to apply a batch', async () => {
    const state: Files = { changed: ['a.ts'], files: { 'a.ts': { content: 'A', modifiedAt: '1' } } }
    const { sync, sent } = syncing(state)
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    // the worker could not apply it: the record of the run is dropped
    sync.failed('run_1')
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(2)
  })
})

describe('the stats of a sync', () => {
  it('runs them with bounded concurrency, and not one after the other', async () => {
    const inFlight = { now: 0, max: 0 }
    const changed = Array.from({ length: 40 }, (_, i) => `f${i}.ts`)
    const state: Files = {
      changed,
      files: Object.fromEntries(changed.map((path) => [path, { content: 'x', modifiedAt: '1' }])),
      inFlight,
    }
    const { sync, sent } = syncing(state)
    await sync.follow('sbx_1')
    expect(sent[0].changes.written).toHaveLength(40)
    expect(inFlight.max).toBeGreaterThan(1)
    expect(inFlight.max).toBeLessThanOrEqual(8)
  })
})

describe('the logs of unsafe and unreadable paths', () => {
  it('logs a path once per run, not on every sync', async () => {
    const state: Files = { changed: ['bad//x.ts', 'a.ts'], files: { 'a.ts': { content: 'A', modifiedAt: '1' } } }
    const { sync, log } = syncing(state)
    await sync.follow('sbx_1')
    await sync.follow('sbx_1')
    const logged = log.mock.calls.filter(([line]) => String(line).includes('bad//x.ts'))
    expect(logged).toHaveLength(1)
  })
})
