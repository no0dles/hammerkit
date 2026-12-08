import { runRequestSchema } from './run-request'
import { serverConfigSchema } from './server-config'
import {
  getEndpointHosts,
  getServiceRunName,
  mayOpenEndpoints,
  refuseEndpoints,
  refusePublicPaths,
  refusePublicSecrets,
  toRunEndpoints,
} from './service-runs'
import { refuseWake, runsTheSame } from './server'
import { getEndpointTargets, publishEndpoints } from './run-worker'
import { getServiceRunNamespace, getServerIngressPolicy, isCallerNamespace } from './kubernetes-backend'
import type { TaskPlan } from './plan'

const ISS = 'https://idp.corp'
const definition = 'sha256:' + 'a'.repeat(64)
const source = { type: 'ref', repo: 'github.com/corp/shop', ref: 'main' }

describe('service run requests', () => {
  const parse = (request: object) => runRequestSchema.safeParse({ definition, source, tasks: [], ...request })

  it('takes services with a ttl, a name and endpoints', () => {
    const parsed = parse({ services: ['web'], ttl: '2h', name: 'pr-12', endpoints: [{ service: 'web', port: 80 }] })
    expect(parsed.success).toBe(true)
  })

  describe('restart', () => {
    const sandbox = { type: 'sandbox', id: 'sbx_0123456789abcdef' }
    const issue = (request: object) => {
      const parsed = parse(request)
      return parsed.success ? null : parsed.error.issues[0].message
    }

    it('takes the services of a sandbox run that the run starts', () => {
      expect(parse({ source: sandbox, services: ['web', 'api'], restart: ['api'] }).success).toBe(true)
    })

    it('is optional, so a request without it keeps its shape', () => {
      const parsed = parse({ source: sandbox, services: ['web'] })
      expect(parsed.success && parsed.data.restart).toBeUndefined()
    })

    it('refuses a service it does not start', () => {
      expect(issue({ source: sandbox, services: ['web'], restart: ['db'] })).toBe(
        'restart names services the run starts'
      )
    })

    it('refuses restart on a run from a ref, which does not change with files', () => {
      expect(issue({ services: ['web'], restart: ['web'] })).toBe(
        'restart is for a service run from a sandbox, which changes with its files'
      )
    })
  })

  it('refuses what a service run can not be', () => {
    const issue = (request: object) => {
      const parsed = parse(request)
      return parsed.success ? null : parsed.error.issues[0].message
    }
    expect(issue({ services: ['web'], tasks: ['build'] })).toBe('a run names tasks or services, not both')
    expect(issue({ tasks: ['build'], endpoints: [{ service: 'web', port: 80 }] })).toBe(
      'ttl, sleepTtl, name and endpoints are for a run of services'
    )
    expect(issue({ services: ['web'], name: 'Feature/Login' })).toMatch(/DNS label/)
    expect(issue({ services: ['web'], options: { args: ['x'] } })).toBe('a service run takes no arguments')
    expect(issue({ services: ['web'], source: { type: 'sandbox', id: 'sbx_Jp0dY8m2kQ1aZt5x', check: true } })).toBe(
      'a check runs tasks, a run of services keeps them up and passes nothing'
    )
    expect(
      issue({
        services: ['web'],
        endpoints: [
          { service: 'web', port: 80 },
          { service: 'web', port: 80 },
        ],
      })
    ).toBe('an endpoint is named twice')
  })
})

