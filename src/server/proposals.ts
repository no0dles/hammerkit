import { Annotations, Bundle, hashBundle } from '../remote/bundle'
import { DefinitionVersion, TaskPlan } from './definitions'
import { DefinitionError } from './plan'
import { Principal } from './oauth'
import type { ProposalStore } from './proposal-store'
import { setLongTimeout } from '../utils/long-timer'
import { formatDuration } from '../utils/units'

type Identity = { iss: string; sub: string }

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const sameWho = (a: Identity, b: Identity) => a.iss === b.iss && a.sub === b.sub

// what the files say of a version, as a proposal keeps it; the annotations are the
// proposer's and not part of the hash, so a restart keeps them as they were. Every account
// the files use is missing: who proposed them is not known from the files, so whoever
// approves has to use all of them
const fieldsOf = (version: DefinitionVersion) => ({
  entry: version.entry,
  tasks: version.tasks,
  services: version.services,
  accounts: version.accounts ?? [],
  missing: version.accounts ?? [],
  plan: version.plan ?? {},
})

export type ProposalState = 'waiting' | 'approved' | 'rejected' | 'expired'

// A new version of a build file that somebody without the `publish` permission
// proposed. It can not run before someone who may publish approves it. Whoever
// decides reads it whole, its plan and its files: it is named by its hash only, so
// there is no earlier version it could be read against.
export interface Proposal {
  hash: string
  entry: string
  tasks: string[]
  services: string[]
  // every account the version uses
  accounts: string[]
  // the ones the proposer does not use: whoever approves has to use all of them,
  // besides being allowed to publish
  missing: string[]
  plan: Record<string, TaskPlan>
  // where the proposer says it comes from, kept when it is published
  annotations?: Annotations
  proposedBy: Identity
  createdAt: string
  // the proposal expires if it still waits then; none when the server sets no timeout
  expiresAt?: string
  state: ProposalState
  decidedBy?: Identity
  decidedAt?: string
  reason?: string
}

export type ProposalDecision =
  | { status: 'ok'; proposal: Proposal }
  // not one the caller may see or decide
  | { status: 'not-found' }
  | { status: 'own-proposal' }
  | { status: 'not-waiting'; state: ProposalState }
  // its files can not be read for now: nothing is published, and it can be decided later
  | { status: 'unreadable' }

// what reading the files of a proposal again gave: a refusal of the files will not change,
// any other failure may
type Reading = { state: 'ok' } | { state: 'refused'; reason: string } | { state: 'unavailable' }

export class ProposalError extends Error {
  // what the caller is told
  status: number = 503
}

// The caller proposes too soon after a rejection
export class CooldownError extends ProposalError {
  status = 429
}

interface Entry {
  proposal: Proposal
  // dropped once decided, the published version keeps it
  bundle?: Bundle
  // what cancels the expiry
  cancel?: () => void
  // its plan and accounts could not be read: it is not approvable until a read succeeds
  unread?: boolean
}

export interface ProposalOptions {
  // proposals that wait at the same time, more are refused
  maxWaiting?: number
  // proposals one proposer may have waiting at the same time, more are refused
  maxWaitingPerProposer?: number
  // reads the files of a waiting proposal again after a restart and before it is decided:
  // what whoever approves it reads is what the files say now (the server's own reading)
  prepare?: (bundle: Bundle) => Promise<DefinitionVersion>
  // how long one waits (ms); without it a proposal waits until somebody decides
  timeout?: number
  // decided proposals that are kept to be looked at
  keep?: number
  // after a rejection, the same caller can not propose anything, nor anybody the same
  // version, for this long (ms), so the people who decide are not asked again and again
  cooldown?: number
  // where the proposals are kept, so a restart takes them back (restore)
  store?: ProposalStore
  log?: (line: string) => void
  now?: () => number
}

