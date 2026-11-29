import { Environment } from './environment'
import { purgeGitSources } from '../includes/resolve-git-source'
import { removeOrphanedContainers } from '../docker/remove-orphaned-containers'
import { removeOrphanedNetworks } from '../docker/item-network'
import { getContainerCli } from './execute-docker'
import { iterateWorkTasks, iterateWorkServices } from '../planner/utils/plan-work-tasks'
import { getCacheDirectory } from '../optimizer/get-cache-directory'
import { join, posix, relative, sep } from 'path'
import { createHash } from 'crypto'
import { byDepth } from '../kubernetes/claim-layout'
import { moveFiles } from '../file/move-files'
import { WorkTree } from '../planner/work-tree'
import { ContainerWorkTask, LocalWorkTask } from '../planner/work-task'
import { ContainerWorkService } from '../planner/work-service'
import { getWorkInstanceId } from '../planner/work-instance-id'

export async function restoreCache(environment: Environment, path: string, workTree: WorkTree): Promise<void> {
  for (const task of iterateWorkTasks(workTree)) {
    const cachePath = getCacheDirectory(getWorkInstanceId(task))
    const sourceCacheDir = join(path, task.id())

    // TODO move into local runtime
    await moveFiles(task, environment, function* () {
      yield { from: join(sourceCacheDir, 'stats.json'), to: join(cachePath, 'stats.json') }
      yield { from: join(sourceCacheDir, 'description.json'), to: join(cachePath, 'description.json') }
    })

    await task.runtime.restore(environment, sourceCacheDir)
  }

  for (const service of iterateWorkServices(workTree)) {
    const cachePath = getCacheDirectory(getWorkInstanceId(service))
    const sourceCacheDir = join(path, service.id())

    // TODO move into local runtime
    await moveFiles(service, environment, function* () {
      yield { from: join(sourceCacheDir, 'stats.json'), to: join(cachePath, 'stats.json') }
      yield { from: join(sourceCacheDir, 'description.json'), to: join(cachePath, 'description.json') }
    })

    await service.runtime.restore(environment, sourceCacheDir)
  }
}

// `only`: the paths of the outputs to archive of a task, every one when left out
export function* getArchivePaths(
  task: LocalWorkTask | ContainerWorkTask | ContainerWorkService,
  path: string,
  only?: string[]
) {
  if (task.type === 'container-service') {
    for (const volume of task.volumes.filter((v) => !v.inherited)) {
      yield {
        filename: join(path, volume.name + '-volume.tgz'),
        path: volume.containerPath,
      }
    }
  } else {
    // `a-b` and `a/b` flatten alike: of those, the least deep (then the first in sorted
    // order) keeps the name, the others' names carry a hash of their relative path, so a
    // store and a restore in another directory or order find the same archive
    const generates = task.generates
      .filter((g) => !g.inherited)
      .map((generate) => ({ generate, rel: relative(task.cwd, generate.path).split(sep).join(posix.sep) }))
    const holders = new Map<string, string>()
    for (const { rel } of [...generates].sort((a, b) => byDepth(a.rel, b.rel))) {
      const id = rel.split(posix.sep).join('-')
      if (!holders.has(id)) {
        holders.set(id, rel)
      }
    }
    for (const { generate, rel } of generates) {
      if (only && !only.includes(generate.path)) {
        continue
      }
      let generateId = rel.split(posix.sep).join('-')
      if (holders.get(generateId) !== rel) {
        generateId += '-' + createHash('sha256').update(rel).digest('hex').slice(0, 12)
      }
      yield {
        filename: join(path, generateId + '-generates.tgz'),
        path: generate.path,
      }
    }
  }
}

export async function storeCache(environment: Environment, path: string, workTree: WorkTree): Promise<void> {
  for (const task of iterateWorkTasks(workTree)) {
    const cachePath = getCacheDirectory(getWorkInstanceId(task))
    const sourceCacheDir = join(path, task.id())

    await moveFiles(task, environment, function* () {
      yield { from: join(cachePath, 'stats.json'), to: join(sourceCacheDir, 'stats.json') }
      yield { from: join(cachePath, 'description.json'), to: join(sourceCacheDir, 'description.json') }
    })

    await environment.file.createDirectory(sourceCacheDir)
    await task.runtime.archive(environment, sourceCacheDir)
  }

  for (const service of iterateWorkServices(workTree)) {
    const cachePath = getCacheDirectory(getWorkInstanceId(service))
    const sourceCacheDir = join(path, service.id())

    await moveFiles(service, environment, function* () {
      yield { from: join(cachePath, 'stats.json'), to: join(sourceCacheDir, 'stats.json') }
      yield { from: join(cachePath, 'description.json'), to: join(sourceCacheDir, 'description.json') }
    })

    await environment.file.createDirectory(sourceCacheDir)
    await service.runtime.archive(environment, sourceCacheDir)
  }
}

// `clean` is a command of the CLI: a server runs `exec` and `up` only, so no run of it removes the
// entries of a registry (CacheWriteRefusedError, see push-credentials.ts)
export async function cleanCache(
  workTree: WorkTree,
  environment: Environment,
  options?: { cache?: boolean }
): Promise<void> {
  for (const task of iterateWorkTasks(workTree)) {
    await task.runtime.remove(environment)

    if (options?.cache) {
      await task.data.caching.backend.clear(task.id(), environment)
    }

    const cachePath = getCacheDirectory(getWorkInstanceId(task))
    if (await environment.file.exists(cachePath)) {
      task.status.write('info', `remove cache ${cachePath}`)
      await environment.file.remove(cachePath)
    }
  }

  for (const service of iterateWorkServices(workTree)) {
    await service.runtime.remove(environment)

    if (options?.cache) {
      await service.data.caching.backend.clear(service.id(), environment)
    }
  }

  if (options?.cache) {
    // cached remote includes are kept like stored results, so they go with them
    await purgeGitSources()
  }

  if (workTree.environment.type === 'docker') {
    const removed = await removeOrphanedContainers(getContainerCli(workTree.environment))
    for (const id of removed) {
      environment.console.info(`removed container ${id.substring(0, 12)} left behind by a stopped run`)
    }
    for (const name of await removeOrphanedNetworks(getContainerCli(workTree.environment))) {
      environment.console.info(`removed network ${name} left behind by a stopped run`)
    }
  }
}
