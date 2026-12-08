import { createHash } from 'crypto'
import { posix, relative, sep, isAbsolute } from 'path'
import type { FileStat, ReadResult, SearchQuery, SearchResult, TreeQuery, TreeResult } from '../server/sandbox-files'
import type { FilePatch } from '../server/sandbox-patch'
import { parsePatch } from '../server/sandbox-patch'
import type { Run, TaskResult } from '../server/runs'
import type { LogLine, LogPage } from '../server/run-logs'
import { getTokenSource, isToken } from '../remote/token-source'
import type { RegisteredServer } from '../remote/host-config'
import type { Environment } from '../executer/environment'
import { Attempt, RECONNECT_TIMING, ReconnectTiming, Reconnecting, Repeat, showUrl } from './reconnect'
import type { ArtifactsAnswer } from '../server/run-artifacts'
import { createWriteStream } from 'fs'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'

// a write carries up to 32 MiB
const TIMEOUT_MS = 60_000
// an output of a run carries up to runs.artifacts.maxBytes, 256 MiB by default: 30 minutes is
// what that takes at about 150 KiB/s, the slowest link the default still downloads over. A
// server with a larger maxBytes needs a longer timeout, as the download is not split up.
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
// a run is asked for this long at a time, the log is read in between
const POLL_WAIT = '1s'
// a cancelled run waits this long for the server to take the cancel, before it gives up
const CANCEL_WAIT_MS = 10_000
// what is read of a page of an endpoint: an app can answer with any amount, and only
// the start of it is shown
export const MAX_ENDPOINT_BYTES = 256 * 1024

export class SandboxClientError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message)
  }
}

// Where the server is and who asks it. The token is read for every call: a short-lived
// token renewed while an agent works is picked up at once.
export interface ServerConnection {
  url: string
  token: () => Promise<string>
  // a 401 asks for a new token once; a token command runs again then
  renew?: () => Promise<void>
  // told once that the server is away and the client reconnects, and once that it is back
  say?: (line: string) => void
  // how long a call waits for a server that went away; RECONNECT_TIMING when left out
  reconnect?: ReconnectTiming
  // stops every call, also one that waits for the server to come back, such as on ctrl-c
  signal?: AbortSignal
}

// A connection to a registered server, which says when it reconnects, on stderr unless told
// where else, and stops when the command is stopped.
export function getServerConnection(
  environment: Environment,
  name: string,
  server: Pick<RegisteredServer, 'url' | 'issuer' | 'tokenCommand'>,
  say: (line: string) => void = (line) => environment.stderr.write(`${line}\n`)
): ServerConnection {
  return {
    url: server.url,
    ...getTokenSource(environment, name, server),
    say,
    signal: environment.abortCtrl.signal,
  }
}

export interface SandboxView {
  id: string
  repo: string
  ref: string
  commit: string
  bytes: number
  busy: boolean
  run: string | null
}

// `ifHash`: the sha256 of the file as the agent last read it, the server refuses the edit when it changed
export type SandboxEdit =
  | { op: 'replace'; path: string; old_string: string; new_string: string; replace_all?: boolean; ifHash?: string }
  | { op: 'write'; path: string; content: string; encoding?: 'utf8' | 'base64'; ifHash?: string }
  | { op: 'delete'; path: string; ifHash?: string }
  | { op: 'move'; path: string; to: string; ifHash?: string }
  // `ifHash` of a patch: the sha256 of each file it reads, by path, as `ifHash` of the other ops
  | { op: 'patch'; patch: string; ifHash?: { [path: string]: string } }

export interface EditedFile {
  path: string
  change: 'added' | 'modified' | 'deleted'
  sha256?: string
  size?: number
}

export interface ChangedFile {
  path: string
  status: string
  from?: string
  additions: number | null
  deletions: number | null
}

// What the agent is told of a check, on each harness.
export const CHECK_DESCRIPTION =
  'Run a task as a check before you push, such as test or e2e: it runs on a copy of the files a push ' +
  'would commit (what .gitignore leaves out is not there, so dependencies are installed by the tasks ' +
  'the build file names), and when it passes, CI verifies it for that commit instead of running it. ' +
  'Push without changing files afterwards, or the check no longer counts for the files that changed.'

// A check, run to its end, in a few lines: how it went and the last lines of a failure.
export async function runCheck(client: SandboxClient, task: string, signal?: AbortSignal): Promise<string> {
  const ran = await client.runTask(task, { check: true, signal })
  const result = ran.result
  const lines = [
    result?.status === 'succeeded' || result?.status === 'cached'
      ? `check ${task} passed (run ${ran.run.id}${
          result.status === 'cached' ? ', from the cache' : ''
        }): CI can verify it for a push of these files`
      : `check ${task} did not pass (run ${ran.run.id}: ${result?.status ?? ran.run.state}${
          result?.exitCode !== undefined ? `, exit code ${result.exitCode}` : ''
        })`,
  ]
  const error = result?.error ?? ran.run.error
  if (error) {
    lines.push(`error: ${error}`)
  }
  if (result && result.status !== 'succeeded' && result.status !== 'cached' && result.lastLog.length > 0) {
    lines.push('last lines:', ...result.lastLog)
  }
  return lines.join('\n')
}

