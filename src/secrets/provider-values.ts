import { Environment } from '../executer/environment'
import { SecretProviderBinding, createSecretProvider } from './secret-provider'
import { entriesOf } from './entries'

interface FetchedValue {
  promise: Promise<string>
  // set once the fetch succeeded, for the synchronous read of a task id
  value?: string
}

// The values fetched in the current run, by provider, account and reference.
// Concurrent requests share one fetch: a secret manager is rate limited (a
// 1Password service account per token) and several tasks read the same value.
// Held in memory only, never written anywhere, and dropped when the next run
// begins so a rotated value is picked up by it.
const runs = new WeakMap<Environment, Map<string, FetchedValue>>()

export function beginSecretRun(environment: Environment): void {
  runs.set(environment, new Map())
}

function keyOf(binding: SecretProviderBinding, ref: string): string {
  return [binding.definition.name, binding.account.name, ref].join('\0')
}

export function fetchProviderValue(
  binding: SecretProviderBinding,
  ref: string,
  environment: Environment
): Promise<string> {
  const allowed = environment.hosted?.accounts
  if (allowed && !allowed.includes(binding.account.name)) {
    return Promise.reject(new Error(`the run may not read secrets as ${binding.account.name}`))
  }
  // the entries the run was admitted for, before any read (see ../server/entries)
  const admittedEntry = `${binding.definition.name}:${ref}`
  const admitted = environment.hosted?.entries
  if (admitted && !entriesOf(admitted, binding.account.name).includes(admittedEntry)) {
    return Promise.reject(new Error(`the run may not read ${admittedEntry} as ${binding.account.name}`))
  }
  let values = runs.get(environment)
  if (!values) {
    values = new Map()
    runs.set(environment, values)
  }
  const key = keyOf(binding, ref)
  let fetched = values.get(key)
  if (!fetched) {
    environment.status
      .context({ type: 'cli', name: 'hammerkit' })
      .write('debug', `secret ${ref} via ${binding.definition.name}/${binding.account.name}`)
    const entry: FetchedValue = { promise: createSecretProvider(binding).resolve(ref, environment) }
    entry.promise = entry.promise.then((value) => {
      entry.value = value
      return value
    })
    fetched = entry
    values.set(key, fetched)
  }
  return fetched.promise
}

// The value of a fetch that has finished in this run, for the sync part of
// planning (a task id); undefined when it was not fetched, see prefetchSecrets.
export function peekProviderValue(
  binding: SecretProviderBinding,
  ref: string,
  environment: Environment
): string | undefined {
  return runs.get(environment)?.get(keyOf(binding, ref))?.value
}
