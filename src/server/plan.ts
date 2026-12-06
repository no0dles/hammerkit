import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'path'
import { parse } from 'yaml'
import { Environment } from '../executer/environment'
import { FileContext } from '../file/file-context'
import { getFileContext } from '../file/get-file-context'
import { isWithin } from '../includes/resolve-git-source'
import { createParseContext } from '../schema/schema-parser'
import { getPublishedFiles, parseReferences } from '../schema/reference-parser'
import { ParseScope } from '../schema/parse-context'
import { BuildFileGitSourceSchema } from '../schema/build-file-include-schema'
import { getWorkContext } from '../schema/work-scope-parser'
import { WorkScope } from '../executer/work-scope'
import { WorkTree } from '../planner/work-tree'
import { WorkSecret } from '../planner/work-secret'
import { isAggregateTask, isContainerWorkTask, isWorkTask } from '../planner/work-task'
import { isContainerWorkService, WorkService } from '../planner/work-service'
import { isVolumeName } from '../planner/utils/hosted-volumes'
import { getHomeReference } from '../planner/utils/normalize-path'
import { WorkMount } from '../planner/work-mount'
import { WorkTask } from '../planner/work-task'
import { Bundle } from '../remote/bundle'
import { getErrorMessage } from '../log'
import { ParseError } from '../schema/parse-error'
import { NetworkSchema } from '../schema/network-schema'
import { getArgumentsTarget } from '../planner/utils/task-arguments'
import { exceedsNetwork, formatNetwork, isLimitedNetwork, toNetworkSchema, WorkNetwork } from '../planner/work-network'
import { RUN_SOURCE_ENVS } from '../environment/run-source-envs'
import { requireReadableSecrets } from '../secrets/prefetch-secrets'
import { parseRegistryReference, RegistryReference } from '../cache/backends/registry/registry-reference'
import { accountListOf, entryRefusal } from '../secrets/entries'

export class DefinitionError extends Error {}

// The files a task reads and the tasks and services it waits for. Paths are
// relative to the root of the bundle, which is where the project's files go as
// well; what lies outside of it cannot be sent and is left out.
export interface DefinitionInputs {
  // the `src` patterns as the build file writes them (environment variables are
  // not substituted), `!` exclusions are kept
  src: string[]
  // host paths mounted into the container
  mounts: string[]
  deps: string[]
  needs: string[]
}

// What a task or service does, for the person who decides about it: derived from
// the published files and stored with the version, so it is what the hash vouches
// for. Values of secrets are never in it, only where they come from.
export interface TaskPlan {
  kind: 'task' | 'service'
  // the build file that declares it, in the bundle (`a/.hammerkit.yaml`), or the repository and
  // the path in it for one of a git include; versions published before this was recorded have none
  file?: string
  // what the build file says it is for; left out when it says nothing
  description?: string
  // none: an aggregate, which only groups its dependencies and runs nothing
  runtime: 'docker' | 'local' | 'none'
  image?: string
  cmds: string[]
  // where arguments land: the last command of a task, the `cmd` of a service;
  // null when there is none. Versions published before this was recorded have none.
  command?: string | null
  // what it reaches besides its needs, as the build file declares it (local tasks: open)
  network?: NetworkSchema
  // `args` as the build file says it: false refuses arguments, true is required by a
  // server with `runs.args: declared`; left out when it says nothing
  args?: boolean
  deps: string[]
  needs: string[]
  // a service: the task that initializes it (its `init`), left out when it has none
  init?: string
  // the accounts its secrets are read as
  accounts: string[]
  secrets: { from: string; account: string | null; target: string }[]
  // the variables of the server its `envs` read (`$NAME`, `${NAME}`); versions
  // published before this was recorded have none
  serverEnvs?: string[]
  mounts: string[]
  ports: string[]
  generates: string[]
  // the Linux capabilities a container task adds; left out when it adds none
  capAdd?: string[]
  // what a reviewer looks at first
  flags: ('local-task' | 'host-port' | 'remote-include' | 'capabilities')[]
}

