import { Environment } from '../executer/environment'
import { LabelValues } from '../executer/label-values'
import { WorkScope } from '../executer/work-scope'
import { parseLabelArguments } from '../parser/parse-label-arguments'
import { Bundle } from '../remote/bundle'
import { getCredentialReads, InspectedBundle, planBundle, PlanPolicy } from './plan'
import type { RunOptions } from './run-request'

function labels(values: string[] | undefined): LabelValues | undefined {
  return values && values.length > 0 ? parseLabelArguments(values) : undefined
}

// The tasks named, as one scope: they are planned together and run side by side as far
// as their dependencies allow, in no particular order; by labels when none is named. A
// service run is one scope of its services.
// The arguments, if any, go to the one task named (the request allows no more). That
// task runs uncached unless the request names a `cache` method, as `run --cache` does.
export function getRunScopes(
  tasks: string[],
  options: RunOptions,
  services: string[] = []
): { name: string; scope: WorkScope }[] {
  if (services.length > 0) {
    return [{ name: services.join(', '), scope: { serviceNames: services, environmentName: options.env ?? null } }]
  }
  const args =
    options.args && options.args.length > 0
      ? { values: options.args, services: false, cache: options.cache !== undefined }
      : undefined
  const named = [...new Set(tasks)]
  if (named.length === 1) {
    return [
      {
        name: named[0],
        scope: { taskName: named[0], environmentName: options.env ?? null, ...(args ? { args } : {}) },
      },
    ]
  }
  return named.length > 0
    ? [
        {
          name: named.join(', '),
          scope: { taskNames: named, environmentName: options.env ?? null, ...(args ? { args } : {}) },
        },
      ]
    : [
        {
          name: 'labels',
          scope: {
            filterLabels: labels(options.filter),
            excludeLabels: labels(options.exclude),
            environmentName: options.env ?? null,
          },
        },
      ]
}

export interface PlannedRun {
  // the tasks and services the run executes, with their dependencies
  plan: InspectedBundle['plan']
  // the accounts they use
  accounts: string[]
  // per account, the entries (`<provider>:<ref>`) of the secrets read as it (see ./entries)
  entries: { [account: string]: string[] }
}

// The entries each account reads in a plan, sorted: the `from` of every secret read as it
function entriesByAccount(plan: PlannedRun['plan']): PlannedRun['entries'] {
  const entries: PlannedRun['entries'] = {}
  for (const entry of Object.values(plan)) {
    for (const secret of entry.secrets) {
      if (!secret.account) {
        continue
      }
      const known = Object.prototype.hasOwnProperty.call(entries, secret.account) ? entries[secret.account] : []
      if (!known.includes(secret.from)) {
        entries[secret.account] = [...known, secret.from].sort()
      }
    }
  }
  return entries
}

/**
 * What a run will do, read with the engine from the files of the version it is
 * pinned to and with the environment a run has: the same function answers at
 * submit, and again in the executor, so what was approved is what runs.
 */
export async function planRun(
  bundle: Bundle,
  run: { tasks: string[]; options: RunOptions; up?: { services: string[] }; services?: string[] },
  environment: Environment,
  policy: PlanPolicy
): Promise<PlannedRun> {
  const plan: PlannedRun['plan'] = {}
  for (const { scope } of getRunScopes(run.tasks, run.options, run.up?.services ?? run.services)) {
    Object.assign(plan, (await planBundle(bundle, environment, { scope, policy })).plan)
  }
  return {
    plan,
    accounts: [...new Set(Object.values(plan).flatMap((entry) => entry.accounts))].sort(),
    entries: entriesByAccount(plan),
  }
}

/**
 * Why a run may not pass its arguments, or null when it may. They go to a task, never a
 * service, and never to a run in which an item reads a secret or takes a variable of the
 * server into its `envs`: an argument can make the command print what the task holds,
 * and what its dependencies write into their outputs or its services serve, past the
 * masking of secrets. So a shell on a server runs with no account and no credential of
 * the server. Under `runs.args: declared` they go only to a task that says `args: true`,
 * so a task nobody meant to take them never does.
 */
export function refuseArguments(
  run: { tasks: string[]; options: RunOptions },
  plan: PlannedRun['plan'],
  policy: Pick<PlanPolicy, 'args'> = {}
): string | null {
  if (!run.options.args || run.options.args.length === 0) {
    return null
  }
  const [name] = run.tasks
  const entry = plan[name]
  // a service named as a task is planned as nothing
  if (!entry || entry.kind !== 'task') {
    return `${name} is not a task of this version`
  }
  // planning the run refuses it before, this keeps the check with the others
  if (entry.args === false) {
    return `${name} takes no arguments (args: false)`
  }
  if (policy.args === 'declared' && entry.args !== true) {
    return `${name} takes no arguments on this server: it takes them only for tasks that say args: true (runs.args: declared)`
  }
  const reads = getCredentialReads(entry)
  if (reads.length > 0) {
    return `${name} reads ${reads.join(', ')}, it takes no arguments on a server: an argument could make it print them`
  }
  // what a dependency or a service of the run holds reaches the task through its outputs or
  // its answers, where an argument can print it in a form no mask knows (`rev token.txt`)
  for (const [other, item] of Object.entries(plan).sort(([a], [b]) => a.localeCompare(b))) {
    const held = (other === name ? [] : getCredentialReads(item)).join(', ')
    if (held.length > 0) {
      return `${name} takes no arguments on a server: ${other} in its run reads ${held}, and an argument could make ${name} print what ${other} hands on`
    }
  }
  return null
}

/**
 * For each task of a version, whether a run of it alone may pass arguments: null when it may,
 * else why not, as {@link refuseArguments} answers a run. The plan is the one of the whole
 * version: a task's run is the task with its dependencies and services.
 */
export function describeArguments(
  plan: PlannedRun['plan'],
  policy: Pick<PlanPolicy, 'args'> = {}
): { [task: string]: string | null } {
  const described: { [task: string]: string | null } = {}
  for (const [name, entry] of Object.entries(plan)) {
    if (entry.kind !== 'task') {
      continue
    }
    const run: PlannedRun['plan'] = {}
    const visit = (item: string) => {
      if (run[item] || !plan[item]) {
        return
      }
      run[item] = plan[item]
      for (const next of [...plan[item].deps, ...plan[item].needs]) {
        visit(next)
      }
    }
    visit(name)
    described[name] =
      entry.command === null
        ? `${name} has no command to take arguments`
        : refuseArguments({ tasks: [name], options: { args: ['-'] } }, run, policy)
  }
  return described
}

// What build files are read with on a server: the environment of its runs and the
// policy a build file has to meet.
export interface PlanContext {
  environment: Environment
  policy: PlanPolicy
}
