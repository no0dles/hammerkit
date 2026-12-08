import { clearExecutions } from '../planner/work-item-executions'
import { WorkItemState } from '../planner/work-item'
import { isAggregateTask, WorkTask } from '../planner/work-task'
import { Environment } from './environment'
import { CliExecOptions } from '../cli'
import { getDuration } from './states'
import { TaskState } from './scheduler/task-state'
import { AbortError, checkForAbort } from './abort'
import { getErrorMessage } from '../log'
import {
  awaitCompletedDependencies,
  awaitDependentNeed,
  awaitRunningNeeds,
  Dependent,
  transitiveDeps,
} from './await-completed-dependencies'
import { getSharedStateKeys, watchLoop } from './watch-loop'
import { getTaskTimeout, withDeadline } from './deadline'
import { CacheState } from './scheduler/enqueue-next'
import { describeCause, explainTask } from '../cache/explain'
import { archiveTaskEntry } from './archive-task-entry'
import { formatDuration } from '../utils/units'
import { restoreDeferred } from './deferred-restore'
import { recordTaskDuration } from './task-priority'
import { CacheWriteRefusedError } from '../cache/backends/registry/push-credentials'

async function pushToBackend(
  work: WorkItemState<WorkTask, TaskState>,
  environment: Environment,
  cacheState: CacheState,
  options: CliExecOptions
) {
  const { resolved, stateKey, provable } = cacheState
  // an aggregate has nothing to store, see checkCacheState
  if (resolved.method === 'none' || !provable || isAggregateTask(work.data)) {
    return
  }
  if (options.cacheReadOnly) {
    work.status.write('debug', `${work.name} not pushed to cache "${resolved.name}" (read-only)`)
    return
  }
  try {
    const cacheDir = await archiveTaskEntry(work, environment, stateKey)
    await resolved.backend.push(work.id(), stateKey, cacheDir, environment)
    work.status.write('info', `${work.name} pushed to cache "${resolved.name}" (${resolved.backend.type})`)
  } catch (e) {
    // a run that may only read a registry is not a failure of its task; a trusted run that could
    // not write its cache is, as the cache then holds nothing it pushed
    if (e instanceof CacheWriteRefusedError) {
      const level = environment.hosted?.cachePush ? 'warn' : 'debug'
      work.status.write(level, `${work.name} not pushed to cache "${resolved.name}" (${getErrorMessage(e)})`)
      return
    }
    work.status.write('warn', `${work.name} failed to push to cache "${resolved.name}": ${getErrorMessage(e)}`)
  }
}

// A task without cmds only groups its dependencies (`ci: { deps: [test, build] }`).
// It is never a cache hit itself (see checkCacheState), so its dependencies are
// always checked and their outputs restored. When every one of them was a hit,
// nothing ran: report the group as cached too. Reporting only, the cache
// decision is untouched.
function onlyGroupsCacheHits(work: WorkItemState<WorkTask, TaskState>): boolean {
  return (
    work.data.cmds.length === 0 &&
    work.deps.every((dep) => dep.state.current.type === 'completed' && dep.state.current.cached)
  )
}

