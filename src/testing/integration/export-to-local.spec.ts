import { getTestSuite } from '../get-test-suite'
import { join } from 'path'
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from 'fs'
import { requiresLinuxContainers } from '../requires-linux-containers'
import { SchedulerResult } from '../../executer/scheduler/scheduler-result'

// [DEBUG-e7c1] what is on the host under dir: every entry, and where each symlink points
function describeHostTree(dir: string): string {
  if (!existsSync(dir)) {
    return `[DEBUG-e7c1] ${dir} does not exist`
  }
  const lines = readdirSync(dir, { recursive: true }).map((name) => {
    const path = join(dir, name.toString())
    const stats = lstatSync(path)
    if (stats.isSymbolicLink()) {
      const target = readlinkSync(path)
      return `${name} -> ${target} (${existsSync(path) ? 'resolves' : 'dangling'})`
    }
    return `${name}${stats.isDirectory() ? '/' : ''}`
  })
  const debugFile = join(dir, 'debug-e7c1.log')
  const debug = existsSync(debugFile) ? readFileSync(debugFile, 'utf8') : '[DEBUG-e7c1] no export log'
  return `[DEBUG-e7c1] ${dir}:\n${lines.join('\n')}\n${debug}`
}

// [DEBUG-e7c1] the state of every task of the run, with the error a failing one stopped with
function describeRun(result: SchedulerResult): string {
  const lines = Object.entries(result.state.tasks).map(([name, task]) => {
    const current = task.state.current
    return `${name}: ${current.type}${current.type === 'error' ? ` ${current.errorMessage}` : ''}`
  })
  return `[DEBUG-e7c1] run success ${result.success}:\n${lines.join('\n')}`
}

describe('export to local', () => {
  const suite = getTestSuite('export-to-local', ['.hammerkit.yaml', 'package.json'])

  afterAll(() => suite.close())

  it(
    'should export the directories of a container task to the host for a local task',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'use_plain' })
      const result = await cli.runExec()
      expect(result.success, describeRun(result) + describeHostTree(environment.cwd)).toBeTruthy()
      expect(
        existsSync(join(environment.cwd, 'node_modules/.bin/tool')),
        describeHostTree(environment.cwd)
      ).toBeTruthy()
      expect(
        existsSync(join(environment.cwd, 'dashboard/node_modules/.bin/dash')),
        describeHostTree(environment.cwd)
      ).toBeTruthy()
    })
  )

  it(
    'should export the directories of a container task with mounts to the host for a local task',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'use_mounts' })
      const result = await cli.runExec()
      expect(result.success, describeRun(result) + describeHostTree(environment.cwd)).toBeTruthy()
      expect(
        existsSync(join(environment.cwd, 'node_modules/.bin/tool')),
        describeHostTree(environment.cwd)
      ).toBeTruthy()
      expect(
        existsSync(join(environment.cwd, 'dashboard/node_modules/.bin/dash')),
        describeHostTree(environment.cwd)
      ).toBeTruthy()
    })
  )

  it(
    'should export the directories again when the container task is restored from the cache',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'use_mounts' })
      expect((await cli.runExec()).success).toBeTruthy()

      await environment.file.remove(join(environment.cwd, 'node_modules'))
      await environment.file.remove(join(environment.cwd, 'dashboard/node_modules'))

      const result = await cli.runExec()
      expect(result.success, describeRun(result) + describeHostTree(environment.cwd)).toBeTruthy()
      expect(
        existsSync(join(environment.cwd, 'node_modules/.bin/tool')),
        describeHostTree(environment.cwd)
      ).toBeTruthy()
      expect(
        existsSync(join(environment.cwd, 'dashboard/node_modules/.bin/dash')),
        describeHostTree(environment.cwd)
      ).toBeTruthy()
    })
  )
})
