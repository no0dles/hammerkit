import { createHash } from 'crypto'
import type { FileChanges } from '../runtime/runtime'
import { getErrorMessage } from '../log'
import { tarFiles } from '../utils/tar-files'
import { MAX_FILE_BYTES, type SandboxFiles } from './sandbox-files'
import type { Run } from './runs'

// the most bytes of files one part of a batch sends; a larger batch goes in several parts
export const MAX_BATCH_BYTES = 16 * 1024 * 1024
// the most files one part of a batch sends
export const MAX_BATCH_FILES = 10_000
// how many files of a sandbox are read at once, while a batch is worked out
const READ_CONCURRENCY = 8
// a file whose mtime is this recent may be written again in the same timestamp: it is read again
// on every sync, as git does with its index (the racy rule)
const RACY_MS = 2000
// how long a run whose services failed to apply a batch waits before the full set is sent again:
// the first wait, doubled on each failure up to RETRY_MAX_MS
const RETRY_MIN_MS = 1000
const RETRY_MAX_MS = 10_000
// what a path is in the services when it is gone
const ABSENT = 'absent'

// what the services have of a file: its stat, and the hash of its content
interface FileMark {
  size: number
  modifiedAt: string
  exec: boolean
  hash: string
}
type Mark = FileMark | typeof ABSENT

// what a path of a sync is: refused (not sent, not recorded), the same as the services have it
// (the mark is recorded again), gone, or changed with its content read
type Looked =
  | { path: string; kind: 'refused' }
  | { path: string; kind: 'same'; mark: Mark }
  | { path: string; kind: 'gone' }
  | { path: string; kind: 'changed'; mark: FileMark; content: Buffer }

export interface SandboxSyncOptions {
  // the files of a sandbox, as its owner sees them
  files(owner: Run['owner'], sandbox: string): SandboxFiles
  // the service runs of a sandbox that take its changes
  upOn(sandbox: string): Run[]
  // hands the changes to the services of a run; false when they can not take them
  send(run: string, changes: FileChanges): boolean
  log?(line: string): void
}

/**
 * Why a path of the sandbox can not be a path of a service's folder, or none. A name with a
 * control character (a newline in particular), an absolute path, an empty segment, a trailing `/`
 * or a `.` or `..` segment is refused: each of those can name the folder itself or one above it.
 */
export function unsafePath(path: string): string | undefined {
  if (path === '') {
    return 'it is empty'
  }
  if ([...path].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
    return 'it has a control character'
  }
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    return 'it is not relative to the sandbox'
  }
  if (path.endsWith('/') || path.split('/').includes('')) {
    return 'it has an empty segment or ends in /'
  }
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) {
    return 'it has a . or .. segment'
  }
  return undefined
}

// whether a file with this mtime may still change without its mtime changing: an mtime that is
// recent, or one that is not a date, is read on every sync
function racy(modifiedAt: string): boolean {
  const time = Date.parse(modifiedAt)
  return Number.isNaN(time) || Date.now() - time < RACY_MS
}

// the mtime of a file as it is in the sandbox, for its entry of an archive
function mtimeOf(modifiedAt: string): Date {
  const time = Date.parse(modifiedAt)
  return Number.isNaN(time) ? new Date() : new Date(time)
}

/**
 * The files of a batch in parts, each under the caps (MAX_BATCH_FILES, MAX_BATCH_BYTES), in the
 * order they came. A file over the byte cap goes alone in its part: the parts are sent one after
 * another, so each stays under the cap in memory.
 */
function partition<T extends { size: number }>(writes: T[]): T[][] {
  const parts: T[][] = []
  let part: T[] = []
  let bytes = 0
  for (const write of writes) {
    if (part.length > 0 && (part.length === MAX_BATCH_FILES || bytes + write.size > MAX_BATCH_BYTES)) {
      parts.push(part)
      part = []
      bytes = 0
    }
    part.push(write)
    bytes += write.size
  }
  if (part.length > 0) {
    parts.push(part)
  }
  return parts
}

