import { join } from 'path'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'fs'
import { Readable } from 'stream'
import { Container, ContainerCreateOptions } from 'dockerode'
import { createTestCase } from '../testing/test-case'
import { createCli } from '../program'
import { Cli } from '../cli'
import { buildCreateOptions, exportGenerates } from './docker-task'
import { innermostMount, prepareMounts } from './execution-steps'
import { packArchive } from '../utils/tar'
import { ContainerWorkTask, WorkTaskGenerate } from '../planner/work-task'
import { WorkItem } from '../planner/work-item'
import { WorkMount } from '../planner/work-mount'

// On Linux hammerkit runs a container as the host's uid:gid, so files it writes
// into the project belong to the user. That uid has no home in the image, and
// Docker sets HOME=/, which isn't writable: npm, dotnet, go and maven fail to
// create their caches. The container gets a writable HOME instead.
describe('container task environment', () => {
  async function createOptions(name: string, task: { [key: string]: unknown }, user: string | null) {
    let env: string[] = []
    await createTestCase(name, {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.hammerkit.yaml': { tasks: { build: { image: 'alpine:3.21', cmds: ['true'], ...task } } },
    }).setup(async (cwd, environment) => {
      const cli = await createCli(join(cwd, '.hammerkit.yaml'), environment, { taskName: 'build' })
      const item = cli.task('build') as any
      item.data.user = user
      env = buildCreateOptions(item, 'state', {}, environment, { env: {}, binds: [] }).Env ?? []
    })
    return env
  }

  it('gives a container running as the host user a writable HOME', async () => {
    expect(await createOptions('home-for-user', {}, '1001:1001')).toContain('HOME=/tmp')
  })

  it('keeps a HOME the task declares', async () => {
    const env = await createOptions('home-declared', { envs: { HOME: '/work' } }, '1001:1001')
    expect(env).toContain('HOME=/work')
    expect(env).not.toContain('HOME=/tmp')
  })

  it("leaves the image's HOME alone when it runs as the image's user", async () => {
    expect((await createOptions('home-image-user', {}, null)).some((e) => e.startsWith('HOME='))).toBe(false)
  })
})

// A task that adds capabilities (`capAdd`), such as SYS_ADMIN for a daemonless image build
describe('container task capabilities', () => {
  async function createHostConfig(
    name: string,
    task: { [key: string]: unknown },
    hosted?: { capabilityRuntime?: string }
  ) {
    let config: ContainerCreateOptions['HostConfig']
    await createTestCase(name, {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.hammerkit.yaml': { tasks: { build: { image: 'moby/buildkit:v0.25.1', cmds: ['true'], ...task } } },
    }).setup(async (cwd, environment) => {
      const cli = await createCli(join(cwd, '.hammerkit.yaml'), environment, { taskName: 'build' })
      const item = cli.task('build') as any
      const on = hosted ? { ...environment, hosted: { catalog: {} as any, ...hosted } } : environment
      config = buildCreateOptions(item, 'state', {}, on, { env: {}, binds: [] }).HostConfig
    })
    return config
  }

  it('adds what the task names, on this machine as on the docker host of a server', async () => {
    expect((await createHostConfig('cap-none', {}))?.CapAdd).toBeUndefined()
    const local = await createHostConfig('cap-local', { capAdd: ['SYS_ADMIN'] })
    expect(local?.CapAdd).toEqual(['SYS_ADMIN'])
    expect(local?.Runtime).toBeUndefined()
    // on a server only in the sandboxed runtime the operator names
    const hosted = await createHostConfig('cap-hosted', { capAdd: ['SYS_ADMIN'] }, { capabilityRuntime: 'runsc' })
    expect(hosted).toMatchObject({ CapAdd: ['SYS_ADMIN'], Runtime: 'runsc' })
    // the others keep the daemon's default runtime
    expect((await createHostConfig('cap-hosted-none', {}, { capabilityRuntime: 'runsc' }))?.Runtime).toBeUndefined()
  })

  it('refuses capabilities on a server without a sandboxed runtime', async () => {
    await expect(createHostConfig('cap-unsandboxed', { capAdd: ['SYS_ADMIN'] }, {})).rejects.toThrow(
      'build: adds the capabilities SYS_ADMIN, which this server grants in no sandboxed runtime'
    )
  })
})

// A container task of the run, as the planner has it
function containerTask(cli: Cli, name: string): WorkItem<ContainerWorkTask> {
  return cli.task(name) as WorkItem<ContainerWorkTask>
}

// One entry of a tar archive, as a container's archive holds it: a regular file with content
function tarEntry(name: string, content: string): Buffer {
  const data = Buffer.from(content)
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const byte of header) {
    sum += byte
  }
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  const padding = Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length)
  return Buffer.concat([header, data, padding, Buffer.alloc(1024)])
}

