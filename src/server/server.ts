import { rm } from 'fs/promises'
import { createServer as createHttpServer, IncomingMessage, Server, ServerResponse } from 'http'
import { createServer as createHttpsServer } from 'https'
import { createSecureContext, SecureContext } from 'tls'
import { Duplex } from 'stream'
import { AddressInfo } from 'net'
import { Environment, HostedPolicy } from '../executer/environment'
import { getVersion } from '../version'
import {
  accountSecretsOf,
  detectPlatform,
  getSandboxRuntimes,
  getSecretCatalog,
  getServerAccounts,
  listProviderProblem,
  ServerConfig,
} from './server-config'
import { DiscoveryDocument, DISCOVERY_PATH, SERVER_PROTOCOL } from './discovery'
import { displayName, Principal, quote, TokenError, TokenVerifier, TokenVerifierOptions } from './oauth'
import {
  commitOnBranches,
  decideRun,
  endpointLevel,
  getGrant,
  mayRun,
  sandboxPushBranches,
  SubmittedSource,
  approverCovers,
} from './policy'
import { cachePushOf, cacheRegistriesOf } from './cache-push'
import { runPriorityClass } from './priority-class'
import { matchesAnyRepo } from './repo'
import { FileRunStore } from './run-store'
import {
  isFinal,
  RUN_ID_PATTERN,
  RunError,
  ShuttingDownError,
  RunExecutor,
  Run,
  RunRegistry,
  RunSource,
  ServiceRunSpec,
  StoredEvent,
} from './runs'
import { RefError } from './git-checkout'
import { RepoAccess, RepoAccessOptions } from './repo-access'
import { HostExecutor } from './executor'
import { cachedCapacity, CapacityReader, HostCapacity } from './capacity'
import { createDockerClient } from '../executer/execute-docker'
import { getOldestCounted, getTaskStats } from './timings'
import { parseTaskOrder, sortTasks, TASK_FIELDS, taskSource } from './task-order'
import { KubernetesExecutor } from './kubernetes-backend'
import { PlanContext, PlannedRun, planRun, refuseArguments } from './run-plan'
import { runPlanningEnvironment } from './run-source-environment'
import { parseWorkNetwork } from '../planner/work-network'
import { runEnvironment } from './run-environment'
import { handleAccounts } from './accounts-api'
import { EntriesByAccount, entriesText } from '../secrets/entries'
import { listedEntitlementsProblem } from './server-config'
import { ownerGrant, ownerRefusalOf, refusedByOwner } from './owner-lists'
import { RunRequest, runRequestSchema } from './run-request'
import { getRetryRequest } from './run-retry'
import { HttpError, readJson, RETRY_HEADER, send } from './http'
import { DefinitionStore } from './definitions'
import { handleDefinitions } from './definitions-api'
import { handleApprovals } from './approvals-api'
import { handleProposals } from './proposals-api'
import { ProposalRegistry } from './proposals'
import { FileProposalStore } from './proposal-store'
import { SourceStore } from './sources'
import { handleSources } from './sources-api'
import { SandboxFollow } from './sandbox-follow'
import { SandboxSync } from './sandbox-sync'
import { Sandbox, SandboxError, SandboxRegistry } from './sandboxes'
import { HostSandboxStorage } from './sandbox-storage'
import { KubernetesSandboxStorage } from './kubernetes-sandbox-storage'
import { DockerSandboxContainers } from './sandbox-docker'
import { handleSandboxes } from './sandboxes-api'
import { PlanPolicy, withSymbolicValues } from './plan'
import { EndpointGateway } from './endpoints'
import {
  getEndpointHosts,
  getServiceRunName,
  mayOpenEndpoints,
  mayPublishEndpoints,
  refuseEndpoints,
  refusePublicPaths,
  refusePublicSecrets,
  toRunEndpoints,
} from './service-runs'
import { formatDuration, parseDuration, parseSize } from '../utils/units'
import { parseLogQuery, readLogs } from './run-logs'
import { getHammerkitDirectory } from '../optimizer/get-cache-directory'
import { join } from 'path'
import { CheckStore, getCheckRecords } from './checks'
import { handleChecks } from './checks-api'
import { ArtifactStore } from './run-artifacts'
import { handleArtifacts } from './artifacts-api'
import { accountsOf, findReadableRun } from './run-access'
import {
  owns,
  FilterRefused,
  filterRuns,
  getOverview,
  getViewer,
  ListedRun,
  mayRead,
  parseRunFilter,
  QueuePlace,
  queuePlace,
  RUN_FIELDS,
  RunFilter,
  runActions,
  runValues,
  toListedRun,
  Viewer,
  visibleCapacity,
  withoutField,
} from './overview'
import {
  answerPage,
  countValues,
  hasText,
  ListParamError,
  pageByKey,
  pageByPosition,
  parsePage,
  parseValues,
  readText,
} from './paging'

export { DISCOVERY_PATH, SERVER_PROTOCOL } from './discovery'
export type { DiscoveredIssuer, DiscoveryDocument } from './discovery'

export function getDiscoveryDocument(config: ServerConfig): DiscoveryDocument {
  return {
    name: 'hammerkit',
    version: getVersion(),
    protocol: SERVER_PROTOCOL,
    issuers: config.issuers.map((i) => ({
      issuer: i.issuer,
      audience: i.audience,
      ...(i.clientId ? { clientId: i.clientId } : {}),
      scope: i.scope,
    })),
    backend:
      config.backend.type === 'kubernetes'
        ? {
            type: 'kubernetes',
            platform: config.backend.pools[0].platform,
            pools: config.backend.pools.map((pool) => ({ name: pool.name, platform: pool.platform })),
          }
        : { type: 'host', platform: config.backend.platform ?? detectPlatform() },
  }
}

export interface ReloadResult {
  // the keys of the new config that differ and need a restart to take effect
  restart: string[]
}

export interface RunningServer {
  url: string
  close(): Promise<void>
  /**
   * Takes over the entitlements of a new config, for the next request. Nothing else is
   * reloaded: the accounts, issuers, providers and sources are in use by runs, and a
   * changed one is reported in `restart`. Throws, and keeps the entitlements, when
   * the new ones name an account or an issuer this server does not have.
   */
  reload(next: ServerConfig): ReloadResult
}

export interface ServerOptions extends TokenVerifierOptions {
  // one line per decision about a caller, for the operator
  log?: (line: string) => void
  // carries out the runs; without one, runs are accepted and fail with a reason
  executor?: RunExecutor
  // the command that starts the process of a run; `hammerkit server-run` of this build by default
  worker?: string[]
  // how repositories are located and resolved, for tests
  repos?: RepoAccessOptions
  // what the machines have and the runs use; read from the backend by default
  capacity?: CapacityReader
  // where the built app of the dashboard is; dist/dashboard by default
  dashboardAssets?: string
}

const HEARTBEAT_MS = 15_000

// the longest `?wait=` of a run: below the 60 seconds after which a proxy in front of the
// server (nginx by default) closes a connection that says nothing
const MAX_WAIT_MS = 50_000

// how often checks older than `runs.checksKeep` are removed
const CHECK_SWEEP_MS = 6 * 60 * 60 * 1000
// how often the outputs of runs that are over their time are removed
const ARTIFACT_SWEEP_MS = 60 * 60 * 1000

// how long a run or a proposed version waits for its approval, unset: until somebody decides
const approvalTimeoutOf = (config: ServerConfig): number | undefined =>
  config.approvals.timeout === undefined ? undefined : parseDuration(config.approvals.timeout)

// Server-sent events: `id` is the sequence number, so a client that lost the
// connection continues with Last-Event-ID (or ?after=) and misses nothing.
function streamEvents(
  registry: RunRegistry,
  config: ServerConfig,
  principal: Principal,
  id: string,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): void {
  const after = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0)
  const write = (event: StoredEvent) =>
    res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  const watch = registry.watch(
    principal,
    id,
    Number.isFinite(after) && after > 0 ? after : 0,
    (event) => {
      write(event)
      if (event.type === 'state' && isFinal(event.state)) {
        end()
      }
    },
    accountsOf(config, principal)
  )
  if (!watch) {
    send(res, 404, { error: 'not found' })
    return
  }
  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS)
  const end = () => {
    clearInterval(heartbeat)
    watch.stop()
    res.end()
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
  watch.events.forEach(write)
  if (watch.finished) {
    end()
    return
  }
  res.on('close', () => {
    clearInterval(heartbeat)
    watch.stop()
  })
}

