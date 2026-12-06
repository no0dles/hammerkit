import { ChildProcess, spawn } from 'child_process'
import { createHash } from 'crypto'
import { isCheckRun } from './checks'
import { existsSync } from 'fs'
import { lstat, mkdir, rm, writeFile } from 'fs/promises'
import { dirname, join, relative, resolve, sep } from 'path'
import { createInterface } from 'readline'
import { isWithin } from '../includes/resolve-git-source'
import { SecretCatalog } from '../secrets/secret-catalog'
import { DefinitionStore } from './definitions'
import { checkoutRef, git } from './git-checkout'
import { RepoAccess } from './repo-access'
import {
  CLOSE_TIMEOUT,
  EndpointTarget,
  isDetached,
  Run,
  RunContext,
  RunEventData,
  RunExecutor,
  RunPhaseName,
} from './runs'
import { PlanContext, PlannedRun, planRun, refuseArguments } from './run-plan'
import { PlanPolicy } from './plan'
import { accountListOf, EntriesByAccount, entriesOf, entryRefusal } from '../secrets/entries'
import { FileChanges } from '../runtime/runtime'
import { SandboxRegistry } from './sandboxes'
import { SandboxAttachment, SandboxClaim } from './sandbox-storage'
import { NetworkSchema } from '../schema/network-schema'
import { cleanupTimeoutMs, WorkerInput, WorkerMessage } from './run-worker'
import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { toNetworkSchema } from '../planner/work-network'
import Dockerode from 'dockerode'
import { createDockerClient } from '../executer/execute-docker'
import { runPlanningEnvironment, withRunSource } from './run-source-environment'
import type { CachePushCredential } from '../cache/backends/registry/push-credentials'
import { ARTIFACTS_MANIFEST, ArtifactsManifest, LOCAL_TASKS_REFUSAL, refuseArtifacts } from './run-artifacts'

// `.git` as a file system may read it: any case, and a name Windows reads without its
// trailing dots and spaces, or by its short name
function isGitDirectory(segment: string): boolean {
  const name = segment.toLowerCase().replace(/[. ]+$/, '')
  return name === '.git' || name === 'git~1'
}

// A cancelled run gets this long to stop its tasks and remove its containers, after that
// its process is killed. A server without a store waits for it on close (CLOSE_TIMEOUT in
// runs.ts bounds only a server that detaches its runs)
const STOP_GRACE_MS = 15_000

// A run the server leaves to the next one gets this long to stop its tasks on this machine: the
// rest of what CLOSE_TIMEOUT gives it is for its execution to end (its directory, its volumes)
const DETACH_GRACE_MS = CLOSE_TIMEOUT - 5_000

// The worker's output is read until its stdio closes. After its exit that comes at once, unless a
// process of the run keeps the stdio open: it gets this long, then the wait ends with what the
// worker said. A worker that said its result and does not exit gets killed after RESULT_EXIT_MS.
const STDIO_CLOSE_MS = 2_000
const RESULT_EXIT_MS = 10_000

// what is kept of the error output of a process that died without saying why
const MAX_STDERR = 2 * 1024

/**
 * The command that starts the process of a run: `hammerkit server-run`, from the
 * build this module is part of. Only found next to a built `index.js`.
 */
export function defaultWorker(): string[] | undefined {
  const entry = resolve(__dirname, '..', 'index.js')
  return existsSync(entry) ? [process.execPath, entry, 'server-run'] : undefined
}

// What the owner of a run may read now, as the server answers it: undefined when nothing is refused
export type OwnerRefusal = (run: Run, entries: EntriesByAccount) => string | undefined

// What a run reads must be what it was admitted for. A run stored with its entries is checked against
// them. A run stored without them (submitted before its entries were stored) is checked against the
// account's own list and the refused refs, and then against its owner's lists as they are now, so that
// no list is skipped. Without any list this refuses nothing.
export function refuseUnadmittedEntries(
  run: Run,
  planned: PlannedRun,
  policy: PlanPolicy,
  ownerRefusal?: OwnerRefusal
): void {
  for (const [account, entries] of Object.entries(planned.entries)) {
    if (run.entries) {
      const notAdmitted = entries.filter((entry) => !entriesOf(run.entries, account).includes(entry))
      if (notAdmitted.length > 0) {
        throw new Error(`the run would read ${notAdmitted.join(', ')} as ${account}, which it was not admitted for`)
      }
      continue
    }
    // no patterns are said here: the caller may not see the account's list
    const own = accountListOf(policy.accountEntries, account)
    for (const entry of entries) {
      const refusal = entryRefusal({ account: own, caller: null }, account, entry)
      if (refusal) {
        throw new Error(refusal)
      }
    }
  }
  if (!run.entries && ownerRefusal) {
    const refusal = ownerRefusal(run, planned.entries)
    if (refusal) {
      throw new Error(refusal)
    }
  }
}

