import type { FileChanges } from '../runtime/runtime'
import { getErrorMessage } from '../log'
import { tarFiles, TarFile } from '../utils/tar-files'
import type { SandboxFiles } from './sandbox-files'
import type { Run } from './runs'

// the most bytes of files one part of a batch sends; a larger batch goes in several parts
export const MAX_BATCH_BYTES = 128 * 1024 * 1024
// the most files one part of a batch sends
export const MAX_BATCH_FILES = 10_000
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
 * control character (a newline in particular), an absolute path or a `.` or `..` segment is refused.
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
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) {
    return 'it has a . or .. segment'
  }
  return undefined
}

// what a path looks like to the services: its size, when it was written and its exec bit, or
// `absent` when it is gone. A file that is written again has another one.
function fingerprint(stat: { type: string; size: number; exec: boolean; modifiedAt: string } | undefined): string {
  return stat?.type === 'file' ? `${stat.size}:${stat.modifiedAt}:${stat.exec ? 'x' : '-'}` : ABSENT
}

// a file of a batch: its path, its exec bit, its size and what it is now
interface Written {
  path: string
  exec: boolean
  size: number
  fingerprint: string
}

/**
 * The files of a batch in parts, each under the caps (MAX_BATCH_FILES, MAX_BATCH_BYTES), in the
 * order they came. A file over the byte cap goes alone in its part: the parts are sent one after
 * another, so each stays under the cap in memory.
 */
function partition(writes: Written[]): Written[][] {
  const parts: Written[][] = []
  let part: Written[] = []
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

/**
 * Keeps the services of the service runs on a sandbox in step with its files. Each change of the
 * sandbox (batched by SandboxFollow) goes to each run that is up, as the files that changed since
 * the services last got their files: a file the services have is not sent again while it stays
 * the same. Nothing else of the services is touched, and nothing is restarted here.
 *
 * The record of what the services have is kept in memory, per run. A run without one (the server
 * started since it did) gets every file that differs from the commit once.
 */
export class SandboxSync {
  // per run, the fingerprint of each path the services last got, as far as this server knows
  private readonly records = new Map<string, Map<string, string>>()
  // the batches of each sandbox, one after another
  private readonly queues = new Map<string, Promise<void>>()
  // the batch of each sandbox that waits to start: it reads the files when it starts, so a
  // change that comes meanwhile is in it too
  private readonly waiting = new Map<string, Promise<void>>()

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
    for (const path of await this.changedPaths(files)) {
      record.set(path, fingerprint(await files.stat(path)))
    }
    this.records.set(run.id, record)
  }

  // A run that ended: nothing is synced for it any more
  async forget(run: string): Promise<void> {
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
   * other. The record moves on once the services took every part; a part they refuse, or a file
   * that can not be read, is in the next batch.
   */
  private async sendTo(run: Run, sandbox: string, files: SandboxFiles, changed: string[]): Promise<void> {
    const record = this.records.get(run.id)
    const candidates = new Set([...changed, ...(record?.keys() ?? [])])
    const fingerprints = new Map<string, string>()
    const writes: Written[] = []
    const deleted: string[] = []
    for (const path of candidates) {
      const problem = unsafePath(path)
      if (problem) {
        this.log(`skipped ${JSON.stringify(path)} of the sandbox: ${problem}`)
        continue
      }
      let stat
      try {
        stat = await files.stat(path)
      } catch (e) {
        this.log(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
        continue
      }
      const print = fingerprint(stat)
      if (record?.get(path) === print) {
        continue
      }
      fingerprints.set(path, print)
      if (stat?.type === 'file') {
        writes.push({ path, exec: stat.exec, size: stat.size, fingerprint: print })
      } else {
        deleted.push(path)
      }
    }
    const parts = partition(writes)
    if (parts.length > 1) {
      this.log(`the changes of ${sandbox} are more than a batch takes, ${run.id} gets them in ${parts.length} parts`)
    }
    // the gone paths go with the first part; with no file written, they go alone
    const batches = parts.length > 0 ? parts : [[]]
    for (const [index, part] of batches.entries()) {
      const entries: TarFile[] = []
      const sent: string[] = []
      for (const write of part) {
        try {
          entries.push({
            path: write.path,
            mode: write.exec ? 0o755 : 0o644,
            content: await this.contentOf(files, write.path),
          })
          sent.push(write.path)
        } catch (e) {
          // a file that changed or can not be read: the next batch brings it
          fingerprints.delete(write.path)
          this.log(`skipped ${JSON.stringify(write.path)} of the sandbox: ${getErrorMessage(e)}`)
        }
      }
      const gone = index === 0 ? deleted : []
      if (sent.length + gone.length === 0) {
        continue
      }
      const changes: FileChanges = { archive: tarFiles(entries), written: sent, deleted: gone, restart: false }
      if (!this.options.send(run.id, changes)) {
        return
      }
    }
    this.records.set(run.id, new Map([...(record ?? []), ...fingerprints]))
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
