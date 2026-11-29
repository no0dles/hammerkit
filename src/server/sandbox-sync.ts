import { createHash } from 'crypto'
import type { FileChanges } from '../runtime/runtime'
import { getErrorMessage } from '../log'
import { tarFiles, TarFile } from '../utils/tar-files'
import { MAX_FILE_BYTES, type SandboxFiles } from './sandbox-files'
import type { Run } from './runs'

// the most bytes of files one part of a batch sends; a larger batch goes in several parts
export const MAX_BATCH_BYTES = 16 * 1024 * 1024
// the most files one part of a batch sends
export const MAX_BATCH_FILES = 10_000
// how many files of a sandbox are read at once, while a batch is worked out
const READ_CONCURRENCY = 8
// what a path looks like to the services when it is gone
const ABSENT = 'absent'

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

/**
 * What a path looks like to the services, as the content it has: its length, its hash and its
 * exec bit. A file written again has another one, whatever its size or its mtime says.
 */
function printOf(content: Buffer, exec: boolean): string {
  return `${content.length}:${createHash('sha256').update(content).digest('hex')}:${exec ? 'x' : '-'}`
}

// a file of a batch: its path, its exec bit, its size on disk and what it is now (`print`;
// ABSENT when it is gone, undefined when it can not be sent)
interface Inspected {
  path: string
  exec: boolean
  size: number
  print?: string
}

/**
 * The files of a batch in parts, each under the caps (MAX_BATCH_FILES, MAX_BATCH_BYTES), in the
 * order they came. A file over the byte cap goes alone in its part: the parts are sent one after
 * another, so each stays under the cap in memory.
 */
function partition(writes: Inspected[]): Inspected[][] {
  const parts: Inspected[][] = []
  let part: Inspected[] = []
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
 * the services last got their files: a file the services have is not sent again while its content
 * stays the same. Nothing else of the services is touched, and nothing is restarted here.
 *
 * The record of what the services have is kept in memory, per run: the hash of each path they got,
 * and ABSENT for a path that is gone (a gone path leaves the record once its deletion went out). A
 * run without a record (the server started since it did) gets every file that differs from the
 * commit once: "the full set" means exactly that. A run whose services failed to apply a batch
 * loses its record too, so the next sync sends the full set again.
 */
export class SandboxSync {
  // per run, the print of each path the services last got, as far as this server knows
  private readonly records = new Map<string, Map<string, string>>()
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
    const files = this.options.files(run.owner, run.source.id)
    const record = new Map<string, string>()
    const paths = (await this.changedPaths(files)).filter((path) => !unsafePath(path))
    for (const item of await mapLimit(paths, READ_CONCURRENCY, (path) =>
      this.inspect(files, path, (line) => this.log(line))
    )) {
      if (item.print !== undefined) {
        record.set(item.path, item.print)
      }
    }
    this.records.set(run.id, record)
  }

  // A run that ended: nothing is synced for it any more
  async forget(run: string): Promise<void> {
    this.records.delete(run)
    this.logged.delete(run)
  }

  /**
   * The services of a run did not apply the last batch: its record goes, so the next sync sends
   * every file that differs from the commit.
   */
  failed(run: string): void {
    this.records.delete(run)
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
    const record = this.records.get(run.id) ?? new Map<string, string>()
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
    const writes: Inspected[] = []
    const gone: string[] = []
    for (const item of await mapLimit(candidates, READ_CONCURRENCY, (path) => this.inspect(files, path, say))) {
      if (item.print === undefined) {
        // refused: it is not in the record, so the next batch that has it sends it again
        record.delete(item.path)
      } else if (item.print === record.get(item.path)) {
        continue
      } else if (item.print === ABSENT) {
        // a path with no record may still be in the services (the commit has it, or a record
        // was dropped): its deletion goes out
        gone.push(item.path)
      } else {
        writes.push(item)
      }
    }
    const parts = partition(writes)
    if (parts.length > 1) {
      say(`the changes of ${sandbox} are more than a batch takes, ${run.id} gets them in ${parts.length} parts`)
    }
    // the gone paths go with the first part; with no file written, they go alone
    const batches = parts.length > 0 ? parts : [[]]
    for (const [index, part] of batches.entries()) {
      const entries: TarFile[] = []
      const sent: Inspected[] = []
      for (const write of part) {
        let content: Buffer
        try {
          content = await this.contentOf(files, write.path)
        } catch (e) {
          // a file that changed or can not be read: the next batch brings it
          say(`skipped ${JSON.stringify(write.path)} of the sandbox: ${getErrorMessage(e)}`)
          continue
        }
        if (content.length > MAX_FILE_BYTES) {
          say(`refused ${JSON.stringify(write.path)} of the sandbox: it grew over ${MAX_FILE_BYTES} bytes`)
          record.delete(write.path)
          continue
        }
        entries.push({ path: write.path, mode: write.exec ? 0o755 : 0o644, content })
        sent.push(write)
      }
      const removed = index === 0 ? gone : []
      if (sent.length + removed.length === 0) {
        continue
      }
      const changes: FileChanges = {
        archive: tarFiles(entries),
        written: sent.map((write) => write.path),
        deleted: removed,
        restart: false,
      }
      if (!this.options.send(run.id, changes)) {
        return
      }
      for (const write of sent) {
        record.set(write.path, write.print ?? ABSENT)
      }
      // a deletion stays in the record as ABSENT: git lists a deleted file until it is committed,
      // and a deletion that is not recorded would be sent again on every sync
      for (const path of removed) {
        record.set(path, ABSENT)
      }
    }
  }

  /**
   * What a path of the sandbox is now: its print, or ABSENT when it is gone (a path that is not a
   * file counts as gone). Undefined print when it is refused (over the cap) or can not be read.
   */
  private async inspect(files: SandboxFiles, path: string, say: (line: string) => void): Promise<Inspected> {
    let stat
    try {
      stat = await files.stat(path)
    } catch (e) {
      say(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
      return { path, exec: false, size: 0, print: undefined }
    }
    if (stat?.type !== 'file') {
      return { path, exec: false, size: 0, print: ABSENT }
    }
    if (stat.size > MAX_FILE_BYTES) {
      say(`refused ${JSON.stringify(path)} of the sandbox: it is over ${MAX_FILE_BYTES} bytes`)
      return { path, exec: stat.exec, size: stat.size, print: undefined }
    }
    try {
      const content = await this.contentOf(files, path)
      if (content.length > MAX_FILE_BYTES) {
        say(`refused ${JSON.stringify(path)} of the sandbox: it is over ${MAX_FILE_BYTES} bytes`)
        return { path, exec: stat.exec, size: stat.size, print: undefined }
      }
      return { path, exec: stat.exec, size: stat.size, print: printOf(content, stat.exec) }
    } catch (e) {
      say(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
      return { path, exec: stat.exec, size: stat.size, print: undefined }
    }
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

  // the content of a file of the sandbox, read whole
  private async contentOf(files: SandboxFiles, path: string): Promise<Buffer> {
    const raw = await files.raw(path)
    if (raw.content) {
      return raw.content
    }
    const chunks: Buffer[] = []
    for await (const chunk of raw.stream as AsyncIterable<Buffer>) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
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