// What a run on a sandbox is checked against: the sandboxes, and the runtimes they allow.
interface SandboxContext {
  registry: SandboxRegistry
  policy: PlanPolicy
}

async function handleRuns(
  config: ServerConfig,
  registry: RunRegistry,
  definitions: DefinitionStore,
  sources: SourceStore,
  sandboxes: SandboxContext,
  planning: PlanContext,
  repos: RepoAccess,
  endpointUrl: (host: string) => string,
  log: (line: string) => void,
  principal: Principal,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  const match = /^\/v1\/runs(?:\/([^/]+)(?:\/(cancel|events|logs|extend|wake|retry))?)?$/.exec(url.pathname)
  if (!match) {
    return false
  }
  const [, id, action] = match
  const method = req.method
  if (!id) {
    if (method === 'GET') {
      // the results of each task are read one run at a time
      const viewer = getViewer(config, principal)
      let filter, page, values
      try {
        filter = parseRunFilter(url.searchParams, viewer.grant)
        values = parseValues(url.searchParams, RUN_FIELDS)
        page = values ? undefined : parsePage(url.searchParams)
      } catch (e) {
        send(res, e instanceof FilterRefused ? 403 : 400, { error: e instanceof Error ? e.message : String(e) })
        return true
      }
      const runs = filter.scope === 'mine' ? registry.list(principal) : registry.all()
      const list = (run: Run) => listRun(registry, definitions, viewer, run)
      try {
        if (values) {
          // a value of the field is counted over the runs the other filters let through
          const { of, order } = runValues(values.field)
          const counted = countValues(filterRuns(runs, viewer, withoutField(filter, values.field)), of, values, order)
          send(res, 200, answerPage('values', counted))
        } else if (page) {
          // newest first, as the registry keeps them
          const found = filterRuns(runs, viewer, filter)
          const oldest = found[found.length - 1]?.createdAt
          const answered = pageByKey(found, page, runKey)
          send(res, 200, {
            ...answerPage('runs', { ...answered, items: answered.items.map(list) }),
            ...(oldest ? { oldest } : {}),
          })
        } else {
          send(res, 200, { runs: filterRuns(runs, viewer, filter).map(list) })
        }
      } catch (e) {
        if (!(e instanceof ListParamError)) {
          throw e
        }
        send(res, 400, { error: e.message })
      }
    } else if (method === 'POST') {
      await submitRun(
        config,
        registry,
        definitions,
        sources,
        sandboxes,
        planning,
        repos,
        endpointUrl,
        log,
        principal,
        req,
        res
      )
    } else {
      send(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST' })
    }
    return true
  }
  if (!RUN_ID_PATTERN.test(id)) {
    send(res, 404, { error: 'not found' })
  } else if (action === 'cancel') {
    if (method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return true
    }
    const grant = getGrant(config.entitlements, principal)
    const run = registry.cancel(principal, id, accountsOf(config, principal), (up) => mayPublishEndpoints(grant, up))
    log(`cancel iss=${principal.iss} sub=${principal.sub} run=${id} found=${Boolean(run)}`)
    run ? send(res, 200, answerRun(config, principal, run)) : send(res, 404, { error: 'not found' })
  } else if (action === 'extend') {
    if (method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return true
    }
    await extendRun(config, registry, log, principal, id, req, res)
  } else if (action === 'retry') {
    if (method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return true
    }
    await retryRun(
      config,
      registry,
      definitions,
      sources,
      sandboxes,
      planning,
      repos,
      endpointUrl,
      log,
      principal,
      id,
      res
    )
  } else if (action === 'wake') {
    if (method !== 'POST') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return true
    }
    // as a request to one of its endpoints would, with the same check of its owner
    const grant = getGrant(config.entitlements, principal)
    const result = registry.wake(
      principal,
      id,
      (run) => mayOpenEndpoints(grant, run),
      (run) => refuseWake(config, repos, run)
    )
    log(`wake iss=${principal.iss} sub=${principal.sub} run=${id} result=${result.status}`)
    if (result.status === 'not-found') {
      send(res, 404, { error: 'not found' })
    } else if (result.status === 'not-asleep') {
      send(res, 409, { error: `the run is ${result.state}, only a service run that sleeps wakes` })
    } else if (result.status === 'refused') {
      send(res, 409, { error: result.reason })
    } else {
      send(res, 200, answerRun(config, principal, result.run))
    }
  } else if (method !== 'GET') {
    send(res, 405, { error: 'method not allowed' }, { allow: 'GET' })
  } else if (action === 'events') {
    streamEvents(registry, config, principal, id, req, res, url)
  } else if (action === 'logs') {
    let query
    try {
      query = parseLogQuery(url.searchParams)
    } catch (e) {
      send(res, 400, { error: e instanceof Error ? e.message : String(e) })
      return true
    }
    // who may read the run reads its log, an entitlement with `observe` every run's
    const logs = findReadableRun(config, registry, principal, id) ? registry.logsOf(id) : undefined
    // with the tasks, services and the server's own lines (`hammerkit`) the log has
    logs
      ? send(res, 200, {
          ...readLogs(logs.events, logs.index, query, logs.truncated, logs.lostAfter),
          names: logs.index.names(),
        })
      : send(res, 404, { error: 'not found' })
  } else {
    let wait = 0
    const waitParam = url.searchParams.get('wait')
    if (waitParam !== null) {
      try {
        wait = Math.min(parseDuration(waitParam), MAX_WAIT_MS)
      } catch {
        send(res, 400, { error: `wait is a duration up to ${formatDuration(MAX_WAIT_MS)}, for example 30s` })
        return true
      }
    }
    // a caller that hangs up stops waiting
    const gone = new AbortController()
    res.on('close', () => gone.abort())
    const viewer = getViewer(config, principal)
    // an entitlement with `observe` reads every run as it is, without waiting
    const run =
      (await registry.wait(principal, id, wait, accountsOf(config, principal), gone.signal)) ??
      (viewer.grant.observe ? registry.peek(id) : undefined)
    if (!gone.signal.aborted) {
      const may = run && runActions(viewer, run)
      run
        ? send(res, 200, {
            ...toRunResponse(run, queuePlace(registry, viewer, run), !owns(viewer, run), viewer.nameOf),
            ...(may ? { may } : {}),
          })
        : send(res, 404, { error: 'not found' })
    }
  }
  return true
}

async function extendRun(
  config: ServerConfig,
  registry: RunRegistry,
  log: (line: string) => void,
  principal: Principal,
  id: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const body = (await readJson(req)) as { ttl?: unknown }
  let ttl: number
  try {
    if (typeof body !== 'object' || body === null || typeof body.ttl !== 'string') {
      throw new Error()
    }
    ttl = parseDuration(body.ttl)
    if (!(ttl > 0)) {
      throw new Error()
    }
  } catch {
    send(res, 400, { error: 'ttl: expected a duration like 30m, 8h or 1d' })
    return
  }
  const grant = getGrant(config.entitlements, principal)
  const result = registry.extend(principal, id, ttl, (run) => mayOpenEndpoints(grant, run))
  log(`extend iss=${principal.iss} sub=${principal.sub} run=${id} result=${result.status}`)
  if (result.status === 'not-found') {
    send(res, 404, { error: 'not found' })
  } else if (result.status === 'not-up') {
    send(res, 409, { error: `the run is ${result.state}, only a service run that is up can be extended` })
  } else {
    send(res, 200, answerRun(config, principal, result.run))
  }
}

// What a stop, an extend or a wake answers: the run whole for who may read it (its owner, who
// decides about it, `observe`), else what the list shows of it. Who may only open or publish
// endpoints of its repository is told how it stands, not its arguments, plan or log.
function answerRun(config: ServerConfig, principal: Principal, run: Run): RunAnswer {
  const viewer = getViewer(config, principal)
  return mayRead(viewer, run)
    ? toRunResponse(run, undefined, !owns(viewer, run), viewer.nameOf)
    : toListedRun(viewer, run)
}

