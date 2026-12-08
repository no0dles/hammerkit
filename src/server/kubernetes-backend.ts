import { createHash } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { isIPv4 } from 'net'
import {
  RbacV1Subject,
  V1LimitRange,
  V1Namespace,
  V1NetworkPolicy,
  V1ResourceQuota,
  V1RoleBinding,
} from '@kubernetes/client-node'
import { KubernetesObjectHeader, replace, statusCodeOf } from '../kubernetes/apply'
import { getRunLabelValue, RUN_LABEL } from '../kubernetes/job-placement'
import { CapacityReader, getQuotaResources, KubernetesCapacity } from './capacity'
import { BorrowedQuotas, readPoolRoom } from './borrowed-quota'
import { createKubernetesInstances, KubernetesInstance } from '../kubernetes/kubernetes-instance'
import { getErrorMessage } from '../log'
import { NETWORK_LABEL, NETWORK_LIMITED, NETWORK_PROXY, TRANSFER_LABEL } from '../kubernetes/network-policy'
import { getOpenNetworkGate } from '../kubernetes/network-gate'
import { sleep } from '../utils/sleep'
import { WorkKubernetesEnvironment, WorkKubernetesWorkspace } from '../planner/work-environment'
import { SandboxClaim } from './sandbox-storage'
import { getSandboxNames } from './kubernetes-sandbox-storage'
import { removeRunCommands } from '../kubernetes/sandbox-runner'
import { getVersion } from '../version'
import { cacheNamespace, HostExecutor, HostExecutorOptions, RunPlacement } from './executor'
import { expireKeptClaims, sweepKeptClaims } from '../kubernetes/kept-claims'
import { parseDuration } from '../utils/units'
import { isDetached, Run, RunContext, RunExecutor } from './runs'
import type { FileChanges } from '../runtime/runtime'
import { getMaxVolumeSize, KubernetesBackend, ServerConfig } from './server-config'

// the name of the quota and limit range the server keeps in a caller's namespace
const POLICY_NAME = 'hammerkit'
const MANAGED_LABEL = 'hammerkit.dev/managed'
// how long the end of a run waits for its pods and claims to be gone
const RELEASE_TIMEOUT = 120_000
// how long the setup of a caller's namespace is taken as it is, before it is applied again
const NAMESPACE_SETUP_REUSE_MS = 5 * 60_000
// where a pod of the cluster finds the token and certificate of its ServiceAccount
const IN_CLUSTER_NAMESPACE = '/var/run/secrets/kubernetes.io/serviceaccount/namespace'

/**
 * The namespace of a caller: the prefix and a hash of their issuer and subject. A
 * subject is the caller's own, so nobody else's runs, claims or quota are in it.
 */
export function getCallerNamespace(prefix: string, owner: { iss: string; sub: string }): string {
  return `${prefix}${createHash('sha256').update(`${owner.iss}\0${owner.sub}`).digest('hex').slice(0, 16)}`
}

/**
 * The namespace of a service run: one of its own, as the services stay up for hours while
 * the caller's other runs go on in theirs (one at a time, each removing what the one
 * before left).
 */
export function getServiceRunNamespace(prefix: string, run: string, wakes = 0): string {
  // a woken run starts in a namespace of its own, the one it slept in may still be removed;
  // a run whose volumes are kept while it sleeps has one namespace (wakes 0) from start to end
  const name = wakes > 0 ? `up\0${run}\0${wakes}` : `up\0${run}`
  return `${prefix}${createHash('sha256').update(name).digest('hex').slice(0, 16)}`
}

// the label of the namespace of a service run: the run label value of its run
export const SERVICE_RUN_LABEL = 'hammerkit.dev/service-run'

// Whether a namespace is one getCallerNamespace makes with this prefix: a server named `hk`
// passes over the namespaces of a server named `hk-test` on the same cluster.
export function isCallerNamespace(prefix: string, name: string): boolean {
  return name.startsWith(prefix) && /^[0-9a-f]{16}$/.test(name.slice(prefix.length))
}

// How the server and the processes of its runs reach the cluster: a kubeconfig and
// context the operator names, else the server's default kubeconfig, else the cluster
// the server runs in (its pod's ServiceAccount, found through the variables
// Kubernetes sets in every pod, which a run's process gets too).
export function getClusterAccess(
  backend: KubernetesBackend,
  processEnvs: { [key: string]: string | undefined }
): { kubeConfig?: string; context?: string; env: { [key: string]: string } } {
  if (backend.kubeconfig) {
    return { kubeConfig: backend.kubeconfig, context: backend.context, env: {} }
  }
  const fallback = processEnvs.KUBECONFIG?.split(process.platform === 'win32' ? ';' : ':')[0]
  const kubeConfig = fallback || join(processEnvs.HOME ?? homedir(), '.kube', 'config')
  if (existsSync(kubeConfig)) {
    return { kubeConfig, context: backend.context, env: {} }
  }
  const env: { [key: string]: string } = {}
  for (const name of ['KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT']) {
    const value = processEnvs[name]
    if (value) {
      env[name] = value
    }
  }
  return { context: backend.context, env }
}

