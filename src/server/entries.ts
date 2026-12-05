import { matchesRef } from './repo'

// The entries of a server's secrets: `<provider>:<ref>` of a provider secret, written as `from:`
// writes it. A list of an account or an entitlement holds patterns of them, `<provider>:<pattern>`,
// matched as the `refs` of an account are (see matchesRef): `*` within one level of the ref, and a
// last `**` every level below. The provider is compared as written.

// `<provider>:<ref>`, where a provider starts with a letter
export const ENTRY = /^[A-Za-z][A-Za-z0-9_-]*:.+$/

export function splitEntry(entry: string): { provider: string; ref: string } {
  const colon = entry.indexOf(':')
  return { provider: entry.slice(0, colon), ref: entry.slice(colon + 1) }
}

// The ref without the scheme of a URI (`op://`): the `//` after it is no empty level
function refLevels(ref: string): string[] {
  return ref.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').split('/')
}

// A ref that could leave the entries of its account, or be read as an option of a command: an
// empty, `.` or `..` level, or one that starts with `-`. Such an entry is refused whenever its
// account has a list (see entryRefusal).
export function isRefRefused(ref: string): boolean {
  return ref.startsWith('-') || refLevels(ref).some((level) => level === '' || level === '.' || level === '..')
}

// Whether a pattern of a list can never name an entry: its ref is refused, or it names none.
export function isEntryPatternRefused(pattern: string): boolean {
  const { ref } = splitEntry(pattern)
  return ref.length === 0 || isRefRefused(ref)
}

// Whether a pattern of a list allows an entry: the same provider, and a ref matched as `refs` are.
export function patternAllows(pattern: string, entry: string): boolean {
  const wanted = splitEntry(pattern)
  const given = splitEntry(entry)
  return wanted.provider === given.provider && matchesRef([wanted.ref], given.ref)
}

// The lists that limit what a caller may read as an account: the account's own `secrets`, and the
// union of the `secrets` of the caller's entitlements that name the account. null is no list (every
// entry); an entry must pass both lists that are set.
export interface EntryLimit {
  account: string[] | null
  caller: string[] | null
}

// The entries a run reads as an account, of a record by account: an account named like a property
// of every object (`constructor`) reads none
export function entriesOf(entries: { [account: string]: string[] } | undefined, account: string): string[] {
  return entries && Object.prototype.hasOwnProperty.call(entries, account) ? entries[account] : []
}

// The entries of a run by account, as one text to compare two runs' with, whatever the order
export function entriesText(entries: { [account: string]: string[] }): string {
  return JSON.stringify(
    Object.keys(entries)
      .sort()
      .map((account) => [account, [...entries[account]].sort()])
  )
}

export function isLimited(limit: EntryLimit): boolean {
  return limit.account !== null || limit.caller !== null
}

// Why an account may not be read with an entry, or undefined when it may. An account with no list
// reads every entry, as it always did, whatever the ref of it is.
export function entryRefusal(limit: EntryLimit, account: string, entry: string): string | undefined {
  if (!isLimited(limit)) {
    return undefined
  }
  if (isRefRefused(splitEntry(entry).ref)) {
    return `${entry} is refused for ${account}: its ref has an empty, . or .. level or starts with -`
  }
  if (limit.account && !limit.account.some((pattern) => patternAllows(pattern, entry))) {
    return `the account ${account} does not allow ${entry}, its entries are ${limit.account.join(', ')}`
  }
  if (limit.caller && !limit.caller.some((pattern) => patternAllows(pattern, entry))) {
    return `you may not read ${entry} as ${account}, your entries of it are ${limit.caller.join(', ')}`
  }
  return undefined
}
