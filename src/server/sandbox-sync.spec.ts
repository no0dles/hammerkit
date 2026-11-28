import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  existsSync,
  mkdirSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import type { Run } from './runs'
import type { SandboxFiles } from './sandbox-files'
import { MAX_BATCH_BYTES, nextRetryMs, SandboxSync, unsafePath } from './sandbox-sync'

// the exec bit is a mode on Unix only: Windows reports every file as 0o666
const itUnix = process.platform === 'win32' ? it.skip : it

const run = (id: string, owner = { iss: 'https://idp.corp', sub: 'alice' }): Run =>
  ({
    id,
    owner,
    state: 'up',
    source: { type: 'sandbox', id: 'sbx_1', repo: 'github.com/corp/shop', commit: 'c'.repeat(40), tree: 't1' },
    up: { services: ['web'], ttl: 1000, name: 'preview', endpoints: [] },
  }) as unknown as Run

interface SandboxState {
  // the paths that differ from the commit now
  changed: { path: string; from?: string }[]
  // every file of the sandbox, with its content
  files: Record<string, string>
  // a size for a file that is not its content's length
  sizes?: Record<string, number>
  // files that can not be read
  unreadable?: string[]
  // the files with the exec bit
  execs?: string[]
  // the paths whose content was read, in order
  reads?: string[]
}

// the files of a sandbox as its changes and its tree say them
function sandboxFiles(state: SandboxState) {
  return {
    changes: async () =>
      state.changed.map((change) => ({ ...change, status: 'modified', additions: null, deletions: null })),
    stat: async (path: string) =>
      path in state.files
        ? {
            path,
            type: 'file',
            size: state.sizes?.[path] ?? 1,
            exec: state.execs?.includes(path) ?? false,
            modifiedAt: '',
          }
        : undefined,
    raw: async (path: string) => {
      state.reads?.push(path)
      if (state.unreadable?.includes(path)) {
        throw new Error('permission denied')
      }
      return { stat: { path }, content: Buffer.from(state.files[path]) }
    },
    tree: async () => ({
      path: '',
      entries: Object.keys(state.files).map((path) => ({ path, type: 'file' })),
      total: Object.keys(state.files).length,
      truncated: false,
      cursor: null,
    }),
  } as unknown as SandboxFiles
}

describe('unsafePath', () => {
  it('refuses a control character, an absolute path and a .. segment', () => {
    expect(unsafePath('a\nb.ts')).toBeDefined()
    expect(unsafePath('a\u0000b.ts')).toBeDefined()
    expect(unsafePath('/etc/passwd')).toBeDefined()
    expect(unsafePath('C:/x')).toBeDefined()
    expect(unsafePath('../x.ts')).toBeDefined()
    expect(unsafePath('src/../../x.ts')).toBeDefined()
    expect(unsafePath('./x.ts')).toBeDefined()
    expect(unsafePath('src/./x.ts')).toBeDefined()
    expect(unsafePath('')).toBeDefined()
  })

  it('accepts a relative path, even one with dots in its names', () => {
    expect(unsafePath('src/a..b/c.ts')).toBeUndefined()
    expect(unsafePath('.env')).toBeUndefined()
  })
})

