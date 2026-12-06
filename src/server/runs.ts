import { randomBytes } from 'crypto'
import { displayName, Principal } from './oauth'
import type { RunOptions } from './run-request'
import type { TaskPlan } from './plan'
import { admittedEntries, entriesOf } from '../secrets/entries'
import { COMMAND_ID_PATTERN, CommandRecord, MAX_OUTPUT_COMMANDS } from '../executer/runner-commands'
import type { RunStore } from './run-store'
import { LogIndex } from './run-logs'
import { formatDuration } from '../utils/units'
import { setLongTimeout } from '../utils/long-timer'
import type { PodLogCursor } from '../kubernetes/follow-pod-logs'
import type { FileChanges } from '../runtime/runtime'

export type RunState =
  | 'awaiting-approval'
  | 'queued'
  | 'running'
  // the services of a service run are ready, and stay until its ttl ends or it is stopped
  | 'up'
  // a service run whose services stopped after its sleepTtl without a request: the next
  // request to one of its endpoints starts them again, until its ttl ends
  | 'asleep'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  // an approver said no, or nobody said yes in time
  | 'rejected'

const FINAL_STATES: RunState[] = ['succeeded', 'failed', 'cancelled', 'rejected']

export function isFinal(state: RunState): boolean {
  return FINAL_STATES.includes(state)
}

type Identity = { iss: string; sub: string }

// A run that uses accounts its owner may only request waits for somebody who may
// use each of them. One entry per account, one expiry for the run: it is
// rejected if it still waits then. An approver covers every account they use, so
// one person is enough when they use all of them.
export interface RunApproval {
  account: string
  // when it is rejected if nobody approved it by then; none when the server sets no timeout
  expiresAt?: string
  approvedBy?: Identity
  approvedAt?: string
}

// A ref run names a repository (`host/path`) and a branch, tag or commit of it, and is
// pinned to the commit the ref pointed to when it was submitted, so what is approved is
// what runs.
//
// A sandbox run names a sandbox of its owner. What it started from is recorded when it was
// submitted: the commit the sandbox was fetched at and the git tree of its files, which
// together name the changes it held, and whether it held any. A run that waited for an
// approval fails when the files are no longer the ones that were approved.
export type RunSource =
  // `branch`: the ref was a branch of the repository at `commit` when the run was submitted, so a
  // run of it may write the caches that a branch of the operator's `cache.push` covers (cache-push.ts)
  | { type: 'ref'; repo: string; ref: string; commit: string; branch?: true }
  | { type: 'upload'; snapshot: string }
  // `check`: the run works on a copy of the files `tree` names, not on the sandbox, so
  // what it passes counts for any commit with the same files (see checks.ts)
  | { type: 'sandbox'; id: string; repo: string; commit: string; tree: string; clean?: boolean; check?: true }

export interface RunSpec {
  // the hash of the published version of the build file the run executes
  definition: string
  // the tasks to run, by their name in the build file
  tasks: string[]
  // the accounts the run uses: the ones its secrets are read as, derived from the
  // published build file and never requested
  accounts: string[]
  // per account, the entries (`<provider>:<ref>`) the run reads as it, admitted when the run was
  // submitted: the executor reads no other (see ./entries). Missing on a run submitted before.
  entries?: { [account: string]: string[] }
  // what the tasks and services of the run do, with their dependencies, for who
  // decides about it; read from the pinned files when the run was submitted
  plan?: Record<string, TaskPlan>
  source: RunSource
  // the settings of `hammerkit run` the caller chose, see run-request.ts
  options: RunOptions
  // a service run: the services it starts instead of tasks, see ServiceRunSpec
  up?: ServiceRunSpec
  // a retry: the run it started again (POST /v1/runs/<id>/retry, run-retry.ts)
  retryOf?: string
}

// What a service run keeps up, and for how long.
export interface ServiceRunSpec {
  services: string[]
  // how long the services stay once ready (ms), whether they sleep in between or not
  ttl: number
  // how long the services stay up without a request to an endpoint before they sleep (ms)
  sleepTtl?: number
  // a later service run of the same caller with this name replaces it
  name: string
  // the ports published at hosts of their own
  endpoints: RunEndpoint[]
  // the services that start again with the files of their sandbox when it changes, as those of
  // a service run from a sandbox on a cluster do (see RunRegistry.syncFiles); the others keep
  // the files they started with
  restart?: string[]
}

export interface RunEndpoint {
  service: string
  port: number
  // the label of its host below the endpoints domain, and the address it is opened at
  host: string
  url: string
  // the paths of the endpoint that need no sign-in of the server, see public-paths.ts
  publicPaths?: string[]
}

// Where the server reaches the port of an endpoint, once its service is up.
export interface EndpointTarget {
  service: string
  port: number
  address: { host: string; port: number }
}

// How a task of a run went, or goes. `skipped` is a dependency no task of the run needed,
// because every task that depends on it was taken from the cache; `cancelled` did not
// finish because the run was stopped or another task failed.
export type TaskStatus = 'running' | 'succeeded' | 'failed' | 'cached' | 'skipped' | 'cancelled'

// When a command of a task ran, from its start to its exit. What else the task took went to
// its container, its caches and waiting for a node.
export interface CommandTiming {
  startedAt: string
  finishedAt: string
}

// What a client needs to know about one task without reading the log: an agent reads
// this first and only asks for more of the log when it has to.
export interface TaskResult {
  status: TaskStatus
  startedAt?: string
  finishedAt?: string
  durationMs?: number
  // of the command that failed
  exitCode?: number
  // why it failed when there is no exit code, a timeout for example
  error?: string
  // whether it was taken from the cache, and if not, why it ran (as `--explain` says it)
  cache?: { hit: boolean; causes?: string[] }
  // when its commands ran, the first MAX_COMMANDS of them, once the task is over; left out
  // when the runtime does not say (cached tasks, the shell of a sandbox)
  commands?: CommandTiming[]
  // the last lines the task printed, stdout and stderr as they came, the newest last. They
  // are kept even when the log of the run was cut off, so the error is always there.
  lastLog: string[]
}

export interface Run extends RunSpec {
  id: string
  // who submitted it: only they see it. A run that may sleep keeps the groups and claims
  // its owner was entitled by, so a wake checks the owner's rights of the moment.
  // `name`: how their token named them, for the pages (displayName)
  owner: { iss: string; sub: string; name?: string; groups?: string[]; claims?: Record<string, string> }
  approvals?: RunApproval[]
  state: RunState
  createdAt: string
  // when it last went into the queue: at once, after its approval, or when it woke
  queuedAt?: string
  startedAt?: string
  finishedAt?: string
  // why a failed run failed
  error?: string
  // per task, by its name, from the moment it starts
  results?: Record<string, TaskResult>
  // the steps before its tasks, in their order (RUN_PHASES)
  phases?: RunPhase[]
  // a service run: when its services were ready, and when they stop
  upAt?: string
  expiresAt?: string
  // a service run with a sleepTtl: when its services sleep without a request, how often
  // a request woke them
  sleepsAt?: string
  wakes?: number
  // a service run that was up: why it stopped, `ttl`, `replaced` by one of the same name,
  // or who cancelled it
  stoppedBy?: 'ttl' | 'replaced' | Identity
  // a service run whose backend keeps the volumes of its services while it sleeps
  // (`runs.up.keepVolumes`): they are mounted again on the wake, and go when the run ends
  volumesKept?: true
  // a service run: the commits it moved to since it started (RunRegistry.move), the newest
  // last; `source` is where it is now
  moves?: RunMove[]
  // a service run that is up and moves to this commit: what changed is brought up beside the
  // services that answer, which the new ones replace once they are ready
  moving?: { commit: string; ref: string; since: string }
  // a cancel came while it executed: a server that stops before the run did ends it as
  // cancelled when it starts again, it is not resumed
  cancelling?: true
  // how often a restart of the server resumed it since it last got anywhere (a task that ended,
  // its services up): one that takes the server down with it is not resumed for ever
  resumes?: number
  // the PriorityClass its pods take (see RunRegistryOptions.priorityClassOf): undefined until it
  // starts, null when none applies
  priorityClass?: string | null
  // a server that was killed wrote the run down for the last time at this event: what the run
  // said after it went with that server, and the events from the next one on were said again
  // since (LogPage.lost)
  lostAfter?: number
}

// A move of a service run to another commit of its repository. `error`: it did not get
// there, and stayed where it was.
export interface RunMove {
  commit: string
  ref: string
  at: string
  error?: string
}

// Where a service run moves to: another commit of the repository it runs from, read from
// the same published build file, and what its tasks and services do there
export interface RunMoveChange {
  source: Extract<RunSource, { type: 'ref' }>
  plan?: Record<string, TaskPlan>
  // how long it stays from now, if that is later than its end (ms)
  ttl?: number
  // who moves it, as they are entitled now: what a wake of the run checks from then on
  owner?: Run['owner']
}

// What an executor reports while it works. `seq` and `time` are added by the registry.
// The steps of a run before its tasks: `source` gets its files (a checkout of the commit, or
// those of the sandbox), `namespace` prepares its place on the cluster, `plan` starts the
// process of the run and reads its build files.
export const RUN_PHASES = ['source', 'namespace', 'plan'] as const
export type RunPhaseName = (typeof RUN_PHASES)[number]

export interface RunPhase {
  phase: RunPhaseName
  startedAt: string
  finishedAt: string
}

export type RunEventData =
  // `cursor`: a line of the log of a pod, where that log got to with it. Kept by the registry
  // per task for an execution that resumes the run (RunContext.resumed), not shown in the events.
  | { type: 'log'; task: string; stream: 'stdout' | 'stderr'; text: string; cursor?: PodLogCursor }
  // the check key of a task (check-key.ts), before anything ran; null when its result says
  // nothing about its files. Kept by the registry, not shown in the events.
  | { type: 'key'; task: string; key: string | null }
  // a step of the run before its tasks, for its timeline. Kept by the registry in `phases`,
  // not shown in the events.
  | { type: 'phase'; phase: RunPhaseName; startedAt: string; finishedAt: string }
  // a command the run started in a sandbox's runner, and how far the log holds its output
  // after the lines up to there: the bytes of its stdout and stderr (`command` names its
  // directory, see runner-commands.ts). Sent after the log lines it counts, on the same way.
  // Kept by the registry for a run that resumes (RunContext.resumed), not shown in the events.
  | ({ type: 'output'; command: string } & CommandRecord)
  | {
      type: 'task'
      task: string
      state: TaskStatus
      // once the task is over
      durationMs?: number
      exitCode?: number
      error?: string
      // why a task that ran was not taken from the cache
      causes?: string[]
      // once the task is over: when its commands ran, see TaskResult
      commands?: CommandTiming[]
    }

export type RunEvent =
  | RunEventData
  | { type: 'state'; state: RunState; error?: string }
  | { type: 'approval'; outcome: 'approved' | 'rejected'; by: Identity; accounts: string[]; reason?: string }
  | { type: 'extended'; by: Identity; expiresAt: string }
  // a service run moved to another commit, or did not get there (`error`)
  | { type: 'moved'; commit: string; ref: string; error?: string }
  | { type: 'truncated' }

export type StoredEvent = RunEvent & { seq: number; time: string }

// The log of a run as far as it was kept (RunRegistry.logs): `lostAfter` as Run.lostAfter
export interface RunLog {
  events: StoredEvent[]
  index: LogIndex
  truncated: boolean
  lostAfter?: number
}

// how many past runs of a task its expected duration is the median of
const DURATION_SAMPLES = 9

// How long a task that succeeded ran: from its first command to the end of its last when
// they are known, as its duration also counts its wait for its dependencies and a place.
function ranFor(result: TaskResult): number | undefined {
  const commands = result.commands ?? []
  if (commands.length > 0) {
    const from = Date.parse(commands[0].startedAt)
    const to = Date.parse(commands[commands.length - 1].finishedAt)
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) {
      return to - from
    }
  }
  return result.durationMs
}

export interface RunContext {
  emit(event: RunEventData): void
  // aborted when the run is cancelled or the server stops, or a service run's ttl ended
  signal: AbortSignal
  // a service run: its services are ready, the endpoints are reached at these addresses.
  // The executor keeps them up until `signal` aborts.
  up?(targets: EndpointTarget[]): void
  // a service run, once `signal` aborted: what of its services the executor keeps. `volumes`:
  // the run sleeps or starts again at another commit, the volumes of its services stay
  // (RunExecutor.forget removes them if it never wakes). `everything`: the run moved to
  // another commit, whose execution took the services over, or this one was a move that did
  // not get there and the services stay the other's. Nothing: the services go with all they hold.
  keep?(): 'volumes' | 'everything' | undefined
  // once `signal` aborted: the server stops, and the run resumes under its id when it starts
  // again. The executor stops its process without cancelling the run's work, and leaves what
  // runs on a cluster where it is; what can't outlive the process (a task on the host, a
  // container of its docker) may stop, it runs again.
  detached?(): boolean
  // the run resumes after a restart of the server: what its execution before left on a
  // cluster is taken over where it can be, and the logs of its pods are read on from where
  // the log of the run got to, by task or service and per instance of its container
  // `outputs`: the commands it started in a sandbox's runner, and how far its log holds their
  // output, so a command that runs on is followed and one that ended is not run again
  resumed?: { logs: Record<string, PodLogCursor[]>; outputs?: Record<string, CommandRecord> }
  // what the tasks of the run usually take, in ms by task name, from the past runs of its
  // repository: the run starts the tasks on its longest remaining chain first
  durations?: Record<string, number>
  // where the executor keeps the outputs the tasks export, for a download once the run ended
  // (`ARTIFACTS_MANIFEST` and the archives it lists), and what they may take together. Left
  // out for a service run, and on a server that keeps none.
  artifacts?: { directory: string; maxBytes: number }
}

