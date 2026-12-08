import { createInterface } from 'readline'
import { Writable } from 'stream'
import { z } from 'zod'
import { CliExecOptions, getCli } from '../cli'
import { Environment, HostedPolicy } from '../executer/environment'
import { getFileContext } from '../file/get-file-context'
import { consoleContext, getErrorMessage } from '../log'
import type { FileChanges } from '../runtime/runtime'
import { createParseContext } from '../schema/schema-parser'
import { parseReferences } from '../schema/reference-parser'
import { getWorkContext } from '../schema/work-scope-parser'
import { statusConsole } from '../planner/work-item-status'
import type { Message } from '../planner/work-item-status'
import { readExecutions } from '../planner/work-item-executions'
import { WorkTask } from '../planner/work-task'
import { iterateWorkServices, iterateWorkTasks } from '../planner/utils/plan-work-tasks'
import { assertWorkTreePathsWithinRoot } from '../planner/utils/assert-item-paths'
import { scopeServiceVolumes } from '../planner/utils/hosted-volumes'
import { SecretCatalog } from '../secrets/secret-catalog'
import { createSecretRegistry, SecretRegistry } from '../utils/redact'
import { emptyWritable } from '../utils/empty-writable'
import { parseDuration } from '../utils/units'
import { runOptionsSchema } from './run-request'
import { networkSchema } from '../schema/network-schema'
import { limitNetwork, parseWorkNetwork, WorkNetwork } from '../planner/work-network'
import { getRunScopes } from './run-plan'
import { MAX_CAUSES, MAX_COMMANDS, MAX_TASK_ERROR } from './runs'
import type { EndpointTarget, RunEventData, TaskStatus } from './runs'
import { WorkTree } from '../planner/work-tree'
import { getResourceName } from '../kubernetes/resources'
import { removeStaleItems } from '../kubernetes/remove-stale-items'
import { serviceRollouts } from '../kubernetes/service-rollouts'
import { readClusterState } from '../kubernetes/cluster-state'
import { createKubernetesInstances } from '../kubernetes/kubernetes-instance'
import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { getCheckKeys } from '../optimizer/check-keys'
import { formatSize } from '../utils/units'
import { keepArtifacts } from './keep-artifacts'
import { removeRunCommands } from '../kubernetes/sandbox-runner'
import {
  COMMAND_ID_PATTERN,
  createRunnerCommands,
  MAX_OUTPUT_COMMANDS,
  RunnerCommands,
} from '../executer/runner-commands'

// one log line of a task is cut here, the registry caps how many events a run keeps
const MAX_LOG_TEXT = 8 * 1024

/**
 * What the process that executes a run is told, on its standard input. A run executes
 * in a process of its own, started with an environment the server built, so what the
 * engine reads of its process (the home directory, the docker host, the cache directory)
 * is the run's and not the server's.
 */
// The cleanup of the commands of a run after a cancel, bounded (ms): HAMMERKIT_CLEANUP_TIMEOUT_MS
// sets it when it is a plain integer in this range, else the default
const REMOVE_COMMANDS_MS = 60_000
const CLEANUP_LIMITS_MS = { min: 1_000, max: 600_000 }

export function cleanupTimeoutMs(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value.trim())) {
    return REMOVE_COMMANDS_MS
  }
  const ms = Number(value.trim())
  return ms >= CLEANUP_LIMITS_MS.min && ms <= CLEANUP_LIMITS_MS.max ? ms : REMOVE_COMMANDS_MS
}