type RunAnswer = ReturnType<typeof toRunResponse> | ListedRun

// Why the owner of a service run that sleeps may no longer run it, with the entitlements of
// the moment: a wake is started by who opens an endpoint, but runs as the owner, as a new
// run of theirs would.
export function refuseWake(config: ServerConfig, repos: Pick<RepoAccess, 'readable'>, run: Run): string | undefined {
  if (run.source.type !== 'ref') {
    return 'a run from a sandbox does not wake'
  }
  const grant = ownerGrant(config, run)
  const decision = decideRun({
    grant,
    accounts: run.accounts,
    catalog: config.accounts,
    source: { type: 'ref', repo: run.source.repo, ref: run.source.ref },
    // an account it may only request is refused, the wake has nobody to approve it
    approvable: () => true,
    readable: (repo) => repos.readable(repo),
    // a run with a commit was checked at submit and stays pinned to it: no second check here
    commitPinned: run.source.commit !== undefined,
  })
  if (decision.type === 'refuse') {
    return `its owner ${run.owner.sub} may no longer run it: ${decision.error.replace(/^you /, 'they ')}`
  }
  if (decision.type === 'approval') {
    return `its owner ${run.owner.sub} may only request ${decision.accounts.join(', ')} now, start it again`
  }
  // the entries it reads, checked against the lists its owner has now (the same check as an approval's)
  const lists = refusedByOwner(config, run)
  if (lists) {
    return lists
  }
  if (run.up?.endpoints.length && endpointLevel(grant, run.source.repo) !== 'publish') {
    return `its owner ${run.owner.sub} may no longer publish endpoints of ${run.source.repo}`
  }
  return undefined
}

// Whether a service run that is not over runs what a new one would, but for its commit: then
// the new one moves it there (RunRegistry.move)
export function runsTheSame(
  run: Run,
  next: {
    definition: string
    accounts: string[]
    entries?: { [account: string]: string[] }
    request: Pick<RunRequest, 'options'>
    source: Extract<RunSource, { type: 'ref' }>
    up: Pick<ServiceRunSpec, 'services' | 'endpoints' | 'sleepTtl'>
  }
): boolean {
  const sorted = (values: string[]) => JSON.stringify([...values].sort())
  const options = (value: object | undefined) => JSON.stringify(value ?? {}, Object.keys(value ?? {}).sort())
  // the public paths are part of an endpoint: a run that opens other paths is not the same run
  const endpoints = (spec: Pick<ServiceRunSpec, 'endpoints'>) =>
    JSON.stringify(
      spec.endpoints.map((endpoint) => [
        endpoint.service,
        endpoint.port,
        endpoint.host,
        sorted(endpoint.publicPaths ?? []),
      ])
    )
  return (
    !!run.up &&
    run.source.type === 'ref' &&
    run.source.repo === next.source.repo &&
    run.definition === next.definition &&
    sorted(run.accounts) === sorted(next.accounts) &&
    entriesText(run.entries ?? {}) === entriesText(next.entries ?? {}) &&
    sorted(run.up.services) === sorted(next.up.services) &&
    endpoints(run.up) === endpoints(next.up) &&
    (run.up.sleepTtl ?? null) === (next.up.sleepTtl ?? null) &&
    options(run.options) === options(next.request.options)
  )
}

// A run whole, for its owner and who may read it; who is not its owner is told whose it is.
function toRunResponse(
  run: Run,
  queue?: QueuePlace,
  named = false,
  nameOf?: Viewer['nameOf']
): Omit<Run, 'owner'> & { owner?: { iss: string; sub: string; name?: string }; queue?: QueuePlace } {
  const { owner, ...visible } = run
  const name = owner.name ?? nameOf?.(owner)
  return {
    ...visible,
    ...(named ? { owner: { iss: owner.iss, sub: owner.sub, ...(name ? { name } : {}) } } : {}),
    results: run.results ?? {},
    ...(queue ? { queue } : {}),
  }
}

// where a page of runs ends: when the last run was created, and which it is
const runKey = (run: Run): [string, string] => [run.createdAt, run.id]

function listRun(registry: RunRegistry, definitions: DefinitionStore, viewer: Viewer, run: Run): ListedRun {
  return toListedRun(viewer, run, queuePlace(registry, viewer, run), entryOf(definitions))
}

// where in its repository the build file of a version is
const entryOf = (definitions: DefinitionStore) => (definition: string) => definitions.find(definition)?.entry

// a full commit hash, 40 or 64 hex digits: the ref of a run that names its commit
const FULL_COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

async function submitRun(
  config: ServerConfig,
  registry: RunRegistry,
  definitions: DefinitionStore,
  sources: SourceStore,
  sandboxes: SandboxContext,
  planning: PlanContext,
  repos: RepoAccess,
  endpointUrl: (host: string) => string,
  log: (line: string) => void,
  principal: Principal,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const parsed = runRequestSchema.safeParse(await readJson(req))
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    send(res, 400, { error: `${issue.path.join('.') || 'request'}: ${issue.message}` })
    return
  }
  await startRun(
    config,
    registry,
    definitions,
    sources,
    sandboxes,
    planning,
    repos,
    endpointUrl,
    log,
    principal,
    parsed.data,
    res
  )
}

// POST /v1/runs/<id>/retry: the run again, as a new run of the caller's. Who may read the run
// whole may retry it (what it runs again, its arguments too, is what they read), and it is
// decided as a run they started themselves would be: their entitlements, their accounts and
// an approval where they need one, never the owner's (run-retry.ts).
async function retryRun(
  config: ServerConfig,
  registry: RunRegistry,
  definitions: DefinitionStore,
  sources: SourceStore,
  sandboxes: SandboxContext,
  planning: PlanContext,
  repos: RepoAccess,
  endpointUrl: (host: string) => string,
  log: (line: string) => void,
  principal: Principal,
  id: string,
  res: ServerResponse
): Promise<void> {
  const viewer = getViewer(config, principal)
  const run = findReadableRun(config, registry, principal, id)
  if (!run) {
    send(res, 404, { error: 'not found' })
    return
  }
  const retry = getRetryRequest(run, owns(viewer, run))
  log(`retry run ${id} iss=${principal.iss} sub=${principal.sub}${'error' in retry ? ` refused: ${retry.error}` : ''}`)
  if ('error' in retry) {
    send(res, 409, { error: retry.error })
    return
  }
  // what the run had stays up as long, at most as long as the server allows now
  const { request } = retry
  if (request.ttl && parseDuration(request.ttl) > parseDuration(config.runs.up.maxTtl)) {
    request.ttl = config.runs.up.maxTtl
  }
  // a new service run replaces one of the caller's of the same name, with its volumes: a click
  // on a run that ended must not take down the one they have now
  const name = request.name
  const live = name
    ? registry.list(principal).find((other) => other.up?.name === name && !isFinal(other.state))
    : undefined
  if (live) {
    log(`retry run ${id} iss=${principal.iss} sub=${principal.sub} refused: ${name} is ${live.state} as ${live.id}`)
    send(res, 409, {
      error: `your service run ${name} is ${live.state} as ${live.id}, a retry would replace it: stop it first`,
    })
    return
  }
  await startRun(
    config,
    registry,
    definitions,
    sources,
    sandboxes,
    planning,
    repos,
    endpointUrl,
    log,
    principal,
    request,
    res,
    run
  )
}

