import { createWriteStream } from 'fs'
import { chmod, mkdir, readdir, rm, stat as statPath, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { pipeline } from 'stream/promises'
import type { FileChanges } from '../runtime/runtime'
import { getErrorMessage } from '../log'
import type { SandboxFiles } from './sandbox-files'
import type { Run } from './runs'

// the most bytes of files one batch stages; a larger change is not synced, and the log says so
export const MAX_BATCH_BYTES = 128 * 1024 * 1024
// the most files one batch stages
export const MAX_BATCH_FILES = 10_000
// how deep a walk of the files of a sandbox goes (the API takes at most this)
const WALK_DEPTH = 64
// how long a sync waits before it is tried again while a run has a batch its worker did not
// apply: the first wait, doubled on each try up to RETRY_MAX_MS
const RETRY_MS = 500
const RETRY_MAX_MS = 10_000
// a batch staged that long ago and still not applied is stuck: it is removed, and sent again
const PENDING_MAX_MS = 5 * 60 * 1000

/**
 * How long the next retry of a sync waits, after one that waited `previous` ms (undefined for
 * the first): `base` at first, then doubled up to RETRY_MAX_MS.
 */
export function nextRetryMs(previous: number | undefined, base: number): number {
  return previous === undefined ? Math.min(base, RETRY_MAX_MS) : Math.min(previous * 2, RETRY_MAX_MS)
}

// a batch with more than MAX_BATCH_BYTES or MAX_BATCH_FILES is not staged at all
class BatchTooLargeError extends Error {
  constructor() {
    super(
      `the changes are more than ${MAX_BATCH_FILES} files or ${MAX_BATCH_BYTES} bytes, the services keep their files`
    )
  }
}

export interface SandboxSyncOptions {
  // the files of a sandbox, as its owner sees them
  files(owner: Run['owner'], sandbox: string): SandboxFiles
  // the service runs of a sandbox that take its changes
  upOn(sandbox: string): Run[]
  // hands the changes to the services of a run; false when they can not take them
  send(run: string, changes: FileChanges): boolean
  // the folder of the server where the batches are staged: one folder per run, one per batch
  stagingRoot: string
  // how long a sync waits before it tries again, while a run has a batch it did not apply yet
  retryMs?: number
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

/**
 * Keeps the services of the service runs on a sandbox in step with its files. Each change of the
 * sandbox (batched by SandboxFollow) goes to each run that is up, as the files that changed: the
 * ones that differ from the commit now, and the ones that differed when the services last got
 * their files, which may be back at the commit by now. A run without that record (the server
 * started since it did) gets every file of the sandbox once. Nothing else of the services is
 * touched, and nothing is restarted here.
 */
export class SandboxSync {
  // per run, the paths that may differ from the commit since the services last got the files
  private readonly differing = new Map<string, Set<string>>()
  // the batches of each sandbox, one after another
  private readonly queues = new Map<string, Promise<void>>()
  // the batch of each sandbox that waits to start: it reads the files when it starts, so a
  // change that comes meanwhile is in it too
  private readonly waiting = new Map<string, Promise<void>>()
  private batch = 0
  // the retry of a sandbox's sync that waits for a batch a run did not apply yet, and how long
  // the last one waited
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly retryDelays = new Map<string, number>()
  // the runs that were told their changed files are over the cap, once each
  private readonly overCap = new Set<string>()

  constructor(private readonly options: SandboxSyncOptions) {}

  /**
   * A service run starts from a copy of the files now: what differs from the commit in the copy
   * is what the services have from the start, and what a later change has to include.
   */
  async started(run: Run): Promise<void> {
    if (run.source.type !== 'sandbox') {
      return
    }
    this.differing.set(run.id, await this.changedOf(this.options.files(run.owner, run.source.id)))
  }

  // Stops the retries of the syncs that wait for a batch to be applied: nothing is synced after it
  close(): void {
    for (const timer of this.retries.values()) {
      clearTimeout(timer)
    }
    this.retries.clear()
    this.retryDelays.clear()
  }

  // A run that ended: nothing is synced for it any more, and what was staged for it goes
  async forget(run: string): Promise<void> {
    this.differing.delete(run)
    for (const key of [...this.overCap]) {
      if (key.startsWith(`${run}/`)) {
        this.overCap.delete(key)
      }
    }
    await this.remove(join(this.options.stagingRoot, run))
  }

  /**
   * At server start: what a server that stopped staged is no batch of any run now, so the
   * staging folder goes.
   */
  async sweep(): Promise<void> {
    await this.remove(this.options.stagingRoot)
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
    const changed = await this.changedOf(files)
    for (const run of runs) {
      const known = this.differing.get(run.id)
      if (await this.pending(run.id)) {
        // the worker has not applied the last batch of the run: these paths go with the next one
        if (known) {
          this.differing.set(run.id, new Set([...known, ...changed]))
        }
        this.retryLater(sandbox)
        continue
      }
      await this.sendTo(run, sandbox, files, known, changed)
    }
  }

  /**
   * Whether the worker of a run has not applied a batch yet: the worker removes a batch once it
   * applied it. A batch staged longer than PENDING_MAX_MS ago is stuck (a worker that failed to
   * remove it): it is removed here, and the changes are sent again with a fresh batch.
   */
  private async pending(run: string): Promise<boolean> {
    const folder = join(this.options.stagingRoot, run)
    let pending = false
    for (const batch of await readdir(folder).catch(() => [] as string[])) {
      const path = join(folder, batch)
      const modified = await statPath(path).then(
        (found) => found.mtimeMs,
        () => Date.now()
      )
      if (Date.now() - modified > PENDING_MAX_MS) {
        this.log(`the batch ${batch} of ${run} was not applied in five minutes, it is removed and sent again`)
        await this.remove(path)
      } else {
        pending = true
      }
    }
    return pending
  }

  // Tries the sync of a sandbox again later, once: the batch of a run that is pending goes then.
  // Each try waits longer than the one before, up to RETRY_MAX_MS, until a batch is sent.
  private retryLater(sandbox: string): void {
    if (this.retries.has(sandbox)) {
      return
    }
    const delay = nextRetryMs(this.retryDelays.get(sandbox), this.options.retryMs ?? RETRY_MS)
    this.retryDelays.set(sandbox, delay)
    const timer = setTimeout(() => {
      this.retries.delete(sandbox)
      void this.follow(sandbox)
    }, delay)
    timer.unref?.()
    this.retries.set(sandbox, timer)
  }

  // Says once per run and kind that its changed files are over the cap
  private logOverCap(run: string, kind: 'more' | 'alone', line: string): void {
    const key = `${run}/${kind}`
    if (!this.overCap.has(key)) {
      this.overCap.add(key)
      this.log(line)
    }
  }

  /**
   * Stages and sends the batch of one run. Without a record of what the services have, every
   * file of the sandbox goes. A batch over the caps is not staged: then only the changed paths
   * go, which may leave a file reverted to the commit stale, and they are the record from now.
   */
  private async sendTo(
    run: Run,
    sandbox: string,
    files: SandboxFiles,
    known: Set<string> | undefined,
    changed: Set<string>
  ): Promise<void> {
    // no record of what the services have: every file may differ from what they got
    let paths = known ? new Set([...known, ...changed]) : new Set([...(await this.allFiles(files)), ...changed])
    let changes: FileChanges | undefined
    try {
      changes = await this.stage(run.id, files, [...paths])
    } catch (e) {
      if (!(e instanceof BatchTooLargeError)) {
        this.log(`the changes of ${sandbox} are not synced to ${run.id}: ${getErrorMessage(e)}`)
        return
      }
      this.logOverCap(
        run.id,
        'more',
        `the files of ${sandbox} are more than a batch takes, ${run.id} gets the changed files only: a file reverted to the commit may be stale`
      )
      paths = changed
      try {
        changes = await this.stage(run.id, files, [...paths])
      } catch (again) {
        if (!(again instanceof BatchTooLargeError)) {
          this.log(`the changes of ${sandbox} are not synced to ${run.id}: ${getErrorMessage(again)}`)
          return
        }
        // the changed files alone are over the cap: they are the record from now, and nothing is sent
        this.logOverCap(
          run.id,
          'alone',
          `the changed files of ${sandbox} alone are more than a batch takes: ${run.id} gets none of them, they are its baseline`
        )
        this.differing.set(run.id, changed)
        return
      }
    }
    if (!changes) {
      this.differing.set(run.id, changed)
      return
    }
    if (this.options.send(run.id, changes)) {
      this.differing.set(run.id, changed)
      // a batch went: the next wait starts short again
      this.retryDelays.delete(sandbox)
    } else {
      // the services did not take them: the next batch has them still
      this.differing.set(run.id, paths)
      await this.remove(dirname(changes.dir))
    }
  }

  private log(line: string): void {
    this.options.log?.(line)
  }

  private async remove(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true }).catch((e) =>
      this.log(`the staged changes in ${path} could not be removed: ${getErrorMessage(e)}`)
    )
  }

  private async changedOf(files: SandboxFiles): Promise<Set<string>> {
    const paths = new Set<string>()
    for (const change of await files.changes()) {
      paths.add(change.path)
      if (change.from) {
        paths.add(change.from)
      }
    }
    return paths
  }

  // every file of the sandbox, page by page
  private async allFiles(files: SandboxFiles): Promise<string[]> {
    const paths: string[] = []
    let cursor: string | undefined
    do {
      const page = await files.tree({ depth: WALK_DEPTH, limit: 1000, cursor })
      for (const entry of page.entries) {
        if (entry.type === 'file') {
          paths.push(entry.path)
        }
      }
      cursor = page.truncated && page.cursor ? page.cursor : undefined
    } while (cursor)
    return paths
  }

  /**
   * Writes the files of `paths` that are there now into a folder of the batch, and says which
   * paths are gone. A path that is unsafe, or whose file can not be read, is skipped and logged;
   * the rest is synced. Undefined when none of the paths is left to say. Throws when the batch is
   * too large, before anything is written: the sizes are summed first.
   */
  private async stage(run: string, files: SandboxFiles, paths: string[]): Promise<FileChanges | undefined> {
    const writes: { path: string; exec: boolean }[] = []
    const deleted: string[] = []
    let bytes = 0
    for (const path of paths) {
      const problem = unsafePath(path)
      if (problem) {
        this.log(`skipped ${JSON.stringify(path)} of the sandbox: ${problem}`)
        continue
      }
      try {
        const stat = await files.stat(path)
        if (stat?.type !== 'file') {
          deleted.push(path)
          continue
        }
        bytes += stat.size
        writes.push({ path, exec: stat.exec })
      } catch (e) {
        this.log(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
      }
    }
    if (writes.length > MAX_BATCH_FILES || bytes > MAX_BATCH_BYTES) {
      throw new BatchTooLargeError()
    }
    const folder = join(this.options.stagingRoot, run, `${++this.batch}`)
    const dir = join(folder, 'files')
    const written: string[] = []
    try {
      for (const { path, exec } of writes) {
        try {
          const raw = await files.raw(path)
          const target = join(dir, path)
          await mkdir(dirname(target), { recursive: true })
          if (raw.content) {
            await writeFile(target, raw.content)
          } else if (raw.stream) {
            await pipeline(raw.stream, createWriteStream(target))
          }
          // the exec bit is kept: a script the services run is still executable after the sync
          await chmod(target, exec ? 0o755 : 0o644)
          written.push(path)
        } catch (e) {
          // a file that changed or can not be read: the next batch brings it
          this.log(`skipped ${JSON.stringify(path)} of the sandbox: ${getErrorMessage(e)}`)
        }
      }
      if (written.length + deleted.length === 0) {
        await this.remove(folder)
        return undefined
      }
      await mkdir(dir, { recursive: true })
      return { dir, written, deleted, restart: false }
    } catch (e) {
      await this.remove(folder)
      throw e
    }
  }
}
