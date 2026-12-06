import { IncomingMessage, ServerResponse } from 'http'
import { send } from './http'
import { Principal } from './oauth'
import { entryLimitOf, getGrant } from './policy'
import { ServerConfig } from './server-config'

/**
 * Who the caller is and what they may do:
 *
 *   GET /v1/me         identity, accounts with their level, repositories, the builds level the sandbox and endpoint grants
 *   GET /v1/accounts   the accounts the caller has a level on, with what the operator says about them
 */
export async function handleAccounts(
  config: ServerConfig,
  log: (line: string) => void,
  principal: Principal,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<boolean> {
  if (url.pathname !== '/v1/me' && url.pathname !== '/v1/accounts') {
    return false
  }
  if (req.method !== 'GET') {
    send(res, 405, { error: 'method not allowed' }, { allow: 'GET' })
    return true
  }
  const grant = getGrant(config.entitlements, principal)
  // an account's entries are listed only when a list limits them: the caller's, else the account's
  const accounts = Object.entries(grant.accounts)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, level]) => {
      const limit = entryLimitOf(grant, config.accounts, name)
      const secrets = limit.caller ?? limit.account
      return { name, level, ...(secrets ? { secrets } : {}) }
    })
  if (url.pathname === '/v1/me') {
    log(
      `grant iss=${principal.iss} sub=${principal.sub} accounts=[${accounts
        .map((account) => `${account.name}:${account.level}`)
        .join(',')}]${
        // the accounts whose entries are limited, by name only: the patterns are not logged
        accounts.some((account) => account.secrets)
          ? ` limited=[${accounts
              .filter((account) => account.secrets)
              .map((account) => account.name)
              .join(',')}]`
          : ''
      } entitlements=[${grant.matched.join(',')}]`
    )
    send(res, 200, {
      iss: principal.iss,
      sub: principal.sub,
      accounts,
      repos: grant.repos,
      builds: grant.builds,
      checks: grant.checks || grant.builds !== null ? 'read' : null,
      sandboxes: grant.sandboxes,
      endpoints: grant.endpoints,
      observe: grant.observe,
    })
    return true
  }
  send(res, 200, {
    accounts: accounts.map(({ name, level, secrets }) => ({
      name,
      ...(config.accounts[name]?.description ? { description: config.accounts[name].description } : {}),
      level,
      sources: config.accounts[name]?.source ?? ['upload', 'ref'],
      ...(secrets ? { secrets } : {}),
    })),
  })
  return true
}
