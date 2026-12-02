import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { hashBundle } from '../remote/bundle'
import { FileProposalStore, ProposalRecord } from './proposal-store'
import type { Proposal } from './proposals'

const bundle = { entry: '.hammerkit.yaml', files: { '.hammerkit.yaml': 'tasks: {}' } }
const hash = hashBundle(bundle)
const hex = (c: string) => c.repeat(64)
// the name a record of `hash` is kept under: its hash with a dash for the colon
const fileName = `sha256-${hash.slice('sha256:'.length)}.json`

const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  hash,
  entry: '.hammerkit.yaml',
  tasks: ['build'],
  services: [],
  accounts: [],
  missing: [],
  plan: {},
  proposedBy: { iss: 'https://idp.corp', sub: 'agent' },
  createdAt: '2026-01-01T00:00:00.000Z',
  state: 'waiting',
  ...over,
})

const record = (over: Partial<Proposal> = {}): ProposalRecord => ({ proposal: proposal(over), bundle })

describe('FileProposalStore', () => {
  let root: string
  let directory: string
  let store: FileProposalStore
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-proposal-store-'))
    directory = join(root, 'proposals')
    store = new FileProposalStore(directory)
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const files = () => readdirSync(directory).sort()

  it('loads what was saved, with its files', async () => {
    await store.save(record())
    expect(await store.load()).toEqual({ records: [record()], skipped: [] })
  })

  it('replaces a record that is saved again', async () => {
    await store.save(record())
    await store.save(record({ state: 'rejected', reason: 'no' }))
    const { records } = await store.load()
    expect(records.map((r) => r.proposal.state)).toEqual(['rejected'])
    expect(files()).toEqual([fileName])
  })

  it('removes a file that was being written when the server stopped', async () => {
    await store.save(record())
    writeFileSync(join(directory, `${fileName}.123.abcdef.tmp`), '{')
    const { records, skipped } = await store.load()
    expect(records).toHaveLength(1)
    expect(skipped).toEqual([])
    expect(files()).toEqual([fileName])
  })

  it('skips a file that is not JSON, and loads the others', async () => {
    await store.save(record())
    writeFileSync(join(directory, `sha256-${hex('b')}.json`), '{not json')
    const { records, skipped } = await store.load()
    expect(records).toHaveLength(1)
    expect(skipped).toEqual([expect.stringContaining(`sha256-${hex('b')}.json`)])
  })

  it('skips a record kept under a name that is not its hash', async () => {
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, `sha256-${hex('c')}.json`), JSON.stringify(record()))
    const { records, skipped } = await store.load()
    expect(records).toEqual([])
    expect(skipped).toEqual([expect.stringContaining(`sha256-${hex('c')}.json`)])
  })

  it('skips a record whose shape is wrong, and says why', async () => {
    mkdirSync(directory, { recursive: true })
    // each under the name of its own hash, so only its shape is wrong
    const at = (c: string, over: Partial<Proposal> = {}) => proposal({ hash: `sha256:${hex(c)}`, ...over })
    const broken: [string, unknown][] = [
      ['d', { proposal: { ...at('d'), proposedBy: undefined } }],
      ['e', { proposal: at('e', { state: 'nope' as Proposal['state'] }) }],
      ['f', { proposal: at('f', { createdAt: 'yesterday' }) }],
      ['1', { proposal: at('1'), bundle: { entry: 'missing.yaml', files: {} } }],
    ]
    for (const [c, payload] of broken) {
      writeFileSync(join(directory, `sha256-${hex(c)}.json`), JSON.stringify(payload))
    }
    const { records, skipped } = await store.load()
    expect(records).toEqual([])
    expect(skipped).toHaveLength(broken.length)
  })

  it('keeps going when one record has a time that can not be read', async () => {
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      join(directory, `sha256-${hex('g')}.json`),
      JSON.stringify({ proposal: { ...proposal({ hash: `sha256:${hex('g')}` }), createdAt: 'nonsense' } })
    )
    await store.save(record({ createdAt: '2026-01-02T00:00:00.000Z' }))
    await expect(store.load()).resolves.toMatchObject({
      records: [expect.anything()],
      skipped: [expect.stringContaining(`sha256-${hex('g')}.json`)],
    })
  })

  it('removes what remove names', async () => {
    await store.save(record())
    await store.remove(hash)
    expect(await store.load()).toEqual({ records: [], skipped: [] })
  })

  it('keeps the directory private, also when it already exists', async () => {
    mkdirSync(directory, { recursive: true, mode: 0o755 })
    chmodSync(directory, 0o755)
    await store.save(record())
    // POSIX file modes do not exist on Windows
    if (process.platform !== 'win32') {
      expect(statSync(directory).mode & 0o777).toBe(0o700)
    }
  })

  it('writes each file private', async () => {
    await store.save(record())
    const [name] = files()
    if (process.platform !== 'win32') {
      expect(statSync(join(directory, name)).mode & 0o777).toBe(0o600)
    }
  })
})
