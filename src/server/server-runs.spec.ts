import { createHash } from 'crypto'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { createTestCase } from '../testing/test-case'
import { createTestKey, signToken, startTestIssuer } from '../testing/test-issuer'
import { readServerConfig } from './server-config'
import { HOST_ENV_ALLOW } from '../testing/host-env'
import { COMMIT, REPO, SOURCES_YAML, fakeRepos } from '../testing/repos'
import { TEST_WORKER } from '../testing/worker'
import { RepoAccessOptions } from './repo-access'
import { Environment } from '../executer/environment'
import { RunExecutor, RunRegistry } from './runs'
import { RunningServer, startServer } from './server'
import { RETRY_HEADER } from './http'
import { LOCAL_TASKS_REFUSAL } from './run-artifacts'

// alice requests runs on prod, which bob approves; bob publishes the build files,
// carol only runs what needs no credentials of prod
const policy = `
runs: { env: { allow: ${JSON.stringify(HOST_ENV_ALLOW)} }, RUNS }
runtimes: [docker, local]
secretProviders:
  echo: { command: [${JSON.stringify(process.execPath)}, -e, "process.stdout.write(process.argv[1])", "{{ref}}"] }
accounts:
  op-payments-dev: { providers: { echo: { env: {} } } }
  op-payments-ci: { providers: { echo: { env: {} } } }
  op-payments-prod: { providers: { echo: { env: {} } }, source: [ref], refs: [main, "release/*"] }
  op-payments-registry: { providers: { echo: { env: {} } }, source: [ref], refs: [main, "v*"], commitOn: [main] }
entitlements:
  - subject: { iss: ISSUER, sub: alice }
    accounts: { op-payments-dev: use, op-payments-ci: use, op-payments-prod: request }
    repos: [github.com/corp/*]
    builds: run
  - subject: { iss: ISSUER, sub: bob }
    accounts: { op-payments-dev: use, op-payments-ci: use, op-payments-prod: use, op-payments-registry: use }
    repos: [github.com/corp/*, gitlab.corp.com/**]
    builds: publish
  - subject: { iss: ISSUER, sub: carol }
    accounts: { op-payments-ci: use }
    repos: [github.com/corp/*]
    builds: run
  - subject: { iss: ISSUER, sub: dave }
    accounts: { op-payments-dev: use }
    repos: [github.com/corp/*]
    builds: run
  - subject: { iss: ISSUER, sub: erin }
    observe: true
`

// the responses of this api are json
interface JsonResponse extends Response {
  json(): Promise<any>
}

interface Api {
  server: RunningServer
  // the config the server was started with, to read it again
  env: Environment
  file: string
  // stops the server and starts it again on the same storage
  restart: (executor?: RunExecutor) => Promise<void>
  log: string[]
  token: (sub?: string, claims?: Record<string, string>) => string
  call: (
    method: string,
    path: string,
    // `claims`: more of the token, such as the `name` the scope `profile` gives
    options?: { sub?: string | null; claims?: Record<string, string>; body?: unknown; headers?: Record<string, string> }
  ) => Promise<JsonResponse>
  submit: (body: unknown, sub?: string) => Promise<JsonResponse>
}

