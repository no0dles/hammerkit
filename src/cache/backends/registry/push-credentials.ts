import { Environment } from '../../../executer/environment'
import { RegistryCredentials } from './registry-credentials'

// The credential a server run writes a registry with, and the repository it is for. The server
// sets it for a trusted run only, from its own configuration (`cache.push`), never from a build
// file (ADR-0010). Nothing else of a run holds it: not its tasks, not its environment.
export interface CachePushCredential {
  repository: string
  username: string
  password: string
}

// The credential to write `repository` with: the server's, and only for the repository it is
// configured for. Null for any other repository, so a build file can not point it elsewhere.
export function pushCredentialFor(environment: Environment, repository: string): RegistryCredentials | null {
  const push = environment.hosted?.cachePush
  return push && push.repository === repository ? { username: push.username, password: push.password } : null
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