// Whether the server stops and leaves the run to the next one (RunContext.detached)
export function isDetached(context: Pick<RunContext, 'signal' | 'detached'>): boolean {
  return context.signal.aborted && !!context.detached?.()
}

// What actually carries out a run. The registry only keeps its state; a run
// succeeds when `execute` resolves and fails when it throws.
export interface RunExecutor {
  execute(run: Run, context: RunContext): Promise<void>
  // whether `run` may not execute while `other` does, as both hold something they would
  // change at once: it waits in the queue until `other` ended
  excludes?(run: Run, other: Run): boolean
  // A service run that slept with its volumes kept ended without waking (its ttl, a stop, a
  // replacement, a wake that was refused): its volumes go. A run that resumed after a restart
  // ended, executed again or not (cancelled in the queue): what an execution before the
  // restart left goes.
  forget?(run: Run): Promise<void>
  // Once the runs of a previous start are back: the service runs whose volumes are kept, all
  // asleep, and the runs that executed before the restart and resume, all queued, whose
  // objects stay for them. What the backend keeps for any other run may go.
  restored?(runs: Run[]): void
  // Whether a service run that is up moves to another commit beside its services: the run is
  // executed again at the commit while the first execution keeps them up, and takes over the
  // services it finds unchanged once the others are ready. Without, the services stop, their
  // volumes kept, and start again at the commit.
  movesBeside?(run: Run): boolean
  // Hands the changed files of a sandbox to the services of a service run that is up, which
  // sync them in place (see RunRegistry.syncFiles). False when the run's services can not take
  // them here.
  syncFiles?(run: Run, changes: FileChanges): boolean
}

// The server can not take the run now; `status` is what the caller is told
export class RunError extends Error {
  status: number = 503
}

// The server shuts down and took nothing of the request: a client may send it again, to the
// server that comes up after it
export class ShuttingDownError extends RunError {
  constructor() {
    super('the server is shutting down')
  }
}

// A caller is over one of their limits, others may still submit
export class QuotaError extends RunError {
  status = 429
}

// What one caller may have at a time
export interface RunLimits {
  // runs that wait for an approval
  waiting: number
  // runs that wait in the queue for a free place
  queued: number
  // runs that execute at the same time; the others of the caller wait in the queue
  running: number
}

// Why a queued run has not started, as the dispatch of the registry sees it. `run` names
// the run that holds what it waits for.
export type WaitReason =
  // the caller has as many runs executing as runs.limits.running allows
  | { type: 'own-limit'; running: number; limit: number }
  // another run works on the same sandbox, which runs one at a time
  | { type: 'sandbox'; run: string }
  // an executing run holds what it needs (RunExecutor.excludes)
  | { type: 'held'; run: string }
  // every place of maxConcurrent is taken
  | { type: 'place'; used: number; max: number }
  // nothing holds it, it starts with the next dispatch
  | { type: 'starting' }

// The runs one caller has that count against each of their limits, by id, as the limits
// count them when a run is submitted or started.
export interface RunUsage {
  waiting: string[]
  queued: string[]
  running: string[]
  // one run per name that is starting or up (runs.up.limits.up), and per name asleep
  // (runs.up.limits.asleep)
  services: string[]
  asleep: string[]
}

// How the registry stands, for an overview: copies, of every caller.
export interface RegistrySnapshot {
  // the places of maxConcurrent, how many are taken, and the runs that execute in them
  places: { max: number; used: number }
  running: Run[]
  // the runs in the queue in the order the dispatch considers them, with why each waits
  queue: { run: Run; waitsFor: WaitReason }[]
  // the runs waiting for an approval, oldest first, and how many may
  awaiting: { runs: Run[]; max: number }
  // service runs that are starting, up or asleep, oldest first; the places they take of how
  // many may be, and how many one caller may have asleep
  services: { runs: Run[]; taken: number; max?: number; perCaller?: number; asleepPerCaller?: number }
  limits?: RunLimits
}

export interface RunRegistryOptions {
  executor: RunExecutor
  // runs executing at the same time; the others wait in queue
  maxConcurrent?: number
  // finished runs that are kept, oldest dropped first
  keep?: number
  // events kept per run, a run that says more is cut off with a `truncated` event
  maxEvents?: number
  // runs that wait for an approval at the same time, and for how long (ms)
  maxWaiting?: number
  approvalTimeout?: number
  // what one caller may have waiting, queued and running; unlimited when left out
  limits?: RunLimits
  // a run that executes longer is stopped and fails (ms)
  maxDuration?: number
  // log output kept per run (bytes of text), the rest is cut off with a `truncated` event
  maxLogBytes?: number
  // service runs: how long they stay at most (ms) from a start or an extend, and how many
  // one caller and the whole server have starting or up, and one caller asleep (unlimited when
  // left out). `keepVolumes`: the volumes of a run's services stay while it sleeps
  // (`runs.up.keepVolumes`, on when left out).
  up?: { maxTtl: number; perCaller: number; total: number; asleep?: number; keepVolumes?: boolean }
  // keeps the runs over a restart: the runs in flight when the server stops resume when it
  // starts again
  store?: RunStore
  // the priority class a run's pods take, decided once when the run first starts (after its
  // approval, if any) and kept on the run: a resumed or woken run keeps the class it started with
  priorityClassOf?: (run: Run) => string | undefined
  // whether a class a run stored is still one of the backend's: one the operator removed is
  // dropped from the run, so its pods take none
  priorityClassListed?: (priorityClass: string) => boolean
  // how often the record of a run that executes is written while it says something (ms): a
  // server that is killed loses no more of its log
  persistEvery?: number
  // how long close waits for the executions to stop (ms), then the runs are written down as
  // they are: within the grace period a pod gets to stop
  closeTimeout?: number
  // told of every run that ended, with the check keys its executor reported per task
  onFinished?: (run: Run, keys: Record<string, string | null>) => void
  // where each run that is not a service run keeps the outputs its tasks export, and what
  // they may take together (RunContext.artifacts)
  artifacts?: { directoryOf(id: string): string; maxBytes: number }
  log?: (line: string) => void
  now?: () => number
}

export type DecisionResult =
  | { status: 'ok'; run: Run }
  // not a run of the caller's to see, or none of the accounts waiting for an approval is one they use
  | { status: 'not-found' }
  | { status: 'own-run' }
  | { status: 'not-waiting'; state: RunState }
  // an approval of accounts that are all approved already: the run waits for others
  | { status: 'already-approved' }
  // the run no longer fits its owner's lists (see `refusal` of decide): it failed with the reason
  | { status: 'refused'; reason: string }

interface Entry {
  run: Run
  events: StoredEvent[]
  listeners: Set<(event: StoredEvent) => void>
  abort: AbortController
  truncated: boolean
  bytes: number
  // the last lines of each task, kept apart from the capped log
  tails: Map<string, string[]>
  // where the lines of the log are, made when the log is first read
  index?: LogIndex
  // cancels the timer of the run: when it is rejected for want of an approval, or when it ends
  timer?: () => void
  // the run was stopped because it took too long
  timedOut?: boolean
  // writes of the record one after the other
  saving: Promise<void>
  // the stop of a run that takes too long, until a service run is up
  durationTimer?: NodeJS.Timeout
  // a service run that is up gave its place of maxConcurrent back
  released?: boolean
  // the server stops: the execution was stopped without cancelling the run, which resumes
  // when the server starts again
  detached?: boolean
  // taken back after a restart while it was queued or executing: what an execution before
  // the restart left goes when the run ends (RunExecutor.forget)
  resumed?: boolean
  // the next write of the record of a run that executes, with what it said since the last
  persistTimer?: NodeJS.Timeout
  // where the endpoints of a service run that is up are reached
  targets?: EndpointTarget[]
  // the services of a service run are stopped to sleep, not for good
  sleeping?: boolean
  // the check keys the executor reported, by task
  keys: Record<string, string | null>
  // where the log of each instance of the pod of each task or service got to with its last
  // line in the log, the newest instance last
  cursors: Map<string, PodLogCursor[]>
  // the commands the run started in a sandbox's runner, how far the log holds their output
  // (`output` events)
  outputs?: Record<string, CommandRecord>
  // the execution of a service run its services are the ones of: a move takes them over
  holder?: object
  // a move of a service run that is up, executing beside its services: it holds a place of
  // maxConcurrent until it took the services over or ended
  mover?: {
    token: object
    abort: AbortController
    change: RunMoveChange
    counted: boolean
    timedOut?: boolean
    timer?: NodeJS.Timeout
  }
  // a move that waits for the run to be up, or for the move before it to end
  pendingMove?: RunMoveChange
  // a move that stops the services, their volumes kept, and starts them again at its commit
  restartTo?: RunMoveChange
  // a move whose services are not up at its commit yet: the execution that starts them
  // starts its commit, and goes back to the commit the run was up at if they never get up.
  // `recorded`: the run is at the commit in its record already (a move of a run that sleeps)
  landing?: {
    change: RunMoveChange
    from: { source: RunMoveChange['source']; plan?: RunMoveChange['plan'] }
    recorded: boolean
  }
}

// Whether the caller may see or decide about a run through an account it waits for, and the entries
// the run reads as it (an approval counts only for the entries its approver covers)
type AccountCheck = (account: string, entries: string[]) => boolean

export const RUN_ID_PATTERN = /^run_[A-Za-z0-9_-]{16}$/
export const SANDBOX_ID_PATTERN = /^sbx_[A-Za-z0-9_-]{16}$/

// A service run that is starting, up or asleep is listed as open.
function isOpenService(run: Run): boolean {
  return !!run.up && !isFinal(run.state)
}

// Whether a run executes, for the limit of its caller: a move beside its services counts too
function executes(entry: Entry): boolean {
  return entry.run.state === 'running' || !!entry.mover?.counted
}

// The places of runs.up.limits that service runs take: one per caller and name of the runs
// that are starting or up, an asleep one takes none (as checkUpLimits counts). Per place the
// newest run, which is the one that stays.
function servicePlaces(runs: Run[], asleep = false): Run[] {
  const places = new Map<string, Run>()
  for (const run of runs) {
    if (run.up && !isFinal(run.state) && (run.state === 'asleep') === asleep) {
      places.set(JSON.stringify([run.owner.iss, run.owner.sub, run.up.name]), run)
    }
  }
  return [...places.values()]
}

function onSandbox(run: Run, sandbox: string): boolean {
  return run.source.type === 'sandbox' && run.source.id === sandbox
}

// How long a server that stops waits for the executions it detaches: a pod gets 30s by
// default, and the records are written after. The process of a detached run gets less than
// this to stop its tasks on a host (DETACH_GRACE_MS in executor.ts), so what its execution
// does after (its directory, a release of its volumes) fits too. A server without a store
// cancels its runs and waits for them as long as they take (STOP_GRACE_MS, then a kill).
export const CLOSE_TIMEOUT = 15_000
// how often the record of a run that executes is written while it says something
const PERSIST_EVERY = 2_000
// how often a run is resumed in a row without getting anywhere, then it fails
export const MAX_RESUMES = 3
// what a move that waited or executed when the server stopped says
const MOVE_LOST = 'not applied, the server restarted'

// the tasks of a run whose check keys are kept, a build file has fewer
const MAX_KEYED_TASKS = 1000

// how much of the end of a task's output its result carries
const TAIL_LINES = 20
const TAIL_LINE_LENGTH = 1000
// what a task event says of why a task ran or failed: a change to thousands of source
// files is a cause per file. The process of a run cuts them already; an executor that
// does not can still not make a result of any size.
export const MAX_CAUSES = 20
export const MAX_TASK_ERROR = 2 * 1024
// the command times a task result keeps
export const MAX_COMMANDS = 50

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value))
}

function bounded(event: Extract<RunEvent, { type: 'task' }>): Extract<RunEvent, { type: 'task' }> {
  const causes = event.causes
  return {
    ...event,
    ...(causes
      ? {
          causes: [
            ...causes.slice(0, MAX_CAUSES).map((cause) => cause.slice(0, MAX_TASK_ERROR)),
            ...(causes.length > MAX_CAUSES ? [`… and ${causes.length - MAX_CAUSES} more`] : []),
          ],
        }
      : {}),
    ...(event.error !== undefined ? { error: event.error.slice(0, MAX_TASK_ERROR) } : {}),
    ...(event.commands
      ? {
          commands: event.commands
            .filter((c) => isTimestamp(c?.startedAt) && isTimestamp(c?.finishedAt))
            .slice(0, MAX_COMMANDS)
            .map(({ startedAt, finishedAt }) => ({ startedAt, finishedAt })),
        }
      : {}),
  }
}

// what a task event weighs against the log limits of a run
function taskEventSize(event: Extract<RunEvent, { type: 'task' }>): number {
  const causes = (event.causes ?? []).reduce((sum, cause) => sum + Buffer.byteLength(cause) + 4, 0)
  return 64 + causes + Buffer.byteLength(event.error ?? '') + (event.commands?.length ?? 0) * 64
}