// A task of a published version, as the clients list them for the model.
export interface PublishedTask {
  name: string
  // what the build file says it is for
  description?: string
  // where its arguments land, its last command; null when it has none
  command?: string | null
  // null when a run of it may pass arguments, else why not; left out when the server does not say
  args?: string | null
}

/**
 * The tasks of a published version, without its services, as `GET /v1/definitions/<hash>`
 * answers them.
 */
export async function listPublishedTasks(connection: ServerConnection, hash: string): Promise<PublishedTask[]> {
  const version: {
    tasks: string[]
    plan?: { [name: string]: { kind: string; description?: string; command?: string | null } }
    arguments?: { [task: string]: string | null }
  } = await json(await call(connection, 'GET', `/v1/definitions/${hash}`))
  return version.tasks.map((name) => {
    const plan = version.plan?.[name]
    const args = version.arguments?.[name]
    return {
      name,
      ...(plan?.description ? { description: plan.description } : {}),
      ...(plan && plan.command !== undefined ? { command: plan.command } : {}),
      ...(args !== undefined ? { args } : {}),
    }
  })
}

export interface RunTaskOptions {
  args?: string[]
  // how long the task may run, the server stops it then, also when the task sets a longer timeout
  timeoutSeconds?: number
  signal?: AbortSignal
  // every line the task prints, as it comes
  onLine?: (text: string) => void
  // the run waits for somebody to approve it
  onWaiting?: (run: Run) => void
  // a check: the task runs on a copy of the files a push would commit, and what passes
  // counts for that commit (remote verify); it takes no arguments
  check?: boolean
}

export interface ServiceRunRequest {
  services: string[]
  endpoints?: { service: string; port: number }[]
  // paths of endpoints that need no sign-in of the server, see parsePublicPath
  publicPaths?: { run: string; service: string; port: number; paths: string[] }[]
  ttl?: string
  sleepTtl?: string
  name?: string
  // start from this branch of the sandbox's repository instead of the sandbox
  branch?: string
  // services that start again with the files of the sandbox after an edit of it
  restart?: string[]
}

export interface TaskRun {
  run: Run
  result: TaskResult | undefined
  // what the task printed, as far as the server kept it
  output: string
  // the log of the run was cut off at the server's limit; the last lines of the result
  // still hold the end
  truncated: boolean
  // of the task, or null when it never ran or ended without one
  exitCode: number | null
}

/**
 * A caller's sandbox on a hammerkit server, over its HTTP API: the raw read, write and
 * stat that harnesses plug their own tools into, the typed endpoints for clients without
 * tools of their own, and published tasks run on the files. A shell is such a task: the
 * build file names a task whose last command is `sh -c`, and the command is its argument.
 */
export class SandboxClient {
  constructor(
    readonly connection: ServerConnection,
    readonly sandbox: SandboxView,
    // the hash of the published version of the build file whose tasks run on the sandbox, and
    // its shell task
    readonly build: { hash: string; shell: string }
  ) {}

  // What the agent last read of each file, or wrote, by its sha256. A write sends it as If-Match,
  // so a write over a file that changed since is refused. A file this client never read is written
  // as it is, and so is a new file: there is no hash to check.
  private readonly seen = new Map<string, string>()

  get id(): string {
    return this.sandbox.id
  }

  // the tasks of the published version that run on the sandbox
  tasks(): Promise<PublishedTask[]> {
    return listPublishedTasks(this.connection, this.build.hash)
  }

  static async create(connection: ServerConnection, repo: string, ref: string): Promise<SandboxView> {
    return json(await call(connection, 'POST', '/v1/sandboxes', { body: { repo, ref } }))
  }

  static async get(connection: ServerConnection, id: string): Promise<SandboxView> {
    return json(await call(connection, 'GET', `/v1/sandboxes/${encodeURIComponent(id)}`))
  }

  static async list(connection: ServerConnection): Promise<SandboxView[]> {
    return (await json<{ sandboxes: SandboxView[] }>(await call(connection, 'GET', '/v1/sandboxes'))).sandboxes
  }

  // checks out the ref again, and the server refuses that over changes of the sandbox. Not sent
  // again after a lost answer: the server may have moved the sandbox already, and a second
  // fetch would move it again, past what the agent did since.
  static async fetch(connection: ServerConnection, id: string, ref: string): Promise<SandboxView> {
    return json(
      await call(connection, 'POST', `/v1/sandboxes/${encodeURIComponent(id)}/fetch`, {
        body: { ref },
        repeat: 'unsent',
      })
    )
  }

  async stat(path: string): Promise<FileStat | undefined> {
    if (checkSandboxPath(path) === '') {
      // the root is there as long as the sandbox is
      return { path: '', type: 'directory', size: 0, exec: false, modifiedAt: new Date(0).toISOString() }
    }
    const response = await call(this.connection, 'GET', this.file(path), { query: { stat: '' }, missing: true })
    return response.status === 404 ? undefined : json(response)
  }

  async readRaw(path: string): Promise<Buffer> {
    const response = await call(this.connection, 'GET', this.file(path), { query: { raw: '' } })
    if (response.headers.get('x-hammerkit-type') === 'directory') {
      throw new SandboxClientError(`${path} is a directory`, 400)
    }
    const content = Buffer.from(await response.arrayBuffer())
    this.remember(checkSandboxPath(path), sha256Of(content))
    return content
  }