export const workerInputSchema = z
  .object({
    // the build file to start from, in the checkout
    entry: z.string().min(1),
    // set when the build files are read from a directory of the run and work on the
    // files of a sandbox
    directory: z
      .object({ read: z.string().min(1), work: z.string().min(1) })
      .strict()
      .optional(),
    tasks: z.array(z.string()),
    options: runOptionsSchema,
    // the accounts the run was admitted for; a secret of any other is refused
    accounts: z.array(z.string()),
    // the entries of their secrets the run was admitted for, per account; an entry of any other is refused
    entries: z.record(z.array(z.string())).optional(),
    // the operator's providers and accounts, as the server read them from its config
    catalog: z.custom<SecretCatalog>((value) => typeof value === 'object' && value !== null),
    // the cluster and namespace container tasks and services run in, on a Kubernetes backend
    kubernetes: z
      .custom<WorkKubernetesEnvironment>(
        (value) => typeof value === 'object' && value !== null && (value as any).type === 'kubernetes'
      )
      .optional(),
    // on the server's docker host, the runtime a container that adds capabilities runs in
    // (`backend.capabilities.runtime`)
    capabilityRuntime: z.string().min(1).optional(),
    // how long the cleanup of the commands of a run after a cancel may take (ms), see cleanupTimeoutMs
    cleanupTimeoutMs: z.number().int().min(CLEANUP_LIMITS_MS.min).max(CLEANUP_LIMITS_MS.max).optional(),
    // the server's credential to write a registry cache with, for a trusted run only (`cache.push`,
    // see cache-push.ts); left out for any other run, which may only read the caches
    cachePush: z
      .object({
        repository: z.string().min(1),
        username: z.string().min(1),
        password: z.string().min(1),
      })
      .strict()
      .optional(),
    // the registry hosts the run may read its caches from (`cache.registries`, and each `cache.push`
    // rule's registry): a build file's cache of any other is refused
    cacheRegistries: z.array(z.string().min(1)).optional(),
    // the most any task or service reaches besides its needs, as `--network`: `runs.network`
    network: networkSchema.optional(),
    // for a run on a sandbox, `sandboxes.network`: the run gets the lower of the two
    sandboxNetwork: networkSchema.optional(),
    // the caller and source trust of the run, in front of the names of its services' docker
    // volumes (see scopeServiceVolumes)
    volumeScope: z
      .string()
      .regex(/^(?:[a-z]+|up-[0-9a-f]{8})-[0-9a-f]{24}$/)
      .optional(),
    // a service run: the services it keeps up instead of tasks, and the ports the server
    // reaches as endpoints
    up: z
      .object({
        services: z.array(z.string()).min(1),
        endpoints: z.array(z.object({ service: z.string(), port: z.number().int() }).strict()),
        restart: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    // the run's results count as checks: report each task's check key before it runs
    check: z.boolean().optional(),
    // what its tasks took in past runs, in ms by name, so the longest chain starts first
    durations: z.record(z.number().nonnegative()).optional(),
    // where the outputs the tasks export are kept for a download once the tasks ended, and
    // what they may take together; left out for a run that keeps none (refuseArtifacts)
    artifacts: z
      .object({ directory: z.string().min(1), maxBytes: z.number().int().positive() })
      .strict()
      .optional(),
    // the run executed before a restart of the server: how far its log holds the output of
    // each command in a sandbox's runner (RunContext.resumed)
    resumed: z
      .object({
        outputs: z
          .record(
            z.string().regex(COMMAND_ID_PATTERN),
            z
              .object({
                task: z.string().max(1024),
                step: z.number().int().nonnegative(),
                execution: z.number().int().nonnegative(),
                stdout: z.number().int().nonnegative(),
                stderr: z.number().int().nonnegative(),
                done: z.literal(true).optional(),
                cut: z.literal(true).optional(),
              })
              .strict()
          )
          .refine((outputs) => Object.keys(outputs).length <= MAX_OUTPUT_COMMANDS, 'too many commands'),
      })
      .strict()
      .optional(),
  })
  .strict()

export type WorkerInput = z.infer<typeof workerInputSchema>

// The ceiling of the run, combined here and not in the server: the lower of two allow lists
// marks what one allows only through a pattern, which a build file's `network` can't say.
export function getRunNetwork(input: Pick<WorkerInput, 'network' | 'sandboxNetwork'>): WorkNetwork | null {
  const runs = input.network ? parseWorkNetwork(input.network) : null
  return input.sandboxNetwork ? limitNetwork(parseWorkNetwork(input.sandboxNetwork), runs) : runs
}

// What the process says, one JSON object per line on its standard output.
export type WorkerMessage =
  | { kind: 'event'; event: RunEventData }
  // the services of a service run are ready
  | { kind: 'up'; targets: EndpointTarget[] }
  | { kind: 'result'; ok: boolean; error?: string }
  // a batch of changes of the sandbox was not applied: the server sends the full set again
  | { kind: 'sync-failed' }

/**
 * The ports of the services of a service run as the server publishes them: on a host the
 * ports of endpoints go to a free port of the loopback interface, where only the server
 * reaches them, and no other port goes to the host, whatever the build file says (`up`
 * would publish them on every interface, where two runs collide). On a cluster nothing is
 * published, the server reaches the Service of each.
 */
export function publishEndpoints(
  workTree: WorkTree,
  endpoints: { service: string; port: number }[],
  cluster: boolean
): void {
  for (const service of Object.values(workTree.services)) {
    if (!('ports' in service.data)) {
      continue
    }
    service.data.ports = service.data.ports.map((port) =>
      !cluster &&
      endpoints.some((endpoint) => endpoint.service === service.name && endpoint.port === port.containerPort)
        ? { containerPort: port.containerPort, hostPort: 0, hostIp: '127.0.0.1' }
        : { containerPort: port.containerPort, hostPort: null }
    )
  }
}

// Where the server reaches each endpoint, once every service the run keeps up is ready;
// null until then.
export function getEndpointTargets(
  workTree: WorkTree,
  up: NonNullable<WorkerInput['up']>,
  kubernetes: WorkKubernetesEnvironment | undefined
): EndpointTarget[] | null {
  const services = Object.values(workTree.services).filter((service) => up.services.includes(service.name))
  if (services.length < up.services.length || services.some((service) => service.state.current.type !== 'running')) {
    return null
  }
  const targets: EndpointTarget[] = []
  for (const endpoint of up.endpoints) {
    const service = services.find((candidate) => candidate.name === endpoint.service)
    const state = service?.state.current
    if (!service || state?.type !== 'running') {
      return null
    }
    if (kubernetes) {
      targets.push({
        service: endpoint.service,
        port: endpoint.port,
        address: { host: `${getResourceName(service, kubernetes)}.${kubernetes.namespace}.svc`, port: endpoint.port },
      })
      continue
    }
    const published = state.published?.find((candidate) => candidate.containerPort === endpoint.port)
    if (!published) {
      throw new Error(`${endpoint.service} is up, but its port ${endpoint.port} was not published`)
    }
    targets.push({
      service: endpoint.service,
      port: endpoint.port,
      address: { host: published.host, port: published.port },
    })
  }
  return targets
}

// What the run says of a message of the engine: the output of its tasks and services, and
// what went wrong; where the log of a pod got to with a line of it (RunEventData)
export function getLogEvent(message: Message): Extract<RunEventData, { type: 'log' }> | undefined {
  if (message.type === 'console') {
    return {
      type: 'log',
      task: message.context.name,
      stream: message.console,
      text: message.message.slice(0, MAX_LOG_TEXT),
      ...(message.cursor ? { cursor: message.cursor } : {}),
    }
  }
  if (message.level === 'error' || message.level === 'warn') {
    return { type: 'log', task: message.context.name, stream: 'stderr', text: message.message.slice(0, MAX_LOG_TEXT) }
  }
  return undefined
}

// What the commands of the run in a sandbox's runner know of it: the ones it started before a
// restart and how far its log held their output, and the `output` events that say how far it
// holds it now. They go out through `emit` after the log lines they count, so the registry
// never keeps an offset ahead of its log.
export function getRunnerCommands(
  input: Pick<WorkerInput, 'resumed'>,
  emit: (event: RunEventData) => void
): RunnerCommands {
  return createRunnerCommands({
    ...(input.resumed ? { resumed: input.resumed.outputs } : {}),
    reached: (command, record) => emit({ type: 'output', command, ...record }),
  })
}

// What the commands of a run that ended left in the sandbox goes: they are killed and their
// directory removed. Not when the server went (it stops, or died): the run resumes with the
// next one, which takes its commands up again. A server that stops kills this process before.
export async function removeCommandsOfRun(
  input: Pick<WorkerInput, 'kubernetes' | 'cleanupTimeoutMs'>,
  commands: RunnerCommands,
  emit: (event: RunEventData) => void
): Promise<void> {
  const kubernetes = input.kubernetes
  const workspace = kubernetes?.server?.workspace
  if (!kubernetes || !workspace?.runner || commands.executions.size === 0) {
    return
  }
  // The cluster may not answer: the cleanup ends after its limit, so the result is not held up by a
  // removal that never settles. The command directories of the run may then stay in the runner; the
  // cancel has killed their processes already.
  const limit = input.cleanupTimeoutMs ?? REMOVE_COMMANDS_MS
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), limit)
  })
  try {
    // inside the try: a synchronous throw of the removal is logged like any other failure
    const removal = Promise.resolve().then(() =>
      removeRunCommands(
        createKubernetesInstances(kubernetes),
        kubernetes.namespace,
        workspace.label,
        kubernetes.server!.run,
        {
          clean: true,
        }
      )
    )
    const outcome = await Promise.race([removal.then(() => 'removed' as const), expired])
    if (outcome === 'expired') {
      emit({
        type: 'log',
        task: 'hammerkit',
        stream: 'stderr',
        text: `what the commands of the run left in the sandbox could not be removed: the cluster did not answer in ${limit} ms`,
      })
    }
  } catch (e) {
    emit({
      type: 'log',
      task: 'hammerkit',
      stream: 'stderr',
      text: `what the commands of the run left in the sandbox could not be removed: ${getErrorMessage(e)}`,
    })
  } finally {
    clearTimeout(timer)
  }
}