// what an event weighs against the log limits of a run; a state change weighs nothing, it is
// always kept
function eventSize(event: RunEvent): number {
  if (event.type === 'state') {
    return 0
  }
  return event.type === 'log' ? Buffer.byteLength(event.text) + 64 : event.type === 'task' ? taskEventSize(event) : 64
}

// the instances of the container of a task or service whose cursors a run keeps: the kubelet
// keeps the log of the one that runs and of the one before it
export const MAX_CURSORS_PER_ITEM = 10
// lines with the same time of a log, which has nanoseconds
const MAX_CURSOR_COUNT = 1_000_000

// The cursors of a record, as the registry keeps them: by task, those of a pod's log
export function logCursors(cursors: unknown): Map<string, PodLogCursor[]> {
  const kept = new Map<string, PodLogCursor[]>()
  if (!cursors || typeof cursors !== 'object' || Array.isArray(cursors)) {
    return kept
  }
  for (const [item, list] of Object.entries(cursors)) {
    if (kept.size >= MAX_KEYED_TASKS) {
      break
    }
    const valid = Array.isArray(list) ? list.filter(isLogCursor).slice(-MAX_CURSORS_PER_ITEM) : []
    if (valid.length > 0) {
      kept.set(item, valid.map(copyCursor))
    }
  }
  return kept
}

export function isLogCursor(cursor: unknown): cursor is PodLogCursor {
  const value = cursor as PodLogCursor | undefined
  return (
    !!value &&
    typeof value === 'object' &&
    typeof value.container === 'string' &&
    value.container.length > 0 &&
    value.container.length <= 256 &&
    typeof value.at === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}$/.test(value.at) &&
    Number.isSafeInteger(value.count) &&
    value.count >= 0 &&
    value.count <= MAX_CURSOR_COUNT
  )
}

function copyCursor(cursor: PodLogCursor): PodLogCursor {
  return { container: cursor.container, at: cursor.at, count: cursor.count }
}

// Where the log of an instance got to: in place of the cursor it had, the newest last
function keepCursor(cursors: Map<string, PodLogCursor[]>, item: string, cursor: PodLogCursor): void {
  const list = cursors.get(item)
  if (!list) {
    if (cursors.size < MAX_KEYED_TASKS) {
      cursors.set(item, [copyCursor(cursor)])
    }
    return
  }
  const index = list.findIndex((kept) => kept.container === cursor.container)
  if (index >= 0) {
    list.splice(index, 1)
  }
  list.push(copyCursor(cursor))
  list.splice(0, Math.max(0, list.length - MAX_CURSORS_PER_ITEM))
}

// without a prototype: an item may be named as a property of any object
function cursorsOf(cursors: Map<string, PodLogCursor[]>): Record<string, PodLogCursor[]> {
  const record: Record<string, PodLogCursor[]> = Object.create(null)
  for (const [item, list] of cursors) {
    record[item] = list.map(copyCursor)
  }
  return record
}

// The check keys of a record, as the registry keeps them: by task, a key or null
function checkKeys(keys: unknown): Record<string, string | null> {
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(keys)
      .filter(([, key]) => key === null || typeof key === 'string')
      .slice(0, MAX_KEYED_TASKS)
  )
}

// The commands of a record, as the registry keeps them (`output` events)
function commandRecords(outputs: unknown): Record<string, CommandRecord> {
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs)) {
    return {}
  }
  return Object.fromEntries(
    Object.entries(outputs)
      .flatMap(([command, record]) => {
        const kept = toCommandRecord({ ...record, command })
        return kept ? [[command, kept] as const] : []
      })
      .slice(0, MAX_OUTPUT_COMMANDS)
  )
}

// What an `output` event says of its command, when it is one
function toCommandRecord(event: any): CommandRecord | undefined {
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0
  if (
    typeof event?.command !== 'string' ||
    !COMMAND_ID_PATTERN.test(event.command) ||
    typeof event.task !== 'string' ||
    event.task.length > 1024 ||
    ![event.step, event.execution, event.stdout, event.stderr].every(count)
  ) {
    return undefined
  }
  const { task, step, execution, stdout, stderr } = event
  return {
    task,
    step,
    execution,
    stdout,
    stderr,
    ...(event.done === true ? { done: true } : {}),
    ...(event.cut === true ? { cut: true } : {}),
  }
}

// What keeps the run of a record from executing again: what it runs, from where, is not in it
function unresumable(run: Run): string | undefined {
  if (typeof run.id !== 'string' || !RUN_ID_PATTERN.test(run.id)) {
    return 'its id is not one of a run'
  }
  if (!run.owner || typeof run.owner.iss !== 'string' || typeof run.owner.sub !== 'string') {
    return 'it names no owner'
  }
  if (typeof run.definition !== 'string') {
    return 'it names no build file'
  }
  if (!Array.isArray(run.tasks) || !Array.isArray(run.accounts) || !run.options || typeof run.options !== 'object') {
    return 'it names no tasks'
  }
  if (!run.source || !['ref', 'upload', 'sandbox'].includes(run.source.type)) {
    return 'it names no source'
  }
  if (
    run.up &&
    (typeof run.up.name !== 'string' ||
      !Array.isArray(run.up.services) ||
      !run.up.services.every((service) => typeof service === 'string') ||
      !Array.isArray(run.up.endpoints) ||
      !run.up.endpoints.every((endpoint) => endpoint && typeof endpoint.host === 'string'))
  ) {
    return 'it names no services'
  }
  return undefined
}

// Where runs are kept while the server is up. Everything is scoped to the
// caller that submitted the run: the same id asked for by someone else is
// "not found", so ids can't be used to find out which runs exist.
export class RunRegistry {
  private readonly entries = new Map<string, Entry>()
  private readonly queue: Entry[] = []
  private running = 0
  private closed = false
  private readonly maxConcurrent: number
  private readonly keep: number
  private readonly maxEvents: number
  private readonly maxWaiting: number
  // without it an approval waits until somebody decides
  private readonly approvalTimeout?: number
  private readonly now: () => number
  private readonly maxLogBytes: number
  // callers that wait for a run to finish, let go when the server stops
  private readonly waiters = new Set<() => void>()
  // the executions of runs, until they ended, and the moves of service runs that execute
  // beside their services
  private readonly executions = new Map<Promise<void>, Entry>()
  private readonly moving = new Map<Promise<void>, Entry>()
  // the records of evicted runs still being removed from the store, waited for by close
  private readonly removing = new Set<Promise<void>>()
  // close wrote every run down with all it said: a later write (a stop, an extend, a run that
  // ends after the server stopped waiting for it) has it all too
  private written = false

  constructor(private readonly options: RunRegistryOptions) {
    this.maxConcurrent = options.maxConcurrent ?? 4
    this.keep = options.keep ?? 200
    this.maxEvents = options.maxEvents ?? 5000
    this.maxWaiting = options.maxWaiting ?? 100
    this.approvalTimeout = options.approvalTimeout
    this.now = options.now ?? Date.now
    this.maxLogBytes = options.maxLogBytes ?? Infinity
  }

  /**
   * Takes back the runs of a previous start. Those that waited for an approval wait
   * again, for what is left of their time, and those that were asleep sleep on. Those that
   * were queued, running or up go back in the queue under their id (resume).
   */
  async restore(): Promise<void> {
    const store = this.options.store
    if (!store) {
      // what a server before this one kept for its runs is nobody's now
      this.options.executor.restored?.([])
      return
    }
    const { records, skipped } = await store.load()
    // the queue as it was: the runs that executed first, then the others as they were queued
    const resuming: { entry: Entry; executed: boolean; queuedAt: string; clean: boolean }[] = []
    skipped.forEach((name) => this.options.log?.(`skip run record ${name}: it can not be read`))
    for (const { run, events, keys, cursors, outputs, clean } of records) {
      // a move that executed went with the server
      delete run.moving
      const entry: Entry = {
        run,
        events,
        listeners: new Set(),
        abort: new AbortController(),
        truncated: events.some((event) => event.type === 'truncated'),
        bytes: 0,
        tails: new Map(Object.entries(run.results ?? {}).map(([task, result]) => [task, result.lastLog])),
        saving: Promise.resolve(),
        keys: checkKeys(keys),
        cursors: logCursors(cursors),
        outputs: commandRecords(outputs),
      }
      this.entries.set(run.id, entry)
      if (run.state === 'awaiting-approval') {
        // no expiry means no time limit: it waits until somebody decides. An expiry that can not
        // be read rejects it, as a fail-safe; one that is past rejects it too
        const expiresAt = run.approvals?.[0]?.expiresAt
        if (expiresAt !== undefined) {
          const at = Date.parse(expiresAt)
          const now = this.now()
          if (!Number.isFinite(at) || at <= now) {
            this.finish(entry, 'rejected', 'nobody approved it in time')
          } else {
            entry.timer = setLongTimeout(() => this.expire(entry), at - now)
          }
        }
      } else if (run.state === 'asleep') {
        if (this.maySleep(entry)) {
          this.expireLater(entry)
          if (!this.keepsVolumes()) {
            // the backend no longer keeps them, the sweep below removes them
            delete run.volumesKept
          }
        } else {
          // its time ran out while the server was down: it ends now, and gives its place back
          run.stoppedBy ??= 'ttl'
          this.finish(entry, 'succeeded')
        }
      } else if (run.state === 'queued' || run.state === 'running' || run.state === 'up') {
        resuming.push({
          entry,
          executed: run.state !== 'queued',
          queuedAt: String(run.queuedAt ?? run.createdAt ?? ''),
          clean: clean === true,
        })
      }
    }
    resuming
      .sort((a, b) => Number(b.executed) - Number(a.executed) || a.queuedAt.localeCompare(b.queuedAt))
      .forEach(({ entry, clean }) => this.resume(entry, clean))
    this.evict()
    try {
      this.options.executor.restored?.(
        [...this.entries.values()]
          .filter((entry) => !isFinal(entry.run.state) && (entry.run.volumesKept || entry.resumed))
          .map((entry) => this.copy(entry.run))
      )
    } catch (e) {
      // the server starts all the same, what the backend kept is looked at again on the next start
      this.options.log?.(`the backend could not take back what it kept: ${e instanceof Error ? e.message : e}`)
    }
    this.dispatch()
  }

  // A run that was queued or executing when the server stopped goes back in the queue, under
  // its id and with what it was pinned to; its tasks that finished are taken from the cache.
  // It ends instead when it was to end: a cancel or a stop came while the server stopped, its
  // time ran out, or it took the server down too often. One that can not be read fails.
  // `clean`: the server that stopped wrote it down with all it said.
  private resume(entry: Entry, clean: boolean): void {
    const run = entry.run
    const was = run.state
    // what an execution before the restart left goes when the run ends before it executes again
    entry.resumed = !!run.startedAt
    const unreadable = unresumable(run)
    if (unreadable) {
      // enough of a run to show how it ended, to nobody when its owner is not known
      if (!run.owner || typeof run.owner.iss !== 'string' || typeof run.owner.sub !== 'string') {
        run.owner = { iss: '', sub: '' }
      }
      run.tasks = Array.isArray(run.tasks) ? run.tasks : []
      run.accounts = Array.isArray(run.accounts) ? run.accounts : []
      run.options = run.options && typeof run.options === 'object' ? run.options : {}
      if (!run.source || typeof run.source !== 'object') {
        run.source = { type: 'upload', snapshot: '' }
      }
      this.finish(
        entry,
        'failed',
        `the server stopped while the run was ${was} and its record can not resume it: ${unreadable}, submit it again`
      )
      return
    }
    if (run.cancelling) {
      this.finish(entry, 'cancelled')
      return
    }
    if (run.up && run.stoppedBy) {
      // stopped while it was up, or replaced
      this.finish(entry, 'succeeded')
      return
    }
    if (run.up && run.upAt && !(Date.parse(run.expiresAt ?? '') > this.now())) {
      run.stoppedBy = 'ttl'
      this.finish(entry, 'succeeded')
      return
    }
    // the time a run gets counts from its first start; a service run that was up gets it again
    const limit = this.options.maxDuration
    if (limit && run.startedAt && !run.upAt && this.now() - Date.parse(run.startedAt) >= limit) {
      this.finish(entry, 'failed', this.tooLong())
      return
    }
    if (was !== 'queued') {
      run.resumes = (run.resumes ?? 0) + 1
      if (run.resumes > MAX_RESUMES) {
        this.finish(
          entry,
          'failed',
          `the server stopped ${run.resumes} times in a row while the run was ${was}, it is not resumed again, submit it again`
        )
        return
      }
      if (!clean) {
        // a server that was killed: what the run said since it was last written down is gone
        run.lostAfter = entry.events.length
      }
    }
    // what it said counts against its limits as before
    entry.bytes = entry.events.reduce((sum, event) => sum + eventSize(event), 0)
    delete run.sleepsAt
    run.state = 'queued'
    run.queuedAt = this.timestamp()
    const lost = was !== 'queued' && !clean ? ', the last of its log before is lost' : ''
    this.record(
      entry,
      { type: 'log', task: 'hammerkit', stream: 'stdout', text: `resumed after a server restart${lost}` },
      true
    )
    this.record(entry, { type: 'state', state: 'queued' })
    this.queue.push(entry)
  }