function readInClusterNamespace(): string | undefined {
  try {
    return readFileSync(IN_CLUSTER_NAMESPACE, 'utf8').trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * The NetworkPolicies of a caller's namespace. A namespace is no network boundary on its
 * own: without them a task could connect to the pods of other callers, to the server
 * and to the metadata endpoint of the cloud, which hands out the node's identity.
 * - ingress of a pod with an open network: connections from the pods of its namespace
 *   only (the services a task needs)
 * - egress of a pod with an open network, and of an egress proxy: its namespace, DNS,
 *   and any address but the denied ranges (link-local and private by default), plus the
 *   allowed ones
 * Policies add up, so neither selects the pods of a limited item: its own policy (see
 * buildNetworkPolicy) is all it may reach, DNS left out, and all that may reach it. An
 * egress proxy takes connections from its item only (buildProxyPolicy).
 * - the pods that copy files into and out of claims: no network at all (they are limited,
 *   and the policies of the items whose labels they carry leave them out)
 */
export function getNamespacePolicies(
  namespace: string,
  deniedEgress: string[],
  allowedEgress: string[] = []
): (V1NetworkPolicy & KubernetesObjectHeader)[] {
  const metadata = (name: string) => ({
    name,
    namespace,
    annotations: { 'hammerkit.dev/version': getVersion() },
    labels: { [MANAGED_LABEL]: 'true' },
  })
  const block = (cidr: string, except: string[]) => ({ ipBlock: { cidr, ...(except.length ? { except } : {}) } })
  return [
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: metadata('hammerkit-ingress'),
      spec: {
        podSelector: { matchExpressions: [{ key: NETWORK_LABEL, operator: 'DoesNotExist' }] },
        policyTypes: ['Ingress'],
        ingress: [{ _from: [{ podSelector: {} }] }],
      },
    },
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: metadata('hammerkit-egress'),
      spec: {
        podSelector: { matchExpressions: [{ key: NETWORK_LABEL, operator: 'NotIn', values: [NETWORK_LIMITED] }] },
        policyTypes: ['Egress'],
        egress: [
          { to: [{ podSelector: {} }] },
          // to whatever resolver the pod is given, a node-local cache included
          {
            ports: [
              { protocol: 'UDP', port: 53 },
              { protocol: 'TCP', port: 53 },
            ],
          },
          {
            to: [
              block(
                '0.0.0.0/0',
                deniedEgress.filter((range) => isIPv4(range.split('/')[0]))
              ),
              block(
                '::/0',
                deniedEgress.filter((range) => !isIPv4(range.split('/')[0]))
              ),
            ],
          },
          // the operator's exceptions, which rules add up to
          ...(allowedEgress.length > 0 ? [{ to: allowedEgress.map((cidr) => ({ ipBlock: { cidr } })) }] : []),
        ],
      },
    },
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: metadata('hammerkit-proxy-ingress'),
      spec: {
        // an egress proxy takes only what its own policy lets in: one whose policy went
        // before the pod ended takes nothing
        podSelector: { matchLabels: { [NETWORK_LABEL]: NETWORK_PROXY } },
        policyTypes: ['Ingress'],
        ingress: [],
      },
    },
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: metadata('hammerkit-transfer'),
      spec: {
        // the pods that copy files into and out of a claim, which are reached through the
        // API (exec): nothing in or out
        podSelector: { matchLabels: { [TRANSFER_LABEL]: 'true' } },
        policyTypes: ['Ingress', 'Egress'],
      },
    },
  ]
}

/**
 * What lets the server into the namespace of a service run, to the ports of its endpoints:
 * policies add up, so this one opens the pods to the server's namespace besides what the
 * others let in, limited ones too.
 */
// The server reaches the ports of the endpoints, from its own namespace, and no other port:
// what else the run starts (a database) stays for the pods of the run.
export function getServerIngressPolicy(
  namespace: string,
  server: string,
  ports: number[]
): V1NetworkPolicy & KubernetesObjectHeader {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: {
      name: 'hammerkit-server-ingress',
      namespace,
      annotations: { 'hammerkit.dev/version': getVersion() },
      labels: { [MANAGED_LABEL]: 'true' },
    },
    spec: {
      podSelector: {},
      policyTypes: ['Ingress'],
      ingress:
        ports.length > 0
          ? [
              {
                _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': server } } }],
                ports: [...new Set(ports)].map((port) => ({ protocol: 'TCP', port })),
              },
            ]
          : [],
    },
  }
}

// The namespace of a service run goes with all it holds; waits up to `timeout` for it.
export async function removeServiceRunNamespace(
  instance: KubernetesInstance,
  namespace: string,
  timeout: number
): Promise<void> {
  try {
    await instance.coreApi.deleteNamespace({ name: namespace, propagationPolicy: 'Background' })
  } catch (e) {
    if (statusCodeOf(e) === 404) {
      return
    }
    throw e
  }
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    try {
      await instance.coreApi.readNamespace({ name: namespace })
    } catch (e) {
      if (statusCodeOf(e) === 404) {
        return
      }
      throw e
    }
    await sleep(1000)
  }
}

/**
 * The server's rights in a caller's namespace: the operator's ClusterRole, bound there
 * only, so the server needs no rights on Secrets or pods anywhere else.
 */
export function getRunRoleBinding(
  namespace: string,
  role: string,
  subject: RbacV1Subject
): V1RoleBinding & KubernetesObjectHeader {
  return {
    apiVersion: 'rbac.authorization.k8s.io/v1',
    kind: 'RoleBinding',
    metadata: {
      name: 'hammerkit-runs',
      namespace,
      annotations: { 'hammerkit.dev/version': getVersion() },
      labels: { [MANAGED_LABEL]: 'true' },
    },
    roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: role },
    subjects: [subject],
  }
}

/**
 * Runs the tasks of runs as Jobs on a cluster. A run is planned and driven by a
 * process of the server as on a host (see HostExecutor); what changes is where its
 * container tasks and services go: into the caller's namespace, on the nodes of the
 * operator's pools, with the secrets of providers read in the Job itself. The runs
 * of a caller execute side by side in their namespace, up to `runs.limits.running`:
 * the objects of a run are named and found by its run label (getItemKey), so two runs
 * of the same task have their own. What two runs share are the claims the server keeps
 * (`backend.keepVolumes`) of a scope (getVolumeScope), one per task: two runs of one scope
 * with a task in common go one at a time (excludes). When a run ends, everything made for it
 * is removed, but for the kept claims, which go once they expired.
 */
export class KubernetesExecutor implements RunExecutor {
  private readonly host: HostExecutor
  private readonly instance: KubernetesInstance
  private readonly access: ReturnType<typeof getClusterAccess>
  private readonly namespace: string
  private readonly namespaces: CallerNamespaces
  // per caller namespace, what changes objects of the whole namespace: its setup, the
  // removal of what a stopped server left, the sweeps of kept claims. The last one waiting.
  private readonly queues = new Map<string, Promise<void>>()
  // per caller namespace, the runs that execute in it: by run label, the volume scope of the
  // kept claims they mount, if any. Every run that executes is here, not only those that mount
  // kept claims: a tidy of the namespace (after a release that failed, or the first after a
  // restart) leaves the objects of all of them, a resumed run's too once it no longer counts
  // as resuming
  private readonly active = new Map<string, Map<string, string | undefined>>()
  // how long the claims of tasks stay after a run, 0 for not at all
  private readonly keep: number
  // per caller namespace, when its kept claims are next looked at
  private readonly sweeps = new Map<string, { at: number; timer: NodeJS.Timeout }>()
  // whether the kept claims a server left when it stopped were looked for
  private swept = false
  // the namespaces where no run of this process left anything: what a run makes goes at its
  // end, unless its release failed
  private readonly tidy = new Set<string>()
  // the namespaces of the service runs that execute, with how many executions each (a run
  // that moves executes beside itself), and whether those of earlier ones went
  private readonly serviceRuns = new Map<string, number>()
  private serviceRunsSwept = false
  // whether a service run keeps its namespace, with the claims of its services, while it
  // sleeps (`runs.up.keepVolumes`), and the namespaces of the runs that sleep so
  private readonly keepServiceRuns: boolean
  private readonly asleep = new Set<string>()
  // what the runs that resume after a restart left on the cluster, kept from the sweeps until
  // they execute again or end
  private readonly resuming: ResumingRuns
  // the runs whose execution got its place on the cluster, until it ended: their release
  // removes what they made
  private readonly placed = new Set<string>()
  // the quotas of callers who may borrow above their share (`backend.maxQuota`)
  private readonly quotas?: BorrowedQuotas
  private readonly log?: (line: string) => void

