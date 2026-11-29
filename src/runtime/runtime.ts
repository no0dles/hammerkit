import { Environment } from '../executer/environment'
import { CacheState } from '../executer/scheduler/enqueue-next'
import { State } from '../executer/state'

export interface ExecuteOptions<S> {
  cache: CacheState
  stateKey: string
  abort: AbortSignal
  state: State<S>
  daemon: boolean
  // publish service ports on the host: on `up`, or when a local task (which
  // reaches services through the host) needs the service
  publishPorts: boolean
  // wait for the healthcheck before the service counts as running; off only
  // for `up --wait start` on services nothing else in the run needs
  waitForReady: boolean
  // told whether the quota of the namespace refuses the task's pod now, each time that
  // changes: the run then holds back tasks less urgent than it (see ProcessManager)
  onQuotaRefused?: (refused: boolean) => void
}

export interface ArchiveOptions {
  // the state the archived outputs are of, the one the work ran at
  stateKey?: string
  // the paths of the outputs to archive, every one when left out
  only?: string[]
}

// An archive a runtime wrote: the file, and the folder its entries are relative to, so that
// `relative(root, output path)` is the entry of the output in it.
export interface ArchiveWritten {
  filename: string
  root: string
}

// The files of a sandbox that changed while a service run that is up runs from it: `archive`
// is a tar of each file that is there now, at its path (`written` lists them), and `deleted`
// lists the paths that are gone. `restart`: the service starts again with the files after the sync.
export interface FileChanges {
  archive: Buffer
  written: string[]
  deleted: string[]
  restart: boolean
}

export interface WorkRuntime<S> {
  // a service of a service run that can take changed files of its sandbox (FileChanges); the
  // runtimes that can't have none
  syncFiles?(changes: FileChanges): Promise<void>
  initialize(item: State<S>): Promise<void>
  remove(environment: Environment): Promise<void>
  execute(environment: Environment, options: ExecuteOptions<S>): Promise<void>
  stop(): Promise<void>
  // Writes an archive of the outputs of the item into `path`, and says each one it wrote.
  archive(environment: Environment, path: string, options?: ArchiveOptions): Promise<ArchiveWritten[]>
  // `stateKey`: the state the restored outputs are of, when the cache says
  restore(environment: Environment, path: string, stateKey?: string): Promise<void>
  currentStateKey(environment: Environment): Promise<string | null>
}
