import { getGrant, Grant } from './policy'
import type { Entitlement } from './server-config'

// The highest of the classes, by their place in the backend's list (highest first): the class
// a run or a sandbox takes. Undefined when none is given, or when the cluster lists none.
export function highestPriorityClass(
  order: readonly string[] | undefined,
  names: (string | undefined)[]
): string | undefined {
  if (!order) {
    return undefined
  }
  let highest: string | undefined
  let highestIndex = Infinity
  for (const name of names) {
    const index = name === undefined ? -1 : order.indexOf(name)
    if (index !== -1 && index < highestIndex) {
      highest = name
      highestIndex = index
    }
  }
  return highest
}

// The class of a run: the highest of the classes of the caller's matched entitlements and of the
// accounts the run uses.
export function runPriorityClass(
  order: readonly string[] | undefined,
  grant: Pick<Grant, 'priorityClasses'>,
  accounts: string[],
  catalog: { [name: string]: { priorityClass?: string } }
): string | undefined {
  const fromAccounts = accounts.map((account) =>
    Object.prototype.hasOwnProperty.call(catalog, account) ? catalog[account].priorityClass : undefined
  )
  return highestPriorityClass(order, [...grant.priorityClasses, ...fromAccounts])
}

// The class of the files pod of a sandbox: the highest of its owner's entitlements. A sandbox
// has no accounts of its own, and its owner is named by subject only (a sandbox keeps no groups
// or claims), so only entitlements that name the owner as a subject count.
export function sandboxPriorityClass(
  order: readonly string[] | undefined,
  entitlements: Entitlement[],
  owner: { iss: string; sub: string }
): string | undefined {
  const grant = getGrant(entitlements, { ...owner, groups: [], claims: {} })
  return highestPriorityClass(order, grant.priorityClasses)
}