async function withApi(
  name: string,
  executor: RunExecutor | undefined,
  fn: (api: Api) => Promise<void>,
  extraConfig = '',
  repos: RepoAccessOptions = fakeRepos,
  // more keys of `runs`, as the inside of a yaml flow mapping
  runs = ''
) {
  const key = createTestKey('ES256', 'k1')
  const idp = await startTestIssuer([key])
  try {
    await createTestCase(name, {}).setup(async (cwd, env) => {
      const file = join(cwd, 'server.yaml')
      writeFileSync(
        file,
        `listen: { port: 0 }\nstorage: { directory: ${JSON.stringify(
          join(cwd, 'server-data')
        )} }\nissuers:\n  - { issuer: "${idp.url}", audience: hammerkit }\n${policy
          .replace(/ISSUER/g, `"${idp.url}"`)
          .replace('RUNS', runs)}${SOURCES_YAML}${extraConfig}`
      )
      const log: string[] = []
      // the tools a run needs to find, git and the shell, come from the environment of the server
      const serverEnv = { ...env, processEnvs: { ...process.env } }
      const start = async (executor: RunExecutor | undefined) =>
        startServer(await readServerConfig(serverEnv, file), serverEnv, {
          log: (line) => log.push(line),
          executor,
          repos,
          worker: TEST_WORKER,
        })
      let server = await start(executor)
      const token = (sub = 'alice', claims: Record<string, string> = {}) =>
        signToken(key, { ...claims, iss: idp.url, sub, aud: 'hammerkit', exp: Math.floor(Date.now() / 1000) + 300 })
      // the url changes with the port of a new start
      const call: Api['call'] = (method, path, options = {}) =>
        fetch(`${server.url}${path}`, {
          method,
          headers: {
            ...(options.sub === null ? {} : { authorization: `Bearer ${token(options.sub, options.claims)}` }),
            ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...options.headers,
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        }) as Promise<JsonResponse>
      const submit = (body: unknown, sub?: string) => call('POST', '/v1/runs', { body, sub })
      try {
        const published = await call('POST', '/v1/definitions', { body: bundle, sub: 'bob' })
        if (published.status !== 201) {
          throw new Error(
            `could not publish the build file: ${published.status} ${JSON.stringify(await published.json())}`
          )
        }
        request.definition = (await published.json()).hash
        await fn({
          get server() {
            return server
          },
          env: serverEnv,
          file,
          restart: async (next) => {
            await server.close()
            server = await start(next)
          },
          log,
          token,
          call,
          submit,
        })
      } finally {
        await server.close()
      }
    })
  } finally {
    await idp.close()
  }
}

const bundle = {
  files: {
    '.hammerkit.yaml': [
      'tasks:',
      '  build:',
      '    cmds: [echo build]',
      '  test:',
      '    deps: [build]',
      '    cmds: [echo test]',
      '  integration:',
      '    labels: { group: slow }',
      '    deps: [ci-secret]',
      '    cmds: [echo integration]',
      '  ci-secret:',
      '    secrets:',
      '      - { from: "echo:ci", account: op-payments-ci, env: TOKEN }',
      '    cmds: [echo ci]',
      '  push:',
      '    secrets:',
      '      - { from: "echo:registry", account: op-payments-registry, env: TOKEN }',
      '    cmds: [echo push]',
      '  deploy:',
      '    deps: [build]',
      '    secrets:',
      '      - { from: "echo:prod", account: op-payments-prod, env: KUBE_TOKEN }',
      '    cmds: [echo deploy]',
      'services:',
      '  db:',
      '    image: postgres:16',
      '  cache:',
      '    image: redis:7',
      '  deployer:',
      '    image: alpine:3',
      '    secrets:',
      '      - { from: "echo:prod", account: op-payments-prod, env: KUBE_TOKEN }',
      '',
    ].join('\n'),
  },
}
// the hash is filled in once the build file is published
const request = {
  definition: '',
  tasks: ['build'],
  source: { type: 'ref', repo: REPO, ref: 'main' },
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function untilState(api: Api, id: string, states: string[], sub?: string) {
  // a run from a git ref fetches a checkout and starts a shell, which takes seconds on Windows
  const until = Date.now() + 30_000
  while (Date.now() < until) {
    const run = await (await api.call('GET', `/v1/runs/${id}`, { sub })).json()
    if (states.includes(run.state)) {
      return run
    }
    await sleep(10)
  }
  throw new Error(`run ${id} never reached ${states}`)
}

// a run that logs, then waits until the test lets it go or it is cancelled
function gated() {
  let release = () => undefined as void
  const executor: RunExecutor = {
    execute: (run, { emit, signal }) =>
      new Promise<void>((resolve, reject) => {
        emit({ type: 'task', task: run.tasks[0], state: 'running' })
        emit({ type: 'log', task: run.tasks[0], stream: 'stdout', text: 'compiling' })
        release = resolve
        signal.addEventListener('abort', () => reject(new Error('aborted')))
      }),
  }
  return { executor, release: () => release() }
}

const done: RunExecutor = {
  execute: async (run, { emit }) => {
    emit({ type: 'task', task: run.tasks[0], state: 'succeeded' })
  },
}

async function readEvents(response: Response): Promise<{ id: string; event: string; data: any }[]> {
  const text = await response.text()
  return text
    .split('\n\n')
    .filter((block) => block.includes('data: '))
    .map((block) => {
      const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(block)?.[1] ?? ''
      return { id: field('id'), event: field('event'), data: JSON.parse(field('data')) }
    })
}

describe('runs api', () => {
  it('needs a token like every other call', async () => {
    await withApi('runs-api-auth', done, async (api) => {
      expect((await api.call('POST', '/v1/runs', { sub: null, body: request })).status).toBe(401)
      expect((await api.call('GET', '/v1/runs', { sub: null })).status).toBe(401)
    })
  })

  it('accepts a run that needs no account, executes it and shows its state', async () => {
    await withApi('runs-api-submit', done, async (api) => {
      const response = await api.submit(request)
      expect(response.status).toBe(202)
      const run = await response.json()
      expect(run).toMatchObject({
        definition: expect.stringMatching(/^sha256:/),
        state: 'queued',
        tasks: ['build'],
        accounts: [],
        source: request.source,
      })
      expect(run.approvals).toBeUndefined()
      expect(run.owner).toBeUndefined()
      expect(run.id).toMatch(/^run_/)

      const finished = await untilState(api, run.id, ['succeeded', 'failed'])
      expect(finished.state).toBe('succeeded')
      expect(api.log.join('\n')).toMatch(
        new RegExp(`run ${run.id} iss=\\S+ sub=alice accounts=\\[\\] source=ref tasks=1`)
      )
      const list = await (await api.call('GET', '/v1/runs')).json()
      expect(list.runs.map((r: { id: string }) => r.id)).toEqual([run.id])
    })
  })

  it('derives the accounts of a run from the secrets of what it executes', async () => {
    await withApi('runs-api-accounts', done, async (api) => {
      const ci = await api.submit({ ...request, tasks: ['ci-secret'] })
      expect(ci.status).toBe(202)
      expect(await ci.json()).toMatchObject({ accounts: ['op-payments-ci'], state: 'queued' })

      // the dependencies and the tasks a label selects count, not only the ones named
      const labelled = await api.submit({
        definition: request.definition,
        source: request.source,
        options: { filter: ['group=slow'] },
      })
      expect((await labelled.json()).accounts).toEqual(['op-payments-ci'])
      const nothing = await api.submit({ ...request, tasks: ['build', 'test'] })
      expect((await nothing.json()).accounts).toEqual([])
    })
  })

  it('holds a run on an account the caller can only request, and shows who may approve', async () => {
    await withApi('runs-api-request', done, async (api) => {
      const response = await api.submit({ ...request, tasks: ['deploy'] })
      expect(response.status).toBe(202)
      const run = await response.json()
      expect(run).toMatchObject({
        state: 'awaiting-approval',
        accounts: ['op-payments-prod'],
        // no approvals.timeout is set, so the approval has no time limit
        approvals: [{ account: 'op-payments-prod' }],
      })
      expect(api.log.join('\n')).toContain('accounts=[op-payments-prod] source=ref tasks=1 approval=[op-payments-prod]')
      // bob uses prod and approves; the account is read from the files, not from the request
      expect((await api.call('POST', `/v1/approvals/${run.id}/approve`, { sub: 'bob' })).status).toBe(200)
      expect((await untilState(api, run.id, ['succeeded', 'failed'])).state).toBe('succeeded')
    })
  })

  it('refuses an account the caller has no level on, naming it', async () => {
    await withApi('runs-api-no-level', done, async (api) => {
      const refused = await api.submit({ ...request, tasks: ['deploy'] }, 'carol')
      expect(refused.status).toBe(403)
      expect((await refused.json()).error).toContain('you may not use the account op-payments-prod')
      expect(api.log.join('\n')).toContain('refuse run')
      // what needs no account still runs for her
      expect((await api.submit({ ...request, tasks: ['build'] }, 'carol')).status).toBe(202)

      // a caller without any entitlement may not run at all
      const none = await api.submit(request, 'mallory')
      expect(none.status).toBe(403)
      expect((await none.json()).error).toContain('not entitled')
    })
  })

  it('refuses a run of an account from a ref it does not allow', async () => {
    await withApi('runs-api-refs', done, async (api) => {
      const feature = await api.submit(
        { ...request, tasks: ['deploy'], source: { type: 'ref', repo: REPO, ref: 'feature' } },
        'bob'
      )
      expect(feature.status).toBe(403)
      expect((await feature.json()).error).toContain('only used by runs from main, release/*')
      const release = await api.submit(
        { ...request, tasks: ['deploy'], source: { type: 'ref', repo: REPO, ref: 'release/1.2' } },
        'bob'
      )
      expect(release.status).toBe(202)
      // a commit names no branch
      const commit = await api.submit(
        { ...request, tasks: ['deploy'], source: { type: 'ref', repo: REPO, ref: 'a'.repeat(40) } },
        'bob'
      )
      expect(commit.status).toBe(403)
    })
  })

  it('does not take an account in the request', async () => {
    await withApi('runs-api-no-account-field', done, async (api) => {
      expect((await api.submit({ ...request, account: 'op-payments-dev' })).status).toBe(400)
    })
  })

  it('does not run from an upload yet, and says so at once', async () => {
    await withApi('runs-api-source', done, async (api) => {
      const content = 'hello'
      const sha256 = createHash('sha256').update(content).digest('hex')
      const tree = await (
        await api.call('POST', '/v1/sources', { body: { files: [{ path: 'a.txt', sha256, size: content.length }] } })
      ).json()
      const upload = { ...request, source: { type: 'upload', snapshot: tree.snapshot } }
      // a tree that is not complete cannot be run
      const incomplete = await api.submit(upload, 'alice')
      expect(incomplete.status).toBe(400)
      expect((await incomplete.json()).error).toContain('not complete')
      await fetch(`${api.server.url}/v1/sources/blobs/${sha256}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${api.token('alice')}` },
        body: content,
      })
      const complete = await api.submit(upload, 'alice')
      expect(complete.status).toBe(501)
      expect((await complete.json()).error).toContain('upload')
      const unknown = await api.submit({ ...request, source: { type: 'upload', snapshot: `sha256:${'0'.repeat(64)}` } })
      expect(unknown.status).toBe(400)
      expect((await unknown.json()).error).toContain('not known')
    })
  })

  it('rejects a request that is not well formed', async () => {
    await withApi('runs-api-invalid', done, async (api) => {
      const post = (body: unknown, headers?: Record<string, string>) => api.call('POST', '/v1/runs', { body, headers })
      expect((await post({ ...request, tasks: [] })).status).toBe(400)
      expect((await post({ ...request, extra: 1 })).status).toBe(400)
      expect((await post({ tasks: ['build'], source: request.source })).status).toBe(400)
      expect((await post({ ...request, source: { type: 'path', path: '/etc' } })).status).toBe(400)
      expect((await post({ ...request, tasks: [''] })).status).toBe(400)

      const text = await api.call('POST', '/v1/runs', { headers: { 'content-type': 'text/plain' } })
      expect(text.status).toBe(415)
      const broken = await fetch(`${api.server.url}/v1/runs`, {
        method: 'POST',
        headers: { authorization: `Bearer ${api.token()}`, 'content-type': 'application/json' },
        body: '{ nope',
      })
      expect(broken.status).toBe(400)
      expect(((await broken.json()) as { error: string }).error).toBe('the body is not valid JSON')

      const big = await post({ ...request, tasks: ['x'.repeat(200)].concat(Array(500).fill('y'.repeat(200))) })
      expect(big.status).toBe(413)
    })
  })

  it('pins the version of the build file a run uses', async () => {
    await withApi('runs-api-definition', done, async (api) => {
      const pinned = await api.submit(request)
      const run = await pinned.json()
      expect(run.definition).toEqual(request.definition)

      // a hash that was never published, a task the build file doesn't have
      const missing = await api.submit({ ...request, definition: `sha256:${'0'.repeat(64)}` })
      expect(missing.status).toBe(400)
      expect((await missing.json()).error).toContain('there is no published build file sha256:0000')
      const unknown = await api.submit({ ...request, tasks: ['build', 'nope', 'rm-rf'] })
      expect(unknown.status).toBe(400)
      expect((await unknown.json()).error).toBe(`${request.definition} has no task "nope", "rm-rf"`)
      // a build file is named by its hash only: no name, no latest
      for (const definition of [undefined, 'latest', 'payments', 'v2', { name: 'payments' }]) {
        const named = await api.submit({ ...request, definition })
        expect(named.status).toBe(400)
        expect((await named.json()).error).toMatch(/^definition: /)
      }
    })
  })

  it('takes the settings of a run and keeps them with it', async () => {
    await withApi('runs-api-options', done, async (api) => {
      const options = {
        env: 'staging',
        filter: ['group=unit'],
        exclude: ['slow'],
        cache: 'none',
        cacheReadOnly: true,
        timeout: '1h30m',
        maxTimeout: '2m',
        skipDeps: false,
      }
      const response = await api.submit({ ...request, options })
      expect(response.status).toBe(202)
      expect((await response.json()).options).toEqual(options)
      // without any, the run has none and the server decides
      expect((await (await api.submit(request)).json()).options).toEqual({})
      // labels can select the tasks instead of names
      expect(
        (
          await api.submit({
            definition: request.definition,
            source: request.source,
            options: { filter: ['group=unit'] },
          })
        ).status
      ).toBe(202)
    })
  })

  it('passes arguments to the one task a run names, and to no run that reads secrets', async () => {
    await withApi('runs-api-args', done, async (api) => {
      const args = ['src/login.spec.ts', '-t', 'a; rm -rf /']
      const response = await api.submit({ ...request, tasks: ['deploy'], options: { args: ['--dry-run'] } })
      expect(response.status).toBe(400)
      expect((await response.json()).error).toBe(
        'deploy reads the secret KUBE_TOKEN, it takes no arguments on a server: an argument could make it print them'
      )
      expect(api.log.some((line) => line.includes('refuse run') && line.includes('deploy reads the secret'))).toBe(true)

      // nor to a task whose dependency reads one: the dependency can hand it on in its outputs
      const integration = await api.submit({ ...request, tasks: ['integration'], options: { args } })
      expect(integration.status).toBe(400)
      expect((await integration.json()).error).toBe(
        'integration takes no arguments on a server: ci-secret in its run reads the secret TOKEN, and an argument could make integration print what ci-secret hands on'
      )

      const test = await api.submit({ ...request, tasks: ['test'], options: { args } })
      expect(test.status).toBe(202)
      const run = await test.json()
      expect(run.options.args).toEqual(args)
      // the approver and the caller see the command as it runs, the dependency gets no arguments
      expect(run.plan.test.command).toBe(`echo test 'src/login.spec.ts' '-t' 'a; rm -rf /'`)
      expect(run.plan.build.command).toBe('echo build')

      const refuse = async (body: unknown, message: string | RegExp) => {
        const refused = await api.submit(body)
        expect(refused.status).toBe(400)
        expect((await refused.json()).error).toMatch(message)
      }
      await refuse({ ...request, tasks: ['build', 'test'], options: { args } }, /arguments go to one task/)
      await refuse({ ...request, tasks: ['db'], options: { args } }, 'db is a service, arguments go to a task')
      await refuse(
        { definition: request.definition, source: request.source, options: { filter: ['group=slow'], args } },
        /arguments go to one task/
      )
      await refuse({ ...request, options: { args: Array(101).fill('x') } }, /options.args/)
      await refuse({ ...request, options: { args: ['x'.repeat(16 * 1024 + 1)] } }, /longer than 16 KiB together/)
      await refuse({ ...request, options: { args: ['a\0b'] } }, /NUL character/)
      await refuse({ ...request, options: { args: [1] } }, /options.args/)
      // the limits themselves are allowed, and 16 KiB counts bytes, not characters
      const at = async (args: string[]) => (await api.submit({ ...request, tasks: ['test'], options: { args } })).status
      expect(await at(Array(100).fill('x'))).toBe(202)
      expect(await at(['x'.repeat(16 * 1024)])).toBe(202)
      expect(await at(['\u00e9'.repeat(8193)])).toBe(400)
      // no arguments are no arguments
      expect((await api.submit({ ...request, tasks: ['build', 'test'], options: { args: [] } })).status).toBe(202)
    })
  })

  it('passes arguments only to the tasks that say args: true under runs.args: declared', async () => {
    await withApi(
      'runs-api-args-declared',
      done,
      async (api) => {
        const refused = await api.submit({ ...request, tasks: ['test'], options: { args: ['-x'] } })
        expect(refused.status).toBe(400)
        expect((await refused.json()).error).toBe(
          'test takes no arguments on this server: it takes them only for tasks that say args: true (runs.args: declared)'
        )
        // without arguments the task runs as before
        expect((await api.submit({ ...request, tasks: ['test'] })).status).toBe(202)

        const shell = { files: { '.hammerkit.yaml': 'tasks:\n  sh:\n    args: true\n    cmds: [echo]\n' } }
        const published = await api.call('POST', '/v1/definitions', { body: shell, sub: 'bob' })
        expect(published.status).toBe(201)
        const { hash } = await published.json()
        const run = await api.submit({ ...request, definition: hash, tasks: ['sh'], options: { args: ['-x'] } })
        expect(run.status).toBe(202)
        expect((await run.json()).plan.sh.args).toBe(true)
      },
      '',
      fakeRepos,
      'args: declared'
    )
  })

  it('refuses a task that reads a secret with more network than runs.secretNetwork allows', async () => {
    await withApi('runs-api-secret-network', done, async (api) => {
      // the operator limits what reads a secret, on a server that runs containers only
      writeFileSync(
        api.file,
        readFileSync(api.file, 'utf8')
          .replace('runtimes: [docker, local]', 'runtimes: [docker]')
          .replace('runs: {', 'runs: { secretNetwork: none,')
      )
      await api.restart()
      const file = (network: string) => ({
        files: {
          '.hammerkit.yaml': [
            'tasks:',
            '  ci:',
            '    image: node:22',
            network,
            '    secrets:',
            '      - { from: "echo:ci", account: op-payments-ci, env: TOKEN }',
            '    cmds: [echo ci]',
            '  build:',
            '    image: node:22',
            '    cmds: [echo build]',
            '',
          ].join('\n'),
        },
      })
      const open = await api.call('POST', '/v1/definitions', { body: file(''), sub: 'bob' })
      expect(open.status).toBe(400)
      expect((await open.json()).error).toContain(
        'ci: asks for network open, more than this server allows to what reads the secret TOKEN (runs.secretNetwork: none)'
      )
      // what reads no secret keeps its network, a limited one passes
      const limited = await api.call('POST', '/v1/definitions', { body: file('    network: none'), sub: 'bob' })
      expect(limited.status).toBe(201)
      const { hash } = await limited.json()
      expect((await api.submit({ ...request, definition: hash, tasks: ['ci', 'build'] })).status).toBe(202)
      // a version published before the setting is refused when it runs
      const before = await api.submit({ ...request, tasks: ['ci-secret'] })
      expect(before.status).toBe(400)
      expect((await before.json()).error).toContain('ci-secret: is a local task')
    })
  })

  it('plans a run with what it is from, so its approver reads what the tasks see', async () => {
    await withApi('runs-api-run-source', gated().executor, async (api) => {
      const tagged = {
        files: {
          '.hammerkit.yaml': [
            'tasks:',
            '  tag:',
            '    image: alpine:${BRANCH}',
            "    envs: { BRANCH: '${HAMMERKIT_RUN_REF:-local}' }",
            '    cmds: [echo tag]',
            '',
          ].join('\n'),
        },
      }
      const published = await api.call('POST', '/v1/definitions', { body: tagged, sub: 'bob' })
      expect(published.status).toBe(201)
      const { hash } = await published.json()
      const submitted = await api.submit({ ...request, definition: hash, tasks: ['tag'] })
      expect(submitted.status).toBe(202)
      expect((await submitted.json()).plan.tag.image).toBe('alpine:main')
    })
  })

  it('rejects settings that are not for a server or not safe', async () => {
    await withApi('runs-api-bad-options', done, async (api) => {
      for (const options of [
        { file: 'ci/hammerkit.yaml' },
        { cache: 'forever' },
        { timeout: 'soon' },
        { maxTimeout: 'soon' },
        { watch: true },
        { concurrency: 64 },
        { filter: 'unit' },
      ]) {
        const response = await api.submit({ ...request, options })
        expect([JSON.stringify(options), response.status]).toEqual([JSON.stringify(options), 400])
      }
      // neither a task nor a label to select them
      expect((await api.submit({ definition: request.definition, source: request.source })).status).toBe(400)
    })
  })

  it('shows a run to its owner only', async () => {
    await withApi('runs-api-owner', gated().executor, async (api) => {
      const run = await (await api.submit(request)).json()
      for (const path of [`/v1/runs/${run.id}`, `/v1/runs/${run.id}/events`]) {
        expect((await api.call('GET', path, { sub: 'bob' })).status).toBe(404)
      }
      expect((await api.call('POST', `/v1/runs/${run.id}/cancel`, { sub: 'bob' })).status).toBe(404)
      expect((await (await api.call('GET', '/v1/runs', { sub: 'bob' })).json()).runs).toEqual([])
      expect((await api.call('GET', `/v1/runs/${run.id}`)).status).toBe(200)
    })
  })

  it('shows the queue and the limits of the caller, and every run to who observes', async () => {
    await withApi(
      'runs-api-overview',
      gated().executor,
      async (api) => {
        const first = await (await api.submit(request)).json()
        await untilState(api, first.id, ['running'])
        const second = await (await api.submit(request)).json()
        const bobs = await (await api.submit(request, 'bob')).json()
        const waiting = await (await api.submit({ ...request, tasks: ['deploy'] })).json()

        expect((await api.call('GET', '/v1/overview', { sub: null })).status).toBe(401)
        expect((await api.call('GET', '/v1/overview', { sub: 'mallory' })).status).toBe(403)
        expect((await api.call('POST', '/v1/overview')).status).toBe(405)

        const mine = await (await api.call('GET', '/v1/overview')).json()
        expect(mine.places).toMatchObject({ max: 1, used: 1, others: 0 })
        expect(mine.places.runs.map((run: { id: string }) => run.id)).toEqual([first.id])
        expect(mine.queue).toEqual([
          {
            position: 1,
            mine: true,
            run: expect.objectContaining({ id: second.id }),
            waitsFor: { type: 'place', used: 1, max: 1 },
          },
          { position: 2, mine: false, waitsFor: { type: 'place', used: 1, max: 1 } },
        ])
        expect(mine.limits).toMatchObject({
          running: { used: 1, limit: 2, runs: [first.id] },
          queued: { used: 1, limit: 20, runs: [second.id] },
          waiting: { used: 1, limit: 10, runs: [waiting.id] },
        })
        expect(mine.approvals.runs.map((run: { id: string }) => run.id)).toEqual([waiting.id])
        expect(JSON.stringify(mine)).not.toContain(bobs.id)

        // bob uses prod: he sees the run he may approve, with who asked
        const approver = await (await api.call('GET', '/v1/overview', { sub: 'bob' })).json()
        expect(approver.approvals.runs).toEqual([
          expect.objectContaining({ id: waiting.id, owner: expect.objectContaining({ sub: 'alice' }) }),
        ])

        const observer = await (await api.call('GET', '/v1/overview', { sub: 'erin' })).json()
        expect(observer.you).toMatchObject({ sub: 'erin', observe: true })
        expect(observer.queue.map((entry: { run: { id: string } }) => entry.run.id)).toEqual([second.id, bobs.id])

        // a queued run says where it stands, in the list and on its own
        const own = await (await api.call('GET', `/v1/runs/${second.id}`)).json()
        expect(own.queue).toEqual({ position: 1, waitsFor: { type: 'place', used: 1, max: 1 } })
        const listed = await (await api.call('GET', '/v1/runs?state=queued')).json()
        expect(listed.runs).toEqual([expect.objectContaining({ id: second.id, queue: own.queue })])

        expect((await api.call('GET', '/v1/runs?scope=all')).status).toBe(403)
        expect((await api.call('GET', '/v1/runs?state=sleeping')).status).toBe(400)
        const all = await (await api.call('GET', '/v1/runs?scope=all', { sub: 'erin' })).json()
        expect(all.runs.map((run: { id: string }) => run.id)).toEqual([waiting.id, bobs.id, second.id, first.id])
        expect(all.runs[1].owner).toMatchObject({ sub: 'bob' })
        expect(all.runs[1].options).toBeUndefined()
        const visible = await (await api.call('GET', '/v1/runs?scope=visible&kind=tasks', { sub: 'bob' })).json()
        expect(visible.runs.map((run: { id: string }) => run.id)).toEqual([waiting.id, bobs.id])
        // erin observes, she can not stop what she sees, but reads it whole and its log
        expect((await api.call('POST', `/v1/runs/${bobs.id}/cancel`, { sub: 'erin' })).status).toBe(404)
        expect(await (await api.call('GET', `/v1/runs/${bobs.id}`, { sub: 'erin' })).json()).toMatchObject({
          id: bobs.id,
          owner: { sub: 'bob' },
        })
        expect((await api.call('GET', `/v1/runs/${bobs.id}/logs`, { sub: 'erin' })).status).toBe(200)
        expect((await api.call('GET', `/v1/runs/${bobs.id}/logs`)).status).toBe(404)
      },
      '',
      fakeRepos,
      'maxConcurrent: 1, activity: involved'
    )
  })

  it('names the owner of a run as their token did, to the others who see it', async () => {
    await withApi('runs-api-owner-name', done, async (api) => {
      const named = await (
        await api.call('POST', '/v1/runs', { sub: 'bob', claims: { name: 'Bob Keller' }, body: request })
      ).json()
      const plain = await (await api.submit(request, 'bob')).json()
      const listed = (await (await api.call('GET', '/v1/runs?scope=visible')).json()).runs
      const owner = (id: string) => listed.find((run: { id: string }) => run.id === id)?.owner
      expect(owner(named.id)).toMatchObject({ sub: 'bob', name: 'Bob Keller' })
      expect(owner(plain.id)).toEqual(expect.not.objectContaining({ name: expect.anything() }))
    })
  })

  it('shows everyone with an entitlement the runs of all, without their arguments or log', async () => {
    await withApi('runs-api-activity', done, async (api) => {
      const bobs = await (await api.submit(request, 'bob')).json()
      await untilState(api, bobs.id, ['succeeded'], 'bob')
      const visible = await (await api.call('GET', '/v1/runs?scope=visible')).json()
      expect(visible.runs).toEqual([
        expect.objectContaining({ id: bobs.id, owner: expect.objectContaining({ sub: 'bob' }) }),
      ])
      expect(visible.runs[0].options).toBeUndefined()
      expect(visible.runs[0].plan).toBeUndefined()
      expect(visible.runs[0].timings).toEqual({ [bobs.tasks[0]]: expect.objectContaining({ status: 'succeeded' }) })
      // one of them, as the list shows it: GET /v1/runs/<id> is for its owner
      const one = await (await api.call('GET', `/v1/runs?scope=visible&id=${bobs.id}`)).json()
      expect(one.runs.map((run: { id: string }) => run.id)).toEqual([bobs.id])
      expect(await (await api.call('GET', '/v1/runs?scope=visible&id=run_aaaaaaaaaaaaaaaa')).json()).toEqual({
        runs: [],
      })
      expect((await api.call('GET', '/v1/runs?id=nope')).status).toBe(400)
      expect((await api.call('GET', `/v1/runs/${bobs.id}`)).status).toBe(404)
      expect(await (await api.call('GET', '/v1/runs?scope=mine')).json()).toEqual({ runs: [] })
      expect((await api.call('GET', `/v1/runs/${bobs.id}/logs`)).status).toBe(404)
      const tasks = await (await api.call('GET', '/v1/tasks')).json()
      expect(tasks.tasks).toEqual(
        expect.arrayContaining([expect.objectContaining({ repo: 'github.com/corp/payments', runs: 1 })])
      )
      // with the build file the task ran from the last time: its version and where it is
      expect(tasks.tasks[0].last).toMatchObject({ definition: request.definition, entry: '.hammerkit.yaml' })
      // over a period, with the oldest run it counts, so a page can say what the numbers cover
      const lastHour = await (await api.call('GET', '/v1/tasks?since=1h')).json()
      expect(lastHour.tasks).toEqual(tasks.tasks)
      expect(lastHour.oldest).toBe(bobs.createdAt)
      expect(tasks.oldest).toBe(bobs.createdAt)
      expect((await api.call('GET', '/v1/tasks?since=later')).status).toBe(400)
      const before = new Date(Date.parse(bobs.createdAt) - 60_000).toISOString()
      expect((await (await api.call('GET', `/v1/tasks?since=1d&until=${before}`)).json()).tasks).toEqual([])
      expect(await (await api.call('GET', '/v1/tasks?scope=mine')).json()).toEqual({ tasks: [] })
      const capacity = await (await api.call('GET', '/v1/capacity')).json()
      expect(capacity).toMatchObject({ backend: 'host', groups: [] })
      expect((await api.call('GET', '/v1/capacity', { sub: 'mallory' })).status).toBe(403)
    })
  })

  it('pages the runs and the tasks, filtered on the server, and answers the values of a filter', async () => {
    await withApi('runs-api-pages', done, async (api) => {
      const submitted = []
      for (const tasks of [['build'], ['test'], ['build'], ['build', 'test'], ['test']]) {
        const run = await (await api.submit({ ...request, tasks })).json()
        submitted.push(await untilState(api, run.id, ['succeeded']))
      }
      const newest = [...submitted].reverse().map((run) => run.id)
      const ids = (body: { runs: { id: string }[] }) => body.runs.map((run) => run.id)

      // without a limit everything, as before
      const whole = await (await api.call('GET', '/v1/runs')).json()
      expect(whole.next).toBeUndefined()
      expect(ids(whole)).toEqual(newest)

      // a page at a time, newest first, until no more remain
      const first = await (await api.call('GET', '/v1/runs?limit=2')).json()
      expect(ids(first)).toEqual(newest.slice(0, 2))
      expect(first.oldest).toBe(submitted[0].createdAt)
      const second = await (await api.call('GET', `/v1/runs?limit=2&cursor=${first.next}`)).json()
      expect(ids(second)).toEqual(newest.slice(2, 4))
      const last = await (await api.call('GET', `/v1/runs?limit=2&cursor=${second.next}`)).json()
      expect(ids(last)).toEqual(newest.slice(4))
      expect(last.next).toBeUndefined()

      // filtered before it is paged
      const tests = await (await api.call('GET', '/v1/runs?limit=2&task=test')).json()
      expect(ids(tests)).toEqual([submitted[4].id, submitted[3].id])
      expect(tests.next).toBeDefined()
      expect(ids(await (await api.call('GET', `/v1/runs?source=${REPO}&state=succeeded&task=build`)).json())).toEqual([
        submitted[3].id,
        submitted[2].id,
        submitted[0].id,
      ])
      expect(ids(await (await api.call('GET', '/v1/runs?source=upload')).json())).toEqual([])
      expect(ids(await (await api.call('GET', `/v1/runs?q=${submitted[1].id}`)).json())).toEqual([submitted[1].id])

      // the values of a filter, counted over what the others let through
      expect(await (await api.call('GET', '/v1/runs?values=task')).json()).toEqual({
        values: [
          { value: 'build', count: 3 },
          { value: 'test', count: 3 },
        ],
      })
      expect(await (await api.call('GET', '/v1/runs?values=task&task=build&search=TE')).json()).toEqual({
        values: [{ value: 'test', count: 3 }],
      })
      expect(await (await api.call('GET', '/v1/runs?values=source&task=test')).json()).toEqual({
        values: [{ value: REPO, count: 3 }],
      })
      const states = await (await api.call('GET', '/v1/runs?values=task&limit=1')).json()
      expect(states.values).toHaveLength(1)
      expect(
        (await (await api.call('GET', `/v1/runs?values=task&limit=1&cursor=${states.next}`)).json()).values
      ).toEqual([{ value: 'test', count: 3 }])
      // nobody else's values show
      expect(await (await api.call('GET', '/v1/runs?values=task', { sub: 'carol' })).json()).toEqual({ values: [] })

      for (const query of ['limit=0', 'limit=201', 'cursor=abc', 'limit=1&cursor=abc', 'values=owner']) {
        expect((await api.call('GET', `/v1/runs?${query}`)).status).toBe(400)
      }

      // the tasks a page at a time, in the order of a column
      const byRuns = await (await api.call('GET', '/v1/tasks?sort=task&order=asc&limit=1')).json()
      expect(byRuns.tasks.map((task: { task: string }) => task.task)).toEqual(['build'])
      expect(byRuns.oldest).toBe(submitted[0].createdAt)
      const rest = await (await api.call('GET', `/v1/tasks?sort=task&order=asc&limit=1&cursor=${byRuns.next}`)).json()
      expect(rest.tasks.map((task: { task: string }) => task.task)).toEqual(['test'])
      expect(rest.next).toBeUndefined()
      expect((await (await api.call('GET', '/v1/tasks?q=TES')).json()).tasks).toEqual([
        // the executor of this test finishes the first task of a run only
        expect.objectContaining({ task: 'test', runs: 2 }),
      ])
      expect((await (await api.call('GET', '/v1/tasks?source=upload')).json()).tasks).toEqual([])
      expect(await (await api.call('GET', '/v1/tasks?values=source')).json()).toEqual({
        values: [{ value: REPO, count: 2 }],
      })
      expect((await api.call('GET', '/v1/tasks?sort=colour')).status).toBe(400)
    })
  })

  it('cancels a running run', async () => {
    await withApi('runs-api-cancel', gated().executor, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      const cancelled = await api.call('POST', `/v1/runs/${run.id}/cancel`)
      expect(cancelled.status).toBe(200)
      expect((await untilState(api, run.id, ['cancelled'])).state).toBe('cancelled')
    })
  })

  it('refuses a run while it shuts down, and says that a client may submit it again', async () => {
    // a run that takes its time to stop, so the server is still there while it shuts down
    let release = () => undefined as void
    const slow: RunExecutor = {
      execute: () => new Promise<void>((resolve) => (release = resolve)),
    }
    await withApi('runs-api-shutting-down', slow, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      const restarting = api.restart(done)
      await sleep(50)
      const refused = await api.submit(request)
      expect(refused.status).toBe(503)
      expect(refused.headers.get(RETRY_HEADER)).toBe('safe')
      expect((await refused.json()).error).toBe('the server is shutting down')
      release()
      await restarting
    })
  })

  it('streams the events of a finished run, and only those after the last one seen', async () => {
    await withApi('runs-api-events', done, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['succeeded'])

      const all = await readEvents(await api.call('GET', `/v1/runs/${run.id}/events`))
      expect(all.map((e) => [e.id, e.event])).toEqual([
        ['1', 'state'],
        ['2', 'state'],
        ['3', 'task'],
        ['4', 'state'],
      ])
      expect(all[3].data).toMatchObject({ type: 'state', state: 'succeeded' })

      const later = await readEvents(
        await api.call('GET', `/v1/runs/${run.id}/events`, { headers: { 'last-event-id': '3' } })
      )
      expect(later.map((e) => e.id)).toEqual(['4'])
      const byQuery = await readEvents(await api.call('GET', `/v1/runs/${run.id}/events?after=2`))
      expect(byQuery.map((e) => e.id)).toEqual(['3', '4'])
    })
  })

  it('follows a run while it works and ends the stream when it is over', async () => {
    const { executor, release } = gated()
    await withApi('runs-api-follow', executor, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      const stream = api.call('GET', `/v1/runs/${run.id}/events`)
      await sleep(50)
      release()
      const events = await readEvents(await stream)
      expect(events.map((e) => e.event)).toEqual(['state', 'state', 'task', 'log', 'state'])
      expect(events[3].data).toMatchObject({ text: 'compiling', stream: 'stdout' })
      expect(events[4].data).toMatchObject({ state: 'succeeded' })
    })
  })

  it('refuses a repository the caller does not list, or the server can not read, before anything is queued', async () => {
    await withApi('runs-api-repos', undefined, async (api) => {
      const other = { ...request, source: { type: 'ref', repo: 'github.com/other/tool', ref: 'main' } }
      const refused = await api.submit(other)
      expect(refused.status).toBe(403)
      expect((await refused.json()).error).toContain('you may not run from github.com/other/tool')

      // bob may name any gitlab repository, but this server is configured for github only
      const gitlab = { ...request, source: { type: 'ref', repo: 'gitlab.corp.com/a/b/c', ref: 'main' } }
      const unreadable = await api.submit(gitlab, 'bob')
      expect(unreadable.status).toBe(400)
      expect((await unreadable.json()).error).toContain('this server can not read gitlab.corp.com/a/b/c')
      expect((await (await api.call('GET', '/v1/runs')).json()).runs).toEqual([])
    })
  })

  it('pins the ref to a commit when the run is submitted, or says why it can not', async () => {
    await withApi('runs-api-pin', undefined, async (api) => {
      const run = await (await api.submit(request)).json()
      // main is a branch of the repository at that commit, so a run of it may write a cache
      expect(run.source).toEqual({ type: 'ref', repo: REPO, ref: 'main', commit: COMMIT, branch: true })

      // a tag is no branch, and a commit names none: neither carries the flag
      const tag = await (await api.submit({ ...request, source: { type: 'ref', repo: REPO, ref: 'v1' } })).json()
      expect(tag.source).toEqual({ type: 'ref', repo: REPO, ref: 'v1', commit: COMMIT })
      const byCommit = await (await api.submit({ ...request, source: { type: 'ref', repo: REPO, ref: COMMIT } })).json()
      expect(byCommit.source).toEqual({ type: 'ref', repo: REPO, ref: COMMIT, commit: COMMIT })

      const missing = await api.submit({ ...request, source: { type: 'ref', repo: REPO, ref: 'missing' } })
      expect(missing.status).toBe(400)
      expect((await missing.json()).error).toContain('there is no branch or tag missing')
      const both = await api.submit({ ...request, source: { type: 'ref', repo: REPO, ref: 'both' } })
      expect((await both.json()).error).toContain('both a branch and a tag')

      // a CI job names the commit it checked out: one the ref is no longer at is refused
      const pinned = await api.submit({ ...request, source: { type: 'ref', repo: REPO, ref: 'main', commit: COMMIT } })
      expect(pinned.status).toBe(202)
      expect((await pinned.json()).source.commit).toBe(COMMIT)
      const moved = await api.submit({
        ...request,
        source: { type: 'ref', repo: REPO, ref: 'main', commit: 'd'.repeat(40) },
      })
      expect(moved.status).toBe(409)
      expect((await moved.json()).error).toBe(`main is at ${COMMIT} now, not at ${'d'.repeat(40)}`)
      const short = await api.submit({
        ...request,
        source: { type: 'ref', repo: REPO, ref: 'main', commit: 'abc1234' },
      })
      expect(short.status).toBe(400)
      expect((await short.json()).error).toContain('expected a full commit hash')

      // a url is not a repository, however it is written
      for (const repo of ['https://user:pw@github.com/corp/x', 'github.com/corp/../x', 'file:///etc', '-x/y']) {
        const bad = await api.submit({ ...request, source: { type: 'ref', repo, ref: 'main' } })
        expect(bad.status).toBe(400)
      }
    })
  })

  describe('commitOn of an account', () => {
    // a run of the registry account, the one with `commitOn: [main]`, submitted by bob
    const registry = (ref: string) => ({ ...request, tasks: ['push'], source: { type: 'ref', repo: REPO, ref } })

    it('takes a tag whose commit is on main, and pins the commit that was checked', async () => {
      const checked: string[] = []
      const repos: RepoAccessOptions = {
        ...fakeRepos,
        onBranch: async (_repo, commit, branch) => {
          checked.push(`${commit}:${branch}`)
          return branch === 'main'
        },
      }
      await withApi(
        'runs-api-commit-on-tag',
        undefined,
        async (api) => {
          const taken = await api.submit(registry('v1'), 'bob')
          expect(taken.status).toBe(202)
          expect((await taken.json()).source).toEqual({ type: 'ref', repo: REPO, ref: 'v1', commit: COMMIT })
          expect(checked).toEqual([`${COMMIT}:main`])
        },
        '',
        repos
      )
    })

    it('refuses a tag whose commit is not on main, naming the account and the branches', async () => {
      const repos: RepoAccessOptions = { ...fakeRepos, onBranch: async () => false }
      await withApi(
        'runs-api-commit-on-off',
        undefined,
        async (api) => {
          const refused = await api.submit(registry('v1'), 'bob')
          expect(refused.status).toBe(403)
          expect((await refused.json()).error).toBe(
            'the account op-payments-registry is only used by runs from commits on main, this commit is on none of them'
          )
          expect((await (await api.call('GET', '/v1/runs')).json()).runs).toEqual([])
        },
        '',
        repos
      )
    })

    it('takes a branch run on main', async () => {
      const repos: RepoAccessOptions = { ...fakeRepos, onBranch: async (_repo, _commit, branch) => branch === 'main' }
      await withApi(
        'runs-api-commit-on-branch',
        undefined,
        async (api) => {
          const taken = await api.submit(registry('main'), 'bob')
          expect(taken.status).toBe(202)
          expect((await taken.json()).source).toMatchObject({ ref: 'main', commit: COMMIT })
        },
        '',
        repos
      )
    })

    it('leaves an account without commitOn as it was, and checks nothing', async () => {
      const checked: string[] = []
      const repos: RepoAccessOptions = {
        ...fakeRepos,
        onBranch: async (_repo, _commit, branch) => {
          checked.push(branch)
          return false
        },
      }
      await withApi(
        'runs-api-commit-on-none',
        undefined,
        async (api) => {
          const ci = await api.submit(
            { ...request, tasks: ['ci-secret'], source: { type: 'ref', repo: REPO, ref: 'v1' } },
            'bob'
          )
          expect(ci.status).toBe(202)
          expect(checked).toEqual([])
        },
        '',
        repos
      )
    })

    it('refuses when the check failed, with the fixed text, and logs the detail', async () => {
      const repos: RepoAccessOptions = {
        ...fakeRepos,
        onBranch: async () => {
          throw new Error('fatal: unable to access the token github-token-value')
        },
      }
      await withApi(
        'runs-api-commit-on-failed',
        undefined,
        async (api) => {
          const failed = await api.submit(registry('v1'), 'bob')
          expect(failed.status).toBe(409)
          expect((await failed.json()).error).toBe(
            'the commit of the run could not be checked to be on main for the account op-payments-registry: the branch check failed'
          )
          expect(api.log.some((line) => line.includes('fatal: unable to access the token'))).toBe(true)
        },
        '',
        repos
      )
    })

    it('answers a resolve that says the ref is unknown with 400, and any other failure with 502', async () => {
      const repos: RepoAccessOptions = {
        ...fakeRepos,
        resolve: async (repo, ref, signal, only) => {
          if (ref === 'broken') {
            throw new Error('network down')
          }
          return (fakeRepos.resolve as NonNullable<RepoAccessOptions['resolve']>)(repo, ref, signal, only)
        },
      }
      await withApi(
        'runs-api-commit-on-resolve',
        undefined,
        async (api) => {
          const unknown = await api.submit(registry('missing'), 'bob')
          expect(unknown.status).toBe(400)
          expect((await unknown.json()).error).toBe('there is no branch or tag missing')
          const down = await api.submit(registry('broken'), 'bob')
          expect(down.status).toBe(502)
          expect((await down.json()).error).toBe('could not resolve broken: network down')
        },
        '',
        repos
      )
    })

    it('pins the commit that was checked, even when the ref answers another one afterwards', async () => {
      let calls = 0
      const repos: RepoAccessOptions = {
        ...fakeRepos,
        resolve: async () => {
          calls++
          return calls === 1 ? COMMIT : 'd'.repeat(40)
        },
        onBranch: async () => true,
      }
      await withApi(
        'runs-api-commit-on-moved',
        undefined,
        async (api) => {
          const taken = await api.submit(registry('v1'), 'bob')
          expect(taken.status).toBe(202)
          expect((await taken.json()).source).toMatchObject({ ref: 'v1', commit: COMMIT })
        },
        '',
        repos
      )
    })
  })

  it('runs a task from a git ref of the repository of the server and streams it', async () => {
    const repository = mkdtempSync(join(tmpdir(), 'hammerkit-api-repository-'))
    try {
      const git = (...args: string[]) =>
        execFileSync(
          'git',
          ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
          { cwd: repository }
        )
      git('init', '--quiet', '--initial-branch=main')
      writeFileSync(join(repository, 'input.txt'), 'from-the-ref')
      git('add', '.')
      git('commit', '--quiet', '-m', 'one')
      await withApi(
        'runs-api-git',
        undefined,
        async (api) => {
          const published = await api.call('POST', '/v1/definitions', {
            sub: 'bob',
            body: {
              files: { '.hammerkit.yaml': 'tasks:\n  build:\n    cmds: [cat input.txt]\n  show:\n    cmds: [cat]\n' },
            },
          })
          const hash = (await published.json()).hash
          const run = await (await api.submit({ ...request, definition: hash })).json()
          expect((await untilState(api, run.id, ['succeeded', 'failed'])).state).toBe('succeeded')
          const events = await readEvents(await api.call('GET', `/v1/runs/${run.id}/events`))
          expect(events.map((e) => e.data.text ?? '').join('')).toContain('from-the-ref')
          expect(events.some((e) => e.event === 'task' && e.data.state === 'succeeded')).toBe(true)

          // the arguments of a run reach its last command
          const show = await (
            await api.submit({
              ...request,
              definition: hash,
              tasks: ['show'],
              options: { args: ['input.txt'] },
            })
          ).json()
          expect(show.plan.show.command).toMatch(/^cat 'input.txt'$/)
          expect((await untilState(api, show.id, ['succeeded', 'failed'])).state).toBe('succeeded')
          const shown = await readEvents(await api.call('GET', `/v1/runs/${show.id}/events`))
          expect(shown.map((e) => e.data.text ?? '').join('')).toContain('from-the-ref')
        },
        '',
        { url: () => repository }
      )
    } finally {
      rmSync(repository, { recursive: true, force: true })
    }
  })

  it('shows how each task of a real run went, and reads its log', async () => {
    const repository = mkdtempSync(join(tmpdir(), 'hammerkit-api-results-'))
    try {
      execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: repository })
      writeFileSync(join(repository, 'input.txt'), 'from-the-ref')
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'add', '.'],
        { cwd: repository }
      )
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one'],
        { cwd: repository }
      )
      await withApi(
        'runs-api-results',
        undefined,
        async (api) => {
          const published = await api.call('POST', '/v1/definitions', {
            sub: 'bob',
            body: {
              files: {
                '.hammerkit.yaml': [
                  'tasks:',
                  '  build:',
                  '    cmds: [cat input.txt]',
                  '  test:',
                  '    deps: [build]',
                  '    cmds:',
                  '      - echo checking',
                  "      - echo 'expected 1 to be 2'",
                  '      - exit 4',
                  '',
                ].join('\n'),
              },
            },
          })
          const hash = (await published.json()).hash
          const run = await (
            await api.submit({
              ...request,
              tasks: ['test'],
              options: { skipDeps: false },
              definition: hash,
            })
          ).json()
          expect(run.results).toEqual({})
          // waits until the run is over, however long the checkout takes
          let finished = await (await api.call('GET', `/v1/runs/${run.id}?wait=60s`)).json()
          while (!['succeeded', 'failed'].includes(finished.state)) {
            finished = await (await api.call('GET', `/v1/runs/${run.id}?wait=60s`)).json()
          }
          expect(finished.state).toBe('failed')
          expect(finished.results.build).toMatchObject({
            status: 'succeeded',
            durationMs: expect.any(Number),
            cache: { hit: false },
            lastLog: ['from-the-ref'],
          })
          expect(finished.results.test).toMatchObject({
            status: 'failed',
            exitCode: 4,
            durationMs: expect.any(Number),
            lastLog: ['checking', 'expected 1 to be 2'],
          })

          const logs = await api.call('GET', `/v1/runs/${run.id}/logs?task=test&grep=expected`)
          expect(logs.status).toBe(200)
          expect(await logs.json()).toEqual({
            lines: [{ line: 2, task: 'test', stream: 'stdout', text: 'expected 1 to be 2', match: true }],
            total: 2,
            truncated: false,
            // the server's own lines are under `hammerkit`
            names: expect.arrayContaining(['hammerkit', 'test']),
          })
          const tail = await (await api.call('GET', `/v1/runs/${run.id}/logs?tail=1`)).json()
          expect(tail.lines.map((line: { text: string }) => line.text)).toEqual(['expected 1 to be 2'])
          // the list is short, the results are read one run at a time
          const list = await (await api.call('GET', '/v1/runs')).json()
          expect(list.runs[0].results).toBeUndefined()
        },
        '',
        { url: () => repository }
      )
    } finally {
      rmSync(repository, { recursive: true, force: true })
    }
  })

  it('waits for a run to finish, or answers how it stands when the time is up', async () => {
    const { executor, release } = gated()
    await withApi('runs-api-wait', executor, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      const started = Date.now()
      const early = await (await api.call('GET', `/v1/runs/${run.id}?wait=200ms`)).json()
      expect(early.state).toBe('running')
      expect(Date.now() - started).toBeGreaterThanOrEqual(150)
      expect(early.results.build).toMatchObject({ status: 'running', lastLog: ['compiling'] })

      const waiting = api.call('GET', `/v1/runs/${run.id}?wait=30s`)
      await sleep(50)
      release()
      expect((await (await waiting).json()).state).toBe('succeeded')

      const wrong = await api.call('GET', `/v1/runs/${run.id}?wait=soon`)
      expect(wrong.status).toBe(400)
      expect((await wrong.json()).error).toBe('wait is a duration up to 50s, for example 30s')
      expect((await api.call('GET', `/v1/runs/${run.id}?wait=1s`, { sub: 'carol' })).status).toBe(404)
    })
  })

  it('waits at most 50 seconds, and not at all for a run the caller can not see', async () => {
    const { executor, release } = gated()
    await withApi('runs-api-wait-bounds', executor, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      // leaving it out is how not to wait
      for (const wait of ['0s', '0', '']) {
        expect((await api.call('GET', `/v1/runs/${run.id}?wait=${wait}`)).status).toBe(400)
      }
      const wait = vi.spyOn(RunRegistry.prototype, 'wait')
      try {
        const long = api.call('GET', `/v1/runs/${run.id}?wait=5m`)
        await sleep(50)
        release()
        expect((await long).status).toBe(200)
        expect(wait.mock.calls[0][2]).toBe(50_000)
      } finally {
        wait.mockRestore()
      }
      const started = Date.now()
      expect((await api.call('GET', `/v1/runs/${run.id}?wait=30s`, { sub: 'carol' })).status).toBe(404)
      expect(Date.now() - started).toBeLessThan(5_000)
    })
  })

  it('shows the log of a run waiting for approval to who may approve it, and to nobody else', async () => {
    await withApi('runs-api-approver-logs', done, async (api) => {
      const run = await (await api.submit({ ...request, tasks: ['deploy'] })).json()
      expect(run.state).toBe('awaiting-approval')
      // bob uses prod, which the run waits for
      expect((await api.call('GET', `/v1/runs/${run.id}/logs`, { sub: 'bob' })).status).toBe(200)
      const started = Date.now()
      const waited = await api.call('GET', `/v1/runs/${run.id}?wait=100ms`, { sub: 'bob' })
      expect(waited.status).toBe(200)
      const seen = await waited.json()
      expect(seen.state).toBe('awaiting-approval')
      // what the buttons of the dashboard may do: bob decides about it and may stop it
      expect(seen.may).toEqual({ stop: true, decide: true })
      expect((await (await api.call('GET', `/v1/runs/${run.id}`)).json()).may).toEqual({ stop: true })
      expect(Date.now() - started).toBeGreaterThanOrEqual(80)
      // carol uses no account of the run
      expect((await api.call('GET', `/v1/runs/${run.id}/logs`, { sub: 'carol' })).status).toBe(404)
      expect((await api.call('GET', `/v1/runs/${run.id}?wait=10ms`, { sub: 'carol' })).status).toBe(404)
    })
  })

  it('shows the log of a run to its owner only, and says what is wrong with a query', async () => {
    const { executor, release } = gated()
    await withApi('runs-api-logs', executor, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      const logs = await (await api.call('GET', `/v1/runs/${run.id}/logs`)).json()
      expect(logs).toEqual({
        lines: [{ line: 1, task: 'build', stream: 'stdout', text: 'compiling' }],
        total: 1,
        truncated: false,
        // what the log can be narrowed to
        names: ['build'],
      })
      expect((await api.call('GET', `/v1/runs/${run.id}/logs`, { sub: 'carol' })).status).toBe(404)
      const wrong = await api.call('GET', `/v1/runs/${run.id}/logs?tail=1&from=1`)
      expect(wrong.status).toBe(400)
      expect((await wrong.json()).error).toMatch(/^tail and from do not go together/)
      expect((await api.call('POST', `/v1/runs/${run.id}/logs`)).status).toBe(405)
      release()
      await untilState(api, run.id, ['succeeded'])
    })
  })

  describe('artifacts', () => {
    // a run that keeps the screenshots of a failed test, once the test lets it fail
    function keeping() {
      let fail = () => undefined as void
      const executor: RunExecutor = {
        execute: (run, { emit, artifacts }) =>
          new Promise<void>((_resolve, reject) => {
            emit({ type: 'task', task: run.tasks[0], state: 'running' })
            fail = () => {
              const directory = artifacts?.directory as string
              mkdirSync(directory, { recursive: true })
              writeFileSync(join(directory, '0.tgz'), 'the archive')
              writeFileSync(
                join(directory, 'artifacts.json'),
                JSON.stringify({
                  outputs: [{ task: 'build', path: 'app/screenshots', file: '0.tgz', bytes: 11 }],
                  left: [{ task: 'build', path: 'app/videos', reason: 'more than the 10B a run keeps' }],
                })
              )
              emit({ type: 'task', task: run.tasks[0], state: 'failed', exitCode: 1 })
              reject(new Error('build failed'))
            }
          }),
      }
      return { executor, fail: () => fail() }
    }

    // the server of this spec runs local tasks on its host, so it serves nothing of what a run
    // kept: the store is not read, whoever asks (ArtifactStore, localTasksOnHost)
    it('serves nothing a failed run kept on a host whose local tasks run as the server, and says why', async () => {
      const { executor, fail } = keeping()
      await withApi('runs-api-artifacts', executor, async (api) => {
        const run = await (await api.submit(request)).json()
        await untilState(api, run.id, ['running'])
        const early = await api.call('GET', `/v1/runs/${run.id}/artifacts`)
        expect(early.status).toBe(409)
        expect((await early.json()).error).toBe('the run is running, what it keeps is there once it ended')
        fail()
        await untilState(api, run.id, ['failed'])

        const listed = await api.call('GET', `/v1/runs/${run.id}/artifacts`)
        expect(listed.status).toBe(200)
        expect(await listed.json()).toEqual({ outputs: [], left: [], reason: LOCAL_TASKS_REFUSAL })
        expect((await api.call('GET', `/v1/runs/${run.id}/artifacts/0`)).status).toBe(404)
        expect((await api.call('GET', `/v1/runs/${run.id}/artifacts/0`, { sub: 'erin' })).status).toBe(404)
        expect((await api.call('GET', `/v1/runs/${run.id}/artifacts`, { sub: 'carol' })).status).toBe(404)
      })
    })

    it('says why a run kept nothing, on a host whose local tasks run as the server', async () => {
      await withApi('runs-api-artifacts-none', done, async (api) => {
        const run = await (await api.submit(request)).json()
        await untilState(api, run.id, ['succeeded'])
        expect(await (await api.call('GET', `/v1/runs/${run.id}/artifacts`)).json()).toEqual({
          outputs: [],
          left: [],
          reason: LOCAL_TASKS_REFUSAL,
        })
      })
    })
  })

  it('answers 429 to a caller over their limits, and still takes the runs of others', async () => {
    const { executor } = gated()
    await withApi(
      'runs-api-limits',
      executor,
      async (api) => {
        expect((await api.submit({ ...request, tasks: ['deploy'] })).status).toBe(202)
        const over = await api.submit({ ...request, tasks: ['deploy'] })
        expect(over.status).toBe(429)
        expect((await over.json()).error).toContain('1 runs waiting for an approval')
        // bob uses prod, so his run needs no approval
        expect((await api.submit(request, 'bob')).status).toBe(202)
      },
      '',
      fakeRepos,
      'limits: { waiting: 1 }'
    )
  })

  it('stops a run that takes longer than the maximum', async () => {
    await withApi(
      'runs-api-duration',
      gated().executor,
      async (api) => {
        const run = await (await api.submit(request)).json()
        const ended = await untilState(api, run.id, ['failed'])
        expect(ended.error).toMatch(/took longer than 1s and was stopped/)
      },
      '',
      fakeRepos,
      'maxDuration: 1s'
    )
  })

  it('keeps its runs over a restart, the waiting ones wait on', async () => {
    await withApi('runs-api-restart', done, async (api) => {
      const finished = await (await api.submit(request)).json()
      await untilState(api, finished.id, ['succeeded'])
      const waiting = await (await api.submit({ ...request, tasks: ['deploy'] })).json()

      await api.restart(gated().executor)

      const kept = await (await api.call('GET', `/v1/runs/${finished.id}`)).json()
      expect(kept).toMatchObject({ state: 'succeeded', tasks: ['build'] })
      const events = await readEvents(await api.call('GET', `/v1/runs/${finished.id}/events`))
      expect(events.map((e) => e.event)).toContain('task')
      const held = await (await api.call('GET', `/v1/runs/${waiting.id}`)).json()
      expect(held.state).toBe('awaiting-approval')
      // and it can still be approved
      expect((await api.call('POST', `/v1/approvals/${waiting.id}/approve`, { sub: 'bob' })).status).toBe(200)
      expect((await untilState(api, waiting.id, ['running'])).state).toBe('running')
    })
  })

  it('reads the entitlements again on a reload, and keeps the old ones when the new are wrong', async () => {
    await withApi('runs-api-reload', done, async (api) => {
      expect((await api.submit(request, 'carol')).status).toBe(202)
      const config = await readServerConfig(api.env, api.file)

      // carol loses her entitlement, and something that needs a restart changes
      const next = {
        ...config,
        entitlements: config.entitlements.filter((e) => e.subject?.sub !== 'carol'),
        approvals: { ...config.approvals, maxWaiting: 7 },
      }
      expect(api.server.reload(next)).toEqual({ restart: ['approvals'] })
      expect((await api.submit(request, 'carol')).status).toBe(403)
      expect((await api.submit(request)).status).toBe(202)
      expect(api.log.join('\n')).toContain('reloaded 4 entitlements, restart for: approvals')

      const wrong = {
        ...next,
        entitlements: [{ ...next.entitlements[0], accounts: { 'op-unknown': 'use' as const } }],
      }
      expect(() => api.server.reload(wrong)).toThrow(/no account op-unknown/)
      expect((await api.submit(request)).status).toBe(202)
    })
  })

  it('pulls a version back for who publishes it or uses its accounts, and no run starts from it', async () => {
    await withApi('runs-api-yank', done, async (api) => {
      const hash = request.definition
      const path = (action: string) => `/v1/definitions/${hash}/${action}`
      // dave uses an account, but not one of this version
      expect((await api.call('POST', path('yank'), { sub: 'dave' })).status).toBe(403)
      expect((await api.call('POST', path('yank'), { sub: 'nobody' })).status).toBe(404)
      expect((await api.call('POST', `/v1/definitions/sha256:${'0'.repeat(64)}/yank`, { sub: 'bob' })).status).toBe(404)

      // carol uses op-payments-ci, which the version works with
      const yanked = await api.call('POST', path('yank'), { sub: 'carol', body: { reason: 'leaks a token' } })
      expect(yanked.status).toBe(200)
      expect(await yanked.json()).toMatchObject({
        hash,
        yanked: { by: { sub: 'carol' }, reason: 'leaks a token', at: expect.any(String) },
      })
      expect(api.log.join('\n')).toContain(`yank ${hash}`)

      const refused = await api.submit(request, 'carol')
      expect(refused.status).toBe(409)
      expect((await refused.json()).error).toContain('was yanked: leaks a token')
      // the version stays for the record
      expect((await (await api.call('GET', `/v1/definitions/${hash}`, { sub: 'bob' })).json()).yanked.reason).toBe(
        'leaks a token'
      )
      const versions = await (await api.call('GET', '/v1/definitions', { sub: 'bob' })).json()
      expect(versions.definitions[0].yanked.reason).toBe('leaks a token')

      // letting it go on is for who publishes
      expect((await api.call('POST', path('unyank'), { sub: 'carol' })).status).toBe(403)
      const back = await api.call('POST', path('unyank'), { sub: 'bob' })
      expect(back.status).toBe(200)
      expect((await back.json()).yanked).toBeUndefined()
      expect((await api.submit(request, 'carol')).status).toBe(202)
    })
  })

  it('keeps a yanked version over a restart', async () => {
    await withApi('runs-api-yank-restart', done, async (api) => {
      await api.call('POST', `/v1/definitions/${request.definition}/yank`, { sub: 'bob' })
      await api.restart()
      expect((await api.submit(request, 'carol')).status).toBe(409)
    })
  })

  it('refuses a run of a version that reaches more than a ceiling set after it was published', async () => {
    await withApi('runs-api-ceiling-later', done, async (api) => {
      const web = { files: { '.hammerkit.yaml': 'tasks:\n  fetch:\n    image: node:22\n    cmds: [npm ci]\n' } }
      const published = await api.call('POST', '/v1/definitions', { body: web, sub: 'bob' })
      expect(published.status).toBe(201)
      const { hash } = await published.json()
      // the operator limits the runs of the server, which only runs containers then
      writeFileSync(
        api.file,
        readFileSync(api.file, 'utf8')
          .replace('runtimes: [docker, local]', 'runtimes: [docker]')
          .replace('runs: {', 'runs: { network: none,')
      )
      await api.restart()
      const refused = await api.submit({ ...request, definition: hash, tasks: ['fetch'] })
      expect(refused.status).toBe(400)
      expect((await refused.json()).error).toContain(
        'fetch: asks for network open, more than this server allows (runs.network: none)'
      )
    })
  })

  it('answers 404 or 405 for what is not a run call', async () => {
    await withApi('runs-api-routes', done, async (api) => {
      expect((await api.call('GET', '/v1/runs/not-a-run-id')).status).toBe(404)
      expect((await api.call('GET', '/v1/runs/run_AAAAAAAAAAAAAAAA')).status).toBe(404)
      expect((await api.call('DELETE', '/v1/runs')).status).toBe(405)
      expect((await api.call('GET', '/v1/runs/run_AAAAAAAAAAAAAAAA/cancel')).status).toBe(405)
      expect((await api.call('POST', '/v1/runs/run_AAAAAAAAAAAAAAAA')).status).toBe(405)
    })
  })
})