  constructor(
    private readonly config: ServerConfig & { backend: KubernetesBackend },
    processEnvs: { [key: string]: string | undefined },
    options: Omit<HostExecutorOptions, 'placement'>
  ) {
    this.access = getClusterAccess(config.backend, processEnvs)
    this.instance = createKubernetesInstances({
      type: 'kubernetes',
      namespace: 'default',
      kubeConfig: this.access.kubeConfig,
      context: this.access.context,
      httpRoutes: [],
      networkPolicyEnforced: config.backend.networkPolicy === 'enforced',
    })
    const namespace = config.backend.namespace ?? readInClusterNamespace()
    if (!namespace) {
      throw new Error(
        'backend.namespace: name the namespace of the server, where the credentials of the accounts are; ' +
          'it is only found on its own in a pod of the cluster'
      )
    }
    this.namespace = namespace
    this.namespaces = new CallerNamespaces(this.instance, config.backend)
    this.keep = config.backend.keepVolumes === false ? 0 : parseDuration(config.backend.keepVolumes)
    this.keepServiceRuns = config.runs.up.keepVolumes
    this.log = options.log
    const { quota, maxQuota, pools } = config.backend
    if (quota && maxQuota) {
      this.quotas = new BorrowedQuotas({
        quota,
        maxQuota,
        room: () => readPoolRoom(this.instance, pools),
        write: async (namespace, hard) => {
          await replace(this.instance, getNamespaceQuota(namespace, hard))
        },
        log: options.log,
      })
    }
    this.resuming = new ResumingRuns(config.backend.namespacePrefix, (run) => this.namespaceOf(run))
    this.host = new HostExecutor({ ...options, placement: this.placement() })
  }

  // what the namespaces of the server's callers and service runs request and use
  capacity(): CapacityReader {
    const prefix = this.config.backend.namespacePrefix
    const { quota, maxQuota } = this.config.backend
    return new KubernetesCapacity(this.instance, {
      quotaName: POLICY_NAME,
      ...(quota && maxQuota ? { share: getQuotaResources(quota) } : {}),
      namespaces: async () =>
        (await this.instance.coreApi.listNamespace({ labelSelector: `${MANAGED_LABEL}=true` })).items
          .filter((namespace) => isCallerNamespace(prefix, namespace.metadata?.name ?? ''))
          .map((namespace) => ({
            name: namespace.metadata?.name as string,
            kind: namespace.metadata?.labels?.[SERVICE_RUN_LABEL] !== undefined ? 'service-run' : 'caller',
          })),
      ownerOf: (namespace, runs) => {
        for (const run of runs) {
          if (run.up && getServiceRunNamespace(prefix, run.id, run.wakes) === namespace) {
            return { owner: { iss: run.owner.iss, sub: run.owner.sub }, run: run.id }
          }
          if (getCallerNamespace(prefix, run.owner) === namespace) {
            return { owner: { iss: run.owner.iss, sub: run.owner.sub } }
          }
        }
        return {}
      },
    })
  }

  async execute(run: Run, context: RunContext): Promise<void> {
    // what a run that resumes left is this execution's from now: the end of a run that got its
    // place on the cluster (release) removes it, the end of one that did not removes it here
    const left = this.resuming.has(run)
    try {
      await this.executeOn(run, context)
    } finally {
      const placed = this.placed.delete(run.id)
      if (left && !placed && !isDetached(context)) {
        // the run executed: its process removed its commands when it ended
        await this.removeLeft(run, false)
      }
    }
  }

  // What a run left on the cluster, that no release removes
  private async removeLeft(run: Run, commands = true): Promise<void> {
    const say = (text: string) => this.log?.(`run=${run.id} ${text}`)
    this.resuming.forget(run)
    try {
      if (!run.up) {
        const namespace = getCallerNamespace(this.config.backend.namespacePrefix, run.owner)
        if (commands) {
          await this.removeRunCommands(run, namespace, say)
        }
        await this.removeRun(run, namespace, say)
        return
      }
      // a namespace is kept only for a run that has one from start to end
      const namespace = this.namespaceOf(run)
      this.asleep.delete(namespace)
      await this.enqueue(namespace, () => this.removeServiceRun(namespace, say))
    } catch (e) {
      say(`what the run left could not be removed: ${getErrorMessage(e)}`)
    }
  }

  // What the commands of a run on a sandbox left in its runner: they ran on over the restart
  // for the run to take them up again, which it no longer does. Another run may be on the
  // sandbox by now, so only the run's own commands are killed.
  private async removeRunCommands(run: Run, namespace: string, say: (text: string) => void): Promise<void> {
    if (run.source.type !== 'sandbox' || !this.config.backend.sandboxes.runner) {
      return
    }
    await removeRunCommands(this.instance, namespace, getSandboxNames(run.source.id).label, run.id, {
      clean: false,
    }).catch((e) => say(`what the commands of the run left in the sandbox could not be removed: ${getErrorMessage(e)}`))
  }

  private async executeOn(run: Run, context: RunContext): Promise<void> {
    if (run.up) {
      // in a namespace of its own, apart from the caller's runs and their claims, from a branch
      // or from the files of a sandbox (copied, see HostExecutor.execute)
      return this.host.execute(run, context)
    }
    // it executes: its objects are kept from a tidy as those of any run that executes
    this.resuming.forget(run)
    const namespace = getCallerNamespace(this.config.backend.namespacePrefix, run.owner)
    const label = getRunLabelValue(run.id)
    let runs = this.active.get(namespace)
    if (!runs) {
      runs = new Map()
      this.active.set(namespace, runs)
    }
    runs.set(label, this.holds(run) ? getVolumeScope(run) : undefined)
    // the caller is promised its share while the run executes
    this.quotas?.enter(namespace, run.id)
    try {
      await this.host.execute(run, context)
    } finally {
      runs.delete(label)
      if (runs.size === 0 && this.active.get(namespace) === runs) {
        this.active.delete(namespace)
      }
      // a run the next server resumes still has its Jobs, under the quota it had
      if (!isDetached(context)) {
        await this.quotas
          ?.leave(namespace, run.id)
          .catch((e) => this.log?.(`the quotas could not be worked out again: ${getErrorMessage(e)}`))
      }
    }
  }

  // The changed files of a sandbox for the services of a service run here: they are synced in
  // place, nothing of the run moves (see RunExecutor.syncFiles)
  syncFiles(run: Run, changes: FileChanges): boolean {
    return !!run.up && this.host.syncChildFiles(run.id, changes)
  }