export interface InspectedBundle {
  tasks: string[]
  services: string[]
  inputs: Record<string, DefinitionInputs>
  plan: Record<string, TaskPlan>
  // every account any of the tasks and services uses
  accounts: string[]
}

export interface PlanPolicy {
  // the variables of the server an `env:NAME` secret may read
  envs: string[]
  // the registry hosts a build file's cache may name (`cache.registries`, and each `cache.push`
  // rule's); none when left out, so a build file names no registry
  cacheRegistries?: string[]
  // where the operator lists them, for the message; `runs.env.allow` when left out
  envsFrom?: string
  // the variables of the server a build file's `$NAME` and `${NAME}` may read besides the
  // plain ones (PLAIN_SERVER_ENVS), listed in `envsFrom`; every one of the run's when left out
  readableEnvs?: string[]
  // the accounts that only the server uses, such as the one that reads repositories
  reserved?: string[]
  // per account that lists the entries it may be read as (`secrets` of the account), those patterns:
  // a secret of an account that reads another entry is refused, the caller is not known yet
  accountEntries?: { [account: string]: string[] }
  // what tasks may run on; every runtime when left out
  runtimes?: ('docker' | 'local')[]
  // where tasks run: on a cluster, the secrets of providers are read in the Job of a task
  backend?: 'host' | 'kubernetes'
  // the most any task or service may reach besides its needs (`runs.network`);
  // open when left out
  network?: WorkNetwork
  // the most a task or service that reads a secret, or a credential of the server, may
  // reach besides its needs (`runs.secretNetwork`); open when left out
  secretNetwork?: WorkNetwork
  // which tasks take arguments (`runs.args`): `any` but those with `args: false` when
  // left out, `declared` only those with `args: true`
  args?: 'any' | 'declared'
  // the capabilities a task may add (`capAdd`); any when left out, which only a run on
  // this machine is
  capabilities?: string[]
  // where the operator lists them, for the message; `backend.capabilities.allow` when left out
  capabilitiesFrom?: string
  // on a cluster, the secret providers whose endpoints the egress proxy of a limited task
  // lets its init containers reach (`backend.providers.<name>.allow`): a task reading
  // their secrets may have a limited network
  proxiedProviders?: string[]
}

// Variables of a server that hold no credential (FR-008): a task may read these and
// still take arguments, or reach any network. The ones of the run's source are set for each run.
export const PLAIN_SERVER_ENVS = ['PATH', 'HOME', 'CI', ...RUN_SOURCE_ENVS]

// The environment of runs as a build file is read before anybody runs it (a publish, a
// proposal, POST /v1/definitions/plan): each variable but the plain ones stands for its name,
// `${NAME}`. What the server answers about a build file, a description or an image that reads
// `$NAME` included, then never holds a value a run would see. The tasks of a run read the values.
export function withSymbolicValues(processEnvs: { [key: string]: string | undefined }): {
  [key: string]: string | undefined
} {
  return Object.fromEntries(
    Object.entries(processEnvs).map(([name, value]) => [
      name,
      value === undefined || PLAIN_SERVER_ENVS.includes(name.toUpperCase()) ? value : `\${${name}}`,
    ])
  )
}

// What an item holds that its command must not hand out: its secrets, and the variables
// of the server its `envs` read, but the plain ones.
export function getCredentialReads(item: { secrets: { target: string }[]; serverEnvs?: string[] }): string[] {
  return [
    ...item.secrets.map((secret) => `the secret ${secret.target}`),
    ...(item.serverEnvs ?? [])
      .filter((env) => !PLAIN_SERVER_ENVS.includes(env.toUpperCase()))
      .map((env) => `$${env} of the server`),
  ]
}

