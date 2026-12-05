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

// an executor that records the class each execution of a run gets, and runs until its signal aborts
function recording() {
  const classes: (string | null | undefined)[] = []
  const executor: RunExecutor = {
    execute: (run, context) =>
      new Promise<void>((_resolve, reject) => {
        classes.push(run.priorityClass)
        context.signal.addEventListener('abort', () => reject(new Error('the run was cancelled')))
      }),
  }
  return { executor, classes }
}

describe('the priority class of a run', () => {
  let directory: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'run-priority-'))
  })
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('is decided when the run starts, and kept by the run through a restart', async () => {
    const store = new FileRunStore(directory)
    const before = recording()
    const first = new RunRegistry({
      executor: before.executor,
      store,
      priorityClassOf: (run) => (run.owner.sub === 'alice' ? 'hk-high' : undefined),
    })
    const run = first.submit(alice, spec)
    await tick()
    expect(before.classes).toEqual(['hk-high'])
    await first.close()

    // the server restarts with a class that would now say otherwise: the run keeps its own
    const after = recording()
    const second = new RunRegistry({ executor: after.executor, store, priorityClassOf: () => 'hk-low' })
    await second.restore()
    await tick()
    expect(after.classes).toEqual(['hk-high'])
    expect(second.get(alice, run.id)?.priorityClass).toBe('hk-high')
    second.cancel(alice, run.id)
    await tick()
    await second.close()
  })

  it('is none for a run whose owner has no class, and gets the class of its owner once it resumes', async () => {
    const store = new FileRunStore(directory)
    const before = recording()
    const first = new RunRegistry({ executor: before.executor, store, priorityClassOf: () => undefined })
    const run = first.submit(alice, spec)
    await tick()
    expect(before.classes).toEqual([null])
    await first.close()

    // started before the server had classes: the next start or resume gives it one
    const after = recording()
    const second = new RunRegistry({ executor: after.executor, store, priorityClassOf: () => 'hk-high' })
    await second.restore()
    await tick()
    expect(after.classes).toEqual(['hk-high'])
    expect(second.get(alice, run.id)?.priorityClass).toBe('hk-high')
    second.cancel(alice, run.id)
    await tick()
    await second.close()
  })

  it('drops a stored class the operator removed from the list, so its pods take none on resume', async () => {
    const store = new FileRunStore(directory)
    const before = recording()
    const first = new RunRegistry({ executor: before.executor, store, priorityClassOf: () => 'hk-high' })
    const run = first.submit(alice, spec)
    await tick()
    expect(before.classes).toEqual(['hk-high'])
    await first.close()

    // hk-high is no longer listed: the run takes none, and is not given another class on this resume
    const after = recording()
    const second = new RunRegistry({
      executor: after.executor,
      store,
      priorityClassOf: () => 'hk-low',
      priorityClassListed: (name) => name === 'hk-low',
    })
    await second.restore()
    await tick()
    expect(after.classes).toEqual([null])
    expect(second.get(alice, run.id)?.priorityClass).toBeNull()
    second.cancel(alice, run.id)
    await tick()
    await second.close()
  })
})