describe('public paths of a service run', () => {
  const parse = (request: object) => runRequestSchema.safeParse({ definition, source, tasks: [], ...request })
  const endpoints = [{ service: 'web', port: 80 }]
  const issue = (publicPaths: object[], extra: object = {}) => {
    const parsed = parse({ services: ['web'], endpoints, publicPaths, ...extra })
    return parsed.success ? null : parsed.error.issues[0].message
  }

  it('takes the public paths of an endpoint the run names', () => {
    const publicPaths = [{ run: 'pr-12', service: 'web', port: 80, paths: ['/mcp', '/.well-known'] }]
    expect(parse({ services: ['web'], endpoints, publicPaths }).success).toBe(true)
    const plain = parse({ services: ['web'], endpoints })
    expect(plain.success && plain.data.publicPaths).toEqual([])
  })

  it('refuses a public path that is not a plain path of the endpoint', () => {
    const one = (path: string) => [{ run: 'pr-12', service: 'web', port: 80, paths: [path] }]
    for (const path of ['/', '/mcp/', '/mcp/../admin', '/a?b', 'mcp', '/.hammerkit', '/.hammerkit/status']) {
      expect(issue(one(path)), path).toMatch(/expected a path like|no \. or \.\. segment|own paths/)
    }
  })

  it('refuses public paths of an endpoint the run does not publish, or of a run that is not services', () => {
    expect(issue([{ run: 'pr-12', service: 'web', port: 8080, paths: ['/mcp'] }])).toBe(
      'a public path names web:8080, which the run does not publish'
    )
    const tasks = parse({
      tasks: ['build'],
      publicPaths: [{ run: 'pr-12', service: 'web', port: 80, paths: ['/mcp'] }],
    })
    expect(tasks.success ? [] : tasks.error.issues.map((issue) => issue.message)).toContain(
      'public paths are for a run of services'
    )
  })

  it('takes and gives the public paths of a service with a colon in its name, as an included file names it', () => {
    const service = 'preview:preview-management'
    const publicPaths = [{ run: 'tri-205', service, port: 4200, paths: ['/mcp', '/.well-known'] }]
    const request = parse({
      services: [service],
      endpoints: [{ service, port: 4200 }],
      publicPaths,
    })
    expect(request.success && request.data.publicPaths).toEqual(publicPaths)
    expect(
      toRunEndpoints(
        [{ service, port: 4200 }],
        ['tri-205-4200-abc'],
        (host) => `https://${host}.run.test/`,
        publicPaths
      )
    ).toEqual([
      {
        service,
        port: 4200,
        host: 'tri-205-4200-abc',
        url: 'https://tri-205-4200-abc.run.test/',
        publicPaths: ['/mcp', '/.well-known'],
      },
    ])
    expect(refusePublicPaths({ publicPaths }, 'tri-205')).toBeNull()
  })

  it('refuses public paths of a service with a colon that the run does not publish', () => {
    const service = 'preview:preview-management'
    expect(issue([{ run: 'tri-205', service, port: 4200, paths: ['/mcp'] }], { endpoints: [] })).toBe(
      'a public path names preview:preview-management:4200, which the run does not publish'
    )
    expect(issue([{ run: 'tri-205', service: 'preview', port: 4200, paths: ['/mcp'] }], { endpoints: [] })).toBe(
      'a public path names preview:4200, which the run does not publish'
    )
  })

  it('refuses a public path named twice for one endpoint', () => {
    const twice = [
      { run: 'pr-12', service: 'web', port: 80, paths: ['/mcp'] },
      { run: 'pr-12', service: 'web', port: 80, paths: ['/.well-known'] },
    ]
    expect(issue(twice)).toBe('an endpoint has its public paths named twice')
  })

  it('refuses public paths that name another run than the one it starts', () => {
    const publicPaths = [{ run: 'preview', service: 'web', port: 80, paths: ['/mcp'] }]
    expect(refusePublicPaths({ publicPaths }, 'pr-12')).toBe(
      'the public paths name the run preview, but this run is pr-12'
    )
    expect(refusePublicPaths({ publicPaths: [{ ...publicPaths[0], run: 'pr-12' }] }, 'pr-12')).toBeNull()
  })

  it('keeps the public paths of an endpoint with its host, and none for the others', () => {
    const publicPaths = [{ run: 'pr-12', service: 'web', port: 80, paths: ['/mcp'] }]
    expect(
      toRunEndpoints(
        [
          { service: 'web', port: 80 },
          { service: 'web', port: 8080 },
        ],
        ['pr-12-80-abc', 'pr-12-8080-abc'],
        (host) => `https://${host}.run.test/`,
        publicPaths
      )
    ).toEqual([
      { service: 'web', port: 80, host: 'pr-12-80-abc', url: 'https://pr-12-80-abc.run.test/', publicPaths: ['/mcp'] },
      { service: 'web', port: 8080, host: 'pr-12-8080-abc', url: 'https://pr-12-8080-abc.run.test/' },
    ])
    expect(toRunEndpoints(endpoints, ['pr-12-80-abc'], () => 'x')[0]).not.toHaveProperty('publicPaths')
  })
})

