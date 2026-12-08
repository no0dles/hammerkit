import { admittedEntries, EntriesByAccount } from '../secrets/entries'
import { getGrant, Grant, refuseEntries } from './policy'
import type { Run } from './runs'
import { ServerConfig } from './server-config'

// What the owner of a run may do with its accounts and entries now, with the entitlements of the moment
export function ownerGrant(config: Pick<ServerConfig, 'entitlements'>, run: Run): Grant {
  return getGrant(config.entitlements, {
    iss: run.owner.iss,
    sub: run.owner.sub,
    groups: run.owner.groups ?? [],
    claims: run.owner.claims ?? {},
  })
}

// Why a run no longer fits its owner's lists for these entries, or undefined when it still does. The
// message is the one a wake or an approval gives: the owner's entries, not the run's, are the ones checked.
export function ownerRefusalOf(
  config: Pick<ServerConfig, 'entitlements' | 'accounts'>,
  run: Run,
  entries: EntriesByAccount
): string | undefined {
  // the owner is not the one who may see the patterns: the approver of the run, or a wake, reads this
  const reason = refuseEntries(ownerGrant(config, run), config.accounts, run.accounts, entries, false)
  return reason && `its owner ${run.owner.sub} may no longer run it: ${reason.replace(/^you /, 'they ')}`
}

// The same, for the entries a run reads: those it was admitted for, or for a run stored without them,
// those its plan reads (see admittedEntries)
export function refusedByOwner(config: Pick<ServerConfig, 'entitlements' | 'accounts'>, run: Run): string | undefined {
  return ownerRefusalOf(config, run, admittedEntries(run))
}
