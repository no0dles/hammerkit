import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { RunExecutor, RunRegistry } from './runs'
import { FileRunStore } from './run-store'

const alice = { iss: 'https://idp.corp', sub: 'alice' }
const sandbox = 'sbx_gQG2IOLhrECejrl2'
const spec = {
  definition: 'sha256:' + 'a'.repeat(64),
  tasks: ['shell'],
  accounts: [] as string[],
  source: {
    type: 'sandbox' as const,
    id: sandbox,
    repo: 'github.com/corp/payments',
    commit: 'c'.repeat(40),
    tree: 't',
  },
  options: {},
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

// an executor that runs until its signal aborts, then settles as an executor does on a cancel
function settling() {
  const contexts: { signal: AbortSignal }[] = []
  const executor: RunExecutor = {
    execute: (_run, context) =>
      new Promise<void>((_resolve, reject) => {
        contexts.push({ signal: context.signal })
        context.signal.addEventListener('abort', () => reject(new Error('the run was cancelled')))
      }),
  }
  return { executor, contexts }
}

// Guards the registry part only: a run resumed after a restart, stopped, ends cancelled and frees
// its sandbox once its execute settles. It does not guard the runner or the worker hanging on a
// cancel (sandbox-runner.spec.ts and run-worker.spec.ts do); the executor here settles at once.
describe('the registry of a run resumed after a restart, then stopped', () => {
  let directory: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'runs-resume-stop-'))
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('ends cancelled and frees its sandbox', async () => {
    const store = new FileRunStore(directory)
    const before = new RunRegistry({ executor: settling().executor, store })
    const run = before.submit(alice, spec)
    await tick()
    expect(before.get(alice, run.id)?.state).toBe('running')
    // the server stops: the run is detached and written down
    await before.close()

    const next = settling()
    const after = new RunRegistry({ executor: next.executor, store })
    await after.restore()
    await tick()
    expect(after.get(alice, run.id)?.state).toBe('running')
    expect(after.get(alice, run.id)?.cancelling).toBeUndefined()
    expect(next.contexts).toHaveLength(1)

    after.cancel(alice, run.id)
    await tick()
    expect(after.get(alice, run.id)?.state).toBe('cancelled')
    expect(after.holder(sandbox)).toBeUndefined()
    await after.close()
  })
})