  // A run that needs approvals (for the accounts named) waits for them, the others
  // are queued at once.
  submit(
    owner: Pick<Principal, 'iss' | 'sub'> & Partial<Pick<Principal, 'groups' | 'claims' | 'name'>>,
    spec: RunSpec,
    approvalAccounts: string[] = []
  ): Run {
    if (this.closed) {
      throw new ShuttingDownError()
    }
    const waiting = approvalAccounts.length > 0
    if (waiting && this.waiting().length >= this.maxWaiting) {
      throw new RunError('too many runs are waiting for an approval')
    }
    this.checkLimits(owner, waiting)
    if (spec.up) {
      this.checkUpLimits(owner, spec.up.name)
      this.checkHosts(owner, spec.up)
    }
    const name = displayName(owner)
    const run: Run = {
      ...spec,
      id: `run_${randomBytes(12).toString('base64url')}`,
      owner: {
        iss: owner.iss,
        sub: owner.sub,
        ...(name ? { name } : {}),
        ...(spec.up?.sleepTtl ? { groups: [...(owner.groups ?? [])], claims: { ...(owner.claims ?? {}) } } : {}),
      },
      state: waiting ? 'awaiting-approval' : 'queued',
      createdAt: this.timestamp(),
    }
    if (!waiting) {
      run.queuedAt = run.createdAt
    }
    const entry: Entry = {
      run,
      events: [],
      listeners: new Set(),
      abort: new AbortController(),
      truncated: false,
      bytes: 0,
      tails: new Map(),
      saving: Promise.resolve(),
      keys: {},
      cursors: new Map(),
    }
    this.entries.set(run.id, entry)
    if (waiting) {
      // before the first event, which is written down with the run
      const expiresAt =
        this.approvalTimeout === undefined ? undefined : new Date(this.now() + this.approvalTimeout).toISOString()
      run.approvals = approvalAccounts.map((account) => ({ account, ...(expiresAt ? { expiresAt } : {}) }))
    }
    this.record(entry, { type: 'state', state: run.state })
    if (waiting) {
      if (this.approvalTimeout !== undefined) {
        entry.timer = setLongTimeout(() => this.expire(entry), this.approvalTimeout)
      }
    } else {
      this.queue.push(entry)
    }
    this.evict()
    // what the caller is told is the run as accepted, even when it starts at once
    const accepted = this.copy(run)
    this.dispatch()
    return accepted
  }

  // `canUse` also lets who uses an account the run needed approved read it: they
  // decided about it, so they may follow it and stop it.
  get(owner: Pick<Principal, 'iss' | 'sub'>, id: string, canUse?: AccountCheck): Run | undefined {
    const entry = this.find(owner, id, canUse)
    return entry ? this.copy(entry.run) : undefined
  }

  // newest first
  list(owner: Pick<Principal, 'iss' | 'sub'>): Run[] {
    return [...this.entries.values()]
      .filter((entry) => this.owns(owner, entry))
      .map((entry) => this.copy(entry.run))
      .reverse()
  }

  // one run of any caller: who may see it is for the caller to decide
  peek(id: string): Run | undefined {
    const entry = this.entries.get(id)
    return entry ? this.copy(entry.run) : undefined
  }

  // What the tasks of a run took when they last ran in its repository, in ms by task name:
  // the median of their last DURATION_SAMPLES runs that succeeded. Only times, of runs of any
  // caller, and only for the scheduling of this run.
  private durationsOf(run: Run): Record<string, number> {
    const repo = run.source.type === 'upload' ? undefined : run.source.repo
    if (!repo) {
      return {}
    }
    const samples = new Map<string, number[]>()
    for (const entry of [...this.entries.values()].reverse()) {
      const other = entry.run
      if (other.id === run.id || other.source.type === 'upload' || other.source.repo !== repo) {
        continue
      }
      for (const [task, result] of Object.entries(other.results ?? {})) {
        const took = result.status === 'succeeded' ? ranFor(result) : undefined
        if (took === undefined) {
          continue
        }
        const times = samples.get(task) ?? []
        if (times.length < DURATION_SAMPLES) {
          times.push(took)
          samples.set(task, times)
        }
      }
    }
    const durations: Record<string, number> = {}
    // only the tasks of this run, when its plan says which
    const planned = run.plan ? new Set(Object.keys(run.plan)) : null
    for (const [task, times] of samples) {
      if (planned && !planned.has(task)) {
        continue
      }
      times.sort((a, b) => a - b)
      durations[task] = times[Math.floor((times.length - 1) / 2)]
    }
    return durations
  }

  // every run it keeps, of every caller, newest first: who may see which is for the caller
  all(): Run[] {
    return [...this.entries.values()].map((entry) => this.copy(entry.run)).reverse()
  }

  // What the caller has against each of their limits.
  usage(owner: Pick<Principal, 'iss' | 'sub'>): RunUsage {
    const mine = [...this.entries.values()].filter((entry) => this.owns(owner, entry))
    const ids = (keep: (entry: Entry) => boolean) => mine.filter(keep).map((entry) => entry.run.id)
    return {
      waiting: ids((entry) => entry.run.state === 'awaiting-approval'),
      queued: ids((entry) => entry.run.state === 'queued'),
      running: ids(executes),
      services: servicePlaces(mine.map((entry) => entry.run)).map((run) => run.id),
      asleep: servicePlaces(
        mine.map((entry) => entry.run),
        true
      ).map((run) => run.id),
    }
  }

  snapshot(): RegistrySnapshot {
    const all = [...this.entries.values()]
    const up = this.options.up
    const executing = new Map<string, number>()
    const key = (owner: Run['owner']) => `${owner.iss}\0${owner.sub}`
    for (const entry of all) {
      if (executes(entry)) {
        executing.set(key(entry.run.owner), (executing.get(key(entry.run.owner)) ?? 0) + 1)
      }
    }
    const runningOf = (owner: Run['owner']) => executing.get(key(owner)) ?? 0
    return {
      places: { max: this.maxConcurrent, used: this.running },
      running: all.filter((entry) => entry.run.state === 'running').map((entry) => this.copy(entry.run)),
      queue: this.queue.map((entry) => ({ run: this.copy(entry.run), waitsFor: this.waitReason(entry, runningOf) })),
      awaiting: {
        runs: all.filter((entry) => entry.run.state === 'awaiting-approval').map((entry) => this.copy(entry.run)),
        max: this.maxWaiting,
      },
      services: {
        runs: all.filter((entry) => isOpenService(entry.run)).map((entry) => this.copy(entry.run)),
        taken: servicePlaces(all.map((entry) => entry.run)).length,
        ...(up ? { max: up.total, perCaller: up.perCaller } : {}),
        ...(up?.asleep !== undefined ? { asleepPerCaller: up.asleep } : {}),
      },
      ...(this.options.limits ? { limits: { ...this.options.limits } } : {}),
    }
  }

  // Where a queued run stands in the queue (from 1), and why it waits.
  queued(id: string): { position: number; waitsFor: WaitReason } | undefined {
    const index = this.queue.findIndex((entry) => entry.run.id === id)
    return index < 0 ? undefined : { position: index + 1, waitsFor: this.waitReason(this.queue[index]) }
  }

  // A queued run is cancelled at once; a running one when its executor stops. A service run
  // that is up stops its services, and says who stopped it.
  // Stops a run for its owner, who decides about it, and, a service run, whoever `mayStop` says.
  cancel(
    owner: Pick<Principal, 'iss' | 'sub'>,
    id: string,
    canUse?: AccountCheck,
    mayStop?: (run: Run) => boolean
  ): Run | undefined {
    const other = this.entries.get(id)
    const entry = this.find(owner, id, canUse) ?? (other?.run.up && mayStop?.(this.copy(other.run)) ? other : undefined)
    if (!entry) {
      return undefined
    }
    this.stop(entry, undefined, { iss: owner.iss, sub: owner.sub })
    return this.copy(entry.run)
  }

  /**
   * Moves the end of a service run that is up (or asleep) to `ttl` (ms) from now, at most
   * the server's maxTtl, and never sooner than it was. Its owner may, and whoever `mayOpen`
   * says may open its endpoints.
   */
  extend(
    caller: Pick<Principal, 'iss' | 'sub'>,
    id: string,
    ttl: number,
    mayOpen?: (run: Run) => boolean
  ): { status: 'ok'; run: Run } | { status: 'not-found' } | { status: 'not-up'; state: RunState } {
    const entry = this.entries.get(id)
    if (!entry || !(this.owns(caller, entry) || (entry.run.up && mayOpen?.(this.copy(entry.run))))) {
      return { status: 'not-found' }
    }
    // up, asleep, or woken and starting again
    if (!entry.run.upAt || isFinal(entry.run.state)) {
      return { status: 'not-up', state: entry.run.state }
    }
    // never sooner than it was: who wants it gone stops it
    const ms = Math.min(ttl, this.options.up?.maxTtl ?? ttl)
    const expiresAt = Math.max(Date.parse(entry.run.expiresAt ?? '') || 0, this.now() + ms)
    entry.run.expiresAt = new Date(expiresAt).toISOString()
    this.record(entry, { type: 'extended', by: { iss: caller.iss, sub: caller.sub }, expiresAt: entry.run.expiresAt })
    this.expireLater(entry)
    return { status: 'ok', run: this.copy(entry.run) }
  }

  /**
   * Wakes a service run that sleeps, for its owner or who `mayOpen` it, as a request to its
   * endpoints would (visit): with the same check of its owner (`mayWake`) and the same places.
   * Answers why it did not wake when it could not.
   */
  wake(
    caller: Pick<Principal, 'iss' | 'sub'>,
    id: string,
    mayOpen?: (run: Run) => boolean,
    mayWake?: (run: Run) => string | undefined
  ):
    | { status: 'ok'; run: Run }
    | { status: 'not-found' }
    | { status: 'not-asleep'; state: RunState }
    | { status: 'refused'; reason: string; run: Run } {
    const entry = this.entries.get(id)
    if (!entry?.run.up || !(this.owns(caller, entry) || mayOpen?.(this.copy(entry.run)))) {
      return { status: 'not-found' }
    }
    if (entry.run.state !== 'asleep') {
      return { status: 'not-asleep', state: entry.run.state }
    }
    const refused = this.visit(id, mayWake)
    return refused
      ? { status: 'refused', reason: refused, run: this.copy(entry.run) }
      : { status: 'ok', run: this.copy(entry.run) }
  }

  /**
   * The service run an endpoint host belongs to: the newest that is up, so one that replaces
   * a run of the same name takes its hosts over as soon as it is up; else the newest that
   * had it, for a page that says how it stands. With the address of the endpoint when up.
   */
  endpoint(host: string): { run: Run; endpoint: RunEndpoint; target?: EndpointTarget } | undefined {
    let found: { entry: Entry; endpoint: RunEndpoint } | undefined
    for (const entry of this.entries.values()) {
      const endpoint = entry.run.up?.endpoints.find((candidate) => candidate.host === host)
      if (endpoint && (entry.run.state === 'up' || found?.entry.run.state !== 'up')) {
        found = { entry, endpoint }
      }
    }
    if (!found) {
      return undefined
    }
    const { entry, endpoint } = found
    const target =
      entry.run.state === 'up'
        ? entry.targets?.find((candidate) => candidate.service === endpoint.service && candidate.port === endpoint.port)
        : undefined
    return { run: this.copy(entry.run), endpoint: { ...endpoint }, ...(target ? { target } : {}) }
  }

  // The run that holds a sandbox: the oldest on it that is not over. It holds it from
  // when it is submitted, so the files are not moved under what an approver saw. A service
  // run that is up holds it no longer, so the agent can go on working while its services
  // run: an approved one works on a copy of the files, any other (on a host) in the sandbox
  // itself, which edits then write in through the directories they checked (see `write` of
  // HostSandboxFiles).
  holder(sandbox: string): string | undefined {
    return [...this.entries.values()].find(
      (entry) =>
        onSandbox(entry.run, sandbox) &&
        !isFinal(entry.run.state) &&
        entry.run.state !== 'up' &&
        entry.run.state !== 'asleep'
    )?.run.id
  }

  // The service runs of a sandbox that take its changed files: up, and not replaced or stopped
  // (a run of the same name that replaces one stops it, and it is still up until it ended, so
  // only the newest of a name syncs). A host's executor takes none: its sandbox's files are live.
  upOn(sandbox: string): Run[] {
    if (!this.options.executor.syncFiles) {
      return []
    }
    return [...this.entries.values()]
      .filter((entry) => entry.run.state === 'up' && !entry.run.stoppedBy && onSandbox(entry.run, sandbox))
      .map((entry) => this.copy(entry.run))
  }

  // Hands the changed files of a sandbox to the services of a service run that is up. False when
  // the run is not known here, is stopped, or its executor can not take them.
  syncFiles(id: string, changes: FileChanges): boolean {
    const entry = this.entries.get(id)
    if (!entry || entry.run.stoppedBy) {
      return false
    }
    return this.options.executor.syncFiles?.(this.copy(entry.run), changes) ?? false
  }

