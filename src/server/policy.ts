import {
  Account,
  accountLevelOf,
  accountSecretsOf,
  AccountLevel,
  BuildsLevel,
  EndpointGrant,
  EndpointLevel,
  Entitlement,
  SandboxBranchType,
  SandboxGrant,
  Who,
} from './server-config'
import { Principal } from './oauth'
import { matchesAnyRepo, matchesRef, matchesRepo } from './repo'
import { EntryLimit, entriesOf, entryRefusal, MAX_LISTED_ENTITLEMENTS } from '../secrets/entries'

export interface Grant {
  // the accounts the caller has and how; `use` wins over `request` when two
  // entitlements give both
  accounts: { [account: string]: AccountLevel }
  // per account the caller has, the entries (patterns, see ./entries) they may read it as: the
  // union of the `secrets` of the entitlements that name it, null when one of them names none. The
  // account's own `secrets` apply on top (see entryLimitOf).
  entries: { [account: string]: string[] | null }
  // the repositories (patterns) the caller may run from a git ref
  repos: string[]
  // what the caller may do with the build files, null for nothing
  builds: BuildsLevel | null
  // the repositories (patterns) the caller may keep sandboxes of, with a type per branch
  // pattern: the entries of the `sandboxes` of their entitlements, one per repository
  // pattern with the higher type of a branch pattern two of them name; none for no sandboxes
  sandboxes: SandboxGrant[]
  // the repositories (patterns) whose service runs' endpoints the caller may open or
  // publish, one entry per pattern with the higher level
  endpoints: EndpointGrant[]
  // whether an entitlement gives `checks: read` (a builds level includes it)
  checks: boolean
  // the priority classes of the matched entitlements, in their order; the highest of them and of
  // the accounts a run uses is its class (runPriorityClass)
  priorityClasses: string[]
  // whether an entitlement gives `observe`: every run of the server may be seen
  observe: boolean
  // the entitlements that matched, for the log
  matched: number[]
}

const BUILDS_ORDER: BuildsLevel[] = ['run', 'propose', 'publish']

// The name an entitlement gives a subject, for the pages to name its runs by when its tokens
// name nobody.
export function subjectName(entitlements: Entitlement[], who: Pick<Principal, 'iss' | 'sub'>): string | undefined {
  return entitlements.find(
    (entitlement) =>
      entitlement.subject?.name && entitlement.subject.iss === who.iss && entitlement.subject.sub === who.sub
  )?.subject?.name
}

export function matches(entitlement: Who, principal: Principal): boolean {
  if (entitlement.subject) {
    return entitlement.subject.iss === principal.iss && entitlement.subject.sub === principal.sub
  }
  if (entitlement.group) {
    return entitlement.group.iss === principal.iss && principal.groups.includes(entitlement.group.name)
  }
  if (entitlement.claims) {
    return (
      entitlement.claims.iss === principal.iss &&
      Object.entries(entitlement.claims.match).every(([name, value]) => principal.claims[name] === value)
    )
  }
  return false
}

function atLeast(grant: Grant, level: BuildsLevel): boolean {
  return grant.builds !== null && BUILDS_ORDER.indexOf(grant.builds) >= BUILDS_ORDER.indexOf(level)
}

export const mayRun = (grant: Grant): boolean => atLeast(grant, 'run')

// Who may run from a repository's refs may see what passed for its files, and so may who
// is entitled to just that (a CI job that only verifies).
export function mayReadChecks(grant: Grant, repo: string): boolean {
  return (grant.checks || grant.builds !== null) && matchesAnyRepo(grant.repos, repo)
}
export const mayPropose = (grant: Grant): boolean => atLeast(grant, 'propose')
export const mayPublish = (grant: Grant): boolean => atLeast(grant, 'publish')

// A caller who can neither run nor publish anything sees nothing of the server's
// build files either. Someone who uses an account sees them: they have to know what
// they approve. Who observes sees them too, as they see what every run ran.
export function maySeeDefinitions(grant: Grant): boolean {
  return grant.builds !== null || Object.keys(grant.accounts).length > 0 || grant.observe
}

