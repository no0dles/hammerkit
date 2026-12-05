import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { createServer, IncomingMessage, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { itExceptWindows, SANDBOX_REPO, withSandboxServer } from '../testing/sandbox-server'
import {
  checkSandboxPath,
  downloadRunArtifact,
  exitCodeOf,
  fetchFailure,
  followRun,
  getRun,
  oneAtATime,
  quotePosix,
  readTextUpTo,
  SandboxClient,
  SandboxClientError,
  ServerConnection,
  submitRun,
  toSandboxPath,
} from './sandbox-client'
import { Reconnecting, showUrl } from './reconnect'
import { RETRY_HEADER } from '../server/http'
import { getHarnessEnvironment, reuseSandbox } from './connect'
import { getTokenSource } from '../remote/token-source'

describe('sandbox paths', () => {
  it('maps the working directory of a harness onto the root of the sandbox', () => {
    const root = join(process.cwd(), 'work')
    expect(toSandboxPath(root, join(root, 'src', 'a.ts'))).toBe('src/a.ts')
    expect(toSandboxPath(root, root)).toBe('')
    expect(toSandboxPath(root, 'src/../lib/b.ts')).toBe('lib/b.ts')
    expect(() => toSandboxPath(root, join(root, '..', 'other'))).toThrow(/is outside of the sandbox/)
    expect(() => toSandboxPath(root, '../x')).toThrow(SandboxClientError)
  })

  it('takes relative paths below the root only', () => {
    expect(checkSandboxPath('./src/a.ts')).toBe('src/a.ts')
    expect(checkSandboxPath('src\\a.ts')).toBe('src/a.ts')
    expect(checkSandboxPath('.')).toBe('')
    expect(() => checkSandboxPath('/etc/passwd')).toThrow(/outside/)
    expect(() => checkSandboxPath('a/../../b')).toThrow(/outside/)
  })

  it('takes calls one at a time in the order they came, past one that failed', async () => {
    const inTurn = oneAtATime()
    const order: string[] = []
    const call = (name: string, ms: number, fail = false) =>
      inTurn(async () => {
        order.push(`${name} starts`)
        await new Promise((resolve) => setTimeout(resolve, ms))
        order.push(`${name} ends`)
        if (fail) {
          throw new Error(name)
        }
        return name
      })
    const calls = [call('bash', 30), call('edit', 1, true), call('read', 1)]
    expect(await Promise.allSettled(calls)).toEqual([
      { status: 'fulfilled', value: 'bash' },
      { status: 'rejected', reason: new Error('edit') },
      { status: 'fulfilled', value: 'read' },
    ])
    expect(order).toEqual(['bash starts', 'bash ends', 'edit starts', 'edit ends', 'read starts', 'read ends'])
  })

  it('quotes a directory for the shell and reads the exit code of a result', () => {
    expect(quotePosix("it's here")).toBe(`'it'\\''s here'`)
    expect(exitCodeOf(undefined)).toBeNull()
    expect(exitCodeOf({ status: 'cached', lastLog: [] })).toBe(0)
    expect(exitCodeOf({ status: 'failed', exitCode: 2, lastLog: [] })).toBe(2)
    expect(exitCodeOf({ status: 'cancelled', lastLog: [] })).toBeNull()
  })
})

const VIEW = { id: 'sbx_1', repo: 'r', ref: 'main', commit: 'c', bytes: 0, busy: false, run: null }

// a server of the test's own, for answers the hammerkit server never gives
async function withHttp(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (url: string) => Promise<void>
): Promise<void> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

// a port nothing listens on, for a server that is away
async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const port = (probe.address() as AddressInfo).port
  await new Promise((resolve) => probe.close(resolve))
  return port
}

// a server that is away for `awayMs`, as during a restart, then answers with `handler`
async function withRestart(
  awayMs: number,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (url: string) => Promise<void>
): Promise<void> {
  const port = await freePort()
  const server = createServer(handler)
  const started = new Promise<void>((resolve) =>
    setTimeout(() => server.listen(port, '127.0.0.1', () => resolve()), awayMs)
  )
  try {
    await fn(`http://127.0.0.1:${port}`)
  } finally {
    await started
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

// a proxy to the server at `url`: the first request `lost` picks is answered by the server, which
// takes it, and `onLost` runs before the connection breaks, so the client never hears the answer.
// fn gets the proxy's address and every request it was sent, as `METHOD path`.
async function withLostAnswer(
  url: string,
  lost: (req: IncomingMessage) => boolean,
  onLost: () => Promise<void>,
  fn: (proxy: string, sent: string[]) => Promise<void>
): Promise<void> {
  const sent: string[] = []
  let dropped = false
  await withHttp(
    (req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', async () => {
        try {
          sent.push(`${req.method} ${req.url}`)
          const body = Buffer.concat(chunks)
          const contentType = req.headers['content-type'] ?? 'application/json'
          const answer = await fetch(`${url}${req.url}`, {
            method: req.method,
            headers: { authorization: req.headers.authorization ?? '', 'content-type': contentType },
            body: body.length > 0 ? body : undefined,
          })
          if (!dropped && lost(req)) {
            dropped = true
            await onLost()
            res.socket?.destroy()
            return
          }
          res
            .writeHead(answer.status, { 'content-type': 'application/json' })
            .end(Buffer.from(await answer.arrayBuffer()))
        } catch (e) {
          // a proxy that fails answers 500, so the request fails the test instead of hanging it
          res.writeHead(500).end(String(e))
        }
      })
    },
    (proxy) => fn(proxy, sent)
  )
}

// a branch of the repository of a test server, one commit from its main that changes input.txt
function branchFrom(repository: string, branch: string, content: string): void {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args])
  git('checkout', '--quiet', '-b', branch)
  writeFileSync(join(repository, 'input.txt'), content)
  git('commit', '--quiet', '-am', branch)
  git('checkout', '--quiet', 'main')
}

const QUICK = { windowMs: 5_000, firstDelayMs: 20, maxDelayMs: 100 }

