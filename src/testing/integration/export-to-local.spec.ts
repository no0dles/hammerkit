import { getTestSuite } from '../get-test-suite'
import { join } from 'path'
import { requiresLinuxContainers } from '../requires-linux-containers'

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
      expect(result.success).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool'))).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash'))).toBeTruthy()
    })
  )
})
