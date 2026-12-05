import { join } from 'path'
import { writeFileSync } from 'fs'
import { createTestCase } from '../testing/test-case'
import { createTestKey, signToken, startTestIssuer } from '../testing/test-issuer'
import { readServerConfig, serverConfigSchema } from './server-config'
import { HOST_ENV_ALLOW } from '../testing/host-env'
import { REPO, SOURCES_YAML, fakeRepos } from '../testing/repos'
import { RunExecutor, Run } from './runs'
import { RunningServer, refuseWake, startServer } from './server'

// carol publishes the build file, and uses every account of it; the entries of `payments` are
// `echo:pay-*` (the account's own list), and each person below lists the ones they may read
const files = {
  '.hammerkit.yaml': `tasks:
  deploy:
    secrets:
      - { from: "echo:pay-live", account: payments, env: TOKEN }
    cmds: [echo deploy]
  deploy2:
    secrets:
      - { from: "echo:pay-eu", account: payments, env: TOKEN }
    cmds: [echo deploy2]
  release:
    deps: [deploy, deploy2]
    cmds: [echo release]
  outside:
    secrets:
      - { from: "echo:pay-nobody", account: payments, env: TOKEN }
    cmds: [echo outside]
  shell:
    secrets:
      - { from: "echo:reports-daily", account: reports, env: TOKEN }
    cmds: [echo shell]
`,
}

const entitlements = `
secretProviders:
  echo: { command: [${JSON.stringify(process.execPath)}, -e, "process.stdout.write(process.argv[1])", "{{ref}}"] }
accounts:
  payments: { providers: { echo: { env: {} } }, secrets: ['echo:pay-*'] }
  ops: { providers: { echo: { env: {} } } }
  reports: { providers: { echo: { env: {} } }, secrets: ['echo:reports-*'] }
entitlements:
  - subject: { iss: ISSUER, sub: carol }
    accounts: { payments: { level: use, secrets: ['echo:pay-live'] }, ops: use, reports: use }
    repos: [github.com/corp/*]
    builds: publish
  - subject: { iss: ISSUER, sub: gina }
    accounts: { payments: { level: request, secrets: ['echo:pay-*'] }, ops: use, reports: use }
    repos: [github.com/corp/*]
    builds: run
  - subject: { iss: ISSUER, sub: dana }
    accounts: { payments: { level: use, secrets: ['echo:pay-other'] } }
    repos: [github.com/corp/*]
    builds: run
  - subject: { iss: ISSUER, sub: frank }
    accounts: { payments: { level: use, secrets: ['echo:pay-live'] } }
  - group: { iss: ISSUER, name: leads }
    accounts: { payments: { level: use, secrets: ['echo:pay-eu'] } }
  - subject: { iss: ISSUER, sub: hank }
    accounts: { payments: { level: use, secrets: ['echo:pay-eu'] } }
`

interface JsonResponse extends Response {
  json(): Promise<any>
}

interface Api {
  server: RunningServer
  executed: string[]
  call: (
    method: string,
    path: string,
    options?: { sub?: string; groups?: string[]; body?: unknown }
  ) => Promise<JsonResponse>
  run: (tasks: string[], sub: string) => Promise<JsonResponse>
  approve: (id: string, sub: string, groups?: string[]) => Promise<JsonResponse>
  // the config of the file with `from` replaced by `to`, read and given to the running server
  reload: (from: string, to: string) => Promise<{ restart: string[] }>
  // the config file rewritten by `rewrite` (of its text, with ISSUER for the issuer), read and given to the server
  reloadRewriting: (rewrite: (text: string) => string) => Promise<{ restart: string[] }>
}