export interface PlanOptions {
  // what is planned: the whole build file when left out, else what a run executes
  // (the named tasks or labels with their dependencies, services and init tasks)
  scope?: WorkScope
  // set on a server
  policy?: PlanPolicy
  // refuse git includes: reading them would make the machine fetch from the network,
  // before a proposal is approved, or for a caller who only checks a build file
  noRemote?: 'proposal' | 'check'
}

// 40 (sha-1) or 64 (sha-256) hex digits
const COMMIT_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

// A hash alone can only name what is inside the bundle, so everything a build
// file pulls in from elsewhere has to be pinned: a git include needs a commit
// and a remote that is not a path on the server.
function checkGitSource(
  path: string,
  where: string,
  source: BuildFileGitSourceSchema,
  noRemote: PlanOptions['noRemote']
): void {
  if (noRemote === 'proposal') {
    throw new DefinitionError(
      `${path}: ${where}: a proposal may not include from git, the server would fetch it before anybody approved it`
    )
  }
  if (noRemote === 'check') {
    throw new DefinitionError(
      `${path}: ${where}: checking a build file that includes from git needs builds: publish, the server would fetch it`
    )
  }
  const problems: string[] = []
  if (!/^(https:\/\/|ssh:\/\/|git@[\w.-]+:)/.test(source.git)) {
    problems.push(`${path}: ${where}: git has to be an https:// or ssh:// address`)
  }
  if (typeof source.ref !== 'string' || !COMMIT_PATTERN.test(source.ref)) {
    problems.push(`${path}: ${where}: pin ref to a commit, a branch or tag can move`)
  }
  if (problems.length > 0) {
    throw new DefinitionError(problems.join('\n'))
  }
}

// What a build file may not name on a server: the places it would run or store things
// are the operator's. The docker host and a Kubernetes cluster are credentials of the machine,
// not of the build file, and a project file that could carry them could send runs anywhere. A
// remote cache is named by the build file only as a registry, which the server reads, and writes
// with its own credential for it (cache.push, ADR-0010).
// A file a server leaves out (`publish: false`) is not checked, and neither is a service
// with `publish: false`: what is left out is never run there.
// What a registry cache a build file names needs to be on a server: a reference that parses, over
// https (a localhost registry is http, so refused), on a host the operator allows. Null when it is.
function checkRegistry(repository: string, allowed: string[]): string | null {
  let reference: RegistryReference
  try {
    reference = parseRegistryReference(repository)
  } catch (e) {
    return getErrorMessage(e)
  }
  if (reference.insecure) {
    return 'a server keeps its own cache, a build file names no path, s3 bucket or insecure registry (localhost is http)'
  }
  if (!allowed.includes(reference.host)) {
    return `registry ${reference.host} is not one of the registries this server reads (cache.registries: ${
      allowed.join(', ') || 'none'
    })`
  }
  return null
}

function findHostProblems(files: { [path: string]: string }, allowed: string[]): string[] {
  const problems: string[] = []
  for (const [path, content] of Object.entries(files)) {
    let document: any
    try {
      document = parse(content)
    } catch {
      continue // reported when the bundle is parsed
    }
    if (!document || typeof document !== 'object') {
      continue
    }
    if (document.environments && Object.keys(document.environments).length > 0) {
      problems.push(
        `${path}: environments pick a docker host or a Kubernetes cluster, which are the server's to choose, remove them`
      )
    }
    for (const [name, cache] of Object.entries<any>(document.caches ?? {})) {
      const backend = cache?.backend
      if (backend?.type === 'local' && backend.path === undefined) {
        continue
      }
      // a registry is read over https from a host the operator allows; the server writes it only
      // as a trusted run (cache.push), so the build file names no credential
      if (backend?.type === 'registry' && typeof backend.repository === 'string' && !backend.insecure) {
        const problem = checkRegistry(backend.repository, allowed)
        if (problem) {
          problems.push(`${path}: caches.${name}: ${problem}`)
        }
        continue
      }
      problems.push(
        `${path}: caches.${name}: a server keeps its own cache, a build file names no path, s3 bucket or insecure registry`
      )
    }
    for (const [name, service] of Object.entries<any>(document.services ?? {})) {
      if (
        service &&
        typeof service === 'object' &&
        service.publish !== false &&
        ('selector' in service || 'kubeconfig' in service || 'context' in service)
      ) {
        problems.push(`${path}: services.${name}: Kubernetes services are not supported on a server`)
      }
    }
  }
  return problems
}