  // A service run moves to another commit in its namespace: unchanged services stay, the
  // others roll to their new pods (see kubernetesServiceRuntime)
  movesBeside(run: Run): boolean {
    return !!run.up
  }

  private namespaceOf(run: Run): string {
    const prefix = this.config.backend.namespacePrefix
    return run.up
      ? getServiceRunNamespace(prefix, run.id, this.keepServiceRuns ? 0 : run.wakes)
      : getCallerNamespace(prefix, run.owner)
  }

  /**
   * A service run that slept with its volumes ended without waking: its namespace goes, with
   * the claims in it. A run that resumed after a restart ended: what an execution before the
   * restart left goes, as no execution may have removed it (one cancelled in the queue).
   */
  async forget(run: Run): Promise<void> {
    // the commands of a run are left only when it was restored and never executed again
    await this.removeLeft(run, this.resuming.has(run))
  }

  /**
   * The runs of a previous start that are not over: the service runs that sleep with their
   * volumes, whose namespaces stay without what runs in them (a server that stopped without
   * putting the run to sleep left it), and the runs that resume (queued), whose Jobs and
   * services stay where they are until they execute again or end. The namespaces of any other
   * service run go.
   */
  restored(runs: Run[]): void {
    for (const run of runs.filter((candidate) => candidate.state === 'queued')) {
      try {
        this.resuming.add(run, this.holds(run) ? getVolumeScope(run) : undefined)
      } catch (e) {
        // its objects are not kept from a sweep, the run does not start for nothing
        this.log?.(`what run ${run.id} left on the cluster is not kept for it: ${getErrorMessage(e)}`)
      }
    }
    if (this.keepServiceRuns) {
      for (const run of runs.filter((candidate) => candidate.up && candidate.state !== 'queued')) {
        const namespace = getServiceRunNamespace(this.config.backend.namespacePrefix, run.id)
        this.asleep.add(namespace)
        this.enqueue(namespace, () =>
          removeRunObjects(this.instance, namespace, RUN_LABEL, RELEASE_TIMEOUT, { claims: false })
        ).catch(
          (e) =>
            this.log?.(
              `what runs in the namespace ${namespace} of run ${run.id} could not be removed: ${getErrorMessage(e)}`
            )
        )
      }
    }
    this.sweepServiceRuns()
  }

  // The end of a service run: its namespace goes with all it holds. A server that may not
  // delete it removes what runs in it, and looks again at the next service run.
  private async removeServiceRun(namespace: string, say: (text: string) => void): Promise<void> {
    try {
      await removeServiceRunNamespace(this.instance, namespace, RELEASE_TIMEOUT)
    } catch (e) {
      // at least nothing of it runs on: its objects are the server's to remove (runRole)
      const forbidden = statusCodeOf(e) === 403
      const text = forbidden
        ? `the server may not delete the namespace ${namespace}, its ClusterRole needs delete on namespaces (see the backend docs); removing what runs in it`
        : `the namespace ${namespace} could not be removed: ${getErrorMessage(e)}`
      this.log?.(text)
      say(text)
      try {
        await removeRunObjects(this.instance, namespace, RUN_LABEL, RELEASE_TIMEOUT)
      } catch (inner) {
        say(`what the run made in ${namespace} could not be removed: ${getErrorMessage(inner)}`)
      }
      // the next look removes the namespace
      this.serviceRunsSwept = false
    }
  }

  // The runs of a scope share the kept claim of each task, which one of them may change at a
  // time: what a task finds in it is what the last run left there. Two runs of a scope go
  // side by side when they have no task in common, and a run that mounts no kept claim holds
  // nothing. Without kept claims, runs share no object and nothing is held.
  excludes(run: Run, other: Run): boolean {
    const held = this.holds(run)
    const theirs = this.holds(other)
    if (!held || !theirs || held.scope !== theirs.scope) {
      return false
    }
    if (!held.tasks || !theirs.tasks) {
      return true
    }
    const tasks = new Set(theirs.tasks)
    return held.tasks.some((task) => tasks.has(task))
  }

  // The kept claims a run mounts: its scope in the caller's namespace and the tasks of the
  // claims (getKeptClaimTasks), all of the scope's for a run without a plan. Nothing for a
  // run that mounts none.
  private holds(run: Run): { scope: string; tasks: string[] | null } | undefined {
    if (this.keep === 0 || run.up) {
      return undefined
    }
    const tasks = getKeptClaimTasks(run)
    if (tasks?.length === 0) {
      return undefined
    }
    return {
      scope: `${getCallerNamespace(this.config.backend.namespacePrefix, run.owner)}/${getVolumeScope(run)}`,
      tasks,
    }
  }

  // The scopes of the runs that execute in the namespace and mount kept claims, but
  // `except`'s: their kept claims are theirs to mount and stay. A server that keeps none
  // mounts none.
  private scopesInUse(namespace: string, except?: string): Set<string> {
    if (this.keep === 0) {
      return new Set()
    }
    return new Set(
      [
        ...(this.active.get(namespace) ?? new Map<string, string | undefined>()).entries(),
        // a run that resumes mounts them again
        ...this.resuming.scopes(namespace),
      ]
        .filter(([label, scope]) => label !== except && scope !== undefined)
        .map(([, scope]) => scope as string)
    )
  }

  // What changes objects of a whole namespace happens one at a time, not what its runs do
  private enqueue(namespace: string, fn: () => Promise<void>): Promise<void> {
    const previous = this.queues.get(namespace) ?? Promise.resolve()
    const execution = previous.then(fn)
    const settled = execution.then(
      () => undefined,
      () => undefined
    )
    this.queues.set(namespace, settled)
    settled.then(() => {
      if (this.queues.get(namespace) === settled) {
        this.queues.delete(namespace)
      }
    })
    return execution
  }