async function withApi(name: string, fn: (api: Api) => Promise<void>) {
  const key = createTestKey('ES256', 'k1')
  const idp = await startTestIssuer([key])
  try {
    await createTestCase(name, {}).setup(async (cwd, env) => {
      const file = join(cwd, 'server.yaml')
      const text = (
        `runs: { env: { allow: ${JSON.stringify(
          HOST_ENV_ALLOW
        )} } }\nruntimes: [docker, local]\nlisten: { port: 0 }\n` +
        `storage: { directory: ${JSON.stringify(join(cwd, 'server-data'))} }\n` +
        `issuers:\n  - { issuer: "${idp.url}", audience: hammerkit }\n` +
        entitlements +
        SOURCES_YAML
      ).replace(/ISSUER/g, `"${idp.url}"`)
      writeFileSync(file, text)
      const executed: string[] = []
      const executor: RunExecutor = {
        execute: async (run: Run) => {
          executed.push(run.tasks.join(','))
        },
      }
      const server = await startServer(await readServerConfig(env, file), env, {
        log: () => undefined,
        executor,
        repos: fakeRepos,
      })
      const token = (sub: string, groups: string[] = []) =>
        signToken(key, { iss: idp.url, sub, groups, aud: 'hammerkit', exp: Math.floor(Date.now() / 1000) + 300 })
      const call: Api['call'] = (method, path, options = {}) =>
        fetch(`${server.url}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token(options.sub ?? 'alice', options.groups)}`,
            ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
        }) as Promise<JsonResponse>
      try {
        const published = await call('POST', '/v1/definitions', { sub: 'carol', body: { files } })
        if (published.status !== 201) {
          throw new Error(`could not publish the build file: ${published.status}`)
        }
        const hash: string = (await published.json()).hash
        await fn({
          server,
          executed,
          call,
          run: (tasks, sub) =>
            call('POST', '/v1/runs', {
              sub,
              body: { definition: hash, tasks, source: { type: 'ref', repo: REPO, ref: 'main' } },
            }),
          approve: (id, sub, groups) => call('POST', `/v1/approvals/${id}/approve`, { sub, groups }),
          reload: async (from, to) => {
            const next = text.replace(from, to)
            if (next === text) {
              throw new Error(`the config has no ${from}`)
            }
            writeFileSync(file, next)
            return server.reload(await readServerConfig(env, file))
          },
          reloadRewriting: async (rewrite) => {
            writeFileSync(file, rewrite(text).replace(/ISSUER/g, `"${idp.url}"`))
            return server.reload(await readServerConfig(env, file))
          },
        })
      } finally {
        await server.close()
      }
    })
  } finally {
    await idp.close()
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function untilState(api: Api, id: string, states: string[], sub = 'gina') {
  for (let i = 0; i < 100; i++) {
    const run = await (await api.call('GET', `/v1/runs/${id}`, { sub })).json()
    if (states.includes(run.state)) {
      return run
    }
    await sleep(10)
  }
  throw new Error(`run ${id} never reached ${states}`)
}

describe('entries of the accounts on a server', () => {
  it('refuses at submission a run that reads an entry the caller may not read, with 403 naming it', async () => {
    await withApi('entries-submit-refused', async (api) => {
      const response = await api.run(['deploy'], 'dana')
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({
        error: 'you may not read echo:pay-live as payments, your entries of it are echo:pay-other',
      })
      await sleep(20)
      expect(api.executed).toEqual([])
    })
  })

  it('answers 409 for a request nobody can cover, and lets a request that the union of one person covers wait', async () => {
    await withApi('entries-approval-409', async (api) => {
      const nobody = await api.run(['outside'], 'gina')
      expect(nobody.status).toBe(409)
      expect(await nobody.json()).toEqual({ error: 'nobody can approve payments, no entitlement uses it' })

      const covered = await api.run(['release'], 'gina')
      expect(covered.status).toBe(202)
      expect(await covered.json()).toMatchObject({ state: 'awaiting-approval', accounts: ['payments'] })
    })
  })

  it('lets the approver whose lists together cover the entries approve, and not one whose list does not', async () => {
    await withApi('entries-approval-union', async (api) => {
      const { id } = await (await api.run(['release'], 'gina')).json()
      // hank's list covers `echo:pay-eu` only
      expect((await api.approve(id, 'hank')).status).toBe(404)
      // frank, with the leads group: one person matching two entitlements, whose lists cover both
      const approved = await api.approve(id, 'frank', ['leads'])
      expect(approved.status).toBe(200)
      expect(await approved.json()).toMatchObject({ state: 'queued' })
      expect((await untilState(api, id, ['succeeded'])).state).toBe('succeeded')
      expect(api.executed).toEqual(['release'])
    })
  })

  it('refuses at approval a run that no longer fits its owner after a reload of the lists', async () => {
    await withApi('entries-approval-recheck', async (api) => {
      const { id } = await (await api.run(['release'], 'gina')).json()
      // gina's list narrows to `echo:pay-live`: `echo:pay-eu` is no longer theirs to read
      const narrowed = await api.reload(
        "accounts: { payments: { level: request, secrets: ['echo:pay-*'] }, ops: use, reports: use }",
        "accounts: { payments: { level: request, secrets: ['echo:pay-live'] }, ops: use, reports: use }"
      )
      expect(narrowed.restart).toEqual([])
      const refused = await api.approve(id, 'frank', ['leads'])
      expect(refused.status).toBe(409)
      expect((await refused.json()).error).toMatch(
        /its owner gina may no longer run it: they may not read echo:pay-eu as payments/
      )
      expect((await untilState(api, id, ['failed'])).state).toBe('failed')
      expect(api.executed).toEqual([])
    })
  })

  it('keeps the old entitlements when a reload names a pattern of a provider the account has no credentials for', async () => {
    await withApi('entries-reload-keeps', async (api) => {
      // the config with the bad entry does not read, so the server is not given it: `server` keeps the
      // entitlements it had, as the SIGHUP of `hammerkit server` reports and keeps them
      await expect(
        api.reload(
          "accounts: { payments: { level: request, secrets: ['echo:pay-*'] }, ops: use, reports: use }",
          "accounts: { payments: { level: request, secrets: ['gsm:pay-*'] }, ops: use, reports: use }"
        )
      ).rejects.toThrow('names the provider gsm, which the account payments has no credentials for')
      // and the running server still gives gina what they had
      const me = await (await api.call('GET', '/v1/me', { sub: 'gina' })).json()
      expect(me.accounts.find((a: { name: string }) => a.name === 'payments')).toEqual({
        name: 'payments',
        level: 'request',
        secrets: ['echo:pay-*'],
      })
    })
  })

  it('refuses a reload that drops the lists and names more than 16 entitlements on an account the server runs with a list, and keeps the old ones', async () => {
    await withApi('entries-reload-cap', async (api) => {
      const extra = Array.from(
        { length: 17 },
        (_, index) =>
          `  - { subject: { iss: ISSUER, sub: many${index} }, accounts: { payments: use }, repos: [github.com/corp/*] }`
      ).join('\n')
      // without its lists the file is valid as it reads, so only the cap of the running account refuses it
      await expect(
        api.reloadRewriting((text) =>
          text.replace(/, secrets: \[[^\]]*\]/g, '').replace('entitlements:\n', `entitlements:\n${extra}\n`)
        )
      ).rejects.toThrow(
        /^entitlements: \d+ entitlements name the account payments, which has a secrets list: at most 16 can/
      )
      // the running server still gives gina what they had
      const me = await (await api.call('GET', '/v1/me', { sub: 'gina' })).json()
      expect(me.accounts.find((a: { name: string }) => a.name === 'payments')).toEqual({
        name: 'payments',
        level: 'request',
        secrets: ['echo:pay-*'],
      })
    })
  })

  it('shows the entries of an account in /v1/me and /v1/accounts only when a list limits them', async () => {
    await withApi('entries-accounts-output', async (api) => {
      // gina: a list of their own on payments, the account's list on reports, none on ops
      const me = await (await api.call('GET', '/v1/me', { sub: 'gina' })).json()
      expect(me.accounts).toEqual([
        { name: 'ops', level: 'use' },
        { name: 'payments', level: 'request', secrets: ['echo:pay-*'] },
        { name: 'reports', level: 'use', secrets: ['echo:reports-*'] },
      ])
      // dana's list is the union of their entitlement, which the account's list still applies on top of
      const dana = await (await api.call('GET', '/v1/me', { sub: 'dana' })).json()
      expect(dana.accounts).toEqual([{ name: 'payments', level: 'use', secrets: ['echo:pay-other'] }])
      // carol uses everything with no list of their own: the account's list shows on payments only
      const accounts = await (await api.call('GET', '/v1/accounts', { sub: 'carol' })).json()
      expect(accounts.accounts).toEqual([
        { name: 'ops', level: 'use', sources: ['upload', 'ref'] },
        { name: 'payments', level: 'use', sources: ['upload', 'ref'], secrets: ['echo:pay-live'] },
        { name: 'reports', level: 'use', sources: ['upload', 'ref'], secrets: ['echo:reports-*'] },
      ])
    })
  })
})

