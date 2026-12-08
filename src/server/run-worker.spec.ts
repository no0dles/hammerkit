import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { basename, join, relative, sep } from 'path'
import { extract } from 'tar'
import { PassThrough, Writable } from 'stream'
import { createTestCase } from '../testing/test-case'
import { memoryStream } from '../testing/test-streams'
import { runProgram } from '../run-program'
import {
  describeFailures,
  failedTasks,
  getLogEvent,
  getRunNetwork,
  getRunnerCommands,
  readInput,
  cleanupTimeoutMs,
  removeCommandsOfRun,
  workerInputSchema,
  WorkerMessage,
  taskCauses,
  taskCommands,
  workerMain,
} from './run-worker'
import { recordExecution } from '../planner/work-item-executions'
import { WorkTask } from '../planner/work-task'
import { WorkTree } from '../planner/work-tree'
import { limitNetwork, parseWorkNetwork } from '../planner/work-network'
import { NetworkSchema } from '../schema/network-schema'
import { hostEnvs } from '../testing/host-env'
import { removeRunCommands } from '../kubernetes/sandbox-runner'

vi.mock('../kubernetes/sandbox-runner', async (original) => ({
  ...(await original<typeof import('../kubernetes/sandbox-runner')>()),
  removeRunCommands: vi.fn(async () => undefined),
}))

function sink(): { stream: Writable; messages: () => WorkerMessage[] } {
  const chunks: string[] = []
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(chunk.toString())
        callback()
      },
    }),
    messages: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)),
  }
}