// a service run that sleeps wakes on a request to an endpoint, and on POST /v1/runs/<id>/wake
describe('waking a service run', () => {
  // services that are up at once, until stopped or put to sleep
  const upAtOnce: RunExecutor = {
    execute: (_run, context) =>
      new Promise<void>((resolve) => {
        context.up?.([])
        context.signal.addEventListener('abort', () => resolve())
      }),
  }

  it('wakes for its owner, as a request to an endpoint would, and for nobody else', async () => {
    await withApi('runs-api-wake', upAtOnce, async (api) => {
      const submitted = await api.submit({
        definition: request.definition,
        tasks: [],
        services: ['db'],
        name: 'pr-3',
        ttl: '2h',
        sleepTtl: '1s',
        source: { type: 'ref', repo: REPO, ref: 'main' },
      })
      expect(submitted.status).toBe(202)
      const run = await submitted.json()
      const wake = (sub?: string) => api.call('POST', `/v1/runs/${run.id}/wake`, { sub })
      await untilState(api, run.id, ['up'])
      // up: there is nothing to wake
      const up = await wake()
      expect(up.status).toBe(409)
      expect((await up.json()).error).toBe('the run is up, only a service run that sleeps wakes')
      await untilState(api, run.id, ['asleep'])
      expect((await api.call('GET', `/v1/runs/${run.id}/wake`)).status).toBe(405)
      // carol may not open its endpoints: for her it is not there
      expect((await wake('carol')).status).toBe(404)
      expect((await api.call('POST', '/v1/runs/run_aaaaaaaaaaaaaaaa/wake')).status).toBe(404)
      const woken = await wake()
      expect(woken.status).toBe(200)
      expect(await woken.json()).toMatchObject({ id: run.id, wakes: 1 })
      await untilState(api, run.id, ['up'])
      expect(api.log.join('\n')).toContain(`wake iss=`)
    })
  })

  it('is stopped by who may publish endpoints of its repository, not by who may only open them', async () => {
    await withApi('runs-api-stop-service', upAtOnce, async (api) => {
      const config = await readServerConfig(api.env, api.file)
      api.server.reload({
        ...config,
        entitlements: config.entitlements.map((entitlement) =>
          entitlement.subject?.sub === 'carol'
            ? { ...entitlement, endpoints: [{ repo: 'github.com/corp/*', level: 'open' as const }] }
            : entitlement.subject?.sub === 'dave'
              ? { ...entitlement, endpoints: [{ repo: 'github.com/corp/*', level: 'publish' as const }] }
              : entitlement
        ),
      })
      const run = await (
        await api.submit({
          definition: request.definition,
          tasks: [],
          services: ['db'],
          name: 'pr-4',
          ttl: '2h',
          source: { type: 'ref', repo: REPO, ref: 'main' },
        })
      ).json()
      await untilState(api, run.id, ['up'])
      // who may open its endpoints extends it, and is told how it stands, not what it runs
      const extended = await api.call('POST', `/v1/runs/${run.id}/extend`, { sub: 'carol', body: { ttl: '4h' } })
      expect(extended.status).toBe(200)
      const seen = await extended.json()
      expect(seen).toMatchObject({ id: run.id, state: 'up', owner: { sub: 'alice' } })
      expect(seen.expiresAt).toBeDefined()
      expect(seen).not.toHaveProperty('plan')
      expect(seen).not.toHaveProperty('options')
      expect(seen).not.toHaveProperty('results')
      // its owner is answered the run whole
      const own = await api.call('POST', `/v1/runs/${run.id}/extend`, { body: { ttl: '4h' } })
      expect(await own.json()).toHaveProperty('plan')
      const stop = (sub: string) => api.call('POST', `/v1/runs/${run.id}/cancel`, { sub })
      expect((await stop('carol')).status).toBe(404)
      const stopped = await stop('dave')
      expect(stopped.status).toBe(200)
      const told = await stopped.json()
      expect(told).toMatchObject({ id: run.id, owner: { sub: 'alice' } })
      expect(told).not.toHaveProperty('plan')
      expect(told).not.toHaveProperty('options')
      expect(told).not.toHaveProperty('results')
      await untilState(api, run.id, ['succeeded'])
      expect(api.log.join('\n')).toContain(`sub=dave run=${run.id} found=true`)
    })
  })
})

