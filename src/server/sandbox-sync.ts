import { createWriteStream } from 'fs'
import { mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'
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
  log?(line: string): void
}

/**
 * Why a path of the sandbox can not be a path of a service's folder, or none. A name with a
 * control character (a newline in particular), an absolute path or a `..` segment is refused.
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
  if (path.split('/').some((segment) => segment === '..')) {
    return 'it has a .. segment'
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

  // A run that ended: nothing is synced for it any more, and what was staged for it goes
  async forget(run: string): Promise<void> {
    this.differing.delete(run)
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
    let everything: string[] | undefined
    for (const run of runs) {
      let paths: Set<string>
      if (this.differing.has(run.id)) {
        paths = new Set([...(this.differing.get(run.id) ?? []), ...changed])
      } else {
        // no record of what the services have: every file may differ from what they got
        everything ??= await this.allFiles(files)
        paths = new Set([...everything, ...changed])
      }
      let changes: FileChanges | undefined
      try {
        changes = await this.stage(run.id, files, [...paths])
      } catch (e) {
        // what is staged is removed: the next batch brings these paths again
        this.log(`the changes of ${sandbox} are not synced to ${run.id}: ${getErrorMessage(e)}`)
        continue
      }
      if (!changes) {
        this.differing.set(run.id, changed)
        continue
      }
      if (this.options.send(run.id, changes)) {
        this.differing.set(run.id, changed)
      } else {
        // the services did not take them: the next batch has them still
        this.differing.set(run.id, paths)
        await this.remove(join(changes.dir, '..'))
      }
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
   * the rest is synced. Undefined when none of the paths is left to say. Throws, with the folder
   * removed, when the batch is too large.
   */
  private async stage(run: string, files: SandboxFiles, paths: string[]): Promise<FileChanges | undefined> {
    const folder = join(this.options.stagingRoot, run, `${++this.batch}`)
    const dir = join(folder, 'files')
    const written: string[] = []
    const deleted: string[] = []
    let bytes = 0
    try {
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
          if (bytes > MAX_BATCH_BYTES || written.length >= MAX_BATCH_FILES) {
            throw new BatchTooLargeError()
          }
          const raw = await files.raw(path)
          const target = join(dir, path)
          await mkdir(join(target, '..'), { recursive: true })
          if (raw.content) {
            await writeFile(target, raw.content)
          } else if (raw.stream) {
            await pipeline(raw.stream, createWriteStream(target))
          }
          written.push(path)
        } catch (e) {
          // a file that changed or can not be read: the next batch brings it
          if (e instanceof BatchTooLargeError) {
            throw e
          }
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