describe('workerMain', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hammerkit-worker-'))
    writeFileSync(
      join(directory, '.hammerkit.yaml'),
      'tasks:\n  hello:\n    cmds: [echo hello-from-the-run]\n  broken:\n    cmds: [exit 3]\n'
    )
  })

  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  async function run(input: unknown) {
    const stdin = new PassThrough()
    stdin.end(typeof input === 'string' ? input : JSON.stringify(input))
    const out = sink()
    await workerMain(stdin, out.stream, hostEnvs(), directory, new AbortController())
    return out.messages()
  }

  const base = {
    entry: '',
    tasks: ['hello'],
    options: { cache: 'none' as const },
    accounts: [],
    catalog: { providers: {}, accounts: {} },
  }

  it('reports the output and the tasks of the run, and how it ended', async () => {
    const messages = await run({ ...base, entry: join(directory, '.hammerkit.yaml') })
    expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: true })
    const events = messages.flatMap((m) => (m.kind === 'event' ? [m.event] : []))
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'hello', state: 'running' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'hello', state: 'succeeded' }))
    expect(events.map((e) => (e.type === 'log' ? e.text : '')).join('')).toContain('hello-from-the-run')
  })

  it('says which task failed, and that a failure is not a cancellation', async () => {
    const messages = await run({ ...base, tasks: ['broken'], entry: join(directory, '.hammerkit.yaml') })
    expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: false, error: 'broken failed' })
  })

  it('refuses a task that reads through a symbolic link of the checkout, before anything runs', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'hammerkit-worker-outside-'))
    try {
      writeFileSync(join(outside, 'token'), 'server token')
      mkdirSync(join(directory, 'data'))
      symlinkSync(outside, join(directory, 'data', 'link'), 'junction')
      writeFileSync(
        join(directory, '.hammerkit.yaml'),
        'tasks:\n  hello:\n    cmds: [echo hello-from-the-run]\n  leak:\n    deps: [hello]\n    src: [data/link/token]\n    cmds: [cat data/link/token]\n'
      )
      const messages = await run({ ...base, tasks: ['leak'], entry: join(directory, '.hammerkit.yaml') })
      expect(messages[messages.length - 1]).toEqual({
        kind: 'result',
        ok: false,
        error: 'leak: src data/link/token goes through the symbolic link data/link',
      })
      expect(messages.filter((m) => m.kind === 'event')).toEqual([])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('reports the exit code of a failed task and how long it ran', async () => {
    const messages = await run({ ...base, tasks: ['broken'], entry: join(directory, '.hammerkit.yaml') })
    const events = messages.flatMap((m) => (m.kind === 'event' ? [m.event] : []))
    expect(events).toContainEqual({
      type: 'task',
      task: 'broken',
      state: 'failed',
      exitCode: 3,
      durationMs: expect.any(Number),
      // the command that failed, as it ran
      commands: [{ startedAt: expect.any(String), finishedAt: expect.any(String) }],
    })
  })

  it('says why a task ran, and when it came from the cache', async () => {
    // the process of a run finds its caches through its environment, as the server sets it
    const cache = mkdtempSync(join(tmpdir(), 'hammerkit-worker-cache-'))
    vi.stubEnv('HAMMERKIT_DIR', cache)
    writeFileSync(
      join(directory, '.hammerkit.yaml'),
      [
        'caches:',
        `  default: { method: checksum, backend: { type: local, path: ${JSON.stringify(join(cache, 'backend'))} } }`,
        'tasks:',
        '  build:',
        '    src: [input.txt]',
        '    cmds: [echo built]',
        '',
      ].join('\n')
    )
    writeFileSync(join(directory, 'input.txt'), 'one')
    try {
      const once = async () => {
        const stdin = new PassThrough()
        stdin.end(
          JSON.stringify({
            ...base,
            tasks: ['build'],
            options: { cache: 'checksum' },
            entry: join(directory, '.hammerkit.yaml'),
          })
        )
        const out = sink()
        await workerMain(stdin, out.stream, hostEnvs(), directory, new AbortController())
        return out.messages().flatMap((m) => (m.kind === 'event' && m.event.type === 'task' ? [m.event] : []))
      }
      expect(await once()).toContainEqual({
        type: 'task',
        task: 'build',
        state: 'succeeded',
        durationMs: expect.any(Number),
        causes: ['never cached'],
        commands: [{ startedAt: expect.any(String), finishedAt: expect.any(String) }],
      })
      expect(await once()).toContainEqual({
        type: 'task',
        task: 'build',
        state: 'cached',
        durationMs: expect.any(Number),
      })
    } finally {
      vi.unstubAllEnvs()
      rmSync(cache, { recursive: true, force: true })
    }
  })

  const taskEvents = (messages: WorkerMessage[]) =>
    messages.flatMap((m) => (m.kind === 'event' && m.event.type === 'task' ? [m.event] : []))

  it('calls the tasks after a failed one cancelled, and never running', async () => {
    writeFileSync(
      join(directory, '.hammerkit.yaml'),
      'tasks:\n  a:\n    cmds: [exit 3]\n  b:\n    deps: [a]\n    cmds: [echo b]\n'
    )
    const events = taskEvents(await run({ ...base, tasks: ['b'], entry: join(directory, '.hammerkit.yaml') }))
    expect(events).toContainEqual(expect.objectContaining({ task: 'a', state: 'failed', exitCode: 3 }))
    expect(events.filter((e) => e.task === 'b')).toEqual([{ type: 'task', task: 'b', state: 'cancelled' }])
  })

  it('reports a dependency no task needed as skipped, without a duration', async () => {
    const cache = mkdtempSync(join(tmpdir(), 'hammerkit-worker-cache-'))
    vi.stubEnv('HAMMERKIT_DIR', cache)
    writeFileSync(
      join(directory, '.hammerkit.yaml'),
      [
        'caches:',
        `  default: { method: checksum, backend: { type: local, path: ${JSON.stringify(join(cache, 'backend'))} } }`,
        'tasks:',
        '  a:',
        '    src: [a.txt]',
        '    cmds: [echo a]',
        '  b:',
        '    deps: [a]',
        '    src: [b.txt]',
        '    cmds: [echo b]',
        '',
      ].join('\n')
    )
    writeFileSync(join(directory, 'a.txt'), 'a')
    writeFileSync(join(directory, 'b.txt'), 'b')
    try {
      const input = { ...base, tasks: ['b'], options: { cache: 'checksum' }, entry: join(directory, '.hammerkit.yaml') }
      expect(taskEvents(await run(input))).toContainEqual(expect.objectContaining({ task: 'a', state: 'succeeded' }))
      // b comes from the cache, so nothing needs a
      const events = taskEvents(await run(input))
      expect(events).toContainEqual(expect.objectContaining({ task: 'b', state: 'cached' }))
      expect(events.filter((e) => e.task === 'a')).toEqual([{ type: 'task', task: 'a', state: 'skipped' }])
    } finally {
      vi.unstubAllEnvs()
      rmSync(cache, { recursive: true, force: true })
    }
  })

  it('says when the input is not a run', async () => {
    const messages = await run('{"tasks": "build"}')
    expect(messages).toEqual([{ kind: 'result', ok: false, error: expect.stringContaining('could not be read') }])
    expect(await run('not json')).toEqual([
      { kind: 'result', ok: false, error: expect.stringContaining('could not be read') },
    ])
  })

  it('appends the arguments to the last command of the task', async () => {
    writeFileSync(join(directory, '.hammerkit.yaml'), 'tasks:\n  say:\n    cmds: [echo]\n')
    const messages = await run({
      ...base,
      tasks: ['say'],
      options: { ...base.options, args: ['from-the-arguments'] },
      entry: join(directory, '.hammerkit.yaml'),
    })
    expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: true })
    const text = messages.map((m) => (m.kind === 'event' && m.event.type === 'log' ? m.event.text : '')).join('')
    expect(text).toContain('from-the-arguments')
  })

  it('runs a task with arguments uncached, unless the run names a cache method', async () => {
    // a source of its own, so no cache entry of an earlier test run matches
    writeFileSync(join(directory, 'input.txt'), directory)
    writeFileSync(join(directory, '.hammerkit.yaml'), 'tasks:\n  say:\n    src: [input.txt]\n    cmds: [echo said]\n')
    const states = async (options: Record<string, unknown>) => {
      const messages = await run({ ...base, tasks: ['say'], options, entry: join(directory, '.hammerkit.yaml') })
      expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: true })
      return messages.flatMap((m) => (m.kind === 'event' && m.event.type === 'task' ? [m.event.state] : []))
    }
    // what a run without arguments caches, a run with them does not take, nor store
    expect(await states({})).toContain('succeeded')
    expect(await states({})).toEqual(['cached'])
    expect(await states({ args: ['x'] })).toContain('succeeded')
    expect(await states({ args: ['x'] })).toContain('succeeded')
    // a method named in the run keeps the caching
    expect(await states({ args: ['y'], cache: 'checksum' })).toContain('succeeded')
    expect(await states({ args: ['y'], cache: 'checksum' })).toEqual(['cached'])
  })

  it('holds the run to the network ceiling of the server', async () => {
    // a local task can not be limited, so the ceiling refuses it before it starts
    const messages = await run({ ...base, network: 'none', entry: join(directory, '.hammerkit.yaml') })
    expect(messages[messages.length - 1]).toEqual({
      kind: 'result',
      ok: false,
      error: expect.stringContaining("can't limit the network of the local task hello"),
    })
    expect(messages.some((m) => m.kind === 'event' && m.event.type === 'task')).toBe(false)
  })

  it('holds a run on a sandbox to the lower of the two ceilings, combined in the process', async () => {
    const messages = await run({
      ...base,
      network: 'open',
      sandboxNetwork: 'none',
      entry: join(directory, '.hammerkit.yaml'),
    })
    expect(messages[messages.length - 1]).toEqual({
      kind: 'result',
      ok: false,
      error: expect.stringContaining('--network none needs every task in a container'),
    })
    const runs: NetworkSchema = { allow: ['*.corp.com', 'registry.npmjs.org'] }
    const sandbox: NetworkSchema = { allow: ['vault.corp.com:8200', '*.npmjs.org'] }
    expect(getRunNetwork({ network: runs })).toEqual(parseWorkNetwork(runs))
    expect(getRunNetwork({ sandboxNetwork: sandbox })).toEqual(parseWorkNetwork(sandbox))
    // the combination itself, with whatever it marks, not a build file's `network` written from it
    const combined = getRunNetwork({ network: runs, sandboxNetwork: sandbox })
    expect(combined).toEqual(limitNetwork(parseWorkNetwork(sandbox), parseWorkNetwork(runs)))
    expect(combined).toMatchObject({ type: 'allow', hosts: ['registry.npmjs.org', 'vault.corp.com:8200'] })
    // each name is allowed by one list only through a pattern: the run keeps both off private addresses
    expect(combined).toMatchObject({ publicOnly: ['registry.npmjs.org', 'vault.corp.com:8200'] })
  })

  it('says when the build file has no such task', async () => {
    const messages = await run({ ...base, tasks: ['nope'], entry: join(directory, '.hammerkit.yaml') })
    expect(messages[messages.length - 1]).toMatchObject({ kind: 'result', ok: false })
  })

  // Windows runs local tasks through PowerShell, with no portable way in this fixture to write
  // files and pass on an exit code, and a host with local tasks keeps no outputs anyway: the
  // Linux runs cover these
  describe.skipIf(process.platform === 'win32')('artifacts', () => {
    let artifacts: string

    beforeEach(() => {
      artifacts = join(directory, '..', `${basename(directory)}-artifacts`)
      // a test that writes screenshots and videos, and its cache, and ends with this code: a node
      // script, as a shell command (mkdir -p, echo >) does not run the same on every platform
      writeFileSync(
        join(directory, 'make.js'),
        [
          "const { mkdirSync, writeFileSync } = require('fs')",
          "mkdirSync('app/screenshots/tour', { recursive: true })",
          "mkdirSync('app/videos', { recursive: true })",
          "mkdirSync('app/.cache', { recursive: true })",
          "writeFileSync('app/screenshots/tour/home.png', 'shot')",
          "writeFileSync('app/videos/tour.mp4', 'film')",
          "writeFileSync('app/.cache/data', 'cached')",
          'process.exit(Number(process.argv[2]))',
          '',
        ].join('\n')
      )
      // the node of the test by its path: a Windows runner's PATH has no node, and PowerShell runs
      // a quoted path only behind `&` (as executor.spec's meet does)
      const node = `${process.platform === 'win32' ? '& ' : ''}'${process.execPath}'`
      const e2e = (name: string, code: number) => [
        `  ${name}:`,
        '    generates:',
        '      - { path: app/screenshots, export: always }',
        '      - { path: app/videos, export: true }',
        '      - app/.cache',
        '    cmds:',
        `      - ${JSON.stringify(`${node} make.js ${code}`)}`,
      ]
      writeFileSync(
        join(directory, '.hammerkit.yaml'),
        ['tasks:', ...e2e('e2e', 0), ...e2e('e2e-failing', 3), ''].join('\n')
      )
    })

    afterEach(() => rmSync(artifacts, { recursive: true, force: true }))

    // the files of each archive the run kept, by the path they are kept at, with their content
    async function readKept(): Promise<{ manifest: any; files: Record<string, string> }> {
      const manifest = JSON.parse(readFileSync(join(artifacts, 'artifacts.json'), 'utf8'))
      const files: Record<string, string> = {}
      for (const output of manifest.outputs) {
        const into = mkdtempSync(join(tmpdir(), 'hammerkit-worker-kept-'))
        try {
          await extract({ file: join(artifacts, output.file), cwd: into })
          for (const file of readdirSync(into, { recursive: true, withFileTypes: true })) {
            if (file.isFile()) {
              const path = join(file.parentPath, file.name)
              files[relative(into, path).split(sep).join('/')] = readFileSync(path, 'utf8').trim()
            }
          }
        } finally {
          rmSync(into, { recursive: true, force: true })
        }
      }
      return { manifest, files }
    }

    it('keeps what the tasks export, by its path in the project, and nothing they only generate', async () => {
      const messages = await run({
        ...base,
        tasks: ['e2e'],
        entry: join(directory, '.hammerkit.yaml'),
        artifacts: { directory: artifacts, maxBytes: 1024 * 1024 },
      })
      expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: true })
      const { manifest, files } = await readKept()
      expect(manifest.outputs).toEqual([
        { task: 'e2e', path: 'app/screenshots', file: expect.any(String), bytes: expect.any(Number) },
        { task: 'e2e', path: 'app/videos', file: expect.any(String), bytes: expect.any(Number) },
      ])
      expect(manifest.left).toEqual([])
      expect(files).toEqual({ 'app/screenshots/tour/home.png': 'shot', 'app/videos/tour.mp4': 'film' })
    })

    it('keeps of a task that failed what it exports always, and still says how the run ended', async () => {
      const messages = await run({
        ...base,
        tasks: ['e2e-failing'],
        entry: join(directory, '.hammerkit.yaml'),
        artifacts: { directory: artifacts, maxBytes: 1024 * 1024 },
      })
      expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: false, error: 'e2e-failing failed' })
      const { manifest, files } = await readKept()
      expect(manifest.outputs.map((output: any) => output.path)).toEqual(['app/screenshots'])
      expect(files).toEqual({ 'app/screenshots/tour/home.png': 'shot' })
    })

    it('leaves out an output that takes the run over its limit, and says so', async () => {
      await run({
        ...base,
        tasks: ['e2e'],
        entry: join(directory, '.hammerkit.yaml'),
        // an archive of one small file is more than 10 bytes
        artifacts: { directory: artifacts, maxBytes: 10 },
      })
      const { manifest } = await readKept()
      expect(manifest.outputs).toEqual([])
      expect(manifest.left).toEqual([
        { task: 'e2e', path: 'app/screenshots', reason: expect.stringMatching(/^more than the 10B a run keeps/) },
        { task: 'e2e', path: 'app/videos', reason: expect.stringMatching(/^more than the 10B a run keeps/) },
      ])
    })

    it('keeps nothing without being asked to', async () => {
      await run({ ...base, tasks: ['e2e'], entry: join(directory, '.hammerkit.yaml') })
      expect(existsSync(artifacts)).toBe(false)
    })
  })
})

