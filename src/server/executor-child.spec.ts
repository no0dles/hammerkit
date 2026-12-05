import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { spawn } from 'child_process'
import { HostExecutor } from './executor'
import type { WorkerInput } from './run-worker'
import type { RunContext } from './runs'

// The process of a run is a child of the server: these tests run it with a fake child, so the
// wait on the worker, the group kill and the pipes can be checked without a process.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  return { ...actual, spawn: vi.fn() }
})

const POSIX = process.platform !== 'win32'
const EXIT_GRACE_MS = 2_000
const RESULT_EXIT_MS = 10_000

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  })
}

// lets the lines written to the stdout reach the server's reader
const flush = () => new Promise((resolve) => setImmediate(resolve))

describe('HostExecutor runInProcess', () => {
  let child: ReturnType<typeof fakeChild>
  let emitted: unknown[]
  let killed: () => unknown[][]

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    child = fakeChild()
    vi.mocked(spawn).mockReturnValue(child as any)
    emitted = []
    const groupKills = vi.spyOn(process, 'kill').mockImplementation(() => true)
    killed = () => groupKills.mock.calls
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // runs the worker through the executor, as a run does
  function run() {
    const controller = new AbortController()
    const context = {
      emit: (event: unknown) => emitted.push(event),
      signal: controller.signal,
      detached: () => false,
    } as unknown as RunContext
    const executor = new HostExecutor({} as any) as any
    return executor.runInProcess(
      ['hammerkit', 'server-run'],
      {} as WorkerInput,
      '/',
      {},
      context,
      controller.signal,
      false,
      'run_1'
    ) as Promise<void>
  }

  const line = (message: unknown) => `${JSON.stringify(message)}\n`

  it.runIf(POSIX)(
    'ends the wait after the grace when the worker exited and its stdio stays open, killing its group',
    async () => {
      const settled = run().catch((e: Error) => e)
      child.stdout.write(line({ kind: 'event', event: { type: 'log', task: 'a', stream: 'stdout', text: 'before' } }))
      await flush()
      child.emit('exit', 0, null)
      vi.advanceTimersByTime(EXIT_GRACE_MS)
      const error = await settled
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('the process of the run stopped (code 0)')
      // the group of the worker, its children included, is killed; the pipes are closed
      expect(killed()).toContainEqual([-4242, 'SIGKILL'])
      expect(child.stdout.destroyed).toBe(true)
      expect(child.stderr.destroyed).toBe(true)
      expect(child.stdin.destroyed).toBe(true)
      // nothing is emitted once the run settled
      const count = emitted.length
      child.stdout.emit(
        'data',
        Buffer.from(line({ kind: 'event', event: { type: 'log', task: 'a', stream: 'stdout', text: 'after' } }))
      )
      vi.advanceTimersByTime(RESULT_EXIT_MS)
      await flush()
      expect(emitted).toHaveLength(count)
    }
  )

  it.runIf(POSIX)('kills the worker group after RESULT_EXIT_MS when it said its result and does not exit', async () => {
    const settled = run()
    child.stdout.write(line({ kind: 'result', ok: true }))
    await flush()
    vi.advanceTimersByTime(RESULT_EXIT_MS - 1)
    expect(killed()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(killed()).toContainEqual([-4242, 'SIGKILL'])
    // the kill ends the process: its close settles the run with the result it said
    child.emit('exit', null, 'SIGKILL')
    child.emit('close', null, 'SIGKILL')
    await expect(settled).resolves.toBeUndefined()
  })

  it.runIf(POSIX)(
    'ends at the close of a worker that exits with its stdio closed, without any group kill',
    async () => {
      const settled = run()
      child.stdout.write(line({ kind: 'result', ok: true }))
      await flush()
      child.emit('exit', 0, null)
      child.emit('close', 0, null)
      await expect(settled).resolves.toBeUndefined()
      vi.advanceTimersByTime(RESULT_EXIT_MS + EXIT_GRACE_MS)
      expect(killed()).toEqual([])
      expect(child.stdout.destroyed).toBe(false)
    }
  )
})