export async function executeWorkTask(
  work: WorkItemState<WorkTask, TaskState>,
  environment: Environment,
  options: CliExecOptions,
  // when set, the task was not requested and only runs if one of these items
  // depending on it needs it (see executeWorkTree)
  dependents: Dependent[] | null = null
) {
  try {
    if (dependents) {
      const needed = await awaitDependentNeed(dependents, environment.abortCtrl.signal)
      if (!needed) {
        work.status.write('debug', `${work.name} skipped, nothing depending on it had to run`)
        work.state.set({ type: 'completed', cached: false, skipped: true, duration: 0, stateKey: '' })
        return
      }
    }

    work.state.set({
      type: 'starting',
      started: new Date(),
      stateKey: null,
    })

    await watchLoop(work, environment, options, async (cacheState, abort) => {
      const started = new Date()

      if (cacheState.cached) {
        work.status.write('debug', 'completed for cached state key ' + cacheState.stateKey)
        work.state.set({
          type: 'completed',
          cached: true,
          stateKey: cacheState.stateKey,
          duration: getDuration(started),
        })
        return
      }

      // Only a cache miss is `ready`: needed services start on `ready`, so a
      // cached task never starts the services it would have needed.
      work.state.set({
        type: 'ready',
        stateKey: cacheState.stateKey,
        started: new Date(),
      })

      // Cache miss: under the explain flag, report why this task is rebuilding,
      // reusing the cache-explain engine. Captured BEFORE execution overwrites
      // the last-resolved record, then carried onto the completed state so the
      // build summary can show the cause column. Reporting only.
      let missCauses: string[] | undefined
      if (options.explain) {
        const explanation = await explainTask(
          work,
          options.cacheDefault,
          environment,
          undefined,
          undefined,
          getSharedStateKeys(work, options)
        )
        missCauses = explanation.causes.map(describeCause)
        for (const cause of missCauses) {
          work.status.write('info', `cache miss: ${cause}`)
        }
      }

      await awaitCompletedDependencies(work, work.deps, abort)
      // an aggregate runs nothing, so it needs no outputs on disk
      if (!isAggregateTask(work.data)) {
        await restoreDeferred(work, transitiveDeps(work.deps), abort)
      }
      await awaitRunningNeeds(
        work,
        work.needs.map((n) => n.service),
        abort
      )

      await options.processManager.task(work, async () => {
        // from here it runs; `started` also counts its wait for dependencies and a place
        const ranFrom = new Date()
        work.state.set({
          type: 'running',
          stateKey: cacheState.stateKey,
          started,
        })

        const timeout = getTaskTimeout(work.data.timeout, options)
        const deadline = withDeadline(abort, timeout)
        clearExecutions(work.data)
        try {
          await work.runtime.execute(environment, {
            cache: cacheState,
            abort: deadline.signal,
            stateKey: cacheState.stateKey,
            state: work.state,
            daemon: options.daemon,
            publishPorts: false,
            waitForReady: true,
            onQuotaRefused: (refused) => {
              // the timeout counts the time it runs, not its wait for room under the quota;
              // that wait may last as long as the timeout in all, besides QUOTA_TIMEOUT
              if (refused) {
                deadline.pause()
              } else {
                deadline.resume()
              }
              options.processManager.quotaRefused(work, refused)
            },
          })
        } finally {
          deadline.clear()
        }

        if ((deadline.expired() || deadline.waitedOut()) && timeout !== null) {
          // the runtime saw an abort and cleaned up; report it as a failure
          // (never a cancellation) and stop the run like any failing task
          work.state.set({
            type: 'error',
            stateKey: cacheState.stateKey,
            errorMessage: deadline.waitedOut()
              ? `gave up waiting for room under the quota of the namespace after ${formatDuration(
                  timeout
                )}, its timeout`
              : `timed out after ${formatDuration(timeout)}`,
          })
          if (!options.watch) {
            environment.abortCtrl.abort()
          }
          return
        }

        checkForAbort(abort)

        if (work.state.current.type === 'running') {
          work.status.write('debug', 'completed for state key ' + cacheState.stateKey)
          await pushToBackend(work, environment, cacheState, options)
          const cached = onlyGroupsCacheHits(work)
          const duration = getDuration(started)
          work.state.set({
            stateKey: cacheState.stateKey,
            type: 'completed',
            cached,
            duration,
            missCauses: cached ? undefined : missCauses,
          })
          // what it took orders the next runs, see getTaskPriority
          // on a server the runs are the record, see RunRegistry
          if (!isAggregateTask(work.data) && !environment.hosted) {
            await recordTaskDuration(environment, work, getDuration(ranFrom))
          }
        } else {
          if (!options.watch) {
            environment.abortCtrl.abort()
          }
        }
      })
    })
  } catch (e) {
    if (e instanceof AbortError) {
      if (work.state.current.type !== 'completed') {
        work.state.set({
          type: 'canceled',
          stateKey: null,
        })
      }
    } else {
      work.state.set({
        type: 'error',
        errorMessage: getErrorMessage(e),
        stateKey: null,
      })
      // Stop the run like a failing command does: dependents wait for this task
      // to complete, which it now never will.
      if (!options.watch) {
        environment.abortCtrl.abort()
      }
    }
  }
}