describe('getLogEvent', () => {
  const context = { type: 'task' as const, name: 'lib:build' }
  const date = new Date()

  it('passes on where the log of a pod got to with a line of it', () => {
    const cursor = { container: 'containerd://abc', at: '2026-11-22T10:00:00.000000000', count: 1 }
    expect(getLogEvent({ type: 'console', console: 'stdout', message: 'hello', date, context, cursor })).toEqual({
      type: 'log',
      task: 'lib:build',
      stream: 'stdout',
      text: 'hello',
      cursor,
    })
    expect(getLogEvent({ type: 'console', console: 'stderr', message: 'oops', date, context })).toEqual({
      type: 'log',
      task: 'lib:build',
      stream: 'stderr',
      text: 'oops',
    })
  })

  it('says what went wrong, and nothing of the rest of the status', () => {
    expect(getLogEvent({ type: 'status', level: 'warn', message: 'slow', date, context })).toEqual({
      type: 'log',
      task: 'lib:build',
      stream: 'stderr',
      text: 'slow',
    })
    expect(getLogEvent({ type: 'status', level: 'info', message: 'done', date, context })).toBeUndefined()
  })
})

describe('getRunnerCommands', () => {
  const record = { task: 'shell', step: 0, execution: 1, stdout: 4, stderr: 1 }

  it('hands the commands in a runner what the run started before, and reports how far the log holds them', () => {
    const events: unknown[] = []
    const outputs = { ['a'.repeat(24)]: record }
    const commands = getRunnerCommands({ resumed: { outputs } }, (event) => events.push(event))
    expect(commands.resumed).toEqual(outputs)
    // the task goes on with the execution it was at
    expect(commands.executions.get('shell')).toBe(1)
    commands.reached?.('b'.repeat(24), { ...record, stdout: 7, done: true })
    expect(events).toEqual([{ type: 'output', command: 'b'.repeat(24), ...record, stdout: 7, done: true }])
    // a run that did not resume starts its commands
    const fresh = getRunnerCommands({}, () => undefined)
    expect(fresh.resumed).toBeUndefined()
    expect(fresh.executions.size).toBe(0)
  })

  it('takes the commands of a run that resumed as the registry keeps them only', () => {
    const input = { entry: 'x', tasks: [], options: {}, accounts: [], catalog: { providers: {}, accounts: {} } }
    const parses = (outputs: unknown) => workerInputSchema.safeParse({ ...input, resumed: { outputs } }).success
    expect(parses({ ['a'.repeat(24)]: record })).toBe(true)
    expect(parses({ ['a'.repeat(24)]: { ...record, stdout: -1 } })).toBe(false)
    expect(parses({ ['a'.repeat(24)]: { ...record, stdout: 1.5 } })).toBe(false)
    expect(parses({ ['a'.repeat(24)]: { stdout: 1, stderr: 0 } })).toBe(false)
    // not the name of a command's directory
    expect(parses({ '../x': record })).toBe(false)
    expect(
      parses(Object.fromEntries(Array.from({ length: 1001 }, (_, i) => [i.toString(16).padStart(24, '0'), record])))
    ).toBe(false)
  })
})