// The secrets of a run, masked in what it logs: the password of its cache push, as a secret of a
// task is (ADR-0010).
export function createRunSecrets(input: Pick<WorkerInput, 'cachePush'>): SecretRegistry {
  const secrets = createSecretRegistry()
  if (input.cachePush) {
    secrets.register(input.cachePush.password)
  }
  return secrets
}

// What the engine of a run knows of its server: the credential to write a cache with, and the
// registries it may read, which only a server run has (see HostedPolicy).
export function getRunHosted(input: WorkerInput, commands: RunnerCommands): HostedPolicy {
  return {
    catalog: input.catalog,
    accounts: input.accounts,
    entries: input.entries,
    kubernetes: input.kubernetes,
    capabilityRuntime: input.capabilityRuntime,
    runnerCommands: commands,
    cacheRegistries: input.cacheRegistries ?? [],
    ...(input.cachePush ? { cachePush: input.cachePush } : {}),
  }
}

// What a task says in the process of a run, as events: the lines it prints (with where the log
// of its pod got to) and its warnings and errors, in the order they come. The `output` events
// of the commands in a runner are emitted after the lines they count, on the same way (see
// getRunnerCommands).
export function relayStatus(status: ReturnType<typeof statusConsole>, emit: (event: RunEventData) => void) {
  return status.on((message) => {
    const event = getLogEvent(message)
    if (event) {
      emit(event)
    }
  })
}