  // Cancels every run on a sandbox and resolves when none of them runs anymore.
  async stopSandbox(sandbox: string, reason: string): Promise<void> {
    const on = () => [...this.entries.values()].filter((entry) => onSandbox(entry.run, sandbox))
    on().forEach((entry) => this.stop(entry, reason))
    while (on().some((entry) => entry.run.state === 'running' || entry.run.state === 'up')) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  private stop(entry: Entry, reason?: string, by?: Identity): void {
    if (entry.run.state === 'queued') {
      this.queue.splice(this.queue.indexOf(entry), 1)
      this.finish(entry, 'cancelled', reason)
    } else if (entry.run.state === 'awaiting-approval') {
      this.finish(entry, 'cancelled', reason)
    } else if (entry.run.state === 'running') {
      // written down at once: a server that stops before the run did ends it on its next start
      entry.run.cancelling = true
      this.persist(entry)
      entry.abort.abort()
    } else if (entry.run.state === 'up') {
      entry.run.stoppedBy ??= by ?? 'replaced'
      entry.sleeping = false
      entry.restartTo = undefined
      this.persist(entry)
      entry.mover?.abort.abort()
      entry.abort.abort()
    } else if (entry.run.state === 'asleep') {
      entry.run.stoppedBy ??= by ?? 'replaced'
      this.finish(entry, 'succeeded')
    }
  }

  // The runs that wait for an approval, of anybody, oldest first. Who may see
  // them is for the caller to decide.
  waiting(): Run[] {
    return [...this.entries.values()]
      .filter((entry) => entry.run.state === 'awaiting-approval')
      .map((entry) => this.copy(entry.run))
  }

  // One run that waits (or waited), if `canDecide` says the decider uses one of the
  // accounts it still needs approved.
  getForApproval(id: string, canDecide: AccountCheck): Run | undefined {
    const entry = this.entries.get(id)
    if (!entry || !this.mayDecide(entry, canDecide)) {
      return undefined
    }
    return this.copy(entry.run)
  }

  // An approval covers the accounts the approver uses; the run is queued when all
  // of its accounts are covered. A rejection by anybody who covers one of them ends
  // it. Nobody decides on their own run.
  decide(
    decider: Pick<Principal, 'iss' | 'sub'>,
    id: string,
    outcome: 'approved' | 'rejected',
    canDecide: AccountCheck,
    reason?: string,
    // the run is refused, and fails with the reason it gives, when it no longer fits its owner's
    // lists at the approval (see refuseEntries)
    refusal?: (run: Run) => string | undefined
  ): DecisionResult {
    const entry = this.entries.get(id)
    if (!entry || !this.mayDecide(entry, canDecide)) {
      return { status: 'not-found' }
    }
    if (this.owns(decider, entry)) {
      return { status: 'own-run' }
    }
    if (entry.run.state !== 'awaiting-approval' || !entry.run.approvals) {
      return { status: 'not-waiting', state: entry.run.state }
    }
    const by = { iss: decider.iss, sub: decider.sub }
    const covered = entry.run.approvals.filter(
      (approval) => !approval.approvedBy && this.covers(entry, approval.account, canDecide)
    )
    if (outcome === 'approved' && covered.length === 0) {
      return { status: 'already-approved' }
    }
    const reasonNow = outcome === 'approved' ? refusal?.(this.copy(entry.run)) : undefined
    if (reasonNow) {
      this.finish(entry, 'failed', reasonNow)
      return { status: 'refused', reason: reasonNow }
    }
    const accounts = entry.run.approvals
      .filter((approval) => this.covers(entry, approval.account, canDecide))
      .map((approval) => approval.account)
    this.record(entry, { type: 'approval', outcome, by, accounts, ...(reason ? { reason } : {}) })
    if (outcome === 'rejected') {
      this.finish(entry, 'rejected', `rejected by ${by.sub}${reason ? `: ${reason}` : ''}`)
      return { status: 'ok', run: this.copy(entry.run) }
    }
    const approvedAt = this.timestamp()
    for (const approval of covered) {
      approval.approvedBy = by
      approval.approvedAt = approvedAt
    }
    if (entry.run.approvals.some((approval) => !approval.approvedBy)) {
      // some accounts still wait for somebody who uses them
      return { status: 'ok', run: this.copy(entry.run) }
    }
    this.clearTimer(entry)
    entry.run.state = 'queued'
    entry.run.queuedAt = this.timestamp()
    this.record(entry, { type: 'state', state: 'queued' })
    this.queue.push(entry)
    const approved = this.copy(entry.run)
    this.dispatch()
    return { status: 'ok', run: approved }
  }

  // The events after `after` (0 for all), and a way to follow new ones. The
  // listener is not called for a run that is already over.
  watch(
    owner: Pick<Principal, 'iss' | 'sub'>,
    id: string,
    after: number,
    listener: (event: StoredEvent) => void,
    canUse?: AccountCheck
  ): { events: StoredEvent[]; finished: boolean; stop: () => void } | undefined {
    const entry = this.find(owner, id, canUse)
    if (!entry) {
      return undefined
    }
    // a cursor past the end comes from a server that was killed after it sent what it did not
    // write down: those events are gone, the ones said again since have their numbers
    const last = entry.events.length
    const from = after > last ? Math.min(entry.run.lostAfter ?? last, last) : after
    const events = entry.events.filter((event) => event.seq > from)
    const finished = FINAL_STATES.includes(entry.run.state)
    if (!finished) {
      entry.listeners.add(listener)
    }
    return { events, finished, stop: () => entry.listeners.delete(listener) }
  }

  /**
   * The run once it is over (a service run: once it is up), or as it is after `ms` or when
   * `signal` aborts, for clients that can not hold a stream of events open (a tool call of
   * an agent).
   */
  async wait(
    owner: Pick<Principal, 'iss' | 'sub'>,
    id: string,
    ms: number,
    canUse?: AccountCheck,
    signal?: AbortSignal
  ): Promise<Run | undefined> {
    const entry = this.find(owner, id, canUse)
    if (!entry) {
      return undefined
    }
    // a service run is there once it is up, and at the commit it moves to
    const there = () => isFinal(entry.run.state) || (entry.run.state === 'up' && !entry.run.moving)
    if (!there() && ms > 0 && !this.closed && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const listener = (event: StoredEvent) => {
          if ((event.type === 'state' || event.type === 'moved') && there()) {
            done()
          }
        }
        const done = () => {
          clearTimeout(timer)
          entry.listeners.delete(listener)
          this.waiters.delete(done)
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        timer.unref()
        entry.listeners.add(listener)
        this.waiters.add(done)
        signal?.addEventListener('abort', done, { once: true })
      })
    }
    return this.copy(entry.run)
  }

  // The log of a run as far as it was kept, and whether it was cut off.
  logs(owner: Pick<Principal, 'iss' | 'sub'>, id: string, canUse?: AccountCheck): RunLog | undefined {
    const entry = this.find(owner, id, canUse)
    if (!entry) {
      return undefined
    }
    return this.logOf(entry)
  }

  // The log of any run, for a caller whose right to read it was checked already (an
  // entitlement with `observe`).
  logsOf(id: string): RunLog | undefined {
    const entry = this.entries.get(id)
    return entry ? this.logOf(entry) : undefined
  }

  private logOf(entry: Entry): RunLog {
    // only the events since the last read are looked at
    entry.index ??= new LogIndex()
    entry.index.update(entry.events)
    return {
      events: entry.events,
      index: entry.index,
      truncated: entry.truncated,
      ...(entry.run.lostAfter !== undefined ? { lostAfter: entry.run.lostAfter } : {}),
    }
  }

  /**
   * Stops accepting runs. Without a store the runs in flight are cancelled. With one they are
   * detached: a queued run stays in the queue of its record, and a running one or a service
   * run that is up stops its execution without cancelling what it started (RunContext.detached).
   * The next start takes them all back (restore). The executions get `closeTimeout` to stop,
   * then every run is written down as it is.
   */
  async close(): Promise<void> {
    this.closed = true
    const detach = !!this.options.store
    for (const entry of this.queue.splice(0)) {
      if (!detach) {
        this.finish(entry, 'cancelled')
      }
    }
    for (const entry of this.entries.values()) {
      if (entry.run.state === 'awaiting-approval' && !detach) {
        this.finish(entry, 'cancelled')
      } else if (!isFinal(entry.run.state)) {
        // the record keeps it waiting, asleep or up; the next start takes it back, with its time
        this.clearTimer(entry)
      }
    }
    // who waits for a run that waits for an approval is told how it stands now
    for (const done of [...this.waiters]) {
      done()
    }
    for (const entry of this.entries.values()) {
      if (detach && !isFinal(entry.run.state)) {
        // the next server starts the run at the commit it is at
        this.dropMove(entry)
      }
      if (entry.run.state === 'running' || entry.run.state === 'up') {
        // one that stops already (a cancel, its ttl, a sleep, a move) ends as it would
        if (detach && !entry.abort.signal.aborted) {
          entry.detached = true
          clearTimeout(entry.durationTimer)
        }
        entry.mover?.abort.abort()
        entry.abort.abort()
      }
    }
    // a server without a store waits for its cancels to clean up, however long they take
    const deadline = detach ? Date.now() + (this.options.closeTimeout ?? CLOSE_TIMEOUT) : Infinity
    const stopping = () =>
      new Set([
        ...this.executions.values(),
        ...this.moving.values(),
        ...[...this.entries.values()].filter(
          (entry) => (entry.run.state === 'running' || entry.run.state === 'up') && !entry.detached
        ),
      ])
    while (stopping().size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const left = stopping().size
    if (left > 0) {
      this.options.log?.(
        `the server stops while ${left} ${
          left === 1 ? 'run still stops, it is' : 'runs still stop, they are'
        } written down as ${left === 1 ? 'it is' : 'they are'}`
      )
    }
    if (detach) {
      // with all they said, for the start that resumes them
      this.written = true
      for (const entry of this.entries.values()) {
        clearTimeout(entry.persistTimer)
        if (!isFinal(entry.run.state)) {
          this.persist(entry, true)
        }
      }
    }
    // the runs that were stopped are written down before the server is gone, and the records
    // of evicted runs are gone from the store
    await Promise.all([...this.entries.values()].map((entry) => entry.saving))
    await Promise.all([...this.removing])
  }

  private find(owner: Pick<Principal, 'iss' | 'sub'>, id: string, canUse?: AccountCheck): Entry | undefined {
    const entry = this.entries.get(id)
    return entry && (this.owns(owner, entry) || (canUse && this.mayDecide(entry, canUse))) ? entry : undefined
  }

  // Whoever uses an account the run needed approved is to see it and decide.
  private mayDecide(entry: Entry, canDecide: AccountCheck): boolean {
    return (entry.run.approvals ?? []).some((approval) => this.covers(entry, approval.account, canDecide))
  }

  // whether the decider covers an account of the run: the entries the run reads as it are the ones
  // they must be allowed to read
  private covers(entry: Entry, account: string, canDecide: AccountCheck): boolean {
    return canDecide(account, entriesOf(admittedEntries(entry.run), account))
  }

  private expire(entry: Entry): void {
    if (entry.run.state === 'awaiting-approval') {
      this.finish(entry, 'rejected', 'nobody approved it in time')
    }
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer) {
      entry.timer()
      entry.timer = undefined
    }
  }

  private owns(owner: Pick<Principal, 'iss' | 'sub'>, entry: Entry): boolean {
    return entry.run.owner.iss === owner.iss && entry.run.owner.sub === owner.sub
  }

  private copy(run: Run): Run {
    return {
      ...run,
      ...(run.up ? { up: JSON.parse(JSON.stringify(run.up)) } : {}),
      ...(run.stoppedBy && typeof run.stoppedBy === 'object' ? { stoppedBy: { ...run.stoppedBy } } : {}),
      tasks: [...run.tasks],
      source: { ...run.source },
      options: JSON.parse(JSON.stringify(run.options)),
      owner: { ...run.owner },
      accounts: [...run.accounts],
      ...(run.approvals ? { approvals: JSON.parse(JSON.stringify(run.approvals)) } : {}),
      ...(run.results ? { results: JSON.parse(JSON.stringify(run.results)) } : {}),
      ...(run.phases ? { phases: run.phases.map((phase) => ({ ...phase })) } : {}),
      ...(run.moves ? { moves: run.moves.map((move) => ({ ...move })) } : {}),
      ...(run.moving ? { moving: { ...run.moving } } : {}),
    }
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString()
  }

  // What a caller has now, against what they may have.
  private checkLimits(owner: Pick<Principal, 'iss' | 'sub'>, waiting: boolean): void {
    const limits = this.options.limits
    if (!limits) {
      return
    }
    const usage = this.usage(owner)
    if (waiting && usage.waiting.length >= limits.waiting) {
      throw new QuotaError(`you have ${limits.waiting} runs waiting for an approval, wait for a decision or cancel one`)
    }
    if (!waiting && usage.queued.length >= limits.queued) {
      throw new QuotaError(`you have ${limits.queued} runs in the queue, wait for one to start or cancel one`)
    }
  }

  // Service runs that are starting or up, of the caller and of everybody, against what may
  // be. One that is asleep does not count: it asks for a place when it wakes (visit). The runs
  // of a caller with one name take one place: the newest replaces the others once it is up,
  // and an older one that gets up after it goes (markUp), so a new run of a name the caller
  // has does not need another. Several of one name that are still starting share it too:
  // what they take while they start is held by runs.limits.running and maxConcurrent.
  private checkUpLimits(owner: Pick<Principal, 'iss' | 'sub'>, name: string): void {
    // what a caller keeps asleep is held by a limit of its own: a run that sleeps may keep the
    // volumes of its services. A run of a name the caller has a run of (asleep, up or
    // starting) replaces it, it is not one more.
    const asleep = this.options.up?.asleep
    if (asleep !== undefined) {
      const open = [...this.entries.values()].filter(
        (entry) => entry.run.up && !isFinal(entry.run.state) && this.owns(owner, entry)
      )
      const sleeping = new Set(open.filter((entry) => entry.run.state === 'asleep').map((entry) => entry.run.up?.name))
      if (!open.some((entry) => entry.run.up?.name === name) && sleeping.size >= asleep) {
        throw new QuotaError(`you have ${asleep} service runs asleep, stop one or wait for its end`)
      }
    }
    const full = this.upLimitReached(owner, name)
    if (full === 'caller') {
      throw new QuotaError(
        `you have ${this.options.up?.perCaller} service runs starting or up, stop one or wait for its end`
      )
    }
    if (full === 'server') {
      throw new RunError(`the server has ${this.options.up?.total} service runs starting or up, try again later`)
    }
  }

