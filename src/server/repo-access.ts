import { Environment } from '../executer/environment'
import { createSecretRegistry } from '../utils/redact'
import { fetchProviderValue } from '../secrets/provider-values'
import { declared, SecretCatalog } from '../secrets/secret-catalog'
import { commitOnBranch, resolveRef } from './git-checkout'
import { matchesAnyRepo } from './repo'
import { ServerConfig, Source } from './server-config'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// A token is read again after this long, so a short-lived one (a GitHub App
// installation token minted by the provider command) is not used up and a revoked one
// stops working soon.
const TOKEN_TTL_MS = 60 * 1000

// A run waits for the repository at submit, not forever
const RESOLVE_TIMEOUT_MS = 30 * 1000

export interface RepoAccessOptions {
  // where a repository is fetched from; `https://<host>/<path>.git` when left out
  url?: (repo: string) => string
  // how a ref is resolved to a commit; `git ls-remote` when left out
  resolve?: (repo: string, ref: string, signal: AbortSignal, only?: 'branch') => Promise<string>
  // whether a commit is in the history of a branch; `git` when left out
  onBranch?: (repo: string, commit: string, branch: string, signal: AbortSignal) => Promise<boolean>
  now?: () => number
}

// Whether the commit of a run is on a branch, or the reason the check failed: a fixed text the
// caller may read, the detail goes to the log
export type BranchCheck = boolean | string

export const BRANCH_CHECK_FAILED = 'the branch check failed'

// Branch checks that run at once on the server: each fetches a branch's history
const BRANCH_CHECKS_AT_ONCE = 2

// Runs at most `max` tasks at once, and the others wait for their turn in order
function limiter(max: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: Array<() => void> = []
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running < max) {
      running++
    } else {
      // the slot of a task that ends goes to the next one waiting, so `running` stays the same
      await new Promise<void>((resolve) => waiting.push(resolve))
    }
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      if (next) {
        next()
      } else {
        running--
      }
    }
  }
}

const branchChecks = limiter(BRANCH_CHECKS_AT_ONCE)

/**
 * The repositories a server can run code from. What may be read is the operator's
 * `sources` list; who may name which of them is the entitlement's `repos`. The read
 * credential is a secret of a provider, read as a service account that nobody can use
 * in a task. It is handed to git for one fetch through the environment of that git
 * process (never an argument, never `.git/config`, never the environment of a task)
 * and masked in whatever the run logs.
 */
export class RepoAccess {
  private readonly tokens = new Map<string, { value: string; at: number }>()
  private readonly now: () => number

  constructor(
    private readonly config: Pick<ServerConfig, 'sources'>,
    // the base environment of the server's runs, with `hosted` set
    private readonly environment: Environment,
    private readonly options: RepoAccessOptions = {}
  ) {
    this.now = options.now ?? Date.now
  }

  // The first source that covers the repository: patterns are listed from the most
  // specific to the least.
  source(repo: string): Source | undefined {
    return this.config.sources.find((source) => matchesAnyRepo([source.match], repo))
  }

  readable(repo: string): boolean {
    return this.source(repo) !== undefined
  }

  url(repo: string): string {
    return this.options.url ? this.options.url(repo) : `https://${repo}.git`
  }

  // The commit a ref points to now, or an error that says what is wrong with the ref. With
  // `branch`, only a branch.
  async resolve(repo: string, ref: string, signal?: AbortSignal, only?: 'branch'): Promise<string> {
    const timeout = AbortSignal.timeout(RESOLVE_TIMEOUT_MS)
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
    if (this.options.resolve) {
      return this.options.resolve(repo, ref, abort, only)
    }
    const credentials = await this.credentials(repo)
    try {
      return await resolveRef(this.url(repo), ref, credentials.env, abort, only)
    } catch (e) {
      throw this.scrub(e, credentials.values)
    }
  }

  /**
   * The commit a ref points to now, and for each of `branches` whether that commit is on it. A
   * check that fails is `BRANCH_CHECK_FAILED`, with its detail in `errors` for the log. Each
   * branch gets its own timeout, and the checks of the server run a few at once.
   */
  async commitBranches(
    repo: string,
    ref: string,
    branches: string[],
    signal?: AbortSignal
  ): Promise<{ commit: string; on: { [branch: string]: BranchCheck }; errors: { [branch: string]: string } }> {
    const commit = await this.resolve(repo, ref, signal)
    const on: { [branch: string]: BranchCheck } = Object.create(null)
    const errors: { [branch: string]: string } = Object.create(null)
    for (const branch of branches) {
      const checked = await this.checkBranch(repo, commit, branch, signal)
      if ('error' in checked) {
        on[branch] = BRANCH_CHECK_FAILED
        errors[branch] = checked.error
      } else {
        on[branch] = checked.on
      }
    }
    return { commit, on, errors }
  }

