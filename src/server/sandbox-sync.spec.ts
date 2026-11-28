import { mkdtempSync, readFileSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import type { Run } from './runs'
import type { SandboxFiles } from './sandbox-files'
import { SandboxSync } from './sandbox-sync'

const run = (id: string): Run =>
  ({
    id,
    owner: { iss: 'https://idp.corp', sub: 'alice' },
    state: 'up',
    source: { type: 'sandbox', id: 'sbx_1', repo: 'github.com/corp/shop', commit: 'c'.repeat(40), tree: 't1' },
    up: { services: ['web'], ttl: 1000, name: 'preview', endpoints: [] },
  }) as unknown as Run

// the files of a sandbox as its changes say them: `changed` are the paths that differ from the commit now
function sandboxFiles(state: { changed: { path: string; from?: string }[]; files: Record<string, string> }) {
  return {
    changes: async () =>
      state.changed.map((change) => ({ ...change, status: 'modified', additions: null, deletions: null })),
    stat: async (path: string) =>
      path in state.files ? { path, type: 'file', size: 1, exec: false, modifiedAt: '' } : undefined,
    raw: async (path: string) => ({ stat: { path }, content: Buffer.from(state.files[path]) }),
  } as unknown as SandboxFiles
}

describe('SandboxSync', () => {
  let staging: string
  beforeEach(() => {
    staging = mkdtempSync(join(tmpdir(), 'hammerkit-staging-'))
  })
  afterEach(() => {
    rmSync(staging, { recursive: true, force: true })
  })

  function syncing(state: Parameters<typeof sandboxFiles>[0], up: Run[], accept = () => true) {
    const sent: { run: string; changes: FileChanges }[] = []
    const sync = new SandboxSync({
      files: () => sandboxFiles(state),
      upOn: () => up,
      send: (id, changes) => {
        sent.push({ run: id, changes })
        return accept()
      },
      staging: (id) => join(staging, id),
      log: vi.fn(),
    })
    return { sync, sent }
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
    const state: Parameters<typeof sandboxFiles>[0] = {
      changed: [{ path: 'dirty.ts' }],
      files: { 'dirty.ts': 'dirty' },
    }
    const { sync, sent } = syncing(state, [run('run_1')])
    await sync.started(run('run_1'))
    state.changed = []
    state.files = {}
    await sync.follow('sbx_1')
    expect(sent[0].changes).toMatchObject({ written: [], deleted: ['dirty.ts'] })
  })

  it('keeps a batch the services did not take for the next one', async () => {
    const state = { changed: [{ path: 'a.ts' }], files: { 'a.ts': 'A' } }
    let accepted = false
    const { sync, sent } = syncing(state, [run('run_1')], () => accepted)
    await sync.follow('sbx_1')
    accepted = true
    state.changed = []
    await sync.follow('sbx_1')
    expect(sent.map((batch) => batch.changes.written)).toEqual([['a.ts'], ['a.ts']])
  })
})
