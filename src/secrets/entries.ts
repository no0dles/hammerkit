import { matchesRef } from '../utils/ref-match'

// The entries of a server's secrets: `<provider>:<ref>` of a provider secret, written as `from:` writes
// it. A list of an account or an entitlement holds patterns of them, `<provider>:<pattern>`, matched as
// the `refs` of an account are (see matchesRef): `*` within one level of the ref, and a last `**` every
// level below. The provider is compared as written. Shared by the server and by the secret providers,
// which read an entry only when the run was admitted for it.

// `<provider>:<ref>`, where a provider starts with a letter
export const ENTRY = /^[A-Za-z][A-Za-z0-9_-]*:.+$/

// The most entitlements that may name an account whose entries are listed, when a list applies to it:
// the approvers of a request are counted by their combinations, which grow with their number
export const MAX_LISTED_ENTITLEMENTS = 16

// The entries an account may be read as, by account
export type EntriesByAccount = { [account: string]: string[] }

// What a plan says of the secrets of each task or service: where each is read from, and as which account
export interface PlannedSecrets {
  [name: string]: { secrets: { from: string; account: string | null }[] }
}

export function splitEntry(entry: string): { provider: string; ref: string } {
  const colon = entry.indexOf(':')
  return { provider: entry.slice(0, colon), ref: entry.slice(colon + 1) }
}

// The ref without the scheme of a URI (`op://`): the `//` after it is no empty level
function refLevels(ref: string): string[] {
  return ref.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').split('/')
}

// A ref that could leave the entries of its account, or be read as an option of a command: an empty,
// `.` or `..` level, or one that starts with `-`. Refused for an account with a list (see entryRefusal).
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

// The list an account names for itself in the config, or null for every entry. Only its own key
// counts: an account called `constructor` has none.
export function accountListOf(
  accountEntries: { [account: string]: string[] } | undefined,
  account: string
): string[] | null {
  return accountEntries && Object.prototype.hasOwnProperty.call(accountEntries, account)
    ? accountEntries[account]
    : null
}

// The lists that limit what a caller may read an account as: the account's own `secrets` and the union
// of the caller's entitlements' `secrets`. null is no list (every entry); an entry has to pass both
// lists that are set.
export interface EntryLimit {
  account: string[] | null
  caller: string[] | null
}

export function isLimited(limit: EntryLimit): boolean {
  return limit.account !== null || limit.caller !== null
}

// The entries of a run by account, of a record of them: an account named like a property of every
// object (`constructor`) reads none
export function entriesOf(entries: EntriesByAccount | undefined, account: string): string[] {
  return entries && Object.prototype.hasOwnProperty.call(entries, account) ? entries[account] : []
}

// The entries a run reads as each account: the ones it was admitted for when it was submitted, or,
// for a run stored without them, the ones its plan reads
export function admittedEntries(run: { entries?: EntriesByAccount; plan?: PlannedSecrets }): EntriesByAccount {
  return run.entries ?? entriesOfPlan(run.plan ?? {})
}

// The entries of the secrets of a plan, by the account each is read as, sorted. No prototype, so an
// account named `__proto__` is a key like any other.
export function entriesOfPlan(plan: PlannedSecrets): EntriesByAccount {
  const entries: EntriesByAccount = Object.create(null)
  for (const item of Object.values(plan)) {
    for (const secret of item.secrets) {
      if (!secret.account) {
        continue
      }
      const known = entriesOf(entries, secret.account)
      if (!known.includes(secret.from)) {
        entries[secret.account] = [...known, secret.from].sort()
      }
    }
  }
  return entries
}

// The entries of a run by account as one text, whatever the order, to compare two runs with
export function entriesText(entries: EntriesByAccount): string {
  return JSON.stringify(
    Object.keys(entries)
      .sort()
      .map((account) => [account, [...entries[account]].sort()])
  )
}

// Why an account may not be read with an entry, or undefined when it may. An account with no list
// reads every entry, as it always did. The patterns of the lists are said only with `showEntries`,
// to a caller who may use the account: a refusal to anybody else names only the entry and the account.
export function entryRefusal(
  limit: EntryLimit,
  account: string,
  entry: string,
  showEntries = false
): string | undefined {
  if (!isLimited(limit)) {
    return undefined
  }
  if (isRefRefused(splitEntry(entry).ref)) {
    return `${entry} is refused for ${account}: its ref has an empty, . or .. level or starts with -`
  }
  if (limit.account && !limit.account.some((pattern) => patternAllows(pattern, entry))) {
    return `the account ${account} does not allow ${entry}${
      showEntries ? `, its entries are ${limit.account.join(', ')}` : ''
    }`
  }
  if (limit.caller && !limit.caller.some((pattern) => patternAllows(pattern, entry))) {
    return `you may not read ${entry} as ${account}${
      showEntries ? `, your entries of it are ${limit.caller.join(', ')}` : ''
    }`
  }
  return undefined
}