  private placement(): RunPlacement {
    return {
      prepare: async (run: Run, context: RunContext, work?: { root: string; claim?: SandboxClaim }) => {
        const namespace = this.namespaceOf(run)
        if (run.up) {
          if (context.signal.aborted) {
            throw new Error('the run was cancelled')
          }
          this.serviceRuns.set(namespace, (this.serviceRuns.get(namespace) ?? 0) + 1)
          this.asleep.delete(namespace)
          // its execution holds the namespace now, and its release removes it
          this.resuming.forget(run)
          this.placed.add(run.id)
          this.sweepServiceRuns()
          const up = run.up
          // after what a stop of its sleep left in it went (see restored)
          await this.enqueue(namespace, async () => {
            if (context.signal.aborted) {
              throw new Error('the run was cancelled')
            }
            // reached by the server at the Services of its endpoints
            await this.namespaces.prepare(namespace, {
              serviceRun: getRunLabelValue(run.id),
              server: this.namespace,
              ports: (up.endpoints ?? []).map((endpoint) => endpoint.port),
              quota: this.config.runs.up.quota,
            })
          })
          // its pods take room the callers can't borrow
          await this.quotas?.serviceRun(namespace, this.config.runs.up.quota ?? this.config.backend.quota)
          context.emit({ type: 'log', task: 'hammerkit', stream: 'stdout', text: `runs in the namespace ${namespace}` })
          return { kubernetes: this.environmentOf(run, namespace, context), env: this.access.env }
        }
        const label = getRunLabelValue(run.id)
        let capabilitiesProblem: string | undefined
        await this.enqueue(namespace, async () => {
          if (context.signal.aborted) {
            throw new Error('the run was cancelled')
          }
          capabilitiesProblem = await this.namespaces.prepare(namespace)
          // what an earlier run left when the server stopped before its end, or when its
          // release failed: the objects of a run that does not execute. One that starts
          // after this waits for it here before it makes any.
          if (!this.tidy.has(namespace)) {
            const running = [
              ...new Set([label, ...(this.active.get(namespace)?.keys() ?? []), ...this.resuming.labels(namespace)]),
            ]
            await removeRunObjects(
              this.instance,
              namespace,
              `${RUN_LABEL},${RUN_LABEL} notin (${running.join(',')})`,
              RELEASE_TIMEOUT
            )
            this.tidy.add(namespace)
          }
          // the claims earlier runs kept that expired; the others this run may mount
          const { next } = await sweepKeptClaims(this.instance, namespace, {
            now: new Date(),
            keep: this.keep > 0,
            timeout: RELEASE_TIMEOUT,
            inUse: this.scopesInUse(namespace, label),
          })
          if (next) {
            this.sweepLater(namespace, Math.max(0, next.getTime() - Date.now()))
          }
        })
        this.sweepLeftClaims()
        // the quota of the caller, and of the callers it borrows from or lends to, before its
        // tasks run
        await this.quotas?.apply(namespace)
        context.emit({ type: 'log', task: 'hammerkit', stream: 'stdout', text: `runs in the namespace ${namespace}` })
        this.placed.add(run.id)
        return {
          kubernetes: this.environmentOf(run, namespace, context, work, capabilitiesProblem),
          env: this.access.env,
        }
      },
      release: async (run: Run, context: RunContext) => {
        const namespace = this.namespaceOf(run)
        if (run.up) {
          const say = (text: string) => context.emit({ type: 'log', task: 'hammerkit', stream: 'stderr', text })
          try {
            if (context.keep?.() === 'everything') {
              // the services are another execution's of the run now: the one it moved to, or
              // the one a move that did not get there leaves them to
              return
            }
            if (context.keep?.() === 'volumes' && this.keepServiceRuns) {
              // it sleeps: what runs goes, the namespace stays with its claims and policies
              this.asleep.add(namespace)
              await this.enqueue(namespace, () =>
                removeRunObjects(this.instance, namespace, RUN_LABEL, RELEASE_TIMEOUT, { claims: false })
              ).catch((e) => {
                // the wake applies its services again over what is left, the end removes it
                const text = `what runs in the namespace ${namespace} could not be stopped: ${getErrorMessage(e)}`
                this.log?.(text)
                say(text)
              })
              return
            }
            await this.enqueue(namespace, () => this.removeServiceRun(namespace, say))
          } finally {
            const executions = (this.serviceRuns.get(namespace) ?? 1) - 1
            if (executions > 0) {
              this.serviceRuns.set(namespace, executions)
            } else {
              this.serviceRuns.delete(namespace)
              await this.quotas
                ?.serviceRunEnded(namespace)
                .catch((e) => this.log?.(`the quotas could not be worked out again: ${getErrorMessage(e)}`))
            }
          }
          return
        }
        await this.removeRun(run, namespace, (text) =>
          context.emit({ type: 'log', task: 'hammerkit', stream: 'stderr', text })
        )
      },
    }
  }

  // The end of a run of tasks: what it made in the caller's namespace goes, but for the claims
  // it keeps, which expire from now
  private async removeRun(run: Run, namespace: string, say: (text: string) => void): Promise<void> {
    try {
      const selector = `${RUN_LABEL}=${getRunLabelValue(run.id)}`
      await removeRunObjects(this.instance, namespace, selector, RELEASE_TIMEOUT)
    } catch (e) {
      // the next run removes what is left
      this.tidy.delete(namespace)
      say(`what the run made in ${namespace} could not be removed: ${getErrorMessage(e)}`)
    }
    if (this.keep > 0) {
      try {
        await expireKeptClaims(this.instance, namespace, getRunLabelValue(run.id), new Date(Date.now() + this.keep))
      } catch (e) {
        // without an expiry, the next look at the namespace removes them
        say(`the claims the run kept in ${namespace} could not be given their expiry: ${getErrorMessage(e)}`)
      }
      this.sweepLater(namespace, this.keep)
    }
  }

  // The cluster as the process of a run sees it: the namespace its tasks and services go in.
  private environmentOf(
    run: Run,
    namespace: string,
    context: Pick<RunContext, 'resumed'>,
    work?: { root: string; claim?: SandboxClaim },
    capabilitiesProblem?: string
  ): WorkKubernetesEnvironment {
    const backend = this.config.backend
    const openGate = getOpenNetworkGate(backend)
    return {
      type: 'kubernetes',
      namespace,
      kubeConfig: this.access.kubeConfig,
      context: this.access.context,
      httpRoutes: [],
      storageClass: backend.storageClass,
      volumeSize: backend.volumeSize,
      maxVolumeSize: getMaxVolumeSize(backend),
      networkPolicyEnforced: backend.networkPolicy === 'enforced',
      server: {
        run: run.id,
        namespace: this.namespace,
        pools: backend.pools,
        providers: backend.providers,
        accounts: Object.fromEntries(
          Object.entries(this.config.accounts).flatMap(([name, account]) =>
            account.kubernetes ? [[name, account.kubernetes]] : []
          )
        ),
        ...(work?.claim ? { workspace: getWorkspace(work.root, work.claim, namespace, backend.sandboxes.runner) } : {}),
        // the claims of a service run go with its namespace
        ...(this.keep > 0 && !run.up ? { volumeScope: getVolumeScope(run) } : {}),
        ...(run.up ? { serviceRun: true as const } : {}),
        // the class of the run's pods (`backend.priorityClasses`), none when it has none
        ...(run.priorityClass ? { priorityClass: run.priorityClass } : {}),
        ...(openGate ? { openGate } : {}),
        // what the execution before a restart left, its tasks and services take over
        ...(context.resumed ? { resumed: { logs: context.resumed.logs } } : {}),
        ...(backend.capabilities
          ? {
              capabilities: {
                runtimeClass: backend.capabilities.runtimeClass,
                ...(capabilitiesProblem ? { unavailable: capabilitiesProblem } : {}),
              },
            }
          : {}),
      },
    }
  }