  // not sent again after a lost answer: a write sent again would write over what the agent did since.
  // Refused with 412 when the file changed since the agent read it (see `seen`).
  async writeRaw(path: string, content: string | Uint8Array): Promise<EditedFile> {
    const key = checkSandboxPath(path)
    const written: EditedFile = await json(
      await call(this.connection, 'PUT', this.file(path), {
        raw: content,
        repeat: 'unsent',
        ifMatch: this.seen.get(key),
      })
    )
    this.remember(key, sha256Of(content))
    return written
  }

  // numbered lines, like `cat -n`
  async read(path: string, offset?: number, limit?: number): Promise<ReadResult> {
    const read: ReadResult = await json(
      await call(this.connection, 'GET', this.file(path), { query: { offset, limit } })
    )
    // the hash is of the whole file, however many lines were asked for
    this.remember(checkSandboxPath(path), read.sha256)
    return read
  }

  async tree(query: TreeQuery): Promise<TreeResult> {
    return json(await call(this.connection, 'GET', `${this.base()}/tree`, { query: { ...query } }))
  }

  async search(query: SearchQuery): Promise<SearchResult> {
    return json(await call(this.connection, 'POST', `${this.base()}/search`, { body: query, repeat: 'always' }))
  }

  // all or nothing; a replace or a patch sent again would not find what it changed, so only a
  // dry run is sent again on a broken connection
  async edit(ops: SandboxEdit[], dryRun = false): Promise<EditedFile[]> {
    const answer = await call(this.connection, 'POST', `${this.base()}/edits`, {
      body: { dryRun, ops: this.withHashes(ops) },
      repeat: dryRun ? 'always' : 'unsent',
    })
    const files = (await json<{ files: EditedFile[] }>(answer)).files
    // a dry run changes nothing, so what the agent read stays as it was
    if (!dryRun) {
      for (const file of files) {
        const key = fileKey(file.path)
        // a file the edit left without a hash is one the agent has to read again
        if (key !== undefined) {
          this.remember(key, file.change === 'deleted' ? undefined : file.sha256)
        }
      }
    }
    return files
  }

  async changes(): Promise<{ commit: string; files: ChangedFile[] }> {
    return json(await call(this.connection, 'GET', `${this.base()}/changes`))
  }

  async diff(format: 'diff' | 'patch'): Promise<string> {
    return (await call(this.connection, 'GET', `${this.base()}/changes`, { query: { format } })).text()
  }

  /**
   * Commits the changes of the sandbox and pushes them to a branch of its repository, one
   * the operator lets the caller push to. The sandbox is at the pushed commit then.
   */
  async push(branch: string, message: string): Promise<{ branch: string; commit: string }> {
    const pushed: { branch: string; commit: string } = await json(
      await call(this.connection, 'POST', `${this.base()}/push`, { body: { branch, message } })
    )
    return { branch: pushed.branch, commit: pushed.commit }
  }

  async getRun(id: string): Promise<Run> {
    return json(await call(this.connection, 'GET', `/v1/runs/${encodeURIComponent(id)}`))
  }

  // the log of a run: `task`, `tail`, `from`/`limit`, `grep` with `i` and `context`
  async logs(
    id: string,
    query: { task?: string; tail?: number; from?: number; limit?: number; grep?: string; i?: boolean; context?: number }
  ): Promise<LogPage> {
    return json(await call(this.connection, 'GET', `/v1/runs/${encodeURIComponent(id)}/logs`, { query: { ...query } }))
  }

  /**
   * Runs a task of the published build file on the sandbox and follows it to its end: the
   * lines it prints, its result and exit code. A signal cancels the run.
   */
  async runTask(task: string, options: RunTaskOptions = {}): Promise<TaskRun> {
    if (options.signal?.aborted) {
      // cancelled while it waited for its turn
      throw new SandboxClientError('the run was cancelled')
    }
    const runOptions: { [key: string]: unknown } = {}
    if (options.args) {
      runOptions.args = options.args
    }
    if (options.timeoutSeconds) {
      // a cap: it also shortens a shell task that sets a longer timeout of its own
      runOptions.maxTimeout = `${Math.max(1, Math.ceil(options.timeoutSeconds))}s`
    }
    const submitted = await submitRun(this.connection, {
      definition: this.build.hash,
      tasks: [task],
      source: { type: 'sandbox', id: this.id, ...(options.check ? { check: true } : {}) },
      options: runOptions,
    })
    const followed = await followRun(this.connection, submitted, {
      task,
      signal: options.signal,
      onLine: options.onLine ? (line) => options.onLine?.(line.text) : undefined,
      onWaiting: options.onWaiting,
    })
    const result = followed.run.results?.[task]
    return {
      run: followed.run,
      result,
      output: followed.lines.map((line) => line.text).join('\n'),
      truncated: followed.truncated,
      exitCode: exitCodeOf(result),
    }
  }