describe('reconnecting to a server that restarts', () => {
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body))
  // the 503 of a hammerkit server that shuts down and took nothing of the request
  const shuttingDown = (res: ServerResponse) =>
    json(res, 503, { error: 'the server is shutting down' }, { [RETRY_HEADER]: 'safe' })
  const quick = (url: string, more: Partial<ServerConnection> = {}): ServerConnection => ({
    url,
    token: async () => 'tok',
    reconnect: QUICK,
    ...more,
  })
  afterEach(() => vi.useRealTimers())

  it('asks again while the server is away, and says once that it reconnects and once that it is back', async () => {
    const said: string[] = []
    await withRestart(
      300,
      (req, res) => json(res, 200, VIEW),
      async (url) => {
        expect(await SandboxClient.get(quick(url, { say: (line) => said.push(line) }), 'sbx_1')).toEqual(VIEW)
        expect(said).toEqual([
          expect.stringMatching(new RegExp(`^unable to reach ${url}: .*ECONNREFUSED.*, reconnecting for up to 5s$`)),
          `${url} is back`,
        ])
      }
    )
  })

  it('asks again on a broken connection or a proxy that has no server behind it, for a read', async () => {
    const answers: ((res: ServerResponse) => void)[] = [
      (res) => res.socket?.destroy(),
      (res) => res.writeHead(502).end(),
      (res) => res.writeHead(504).end(),
      (res) => json(res, 200, VIEW),
    ]
    let asked = 0
    const said: string[] = []
    await withHttp(
      (req, res) => answers[asked++](res),
      async (url) => {
        expect(await SandboxClient.get(quick(url, { say: (line) => said.push(line) }), 'sbx_1')).toEqual(VIEW)
        expect(asked).toBe(4)
        expect(said).toEqual([expect.stringContaining('reconnecting'), `${url} is back`])
      }
    )
  })

  it('submits a run again that the server refused while it shut down, once it takes it', async () => {
    let submits = 0
    const said: string[] = []
    await withHttp(
      (req, res) => (++submits <= 2 ? shuttingDown(res) : json(res, 201, { id: 'run_1' })),
      async (url) => {
        expect(await submitRun(quick(url, { say: (line) => said.push(line) }), { tasks: ['test'] })).toEqual({
          id: 'run_1',
        })
        expect(submits).toBe(3)
        expect(said).toEqual([`${url} answered 503, reconnecting for up to 5s`, `${url} is back`])
      }
    )
  })

  it('never submits a run again that a proxy answered, the server behind it may have taken it', async () => {
    for (const status of [502, 503, 504]) {
      let submits = 0
      await withHttp(
        (req, res) => {
          submits++
          res.writeHead(status).end()
        },
        async (url) => {
          await expect(submitRun(quick(url), { tasks: ['test'] })).rejects.toMatchObject({ status })
          expect(submits).toBe(1)
        }
      )
    }
  })

  it('never sends a call again that changes the sandbox when its connection broke after it was sent', async () => {
    const asked: string[] = []
    await withHttp(
      (req, res) => {
        asked.push(`${req.method} ${req.url}`)
        req.resume()
        res.socket?.destroy()
      },
      async (url) => {
        const connection = quick(url)
        const client = new SandboxClient(connection, VIEW, { hash: 'h', shell: '' })
        const edit = [{ op: 'replace' as const, path: 'a.ts', old_string: '1', new_string: '2' }]
        await expect(submitRun(connection, { tasks: ['test'] })).rejects.toThrow(`unable to reach ${url}`)
        await expect(SandboxClient.create(connection, 'r', 'main')).rejects.toThrow(`unable to reach ${url}`)
        await expect(client.push('work', 'message')).rejects.toThrow(`unable to reach ${url}`)
        await expect(client.edit(edit)).rejects.toThrow(`unable to reach ${url}`)
        expect(asked).toEqual([
          'POST /v1/runs',
          'POST /v1/sandboxes',
          'POST /v1/sandboxes/sbx_1/push',
          'POST /v1/sandboxes/sbx_1/edits',
        ])
      }
    )
  })

  it('sends a dry run of an edit again, which changes nothing', async () => {
    let asked = 0
    await withHttp(
      (req, res) => {
        req.resume()
        return ++asked === 1 ? res.socket?.destroy() : json(res, 200, { files: [] })
      },
      async (url) => {
        const client = new SandboxClient(quick(url), VIEW, { hash: 'h', shell: '' })
        expect(await client.edit([{ op: 'delete', path: 'a.ts' }], true)).toEqual([])
        expect(asked).toBe(2)
      }
    )
  })

  it('submits again only when every address of the server refused the connection', async () => {
    // how node's fetch reports a name with two addresses, one refused and one reset
    const failed = (...codes: string[]) =>
      Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error(''), {
          name: 'AggregateError',
          code: codes[0],
          errors: codes.map((code) => Object.assign(new Error(code), { code })),
        }),
      })
    const tries = async (repeat: 'always' | 'unsent', error: unknown) => {
      let sent = 0
      const reconnecting = new Reconnecting({
        url: 'http://server',
        timing: QUICK,
        fail: (message) => new Error(message),
      })
      const answered = reconnecting.send(async () => {
        return ++sent === 1 ? { error, message: 'unable to reach http://server' } : { response: new Response('{}') }
      }, repeat)
      await answered.catch(() => undefined)
      return sent
    }
    expect(await tries('unsent', failed('ECONNREFUSED', 'ECONNRESET'))).toBe(1)
    expect(await tries('unsent', failed('ECONNREFUSED', 'ECONNREFUSED'))).toBe(2)
    expect(await tries('always', failed('ECONNREFUSED', 'ECONNRESET'))).toBe(2)
    expect(await tries('always', failed('ENOTFOUND'))).toBe(1)
  })

  it('gives up on a server that does not come back within the window, and says which', async () => {
    const url = `http://127.0.0.1:${await freePort()}`
    const started = Date.now()
    await expect(SandboxClient.get(quick(url, { reconnect: { ...QUICK, windowMs: 300 } }), 'sbx_1')).rejects.toThrow(
      new RegExp(`^${url} did not come back within 300ms: unable to reach ${url}: .*ECONNREFUSED`)
    )
    expect(Date.now() - started).toBeGreaterThanOrEqual(300)
  })

  it('waits no longer than the window, however long a try may take', async () => {
    // the clock of the window moves on only as the server says, so the window ends at the same try
    // on any runner
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
    let asked = 0
    let cut = false
    const started = performance.now()
    await withHttp(
      (req, res) => {
        if (++asked === 1) {
          // away, 400 ms into the window
          vi.setSystemTime(400)
          res.writeHead(503).end()
          return
        }
        // then an answer that never comes, as a download that hangs: the window ends with it, and
        // the client gives up on the try, which closes its connection
        vi.setSystemTime(1_000)
        res.on('close', () => (cut = true))
      },
      async (url) => {
        const connection = quick(url, { reconnect: { ...QUICK, windowMs: 1_000 } })
        await expect(downloadRunArtifact(connection, 'run_1', 0, join(tmpdir(), 'never.tgz'))).rejects.toThrow(
          `${url} did not come back within 1s`
        )
        await vi.waitFor(() => expect(cut).toBe(true))
        expect(asked).toBe(2)
      }
    )
    // a hung try is cut at the window, not after the time a try may take: a generous bound in real time
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('asks for a new token within the window of the call, not on top of it', async () => {
    // the clock of the window moves on as the server says: each try takes the time given here
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(0)
    const takes = [400, 400, 100, 200]
    let asked = 0
    let renewed = 0
    let renewedAt = 0
    await withHttp(
      (req, res) => {
        vi.setSystemTime(Date.now() + (takes[asked++] ?? 1_000))
        // away for two tries, then refuses the token of the third, then away until the window is out
        if (asked === 3) {
          json(res, 401, {})
          return
        }
        res.writeHead(503).end()
      },
      async (url) => {
        const connection = quick(url, {
          reconnect: { ...QUICK, windowMs: 1_000 },
          renew: async () => {
            renewedAt = Date.now()
            renewed++
          },
        })
        await expect(SandboxClient.get(connection, 'sbx_1')).rejects.toThrow(`${url} did not come back within 1s`)
        expect(renewed).toBe(1)
        expect(renewedAt).toBeLessThan(1_000)
        // the try after the new token shares the window: the call ends on the fourth try, not a window later
        expect(asked).toBe(4)
      }
    )
  })

  it('stops waiting for the server, and a try on the way, when the command is stopped', async () => {
    const abort = new AbortController()
    const away = quick(`http://127.0.0.1:${await freePort()}`, {
      reconnect: { ...QUICK, windowMs: 60_000 },
      signal: abort.signal,
    })
    setTimeout(() => abort.abort(), 100)
    await expect(getRun(away, 'run_1')).rejects.toThrow('ECONNREFUSED')
    await withHttp(
      () => undefined,
      async (url) => {
        const stopped = new AbortController()
        setTimeout(() => stopped.abort(), 100)
        const started = Date.now()
        await expect(getRun(quick(url, { signal: stopped.signal }), 'run_1')).rejects.toThrow(
          `stopped while asking ${url}`
        )
        // the stop at 100 ms ends the call; the bound only shows it did not wait for the whole window, loose enough for a slow runner
        expect(Date.now() - started).toBeLessThan(QUICK.windowMs)
      }
    )
  })

  it('follows a run on from the line it got to before the server went away', async () => {
    const log = ['one', 'two', 'three', 'four', 'five'].map((text, i) => ({
      line: i + 1,
      task: 't',
      stream: 'stdout',
      text,
    }))
    // before the restart the run printed three lines; then it is away, refused while it shuts
    // down and gone while it starts; after it, the run printed all and succeeded
    let phase: 'before' | 'away' | 'after' = 'before'
    let awayFor = 0
    const froms: string[] = []
    await withHttp(
      (req, res) => {
        const route = req.url?.startsWith('/v1/runs/run_1/logs') ? 'logs' : 'run'
        if (phase === 'away') {
          if (++awayFor === 4) {
            phase = 'after'
          }
          if (awayFor % 2) {
            res.writeHead(503).end()
          } else {
            res.socket?.destroy()
          }
          return
        }
        if (route === 'logs') {
          const from = Number(new URL(req.url ?? '', 'http://x').searchParams.get('from'))
          froms.push(String(from))
          json(res, 200, { lines: log.slice(from - 1, phase === 'after' ? 5 : 3), truncated: false })
          return
        }
        const state = phase === 'after' ? 'succeeded' : 'running'
        // the next read of the log finds the server away
        phase = phase === 'before' ? 'away' : phase
        json(res, 200, { id: 'run_1', state, tasks: ['t'], results: {} })
      },
      async (url) => {
        const printed: string[] = []
        const said: string[] = []
        const run = { id: 'run_1', state: 'running', tasks: ['t'], results: {} }
        const followed = await followRun(quick(url, { say: (line) => said.push(line) }), run as never, {
          onLine: (line) => printed.push(line.text),
        })
        expect(followed.run.state).toBe('succeeded')
        expect(printed).toEqual(['one', 'two', 'three', 'four', 'five'])
        expect(froms).toEqual(['1', '4', '6'])
        expect(said).toHaveLength(2)
      }
    )
  })

  it('reads on from where the log went on when a server that was killed lost the lines it had sent', async () => {
    const line = (text: string, i: number) => ({ line: i + 1, task: 't', stream: 'stdout', text })
    const before = ['one', 'two', 'three', 'four', 'five'].map(line)
    // the server wrote three lines down before it was killed, the run went on from the fourth
    const after = ['one', 'two', 'three', 'resumed', 'six', 'seven'].map(line)
    let killed = false
    const froms: number[] = []
    await withHttp(
      (req, res) => {
        if (req.url?.startsWith('/v1/runs/run_1/logs')) {
          const from = Number(new URL(req.url ?? '', 'http://x').searchParams.get('from'))
          froms.push(from)
          const log = killed ? after : before
          json(res, 200, { lines: log.slice(from - 1), truncated: false, ...(killed ? { lost: 4 } : {}) })
          return
        }
        const state = killed ? 'succeeded' : 'running'
        killed = true
        json(res, 200, { id: 'run_1', state, tasks: ['t'], results: {} })
      },
      async (url) => {
        const printed: string[] = []
        const run = { id: 'run_1', state: 'running', tasks: ['t'], results: {} }
        const followed = await followRun(quick(url), run as never, { onLine: (l) => printed.push(l.text) })
        expect(followed.run.state).toBe('succeeded')
        expect(printed).toEqual([
          'one',
          'two',
          'three',
          'four',
          'five',
          '… the server restarted and lost the last lines it had sent, the log goes on from line 4',
          'resumed',
          'six',
          'seven',
        ])
        // and once more from the end, after the run ended
        expect(froms).toEqual([1, 6, 4, 7])
      }
    )
  })

  it('does not read again from where a killed server lost the log when it started past it, as a moved run does', async () => {
    const log = ['one', 'two', 'three', 'resumed', 'six', 'seven'].map((text, i) => ({
      line: i + 1,
      task: 't',
      stream: 'stdout',
      text,
    }))
    const froms: number[] = []
    let asked = 0
    await withHttp(
      (req, res) => {
        if (req.url?.startsWith('/v1/runs/run_1/logs')) {
          const from = Number(new URL(req.url ?? '', 'http://x').searchParams.get('from'))
          froms.push(from)
          json(res, 200, { lines: log.slice(from - 1), truncated: false, lost: 4 })
          return
        }
        json(res, 200, {
          id: 'run_1',
          state: ++asked > 1 ? 'up' : 'running',
          tasks: [],
          results: {},
          source: { type: 'ref', repo: 'r', ref: 'main', commit: 'c' },
        })
      },
      async (url) => {
        const printed: string[] = []
        // the run moved after the restart: the follow starts at the move, past where the log went on
        const source = { type: 'ref', repo: 'r', ref: 'main', commit: 'c' }
        const run = { id: 'run_1', state: 'running', tasks: [], results: {}, source, moved: { logFrom: 6 } }
        await followRun(quick(url), run as never, { onLine: (l) => printed.push(l.text), untilUp: true })
        expect(printed).toEqual(['seven'])
        expect(froms.every((from) => from >= 6)).toBe(true)
      }
    )
  })

  it('stops waiting for a server that is away when the follow is stopped', async () => {
    const url = `http://127.0.0.1:${await freePort()}`
    const abort = new AbortController()
    const run = { id: 'run_1', state: 'running', tasks: ['t'], results: {} }
    const followed = followRun(quick(url, { reconnect: { ...QUICK, windowMs: 60_000 } }), run as never, {
      signal: abort.signal,
      detach: true,
    })
    setTimeout(() => abort.abort(), 100)
    expect((await followed).run).toBe(run)
  })

  it('never asks again on a request the server refuses', async () => {
    for (const status of [400, 404, 409, 500]) {
      let asked = 0
      await withHttp(
        (req, res) => {
          asked++
          json(res, status, { error: 'no' })
        },
        async (url) => {
          await expect(SandboxClient.get(quick(url), 'sbx_1')).rejects.toMatchObject({ status })
          await expect(submitRun(quick(url), {})).rejects.toMatchObject({ status })
          expect(asked).toBe(2)
        }
      )
    }
  })

  it('says the address of the server without the user and password it holds', () => {
    expect(showUrl('https://me:secret@build.corp/')).toBe('https://build.corp/')
    expect(showUrl('https://me:secret@build.corp')).toBe('https://build.corp')
    expect(showUrl('https://build.corp')).toBe('https://build.corp')
  })
})