// The files of the bundle a server publishes, see getPublishedFiles
function publishedBundleFiles(bundle: Bundle, directory: string, entry: ParseScope): { [path: string]: string } {
  const files: { [path: string]: string } = {}
  for (const scope of getPublishedFiles(entry)) {
    const path = relative(directory, scope.fileName).split(sep).join('/')
    if (!scope.remote && path in bundle.files) {
      files[path] = bundle.files[path]
    }
  }
  return files
}

// What a build file may read while it is inspected: its own files. The rest of
// the server is not its business (a missing file is "not there", not an error).
function confined(files: FileContext, root: string): FileContext {
  const check = (path: string) => {
    if (!isWithin(root, resolve(root, path))) {
      throw new DefinitionError(`${path} is outside of the bundle`)
    }
  }
  const guarded = (fn: (path: string) => any) => (path: string) => {
    check(path)
    return fn.call(files, path)
  }
  return {
    ...files,
    read: guarded(files.read),
    readStream: guarded(files.readStream),
    listFiles: guarded(files.listFiles),
    stats: guarded(files.stats),
    exists: async (path: string) => isWithin(root, resolve(root, path)) && files.exists(path),
    watch: files.watch,
  }
}

// A path of a task, written relative to the root of the bundle with forward
// slashes. A leading `!` (an exclusion) is kept. Nothing is returned for a path
// outside of the bundle.
function insideBundle(root: string, cwd: string, path: string): string[] {
  const negated = path.startsWith('!')
  const absolute = resolve(cwd, negated ? path.slice(1) : path)
  const inside = relative(root, absolute)
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return []
  }
  const portable = inside.split(sep).join(posix.sep)
  // a pattern keeps its glob characters, `resolve` only normalizes separators
  return [`${negated ? '!' : ''}${portable === '' ? '.' : portable}`]
}

type Item = {
  name: string
  data: WorkTask | WorkService
  deps: { name: string }[]
  needs: { name: string; service: { name: string } }[]
}

function itemsOf(workTree: WorkTree): Item[] {
  return [...Object.values(workTree.tasks), ...Object.values(workTree.services)]
}

function secretsOf(item: Item): WorkSecret[] {
  return 'secrets' in item.data ? item.data.secrets : []
}

function describeSecret(secret: WorkSecret): { from: string; account: string | null; target: string } {
  const target = secret.target.type === 'env' ? secret.target.name : secret.target.path
  const source = secret.source
  if (source.type === 'provider') {
    return { from: `${source.provider}:${source.ref}`, account: source.account, target }
  }
  if (source.type === 'unavailable') {
    return { from: source.from, account: null, target }
  }
  return { from: source.type === 'env' ? `env:${source.name}` : `file:${source.path}`, account: null, target }
}

// What a server refuses to publish. A secret that reads a file or a variable of the
// server has no account, so nothing would stand between the build file and the
// operator's own credentials.
function findPolicyProblems(items: Item[], policy: PlanPolicy, root: string): string[] {
  // the problems of each item, said once for the items of a directory that share one, such
  // as the tasks of an included file that all mount the docker socket
  const grouped = new Map<string, { names: string[]; problem: string }>()
  for (const item of items) {
    const prefix = `${item.name}: `
    for (const problem of findItemPolicyProblems(item, policy, root)) {
      const said = problem.startsWith(prefix) ? problem.slice(prefix.length) : problem
      const key = `${item.data.cwd}\0${said}`
      const group = grouped.get(key)
      if (group) {
        group.names.push(item.name)
      } else {
        grouped.set(key, { names: [item.name], problem: said })
      }
    }
  }
  return [...grouped.values()].map(({ names: [name, ...others], problem }) =>
    others.length > 0 ? `${name} (also ${others.join(', ')}): ${problem}` : `${name}: ${problem}`
  )
}