describe('removeCommandsOfRun', () => {
  const kubernetes = {
    type: 'kubernetes' as const,
    namespace: 'caller',
    httpRoutes: [],
    networkPolicyEnforced: true,
    server: {
      run: 'run_1',
      namespace: 'hammerkit',
      pools: [],
      providers: {},
      accounts: {},
      workspace: { root: '/runs/run_1', claim: 'c', subPath: 'files', label: 'abc', runner: true as const },
    },
  }
  const record = { task: 'shell', step: 0, execution: 0, stdout: 0, stderr: 0 }
  const outputs = { ['a'.repeat(24)]: record }
  const base = {
    entry: join(tmpdir(), 'nowhere', '.hammerkit.yaml'),
    tasks: ['nope'],
    options: {},
    accounts: [],
    catalog: { providers: {}, accounts: {} },
    kubernetes,
    resumed: { outputs },
  }

  beforeEach(() => vi.mocked(removeRunCommands).mockClear())

  it('kills and removes the commands of a run that ended, cleaning up after them', async () => {
    const events: unknown[] = []
    await removeCommandsOfRun(
      { kubernetes },
      getRunnerCommands({ resumed: { outputs } }, () => undefined),
      (e) => events.push(e)
    )
    expect(removeRunCommands).toHaveBeenCalledWith(expect.anything(), 'caller', 'abc', 'run_1', { clean: true })
    // nothing to remove of a run that started none
    vi.mocked(removeRunCommands).mockClear()
    await removeCommandsOfRun(
      { kubernetes },
      getRunnerCommands({}, () => undefined),
      () => undefined
    )
    expect(removeRunCommands).not.toHaveBeenCalled()
  })

  it('says what it could not remove, and the run ends as it did', async () => {
    vi.mocked(removeRunCommands).mockRejectedValueOnce(new Error('the runner did not answer'))
    const events: any[] = []
    await removeCommandsOfRun(
      { kubernetes },
      getRunnerCommands({ resumed: { outputs } }, () => undefined),
      (e) => events.push(e)
    )
    expect(events).toEqual([
      expect.objectContaining({
        type: 'log',
        stream: 'stderr',
        text: 'what the commands of the run left in the sandbox could not be removed: the runner did not answer',
      }),
    ])
  })

  it('removes them when the run ends while the server is there, and leaves them when the server went', async () => {
    const ended = async (serverStays: boolean) => {
      const stdin = new PassThrough()
      stdin.write(`${JSON.stringify(base)}\n`)
      if (!serverStays) {
        // the server is gone (killed): the next one resumes the run and takes its commands up
        stdin.end()
      }
      const out = sink()
      await workerMain(stdin, out.stream, hostEnvs(), tmpdir(), new AbortController())
      stdin.end()
      return out.messages()
    }
    const stays = await ended(true)
    expect(stays[stays.length - 1]).toMatchObject({ kind: 'result', ok: false })
    expect(removeRunCommands).toHaveBeenCalledTimes(1)
    vi.mocked(removeRunCommands).mockClear()
    const gone = await ended(false)
    expect(gone[gone.length - 1]).toMatchObject({ kind: 'result', ok: false })
    expect(removeRunCommands).not.toHaveBeenCalled()
  })

  it.each([
    ['never settles', () => new Promise<void>(() => undefined)],
    ['settles', () => Promise.resolve()],
  ])('ends the run when it is cancelled and its commands are removed, which %s', async (_name, removal) => {
    // the cleanup after a cancel waits on the cluster, which may not answer
    vi.mocked(removeRunCommands).mockImplementationOnce(removal as any)
    const stdin = new PassThrough()
    stdin.write(`${JSON.stringify({ ...base, cleanupTimeoutMs: 1000 })}\n`)
    stdin.write('cancel\n')
    const out = sink()
    const ended = workerMain(stdin, out.stream, hostEnvs(), tmpdir(), new AbortController()).then(() => 'ended')
    const outcome = await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve('hung'), 5000))])
    stdin.end()
    expect(outcome).toBe('ended')
  })

  it('reads the cleanup limit of the environment as a plain integer from 1 s to 10 min, else 60 s', () => {
    expect(cleanupTimeoutMs(undefined)).toBe(60_000)
    expect(cleanupTimeoutMs('')).toBe(60_000)
    expect(cleanupTimeoutMs('abc')).toBe(60_000)
    expect(cleanupTimeoutMs('1.5')).toBe(60_000)
    expect(cleanupTimeoutMs('999')).toBe(60_000)
    expect(cleanupTimeoutMs('600001')).toBe(60_000)
    expect(cleanupTimeoutMs('1000')).toBe(1000)
    expect(cleanupTimeoutMs('600000')).toBe(600_000)
  })

  it('says that the cluster did not answer in time, and does not wait for it longer', async () => {
    vi.mocked(removeRunCommands).mockImplementationOnce(() => new Promise(() => undefined))
    const events: any[] = []
    await removeCommandsOfRun(
      { kubernetes, cleanupTimeoutMs: 50 },
      getRunnerCommands({ resumed: { outputs } }, () => undefined),
      (e) => events.push(e)
    )
    expect(events).toEqual([
      expect.objectContaining({
        type: 'log',
        stream: 'stderr',
        text: 'what the commands of the run left in the sandbox could not be removed: the cluster did not answer in 50 ms',
      }),
    ])
  })
})