  /**
   * Starts services of the published build file on the sandbox, or on a branch of its
   * repository, and follows them until they are up: the run then holds their endpoints
   * until its ttl ends or it is stopped. A signal cancels the run.
   */
  async up(request: ServiceRunRequest, options: { signal?: AbortSignal } = {}): Promise<FollowedRun> {
    if (options.signal?.aborted) {
      throw new SandboxClientError('the run was cancelled')
    }
    const submitted = await submitRun(this.connection, {
      definition: this.build.hash,
      services: request.services,
      endpoints: request.endpoints ?? [],
      ...(request.publicPaths?.length ? { publicPaths: request.publicPaths } : {}),
      ...(request.ttl ? { ttl: request.ttl } : {}),
      ...(request.sleepTtl ? { sleepTtl: request.sleepTtl } : {}),
      ...(request.name ? { name: request.name } : {}),
      ...(request.restart?.length ? { restart: request.restart } : {}),
      source: request.branch
        ? { type: 'ref', repo: this.sandbox.repo, ref: request.branch }
        : { type: 'sandbox', id: this.id },
    })
    return followRun(this.connection, submitted, { signal: options.signal, untilUp: true })
  }

  // Stops a run: a service run takes its services and endpoints down. The same however often it comes.
  async stop(id: string): Promise<Run> {
    return json(await call(this.connection, 'POST', `/v1/runs/${encodeURIComponent(id)}/cancel`, { repeat: 'always' }))
  }

  /**
   * A page of an endpoint of a service run, as the caller sees it: only at an address the
   * server gave the run, so the token goes to the server and nowhere else. At most
   * `maxBytes` of the body are read, `truncated` tells when there was more.
   */
  async fetchEndpoint(
    id: string,
    path: string,
    service?: string,
    signal?: AbortSignal,
    maxBytes = MAX_ENDPOINT_BYTES
  ): Promise<{ url: string; status: number; type: string; body: string; truncated: boolean }> {
    const run = await this.getRun(id)
    const endpoint = run.up?.endpoints.find((candidate) => service === undefined || candidate.service === service)
    if (!endpoint) {
      throw new SandboxClientError(
        run.up
          ? `${id} has no endpoint${service ? ` of ${service}` : ''}, it has ${
              run.up.endpoints.map((candidate) => `${candidate.service}:${candidate.port}`).join(', ') || 'none'
            }`
          : `${id} is not a service run`
      )
    }
    const url = new URL(path.startsWith('/') ? path : `/${path}`, endpoint.url)
    if (url.origin !== new URL(endpoint.url).origin) {
      throw new SandboxClientError(`${path} is not a path of ${endpoint.url}`)
    }
    const response = await fetch(url, {
      headers: { 'hammerkit-authorization': `Bearer ${await this.connection.token()}` },
      redirect: 'manual',
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]),
    })
    const { text, truncated } = await readTextUpTo(response, maxBytes)
    return {
      url: url.toString(),
      status: response.status,
      type: response.headers.get('content-type') ?? '',
      body: text,
      truncated,
    }
  }

  /**
   * A shell command on the sandbox: the shell task of the build file with the command as
   * its argument. `cwd` is a directory of the sandbox, `''` for its root.
   */
  async exec(command: string, cwd: string, options: Omit<RunTaskOptions, 'args'> = {}): Promise<TaskRun> {
    if (!this.build.shell) {
      throw new SandboxClientError('there is no shell on this sandbox (HAMMERKIT_SHELL is empty), run a task instead')
    }
    // on its own line: `cd dir && a; b` would run b in the root when dir is missing
    const script = cwd && cwd !== '.' ? `cd -- ${quotePosix(cwd)} || exit 1\n${command}` : command
    // a shell task in a container without `mounts: [.]` runs in an empty directory: the
    // command would see none of the files and its writes would be lost, so it does not run
    const onLine = options.onLine
    const guarded = await this.runTask(this.build.shell, {
      ...options,
      args: [`${EMPTY_GUARD}\n${script}`],
      onLine: onLine && ((line) => line !== EMPTY_MARKER && onLine(line)),
    })
    if (guarded.exitCode !== EMPTY_EXIT || !guarded.output.split('\n').includes(EMPTY_MARKER)) {
      return guarded
    }
    if ((await this.tree({ depth: 1, limit: 1 })).entries.length > 0) {
      throw new SandboxClientError(
        `the shell task ${this.build.shell} of ${this.build.hash} sees none of the files of the sandbox, ` +
          `a shell task in a container needs mounts: [.] to work on them`
      )
    }
    // the sandbox is empty indeed
    return this.runTask(this.build.shell, { ...options, args: [script] })
  }

  private base(): string {
    return `/v1/sandboxes/${encodeURIComponent(this.id)}`
  }

  // The ops of an edit as they go to the server, with the paths the server checks. The first op on
  // a file carries the hash the agent read of it. The server checks a file as the edit has changed
  // it so far, so an op after one that changed its file, a move's destination included, or after a
  // patch that changed it, carries none. A patch carries the hash of each file it reads, and a
  // patch this client cannot read leaves the files of the batch unknown, so the ops after it carry
  // none. An invalid path goes as it is.
  private withHashes(ops: SandboxEdit[]): SandboxEdit[] {
    const changed = new Set<string>()
    let unknown = false
    return ops.map((op): SandboxEdit => {
      if (op.op === 'patch') {
        const files = patchFiles(op.patch)
        if (files === undefined) {
          unknown = true
          return op
        }
        const hashes: { [path: string]: string } = {}
        for (const key of files.read) {
          const hash = !unknown && !changed.has(key) ? this.seen.get(key) : undefined
          if (hash !== undefined) {
            hashes[key] = hash
          }
        }
        for (const key of files.changed) {
          changed.add(key)
        }
        // the hashes the caller gave win over the ones read here
        const merged = { ...hashes, ...op.ifHash }
        return Object.keys(merged).length > 0 ? { ...op, ifHash: merged } : op
      }
      const key = fileKey(op.path)
      if (key === undefined) {
        return op
      }
      const hash = !unknown && !changed.has(key) ? this.seen.get(key) : undefined
      changed.add(key)
      const to = op.op === 'move' ? fileKey(op.to) : undefined
      if (to !== undefined) {
        changed.add(to)
      }
      const sent: SandboxEdit = op.op === 'move' ? { ...op, path: key, to: to ?? op.to } : { ...op, path: key }
      return hash === undefined || op.ifHash !== undefined ? sent : { ...sent, ifHash: hash }
    })
  }

  // a hash the server gave that is not a sha256 is not one the agent read, so the file is read again
  private remember(key: string, sha256: string | undefined): void {
    if (sha256 !== undefined && SHA256.test(sha256)) {
      this.seen.set(key, sha256)
    } else {
      this.seen.delete(key)
    }
  }

  private file(path: string): string {
    const clean = checkSandboxPath(path)
    if (!clean) {
      throw new SandboxClientError('a file needs a path below the root of the sandbox', 400)
    }
    return `${this.base()}/files/${clean.split('/').map(encodeURIComponent).join('/')}`
  }
}