// The proposals of the server. They are kept in the store when there is one, so a restart
// takes back what waits, with its expiry, and the rejections that still start a cooldown.
// Nothing in here is runnable.
export class ProposalRegistry {
  private readonly entries = new Map<string, Entry>()
  private readonly maxWaiting: number
  private readonly maxWaitingPerProposer: number
  private readonly timeout?: number
  private readonly keep: number
  private readonly cooldown: number
  private readonly now: () => number
  private closed = false
  // the writes of the store, one after the other
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly options: ProposalOptions = {}) {
    this.maxWaiting = options.maxWaiting ?? 100
    this.maxWaitingPerProposer = options.maxWaitingPerProposer ?? 10
    this.timeout = options.timeout
    this.keep = options.keep ?? 100
    this.cooldown = options.cooldown ?? 0
    this.now = options.now ?? Date.now
  }

  /**
   * Takes back the proposals of a previous start. What waited waits on until its expiry, the
   * one it had. Its files are read again now; if that is refused it expires, and if it fails
   * for now it waits and is read again before it is decided. One whose time ran out while the
   * server was down expires now, and one whose expiry can not be read expires too, as a
   * fail-safe.
   */
  async restore(): Promise<void> {
    const store = this.options.store
    if (!store) {
      return
    }
    const { records, skipped } = await store.load()
    skipped.forEach((entry) => this.options.log?.(`skip proposal record ${entry}`))
    // one reading of the clock for all of them
    const now = this.now()
    for (const { proposal, bundle } of records) {
      const entry: Entry = { proposal: { ...proposal } }
      this.entries.set(proposal.hash, entry)
      if (proposal.state !== 'waiting') {
        continue
      }
      if (!bundle) {
        // nothing to publish: it can not be approved, so it is over
        this.settle(entry, 'expired', undefined, undefined, now)
        continue
      }
      if (hashBundle(bundle) !== proposal.hash) {
        // not the version it names: nobody may approve these files as that one
        this.entries.delete(proposal.hash)
        this.options.log?.(`skip proposal ${proposal.hash}: its files are not that version`)
        continue
      }
      entry.bundle = bundle
      const reading = await this.reread(entry)
      if (reading.state === 'refused') {
        this.settle(entry, 'expired', undefined, `the build file does not load after a restart: ${reading.reason}`, now)
        continue
      }
      if (proposal.expiresAt === undefined) {
        continue
      }
      const expiresAt = Date.parse(proposal.expiresAt)
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        this.settle(entry, 'expired', undefined, undefined, Number.isFinite(expiresAt) ? expiresAt : now)
      } else {
        this.arm(entry, expiresAt - now)
      }
    }
    this.evict()
  }

  // Resolves once what was written so far is on disk.
  async flush(): Promise<void> {
    await this.writes
  }

  // Proposing what already waits is not an error and changes nothing.
  propose(
    version: DefinitionVersion,
    bundle: Bundle,
    proposer: Pick<Principal, 'iss' | 'sub'>,
    missing: string[] = []
  ): { proposal: Proposal; created: boolean } {
    if (this.closed) {
      throw new ProposalError('the server is shutting down')
    }
    const key = version.hash
    const existing = this.entries.get(key)
    if (existing && existing.proposal.state === 'waiting') {
      return { proposal: { ...existing.proposal }, created: false }
    }
    this.checkCooldown(version, proposer)
    const own = this.waiting().filter((waiting) => sameWho(waiting.proposedBy, proposer)).length
    if (own >= this.maxWaitingPerProposer) {
      throw new ProposalError(
        `you already have ${own} build file versions waiting for an approval, at most ${this.maxWaitingPerProposer} at a time`
      )
    }
    if (this.waiting().length >= this.maxWaiting) {
      throw new ProposalError('too many build file versions are waiting for an approval')
    }
    const createdAt = this.now()
    const proposal: Proposal = {
      hash: version.hash,
      entry: version.entry,
      tasks: version.tasks,
      services: version.services,
      accounts: version.accounts ?? [],
      missing,
      plan: version.plan ?? {},
      ...(version.annotations ? { annotations: { ...version.annotations } } : {}),
      proposedBy: { iss: proposer.iss, sub: proposer.sub },
      createdAt: new Date(createdAt).toISOString(),
      ...(this.timeout === undefined ? {} : { expiresAt: new Date(createdAt + this.timeout).toISOString() }),
      state: 'waiting',
    }
    const entry: Entry = { proposal, bundle }
    if (this.timeout !== undefined) {
      this.arm(entry, this.timeout)
    }
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.persist(entry)
    this.evict()
    return { proposal: { ...proposal }, created: true }
  }

  waiting(): Proposal[] {
    return [...this.entries.values()].filter((e) => e.proposal.state === 'waiting').map((e) => ({ ...e.proposal }))
  }

  // Everything kept, newest first.
  all(): Proposal[] {
    return [...this.entries.values()].map((e) => ({ ...e.proposal })).reverse()
  }

  get(hash: string): Proposal | undefined {
    const entry = this.entries.get(hash)
    return entry ? { ...entry.proposal } : undefined
  }

  // The files of one that still waits, for whoever decides on it.
  bundle(hash: string): Bundle | undefined {
    return this.entries.get(hash)?.bundle
  }

  // An approval reads the files again when they could not be read before, then publishes
  // them (`publish`), and only then is the proposal approved, so it never claims a version
  // that is not there. Nobody decides on their own proposal.
  async decide(
    decider: Pick<Principal, 'iss' | 'sub'>,
    hash: string,
    outcome: 'approved' | 'rejected',
    mayDecide: (proposal: Proposal) => boolean,
    publish: (bundle: Bundle) => Promise<void>,
    reason?: string
  ): Promise<ProposalDecision> {
    const entry = this.entries.get(hash)
    if (!entry || !mayDecide(entry.proposal)) {
      return { status: 'not-found' }
    }
    if (entry.proposal.proposedBy.iss === decider.iss && entry.proposal.proposedBy.sub === decider.sub) {
      return { status: 'own-proposal' }
    }
    if (entry.proposal.state !== 'waiting' || !entry.bundle) {
      return { status: 'not-waiting', state: entry.proposal.state }
    }
    if (entry.unread) {
      const reading = await this.reread(entry)
      if (reading.state === 'refused') {
        this.settle(entry, 'expired', undefined, `the build file does not load: ${reading.reason}`)
        return { status: 'not-waiting', state: 'expired' }
      }
      if (reading.state === 'unavailable') {
        return { status: 'unreadable' }
      }
      if (entry.proposal.state !== 'waiting') {
        return { status: 'not-waiting', state: entry.proposal.state }
      }
      this.persist(entry)
      // the accounts it needs may have changed with the files
      if (!mayDecide(entry.proposal)) {
        return { status: 'not-found' }
      }
    }
    if (outcome === 'approved') {
      await publish(entry.bundle)
      if (entry.proposal.state !== 'waiting') {
        return { status: 'not-waiting', state: entry.proposal.state }
      }
    }
    this.settle(entry, outcome, { iss: decider.iss, sub: decider.sub }, reason)
    return { status: 'ok', proposal: { ...entry.proposal } }
  }

  close(): void {
    this.closed = true
    for (const entry of this.entries.values()) {
      this.disarm(entry)
    }
  }

  // Reads the files of an entry again. A refusal (DefinitionError) is the files' own and does
  // not change; any other failure may, so the entry stays unread and waiting.
  private async reread(entry: Entry): Promise<Reading> {
    const prepare = this.options.prepare
    if (!prepare || !entry.bundle) {
      return { state: 'ok' }
    }
    try {
      entry.proposal = { ...entry.proposal, ...fieldsOf(await prepare(entry.bundle)) }
      entry.unread = false
      return { state: 'ok' }
    } catch (e) {
      if (e instanceof DefinitionError) {
        return { state: 'refused', reason: errorText(e) }
      }
      entry.unread = true
      this.options.log?.(`the files of proposal ${entry.proposal.hash} can not be read now: ${errorText(e)}`)
      return { state: 'unavailable' }
    }
  }

  private arm(entry: Entry, ms: number): void {
    entry.cancel = setLongTimeout(() => this.settle(entry, 'expired'), ms)
  }

  private disarm(entry: Entry): void {
    entry.cancel?.()
    entry.cancel = undefined
  }

  // `at` is when it was decided, the expiry for one that ran out while the server was down
  private settle(
    entry: Entry,
    state: Exclude<ProposalState, 'waiting'>,
    by?: Identity,
    reason?: string,
    at: number = this.now()
  ): void {
    if (entry.proposal.state !== 'waiting') {
      return
    }
    this.disarm(entry)
    entry.proposal.state = state
    entry.proposal.decidedAt = new Date(at).toISOString()
    if (by) {
      entry.proposal.decidedBy = by
    }
    if (reason) {
      entry.proposal.reason = reason
    }
    entry.bundle = undefined
    entry.unread = false
    this.persist(entry)
  }

  // Writes what the entry is now, after the writes before it. A write that fails is logged:
  // the decision stands in memory, and the proposal is lost only by a restart.
  private persist(entry: Entry): void {
    const store = this.options.store
    if (!store) {
      return
    }
    const record = { proposal: { ...entry.proposal }, ...(entry.bundle ? { bundle: entry.bundle } : {}) }
    this.writes = this.writes
      .then(() => store.save(record))
      .catch((e) => this.options.log?.(`the proposal ${record.proposal.hash} was not written: ${errorText(e)}`))
  }

  // A rejection is a no; a proposal that only ran out of time is not.
  private checkCooldown(version: DefinitionVersion, proposer: Pick<Principal, 'iss' | 'sub'>): void {
    if (this.cooldown <= 0) {
      return
    }
    for (const { proposal } of this.entries.values()) {
      if (proposal.state !== 'rejected') {
        continue
      }
      const left = Date.parse(proposal.decidedAt ?? '') + this.cooldown - this.now()
      const sameVersion = proposal.hash === version.hash
      const sameProposer = proposal.proposedBy.iss === proposer.iss && proposal.proposedBy.sub === proposer.sub
      if (left > 0 && (sameVersion || sameProposer)) {
        throw new CooldownError(
          `${sameVersion ? 'this version was' : 'a version you proposed was'} rejected, ` +
            `propose again in ${formatDuration(Math.ceil(left / 1000) * 1000)}`
        )
      }
    }
  }

  private evict(): void {
    const decided = [...this.entries.entries()].filter(([, e]) => e.proposal.state !== 'waiting')
    for (const [key] of decided.slice(0, Math.max(0, decided.length - this.keep))) {
      this.entries.delete(key)
      if (this.options.store) {
        this.remove(key)
      }
    }
  }

  private remove(hash: string): void {
    const store = this.options.store
    this.writes = this.writes
      .then(() => store?.remove(hash))
      .catch((e) => this.options.log?.(`the proposal ${hash} was not removed: ${errorText(e)}`))
  }
}