describe('following a run', () => {
  it('waits for the server to take the cancel before it gives up on a run', async () => {
    const run = { id: 'run_1', state: 'awaiting-approval', tasks: ['deploy'], results: {} }
    let cancelled = false
    await withHttp(
      (req, res) => {
        const answer = (body: unknown, ms = 0) =>
          setTimeout(() => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(body))
          }, ms)
        if (req.method === 'POST' && req.url === '/v1/runs/run_1/cancel') {
          // a slow answer, as through a load balancer or a token command that runs again
          setTimeout(() => (cancelled = true), 300)
          answer(run, 300)
        } else if (req.url?.startsWith('/v1/runs/run_1/logs')) {
          answer({ lines: [], truncated: false })
        } else {
          answer(run, 20)
        }
      },
      async (url) => {
        const abort = new AbortController()
        const followed = followRun({ url, token: async () => 'tok' }, run as never, { signal: abort.signal })
        await new Promise((resolve) => setTimeout(resolve, 50))
        abort.abort()
        await expect(followed).rejects.toThrow('the run was cancelled')
        expect(cancelled).toBe(true)
      }
    )
  })

  it('only stops following a run it was told to detach from, and never cancels it', async () => {
    const run = { id: 'run_1', state: 'up', tasks: [], results: {} }
    const asked: string[] = []
    await withHttp(
      (req, res) => {
        asked.push(`${req.method} ${req.url?.split('?')[0]}`)
        const body = req.url?.startsWith('/v1/runs/run_1/logs')
          ? { lines: [{ line: 1, task: 'web', stream: 'stdout', text: 'listening' }], truncated: false }
          : run
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(body))
        }, 20)
      },
      async (url) => {
        const abort = new AbortController()
        const lines: string[] = []
        const followed = followRun({ url, token: async () => 'tok' }, run as never, {
          signal: abort.signal,
          detach: true,
          onLine: (line) => lines.push(line.text),
        })
        await new Promise((resolve) => setTimeout(resolve, 100))
        abort.abort()
        const { run: last } = await followed
        expect(last).toMatchObject({ id: 'run_1', state: 'up' })
        expect(lines).toContain('listening')
        // give a cancel sent on the abort the time to arrive
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(asked.filter((call) => call.startsWith('POST'))).toEqual([])
      }
    )
  })
})