/**
 * Executes the tasks of a run with the engine of `hammerkit run`. The caller says which
 * process this is in: it reports what happens through `emit` and stops when `abortCtrl`
 * is aborted.
 */
export async function runTasks(
  input: WorkerInput,
  cwd: string,
  processEnvs: { [key: string]: string | undefined },
  abortCtrl: AbortController,
  // whether the run was stopped from outside; the engine aborts too when a task fails
  cancelled: () => boolean,
  emit: (event: RunEventData) => void,
  // a service run: its services are ready, at these addresses
  up?: (targets: EndpointTarget[]) => void,
  // its commands in a sandbox's runner
  commands: RunnerCommands = getRunnerCommands(input, emit),
  // a service run: hands the changed files of its sandbox to the services that are up while
  // they are up (undefined once they are not)
  register?: (sync?: (changes: FileChanges) => Promise<void>) => void
): Promise<void> {
  const secrets = createRunSecrets(input)
  const status = statusConsole(emptyWritable(), secrets)
  // the process starts in a directory of the server, the tasks work on the run's files
  const work = input.directory?.work ?? cwd
  // what the engine would print to a terminal is not wanted, its status console
  // is what is streamed: it is redacted with the secrets of this run
  const environment: Environment = {
    processEnvs,
    hosted: getRunHosted(input, commands),
    abortCtrl,
    cwd: work,
    file: getFileContext(work),
    console: consoleContext(emptyWritable()),
    status,
    secrets,
    stdout: emptyWritable(),
    stderr: emptyWritable(),
    stdoutColumns: 120,
  }
  const listener = relayStatus(status, emit)

  try {
    const options = input.options
    const execOptions: Partial<CliExecOptions> = {
      logMode: 'live',
      // a check takes a cached result only for the same files, never for the same dates
      cacheDefault: input.check && options.cache === 'modify-date' ? 'checksum' : options.cache ?? 'checksum',
      cacheReadOnly: options.cacheReadOnly ?? false,
      timeout: options.timeout ? parseDuration(options.timeout) : null,
      maxTimeout: options.maxTimeout ? parseDuration(options.maxTimeout) : null,
      skipDeps: options.skipDeps !== false,
      network: getRunNetwork(input),
      ...(input.durations ? { durations: input.durations } : {}),
      // why a task was not taken from the cache goes into its result
      explain: true,
    }

    const scopes = getRunScopes(input.tasks, options, input.up?.services)
    if (input.check) {
      // the files as they are before any task wrote to them, a second task's too: a first
      // one that formats or generates into src would key it by files no commit holds
      for (const { scope } of scopes) {
        for (const [task, { key }] of Object.entries(
          await getCheckKeys(input.entry, environment, scope, input.directory)
        )) {
          emit({ type: 'key', task, key })
        }
      }
    }
    // every scope is planned before any task runs: what the run executes is read from the
    // published files as they were when it started, whatever a task does to its files
    const planned: { name: string; workTree: WorkTree }[] = []
    for (const { name, scope } of scopes) {
      const { ctx, scope: parsed } = await createParseContext(input.entry, environment, {
        directory: input.directory,
      })
      planned.push({
        name,
        workTree: getWorkContext(await parseReferences(ctx, parsed, environment), scope, environment),
      })
    }
    let started = false
    for (const { name, workTree } of planned) {
      await assertWorkTreePathsWithinRoot(workTree, work)
      if (input.volumeScope && !input.kubernetes) {
        scopeServiceVolumes(workTree, input.volumeScope)
      }
      if (input.up) {
        publishEndpoints(workTree, input.up.endpoints, !!input.kubernetes)
      }
      const cli = getCli(workTree, environment)
      if (cli.tasks().length === 0 && (!input.up || cli.services().length === 0)) {
        throw new Error(`no tasks found for ${name}`)
      }
      if (!started) {
        // from the start of this process, which the executor started for the run
        started = true
        emit({
          type: 'phase',
          phase: 'plan',
          startedAt: new Date(performance.timeOrigin).toISOString(),
          finishedAt: new Date().toISOString(),
        })
      }
      const execution = input.up
        ? cli.up({ ...execOptions, workers: cli.defaultWorkers(), daemon: false, wait: 'ready' })
        : cli.exec({ ...execOptions, workers: cli.defaultWorkers() })
      if (input.up) {
        const up = input.up
        register?.((changes) => syncServices(workTree, up, changes))
      }
      const seen = new Map<string, Seen>()
      const failedServices = new Set<string>()
      let ready = false
      const report = () => {
        reportTasks(emit, execution.state.current, seen, (text) => secrets.redact(text))
        reportServiceFailures(emit, execution.state.current, failedServices, (text) => secrets.redact(text))
        if (input.up && up && !ready) {
          const targets = getEndpointTargets(execution.state.current, input.up, input.kubernetes)
          if (targets) {
            ready = true
            up(targets)
          }
        }
      }
      const watch = execution.state.on('run-events', report)
      try {
        const result = await execution.start()
        report()
        if (input.artifacts && !input.up) {
          await keepRunArtifacts(workTree, environment, input.artifacts, work, cancelled, emit, (text) =>
            secrets.redact(text)
          )
        }
        // on a cluster the services stay in their Deployments once they are ready, until
        // the namespace of the run goes
        if (input.up && input.kubernetes && ready && result.success && !abortCtrl.signal.aborted) {
          if (input.kubernetes.server?.serviceRun) {
            // a run that moved here from another commit: what it made for items it has no more
            const ids = [...Object.values(workTree.tasks), ...Object.values(workTree.services)].map((item) => item.id())
            await removeStaleItems(createKubernetesInstances(input.kubernetes), input.kubernetes, ids, {
              signal: abortCtrl.signal,
            }).catch((e) =>
              emit({
                type: 'log',
                task: 'hammerkit',
                stream: 'stderr',
                text: `what the run made at its previous commit could not be removed: ${getErrorMessage(e)}`,
              })
            )
          }
          // stopped while the old pods ended, or up until it is stopped
          if (!abortCtrl.signal.aborted) {
            await new Promise<void>((resolve) =>
              abortCtrl.signal.addEventListener('abort', () => resolve(), { once: true })
            )
          }
          return
        }
        if (input.up && ready) {
          if (!abortCtrl.signal.aborted) {
            throw new Error('the services stopped on their own')
          }
          return
        }
        if (!result.success) {
          if (cancelled()) {
            throw new Error('the run was cancelled')
          }
          if (input.kubernetes) {
            // what the cluster said, before the server removes what the run made
            await reportClusterState(input.kubernetes, execution.state.current, !!input.up, emit, (text) =>
              secrets.redact(text)
            )
          }
          // a service run names what failed and why: its services have no results of their own
          const failures = input.up ? describeFailures(execution.state.current, (text) => secrets.redact(text)) : []
          throw new Error(
            failures.length > 0 ? failures.join('; ').slice(0, MAX_TASK_ERROR) : `${failedTasks(workTree, name)} failed`
          )
        }
      } finally {
        watch.close()
        if (input.up) {
          register?.(undefined)
        }
        if (input.up && input.kubernetes?.server?.serviceRun && !ready && serviceRollouts.size > 0) {
          // a move (or a start) whose services did not all get up: the run stays where it was
          await serviceRollouts.undo(createKubernetesInstances(input.kubernetes), (text) =>
            emit({ type: 'log', task: 'hammerkit', stream: 'stderr', text })
          )
        }
      }
    }
  } finally {
    listener.close()
  }
}

