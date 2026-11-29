import { Environment } from '../../../executer/environment'
import { parseRegistryReference } from './registry-reference'
import { RegistryCredentials } from './registry-credentials'

// The credential a server run writes a registry with, and the repository it is for. The server
// sets it for a trusted run only, from its own configuration (`cache.push`), never from a build
// file (ADR-0010). Nothing else of a run holds it: not its tasks, not its environment.
export interface CachePushCredential {
  repository: string
  username: string
  password: string
}

// The same registry and repository, however a build file or the configuration writes them: as
// docker reads them, so `https://ghcr.io/o/c/` and `ghcr.io/o/c` are one. False for a reference
// it can not read.
export function isSameRepository(a: string, b: string): boolean {
  try {
    const left = parseRegistryReference(a)
    const right = parseRegistryReference(b)
    return left.host === right.host && left.repository === right.repository
  } catch {
    return false
  }
}

// The credential to write `repository` with: the server's, and only for the repository it is
// configured for. Null for any other repository, so a build file can not point it elsewhere.
export function pushCredentialFor(environment: Environment, repository: string): RegistryCredentials | null {
  const push = environment.hosted?.cachePush
  return push && isSameRepository(push.repository, repository)
    ? { username: push.username, password: push.password }
    : null
}

// A write a server run may not make: the run reads the registry and keeps its results to itself.
export class CacheWriteRefusedError extends Error {}

// A run on a server writes a registry only with the server's credential for it. Outside of a
// server (a developer's machine, a CI job of its own) hosted is not set and the registry's own
// logins are used, as before.
export function assertMayWrite(environment: Environment, repository: string): void {
  if (environment.hosted && !pushCredentialFor(environment, repository)) {
    throw new CacheWriteRefusedError(
      `this server writes ${repository} only as a trusted run of its cache.push configuration, this run may not`
    )
  }
}

// A server run reads only the registries its operator allows: `cache.registries`, and the
// registry of each `cache.push` rule. Outside of a server nothing is refused.
export function assertMayRead(environment: Environment, host: string): void {
  const hosted = environment.hosted
  if (hosted && !(hosted.cacheRegistries ?? []).includes(host)) {
    throw new Error(`registry ${host} is not one of the registries this server reads (cache.registries)`)
  }
}