// the results of `fn` for `items`, with at most `limit` calls in flight
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await fn(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * Keeps the services of the service runs on a sandbox in step with its files. Each change of the
 * sandbox (batched by SandboxFollow) goes to each run that is up, as the files that changed since
 * the services last got their files. Nothing else of the services is touched, and nothing is
 * restarted here.
 *
 * The record of what the services have is kept in memory, per run: for each path, the stat and
 * the hash of the file the services got, or ABSENT once its deletion went out. A file whose stat
 * did not change, and whose mtime is not recent, is not read at all. A run without a record (the
 * server started since it did) gets every file that differs from the commit once: "the full set"
 * means exactly that. A run whose services failed to apply a batch loses its record, and the full
 * set is sent again after a backoff.
 */
export class SandboxSync {
  // per run, what the services have of each path they got (see the class comment)
  private readonly records = new Map<string, Map<string, Mark>>()
  // the sandbox of each run that was started here, for the retry of its failed batch
  private readonly sandboxes = new Map<string, string>()
  // per run, the timer of its retry and how long the wait was
  private readonly retries = new Map<string, { timer: NodeJS.Timeout; delay: number }>()
  // the batches of each sandbox, one after another
  private readonly queues = new Map<string, Promise<void>>()
  // the batch of each sandbox that waits to start: it reads the files when it starts, so a
  // change that comes meanwhile is in it too
  private readonly waiting = new Map<string, Promise<void>>()
  // per run, the lines already logged: a path that is refused says so once
  private readonly logged = new Map<string, Set<string>>()

  constructor(private readonly options: SandboxSyncOptions) {}

  /**
   * A service run starts from a copy of the files now: what differs from the commit in the copy
   * is what the services have from the start, and what a later change has to include.
   */
  async started(run: Run): Promise<void> {
    if (run.source.type !== 'sandbox') {
      return
    }
    this.sandboxes.set(run.id, run.source.id)
    const files = this.options.files(run.owner, run.source.id)
    const record = new Map<string, Mark>()
    const paths = (await this.changedPaths(files)).filter((path) => !unsafePath(path))
    const looked = await mapLimit(paths, READ_CONCURRENCY, (path) => this.look(files, path, undefined, () => undefined))
    for (const item of looked) {
      if (item.kind === 'same') {
        record.set(item.path, item.mark)
      } else if (item.kind === 'changed') {
        record.set(item.path, item.mark)
      } else if (item.kind === 'gone') {
        record.set(item.path, ABSENT)
      }
    }
    this.records.set(run.id, record)
  }

  // A run that ended: nothing is synced for it any more, and its retry is stopped
  async forget(run: string): Promise<void> {
    this.records.delete(run)
    this.sandboxes.delete(run)
    this.logged.delete(run)
    this.clearRetry(run)
  }

  /**
   * The services of a run did not apply the last batch: its record goes, and the full set is sent
   * again after a backoff (1 s, doubled on each failure up to 10 s).
   */
  failed(run: string): void {
    this.records.delete(run)
    const sandbox = this.sandboxes.get(run)
    if (sandbox === undefined) {
      return
    }
    const previous = this.retries.get(run)
    const delay = previous ? Math.min(previous.delay * 2, RETRY_MAX_MS) : RETRY_MIN_MS
    if (previous) {
      clearTimeout(previous.timer)
    }
    const timer = setTimeout(() => void this.follow(sandbox), delay)
    timer.unref?.()
    this.retries.set(run, { timer, delay })
  }

  // Stops the retries: nothing is sent after the server closes
  close(): void {
    for (const { timer } of this.retries.values()) {
      clearTimeout(timer)
    }
    this.retries.clear()
  }

  private clearRetry(run: string): void {
    const retry = this.retries.get(run)
    if (retry) {
      clearTimeout(retry.timer)
      this.retries.delete(run)
    }
  }

  // The batch of changes of a sandbox, after the ones before it. One that waits already has the
  // newest files when it starts, so a second one is not queued behind it.
  follow(sandbox: string): Promise<void> {
    const waiting = this.waiting.get(sandbox)
    if (waiting) {
      return waiting
    }
    const previous = this.queues.get(sandbox) ?? Promise.resolve()
    const next: Promise<void> = previous
      .then(() => {
        this.waiting.delete(sandbox)
        return this.sync(sandbox)
      })
      .catch((e) => this.log(`sync sandbox ${sandbox}: ${getErrorMessage(e)}`))
    this.waiting.set(sandbox, next)
    this.queues.set(sandbox, next)
    void next.then(() => {
      if (this.queues.get(sandbox) === next) {
        this.queues.delete(sandbox)
      }
    })
    return next
  }

  private async sync(sandbox: string): Promise<void> {
    const runs = this.options.upOn(sandbox)
    if (runs.length === 0) {
      return
    }
    // the files of a sandbox are one owner's: a run of another owner would read them as theirs
    const [{ owner }] = runs
    if (runs.some((run) => run.owner.iss !== owner.iss || run.owner.sub !== owner.sub)) {
      throw new Error(`the service runs on ${sandbox} have more than one owner, their changes are not synced`)
    }
    const files = this.options.files(owner, sandbox)
    const changed = await this.changedPaths(files)
    for (const run of runs) {
      await this.sendTo(run, sandbox, files, changed)
    }
  }

  /**
   * Sends the batch of one run: the paths that changed since the record of the run (or, without
   * one, the paths that differ from the commit). A batch over the caps goes in parts, one after the
   * other. The record moves on for each part the services took; a part they refuse is in the next
   * batch.
   */
  private async sendTo(run: Run, sandbox: string, files: SandboxFiles, changed: string[]): Promise<void> {
    const record = this.records.get(run.id) ?? new Map<string, Mark>()
    this.records.set(run.id, record)
    const say = (line: string) => this.logOnce(run.id, line)
    const candidates = [...new Set([...changed, ...record.keys()])].filter((path) => {
      const problem = unsafePath(path)
      if (problem) {
        say(`skipped ${JSON.stringify(path)} of the sandbox: ${problem}`)
        record.delete(path)
      }
      return !problem
    })
    const writes: (FileMark & { path: string; content: Buffer })[] = []
    const gone: string[] = []
    const looked = await mapLimit(candidates, READ_CONCURRENCY, (path) => this.look(files, path, record.get(path), say))
    for (const item of looked) {
      if (item.kind === 'refused') {
        // not in the record: the next batch that has it sends it again
        record.delete(item.path)
      } else if (item.kind === 'same') {
        record.set(item.path, item.mark)
      } else if (item.kind === 'gone') {
        gone.push(item.path)
      } else {
        writes.push({ ...item.mark, path: item.path, content: item.content })
      }
    }
    const parts = partition(writes)
    if (parts.length > 1) {
      say(`the changes of ${sandbox} are more than a batch takes, ${run.id} gets them in ${parts.length} parts`)
    }
    // the gone paths go with the first part; with no file written, they go alone
    const batches = parts.length > 0 ? parts : [[]]
    for (const [index, part] of batches.entries()) {
      const removed = index === 0 ? gone : []
      if (part.length + removed.length === 0) {
        continue
      }
      const changes: FileChanges = {
        archive: tarFiles(
          part.map((write) => ({
            path: write.path,
            mode: write.exec ? 0o755 : 0o644,
            content: write.content,
            mtime: mtimeOf(write.modifiedAt),
          }))
        ),
        written: part.map((write) => write.path),
        deleted: removed,
        restart: false,
      }
      if (!this.options.send(run.id, changes)) {
        return
      }
      for (const write of part) {
        record.set(write.path, { size: write.size, modifiedAt: write.modifiedAt, exec: write.exec, hash: write.hash })
      }
      // a deletion stays in the record as ABSENT: git lists a deleted file until it is committed,
      // and a deletion that is not recorded would be sent again on every sync
      for (const path of removed) {
        record.set(path, ABSENT)
      }
      // a batch went: the next failure starts the backoff again
      this.clearRetry(run.id)
    }
  }

  /**
   * What a path of the sandbox is, against what the services have of it (`known`). A file whose
   * size, mtime and exec bit are the ones the services have, and whose mtime is not racy, is the
   * same without a read. Otherwise its content is read once and hashed, and the read is kept for
   * the entry of the batch.
   */
  private async look(
    files: SandboxFiles,
    path: string,
    known: Mark | undefined,
    say: (line: string) => void
  ): Promise<Looked> {
    let stat
    try {
      stat = await files.stat(path)
    } catch (e) {
      say(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
      return { path, kind: 'refused' }
    }
    if (stat?.type !== 'file') {
      return known === ABSENT ? { path, kind: 'same', mark: ABSENT } : { path, kind: 'gone' }
    }
    if (stat.size > MAX_FILE_BYTES) {
      say(`refused ${JSON.stringify(path)} of the sandbox: it is over ${MAX_FILE_BYTES} bytes`)
      return { path, kind: 'refused' }
    }
    if (
      known !== undefined &&
      known !== ABSENT &&
      known.size === stat.size &&
      known.modifiedAt === stat.modifiedAt &&
      known.exec === stat.exec &&
      !racy(stat.modifiedAt)
    ) {
      return { path, kind: 'same', mark: known }
    }
    let read: { content: Buffer; sha256?: string } | undefined
    try {
      read = await this.readOf(files, path)
    } catch (e) {
      say(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
      return { path, kind: 'refused' }
    }
    if (read === undefined || read.content.length > MAX_FILE_BYTES) {
      say(`refused ${JSON.stringify(path)} of the sandbox: it is over ${MAX_FILE_BYTES} bytes`)
      return { path, kind: 'refused' }
    }
    const mark: FileMark = {
      size: stat.size,
      modifiedAt: stat.modifiedAt,
      exec: stat.exec,
      hash: read.sha256 ?? createHash('sha256').update(read.content).digest('hex'),
    }
    if (known !== undefined && known !== ABSENT && known.hash === mark.hash && known.exec === mark.exec) {
      return { path, kind: 'same', mark }
    }
    return { path, kind: 'changed', mark, content: read.content }
  }

  // logs a line of a run once: a path that stays refused is not said again on every sync
  private logOnce(run: string, line: string): void {
    const lines = this.logged.get(run) ?? new Set<string>()
    this.logged.set(run, lines)
    if (!lines.has(line)) {
      lines.add(line)
      this.log(line)
    }
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  /**
   * The content of a file of the sandbox, read whole, with its hash when the files give one.
   * Undefined for a file that is over the cap at open: its stream is destroyed, and nothing is
   * read into memory.
   */
  private async readOf(files: SandboxFiles, path: string): Promise<{ content: Buffer; sha256?: string } | undefined> {
    const raw = await files.raw(path)
    if (raw.content) {
      return { content: raw.content, sha256: raw.sha256 }
    }
    raw.stream?.destroy()
    return undefined
  }

  private async changedPaths(files: SandboxFiles): Promise<string[]> {
    const paths = new Set<string>()
    for (const change of await files.changes()) {
      paths.add(change.path)
      if (change.from) {
        paths.add(change.from)
      }
    }
    return [...paths]
  }
}