// `use` includes deciding about the runs others request on the account.
export function canUse(grant: Grant, account: string): boolean {
  return accountLevel(grant, account) === 'use'
}

// The level the caller has for an account, only when an entitlement names it: an account
// called `constructor` or `toString` is not found on the prototype of the record.
export function accountLevel(grant: Pick<Grant, 'accounts'>, account: string): AccountLevel | undefined {
  return Object.prototype.hasOwnProperty.call(grant.accounts, account) ? grant.accounts[account] : undefined
}

// Pulling a version back is a safe thing to do, so it is open to who publishes the build
// file, and to who uses an account the version works with: they are the ones who
// answer for what runs as it.
export function mayYank(grant: Grant, version: { accounts?: string[] }): boolean {
  return mayPublish(grant) || (version.accounts ?? []).some((account) => canUse(grant, account))
}

export function usedAccounts(grant: Grant): string[] {
  return Object.keys(grant.accounts).filter((account) => canUse(grant, account))
}

// Default deny: a caller without a matching entitlement gets nothing.
export function getGrant(entitlements: Entitlement[], principal: Principal): Grant {
  const matched: number[] = []
  // no prototype: an account named like one of its properties (`__proto__`) is a key like any other
  const accounts: Grant['accounts'] = Object.create(null)
  const entries: Grant['entries'] = Object.create(null)
  const repos: string[] = []
  const sandboxes: SandboxGrant[] = []
  const endpoints: EndpointGrant[] = []
  let builds: BuildsLevel | null = null
  let checks = false
  let observe = false
  const priorityClasses: string[] = []

  entitlements.forEach((entitlement, index) => {
    if (!matches(entitlement, principal)) {
      return
    }
    matched.push(index)
    if (entitlement.priorityClass) {
      priorityClasses.push(entitlement.priorityClass)
    }
    checks = checks || entitlement.checks === 'read'
    observe = observe || entitlement.observe === true
    for (const [account, value] of Object.entries(entitlement.accounts)) {
      if (accountLevel({ accounts }, account) !== 'use') {
        accounts[account] = accountLevelOf(value)
      }
      entries[account] = unionEntries(entries, account, accountSecretsOf(value))
    }
    for (const repo of entitlement.repos) {
      if (!repos.includes(repo)) {
        repos.push(repo)
      }
    }
    if (
      entitlement.builds &&
      (builds === null || BUILDS_ORDER.indexOf(entitlement.builds) > BUILDS_ORDER.indexOf(builds))
    ) {
      builds = entitlement.builds
    }
    for (const sandbox of entitlement.sandboxes ?? []) {
      let known = sandboxes.find((entry) => entry.repo === sandbox.repo)
      if (!known) {
        known = { repo: sandbox.repo, branches: {} }
        sandboxes.push(known)
      }
      for (const [pattern, type] of Object.entries(sandbox.branches)) {
        known.branches[pattern] = higherType(known.branches[pattern], type)
      }
    }
    for (const endpoint of entitlement.endpoints ?? []) {
      const known = endpoints.find((entry) => entry.repo === endpoint.repo)
      if (!known) {
        endpoints.push({ ...endpoint })
      } else if (endpoint.level === 'publish') {
        known.level = 'publish'
      }
    }
  })
<<<<<<< HEAD
  return { accounts, entries, repos, builds, sandboxes, endpoints, checks, observe, matched }
}

// The entries an account may be read as, once an entitlement that names it adds its `secrets`: the
// union, and every entry (null) once one of them names none
function unionEntries(entries: Grant['entries'], account: string, secrets: string[] | undefined): string[] | null {
  if (!Object.prototype.hasOwnProperty.call(entries, account)) {
    return secrets ? [...new Set(secrets)] : null
  }
  const known = entries[account]
  return known === null || secrets === undefined ? null : [...new Set([...known, ...secrets])]
}

