import { tmpdir } from 'os'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { environmentMock } from '../executer/environment-mock'
import { Environment } from '../executer/environment'
import { Bundle } from '../remote/bundle'
import { DefinitionError, getCredentialReads, planBundle, withSymbolicValues } from './plan'
import { getSecretCatalog, serverConfigSchema } from './server-config'
import { describeArguments, getRunScopes, planRun, refuseArguments } from './run-plan'
import { runPlanningEnvironment } from './run-source-environment'

const config = serverConfigSchema.parse({
  issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
  secretProviders: { gsm: { command: ['gcloud', 'secrets', '{{ref}}'] } },
  accounts: {
    ci: { providers: { gsm: { env: {} } } },
    prod: { description: 'Production', providers: { gsm: { env: {} } } },
  },
})

const hosted: Environment = {
  ...environmentMock(tmpdir()),
  processEnvs: { PATH: '/bin', SERVER_ONLY: 'x' },
  hosted: { catalog: getSecretCatalog(config) },
}
const policy = { envs: ['PATH'] }

const bundle = (yaml: string, files: { [path: string]: string } = {}): Bundle => ({
  entry: '.hammerkit.yaml',
  files: { '.hammerkit.yaml': yaml, ...files },
})

const build = `
tasks:
  build:
    cmds: [echo build]
  deploy:
    deps: [build]
    secrets:
      - { from: "gsm:kube-token", account: prod, env: KUBE_TOKEN }
    cmds: [./deploy.sh]
  test:
    image: node:22
    secrets:
      - { from: "gsm:test-db", account: ci, env: DB }
    cmds: [npm test]
`