// The outputs the tasks export, kept for a download whether the run failed or not: when a
// test failed its screenshots matter most. Into the log goes what was kept and what was not;
// a run ends as its tasks did, whatever happened to its outputs.
async function keepRunArtifacts(
  workTree: WorkTree,
  environment: Environment,
  artifacts: NonNullable<WorkerInput['artifacts']>,
  root: string,
  cancelled: () => boolean,
  emit: (event: RunEventData) => void,
  redact: (text: string) => string
): Promise<void> {
  const say = (stream: 'stdout' | 'stderr', text: string) =>
    emit({ type: 'log', task: 'hammerkit', stream, text: redact(text).slice(0, MAX_LOG_TEXT) })
  try {
    const kept = await keepArtifacts(workTree, environment, { ...artifacts, root, cancelled, redact })
    for (const output of kept.outputs) {
      say('stdout', `kept ${output.path} of ${output.task} for a download (${formatSize(output.bytes)})`)
    }
    for (const output of kept.left) {
      say('stderr', `did not keep ${output.path} of ${output.task}: ${output.reason}`)
    }
  } catch (e) {
    say('stderr', `the outputs of the run could not be kept: ${getErrorMessage(e)}`)
  }
}

// What the cluster said of a run that failed, into its log: the server removes its pods
// once it ended.
async function reportClusterState(
  kubernetes: WorkKubernetesEnvironment,
  workTree: WorkTree,
  ownNamespace: boolean,
  emit: (event: RunEventData) => void,
  redact: (text: string) => string
): Promise<void> {
  let lines: string[]
  try {
    lines = await readClusterState(createKubernetesInstances(kubernetes), kubernetes, workTree, ownNamespace)
  } catch (e) {
    lines = [`it could not be read: ${getErrorMessage(e)}`]
  }
  if (lines.length === 0) {
    return
  }
  for (const text of [`what the cluster said in ${kubernetes.namespace}:`, ...lines.map((line) => `  ${line}`)]) {
    emit({ type: 'log', task: 'hammerkit', stream: 'stderr', text: redact(text).slice(0, MAX_LOG_TEXT) })
  }
}

