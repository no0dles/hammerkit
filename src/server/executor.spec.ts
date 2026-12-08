import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { environmentMock } from '../executer/environment-mock'
import { DefinitionStore } from './definitions'
import {
  cacheNamespace,
  HostExecutor,
  HostExecutorOptions,
  removeServiceRunVolumes,
  serviceRunScopes,
  volumeScope,
} from './executor'
import { workerInputSchema } from './run-worker'
import { HOST_ENV_ALLOW } from '../testing/host-env'
import { getSecretCatalog } from './server-config'
import { PlanContext } from './run-plan'
import { runEnvironment } from './run-environment'
import { Run, RunEventData, RunRegistry } from './runs'
import { parseLogQuery, readLogs } from './run-logs'
import { RepoAccess } from './repo-access'
import { TEST_WORKER } from '../testing/worker'
import { ServerConfig, serverConfigSchema } from './server-config'
import { SandboxRegistry } from './sandboxes'
import { HostSandboxStorage } from './sandbox-storage'
import { NetworkSchema } from '../schema/network-schema'

// fs.promises.rm of the path set here fails the way Windows refuses a directory in use
const removal = vi.hoisted(() => ({ refused: undefined as string | undefined }))
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    rm: (path: string, options?: Parameters<typeof actual.rm>[1]) =>
      path === removal.refused
        ? Promise.reject(Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: 'EBUSY' }))
        : actual.rm(path, options),
  }
})

// a run process that tells the network it was asked to run with. The input is the first line;
// the server keeps the standard input open for a cancel.
const tellingWorker = (key: string) => [
  process.execPath,
  '-e',
  [
    'let text = ""',
    'process.stdin.on("data", (chunk) => {',
    '  text += chunk',
    '  if (!text.includes("\\n")) return',
    `  const network = JSON.stringify(JSON.parse(text.split("\\n")[0]).${key})`,
    '  console.log(JSON.stringify({ kind: "event", event: { type: "log", task: "t", stream: "stdout", text: network } }))',
    '  console.log(JSON.stringify({ kind: "result", ok: true }))',
    '  process.exit(0)',
    '})',
  ].join('\n'),
]
const TELLING_WORKER = tellingWorker('network')

const alice = { iss: 'https://idp.corp', sub: 'alice' }
const REPO = 'git.test/corp/payments'

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
  })
}