// The lists that limit what the caller may read an account as: the account's own `secrets` (in the
// catalog, see server-config) and the caller's entries of it. An account the catalog does not know
// has no list of its own.
export function entryLimitOf(
  grant: Pick<Grant, 'entries'>,
  catalog: { [name: string]: Account },
  account: string
): EntryLimit {
  const rules = Object.prototype.hasOwnProperty.call(catalog, account) ? catalog[account] : undefined
  return {
    account: rules?.secrets ?? null,
    caller: Object.prototype.hasOwnProperty.call(grant.entries, account) ? grant.entries[account] : null,
  }
}

// Why the caller may not read one of the entries as the account, the first one that they may not;
// undefined when they may read all of them
export function entriesRefusal(
  grant: Pick<Grant, 'entries'>,
  catalog: { [name: string]: Account },
  account: string,
  entries: string[],
  // whether the refusal says the patterns of the lists: to who may use the account, yes; to the owner of
  // a run that waits (an approver reads it), no
  showEntries = true
): string | undefined {
  const limit = entryLimitOf(grant, catalog, account)
  for (const entry of entries) {
    const refusal = entryRefusal(limit, account, entry, showEntries)
    if (refusal) {
      return refusal
    }
  }
  return undefined
}

// The entitlements one person can match at once: the same issuer, one subject, and claims that do not
// give a claim two values. A person who matches several of them has the union of their lists, as
// getGrant gives it.
function sameApprover(a: Entitlement, b: Entitlement): boolean {
  if ((a.subject ?? a.group ?? a.claims)?.iss !== (b.subject ?? b.group ?? b.claims)?.iss) {
    return false
  }
  if (a.subject && b.subject && a.subject.sub !== b.subject.sub) {
    return false
  }
  if (a.claims && b.claims) {
    return Object.entries(a.claims.match).every(
      ([name, value]) =>
        !Object.prototype.hasOwnProperty.call(b.claims?.match ?? {}, name) || b.claims?.match[name] === value
    )
  }
  return true
}

// Whether the approvers of an account can cover these entries, the rule of decision 6. With no list
// on the account nor on any entitlement that names it, an approver is anybody who uses it, as it
// always was. Otherwise an approver is one person: the entitlements they match that name the account,
// with the account's list, cover every entry. The 409 of a request nobody can approve and the approval
// itself count the same way. The config holds at most MAX_LISTED_ENTITLEMENTS to combine (see server-config).
export function approverCovers(
  entitlements: Entitlement[],
  catalog: { [name: string]: Account },
  account: string,
  entries: string[],
  // who asks for the run: a set that names their own subject is them, and nobody decides their own run,
  // so such a set is no approver
  requester?: Pick<Principal, 'iss' | 'sub'>
): boolean {
  const named = entitlements.filter((entitlement) =>
    Object.prototype.hasOwnProperty.call(entitlement.accounts, account)
  )
  const rules = Object.prototype.hasOwnProperty.call(catalog, account) ? catalog[account] : undefined
  if (!rules?.secrets && named.every((entitlement) => accountSecretsOf(entitlement.accounts[account]) === undefined)) {
    return named.some((entitlement) => accountLevelOf(entitlement.accounts[account]) === 'use')
  }
  // the config holds the entitlements of a listed account to the cap; above it, nobody is counted as an
  // approver rather than counting the combinations of more (a reload keeps the same check, see server)
  if (named.length > MAX_LISTED_ENTITLEMENTS) {
    return false
  }
  const sets: Entitlement[][] = []
  for (let mask = 1; mask < 1 << named.length; mask++) {
    sets.push(named.filter((_, index) => (mask & (1 << index)) !== 0))
  }
  return sets.some((members) => {
    if (!members.some((member) => accountLevelOf(member.accounts[account]) === 'use')) {
      return false
    }
    if (
      requester &&
      members.some((member) => member.subject?.iss === requester.iss && member.subject?.sub === requester.sub)
    ) {
      return false
    }
    if (!members.every((a) => members.every((b) => sameApprover(a, b)))) {
      return false
    }
    const lists = members.map((member) => accountSecretsOf(member.accounts[account]))
    const caller = lists.some((list) => list === undefined) ? null : [...new Set(lists.flatMap((list) => list ?? []))]
    const limit: EntryLimit = { account: rules?.secrets ?? null, caller }
    return entries.every((entry) => entryRefusal(limit, account, entry) === undefined)
  })
}

