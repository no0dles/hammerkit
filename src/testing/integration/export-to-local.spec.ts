import { getTestSuite } from '../get-test-suite'
import { join } from 'path'
import { statSync } from 'fs'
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
      // the folders Docker would create as root under the bind mount are the user's
      const uid = process.getuid?.()
      if (uid !== undefined) {
        expect(statSync(join(environment.cwd, 'node_modules')).uid).toBe(uid)
      }
    })
  )

  // the container task is the one run, so its outputs are restored by its own cache hit
  it(
    'should export the directories of a container task with mounts again on a cache hit',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'install_mounts' })
      expect((await cli.runExec()).success).toBeTruthy()

      await environment.file.remove(join(environment.cwd, 'node_modules'))
      await environment.file.remove(join(environment.cwd, 'dashboard/node_modules'))

      const result = await cli.runExec()
      expect(result.success).toBeTruthy()
      expect(result.state.tasks['install_mounts'].state.current).toMatchObject({ type: 'completed', cached: true })
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool'))).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash'))).toBeTruthy()
    })
  )

  it(
    'should export the directories of a plain container task again on a cache hit',
    requiresLinuxContainers(async () => {
      const { cli, environment } = await suite.setup({ taskName: 'install_plain' })
      expect((await cli.runExec()).success).toBeTruthy()

      await environment.file.remove(join(environment.cwd, 'node_modules'))
      await environment.file.remove(join(environment.cwd, 'dashboard/node_modules'))

      const result = await cli.runExec()
      expect(result.success).toBeTruthy()
      expect(result.state.tasks['install_plain'].state.current).toMatchObject({ type: 'completed', cached: true })
      expect(await environment.file.exists(join(environment.cwd, 'node_modules/.bin/tool'))).toBeTruthy()
      expect(await environment.file.exists(join(environment.cwd, 'dashboard/node_modules/.bin/dash'))).toBeTruthy()
    })
  )
})