describe('service run names and hosts', () => {
  it('names a run after its branch, as a DNS label', () => {
    expect(getServiceRunName('feature/Login_Page')).toBe('feature-login-page')
    expect(getServiceRunName('---')).toBe('run')
    expect(getServiceRunName(undefined)).toBe('run')
    expect(getServiceRunName('x'.repeat(80))).toHaveLength(40)
  })

  it('gives each caller hosts of their own, and two endpoints on one port hosts apart', () => {
    const [mine] = getEndpointHosts('pr-12', { iss: ISS, sub: 'alice' }, [{ service: 'web', port: 80 }])
    const [theirs] = getEndpointHosts('pr-12', { iss: ISS, sub: 'bob' }, [{ service: 'web', port: 80 }])
    expect(mine).toMatch(/^pr-12-80-[0-9a-f]{12}$/)
    expect(theirs).not.toBe(mine)
    const hosts = getEndpointHosts('pr-12', { iss: ISS, sub: 'alice' }, [
      { service: 'web', port: 80 },
      { service: 'admin', port: 80 },
    ])
    expect(new Set(hosts).size).toBe(2)
  })

  it('opens the endpoints of a repository to who has a level for it', () => {
    const grant = { endpoints: [{ repo: 'github.com/corp/*', level: 'open' as const }] } as any
    expect(mayOpenEndpoints(grant, { source: { ...source, commit: 'c' } as any })).toBe(true)
    expect(mayOpenEndpoints(grant, { source: { ...source, repo: 'github.com/other/x', commit: 'c' } as any })).toBe(
      false
    )
    expect(mayOpenEndpoints(grant, { source: { type: 'upload', snapshot: 's' } as any })).toBe(false)
  })
})

describe('refusePublicSecrets', () => {
  const plan = (item: Partial<TaskPlan>) => ({ kind: 'service', ports: ['8080:80'], secrets: [], ...item }) as TaskPlan
  const publicWeb = { publicPaths: [{ run: 'pr-12', service: 'web', port: 80, paths: ['/mcp'] }] }

  it('refuses public paths of a service that reads a secret, whatever runs.secretNetwork says', () => {
    const web = plan({ secrets: [{ from: 'gcp:key', account: 'dev', target: 'env:KEY' }] as any })
    expect(refusePublicSecrets(publicWeb, { web })).toBe(
      'web reads the secret env:KEY: it can not have public paths on this server, a path open without a sign-in could show it'
    )
  })

  it('refuses public paths of a service that depends on what reads a secret', () => {
    const seed = plan({ secrets: [{ from: 'gcp:key', account: 'dev', target: 'env:KEY' }] as any })
    const web = plan({ deps: ['seed'] })
    expect(refusePublicSecrets(publicWeb, { web, seed })).toMatch(
      /^web depends on seed, which reads the secret env:KEY/
    )
  })

  it('allows public paths of a service that reads no secret, and none when there are none', () => {
    expect(refusePublicSecrets(publicWeb, { web: plan({}) })).toBeNull()
    expect(refusePublicSecrets({ publicPaths: [] }, { web: plan({}) })).toBeNull()
  })
})