describe('taskCauses', () => {
  it('names at most 20 causes of a cache miss, masked and cut short', () => {
    const causes = Array.from({ length: 25 }, (_, i) => `src/file-${i}.txt changed, token secret-${i}`)
    causes[0] = 'x'.repeat(5000)
    const result = taskCauses(causes, (text) => text.replace(/secret-\d+/g, '***'))
    expect(result.causes).toHaveLength(21)
    expect(result.causes?.[0]).toHaveLength(2048)
    expect(result.causes?.[1]).toBe('src/file-1.txt changed, token ***')
    expect(result.causes?.[20]).toBe('… and 5 more')
  })

  it('leaves the causes out when there are none', () => {
    expect(taskCauses(undefined, (text) => text)).toEqual({})
    expect(taskCauses([], (text) => text)).toEqual({})
  })
})

describe('taskCommands', () => {
  it('says when the commands of a task ran, the first 50', () => {
    const task = { name: 'build' } as WorkTask
    const at = (s: number) => new Date(Date.UTC(2026, 10, 14, 10, 0, s))
    recordExecution(task, at(5), at(30))
    // a clock that went back says nothing
    recordExecution(task, at(40), at(35))
    expect(taskCommands(task)).toEqual({
      commands: [{ startedAt: '2026-11-14T10:00:05.000Z', finishedAt: '2026-11-14T10:00:30.000Z' }],
    })
    for (let i = 0; i < 60; i++) {
      recordExecution(task, at(31), at(32))
    }
    expect(taskCommands(task).commands).toHaveLength(50)
  })

  it('leaves the commands out when the runtime said nothing', () => {
    expect(taskCommands({ name: 'cached' } as WorkTask)).toEqual({})
  })
})

