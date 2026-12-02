import { mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { vi } from 'vitest'
import { Bundle, hashBundle } from '../remote/bundle'
import { DefinitionVersion } from './definitions'
import { FileProposalStore, ProposalRecord, ProposalStore } from './proposal-store'
import { DefinitionError } from './plan'
import { CooldownError, Proposal, ProposalError, ProposalRegistry } from './proposals'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const version = (hash = 'sha256:' + 'a'.repeat(64)): DefinitionVersion => ({
  hash,
  entry: '.hammerkit.yaml',
  publishedAt: new Date().toISOString(),
  publishedBy: { iss: 'https://idp.corp', sub: 'agent' },
  tasks: ['build'],
  services: [],
})
const bundle: Bundle = { entry: '.hammerkit.yaml', files: { '.hammerkit.yaml': 'tasks: {}' } }
// the hash the bundle really has: a restart checks the files against it
const real = hashBundle(bundle)
const hashOf = (c: string) => 'sha256:' + c.repeat(64)
const person = (sub: string) => ({ iss: 'https://idp.corp', sub })
const may = (allowed: boolean) => () => allowed

// a proposal as the store keeps it
const proposalOf = (hash: string, over: Partial<Proposal> = {}): Proposal => ({
  hash,
  entry: '.hammerkit.yaml',
  tasks: ['build'],
  services: [],
  accounts: [],
  missing: [],
  plan: {},
  proposedBy: person('agent'),
  createdAt: '2026-01-01T00:00:00.000Z',
  state: 'waiting',
  ...over,
})

// a store that keeps what it is given, as a disk does across a restart of the server
const keptBy = (): ProposalStore => {
  const records = new Map<string, ProposalRecord>()
  return {
    async save(record) {
      records.set(record.proposal.hash, structuredClone(record))
    },
    async remove(hash) {
      records.delete(hash)
    },
    async load() {
      return { records: [...records.values()].map((record) => structuredClone(record)), skipped: [] }
    },
  }
}

describe('ProposalRegistry', () => {
  it('holds a proposed version and tells what it is', () => {
    const registry = new ProposalRegistry()
    const { proposal, created } = registry.propose(version(), bundle, person('agent'))
    expect(created).toBe(true)
    expect(proposal).toMatchObject({
      hash: version().hash,
      state: 'waiting',
      proposedBy: person('agent'),
      tasks: ['build'],
    })
    // no time limit unless the server sets one
    expect(proposal.expiresAt).toBeUndefined()
    expect(registry.waiting()).toHaveLength(1)
    expect(registry.get(version().hash)?.state).toBe('waiting')
    expect(registry.bundle(version().hash)).toEqual(bundle)
    registry.close()
  })

  it('does not hold the same version twice', () => {
    const registry = new ProposalRegistry()
    registry.propose(version(), bundle, person('agent'))
    const again = registry.propose(version(), bundle, person('other'))
    expect(again.created).toBe(false)
    expect(again.proposal.proposedBy).toEqual(person('agent'))
    expect(registry.waiting()).toHaveLength(1)
    registry.close()
  })

  it('publishes the files before it calls a proposal approved', async () => {
    const registry = new ProposalRegistry()
    registry.propose(version(), bundle, person('agent'))
    const published: Bundle[] = []
    const result = await registry.decide(person('dev'), version().hash, 'approved', may(true), async (b) => {
      expect(registry.get(version().hash)?.state).toBe('waiting')
      published.push(b)
    })
    expect(result).toMatchObject({ status: 'ok', proposal: { state: 'approved', decidedBy: person('dev') } })
    expect(published).toEqual([bundle])
    expect(registry.waiting()).toEqual([])
    // the files are not kept once it is decided
    expect(registry.bundle(version().hash)).toBeUndefined()
    expect(await registry.decide(person('dev'), version().hash, 'rejected', may(true), async () => {})).toEqual({
      status: 'not-waiting',
      state: 'approved',
    })
    registry.close()
  })

  it('stays waiting when the files can not be published', async () => {
    const registry = new ProposalRegistry()
    registry.propose(version(), bundle, person('agent'))
    await expect(
      registry.decide(person('dev'), version().hash, 'approved', may(true), async () => {
        throw new Error('disk full')
      })
    ).rejects.toThrow('disk full')
    expect(registry.get(version().hash)?.state).toBe('waiting')
    registry.close()
  })

  it('drops a rejected version with the reason', async () => {
    const registry = new ProposalRegistry()
    registry.propose(version(), bundle, person('agent'))
    const publish = vi.fn()
    const result = await registry.decide(person('dev'), version().hash, 'rejected', may(true), publish, 'no')
    expect(result).toMatchObject({ status: 'ok', proposal: { state: 'rejected', reason: 'no' } })
    expect(publish).not.toHaveBeenCalled()
    // the same version can be proposed again
    expect(registry.propose(version(), bundle, person('agent')).created).toBe(true)
    registry.close()
  })

  it('lets nobody decide on their own proposal, nor without the permission', async () => {
    const registry = new ProposalRegistry()
    registry.propose(version(), bundle, person('agent'))
    const publish = vi.fn()
    expect(await registry.decide(person('agent'), version().hash, 'approved', may(true), publish)).toEqual({
      status: 'own-proposal',
    })
    expect(await registry.decide(person('dev'), version().hash, 'approved', may(false), publish)).toEqual({
      status: 'not-found',
    })
    expect(await registry.decide(person('dev'), 'sha256:' + 'b'.repeat(64), 'approved', may(true), publish)).toEqual({
      status: 'not-found',
    })
    expect(publish).not.toHaveBeenCalled()
    expect(registry.get(version().hash)?.state).toBe('waiting')
    registry.close()
  })

  it('expires a proposal nobody decided on', async () => {
    const registry = new ProposalRegistry({ timeout: 20 })
    registry.propose(version(), bundle, person('agent'))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(registry.get(version().hash)?.state).toBe('expired')
    expect(registry.bundle(version().hash)).toBeUndefined()
    expect(await registry.decide(person('dev'), version().hash, 'approved', may(true), async () => {})).toMatchObject({
      status: 'not-waiting',
      state: 'expired',
    })
    registry.close()
  })

  it('only holds so many, and forgets the oldest decided ones', async () => {
    const registry = new ProposalRegistry({ maxWaiting: 2, keep: 1 })
    const hash = hashOf
    registry.propose(version(hash('a')), bundle, person('agent'))
    registry.propose(version(hash('b')), bundle, person('agent'))
    expect(() => registry.propose(version(hash('c')), bundle, person('agent'))).toThrow(ProposalError)
    await registry.decide(person('dev'), hash('a'), 'rejected', may(true), async () => {})
    registry.propose(version(hash('c')), bundle, person('agent'))
    await registry.decide(person('dev'), hash('b'), 'rejected', may(true), async () => {})
    registry.propose(version(hash('d')), bundle, person('agent'))
    expect(registry.get(hash('a'))).toBeUndefined()
    expect(registry.get(hash('b'))?.state).toBe('rejected')
    registry.close()
  })

  describe('cooldown', () => {
    const reject = (registry: ProposalRegistry, h: string) =>
      registry.decide(person('dev'), h, 'rejected', may(true), async () => {})

    it('keeps who was turned down, and nobody the same version, from proposing again at once', async () => {
      let now = Date.parse('2026-01-01T00:00:00Z')
      const registry = new ProposalRegistry({ cooldown: 600_000, now: () => now })
      registry.propose(version(hashOf('a')), bundle, person('agent'))
      await reject(registry, hashOf('a'))

      now += 60_000
      expect(() => registry.propose(version(hashOf('a')), bundle, person('agent'))).toThrow(CooldownError)
      expect(() => registry.propose(version(hashOf('b')), bundle, person('agent'))).toThrow(/propose again in 9m/)
      // somebody else with another version is not held back
      expect(() => registry.propose(version(hashOf('b')), bundle, person('other'))).not.toThrow()
      expect(() => registry.propose(version(hashOf('a')), bundle, person('other'))).toThrow(CooldownError)

      now += 600_000
      expect(() => registry.propose(version(hashOf('a')), bundle, person('agent'))).not.toThrow()
      registry.close()
    })
  })

  it('refuses proposals when it is closed', () => {
    const registry = new ProposalRegistry()
    registry.close()
    expect(() => registry.propose(version(), bundle, person('agent'))).toThrow('shutting down')
  })
})

describe('ProposalRegistry per proposer', () => {
  it('holds only so many of one proposer, and lets the others propose', () => {
    const registry = new ProposalRegistry({ maxWaitingPerProposer: 2 })
    registry.propose(version(hashOf('a')), bundle, person('agent'))
    registry.propose(version(hashOf('b')), bundle, person('agent'))
    expect(() => registry.propose(version(hashOf('c')), bundle, person('agent'))).toThrow(/at most 2/)
    expect(() => registry.propose(version(hashOf('c')), bundle, person('other'))).not.toThrow()
    registry.close()
  })

  it('counts only the proposals that wait', async () => {
    const registry = new ProposalRegistry({ maxWaitingPerProposer: 1 })
    registry.propose(version(hashOf('a')), bundle, person('agent'))
    expect(() => registry.propose(version(hashOf('b')), bundle, person('agent'))).toThrow(ProposalError)
    await registry.decide(person('dev'), hashOf('a'), 'rejected', may(true), async () => {})
    expect(() => registry.propose(version(hashOf('b')), bundle, person('agent'))).not.toThrow()
    registry.close()
  })

  it('allows ten waiting by one proposer by default', () => {
    const registry = new ProposalRegistry()
    for (const c of 'abcdefghij') {
      registry.propose(version(hashOf(c)), bundle, person('agent'))
    }
    expect(() => registry.propose(version(hashOf('k')), bundle, person('agent'))).toThrow(/at most 10/)
    registry.close()
  })
})

describe('ProposalRegistry expiry', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not expire a proposal nobody decides on when no timeout is set', () => {
    const registry = new ProposalRegistry()
    registry.propose(version(), bundle, person('agent'))
    vi.advanceTimersByTime(5 * 365 * DAY)
    expect(registry.get(version().hash)).toMatchObject({ state: 'waiting' })
    expect(registry.get(version().hash)?.expiresAt).toBeUndefined()
    registry.close()
  })

  it('expires a proposal at its timeout, also when the timeout is longer than a timer can wait', () => {
    const registry = new ProposalRegistry({ timeout: 30 * DAY })
    const { proposal } = registry.propose(version(), bundle, person('agent'))
    expect(Date.parse(proposal.expiresAt as string) - Date.now()).toBe(30 * DAY)
    vi.advanceTimersByTime(25 * DAY)
    expect(registry.get(version().hash)?.state).toBe('waiting')
    vi.advanceTimersByTime(5 * DAY)
    expect(registry.get(version().hash)?.state).toBe('expired')
    registry.close()
  })
})