// The key of a file in the record of what the agent read: its clean path, or undefined for a path
// outside the sandbox, which the server refuses anyway
function fileKey(path: string): string | undefined {
  try {
    return checkSandboxPath(path)
  } catch {
    return undefined
  }
}

// The keys of the files a patch reads and of the files it changes; undefined when the patch does
// not parse. A copy leaves its source as it was, so the source is read but not changed.
function patchFiles(text: string): { read: string[]; changed: string[] } | undefined {
  let files: FilePatch[]
  try {
    files = parsePatch(text)
  } catch {
    return undefined
  }
  const read: string[] = []
  const changed: string[] = []
  for (const file of files) {
    const from = file.from === undefined ? undefined : fileKey(file.from)
    const to = file.to === undefined ? undefined : fileKey(file.to)
    if (from !== undefined) {
      read.push(from)
      if (!file.copy) {
        changed.push(from)
      }
    }
    if (to !== undefined) {
      changed.push(to)
    }
  }
  return { read, changed }
}

const SHA256 = /^[0-9a-f]{64}$/

function sha256Of(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

// The first lines of every shell command: it stops when the working directory is empty,
// links included, without any tool but the shell itself.
const EMPTY_MARKER = 'hammerkit: the shell sees no files'
const EMPTY_EXIT = 125
const EMPTY_GUARD = [
  'hk_seen=',
  'for hk_f in * .[!.]* ..?*; do if [ -e "$hk_f" ] || [ -L "$hk_f" ]; then hk_seen=1; break; fi; done',
  `[ -n "$hk_seen" ] || { echo '${EMPTY_MARKER}'; exit ${EMPTY_EXIT}; }`,
  'unset hk_seen hk_f',
].join('\n')

// The exit code of a task as a shell reports it: 0 for a task that succeeded or came
// from the cache, its own when it failed, none when it never ran or ended without one.
/**
 * Runs the calls one at a time, in the order they came. Agents send tool calls in parallel,
 * and the server refuses edits while a run holds the sandbox: an edit sent along with a
 * command lands before the command starts, instead of being refused.
 */
export function oneAtATime(): <T>(call: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve()
  return (call) => {
    const next = last.then(call)
    last = next.catch(() => undefined)
    return next
  }
}

// The body of an answer as text, read up to `maxBytes` and then cancelled, so a page
// of any size takes no more memory than that. A character cut at the limit is left out.
export async function readTextUpTo(
  response: Response,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: '', truncated: false }
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let read = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        return { text: text + decoder.decode(), truncated: false }
      }
      const room = maxBytes - read
      if (value.byteLength > room) {
        return { text: text + decoder.decode(value.subarray(0, room), { stream: true }), truncated: true }
      }
      read += value.byteLength
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

// a run that is over, its state does not change any more
export const FINAL_RUN_STATES = ['succeeded', 'failed', 'cancelled', 'rejected']

// Submits a run, as `POST /v1/runs` takes it, and answers it as the server queued it or
// holds it for an approval.
// What the server answers a submitted run. `moved`: a service run of the caller's of the same
// name moves to the commit instead (see RunRegistry.move); its log goes on from `logFrom`.
export type SubmittedRun = Run & { moved?: { logFrom: number } }

export async function submitRun(connection: ServerConnection, request: unknown): Promise<SubmittedRun> {
  return json(await call(connection, 'POST', '/v1/runs', { body: request }))
}