  // Once, on the first service run: the namespaces of service runs the server left when it
  // stopped, whose services went with it
  // Once when the server starts, and on the next service run after a namespace could not be
  // removed: the namespaces of service runs that none of the server's runs is in, whose
  // services went with the process of a server that stopped
  sweepServiceRuns(): void {
    if (this.serviceRunsSwept) {
      return
    }
    this.serviceRunsSwept = true
    Promise.resolve()
      .then(() => this.instance.coreApi.listNamespace({ labelSelector: `${MANAGED_LABEL}=true,${SERVICE_RUN_LABEL}` }))
      .then(async (namespaces) => {
        for (const namespace of namespaces.items) {
          const name = namespace.metadata?.name
          if (
            name &&
            isCallerNamespace(this.config.backend.namespacePrefix, name) &&
            !this.serviceRuns.has(name) &&
            !this.asleep.has(name) &&
            !this.resuming.keeps(name) &&
            !namespace.metadata?.deletionTimestamp
          ) {
            this.log?.(`removing the namespace ${name} of a service run from before the server started`)
            await removeServiceRunNamespace(this.instance, name, 0)
          }
        }
      })
      .catch((e) => this.log?.(`the namespaces of service runs could not be removed: ${getErrorMessage(e)}`))
  }

  // The kept claims of a namespace that expired go at the soonest expiry the server knows
  // of, but those of a scope a run of the caller executes in
  private sweepLater(namespace: string, delay: number): void {
    const at = Date.now() + delay + 1000
    const pending = this.sweeps.get(namespace)
    if (pending && pending.at <= at) {
      return
    }
    clearTimeout(pending?.timer)
    const timer = setTimeout(() => {
      this.sweeps.delete(namespace)
      this.enqueue(namespace, () => this.sweep(namespace)).catch(
        (e) => this.log?.(`the kept claims in ${namespace} could not be removed: ${getErrorMessage(e)}`)
      )
    }, at - Date.now())
    timer.unref()
    this.sweeps.set(namespace, { at, timer })
  }

  private async sweep(namespace: string): Promise<void> {
    const { removed, next } = await sweepKeptClaims(this.instance, namespace, {
      now: new Date(),
      keep: this.keep > 0,
      timeout: RELEASE_TIMEOUT,
      inUse: this.scopesInUse(namespace),
    })
    if (removed.length > 0) {
      this.log?.(`removed ${removed.length} kept claims in ${namespace}`)
    }
    if (next) {
      this.sweepLater(namespace, Math.max(0, next.getTime() - Date.now()))
    }
  }

  // Once, on the first run: the claims the server kept before it stopped, in the namespaces
  // of other callers too, whose next run may be far off
  private sweepLeftClaims(): void {
    if (this.swept) {
      return
    }
    this.swept = true
    Promise.resolve()
      .then(() => this.instance.coreApi.listNamespace({ labelSelector: `${MANAGED_LABEL}=true,!${SERVICE_RUN_LABEL}` }))
      .then((namespaces) => {
        for (const namespace of namespaces.items) {
          const name = namespace.metadata?.name
          if (
            name &&
            isCallerNamespace(this.config.backend.namespacePrefix, name) &&
            !namespace.metadata?.deletionTimestamp
          ) {
            this.sweepLater(name, 0)
          }
        }
      })
      .catch((e) => this.log?.(`the namespaces of callers could not be listed: ${getErrorMessage(e)}`))
  }
}

// What the runs that resume after a restart left on the cluster, which the sweeps leave: the
// namespaces of service runs, and per caller namespace the runs by run label, with the volume
// scope of the kept claims they mount
class ResumingRuns {
  private readonly serviceRuns = new Set<string>()
  private readonly runs = new Map<string, Map<string, string | undefined>>()

  constructor(
    private readonly prefix: string,
    private readonly namespaceOf: (run: Run) => string
  ) {}

  add(run: Run, scope: string | undefined): void {
    if (run.up) {
      this.serviceRuns.add(this.namespaceOf(run))
      return
    }
    const namespace = getCallerNamespace(this.prefix, run.owner)
    const runs = this.runs.get(namespace) ?? new Map<string, string | undefined>()
    runs.set(getRunLabelValue(run.id), scope)
    this.runs.set(namespace, runs)
  }

  has(run: Run): boolean {
    return run.up
      ? this.serviceRuns.has(this.namespaceOf(run))
      : !!this.runs.get(getCallerNamespace(this.prefix, run.owner))?.has(getRunLabelValue(run.id))
  }

  forget(run: Run): void {
    if (run.up) {
      this.serviceRuns.delete(this.namespaceOf(run))
      return
    }
    const namespace = getCallerNamespace(this.prefix, run.owner)
    const runs = this.runs.get(namespace)
    runs?.delete(getRunLabelValue(run.id))
    if (runs?.size === 0) {
      this.runs.delete(namespace)
    }
  }

  // whether the namespace of a service run is kept for it
  keeps(namespace: string): boolean {
    return this.serviceRuns.has(namespace)
  }

  labels(namespace: string): string[] {
    return [...(this.runs.get(namespace)?.keys() ?? [])]
  }

  scopes(namespace: string): [string, string | undefined][] {
    return [...(this.runs.get(namespace)?.entries() ?? [])]
  }
}

const ENFORCE_LABEL = 'pod-security.kubernetes.io/enforce'
const AUDIT_LABEL = 'pod-security.kubernetes.io/audit'

/**
 * The Pod Security level a caller's namespace is made with: `baseline`, no privileged pods,
 * host paths or host network, whatever a build asks. `baseline` also refuses the capabilities
 * of `backend.capabilities`, sandboxed or not: with them the namespace enforces `privileged`
 * and audits `baseline`, and the operator's admission policy (see the docs on capabilities)
 * refuses what `baseline` would to a pod outside the sandbox's RuntimeClass.
 */
export function getPodSecurityLabels(backend: Pick<KubernetesBackend, 'capabilities'>): {
  [label: string]: string
} {
  return backend.capabilities
    ? { [ENFORCE_LABEL]: 'privileged', [AUDIT_LABEL]: 'baseline' }
    : { [ENFORCE_LABEL]: 'baseline' }
}

/**
 * The server never changes the level of a namespace it made (that would take `patch` on every
 * namespace of the cluster): one made before `backend.capabilities` is relabelled by the
 * operator. Until then its tasks that add capabilities fail with this, the others run.
 */
