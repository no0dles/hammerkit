import { CachePushCredential } from '../cache/backends/registry/push-credentials'
import { getGrant, mayPublish } from './policy'
import { Run } from './runs'
import { ServerConfig } from './server-config'
import { matchesRef, matchesRepo } from './repo'

// a ref may name a commit, which is no branch of the repository (see git-checkout.ts)
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

// Whether a run writes a registry cache, and with which credential (ADR-0010). Every run reads
// the caches of its build file; only a trusted run writes one, and the answer is null for all
// others, which fails closed:
// - a run from a git ref of a repository and branch `cache.push` lists, which is the default
//   branch by the operator's choice, and never a sandbox or an upload or a commit
// - by a caller who may publish build files, who is trusted with what the cache then holds
// - with a password the server's environment holds for the rule's registry
//
// The build file takes no part in it: a run writes the registry of its own configuration only.
// `envs` is the server's own environment, not the one of a run, which holds the allowlist.
export function cachePushOf(
  run: Pick<Run, 'source' | 'owner'>,
  config: Pick<ServerConfig, 'entitlements' | 'cache'>,
  envs: { [name: string]: string | undefined }
): CachePushCredential | null {
  const source = run.source
  if (source.type !== 'ref' || COMMIT.test(source.ref)) {
    return null
  }
  const grant = getGrant(config.entitlements, {
    iss: run.owner.iss,
    sub: run.owner.sub,
    groups: run.owner.groups ?? [],
    claims: run.owner.claims ?? {},
  })
  if (!mayPublish(grant)) {
    return null
  }
  const rule = config.cache.push.find(
    (entry) => matchesRepo(entry.repo, source.repo) && matchesRef(entry.refs, source.ref)
  )
  const password = rule ? envs[rule.registry.passwordEnv] : undefined
  if (!rule || !password) {
    return null
  }
  return { repository: rule.registry.repository, username: rule.registry.username, password }
}
