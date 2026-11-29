import type { Plugin } from 'vite'

// Fake data for `HAMMERKIT_MOCK=1 npm run dev`: a service run that woke three times, a run of a
// task with arguments, and the resources of a cluster, to look at the pages without a server.

const SECOND = 1000

function iso(at: number): string {
  return new Date(at).toISOString()
}

const task = (kind: 'task' | 'service', deps: string[] = [], needs: string[] = [], cmds: string[] = ['true']) => ({
  kind,
  runtime: 'docker',
  image: kind === 'service' ? 'postgres:16' : 'node:22',
  cmds,
  command: cmds[cmds.length - 1] ?? null,
  deps,
  needs,
  accounts: [],
  secrets: [],
  mounts: [],
  ports: [],
  generates: [],
  flags: [],
})

const plan = {
  'services:postgres': task('service'),
  'services:pubsub': task('service'),
  preview: task('service', [], ['services:postgres', 'services:pubsub'], ['npm run dev']),
  test: task('task', [], [], ['npm test']),
}

const base = {
  definition: 'sha256:' + 'a'.repeat(64),
  accounts: [],
  source: { type: 'ref', repo: 'github.com/triarc/iwentsourcing', ref: 'main', commit: 'c0ffee1' },
  plan,
  options: {},
}

// A service run created 6 hours ago that slept and woke three times; the last wake was `since` ms ago.
function serviceRun(now: number, kind: 'starting' | 'ready') {
  const created = now - 6 * 3600 * SECOND
  const woke = now - 90 * SECOND
  const at = (seconds: number) => iso(woke + seconds * SECOND)
  const ready = kind === 'ready'
  return {
    ...base,
    id: `run_preview${kind}`,
    tasks: [],
    owner: { iss: 'https://mock', sub: 'you', name: 'You' },
    state: ready ? 'up' : 'running',
    createdAt: iso(created),
    queuedAt: at(0),
    startedAt: at(8),
    wakes: 3,
    ...(ready ? { upAt: at(70), expiresAt: iso(now + 17 * 3600 * SECOND), sleepsAt: iso(now + 20 * 60 * SECOND) } : {}),
    up: {
      name: 'preview',
      services: ['preview'],
      ttl: 24 * 3600 * SECOND,
      sleepTtl: 30 * 60 * SECOND,
      endpoints: [{ service: 'preview', port: 8080, host: 'preview', url: 'https://preview.example.test' }],
    },
    phases: [
      { phase: 'source', startedAt: at(8), finishedAt: at(20) },
      { phase: 'namespace', startedAt: at(20), finishedAt: at(24) },
      { phase: 'plan', startedAt: at(24), finishedAt: at(30) },
    ],
    results: {
      'services:postgres': {
        status: 'ready',
        startedAt: at(32),
        finishedAt: at(50),
        durationMs: 18 * SECOND,
        lastLog: [],
      },
      'services:pubsub': {
        status: 'ready',
        startedAt: at(32),
        finishedAt: at(44),
        durationMs: 12 * SECOND,
        lastLog: [],
      },
      preview: ready
        ? { status: 'ready', startedAt: at(52), finishedAt: at(70), durationMs: 18 * SECOND, lastLog: [] }
        : { status: 'starting', startedAt: at(52), lastLog: [] },
    },
  }
}

// A run of a task with arguments.
function taskRun(now: number) {
  const at = (seconds: number) => iso(now - 120 * SECOND + seconds * SECOND)
  return {
    ...base,
    id: 'run_testwithargs',
    tasks: ['test'],
    owner: { iss: 'https://mock', sub: 'you', name: 'You' },
    state: 'succeeded',
    createdAt: at(0),
    startedAt: at(3),
    finishedAt: at(60),
    options: { args: ['--run', 'src/server/runs.spec.ts', '-t', 'wake up'] },
    results: {
      test: {
        status: 'succeeded',
        startedAt: at(10),
        finishedAt: at(60),
        durationMs: 50 * SECOND,
        cache: { hit: false },
        commands: [{ startedAt: at(20), finishedAt: at(58) }],
        lastLog: [],
      },
    },
  }
}

function capacity(now: number) {
  const owner = { iss: 'https://mock', sub: 'you', name: 'You' }
  return {
    backend: 'kubernetes',
    at: iso(now),
    machines: { count: 3, allocatable: { cpu: 12, memory: 48 * 2 ** 30 }, used: { cpu: 5.1, memory: 21 * 2 ** 30 } },
    runs: { requested: { cpu: 3.5, memory: 9 * 2 ** 30 }, used: { cpu: 2.2, memory: 7 * 2 ** 30 }, pods: 7 },
    groups: [],
    problems: [],
    uses: [
      {
        kind: 'run',
        run: 'run_previewready',
        up: { name: 'preview', services: ['preview', 'services:postgres', 'services:pubsub'] },
        repo: 'github.com/triarc/iwentsourcing',
        owner,
        pods: 3,
        requested: { cpu: 1.5, memory: 4 * 2 ** 30 },
        used: { cpu: 0.9, memory: 3 * 2 ** 30 },
      },
      {
        kind: 'sandbox',
        sandbox: 'sbx_Qm3xZ0aB1cD2eF3g',
        owner,
        pods: 2,
        requested: { cpu: 1, memory: 2 * 2 ** 30 },
        used: { cpu: 0.2, memory: 1 * 2 ** 30 },
      },
      {
        kind: 'other',
        namespace: 'hammerkit-caller-3f9a',
        owner,
        pods: 2,
        requested: { cpu: 1, memory: 3 * 2 ** 30 },
        used: { cpu: 0.05, memory: 2 ** 29 },
      },
    ],
  }
}

export function mockApi(): Plugin {
  return {
    name: 'hammerkit-mock-api',
    configureServer(server) {
      server.middlewares.use('/api/v1', (request, response) => {
        const now = Date.now()
        const url = new URL(request.url ?? '/', 'http://mock')
        const path = url.pathname
        const runs = [serviceRun(now, 'starting'), serviceRun(now, 'ready'), taskRun(now)]
        const listed = (run: (typeof runs)[number]) => {
          const { owner, results, plan, options, up, ...rest } = run
          void owner
          void results
          void plan
          void options
          void up
          return { ...rest, up: run.up }
        }
        let body: unknown = {}
        if (path === '/session') {
          body = {
            iss: 'https://mock',
            sub: 'you',
            name: 'You',
            observe: true,
            seesOthers: true,
            publishes: true,
            csrf: 'mock',
            decideWithinMinutes: 15,
          }
        } else if (path === '/approvals') {
          body = { approvals: [] }
        } else if (path === '/proposals') {
          body = { proposals: [] }
        } else if (path === '/overview') {
          body = { queue: [] }
        } else if (path === '/capacity') {
          body = capacity(now)
        } else if (path === '/runs') {
          const id = url.searchParams.get('id')
          body = { runs: runs.filter((run) => !id || run.id === id).map(listed) }
        } else if (path.startsWith('/runs/')) {
          body = runs.find((run) => run.id === decodeURIComponent(path.slice('/runs/'.length))) ?? {}
        }
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify(body))
      })
    },
  }
}
