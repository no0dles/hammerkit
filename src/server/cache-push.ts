import { CachePushCredential } from '../cache/backends/registry/push-credentials'
import { parseRegistryReference } from '../cache/backends/registry/registry-reference'
import { getGrant, mayPublish } from './policy'
import { Run } from './runs'
import { ServerConfig } from './server-config'
import { matchesRef, matchesRepo } from './repo'

// a ref may name a commit, which is no branch of the repository (see git-checkout.ts)
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/i

// Whether a run writes a registry cache, and with which credential (ADR-0010). Every run reads
// the caches of its build file; only a trusted run writes one, and the answer is null for all
// others, which fails closed:
// - a run from a git ref that resolved as a branch when the server pinned it (`branch`, so a tag
//   that matches a branch pattern is not one), of a repository and branch `cache.push` lists
// - by a caller who may publish build files, who is trusted with what the cache then holds; a
//   caller whose grant is gone is no longer one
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
  if (source.type !== 'ref' || source.branch !== true || COMMIT.test(source.ref)) {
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
  // the first rule that covers the run decides, even when its password is missing
  const rule = config.cache.push.find(
    (entry) => matchesRepo(entry.repo, source.repo) && matchesRef(entry.refs, source.ref)
  )
  const password = rule ? envs[rule.registry.passwordEnv] : undefined
  if (!rule || !password) {
    return null
  }
  return { repository: rule.registry.repository, username: rule.registry.username, password }
}

// The registry hosts a server run may read its caches from: `cache.registries`, and the host of
// each `cache.push` rule, which the operator named already.
export function cacheRegistriesOf(config: Pick<ServerConfig, 'cache'>): string[] {
  const hosts = config.cache.push.map((rule) => parseRegistryReference(rule.registry.repository).host)
  return [...new Set([...config.cache.registries, ...hosts])]
}
