import { describe, expect, it, vi } from 'vitest'
import { Parser, ReadEntry } from 'tar'
import type { FileChanges } from '../runtime/runtime'
import type { Run } from './runs'
import type { SandboxFiles } from './sandbox-files'
import { MAX_BATCH_BYTES, SandboxSync, unsafePath } from './sandbox-sync'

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
  // when each file was last written: a write changes it, so a sync sees the file as new
  mtimes?: Record<string, string>
  // a size for a file that is not its content's length
  sizes?: Record<string, number>
  // files that can not be read
  unreadable?: string[]
  // the files with the exec bit
  execs?: string[]
}

// the files of a sandbox as its changes and its stat say them
function sandboxFiles(state: SandboxState) {
  return {
    changes: async () =>
      state.changed.map((change) => ({ ...change, status: 'modified', additions: null, deletions: null })),
    stat: async (path: string) =>
      path in state.files
        ? {
            path,
            type: 'file',
            size: state.sizes?.[path] ?? state.files[path].length,
            exec: state.execs?.includes(path) ?? false,
            modifiedAt: state.mtimes?.[path] ?? '',
          }
        : undefined,
    raw: async (path: string) => {
      if (state.unreadable?.includes(path)) {
        throw new Error('permission denied')
      }
      return { stat: { path }, content: Buffer.from(state.files[path]) }
    },
  } as unknown as SandboxFiles
}