  // Whose limit a service run of the caller with this name would go over, if any
  private upLimitReached(owner: Pick<Principal, 'iss' | 'sub'>, name: string): 'caller' | 'server' | undefined {
    const limits = this.options.up
    if (!limits) {
      return undefined
    }
    const places = new Set<string>()
    const mine = new Set<string>()
    for (const entry of this.entries.values()) {
      if (!entry.run.up || isFinal(entry.run.state) || entry.run.state === 'asleep') {
        continue
      }
      places.add(JSON.stringify([entry.run.owner.iss, entry.run.owner.sub, entry.run.up.name]))
      if (this.owns(owner, entry)) {
        mine.add(entry.run.up.name)
      }
    }
    if (mine.has(name)) {
      return undefined
    }
    if (mine.size >= limits.perCaller) {
      return 'caller'
    }
    if (places.size >= limits.total) {
      return 'server'
    }
    return undefined
  }

  // A host is one run's, or a run's that replaces it (same owner and name) once it is up:
  // two labels that come out the same are refused, they would reach each other's services.
  private checkHosts(owner: Pick<Principal, 'iss' | 'sub'>, up: ServiceRunSpec): void {
    const hosts = new Set(up.endpoints.map((endpoint) => endpoint.host))
    for (const entry of this.entries.values()) {
      if (isFinal(entry.run.state) || !entry.run.up) {
        continue
      }
      const taken = entry.run.up.endpoints.find((endpoint) => hosts.has(endpoint.host))
      if (taken && !(this.owns(owner, entry) && entry.run.up.name === up.name)) {
        const error = new RunError(`the address ${taken.host} is another service run's, pick another name`)
        error.status = 409
        throw error
      }
    }
  }

  private runningOf(owner: Pick<Principal, 'iss' | 'sub'>): number {
    return this.usage(owner).running.length
  }

  // The run on the same sandbox that executes: a sandbox runs one at a time. One that executed
  // before a restart and resumes holds it from the queue too: what it runs on in the sandbox's
  // runner is not another run's to clean up.
  private sandboxBusy(run: Run): string | undefined {
    const source = run.source
    if (source.type !== 'sandbox') {
      return undefined
    }
    const resuming = this.entries.get(run.id)?.resumed
    return [...this.entries.values()].find(
      (entry) =>
        onSandbox(entry.run, source.id) &&
        (entry.run.state === 'running' ||
          (entry.run.state === 'queued' && entry.resumed && !resuming && entry.run.id !== run.id))
    )?.run.id
  }

  // The run that executes and holds what the run would (RunExecutor.excludes)
  private held(run: Run): string | undefined {
    const executor = this.options.executor
    if (!executor.excludes) {
      return undefined
    }
    return [...this.entries.values()].find(
      (entry) => entry.run.state === 'running' && entry.run.id !== run.id && executor.excludes?.(run, entry.run)
    )?.run.id
  }

  // What keeps a queued run from starting, checked as dispatch checks it: what holds it
  // even when a place frees up is named first.
  // `runningOf` counts the runs of the owner that execute; a snapshot passes one that
  // counted all owners once, so a look at the queue costs the runs once and not per entry
  private waitReason(entry: Entry, runningOf = (owner: Run['owner']) => this.runningOf(owner)): WaitReason {
    const limit = this.options.limits?.running ?? Infinity
    const running = runningOf(entry.run.owner)
    if (running >= limit) {
      return { type: 'own-limit', running, limit }
    }
    const sandbox = this.sandboxBusy(entry.run)
    if (sandbox) {
      return { type: 'sandbox', run: sandbox }
    }
    const holder = this.held(entry.run)
    if (holder) {
      return { type: 'held', run: holder }
    }
    if (this.running >= this.maxConcurrent) {
      return { type: 'place', used: this.running, max: this.maxConcurrent }
    }
    return { type: 'starting' }
  }

  // The first run in the queue whose caller has a place left: one caller with many runs
  // does not keep the others from the machine. A run on a sandbox another run works on
  // waits for it, as does one that needs what an executing run holds.
  private dispatch(): void {
    // the runs left in the queue start with the next server
    while (this.running < this.maxConcurrent && !this.closed) {
      const perCaller = this.options.limits?.running ?? Infinity
      const index = this.queue.findIndex(
        (entry) => this.runningOf(entry.run.owner) < perCaller && !this.sandboxBusy(entry.run) && !this.held(entry.run)
      )
      if (index < 0) {
        // the moves that wait for a place
        for (const entry of this.entries.values()) {
          if (entry.pendingMove && entry.run.state === 'up' && !entry.mover) {
            this.beginMove(entry)
          }
        }
        return
      }
      const [entry] = this.queue.splice(index, 1)
      this.running++
      const execution: Promise<void> = this.execute(entry).finally(() => {
        this.executions.delete(execution)
        // a service run that is up gave its place back already
        if (!entry.released) {
          this.running--
        }
        this.dispatch()
      })
      this.executions.set(execution, entry)
    }
  }

  private async execute(entry: Entry): Promise<void> {
    // a run that resumes executes again: what it left is this execution's to remove, and its
    // time counts from its first start (a service run that was up gets it again)
    const resumed = !!entry.resumed
    const continues = resumed && !!entry.run.startedAt && !entry.run.upAt
    entry.resumed = false
    // the class its pods take: decided once, when a run without a class field first starts (or a
    // record written before classes resumes), and kept after that. null means no class applies and
    // stays null. A stored class the operator removed from the list becomes null and stays null.
    if (entry.run.priorityClass === undefined) {
      if (this.options.priorityClassOf) {
        entry.run.priorityClass = this.options.priorityClassOf(entry.run) ?? null
      }
    } else if (
      typeof entry.run.priorityClass === 'string' &&
      this.options.priorityClassListed &&
      !this.options.priorityClassListed(entry.run.priorityClass)
    ) {
      entry.run.priorityClass = null
    }
    entry.run.state = 'running'
    if (!continues) {
      entry.run.startedAt = this.timestamp()
    }
    this.record(entry, { type: 'state', state: 'running' })
    // a service run gets this long to be up, then its ttl counts
    const limit = this.options.maxDuration
    const ran = continues ? Math.max(0, this.now() - Date.parse(entry.run.startedAt as string)) : 0
    entry.durationTimer = limit
      ? setTimeout(
          () => {
            entry.timedOut = true
            entry.abort.abort()
          },
          Math.max(0, limit - ran)
        )
      : undefined
    entry.durationTimer?.unref()
    const token = {}
    entry.holder = token
    // the commit of a move whose services are not up there yet
    const landing = entry.landing && !entry.landing.recorded ? entry.landing.change : undefined
    const run = landing
      ? { ...this.copy(entry.run), source: { ...landing.source }, ...(landing.plan ? { plan: landing.plan } : {}) }
      : this.copy(entry.run)
    try {
      const durations = this.durationsOf(run)
      await this.options.executor.execute(run, {
        emit: (event) => this.record(entry, event),
        signal: entry.abort.signal,
        detached: () => !!entry.detached,
        ...(resumed
          ? {
              resumed: {
                logs: cursorsOf(entry.cursors),
                // the commands it started in a sandbox's runner, which a run that went on
                // takes up again
                ...(continues ? { outputs: { ...entry.outputs } } : {}),
              },
            }
          : {}),
        ...(Object.keys(durations).length > 0 ? { durations } : {}),
        ...(this.options.artifacts && !entry.run.up
          ? {
              artifacts: {
                directory: this.options.artifacts.directoryOf(run.id),
                maxBytes: this.options.artifacts.maxBytes,
              },
            }
          : {}),
        ...(entry.run.up
          ? {
              up: (targets: EndpointTarget[]) => this.markUp(entry, targets),
              keep: () => (entry.holder === token ? this.keepOf(entry) : 'everything'),
            }
          : {}),
      })
      if (entry.holder !== token || entry.detached) {
        // a move took the services over, or the run resumes with the next server
        return
      }
      if (this.fallBack(entry, entry.timedOut ? this.tooLong() : 'its services stopped before they were up')) {
        return
      }
      if (entry.restartTo || entry.sleeping) {
        this.stopped(entry)
      } else if (entry.run.upAt) {
        // services stay until they are stopped: ones that stopped on their own failed
        this.endServices(entry, 'the services stopped on their own')
      } else {
        this.finish(
          entry,
          entry.timedOut ? 'failed' : entry.abort.signal.aborted ? 'cancelled' : 'succeeded',
          entry.timedOut ? this.tooLong() : undefined
        )
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (entry.holder !== token || entry.detached) {
        return
      }
      if (this.fallBack(entry, entry.timedOut ? this.tooLong() : message)) {
        return
      }
      if (entry.restartTo || entry.sleeping) {
        this.stopped(entry)
      } else if (entry.run.upAt) {
        this.endServices(entry, message)
      } else {
        const cancelled = entry.abort.signal.aborted && !entry.timedOut
        this.finish(
          entry,
          cancelled ? 'cancelled' : 'failed',
          entry.timedOut ? this.tooLong() : cancelled ? undefined : message
        )
      }
    } finally {
      clearTimeout(entry.durationTimer)
    }
  }

  // The services of a service run are ready: its ttl counts from now, its place of
  // maxConcurrent goes to the next run, and an older run of its owner with the same name
  // stops, so its hosts are this run's.
  private markUp(entry: Entry, targets: EndpointTarget[]): void {
    const spec = entry.run.up
    if (!spec || entry.run.state !== 'running' || entry.abort.signal.aborted) {
      return
    }
    clearTimeout(entry.durationTimer)
    entry.durationTimer = undefined
    entry.targets = targets.map((target) => ({ ...target, address: { ...target.address } }))
    // the services got up at the commit of a move: the run is there now
    const landing = entry.landing
    entry.landing = undefined
    if (landing && !landing.recorded) {
      this.moveTo(entry, landing.change)
    }
    entry.run.state = 'up'
    delete entry.run.resumes
    // one reading of the clock, so the ttl is exactly expiresAt - upAt
    const now = this.now()
    // the ttl counts from the first time, not from a wake
    if (!entry.run.upAt) {
      entry.run.upAt = new Date(now).toISOString()
      entry.run.expiresAt = new Date(now + spec.ttl).toISOString()
    }
    if (spec.sleepTtl) {
      entry.run.sleepsAt = new Date(now + spec.sleepTtl).toISOString()
    }
    this.record(entry, { type: 'state', state: 'up' })
    this.expireLater(entry)
    entry.released = true
    this.running--
    const entries = [...this.entries.values()]
    for (const other of entries.slice(0, entries.indexOf(entry))) {
      if (
        other.run.up?.name === spec.name &&
        this.owns(entry.run.owner, other) &&
        !isFinal(other.run.state) &&
        other.run.state !== 'awaiting-approval'
      ) {
        other.run.stoppedBy = 'replaced'
        this.stop(other, `replaced by ${entry.run.id}`)
      }
    }
    // A newer run of the name that is up or asleep already (this one waited for an approval
    // while it got up) is what the owner started last: this one goes, so the runs of a name,
    // which take one place of runs.up.limits, never hold more than one set of services.
    const newer = entries
      .slice(entries.indexOf(entry) + 1)
      .find(
        (other) =>
          other.run.up?.name === spec.name &&
          this.owns(entry.run.owner, other) &&
          (other.run.state === 'up' || other.run.state === 'asleep')
      )
    if (newer) {
      entry.run.stoppedBy = 'replaced'
      this.stop(entry, `replaced by ${newer.run.id}`)
    }
    this.dispatch()
    if (!newer) {
      // a move that came while it started or woke
      this.beginMove(entry)
    }
  }

  /**
   * The service run of the caller of this name that a run of theirs would replace: the newest
   * that is not over and waits for no approval. RunRegistry.move moves it instead, when it
   * runs the same.
   */
  named(owner: Pick<Principal, 'iss' | 'sub'>, name: string): Run | undefined {
    const entry = [...this.entries.values()]
      .reverse()
      .find(
        (candidate) =>
          candidate.run.up?.name === name &&
          this.owns(owner, candidate) &&
          !isFinal(candidate.run.state) &&
          candidate.run.state !== 'awaiting-approval'
      )
    return entry ? this.copy(entry.run) : undefined
  }

  /**
   * Moves a service run of the caller to another commit of its repository, in place of a new
   * run that replaces it: it keeps its id, its addresses, its volumes and its place. Queued or
   * asleep, it starts the new commit when it starts; up, it moves there now (see
   * RunExecutor.movesBeside), starting or waking, once it is up. A later move takes the place
   * of one that did not begin yet, and stops one that executes. `ttl` moves its end to that
   * long from now, if that is later. Undefined when the run is not the caller's to move.
   */
  move(owner: Pick<Principal, 'iss' | 'sub'>, id: string, change: RunMoveChange): Run | undefined {
    const entry = this.entries.get(id)
    const state = entry?.run.state
    if (
      !entry ||
      !this.owns(owner, entry) ||
      !entry.run.up ||
      entry.run.source.type !== 'ref' ||
      !state ||
      isFinal(state) ||
      state === 'awaiting-approval' ||
      this.closed
    ) {
      return undefined
    }
    const by = { iss: owner.iss, sub: owner.sub }
    if (change.owner) {
      entry.run.owner = { ...change.owner }
    }
    if (change.ttl !== undefined) {
      if (entry.run.upAt) {
        const ms = Math.min(change.ttl, this.options.up?.maxTtl ?? change.ttl)
        const expiresAt = Math.max(Date.parse(entry.run.expiresAt ?? '') || 0, this.now() + ms)
        if (new Date(expiresAt).toISOString() !== entry.run.expiresAt) {
          entry.run.expiresAt = new Date(expiresAt).toISOString()
          this.record(entry, { type: 'extended', by, expiresAt: entry.run.expiresAt })
        }
      } else {
        entry.run.up.ttl = Math.max(entry.run.up.ttl, change.ttl)
      }
    }
    if (state === 'queued' && entry.landing && !entry.landing.recorded) {
      // it starts again at the commit of a move: at this one instead
      entry.landing.change = change
      entry.run.moving = { commit: change.source.commit, ref: change.source.ref, since: this.timestamp() }
      return this.copy(entry.run)
    }
    if (state === 'queued' || state === 'asleep') {
      if (entry.run.upAt) {
        // it was up at the commit it is at: a wake that fails at the new one goes back there
        entry.landing = {
          change,
          from: entry.landing?.from ?? this.landingFrom(entry),
          recorded: true,
        }
      }
      this.moveTo(entry, change)
      if (state === 'asleep') {
        this.expireLater(entry)
      }
      return this.copy(entry.run)
    }
    // running or up: once it is up, beside its services
    entry.pendingMove = change
    entry.run.moving = { commit: change.source.commit, ref: change.source.ref, since: this.timestamp() }
    // one that executes goes, the newer commit is what is wanted
    entry.mover?.abort.abort()
    if (state === 'up') {
      // a move counts as a request: the run does not sleep under it
      this.keepAwake(entry)
      this.beginMove(entry)
    }
    return this.copy(entry.run)
  }

  // The run is at the commit of `change` now
  private moveTo(entry: Entry, change: RunMoveChange, error?: string): void {
    const move: RunMove = {
      commit: change.source.commit,
      ref: change.source.ref,
      at: this.timestamp(),
      ...(error ? { error } : {}),
    }
    if (!error) {
      entry.run.source = { ...change.source }
      if (change.plan) {
        entry.run.plan = change.plan
      }
    }
    entry.run.moves = [...(entry.run.moves ?? []), move]
    if (!entry.pendingMove && !entry.mover) {
      delete entry.run.moving
    }
    this.record(entry, {
      type: 'moved',
      commit: move.commit,
      ref: move.ref,
      ...(error ? { error } : {}),
    })
  }

  private keepAwake(entry: Entry): void {
    const sleepTtl = entry.run.up?.sleepTtl
    if (sleepTtl && entry.run.state === 'up') {
      entry.run.sleepsAt = new Date(this.now() + sleepTtl).toISOString()
      this.expireLater(entry)
    }
  }

  // The move that waits, once the run is up and no other move executes
  private beginMove(entry: Entry): void {
    const change = entry.pendingMove
    if (!change || entry.run.state !== 'up' || entry.mover || entry.restartTo || entry.abort.signal.aborted) {
      return
    }
    const beside = !!this.options.executor.movesBeside?.(this.copy(entry.run))
    if (
      beside &&
      (this.running >= this.maxConcurrent ||
        this.runningOf(entry.run.owner) >= (this.options.limits?.running ?? Infinity))
    ) {
      // it executes as a run does: it waits for a place (dispatch)
      return
    }
    entry.pendingMove = undefined
    entry.run.moving = { commit: change.source.commit, ref: change.source.ref, since: this.timestamp() }
    this.record(entry, {
      type: 'log',
      task: 'hammerkit',
      stream: 'stdout',
      text: `moving ${entry.run.source.type === 'ref' ? `from ${entry.run.source.commit} ` : ''}to ${
        change.source.commit
      }`,
    })
    if (!beside) {
      // its services stop, their volumes kept, and it starts again at the commit
      entry.restartTo = change
      entry.abort.abort()
      return
    }
    const token = {}
    const abort = new AbortController()
    const mover: NonNullable<Entry['mover']> = { token, abort, change, counted: true }
    this.running++
    // it gets as long as a run gets to be up
    const limit = this.options.maxDuration
    if (limit) {
      mover.timer = setTimeout(() => {
        mover.timedOut = true
        abort.abort()
      }, limit)
      mover.timer.unref()
    }
    entry.mover = mover
    const run: Run = {
      ...this.copy(entry.run),
      source: { ...change.source },
      ...(change.plan ? { plan: change.plan } : {}),
    }
    const execution = this.executeMove(entry, token, abort, run)
    this.moving.set(execution, entry)
    void execution.finally(() => this.moving.delete(execution))
  }

  // A move beside the services of a run that is up: once its services are ready it holds them
  // (moved), and its end is the run's. One that ends before leaves the run where it was.
  private async executeMove(entry: Entry, token: object, abort: AbortController, run: Run): Promise<void> {
    let failure: string | undefined
    try {
      await this.options.executor.execute(run, {
        emit: (event) => this.record(entry, event),
        signal: abort.signal,
        detached: () => !!entry.detached,
        up: (targets) => this.moved(entry, token, targets),
        keep: () => (entry.holder === token ? this.keepOf(entry) : 'everything'),
      })
      failure = abort.signal.aborted ? 'the move was stopped' : 'its services stopped before they were up'
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e)
    }
    const mover = entry.mover?.token === token ? entry.mover : undefined
    if (mover?.timedOut) {
      failure = `the move took longer than ${formatDuration(this.options.maxDuration as number)} and was stopped`
    }
    this.releaseMover(mover)
    if (entry.detached) {
      // the run resumes with the next server, at the commit it is at
      return
    }
    if (entry.holder === token) {
      // the run's services were this execution's
      if (entry.restartTo || entry.sleeping) {
        this.stopped(entry)
      } else {
        this.endServices(entry, failure === 'the move was stopped' ? 'the services stopped on their own' : failure)
      }
      return
    }
    if (entry.mover?.token !== token) {
      return
    }
    entry.mover = undefined
    if (isFinal(entry.run.state)) {
      return
    }
    this.moveTo(entry, { source: run.source as RunMoveChange['source'] }, failure)
    this.beginMove(entry)
    this.dispatch()
  }