// A service has no result of its own in the run: why it failed goes into the log, under
// its name, once.
function reportServiceFailures(
  emit: (event: RunEventData) => void,
  workTree: WorkTree,
  said: Set<string>,
  redact: (text: string) => string
): void {
  for (const service of iterateWorkServices(workTree)) {
    const state = service.state.current
    if (state.type === 'error' && !said.has(service.name)) {
      said.add(service.name)
      if (lastError(service) === state.errorMessage) {
        // the runtime said it already
        continue
      }
      emit({
        type: 'log',
        task: service.name,
        stream: 'stderr',
        text: redact(state.errorMessage).slice(0, MAX_LOG_TEXT),
      })
    }
  }
}

// The last error the runtime of an item wrote to its status.
function lastError(item: { status: { read(): Generator<{ level: string; message: string }> } }): string | undefined {
  let last: string | undefined
  for (const message of item.status.read()) {
    if (message.level === 'error') {
      last = message.message
    }
  }
  return last
}

// Of several tasks named, the ones that failed: those named first, else the dependencies
// that failed under them. One task named is the run's name, as before.
export function failedTasks(workTree: WorkTree, name: string): string {
  const requested = workTree.requested ?? []
  if (requested.length < 2) {
    return name
  }
  const failed = [...iterateWorkTasks(workTree)].filter(
    (task) => task.state.current.type === 'error' || task.state.current.type === 'crash'
  )
  const named = failed.filter((task) => requested.includes(task.name))
  const names = (named.length > 0 ? named : failed).map((task) => task.name)
  return names.length > 0 ? names.join(', ') : name
}

/**
 * What failed in a run, one line each, for its error: the services and tasks that failed,
 * with their reason. Those that only stopped because another failed are left out.
 */
export function describeFailures(workTree: WorkTree, redact: (text: string) => string): string[] {
  const failures: string[] = []
  for (const service of iterateWorkServices(workTree)) {
    const state = service.state.current
    if (state.type === 'error') {
      failures.push(`${service.name}: ${redact(state.errorMessage)}`)
    } else if (state.type === 'end' && state.reason === 'crash') {
      // on Docker a service that does not get ready ends, and its runtime says why
      const why = lastError(service)
      failures.push(`${service.name}: ${why ? redact(why) : 'it stopped on its own'}`)
    }
  }
  for (const task of iterateWorkTasks(workTree)) {
    const state = task.state.current
    if (state.type === 'error') {
      failures.push(`${task.name}: ${redact(state.errorMessage)}`)
    } else if (state.type === 'crash') {
      failures.push(`${task.name}: exit code ${state.exitCode}`)
    }
  }
  return failures
}

interface Seen {
  status?: TaskStatus
  // when it started, which a failed task's state does not say anymore
  started?: number
}

// Why a task ran, as a task event carries it: the first causes, masked and cut short.
export function taskCauses(causes: string[] | undefined, redact: (text: string) => string): { causes?: string[] } {
  return causes?.length
    ? {
        causes: [
          ...causes.slice(0, MAX_CAUSES).map((cause) => redact(cause).slice(0, MAX_TASK_ERROR)),
          ...(causes.length > MAX_CAUSES ? [`… and ${causes.length - MAX_CAUSES} more`] : []),
        ],
      }
    : {}
}