describe('ProposalRegistry restart', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:00Z') })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const hash = real

  it('keeps what waits with its files, so whoever decides can still approve it', async () => {
    const store = keptBy()
    const first = new ProposalRegistry({ store, timeout: HOUR })
    await first.restore()
    first.propose(version(hash), bundle, person('agent'))
    await first.flush()
    first.close()

    const second = new ProposalRegistry({ store, timeout: HOUR })
    await second.restore()
    expect(second.waiting().map((proposal) => proposal.hash)).toEqual([hash])
    expect(second.bundle(hash)).toEqual(bundle)
    const published: Bundle[] = []
    expect(
      await second.decide(person('dev'), hash, 'approved', may(true), async (b) => {
        published.push(b)
      })
    ).toMatchObject({ status: 'ok', proposal: { state: 'approved', decidedBy: person('dev') } })
    expect(published).toEqual([bundle])
    await second.flush()
    second.close()
  })

  it('keeps the expiry of what waits, so it expires at the same time after a restart', async () => {
    const store = keptBy()
    const first = new ProposalRegistry({ store, timeout: HOUR })
    await first.restore()
    const { proposal } = first.propose(version(hash), bundle, person('agent'))
    await first.flush()
    first.close()

    vi.advanceTimersByTime(30 * MINUTE)
    const second = new ProposalRegistry({ store, timeout: HOUR })
    await second.restore()
    expect(second.get(hash)).toMatchObject({ state: 'waiting', expiresAt: proposal.expiresAt })
    vi.advanceTimersByTime(30 * MINUTE)
    expect(second.get(hash)).toMatchObject({ state: 'expired', decidedAt: proposal.expiresAt })
    expect(second.bundle(hash)).toBeUndefined()
    await second.flush()
    second.close()
  })

  it('expires what ran out of time while the server was down', async () => {
    const store = keptBy()
    const first = new ProposalRegistry({ store, timeout: HOUR })
    await first.restore()
    const { proposal } = first.propose(version(hash), bundle, person('agent'))
    await first.flush()
    first.close()

    vi.advanceTimersByTime(2 * HOUR)
    const second = new ProposalRegistry({ store, timeout: HOUR })
    await second.restore()
    expect(second.get(hash)).toMatchObject({ state: 'expired', decidedAt: proposal.expiresAt })
    expect(second.waiting()).toEqual([])
    await second.flush()
    second.close()
  })

  it('keeps a rejection and its cooldown through a restart', async () => {
    const store = keptBy()
    const first = new ProposalRegistry({ store, cooldown: 10 * MINUTE })
    await first.restore()
    first.propose(version(hash), bundle, person('agent'))
    await first.decide(person('dev'), hash, 'rejected', may(true), async () => undefined, 'no')
    await first.flush()
    first.close()

    vi.advanceTimersByTime(MINUTE)
    const second = new ProposalRegistry({ store, cooldown: 10 * MINUTE })
    await second.restore()
    expect(second.get(hash)).toMatchObject({ state: 'rejected', reason: 'no' })
    expect(() => second.propose(version(hash), bundle, person('agent'))).toThrow(/propose again in 9m/)
    vi.advanceTimersByTime(9 * MINUTE)
    expect(() => second.propose(version(hash), bundle, person('agent'))).not.toThrow()
    await second.flush()
    second.close()
  })

  it('restores a proposal without a time limit, and it can still be approved', async () => {
    const store = keptBy()
    const first = new ProposalRegistry({ store })
    await first.restore()
    first.propose(version(hash), bundle, person('agent'))
    await first.flush()
    first.close()

    vi.advanceTimersByTime(365 * DAY)
    const second = new ProposalRegistry({ store })
    await second.restore()
    expect(second.get(hash)).toMatchObject({ state: 'waiting' })
    expect(second.get(hash)?.expiresAt).toBeUndefined()
    expect(await second.decide(person('dev'), hash, 'approved', may(true), async () => undefined)).toMatchObject({
      status: 'ok',
      proposal: { state: 'approved' },
    })
    await second.flush()
    second.close()
  })

  it('expires a waiting proposal with an expiry it can not read, at once', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash, { expiresAt: 'soon' }), bundle })
    const registry = new ProposalRegistry({ store, timeout: HOUR })
    await registry.restore()
    expect(registry.get(hash)).toMatchObject({ state: 'expired' })
    expect(registry.waiting()).toEqual([])
    await registry.flush()
    registry.close()
  })

  it('expires a waiting proposal that has no files to publish', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash) })
    const registry = new ProposalRegistry({ store, timeout: HOUR })
    await registry.restore()
    expect(registry.get(hash)).toMatchObject({ state: 'expired' })
    expect(registry.waiting()).toEqual([])
    await registry.flush()
    registry.close()
  })

  it('drops a waiting record whose files are not the version it names, and logs it', async () => {
    const store = keptBy()
    await store.save({
      proposal: proposalOf(hash),
      bundle: { entry: '.hammerkit.yaml', files: { '.hammerkit.yaml': 'tasks: { other: {} }\n' } },
    })
    const log = vi.fn()
    const registry = new ProposalRegistry({ store, log })
    await registry.restore()
    expect(registry.get(hash)).toBeUndefined()
    expect(registry.waiting()).toEqual([])
    expect(log).toHaveBeenCalledWith(expect.stringContaining(hash))
    registry.close()
  })

  it('logs what it can not read back, and keeps going', async () => {
    const store: ProposalStore = {
      ...keptBy(),
      load: async () => ({ records: [], skipped: ['sha256-bad.json: not a proposal record'] }),
    }
    const log = vi.fn()
    const registry = new ProposalRegistry({ store, log })
    await registry.restore()
    expect(log).toHaveBeenCalledWith(expect.stringContaining('sha256-bad.json'))
    expect(registry.all()).toEqual([])
    registry.close()
  })

  it('reads the files again after a restart, so what is approved is what the files say now', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash, { plan: { old: {} as any } }), bundle })
    const prepare = vi.fn(async () => ({ ...version(hash), plan: { build: {} as any } }))
    const registry = new ProposalRegistry({ store, prepare })
    await registry.restore()
    expect(prepare).toHaveBeenCalledWith(bundle)
    expect(registry.get(hash)?.plan).toEqual({ build: {} })
    await registry.flush()
    registry.close()
  })

  it('expires a proposal whose files are refused after a restart, with the reason', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash), bundle })
    const registry = new ProposalRegistry({
      store,
      prepare: async () => {
        throw new DefinitionError('the build file names a source the server does not have')
      },
    })
    await registry.restore()
    expect(registry.get(hash)).toMatchObject({
      state: 'expired',
      reason: expect.stringContaining('does not load after a restart'),
    })
    await registry.flush()
    registry.close()
  })

  it('keeps a proposal waiting when its files can not be read for now, and reads them again on a decision', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash, { plan: { old: {} as any } }), bundle })
    let reading = false
    const prepare = vi.fn(async () => {
      if (!reading) {
        throw new Error('the disk is busy')
      }
      return { ...version(hash), plan: { build: {} as any } }
    })
    const log = vi.fn()
    const registry = new ProposalRegistry({ store, prepare, log })
    await registry.restore()
    expect(registry.get(hash)?.state).toBe('waiting')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('the disk is busy'))

    reading = true
    const published = vi.fn(async () => undefined)
    expect(await registry.decide(person('dev'), hash, 'approved', may(true), published)).toMatchObject({
      status: 'ok',
      proposal: { state: 'approved' },
    })
    expect(published).toHaveBeenCalledTimes(1)
    await registry.flush()
    registry.close()
  })

  it('does not publish a proposal whose files it can not read, and says so', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash), bundle })
    const prepare = vi.fn(async () => {
      throw new Error('the disk is busy')
    })
    const registry = new ProposalRegistry({ store, prepare, log: vi.fn() })
    await registry.restore()
    const published = vi.fn(async () => undefined)
    expect(await registry.decide(person('dev'), hash, 'approved', may(true), published)).toMatchObject({
      status: 'unreadable',
    })
    expect(published).not.toHaveBeenCalled()
    expect(registry.get(hash)?.state).toBe('waiting')
    registry.close()
  })

  it('expires a proposal whose files are refused when a decision reads them', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash), bundle })
    let reading = true
    const registry = new ProposalRegistry({
      store,
      prepare: async () => {
        if (reading) {
          throw new Error('the disk is busy')
        }
        throw new DefinitionError('the build file names a source the server does not have')
      },
      log: vi.fn(),
    })
    await registry.restore()
    reading = false
    const published = vi.fn(async () => undefined)
    expect(await registry.decide(person('dev'), hash, 'approved', may(true), published)).toEqual({
      status: 'not-waiting',
      state: 'expired',
    })
    expect(published).not.toHaveBeenCalled()
    await registry.flush()
    registry.close()
  })

  it('takes the accounts the files use as missing after a restart, so the approver has to use them', async () => {
    const store = keptBy()
    await store.save({ proposal: proposalOf(hash, { accounts: [], missing: [] }), bundle })
    const registry = new ProposalRegistry({
      store,
      prepare: async () => ({ ...version(hash), accounts: ['prod'] }),
    })
    await registry.restore()
    expect(registry.get(hash)).toMatchObject({ accounts: ['prod'], missing: ['prod'] })
    registry.close()
  })

  it('keeps a decision in memory when it can not be written, and logs it', async () => {
    const inner = keptBy()
    let failing = false
    const store: ProposalStore = {
      ...inner,
      save: async (record) => {
        if (failing) {
          throw new Error('disk full')
        }
        await inner.save(record)
      },
    }
    const log = vi.fn()
    const registry = new ProposalRegistry({ store, log })
    await registry.restore()
    registry.propose(version(hash), bundle, person('agent'))
    await registry.flush()
    failing = true
    expect(await registry.decide(person('dev'), hash, 'approved', may(true), async () => undefined)).toMatchObject({
      status: 'ok',
      proposal: { state: 'approved' },
    })
    await registry.flush()
    expect(registry.get(hash)?.state).toBe('approved')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('was not written'))
    registry.close()
  })
})