// Why a run that waits for an approval, or sleeps, no longer fits what its owner may now do: an
// account they may no longer use, or an entry of one they may no longer read as it. Undefined when
// it still fits. The message says `you`, as a refusal of a new run would.
export function refuseEntries(
  grant: Grant,
  catalog: { [name: string]: Account },
  accounts: string[],
  entries: { [account: string]: string[] },
  showEntries = true
): string | undefined {
  for (const account of accounts) {
    if (accountLevel(grant, account) === undefined) {
      return `you may no longer use the account ${account}`
    }
    const refusal = entriesRefusal(grant, catalog, account, entriesOf(entries, account), showEntries)
    if (refusal) {
      return refusal
    }
  }
  return undefined
=======
  return { accounts, repos, builds, sandboxes, endpoints, checks, observe, priorityClasses, matched }
>>>>>>> origin/release/2.2.0
}

// What the caller may do with the endpoints of service runs of a repository: the higher
// level of the entries whose `repo` covers it, null for nothing.
export function endpointLevel(grant: Grant, repo: string): EndpointLevel | null {
  let found: EndpointLevel | null = null
  for (const endpoint of grant.endpoints) {
    if (matchesRepo(endpoint.repo, repo) && found !== 'publish') {
      found = endpoint.level
    }
  }
  return found
}

export type SubmittedSource =
  | { type: 'ref'; repo: string; ref: string }
  | { type: 'upload' }
  // a sandbox of the caller's, of this repository, checked out from this branch
  | { type: 'sandbox'; repo: string; branch: string }

const BRANCH_TYPES: SandboxBranchType[] = ['pull', 'push']

function higherType(a: SandboxBranchType | undefined, b: SandboxBranchType): SandboxBranchType {
  return a !== undefined && BRANCH_TYPES.indexOf(a) > BRANCH_TYPES.indexOf(b) ? a : b
}

// What the caller may do with a branch of a repository in a sandbox: the higher type of the
// branch patterns that match it, in the entries whose `repo` covers the repository. The
// branches of an entry never count for another repository. Null for nothing.
export function sandboxBranchType(grant: Grant, repo: string, branch: string): SandboxBranchType | null {
  let found: SandboxBranchType | null = null
  for (const sandbox of grant.sandboxes) {
    if (!matchesRepo(sandbox.repo, repo)) {
      continue
    }
    for (const [pattern, type] of Object.entries(sandbox.branches)) {
      if (matchesRef([pattern], branch)) {
        found = higherType(found ?? undefined, type)
      }
    }
  }
  return found
}

// The branch patterns the caller may push to from a sandbox of a repository: those of type
// `push` in the entries of their `sandboxes` that cover the repository. A pattern of one
// repository never applies to another.
export function sandboxPushBranches(grant: Grant, repo: string): string[] {
  const branches = grant.sandboxes
    .filter((sandbox) => matchesRepo(sandbox.repo, repo))
    .flatMap((sandbox) => Object.entries(sandbox.branches))
    .filter(([, type]) => type === 'push')
    .map(([pattern]) => pattern)
  return [...new Set(branches)]
}