export interface HostExecutorOptions {
  definitions: DefinitionStore
  // how build files are read: the environment of a run, the accounts of the operator
  planning: PlanContext
  // what the owner of a run may read now, checked for a run stored without its entries
  ownerRefusal?: OwnerRefusal
  // the repositories runs get their code from
  repos: RepoAccess
  // where the working directory of each run is made
  directory: string
  // where the task caches are kept, one directory below it per source trust
  cache: string
  // the command that starts the process of a run, see defaultWorker
  worker?: string[]
  // the registry a run writes its cache to, and with which credential: set for a trusted run
  // only (cache-push.ts), null for any other, which then only reads the caches of its build file
  cachePush?: (run: Run) => CachePushCredential | null
  // the registry hosts a run may read its caches from, handed to its process (`cache.registries`)
  cacheRegistries?: string[]
  // the sandboxes runs may work on, and what such a run may do
  sandboxes?: SandboxRunOptions
  // where container tasks run when not on this machine's docker daemon
  placement?: RunPlacement
  // on this machine's docker daemon, the runtime a container that adds capabilities runs
  // in (`backend.capabilities.runtime`)
  capabilityRuntime?: string
  // a host whose local tasks run as the user of the server: they could write the store of the
  // outputs, so a run keeps none (LOCAL_TASKS_REFUSAL)
  localTasksOnHost?: boolean
  // the operator's log, which hears of a run directory that could not be removed
  log?: (line: string) => void
  // how long a cancelled run gets to stop before its process is killed
  stopGraceMs?: number
}

export interface SandboxRunOptions {
  registry: SandboxRegistry
  // the policy of a run on a sandbox: the runtimes of `sandboxes.runtimes`
  policy: PlanPolicy
  // the most open network a task or service of such a run gets
  network: NetworkSchema
  // a service run on a cluster is told before its copy of the files is taken, so the changes
  // of the sandbox from then on reach its services (SandboxSync)
  started?: (run: Run) => Promise<void>
  // a service run on a cluster is told when its execution ended, so what was kept for it goes
  ended?: (run: Run) => Promise<void>
  // a service run's process says a batch of the changes of its sandbox was not applied
  syncFailed?: (runId: string) => void
}

/**
 * Where the container tasks and services of a run execute when it is not this
 * machine (see KubernetesExecutor): `prepare` before the process of the run starts,
 * which says the cluster and namespace and the variables the process needs to reach
 * it, and `release` when it ended, whatever the outcome.
 */
export interface RunPlacement {
  prepare(
    run: Run,
    context: RunContext,
    // where the run works, and the claim its tasks mount for it on a sandbox
    work?: { root: string; claim?: SandboxClaim }
  ): Promise<{ kubernetes: WorkKubernetesEnvironment; env: NodeJS.ProcessEnv }>
  release(run: Run, context: RunContext): Promise<void>
}

// The cache a run shares with others is the one of its source: the runs of a repository
// share one, those of an upload or a sandbox only their owner's. Somebody who can only
// upload, or an agent on a sandbox, can not leave an entry for a run from a reviewed
// repository to find.
//
// A check on a sandbox runs on a copy of the files a commit of them would hold, so it is a
// run of the repository like a ref run of that commit, and shares its cache: what its
// owner may write in the sandbox is not part of it. It leaves entries a run from main can
// find, keyed by the files it ran on, as a ref run of a branch does: so only a caller who
// may push a branch of the repository and run from it may check (server.ts).
//
// An approved run on a sandbox runs on a copy of the approved files too, but its owner
// may not use its accounts without the approval: it has a cache of its own, so what the
// owner's other runs built from files nobody approved (ignored ones) is not restored in it.
export function cacheNamespace(run: Run): string {
  const repository = run.source.type === 'ref' || (run.source.type === 'sandbox' && run.source.check)
  const kind = repository
    ? 'ref'
    : run.source.type === 'sandbox' && (run.approvals?.length ?? 0) > 0
      ? 'approved'
      : run.source.type
  const key = repository
    ? `ref\0${(run.source as { repo: string }).repo}`
    : `${kind}\0${run.owner.iss}\0${run.owner.sub}`
  return `${kind}-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`
}