// The newest passed run of each check key, as `POST /v1/checks/lookup` answers it: a read,
// asked again while the server is away.
export async function lookupChecks<T>(
  connection: ServerConnection,
  repo: string,
  keys: { task: string; key: string }[]
): Promise<{ checks: T[] }> {
  return json(await call(connection, 'POST', '/v1/checks/lookup', { body: { repo, keys }, repeat: 'always' }))
}

export interface FollowRunOptions {
  // only the lines of this task; every line of the run when left out, the server's own included
  task?: string
  // cancels the run on the server, or with `detach` only stops following it
  signal?: AbortSignal
  // the signal stops following without cancelling the run
  detach?: boolean
  // every line, as it comes
  onLine?: (line: LogLine) => void
  // the run waits for somebody to approve it, said once
  onWaiting?: (run: Run) => void
  // a service run: followed until its services are up, which they stay after
  untilUp?: boolean
}

export interface FollowedRun {
  // as it ended
  run: Run
  lines: LogLine[]
  // the log of the run was cut off at the server's limit; the lines then end with the last
  // lines of the results, which are always kept
  truncated: boolean
}

/**
 * Follows a run to its end: its log as it grows, and its state. A signal cancels the run
 * on the server and fails the follow. A service run that moved to another commit is followed
 * from where its log was until it is there; a signal leaves it be, it was up before.
 */
/** The commit a service run that moved was submitted to move to */
export function getMoveTarget(submitted: SubmittedRun): string | undefined {
  if (!submitted.moved) {
    return undefined
  }
  return submitted.moving?.commit ?? (submitted.source.type === 'ref' ? submitted.source.commit : undefined)
}

// A service run is up; one that moved is where the move took it: up or asleep at the commit,
// or back where it was, once it does not move there anymore
function isThere(run: Run, submitted: SubmittedRun): boolean {
  if (!submitted.moved) {
    return run.state === 'up' && !run.moving
  }
  if (run.moving?.commit === getMoveTarget(submitted)) {
    return false
  }
  return run.state === 'up' || run.state === 'asleep'
}