describe('refuseWake', () => {
  // the lists of the server, and a service run that sleeps with the entries it was admitted for
  const config = serverConfigSchema.parse({
    issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
    secretProviders: { echo: { command: ['echo', '{{ref}}'] } },
    accounts: { payments: { providers: { echo: { env: {} } }, secrets: ['echo:pay-*'] } },
    entitlements: [
      {
        subject: { iss: 'https://idp.corp', sub: 'dana' },
        accounts: { payments: { level: 'use', secrets: ['echo:pay-other'] } },
        repos: ['github.com/corp/*'],
        builds: 'run',
      },
      {
        subject: { iss: 'https://idp.corp', sub: 'gina' },
        accounts: { payments: { level: 'use', secrets: ['echo:pay-*'] } },
        repos: ['github.com/corp/*'],
        builds: 'run',
      },
    ],
  })
  const sleeping = (sub: string, entries: string[]) =>
    ({
      source: { type: 'ref', repo: REPO, ref: 'main', commit: 'a'.repeat(40) },
      owner: { iss: 'https://idp.corp', sub, groups: [], claims: {} },
      accounts: ['payments'],
      entries: { payments: entries },
    }) as unknown as Run

  it('does not wake a run whose entries its owner may no longer read', () => {
    const refused = refuseWake(config, { readable: () => true }, sleeping('dana', ['echo:pay-live']))
    expect(refused).toBe('its owner dana may no longer run it: they may not read echo:pay-live as payments')
  })

  it('wakes a run whose entries its owner may still read', () => {
    expect(refuseWake(config, { readable: () => true }, sleeping('gina', ['echo:pay-live']))).toBeUndefined()
  })
})