export function getCapabilitiesProblem(
  namespace: string,
  labels: { [label: string]: string } | undefined,
  backend: Pick<KubernetesBackend, 'capabilities'>
): string | undefined {
  const enforce = labels?.[ENFORCE_LABEL]
  if (!backend.capabilities || enforce === 'privileged') {
    return undefined
  }
  return (
    `the namespace ${namespace} was made before backend.capabilities and enforces ` +
    `${
      enforce ? `Pod Security ${enforce}` : 'no Pod Security level of its own'
    }, not privileged: kubectl label namespace ${namespace} ` +
    `${ENFORCE_LABEL}=privileged ${AUDIT_LABEL}=baseline --overwrite`
  )
}

/**
 * A namespace made while the server had `backend.capabilities` admits privileged pods but for
 * the operator's admission policy. Without capabilities the server runs nothing in it until the
 * operator sets it back.
 */
export function getPrivilegedNamespaceProblem(
  namespace: string,
  labels: { [label: string]: string } | undefined,
  backend: Pick<KubernetesBackend, 'capabilities'>
): string | undefined {
  if (backend.capabilities || labels?.[ENFORCE_LABEL] !== 'privileged') {
    return undefined
  }
  return (
    `the namespace ${namespace} enforces Pod Security privileged, made while the server had ` +
    `backend.capabilities, and the server runs nothing in it without them: kubectl label namespace ` +
    `${namespace} ${ENFORCE_LABEL}=baseline ${AUDIT_LABEL}- --overwrite`
  )
}

// The tasks of a run whose kept claims it mounts, by name: each container task of its plan,
// which mounts its own claim, while the tasks that depend on it and the services that mount its
// outputs mount it too (they have it in their plan). Another task has none: an aggregate, or a
// local task on a server that allows them. A kept claim is named after its task
// (getClaimName), so two runs with no task in common mount no claim in common, whatever
// their tasks are. Null for a run without a plan (submitted by a version that recorded none).
export function getKeptClaimTasks(run: Pick<Run, 'plan'>): string[] | null {
  if (!run.plan) {
    return null
  }
  return Object.entries(run.plan)
    .filter(([, task]) => task.kind === 'task' && task.runtime === 'docker')
    .map(([name]) => name)
    .sort()
}

// What may mount a claim a run kept: the runs of the same branch or tag of a repository,
// which share its cache, so that the runs of two branches go side by side and the runs of one find what
// the last one left; on a sandbox the runs of that sandbox only, whose claim is on the same
// node or zone as the kept ones. An approved run on a sandbox keeps nothing with those runs,
// whose outputs nobody approved, as its cache is apart from theirs: it has a scope of its own,
// per sandbox, so that approved runs on two sandboxes go side by side. The owner is the namespace's.
export function getVolumeScope(run: Run): string {
  if (run.source.type === 'sandbox' && !run.source.check) {
    const id = createHash('sha256').update(run.source.id).digest('hex').slice(0, 24)
    return (run.approvals?.length ?? 0) > 0 ? `approved-${id}` : `sandbox-${id}`
  }
  // a ref given as a commit hash names no branch: its runs keep the repository's claims
  if (run.source.type === 'ref' && !/^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(run.source.ref)) {
    const key = `ref\0${run.source.repo}\0${run.source.ref}`
    return `ref-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`
  }
  return cacheNamespace(run)
}

function getPolicyMetadata(namespace: string) {
  return {
    name: POLICY_NAME,
    namespace,
    annotations: { 'hammerkit.dev/version': getVersion() },
    labels: { [MANAGED_LABEL]: 'true' },
  }
}

// The ResourceQuota of a namespace of the server
export function getNamespaceQuota(
  namespace: string,
  hard: Record<string, string>
): V1ResourceQuota & KubernetesObjectHeader {
  return { apiVersion: 'v1', kind: 'ResourceQuota', metadata: getPolicyMetadata(namespace), spec: { hard } }
}

/**
 * The namespaces of callers on the cluster: named by the caller (getCallerNamespace),
 * made on first use, with the operator's quota.
 */
export class CallerNamespaces {
  // who the server is to the cluster, the subject of its RoleBinding in a caller's namespace
  private subject: Promise<RbacV1Subject> | undefined
  // the namespaces this process set up, by their uid, and when
  private readonly applied = new Map<string, { uid: string; at: number }>()

  constructor(
    private readonly instance: KubernetesInstance,
    private readonly backend: KubernetesBackend
  ) {}

  name(owner: { iss: string; sub: string }): string {
    return getCallerNamespace(this.backend.namespacePrefix, owner)
  }