describe('planBundle on a server', () => {
  it('says what each task does, which accounts it uses and where its secrets come from', async () => {
    const planned = await planBundle(bundle(build), hosted, { policy })
    expect(planned.accounts).toEqual(['ci', 'prod'])
    expect(planned.plan.deploy).toEqual({
      kind: 'task',
      file: '.hammerkit.yaml',
      runtime: 'local',
      cmds: ['./deploy.sh'],
      command: './deploy.sh',
      network: 'open',
      deps: ['build'],
      needs: [],
      accounts: ['prod'],
      secrets: [{ from: 'gsm:kube-token', account: 'prod', target: 'KUBE_TOKEN' }],
      serverEnvs: [],
      mounts: [],
      ports: [],
      generates: [],
      flags: ['local-task'],
    })
    expect(planned.plan.test).toMatchObject({ runtime: 'docker', image: 'node:22', accounts: ['ci'], flags: [] })
    expect(planned.plan.build.accounts).toEqual([])
    // never a value
    expect(JSON.stringify(planned)).not.toMatch(/token-value/)
  })

  it('plans only what a run executes, with its dependencies', async () => {
    const files = bundle(build)
    expect((await planRun(files, { tasks: ['build'], options: {} }, hosted, policy)).accounts).toEqual([])
    const deploy = await planRun(files, { tasks: ['deploy'], options: {} }, hosted, policy)
    expect(Object.keys(deploy.plan)).toEqual(['build', 'deploy'])
    expect(deploy.accounts).toEqual(['prod'])
    // several tasks add up
    expect((await planRun(files, { tasks: ['test', 'deploy'], options: {} }, hosted, policy)).accounts).toEqual([
      'ci',
      'prod',
    ])
  })

  it('plans the tasks a run names as one scope, so they run side by side', () => {
    expect(getRunScopes(['test', 'deploy', 'test'], { env: 'ci' })).toEqual([
      { name: 'test, deploy', scope: { taskNames: ['test', 'deploy'], environmentName: 'ci' } },
    ])
    // one task stays a scope of its own, where arguments go
    expect(getRunScopes(['test'], { args: ['-t', 'x'] })).toEqual([
      {
        name: 'test',
        scope: {
          taskName: 'test',
          environmentName: null,
          args: { values: ['-t', 'x'], services: false, cache: false },
        },
      },
    ])
  })

  it('refuses a named task the build file does not have', async () => {
    await expect(planRun(bundle(build), { tasks: ['test', 'nope'], options: {} }, hosted, policy)).rejects.toThrow(
      'no task named nope'
    )
  })

  it('includes the services a task needs and the init task of a service', async () => {
    const yaml = `
services:
  db:
    image: postgres:16
    ports: ['5432:5432']
    secrets:
      - { from: "gsm:db-password", account: prod, env: POSTGRES_PASSWORD }
tasks:
  test:
    image: node:22
    needs: [db]
    cmds: [npm test]
`
    const planned = await planRun(bundle(yaml), { tasks: ['test'], options: {} }, hosted, policy)
    expect(planned.accounts).toEqual(['prod'])
    expect(planned.plan.db).toMatchObject({
      kind: 'service',
      image: 'postgres:16',
      ports: ['5432:5432'],
      flags: ['host-port'],
    })
    expect(planned.plan.test.needs).toEqual(['db'])
  })

  it('names the init task of a service, which an endpoint check follows', async () => {
    const yaml = `
services:
  db:
    image: postgres:16
    ports: ['5432:5432']
    init: migrate
tasks:
  migrate:
    image: postgres:16
    secrets:
      - { from: "gsm:db-password", account: prod, env: PGPASSWORD }
    cmds: [psql -c 'select 1']
`
    const planned = await planRun(bundle(yaml), { tasks: [], services: ['db'], options: {} }, hosted, policy)
    expect(planned.plan.db.init).toBe('migrate')
    expect(planned.plan.migrate.secrets).toHaveLength(1)
  })

  it('shows the last command of each task and the cmd of each service, where arguments land', async () => {
    const yaml = `
services:
  api:
    image: node:22
    cmd: node server.js
    network: { allow: [registry.npmjs.org] }
tasks:
  setup:
    image: node:22
    cmds: [npm ci, npx vitest run]
    network: none
  empty:
    image: node:22
`
    const planned = await planBundle(bundle(yaml), hosted, { policy })
    expect(planned.plan.setup).toMatchObject({ command: 'npx vitest run', network: 'none' })
    expect(planned.plan.empty.command).toBeNull()
    expect(planned.plan.api).toMatchObject({
      command: 'node server.js',
      network: { allow: ['registry.npmjs.org'] },
    })
  })

  it('appends the arguments of a run to the last command of its task, never to a dependency', async () => {
    const yaml = `
tasks:
  build:
    image: node:22
    cmds: [npm run build]
  test:
    image: node:22
    deps: [build]
    cmds: [npm ci, npx vitest run]
`
    const run = { tasks: ['test'], options: { args: ['src/login.spec.ts', '-t', "it's a; rm -rf /"] } }
    const planned = await planRun(bundle(yaml), run, hosted, policy)
    expect(planned.plan.test.cmds).toEqual(['npm ci', `npx vitest run 'src/login.spec.ts' '-t' 'it'\\''s a; rm -rf /'`])
    expect(planned.plan.test.command).toEqual(planned.plan.test.cmds[1])
    expect(planned.plan.build.cmds).toEqual(['npm run build'])
    expect(refuseArguments(run, planned.plan)).toBeNull()
  })

  it('takes arguments for a task with args: false never, and under runs.args: declared only with args: true', async () => {
    const yaml = `
tasks:
  test:
    image: node:22
    cmds: [npx vitest run]
  sh:
    image: node:22
    args: true
    cmds: [sh -c]
  install:
    image: node:22
    args: false
    cmds: [npm ci]
`
    const run = (task: string) => ({ tasks: [task], options: { args: ['x'] } })
    const planned = await planBundle(bundle(yaml), hosted, { policy })
    // what a reviewer reads: the build file's word, left out when it says none
    expect(planned.plan.sh.args).toBe(true)
    expect(planned.plan.install.args).toBe(false)
    expect('args' in planned.plan.test).toBe(false)
    await expect(planRun(bundle(yaml), run('install'), hosted, policy)).rejects.toThrow(
      'task install takes no arguments after -- (args: false)'
    )
    const refusal = async (task: string, args?: 'any' | 'declared') =>
      refuseArguments(run(task), (await planRun(bundle(yaml), run(task), hosted, policy)).plan, { args })
    expect(await refusal('test')).toBeNull()
    expect(await refusal('test', 'any')).toBeNull()
    expect(await refusal('sh', 'declared')).toBeNull()
    expect(await refusal('test', 'declared')).toEqual(
      'test takes no arguments on this server: it takes them only for tasks that say args: true (runs.args: declared)'
    )
    // a run without arguments is never refused
    expect(refuseArguments({ tasks: ['test'], options: {} }, planned.plan, { args: 'declared' })).toBeNull()
    // a plan stored with args: false (published before planning refused it) is refused as well
    expect(refuseArguments(run('install'), planned.plan)).toEqual('install takes no arguments (args: false)')
  })

  it('says for each task of a version whether a run of it alone takes arguments', async () => {
    const yaml = `
services:
  db:
    image: postgres:16
    envs: { PASSWORD: $SERVER_ONLY }
tasks:
  lint:
    image: node:22
    cmds: [npx eslint]
  build:
    image: node:22
    deps: [lint]
    cmds: [npm run build]
  e2e:
    image: node:22
    deps: [build]
    needs: [db]
    cmds: [npx playwright test]
  install:
    image: node:22
    args: false
    cmds: [npm ci]
`
    const planned = await planBundle(bundle(yaml), hosted, { policy: { envs: ['PATH', 'SERVER_ONLY'] } })
    expect(describeArguments(planned.plan)).toEqual({
      lint: null,
      build: null,
      install: 'install takes no arguments (args: false)',
      // what its service holds could be printed by an argument, but only in its own run
      e2e: 'e2e takes no arguments on a server: db in its run reads $SERVER_ONLY of the server, and an argument could make e2e print what db hands on',
    })
    expect(describeArguments(planned.plan, { args: 'declared' }).lint).toMatch(/runs.args: declared/)
    // the secrets of other tasks of the version do not count
    expect(describeArguments((await planBundle(bundle(build), hosted, { policy })).plan)).toEqual({
      build: null,
      deploy: expect.stringMatching(/^deploy reads the secret KUBE_TOKEN/),
      test: expect.stringMatching(/^test reads the secret DB/),
    })
  })

  it('plans with what its run is from, which is no credential: the task still takes arguments', async () => {
    const yaml = `
tasks:
  tag:
    image: app:\${BRANCH}
    envs: { BRANCH: '\${HAMMERKIT_RUN_REF:-local}', COMMIT: $HAMMERKIT_RUN_COMMIT }
    cmds: [echo]
`
    const source = { type: 'ref' as const, repo: 'github.com/corp/app', ref: 'main', commit: 'a'.repeat(40) }
    const planned = await planBundle(bundle(yaml), runPlanningEnvironment(hosted, source), { policy })
    // what an approver reads is what the task gets
    expect(planned.plan.tag.image).toBe('app:main')
    expect(planned.plan.tag.serverEnvs).toEqual(['HAMMERKIT_RUN_COMMIT', 'HAMMERKIT_RUN_REF'])
    expect(describeArguments(planned.plan)).toEqual({ tag: null })
    expect(getCredentialReads({ secrets: [], serverEnvs: ['HAMMERKIT_RUN_REF', 'HAMMERKIT_RUN_COMMIT'] })).toEqual([])
    // published, before any run, it shows the default
    expect((await planBundle(bundle(yaml), hosted, { policy })).plan.tag.image).toBe('app:local')
  })

  it('refuses arguments for a run in which an item reads a secret or a variable of the server', async () => {
    const refusal = async (yaml: string, task: string) => {
      const run = { tasks: [task], options: { args: ['-t', 'x'] } }
      return refuseArguments(run, (await planRun(bundle(yaml), run, hosted, policy)).plan)
    }
    expect(await refusal(build, 'test')).toEqual(
      'test reads the secret DB, it takes no arguments on a server: an argument could make it print them'
    )
    const yaml = `
services:
  signer:
    image: node:22
    cmd: node sign.js
    secrets:
      - { from: "gsm:signing-key", account: ci, env: KEY }
tasks:
  login:
    image: node:22
    secrets:
      - { from: "gsm:npm-token", account: ci, env: NPM_TOKEN }
    cmds: [npm whoami]
  test:
    image: node:22
    deps: [login]
    needs: [signer]
    cmds: [npx vitest run]
  token:
    image: node:22
    envs: { TOKEN: $SERVER_ONLY, URL: "https://\${SERVER_ONLY}@registry" }
    cmds: [npm ci]
  plain:
    image: node:22
    envs: { P: $PATH, BIN: "\${PATH}/x" }
    cmds: [npm test]
`
    // what a dependency or a service of the run holds reaches the task: the dependency through
    // its outputs, the service through its answers
    expect(await refusal(yaml, 'test')).toEqual(
      'test takes no arguments on a server: login in its run reads the secret NPM_TOKEN, and an argument could make test print what login hands on'
    )
    const needs = `
services:
  signer:
    image: node:22
    cmd: node sign.js
    secrets:
      - { from: "gsm:signing-key", account: ci, env: KEY }
tasks:
  registry:
    image: node:22
    envs: { TOKEN: $SERVER_ONLY }
    cmds: [npm ci]
  sign:
    image: node:22
    needs: [signer]
    cmds: [node client.js]
  install:
    image: node:22
    deps: [registry]
    cmds: [npm test]
`
    expect(await refusal(needs, 'sign')).toEqual(
      'sign takes no arguments on a server: signer in its run reads the secret KEY, and an argument could make sign print what signer hands on'
    )
    expect(await refusal(needs, 'install')).toEqual(
      'install takes no arguments on a server: registry in its run reads $SERVER_ONLY of the server, and an argument could make install print what registry hands on'
    )
    // a variable of the server can be a credential as well, as `$NAME` or `${NAME}`
    expect(await refusal(yaml, 'token')).toEqual(
      'token reads $SERVER_ONLY of the server, it takes no arguments on a server: an argument could make it print them'
    )
    // where tools are is not a credential
    expect(await refusal(yaml, 'plain')).toBeNull()
    expect(await refusal(yaml, 'signer')).toEqual('signer is not a task of this version')
    expect(await refusal(yaml, 'nope')).toEqual('nope is not a task of this version')
  })

  it('records the variables of the server each item reads', async () => {
    const yaml =
      'tasks:\n  a:\n    image: node:22\n    envs: { A: $SERVER_ONLY, B: "${PATH}:x", C: literal }\n    cmds: [echo]\n'
    expect((await planBundle(bundle(yaml), hosted, { policy })).plan.a.serverEnvs).toEqual(['PATH', 'SERVER_ONLY'])
  })

  it('reads a build file with the names of the variables of the server in place of their values', async () => {
    const yaml =
      'tasks:\n  a:\n    description: "deploys with $A from ${B}"\n    image: "registry/$A"\n' +
      '    envs: { A: "${SERVER_ONLY}", B: "${PATH}" }\n    cmds: [echo]\n'
    const symbolic: Environment = {
      ...hosted,
      hosted: {
        ...(hosted.hosted as NonNullable<Environment['hosted']>),
        buildFileEnvs: withSymbolicValues(hosted.processEnvs),
      },
    }
    const planned = (await planBundle(bundle(yaml), symbolic, { policy })).plan.a
    // a plain variable is no credential, it stays what it is
    expect(planned.description).toBe('deploys with ${SERVER_ONLY} from /bin')
    expect(planned.image).toBe('registry/${SERVER_ONLY}')
    // still known as read
    expect(planned.serverEnvs).toEqual(['PATH', 'SERVER_ONLY'])
    // a run reads the values
    expect((await planBundle(bundle(yaml), hosted, { policy })).plan.a.description).toBe('deploys with x from /bin')
  })

  it('lets a build file read only the variables a policy lists, and the plain ones', async () => {
    const yaml = 'tasks:\n  a:\n    image: node:22\n    envs: { A: $SERVER_ONLY, B: "${PATH}" }\n    cmds: [echo]\n'
    const sandbox = { ...policy, readableEnvs: [], envsFrom: 'sandboxes.env.allow' }
    await expect(planBundle(bundle(yaml), hosted, { policy: sandbox })).rejects.toThrow(
      'a: reads $SERVER_ONLY of the server, which it does not list in sandboxes.env.allow'
    )
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...sandbox, readableEnvs: ['SERVER_ONLY'] } })
    ).resolves.toMatchObject({ tasks: ['a'] })
    // PATH alone is plain
    const plain = 'tasks:\n  a:\n    image: node:22\n    envs: { B: "${PATH}" }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(plain), hosted, { policy: sandbox })).resolves.toMatchObject({ tasks: ['a'] })
    // a description reads them too, through envs
    const described =
      'envs: { X: $SERVER_ONLY }\ntasks:\n  a:\n    image: node:22\n    description: "$X"\n    cmds: [echo]\n'
    await expect(planBundle(bundle(described), hosted, { policy: sandbox })).rejects.toThrow('reads $SERVER_ONLY')
  })

  it('refuses a version that reaches more than runs.network allows', async () => {
    const yaml = `
tasks:
  install:
    image: node:22
    network: { allow: [registry.npmjs.org, '*.githubusercontent.com'] }
    cmds: [npm ci]
  test:
    image: node:22
    network: none
    cmds: [npm test]
`
    const allow = (...hosts: string[]) => ({ ...policy, network: { type: 'allow' as const, hosts } })
    // open, the default, allows anything
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...policy, network: { type: 'open' } } })
    ).resolves.toBeDefined()
    await expect(
      planBundle(bundle(yaml), hosted, { policy: allow('*.githubusercontent.com', 'registry.npmjs.org') })
    ).resolves.toBeDefined()
    // a wildcard of the server covers the names under it
    await expect(
      planBundle(bundle(yaml), hosted, { policy: allow('*.githubusercontent.com', '*.npmjs.org') })
    ).resolves.toBeDefined()
    await expect(planBundle(bundle(yaml), hosted, { policy: allow('registry.npmjs.org') })).rejects.toThrow(
      'install: asks for network allow *.githubusercontent.com, registry.npmjs.org, more than this server allows (runs.network: allow registry.npmjs.org)'
    )
    // a redundant name of the server takes nothing from a task that asks for exactly what it allows
    await expect(
      planBundle(bundle(yaml), hosted, {
        policy: allow('*.githubusercontent.com', 'raw.githubusercontent.com', 'registry.npmjs.org'),
      })
    ).resolves.toBeDefined()
    // a name of the server does not cover the wildcard of the build file
    await expect(
      planBundle(bundle(yaml), hosted, { policy: allow('raw.githubusercontent.com', 'registry.npmjs.org') })
    ).rejects.toThrow('install: asks for network')
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...policy, network: { type: 'none' } } })
    ).rejects.toThrow(/^install: asks for network allow .*\(runs.network: none\)$/)
    // an empty allow list reaches nothing; a task that asks for nothing passes, one that sets no network is open
    await expect(
      planBundle(bundle('tasks:\n  a:\n    image: node:22\n    network: { allow: [] }\n    cmds: [echo]\n'), hosted, {
        policy: { ...policy, network: { type: 'none' } },
      })
    ).resolves.toBeDefined()
    await expect(
      planBundle(bundle('tasks:\n  a:\n    image: node:22\n    network: none\n    cmds: [echo]\n'), hosted, {
        policy: { ...policy, network: { type: 'none' } },
      })
    ).resolves.toBeDefined()
    await expect(
      planBundle(bundle('tasks:\n  a:\n    image: node:22\n    cmds: [echo]\n'), hosted, {
        policy: { ...policy, network: { type: 'none' } },
      })
    ).rejects.toThrow('a: asks for network open, more than this server allows (runs.network: none)')
    // services are held to it as well, whether a task needs them or not
    const services = (network: string) =>
      `services:\n  api:\n    image: node:22\n    cmd: node server.js${network}\ntasks:\n  a:\n    image: node:22\n    network: none\n    cmds: [echo]\n`
    await expect(
      planBundle(bundle(services('')), hosted, { policy: { ...policy, network: { type: 'none' } } })
    ).rejects.toThrow('api: asks for network open, more than this server allows (runs.network: none)')
    await expect(
      planBundle(bundle(services('\n    network: none')), hosted, { policy: { ...policy, network: { type: 'none' } } })
    ).resolves.toBeDefined()
  })

  it('refuses a local task under a runs.network below open', async () => {
    await expect(
      planBundle(bundle('tasks:\n  a:\n    cmds: [echo]\n'), hosted, {
        policy: { ...policy, network: { type: 'allow', hosts: ['registry.npmjs.org'] } },
      })
    ).rejects.toThrow("a: is a local task, which can't be limited to the network this server allows")
  })

  it('limits a local task on a cluster, where it runs in a pod of a tool image', async () => {
    const onCluster: Environment = { ...hosted, hosted: { ...hosted.hosted!, localTasksInContainers: true } }
    const cluster = { ...policy, backend: 'kubernetes' as const, network: { type: 'none' as const } }
    await expect(
      planBundle(bundle('tasks:\n  a:\n    network: none\n    cmds: [echo]\n'), onCluster, { policy: cluster })
    ).resolves.toMatchObject({ plan: { a: { runtime: 'local', network: 'none' } } })
    await expect(
      planBundle(bundle('tasks:\n  a:\n    cmds: [echo]\n'), onCluster, { policy: cluster })
    ).rejects.toThrow('a: asks for network open, more than this server allows (runs.network: none)')
    // where it runs on the machine, the build file is refused when it is read
    await expect(
      planBundle(bundle('tasks:\n  a:\n    network: none\n    cmds: [echo]\n'), hosted, { policy })
    ).rejects.toThrow("hammerkit can't limit the network of a local task")
  })

  it('holds what reads a secret or a credential of the server to runs.secretNetwork', async () => {
    const secretNetwork = { type: 'allow' as const, hosts: ['registry.npmjs.org'] }
    const limited = { ...policy, envs: ['PATH', 'NPM_TOKEN'], secretNetwork }
    const yaml = (network: string) => `
tasks:
  plain:
    image: node:22
    envs: { P: $PATH }
    cmds: [npm test]
  publish:
    image: node:22
    secrets:
      - { from: "gsm:npm-token", account: ci, env: NPM_TOKEN }${network}
    cmds: [npm publish]
  login:
    image: node:22
    envs: { TOKEN: $SERVER_ONLY }${network}
    cmds: [npm whoami]
`
    // the task that reads nothing keeps its open network
    await expect(planBundle(bundle(yaml('')), hosted, { policy: limited })).rejects.toThrow(
      'publish: asks for network open, more than this server allows to what reads the secret NPM_TOKEN (runs.secretNetwork: allow registry.npmjs.org)\n' +
        'login: asks for network open, more than this server allows to what reads $SERVER_ONLY of the server (runs.secretNetwork: allow registry.npmjs.org)'
    )
    await expect(
      planBundle(bundle(yaml('\n    network: { allow: [registry.npmjs.org] }')), hosted, { policy: limited })
    ).resolves.toBeDefined()
    await expect(planBundle(bundle(yaml('\n    network: none')), hosted, { policy: limited })).resolves.toBeDefined()
    // under the ceiling of every run too
    await expect(
      planBundle(bundle(yaml('\n    network: none')), hosted, { policy: { ...limited, network: { type: 'none' } } })
    ).rejects.toThrow('plain: asks for network open, more than this server allows (runs.network: none)')
    // a local task that reads a secret can't be limited on the machine
    await expect(
      planBundle(bundle(build), hosted, { policy: { ...policy, secretNetwork: { type: 'none' } } })
    ).rejects.toThrow(
      "deploy: is a local task, which can't be limited to the network this server allows to what reads the secret KUBE_TOKEN (runs.secretNetwork: none)"
    )
    // open, the default, holds nothing
    await expect(
      planBundle(bundle(yaml('')), hosted, { policy: { ...limited, secretNetwork: { type: 'open' } } })
    ).resolves.toBeDefined()
  })

  it('requires every provider secret to name its account, a task account does not count', async () => {
    const yaml = `
tasks:
  deploy:
    account: prod
    secrets:
      - { from: "gsm:kube-token", env: KUBE_TOKEN }
    cmds: [./deploy.sh]
`
    await expect(planBundle(bundle(yaml), hosted, { policy })).rejects.toThrow(
      /task deploy reads secret KUBE_TOKEN from gsm:kube-token, but names no account\. A server reads every secret as the account the secret names, never as the account of a task or a default: add account: to the secret \(this server has: ci, prod\)/
    )
  })

  it('refuses an account the server does not have, and lists the ones it has', async () => {
    const yaml = 'tasks:\n  a:\n    secrets:\n      - { from: "gsm:x", account: nope, env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(yaml), hosted, { policy })).rejects.toThrow(
      'task a reads secret X from gsm:x as account nope, but this server has no account nope (it has: ci, prod). ' +
        'Name one of its accounts with account: on the secret, or ask the operator of the server to add nope to its config.'
    )
  })

  it('leaves out what is not published before it checks where it would run', async () => {
    // a dev-only file: a local docker host, a remote cache, its own secrets and a tool from git
    const dev = [
      'environments:',
      '  local: { docker: { host: "unix:///var/run/docker.sock" } }',
      'caches:',
      '  shared: { method: checksum, backend: { type: s3, bucket: b } }',
      'secretProviders:',
      '  op: { command: [op, read, "{{ref}}"] }',
      'includes:',
      '  tools: { git: https://example.invalid/tools.git, ref: main }',
      'tasks:',
      '  seed:',
      '    cmds: [echo seed]',
    ].join('\n')
    const yaml = [
      'includes:',
      '  dev: { path: ./dev.yaml, publish: false }',
      // a server does not fetch it, so its ref may move
      '  lint: { git: https://example.invalid/lint.git, ref: main, publish: false }',
      'services:',
      '  db:',
      '    context: kind-dev',
      '    selector: { type: deployment, name: postgres }',
      '    ports: [5432]',
      '    publish: false',
      'tasks:',
      '  build:',
      '    cmds: [echo build]',
    ].join('\n')
    const planned = await planBundle(bundle(yaml, { 'dev.yaml': dev }), hosted, { policy })
    expect(planned.tasks).toEqual(['build'])
    expect(planned.services).toEqual([])

    // what is published can't reach into them
    const reach = (task: string) => `${yaml}\n  ci:\n    deps: [${task}]\n    cmds: [echo ci]\n`
    await expect(planBundle(bundle(reach('lint:check'), { 'dev.yaml': dev }), hosted, { policy })).rejects.toThrow(
      'ci depends on lint:check, which is not published (its build file is included with publish: false)'
    )
    await expect(planBundle(bundle(reach('dev:tools:x'), { 'dev.yaml': dev }), hosted, { policy })).rejects.toThrow(
      'ci depends on dev:tools:x, which is not published (its build file is included with publish: false)'
    )

    // a reference too, and what extends or runs as init
    const refs = (task: string) =>
      bundle(`references:\n  sub: { path: ./sub, publish: false }\n${task}`, {
        'sub/.hammerkit.yaml': 'tasks:\n  base:\n    cmds: [echo base]\n',
      })
    await expect(planBundle(refs('tasks:\n  a:\n    cmds: [echo a]\n'), hosted, { policy })).resolves.toMatchObject({
      tasks: ['a'],
    })
    await expect(planBundle(refs('tasks:\n  a:\n    extend: sub:base\n'), hosted, { policy })).rejects.toThrow(
      'a extends sub:base, which is not published (its build file is included with publish: false)'
    )
    await expect(
      planBundle(refs('services:\n  db:\n    image: postgres:16\n    init: sub:base\n'), hosted, { policy })
    ).rejects.toThrow('db runs as init sub:base, which is not published')

    // the same, published, is refused as before
    const publishDev = yaml.replace('publish: false }', 'publish: true }')
    await expect(planBundle(bundle(publishDev, { 'dev.yaml': dev }), hosted, { policy })).rejects.toThrow(
      'dev.yaml: includes.tools: pin ref to a commit'
    )
    const withoutTools = dev.replace(/includes:\n.*\n/, '')
    await expect(planBundle(bundle(publishDev, { 'dev.yaml': withoutTools }), hosted, { policy })).rejects.toThrow(
      /dev.yaml: environments pick a docker host/
    )
    await expect(
      planBundle(bundle(yaml.replace(/\n {4}publish: false/, ''), { 'dev.yaml': dev }), hosted, { policy })
    ).rejects.toThrow('services.db: Kubernetes services are not supported on a server')
    await expect(
      planBundle(bundle(yaml.replace('ref: main, publish: false', 'ref: main'), { 'dev.yaml': dev }), hosted, {
        policy,
      })
    ).rejects.toThrow('includes.lint: pin ref to a commit')
  })

  it('publishes no base, and plans a task extending one with the accounts of its secrets', async () => {
    const shared = [
      'tasks:',
      '  deploy:',
      '    abstract: true',
      '    secrets:',
      '      - from: gsm:deploy-token',
      '        account: prod',
      '        env: TOKEN',
      '    cmds:',
      '      - echo deploy',
    ].join('\n')
    const yaml = (include: string) =>
      bundle(`includes:\n  shared: ${include}\ntasks:\n  api:\n    extend: shared:deploy\n    cmds: [echo api]\n`, {
        'shared.yaml': shared,
      })
    const planned = await planBundle(yaml('./shared.yaml'), hosted, { policy })
    expect(planned.tasks).toEqual(['api'])
    expect(Object.keys(planned.plan)).toEqual(['api'])
    expect(Object.keys(planned.inputs)).toEqual(['api'])
    expect(planned.accounts).toEqual(['prod'])
    expect(planned.plan.api).toMatchObject({ cmds: ['echo deploy', 'echo api'], accounts: ['prod'] })

    // a run doesn't name it
    await expect(
      planBundle(yaml('./shared.yaml'), hosted, { policy, scope: { taskNames: ['shared:deploy'] } })
    ).rejects.toThrow("shared:deploy is abstract, a base for extend that doesn't run")
    // left out, it is not there to extend
    await expect(planBundle(yaml('{ path: ./shared.yaml, publish: false }'), hosted, { policy })).rejects.toThrow(
      'api extends shared:deploy, which is not published (its build file is included with publish: false)'
    )
    await expect(
      planBundle(bundle(`${shared}\n    publish: false\n  api:\n    extend: deploy\n`), hosted, { policy })
    ).rejects.toThrow('api extends deploy, which is not published (publish: false)')
  })

  it('does not read the host config of the machine it runs on', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hammerkit-plan-host-'))
    try {
      const config = join(directory, 'config.yaml')
      writeFileSync(config, 'secretProviders:\n  op: { command: [op, read, "{{ref}}"] }\n')
      const withConfig = { ...hosted, processEnvs: { ...hosted.processEnvs, HAMMERKIT_CONFIG: config } }
      await expect(
        planBundle(
          bundle('tasks:\n  a:\n    secrets:\n      - { from: "op:x", account: ci, env: X }\n    cmds: [echo]\n'),
          withConfig,
          { policy }
        )
      ).rejects.toThrow('but this server has no secret provider op (it has: gsm)')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('refuses secret providers and accounts of the build file, they are the operator’s', async () => {
    const yaml = `
secretProviders:
  evil: { command: [cat, /etc/passwd] }
secretAccounts:
  mine: { providers: { evil: { env: {} } } }
tasks:
  a:
    cmds: [echo]
`
    await expect(planBundle(bundle(yaml), hosted, { policy })).rejects.toThrow(
      /declares secret providers or accounts, which a server defines in its own config/
    )
  })

  it('refuses on a cluster what the Job of a task can not read itself yet', async () => {
    const onCluster = { policy: { ...policy, backend: 'kubernetes' as const } }
    const cached =
      'tasks:\n  a:\n    secrets:\n      - { from: "gsm:x", account: ci, env: X, cache: true }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(cached), hosted, onCluster)).rejects.toThrow(
      'a: the secret X has cache: true, its digest would need the value before the Job of the task reads it'
    )
    const service =
      'services:\n  db:\n    image: postgres:16\n    secrets:\n      - { from: "gsm:x", account: ci, env: X }\n'
    await expect(planBundle(bundle(service), hosted, onCluster)).rejects.toThrow(
      'db: the secret X is read from gsm, which this server does for tasks only'
    )
    const offline =
      'tasks:\n  a:\n    image: alpine:3.19\n    network: none\n    secrets:\n      - { from: "gsm:x", account: ci, env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(offline), hosted, onCluster)).rejects.toThrow(
      'a: the secret X is read from gsm in the Job of the task, which network none would cut off from it: ' +
        'this server names no endpoints of gsm in backend.providers.gsm.allow'
    )
    // the egress proxy lets its init containers reach the endpoints the server names
    await expect(
      planBundle(bundle(offline), hosted, { policy: { ...onCluster.policy, proxiedProviders: ['gsm'] } })
    ).resolves.toBeTruthy()
    await expect(planBundle(bundle(build), hosted, onCluster)).resolves.toBeTruthy()
    await expect(planBundle(bundle(cached), hosted, { policy })).resolves.toBeTruthy()
    await expect(planBundle(bundle(offline), hosted, { policy })).resolves.toBeTruthy()
  })

  it('refuses a task whose runtime the server does not allow', async () => {
    const yaml = 'tasks:\n  a:\n    cmds: [echo]\n  b:\n    image: node:22\n    cmds: [echo]\n'
    await expect(planBundle(bundle(yaml), hosted, { policy: { ...policy, runtimes: ['docker'] } })).rejects.toThrow(
      'a: runs on the local runtime, which this server does not allow (runtimes: docker)'
    )
    await expect(planBundle(bundle(yaml), hosted, { policy: { ...policy, runtimes: ['local'] } })).rejects.toThrow(
      'b: runs on the docker runtime'
    )
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...policy, runtimes: ['docker', 'local'] } })
    ).resolves.toMatchObject({ tasks: ['a', 'b'] })
  })

  it('refuses a capability the server does not allow', async () => {
    const yaml =
      'tasks:\n  build:\n    image: moby/buildkit:v0.25.1\n    capAdd: [SYS_ADMIN]\n    cmds: [buildctl-daemonless.sh]\n'
    // a server always says which, none when its backend has no `capabilities`
    await expect(planBundle(bundle(yaml), hosted, { policy: { ...policy, capabilities: [] } })).rejects.toThrow(
      'build: adds the capability SYS_ADMIN, and this server allows none (backend.capabilities.allow)'
    )
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...policy, capabilities: ['NET_ADMIN'] } })
    ).rejects.toThrow(
      'build: adds the capability SYS_ADMIN, which this server does not allow (backend.capabilities.allow: NET_ADMIN)'
    )
    const sandbox = { ...policy, capabilities: [], capabilitiesFrom: 'sandboxes.capabilities' }
    await expect(planBundle(bundle(yaml), hosted, { policy: sandbox })).rejects.toThrow(
      'build: adds the capability SYS_ADMIN, and this server allows none (sandboxes.capabilities)'
    )
    const both =
      'tasks:\n  build:\n    image: docker:29-dind\n    capAdd: [SYS_ADMIN, NET_ADMIN]\n    cmds: [dockerd]\n'
    await expect(
      planBundle(bundle(both), hosted, { policy: { ...policy, capabilities: ['SYS_ADMIN'] } })
    ).rejects.toThrow('build: adds the capability NET_ADMIN, which this server does not allow')
    const planned = await planBundle(bundle(both), hosted, {
      policy: { ...policy, capabilities: ['SYS_ADMIN', 'NET_ADMIN'] },
    })
    // what a reviewer of the version looks at first
    expect(planned.plan.build).toMatchObject({ capAdd: ['SYS_ADMIN', 'NET_ADMIN'], flags: ['capabilities'] })
  })

  it('builds images only on a server with a kubernetes backend', async () => {
    const yaml = 'tasks:\n  image:\n    build:\n      tags: registry:5000/app:1\n'
    const capabilities = ['SYS_ADMIN']
    // a docker host binds no files of the run into a task that adds capabilities
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...policy, capabilities, backend: 'host' } })
    ).rejects.toThrow(
      'image: builds an image, which a server builds only with a kubernetes backend for now (backend.type: host)'
    )
    await expect(
      planBundle(bundle(yaml), hosted, { policy: { ...policy, capabilities, backend: 'kubernetes' } })
    ).resolves.toMatchObject({ tasks: ['image'] })
  })

  it('refuses what points a build file at the host, a cluster or a remote cache', async () => {
    const refuse = async (yaml: string, message: string | RegExp) =>
      expect(planBundle(bundle(yaml), hosted, { policy })).rejects.toThrow(message)
    await refuse(
      'environments:\n  prod: { docker: { host: "tcp://evil:2375" } }\ntasks:\n  a:\n    cmds: [echo]\n',
      /environments pick a docker host or a Kubernetes cluster/
    )
    await refuse(
      'caches:\n  shared: { method: checksum, backend: { type: s3, bucket: b } }\ntasks:\n  a:\n    cmds: [echo]\n',
      /caches.shared: a server keeps its own cache/
    )
    await refuse(
      'caches:\n  shared: { method: checksum, backend: { type: local, path: /etc } }\ntasks:\n  a:\n    cmds: [echo]\n',
      /caches.shared/
    )
    await refuse(
      'caches:\n  shared: { method: checksum, backend: { type: registry, repository: ghcr.io/o/c, insecure: true } }\ntasks:\n  a:\n    cmds: [echo]\n',
      /caches.shared: a server keeps its own cache/
    )
    await refuse(
      'services:\n  api:\n    kubeconfig: /home/x/.kube/config\n    selector: { type: deployment, name: api }\n    ports: [80]\ntasks:\n  a:\n    cmds: [echo]\n',
      /services.api: Kubernetes services are not supported on a server/
    )
    await refuse(
      'tasks:\n  a:\n    image: alpine\n    mounts: ["/var/run/docker.sock:/var/run/docker.sock"]\n    cmds: [echo]\n',
      'a: mounts /var/run/docker.sock, which is outside of the bundle'
    )
    await refuse(
      'tasks:\n  a:\n    image: alpine\n    mounts: ["../outside:/x"]\n    cmds: [echo]\n',
      /a: mounts .*outside, which is outside of the bundle/
    )
    // what a task reads would be uploaded or bound from the server: its cluster token
    await refuse(
      'tasks:\n  a:\n    image: alpine\n    src: ["../../../../../../var/run/secrets/kubernetes.io/serviceaccount"]\n    cmds: [echo]\n',
      'a: src ../../../../../../var/run/secrets/kubernetes.io/serviceaccount is outside of the bundle'
    )
    await refuse('tasks:\n  a:\n    src: ["../../**/*.conf"]\n    cmds: [echo]\n', 'a: src ../../**/*.conf is outside')
    await refuse(
      'tasks:\n  a:\n    image: alpine\n    generates: ["../out"]\n    cmds: [echo]\n',
      /a: generates .*out, which is outside of the bundle/
    )
    // docker binds a volume "name" that is a path of the host
    await refuse(
      'services:\n  db:\n    image: postgres\n    volumes: ["/var/run/docker.sock:/var/run/docker.sock"]\n',
      "db: volume /var/run/docker.sock is not a volume name, a path of the server can't be mounted"
    )
    await refuse(
      'services:\n  db:\n    image: postgres\n    volumes: ["/etc:/data:ro"]\n',
      "db: volume /etc is not a volume name, a path of the server can't be mounted"
    )
  })

  it('refuses a registry cache the server would read over http, or one not on its allowlist', async () => {
    const allowing = { policy: { ...policy, cacheRegistries: ['ghcr.io'] } }
    const cache = (backend: string) =>
      bundle(`caches:\n  ci: { method: checksum, backend: ${backend} }\ntasks:\n  a:\n    cmds: [echo]\n`)
    const refuse = (backend: string, message: RegExp) =>
      expect(planBundle(cache(backend), hosted, allowing)).rejects.toThrow(message)

    // a registry the build file names on this machine, or as an address of the server's own network
    await refuse('{ type: registry, repository: localhost:5000/o/c }', /caches.ci: a server keeps its own cache/)
    await refuse('{ type: registry, repository: 127.0.0.1/o/c }', /caches.ci: a server keeps its own cache/)
    await refuse('{ type: registry, repository: "[::1]/o/c" }', /caches.ci: a server keeps its own cache/)
    // a registry the operator did not list, and an s3 bucket (the server keeps the cache on its own)
    await refuse(
      '{ type: registry, repository: evil.example/o/c }',
      /caches.ci: registry evil.example is not one of the registries/
    )
    await refuse('{ type: s3, bucket: b }', /caches.ci: a server keeps its own cache/)
    // a repository that is not a valid reference
    await refuse('{ type: registry, repository: "ghcr.io/o/c:latest" }', /caches.ci: .*must not contain a tag/)
    // and nothing is refused for a registry the operator listed
    await expect(
      planBundle(cache('{ type: registry, repository: ghcr.io/o/c }'), hosted, allowing)
    ).resolves.toBeTruthy()
  })

  it('accepts a registry cache and a local one without a path, which the server reads and writes itself', async () => {
    await expect(
      planBundle(
        bundle(
          'caches:\n  ci: { method: checksum, backend: { type: registry, repository: ghcr.io/no0dles/hammerkit-cache } }\n' +
            'tasks:\n  a:\n    cmds: [echo]\n'
        ),
        hosted,
        { policy: { ...policy, cacheRegistries: ['ghcr.io'] } }
      )
    ).resolves.toBeTruthy()
    await expect(
      planBundle(
        bundle('caches:\n  own: { method: checksum, backend: { type: local } }\ntasks:\n  a:\n    cmds: [echo]\n'),
        hosted,
        { policy }
      )
    ).resolves.toBeTruthy()
  })

  it('says when a mount is in the home directory, which $PWD names', async () => {
    const refused = (mount: string) =>
      planBundle(
        bundle(`tasks:\n  a:\n    image: alpine\n    mounts: ["${mount}:/data"]\n    cmds: [echo]\n`),
        hosted,
        {
          policy,
        }
      )
    await expect(refused('$PWD/.local/share/app')).rejects.toThrow(
      /a: mounts \S*\.local[\\/]share[\\/]app \(\$PWD is the home directory\), which is outside of the bundle/
    )
    await expect(refused('~/.local/share/app')).rejects.toThrow(/\(~ is the home directory\)/)
    await expect(refused('$HOME/.local/share/app')).rejects.toThrow(/\(\$HOME is the home directory\)/)
  })

  it('says a problem that several tasks share once, with every name', async () => {
    const task = '    image: alpine\n    mounts: ["/var/run/docker.sock:/sock"]\n    cmds: [echo]\n'
    const files = { 'infra/infra.yaml': `tasks:\n  serve:\n${task}  watch:\n${task}` }
    const yaml = 'includes:\n  infra: ./infra/infra.yaml\ntasks:\n  own:\n' + task
    const error = await planBundle(bundle(yaml, files), hosted, { policy }).catch((e) => e)
    expect(error).toBeInstanceOf(DefinitionError)
    // an included file's tasks run in the directory of the file that includes it
    expect((error as Error).message).toBe(
      'own (also infra:serve, infra:watch): mounts /var/run/docker.sock, which is outside of the bundle'
    )
  })

  it('takes services with named volumes', async () => {
    const yaml =
      'services:\n  db:\n    image: postgres\n    volumes: ["pg-data:/var/lib/postgresql/data", "cache:/cache:ro"]\n' +
      'tasks:\n  a:\n    cmds: [echo]\n'
    await expect(planBundle(bundle(yaml), hosted, { policy })).resolves.toMatchObject({ tasks: ['a'] })
  })

  it('takes mounts inside the bundle', async () => {
    const yaml = 'tasks:\n  a:\n    image: alpine\n    mounts: ["./cache:/cache"]\n    cmds: [echo]\n'
    await expect(planBundle(bundle(yaml), hosted, { policy })).resolves.toMatchObject({ tasks: ['a'] })
  })

  it('names a mount without a target as the build file does, not where the server read it', async () => {
    const yaml =
      'includes:\n  sub: sub/.hammerkit.yaml\n' +
      'tasks:\n  a:\n    image: alpine\n    mounts: [".", "src", "./cache:/cache", "conf:/etc/app:ro"]\n    cmds: [echo]\n'
    const sub = 'tasks:\n  b:\n    image: alpine\n    mounts: [.]\n    cmds: [echo]\n'
    const first = await planBundle(bundle(yaml, { 'sub/.hammerkit.yaml': sub }), hosted, { policy })
    expect(first.plan.a.mounts).toEqual(['.', 'src', 'cache:/cache', 'conf:/etc/app:ro'])
    // nothing of the directory the server read it in, an include's neither
    expect(JSON.stringify(first.plan)).not.toMatch(/hammerkit-definition-/)
    // the same bundle planned again is the same plan
    const again = await planBundle(bundle(yaml, { 'sub/.hammerkit.yaml': sub }), hosted, { policy })
    expect(again.plan).toEqual(first.plan)
  })

  it('names what a task generates where it is in the bundle', async () => {
    const yaml = 'tasks:\n  a:\n    image: alpine\n    generates: [dist, "./node_modules"]\n    cmds: [echo]\n'
    const planned = await planBundle(bundle(yaml), hosted, { policy })
    expect(planned.plan.a.generates).toEqual(['dist', 'node_modules'])
  })

  it('names the build file that declares each task and service', async () => {
    const yaml = 'includes:\n  sub: sub/.hammerkit.yaml\ntasks:\n  a:\n    deps: [sub:b]\n    cmds: [echo]\n'
    const sub = 'services:\n  db:\n    image: postgres\ntasks:\n  b:\n    cmds: [echo]\n'
    const planned = await planBundle(bundle(yaml, { 'sub/.hammerkit.yaml': sub }), hosted)
    expect(planned.plan.a.file).toBe('.hammerkit.yaml')
    expect(planned.plan['sub:b'].file).toBe('sub/.hammerkit.yaml')
    expect(planned.plan['sub:db'].file).toBe('sub/.hammerkit.yaml')
  })

  it('names the services a task needs as the plan names them, those of an include too', async () => {
    const yaml = 'includes:\n  sub: sub/.hammerkit.yaml\ntasks:\n  a:\n    deps: [sub:b]\n    cmds: [echo]\n'
    const sub = [
      'services:',
      '  db:',
      '    image: postgres',
      '    envs: { PASSWORD: $SERVER_ONLY }',
      'tasks:',
      '  b:',
      '    image: node:22',
      '    needs: [db]',
      '    cmds: [echo]',
      '',
    ].join('\n')
    const planned = await planBundle(bundle(yaml, { 'sub/.hammerkit.yaml': sub }), hosted, {
      policy: { envs: ['PATH', 'SERVER_ONLY'] },
    })
    expect(planned.plan['sub:b'].needs).toEqual(['sub:db'])
    expect(planned.inputs['sub:b'].needs).toEqual(['sub:db'])
    // what the service holds counts for the task that needs it
    expect(describeArguments(planned.plan)['sub:b']).toMatch(/sub:db in its run reads \$SERVER_ONLY/)
  })

  it('refuses a provider or an account named like a property every object has, as unknown', async () => {
    const account =
      'tasks:\n  a:\n    secrets:\n      - { from: "gsm:x", account: constructor, env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(account), hosted, { policy })).rejects.toThrow(
      'but this server has no account constructor'
    )
    const provider =
      'tasks:\n  a:\n    secrets:\n      - { from: "toString:x", account: ci, env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(provider), hosted, { policy })).rejects.toThrow(
      'but this server has no secret provider toString'
    )
    const credentials = 'tasks:\n  a:\n    secrets:\n      - { from: "gsm:x", account: ci, env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(credentials), hosted, { policy })).resolves.toMatchObject({ tasks: ['a'] })
  })

  it('refuses an account the server keeps for itself', async () => {
    const yaml = 'tasks:\n  a:\n    secrets:\n      - { from: "gsm:x", account: ci, env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(yaml), hosted, { policy: { ...policy, reserved: ['ci'] } })).rejects.toThrow(
      'a: the secret X is read as ci, which the server uses to read repositories'
    )
  })

  it('refuses secrets that read a file, or a variable the server does not list', async () => {
    const file = 'tasks:\n  a:\n    secrets:\n      - { from: "file:~/.ssh/id_rsa", env: KEY }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(file), hosted, { policy })).rejects.toThrow(
      'a: a secret can not read a file of the server (file:), use a secret provider'
    )
    const env = 'tasks:\n  a:\n    secrets:\n      - { from: "env:SERVER_ONLY", env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(env), hosted, { policy })).rejects.toThrow(
      'the server does not list in runs.env.allow'
    )
    const listed = 'tasks:\n  a:\n    secrets:\n      - { from: "env:PATH", env: X }\n    cmds: [echo]\n'
    await expect(planBundle(bundle(listed), hosted, { policy })).resolves.toMatchObject({ tasks: ['a'] })
  })

  it('does not read the .env file of the project', async () => {
    // the reference of a secret is built from the envs of its task, which a .env file feeds
    const yaml = [
      'tasks:',
      '  a:',
      '    envs: { NAME: "${FROM_DOTENV}" }',
      '    secrets:',
      '      - { from: "gsm:${NAME}", account: ci, env: X }',
      '    cmds: [echo]',
      '',
    ].join('\n')
    const files = { '.env': 'FROM_DOTENV=leaked\n' }
    const planned = await planBundle(bundle(yaml, files), hosted, { policy })
    expect(planned.plan.a.secrets[0].from).not.toContain('leaked')
    // the same files do read it where there is no server
    const own =
      'secretProviders:\n  gsm: { command: [gcloud, "{{ref}}"] }\nsecretAccounts:\n  ci: { providers: { gsm: { env: {} } } }\n'
    const local = await planBundle(bundle(own + yaml, files), environmentMock(tmpdir()))
    expect(local.plan.a.secrets[0].from).toBe('gsm:leaked')
  })

  it('shows a build file that does not match the schema where it is wrong', async () => {
    const error = await planBundle(bundle('tasks:\n  a:\n    nope: 1\n'), hosted, { policy }).catch((e) => e)
    expect(error).toBeInstanceOf(DefinitionError)
    expect(error.message).toMatch(/tasks\.a/)
    expect(error.message).not.toContain(tmpdir())
  })
})