// `remote up` with the name of a run of the caller's moves that run to another commit, after the
// same checks as a new run, and replaces it when it runs anything else
describe('a service run of the same name', () => {
  const NEXT = 'd'.repeat(40)
  const repos: RepoAccessOptions = {
    resolve: async (repo, ref, signal) =>
      ref === 'next' ? NEXT : (fakeRepos.resolve as NonNullable<RepoAccessOptions['resolve']>)(repo, ref, signal),
  }
  const up = (extra: object = {}) => ({
    definition: request.definition,
    tasks: [],
    services: ['db'],
    name: 'pr-1',
    ttl: '2h',
    source: { type: 'ref', repo: REPO, ref: 'main' },
    ...extra,
  })

  it('moves to the commit of its ref, after the checks of a new run, and replaces it when it runs other services', async () => {
    const { executor } = gated()
    await withApi(
      'runs-api-move',
      executor,
      async (api) => {
        const first = await (await api.submit(up())).json()
        await untilState(api, first.id, ['running'])

        // the same services at another commit: the same run, with the move in its log
        const moved = await api.submit(up({ source: { type: 'ref', repo: REPO, ref: 'next' } }))
        expect(moved.status).toBe(202)
        const body = await moved.json()
        expect(body.id).toBe(first.id)
        expect(body.moved).toEqual({ logFrom: expect.any(Number) })
        expect(api.log.join('\n')).toContain(`move run ${first.id} iss=`)

        // a ref that is not where the caller says is refused before anything moves
        const stale = await api.submit(up({ source: { type: 'ref', repo: REPO, ref: 'next', commit: COMMIT } }))
        expect(stale.status).toBe(409)
        // as is a ttl above the server's
        expect((await api.submit(up({ ttl: '30d' }))).status).toBe(400)

        // a ttl gives it more time, never less
        expect((await (await api.submit(up({ ttl: '6h' }))).json()).id).toBe(first.id)
        await api.submit(up({ ttl: '1h' }))
        expect((await (await api.call('GET', `/v1/runs/${first.id}`)).json()).up.ttl).toBe(6 * 3600_000)

        // another caller's run of the name is theirs: carol gets a run of her own
        const carols = await (await api.submit(up(), 'carol')).json()
        expect(carols.id).not.toBe(first.id)
        expect(carols.moved).toBeUndefined()

        // a run that needs an approval is never a move: approved once, it is asked for again
        const approved = await (await api.submit(up({ services: ['deployer'], name: 'pr-2' }))).json()
        expect(approved.state).toBe('awaiting-approval')
        expect((await api.call('POST', `/v1/approvals/${approved.id}/approve`, { sub: 'bob' })).status).toBe(200)
        await untilState(api, approved.id, ['running'])
        const again = await (await api.submit(up({ services: ['deployer'], name: 'pr-2' }))).json()
        expect(again.id).not.toBe(approved.id)
        expect(again.state).toBe('awaiting-approval')
        expect(again.moved).toBeUndefined()

        // other services: a new run, which replaces it once it is up
        const replaced = await (await api.submit(up({ services: ['db', 'cache'] }))).json()
        expect(replaced.id).not.toBe(first.id)
        expect(replaced.moved).toBeUndefined()
      },
      '',
      repos
    )
  })
})