// Whether the caller may start a sandbox of a repository from a branch, or fetch a branch
// into one: a `pull` or `push` type for the branch in an entry of their `sandboxes` that
// covers the repository, and the server able to read it. The answer is the reason when not.
export function decideSandbox(
  grant: Grant,
  repo: string,
  branch: string,
  readable: (repo: string) => boolean
): { status: 400 | 403; error: string } | null {
  if (grant.sandboxes.length === 0) {
    return { status: 403, error: 'you are not entitled to keep sandboxes on this server' }
  }
  return checkSandbox(grant, repo, branch, readable, 'keep a sandbox of')
}

function checkSandbox(
  grant: Grant,
  repo: string,
  branch: string,
  readable: (repo: string) => boolean,
  what: string
): { status: 400 | 403; error: string } | null {
  const repoProblem = checkRepo(sandboxRepos(grant), repo, readable, what)
  if (repoProblem) {
    return repoProblem
  }
  if (sandboxBranchType(grant, repo, branch) === null) {
    const branches = grant.sandboxes
      .filter((sandbox) => matchesRepo(sandbox.repo, repo))
      .flatMap((sandbox) => Object.keys(sandbox.branches))
    return {
      status: 403,
      error: `you may not ${what} ${repo} from ${branch}, your branches of it are ${[...new Set(branches)].join(', ')}`,
    }
  }
  return null
}

export function sandboxRepos(grant: Grant): string[] {
  return grant.sandboxes.map((sandbox) => sandbox.repo)
}

// the caller's own list first: what they may not name is not told whether the server can read it
function checkRepo(
  repos: string[],
  repo: string,
  readable: (repo: string) => boolean,
  what: string
): { status: 400 | 403; error: string } | null {
  if (!matchesAnyRepo(repos, repo)) {
    return {
      status: 403,
      error:
        repos.length > 0
          ? `you may not ${what} ${repo}, your repositories are ${repos.join(', ')}`
          : `you may not ${what} ${repo}, no entitlement of yours lists a repository`,
    }
  }
  if (!readable(repo)) {
    return { status: 400, error: `this server can not read ${repo}` }
  }
  return null
}

export interface RunDecisionInput {
  grant: Grant
  // the accounts the run uses, derived from the secrets of the tasks it executes
  accounts: string[]
  // the accounts of the server
  catalog: { [name: string]: Account }
  source: SubmittedSource
  // whether anyone could approve a request on the account that reads these entries as it: somebody
  // who uses it, and whose lists cover every entry
  approvable: (account: string, entries: string[]) => boolean
  // the entries the run reads, per account (see ./entries): each is checked against the lists of the
  // account and of the caller
  entries?: { [account: string]: string[] }
  // whether the server can read a repository at all
  readable: (repo: string) => boolean
  // for a run from a ref whose accounts name `commitOn`: whether its commit is on each of those
  // branches, a string says why that could not be checked; a branch left out was not checked
  onBranches?: { [branch: string]: boolean | string }
  // a run whose commit was checked when it was submitted and stays pinned to it (a wake of a
  // sleeping service): its `commitOn` is not checked again
  commitPinned?: boolean
}

export type RunDecision =
  | { type: 'run' }
  // the accounts the caller may only request, which somebody who uses them approves
  | { type: 'approval'; accounts: string[] }
  | { type: 'refuse'; status: 400 | 403 | 409 | 501; error: string }

const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

// The branches a run from a ref must have its commit on: the `commitOn` of the accounts it uses.
// Its gates mirror decideRun's, so the server reads no repository for a run it refuses. Empty
// when no account names branches.
export function commitOnBranches(
  input: Pick<RunDecisionInput, 'grant' | 'accounts' | 'catalog' | 'source' | 'readable'>
): string[] {
  const { grant, accounts, catalog, source, readable } = input
  if (source.type !== 'ref' || !mayRun(grant) || !matchesAnyRepo(grant.repos, source.repo) || !readable(source.repo)) {
    return []
  }
  const branches = new Set<string>()
  for (const account of accounts) {
    const rules = Object.prototype.hasOwnProperty.call(catalog, account) ? catalog[account] : undefined
    if (accountLevel(grant, account) !== undefined && rules?.commitOn) {
      rules.commitOn.forEach((branch) => branches.add(branch))
    }
  }
  return [...branches]
}