// A run, from what `POST /v1/runs` takes or from a run it retries (`retryOf`).
async function startRun(
  config: ServerConfig,
  registry: RunRegistry,
  definitions: DefinitionStore,
  sources: SourceStore,
  sandboxes: SandboxContext,
  planning: PlanContext,
  repos: RepoAccess,
  endpointUrl: (host: string) => string,
  log: (line: string) => void,
  principal: Principal,
  request: RunRequest,
  res: ServerResponse,
  retryOf?: Run
): Promise<void> {
  const grant = getGrant(config.entitlements, principal)
  // what the caller may not do is said plainly: they already know who they are
  if (!mayRun(grant)) {
    log(`refuse run iss=${principal.iss} sub=${principal.sub}: no entitlement`)
    send(res, 403, { error: 'you are not entitled to run anything on this server' })
    return
  }
  const version = definitions.find(request.definition)
  if (!version) {
    send(res, 400, { error: `there is no published build file ${request.definition}` })
    return
  }
  if (version.yanked) {
    send(res, 409, {
      error: `${version.hash} was yanked${version.yanked.reason ? `: ${version.yanked.reason}` : ''}`,
    })
    return
  }
  const known = [...version.tasks, ...version.services]
  const unknown = request.tasks.filter((task) => !known.includes(task))
  if (unknown.length > 0) {
    send(res, 400, { error: `${version.hash} has no task ${unknown.map(quote).join(', ')}` })
    return
  }
  const notServices = request.services.filter((service) => !version.services.includes(service))
  if (notServices.length > 0) {
    send(res, 400, { error: `${version.hash} has no service ${notServices.map(quote).join(', ')}` })
    return
  }
  if (request.endpoints.length > 0 && !config.endpoints) {
    send(res, 400, { error: 'this server publishes no endpoints (endpoints is not configured)' })
    return
  }
  const ttl = request.services.length > 0 ? parseDuration(request.ttl ?? config.runs.up.ttl) : 0
  if (ttl > parseDuration(config.runs.up.maxTtl)) {
    send(res, 400, { error: `ttl: at most ${config.runs.up.maxTtl} on this server (runs.up.maxTtl)` })
    return
  }
  // the files of a sandbox change under a run that sleeps, it would wake to others
  if (request.sleepTtl !== undefined && request.source.type === 'sandbox') {
    send(res, 400, { error: 'sleepTtl: a service run from a sandbox does not sleep, start it from a branch' })
    return
  }
  // only a Kubernetes backend syncs the changed files of a sandbox into the services; a host
  // runs them on the sandbox's own files, so a restart would do nothing there
  if (request.restart?.length && config.backend.type !== 'kubernetes') {
    send(res, 400, {
      error: `restart: this server (backend ${config.backend.type}) has no file sync, a host's services run on the sandbox's files`,
    })
    return
  }
  const sleepTtlText = request.source.type === 'ref' ? request.sleepTtl ?? config.runs.up.sleepTtl : undefined
  const sleepTtl = request.services.length > 0 && sleepTtlText ? parseDuration(sleepTtlText) : undefined
  const argued = (request.options.args ?? []).length > 0 ? request.tasks[0] : undefined
  if (argued !== undefined && version.services.includes(argued)) {
    send(res, 400, { error: `${argued} is a service, arguments go to a task` })
    return
  }
  if (request.source.type === 'upload') {
    // a run starts from files the server has all of, never from a half-sent tree
    const tree = await sources.get(principal, request.source.snapshot)
    if (!tree) {
      send(res, 400, {
        error: `the files ${request.source.snapshot} are not known, announce them with POST /v1/sources`,
      })
      return
    }
    if (tree.missing.length > 0) {
      send(res, 400, {
        error: `the files ${tree.snapshot} are not complete, ${tree.missing.length} of them still have to be sent`,
      })
      return
    }
  }
  const sandbox = request.source.type === 'sandbox' ? sandboxes.registry.get(principal, request.source.id) : undefined
  if (request.source.type === 'sandbox') {
    if (!sandbox) {
      send(res, 400, { error: `there is no sandbox ${request.source.id}, create one with POST /v1/sandboxes` })
      return
    }
    if (sandboxes.policy.runtimes?.length === 0) {
      send(res, 403, {
        error: 'this server runs only local tasks, which it runs on no sandbox unless sandboxes.runtimes names local',
      })
      return
    }
    await sandboxes.registry.measured(principal)
    const over = sandboxes.registry.overLimit(principal)
    if (over) {
      send(res, 413, { error: over })
      return
    }
    // a check counts like a run from a commit of the repository, and leaves what it made in
    // the repository's cache, which runs from main restore from: the caller must be allowed
    // to start runs from it, and to push a branch of it, which with a run from that branch
    // leaves the same
    if (request.source.check && !matchesAnyRepo(grant.repos, sandbox.repo)) {
      log(`refuse run iss=${principal.iss} sub=${principal.sub}: check on ${sandbox.repo} without the repository`)
      send(res, 403, {
        error: `a check counts like a run from ${sandbox.repo}, which no entitlement of yours lists in repos`,
      })
      return
    }
    if (request.source.check && sandboxPushBranches(grant, sandbox.repo).length === 0) {
      log(`refuse run iss=${principal.iss} sub=${principal.sub}: check on ${sandbox.repo} without a branch to push`)
      send(res, 403, {
        error: `a check counts like a run from a branch you pushed, and you may push no branch of ${sandbox.repo}`,
      })
      return
    }
  }
  // a service run is named after its branch unless it says, and its endpoints after that
  const serviceName =
    request.services.length > 0
      ? request.name ??
        getServiceRunName(request.source.type === 'ref' ? request.source.ref : (sandbox as Sandbox | undefined)?.ref)
      : ''
  const misnamed = refusePublicPaths(request, serviceName)
  if (misnamed) {
    send(res, 400, { error: misnamed })
    return
  }
  // the accounts of a run are read from the files it is pinned to, with the engine
  const bundle = version.plan ? await definitions.files(version) : undefined
  if (!version.plan || !bundle) {
    send(res, 409, {
      error: `${version.hash} was published before accounts were recorded, publish it again`,
    })
    return
  }
  let planned: PlannedRun
  try {
    // a run on a sandbox may only use the runtimes of `sandboxes.runtimes`
    // with what the run is from, as its tasks read it; the commit of a ref follows below
    const from =
      request.source.type === 'ref'
        ? { type: 'ref' as const, repo: request.source.repo, ref: request.source.ref }
        : sandbox
          ? { type: 'sandbox' as const, id: sandbox.id, repo: sandbox.repo }
          : { type: 'upload' as const }
    planned = await planRun(
      bundle,
      request,
      runPlanningEnvironment(planning.environment, from),
      sandbox ? sandboxes.policy : planning.policy
    )
  } catch (e) {
    send(res, 400, { error: `the run does not load: ${e instanceof Error ? e.message : String(e)}` })
    return
  }
  const refused =
    refuseArguments(request, planned.plan, sandbox ? sandboxes.policy : planning.policy) ??
    refuseEndpoints(request, planned.plan, config.runs.secretNetwork === 'open') ??
    refusePublicSecrets(request, planned.plan)
  if (refused) {
    log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${refused}`)
    send(res, 400, { error: refused })
    return
  }
  const runRepo = request.source.type === 'ref' ? request.source.repo : sandbox?.repo
  if (request.endpoints.length > 0 && (!runRepo || endpointLevel(grant, runRepo) !== 'publish')) {
    const error = `you may not publish endpoints of ${
      runRepo ?? 'this source'
    }, an entitlement needs endpoints with level publish for it`
    log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${error}`)
    send(res, 403, { error })
    return
  }
  const submitted: SubmittedSource =
    request.source.type === 'ref'
      ? { type: 'ref', repo: request.source.repo, ref: request.source.ref }
      : sandbox
        ? { type: 'sandbox', repo: sandbox.repo, branch: sandbox.ref }
        : { type: 'upload' }
  // the commit of a run from a ref is looked for on the branches its accounts name in `commitOn`,
  // here where the repository is, and the run pins that same commit below
  const commitOn = commitOnBranches({
    grant,
    accounts: planned.accounts,
    catalog: config.accounts,
    source: submitted,
    readable: (repo) => repos.readable(repo),
  })
  let checkedCommit: string | undefined
  let onBranches: { [branch: string]: boolean | string } | undefined
  if (commitOn.length > 0 && request.source.type === 'ref') {
    // a caller that hangs up frees its place in the queue of the branch checks
    const hungUp = new AbortController()
    res.on('close', () => hungUp.abort())
    try {
      const checked = await repos.commitBranches(request.source.repo, request.source.ref, commitOn, hungUp.signal)
      checkedCommit = checked.commit
      onBranches = checked.on
      // the detail of a failed check, for the log: the run is refused with the fixed text only
      for (const [branch, detail] of Object.entries(checked.errors)) {
        log(`commitOn check of ${request.source.repo} at ${checked.commit} on ${branch} failed: ${detail}`)
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${message}`)
      send(res, e instanceof RefError ? 400 : 502, {
        error: e instanceof RefError ? message : `could not resolve ${request.source.ref}: ${message}`,
      })
      return
    }
  }
  const decision = decideRun({
    grant,
    accounts: planned.accounts,
    catalog: config.accounts,
    source: submitted,
    // an approver covers the entries the run reads as the account, or nobody can approve it
    approvable: (account, entries) => approverCovers(config.entitlements, config.accounts, account, entries, principal),
    readable: (repo) => repos.readable(repo),
    onBranches,
    entries: planned.entries,
  })
  if (decision.type === 'refuse') {
    log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${decision.error}`)
    send(res, decision.status, { error: decision.error })
    return
  }
  const approvals = decision.type === 'approval' ? decision.accounts : []
  // the ref is pinned now: the approver sees the commit, and the run executes that one
  let source: RunSource | undefined
  if (request.source.type === 'ref') {
    try {
      const commit = checkedCommit ?? (await repos.resolve(request.source.repo, request.source.ref))
      if (request.source.commit && commit !== request.source.commit) {
        const error = retryOf
          ? `${request.source.ref} moved to ${commit} since ${retryOf.id} ran ${request.source.commit}, start a new run from ${request.source.ref}`
          : `${request.source.ref} is at ${commit} now, not at ${request.source.commit}`
        log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${error}`)
        send(res, 409, { error })
        return
      }
      // a branch at that commit, or a tag or a commit: only a branch's run may write a cache. A
      // full commit names no branch, whatever the repository says of it.
      const branch = FULL_COMMIT.test(request.source.ref)
        ? false
        : await repos.resolve(request.source.repo, request.source.ref, undefined, 'branch').then(
            (found) => found === commit,
            () => false
          )
      source = {
        type: 'ref',
        repo: request.source.repo,
        ref: request.source.ref,
        commit,
        ...(branch ? { branch: true as const } : {}),
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${message}`)
      send(res, e instanceof RefError ? 400 : 502, {
        error: e instanceof RefError ? message : `could not resolve ${request.source.ref}: ${message}`,
      })
      return
    }
  } else if (request.source.type === 'upload') {
    source = request.source
  }
  if (source?.type === 'ref') {
    // what the approver reads is what the tasks see, the commit included; who may run it was
    // decided without it and can't change with it
    let pinned: PlannedRun
    try {
      pinned = await planRun(bundle, request, runPlanningEnvironment(planning.environment, source), planning.policy)
    } catch (e) {
      send(res, 400, { error: `the run does not load: ${e instanceof Error ? e.message : String(e)}` })
      return
    }
    if (pinned.accounts.join(',') !== planned.accounts.join(',')) {
      const error = `the accounts of the run change with its commit (${pinned.accounts.join(', ')})`
      log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${error}`)
      send(res, 400, { error })
      return
    }
    // the entries are what the lists are checked for, so they may not change with the commit either
    if (entriesText(pinned.entries) !== entriesText(planned.entries)) {
      const error = `the entries the run reads change with its commit (${entriesText(pinned.entries)})`
      log(`refuse run iss=${principal.iss} sub=${principal.sub}: ${error}`)
      send(res, 400, { error })
      return
    }
    planned = pinned
  }
  const up =
    request.services.length > 0
      ? {
          services: request.services,
          ttl,
          ...(sleepTtl ? { sleepTtl } : {}),
          name: serviceName,
          endpoints: toRunEndpoints(
            request.endpoints,
            getEndpointHosts(serviceName, principal, request.endpoints),
            endpointUrl,
            request.publicPaths
          ),
          ...(request.restart?.length ? { restart: request.restart } : {}),
        }
      : undefined
  // a run that may sleep keeps what its owner is entitled by, for the check of a wake
  const claimNames = new Set(config.entitlements.flatMap((entitlement) => Object.keys(entitlement.claims?.match ?? {})))
  const name = displayName(principal)
  const owner = {
    ...principal,
    // how the pages name them, which the claims kept no longer tell
    ...(name ? { name } : {}),
    claims: Object.fromEntries(Object.entries(principal.claims).filter(([name]) => claimNames.has(name))),
  }
  // A service run of the caller of this name that runs the same build file, services and
  // endpoints moves to the commit, in place of a new run that would replace it: it keeps its
  // id, its addresses and its volumes. A run that needs an approval is new as before.
  // A retry is always a new run, which replaces a run of the same name as a new one would.
  if (up && source?.type === 'ref' && approvals.length === 0 && !retryOf) {
    const named = registry.named(principal, up.name)
    if (
      named &&
      runsTheSame(named, {
        definition: version.hash,
        accounts: planned.accounts,
        entries: planned.entries,
        request,
        source,
        up,
      })
    ) {
      const from = (registry.logs(principal, named.id)?.index.size ?? 0) + 1
      const moved = registry.move(principal, named.id, {
        source,
        plan: planned.plan,
        owner,
        ...(request.ttl ? { ttl } : {}),
      })
      if (moved) {
        log(
          `move run ${moved.id} iss=${principal.iss} sub=${principal.sub} name=${up.name} to ${source.commit} (${moved.state})`
        )
        send(res, 202, { ...toRunResponse(moved), moved: { logFrom: from } })
        return
      }
    }
  }
  const submit = (runSource: RunSource) =>
    registry.submit(
      owner,
      {
        definition: version.hash,
        tasks: request.tasks,
        accounts: planned.accounts,
        entries: planned.entries,
        plan: planned.plan,
        source: runSource,
        options: request.options,
        ...(up ? { up } : {}),
        ...(retryOf ? { retryOf: retryOf.id } : {}),
      },
      approvals
    )
  try {
    // a sandbox is read and the run submitted while nothing else changes it: the run
    // records what the sandbox held, and holds it from now on
    const run = source
      ? submit(source)
      : await sandboxes.registry.withSandbox(principal, (sandbox as Sandbox).id, async (current) => {
          const state = await sandboxes.registry.state(current.id)
          return submit({
            type: 'sandbox',
            id: current.id,
            repo: current.repo,
            commit: state.commit,
            tree: state.tree,
            clean: state.clean,
            ...(request.source.type === 'sandbox' && request.source.check ? { check: true as const } : {}),
          })
        })
    log(
      `run ${run.id}${retryOf ? ` retry=${retryOf.id}` : ''} iss=${principal.iss} sub=${
        principal.sub
      } accounts=[${planned.accounts.join(',')}] source=${run.source.type}${
        run.source.type === 'sandbox' ? ` sandbox=${run.source.id}${run.source.check ? ' check' : ''}` : ''
      } tasks=${run.tasks.length}${
        run.up
          ? ` services=[${run.up.services.join(',')}] name=${run.up.name} endpoints=${run.up.endpoints.length}`
          : ''
      }${approvals.length > 0 ? ` approval=[${approvals.join(',')}]` : ''}`
    )
    send(res, 202, toRunResponse(run, queuePlace(registry, getViewer(config, principal), run)))
  } catch (e) {
    if (e instanceof RunError) {
      // a proxy answers 503 too, also after the server took the request: this one is safe to send again
      send(res, e.status, { error: e.message }, e instanceof ShuttingDownError ? { [RETRY_HEADER]: 'safe' } : {})
      return
    }
    if (e instanceof SandboxError) {
      send(res, e.status === 404 ? 400 : e.status, {
        error: e.status === 404 ? `there is no sandbox ${(sandbox as Sandbox).id}` : e.message,
      })
      return
    }
    throw e
  }
}

function bearerToken(req: IncomingMessage): string | null {
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec(req.headers.authorization ?? '')
  return match ? match[1] : null
}

// Callers are known by their validated token alone. The reason a token was
// refused goes to the log, the caller only learns that it was.
async function authenticate(
  verifier: TokenVerifier,
  log: (line: string) => void,
  req: IncomingMessage,
  res: ServerResponse
): Promise<Principal | null> {
  const token = bearerToken(req)
  try {
    if (!token) {
      throw new TokenError('no bearer token')
    }
    return await verifier.verify(token)
  } catch (e) {
    log(`deny ${req.method} ${req.url}: ${e instanceof TokenError ? e.message : 'token could not be checked'}`)
    send(res, 401, { error: 'invalid token' }, { 'www-authenticate': 'Bearer error="invalid_token"' })
    return null
  }
}

// What the API answers with: the server's parts a request reaches.
interface ApiContext {
  config: ServerConfig
  registry: RunRegistry
  gateway?: EndpointGateway
  definitions: DefinitionStore
  proposals: ProposalRegistry
  sources: SourceStore
  sandboxes: SandboxContext
  planning: PlanContext
  repos: RepoAccess
  checks: CheckStore
  artifacts: ArtifactStore
  capacity: CapacityReader
  log: (line: string) => void
  now: () => number
}

async function handle(
  api: ApiContext,
  verifier: TokenVerifier,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const { config, gateway, log } = api
  // the hosts of endpoints are the apps of service runs, not the API
  const label = gateway?.hostOf(req)
  if (gateway && label) {
    await gateway.handle(label, req, res)
    return
  }
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname
  if (path === DISCOVERY_PATH || path === '/healthz') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'GET, HEAD' })
      return
    }
    const dashboard = gateway?.dashboardUrl()
    send(
      res,
      200,
      path === '/healthz' ? { status: 'ok' } : { ...getDiscoveryDocument(config), ...(dashboard ? { dashboard } : {}) }
    )
    return
  }

  // a person who opens the address of the server in a browser goes to the dashboard
  const dashboard = gateway?.dashboardUrl()
  if (path === '/' && req.method === 'GET' && dashboard && (req.headers.accept ?? '').includes('text/html')) {
    res.writeHead(302, { location: dashboard, 'cache-control': 'no-store' })
    res.end()
    return
  }

  const principal = await authenticate(verifier, log, req, res)
  if (!principal) {
    return
  }
  await handleApi(api, principal, req, res, url)
}

/**
 * The API for a caller who is known: by their token here, or by the sign-in of the
 * dashboard, which asks the same API for what its pages show (dashboard.ts).
 */
async function handleApi(
  api: ApiContext,
  principal: Principal,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> {
  const {
    config,
    registry,
    gateway,
    definitions,
    proposals,
    sources,
    sandboxes,
    planning,
    repos,
    checks,
    artifacts,
    capacity,
    log,
    now,
  } = api
  const path = url.pathname
  if (await handleAccounts(config, log, principal, req, res, url)) {
    return
  }
  if (await handleDefinitions(config, definitions, proposals, log, principal, req, res, url)) {
    return
  }
  if (await handleSources(config, sources, log, principal, req, res, url)) {
    return
  }
  if (await handleSandboxes(config, sandboxes.registry, repos, log, principal, req, res, url)) {
    return
  }
  if (await handleArtifacts(config, registry, artifacts, log, principal, req, res, url, now)) {
    return
  }
  if (
    await handleRuns(
      config,
      registry,
      definitions,
      sources,
      sandboxes,
      planning,
      repos,
      (host) => gateway?.url(host) ?? host,
      log,
      principal,
      req,
      res,
      url
    )
  ) {
    return
  }
  if (path === '/v1/overview') {
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'GET' })
      return
    }
    const viewer = getViewer(config, principal)
    if (viewer.grant.matched.length === 0) {
      send(res, 403, { error: 'you are not entitled to anything on this server' })
      return
    }
    send(res, 200, getOverview(registry.snapshot(), registry.usage(principal), viewer, entryOf(definitions)))
    return
  }
  if (path === '/v1/capacity' || path === '/v1/tasks') {
    if (req.method !== 'GET') {
      send(res, 405, { error: 'method not allowed' }, { allow: 'GET' })
      return
    }
    const viewer = getViewer(config, principal)
    if (viewer.grant.matched.length === 0) {
      send(res, 403, { error: 'you are not entitled to anything on this server' })
      return
    }
    if (path === '/v1/capacity') {
      send(res, 200, visibleCapacity(await capacity.read(registry.all()), viewer))
      return
    }
    // of every run the caller may see, unless they ask for their own
    const params = new URLSearchParams(url.searchParams)
    if (!params.has('scope')) {
      params.set('scope', 'visible')
    }
    // the text is looked for in the tasks, not in the runs they ran in
    params.delete('q')
    let filter: RunFilter, page, values, order
    const text = readText(url.searchParams)
    try {
      filter = parseRunFilter(params, viewer.grant)
      values = parseValues(url.searchParams, TASK_FIELDS)
      page = values ? undefined : parsePage(url.searchParams)
      order = parseTaskOrder(url.searchParams)
    } catch (e) {
      send(res, e instanceof FilterRefused ? 403 : 400, { error: e instanceof Error ? e.message : String(e) })
      return
    }
    const statsOf = (over: typeof filter) => {
      const runs = filterRuns(registry.all(), viewer, over).map((run) => toListedRun(viewer, run))
      // where in the repository the build file of the last run is, as its version says
      const tasks = getTaskStats(runs, Date.now())
        .map((stats) => {
          const entry = stats.last.definition ? api.definitions.find(stats.last.definition)?.entry : undefined
          return entry ? { ...stats, last: { ...stats.last, entry } } : stats
        })
        .filter((stats) => !text || hasText([stats.repo, stats.task, stats.last.entry], text))
      return { runs, tasks }
    }
    try {
      if (values) {
        const { sources, ...others } = filter
        void sources
        const counted = countValues(statsOf(others).tasks, (stats) => [taskSource(stats)], values)
        send(res, 200, answerPage('values', counted))
        return
      }
      const { runs, tasks } = statsOf(filter)
      const oldest = getOldestCounted(runs)
      const sorted = order ? sortTasks(tasks, order) : tasks
      send(res, 200, {
        ...(page ? answerPage('tasks', pageByPosition(sorted, page)) : { tasks: sorted }),
        ...(oldest ? { oldest } : {}),
      })
    } catch (e) {
      if (!(e instanceof ListParamError)) {
        throw e
      }
      send(res, 400, { error: e.message })
    }
    return
  }
  if (await handleApprovals(config, registry, log, principal, req, res, url)) {
    return
  }
  if (await handleProposals(config, definitions, proposals, log, principal, req, res, url)) {
    return
  }
  if (await handleChecks(config, checks, definitions, log, principal, req, res, url)) {
    return
  }
  send(res, 404, { error: 'not found' })
}

export async function startServer(
  config: ServerConfig,
  environment: Environment,
  options: ServerOptions = {}
): Promise<RunningServer> {
  // tasks find their tools through PATH, a server that hides it would fail every run
  if (!config.runs.env.allow.some((name) => name.toUpperCase() === 'PATH') && !('PATH' in config.runs.env.set)) {
    throw new Error(
      'runs.env.allow has no PATH, tasks could not find their tools: add PATH (and on Windows SystemRoot, ComSpec, PATHEXT and TEMP)'
    )
  }
  const verifier = new TokenVerifier(config.issuers, options)
  const write = options.log ?? (() => undefined)
  // request urls and subjects come from callers: no control characters, so no forged log lines
  const log = (line: string) => write(line.replace(/\p{Cc}/gu, '?').slice(0, 1000))
  if (config.runtimes.includes('local') && config.backend.type === 'host') {
    log(
      'warning: the local runtime is allowed, local tasks run as the user of this server and read all it can read; ' +
        'an account is then an approval class, not a credential boundary, and the server keeps no outputs of its runs ' +
        '(remote artifacts)'
    )
  }
  // build files are read, planned and run as the server's runs see the world: the
  // operator's accounts and the allowlisted environment, nothing of the server's own
  const planning: PlanContext = {
    environment: {
      ...environment,
      processEnvs: runEnvironment(config, environment.processEnvs),
      // on a cluster a local task runs in a pod of a pool's tool image
      hosted: { catalog: getSecretCatalog(config), localTasksInContainers: config.backend.type === 'kubernetes' },
    },
    policy: {
      envs: config.runs.env.allow,
      // the registries a build file's cache may name: the operator's, see cache-push.ts
      cacheRegistries: cacheRegistriesOf(config),
      reserved: getServerAccounts(config),
      // the entries an account lists: a build file that reads another one is refused when published
      accountEntries: Object.fromEntries(
        Object.entries(config.accounts).flatMap(([name, account]) => (account.secrets ? [[name, account.secrets]] : []))
      ),
      runtimes: config.runtimes,
      backend: config.backend.type,
      network: parseWorkNetwork(config.runs.network),
      secretNetwork: parseWorkNetwork(config.runs.secretNetwork),
      args: config.runs.args,
      capabilities: config.backend.capabilities?.allow ?? [],
      proxiedProviders:
        config.backend.type === 'kubernetes'
          ? Object.entries(config.backend.providers)
              .filter(([, provider]) => provider.allow)
              .map(([name]) => name)
          : [],
    },
  }
  const storage = config.storage.directory ?? join(getHammerkitDirectory(), 'server')
  // a build file nobody ran yet is read with the names of the variables, not their values
  const definitions = new DefinitionStore(
    join(storage, 'definitions'),
    {
      ...planning.environment,
      hosted: {
        ...(planning.environment.hosted as HostedPolicy),
        buildFileEnvs: withSymbolicValues(planning.environment.processEnvs),
      },
    },
    { policy: planning.policy }
  )
  await definitions.load()
  const repos = new RepoAccess(config, planning.environment, options.repos)
  const sandboxRuntimes = getSandboxRuntimes(config)
  const sandboxLimits = {
    count: config.sandboxes.limits.count,
    bytes: parseSize(config.sandboxes.limits.bytes),
    total: parseSize(config.sandboxes.total),
  }
  const sandboxes: SandboxContext = {
    registry: new SandboxRegistry({
      // on a cluster a claim per sandbox in the caller's namespace, else a directory
      storage:
        config.backend.type === 'kubernetes'
          ? new KubernetesSandboxStorage(
              { ...config, backend: config.backend },
              sandboxLimits,
              planning.environment.processEnvs,
              join(storage, 'sandboxes', 'staging')
            )
          : new HostSandboxStorage(
              join(storage, 'sandboxes', 'files'),
              planning.environment.processEnvs,
              // what containers of runs leave behind is given back and removed with a container
              sandboxRuntimes.includes('docker')
                ? new DockerSandboxContainers(planning.environment.processEnvs.DOCKER_HOST)
                : undefined
            ),
      records: join(storage, 'sandboxes', 'records'),
      limits: sandboxLimits,
      repos,
      log,
    }),
    // a sandbox holds code nobody reviewed: only the variables of `sandboxes.env`
    policy: {
      ...planning.policy,
      envs: config.sandboxes.env.allow,
      envsFrom: 'sandboxes.env.allow',
      // and what its build files read of the run's variables, `$NAME` in its `envs`
      readableEnvs: config.sandboxes.env.allow,
      runtimes: sandboxRuntimes,
      capabilities: config.sandboxes.capabilities,
      capabilitiesFrom: 'sandboxes.capabilities',
    },
  }
  if (sandboxRuntimes.length === 0 && config.entitlements.some((entitlement) => entitlement.sandboxes?.length)) {
    log(
      'warning: entitlements keep sandboxes, but this server runs only local tasks, which it runs on no sandbox; ' +
        'runs on sandboxes are refused until sandboxes.runtimes names a runtime'
    )
  }
  // on a cluster that lists the claims of sandboxes in the namespaces of callers, which a
  // server without sandboxes need not be allowed to
  if (config.backend.type === 'host' || config.entitlements.some((entitlement) => entitlement.sandboxes?.length)) {
    await sandboxes.registry.load()
  }
  // a local task of a host runs as the user of this server: what it can write is never served
  const localTasksOnHost = config.backend.type === 'host' && config.runtimes.includes('local')
  // a service run from a sandbox on a cluster gets the changed files of the sandbox into its
  // services, batched (SandboxFollow), as the files that changed since the services last got theirs
  // the folder a server before the direct sync staged the changes in is no longer used
  await rm(join(storage, 'sandboxes', 'sync'), { recursive: true, force: true })
  const sandboxSync: SandboxSync = new SandboxSync({
    files: (owner, id) => sandboxes.registry.files(owner, id),
    upOn: (id) => registry.upOn(id),
    send: (run, changes) => registry.syncFiles(run, changes),
    log,
  })
  const executorOptions = {
    definitions,
    planning,
    repos,
    directory: join(storage, 'runs'),
    cache: join(storage, 'cache'),
    worker: options.worker,
    sandboxes: {
      ...sandboxes,
      network: config.sandboxes.network,
      started: async (run: Run): Promise<void> => sandboxSync.started(run),
      ended: async (run: Run): Promise<void> => sandboxSync.forget(run.id),
      syncFailed: (runId: string): void => sandboxSync.failed(runId),
    },
    localTasksOnHost,
    // what the owner of a run stored without its entries may read now, see RunExecutor
    ownerRefusal: (run: Run, entries: EntriesByAccount) => ownerRefusalOf(config, run, entries),
    // the registry a trusted run writes its cache to, with the password of this server's environment
    cachePush: (run: Run) => cachePushOf(run, config, environment.processEnvs),
    cacheRegistries: cacheRegistriesOf(config),
    ...(config.backend.type === 'host' && config.backend.capabilities
      ? { capabilityRuntime: config.backend.capabilities.runtime }
      : {}),
    log,
  }
  const backend = config.backend
  const executor =
    options.executor ??
    (backend.type === 'kubernetes'
      ? new KubernetesExecutor({ ...config, backend }, environment.processEnvs, executorOptions)
      : new HostExecutor(executorOptions))
  const capacity = cachedCapacity(
    options.capacity ??
      (executor instanceof KubernetesExecutor
        ? executor.capacity()
        : new HostCapacity(createDockerClient(undefined), !environment.processEnvs.DOCKER_HOST))
  )
  const sources = new SourceStore(join(storage, 'sources'))
  const checks = new CheckStore(join(storage, 'checks'), { keep: parseDuration(config.runs.checksKeep) })
  const sweepChecks = () =>
    checks.sweep().catch((e) => log(`the old checks could not be removed: ${e instanceof Error ? e.message : e}`))
  void sweepChecks()
  const sweeping = setInterval(sweepChecks, CHECK_SWEEP_MS)
  sweeping.unref()
  const artifacts = new ArtifactStore(join(storage, 'artifacts'), {
    keep: parseDuration(config.runs.artifacts.keep),
    total: parseSize(config.runs.artifacts.total),
    localTasksOnHost,
  })
  const registry = new RunRegistry({
    executor,
    maxConcurrent: config.runs.maxConcurrent,
    keep: config.runs.keep,
    maxWaiting: config.approvals.maxWaiting,
    approvalTimeout: approvalTimeoutOf(config),
    limits: config.runs.limits,
    maxDuration: parseDuration(config.runs.maxDuration),
    maxLogBytes: config.runs.maxLogBytes,
    // a class a run stored is kept while the backend still lists it
    priorityClassListed: (name) =>
      config.backend.type === 'kubernetes' && (config.backend.priorityClasses ?? []).includes(name),
    // the pods of a run take the highest class of its owner's entitlements and of its accounts
    priorityClassOf: (run) =>
      runPriorityClass(
        config.backend.type === 'kubernetes' ? config.backend.priorityClasses : undefined,
        getGrant(config.entitlements, {
          iss: run.owner.iss,
          sub: run.owner.sub,
          groups: run.owner.groups ?? [],
          claims: run.owner.claims ?? {},
        }),
        run.accounts,
        config.accounts
      ),
    up: {
      maxTtl: parseDuration(config.runs.up.maxTtl),
      perCaller: config.runs.up.limits.up,
      asleep: config.runs.up.limits.asleep,
      total: config.runs.up.total,
      keepVolumes: config.runs.up.keepVolumes,
    },
    store: new FileRunStore(join(storage, 'records')),
    // what a check run passed, for `remote verify` to find
    onFinished: (run, keys) => {
      const passed = getCheckRecords(run, keys)
      if (passed.length > 0) {
        checks
          .save(passed)
          .then(() => log(`checks run=${run.id} passed=[${passed.map((record) => record.task).join(',')}]`))
          .catch((e) => log(`the checks of run ${run.id} were not kept: ${e instanceof Error ? e.message : e}`))
      }
      // what the run kept counts against the total of all runs from now
      void sweepArtifacts()
    },
    artifacts: {
      directoryOf: (id) => artifacts.directoryOf(id),
      maxBytes: parseSize(config.runs.artifacts.maxBytes),
    },
    log,
  })
  const now = options.now ?? Date.now
  // what is over its time goes within the hour, what is over the total when a run ends
  const sweepArtifacts = () =>
    artifacts
      .sweep((id) => registry.peek(id), now())
      .then((removed) => {
        if (removed.length > 0) {
          log(`removed the outputs of ${removed.length} runs: ${removed.join(', ')}`)
        }
      })
      .catch((e) => log(`the outputs of old runs could not be removed: ${e instanceof Error ? e.message : e}`))
  const sweepingArtifacts = setInterval(sweepArtifacts, ARTIFACT_SWEEP_MS)
  sweepingArtifacts.unref()
  // the runs the server before stopped resume, and the executor hears which service runs sleep
  // with their volumes kept and which runs resume, and removes what it kept for any other
  // (RunExecutor.restored)
  await registry.restore()
  void sweepArtifacts()
  const proposals = new ProposalRegistry({
    maxWaiting: config.approvals.maxWaiting,
    maxWaitingPerProposer: config.approvals.maxWaitingPerProposer,
    timeout: approvalTimeoutOf(config),
    cooldown: parseDuration(config.approvals.cooldown),
    store: new FileProposalStore(join(storage, 'proposals')),
    // what waited reads its files again, as a proposal does (no fetch from git). The principal
    // { iss: 'restart', sub: 'restart' } is a placeholder: prepare only reads the files, and
    // nothing is recorded as its doing
    prepare: (bundle) =>
      definitions
        .prepare(bundle, { iss: 'restart', sub: 'restart' }, { noRemote: 'proposal' })
        .then(({ version }) => version),
    log,
  })
  // take back what waited when the server last stopped, with its cooldowns
  await proposals.restore()
  const login = config.endpoints?.login
  const gateway = config.endpoints
    ? new EndpointGateway(config, registry, {
        keyFile: join(storage, 'endpoints', 'session.key'),
        verifier,
        ...(login?.clientSecret
          ? { clientSecret: () => repos.serverSecret(login.clientSecret as { from: string; account: string }) }
          : {}),
        log,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now ? { now: options.now } : {}),
        mayWake: (run) => refuseWake(config, repos, run),
        // the pages of the dashboard read and do what they show through the API
        dashboard: {
          api: (principal, req, res, url) => handleApi(api, principal, req, res, url),
          ...(options.dashboardAssets ? { assets: options.dashboardAssets } : {}),
        },
      })
    : undefined
  const api: ApiContext = {
    config,
    registry,
    gateway,
    definitions,
    proposals,
    sources,
    sandboxes,
    planning,
    repos,
    checks,
    artifacts,
    capacity,
    log,
    now,
  }
  await gateway?.load()
  sandboxes.registry.useRuns({
    holder: (id) => registry.holder(id),
    stop: (id) => registry.stopSandbox(id, 'the sandbox was deleted'),
  })
  // A service run from a sandbox follows the files of the sandbox: a burst of edits or runs that
  // wrote is synced once, when the sandbox has been quiet for a moment (SandboxFollow)
  const follower = new SandboxFollow({
    follow: (id) => sandboxSync.follow(id),
    log: (line) => log(`follow ${line}`),
  })
  sandboxes.registry.onChange((id) => follower.changed(id))
  const listener = (req: IncomingMessage, res: ServerResponse) => {
    handle(api, verifier, req, res).catch((e) => {
      if (e instanceof HttpError) {
        send(res, e.status, { error: e.message })
        return
      }
      log(`error ${req.method} ${req.url}: ${e instanceof Error ? e.message : String(e)}`)
      if (!res.headersSent) {
        send(res, 500, { error: 'internal error' })
      } else {
        res.end()
      }
    })
  }
  let server: Server
  if (config.tls) {
    const [cert, key] = await Promise.all([
      environment.file.read(config.tls.cert),
      environment.file.read(config.tls.key),
    ])
    // the hosts of endpoints have a wildcard certificate of their own
    const endpointsTls = config.endpoints?.tls
    const endpointContext = endpointsTls
      ? createSecureContext({
          cert: await environment.file.read(endpointsTls.cert),
          key: await environment.file.read(endpointsTls.key),
        })
      : undefined
    const domain = config.endpoints?.domain
    server = createHttpsServer(
      {
        cert,
        key,
        ...(endpointContext && domain
          ? {
              SNICallback: (servername: string, done: (err: Error | null, ctx?: SecureContext) => void) =>
                done(null, servername.toLowerCase().endsWith(`.${domain}`) ? endpointContext : undefined),
            }
          : {}),
      },
      listener
    )
  } else {
    server = createHttpServer(listener)
  }
  // WebSockets of the apps behind endpoints; the API has none. An upgraded connection is
  // no longer the HTTP server's, it goes when the server closes.
  const upgraded = new Set<Duplex>()
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    upgraded.add(socket)
    socket.once('close', () => upgraded.delete(socket))
    const label = gateway?.hostOf(req)
    if (!gateway || !label) {
      socket.end('HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n')
      return
    }
    gateway.upgrade(label, req, socket, head).catch((e) => {
      log(`error upgrade ${label}: ${e instanceof Error ? e.message : String(e)}`)
      socket.destroy()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.listen.port, config.listen.host, () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  gateway?.listening(address.port, Boolean(config.tls))
  const host = address.family === 'IPv6' ? `[${address.address}]` : address.address
  return {
    url: `${config.tls ? 'https' : 'http'}://${host}:${address.port}`,
    reload: (next) => {
      const readers = getServerAccounts(config)
      next.entitlements.forEach((entitlement, index) => {
        const iss = (entitlement.subject ?? entitlement.group ?? entitlement.claims)?.iss
        if (iss && !config.issuers.some((issuer) => issuer.issuer === iss)) {
          throw new Error(`entitlements.${index}: issuer ${iss} is not accepted by the running server`)
        }
        for (const [account, value] of Object.entries(entitlement.accounts)) {
          if (!config.accounts[account] || readers.includes(account)) {
            throw new Error(`entitlements.${index}: the running server has no account ${account} to give`)
          }
          // the entries a list names are of providers of the running accounts, which a reload keeps
          const problem = accountSecretsOf(value)
            ?.map((pattern) => listProviderProblem(pattern, account, config.accounts[account].providers))
            .find((message) => message !== undefined)
          if (problem) {
            throw new Error(`entitlements.${index}: ${problem}`)
          }
        }
      })
      // the accounts that run are the ones their entitlements are counted by: a reload that drops a list
      // of the running config, and names more entitlements on the account, is refused
      const tooMany = listedEntitlementsProblem(next.entitlements, config.accounts)
      if (tooMany) {
        throw new Error(`entitlements: ${tooMany}`)
      }
      const restart = Object.keys(next).filter(
        (key) =>
          key !== 'entitlements' &&
          JSON.stringify(next[key as keyof ServerConfig]) !== JSON.stringify(config[key as keyof ServerConfig])
      )
      // every request reads the entitlements of this object
      config.entitlements = next.entitlements
      log(
        `reloaded ${next.entitlements.length} entitlements${
          restart.length > 0 ? `, restart for: ${restart.join(', ')}` : ''
        }`
      )
      return { restart }
    },
    close: async () => {
      clearInterval(sweeping)
      clearInterval(sweepingArtifacts)
      proposals.close()
      await proposals.flush()
      follower.close()
      sandboxSync.close()
      await registry.close()
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
        server.closeAllConnections()
        upgraded.forEach((socket) => socket.destroy())
      })
    },
  }
}