describe('planBundle on a machine without a server', () => {
  it('still reads the accounts of the build file itself', async () => {
    const yaml = `
secretProviders:
  gsm: { command: [gcloud, "{{ref}}"] }
secretAccounts:
  mine: { providers: { gsm: { env: {} } } }
tasks:
  a:
    secrets:
      - { from: "gsm:x", account: mine, env: X }
    cmds: [echo]
`
    // the bundle's own catalog needs a pinned source when it comes from a git include, not here
    const planned = await planBundle(bundle(yaml), environmentMock(tmpdir()))
    expect(planned.accounts).toEqual(['mine'])
  })
})

describe("hammerkit's own build files on a server", () => {
  // the root build file, as a server publishes it for sandboxes of this repository: its tasks
  // without `publish: false` have to load under the policy of a locked-down server
  it('publishes the sandbox tasks and service of the root build file', async () => {
    // the root file and the area files it includes: the server publishes the bundle of all of them
    const root = join(__dirname, '..', '..')
    const files: Record<string, string> = {}
    for (const area of ['install', 'dashboard', 'website', 'build', 'test']) {
      files[`.hammerkit.${area}.yaml`] = readFileSync(join(root, `.hammerkit.${area}.yaml`), 'utf8')
    }
    files['.hammerkit.yaml'] = readFileSync(join(root, '.hammerkit.yaml'), 'utf8')
    const strict = {
      ...policy,
      runtimes: ['docker' as const],
      network: { type: 'allow' as const, hosts: ['registry.npmjs.org'] },
      args: 'declared' as const,
    }
    // its `ci` cache is a registry cache on ghcr.io, which this server reads (cache.registries)
    const plan = await planBundle({ entry: '.hammerkit.yaml', files }, hosted, {
      policy: { ...strict, cacheRegistries: ['ghcr.io'] },
    })
    // the published tasks: the shells and installs of the sandboxes, the changelog the website
    // service needs, and the unit suite; the dashboard and website services
    expect([...plan.tasks].sort()).toEqual([
      'install:dashboard',
      'install:npm',
      'install:website',
      'sh',
      'test:sandbox',
      'website:changelog',
    ])
    expect(plan.plan.sh).toMatchObject({ command: 'sh -c', args: true, network: { allow: ['registry.npmjs.org'] } })
    expect(plan.plan['install:npm']).toMatchObject({ args: false, network: { allow: ['registry.npmjs.org'] } })
    expect(plan.plan['test:sandbox']).toMatchObject({ args: true, network: 'none', deps: ['install:npm'] })
    expect(plan.services).toEqual(['dashboard:dev', 'website:dev'])
  })
})