describe('HostExecutor', () => {
  let root: string
  let repository: string
  let store: DefinitionStore
  let executor: HostExecutor
  let options: HostExecutorOptions
  let runs: string
  let commit: string

  const config = (): ServerConfig =>
    serverConfigSchema.parse({
      issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
      runs: { env: { allow: HOST_ENV_ALLOW } },
      sources: [{ match: 'git.test/corp/*' }],
      secretProviders: {
        echo: { command: [process.execPath, '-e', 'process.stdout.write(process.argv[1])', '{{ref}}'] },
      },
      accounts: {
        ci: { providers: { echo: { env: {} } } },
        prod: { providers: { echo: { env: {} } } },
      },
    })

  const planning = (serverConfig: ServerConfig, envs: { [key: string]: string | undefined }): PlanContext => ({
    environment: {
      ...environmentMock(root),
      processEnvs: runEnvironment(serverConfig, envs),
      hosted: { catalog: getSecretCatalog(serverConfig) },
    },
    policy: { envs: serverConfig.runs.env.allow },
  })

  async function publish(files: { [path: string]: string }, entry = '.hammerkit.yaml'): Promise<string> {
    const { version } = await store.publish({ entry, files }, alice)
    return version.hash
  }

  const run = (hash: string, patch: Partial<Run> = {}): Run => ({
    id: 'run_test',
    owner: alice,
    state: 'running',
    createdAt: new Date().toISOString(),
    definition: hash,
    tasks: ['build'],
    accounts: [],
    source: { type: 'ref', repo: REPO, ref: 'main', commit },
    options: {},
    ...patch,
  })

  async function execute(r: Run, signal = new AbortController().signal) {
    const events: RunEventData[] = []
    const error = await executor.execute(r, { emit: (e) => events.push(e), signal }).then(
      () => undefined,
      (e: Error) => e
    )
    return { events, error }
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-executor-'))
    repository = join(root, 'repository')
    runs = join(root, 'runs')
    mkdirSync(repository)
    git(repository, 'init', '--quiet', '--initial-branch=main')
    // what the repository says its build file is does not matter, the published one runs
    writeFileSync(join(repository, '.hammerkit.yaml'), 'tasks:\n  build:\n    cmds: [echo from-the-repository]\n')
    writeFileSync(join(repository, 'input.txt'), 'hello')
    git(repository, 'add', '.')
    git(repository, 'commit', '--quiet', '-m', 'one')
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    const serverConfig = config()
    const serverEnvs = { ...process.env, SECRET_OF_SERVER: 'x' }
    const hosted = planning(serverConfig, serverEnvs)
    store = new DefinitionStore(join(root, 'definitions'), hosted.environment, { policy: hosted.policy })
    await store.load()
    options = {
      definitions: store,
      planning: hosted,
      repos: new RepoAccess(serverConfig, hosted.environment, { url: () => repository }),
      directory: runs,
      cache: join(root, 'cache'),
      worker: TEST_WORKER,
      // longer than any test waits: a run that stops in a test stopped on its cancel
      stopGraceMs: 60_000,
    }
    executor = new HostExecutor(options)
  })

  afterEach(() => {
    removal.refused = undefined
    rmSync(root, { recursive: true, force: true })
  })

  it('runs the published tasks on the code of the ref and reports them', async () => {
    const hash = await publish({
      '.hammerkit.yaml': 'tasks:\n  build:\n    cmds:\n      - cat input.txt\n      - echo published\n',
    })
    const { events, error } = await execute(run(hash))
    expect(error).toBeUndefined()
    const logs = events.filter((e) => e.type === 'log').map((e) => (e as any).text)
    expect(logs.join('\n')).toContain('hello')
    expect(logs.join('\n')).toContain('published')
    expect(logs.join('\n')).not.toContain('from-the-repository')
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'running' }))
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' }))
    // what came before the tasks: the checkout, then the process reading the build file
    const phases = events.flatMap((e) => (e.type === 'phase' ? [e] : []))
    expect(phases.map((phase) => phase.phase)).toEqual(['source', 'plan'])
    for (const phase of phases) {
      expect(Date.parse(phase.finishedAt)).toBeGreaterThanOrEqual(Date.parse(phase.startedAt))
    }
    expect(Date.parse(phases[1].startedAt)).toBeGreaterThanOrEqual(Date.parse(phases[0].finishedAt) - 50)
  })

  it('does not hand its own environment to the commands', async () => {
    const hash = await publish({
      '.hammerkit.yaml': 'tasks:\n  build:\n    cmds:\n      - echo "[$SECRET_OF_SERVER]"\n',
    })
    const { events, error } = await execute(run(hash))
    expect(error).toBeUndefined()
    const text = events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')
    expect(text).toContain('[]')
    expect(text).not.toContain('[x]')
  })

  it('reads the secrets of a task as the account the run was admitted for, and masks them', async () => {
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:the-token-value", account: ci, env: TOKEN }',
        '    cmds:',
        '      - echo "token=$TOKEN"',
        '',
      ].join('\n'),
    })
    const { events, error } = await execute(run(hash, { accounts: ['ci'] }))
    expect(error).toBeUndefined()
    const text = events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')
    expect(text).toContain('token=')
    expect(text).not.toContain('the-token-value')
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' }))
  })

  it('masks secrets in the results of a run and in its log', async () => {
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:the-token-value", account: ci, env: TOKEN }',
        '    cmds:',
        `      - echo "out=${process.platform === 'win32' ? '$env:TOKEN' : '$TOKEN'}"`,
        '      - exit 1',
        '',
      ].join('\n'),
    })
    const registry = new RunRegistry({ executor })
    const { id } = registry.submit(alice, { ...run(hash, { accounts: ['ci'] }) })
    const ended = await registry.wait(alice, id, 40_000)
    expect(ended?.state).toBe('failed')
    expect(ended?.results?.build).toMatchObject({ status: 'failed', lastLog: expect.arrayContaining(['out=***']) })
    const logs = registry.logs(alice, id)
    if (!logs) {
      throw new Error('the owner reads the log of the run')
    }
    const page = readLogs(logs.events, logs.index, parseLogQuery(new URLSearchParams('grep=out=')), false)
    expect(page.lines.map((l) => l.text)).toEqual(['out=***'])
    expect(JSON.stringify(ended)).not.toContain('the-token-value')
    expect(JSON.stringify(logs.events)).not.toContain('the-token-value')
    await registry.close()
  })

  it('refuses a run that would use an account it was not admitted for, before anything starts', async () => {
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:x", account: prod, env: TOKEN }',
        '    cmds: [echo started]',
        '',
      ].join('\n'),
    })
    const { events, error } = await execute(run(hash, { accounts: ['ci'] }))
    expect(error?.message).toBe('the run would use prod, which it was not admitted for')
    expect(events).toEqual([])
    expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
  })

  it('refuses a run that would read an entry it was not admitted for, before anything starts', async () => {
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:x", account: ci, env: TOKEN }',
        '    cmds: [echo started]',
        '',
      ].join('\n'),
    })
    const { events, error } = await execute(run(hash, { accounts: ['ci'], entries: { ci: ['echo:other'] } }))
    expect(error?.message).toBe('the run would read echo:x as ci, which it was not admitted for')
    expect(events).toEqual([])
    expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
  })

  it('reads the entries of a secret the run was admitted for', async () => {
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:the-token-value", account: ci, env: TOKEN }',
        '    cmds: [echo "token=$TOKEN"]',
        '',
      ].join('\n'),
    })
    const { events, error } = await execute(run(hash, { accounts: ['ci'], entries: { ci: ['echo:the-token-value'] } }))
    expect(error).toBeUndefined()
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' }))
  })

  it('checks a run submitted without stored entries against the list of its account, before anything starts', async () => {
    const listed = new HostExecutor({
      ...options,
      planning: {
        ...options.planning,
        policy: { ...options.planning.policy, accountEntries: { ci: ['echo:allowed-*'] } },
      },
    })
    const execution = (hash: string) => {
      const events: RunEventData[] = []
      return listed
        .execute(run(hash, { accounts: ['ci'] }), { emit: (e) => events.push(e), signal: new AbortController().signal })
        .then(
          () => ({ events, error: undefined }),
          (error: Error) => ({ events, error })
        )
    }
    const outside = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:x", account: ci, env: TOKEN }',
        '    cmds: [echo started]',
        '',
      ].join('\n'),
    })
    const refused = await execution(outside)
    expect(refused.error?.message).toContain('the account ci does not allow echo:x')
    expect(refused.events).toEqual([])
    const inside = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:allowed-token", account: ci, env: TOKEN }',
        '    cmds: [echo started]',
        '',
      ].join('\n'),
    })
    expect((await execution(inside)).error).toBeUndefined()
  })

  it('checks a run stored without its entries against its owner, as they are now, before anything starts', async () => {
    const owned = new HostExecutor({
      ...options,
      ownerRefusal: (_run, entries) =>
        entries.ci?.includes('echo:x')
          ? 'its owner alice may no longer run it: they may not read echo:x as ci'
          : undefined,
    })
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:x", account: ci, env: TOKEN }',
        '    cmds: [echo started]',
        '',
      ].join('\n'),
    })
    const events: RunEventData[] = []
    const error = await owned
      .execute(run(hash, { accounts: ['ci'] }), { emit: (e) => events.push(e), signal: new AbortController().signal })
      .then(
        () => undefined,
        (e: Error) => e
      )
    expect(error?.message).toBe('its owner alice may no longer run it: they may not read echo:x as ci')
    expect(events).toEqual([])
  })

  it('appends the arguments of the run to the last command of its task', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo first, cat]\n' })
    const { events, error } = await execute(run(hash, { options: { args: ['input.txt'] } }))
    expect(error).toBeUndefined()
    expect(events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')).toContain('hello')
  })

  it('refuses arguments for a task that reads secrets, before anything starts', async () => {
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    secrets:',
        '      - { from: "echo:x", account: ci, env: TOKEN }',
        '    cmds: [echo started]',
        '',
      ].join('\n'),
    })
    const { events, error } = await execute(run(hash, { accounts: ['ci'], options: { args: ['$TOKEN'] } }))
    expect(error?.message).toBe(
      'build reads the secret TOKEN, it takes no arguments on a server: an argument could make it print them'
    )
    expect(events).toEqual([])
  })

  it('refuses arguments for a task whose dependency reads secrets, before anything starts', async () => {
    // the dependency writes the secret into its outputs, and `rev` would print it past the masking
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  login:',
        '    secrets:',
        '      - { from: "echo:s3cr3t-value", account: ci, env: TOKEN }',
        `    cmds: ["node -e \\"require('fs').writeFileSync('token.txt', process.env.TOKEN)\\""]`,
        '    generates: [token.txt]',
        '  sh:',
        '    deps: [login]',
        '    cmds: [sh -c]',
        '',
      ].join('\n'),
    })
    const { events, error } = await execute(
      run(hash, { tasks: ['sh'], accounts: ['ci'], options: { args: ['rev token.txt'] } })
    )
    expect(error?.message).toBe(
      'sh takes no arguments on a server: login in its run reads the secret TOKEN, and an argument could make sh print what login hands on'
    )
    expect(events).toEqual([])
    expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
  })

  it('hands runs.network to the process of the run, and refuses what reaches more', async () => {
    const limited: PlanContext = {
      ...options.planning,
      policy: { ...options.planning.policy, network: { type: 'allow', hosts: ['registry.npmjs.org'] } },
    }
    const network = new DefinitionStore(join(root, 'limited'), limited.environment, { policy: limited.policy })
    const yaml = (setting: string) =>
      `tasks:\n  build:\n    image: node:22\n    network: ${setting}\n    cmds: [npm ci]\n`
    const { version } = await network.publish(
      { entry: '.hammerkit.yaml', files: { '.hammerkit.yaml': yaml('none') } },
      alice
    )
    const telling = new HostExecutor({
      ...options,
      definitions: network,
      planning: limited,
      worker: TELLING_WORKER,
    })
    const events: RunEventData[] = []
    await telling.execute(run(version.hash), { emit: (e) => events.push(e), signal: new AbortController().signal })
    expect(events).toContainEqual({
      type: 'log',
      task: 't',
      stream: 'stdout',
      text: JSON.stringify({ allow: ['registry.npmjs.org'] }),
    })

    // a version published before the server limited its runs does not run with more
    const open = await publish({ '.hammerkit.yaml': yaml('open') })
    const before = new HostExecutor({ ...options, planning: limited })
    const refused = await before
      .execute(run(open), { emit: () => undefined, signal: new AbortController().signal })
      .then(
        () => undefined,
        (e: Error) => e
      )
    expect(refused?.message).toContain('build: asks for network open, more than this server allows')
  })

  it('hands the cache credential to the process of a run only when the server trusts it to push', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo]\n' })
    const credential = { repository: 'ghcr.io/corp/cache', username: 'ci', password: 'secret-token' }
    const read = async (key: string, cachePush: () => typeof credential | null, runOptions: Run['options'] = {}) => {
      const telling = new HostExecutor({ ...options, worker: tellingWorker(key), cachePush })
      const events: RunEventData[] = []
      await telling.execute(run(hash, { options: runOptions }), {
        emit: (e) => events.push(e),
        signal: new AbortController().signal,
      })
      return events
    }
    const said = (text: unknown) => ({ type: 'log', task: 't', stream: 'stdout', text: JSON.stringify(text) })

    // a run that is not trusted to push is handed no credential, and its options are the caller's
    expect(await read('cachePush ?? null', () => null)).toContainEqual(said(null))
    expect(await read('options', () => null, { cacheReadOnly: true })).toContainEqual(said({ cacheReadOnly: true }))
    // a trusted run is handed the server's credential for the registry it pushes to
    expect(await read('cachePush ?? null', () => credential)).toContainEqual(said(credential))
  })

  it("hands the run's volume scope to the process of the run", async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo]\n' })
    const telling = new HostExecutor({ ...options, worker: tellingWorker('volumeScope') })
    const events: RunEventData[] = []
    await telling.execute(run(hash), { emit: (e) => events.push(e), signal: new AbortController().signal })
    expect(events).toContainEqual({
      type: 'log',
      task: 't',
      stream: 'stdout',
      text: JSON.stringify(volumeScope(run(hash), options.directory)),
    })
  })

  it('gives a service run docker volumes of its own, which go when it ends but not while it sleeps', async () => {
    const service = (id: string) =>
      ({ ...run('sha256:x'), id, up: { services: ['db'], ttl: 1, name: 'n', endpoints: [] } }) as Run
    const scope = volumeScope(service('run_aaaaaaaaaaaaaaaa'), '/srv/a')
    expect(scope).toMatch(/^up-[0-9a-f]{8}-[0-9a-f]{24}$/)
    // the process of the run takes it, as a scope of a run of tasks
    expect(workerInputSchema.shape.volumeScope.safeParse(scope).success).toBe(true)
    expect(workerInputSchema.shape.volumeScope.safeParse(volumeScope(run('sha256:x'))).success).toBe(true)
    expect(scope.startsWith(serviceRunScopes('/srv/a'))).toBe(true)
    expect(volumeScope(service('run_bbbbbbbbbbbbbbbb'), '/srv/a')).not.toBe(scope)
    // of another server on the same docker
    expect(volumeScope(service('run_aaaaaaaaaaaaaaaa'), '/srv/b')).not.toBe(scope)
    // the runs of tasks of a caller share theirs
    expect(volumeScope(run('sha256:x'))).toMatch(/^ref-/)

    const other = volumeScope(service('run_bbbbbbbbbbbbbbbb'), '/srv/a')
    const removed: string[] = []
    const docker = {
      listVolumes: async ({ filters }: any) => {
        expect(filters).toEqual({ name: ['hammerkit-up-'] })
        return {
          Volumes: [
            { Name: `hammerkit-${scope}-pgdata` },
            { Name: `hammerkit-${other}-pgdata` },
            // a name with the same start that is no volume of a service run
            { Name: 'hammerkit-up-pgdata' },
            { Name: `hammerkit-${scope}-busy` },
          ],
        }
      },
      getVolume: (name: string) => ({
        remove: async () => {
          if (name.endsWith('-busy')) {
            throw new Error('volume is in use')
          }
          removed.push(name)
        },
      }),
    }
    const lines: string[] = []
    expect(
      await removeServiceRunVolumes(
        docker as any,
        (candidate) => candidate === scope,
        (l) => lines.push(l)
      )
    ).toEqual([`hammerkit-${scope}-pgdata`])
    expect(lines).toEqual([`the volume hammerkit-${scope}-busy could not be removed: volume is in use`])
  })

  it('sweeps at its start the volumes of its own service runs only, but those that sleep with them', async () => {
    const service = (id: string) =>
      ({ ...run('sha256:x'), id, up: { services: ['db'], ttl: 1, name: 'n', endpoints: [] } }) as Run
    const asleep = volumeScope(service('run_asleep'), options.directory)
    const ended = volumeScope(service('run_ended'), options.directory)
    const others = volumeScope(service('run_other'), '/another/server')
    const removed: string[] = []
    const docker = {
      listVolumes: async () => ({
        Volumes: [asleep, ended, others].map((scope) => ({ Name: `hammerkit-${scope}-pgdata` })),
      }),
      getVolume: (name: string) => ({ remove: async () => removed.push(name) }),
    }
    const sweeping = new HostExecutor(options)
    ;(sweeping as any).docker = () => docker
    sweeping.restored([service('run_asleep')])
    await vi.waitFor(() => expect(removed).toEqual([`hammerkit-${ended}-pgdata`]))
  })

  it('gives each execution of a run a directory of its own, as a service run that moves has two', () => {
    const run = { id: 'run_1' } as Run
    const first = (executor as any).directoryOf(run)
    const second = (executor as any).directoryOf(run)
    expect(first).toBe(join(options.directory, 'run_1'))
    expect(second).toBe(join(options.directory, 'run_1-2'))
    ;(executor as any).directories.delete(first)
    expect((executor as any).directoryOf(run)).toBe(first)
  })

  it('hands the docker runtime of capabilities to the process of the run', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo]\n' })
    const telling = new HostExecutor({
      ...options,
      worker: tellingWorker('capabilityRuntime'),
      capabilityRuntime: 'runsc',
    })
    const events: RunEventData[] = []
    await telling.execute(run(hash), { emit: (e) => events.push(e), signal: new AbortController().signal })
    expect(events).toContainEqual({ type: 'log', task: 't', stream: 'stdout', text: '"runsc"' })
  })

  it('hands what the tasks took in past runs to the process of the run', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo]\n' })
    const telling = new HostExecutor({ ...options, worker: tellingWorker('durations') })
    const events: RunEventData[] = []
    await telling.execute(run(hash), {
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
      durations: { build: 1200 },
    })
    expect(events).toContainEqual({ type: 'log', task: 't', stream: 'stdout', text: '{"build":1200}' })
  })

  it('hands a run that resumes how far its log holds the output of its commands to the process of the run', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo]\n' })
    const telling = new HostExecutor({ ...options, worker: tellingWorker('resumed') })
    const events: RunEventData[] = []
    await telling.execute(run(hash), {
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
      resumed: {
        logs: {},
        outputs: { ['a'.repeat(24)]: { task: 'shell', step: 0, execution: 1, stdout: 4, stderr: 0 } },
      },
    })
    expect(events).toContainEqual({
      type: 'log',
      task: 't',
      stream: 'stdout',
      text: `{"outputs":{"${'a'.repeat(24)}":{"task":"shell","step":0,"execution":1,"stdout":4,"stderr":0}}}`,
    })
  })

  it('hands on what the process of the run says in the order it says it: an offset never ahead of its lines', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo]\n' })
    // what a command in a runner makes the process say: its lines, then how far they got
    const saying = [
      process.execPath,
      '-e',
      [
        'process.stdin.once("data", () => {',
        '  let out = ""',
        '  for (let i = 1; i <= 500; i++) {',
        '    out += JSON.stringify({ kind: "event", event: { type: "log", task: "shell", stream: "stdout", text: "line " + i } }) + "\\n"',
        '    out += JSON.stringify({ kind: "event", event: { type: "output", command: "a".repeat(24), task: "shell", step: 0, execution: 0, stdout: i, stderr: 0 } }) + "\\n"',
        '    if (i % 50 === 0) { process.stdout.write(out); out = "" }',
        '  }',
        '  process.stdout.write(JSON.stringify({ kind: "result", ok: true }) + "\\n", () => process.exit(0))',
        '})',
      ].join('\n'),
    ]
    const events: RunEventData[] = []
    await new HostExecutor({ ...options, worker: saying }).execute(run(hash), {
      emit: (e) => events.push(e),
      signal: new AbortController().signal,
    })
    let lines = 0
    for (const event of events) {
      if (event.type === 'log' && event.task === 'shell') {
        lines++
      } else if (event.type === 'output') {
        expect(event.stdout).toBe(lines)
      }
    }
    expect(lines).toBe(500)
  })

  it('fails the run when a task fails, with the task and its output', async () => {
    const hash = await publish({
      '.hammerkit.yaml': 'tasks:\n  build:\n    cmds:\n      - echo broken >&2\n      - exit 3\n',
    })
    const { events, error } = await execute(run(hash))
    expect(error?.message).toBe('build failed')
    // the exit code of the command that failed (on Windows the redirection fails first,
    // run-worker.spec.ts checks the value), and how long it ran
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'task',
        task: 'build',
        state: 'failed',
        exitCode: expect.any(Number),
        durationMs: expect.any(Number),
      })
    )
  })

  it('runs the tasks it names side by side, and fails with the one that failed', async () => {
    // the node of the test by its path: the run's PATH has no node on a Windows runner, and
    // PowerShell runs a quoted path only behind `&`
    const meet = (self: string, other: string) =>
      JSON.stringify(`${process.platform === 'win32' ? '& ' : ''}'${process.execPath}' meet.js ${self} ${other}`)
    // each waits for the other to have started: they only pass when they run at once
    const hash = await publish({
      'meet.js': [
        "const fs = require('fs')",
        "fs.writeFileSync(process.argv[2] + '.started', '')",
        "console.log('started at ' + new Date().toISOString())",
        // generous: a loaded Windows runner can take long to start a shell
        'const until = Date.now() + 80000',
        'const wait = () => {',
        "  if (fs.existsSync(process.argv[3] + '.started')) process.exit(0)",
        "  if (Date.now() > until) { console.log('gave up at ' + new Date().toISOString()); process.exit(1) }",
        '  setTimeout(wait, 50)',
        '}',
        'wait()',
      ].join('\n'),
      '.hammerkit.yaml':
        `tasks:\n  one:\n    cmds: [${meet('one', 'two')}]\n  two:\n    cmds: [${meet('two', 'one')}]\n` +
        '  ok:\n    cmds: [echo ok]\n  bad:\n    cmds: [exit 1]\n',
    })
    const together = await execute(run(hash, { tasks: ['one', 'two'] }))
    // what each task said and how it went, to tell a slow start from tasks run one by one
    const said = together.events
      .filter((e) => (e.type === 'log' || e.type === 'task') && (e.task === 'one' || e.task === 'two'))
      .map((e) => JSON.stringify(e))
      .join('\n')
    expect(together.error, said).toBeUndefined()
    expect(together.events).toContainEqual(expect.objectContaining({ type: 'task', task: 'one', state: 'succeeded' }))
    expect(together.events).toContainEqual(expect.objectContaining({ type: 'task', task: 'two', state: 'succeeded' }))

    const failing = await execute(run(hash, { id: 'run_failing', tasks: ['ok', 'bad'] }))
    expect(failing.error?.message).toBe('bad failed')
    // the runs are the record of what tasks took on a server, a run keeps none of its own
    expect(existsSync(join(root, 'cache', cacheNamespace(run(hash)), 'durations'))).toBe(false)
  }, 200_000)

  it('reads the build file of each task it runs from the published files, not what a task before wrote', async () => {
    writeFileSync(join(repository, 'other.yaml'), 'tasks:\n  second:\n    cmds: [echo from-a-task]\n')
    git(repository, 'add', '.')
    git(repository, 'commit', '--quiet', '-m', 'other')
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    const hash = await publish({
      '.hammerkit.yaml':
        'tasks:\n  first:\n    cmds: [cp other.yaml .hammerkit.yaml]\n  second:\n    cmds: [echo published-second]\n',
    })
    const { events, error } = await execute(run(hash, { tasks: ['first', 'second'] }))
    expect(error).toBeUndefined()
    const text = events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')
    expect(text).toContain('published-second')
    expect(text).not.toContain('from-a-task')
  })

  it('plans every task it runs before the first one starts, so not even a write to the published files changes them', async () => {
    writeFileSync(join(repository, 'other.yaml'), 'tasks:\n  second:\n    cmds: [echo from-a-task]\n')
    git(repository, 'add', '.')
    git(repository, 'commit', '--quiet', '-m', 'other')
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    // a local task reaches the directory of the published files, which no container mounts
    const hash = await publish({
      '.hammerkit.yaml':
        'tasks:\n  first:\n    cmds: [cp other.yaml ../bundle/.hammerkit.yaml]\n  second:\n    cmds: [echo published-second]\n',
    })
    const { events, error } = await execute(run(hash, { tasks: ['first', 'second'] }))
    expect(error).toBeUndefined()
    const text = events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')
    expect(text).toContain('published-second')
    expect(text).not.toContain('from-a-task')
  })

  it('takes the published build file of an included directory, not another one the source has there', async () => {
    mkdirSync(join(repository, 'lib'))
    // a name before build.yaml in the order a directory's build file is looked for
    writeFileSync(join(repository, 'lib', '.hammerkit.yaml'), 'tasks:\n  build:\n    cmds: [echo from-the-source]\n')
    git(repository, 'add', '.')
    git(repository, 'commit', '--quiet', '-m', 'lib')
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    const hash = await publish({
      '.hammerkit.yaml': 'includes:\n  lib: ./lib\n',
      'lib/build.yaml': 'tasks:\n  build:\n    cmds: [echo published-lib]\n',
    })
    const { events, error } = await execute(run(hash, { tasks: ['lib:build'] }))
    expect(error).toBeUndefined()
    const text = events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')
    expect(text).toContain('published-lib')
    expect(text).not.toContain('from-the-source')
  })

  it('shares the cache of a repository between its runs', async () => {
    const hash = await publish({
      '.hammerkit.yaml':
        'tasks:\n  build:\n    src: [input.txt]\n    generates: [out]\n    cmds:\n      - mkdir -p out\n      - cp input.txt out/copy.txt\n',
    })
    const first = await execute(run(hash, { id: 'run_one' }))
    expect(first.error).toBeUndefined()
    expect(first.events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' }))
    const second = await execute(run(hash, { id: 'run_two' }))
    expect(second.error).toBeUndefined()
    expect(second.events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'cached' }))
  })

  it('writes a run that pushes to a cache of its own, and restores from none the other runs share', async () => {
    const hash = await publish({
      '.hammerkit.yaml':
        'tasks:\n  build:\n    src: [input.txt]\n    generates: [out]\n    cmds:\n      - mkdir -p out\n      - cp input.txt out/copy.txt\n',
    })
    const credential = { repository: 'ghcr.io/corp/cache', username: 'ci', password: 'secret-token' }
    // an untrusted run writes the cache its repository shares with the others
    const untrusted = await execute(run(hash, { id: 'run_one' }))
    expect(untrusted.events).toContainEqual(
      expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' })
    )

    // a trusted run does not take a result from it: a shared entry could be anything a run wrote
    executor = new HostExecutor({ ...options, cachePush: () => credential })
    const trusted = await execute(run(hash, { id: 'run_two' }))
    expect(trusted.events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' }))
    const spaces = readdirSync(join(root, 'cache'))
    expect(spaces.filter((space) => space.startsWith('push-'))).toHaveLength(1)
    expect(spaces.filter((space) => space.startsWith('ref-'))).toHaveLength(1)

    // a later trusted run restores from its own namespace
    const again = await execute(run(hash, { id: 'run_three' }))
    expect(again.events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'cached' }))
  })

  it('hands a task what the run is from, keys the cache by it and records no check of it', async () => {
    git(repository, 'branch', 'feature/x')
    const hash = await publish({
      '.hammerkit.yaml': [
        'tasks:',
        '  build:',
        '    src: [input.txt]',
        '    envs:',
        '      BRANCH: ${HAMMERKIT_RUN_REF:-local}',
        '      SANDBOX: ${HAMMERKIT_RUN_SANDBOX:-none}',
        '    cmds:',
        `      - echo "branch=${process.platform === 'win32' ? '$env:BRANCH' : '$BRANCH'} sandbox=${
          process.platform === 'win32' ? '$env:SANDBOX' : '$SANDBOX'
        }"`,
        '  plain:',
        '    src: [input.txt]',
        '    cmds: [echo plain]',
        '',
      ].join('\n'),
    })
    const text = (events: RunEventData[]) => events.map((e) => (e.type === 'log' ? e.text : '')).join('\n')
    const state = (events: RunEventData[]) =>
      events.flatMap((e) => (e.type === 'task' && e.task === 'build' ? [e.state] : []))
    const first = await execute(run(hash, { id: 'run_one', tasks: ['build', 'plain'] }))
    expect(first.error).toBeUndefined()
    expect(text(first.events)).toContain('branch=main sandbox=none')
    // a result that read the branch says nothing a CI job could check, the plain one does
    expect(first.events).toContainEqual({ type: 'key', task: 'build', key: null })
    expect(first.events).toContainEqual({ type: 'key', task: 'plain', key: expect.stringMatching(/^[0-9a-f]{64}$/) })
    const again = await execute(run(hash, { id: 'run_two' }))
    expect(state(again.events)).toContain('cached')
    // the same commit from another branch is another task
    const other = await execute(
      run(hash, { id: 'run_three', source: { type: 'ref', repo: REPO, ref: 'feature/x', commit } })
    )
    expect(other.error).toBeUndefined()
    expect(state(other.events)).toContain('succeeded')
    expect(text(other.events)).toContain('branch=feature/x sandbox=none')
  })

  it('runs the tasks a label selects', async () => {
    const hash = await publish({
      '.hammerkit.yaml':
        'tasks:\n  build:\n    labels: { group: ci }\n    cmds: [echo labelled]\n  other:\n    cmds: [echo other]\n',
    })
    const { events, error } = await execute(run(hash, { tasks: [], options: { filter: ['group=ci'] } }))
    expect(error).toBeUndefined()
    expect(events).toContainEqual(expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' }))
    expect(events.filter((e) => e.type === 'task' && e.task === 'other')).toEqual([])
  })

  it('stops a running task when the run is cancelled', async () => {
    const hash = await publish({
      '.hammerkit.yaml': 'tasks:\n  build:\n    cmds:\n      - echo started\n      - sleep 30\n',
    })
    const abort = new AbortController()
    const events: RunEventData[] = []
    const result = executor.execute(run(hash), { emit: (e) => events.push(e), signal: abort.signal }).then(
      () => undefined,
      (e: Error) => e
    )
    const started = () => events.some((e) => e.type === 'log' && e.task === 'build' && e.text.includes('started'))
    for (let i = 0; i < 1500 && !started(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(started()).toBe(true)
    abort.abort()
    const aborted = Date.now()
    expect((await result)?.message).toBe('the run was cancelled')
    // well within the grace period: the process stopped on the cancel, it was not killed
    expect(Date.now() - aborted).toBeLessThan(10_000)
    expect(events).not.toContainEqual(expect.objectContaining({ text: expect.stringMatching(/could not be removed/) }))
    expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
  })

  it('kills the process of a cancelled run that does not stop in time', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    // reads the run, says so, and then neither listens for the cancel nor ends
    const ready = JSON.stringify({
      kind: 'event',
      event: { type: 'log', task: 'build', stream: 'stdout', text: 'ready' },
    })
    const script = `process.stdin.once('data', () => { process.stdout.write(${JSON.stringify(
      ready + '\n'
    )}); setInterval(() => {}, 1000) })`
    const stubborn = new HostExecutor({ ...options, worker: [process.execPath, '-e', script], stopGraceMs: 200 })
    const abort = new AbortController()
    const events: RunEventData[] = []
    const result = stubborn.execute(run(hash), { emit: (e) => events.push(e), signal: abort.signal }).then(
      () => undefined,
      (e: Error) => e
    )
    // cancelled once the process runs, not while the checkout still fetches (slow on Windows)
    const running = () => events.some((e) => e.type === 'log' && e.text === 'ready')
    for (let i = 0; i < 1500 && !running(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(running()).toBe(true)
    const aborted = Date.now()
    abort.abort()
    expect((await result)?.message).toBe('the run was cancelled')
    expect(Date.now() - aborted).toBeLessThan(10_000)
  })

  describe('when the server stops and the run resumes with the next', () => {
    // reads the run, says so, and writes down a cancel it hears; it never ends on its own
    const listening = (heard: string) => {
      const ready = JSON.stringify({
        kind: 'event',
        event: { type: 'log', task: 'build', stream: 'stdout', text: 'ready' },
      })
      return [
        process.execPath,
        '-e',
        [
          `let text = ''`,
          `process.stdin.on('data', (chunk) => {`,
          `  if (!text) process.stdout.write(${JSON.stringify(ready + '\n')})`,
          `  text += chunk`,
          `  if (text.includes('\\ncancel')) { require('fs').writeFileSync(${JSON.stringify(
            heard
          )}, 'cancel'); process.exit(0) }`,
          `})`,
          `setInterval(() => {}, 1000)`,
        ].join('\n'),
      ]
    }

    async function detach(placement?: HostExecutorOptions['placement']) {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
      const heard = join(root, 'heard')
      const detaching = new HostExecutor({ ...options, worker: listening(heard), ...(placement ? { placement } : {}) })
      const abort = new AbortController()
      const events: RunEventData[] = []
      const result = detaching
        .execute(run(hash), { emit: (e) => events.push(e), signal: abort.signal, detached: () => true })
        .then(
          () => undefined,
          (e: Error) => e
        )
      const ready = () => events.some((e) => e.type === 'log' && e.text === 'ready')
      for (let i = 0; i < 1500 && !ready(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(ready()).toBe(true)
      const aborted = Date.now()
      abort.abort()
      const error = await result
      return { error, took: Date.now() - aborted, cancelled: existsSync(heard) }
    }

    it('leaves what the run started on the cluster: its process is stopped without a cancel, nothing is released', async () => {
      const released: string[] = []
      const placement: HostExecutorOptions['placement'] = {
        prepare: async () => ({
          kubernetes: { type: 'kubernetes', namespace: 'hk-alice', httpRoutes: [] } as any,
          env: {},
        }),
        release: async (r) => {
          released.push(r.id)
        },
      }
      const { error, took, cancelled } = await detach(placement)
      expect(error?.message).toBe('the run was cancelled')
      // the grace of a cancel is a minute here
      expect(took).toBeLessThan(10_000)
      expect(cancelled).toBe(false)
      expect(released).toEqual([])
      expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
    })

    it('stops the tasks on this machine as a cancel does, they run again', async () => {
      const { took, cancelled } = await detach()
      expect(cancelled).toBe(true)
      expect(took).toBeLessThan(10_000)
    })
  })

  describe('artifacts', () => {
    const exporting = (extra: string[] = []) =>
      [
        'tasks:',
        '  build:',
        '    generates: [{ path: out, export: always }]',
        ...extra,
        '    cmds:',
        '      - mkdir -p out',
        '      - cat input.txt > out/copy.txt',
        '      - exit 1',
        '',
      ].join('\n')

    async function executeKeeping(r: Run, using: HostExecutor = executor) {
      const directory = join(root, 'artifacts', r.id)
      const events: RunEventData[] = []
      const error = await using
        .execute(r, {
          emit: (e) => events.push(e),
          signal: new AbortController().signal,
          artifacts: { directory, maxBytes: 1024 * 1024 },
        })
        .then(
          () => undefined,
          (e: Error) => e
        )
      const file = join(directory, 'artifacts.json')
      return { events, error, manifest: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined }
    }

    // what a failed run exports is kept (run-worker.spec) on a server that keeps outputs: not
    // on a host whose local tasks run as the user of the server, as this one's do
    it('keeps none of a run whose local tasks run as the user of this host, and says why', async () => {
      const hash = await publish({ '.hammerkit.yaml': exporting() })
      const current = run(hash)
      const local = new HostExecutor({ ...options, localTasksOnHost: true })
      const { error, events, manifest } = await executeKeeping(current, local)
      expect(error?.message).toBe('build failed')
      const reason =
        'this server runs local tasks as its own user, which could write the outputs it keeps: it keeps none'
      expect(manifest).toEqual({ refused: reason, outputs: [], left: [] })
      expect(events).toContainEqual({
        type: 'log',
        task: 'hammerkit',
        stream: 'stdout',
        text: `keeps no outputs: ${reason}`,
      })
      expect(existsSync(join(root, 'artifacts', current.id, '0.tgz'))).toBe(false)
      expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
    })

    it('keeps none of a run that reads a secret, and says why in its log', async () => {
      const hash = await publish({
        '.hammerkit.yaml': exporting([
          '    secrets:',
          '      - { from: "echo:the-token-value", account: ci, env: TOKEN }',
        ]),
      })
      const { events, manifest } = await executeKeeping(run(hash, { accounts: ['ci'] }))
      const reason = 'build reads the secret TOKEN: what it writes can reach the outputs of the run, which keeps none'
      expect(manifest).toEqual({ refused: reason, outputs: [], left: [] })
      expect(events).toContainEqual({
        type: 'log',
        task: 'hammerkit',
        stream: 'stdout',
        text: `keeps no outputs: ${reason}`,
      })
    })
  })

  it('removes the working directory of the run, failed or not', async () => {
    const ok = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    await execute(run(ok))
    const bad = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [exit 1]\n' })
    await execute(run(bad))
    expect(existsSync(runs) ? readdirSync(runs) : []).toEqual([])
  })

  it('ends a run the way it ended when its working directory can not be removed', async () => {
    removal.refused = join(runs, 'run_test')
    const operator: string[] = []
    executor = new HostExecutor({ ...options, log: (line) => operator.push(line) })
    const ok = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    const passed = await execute(run(ok))
    expect(passed.error).toBeUndefined()
    expect(passed.events).toContainEqual(
      expect.objectContaining({
        type: 'log',
        stream: 'stderr',
        text: 'the working directory of the run could not be removed: EBUSY',
      })
    )
    expect(operator).toContainEqual(expect.stringMatching(/^run=run_test could not remove its directory: EBUSY/))

    const bad = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [exit 1]\n' })
    const failed = await execute(run(bad))
    expect(failed.error?.message).toMatch(/build failed/)

    // cancelled once its task runs, so it is the process of the run that is stopped
    const slow = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo started, sleep 30]\n' })
    const abort = new AbortController()
    const seen: RunEventData[] = []
    const cancelled = executor.execute(run(slow), { emit: (e) => seen.push(e), signal: abort.signal }).then(
      () => undefined,
      (e: Error) => e
    )
    const started = () => seen.some((e) => e.type === 'log' && e.task === 'build' && e.text.includes('started'))
    for (let i = 0; i < 1500 && !started(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(started()).toBe(true)
    abort.abort()
    const aborted = Date.now()
    expect((await cancelled)?.message).toBe('the run was cancelled')
    expect(Date.now() - aborted).toBeLessThan(10_000)
  })

  it('fails with the reason when the server does not list the repository', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    const bare = serverConfigSchema.parse({
      issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
      runs: { env: { allow: HOST_ENV_ALLOW } },
    })
    const other = new HostExecutor({
      definitions: store,
      planning: planning(bare, process.env),
      repos: new RepoAccess(bare, planning(bare, process.env).environment, { url: () => repository }),
      directory: runs,
      cache: join(root, 'cache'),
      worker: TEST_WORKER,
    })
    await expect(
      other.execute(run(hash), { emit: () => undefined, signal: new AbortController().signal })
    ).rejects.toThrow('can not read git.test/corp/payments')
  })

  it('refuses a run from an upload, there is nothing to take the files from yet', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    const { error } = await execute(run(hash, { source: { type: 'upload', snapshot: 'snap' } }))
    expect(error?.message).toContain('upload')
  })

  it('fails when the ref does not exist', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    const { error } = await execute(run(hash, { source: { type: 'ref', repo: REPO, ref: 'missing', commit } }))
    expect(error?.message).toContain('unable to fetch')
  })

  it('fails when the ref moved since the run was submitted', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    writeFileSync(join(repository, 'input.txt'), 'changed')
    git(repository, 'commit', '--quiet', '-am', 'two')
    const { error } = await execute(run(hash))
    expect(error?.message).toContain(`the run was submitted for ${commit}`)
  })

  it('does not write a published file into the git directory of the source', async () => {
    const hash = await publish({
      '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n',
      '.git/hooks/post-checkout': 'evil',
    })
    const { error } = await execute(run(hash))
    expect(error?.message).toContain('can not be written')
  })

  it.each(['.GIT/hooks/post-checkout', '.git./config', '.Git/config', 'GIT~1/config', 'sub/.git/config'])(
    'does not write %s into the git directory, however the file system spells it',
    async (path) => {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n', [path]: 'evil' })
      const { error } = await execute(run(hash))
      expect(error?.message).toContain('can not be written')
    }
  )

  it('does not follow a link of the source out of it', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(repository, 'link'))
    symlinkSync(join(outside, 'target.txt'), join(repository, 'file-link'))
    git(repository, 'add', '.')
    git(repository, 'commit', '--quiet', '-m', 'links')
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    for (const path of ['link/payload.txt', 'file-link']) {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n', [path]: 'evil' })
      const { error } = await execute(run(hash))
      expect(error?.message).toContain('can not be written')
    }
    expect(readdirSync(outside)).toEqual([])
  })

  it('starts the process of the run with the listed variables, a home directory of its own and a cache by repository', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    // a process that tells what it was started with
    const script = [
      'const env = process.env',
      'const seen = { home: env.HOME, dir: env.HAMMERKIT_DIR, server: env.SECRET_OF_SERVER, path: Boolean(env.PATH), cwd: process.cwd(), source: [env.HAMMERKIT_RUN_REPO, env.HAMMERKIT_RUN_REF, env.HAMMERKIT_RUN_COMMIT, env.HAMMERKIT_RUN_SANDBOX] }',
      'console.log(JSON.stringify({ kind: "event", event: { type: "log", task: "t", stream: "stdout", text: JSON.stringify(seen) } }))',
      'console.log(JSON.stringify({ kind: "result", ok: true }))',
    ].join(';')
    const telling = new HostExecutor({ ...options, worker: [process.execPath, '-e', script] })
    const events: RunEventData[] = []
    await telling.execute(run(hash), { emit: (e) => events.push(e), signal: new AbortController().signal })
    const seen = JSON.parse((events.find((e) => e.type === 'log' && e.task === 't') as { text: string }).text)
    expect(seen.home).toBe(join(runs, 'run_test', 'home'))
    expect(seen.home).not.toBe(process.env.HOME)
    expect(seen.dir.startsWith(join(root, 'cache'))).toBe(true)
    expect(seen.dir).toMatch(/ref-[0-9a-f]{24}$/)
    expect(seen.path).toBe(true)
    // what the operator did not list stays with the server
    expect(seen.server).toBeUndefined()
    // what the run is from, for the envs of its tasks
    expect(seen.source).toEqual([REPO, 'main', commit, null])
    // the process starts in the published files, which no task writes
    expect(seen.cwd).toContain(join('run_test', 'bundle'))

    // the cache directory of the process is below the server's, one for each repository
    const spaces = () => readdirSync(join(root, 'cache'))
    expect(spaces()).toHaveLength(1)
    await execute(run(hash))
    expect(spaces()).toHaveLength(1)
    await execute(run(hash, { source: { type: 'ref', repo: 'git.test/corp/other', ref: 'main', commit } }))
    expect(spaces()).toHaveLength(2)
    expect(spaces().every((name) => name.startsWith('ref-'))).toBe(true)
  })

  it('says when the process of the run dies, or can not start', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
    const crashing = new HostExecutor({
      ...options,
      worker: [process.execPath, '-e', 'console.error("boom"); process.exit(3)'],
    })
    const died = await crashing
      .execute(run(hash), { emit: () => undefined, signal: new AbortController().signal })
      .catch((e: Error) => e)
    expect((died as Error).message).toBe('the process of the run stopped (code 3): boom')

    const missing = new HostExecutor({ ...options, worker: [join(root, 'no-such-program')] })
    await expect(
      missing.execute(run(hash), { emit: () => undefined, signal: new AbortController().signal })
    ).rejects.toThrow('could not start')
  })

  it('fails a run whose version was yanked after the run was accepted', async () => {
    const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo published]\n' })
    await store.yank(hash, alice, { reason: 'leaks a token' })
    const { events, error } = await execute(run(hash))
    expect(error?.message).toContain('was yanked: leaks a token')
    expect(events).toEqual([])
  })

  it('fails when the build file is no longer on the server', async () => {
    const { error } = await execute(run('0'.repeat(64)))
    expect(error?.message).toContain('no longer on this server')
  })

  describe('on a sandbox', () => {
    let sandboxes: SandboxRegistry
    let sandboxId: string
    let files: string

    const onSandbox = (runtimes: ('docker' | 'local')[] = ['docker', 'local'], network: NetworkSchema = 'open') =>
      new HostExecutor({
        ...options,
        sandboxes: { registry: sandboxes, policy: { ...options.planning.policy, runtimes }, network },
      })

    const sandboxRun = (hash: string, patch: Partial<Run> = {}): Run =>
      run(hash, {
        source: { type: 'sandbox', id: sandboxId, repo: REPO, commit, tree: 'x' },
        ...patch,
      })

    async function executeWith(executor: HostExecutor, r: Run) {
      const events: RunEventData[] = []
      const error = await executor
        .execute(r, { emit: (e) => events.push(e), signal: new AbortController().signal })
        .then(
          () => undefined,
          (e: Error) => e
        )
      return { events, error, text: events.map((e) => (e.type === 'log' ? e.text : '')).join('\n') }
    }

    beforeEach(async () => {
      sandboxes = new SandboxRegistry({
        storage: new HostSandboxStorage(join(root, 'sandboxes'), process.env),
        records: join(root, 'sandbox-records'),
        limits: { count: 5, bytes: 1024 * 1024 * 1024, total: 1024 * 1024 * 1024 },
        repos: options.repos,
      })
      const sandbox = await sandboxes.create(alice, REPO, 'main')
      sandboxId = sandbox.id
      files = (await sandboxes.attach(sandboxId, root)).directory
    })

    it('runs the published tasks on the files of the sandbox, which keep what they wrote', async () => {
      const hash = await publish({
        '.hammerkit.yaml': 'tasks:\n  build:\n    cmds:\n      - cat input.txt\n      - echo written > out.txt\n',
      })
      writeFileSync(join(files, 'input.txt'), 'changed-in-the-sandbox')
      const { error, text } = await executeWith(onSandbox(), sandboxRun(hash))
      expect(error).toBeUndefined()
      expect(text).toContain('changed-in-the-sandbox')
      expect(text).not.toContain('from-the-repository')
      expect(text).toMatch(new RegExp(`sandbox ${sandboxId} of ${REPO} at ${commit}, files [0-9a-f]+ with changes`))
      expect(existsSync(join(files, 'out.txt'))).toBe(true)
      // the published build file is not written into the sandbox
      expect(readFileSync(join(files, '.hammerkit.yaml'), 'utf8')).toContain('from-the-repository')
      expect(existsSync(join(runs, 'run_test'))).toBe(false)
    })

    it('releases what it attached when the run ends, failed or not', async () => {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [cat input.txt]\n' })
      const released: string[] = []
      const attach = sandboxes.attach.bind(sandboxes)
      sandboxes.attach = async (id, into) => ({ ...(await attach(id, into)), release: () => released.push(id) })
      writeFileSync(join(files, 'input.txt'), 'x')
      expect((await executeWith(onSandbox(), sandboxRun(hash))).error).toBeUndefined()
      rmSync(join(files, 'input.txt'))
      expect((await executeWith(onSandbox(), sandboxRun(hash))).error).toBeDefined()
      expect(released).toEqual([sandboxId, sandboxId])
    })

    it('fails an approved run when the files are no longer the approved ones', async () => {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [cat input.txt]\n' })
      const approved = (await sandboxes.state(sandboxId)).tree
      const approvals = [{ account: 'dev', expiresAt: new Date(Date.now() + 60_000).toISOString() }]
      writeFileSync(join(files, 'input.txt'), 'changed-after-the-approval')
      const source = { type: 'sandbox' as const, id: sandboxId, repo: REPO, commit, tree: approved }
      const { error, text } = await executeWith(onSandbox(), sandboxRun(hash, { source, approvals }))
      expect(error?.message).toMatch(/changed since the run was approved/)
      expect(text).not.toContain('changed-after-the-approval')
    })

    it('copies the files of a service run on a cluster, and mounts no claim of the sandbox', async () => {
      const hash = await publish({ '.hammerkit.yaml': 'services:\n  web:\n    image: node:22\n    cmd: sleep 60\n' })
      writeFileSync(join(files, 'input.txt'), 'edited-in-the-sandbox')
      const tree = (await sandboxes.state(sandboxId)).tree
      // what the placement gets: the claim, and the copy of the files it takes up, read before the run ends
      const prepared: { claim: unknown; input: string }[] = []
      const placement: HostExecutorOptions['placement'] = {
        prepare: async (_run, _context, where) => {
          const { root, claim } = where as { root: string; claim?: unknown }
          prepared.push({ claim, input: readFileSync(join(root, 'input.txt'), 'utf8') })
          throw new Error('the cluster is not here')
        },
        release: async () => undefined,
      }
      const executor = new HostExecutor({
        ...options,
        placement,
        sandboxes: {
          registry: sandboxes,
          policy: { ...options.planning.policy, runtimes: ['docker', 'local'] },
          network: 'open',
        },
      })
      const serviceRun = sandboxRun(hash, {
        source: { type: 'sandbox', id: sandboxId, repo: REPO, commit, tree },
        tasks: [],
        up: { services: ['web'], ttl: 60_000, name: 'preview', endpoints: [] },
      })
      const { error } = await executeWith(executor, serviceRun)
      expect(error?.message).toBe('the cluster is not here')
      expect(prepared).toHaveLength(1)
      expect(prepared[0].claim).toBeUndefined()
      expect(prepared[0].input).toBe('edited-in-the-sandbox')
    })

    it('runs an approved run on a copy of the approved files, without the ignored files of the sandbox', async () => {
      // the last command reads the ignored file, and fails where it is not
      const hash = await publish({
        '.hammerkit.yaml':
          'tasks:\n  build:\n    cmds:\n      - cat input.txt\n      - echo written > out.txt\n      - cat deps/helper.txt\n',
      })
      writeFileSync(join(files, '.gitignore'), 'deps/\n')
      const approved = (await sandboxes.state(sandboxId)).tree
      const approvals = [{ account: 'dev', expiresAt: new Date(Date.now() + 60_000).toISOString() }]
      // an ignored file is no part of the approved files, and may change after the approval
      mkdirSync(join(files, 'deps'))
      writeFileSync(join(files, 'deps', 'helper.txt'), 'ignored-after-the-approval')
      expect((await sandboxes.state(sandboxId)).tree).toBe(approved)
      const source = { type: 'sandbox' as const, id: sandboxId, repo: REPO, commit, tree: approved }
      const { error, text } = await executeWith(onSandbox(), sandboxRun(hash, { source, approvals }))
      expect(error?.message).toBe('build failed')
      expect(text).toContain(`approved run of sandbox ${sandboxId}`)
      expect(text).toContain('hello')
      expect(text).not.toContain('ignored-after-the-approval')
      // what the run writes stays in its copy
      expect(existsSync(join(files, 'out.txt'))).toBe(false)
    })

    it('gives an approved run a cache of its own, apart from the runs of its owner that need no approval', async () => {
      const hash = await publish({
        '.hammerkit.yaml':
          'tasks:\n  build:\n    src: [input.txt]\n    generates: [gen]\n    cmds:\n      - mkdir gen\n      - cp helper.txt gen/x\n  show:\n    deps: [build]\n    cmds: [cat gen/x]\n',
      })
      // a run without approval builds from an ignored file, which no approval covers
      writeFileSync(join(files, '.gitignore'), 'helper.txt\ngen/\n')
      writeFileSync(join(files, 'helper.txt'), 'never-approved')
      const unapproved = await executeWith(onSandbox(), sandboxRun(hash, { tasks: ['show'] }))
      expect(unapproved.error).toBeUndefined()
      expect(unapproved.text).toContain('never-approved')
      rmSync(join(files, 'helper.txt'))
      rmSync(join(files, 'gen'), { recursive: true, force: true })
      const approved = (await sandboxes.state(sandboxId)).tree
      const approvals = [{ account: 'dev', expiresAt: new Date(Date.now() + 60_000).toISOString() }]
      const source = { type: 'sandbox' as const, id: sandboxId, repo: REPO, commit, tree: approved }
      // the approved run builds again, on the approved files: there is no helper.txt
      const { error, text } = await executeWith(onSandbox(), sandboxRun(hash, { source, approvals, tasks: ['show'] }))
      expect(error?.message).toBe('show failed')
      expect(text).not.toContain('never-approved')
    })

    it('works in the directory of the sandbox where the published build file is', async () => {
      const hash = await publish(
        {
          'ci/build.yaml': 'tasks:\n  build:\n    cmds:\n      - cat ../input.txt\n      - echo nested > nested.txt\n',
        },
        'ci/build.yaml'
      )
      mkdirSync(join(files, 'ci'))
      const { error, text } = await executeWith(onSandbox(), sandboxRun(hash))
      expect(error).toBeUndefined()
      expect(text).toContain('hello')
      expect(existsSync(join(files, 'ci', 'nested.txt'))).toBe(true)
    })

    it('runs only on the runtimes of sandboxes, and under their network', async () => {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo local]\n' })
      const containers = await executeWith(onSandbox(['docker']), sandboxRun(hash))
      expect(containers.error?.message).toMatch(/runs on the local runtime, which this server does not allow/)
      const closed = await executeWith(onSandbox(['docker', 'local'], 'none'), sandboxRun(hash))
      expect(closed.error?.message).toMatch(/--network none needs every task in a container/)
    })

    it('keeps a sandbox run under runs.network as well as sandboxes.network', async () => {
      const ceiling: NetworkSchema = { allow: ['registry.npmjs.org'] }
      const policy = { ...options.planning.policy, network: { type: 'allow' as const, hosts: ['registry.npmjs.org'] } }
      const limited = new HostExecutor({
        ...options,
        planning: { ...options.planning, policy },
        worker: TELLING_WORKER,
        sandboxes: { registry: sandboxes, policy: { ...policy, runtimes: ['docker', 'local'] }, network: 'open' },
      })
      const yaml = (setting: string) =>
        `tasks:\n  build:\n    image: node:22\n    network: ${setting}\n    cmds: [npm ci]\n`
      const { events, error } = await executeWith(
        limited,
        sandboxRun(await publish({ '.hammerkit.yaml': yaml('none') }))
      )
      expect(error).toBeUndefined()
      expect(events).toContainEqual({ type: 'log', task: 't', stream: 'stdout', text: JSON.stringify(ceiling) })

      const open = await executeWith(limited, sandboxRun(await publish({ '.hammerkit.yaml': yaml('open') })))
      expect(open.error?.message).toMatch(/more than this server allows/)
    })

    it('keeps the cache of a sandbox run apart from runs of the repository, one per owner', async () => {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
      await execute(run(hash))
      expect((await executeWith(onSandbox(), sandboxRun(hash))).error).toBeUndefined()
      const spaces = readdirSync(join(root, 'cache')).sort()
      expect(spaces).toHaveLength(2)
      expect(spaces.filter((name) => name.startsWith('sandbox-'))).toHaveLength(1)
    })

    it('gives a ref run of the same repository a cache miss after a sandbox run', async () => {
      const hash = await publish({
        '.hammerkit.yaml':
          'tasks:\n  build:\n    src: [input.txt]\n    generates: [out]\n    cmds:\n      - mkdir -p out\n      - cp input.txt out/copy.txt\n',
      })
      // the same files as the repository: a shared cache would hand the sandbox's outputs over
      const onTheSandbox = await executeWith(onSandbox(), sandboxRun(hash, { id: 'run_sandbox' }))
      expect(onTheSandbox.error).toBeUndefined()
      expect(onTheSandbox.events).toContainEqual(
        expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' })
      )
      const fromTheRef = await execute(run(hash, { id: 'run_ref' }))
      expect(fromTheRef.error).toBeUndefined()
      expect(fromTheRef.events).toContainEqual(
        expect.objectContaining({ type: 'task', task: 'build', state: 'succeeded' })
      )
      expect(fromTheRef.events).not.toContainEqual(
        expect.objectContaining({ type: 'task', task: 'build', state: 'cached' })
      )
      const spaces = readdirSync(join(root, 'cache'))
      expect(spaces.some((name) => name.startsWith('sandbox-'))).toBe(true)
      expect(spaces.some((name) => name.startsWith('ref-'))).toBe(true)
    })

    it('fails a run on a sandbox that was deleted, and one without sandboxes', async () => {
      const hash = await publish({ '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [echo ok]\n' })
      expect((await execute(sandboxRun(hash))).error?.message).toBe('this server keeps no sandboxes')
      await sandboxes.remove(alice, sandboxId)
      expect((await executeWith(onSandbox(), sandboxRun(hash))).error?.message).toBe(
        `the sandbox ${sandboxId} was deleted`
      )
    })
  })
})

describe('volumeScope', () => {
  const run = (source: object, sub: string) => ({ source, owner: { iss: 'https://idp.corp', sub } }) as unknown as Run
  const ref = { type: 'ref', repo: 'git.test/corp/app' }

  it("keeps the volumes of one caller's runs of a source together", () => {
    expect(volumeScope(run(ref, 'alice'))).toBe(volumeScope(run({ ...ref, commit: 'other' }, 'alice')))
    expect(volumeScope(run(ref, 'alice'))).toMatch(/^ref-[0-9a-f]{24}$/)
  })

  it('keeps them apart between callers and between sources', () => {
    const scopes = [
      volumeScope(run(ref, 'alice')),
      volumeScope(run(ref, 'bob')),
      volumeScope(run({ type: 'ref', repo: 'git.test/corp/other' }, 'alice')),
      volumeScope(run({ type: 'sandbox', id: 's1' }, 'alice')),
      volumeScope(run({ type: 'upload' }, 'alice')),
    ]
    expect(new Set(scopes).size).toBe(scopes.length)
  })
})
