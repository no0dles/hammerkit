import { EventEmitter } from 'events'
import { Readable } from 'stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkItem } from '../planner/work-item'
import type { ContainerWorkService } from '../planner/work-service'
import type { FileChanges } from '../runtime/runtime'
import { tarFiles } from '../utils/tar-files'
import { syncChangedFiles } from './sync-changes'
import { getKubernetesPersistence, getVolumeName, LIVE_FILES_DIR, WRITABLE_MOUNT_DIR } from './volumes'

vi.mock('./resources', async (original) => ({
  ...(await original<typeof import('./resources')>()),
  getItemSelector: () => 'hammerkit.io/item=api',
}))
vi.mock('./ensure-kubernetes-deployment-exists', () => ({ getServiceContainerName: () => 'api' }))

// The fixtures of the volume tests: a service that mounts `.github` of its sandbox, and watches
// it (`watching`) or not (`api`)
function makeWorkItem<T extends object>(id: string, data: T): WorkItem<any> {
  return { id: () => id, name: id, data, status: { write: vi.fn() } } as any
}
const env = { namespace: 'hk-run', server: { run: 'run_1', serviceRun: true } } as any
const api = makeWorkItem<ContainerWorkService>('api', {
  type: 'container-service',
  name: 'api',
  mounts: [],
  src: [{ absolutePath: '/repo/.github', inherited: null, isFile: false, source: '', matcher: () => true }],
  volumes: [],
} as unknown as ContainerWorkService)
const watching = makeWorkItem<ContainerWorkService>('api', { ...api.data, continuous: true } as any)

// the mounts of a persistence, by where they are in the container
const byPath = (persistence: { mounts: { mount: any }[] }) =>
  Object.fromEntries(persistence.mounts.map(({ mount }) => [mount.mountPath, mount]))

describe('the writable hidden mount of a live service', () => {
  it('mounts the folder it watches writable at a hidden path, from the same claim and subPath', async () => {
    const persistence = await getKubernetesPersistence(watching, env, 'api-2')
    const app = byPath(persistence)['/repo/.github']
    const hidden = byPath(persistence)[`${WRITABLE_MOUNT_DIR}/repo/.github`]
    expect(hidden).toEqual({
      name: getVolumeName(watching, env),
      mountPath: `${WRITABLE_MOUNT_DIR}/repo/.github`,
      subPath: `${LIVE_FILES_DIR}/.github`,
      readOnly: false,
    })
    expect(hidden.name).toBe(app.name)
    expect(hidden.subPath).toBe(app.subPath)
  })

  it('leaves the mount the app sees read only', async () => {
    const persistence = await getKubernetesPersistence(watching, env, 'api-2')
    expect(byPath(persistence)['/repo/.github'].readOnly).toBe(true)
  })

  it('gives no hidden mount to a folder the service does not watch, which is the state of its deps', async () => {
    const build = makeWorkItem<any>('build', {
      type: 'container-task',
      name: 'build',
      mounts: [],
      src: [],
      generates: [
        { path: '/repo/dist', volumeName: '', inherited: null, resetOnChange: false, export: false, isFile: false },
      ],
    })
    const withDist = makeWorkItem<ContainerWorkService>('api', {
      ...watching.data,
      volumes: [
        {
          name: 'dist',
          containerPath: '/repo/dist',
          inherited: build,
          resetOnChange: false,
          export: false,
          readOnly: false,
        },
      ],
    } as any)
    const persistence = await getKubernetesPersistence(withDist, env, 'api-2')
    const hidden = persistence.mounts
      .map(({ mount }) => mount.mountPath)
      .filter((path) => path.startsWith(WRITABLE_MOUNT_DIR))
    expect(hidden).toEqual([`${WRITABLE_MOUNT_DIR}/repo/.github`])
  })

  it('gives no hidden mount to a service that does not watch its files', async () => {
    const persistence = await getKubernetesPersistence(api, env, 'api-2')
    expect(persistence.mounts.some(({ mount }) => mount.mountPath.startsWith(WRITABLE_MOUNT_DIR))).toBe(false)
  })

  it('gives no hidden mount outside a service run', async () => {
    const persistence = await getKubernetesPersistence(watching, { server: { run: 'run_1' } } as any, 'api-2')
    expect(persistence.mounts.some(({ mount }) => mount.mountPath.startsWith(WRITABLE_MOUNT_DIR))).toBe(false)
  })
})

// what the exec of the fake cluster ran, by container and command
function clusterWith(failing: (command: string[]) => string | undefined = () => undefined) {
  const ran: { command: string[]; input: Buffer }[] = []
  const exec = {
    exec: vi.fn(
      async (
        _namespace: string,
        _pod: string,
        _container: string,
        command: string[],
        _stdout: NodeJS.WritableStream,
        _stderr: NodeJS.WritableStream,
        stdin: Readable | null,
        _tty: boolean,
        status?: (status: { status: string; message?: string }) => void
      ) => {
        const chunks: Buffer[] = []
        if (stdin) {
          for await (const chunk of stdin) {
            chunks.push(Buffer.from(chunk))
          }
        }
        ran.push({ command, input: Buffer.concat(chunks) })
        const failure = failing(command)
        const res = new EventEmitter()
        setImmediate(() => {
          if (failure) {
            status?.({ status: 'Failure', message: failure })
          }
          res.emit('close')
        })
        return res
      }
    ),
  }
  // a running pod whose container mounts the writable twin, as the deployment makes it
  const coreApi = {
    listNamespacedPod: vi.fn(async () => ({
      items: [
        {
          metadata: { name: 'api-1' },
          status: { phase: 'Running' },
          spec: {
            containers: [
              {
                name: 'api',
                image: 'api:1',
                volumeMounts: [{ name: 'claim', mountPath: `${WRITABLE_MOUNT_DIR}/repo/.github` }],
              },
            ],
          },
        },
      ],
    })),
  }
  return { instance: { exec, coreApi } as any, ran }
}

describe('a batch of a live service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('takes the fast path: the archive is extracted into the hidden mount, not through the transfer pod', async () => {
    const persistence = await getKubernetesPersistence(watching, env, 'api-2')
    const archive = tarFiles([{ path: '.github/ci.yml', mode: 0o644, content: Buffer.from('on: push') }])
    const changes: FileChanges = { archive, written: ['.github/ci.yml'], deleted: ['.github/old.yml'], restart: false }
    const { instance, ran } = clusterWith()
    await syncChangedFiles(instance, env, watching, persistence, LIVE_FILES_DIR, changes)
    const extract = ran.find((entry) => entry.command[0] === 'tar' && entry.command[1] === 'xf')
    expect(extract?.command).toEqual([
      'tar',
      'xf',
      '-',
      '-C',
      `${WRITABLE_MOUNT_DIR}/repo/.github`,
      '--strip-components=1',
    ])
    expect(extract?.input.equals(archive)).toBe(true)
    const apply = ran.find(
      (entry) => entry.command[0] === 'sh' && entry.command[1] === '-c' && !entry.command[2].startsWith('command -v')
    )
    expect(apply?.command[apply.command.length - 1]).toBe(`${WRITABLE_MOUNT_DIR}/repo/.github`)
    expect(apply?.input.toString('utf8')).toBe('d old.yml\0w ci.yml')
    // the transfer pod runs busybox from its own folder, which no exec of the fast path does
    expect(ran.some((entry) => entry.command[0].startsWith('/.hammerkit/'))).toBe(false)
  })
})