  // A move that took the services over or ended gives its place back
  private releaseMover(mover: Entry['mover']): void {
    if (!mover?.counted) {
      return
    }
    mover.counted = false
    clearTimeout(mover.timer)
    this.running--
  }

  // The services of a move are ready: they are the run's from now, at its commit, and the
  // execution that held the services until now leaves them to it.
  private moved(entry: Entry, token: object, targets: EndpointTarget[]): void {
    const mover = entry.mover
    if (!mover || mover.token !== token || mover.abort.signal.aborted || entry.run.state !== 'up') {
      return
    }
    entry.mover = undefined
    this.releaseMover(mover)
    const previous = entry.abort
    entry.abort = mover.abort
    entry.holder = token
    entry.targets = targets.map((target) => ({ ...target, address: { ...target.address } }))
    this.moveTo(entry, mover.change)
    this.keepAwake(entry)
    previous.abort()
    this.beginMove(entry)
    this.dispatch()
  }

  // The services of a run stopped to sleep, or to start again at the commit of a move
  private stopped(entry: Entry): void {
    if (!entry.restartTo) {
      if (entry.run.stoppedBy) {
        // a stop came while its services stopped to sleep: it ends
        this.finish(entry, 'succeeded')
        return
      }
      this.sleep(entry)
      return
    }
    // the newest move, one that came while the services stopped
    const restart = entry.pendingMove ?? entry.restartTo
    entry.restartTo = undefined
    entry.pendingMove = undefined
    if (this.closed) {
      // the record keeps it asleep, at the commit it was up at
      this.moveTo(entry, restart, 'the server stopped before the services were up at the commit')
      this.leaveForRestart(entry)
      return
    }
    // up at its commit, the run is there (markUp); else it goes back (fallBack)
    entry.landing = {
      change: restart,
      from: this.landingFrom(entry),
      recorded: false,
    }
    entry.run.moving = { commit: restart.source.commit, ref: restart.source.ref, since: this.timestamp() }
    this.requeue(entry)
  }

  /**
   * The execution that started the services at the commit of a move ended before they were
   * up: the run goes back to the commit it was up at, with its volumes, and starts there
   * again. The move says why it did not get there. False when no move was landing, or the
   * run was stopped.
   */
  private fallBack(entry: Entry, error: string): boolean {
    const landing = entry.landing
    if (!landing || entry.run.stoppedBy) {
      return false
    }
    entry.landing = undefined
    const from = landing.from.source
    entry.run.source = { ...from }
    if (landing.from.plan) {
      entry.run.plan = landing.from.plan
    }
    this.moveTo(entry, landing.change, error)
    this.record(entry, {
      type: 'log',
      task: 'hammerkit',
      stream: 'stderr',
      text: `did not get up at ${landing.change.source.commit}, starting again at ${from.commit}: ${error}`,
    })
    if (this.closed) {
      this.leaveForRestart(entry)
      return true
    }
    this.requeue(entry)
    return true
  }

  // The server stops: a move that waits, executes beside the services or starts them at its
  // commit does not get there, the run stays at the commit it is at and says so
  private dropMove(entry: Entry): void {
    const landing = entry.landing && !entry.landing.recorded ? entry.landing : undefined
    const change = entry.mover?.change ?? entry.pendingMove ?? landing?.change
    if (!change) {
      return
    }
    entry.pendingMove = undefined
    if (landing) {
      entry.landing = undefined
      entry.run.source = { ...landing.from.source }
      if (landing.from.plan) {
        entry.run.plan = landing.from.plan
      }
    }
    // the execution of a move ends with the server, its record says where it got
    const mover = entry.mover
    entry.mover = undefined
    this.moveTo(entry, change, MOVE_LOST)
    entry.mover = mover
  }

  // The server stops while the services of a run stop to start again at another commit: it
  // sleeps in its record if it may, else the next server resumes it at the commit it was up at
  private leaveForRestart(entry: Entry): void {
    if (this.maySleep(entry) && this.options.store) {
      this.sleep(entry)
    } else if (this.options.store) {
      entry.targets = undefined
      entry.run.state = 'queued'
      this.record(entry, { type: 'state', state: 'queued' })
    } else {
      this.finish(entry, 'failed', 'the server stopped while the services were up, start them again')
    }
  }

  // where a run that moves goes back to: the commit it is at (service runs start from a ref)
  private landingFrom(entry: Entry): NonNullable<Entry['landing']>['from'] {
    return {
      source: { ...(entry.run.source as RunMoveChange['source']) },
      ...(entry.run.plan ? { plan: entry.run.plan } : {}),
    }
  }

  // The run starts again, its volumes kept
  private requeue(entry: Entry): void {
    entry.sleeping = false
    entry.targets = undefined
    entry.abort = new AbortController()
    entry.released = false
    entry.timedOut = false
    entry.run.state = 'queued'
    this.record(entry, { type: 'state', state: 'queued' })
    this.queue.push(entry)
    this.dispatch()
  }

  // Stops a service run at its expiry, and puts one that is up to sleep at its sleepsAt.
  private expireLater(entry: Entry): void {
    this.clearTimer(entry)
    const expiresAt = Date.parse(entry.run.expiresAt ?? '')
    const sleepsAt = entry.run.state === 'up' ? Date.parse(entry.run.sleepsAt ?? '') : NaN
    const next = Number.isFinite(sleepsAt) ? Math.min(expiresAt, sleepsAt) : expiresAt
    entry.timer = setLongTimeout(
      () => {
        if (isFinal(entry.run.state)) {
          return
        }
        if (Date.parse(entry.run.expiresAt ?? '') <= this.now()) {
          entry.run.stoppedBy ??= 'ttl'
          entry.sleeping = false
          if (entry.run.state === 'asleep') {
            this.finish(entry, 'succeeded')
          } else {
            this.stop(entry)
          }
          return
        }
        if (entry.run.state === 'up' && Date.parse(entry.run.sleepsAt ?? '') <= this.now()) {
          if (entry.run.stoppedBy || entry.abort.signal.aborted) {
            // it stops already: it ends, it does not sleep
            return
          }
          if (entry.mover || entry.pendingMove || entry.restartTo) {
            // it moves: it sleeps once its services are at the new commit
            this.keepAwake(entry)
            return
          }
          entry.sleeping = true
          entry.abort.abort()
          return
        }
        this.expireLater(entry)
      },
      Math.max(0, next - this.now())
    )
  }

  private keepsVolumes(): boolean {
    return this.options.up?.keepVolumes !== false
  }