describe('refuseEndpoints', () => {
  const plan = (item: Partial<TaskPlan>) => ({ kind: 'service', ports: ['8080:80'], secrets: [], ...item }) as TaskPlan

  it('wants a port the service declares', () => {
    expect(refuseEndpoints({ endpoints: [{ service: 'web', port: 80 }] }, { web: plan({}) }, true)).toBeNull()
    expect(refuseEndpoints({ endpoints: [{ service: 'web', port: 8080 }] }, { web: plan({}) }, true)).toBe(
      'web has no port 8080, its ports are 80'
    )
    expect(refuseEndpoints({ endpoints: [{ service: 'db', port: 80 }] }, { web: plan({}) }, true)).toMatch(
      /names no service/
    )
  })

  it('keeps a service that reads a secret off an endpoint unless secrets may go anywhere', () => {
    const web = plan({ secrets: [{ from: 'gcp:key', account: 'dev', target: 'env:KEY' }] as any })
    expect(refuseEndpoints({ endpoints: [{ service: 'web', port: 80 }] }, { web }, false)).toMatch(
      /web reads the secret env:KEY/
    )
    expect(refuseEndpoints({ endpoints: [{ service: 'web', port: 80 }] }, { web }, true)).toBeNull()
  })

  it('keeps a service off an endpoint when what it depends on or needs reads a secret', () => {
    const secret = [{ from: 'gcp:key', account: 'dev', target: 'KEY' }]
    const task = (item: Partial<TaskPlan>) => ({ kind: 'task', ports: [], secrets: [], deps: [], needs: [], ...item })
    const endpoints = { endpoints: [{ service: 'web', port: 80 }] }
    // a task it depends on that reads it could leave it in a file the service serves
    const fromDep = {
      web: plan({ deps: ['seed'], needs: [] }),
      seed: task({ secrets: secret }) as TaskPlan,
    }
    expect(refuseEndpoints(endpoints, fromDep, false)).toBe(
      'web depends on seed, which reads the secret KEY: it can not be behind an endpoint on this server ' +
        '(runs.secretNetwork), a page could show it'
    )
    // a service it needs, on and on, could answer it
    const needed = {
      web: plan({ deps: [], needs: ['api'] }),
      api: plan({ deps: [], needs: ['vault'] }),
      vault: plan({ deps: [], needs: [], serverEnvs: ['VAULT_TOKEN'] }),
    }
    expect(refuseEndpoints(endpoints, needed, false)).toBe(
      'web needs api, which needs vault, which reads $VAULT_TOKEN of the server: it can not be behind an endpoint ' +
        'on this server (runs.secretNetwork), a page could show it'
    )
    // the way says how each step reaches the next
    const mixed = {
      web: plan({ deps: [], needs: ['api'] }),
      api: plan({ deps: ['build'], needs: [] }),
      build: task({ secrets: secret }) as TaskPlan,
    }
    expect(refuseEndpoints(endpoints, mixed, false)).toMatch(
      /^web needs api, which depends on build, which reads the secret KEY: /
    )
    // a plain variable of the server is no credential
    const plain = { ...needed, vault: plan({ deps: [], needs: [], serverEnvs: ['PATH'] }) }
    expect(refuseEndpoints(endpoints, plain, false)).toBeNull()
    // and so could its init task
    const init = { web: plan({ deps: [], needs: [], init: 'migrate' }), migrate: task({ secrets: secret }) as TaskPlan }
    expect(refuseEndpoints(endpoints, init, false)).toMatch(
      /^web is initialized by migrate, which reads the secret KEY/
    )
    // a loop of needs ends
    const loop = { web: plan({ deps: [], needs: ['web'] }) }
    expect(refuseEndpoints(endpoints, loop, false)).toBeNull()
    // secrets that may go anywhere
    expect(refuseEndpoints(endpoints, fromDep, true)).toBeNull()
    expect(refuseEndpoints(endpoints, needed, true)).toBeNull()
  })
})

