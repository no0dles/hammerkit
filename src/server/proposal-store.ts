import { mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { Bundle, HASH_PATTERN } from '../remote/bundle'
import type { Proposal } from './proposals'

export interface ProposalRecord {
  proposal: Proposal
  // of a proposal that waits: its files, so whoever approves it publishes them
  bundle?: Bundle
}

// Where the proposals are kept so a restart does not lose what waits for an approval, nor
// the rejections that start a cooldown.
export interface ProposalStore {
  save(record: ProposalRecord): Promise<void>
  remove(hash: string): Promise<void>
  load(): Promise<{ records: ProposalRecord[]; skipped: string[] }>
}

const fileOf = (hash: string) => `${hash.replace(':', '-')}.json`

/**
 * One file per proposal, written to a temporary file and renamed, as the run records are.
 * Only the user of the server can read the files, they hold the files of the versions.
 */
export class FileProposalStore implements ProposalStore {
  constructor(private readonly directory: string) {}

  async save(record: ProposalRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const file = join(this.directory, fileOf(record.proposal.hash))
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
    await rename(temporary, file)
  }

  async remove(hash: string): Promise<void> {
    await rm(join(this.directory, fileOf(hash)), { force: true })
  }

  async load(): Promise<{ records: ProposalRecord[]; skipped: string[] }> {
    const records: ProposalRecord[] = []
    const skipped: string[] = []
    let names: string[]
    try {
      names = await readdir(this.directory)
    } catch {
      return { records, skipped }
    }
    for (const name of names) {
      if (!name.endsWith('.json')) {
        // a record that was being written when the server stopped
        if (name.endsWith('.tmp')) {
          await rm(join(this.directory, name), { force: true })
        }
        continue
      }
      try {
        const record = JSON.parse(await readFile(join(this.directory, name), 'utf8')) as ProposalRecord
        const hash = record.proposal?.hash
        if (typeof hash !== 'string' || !HASH_PATTERN.test(hash) || fileOf(hash) !== name) {
          throw new Error('not a proposal record')
        }
        records.push(record)
      } catch {
        skipped.push(name)
      }
    }
    records.sort((a, b) => a.proposal.createdAt.localeCompare(b.proposal.createdAt))
    return { records, skipped }
  }
}
