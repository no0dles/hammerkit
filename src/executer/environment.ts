import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { FileContext } from '../file/file-context'
import { ConsoleContext } from '../console/console-context'
import { StatusConsole } from '../planner/work-item-status'
import { Writable } from 'stream'
import { SecretRegistry } from '../utils/redact'
import type { SecretCatalog } from '../secrets/secret-catalog'
import type { Prompt } from '../utils/terminal-prompt'
import type { RunnerCommands } from './runner-commands'
import type { CachePushCredential } from '../cache/backends/registry/push-credentials'

// How a hammerkit server runs the engine for somebody else's build file. Its
// secret providers and accounts are the operator's, never the build file's, and
// the project's `.env` files are not read.
export interface HostedPolicy {
  catalog: SecretCatalog
  // the accounts the run may read secrets as; a secret of any other is refused when
  // it is fetched, whatever the plan said
  accounts?: string[]
  // per account, the entries (`<provider>:<ref>`) of its secrets the run may read as it; a secret of any
  // other is refused when it is fetched (see server/entries.ts)
  entries?: { [account: string]: string[] }
  // where container tasks and services run: the cluster of the server's Kubernetes
  // backend, in place of the build file's environment
  kubernetes?: WorkKubernetesEnvironment
  // a local task runs in a container (a pool's tool image on the server's cluster), so
  // its `network` can be limited; set where the build file is read without `kubernetes`
  localTasksInContainers?: boolean
  // on a server's docker host, the runtime (such as runsc, gVisor) a container that adds
  // capabilities runs in (`backend.capabilities.runtime`); such a container is refused
  // without one
  capabilityRuntime?: string
  // what `$NAME` and `${NAME}` of a build file read in place of `processEnvs`: on a server,
  // a build file nobody runs yet (a publish, a proposal, a plan) is read with the names of the
  // variables, not their values (withSymbolicValues). The processes it starts, such as the
  // git fetch of an include, still get `processEnvs`.
  buildFileEnvs?: { [key: string]: string | undefined }
  // what the commands of a task in a sandbox's runner know of the run (see sandbox-runner.ts)
  runnerCommands?: RunnerCommands
  // the credential a trusted run writes its registry cache with, set by the server for that
  // run only (see push-credentials.ts); left out for any other run, which only reads
  cachePush?: CachePushCredential
  // the registry hosts a server run may read its caches from (`cache.registries`, and the
  // registry of each `cache.push` rule)
  cacheRegistries?: string[]
}

export interface Environment {
  processEnvs: { [key: string]: string | undefined }
  abortCtrl: AbortController
  cwd: string
  file: FileContext
  console: ConsoleContext
  status: StatusConsole
  stdout: Writable
  stderr: Writable
  stdoutColumns: number
  // the secret values this run has read, masked in all it logs
  secrets: SecretRegistry
  // set on a server, see HostedPolicy
  hosted?: HostedPolicy
  // asks the person at the terminal; unset when nobody can answer, such as in CI or
  // with stdin or stdout not a terminal
  prompt?: Prompt
}