describe('reading a page of an endpoint', () => {
  it('reads no more of a page than it shows, however much the app sends', async () => {
    let sent = 0
    let closed = false
    await withHttp(
      (req, res) => {
        if (req.url?.startsWith('/v1/runs/run_1')) {
          const host = `http://${req.headers.host}`
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'run_1',
              state: 'up',
              up: { endpoints: [{ service: 'web', port: 80, url: `${host}/` }] },
            })
          )
          return
        }
        // an app that never stops answering
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.on('close', () => (closed = true))
        const chunk = 'x'.repeat(16 * 1024)
        const write = () => {
          while (!closed && sent < 64 * 1024 * 1024 && res.write(chunk)) {
            sent += chunk.length
          }
          if (!closed && sent < 64 * 1024 * 1024) {
            res.once('drain', write)
          }
        }
        write()
      },
      async (url) => {
        const client = new SandboxClient({ url, token: async () => 'tok' }, VIEW as never, { hash: 'h', shell: '' })
        const page = await client.fetchEndpoint('run_1', '/big', undefined, undefined, 100_000)
        expect(page.status).toBe(200)
        expect(page.truncated).toBe(true)
        expect(page.body).toBe('x'.repeat(100_000))
        await vi.waitFor(() => expect(closed).toBe(true), { timeout: 5000 })
        expect(sent).toBeLessThan(16 * 1024 * 1024)
      }
    )
  })

  it('reads a page up to the limit in full and cuts no character in half', async () => {
    const answer = (body: Buffer) => new Response(body)
    expect(await readTextUpTo(answer(Buffer.from('hello')), 5)).toEqual({ text: 'hello', truncated: false })
    expect(await readTextUpTo(answer(Buffer.from('hello!')), 5)).toEqual({ text: 'hello', truncated: true })
    // ä is two bytes: the cut at byte 2 falls inside the second one
    expect(await readTextUpTo(answer(Buffer.from('aä')), 2)).toEqual({ text: 'a', truncated: true })
    expect(await readTextUpTo(new Response(null), 5)).toEqual({ text: '', truncated: false })
  })
})

describe('following a service run that moved', () => {
  const c = 'c'.repeat(40)
  const d = 'd'.repeat(40)
  const base = { id: 'run_1', tasks: [], results: {}, moved: { logFrom: 5 } }

  // a server whose run is each of `runs` in turn, the last one from then on
  async function follow(submitted: object, runs: object[]) {
    let polls = 0
    const froms: string[] = []
    let result: unknown
    await withHttp(
      (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        if (req.url?.startsWith('/v1/runs/run_1/logs')) {
          froms.push(new URL(req.url, 'http://x').searchParams.get('from') ?? '')
          res.end(JSON.stringify({ lines: [], truncated: false }))
        } else {
          res.end(JSON.stringify(runs[Math.min(polls++, runs.length - 1)]))
        }
      },
      async (url) => {
        result = await followRun({ url, token: async () => 'tok' }, submitted as never, { untilUp: true })
      }
    )
    return { result: result as { run: { state: string } }, polls, froms }
  }

  it('ends at once for a run that sleeps, which only changed its commit', async () => {
    const asleep = { ...base, state: 'asleep', source: { type: 'ref', commit: d }, moves: [{ commit: d }] }
    const { result, polls, froms } = await follow(asleep, [asleep])
    expect(result.run.state).toBe('asleep')
    expect(polls).toBe(0)
    expect(froms).toEqual(['5'])
  })

  it('follows a run that is up until it is at the commit, or did not get there', async () => {
    const moving = { ...base, state: 'up', source: { type: 'ref', commit: c }, moving: { commit: d } }
    const there = { ...moving, moving: undefined, source: { type: 'ref', commit: d }, moves: [{ commit: d }] }
    expect((await follow(moving, [moving, moving, there])).polls).toBe(3)
    const back = { ...moving, moving: undefined, moves: [{ commit: d, error: 'build failed' }] }
    expect((await follow(moving, [moving, back])).result.run).toMatchObject({ moves: [{ error: 'build failed' }] })
    // a move that starts the services again goes through the states of a start
    const restarting = { ...moving, state: 'running' }
    expect((await follow(moving, [restarting, { ...there, state: 'running' }, there])).polls).toBe(3)
  })

  it('stops following once a later move takes its place', async () => {
    const moving = { ...base, state: 'up', source: { type: 'ref', commit: c }, moving: { commit: d } }
    const later = { ...moving, moving: { commit: 'e'.repeat(40) } }
    expect((await follow(moving, [later])).polls).toBe(1)
  })
})