// An account with `commitOn` takes a run only when the commit is on one of its branches. A check
// that failed or was not made refuses too: it never passes for want of an answer.
function commitOnProblem(
  account: string,
  branches: string[],
  onBranches: RunDecisionInput['onBranches']
): { status: 403 | 409; error: string } | undefined {
  const checks = branches.map((branch) => onBranches?.[branch])
  if (checks.includes(true)) {
    return undefined
  }
  const reason = checks.find((check) => typeof check === 'string')
  if (reason !== undefined || checks.includes(undefined)) {
    const why = reason ?? 'the server could not check the branch'
    return {
      status: 409,
      error: `the commit of the run could not be checked to be on ${branches.join(
        ', '
      )} for the account ${account}: ${why}`,
    }
  }
  return {
    status: 403,
    error: `the account ${account} is only used by runs from commits on ${branches.join(
      ', '
    )}, this commit is on none of them`,
  }
}

// The single place that decides what happens to a run that was submitted: it
// starts, waits for an approval, or is refused with the reason.
export function decideRun(input: RunDecisionInput): RunDecision {
  const { grant, accounts, catalog, source, approvable, readable } = input
  if (!mayRun(grant)) {
    return { type: 'refuse', status: 403, error: 'you are not entitled to run anything on this server' }
  }
  if (source.type === 'upload') {
    return {
      type: 'refuse',
      status: 501,
      error: 'runs from an upload are not supported by this server yet, use a git ref',
    }
  }
  if (source.type === 'sandbox' && grant.sandboxes.length === 0) {
    return { type: 'refuse', status: 403, error: 'you are not entitled to keep sandboxes on this server' }
  }
  // runs on a sandbox: the repositories and branches in the `sandboxes` of the entitlements
  const repoProblem =
    source.type === 'sandbox'
      ? checkSandbox(grant, source.repo, source.branch, readable, 'run on a sandbox of')
      : checkRepo(grant.repos, source.repo, readable, 'run from')
  if (repoProblem) {
    return { type: 'refuse', ...repoProblem }
  }
  const request: string[] = []
  for (const account of accounts) {
    const level = accountLevel(grant, account)
    if (level === undefined) {
      return { type: 'refuse', status: 403, error: `you may not use the account ${account}, it needs use or request` }
    }
    const rules = Object.prototype.hasOwnProperty.call(catalog, account) ? catalog[account] : undefined
    // a sandbox holds changes nobody reviewed: an account takes its runs only when it says so
    const sources = rules?.source ?? ['ref', 'upload']
    if (!sources.includes(source.type)) {
      return { type: 'refuse', status: 403, error: `the account ${account} is not used by runs from ${source.type}` }
    }
    if (rules?.refs && source.type === 'ref') {
      if (COMMIT.test(source.ref) || !matchesRef(rules.refs, source.ref)) {
        return {
          type: 'refuse',
          status: 403,
          error: `the account ${account} is only used by runs from ${rules.refs.join(', ')}`,
        }
      }
    }
    // the config takes `commitOn` only with `source: [ref]`, so this run is from a ref and has a commit
    if (rules?.commitOn && !input.commitPinned) {
      const problem = commitOnProblem(account, rules.commitOn, input.onBranches)
      if (problem) {
        return { type: 'refuse', ...problem }
      }
    }
    const entries = entriesOf(input.entries, account)
    const entryProblem = entriesRefusal(grant, catalog, account, entries)
    if (entryProblem) {
      return { type: 'refuse', status: 403, error: entryProblem }
    }
    if (level === 'request') {
      if (!approvable(account, entries)) {
        return { type: 'refuse', status: 409, error: `nobody can approve ${account}, no entitlement uses it` }
      }
      request.push(account)
    }
  }
  return request.length > 0 ? { type: 'approval', accounts: request } : { type: 'run' }
}