function findItemPolicyProblems(item: Item, policy: PlanPolicy, root: string): string[] {
  const problems: string[] = []
  const runtime = item.data.type === 'local-task' ? 'local' : 'docker'
  // an aggregate runs nothing, on no runtime
  if (policy.runtimes && !isAggregateTask(item.data) && !policy.runtimes.includes(runtime)) {
    problems.push(
      `${item.name}: runs on the ${runtime} runtime, which this server does not allow (runtimes: ${policy.runtimes.join(
        ', '
      )})`
    )
  }
  const data = item.data
  // a capability holds in the sandboxed runtime the operator named for it, so only those
  // the operator allows are added
  const refused = policy.capabilities
    ? ('capAdd' in data ? data.capAdd : []).filter((capability) => !policy.capabilities?.includes(capability))
    : []
  if (refused.length > 0) {
    const from = policy.capabilitiesFrom ?? 'backend.capabilities.allow'
    problems.push(
      `${item.name}: adds the ${refused.length > 1 ? 'capabilities' : 'capability'} ${refused.join(', ')}, ` +
        (policy.capabilities && policy.capabilities.length > 0
          ? `which this server does not allow (${from}: ${policy.capabilities.join(', ')})`
          : `and this server allows none (${from})`)
    )
  }
  // BuildKit adds SYS_ADMIN and reads the files of the run; on a server's docker host a task
  // that adds capabilities may bind none of them (refuseUncheckableBinds), so a server builds
  // images only on a cluster for now
  if (policy.backend === 'host' && isWorkTask(data) && 'build' in data && data.build) {
    problems.push(
      `${item.name}: builds an image, which a server builds only with a kubernetes backend for now (backend.type: host)`
    )
  }
  // what a task reads and writes is the bundle's: `src: ../..` would have the server
  // copy its own files (its credentials, other callers' caches) into the task
  for (const source of 'src' in data ? data.src : []) {
    if (!source.inherited && insideBundle(root, data.cwd, source.absolutePath).length === 0) {
      problems.push(`${item.name}: src ${source.source} is outside of the bundle`)
    }
  }
  for (const generate of isWorkTask(data) ? data.generates : []) {
    if (!generate.inherited && insideBundle(root, data.cwd, generate.path).length === 0) {
      problems.push(`${item.name}: generates ${generate.path}, which is outside of the bundle`)
    }
  }
  // what holds a credential gets at most `runs.secretNetwork`, so a tool it runs can't
  // send the credential anywhere else
  const reads = getCredentialReads({
    secrets: secretsOf(item).map(describeSecret),
    serverEnvs: 'envs' in data ? data.envs.processNames ?? [] : [],
  })
  const ceilings: { ceiling: WorkNetwork; setting: string; reason: string }[] = []
  if (policy.network && isLimitedNetwork(policy.network)) {
    ceilings.push({ ceiling: policy.network, setting: 'runs.network', reason: '' })
  }
  if (reads.length > 0 && policy.secretNetwork && isLimitedNetwork(policy.secretNetwork)) {
    ceilings.push({
      ceiling: policy.secretNetwork,
      setting: 'runs.secretNetwork',
      reason: ` to what reads ${reads.join(', ')}`,
    })
  }
  // an aggregate reaches nothing: it runs no command
  for (const { ceiling, setting, reason } of isAggregateTask(data) ? [] : ceilings) {
    // on a cluster a local task is a pod of a pool's tool image, limited like any other
    if (data.type === 'local-task' && policy.backend !== 'kubernetes') {
      problems.push(
        `${item.name}: is a local task, which can't be limited to the network this server allows${reason} ` +
          `(${setting}: ${formatNetwork(ceiling)})`
      )
    } else if ('network' in data && exceedsNetwork(data.network, ceiling)) {
      problems.push(
        `${item.name}: asks for network ${formatNetwork(data.network)}, more than this server allows${reason} ` +
          `(${setting}: ${formatNetwork(ceiling)})`
      )
    }
  }
  if (isContainerWorkTask(data) || isContainerWorkService(data)) {
    for (const mount of data.mounts) {
      // a path of the server is not the build file's to mount: the docker socket, /etc, a home directory
      if (insideBundle(root, data.cwd, mount.localPath).length === 0) {
        problems.push(`${item.name}: mounts ${describeMountSource(mount)}, which is outside of the bundle`)
      }
    }
  }
  for (const volume of isContainerWorkService(data) ? data.volumes : []) {
    // docker takes anything else for a path of the host, such as the docker socket
    if (!isVolumeName(volume.name)) {
      problems.push(`${item.name}: volume ${volume.name} is not a volume name, a path of the server can't be mounted`)
    }
  }
  if (policy.readableEnvs) {
    const allowed = policy.readableEnvs
    const refusedEnvs = ('envs' in data ? data.envs.processNames ?? [] : []).filter(
      (name) => !PLAIN_SERVER_ENVS.includes(name.toUpperCase()) && !allowed.includes(name)
    )
    if (refusedEnvs.length > 0) {
      problems.push(
        `${item.name}: reads ${refusedEnvs
          .map((name) => `$${name}`)
          .join(', ')} of the server, which it does not list in ${policy.envsFrom ?? 'runs.env.allow'}`
      )
    }
  }
  for (const secret of secretsOf(item)) {
    const source = secret.source
    if (policy.backend === 'kubernetes' && source.type === 'provider') {
      // the server reads no secret of a provider on a cluster: the Job of a task does
      if (!isWorkTask(item.data)) {
        problems.push(
          `${item.name}: the secret ${describeSecret(secret).target} is read from ${source.provider}, which ` +
            'this server does for tasks only, a service on its cluster gets no provider secret yet'
        )
      } else if (secret.cache) {
        problems.push(
          `${item.name}: the secret ${describeSecret(secret).target} has cache: true, its digest would need ` +
            'the value before the Job of the task reads it, which this server does not support yet'
        )
      } else if (isLimitedNetwork(item.data.network) && !policy.proxiedProviders?.includes(source.provider)) {
        // the init containers that read it share the pod's NetworkPolicy, and reach the
        // provider only through the egress proxy
        problems.push(
          `${item.name}: the secret ${describeSecret(secret).target} is read from ${source.provider} in the ` +
            `Job of the task, which network ${formatNetwork(item.data.network)} would cut off from it: ` +
            `this server names no endpoints of ${source.provider} in backend.providers.${source.provider}.allow ` +
            'for the egress proxy to let through, so the task keeps an open network'
        )
      }
    }
    if (source.type === 'provider' && policy.accountEntries) {
      // a publisher may not use the account: the refusal names the entry and the account, not its list
      const own = accountListOf(policy.accountEntries, source.account)
      const refusal = entryRefusal({ account: own, caller: null }, source.account, `${source.provider}:${source.ref}`)
      if (refusal) {
        problems.push(`${item.name}: the secret ${describeSecret(secret).target}: ${refusal}`)
      }
    }
    if (source.type === 'provider' && policy.reserved?.includes(source.account)) {
      problems.push(
        `${item.name}: the secret ${describeSecret(secret).target} is read as ${
          source.account
        }, which the server uses to read repositories`
      )
    } else if (source.type === 'file') {
      problems.push(`${item.name}: a secret can not read a file of the server (file:), use a secret provider`)
    } else if (source.type === 'env' && !policy.envs.includes(source.name)) {
      problems.push(
        `${item.name}: the secret ${describeSecret(secret).target} reads env:${
          source.name
        }, which the server does not list in ${policy.envsFrom ?? 'runs.env.allow'}`
      )
    }
  }
  return problems
}