// The local cache of a run that pushes to a registry (ADR-0010). Only the runs that push write it,
// and a pushing run restores from it and from the registry, never from the cache the other runs of
// the repository share: what an untrusted run left there is no result to push.
export function pushCacheNamespace(run: Run): string {
  const key = `push\0${(run.source as { repo: string }).repo}`
  return `push-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`
}

// The docker volumes of a run's services are its caller's, within the cache's source trust:
// two callers of one repository share a cache, a task is keyed by what it reads, but not the
// data their services keep. A service run's are its own: they stay while it sleeps and go
// when it ends (removeServiceRunVolumes). They carry the server's key (see serviceRunScopes),
// so a server sweeps its own only, next to another one on the same docker.
export function volumeScope(run: Run, server = ''): string {
  if (run.up) {
    return `${serviceRunScopes(server)}${createHash('sha256').update(run.id).digest('hex').slice(0, 24)}`
  }
  const key = `${cacheNamespace(run)}\0${run.owner.iss}\0${run.owner.sub}`
  return `${run.source.type}-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`
}

// the start of the volume scopes of the service runs of a server, by the directory its runs
// work in
export function serviceRunScopes(server: string): string {
  return `up-${createHash('sha256').update(server).digest('hex').slice(0, 8)}-`
}

// the volume of a service of a service run, with the scope of its run (see scopeServiceVolumes)
const SERVICE_RUN_VOLUME = /^hammerkit-(up-[0-9a-f]{8}-[0-9a-f]{24})-/

/**
 * Removes the docker volumes of the services of service runs whose scope `remove` names: of
 * one run that ended, or at a start, of every run but those that sleep with their volumes.
 * One a container still uses stays, and is said.
 */