describe('retrying a run', () => {
  it('starts a run that is over again, as a new run of the caller with what it ran', async () => {
    await withApi('runs-api-retry', done, async (api) => {
      const first = await (
        await api.submit({ ...request, tasks: ['build', 'test'], options: { cache: 'none', timeout: '5m' } })
      ).json()
      const over = await untilState(api, first.id, ['succeeded'])
      expect(over.may).toEqual({ retry: true })

      const response = await api.call('POST', `/v1/runs/${first.id}/retry`)
      expect(response.status).toBe(202)
      const retry = await response.json()
      expect(retry.id).not.toBe(first.id)
      expect(retry).toMatchObject({
        retryOf: first.id,
        definition: first.definition,
        tasks: ['build', 'test'],
        options: { cache: 'none', timeout: '5m' },
        source: { type: 'ref', repo: REPO, ref: 'main', commit: COMMIT },
        state: 'queued',
      })
      expect((await untilState(api, retry.id, ['succeeded', 'failed'])).state).toBe('succeeded')
      expect(api.log.join('\n')).toContain(`retry run ${first.id} iss=`)
      expect(api.log.join('\n')).toMatch(new RegExp(`run ${retry.id} retry=${first.id} iss=\\S+ sub=alice`))
      // a retry is retried like any run
      expect((await api.call('POST', `/v1/runs/${retry.id}/retry`)).status).toBe(202)
    })
  })

  it('waits until the run is over, and answers 404 or 405 for what is not a retry', async () => {
    const { executor, release } = gated()
    await withApi('runs-api-retry-running', executor, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['running'])
      expect((await (await api.call('GET', `/v1/runs/${run.id}`)).json()).may).toEqual({ stop: true })
      const early = await api.call('POST', `/v1/runs/${run.id}/retry`)
      expect(early.status).toBe(409)
      expect((await early.json()).error).toBe(`${run.id} is running, a run is retried once it is over`)
      release()
      await untilState(api, run.id, ['succeeded'])
      expect((await api.call('GET', `/v1/runs/${run.id}/retry`)).status).toBe(405)
      expect((await api.call('POST', '/v1/runs/run_aaaaaaaaaaaaaaaa/retry')).status).toBe(404)
    })
  })

  it('is decided by the entitlements of who retries it, and asks for an approval again', async () => {
    await withApi('runs-api-retry-who', done, async (api) => {
      const deploy = await (await api.submit({ ...request, tasks: ['deploy'] })).json()
      expect(deploy.state).toBe('awaiting-approval')
      expect((await api.call('POST', `/v1/approvals/${deploy.id}/approve`, { sub: 'bob' })).status).toBe(200)
      await untilState(api, deploy.id, ['succeeded'])

      // the approval was for that run: alice's retry waits for one of its own
      const again = await (await api.call('POST', `/v1/runs/${deploy.id}/retry`)).json()
      expect(again).toMatchObject({ state: 'awaiting-approval', retryOf: deploy.id, accounts: ['op-payments-prod'] })
      expect(again.approvals).toEqual([{ account: 'op-payments-prod' }])

      // bob decided about it and uses the account: his retry is his run, and needs nobody
      const bobs = (await (await api.call('GET', `/v1/runs/${deploy.id}`, { sub: 'bob' })).json()).may
      expect(bobs).toEqual({ retry: true })
      const byBob = await api.call('POST', `/v1/runs/${deploy.id}/retry`, { sub: 'bob' })
      expect(byBob.status).toBe(202)
      const bobRun = await byBob.json()
      expect(bobRun).toMatchObject({ state: 'queued', retryOf: deploy.id })
      expect(bobRun.owner).toBeUndefined()
      expect((await api.call('GET', `/v1/runs/${bobRun.id}`, { sub: 'alice' })).status).toBe(404)

      // who may not read the run whole may not retry it
      expect((await api.call('POST', `/v1/runs/${deploy.id}/retry`, { sub: 'carol' })).status).toBe(404)
      // who reads every run, but may run nothing, sees no button and is refused
      const erinSees = await (await api.call('GET', `/v1/runs/${deploy.id}`, { sub: 'erin' })).json()
      expect(erinSees.may).toBeUndefined()
      const erin = await api.call('POST', `/v1/runs/${deploy.id}/retry`, { sub: 'erin' })
      expect(erin.status).toBe(403)
      expect((await erin.json()).error).toBe('you are not entitled to run anything on this server')
    })
  })

  it('starts a service run again, but never in place of the live run of its name', async () => {
    const keepUp: RunExecutor = {
      execute: (_run, { up, signal }) =>
        new Promise<void>((resolve) => {
          up?.([])
          signal.addEventListener('abort', () => resolve())
        }),
    }
    await withApi('runs-api-retry-service', keepUp, async (api) => {
      const body = {
        definition: request.definition,
        tasks: [],
        services: ['db'],
        name: 'pr-1',
        ttl: '2h',
        source: { type: 'ref', repo: REPO, ref: 'main' },
      }
      const old = await (await api.submit(body)).json()
      await untilState(api, old.id, ['up'])
      await api.call('POST', `/v1/runs/${old.id}/cancel`)
      await untilState(api, old.id, ['cancelled', 'succeeded', 'failed'])
      const live = await (await api.submit(body)).json()
      await untilState(api, live.id, ['up'])

      // a click on the old one must not take the live one down
      const refused = await api.call('POST', `/v1/runs/${old.id}/retry`)
      expect(refused.status).toBe(409)
      expect((await refused.json()).error).toBe(
        `your service run pr-1 is up as ${live.id}, a retry would replace it: stop it first`
      )
      expect((await (await api.call('GET', `/v1/runs/${live.id}`)).json()).state).toBe('up')

      await api.call('POST', `/v1/runs/${live.id}/cancel`)
      await untilState(api, live.id, ['cancelled', 'succeeded', 'failed'])
      const retried = await api.call('POST', `/v1/runs/${old.id}/retry`)
      expect(retried.status).toBe(202)
      const retry = await retried.json()
      expect(retry).toMatchObject({ retryOf: old.id, up: { services: ['db'], name: 'pr-1', ttl: 2 * 3600_000 } })
      expect(retry.id).not.toBe(live.id)
      expect((await untilState(api, retry.id, ['up'])).state).toBe('up')
      await api.call('POST', `/v1/runs/${retry.id}/cancel`)
      await untilState(api, retry.id, ['cancelled', 'succeeded', 'failed'])

      // a server that allows less now keeps it up that long, instead of refusing it
      writeFileSync(
        api.file,
        readFileSync(api.file, 'utf8').replace('runs: {', 'runs: { up: { ttl: 30m, maxTtl: 1h },')
      )
      await api.restart(keepUp)
      const shorter = await api.call('POST', `/v1/runs/${old.id}/retry`)
      expect(shorter.status).toBe(202)
      expect((await shorter.json()).up.ttl).toBe(3600_000)
    })
  })

  it('refuses a run of a version that was yanked since', async () => {
    await withApi('runs-api-retry-yanked', done, async (api) => {
      const run = await (await api.submit(request)).json()
      await untilState(api, run.id, ['succeeded'])
      const path = `/v1/definitions/${request.definition}/yank`
      expect((await api.call('POST', path, { sub: 'bob', body: { reason: 'leaks a token' } })).status).toBe(200)
      const refused = await api.call('POST', `/v1/runs/${run.id}/retry`)
      expect(refused.status).toBe(409)
      expect((await refused.json()).error).toContain('was yanked: leaks a token')
    })
  })

  it('runs the commit the run ran, and refuses once its branch moved on', async () => {
    let commit = COMMIT
    const moving = { resolve: async () => commit }
    await withApi(
      'runs-api-retry-moved',
      done,
      async (api) => {
        const run = await (await api.submit(request)).json()
        await untilState(api, run.id, ['succeeded'])
        commit = 'd'.repeat(40)
        const moved = await api.call('POST', `/v1/runs/${run.id}/retry`)
        expect(moved.status).toBe(409)
        expect((await moved.json()).error).toBe(
          `main moved to ${'d'.repeat(40)} since ${run.id} ran ${COMMIT}, start a new run from main`
        )
        commit = COMMIT
        expect((await api.call('POST', `/v1/runs/${run.id}/retry`)).status).toBe(202)
      },
      '',
      moving
    )
  })
})