describe('the ports of a service run', () => {
  const tree = () =>
    ({
      services: {
        web: {
          name: 'web',
          id: () => 'abc123',
          data: {
            ports: [
              { hostPort: 8080, containerPort: 80 },
              { hostPort: 9229, containerPort: 9229 },
            ],
          },
          state: { current: { type: 'running', published: [{ containerPort: 80, host: '127.0.0.1', port: 41000 }] } },
        },
        db: {
          name: 'db',
          id: () => 'def456',
          data: { ports: [{ hostPort: 5432, containerPort: 5432 }] },
          state: { current: { type: 'running' } },
        },
      },
    }) as any

  it('publishes the ports of endpoints on a free port of the loopback interface, and nothing else', () => {
    const workTree = tree()
    publishEndpoints(workTree, [{ service: 'web', port: 80 }], false)
    expect(workTree.services.web.data.ports).toEqual([
      { containerPort: 80, hostPort: 0, hostIp: '127.0.0.1' },
      { containerPort: 9229, hostPort: null },
    ])
    expect(workTree.services.db.data.ports).toEqual([{ containerPort: 5432, hostPort: null }])
  })

  it('publishes nothing on a cluster', () => {
    const workTree = tree()
    publishEndpoints(workTree, [{ service: 'web', port: 80 }], true)
    expect(workTree.services.web.data.ports[0]).toEqual({ containerPort: 80, hostPort: null })
  })

  it('answers where the endpoints are once every service is up', () => {
    const workTree = tree()
    const up = { services: ['web', 'db'], endpoints: [{ service: 'web', port: 80 }] }
    expect(getEndpointTargets(workTree, up, undefined)).toEqual([
      { service: 'web', port: 80, address: { host: '127.0.0.1', port: 41000 } },
    ])
    workTree.services.db.state.current = { type: 'starting' }
    expect(getEndpointTargets(workTree, up, undefined)).toBeNull()
    workTree.services.db.state.current = { type: 'running' }
    expect(getEndpointTargets(workTree, up, { namespace: 'hk-0123' } as any)).toEqual([
      { service: 'web', port: 80, address: { host: 'web-abc123.hk-0123.svc', port: 80 } },
    ])
  })
})

describe('endpoints config', () => {
  const base = {
    issuers: [{ issuer: ISS, audience: 'hammerkit' }],
    runs: { env: { allow: ['PATH'] } },
  }
  const issue = (config: object) => {
    const parsed = serverConfigSchema.safeParse({ ...base, ...config })
    return parsed.success ? null : parsed.error.issues[0].message
  }

  it('wants the certificate of the endpoints where tokens would go in the clear', () => {
    expect(issue({ endpoints: { domain: 'run.example.com' } })).toBeNull()
    expect(
      issue({ listen: { host: '0.0.0.0' }, behindTlsProxy: true, endpoints: { domain: 'run.example.com' } })
    ).toBeNull()
    expect(
      issue({ listen: { host: '0.0.0.0' }, tls: { cert: 'c', key: 'k' }, endpoints: { domain: 'run.example.com' } })
    ).toMatch(/endpoints.tls/)
    expect(
      issue({
        listen: { host: '0.0.0.0' },
        behindTlsProxy: true,
        endpoints: { domain: 'run.example.com', tls: { cert: 'c', key: 'k' } },
      })
    ).toMatch(/proxy holds the certificate/)
  })

  it('signs in with an issuer the server accepts', () => {
    expect(
      issue({ endpoints: { domain: 'run.example.com', login: { issuer: 'https://else', clientId: 'c' } } })
    ).toMatch(/not one of the accepted issuers/)
    expect(issue({ endpoints: { domain: 'Run.Example.com' } })).toMatch(/lower case/)
  })

  it('puts the dashboard at a host no endpoint and no sign-in can have', () => {
    expect(issue({ endpoints: { domain: 'run.example.com', dashboard: 'status' } })).toBeNull()
    expect(issue({ endpoints: { domain: 'run.example.com', dashboard: false } })).toBeNull()
    expect(issue({ endpoints: { domain: 'run.example.com', dashboard: 'login' } })).toMatch(/sign-in/)
    expect(issue({ endpoints: { domain: 'run.example.com', dashboard: 'web-80-0123456789ab' } })).toMatch(
      /hosts of endpoints/
    )
    expect(issue({ endpoints: { domain: 'run.example.com', dashboard: 'Hammer.kit' } })).toMatch(/host label/)
  })

  it('holds a sign-in at an endpoint for an hour by default', () => {
    const parsed = serverConfigSchema.parse({ ...base, endpoints: { domain: 'run.example.com' } })
    expect(parsed.endpoints?.session).toBe('1h')
  })

  it('wants NetworkPolicy enforced on a cluster, which keeps the services to the server', () => {
    const backend = { type: 'kubernetes' }
    expect(issue({ backend, endpoints: { domain: 'run.example.com' } })).toMatch(/networkPolicy: enforced/)
    expect(
      issue({ backend: { ...backend, networkPolicy: 'enforced' }, endpoints: { domain: 'run.example.com' } })
    ).toBeNull()
    expect(issue({ backend })).toBeNull()
  })

  it('keeps the ttl below maxTtl', () => {
    expect(issue({ runs: { env: { allow: ['PATH'] }, up: { ttl: '4d', maxTtl: '3d' } } })).toMatch(/more than maxTtl/)
  })
})