export async function removeServiceRunVolumes(
  docker: Dockerode,
  remove: (scope: string) => boolean,
  log: (line: string) => void
): Promise<string[]> {
  const listed = await docker.listVolumes({ filters: { name: ['hammerkit-up-'] } })
  const removed: string[] = []
  for (const volume of listed.Volumes ?? []) {
    const scope = SERVICE_RUN_VOLUME.exec(volume.Name)?.[1]
    if (!scope || !remove(scope)) {
      continue
    }
    try {
      await docker.getVolume(volume.Name).remove()
      removed.push(volume.Name)
    } catch (e) {
      log(`the volume ${volume.Name} could not be removed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return removed
}

/**
 * Runs the tasks of a run on this machine with the engine of `hammerkit run`, in a
 * process of its own.
 *
 * The working directory is made for the run and removed afterwards, or reported if it can
 * not be. Its build file is the published version the run is pinned to, written over the
 * code of the source, so the commands are the published ones whatever the source says. The process
 * starts with an environment the server builds: the variables `runs.env` lists, a home
 * directory that is the run's alone, and a cache directory per source trust. So what
 * the engine reads of its process (the docker host, the registry logins in the home
 * directory, the credentials of the operator) is what the operator gave runs and
 * nothing else. The cache is shared by the runs of the same source, a task is keyed by
 * its definition and sources and not by where they are.
 */
/**
 * What a line the worker of a run wrote on its standard output does: the message it carries goes
 * to the matching handler (a `sync-failed` one is told with the run's id). A line that is not a
 * message is not the run's, and is left alone.
 */
export function relayWorkerLine(
  line: string,
  runId: string,
  relay: {
    emit: (event: RunEventData) => void
    up?: (targets: EndpointTarget[]) => void
    syncFailed?: (runId: string) => void
    result: (message: Extract<WorkerMessage, { kind: 'result' }>) => void
  }
): void {
  try {
    const message = JSON.parse(line) as WorkerMessage
    if (message.kind === 'event') {
      relay.emit(message.event)
    } else if (message.kind === 'up') {
      relay.up?.(message.targets)
    } else if (message.kind === 'sync-failed') {
      relay.syncFailed?.(runId)
    } else if (message.kind === 'result') {
      relay.result(message)
    }
  } catch {
    // not ours: whatever else the process prints is not an event of the run
  }
}

// Signals the process group of a worker, which is started as one (`detached` on POSIX): what the
// worker started, and what it left running, is signalled with it. On Windows, the process alone.
export function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || process.platform === 'win32') {
    child.kill(signal)
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch (e) {
    // the group is gone already, or the process is not its leader any more: the process itself goes
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') {
      child.kill(signal)
    }
  }
}

export class HostExecutor implements RunExecutor {
  // the directories of the executions that run now
  private readonly directories = new Set<string>()
  // the processes of the runs that run now, by run id, while they take input
  private readonly children = new Map<string, ReturnType<typeof spawn>>()

  constructor(private readonly options: HostExecutorOptions) {}

  /**
   * Hands the changed files of a sandbox to the process of a service run that is up here, which
   * syncs them into its services (see run-worker). The archive goes in the line itself, so
   * nothing is staged on this server. False when no process of the run runs here.
   */
  syncChildFiles(runId: string, changes: FileChanges): boolean {
    const child = this.children.get(runId)
    if (!child?.stdin) {
      return false
    }
    child.stdin.write(`sync ${JSON.stringify({ ...changes, archive: changes.archive.toString('base64') })}\n`)
    return true
  }

  // the docker daemon the runs' services are on, as their processes reach it
  private docker(): Dockerode {
    return createDockerClient(this.options.planning.environment.processEnvs.DOCKER_HOST)
  }

  // the volumes of a service run's services, which its end removes
  private async removeVolumes(run: Run, context?: RunContext): Promise<void> {
    const scope = volumeScope(run, this.options.directory)
    const say = (text: string) => {
      this.options.log?.(`run=${run.id} ${text}`)
      context?.emit({ type: 'log', task: 'hammerkit', stream: 'stderr', text })
    }
    try {
      await removeServiceRunVolumes(this.docker(), (candidate) => candidate === scope, say)
    } catch (e) {
      say(`the volumes of the services could not be removed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /** A service run that slept with its volumes ended without waking: they go. */
  async forget(run: Run): Promise<void> {
    if (run.up && !this.options.placement) {
      await this.removeVolumes(run)
    }
  }

  /**
   * At the start of the server: the volumes of service runs go, but of those that sleep with
   * them. A server without docker has none.
   */
  restored(runs: Run[]): void {
    if (this.options.placement) {
      return
    }
    const own = serviceRunScopes(this.options.directory)
    const kept = new Set(runs.filter((run) => run.up).map((run) => volumeScope(run, this.options.directory)))
    const log = (line: string) => this.options.log?.(line)
    removeServiceRunVolumes(this.docker(), (scope) => scope.startsWith(own) && !kept.has(scope), log)
      .then((removed) => {
        if (removed.length > 0) {
          log(`removed ${removed.length} volumes of service runs from before the server started`)
        }
      })
      .catch((e) => {
        const code = (e as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ECONNREFUSED') {
          log(`the volumes of earlier service runs could not be removed: ${e instanceof Error ? e.message : e}`)
        }
      })
  }

  async execute(run: Run, context: RunContext): Promise<void> {
    const { definitions, planning, repos } = this.options
    const version = definitions.find(run.definition)
    const bundle = version ? await definitions.files(version) : undefined
    if (!version || !bundle) {
      throw new Error(`the build file ${run.definition} is no longer on this server`)
    }
    // pulled back after the run was accepted, while it waited for an approval or in the queue
    if (version.yanked) {
      throw new Error(
        `the build file ${run.definition} was yanked${version.yanked.reason ? `: ${version.yanked.reason}` : ''}`
      )
    }
    if (run.source.type === 'upload') {
      throw new Error('runs from an upload are not supported by this server yet, use a git ref')
    }
    const source = run.source
    const sandboxes = this.options.sandboxes
    if (source.type === 'sandbox' && !sandboxes) {
      throw new Error('this server keeps no sandboxes')
    }
    if (source.type === 'ref' && !repos.readable(source.repo)) {
      throw new Error(`this server can not read ${source.repo}, the operator lists it in sources`)
    }
    const worker = this.options.worker ?? defaultWorker()
    if (!worker) {
      throw new Error('this server has no command to start a run with, it needs to run from a built hammerkit')
    }

    // what was approved is what runs: the accounts are read again from the files with
    // the environment of the run, and the run may use no more than it was admitted for
    const policy = source.type === 'sandbox' && sandboxes ? sandboxes.policy : planning.policy
    const planned = await planRun(bundle, run, runPlanningEnvironment(planning.environment, run.source), policy)
    const extra = planned.accounts.filter((account) => !run.accounts.includes(account))
    if (extra.length > 0) {
      throw new Error(`the run would use ${extra.join(', ')}, which it was not admitted for`)
    }
    // what the run reads is what it was admitted for, see refuseUnadmittedEntries
    refuseUnadmittedEntries(run, planned, planning.policy, this.options.ownerRefusal)
    const refused = refuseArguments(run, planned.plan, policy)
    if (refused) {
      throw new Error(refused)
    }
    // the outputs of a run are not handed out when anything reads a credential, or when the
    // local tasks of this host could write them: then the run keeps none and says why
    const wanted = context.artifacts && !run.up ? context.artifacts : undefined
    const noArtifacts = wanted ? this.artifactsRefusal(planned.plan) : null
    const artifacts = noArtifacts ? undefined : wanted
    if (wanted && noArtifacts) {
      const manifest: ArtifactsManifest = { refused: noArtifacts, outputs: [], left: [] }
      await mkdir(wanted.directory, { recursive: true })
      await writeFile(join(wanted.directory, ARTIFACTS_MANIFEST), JSON.stringify(manifest))
      context.emit({ type: 'log', task: 'hammerkit', stream: 'stdout', text: `keeps no outputs: ${noArtifacts}` })
    }

    const abortCtrl = new AbortController()
    const abort = () => abortCtrl.abort()
    if (context.signal.aborted) {
      abort()
    }
    context.signal.addEventListener('abort', abort, { once: true })

    // a service run that moves executes beside itself, each in a directory of its own
    const root = this.directoryOf(run)
    let attachment: SandboxAttachment | undefined
    try {
      // The process of the run starts in the published files, which it reads its build files
      // from, and its tasks work on other files (`work`): a checkout, a sandbox or a copy of
      // one. The published files are a directory of the run no task mounts, so what the
      // process parses for each task it runs, and what the secret providers it starts read
      // of their directory, is what was published and never what a task wrote.
      const published = join(root, 'bundle')
      await mkdir(published, { recursive: true })
      await this.writeBundle(published, bundle.files)
      let input: Pick<WorkerInput, 'entry' | 'directory' | 'network' | 'sandboxNetwork'>
      let claim: SandboxClaim | undefined
      // the files the tasks work on
      let work: string
      const sourceStarted = new Date()
      // A check works on the files a push of the sandbox commits, copied out of it, and so
      // does a run that was approved: what was approved is those files, and the sandbox has
      // more (its ignored files, node_modules, outputs), which its owner and their runs write
      // while the run waits and runs.
      // A service run from a sandbox on a cluster gets a copy of the files too: its pods mount no
      // claim of the sandbox, and the files of later edits reach it by a move (RunRegistry.follow)
      const approved = (run.approvals?.length ?? 0) > 0
      const onCluster = !!run.up && !!this.options.placement
      const copied = source.type === 'sandbox' && (source.check || approved || onCluster)
      // (`source.type` again: TypeScript narrows `source` by it, not by `copied`)
      if (source.type === 'sandbox' && copied) {
        const { registry, network, started } = sandboxes as SandboxRunOptions
        const kind = source.check ? 'check' : approved ? 'approved run' : 'service run'
        if (onCluster) {
          // before the copy: a change from here on is one the services have not got
          await started?.(run)
        }
        const what = `the ${kind}`
        if (!source.check && approved) {
          // what was approved is what runs: the files may have changed since, by a run
          // before this one on the sandbox (the copy checks it again, under the sandbox's lock)
          const state = await registry.state(source.id, abortCtrl.signal)
          if (state.tree !== source.tree) {
            throw new Error(
              `the files of the sandbox ${source.id} changed since the run was approved, they are ${state.tree} now and were ${source.tree}, submit the run again`
            )
          }
        }
        work = join(root, 'source')
        try {
          await registry.exportTree(source.id, source.tree, work, abortCtrl.signal)
        } catch (e) {
          throw new Error(
            `the files of the sandbox ${source.id} could not be copied for ${what}, submit it again: ${
              e instanceof Error ? e.message : String(e)
            }`
          )
        }
        // a repository of its own, as a checkout of the commit is: the root of the project,
        // which the paths of the tasks' keys are relative to, is the one of git
        await git(['init', '--quiet', work], {}, abortCtrl.signal, `${what} of sandbox ${source.id}`, 'init')
        context.emit({
          type: 'log',
          task: 'hammerkit',
          stream: 'stdout',
          text: `${kind} of sandbox ${source.id} of ${source.repo}: files ${source.tree}, fetched at ${source.commit}`,
        })
        // the tasks see the published build files in place of the sandbox's own
        await this.writeBundle(work, bundle.files)
        input = {
          entry: join(published, version.entry),
          directory: { read: published, work },
          ...(planning.policy.network ? { network: toNetworkSchema(planning.policy.network) } : {}),
          sandboxNetwork: network,
        }
      } else if (source.type === 'ref') {
        work = join(root, 'source')
        const { repo, ref, commit: pinned } = source
        const credentials = await repos.credentials(repo)
        let commit: string
        try {
          // a woken service run starts the commit it started first, where the ref is now or not
          const fetched = run.wakes ? pinned : ref
          commit = await checkoutRef(repos.url(repo), fetched, work, credentials.env, abortCtrl.signal, pinned)
        } catch (e) {
          throw repos.scrub(e, credentials.values)
        }
        context.emit({ type: 'log', task: 'hammerkit', stream: 'stdout', text: `checked out ${repo} at ${commit}` })
        // the tasks see the published build files in place of the checkout's own
        await this.writeBundle(work, bundle.files)
        // what the version was checked against at publish holds while it runs too
        input = {
          entry: join(published, version.entry),
          directory: { read: published, work },
          ...(planning.policy.network ? { network: toNetworkSchema(planning.policy.network) } : {}),
        }
      } else {
        // a run its caller may run without an approval works on the sandbox itself, whose
        // own build files are just files
        const { registry, network } = sandboxes as SandboxRunOptions
        // read before the run attaches: until then the walk of the last run's measure holds
        const state = await registry.state(source.id, abortCtrl.signal)
        attachment = await registry.attach(source.id, join(root, 'sandbox'))
        work = attachment.directory
        claim = attachment.claim
        if (claim && !this.options.placement) {
          throw new Error(`the sandbox ${source.id} is a claim on a cluster, this server runs tasks on its own docker`)
        }
        context.emit({
          type: 'log',
          task: 'hammerkit',
          stream: 'stdout',
          text: `sandbox ${source.id} of ${source.repo} at ${state.commit}, files ${state.tree}${
            state.clean ? '' : ' with changes'
          }`,
        })
        input = {
          entry: join(published, version.entry),
          directory: { read: published, work },
          // the worker takes the lower of sandboxes.network and runs.network
          ...(planning.policy.network ? { network: toNetworkSchema(planning.policy.network) } : {}),
          sandboxNetwork: network,
        }
      }

      emitPhase(context, 'source', sourceStarted)

      const home = join(root, 'home')
      await mkdir(home, { recursive: true })
      // a run writes a registry cache only with the server's credential for it (ADR-0010); a run
      // that does has a local cache of its own, which no other run writes
      const push = this.options.cachePush?.(run) ?? null
      const cache = join(this.options.cache, push ? pushCacheNamespace(run) : cacheNamespace(run))
      await mkdir(cache, { recursive: true })
      const placement = this.options.placement
      const namespaceStarted = new Date()
      const placed = placement ? await placement.prepare(run, context, { root: work, claim }) : undefined
      if (placed) {
        emitPhase(context, 'namespace', namespaceStarted)
      }
      try {
        await this.runInProcess(
          worker,
          {
            ...input,
            tasks: run.tasks,
            options: run.options,
            ...(push ? { cachePush: push } : {}),
            cacheRegistries: this.options.cacheRegistries ?? [],
            // how long a cancel's cleanup of the run's commands may take, from the server's environment
            cleanupTimeoutMs: cleanupTimeoutMs(process.env.HAMMERKIT_CLEANUP_TIMEOUT_MS),
            accounts: run.accounts,
            // the entries the run was admitted for: what the secrets of its tasks may read (see ./entries)
            entries: run.entries ?? planned.entries,
            volumeScope: volumeScope(run, this.options.directory),
            ...(isCheckRun(run) ? { check: true } : {}),
            ...(context.durations ? { durations: context.durations } : {}),
            // the commands it started in a sandbox's runner; the logs of its pods go in the
            // cluster's environment (KubernetesExecutor)
            ...(context.resumed?.outputs ? { resumed: { outputs: context.resumed.outputs } } : {}),
            ...(artifacts ? { artifacts } : {}),
            catalog: planning.environment.hosted?.catalog as SecretCatalog,
            ...(run.up
              ? {
                  up: {
                    services: run.up.services,
                    endpoints: run.up.endpoints.map(({ service, port }) => ({ service, port })),
                    ...(run.up.restart ? { restart: run.up.restart } : {}),
                  },
                }
              : {}),
            ...(placed ? { kubernetes: placed.kubernetes } : {}),
            ...(!placed && this.options.capabilityRuntime ? { capabilityRuntime: this.options.capabilityRuntime } : {}),
          },
          published,
          { ...withRunSource(this.processEnvironment(home, cache), run.source), ...placed?.env },
          context,
          abortCtrl.signal,
          !!placed,
          run.id
        )
      } finally {
        if (placement && placed) {
          // a run that resumes with the next server finds its Jobs and services where they are
          if (!isDetached(context)) {
            await placement.release(run, context)
          }
        } else if (run.up && !context.keep?.()) {
          // the services are gone with the process, their volumes stay only while the run sleeps
          await this.removeVolumes(run, context)
        }
      }
    } finally {
      context.signal.removeEventListener('abort', abort)
      attachment?.release?.()
      if (run.up && this.options.placement) {
        await sandboxes?.ended?.(run)
      }
      await this.removeRunDirectory(run, root, context)
      this.directories.delete(root)
      if (source.type === 'sandbox') {
        // what the run wrote counts against the owner's limits, from their next run or create
        sandboxes?.registry.measure(source.id).catch(() => undefined)
      }
    }
  }

  // why a run keeps none of its outputs: a credential its tasks read, or local tasks on this host
  private artifactsRefusal(plan: Parameters<typeof refuseArtifacts>[0]): string | null {
    return this.options.localTasksOnHost ? LOCAL_TASKS_REFUSAL : refuseArtifacts(plan)
  }

  private directoryOf(run: Run): string {
    for (let execution = 1; ; execution++) {
      const root = join(this.options.directory, execution === 1 ? run.id : `${run.id}-${execution}`)
      if (!this.directories.has(root)) {
        this.directories.add(root)
        return root
      }
    }
  }

  // A task of the run may still hold a file of its directory for a moment after the run
  // ended, which Windows refuses to remove. A directory that stays is reported, to the run
  // by its error code and to the operator with its path; it does not change how the run ended.
  private async removeRunDirectory(run: Run, root: string, context: RunContext): Promise<void> {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    } catch (e) {
      const error = e as NodeJS.ErrnoException
      context.emit({
        type: 'log',
        task: 'hammerkit',
        stream: 'stderr',
        text: `the working directory of the run could not be removed: ${error.code ?? 'unknown error'}`,
      })
      this.options.log?.(`run=${run.id} could not remove its directory: ${error.message}`)
    }
  }

  // What the process of a run sees: the variables the operator listed, and a home
  // directory and cache that are the run's. The server's own are not in it.
  private processEnvironment(home: string, cache: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(this.options.planning.environment.processEnvs)) {
      if (value !== undefined) {
        env[key] = value
      }
    }
    env.HOME = home
    env.USERPROFILE = home
    env.APPDATA = join(home, 'AppData', 'Roaming')
    env.LOCALAPPDATA = join(home, 'AppData', 'Local')
    env.HAMMERKIT_DIR = cache
    return env
  }

  // Starts the process, hands it the run on its standard input and relays what it reports.
  // A cancelled run is told so on the standard input, the same on every platform, so the
  // engine stops its tasks and removes its containers; a signal on Windows would end the
  // process at once and leave its tasks running in the directory of the run. The process is
  // killed if it has not stopped after the grace period.
  // A run that the server leaves to the next one (RunContext.detached) and whose tasks are on
  // a cluster: the process is killed at once, so its Jobs and services stay. One whose tasks
  // are on this machine stops them as a cancel does, in less time.
  private runInProcess(
    command: string[],
    input: WorkerInput,
    cwd: string,
    env: NodeJS.ProcessEnv,
    context: RunContext,
    signal: AbortSignal,
    onCluster: boolean,
    runId: string
  ): Promise<void> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(command[0], command.slice(1), {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // its own process group on POSIX, so a kill reaches the children of the worker too
        detached: process.platform !== 'win32',
      })
      child.stdin.on('error', () => undefined)
      // the run first, so a cancel comes after it; kept open, it is how a cancel reaches the process
      child.stdin.write(`${JSON.stringify(input)}\n`)
      this.children.set(runId, child)
      let result: Extract<WorkerMessage, { kind: 'result' }> | undefined
      let stderr = ''
      let killTimer: NodeJS.Timeout | undefined
      let resultTimer: NodeJS.Timeout | undefined
      let stdioTimer: NodeJS.Timeout | undefined
      let finished = false
      const stop = () => {
        const detaching = isDetached(context)
        if (detaching && onCluster) {
          killGroup(child, 'SIGKILL')
          return
        }
        child.stdin.write('cancel\n', (e) => {
          if (e) {
            child.kill()
          }
        })
        const grace = this.options.stopGraceMs ?? STOP_GRACE_MS
        killTimer = setTimeout(() => killGroup(child, 'SIGKILL'), detaching ? Math.min(grace, DETACH_GRACE_MS) : grace)
        killTimer.unref()
      }
      if (signal.aborted) {
        stop()
      } else {
        signal.addEventListener('abort', stop, { once: true })
      }

      const lines = createInterface({ input: child.stdout })
      lines.on('line', (line) => {
        // nothing is emitted for a run that has settled
        if (finished) {
          return
        }
        relayWorkerLine(line, runId, {
          emit: (event) => context.emit(event),
          up: (targets) => context.up?.(targets),
          syncFailed: (id) => this.options.sandboxes?.syncFailed?.(id),
          result: (message) => {
            result = message
            // nothing left to tell the process
            this.children.delete(runId)
            child.stdin.end()
            // the worker says nothing more: it should exit now, and its group is killed if it does not
            resultTimer = setTimeout(() => killGroup(child, 'SIGKILL'), RESULT_EXIT_MS)
            resultTimer.unref()
          },
        })
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR)
      })
      child.on('error', (e) => {
        signal.removeEventListener('abort', stop)
        clearTimeout(killTimer)
        reject(new Error(`the process of the run could not start: ${e.message}`))
      })
      // The wait ends on the worker's exit. Its stdio may stay open after it (a process of the run
      // the cluster or the worker left holds it), so after the exit the wait ends at the close, or
      // when STDIO_CLOSE_MS passed, with what the worker said.
      const finish = (code: number | null, killed: NodeJS.Signals | null) => {
        if (finished) {
          return
        }
        finished = true
        signal.removeEventListener('abort', stop)
        clearTimeout(killTimer)
        clearTimeout(resultTimer)
        clearTimeout(stdioTimer)
        if (this.children.get(runId) === child) {
          this.children.delete(runId)
        }
        if (result?.ok) {
          resolvePromise()
        } else if (result) {
          reject(new Error(result.error ?? 'the run failed'))
        } else if (signal.aborted) {
          reject(new Error('the run was cancelled'))
        } else {
          const reason = stderr.trim().split('\n').pop() ?? ''
          reject(
            new Error(
              `the process of the run stopped (${killed ? `signal ${killed}` : `code ${code}`})${
                reason ? `: ${reason}` : ''
              }`
            )
          )
        }
      }
      // After the worker's exit the stdio may stay open, a process of the run holds it. Then the
      // group is killed, the pipes are closed, and the wait ends with what the worker said.
      const settleOpen = (code: number | null, killed: NodeJS.Signals | null) => {
        if (finished) {
          return
        }
        killGroup(child, 'SIGKILL')
        lines.close()
        child.stdout.destroy()
        child.stderr.destroy()
        child.stdin.destroy()
        finish(code, killed)
      }
      child.on('exit', (code, killed) => {
        stdioTimer = setTimeout(() => settleOpen(code, killed), STDIO_CLOSE_MS)
        stdioTimer.unref()
      })
      child.on('close', (code, killed) => finish(code, killed))
    })
  }

  // The published files go over the checkout; nothing may land outside of it or in
  // its git directory. The checkout is somebody else's: it may hold a symbolic link where
  // a directory or a file of the bundle goes, which would carry the write out of it, so
  // none is followed. `.git` is compared the way a case-insensitive or Windows file system
  // would read it.
  private async writeBundle(directory: string, files: { [path: string]: string }): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
      const target = resolve(directory, path)
      const refused = () => new Error(`the published file ${JSON.stringify(path)} can not be written into the source`)
      if (!isWithin(directory, target) || path.split(/[\\/]/).some((part) => isGitDirectory(part))) {
        throw refused()
      }
      const parts = relative(directory, target).split(sep)
      let current = directory
      for (const [index, part] of parts.entries()) {
        current = join(current, part)
        const stats = await lstat(current).catch(() => undefined)
        if (!stats) {
          break
        }
        if (stats.isSymbolicLink() || (index < parts.length - 1 && !stats.isDirectory())) {
          throw refused()
        }
      }
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content)
    }
  }
}

// A step of a run before its tasks, for its timeline (RunPhase)
function emitPhase(context: RunContext, phase: RunPhaseName, startedAt: Date): void {
  context.emit({ type: 'phase', phase, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString() })
}
