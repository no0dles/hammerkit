import { randomBytes } from 'crypto'
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { z, ZodError } from 'zod'
import { annotationsSchema, bundleSchema, Bundle, HASH_PATTERN } from '../remote/bundle'
import type { Proposal } from './proposals'

export interface ProposalRecord {
  proposal: Proposal
  // of a proposal that waits: its files, so whoever approves it publishes them
  bundle?: Bundle
}

// Where the proposals are kept so a restart does not lose what waits for an approval, nor
// the rejections that start a cooldown. What is skipped on load comes with why.
export interface ProposalStore {
  save(record: ProposalRecord): Promise<void>
  remove(hash: string): Promise<void>
  load(): Promise<{ records: ProposalRecord[]; skipped: string[] }>
}

const identitySchema = z.object({ iss: z.string(), sub: z.string() })
const timeSchema = z.string().refine((value) => Number.isFinite(Date.parse(value)), 'expected a time')

// what is kept of a proposal: the fields of Proposal, checked before the server acts on them
const proposalSchema = z.object({
  hash: z.string().regex(HASH_PATTERN, 'expected a hash of a build file'),
  entry: z.string(),
  tasks: z.array(z.string()),
  services: z.array(z.string()),
  accounts: z.array(z.string()),
  missing: z.array(z.string()),
  plan: z.record(z.unknown()),
  annotations: annotationsSchema.optional(),
  proposedBy: identitySchema,
  createdAt: timeSchema,
  expiresAt: timeSchema.optional(),
  state: z.enum(['waiting', 'approved', 'rejected', 'expired']),
  decidedBy: identitySchema.optional(),
  decidedAt: timeSchema.optional(),
  reason: z.string().optional(),
})

const recordSchema = z.object({ proposal: proposalSchema, bundle: bundleSchema.optional() })

const fileOf = (hash: string) => `${hash.replace(':', '-')}.json`

// what a record that can not be read is skipped for, in a few words
const reasonOf = (e: unknown): string => {
  if (e instanceof ZodError) {
    const issue = e.issues[0]
    return `${issue.path.join('.') || 'record'} ${issue.message}`
  }
  return e instanceof Error ? e.message : String(e)
}

/**
 * One file per proposal, written to a temporary file and renamed, as the run records are.
 * Only the user of the server can read the files, they hold the files of the versions.
 */
export class FileProposalStore implements ProposalStore {
  constructor(private readonly directory: string) {}

  async save(record: ProposalRecord): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    // also a directory that was made before, with other permissions
    await chmod(this.directory, 0o700)
    const file = join(this.directory, fileOf(record.proposal.hash))
    const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`
    await writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' })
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
        const record = recordSchema.parse(JSON.parse(await readFile(join(this.directory, name), 'utf8')))
        if (fileOf(record.proposal.hash) !== name) {
          throw new Error('the name is not the hash of the record')
        }
        records.push(record as ProposalRecord)
      } catch (e) {
        skipped.push(`${name}: ${reasonOf(e)}`)
      }
    }
    // the times were checked, so this order is the order they were made in
    records.sort((a, b) => Date.parse(a.proposal.createdAt) - Date.parse(b.proposal.createdAt))
    return { records, skipped }
  }
}