describe('the namespace of a service run', () => {
  it('is a namespace of the server, apart from the caller one', () => {
    const name = getServiceRunNamespace('hk-', 'run_abc')
    expect(isCallerNamespace('hk-', name)).toBe(true)
    expect(name).not.toBe(getServiceRunNamespace('hk-', 'run_abd'))
  })

  it('lets the server in, to the ports of the endpoints only', () => {
    expect(getServerIngressPolicy('hk-0123', 'hammerkit', [8080, 8080, 3000]).spec).toEqual({
      podSelector: {},
      policyTypes: ['Ingress'],
      ingress: [
        {
          _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'hammerkit' } } }],
          ports: [
            { protocol: 'TCP', port: 8080 },
            { protocol: 'TCP', port: 3000 },
          ],
        },
      ],
    })
    expect(getServerIngressPolicy('hk-0123', 'hammerkit', []).spec?.ingress).toEqual([])
  })

  it('is another one for every wake of the run', () => {
    const names = [0, 1, 2].map((wakes) => getServiceRunNamespace('hk-', 'run_abc', wakes))
    expect(new Set(names).size).toBe(3)
    expect(names[0]).toBe(getServiceRunNamespace('hk-', 'run_abc'))
  })
})

describe('refuseWake', () => {
  const config = (entitlements: object[]) =>
    serverConfigSchema.parse({
      issuers: [{ issuer: ISS, audience: 'hammerkit' }],
      runs: { env: { allow: ['PATH'] } },
      secretProviders: { echo: { command: ['echo', '{{ref}}'] } },
      accounts: { 'shop-dev': { providers: { echo: { env: {} } } } },
      entitlements,
    })
  const repos = { readable: () => true }
  const run = (accounts: string[] = []) =>
    ({
      id: 'run_abc',
      owner: { iss: ISS, sub: 'alice', groups: ['dev'], claims: {} },
      accounts,
      source: { ...source, commit: 'c'.repeat(40) },
      up: { endpoints: [{ service: 'web', port: 80 }] },
    }) as any
  const dev = { group: { iss: ISS, name: 'dev' }, repos: ['github.com/corp/*'], builds: 'run' }
  const publish = { endpoints: [{ repo: 'github.com/corp/*', level: 'publish' }] }

  it('lets a run wake while its owner may still run and publish it', () => {
    expect(refuseWake(config([{ ...dev, ...publish }]), repos, run())).toBeUndefined()
    expect(
      refuseWake(config([{ ...dev, ...publish, accounts: { 'shop-dev': 'use' } }]), repos, run(['shop-dev']))
    ).toBeUndefined()
  })

  it('ends it once the owner lost what it needs', () => {
    expect(refuseWake(config([{ ...dev, group: { iss: ISS, name: 'ops' }, ...publish }]), repos, run())).toMatch(
      /^its owner alice may no longer run it: they are not entitled/
    )
    expect(refuseWake(config([dev]), repos, run())).toBe(
      'its owner alice may no longer publish endpoints of github.com/corp/shop'
    )
    expect(refuseWake(config([{ ...dev, ...publish }]), { readable: () => false }, run())).toMatch(
      /^its owner alice may no longer run it/
    )
    // an account it may only request has nobody to approve it on a wake
    expect(
      refuseWake(config([{ ...dev, ...publish, accounts: { 'shop-dev': 'request' } }]), repos, run(['shop-dev']))
    ).toBe('its owner alice may only request shop-dev now, start it again')
  })
})