// When the commands of a task that is over ran, as its runtime saw them.
export function taskCommands(task: WorkTask): { commands?: { startedAt: string; finishedAt: string }[] } {
  const executions = readExecutions(task)
  return executions.length
    ? {
        commands: executions.slice(0, MAX_COMMANDS).map((e) => ({
          startedAt: e.startedAt.toISOString(),
          finishedAt: e.finishedAt.toISOString(),
        })),
      }
    : {}
}

// A task event when a task has moved on since the last look, with what its result needs
// once it is over.
function reportTasks(
  emit: (event: RunEventData) => void,
  workTree: Parameters<typeof iterateWorkTasks>[0],
  seen: Map<string, Seen>,
  // what leaves the process is masked like the log is: an error may quote a value
  redact: (text: string) => string
): void {
  for (const task of iterateWorkTasks(workTree)) {
    const state = task.state.current
    const before = seen.get(task.name)
    const started = 'started' in state ? state.started.getTime() : before?.started
    const since = () => (started !== undefined ? { durationMs: Math.max(0, Date.now() - started) } : {})
    let event: Extract<RunEventData, { type: 'task' }> | null = null
    if (state.type === 'running') {
      event = { type: 'task', task: task.name, state: 'running' }
    } else if (state.type === 'completed') {
      const status = state.skipped ? 'skipped' : state.cached ? 'cached' : 'succeeded'
      event = {
        type: 'task',
        task: task.name,
        state: status,
        ...(status === 'skipped' ? {} : { durationMs: state.duration }),
        ...taskCauses(state.missCauses, redact),
        ...(status === 'succeeded' ? taskCommands(task.data) : {}),
      }
    } else if (state.type === 'crash') {
      event = {
        type: 'task',
        task: task.name,
        state: 'failed',
        exitCode: state.exitCode,
        ...since(),
        ...taskCommands(task.data),
      }
    } else if (state.type === 'error') {
      const error = redact(state.errorMessage).slice(0, MAX_TASK_ERROR)
      event = { type: 'task', task: task.name, state: 'failed', error, ...since(), ...taskCommands(task.data) }
    } else if (state.type === 'canceled') {
      event = { type: 'task', task: task.name, state: 'cancelled', ...taskCommands(task.data) }
    }
    if (event && before?.status !== event.state) {
      seen.set(task.name, { status: event.state, started })
      emit(event)
    } else if (started !== undefined && before?.started === undefined) {
      seen.set(task.name, { status: before?.status, started })
    }
  }
}

/**
 * Hands the files of a sandbox that changed to the services of a service run that are up:
 * each one that takes files (its runtime says so) syncs them, and starts again when the run
 * lists it in `restart`. The other services are not touched.
 */
export async function syncServices(
  workTree: WorkTree,
  up: { services: string[]; restart?: string[] },
  changes: FileChanges
): Promise<void> {
  // one service that fails does not hold back the others: they are all tried, and the failures
  // are said together
  const failed: string[] = []
  for (const service of Object.values(workTree.services)) {
    if (!up.services.includes(service.name)) {
      continue
    }
    try {
      await service.runtime.syncFiles?.({ ...changes, restart: (up.restart ?? []).includes(service.name) })
    } catch (e) {
      failed.push(`${service.name}: ${getErrorMessage(e)}`)
    }
  }
  if (failed.length > 0) {
    throw new Error(`the changed files were not synced to ${failed.join('; ')}`)
  }
}

// The line `sync <json>` the server writes for a batch of changes: FileChanges, with its archive
// in base64
export const syncLine = z
  .object({
    archive: z.string(),
    written: z.array(z.string()),
    deleted: z.array(z.string()),
    restart: z.boolean(),
  })
  .strict()

// The changes of a sync line, or undefined when the line does not match
export function parseChanges(request: string): FileChanges | undefined {
  let json: unknown
  try {
    json = JSON.parse(request)
  } catch {
    return undefined
  }
  const parsed = syncLine.safeParse(json)
  if (!parsed.success) {
    return undefined
  }
  return { ...parsed.data, archive: Buffer.from(parsed.data.archive, 'base64') }
}

/**
 * Applies one batch of changes to the services that are up (`sync`). A line that does not parse
 * is logged, and nothing else is done.
 */
export async function applyChanges(
  request: string,
  sync: ((changes: FileChanges) => Promise<void>) | undefined,
  log: (text: string) => void,
  // told when the batch was not applied: the server then sends the full set again
  failed: () => void = () => undefined
): Promise<void> {
  const changes = parseChanges(request)
  if (!changes) {
    log('the changed files of the sandbox could not be read')
    failed()
    return
  }
  if (!sync) {
    log('no service of the run is up to take the changed files of the sandbox')
    failed()
    return
  }
  try {
    await sync(changes)
  } catch (e) {
    log(`the changed files of the sandbox could not be synced: ${getErrorMessage(e)}`)
    failed()
  }
}