describe('tokens', () => {
  const secret = 'SECRET-refresh-token'

  it('never sends or repeats a token that is more than one word', async () => {
    for (const token of [`${secret}\nmore`, `Bearer ${secret}`, `${secret}\0x`]) {
      const failure = SandboxClient.get({ url: 'http://127.0.0.1:1', token: async () => token }, 'sbx_1')
      await expect(failure).rejects.toThrow('the token is not a single line of visible characters')
      await expect(failure).rejects.not.toThrow(secret)
    }
  })

  it('asks for a new token once when the server stops taking one, never twice', async () => {
    const seen: (string | undefined)[] = []
    await withHttp(
      (req, res) => {
        seen.push(req.headers.authorization)
        const ok = req.headers.authorization === 'Bearer tok-2'
        res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
        res.end(JSON.stringify(ok ? VIEW : { error: 'expired' }))
      },
      async (url) => {
        let renewed = 0
        const connection: ServerConnection = {
          url,
          token: async () => `tok-${renewed + 1}`,
          renew: async () => {
            renewed++
          },
        }
        expect(await SandboxClient.get(connection, 'sbx_1')).toEqual(VIEW)
        expect(seen).toEqual(['Bearer tok-1', 'Bearer tok-2'])
        expect(renewed).toBe(1)

        // a server that takes no token at all: one renew, then the answer
        seen.length = 0
        const refused = SandboxClient.get({ url, token: async () => 'tok-1', renew: async () => undefined }, 'sbx_1')
        await expect(refused).rejects.toMatchObject({ status: 401 })
        expect(seen).toEqual(['Bearer tok-1', 'Bearer tok-1'])
      }
    )
  })

  it('never follows a redirect, so the token and files stay with the server', async () => {
    const elsewhere: (string | undefined)[] = []
    await withHttp(
      (req, res) => {
        elsewhere.push(req.headers.authorization)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(VIEW))
      },
      async (other) =>
        withHttp(
          (req, res) => {
            res.writeHead(307, { location: `${other.replace('127.0.0.1', 'localhost')}${req.url}` })
            res.end()
          },
          async (url) => {
            await expect(SandboxClient.get({ url, token: async () => 'tok-1' }, 'sbx_1')).rejects.toThrow(
              /unable to reach/
            )
            expect(elsewhere).toEqual([])
          }
        )
    )
  })

  it('says why the server could not be reached', async () => {
    const closed = createServer()
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`
    await new Promise((resolve) => closed.close(resolve))
    const connection = { url, token: async () => 'tok-1', reconnect: { ...QUICK, windowMs: 100 } }
    await expect(SandboxClient.get(connection, 'sbx_1')).rejects.toThrow(
      `unable to reach ${url}: fetch failed: connect ECONNREFUSED`
    )

    // how node's fetch reports a self-signed certificate
    const untrusted = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
    })
    expect(fetchFailure(untrusted)).toBe(
      'fetch failed: self-signed certificate (DEPTH_ZERO_SELF_SIGNED_CERT), this machine does not trust the ' +
        'certificate of the server: name its CA in NODE_EXTRA_CA_CERTS'
    )
    expect(fetchFailure(new Error('redirect'))).toBe('redirect')
  })

  it('refuses the output of a token command that prints more than the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hammerkit-token-'))
    try {
      const command = (output: string) => {
        const script = join(dir, 'token.js')
        writeFileSync(script, `process.stdout.write(${JSON.stringify(output)})`)
        return `node "${script}"`
      }
      const environment = getHarnessEnvironment()
      const server = { url: 'http://127.0.0.1:1', issuer: 'https://idp.example.com' }
      environment.processEnvs = {
        ...environment.processEnvs,
        HAMMERKIT_TOKEN_COMMAND: command(`{\n  "refresh_token": "${secret}"\n}\n`),
      }
      const failure = getTokenSource(environment, 'corp', server).token()
      await expect(failure).rejects.toThrow('HAMMERKIT_TOKEN_COMMAND printed more than a token')
      await expect(failure).rejects.not.toThrow(secret)

      environment.processEnvs = { ...environment.processEnvs, HAMMERKIT_TOKEN_COMMAND: command('abc.def\n') }
      expect(await getTokenSource(environment, 'corp', server).token()).toBe('abc.def')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs the token command of a server again when the token is renewed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hammerkit-token-'))
    try {
      // prints tok-1, tok-2, ... one more on every run
      const script = join(dir, 'token.js')
      const counter = join(dir, 'count')
      writeFileSync(
        script,
        `const fs = require('fs'); const n = (fs.existsSync(${JSON.stringify(counter)}) ? ` +
          `Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) : 0) + 1; ` +
          `fs.writeFileSync(${JSON.stringify(counter)}, String(n)); process.stdout.write('tok-' + n)`
      )
      const environment = getHarnessEnvironment()
      const env = { ...environment.processEnvs }
      delete env.HAMMERKIT_TOKEN_COMMAND
      delete env.HAMMERKIT_TOKEN
      environment.processEnvs = env
      const source = getTokenSource(environment, 'corp', {
        url: 'http://127.0.0.1:1',
        issuer: 'https://idp.example.com',
        tokenCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`,
      })
      expect(await source.token()).toBe('tok-1')
      expect(await source.token()).toBe('tok-1')
      await source.renew?.()
      expect(await source.token()).toBe('tok-2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('sandbox client', () => {
  it('reads, writes, searches and edits the files of a sandbox', async () => {
    await withSandboxServer('harness-client-files', async ({ client }) => {
      expect(await client.stat('input.txt')).toMatchObject({ type: 'file', size: 10 })
      expect(await client.stat('missing.txt')).toBeUndefined()
      expect((await client.readRaw('input.txt')).toString()).toBe('from-main\n')
      await expect(client.readRaw('src')).rejects.toThrow(/src is a directory/)

      expect(await client.writeRaw('docs/new file.md', '# New\n')).toMatchObject({
        path: 'docs/new file.md',
        change: 'added',
      })
      expect((await client.read('docs/new file.md')).content).toBe('     1\t# New')
      const tree = await client.tree({ glob: '**/*.md' })
      expect(tree.entries.map((entry) => entry.path)).toEqual(['docs/new file.md'])

      await client.edit([{ op: 'replace', path: 'src/app.ts', old_string: '41', new_string: '42' }])
      const search = await client.search({ pattern: 'answer = \\d+', output_mode: 'content' })
      expect(search.matches).toEqual([{ path: 'src/app.ts', line: 2, text: 'export const answer = 42' }])
      await expect(
        client.edit([{ op: 'replace', path: 'src/app.ts', old_string: 'nothing', new_string: 'x' }])
      ).rejects.toMatchObject({ status: 422, message: expect.stringMatching(/old_string is not in src\/app\.ts/) })

      const changes = await client.changes()
      expect(changes.files.map((file) => `${file.status} ${file.path}`)).toEqual([
        'added docs/new file.md',
        'modified src/app.ts',
      ])
      expect(await client.diff('diff')).toContain('+export const answer = 42')
      await expect(client.read('../outside')).rejects.toThrow(/outside of the sandbox/)
    })
  })

  it('keeps an edit made after a fetch whose answer was lost, when the agent sends the fetch again', async () => {
    await withSandboxServer('harness-client-fetch-replay', async ({ url, connection, client, repository }) => {
      branchFrom(repository, 'agent/next', 'from-next\n')
      await withLostAnswer(
        url,
        (req) => req.url?.endsWith('/fetch') === true,
        () => client.edit([{ op: 'write', path: 'notes.txt', content: 'mine\n' }]).then(() => undefined),
        async (proxy, sent) => {
          // the lost answer is an error, and the fetch is not sent again on its own
          await expect(SandboxClient.fetch({ ...connection, url: proxy }, client.id, 'agent/next')).rejects.toThrow(
            /unable to reach/
          )
          expect(sent.filter((line) => line.endsWith('/fetch'))).toHaveLength(1)
          // the agent's own retry is refused over its edit, and the edit stays
          await expect(
            SandboxClient.fetch({ ...connection, url: proxy }, client.id, 'agent/next')
          ).rejects.toMatchObject({
            status: 409,
          })
          expect((await client.read('notes.txt')).content).toBe('     1\tmine')
        }
      )
    })
  })

  it('stops at a lost answer to the fetch of a reused sandbox, and creates no other sandbox', async () => {
    await withSandboxServer('harness-client-reuse-fetch', async ({ url, connection, client, repository }) => {
      branchFrom(repository, 'agent/next', 'from-next\n')
      // the sandbox is at the branch, so a start with the same repository and ref reuses it
      await SandboxClient.fetch(connection, client.id, 'agent/next')
      await withLostAnswer(
        url,
        (req) => req.url?.endsWith('/fetch') === true,
        async () => undefined,
        async (proxy, sent) => {
          await expect(reuseSandbox({ ...connection, url: proxy }, SANDBOX_REPO, 'agent/next')).rejects.toThrow(
            /unable to reach/
          )
          expect(sent.filter((line) => line.endsWith('/fetch'))).toHaveLength(1)
          expect((await SandboxClient.list(connection)).map((sandbox) => sandbox.id)).toEqual([client.id])
        }
      )
    })
  })

  it('does not write a file again over an edit made after a write whose answer was lost', async () => {
    await withSandboxServer('harness-client-write-replay', async ({ url, connection, client }) => {
      await withLostAnswer(
        url,
        (req) => req.method === 'PUT',
        // the write went through: the agent edits what it wrote
        () =>
          client
            .edit([{ op: 'replace', path: 'input.txt', old_string: 'first', new_string: 'agent' }])
            .then(() => undefined),
        async (proxy) => {
          const sandbox = new SandboxClient({ ...connection, url: proxy }, client.sandbox, client.build)
          // the lost answer is an error: the write is not sent again over the agent's edit
          await expect(sandbox.writeRaw('input.txt', 'first\n')).rejects.toThrow(/unable to reach/)
          expect((await client.readRaw('input.txt')).toString()).toBe('agent\n')
        }
      )
    })
  })

  it('refuses a write over a file that changed since the agent read it, and writes after a fresh read', async () => {
    await withSandboxServer('harness-client-if-match', async ({ connection, client }) => {
      // another writer: it reads nothing, so its own writes are not checked
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.readRaw('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      await expect(client.writeRaw('input.txt', 'mine\n')).rejects.toMatchObject({
        status: 412,
        message: expect.stringMatching(/input\.txt changed since you read it.*read it again/),
      })
      expect((await client.readRaw('input.txt')).toString()).toBe('theirs\n')
      await client.writeRaw('input.txt', 'mine\n')
      expect((await client.readRaw('input.txt')).toString()).toBe('mine\n')
    })
  })

  it('refuses an edit over a file that changed since the agent read it, and edits after a fresh read', async () => {
    await withSandboxServer('harness-client-if-match-edit', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const replace = { op: 'replace' as const, path: 'src/app.ts', old_string: '41', new_string: '42' }
      await client.read('src/app.ts')
      await other.writeRaw('src/app.ts', 'export const answer = 41\n// moved\n')
      await expect(client.edit([replace])).rejects.toMatchObject({
        status: 412,
        message: expect.stringMatching(/src\/app\.ts changed since you read it.*read it again/),
      })
      await client.read('src/app.ts')
      await expect(client.edit([replace])).resolves.toHaveLength(1)
      expect((await client.readRaw('src/app.ts')).toString()).toBe('export const answer = 42\n// moved\n')
    })
  })

  it('writes a file the agent never read, creates a new file, and writes again after its own write', async () => {
    await withSandboxServer('harness-client-if-match-unread', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await other.writeRaw('input.txt', 'theirs\n')
      expect(await client.writeRaw('input.txt', 'mine\n')).toMatchObject({ change: 'modified' })
      expect(await client.writeRaw('docs/fresh.md', '# New\n')).toMatchObject({ change: 'added' })
      await client.writeRaw('docs/fresh.md', '# Newer\n')
      expect((await client.readRaw('docs/fresh.md')).toString()).toBe('# Newer\n')
    })
  })

  it('keeps the hash of a file over a dry run of an edit of it', async () => {
    await withSandboxServer('harness-client-if-match-dry', async ({ client }) => {
      await client.read('src/app.ts')
      const replace = { op: 'replace' as const, path: 'src/app.ts', old_string: '41', new_string: '42' }
      expect(await client.edit([replace], true)).toHaveLength(1)
      // the file is still what the agent read: the dry run did not record what it would make
      await expect(client.edit([replace])).resolves.toHaveLength(1)
    })
  })

  it('forgets the source of a move and remembers its destination, and a delete forgets the file', async () => {
    await withSandboxServer('harness-client-if-match-move', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('input.txt')
      await client.edit([{ op: 'move', path: 'input.txt', to: 'moved.txt' }])
      await other.writeRaw('input.txt', 'theirs\n')
      // the source is not the agent's any more: a write over it is not checked
      await expect(client.writeRaw('input.txt', 'mine\n')).resolves.toMatchObject({ change: 'modified' })
      await other.writeRaw('moved.txt', 'theirs too\n')
      await expect(client.writeRaw('moved.txt', 'mine\n')).rejects.toMatchObject({ status: 412 })

      await client.read('moved.txt')
      await client.edit([{ op: 'delete', path: 'moved.txt' }])
      // a writer that has written moved.txt itself is guarded on it, so a new one writes it again
      await new SandboxClient(connection, client.sandbox, client.build).writeRaw('moved.txt', 'again\n')
      await expect(client.writeRaw('moved.txt', 'mine\n')).resolves.toMatchObject({ change: 'modified' })
    })
  })

  it('does not refuse a batch of two ops on one file, nor an op after a patch of its file', async () => {
    await withSandboxServer('harness-client-if-match-batch', async ({ client }) => {
      await client.read('input.txt')
      await client.edit([
        { op: 'replace', path: 'input.txt', old_string: 'from-main', new_string: 'first' },
        { op: 'replace', path: 'input.txt', old_string: 'first', new_string: 'second' },
      ])
      expect((await client.readRaw('input.txt')).toString()).toBe('second\n')

      await client.read('input.txt')
      await client.edit([
        { op: 'patch', patch: '*** Begin Patch\n*** Update File: input.txt\n@@\n-second\n+patched\n*** End Patch\n' },
        { op: 'replace', path: 'input.txt', old_string: 'patched', new_string: 'done' },
      ])
      expect((await client.readRaw('input.txt')).toString()).toBe('done\n')
    })
  })

  it('does not refuse a write to the destination of a move in the same batch, over a file it read before', async () => {
    await withSandboxServer('harness-client-if-match-move-batch', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      // the agent last saw moved.txt as 'old', then another writer removed it
      await client.writeRaw('moved.txt', 'old\n')
      await other.edit([{ op: 'delete', path: 'moved.txt' }])
      await client.read('input.txt')
      // the destination holds what the move brought, not what the agent read there
      await client.edit([
        { op: 'move', path: 'input.txt', to: 'moved.txt' },
        { op: 'write', path: 'moved.txt', content: 'new\n' },
      ])
      expect((await client.readRaw('moved.txt')).toString()).toBe('new\n')
    })
  })

  it('guards a write after a partial read, as the hash is of the whole file', async () => {
    await withSandboxServer('harness-client-if-match-partial', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts', 1, 1)
      await other.writeRaw('src/app.ts', 'export const answer = 7\n')
      await expect(client.writeRaw('src/app.ts', 'mine\n')).rejects.toMatchObject({ status: 412 })
    })
  })

  it('keeps the hash of a file after an edit that failed', async () => {
    await withSandboxServer('harness-client-if-match-failed', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts')
      await expect(
        client.edit([{ op: 'replace', path: 'src/app.ts', old_string: 'nothing', new_string: 'x' }])
      ).rejects.toMatchObject({ status: 422 })
      await other.writeRaw('src/app.ts', 'theirs\n')
      await expect(client.writeRaw('src/app.ts', 'mine\n')).rejects.toMatchObject({ status: 412 })
    })
  })

  it('guards a base64 write op with the hash of its file', async () => {
    await withSandboxServer('harness-client-if-match-base64', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const content = Buffer.from('mine\n').toString('base64')
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      await expect(
        client.edit([{ op: 'write', path: 'input.txt', content, encoding: 'base64' }])
      ).rejects.toMatchObject({ status: 412 })
      await client.read('input.txt')
      await client.edit([{ op: 'write', path: 'input.txt', content, encoding: 'base64' }])
      expect((await client.readRaw('input.txt')).toString()).toBe('mine\n')
    })
  })

  it('refuses a patch over a file that changed since the agent read it, and changes none of its files', async () => {
    await withSandboxServer('harness-client-if-match-patch', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts')
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      const app = (await other.readRaw('src/app.ts')).toString()
      const patch = [
        '*** Begin Patch',
        '*** Update File: src/app.ts',
        '@@',
        '-export const answer = 41',
        '+export const answer = 42',
        '*** Update File: input.txt',
        '@@',
        '-theirs',
        '+patched',
        '*** End Patch',
      ].join('\n')
      await expect(client.edit([{ op: 'patch', patch }])).rejects.toMatchObject({
        status: 412,
        message: expect.stringMatching(/input\.txt changed since you read it.*read it again/),
      })
      expect((await other.readRaw('src/app.ts')).toString()).toBe(app)
      expect((await other.readRaw('input.txt')).toString()).toBe('theirs\n')
    })
  })

  it('sends the hash of each file a patch reads, and applies it after a fresh read', async () => {
    await withSandboxServer('harness-client-if-match-patch-fresh', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const patch = '*** Begin Patch\n*** Update File: input.txt\n@@\n-theirs\n+patched\n*** End Patch\n'
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      await expect(client.edit([{ op: 'patch', patch }])).rejects.toMatchObject({ status: 412 })
      await client.read('input.txt')
      await client.edit([{ op: 'patch', patch }])
      expect((await client.readRaw('input.txt')).toString()).toBe('patched\n')
    })
  })

  it('does not send the hash of a file the patch does not change', async () => {
    await withSandboxServer('harness-client-if-match-patch-untouched', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts')
      await client.read('input.txt')
      // input.txt changed since it was read, but the patch does not touch it
      await other.writeRaw('input.txt', 'theirs\n')
      const patch =
        '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-export const answer = 41\n+export const answer = 42\n*** End Patch\n'
      await client.edit([{ op: 'patch', patch }])
      expect((await other.readRaw('src/app.ts')).toString()).toBe(
        'export const greeting = "hello"\nexport const answer = 42\n'
      )
    })
  })

  it('sends the hash of the file a patch renames, with an apply_patch move', async () => {
    await withSandboxServer('harness-client-if-match-move-patch', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const move =
        '*** Begin Patch\n*** Update File: input.txt\n*** Move to: moved.txt\n@@\n-theirs\n+moved\n*** End Patch\n'
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      await expect(client.edit([{ op: 'patch', patch: move }])).rejects.toMatchObject({ status: 412 })
      await client.read('input.txt')
      await client.edit([{ op: 'patch', patch: move }])
      expect((await client.readRaw('moved.txt')).toString()).toBe('moved\n')
      expect(await client.stat('input.txt')).toBeUndefined()
    })
  })

  it('sends the hash of the file a patch renames, with a git rename', async () => {
    await withSandboxServer('harness-client-if-match-rename-patch', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const rename = [
        'diff --git a/input.txt b/renamed.txt',
        'similarity index 100%',
        'rename from input.txt',
        'rename to renamed.txt',
        '',
      ].join('\n')
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      await expect(client.edit([{ op: 'patch', patch: rename }])).rejects.toMatchObject({ status: 412 })
      await client.read('input.txt')
      await client.edit([{ op: 'patch', patch: rename }])
      expect((await client.readRaw('renamed.txt')).toString()).toBe('theirs\n')
      expect(await client.stat('input.txt')).toBeUndefined()
    })
  })

  it('sends the hash of the file a patch deletes', async () => {
    await withSandboxServer('harness-client-if-match-delete-patch', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const remove = '*** Begin Patch\n*** Delete File: input.txt\n*** End Patch\n'
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      await expect(client.edit([{ op: 'patch', patch: remove }])).rejects.toMatchObject({ status: 412 })
      expect((await other.readRaw('input.txt')).toString()).toBe('theirs\n')
      await client.read('input.txt')
      await client.edit([{ op: 'patch', patch: remove }])
      expect(await client.stat('input.txt')).toBeUndefined()
    })
  })

  it('sends the hash of the source of a patch that copies a file', async () => {
    await withSandboxServer('harness-client-if-match-copy-patch', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      const copy = [
        'diff --git a/input.txt b/copied.txt',
        'similarity index 100%',
        'copy from input.txt',
        'copy to copied.txt',
        '',
      ].join('\n')
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      // the copy is made of what the source holds, so a source changed since the read is refused
      await expect(client.edit([{ op: 'patch', patch: copy }])).rejects.toMatchObject({ status: 412 })
      await client.read('input.txt')
      await client.edit([{ op: 'patch', patch: copy }])
      expect((await client.readRaw('copied.txt')).toString()).toBe('theirs\n')
      expect((await client.readRaw('input.txt')).toString()).toBe('theirs\n')
    })
  })

  it('merges the hashes it reads into a partial ifHash of the caller, and the caller entries win', async () => {
    await withSandboxServer('harness-client-if-match-merge', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts')
      await client.read('input.txt')
      await other.writeRaw('input.txt', 'theirs\n')
      const patch =
        '*** Begin Patch\n*** Update File: input.txt\n@@\n-theirs\n+mine\n*** Update File: src/app.ts\n@@\n-export const answer = 41\n+export const answer = 42\n*** End Patch\n'
      // the caller names input.txt as it is now: its entry wins over the stale read here
      const current = createHash('sha256').update('theirs\n').digest('hex')
      await client.edit([{ op: 'patch', patch, ifHash: { 'input.txt': current } }])
      expect((await other.readRaw('input.txt')).toString()).toBe('mine\n')
    })
  })

  it('keeps the hash read here for a file the caller did not name in its partial ifHash', async () => {
    await withSandboxServer('harness-client-if-match-merge-read', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts')
      await client.read('input.txt')
      await other.writeRaw('src/app.ts', 'export const greeting = "hello"\nexport const answer = 7\n')
      const patch =
        '*** Begin Patch\n*** Update File: input.txt\n@@\n-from-main\n+mine\n*** Update File: src/app.ts\n@@\n-export const answer = 41\n+export const answer = 42\n*** End Patch\n'
      // the caller names input.txt only: the hash read here for src/app.ts is sent, and it refuses the patch
      const fromMain = createHash('sha256').update('from-main\n').digest('hex')
      await expect(client.edit([{ op: 'patch', patch, ifHash: { 'input.txt': fromMain } }])).rejects.toMatchObject({
        status: 412,
        message: expect.stringMatching(/src\/app\.ts changed since you read it/),
      })
    })
  })

  it('sends no hash for a file an op before it in the batch changed', async () => {
    await withSandboxServer('harness-client-if-match-order', async ({ client }) => {
      await client.read('input.txt')
      await client.read('src/app.ts')
      // the hashes of a batch, as the client sends them, without a server
      const hashesOf = (ops: any[]): any[] => (client as any).withHashes(ops)
      const patchInput = '*** Begin Patch\n*** Update File: input.txt\n@@\n-x\n+y\n*** End Patch\n'
      const patchApp = '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-x\n+y\n*** End Patch\n'
      const hash = createHash('sha256').update('from-main\n').digest('hex')

      // a write of the file, then a patch of it: the patch carries no hash
      const writeThenPatch = hashesOf([
        { op: 'write', path: 'input.txt', content: 'x\n' },
        { op: 'patch', patch: patchInput },
      ])
      expect(writeThenPatch[1]).not.toHaveProperty('ifHash')

      // a patch of the file, then a replace of it: the patch carries the hash, the replace none
      const patchThenReplace = hashesOf([
        { op: 'patch', patch: patchInput },
        { op: 'replace', path: 'input.txt', old_string: 'y', new_string: 'z' },
      ])
      expect(patchThenReplace[0].ifHash).toEqual({ 'input.txt': hash })
      expect(patchThenReplace[1]).not.toHaveProperty('ifHash')

      // a patch of the file, then a patch of it again: the second carries no hash
      const patchTwice = hashesOf([
        { op: 'patch', patch: patchInput },
        { op: 'patch', patch: patchInput },
      ])
      expect(patchTwice[1]).not.toHaveProperty('ifHash')

      // a patch changes one file, so a write of another file still carries its hash
      const otherFile = hashesOf([
        { op: 'patch', patch: patchApp },
        { op: 'write', path: 'input.txt', content: 'x\n' },
      ])
      expect(otherFile[1].ifHash).toBe(hash)
    })
  })

  it('guards a file under the path the server checks, whatever separators the caller used', async () => {
    await withSandboxServer('harness-client-if-match-path', async ({ connection, client }) => {
      const other = new SandboxClient(connection, client.sandbox, client.build)
      await client.read('src/app.ts')
      await other.writeRaw('src/app.ts', 'theirs\n')
      await expect(client.edit([{ op: 'write', path: 'src\\app.ts', content: 'mine\n' }])).rejects.toMatchObject({
        status: 412,
      })
    })
  })

  it('sees an edit of the same size made in the second the sandbox was created', async () => {
    await withSandboxServer('harness-client-racy', async ({ connection, build }) => {
      const view = await SandboxClient.create(connection, SANDBOX_REPO, 'main')
      const client = new SandboxClient(connection, view, { hash: build, shell: 'sh' })
      await client.edit([{ op: 'replace', path: 'src/app.ts', old_string: '41', new_string: '42' }])
      // past the second of the checkout, where git would take the file for unchanged
      await new Promise((resolve) => setTimeout(resolve, 1100))
      expect((await client.changes()).files.map((file) => file.path)).toEqual(['src/app.ts'])
      expect(await client.diff('diff')).toContain('+export const answer = 42')
    })
  })

  itExceptWindows('runs a shell command on the sandbox and follows its output to the exit code', async () => {
    await withSandboxServer('harness-client-exec', async ({ client }) => {
      const lines: string[] = []
      const ran = await client.exec('cat app.ts && echo "it\'s $((40 + 2))"', 'src', {
        onLine: (line) => lines.push(line),
      })
      expect(ran.exitCode).toBe(0)
      expect(ran.output).toContain('export const greeting = "hello"')
      expect(lines).toContain("it's 42")
      expect(ran.run.tasks).toEqual(['sh'])

      // what a command writes stays for the next one, and for the file API
      await client.exec('echo made > made.txt', '')
      expect((await client.readRaw('made.txt')).toString()).toBe('made\n')

      const failed = await client.exec('echo out; echo err >&2; exit 7', '')
      expect(failed.exitCode).toBe(7)
      expect(failed.output.split('\n')).toEqual(expect.arrayContaining(['out', 'err']))

      // a directory that is not there stops the whole command, not only its first part
      const missing = await client.exec('true; echo ran > ran.txt; echo b', 'nowhere')
      expect(missing.exitCode).toBe(1)
      expect(missing.output.split('\n')).not.toContain('b')
      expect(await client.stat('ran.txt')).toBeUndefined()
      expect(await client.stat('nowhere/ran.txt')).toBeUndefined()
      // and a directory that looks like an option of cd is a directory
      await client.writeRaw('-P/f.txt', 'f\n')
      expect((await client.exec('ls', '-P')).output).toBe('f.txt')

      const task = await client.runTask('fail')
      expect(task.exitCode).toBe(3)
      expect(task.result?.lastLog).toContain('broken')
    })
  })

  itExceptWindows("stops a command after its own timeout, below the shell task's longer one", async () => {
    await withSandboxServer('harness-client-timeout', async ({ client }) => {
      const started = Date.now()
      const ran = await client.exec('sleep 30', '', { timeoutSeconds: 1 })
      expect(Date.now() - started).toBeLessThan(15_000)
      expect(ran.run.options).toEqual({ args: [expect.any(String)], maxTimeout: '1s' })
      expect(ran.exitCode).toBeNull()
      expect(ran.result?.error).toBe('timed out after 1s')
    })
  })

  itExceptWindows('refuses a command of a shell that sees none of the files of the sandbox', async () => {
    await withSandboxServer('harness-client-blind-shell', async ({ client }) => {
      // a shell that sees none of the files says so instead of running on an empty directory
      const blind = new SandboxClient(client.connection, client.sandbox, {
        hash: client.build.hash,
        shell: 'elsewhere',
      })
      const said: string[] = []
      await expect(blind.exec('echo lost > lost.txt', '', { onLine: (line) => said.push(line) })).rejects.toThrow(
        `the shell task elsewhere of ${client.build.hash} sees none of the files of the sandbox, a shell task in a container needs mounts: [.] to work on them`
      )
      expect(said).toEqual([])
      expect(await client.stat('lost.txt')).toBeUndefined()

      // on a sandbox without files, the empty directory is the sandbox: the command runs
      const files = (await client.tree({ depth: 64 })).entries.filter((entry) => entry.type !== 'directory')
      await client.edit(files.map((entry) => ({ op: 'delete' as const, path: entry.path })))
      expect((await blind.exec('echo ran', '')).output).toBe('ran')
    })
  })
})

describe('a sandbox without a shell', () => {
  it('refuses a command before it asks the server', async () => {
    const connection = {
      url: 'http://127.0.0.1:9',
      token: async () => {
        throw new Error('no call expected')
      },
    }
    const view = { id: 'sbx_1', repo: SANDBOX_REPO, ref: 'main', commit: 'c', bytes: 0, busy: false, run: null }
    const client = new SandboxClient(connection, view, { hash: 'sha256:1', shell: '' })
    await expect(client.exec('ls', '')).rejects.toThrow(
      'there is no shell on this sandbox (HAMMERKIT_SHELL is empty), run a task instead'
    )
  })
})
