import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { execFileSync } from 'child_process'
import { createTestCase } from './test-case'
import { createTestKey, signToken, startTestIssuer } from './test-issuer'
import { HOST_ENV_ALLOW } from './host-env'
import { TEST_WORKER } from './worker'
import { readServerConfig } from '../server/server-config'
import { RunningServer, startServer } from '../server/server'

// A build file of alice's, which reads `payments` secrets that alice may read only one of: `deploy`
// reads `echo:pay-live`, `other` reads `echo:pay-other`. The account lists `echo:pay-*`.
const BUILD_LINES = [
  'tasks:',
  '  deploy:',
  '    secrets:',
  '      - { from: "echo:pay-live", account: payments, env: TOKEN }',
  '    cmds: [echo deployed]',
  '  other:',
  '    secrets:',
  '      - { from: "echo:pay-other", account: payments, env: TOKEN }',
  '    cmds: [echo other]',
  '',
]

// the tasks run in containers of `image` on a cluster, which allows only docker tasks; locally they are local
export function buildFile(image: string | null): string {
  return BUILD_LINES.flatMap((line) =>
    image && /^ {2}\w+:$/.test(line) ? [line, `    image: ${image}`] : [line]
  ).join('\n')
}

// alice may read `echo:pay-live` as payments, bob every entry of it
function serverConfig(idpUrl: string, provider: string, backend: string[], credential: string[]): string[] {
  return [
    'listen: { port: 0 }',
    'issuers:',
    `  - { issuer: "${idpUrl}", audience: hammerkit }`,
    `runs: { env: { allow: ${JSON.stringify(HOST_ENV_ALLOW)} } }`,
    'secretProviders:',
    `  echo: { command: ${provider} }`,
    'accounts:',
    '  payments:',
    '    providers: { echo: { env: {} } }',
    "    secrets: ['echo:pay-*']",
    ...credential,
    ...backend,
    'sources:',
    '  - match: github.com/corp/*',
    'entitlements:',
    `  - { subject: { iss: "${idpUrl}", sub: alice }, accounts: { payments: { level: use, secrets: ['echo:pay-live'] } }, repos: [github.com/corp/*], builds: publish }`,
    `  - { subject: { iss: "${idpUrl}", sub: bob }, accounts: { payments: use }, repos: [github.com/corp/*], builds: run }`,
    '',
  ]
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim()

export interface Caller {
  sub: string
  token: string
}

// A server that runs its tasks for real, over HTTP: alice publishes the build file, and the server
// reads the repository's main branch, where the run's files come from. `provider` is the command
// of the `echo` provider, `backend` the lines of a backend, `credential` those of the account.
export async function withServer(
  name: string,
  provider: string,
  backend: string[],
  credential: string[],
  // the image of the tasks of the build file: a cluster runs container tasks only, so it names one there
  image: string | null,
  fn: (server: RunningServer, as: (sub: string) => Caller, hash: string) => Promise<void>
): Promise<void> {
  const key = createTestKey('ES256', 'k1')
  const idp = await startTestIssuer([key])
  const root = mkdtempSync(join(tmpdir(), 'hammerkit-server-entries-'))
  try {
    const repository = join(root, 'repository')
    git(root, 'init', '--quiet', '--initial-branch=main', repository)
    writeFileSync(join(repository, 'input.txt'), 'hello')
    git(repository, 'add', '.')
    git(repository, 'commit', '--quiet', '-m', 'one')
    await createTestCase(name, {}).setup(async (cwd, env) => {
      const file = join(cwd, 'server.yaml')
      writeFileSync(file, serverConfig(idp.url, provider, backend, credential).join('\n'))
      const serverEnv = { ...env, processEnvs: { ...process.env } }
      const server = await startServer(await readServerConfig(serverEnv, file), serverEnv, {
        log: () => undefined,
        repos: { url: () => repository },
        worker: TEST_WORKER,
      })
      const as = (sub: string): Caller => ({
        sub,
        token: signToken(key, { iss: idp.url, sub, aud: 'hammerkit', exp: Math.floor(Date.now() / 1000) + 600 }),
      })
      try {
        const alice = as('alice')
        const published = await fetch(`${server.url}/v1/definitions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ files: { '.hammerkit.yaml': buildFile(image) } }),
        })
        if (published.status !== 201) {
          const body = await published.text()
          throw new Error(`could not publish the build file: ${published.status} ${body}`)
        }
        const { hash }: { hash: string } = (await published.json()) as any
        await fn(server, as, hash)
      } finally {
        await server.close()
      }
    })
  } finally {
    await idp.close()
    rmSync(root, { recursive: true, force: true })
  }
}

// POST /v1/runs of tasks of the published build file, from the main branch, as the caller
export function submit(server: RunningServer, caller: Caller, hash: string, tasks: string[]): Promise<Response> {
  return fetch(`${server.url}/v1/runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${caller.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      definition: hash,
      tasks,
      source: { type: 'ref', repo: 'github.com/corp/payments', ref: 'main' },
    }),
  })
}

// The state of a run once it ended, succeeded or failed
export async function untilDone(server: RunningServer, caller: Caller, id: string): Promise<string> {
  for (let i = 0; i < 600; i++) {
    const run: { state: string } = (await (
      await fetch(`${server.url}/v1/runs/${id}`, { headers: { authorization: `Bearer ${caller.token}` } })
    ).json()) as any
    if (['succeeded', 'failed'].includes(run.state)) {
      return run.state
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`run ${id} did not end`)
}