// A mount of the home directory says so: `$PWD` in a mount is the home directory, not the
// project, which reads like a path of the checkout
function describeMountSource(mount: WorkMount): string {
  const home = getHomeReference(mount.mount.split(':')[0])
  return home ? `${mount.localPath} (${home} is the home directory)` : mount.localPath
}

// where the build file of an item is: in the bundle, or in the repository of a git include
function declaredIn(root: string, scope: ParseScope): string {
  if (scope.remote) {
    return `${scope.remote.git} ${relative(scope.remote.root, scope.fileName).split(sep).join('/')}`
  }
  return relative(root, scope.fileName).split(sep).join('/')
}

function toPlan(root: string, item: Item): TaskPlan {
  const data = item.data
  const secrets = secretsOf(item).map(describeSecret)
  const accounts = [...new Set(secrets.flatMap((secret) => (secret.account ? [secret.account] : [])))].sort()
  const mounts =
    isContainerWorkTask(data) || isContainerWorkService(data)
      ? data.mounts.map((mount) => {
          const inside = insideBundle(root, data.cwd, mount.localPath)
          const readOnly = mount.readOnly ? ':ro' : ''
          // a mount that names only its source (`- .`) lands at the same path in the container,
          // which is in the directory the server read the bundle in, one of its own each time:
          // such a mount is named as the build file names it
          if (inside.length > 0 && mount.containerPath === resolve(data.cwd, mount.localPath)) {
            return `${inside[0]}${readOnly}`
          }
          return `${inside.length > 0 ? inside[0] : mount.localPath}:${mount.containerPath}${readOnly}`
        })
      : []
  const ports = 'ports' in data ? data.ports.map((port) => `${port.hostPort ?? ''}:${port.containerPort}`) : []
  const flags: TaskPlan['flags'] = []
  if (data.type === 'local-task' && !isAggregateTask(data)) {
    flags.push('local-task')
  }
  if ('ports' in data && data.ports.some((port) => port.hostPort !== null)) {
    flags.push('host-port')
  }
  if (data.scope.remote) {
    flags.push('remote-include')
  }
  const capAdd = isContainerWorkTask(data) ? data.capAdd : []
  if (capAdd.length > 0) {
    flags.push('capabilities')
  }
  const isTask = data.type === 'local-task' || data.type === 'container-task'
  return {
    kind: isTask ? 'task' : 'service',
    file: declaredIn(root, data.scope),
    ...(data.description ? { description: data.description } : {}),
    runtime: isAggregateTask(data) ? 'none' : data.type === 'local-task' ? 'local' : 'docker',
    ...(isContainerWorkTask(data) || isContainerWorkService(data) ? { image: data.image } : {}),
    cmds: 'cmds' in data ? data.cmds.map((cmd) => cmd.cmd) : 'cmd' in data && data.cmd ? [data.cmd.cmd] : [],
    command: getArgumentsTarget(data)?.cmd ?? null,
    network: toNetworkSchema('network' in data ? data.network : { type: 'open' }),
    ...('args' in data && data.args !== null ? { args: data.args } : {}),
    deps: item.deps.map((dep) => dep.name).sort(),
    // by their names in the plan, not the names the task reaches them at (`postgres` of an include)
    needs: item.needs.map((need) => need.service.name).sort(),
    ...(isContainerWorkService(data) && data.init ? { init: data.init.task.name } : {}),
    accounts,
    secrets,
    serverEnvs: 'envs' in data ? data.envs.processNames ?? [] : [],
    mounts,
    ports,
    // where in the bundle, as the build file names them: the directory the server read it in is
    // its own
    generates:
      'generates' in data
        ? data.generates.map((generate) => insideBundle(root, data.cwd, generate.path)[0] ?? generate.path)
        : [],
    ...(capAdd.length > 0 ? { capAdd: [...capAdd] } : {}),
    flags,
  }
}