describe('refuseWake of an account with commitOn', () => {
  it('lets the run wake: its commit was checked at submit and stays pinned to it', () => {
    const pinned = serverConfigSchema.parse({
      issuers: [{ issuer: ISS, audience: 'hammerkit' }],
      runs: { env: { allow: ['PATH'] } },
      secretProviders: { echo: { command: ['echo', '{{ref}}'] } },
      accounts: { 'shop-dev': { providers: { echo: { env: {} } }, source: ['ref'], commitOn: ['main'] } },
      entitlements: [
        {
          group: { iss: ISS, name: 'dev' },
          repos: ['github.com/corp/*'],
          builds: 'run',
          endpoints: [{ repo: 'github.com/corp/*', level: 'publish' }],
          accounts: { 'shop-dev': 'use' },
        },
      ],
    })
    const run = {
      id: 'run_abc',
      owner: { iss: ISS, sub: 'alice', groups: ['dev'], claims: {} },
      accounts: ['shop-dev'],
      source: { ...source, commit: 'c'.repeat(40) },
      up: { endpoints: [{ service: 'web', port: 80 }] },
    } as any
    expect(refuseWake(pinned, { readable: () => true }, run)).toBeUndefined()
  })
})

describe('runsTheSame', () => {
  const endpoints = [{ service: 'web', port: 80, host: 'pr-12-80-abc', url: 'https://pr-12-80-abc.run.corp/' }]
  const run = {
    id: 'run_1',
    definition,
    accounts: ['b', 'a'],
    options: { env: 'preview' },
    source: { ...source, commit: 'c1' },
    up: { services: ['web', 'db'], endpoints, ttl: 1000, sleepTtl: 60_000, name: 'pr-12' },
  } as any
  const next = {
    definition,
    accounts: ['a', 'b'],
    request: { options: { env: 'preview' } },
    source: { ...source, ref: 'feature', commit: 'c2' } as any,
    up: { services: ['db', 'web'], endpoints, sleepTtl: 60_000 },
  }

  it('moves a run of the same build file, services, endpoints and options to another commit', () => {
    expect(runsTheSame(run, next)).toBe(true)
  })

  it('replaces one that runs anything else', () => {
    expect(runsTheSame(run, { ...next, definition: 'sha256:' + 'b'.repeat(64) })).toBe(false)
    expect(runsTheSame(run, { ...next, accounts: ['a'] })).toBe(false)
    expect(runsTheSame(run, { ...next, request: { options: { env: 'other' } } })).toBe(false)
    expect(runsTheSame(run, { ...next, source: { ...next.source, repo: 'github.com/corp/other' } })).toBe(false)
    expect(runsTheSame(run, { ...next, up: { ...next.up, services: ['web'] } })).toBe(false)
    expect(runsTheSame(run, { ...next, up: { ...next.up, endpoints: [] } })).toBe(false)
    expect(runsTheSame(run, { ...next, up: { ...next.up, sleepTtl: undefined } })).toBe(false)
    expect(runsTheSame({ ...run, source: { type: 'sandbox', id: 'sbx' } }, next)).toBe(false)
  })

  it('replaces a run whose endpoints have other public paths, or none', () => {
    const open = [{ ...endpoints[0], publicPaths: ['/mcp'] }]
    const withPaths = { ...run, up: { ...run.up, endpoints: open } }
    expect(runsTheSame(withPaths, { ...next, up: { ...next.up, endpoints: open } })).toBe(true)
    expect(runsTheSame(withPaths, next)).toBe(false)
    expect(runsTheSame(run, { ...next, up: { ...next.up, endpoints: open } })).toBe(false)
    expect(
      runsTheSame(
        { ...run, up: { ...run.up, endpoints: [{ ...endpoints[0], publicPaths: ['/mcp'] }] } },
        { ...next, up: { ...next.up, endpoints: [{ ...endpoints[0], publicPaths: ['/mcp', '/.well-known'] }] } }
      )
    ).toBe(false)
  })

  it('keeps the public paths of a run the same whatever order they are written in', () => {
    const one = { ...run, up: { ...run.up, endpoints: [{ ...endpoints[0], publicPaths: ['/a', '/b'] }] } }
    const other = { ...next, up: { ...next.up, endpoints: [{ ...endpoints[0], publicPaths: ['/b', '/a'] }] } }
    expect(runsTheSame(one, other)).toBe(true)
  })
})