describe('describeFailures', () => {
  const item = (name: string, current: object, errors: string[] = []) => ({
    name,
    state: { current },
    status: {
      *read() {
        yield { level: 'info', message: 'starting' }
        for (const message of errors) {
          yield { level: 'error', message }
        }
      },
    },
  })

  it('names the services and tasks that failed, why, masked, and leaves out the ones stopped for them', () => {
    const workTree = {
      services: {
        web: item('web', { type: 'error', errorMessage: 'service web can not become ready, token secret-1' }),
        db: item('db', { type: 'canceled' }),
        cache: item('cache', { type: 'end', reason: 'crash' }),
        nginx: item('nginx', { type: 'end', reason: 'crash' }, ['first', 'service nginx did not pass its healthcheck']),
      },
      tasks: {
        migrate: item('migrate', { type: 'crash', exitCode: 3 }),
        seed: item('seed', { type: 'error', errorMessage: 'the secret db could not be read' }),
        lint: item('lint', { type: 'completed' }),
      },
    } as unknown as WorkTree
    expect(describeFailures(workTree, (text) => text.replace(/secret-\d+/g, '***'))).toEqual([
      'web: service web can not become ready, token ***',
      'cache: it stopped on its own',
      'nginx: service nginx did not pass its healthcheck',
      'migrate: exit code 3',
      'seed: the secret db could not be read',
    ])
  })
})