  // The caller's namespace: made by the server and kept apart from the others. The
  // server binds its rights there, isolates the network of the pods, applies the
  // operator's quota and gives containers without resources default requests, so they
  // are admitted under a quota on compute. All of it is replaced when the server sets up
  // a namespace it did not set up in the last `NAMESPACE_SETUP_REUSE_MS` (it reads the
  // config once, at its start), so the namespace follows the config; a namespace made anew
  // since (deleted and made again) is set up again at once. Returns what keeps the tasks that
  // add capabilities from running in it (getCapabilitiesProblem), if anything.
  async prepare(
    namespace: string,
    // a service run's own namespace: its label, the namespace of the server that reaches its
    // endpoints, and its quota
    serviceRun?: { serviceRun: string; server: string; ports: number[]; quota?: Record<string, string> }
  ): Promise<string | undefined> {
    const backend = this.backend
    let existing: V1Namespace | undefined
    try {
      existing = await this.instance.coreApi.readNamespace({ name: namespace })
    } catch (e) {
      if (statusCodeOf(e) !== 404) {
        throw e
      }
    }
    if (existing && existing.metadata?.labels?.[MANAGED_LABEL] !== 'true') {
      throw new Error(`the namespace ${namespace} was not made by hammerkit, the server does not run tasks in it`)
    }
    const privileged = getPrivilegedNamespaceProblem(namespace, existing?.metadata?.labels, backend)
    if (privileged) {
      throw new Error(privileged)
    }
    // one made by another run of this server at the same time has the labels of its config
    const problem = () =>
      getCapabilitiesProblem(namespace, existing?.metadata?.labels ?? getPodSecurityLabels(backend), backend)
    const started = Date.now()
    const applied = this.applied.get(namespace)
    if (
      existing &&
      !existing.metadata?.deletionTimestamp &&
      applied &&
      applied.uid === existing.metadata?.uid &&
      started - applied.at < NAMESPACE_SETUP_REUSE_MS
    ) {
      return problem()
    }
    this.applied.delete(namespace)
    if (!existing) {
      try {
        existing = await this.instance.coreApi.createNamespace({
          body: {
            metadata: {
              name: namespace,
              labels: {
                [MANAGED_LABEL]: 'true',
                'hammerkit.dev/caller': namespace,
                ...(serviceRun ? { [SERVICE_RUN_LABEL]: serviceRun.serviceRun } : {}),
                ...getPodSecurityLabels(backend),
              },
            },
          },
        })
      } catch (createError) {
        if (statusCodeOf(createError) !== 409) {
          throw createError
        }
      }
    }
    await replace(this.instance, getRunRoleBinding(namespace, backend.runRole, await this.whoAmI()))
    const [first, ...policies] = getNamespacePolicies(namespace, backend.deniedEgress, backend.allowedEgress)
    // the API server may refuse what the binding allows for a moment after it was made
    await untilAllowed(() => replace(this.instance, first))
    for (const policy of [
      ...policies,
      ...(serviceRun ? [getServerIngressPolicy(namespace, serviceRun.server, serviceRun.ports)] : []),
    ]) {
      await replace(this.instance, policy)
    }
    const metadata = getPolicyMetadata(namespace)
    const hard = serviceRun?.quota ?? backend.quota
    const quota = getNamespaceQuota(namespace, hard ?? {})
    const defaults = backend.defaultResources
    const limits: V1LimitRange & KubernetesObjectHeader = {
      apiVersion: 'v1',
      kind: 'LimitRange',
      metadata,
      spec: {
        limits: [
          {
            type: 'Container',
            ...(defaults?.requests ? { defaultRequest: defaults.requests } : {}),
            ...(defaults?.limits ? { _default: defaults.limits } : {}),
          },
        ],
      },
    }
    // a caller who may borrow has the quota the server works out for them (BorrowedQuotas),
    // written once the namespace is there: here it is made with the share, never replaced
    const borrows = !!backend.maxQuota && !serviceRun
    if (borrows) {
      await this.instance.objectApi.create(quota).catch((e) => {
        if (statusCodeOf(e) !== 409) {
          throw e
        }
      })
    }
    const objects: [(V1ResourceQuota | V1LimitRange) & KubernetesObjectHeader, boolean][] = [
      ...(borrows ? [] : [[quota, !!hard] as [typeof quota, boolean]]),
      [limits, !!defaults],
    ]
    for (const [object, wanted] of objects) {
      if (wanted) {
        await replace(this.instance, object)
      } else {
        // one the config had before
        await this.instance.objectApi.delete(object).catch((e) => {
          if (statusCodeOf(e) !== 404) {
            throw e
          }
        })
      }
    }
    const uid = existing?.metadata?.uid
    if (uid) {
      this.applied.set(namespace, { uid, at: started })
    }
    return problem()
  }

  private whoAmI(): Promise<RbacV1Subject> {
    if (!this.subject) {
      this.subject = this.instance.authApi
        .createSelfSubjectReview({ body: { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' } })
        .then((review) => {
          const name = review.status?.userInfo?.username
          if (!name) {
            throw new Error('the cluster did not say who the server is (SelfSubjectReview)')
          }
          return { kind: 'User', apiGroup: 'rbac.authorization.k8s.io', name }
        })
      this.subject.catch(() => {
        this.subject = undefined
      })
    }
    return this.subject
  }
}

// The claim of a sandbox as the Jobs of its run mount it: the run's copy of the files is
// `root`, a source below it is the same path below `subPath` in the claim.
function getWorkspace(root: string, claim: SandboxClaim, namespace: string, runner: boolean): WorkKubernetesWorkspace {
  if (claim.namespace !== namespace) {
    throw new Error(`the sandbox is in ${claim.namespace}, the run in ${namespace}`)
  }
  return {
    root,
    claim: claim.name,
    subPath: claim.subPath,
    label: claim.label,
    ...(claim.pod ? { pod: claim.pod } : {}),
    ...(runner ? { runner: true as const } : {}),
  }
}

// Everything a run made in the caller's namespace, by the label selector of the run:
// Jobs with their pods, Deployments (services and egress proxies), Services, claims,
// Secrets and the NetworkPolicies of limited networks, which go last so no pod of the
// run outlives its policy.
// Deletes what a run made. The NetworkPolicies go last, once the pods are: a limited
// pod's own policy is all that limits it.
export async function removeRunObjects(
  instance: KubernetesInstance,
  namespace: string,
  labelSelector: string,
  timeout: number,
  // `claims: false` leaves the claims: a service run that sleeps keeps its volumes
  options: { claims?: boolean } = {}
): Promise<void> {
  const claims = options.claims ?? true
  const selector = { namespace, labelSelector }
  await instance.batchApi.deleteCollectionNamespacedJob({ ...selector, propagationPolicy: 'Background' })
  await instance.appsApi.deleteCollectionNamespacedDeployment({ ...selector, propagationPolicy: 'Background' })
  await instance.coreApi.deleteCollectionNamespacedPod({ ...selector, gracePeriodSeconds: 0 })
  await instance.coreApi.deleteCollectionNamespacedService(selector)
  await instance.coreApi.deleteCollectionNamespacedSecret(selector)
  if (claims) {
    await instance.coreApi.deleteCollectionNamespacedPersistentVolumeClaim(selector)
  }
  // the next run of the caller also uses the same claim names
  await awaitRunObjectsGone(instance, namespace, labelSelector, timeout, claims)
  const policies = await instance.objectApi.list(
    'networking.k8s.io/v1',
    'NetworkPolicy',
    namespace,
    undefined,
    undefined,
    undefined,
    undefined,
    labelSelector
  )
  for (const policy of policies.items) {
    // the items of a list do not say their kind
    const metadata = { name: policy.metadata?.name, namespace }
    await instance.objectApi
      .delete({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy', metadata })
      .catch((e) => {
        if (statusCodeOf(e) !== 404) {
          throw e
        }
      })
  }
}

async function untilAllowed<T>(fn: () => Promise<T>, attempts = 20): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      if (statusCodeOf(e) !== 403 || attempt >= attempts) {
        throw e
      }
      await sleep(500)
    }
  }
}

// Until the pods and claims of a run are gone: a claim is kept while a pod uses it.
export async function awaitRunObjectsGone(
  instance: KubernetesInstance,
  namespace: string,
  labelSelector: string,
  timeout: number,
  withClaims = true
): Promise<void> {
  const deadline = Date.now() + timeout
  for (;;) {
    const pods = await instance.coreApi.listNamespacedPod({ namespace, labelSelector })
    const claims = withClaims
      ? await instance.coreApi.listNamespacedPersistentVolumeClaim({ namespace, labelSelector })
      : { items: [] }
    const left = [...pods.items, ...claims.items].map((item) => `${item.kind ?? ''} ${item.metadata?.name}`.trim())
    if (left.length === 0) {
      return
    }
    if (Date.now() > deadline) {
      throw new Error(`still there after ${Math.round(timeout / 1000)}s: ${left.join(', ')}`)
    }
    await sleep(1000)
  }
}