describe('SandboxSync', () => {
  let staging: string
  beforeEach(() => {
    staging = mkdtempSync(join(tmpdir(), 'hammerkit-staging-'))
  })
  afterEach(() => {
    rmSync(staging, { recursive: true, force: true })
  })

  function syncing(state: SandboxState, up: Run[], accept = () => true, retryMs = 60_000) {
    const sent: { run: string; changes: FileChanges }[] = []
    const log = vi.fn()
    const sync = new SandboxSync({
      files: () => sandboxFiles(state),
      upOn: () => up,
      send: (id, changes) => {
        sent.push({ run: id, changes })
        return accept()
      },
      stagingRoot: staging,
      retryMs,
      log,
    })
    return { sync, sent, log }
  }

  it('sends the files that changed to each run that is up, and the paths that are gone', async () => {
    const state = { changed: [{ path: 'a.ts' }, { path: 'b.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    expect(sent[0].run).toBe('run_1')
    expect(sent[0].changes).toMatchObject({ written: ['a.ts'], deleted: ['b.ts'] })
    // the content is staged in a folder of the batch, which the services sync from
    expect(readFileSync(join(sent[0].changes.dir, 'a.ts'), 'utf8')).toBe('A')
    expect(existsSync(join(sent[0].changes.dir, 'b.ts'))).toBe(false)
  })

  it('sends nothing when nothing changed since the services last had the files', async () => {
    const state = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    // the worker applies the batch and removes it
    rmSync(join(staging, 'run_1'), { recursive: true, force: true })
    state.changed = []
    await sync.follow('sbx_1')
    // a file that is back at the commit is sent once more, so the services get it too
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(2)
  })

  it('sends nothing to a run that is not up, and sends to none without a service run on the sandbox', async () => {
    const state = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [])
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
  })

  it('sends what differed when the run started, once it changes back to the commit', async () => {
    // the copy the run started from holds a change the commit does not
    const state: SandboxState = { changed: [{ path: 'dirty.ts' }], files: { 'dirty.ts': 'dirty' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.started(run('run_1'))
    state.changed = []
    state.files = {}
    await sync.follow('sbx_1')
    expect(sent[0].changes).toMatchObject({ written: [], deleted: ['dirty.ts'] })
  })

  it('keeps a batch the services did not take for the next one, and removes what it staged', async () => {
    const state = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    let accepted = false
    const { sync, sent } = syncing(state, [run('run_1')], () => accepted)
    await sync.follow('sbx_1')
    // the services refused it: the staged folder of the batch is gone
    expect(existsSync(sent[0].changes.dir)).toBe(false)
    accepted = true
    state.changed = []
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
  })

  it('skips a path with a newline, a .. segment or a leading slash, and syncs the rest', async () => {
    const state = {
      changed: [{ path: 'bad\nname.ts' }, { path: '../escape.ts' }, { path: '/abs.ts' }, { path: 'good.ts' }],
      files: { 'bad\nname.ts': 'x', '../escape.ts': 'x', '/abs.ts': 'x', 'good.ts': 'G' },
    }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent[0].changes.written).toEqual(['good.ts'])
    expect(sent[0].changes.deleted).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('bad\\nname.ts'))
    expect(log).toHaveBeenCalledWith(expect.stringContaining('../escape.ts'))
  })

  it('skips a file that can not be read, and syncs the other files', async () => {
    const state = {
      changed: [{ path: 'locked.ts' }, { path: 'open.ts' }],
      files: { 'locked.ts': 'L', 'open.ts': 'O' },
      unreadable: ['locked.ts'],
    }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent[0].changes.written).toEqual(['open.ts'])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('locked.ts'))
  })

  it('sends every file of the sandbox to a run without a record of what it has', async () => {
    // a server that restarted has no baseline: a file reverted to the commit must be sent too
    const state = { changed: [], files: { 'a.ts': 'A', 'b.ts': 'B' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent[0].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
  })

  it('stages nothing and sends nothing for a batch over the size cap', async () => {
    const state = { changed: [{ path: 'huge.bin' }], files: { 'huge.bin': 'x' }, sizes: { 'huge.bin': 10 ** 12 } }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('alone are more than a batch takes'))
    // nothing of the batch is left
    expect(readdirOrEmpty(join(staging, 'run_1'))).toEqual([])
  })

  it('refuses a run set on more than one owner, and syncs nothing', async () => {
    const state = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent, log } = syncing(state, [run('run_1'), run('run_2', { iss: 'https://idp.corp', sub: 'bob' })])
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('more than one owner'))
  })

  it('queues one waiting batch per sandbox: a change before it starts is in it', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    const first = sync.follow('sbx_1')
    state.changed = [{ path: 'b.ts' }]
    state.files = { 'a.ts': 'A', 'b.ts': 'B' }
    const second = sync.follow('sbx_1')
    await Promise.all([first, second])
    expect(sent).toHaveLength(1)
    expect(sent[0].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
  })

  itUnix('stages an executable file with the exec bit, and any other file without it', async () => {
    const state: SandboxState = {
      changed: [{ path: 'run.sh' }, { path: 'a.ts' }],
      files: { 'run.sh': 'echo', 'a.ts': 'A' },
      execs: ['run.sh'],
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    const dir = sent[0].changes.dir
    expect(statSync(join(dir, 'run.sh')).mode & 0o777).toBe(0o755)
    expect(statSync(join(dir, 'a.ts')).mode & 0o777).toBe(0o644)
  })

  it('keeps one batch unapplied per run: a batch waits while the last one is still staged, and carries its paths', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    // the worker has not applied the first batch: its folder is still staged
    state.changed = [{ path: 'b.ts' }]
    state.files = { 'a.ts': 'A', 'b.ts': 'B' }
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    // the worker applied it, and removes the folder: the next batch carries a.ts and b.ts
    rmSync(join(staging, 'run_1'), { recursive: true, force: true })
    state.changed = []
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(2)
    expect(sent[1].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
  })

  it('sends the waiting changes by itself once the worker applied the batch, without another change', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')], () => true, 10)
    await sync.follow('sbx_1')
    state.changed = [{ path: 'b.ts' }]
    state.files = { 'a.ts': 'A', 'b.ts': 'B' }
    await sync.follow('sbx_1')
    rmSync(join(staging, 'run_1'), { recursive: true, force: true })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
  })

  it('sends only the changed files when the whole sandbox is over the cap, and records them as the baseline', async () => {
    const state: SandboxState = {
      changed: [{ path: 'a.ts' }],
      files: { 'big.bin': 'x', 'a.ts': 'A' },
      sizes: { 'big.bin': MAX_BATCH_BYTES + 1 },
    }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts']])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('may be stale'))
    // the record is the changed paths now, so the next batch does not try the whole tree again
    rmSync(join(staging, 'run_1'), { recursive: true, force: true })
    state.changed = [{ path: 'c.ts' }]
    state.files = { ...state.files, 'c.ts': 'C' }
    await sync.follow('sbx_1')
    expect(sent[1].changes.written.sort()).toEqual(['a.ts', 'c.ts'])
  })

  it('takes a batch that is never applied away after five minutes, and sends a fresh one', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    // a batch the worker never removes, staged ten minutes ago
    const stuck = join(staging, 'run_1', '99')
    mkdirSync(join(stuck, 'files'), { recursive: true })
    writeFileSync(join(stuck, 'deleted'), '')
    const old = new Date(Date.now() - 10 * 60 * 1000)
    utimesSync(stuck, old, old)
    utimesSync(join(staging, 'run_1'), old, old)
    await sync.follow('sbx_1')
    expect(existsSync(stuck)).toBe(false)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('was not applied'))
    expect(sent).toHaveLength(1)
    expect(sent[0].changes.written).toEqual(['a.ts'])
  })

  it('backs off the retry of a pending batch, doubling up to ten seconds', () => {
    expect(nextRetryMs(undefined, 500)).toBe(500)
    expect(nextRetryMs(500, 500)).toBe(1000)
    expect(nextRetryMs(4000, 500)).toBe(8000)
    expect(nextRetryMs(8000, 500)).toBe(10_000)
    expect(nextRetryMs(10_000, 500)).toBe(10_000)
  })

  it('stops the retries of a pending batch when it is closed', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')], () => true, 10)
    await sync.follow('sbx_1')
    state.changed = [{ path: 'b.ts' }]
    state.files = { 'a.ts': 'A', 'b.ts': 'B' }
    await sync.follow('sbx_1')
    sync.close()
    rmSync(join(staging, 'run_1'), { recursive: true, force: true })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(sent).toHaveLength(1)
  })

  it('reads nothing of a batch over the cap, but of the changed files when it falls back to them', async () => {
    const state: SandboxState = {
      changed: [{ path: 'a.ts' }],
      files: { 'big.bin': 'x', 'a.ts': 'A' },
      sizes: { 'big.bin': MAX_BATCH_BYTES + 1 },
      reads: [],
    }
    const { sync } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(state.reads).toEqual(['a.ts'])
  })

  it('logs once per run that the changed files alone are over the cap, and records them as the baseline', async () => {
    const state: SandboxState = {
      changed: [{ path: 'huge.bin' }],
      files: { 'huge.bin': 'x' },
      sizes: { 'huge.bin': MAX_BATCH_BYTES + 1 },
    }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    state.changed = [{ path: 'huge.bin' }, { path: 'other.bin' }]
    state.files = { 'huge.bin': 'x', 'other.bin': 'y' }
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
    const overCap = log.mock.calls.filter(([line]) => String(line).includes('alone are more than a batch takes'))
    expect(overCap).toHaveLength(1)
  })

  it('forget removes what was staged for a run, and sweep removes the staging root', async () => {
    const state = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync } = syncing(state, [run('run_1')], () => false)
    mkdirSync(join(staging, 'run_1', '3'), { recursive: true })
    writeFileSync(join(staging, 'run_1', '3', 'x'), 'x')
    await sync.forget('run_1')
    expect(existsSync(join(staging, 'run_1'))).toBe(false)
    mkdirSync(join(staging, 'run_2'))
    await sync.sweep()
    expect(existsSync(staging)).toBe(false)
  })
})

function readdirOrEmpty(path: string): string[] {
  return existsSync(path) ? readdirSync(path) : []
}