  // What the executor of a service run keeps of its services once they stopped, as it asks:
  // the volumes of a run that sleeps, on a server that keeps them. What it was told stays in
  // the record, so the volumes are removed (RunExecutor.forget) when the run ends asleep, or
  // when a stop came after the sleep began.
  private keepOf(entry: Entry): 'volumes' | undefined {
    // a run that starts again at another commit, or with the next server, keeps them on any server
    if (entry.restartTo || entry.landing || entry.detached || (entry.sleeping && this.keepsVolumes())) {
      entry.run.volumesKept = true
      return 'volumes'
    }
    delete entry.run.volumesKept
    return undefined
  }

  // Whether a service run sleeps instead of ending: it has a sleepTtl, its ttl has not
  // ended, and it starts from a commit (the files of a sandbox change under it).
  private maySleep(entry: Entry): boolean {
    return (
      !!entry.run.up?.sleepTtl &&
      !!entry.run.upAt &&
      entry.run.source.type === 'ref' &&
      Date.parse(entry.run.expiresAt ?? '') > this.now()
    )
  }

  // The services stopped, the run waits for a request to wake it, or for its end.
  private sleep(entry: Entry): void {
    entry.sleeping = false
    entry.targets = undefined
    entry.run.state = 'asleep'
    delete entry.run.sleepsAt
    this.record(entry, { type: 'state', state: 'asleep' })
    this.expireLater(entry)
  }

  /**
   * A request to an endpoint of a service run: one that is up stays up for its sleepTtl from
   * now, one that is asleep is started again, if `mayWake` finds its owner may still run it
   * (else it ends) and there is a place of runs.up.limits for it (else it sleeps on, and the
   * next request asks again). Answers why it was not woken, or undefined.
   */
  visit(id: string, mayWake?: (run: Run) => string | undefined): string | undefined {
    const entry = this.entries.get(id)
    if (!entry?.run.up) {
      return undefined
    }
    const sleepTtl = entry.run.up.sleepTtl
    if (entry.run.state === 'up' && sleepTtl) {
      // only kept in memory: a run that resumes after a restart is up for its sleepTtl from then
      entry.run.sleepsAt = new Date(this.now() + sleepTtl).toISOString()
      return undefined
    }
    if (entry.run.state !== 'asleep' || this.closed) {
      return undefined
    }
    if (!this.maySleep(entry)) {
      this.expireLater(entry)
      return 'its time ran out'
    }
    const refused = mayWake?.(this.copy(entry.run))
    if (refused) {
      this.finish(entry, 'failed', refused)
      return refused
    }
    const full = this.upLimitReached(entry.run.owner, entry.run.up.name)
    if (full === 'caller') {
      return 'its owner has as many service runs starting or up as they may, it wakes once one of them stops or sleeps'
    }
    if (full === 'server') {
      return 'the server has as many service runs starting or up as it may, it wakes once one of them stops or sleeps'
    }
    this.clearTimer(entry)
    entry.abort = new AbortController()
    entry.released = false
    entry.timedOut = false
    entry.run.wakes = (entry.run.wakes ?? 0) + 1
    entry.run.state = 'queued'
    entry.run.queuedAt = this.timestamp()
    this.record(entry, { type: 'state', state: 'queued' })
    this.queue.push(entry)
    this.dispatch()
    return undefined
  }

  // The end of a run that was up: stopped by somebody, its ttl or a newer run it succeeded,
  // stopped by a server without a store going away it failed (one with a store detaches it).
  private endServices(entry: Entry, failure: string): void {
    if (entry.timedOut) {
      this.finish(entry, 'failed', this.tooLong())
    } else if (!entry.abort.signal.aborted) {
      this.finish(entry, 'failed', failure)
    } else if (entry.run.stoppedBy) {
      this.finish(entry, 'succeeded')
    } else {
      this.finish(entry, 'failed', 'the server stopped while the services were up, start them again')
    }
  }

  private tooLong(): string {
    return `the run took longer than ${formatDuration(this.options.maxDuration as number)} and was stopped`
  }

  private finish(entry: Entry, state: RunState, error?: string): void {
    this.clearTimer(entry)
    clearTimeout(entry.durationTimer)
    entry.targets = undefined
    entry.pendingMove = undefined
    entry.restartTo = undefined
    entry.landing = undefined
    entry.mover?.abort.abort()
    entry.mover = undefined
    delete entry.run.moving
    if (entry.run.volumesKept || entry.resumed) {
      // it ends without waking, or after a restart: what was kept for it, or what an execution
      // before the restart left, goes
      delete entry.run.volumesKept
      entry.resumed = false
      const run = this.copy(entry.run)
      Promise.resolve()
        .then(() => this.options.executor.forget?.(run))
        .catch(
          (e) =>
            this.options.log?.(
              `the volumes run ${run.id} kept could not be removed: ${e instanceof Error ? e.message : e}`
            )
        )
    }
    delete entry.run.cancelling
    entry.run.state = state
    entry.run.finishedAt = this.timestamp()
    if (error) {
      entry.run.error = error
    }
    // a task the executor did not see to its end did not finish
    for (const result of Object.values(entry.run.results ?? {})) {
      if (result.status === 'running') {
        result.status = 'cancelled'
        result.finishedAt = entry.run.finishedAt
      }
    }
    this.record(entry, { type: 'state', state, ...(error ? { error } : {}) }, true)
    entry.listeners.clear()
    try {
      this.options.onFinished?.(this.copy(entry.run), { ...entry.keys })
    } catch (e) {
      this.options.log?.(
        `run ${entry.run.id} ended, but what it passed was not kept: ${e instanceof Error ? e.message : e}`
      )
    }
    this.evict()
  }

  private record(entry: Entry, recorded: RunEvent, force = false): void {
    if (recorded.type === 'key') {
      // a task name is the executor's; the first key it reports for a task is the one
      // computed before anything of the run had run
      if (!(recorded.task in entry.keys) && Object.keys(entry.keys).length < MAX_KEYED_TASKS) {
        entry.keys[recorded.task] = recorded.key
      }
      return
    }
    if (recorded.type === 'phase') {
      this.keepPhase(entry, recorded)
      return
    }
    if (recorded.type === 'log' && 'cursor' in recorded) {
      // with the line it came with: a record has the cursor of the last line it has
      const { cursor, ...line } = recorded
      if (isLogCursor(cursor)) {
        keepCursor(entry.cursors, recorded.task, cursor)
      }
      recorded = line
    }
    if (recorded.type === 'output') {
      this.keepCommand(entry, recorded)
      return
    }
    const event = recorded.type === 'task' ? bounded(recorded) : recorded
    if (event.type === 'log') {
      this.keepTail(entry, event.task, event.text)
    } else if (event.type === 'task') {
      this.keepResult(entry, event)
      if (event.state === 'succeeded' || event.state === 'failed') {
        // it got somewhere since the last restart
        delete entry.run.resumes
      }
    }
    // an executor that keeps talking can't fill the memory of the server or its disk; the
    // state changes, which are few, are always kept, and the results above are kept apart
    if (!force && event.type !== 'state') {
      const size = eventSize(event)
      if (entry.events.length >= this.maxEvents || entry.bytes + size > this.maxLogBytes) {
        if (!entry.truncated) {
          entry.truncated = true
          this.push(entry, { type: 'truncated' })
        }
        return
      }
      entry.bytes += size
    }
    this.push(entry, event)
  }

  // the newest of each command; past MAX_OUTPUT_COMMANDS one that ended makes way for a new one,
  // which a run that resumes would start again
  private keepCommand(entry: Entry, event: Extract<RunEvent, { type: 'output' }>): void {
    const record = toCommandRecord(event)
    if (!record) {
      return
    }
    const outputs = (entry.outputs ??= {})
    const started = !(event.command in outputs)
    if (started && Object.keys(outputs).length >= MAX_OUTPUT_COMMANDS) {
      const ended = Object.keys(outputs).find((command) => outputs[command].done)
      if (!ended) {
        return
      }
      delete outputs[ended]
    }
    outputs[event.command] = record
    if (started && !this.closed) {
      // written down at once: a server killed before its next write would have the run resume
      // without it, start the command again and kill the one that runs
      this.persist(entry)
    }
  }

  // once each, from the executor: a phase it reports again (a service run that wakes) is the
  // newest
  private keepPhase(entry: Entry, event: Extract<RunEvent, { type: 'phase' }>): void {
    if (
      !RUN_PHASES.includes(event.phase) ||
      !isTimestamp(event.startedAt) ||
      !isTimestamp(event.finishedAt) ||
      Date.parse(event.finishedAt) < Date.parse(event.startedAt)
    ) {
      return
    }
    const phases = (entry.run.phases ?? []).filter((phase) => phase.phase !== event.phase)
    phases.push({ phase: event.phase, startedAt: event.startedAt, finishedAt: event.finishedAt })
    entry.run.phases = phases.sort((a, b) => RUN_PHASES.indexOf(a.phase) - RUN_PHASES.indexOf(b.phase))
  }

  private keepTail(entry: Entry, task: string, text: string): void {
    let tail = entry.tails.get(task)
    if (!tail) {
      tail = []
      entry.tails.set(task, tail)
    }
    for (const line of text.replace(/\r?\n$/, '').split(/\r?\n/)) {
      tail.push(line.length > TAIL_LINE_LENGTH ? `${line.slice(0, TAIL_LINE_LENGTH)}…` : line)
    }
    tail.splice(0, Math.max(0, tail.length - TAIL_LINES))
  }

  private keepResult(entry: Entry, event: Extract<RunEvent, { type: 'task' }>): void {
    const results = (entry.run.results ??= {})
    let tail = entry.tails.get(event.task)
    if (!tail) {
      tail = []
      entry.tails.set(event.task, tail)
    }
    const now = this.timestamp()
    const previous = results[event.task]
    // A task the run names in several scopes is checked again as a dependency of a later
    // one: it is then cached or not needed, or stopped with the scope. What it did the
    // first time is what the caller asked about.
    if (
      previous &&
      ['succeeded', 'failed', 'cached'].includes(previous.status) &&
      ['cached', 'skipped', 'cancelled'].includes(event.state)
    ) {
      return
    }
    const over = event.state !== 'running'
    const result: TaskResult = {
      status: event.state,
      ...(event.state === 'running'
        ? { startedAt: now }
        : previous?.startedAt
          ? { startedAt: previous.startedAt }
          : {}),
      ...(over ? { finishedAt: now } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
      ...(event.error ? { error: event.error } : {}),
      ...(event.commands?.length ? { commands: event.commands } : {}),
      ...(event.state === 'cached'
        ? { cache: { hit: true } }
        : event.state === 'succeeded' || event.state === 'failed'
          ? { cache: { hit: false, ...(event.causes?.length ? { causes: [...event.causes] } : {}) } }
          : {}),
      // the same list the log adds to, so the result always has the newest lines
      lastLog: tail,
    }
    results[event.task] = result
  }

  private push(entry: Entry, event: RunEvent): void {
    const stored = { ...event, seq: entry.events.length + 1, time: this.timestamp() } as StoredEvent
    entry.events.push(stored)
    for (const listener of entry.listeners) {
      listener(stored)
    }
    // what a restart must not lose: the runs that wait, and how a run ended, at once; what a
    // run says while it executes every so often, as the next server resumes it
    if (event.type === 'state' || event.type === 'approval' || event.type === 'extended' || event.type === 'moved') {
      this.persist(entry)
    } else if (this.options.store && !entry.persistTimer && !this.closed) {
      entry.persistTimer = setTimeout(() => this.persist(entry), this.options.persistEvery ?? PERSIST_EVERY)
      entry.persistTimer.unref()
    }
  }

  // `clean`: the server stops, and the record has all the run said
  private persist(entry: Entry, clean = false): void {
    const store = this.options.store
    clearTimeout(entry.persistTimer)
    entry.persistTimer = undefined
    if (!store) {
      return
    }
    // the check keys of a run that resumes are the ones from before anything of it ran
    const keys = isFinal(entry.run.state) || Object.keys(entry.keys).length === 0 ? {} : { keys: { ...entry.keys } }
    // where the logs of its pods got to, for the next server that resumes it
    const cursors = isFinal(entry.run.state) || entry.cursors.size === 0 ? {} : { cursors: cursorsOf(entry.cursors) }
    // what the log of a run that resumes holds of the output of its commands, as far as `events` go
    const outputs =
      isFinal(entry.run.state) || Object.keys(entry.outputs ?? {}).length === 0 ? {} : { outputs: { ...entry.outputs } }
    const record = {
      run: this.copy(entry.run),
      events: [...entry.events],
      ...keys,
      ...cursors,
      ...outputs,
      ...(clean || this.written ? { clean: true as const } : {}),
    }
    entry.saving = entry.saving
      .then(() => store.save(record))
      .catch((e) => this.options.log?.(`could not keep run ${record.run.id}: ${e instanceof Error ? e.message : e}`))
  }

  // Only finished runs are dropped, oldest first.
  private evict(): void {
    const finished = [...this.entries.values()].filter((entry) => FINAL_STATES.includes(entry.run.state))
    for (const entry of finished.slice(0, Math.max(0, finished.length - this.keep))) {
      this.entries.delete(entry.run.id)
      const removal: Promise<void> = entry.saving
        .then(() => this.options.store?.remove(entry.run.id))
        .catch(() => undefined)
        .finally(() => this.removing.delete(removal))
      this.removing.add(removal)
    }
  }
}

// Used until a backend is wired in: runs are accepted, recorded and failed with
// a reason, so the API can be used and tested without pretending to execute.
export const unavailableExecutor: RunExecutor = {
  async execute() {
    throw new Error('this server has no backend that can execute runs yet')
  },
}