describe('failedTasks', () => {
  const task = (name: string, type: string) => ({ name, state: { current: { type } } })
  const tree = (requested: string[], tasks: ReturnType<typeof task>[]) =>
    ({ services: {}, tasks: Object.fromEntries(tasks.map((t) => [t.name, t])), requested }) as unknown as WorkTree

  it('names the named tasks that failed', () => {
    const workTree = tree(
      ['lint', 'test', 'e2e'],
      [task('lint', 'completed'), task('test', 'crash'), task('e2e', 'error')]
    )
    expect(failedTasks(workTree, 'lint, test, e2e')).toBe('test, e2e')
  })

  it('names the dependency that failed when no named task did', () => {
    const workTree = tree(
      ['test', 'lint'],
      [task('install', 'crash'), task('test', 'canceled'), task('lint', 'canceled')]
    )
    expect(failedTasks(workTree, 'test, lint')).toBe('install')
  })

  it('keeps the name of the run for one task, or when none failed', () => {
    expect(failedTasks(tree(['test'], [task('install', 'crash'), task('test', 'canceled')]), 'test')).toBe('test')
    expect(failedTasks(tree(['test', 'lint'], [task('test', 'canceled')]), 'test, lint')).toBe('test, lint')
  })
})

describe('workerMain cancel', () => {
  let directory: string

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hammerkit-worker-'))
    writeFileSync(join(directory, '.hammerkit.yaml'), 'tasks:\n  slow:\n    cmds: [echo started, sleep 30]\n')
  })

  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('stops the run when the server writes cancel after it', async () => {
    const stdin = new PassThrough()
    const out = sink()
    const input = {
      entry: join(directory, '.hammerkit.yaml'),
      tasks: ['slow'],
      options: { cache: 'none' },
      accounts: [],
      catalog: { providers: {}, accounts: {} },
    }
    // the server keeps the standard input open after the run
    stdin.write(`${JSON.stringify(input)}\n`)
    const started = Date.now()
    const done = workerMain(stdin, out.stream, hostEnvs(), directory, new AbortController())
    while (!JSON.stringify(out.messages()).includes('started') && Date.now() - started < 30_000) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    stdin.write('cancel\n')
    await done
    const messages = out.messages()
    expect(messages[messages.length - 1]).toEqual({ kind: 'result', ok: false, error: 'the run was cancelled' })
    expect(Date.now() - started).toBeLessThan(25_000)
  })
})

