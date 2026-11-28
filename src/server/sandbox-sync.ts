import { createWriteStream } from 'fs'
import { mkdir, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { pipeline } from 'stream/promises'
import type { FileChanges } from '../runtime/runtime'
import type { SandboxFiles } from './sandbox-files'
import type { Run } from './runs'

export interface SandboxSyncOptions {
  // the files of a sandbox, as its owner sees them
  files(owner: Run['owner'], sandbox: string): SandboxFiles
  // the service runs of a sandbox that are up
  upOn(sandbox: string): Run[]
  // hands the changes to the services of a run; false when they can not take them
  send(run: string, changes: FileChanges): boolean
  // the folder of the server where the batches of a run are staged, one folder per batch
  staging(run: string): string
  log?(line: string): void
}

/**
 * Keeps the services of the service runs on a sandbox in step with its files. Each change of the
 * sandbox (batched by SandboxFollow) is sent to each run that is up as the files that changed:
 * the ones that differ from the commit now, and the ones that differed when the services last
 * got their files, which may be back at the commit by now. Nothing else of the services is
 * touched, and nothing is restarted here.
 */
export class SandboxSync {
  // per run, the paths that may differ from the commit since the services last got the files
  private readonly differing = new Map<string, Set<string>>()
  // the batches of each sandbox, one after another
  private readonly queues = new Map<string, Promise<void>>()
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
    this.differing.set(run.id, await this.changed(run.owner, run.source.id))
  }

  // A run that ended: nothing is synced for it any more
  forget(run: string): void {
    this.differing.delete(run)
  }

  // The batch of changes of a sandbox, after the ones before it
  follow(sandbox: string): Promise<void> {
    const previous = this.queues.get(sandbox) ?? Promise.resolve()
    const next = previous
      .then(() => this.sync(sandbox))
      .catch((e) => this.options.log?.(`sync sandbox ${sandbox}: ${e instanceof Error ? e.message : String(e)}`))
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
    const files = this.options.files(runs[0].owner, sandbox)
    const changed = await this.changedOf(files)
    for (const run of runs) {
      const paths = new Set([...(this.differing.get(run.id) ?? []), ...changed])
      const changes = await this.stage(run.id, files, [...paths])
      if (!changes) {
        this.differing.set(run.id, changed)
        continue
      }
      if (this.options.send(run.id, changes)) {
        this.differing.set(run.id, changed)
      } else {
        // the services did not take them: the next batch has them still
        this.differing.set(run.id, paths)
      }
    }
  }

  private async changed(owner: Run['owner'], sandbox: string): Promise<Set<string>> {
    return this.changedOf(this.options.files(owner, sandbox))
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

  /**
   * Writes the files of `paths` that are there now into a folder of the batch, and says which
   * paths are gone. Undefined when none of the paths is left to say.
   */
  private async stage(run: string, files: SandboxFiles, paths: string[]): Promise<FileChanges | undefined> {
    const folder = join(this.options.staging(run), `${++this.batch}`)
    const dir = join(folder, 'files')
    const written: string[] = []
    const deleted: string[] = []
    for (const path of paths) {
      const stat = await files.stat(path)
      if (stat?.type !== 'file') {
        deleted.push(path)
        continue
      }
      const raw = await files.raw(path)
      const target = join(dir, path)
      await mkdir(dirname(target), { recursive: true })
      if (raw.content) {
        await writeFile(target, raw.content)
      } else if (raw.stream) {
        await pipeline(raw.stream, createWriteStream(target))
      }
      written.push(path)
    }
    if (written.length + deleted.length === 0) {
      return undefined
    }
    await mkdir(dir, { recursive: true })
    return { dir, written, deleted, restart: false }
  }
}
