import { getTestSuite } from '../get-test-suite'
import { join } from 'path'
import { existsSync, readdirSync, statSync } from 'fs'
import { requiresLinuxContainers } from '../requires-linux-containers'
import { getCacheDirectory } from '../../optimizer/get-cache-directory'
import { getWorkInstanceId } from '../../planner/work-instance-id'
import { CliExecResult } from '../../cli'

// [DEBUG-5b8e] how the install of a run went, what its cache folder holds and what the host has
async function describeInstall(cli: CliExecResult['state'] | any, result: any, install: string, dir: string) {
  const cacheDir = getCacheDirectory(getWorkInstanceId(cli.task(install)))
  const cache = existsSync(cacheDir)
    ? readdirSync(cacheDir).map((file) => `${file} ${statSync(join(cacheDir, file)).size}`)
    : ['missing']
  const host = ['node_modules', 'dashboard/node_modules'].map((path) => {
    const full = join(dir, path)
    return `${path} ${existsSync(full) ? readdirSync(full).join(',') || 'empty' : 'missing'}`
  })
  return `[DEBUG-5b8e] ${install} ${JSON.stringify(result.state.tasks[install].state.current)}\ncache: ${cache.join(
    ', '
  )}\nhost: ${host.join('; ')}`
}

describe('export to local', () => {
  const suite = getTestSuite('export-to-local', ['.hammerkit.yaml', 'package.json'])

  afterAll(() => suite.close())

  it(
    'should export the directories of a container task to the host for a local task',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'use_plain' })
      const result = await cli.runExec()
      expect(result.success).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool'))).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash'))).toBeTruthy()
    })
  )

  it(
    'should export the directories of a container task with mounts to the host for a local task',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'use_mounts' })
      const result = await cli.runExec()
      expect(result.success).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool'))).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash'))).toBeTruthy()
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
      const info = await describeInstall(cli, result, 'install_mounts', environment.cwd)
      expect(result.success, info).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool')), info).toBeTruthy()
      expect(
        await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash')),
        info
      ).toBeTruthy()
    })
  )

  it(
    'should export the directories of a plain container task again when it is restored from the cache',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'use_plain' })
      expect((await cli.runExec()).success).toBeTruthy()

      await environment.file.remove(join(environment.cwd, 'node_modules'))
      await environment.file.remove(join(environment.cwd, 'dashboard/node_modules'))

      const result = await cli.runExec()
      const info = await describeInstall(cli, result, 'install_plain', environment.cwd)
      expect(result.success, info).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool')), info).toBeTruthy()
      expect(
        await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash')),
        info
      ).toBeTruthy()
    })
  )
})