// A file that does not match the schema says where, not only that it does not.
function describeFailure(e: unknown): string {
  if (e instanceof ParseError) {
    const issue = e.zod.issues[0]
    return `${e.buildFilePath}: ${issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''}${issue.message}`
  }
  return getErrorMessage(e)
}

// Writes the bundle into a directory of its own and reads it the way a run
// would, so a build file that doesn't parse is refused when it is published, not
// when somebody wants to run it. The same function answers what a run will do,
// with the scope of the run: which tasks, services and accounts it involves.
export async function planBundle(
  bundle: Bundle,
  environment: Environment,
  options: PlanOptions = {}
): Promise<InspectedBundle> {
  const directory = await mkdtemp(join(tmpdir(), 'hammerkit-definition-'))
  try {
    for (const [path, content] of Object.entries(bundle.files)) {
      await mkdir(dirname(join(directory, path)), { recursive: true })
      await writeFile(join(directory, path), content)
    }
    const inspected: Environment = {
      ...environment,
      cwd: directory,
      file: confined(getFileContext(directory), directory),
    }
    try {
      const { ctx, scope } = await createParseContext(join(directory, bundle.entry), inspected, {
        // a hash alone can only name what is inside the bundle, see checkGitSource
        checkGitSource: (source, from, block, name) =>
          checkGitSource(
            // a file of a git include is named by its repository
            from.remote
              ? `${from.remote.git} ${relative(from.remote.root, from.fileName).split(sep).join('/')}`
              : relative(directory, from.fileName),
            `${block}.${name}`,
            source,
            options.noRemote
          ),
      })
      if (options.policy) {
        const problems = findHostProblems(
          publishedBundleFiles(bundle, directory, scope),
          options.policy.cacheRegistries ?? []
        )
        if (problems.length > 0) {
          throw new DefinitionError(problems.join('\n'))
        }
      }
      const context = await parseReferences(ctx, scope, inspected)
      const workTree = getWorkContext(context, options.scope ?? { environmentName: null }, inspected)
      // the server's providers and accounts are the ones that count: a task it could never read
      // a secret of is refused when it is published, and a run when it is planned (only the
      // tasks and services of the run count then)
      requireReadableSecrets(workTree)
      const items = itemsOf(workTree)
      if (options.policy) {
        const policyProblems = findPolicyProblems(items, options.policy, directory)
        if (policyProblems.length > 0) {
          throw new DefinitionError(policyProblems.join('\n'))
        }
      }
      const inputs: Record<string, DefinitionInputs> = {}
      for (const item of Object.values(workTree.tasks)) {
        inputs[item.name] = {
          // the sources a task inherits from its dependencies belong to those
          src: item.data.src
            .filter((source) => source.inherited === null)
            .flatMap((source) => insideBundle(directory, item.data.cwd, source.source)),
          mounts: isContainerWorkTask(item.data)
            ? item.data.mounts.flatMap((mount) => insideBundle(directory, item.data.cwd, mount.localPath))
            : [],
          deps: item.deps.map((dep) => dep.name).sort(),
          needs: item.needs.map((need) => need.service.name).sort(),
        }
      }
      const plan: Record<string, TaskPlan> = {}
      for (const item of items) {
        plan[item.name] = toPlan(directory, item)
      }
      const sorted = <T>(record: Record<string, T>) =>
        Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)))
      return {
        tasks: Object.keys(context.tasks).sort(),
        services: Object.keys(context.services).sort(),
        inputs: sorted(inputs),
        plan: sorted(plan),
        accounts: [...new Set(Object.values(plan).flatMap((entry) => entry.accounts))].sort(),
      }
    } catch (e) {
      throw new DefinitionError(describeFailure(e).split(directory).join('.'))
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// Reads a bundle the way a run would; see planBundle.
export const inspectBundle = (bundle: Bundle, environment: Environment): Promise<InspectedBundle> =>
  planBundle(bundle, environment)