// the entries of a batch's archive, with their mode and content
async function entriesOf(archive: Buffer): Promise<{ path: string; mode: number; content: string }[]> {
  const entries: { path: string; mode: number; content: string }[] = []
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry: ReadEntry) => {
        const chunks: Buffer[] = []
        entry.on('data', (chunk: Buffer) => chunks.push(chunk))
        entry.on('end', () =>
          entries.push({ path: entry.path, mode: entry.mode ?? 0, content: Buffer.concat(chunks).toString('utf8') })
        )
      },
    })
    parser.on('end', () => resolve())
    parser.on('error', reject)
    parser.end(archive)
  })
  return entries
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
  function syncing(state: SandboxState, up: Run[], accept = () => true) {
    const sent: { run: string; changes: FileChanges }[] = []
    const log = vi.fn()
    const sync = new SandboxSync({
      files: () => sandboxFiles(state),
      upOn: () => up,
      send: (id, changes) => {
        sent.push({ run: id, changes })
        return accept()
      },
      log,
    })
    return { sync, sent, log }
  }

  it('sends the changed files of a batch with their content, and the paths that are gone', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }, { path: 'b.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    expect(sent[0].run).toBe('run_1')
    expect(sent[0].changes).toMatchObject({ written: ['a.ts'], deleted: ['b.ts'], restart: false })
    expect(await entriesOf(sent[0].changes.archive)).toEqual([{ path: 'a.ts', mode: 0o644, content: 'A' }])
  })

  it('sends only the files that changed since the last sync, not every file that differs from the commit', async () => {
    const state: SandboxState = {
      changed: [{ path: 'a.ts' }, { path: 'b.ts' }],
      files: { 'a.ts': 'A', 'b.ts': 'B' },
      mtimes: { 'a.ts': '1', 'b.ts': '1' },
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent[0].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
    // the agent edits b.ts only
    state.files['b.ts'] = 'B2'
    state.mtimes = { 'a.ts': '1', 'b.ts': '2' }
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(2)
    expect(sent[1].changes.written).toEqual(['b.ts'])
    expect(await entriesOf(sent[1].changes.archive)).toEqual([{ path: 'b.ts', mode: 0o644, content: 'B2' }])
  })

  it('sends nothing when nothing changed since the last sync', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' }, mtimes: { 'a.ts': '1' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
  })

  it('removes a file that is gone, once', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' }, mtimes: { 'a.ts': '1' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    state.files = {}
    await sync.follow('sbx_1')
    expect(sent[1].changes).toMatchObject({ written: [], deleted: ['a.ts'] })
    // still in the changes of the sandbox, but the services have it removed already
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(2)
  })

  it('sends a file that changes back to the commit once, so the services get the commit again', async () => {
    // the copy the run started from holds a change the commit does not
    const state: SandboxState = {
      changed: [{ path: 'dirty.ts' }],
      files: { 'dirty.ts': 'dirty' },
      mtimes: { 'dirty.ts': '1' },
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.started(run('run_1'))
    state.changed = []
    state.files = {}
    await sync.follow('sbx_1')
    expect(sent[0].changes).toMatchObject({ written: [], deleted: ['dirty.ts'] })
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
  })

  it('sends the full set of changed files once to a run without a record, after a restart of the server', async () => {
    // the server started since the run did: nothing is known of what the services have
    const state: SandboxState = {
      changed: [{ path: 'a.ts' }, { path: 'b.ts' }],
      files: { 'a.ts': 'A', 'b.ts': 'B' },
      mtimes: { 'a.ts': '1', 'b.ts': '1' },
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent[0].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    state.files['a.ts'] = 'A2'
    state.mtimes = { 'a.ts': '2', 'b.ts': '1' }
    await sync.follow('sbx_1')
    expect(sent[1].changes.written).toEqual(['a.ts'])
  })

  it('sends a batch again with the next sync when the services did not take it', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' }, mtimes: { 'a.ts': '1' } }
    let accepted = false
    const { sync, sent } = syncing(state, [run('run_1')], () => accepted)
    await sync.follow('sbx_1')
    accepted = true
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
  })

  it('skips a path with a newline, a .. segment or a leading slash, and syncs the rest', async () => {
    const state: SandboxState = {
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
    const state: SandboxState = {
      changed: [{ path: 'locked.ts' }, { path: 'open.ts' }],
      files: { 'locked.ts': 'L', 'open.ts': 'O' },
      unreadable: ['locked.ts'],
    }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent[0].changes.written).toEqual(['open.ts'])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('locked.ts'))
  })

  it('sends a batch over the caps in parts, each under the cap, so that every file reaches the services', async () => {
    // each file is over half the cap: two of them never share a part
    const half = Math.floor(MAX_BATCH_BYTES / 2) + 1
    const state: SandboxState = {
      changed: [{ path: 'a.bin' }, { path: 'b.bin' }, { path: 'c.bin' }],
      files: { 'a.bin': 'A', 'b.bin': 'B', 'c.bin': 'C' },
      sizes: { 'a.bin': half, 'b.bin': half, 'c.bin': half },
      mtimes: { 'a.bin': '1', 'b.bin': '1', 'c.bin': '1' },
    }
    const { sync, sent, log } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.bin'], ['b.bin'], ['c.bin']])
    expect(await entriesOf(sent[1].changes.archive)).toEqual([{ path: 'b.bin', mode: 0o644, content: 'B' }])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('gets them in 3 parts'))
    // the services have every file now: the next sync sends nothing
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(3)
  })

  it('puts the gone paths in the first part, and keeps the parts under the file cap', async () => {
    const state: SandboxState = {
      changed: [{ path: 'gone.ts' }, { path: 'a.ts' }, { path: 'b.ts' }],
      files: { 'a.ts': 'A', 'b.ts': 'B' },
      mtimes: { 'a.ts': '1', 'b.ts': '1' },
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(sent).toHaveLength(1)
    expect(sent[0].changes).toMatchObject({ written: ['a.ts', 'b.ts'], deleted: ['gone.ts'] })
  })

  it('sends the parts in order, and records none of them when the services refuse one', async () => {
    const half = Math.floor(MAX_BATCH_BYTES / 2) + 1
    const state: SandboxState = {
      changed: [{ path: 'a.bin' }, { path: 'b.bin' }],
      files: { 'a.bin': 'A', 'b.bin': 'B' },
      sizes: { 'a.bin': half, 'b.bin': half },
      mtimes: { 'a.bin': '1', 'b.bin': '1' },
    }
    // the first part is taken, the second is refused
    let calls = 0
    const { sync, sent } = syncing(state, [run('run_1')], () => ++calls !== 2)
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.bin'], ['b.bin']])
    // neither is recorded as sent: the next batch has both parts again
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.bin'], ['b.bin'], ['a.bin'], ['b.bin']])
  })

  it('refuses a run set on more than one owner, and syncs nothing', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent, log } = syncing(state, [run('run_1'), run('run_2', { iss: 'https://idp.corp', sub: 'bob' })])
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining('more than one owner'))
  })

  it('queues one waiting batch per sandbox: a change before it starts is in it', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    const first = sync.follow('sbx_1')
    // a.ts is still changed when the second batch starts, and b.ts is changed too
    state.changed = [{ path: 'a.ts' }, { path: 'b.ts' }]
    state.files = { 'a.ts': 'A', 'b.ts': 'B' }
    const second = sync.follow('sbx_1')
    await Promise.all([first, second])
    expect(sent).toHaveLength(1)
    expect(sent[0].changes.written.sort()).toEqual(['a.ts', 'b.ts'])
  })

  it('keeps the exec bit of a file in its archive, and writes any other file without it', async () => {
    const state: SandboxState = {
      changed: [{ path: 'run.sh' }, { path: 'a.ts' }],
      files: { 'run.sh': 'echo', 'a.ts': 'A' },
      execs: ['run.sh'],
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    expect(await entriesOf(sent[0].changes.archive)).toEqual([
      { path: 'run.sh', mode: 0o755, content: 'echo' },
      { path: 'a.ts', mode: 0o644, content: 'A' },
    ])
  })

  it('sends a file edited again after its batch once more, with its new mtime', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' }, mtimes: { 'a.ts': '1' } }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.follow('sbx_1')
    state.files['a.ts'] = 'A2'
    state.mtimes = { 'a.ts': '2' }
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
  })

  it('refuses nothing for a run that is not up: it sends to none', async () => {
    const state: SandboxState = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    const { sync, sent } = syncing(state, [])
    await sync.follow('sbx_1')
    expect(sent).toEqual([])
  })
})
