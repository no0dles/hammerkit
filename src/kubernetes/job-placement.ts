import { V1SecurityContext, V1Toleration } from '@kubernetes/client-node'
import { createHash } from 'crypto'
import { WorkKubernetesEnvironment, WorkKubernetesPool, WorkKubernetesServer } from '../planner/work-environment'
import { ContainerWorkTask, LocalWorkTask } from '../planner/work-task'

// What a local task says it runs on (`platform` of build-file-local-platform-schema)
interface LocalPlatform {
  os?: 'win' | 'macos' | 'linux'
  arch?: 'arm64' | 'arm'
}

/**
 * The pool a local task runs on: the first that offers its platform. A pool says
 * `linux` with `amd64` or `arm64`, so a task that names another platform has none.
 */
export function getLocalTaskPool(
  server: WorkKubernetesServer,
  name: string,
  platform: LocalPlatform | undefined
): WorkKubernetesPool {
  if (platform?.os === 'macos' || platform?.os === 'win') {
    throw new Error(
      `task ${name}: runs on ${platform.os === 'win' ? 'Windows' : 'macOS'}, this server runs tasks on Linux nodes`
    )
  }
  if (platform?.arch === 'arm') {
    throw new Error(`task ${name}: runs on arm, the pools of this server offer amd64 and arm64`)
  }
  const pools = server.pools.filter((pool) => !platform?.arch || pool.platform.arch === platform.arch)
  const pool = pools.find((candidate) => candidate.toolImage)
  if (!pool) {
    throw new Error(
      `task ${name}: a local task runs in the toolImage of a pool, and no pool${
        platform?.arch ? ` for ${platform.arch}` : ''
      } of this server has one`
    )
  }
  return pool
}

/**
 * A local task on a cluster: a container of the pool's tool image, which runs its
 * commands in the same directories as a container task would.
 */
export function runInToolImage(
  task: LocalWorkTask,
  server: WorkKubernetesServer,
  platform: LocalPlatform | undefined
): ContainerWorkTask {
  const pool = getLocalTaskPool(server, task.name, platform)
  return {
    ...task,
    type: 'container-task',
    image: pool.toolImage as string,
    user: null,
    mounts: [],
    volumeSize: null,
    capAdd: [],
    pool: pool.name,
    arch: getNodeArch(pool),
  }
}

// The architecture of a pool's nodes as process.arch names it, so a cache entry made on
// amd64 nodes is never restored on arm64 ones
export function getNodeArch(pool: WorkKubernetesPool): string {
  return pool.platform.arch === 'amd64' ? 'x64' : pool.platform.arch
}

// A task on a server's cluster: a container task runs on the first pool
export function placeOnPool(task: ContainerWorkTask, server: WorkKubernetesServer): ContainerWorkTask {
  return task.arch ? task : { ...task, arch: getNodeArch(server.pools[0]) }
}

export interface PodPlacement {
  nodeSelector: { [label: string]: string }
  tolerations: V1Toleration[]
  // the priority class of the run's pods (`backend.priorityClasses`), when it has one: a
  // kubernetes scheduler preempts lower classes under load for the pods that take it
  priorityClassName?: string
}

// Where the pod of a task goes: its pool's nodes, the first pool unless a local task
// chose another. Every pod of a run takes its priority class with it.
export function getPodPlacement(server: WorkKubernetesServer, pool: string | undefined): PodPlacement {
  const chosen = server.pools.find((candidate) => candidate.name === pool) ?? server.pools[0]
  return {
    nodeSelector: {
      'kubernetes.io/os': chosen.platform.os,
      'kubernetes.io/arch': chosen.platform.arch,
      ...chosen.nodeSelector,
    },
    tolerations: chosen.tolerations,
    ...(server.priorityClass ? { priorityClassName: server.priorityClass } : {}),
  }
}

// On a server everything made for a run carries its id, so the server removes all of
// it when the run ends, and a NetworkPolicy can select the pods of a run.
export const RUN_LABEL = 'hammerkit.dev/run'

/**
 * The value of the run label. A run id is base64url and may end in `-` or `_`, which a
 * label value can't, so the label carries a hex digest of it.
 */
export function getRunLabelValue(run: string): string {
  return createHash('sha256').update(run).digest('hex').slice(0, 40)
}

export function getRunLabels(kubernetes: Pick<WorkKubernetesEnvironment, 'server'>): { [label: string]: string } {
  return kubernetes.server ? { [RUN_LABEL]: getRunLabelValue(kubernetes.server.run) } : {}
}

/**
 * What a container of a run may do on a server, where it shares nodes with the pods of
 * other callers: no privilege escalation (setuid binaries such as sudo), no raw sockets
 * (spoofing on a bridge network) and the runtime's seccomp profile. The capabilities a
 * task adds (`capAdd`) come on top, in the sandbox of getPodRuntimeClass on a server.
 */
export function getContainerSecurity(
  kubernetes: Pick<WorkKubernetesEnvironment, 'server'>,
  capAdd: readonly string[] = []
): {
  securityContext?: V1SecurityContext
} {
  const add = capAdd.length > 0 ? { add: [...capAdd] } : {}
  if (!kubernetes.server) {
    return capAdd.length > 0 ? { securityContext: { capabilities: add } } : {}
  }
  const drop = capAdd.includes('NET_RAW') ? {} : { drop: ['NET_RAW'] }
  return {
    securityContext: {
      allowPrivilegeEscalation: false,
      capabilities: { ...drop, ...add },
      seccompProfile: { type: 'RuntimeDefault' },
    },
  }
}

/**
 * The RuntimeClass of the pod of a task that adds capabilities on a server: the sandbox the
 * operator named (`backend.capabilities.runtimeClass`), so the capabilities hold in its own
 * kernel and never in the node's. Elsewhere the cluster is the build file's own.
 */
export function getPodRuntimeClass(
  task: { name: string; capAdd: readonly string[] },
  kubernetes: Pick<WorkKubernetesEnvironment, 'server'>
): { runtimeClassName?: string } {
  if (task.capAdd.length === 0 || !kubernetes.server) {
    return {}
  }
  const sandbox = kubernetes.server.capabilities
  if (!sandbox) {
    throw new Error(
      `${task.name}: adds the capabilities ${task.capAdd.join(', ')}, which this server grants in no sandboxed runtime`
    )
  }
  if (sandbox.unavailable) {
    throw new Error(`${task.name}: adds the capabilities ${task.capAdd.join(', ')}, but ${sandbox.unavailable}`)
  }
  return { runtimeClassName: sandbox.runtimeClass }
}