describe('hammerkit server-run', () => {
  it('is the command the server starts: the run on stdin, the report on stdout', async () => {
    await createTestCase('server-run-command', {
      '.hammerkit.yaml': 'tasks:\n  hello:\n    cmds: [echo said-hello]\n',
    }).setup(async (cwd, environment) => {
      const stdin = new PassThrough()
      stdin.end(
        JSON.stringify({
          entry: join(cwd, '.hammerkit.yaml'),
          tasks: ['hello'],
          options: { cache: 'none' },
          accounts: [],
          catalog: { providers: {}, accounts: {} },
        })
      )
      const spy = vi.spyOn(process, 'stdin', 'get').mockReturnValue(stdin as unknown as typeof process.stdin)
      try {
        const out = memoryStream()
        environment.stdout = out.stream
        // what the server hands the process; a copy of process.env loses its case-insensitive
        // keys on Windows, where PATH is `Path`
        environment.processEnvs = hostEnvs()
        await runProgram(environment, ['hammerkit', 'server-run'], true)
        const lines = out
          .read()
          .split('\n')
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line))
        expect(lines[lines.length - 1]).toEqual({ kind: 'result', ok: true })
        expect(JSON.stringify(lines)).toContain('said-hello')
      } finally {
        spy.mockRestore()
      }
    })
  })
})

describe('the input of the process of a run', () => {
  it('says when it ends before the run, as when the server is gone, and not when the run closes it', async () => {
    const gone = new PassThrough()
    const cancel = vi.fn()
    const reader = readInput(gone, cancel)
    gone.write('{"run":1}\n')
    expect(await reader.input).toBe('{"run":1}')
    const ended = vi.fn()
    reader.onEnd(ended)
    gone.end()
    await new Promise((resolve) => setImmediate(resolve))
    expect(ended).toHaveBeenCalledTimes(1)
    expect(cancel).not.toHaveBeenCalled()

    const done = new PassThrough()
    const own = readInput(done, cancel)
    done.write('{"run":2}\ncancel\n')
    await own.input
    await new Promise((resolve) => setImmediate(resolve))
    expect(cancel).toHaveBeenCalledTimes(1)
    const later = vi.fn()
    own.onEnd(later)
    own.close()
    expect(later).not.toHaveBeenCalled()
  })
})