/**
 * The batches of changes of a run, applied one after another in the order they came. A batch
 * that fails does not stop the ones after it.
 */
export class ChangeQueue {
  private last: Promise<void> = Promise.resolve()

  constructor(
    private readonly apply: (request: string) => Promise<void>,
    private readonly fail: (e: unknown) => void
  ) {}

  push(request: string): Promise<void> {
    this.last = this.last.then(() => this.apply(request)).catch((e) => this.fail(e))
    return this.last
  }
}

// The run is the first line of the standard input. The server keeps it open and writes
// `cancel` on it to stop the run: that works the same on every platform, where a signal
// on Windows ends the process without letting it stop its tasks. It writes `sync <json>` on
// it for the files of a sandbox that changed (FileChanges), which `sync` takes.
// `onEnd` is told when the input ends before the run does: the server is gone.
export function readInput(
  stdin: NodeJS.ReadableStream,
  cancel: () => void,
  sync: (changes: string) => void = () => undefined
): { input: Promise<string>; close: () => void; onEnd: (listener: () => void) => void } {
  const lines = createInterface({ input: stdin, crlfDelay: Infinity })
  let first: string | undefined
  let closing = false
  let ended = false
  let onEnd: (() => void) | undefined
  const input = new Promise<string>((resolve) => {
    lines.on('line', (line) => {
      if (first === undefined) {
        first = line
        resolve(line)
      } else if (line.trim() === 'cancel') {
        cancel()
      } else if (line.startsWith('sync ')) {
        sync(line.slice('sync '.length))
      }
    })
    lines.on('close', () => {
      resolve(first ?? '')
      if (!closing) {
        ended = true
        onEnd?.()
      }
    })
  })
  return {
    input,
    close: () => {
      closing = true
      lines.close()
    },
    onEnd: (listener) => {
      onEnd = listener
      if (ended) {
        listener()
      }
    },
  }
}

/**
 * The process of one run: reads its input, executes the tasks in the current directory
 * and reports as lines of JSON. It exits 0 when it could say how the run ended, and the
 * server reads that from the last line; a process that dies before has crashed.
 */
export async function workerMain(
  stdin: NodeJS.ReadableStream,
  stdout: Writable,
  processEnvs: { [key: string]: string | undefined },
  cwd: string,
  abortCtrl: AbortController
): Promise<void> {
  const say = (message: WorkerMessage) => stdout.write(`${JSON.stringify(message)}\n`)
  // the server stops a run with `cancel` on the standard input, anybody else with a signal
  let cancelled = false
  const stop = () => {
    cancelled = true
    abortCtrl.abort()
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  signals.forEach((signal) => process.on(signal, stop))
  // the changes of the sandbox, one batch after the other, for the services that are up
  let sync: ((changes: FileChanges) => Promise<void>) | undefined
  const logLine = (text: string) =>
    say({ kind: 'event', event: { type: 'log', task: 'hammerkit', stream: 'stderr', text } })
  const batches = new ChangeQueue(
    (request) => applyChanges(request, sync, logLine, () => say({ kind: 'sync-failed' })),
    (e) => logLine(`the changed files of the sandbox could not be synced: ${getErrorMessage(e)}`)
  )
  const reader = readInput(stdin, stop, (request) => {
    void batches.push(request)
  })
  let input: WorkerInput
  try {
    input = workerInputSchema.parse(JSON.parse(await reader.input))
  } catch (e) {
    reader.close()
    signals.forEach((signal) => process.off(signal, stop))
    say({ kind: 'result', ok: false, error: `the run could not be read: ${e instanceof Error ? e.message : e}` })
    return
  }
  // the input ends before the run does: the server is gone
  let gone = false
  reader.onEnd(() => {
    gone = true
    if (input.up) {
      // services stay until they are stopped: without the server that would stop them, at
      // their ttl or on a cancel, nothing would
      stop()
    }
  })
  const emit = (event: RunEventData) => say({ kind: 'event', event })
  const commands = getRunnerCommands(input, emit)
  try {
    let result: WorkerMessage
    try {
      await runTasks(
        input,
        cwd,
        processEnvs,
        abortCtrl,
        () => cancelled,
        emit,
        (targets) => say({ kind: 'up', targets }),
        commands,
        (handler) => {
          sync = handler
        }
      )
      result = { kind: 'result', ok: true }
    } catch (e) {
      result = { kind: 'result', ok: false, error: e instanceof Error ? e.message : String(e) }
    }
    if (!gone) {
      await removeCommandsOfRun(input, commands, emit)
    }
    say(result)
  } finally {
    reader.close()
    signals.forEach((signal) => process.off(signal, stop))
  }
}
