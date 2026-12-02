import { vi } from 'vitest'
import { Bundle } from '../remote/bundle'
import { DefinitionVersion } from './definitions'
import { CooldownError, ProposalError, ProposalRegistry } from './proposals'
import { ProposalRecord, ProposalStore } from './proposal-store'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// a store that keeps what it is given, as a disk does across a restart of the server
const keptBy = () => {
  const records = new Map<string, ProposalRecord>()
  const store: ProposalStore = {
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
  return store
}

const version = (hash = 'sha256:' + 'a'.repeat(64)): DefinitionVersion => ({
  hash,
  entry: '.hammerkit.yaml',
  publishedAt: new Date().toISOString(),
  publishedBy: { iss: 'https://idp.corp', sub: 'agent' },
  tasks: ['build'],
  services: [],
})
const bundle: Bundle = { entry: '.hammerkit.yaml', files: { '.hammerkit.yaml': 'tasks: {}' } }
const person = (sub: string) => ({ iss: 'https://idp.corp', sub })
const may = (allowed: boolean) => () => allowed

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
    const hash = (c: string) => 'sha256:' + c.repeat(64)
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
    const hash = (c: string) => 'sha256:' + c.repeat(64)
    const reject = (registry: ProposalRegistry, h: string) =>
      registry.decide(person('dev'), h, 'rejected', may(true), async () => {})

    it('keeps who was turned down, and nobody the same version, from proposing again at once', async () => {
      let now = Date.parse('2026-01-01T00:00:00Z')
      const registry = new ProposalRegistry({ cooldown: 600_000, now: () => now })
      registry.propose(version(hash('a')), bundle, person('agent'))
      await reject(registry, hash('a'))

      now += 60_000
      expect(() => registry.propose(version(hash('a')), bundle, person('agent'))).toThrow(CooldownError)
      expect(() => registry.propose(version(hash('b')), bundle, person('agent'))).toThrow(/propose again in 9m/)
      // somebody else with another version is not held back
      expect(() => registry.propose(version(hash('b')), bundle, person('other'))).not.toThrow()
      expect(() => registry.propose(version(hash('a')), bundle, person('other'))).toThrow(CooldownError)

      now += 600_000
      expect(() => registry.propose(version(hash('a')), bundle, person('agent'))).not.toThrow()
      registry.close()
    })
  })

  it('refuses proposals when it is closed', () => {
    const registry = new ProposalRegistry()
    registry.close()
    expect(() => registry.propose(version(), bundle, person('agent'))).toThrow('shutting down')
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

  const hash = version().hash

  it('keeps what waits with its files, so whoever decides can still approve it', async () => {
    const store = keptBy()
    const first = new ProposalRegistry({ store, timeout: HOUR })
    await first.restore()
    first.propose(version(), bundle, person('agent'))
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
    const { proposal } = first.propose(version(), bundle, person('agent'))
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
    const { proposal } = first.propose(version(), bundle, person('agent'))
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
    first.propose(version(), bundle, person('agent'))
    await first.decide(person('dev'), hash, 'rejected', may(true), async () => undefined, 'no')
    await first.flush()
    first.close()

    vi.advanceTimersByTime(MINUTE)
    const second = new ProposalRegistry({ store, cooldown: 10 * MINUTE })
    await second.restore()
    expect(second.get(hash)).toMatchObject({ state: 'rejected', reason: 'no' })
    expect(() => second.propose(version(), bundle, person('agent'))).toThrow(/propose again in 9m/)
    vi.advanceTimersByTime(9 * MINUTE)
    expect(() => second.propose(version(), bundle, person('agent'))).not.toThrow()
    await second.flush()
    second.close()
  })
})