describe('ProposalRegistry on disk', () => {
  let directory: string
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'hammerkit-proposals-'))
  })
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true })
  })

  it('takes back what waits, with its files, through the store on disk', async () => {
    const store = new FileProposalStore(join(directory, 'proposals'))
    const first = new ProposalRegistry({ store })
    await first.restore()
    first.propose(version(real), bundle, person('agent'))
    await first.flush()
    first.close()

    const second = new ProposalRegistry({ store })
    await second.restore()
    expect(second.waiting().map((proposal) => proposal.hash)).toEqual([real])
    const published: Bundle[] = []
    expect(
      await second.decide(person('dev'), real, 'approved', may(true), async (b) => {
        published.push(b)
      })
    ).toMatchObject({ status: 'ok', proposal: { state: 'approved' } })
    expect(published).toEqual([bundle])
    await second.flush()
    second.close()
  })

  it('removes the records beyond keep when it takes them back', async () => {
    const store = new FileProposalStore(join(directory, 'proposals'))
    const decided = [
      ['a', '2026-01-01T00:00:00.000Z'],
      ['b', '2026-01-02T00:00:00.000Z'],
      ['c', '2026-01-03T00:00:00.000Z'],
    ]
    for (const [c, createdAt] of decided) {
      await store.save({ proposal: proposalOf(hashOf(c), { state: 'rejected', createdAt }) })
    }
    const registry = new ProposalRegistry({ store, keep: 1 })
    await registry.restore()
    await registry.flush()
    expect(registry.all().map((proposal) => proposal.hash)).toEqual([hashOf('c')])
    expect(readdirSync(join(directory, 'proposals'))).toEqual([`sha256-${'c'.repeat(64)}.json`])
    registry.close()
  })
})