// The outputs of a container task are copied out of it into the folders of the host
describe('container task outputs on the host', () => {
  it('creates the folder of an output nested under a mount as the user, before the container starts', async () => {
    await createTestCase('output-under-mount', {
      '.hammerkit.yaml': {
        tasks: {
          build: {
            image: 'alpine:3.21',
            mounts: ['.'],
            generates: [{ path: 'node_modules', export: true }],
            cmds: ['true'],
          },
        },
      },
    }).setup(async (cwd, environment) => {
      const cli = await createCli(join(cwd, '.hammerkit.yaml'), environment, { taskName: 'build' })
      await prepareMounts(containerTask(cli, 'build'), environment)
      const stats = lstatSync(join(cwd, 'node_modules'))
      expect(stats.isDirectory()).toBe(true)
      // Windows has no uids: there the owner is not checked
      const uid = process.getuid?.()
      if (uid !== undefined) {
        expect(stats.uid).toBe(uid)
      }
    })
  })

  it('leaves the folder of an output that no mount holds to the container', async () => {
    await createTestCase('output-without-mount', {
      '.hammerkit.yaml': {
        tasks: { build: { image: 'alpine:3.21', generates: [{ path: 'dist', export: true }], cmds: ['true'] } },
      },
    }).setup(async (cwd, environment) => {
      const cli = await createCli(join(cwd, '.hammerkit.yaml'), environment, { taskName: 'build' })
      await prepareMounts(containerTask(cli, 'build'), environment)
      expect(existsSync(join(cwd, 'dist'))).toBe(false)
    })
  })

  it('creates nothing under a mount for an output that is the mount itself', async () => {
    await createTestCase('output-is-mount', {
      '.hammerkit.yaml': {
        tasks: {
          build: { image: 'alpine:3.21', mounts: ['app'], generates: [{ path: 'app', export: true }], cmds: ['true'] },
        },
      },
    }).setup(async (cwd, environment) => {
      const cli = await createCli(join(cwd, '.hammerkit.yaml'), environment, { taskName: 'build' })
      await prepareMounts(containerTask(cli, 'build'), environment)
      expect(readdirSync(join(cwd, 'app'))).toEqual([])
    })
  })

  it('creates a file output as a file, not as a folder under a mount', async () => {
    await createTestCase('file-output-under-mount', {
      '.hammerkit.yaml': {
        tasks: { build: { image: 'alpine:3.21', mounts: ['.'], generates: ['out.txt'], cmds: ['true'] } },
      },
    }).setup(async (cwd, environment) => {
      const cli = await createCli(join(cwd, '.hammerkit.yaml'), environment, { taskName: 'build' })
      await prepareMounts(containerTask(cli, 'build'), environment)
      expect(statSync(join(cwd, 'out.txt')).isFile()).toBe(true)
    })
  })

  it('takes the innermost of the mounts that hold an output', () => {
    const root: WorkMount = {
      localPath: '/work/root',
      containerPath: '/app',
      isFile: false,
      mount: '/work/root:/app',
      readOnly: false,
    }
    const app: WorkMount = {
      localPath: '/work/app',
      containerPath: '/app/app',
      isFile: false,
      mount: '/work/app:/app/app',
      readOnly: false,
    }
    expect(innermostMount([root, app], '/app/app/node_modules')).toBe(app)
    expect(innermostMount([app, root], '/app/app/node_modules')).toBe(app)
    expect(innermostMount([root, app], '/app/dist')).toBe(root)
    expect(innermostMount([app], '/other/node_modules')).toBeUndefined()
  })

  it('fails the export, naming the folder, when tar cannot write an entry of the output', async () => {
    await createTestCase('export-blocked', {
      '.hammerkit.yaml': {
        tasks: {
          build: { image: 'alpine:3.21', generates: [{ path: 'out/node_modules', export: true }], cmds: ['true'] },
        },
      },
      'src/node_modules/.bin/tool': 'tool\n',
      // a file where the archive needs a folder
      'out/node_modules/.bin': 'in the way\n',
    }).setup(async (cwd, environment) => {
      const archive = packArchive({ cwd: join(cwd, 'src') }, ['node_modules'])
      const container = { getArchive: async () => archive } as unknown as Container
      const generate = { path: join(cwd, 'out/node_modules'), export: true } as WorkTaskGenerate
      await expect(exportGenerates(environment, container, [generate])).rejects.toThrow(
        `export of ${join(cwd, 'out/node_modules')} failed`
      )
    })
  })

  // node-tar warns with TAR_ENTRY_INFO for a `/` it strips from the entry name: "top//abs.txt"
  it('passes an export whose only warning is an info', async () => {
    await createTestCase('export-info-only', {
      '.hammerkit.yaml': {
        tasks: { build: { image: 'alpine:3.21', generates: [{ path: 'out', export: true }], cmds: ['true'] } },
      },
    }).setup(async (cwd, environment) => {
      const archive = Readable.from([tarEntry('top//abs.txt', 'hello\n')])
      const container = { getArchive: async () => archive } as unknown as Container
      const generate = { path: join(cwd, 'out'), export: true } as WorkTaskGenerate
      await exportGenerates(environment, container, [generate])
      expect(readFileSync(join(cwd, 'out', 'abs.txt'), 'utf8')).toBe('hello\n')
    })
  })
})