export async function followRun(
  connection: ServerConnection,
  submitted: SubmittedRun,
  options: FollowRunOptions = {}
): Promise<FollowedRun> {
  const path = `/v1/runs/${encodeURIComponent(submitted.id)}`
  // the stop of the follow, or of the command when it names none
  const signal = options.signal ?? connection.signal
  let cancelling: Promise<unknown> | undefined
  const cancel = () => {
    if (!submitted.moved) {
      // the same however often it comes, and waited for only as long as the follow waits for it
      cancelling ??= call(connection, 'POST', `${path}/cancel`, {
        repeat: 'always',
        reconnectMs: CANCEL_WAIT_MS,
        signal: null,
      }).catch(() => undefined)
    }
  }
  if (!options.detach) {
    signal?.addEventListener('abort', cancel, { once: true })
  }
  const lines: LogLine[] = []
  let from = submitted.moved?.logFrom ?? 1
  let truncated = false
  // where the log went on after a server that was killed lost its end (LogPage.lost), as the
  // follow last heard it, and the last line it read itself: it reads again from `lost` only
  // when it read lines there, which are gone, not when it started past it (a moved run)
  let lost: number | undefined
  let read = 0
  const add = (line: LogLine) => {
    lines.push(line)
    options.onLine?.(line)
  }
  // a server that is away is waited for until the signal stops the follow, which goes on then
  // as a stopped one
  const stoppable = <T>(read: Promise<T>): Promise<T | undefined> =>
    read.catch((e) => {
      if (signal?.aborted) {
        return undefined
      }
      throw e
    })
  const readLog = async () => {
    for (;;) {
      const page = await stoppable<LogPage>(
        call(connection, 'GET', `${path}/logs`, {
          query: { task: options.task, from, limit: 1000 },
          signal,
        }).then(json)
      )
      if (!page) {
        return
      }
      truncated = page.truncated
      if (page.lost !== undefined && page.lost !== lost) {
        lost = page.lost
        if (read >= page.lost) {
          // the lines from there on are not the ones read before: they are gone with the server
          add({
            line: 0,
            task: 'hammerkit',
            stream: 'stderr',
            text: `… the server restarted and lost the last lines it had sent, the log goes on from line ${page.lost}`,
          })
          from = page.lost
          continue
        }
      }
      for (const line of page.lines) {
        add(line)
        from = line.line + 1
        read = line.line
      }
      if (!page.next) {
        return
      }
    }
  }
  try {
    let run = submitted
    let waitingSaid = false
    for (;;) {
      if (signal?.aborted && options.detach) {
        break
      }
      if (signal?.aborted) {
        // the process may exit after this, so the cancel has to reach the server first
        cancel()
        let timer: NodeJS.Timeout | undefined
        await Promise.race([cancelling, new Promise((resolve) => (timer = setTimeout(resolve, CANCEL_WAIT_MS)))])
        clearTimeout(timer)
        throw new SandboxClientError(
          submitted.moved ? 'stopped following the run, it moves on without' : 'the run was cancelled'
        )
      }
      if (run.state === 'awaiting-approval' && !waitingSaid) {
        waitingSaid = true
        options.onWaiting?.(run)
      }
      await readLog()
      if (FINAL_RUN_STATES.includes(run.state) || (options.untilUp && isThere(run, submitted))) {
        break
      }
      run =
        (await stoppable<SubmittedRun>(
          call(connection, 'GET', path, { query: { wait: POLL_WAIT }, signal }).then(json)
        )) ?? run
    }
    if (truncated) {
      truncatedEnd(run, options.task).forEach(add)
    }
    return { run, lines, truncated }
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
}

// The end of a log the server cut off at its limit: the last lines of each task, which its
// results keep.
function truncatedEnd(run: Run, only?: string): LogLine[] {
  const lines: LogLine[] = []
  const tasks = only !== undefined ? [only] : Object.keys(run.results ?? {})
  for (const task of tasks) {
    const result = run.results?.[task]
    if (!result) {
      continue
    }
    const said = only !== undefined ? 'the last lines were' : `the last lines of ${task} were`
    for (const text of [`… the server cut the log off at its limit, ${said}:`, ...result.lastLog]) {
      lines.push({ line: 0, task, stream: 'stdout', text })
    }
  }
  return lines
}

// A run as the server keeps it, or null when it keeps none the caller may see.
export async function getRun(connection: ServerConnection, id: string): Promise<Run | null> {
  const response = await call(connection, 'GET', `/v1/runs/${encodeURIComponent(id)}`, { missing: true })
  return response.status === 404 ? null : json<Run>(response)
}

// What a run that ended kept of the outputs its tasks export (ArtifactsAnswer).
export type RunArtifacts = ArtifactsAnswer

// null when the caller may not see the run (or the server keeps none of it)
export async function getRunArtifacts(connection: ServerConnection, id: string): Promise<RunArtifacts | null> {
  const response = await call(connection, 'GET', `/v1/runs/${encodeURIComponent(id)}/artifacts`, { missing: true })
  return response.status === 404 ? null : json<RunArtifacts>(response)
}

/**
 * Writes the archive of one output of a run to `file`: a gzipped tar of its paths in the
 * project. It may be large, so it is written as it comes and may take longer than a call.
 */
export async function downloadRunArtifact(
  connection: ServerConnection,
  id: string,
  output: number,
  file: string
): Promise<void> {
  const response = await call(connection, 'GET', `/v1/runs/${encodeURIComponent(id)}/artifacts/${output}`, {
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  })
  if (!response.body) {
    throw new SandboxClientError(`${connection.url} answered without the archive`)
  }
  await pipeline(Readable.fromWeb(response.body as any), createWriteStream(file))
}

/**
 * Reads the log of a run as it is now, every line or the last `tail` of them, of one task or
 * of all: also of a run that ended, as long as the server keeps it.
 */
export async function readRunLog(
  connection: ServerConnection,
  run: Run,
  query: { task?: string; tail?: number },
  onLine: (line: LogLine) => void
): Promise<{ truncated: boolean }> {
  const path = `/v1/runs/${encodeURIComponent(run.id)}/logs`
  if (query.tail !== undefined) {
    const page: LogPage = await json(
      await call(connection, 'GET', path, { query: { task: query.task, tail: query.tail } })
    )
    page.lines.forEach(onLine)
    return { truncated: page.truncated }
  }
  let from = 1
  let truncated = false
  for (;;) {
    const page: LogPage = await json(
      await call(connection, 'GET', path, { query: { task: query.task, from, limit: 1000 } })
    )
    truncated = page.truncated
    for (const line of page.lines) {
      onLine(line)
      from = line.line + 1
    }
    if (!page.next) {
      break
    }
  }
  if (truncated) {
    truncatedEnd(run, query.task).forEach(onLine)
  }
  return { truncated }
}

export function exitCodeOf(result: TaskResult | undefined): number | null {
  if (!result) {
    return null
  }
  if (result.status === 'succeeded' || result.status === 'cached') {
    return 0
  }
  return result.exitCode ?? null
}

// A path of the sandbox as the API takes it: relative, `/` separated, no `..`.
export function checkSandboxPath(path: string): string {
  // normalize leaves no `./` but a lone `.`, and `..` only at the start
  const normal = posix.normalize(path.replace(/\\/g, '/')).replace(/\/$/, '')
  if (normal.startsWith('/') || normal === '..' || normal.startsWith('../')) {
    throw new SandboxClientError(`${path} is outside of the sandbox`, 400)
  }
  return normal === '.' ? '' : normal
}

/**
 * Maps a path of the harness onto the sandbox. Harnesses resolve paths against their own
 * working directory, which stands for the root of the sandbox: `<root>/src/a.ts` is
 * `src/a.ts` there. Anything outside of it is refused.
 */
export function toSandboxPath(root: string, path: string): string {
  const relativePath = isAbsolute(path) ? relative(root, path) : path
  if (isAbsolute(relativePath)) {
    throw new SandboxClientError(`${path} is outside of the sandbox at ${root}`, 400)
  }
  try {
    return checkSandboxPath(relativePath.split(sep).join('/'))
  } catch {
    throw new SandboxClientError(`${path} is outside of the sandbox at ${root}`, 400)
  }
}

// The certificate errors of a server this machine does not trust
const UNTRUSTED_CERTIFICATE = [
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_UNTRUSTED',
]

/**
 * Why a fetch failed: node's fetch says only "fetch failed" and keeps the reason, such as a
 * refused connection or an untrusted certificate, as its cause.
 */
export function fetchFailure(e: unknown): string {
  if (!(e instanceof Error)) {
    return String(e)
  }
  const cause = (e as { cause?: unknown }).cause
  if (!(cause instanceof Error)) {
    return e.message
  }
  const code = (cause as NodeJS.ErrnoException).code
  const reason = `${e.message}: ${cause.message}${code && !cause.message.includes(code) ? ` (${code})` : ''}`
  return code && UNTRUSTED_CERTIFICATE.includes(code)
    ? `${reason}, this machine does not trust the certificate of the server: name its CA in NODE_EXTRA_CA_CERTS`
    : reason
}

function redact(message: string, token: string): string {
  return message.split(token).join('***')
}

export function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function json<T = any>(response: Response): Promise<T> {
  return response.json() as Promise<T>
}

export interface CallOptions {
  query?: { [key: string]: string | number | boolean | undefined }
  body?: unknown
  raw?: string | Uint8Array
  // the sha256 of the file the call writes over, sent as If-Match: the server refuses the write when it changed
  ifMatch?: string
  // a 404 is an answer, not an error
  missing?: boolean
  // how long the call, with its answer, may take; TIMEOUT_MS when left out
  timeoutMs?: number
  // whether the call is sent again while the server is away: always for a GET or PUT, else
  // only when the server certainly did not take it
  repeat?: Repeat
  // how long the call waits for the server to come back, the window of the connection when left out
  reconnectMs?: number
  // stops the call, also while it waits for the server to come back; the signal of the
  // connection when left out, null for a call that has to go on after a stop, such as a cancel
  signal?: AbortSignal | null
  // the error a call fails with when the server does not come back: a SandboxClientError when left out
  fail?: (message: string) => Error
}

// What a server says to anybody, such as its discovery document: a connection with no token, so no
// token is asked for or sent
export type PublicConnection = Omit<ServerConnection, 'token' | 'renew'>

/**
 * The answer to a call, whatever its status. A call the server is away for is sent again as
 * `repeat` allows, within the window of the connection; a token the server does not accept is
 * renewed once and the call sent again.
 */
export async function request(
  connection: ServerConnection | PublicConnection,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: CallOptions = {}
): Promise<Response> {
  const url = new URL(`${connection.url.replace(/\/$/, '')}${path}`)
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value))
    }
  }
  const shown = showUrl(connection.url)
  // the stop of the command, unless the call names its own or none
  const stop = options.signal === undefined ? connection.signal : options.signal ?? undefined
  const timing = connection.reconnect ?? RECONNECT_TIMING
  const reconnecting = new Reconnecting({
    url: connection.url,
    timing: options.reconnectMs !== undefined ? { ...timing, windowMs: options.reconnectMs } : timing,
    say: connection.say,
    signal: stop,
    fail: options.fail ?? ((message) => new SandboxClientError(message)),
  })
  const attempt = async (): Promise<Attempt> => {
    const token = 'token' in connection ? await connection.token() : undefined
    if (token !== undefined && !isToken(token)) {
      // a header refuses such a value and would quote it whole in its error
      throw new SandboxClientError('the token is not a single line of visible characters')
    }
    // a try after one that failed takes no longer than what is left of the window
    const timeout = AbortSignal.timeout(reconnecting.timeoutMs(options.timeoutMs ?? TIMEOUT_MS))
    return fetch(url, {
      method,
      headers: {
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.raw !== undefined ? { 'content-type': 'application/octet-stream' } : {}),
        ...(options.ifMatch !== undefined ? { 'if-match': `"${options.ifMatch}"` } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : options.raw,
      signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
      // an answer from anywhere else is not the server's, and a PUT would send its file on
      redirect: 'error',
    }).then(
      (response) => ({ response }),
      (e) => ({
        error: e,
        message: stop?.aborted
          ? `stopped while asking ${shown}`
          : `unable to reach ${shown}: ${token === undefined ? fetchFailure(e) : redact(fetchFailure(e), token)}`,
      })
    )
  }
  const repeat = options.repeat ?? (method === 'GET' || method === 'PUT' ? 'always' : 'unsent')
  let response = await reconnecting.send(attempt, repeat)
  // a new token is asked for within the window the call has left, not after it ran out
  if (response.status === 401 && 'token' in connection && connection.renew && !reconnecting.exhausted) {
    await connection.renew()
    response = await reconnecting.send(attempt, repeat)
  }
  return response
}

// The body of a call that answers 2xx (or a 404 it was asked to take as an answer); any other
// status is an error, which says what the server answered.
async function call(
  connection: ServerConnection,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  options: CallOptions = {}
): Promise<Response> {
  const response = await request(connection, method, path, options)
  if (response.ok || (options.missing && response.status === 404)) {
    return response
  }
  const shown = showUrl(connection.url)
  let said = ''
  try {
    const body = await json<{ error?: unknown }>(response)
    said = typeof body?.error === 'string' ? body.error : ''
  } catch {
    // no JSON
  }
  if (response.status === 401) {
    throw new SandboxClientError(`${shown} did not accept the token`, 401)
  }
  throw new SandboxClientError(said || `${shown} answered ${response.status}`, response.status)
}