  private checkBranch(
    repo: string,
    commit: string,
    branch: string,
    signal?: AbortSignal
  ): Promise<{ on: boolean } | { error: string }> {
    return branchChecks(async () => {
      const timeout = AbortSignal.timeout(RESOLVE_TIMEOUT_MS)
      const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
      if (this.options.onBranch) {
        return this.options.onBranch(repo, commit, branch, abort).then(
          (on) => ({ on }),
          (e) => ({ error: errorText(e) })
        )
      }
      let values: string[] = []
      try {
        const credentials = await this.credentials(repo)
        values = credentials.values
        return { on: await commitOnBranch(this.url(repo), commit, branch, credentials.env, abort) }
      } catch (e) {
        return { error: errorText(this.scrub(e, values)) }
      }
    })
  }

  /**
   * The environment a git process needs to read the repository: the allowlisted
   * variables of the server, and the token as a header of requests to that host. The
   * values are what the run has to mask.
   */
  async credentials(repo: string): Promise<{ env: { [key: string]: string }; values: string[] }> {
    const env: { [key: string]: string } = {}
    for (const [key, value] of Object.entries(this.environment.processEnvs)) {
      if (value !== undefined) {
        env[key] = value
      }
    }
    const secret = this.source(repo)?.secret
    if (!secret) {
      return { env, values: [] }
    }
    const token = await this.token(secret)
    const host = repo.split('/')[0]
    const header = `Authorization: Basic ${Buffer.from(`${secret.username}:${token}`).toString('base64')}`
    env.GIT_CONFIG_COUNT = '1'
    env.GIT_CONFIG_KEY_0 = `http.https://${host}/.extraHeader`
    env.GIT_CONFIG_VALUE_0 = header
    return { env, values: [token, header] }
  }

  /**
   * The same for pushing a sandbox to the repository, with the source's `secret`. A
   * repository the server reads without one is not pushed to: a push never falls back to
   * a credential git finds on the server.
   */
  async pushCredentials(repo: string): Promise<{ env: { [key: string]: string }; values: string[] }> {
    if (!this.source(repo)?.secret) {
      throw new Error(`this server does not push to ${repo}`)
    }
    const credentials = await this.credentials(repo)
    // nothing but that token: no configuration, credential helper, .netrc or ssh agent of
    // the server's user, which would push as whoever that user is
    const env = { ...credentials.env }
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'SSH_AUTH_SOCK', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GIT_SSH_COMMAND']) {
      delete env[key]
    }
    const count = Number(env.GIT_CONFIG_COUNT ?? '0')
    env[`GIT_CONFIG_KEY_${count}`] = 'credential.helper'
    env[`GIT_CONFIG_VALUE_${count}`] = ''
    env.GIT_CONFIG_COUNT = String(count + 1)
    env.GIT_CONFIG_NOSYSTEM = '1'
    // an empty file on every platform: git for Windows opens `/dev/null` as `nul`
    env.GIT_CONFIG_GLOBAL = '/dev/null'
    return { env, values: credentials.values }
  }

  // A secret only the server reads, as an account no caller may use: the client secret of
  // the sign-in at endpoints, read like the credential of a source.
  serverSecret(secret: { from: string; account: string }): Promise<string> {
    return this.token(secret)
  }

  private async token(secret: { from: string; account: string }): Promise<string> {
    const key = `${secret.account}\0${secret.from}`
    const known = this.tokens.get(key)
    if (known && this.now() - known.at < TOKEN_TTL_MS) {
      return known.value
    }
    const catalog = this.environment.hosted?.catalog as SecretCatalog
    const kind = secret.from.substring(0, secret.from.indexOf(':'))
    const ref = secret.from.substring(secret.from.indexOf(':') + 1)
    const provider = declared(catalog.providers, kind)
    const account = declared(catalog.accounts, secret.account)
    const credentials = account ? declared(account.providers, kind) : undefined
    if (!provider || !credentials) {
      throw new Error(`the source credential ${secret.from} as ${secret.account} is not defined`)
    }
    // a fresh environment per read: values are kept here and for a short time only
    const registry = createSecretRegistry()
    const environment: Environment = {
      ...this.environment,
      secrets: registry,
      hosted: { catalog, accounts: [secret.account] },
    }
    let value: string
    try {
      value = await fetchProviderValue(
        { definition: provider, account: { name: secret.account, env: credentials.env } },
        ref,
        environment
      )
    } catch (e) {
      throw new Error(`could not read the source credential ${secret.from}: ${e instanceof Error ? e.message : e}`)
    }
    if (value.length === 0) {
      throw new Error(`the source credential ${secret.from} is empty`)
    }
    this.tokens.set(key, { value, at: this.now() })
    return value
  }

  // An error as the caller may read it: without the token.
  scrub(error: unknown, values: string[]): Error {
    const registry = createSecretRegistry()
    values.forEach((value) => registry.register(value))
    const scrubbed = new Error(registry.redact(error instanceof Error ? error.message : String(error)))
    if (error instanceof Error) {
      // its class, so a caller still tells a RefError apart, but none of its fields: a
      // constructor may take more than the message (SandboxPushFailed), a field may hold the token
      Object.setPrototypeOf(scrubbed, Object.getPrototypeOf(error))
      scrubbed.name = error.name
    }
    return scrubbed
  }
}
