import { AbortError } from '../executer/abort'
import {
  linkSync,
  rmdirSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { execFileSync, spawn } from 'child_process'
import { tmpdir } from 'os'
import { join } from 'path'
import { EventEmitter, once } from 'events'
import { Readable } from 'stream'
import { Parser } from 'tar'
import {
  applyWithinQuota,
  clearStateFiles,
  ENSURE_OUTPUT_FILES,
  ensurePersistentData,
  getPodForPersistence,
  getTransferPodScript,
  packSource,
  REMOVE_OTHER_STATES,
  SYNC_FILES,
} from './ensure-persistent-data'
import { getRunLabelValue } from './job-placement'
import { getClaimMountLabel, getStateFilesDir, getVolumeName, LIVE_FILES_DIR } from './volumes'
import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { HELPER_TOOLS_IMAGE, isTransferToolsPath, TRANSFER_BUSYBOX, TRANSFER_TOOLS_MOUNT } from './transfer-tools'

// a command of the transfer pod, without the busybox that runs it, which every one starts with
function viaBusybox(cmd: string[]): string[] {
  expect(cmd[0]).toBe(TRANSFER_BUSYBOX)
  return cmd.slice(1)
}

// the paths of the entries of an archive
async function listEntries(archive: NodeJS.ReadableStream): Promise<string[]> {
  const paths: string[] = []
  const parser = new Parser({
    onReadEntry: (entry) => {
      paths.push(entry.type === 'Link' ? `${entry.path} -> ${entry.linkpath}` : entry.path)
      entry.resume()
    },
  })
  await new Promise<void>((resolve, reject) => {
    parser.on('end', resolve)
    parser.on('error', reject)
    archive.pipe(parser)
  })
  return paths
}

// whether a file's id is exact, so packArchive packs its other links as links (on Windows
// it is not always)
function hasExactId(path: string): boolean {
  return Number.isSafeInteger(statSync(path).ino)
}

describe('packSource', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-pack-source-'))
    mkdirSync(join(root, 'api', 'src'), { recursive: true })
    writeFileSync(join(root, 'api', 'package.json'), '{}')
    writeFileSync(join(root, 'api', 'src', 'index.ts'), '')
    linkSync(join(root, 'api', 'src', 'index.ts'), join(root, 'api', 'src', 'linked.ts'))
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('puts a file where its mount reads it in the claim', async () => {
    const archive = packSource({
      localPath: join(root, 'api', 'package.json'),
      subPath: 'package.json-0123456789ab',
      matcher: () => true,
    })
    expect(await listEntries(archive)).toEqual(['package.json-0123456789ab'])
  })

  it('puts a directory and what is in it where its mount reads it in the claim', async () => {
    const archive = packSource({
      localPath: join(root, 'api', 'src'),
      subPath: 'src-0123456789ab',
      matcher: () => true,
    })
    const entries = await listEntries(archive)
    expect(entries[0]).toBe('src-0123456789ab/')
    // one of two hard-linked files links to the other at its place in the claim
    if (hasExactId(join(root, 'api', 'src', 'index.ts'))) {
      expect(entries.slice(1).sort()).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^src-0123456789ab\/(index|linked)\.ts -> src-0123456789ab\/(index|linked)\.ts$/),
        ])
      )
    }
    expect(entries.slice(1).every((entry) => entry.startsWith('src-0123456789ab/'))).toBe(true)
    expect(entries).toHaveLength(3)
  })

  it('packs a directory with several hard links, as links where their id is exact', async () => {
    mkdirSync(join(root, 'linked', 'node_modules'), { recursive: true })
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(root, 'linked', 'node_modules', `file-${i}.js`), `${i}`)
      linkSync(
        join(root, 'linked', 'node_modules', `file-${i}.js`),
        join(root, 'linked', 'node_modules', `link-${i}.js`)
      )
    }
    const archive = packSource({
      localPath: join(root, 'linked', 'node_modules'),
      subPath: 'node_modules-0123456789ab',
      matcher: () => true,
    })
    const entries = await listEntries(archive)
    expect(entries).toHaveLength(11)
    expect(
      entries.filter((entry) =>
        /^node_modules-0123456789ab\/(file|link)-(\d)\.js -> node_modules-0123456789ab\/(file|link)-\2\.js$/.test(entry)
      )
    ).toHaveLength(
      [0, 1, 2, 3, 4].filter((i) => hasExactId(join(root, 'linked', 'node_modules', `file-${i}.js`))).length
    )
  })
})

describe('the pod that copies files into a claim', () => {
  const notFound = () => Object.assign(new Error('not found'), { code: 404 })
  const quotaExceeded = () =>
    Object.assign(
      new Error(
        'HTTP-Code: 403\nBody: pods "x-upload" is forbidden: exceeded quota: hammerkit, requested: limits.memory=4Gi'
      ),
      { code: 403 }
    )
  const pod = { kind: 'Pod', apiVersion: 'v1', metadata: { namespace: 'ns', name: 'x-upload' } } as any

  function withCreate(create: () => Promise<any>) {
    return { objectApi: { read: async () => Promise.reject(notFound()), create } } as any
  }

  it('is created again once the quota of its namespace has room, as a Job would wait', async () => {
    const writes: string[] = []
    let calls = 0
    const created = await applyWithinQuota(
      withCreate(async () => {
        calls++
        if (calls < 3) {
          throw quotaExceeded()
        }
        return { ...pod, status: { phase: 'Pending' } }
      }),
      pod,
      { status: { write: (level: string, message: string) => writes.push(`${level} ${message}`) } } as any,
      1000,
      1
    )
    expect(created.status?.phase).toBe('Pending')
    expect(calls).toBe(3)
    expect(writes).toEqual(['info wait for room under the quota of ns'])
  })

  it('fails with what the cluster said once the quota had no room for its timeout', async () => {
    await expect(
      applyWithinQuota(
        withCreate(async () => Promise.reject(quotaExceeded())),
        pod,
        { status: { write: () => undefined } } as any,
        20,
        1
      )
    ).rejects.toThrow('exceeded quota')
  })

  it('stops waiting once its run is stopped', async () => {
    const abort = new AbortController()
    let calls = 0
    await expect(
      applyWithinQuota(
        withCreate(async () => {
          if (++calls === 2) {
            abort.abort()
          }
          throw quotaExceeded()
        }),
        pod,
        { status: { write: () => undefined } } as any,
        60_000,
        1,
        abort.signal
      )
    ).rejects.toBeInstanceOf(AbortError)
    expect(calls).toBe(2)
  })

  it('fails at once for any other refusal', async () => {
    let calls = 0
    await expect(
      applyWithinQuota(
        withCreate(async () => {
          calls++
          throw Object.assign(new Error('pods "x-upload" is forbidden: User cannot create pods'), { code: 403 })
        }),
        pod,
        { status: { write: () => undefined } } as any,
        1000,
        1
      )
    ).rejects.toThrow('cannot create pods')
    expect(calls).toBe(1)
  })
})

describe('setting up the claim of a task', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-persistent-data-'))
    writeFileSync(join(root, 'package.json'), '{}')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  // the console of a work item is what its task printed: what a run log and a sandbox's
  // exec return, so what hammerkit does to set it up goes to its own log only
  it('writes nothing to the output of the task', async () => {
    const pods: any[] = []
    const consoles: string[] = []
    const writes: string[] = []
    const install = {
      id: () => 'install',
      name: 'install',
      data: {},
      status: {
        console: (level: string, message: string) => consoles.push(`${level} ${message}`),
        write: (level: string, message: string) => writes.push(`${level} ${message}`),
      },
    } as any
    const notFound = () => Object.assign(new Error('not found'), { code: 404 })
    const instance = {
      objectApi: {
        read: async () => Promise.reject(notFound()),
        create: async (spec: any) => {
          if (spec.kind !== 'Pod') {
            return spec
          }
          pods.push(spec)
          return { ...spec, status: { phase: 'Running' } }
        },
      },
      coreApi: {
        deleteNamespacedPod: async () => ({}),
        readNamespacedPod: async () => Promise.reject(notFound()),
      },
      exec: {
        exec: async (
          _ns: string,
          _pod: string,
          _container: string,
          _cmd: string[],
          _out: any,
          _err: any,
          data: any
        ) => {
          const res = new EventEmitter()
          // the upload ends with its archive, the clear at once
          if (data instanceof Readable) {
            data.on('end', () => res.emit('close')).resume()
          } else {
            setImmediate(() => res.emit('close'))
          }
          return res
        },
      },
    } as any
    const env = { type: 'kubernetes', namespace: 'ns', httpRoutes: [], networkPolicyEnforced: false } as any
    const persistence = {
      volumes: [{ name: 'hammerkit-install', persistentVolumeClaim: { claimName: 'hammerkit-install' } }],
      sizes: { 'hammerkit-install': null },
      kept: [],
      workspace: [],
      mounts: [
        {
          mount: { name: 'hammerkit-install', mountPath: '/app/package.json', subPath: 'package.json' },
          cwd: '/app',
          uploadPath: '/dev/hammerkit/install',
        },
      ],
      sources: [
        {
          localPath: join(root, 'package.json'),
          containerPath: '/app/package.json',
          subPath: 'package.json',
          stateKey: 'package.json',
          matcher: () => true,
        },
      ],
      initCommands: [],
      files: [],
    }
    const environment = { hosted: false, file: { exists: async () => true }, abortCtrl: new AbortController() } as any

    await ensurePersistentData(instance, env as WorkKubernetesEnvironment, environment, install, persistence, {
      reset: true,
    })

    expect(consoles).toEqual([])
    expect(writes).toEqual(
      expect.arrayContaining([
        'debug ensure volume hammerkit-install',
        'debug start upload container',
        'debug create pod install-install-upload',
        'info clear what an earlier run left in /dev/hammerkit/install',
        `info upload ${join(root, 'package.json')}`,
        'debug delete pod install-install-upload',
      ])
    )
    // not the default limit of the namespace, which is sized for tasks: in run_V3McNvsJmu
    // four tasks and two of these at 4Gi each filled a quota of 26Gi
    expect(pods.map((pod) => pod.spec.containers[0].resources)).toEqual([
      { requests: { cpu: '50m', memory: '64Mi' }, limits: { memory: '512Mi' } },
    ])
  })

  // run_Kv-5lFVjvxEtgEjQ: Kubernetes made a directory of lcov.info, the subPath of an output
  // that is a file, and the task failed with EISDIR
  it('makes the outputs that are files before the task runs, without a src to upload', async () => {
    const commands: string[][] = []
    const coverage = { id: () => 'coverage', name: 'coverage', data: {}, status: { write: () => undefined } } as any
    const notFound = () => Object.assign(new Error('not found'), { code: 404 })
    const instance = {
      objectApi: {
        read: async () => Promise.reject(notFound()),
        create: async (spec: any) => (spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec),
      },
      coreApi: { deleteNamespacedPod: async () => ({}), readNamespacedPod: async () => Promise.reject(notFound()) },
      exec: {
        exec: async (_ns: string, _pod: string, _container: string, cmd: string[]) => {
          commands.push(viaBusybox(cmd))
          const res = new EventEmitter()
          setImmediate(() => res.emit('close'))
          return res
        },
      },
    } as any
    const env = { type: 'kubernetes', namespace: 'ns', httpRoutes: [], networkPolicyEnforced: false } as any
    const persistence = {
      volumes: [{ name: 'hammerkit-coverage', persistentVolumeClaim: { claimName: 'hammerkit-coverage' } }],
      sizes: { 'hammerkit-coverage': null },
      kept: [],
      workspace: [],
      mounts: [
        {
          mount: { name: 'hammerkit-coverage', mountPath: '/repo/lcov.info', subPath: 'lcov.info' },
          cwd: '/repo',
          uploadPath: '/dev/hammerkit/coverage',
        },
      ],
      sources: [],
      initCommands: [],
      files: ['lcov.info'],
    }
    const environment = { hosted: false, file: { exists: async () => true }, abortCtrl: new AbortController() } as any

    await ensurePersistentData(instance, env as WorkKubernetesEnvironment, environment, coverage, persistence)

    expect(commands).toEqual([['sh', '-c', ENSURE_OUTPUT_FILES, 'sh', '/dev/hammerkit/coverage', 'lcov.info']])
  })

  it('makes a missing output file empty, keeps one that is there, and replaces a directory an older version made', () => {
    const claim = mkdtempSync(join(tmpdir(), 'hammerkit-output-files-'))
    try {
      mkdirSync(join(claim, 'lcov.info'))
      writeFileSync(join(claim, 'lcov.info', 'left'), '')
      writeFileSync(join(claim, 'kept.txt'), 'from the last run')

      execFileSync('sh', [
        '-c',
        ENSURE_OUTPUT_FILES,
        'sh',
        claim,
        'lcov.info',
        'kept.txt',
        'report/out.xml',
        'pkg/dist/',
      ])

      expect(statSync(join(claim, 'lcov.info')).isFile()).toBe(true)
      expect(readFileSync(join(claim, 'lcov.info'), 'utf8')).toEqual('')
      expect(readFileSync(join(claim, 'kept.txt'), 'utf8')).toEqual('from the last run')
      expect(readFileSync(join(claim, 'report', 'out.xml'), 'utf8')).toEqual('')
      expect(statSync(join(claim, 'pkg', 'dist')).isDirectory()).toBe(true)
    } finally {
      rmSync(claim, { recursive: true, force: true })
    }
  })

  // a service of a service run takes the upload of a move while it serves
  it('keeps the upload pod of a service of a service run out of its Service, beside the pods of its claims', async () => {
    const created: any[] = []
    const api = {
      id: () => 'api',
      name: 'api',
      data: { type: 'container-service' },
      status: { write: () => undefined },
    } as any
    const instance = {
      objectApi: {
        read: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
        create: async (spec: any) => {
          created.push(spec)
          return spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec
        },
      },
      coreApi: {
        deleteNamespacedPod: async () => ({}),
        readNamespacedPod: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
      },
    } as any
    const env = {
      type: 'kubernetes',
      namespace: 'hk-run',
      httpRoutes: [],
      networkPolicyEnforced: false,
      server: {
        run: 'run_1',
        serviceRun: true,
        pools: [{ name: 'default', platform: { os: 'linux', arch: 'amd64' } }],
      },
    } as unknown as WorkKubernetesEnvironment
    const persistence = {
      volumes: [{ name: 'hammerkit-api', persistentVolumeClaim: { claimName: 'hammerkit-api' } }],
      sizes: { 'hammerkit-api': null },
      kept: [],
      workspace: [],
      mounts: [
        { mount: { name: 'hammerkit-api', mountPath: '/app/src', subPath: 'src' }, uploadPath: '/dev/hammerkit/api' },
      ],
      sources: [],
      initCommands: [],
      files: [],
    } as any
    await getPodForPersistence(instance, env, api, persistence, 'write', undefined, async () => undefined)
    const pod = created.find((spec) => spec.kind === 'Pod')
    const run = getRunLabelValue('run_1')
    const claim = getClaimMountLabel('hammerkit-api')
    expect(pod.metadata.labels).toEqual({
      'hammerkit.dev/run': run,
      [claim]: 'mounted',
      // on a server, the policy of the namespace for these pods lets nothing in or out
      'hammerkit.dev/network': 'limited',
      'hammerkit.dev/transfer': 'true',
    })
    expect(pod.spec.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution[0]).toEqual({
      labelSelector: { matchLabels: { [claim]: 'mounted' } },
      topologyKey: 'kubernetes.io/hostname',
    })
  })
})

// the pod a task's outputs are stored from (store after a restore into a new claim)
describe('the pod that reads the outputs of a task', () => {
  it('mounts only its outputs, and only the claims of those', async () => {
    const created: any[] = []
    const task = {
      id: () => 'job',
      name: 'job',
      data: { type: 'container-task' },
      status: { write: () => undefined },
    } as any
    const instance = {
      objectApi: {
        read: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
        create: async (spec: any) => {
          created.push(spec)
          return spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec
        },
      },
      coreApi: {
        deleteNamespacedPod: async () => ({}),
        readNamespacedPod: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
      },
    } as any
    const env = { type: 'kubernetes', namespace: 'hk-run', httpRoutes: [] } as unknown as WorkKubernetesEnvironment
    const output = { name: 'hammerkit-job', mountPath: '/repo/pkg/coverage/lcov.info', subPath: 'lcov.info' }
    const persistence = {
      volumes: [
        { name: 'hammerkit-job', persistentVolumeClaim: { claimName: 'hammerkit-job' } },
        { name: 'hammerkit-install', persistentVolumeClaim: { claimName: 'hammerkit-install' } },
      ],
      sizes: { 'hammerkit-job': null, 'hammerkit-install': null },
      kept: [],
      workspace: [],
      mounts: [
        {
          mount: { name: 'hammerkit-job', mountPath: '/repo/pkg', subPath: 'pkg', readOnly: true },
          cwd: '/repo/pkg',
          uploadPath: '/dev/hammerkit/job',
        },
        { mount: output, cwd: '/repo/pkg/coverage', uploadPath: '/dev/hammerkit/job' },
        {
          mount: {
            name: 'hammerkit-install',
            mountPath: '/repo/node_modules',
            subPath: 'node_modules',
            readOnly: true,
          },
          cwd: '/repo/node_modules',
          uploadPath: '/dev/hammerkit/install',
        },
      ],
      sources: [],
      initCommands: [],
      files: [],
    } as any
    await getPodForPersistence(instance, env, task, persistence, 'read', undefined, async () => undefined)
    const pod = created.find((spec) => spec.kind === 'Pod')
    // and its tools, read-only, where no output is
    expect(pod.spec.containers[0].volumeMounts).toEqual([output, TRANSFER_TOOLS_MOUNT])
    expect(pod.spec.volumes.map((volume: any) => volume.name)).toEqual(['hammerkit-job', 'hammerkit-transfer-tools'])
  })

  it('takes the nodes of its pool and the priority class of its run, and none without a class', async () => {
    const podOf = async (priorityClass?: string) => {
      const created: any[] = []
      const task = {
        id: () => 'job',
        name: 'job',
        data: { type: 'container-task' },
        status: { write: () => undefined },
      } as any
      const instance = {
        objectApi: {
          read: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
          create: async (spec: any) => {
            created.push(spec)
            return spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec
          },
        },
        coreApi: {
          deleteNamespacedPod: async () => ({}),
          readNamespacedPod: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
        },
      } as any
      const server = {
        run: 'run_1',
        pools: [{ name: 'default', platform: { os: 'linux', arch: 'amd64' }, nodeSelector: {}, tolerations: [] }],
        ...(priorityClass ? { priorityClass } : {}),
      }
      const env = {
        type: 'kubernetes',
        namespace: 'hk-run',
        httpRoutes: [],
        server,
      } as unknown as WorkKubernetesEnvironment
      const persistence = {
        volumes: [{ name: 'hammerkit-job', persistentVolumeClaim: { claimName: 'hammerkit-job' } }],
        sizes: { 'hammerkit-job': null },
        kept: [],
        workspace: [],
        mounts: [
          {
            mount: { name: 'hammerkit-job', mountPath: '/repo/pkg', subPath: 'pkg', readOnly: true },
            cwd: '/repo/pkg',
            uploadPath: '/dev/hammerkit/job',
          },
        ],
        sources: [],
        initCommands: [],
        files: [],
      } as any
      await getPodForPersistence(instance, env, task, persistence, 'read', undefined, async () => undefined)
      return created.find((spec) => spec.kind === 'Pod').spec
    }
    expect(await podOf('hk-high')).toMatchObject({
      automountServiceAccountToken: false,
      nodeSelector: { 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' },
      priorityClassName: 'hk-high',
    })
    expect(await podOf()).not.toHaveProperty('priorityClassName')
  })

  // an output may be anywhere, /bin included: what the pod runs comes from the folder of its tools
  it('runs the pinned busybox from a folder no output is mounted at, on its tools only', async () => {
    const created: any[] = []
    const instance = {
      objectApi: {
        read: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
        create: async (spec: any) => {
          created.push(spec)
          return spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec
        },
      },
      coreApi: {
        deleteNamespacedPod: async () => ({}),
        readNamespacedPod: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
      },
    } as any
    const env = { type: 'kubernetes', namespace: 'hk', httpRoutes: [], networkPolicyEnforced: false } as any
    const task = {
      id: () => 'job',
      name: 'job',
      data: { type: 'container-task' },
      status: { write: () => undefined },
    } as any
    const output = { name: 'hammerkit-job', mountPath: '/bin', subPath: 'bin', readOnly: false }
    const persistence = {
      volumes: [{ name: 'hammerkit-job', persistentVolumeClaim: { claimName: 'hammerkit-job' } }],
      sizes: { 'hammerkit-job': null },
      kept: [],
      workspace: [],
      mounts: [{ mount: output, cwd: '/bin', uploadPath: '/dev/hammerkit/job' }],
      sources: [],
      initCommands: [],
      files: [],
    } as any
    await getPodForPersistence(instance, env, task, persistence, 'read', undefined, async () => undefined)
    const pod = created.find((spec) => spec.kind === 'Pod')
    const [tools] = pod.spec.initContainers
    expect(tools.image).toBe(HELPER_TOOLS_IMAGE)
    expect(HELPER_TOOLS_IMAGE).toMatch(/^busybox:[\d.]+-musl@sha256:[0-9a-f]{64}$/)
    expect(tools.volumeMounts).toEqual([{ name: 'hammerkit-transfer-tools', mountPath: '/.hammerkit' }])
    expect(tools.securityContext).toMatchObject({ runAsNonRoot: true, readOnlyRootFilesystem: true })
    const [container] = pod.spec.containers
    expect(container.image).toBe(HELPER_TOOLS_IMAGE)
    expect(viaBusybox(container.command).slice(0, 2)).toEqual(['sh', '-c'])
    // what the cluster says of it names the task it helps
    expect(pod.metadata.annotations).toMatchObject({ 'hammerkit.dev/helper': 'download', 'hammerkit.dev/item': 'job' })
    expect(container.env).toEqual([{ name: 'PATH', value: '/.hammerkit/bin' }])
    expect(container.volumeMounts).toEqual([output, TRANSFER_TOOLS_MOUNT])
    // off a server, no labels of a network
    expect(pod.metadata.labels).not.toHaveProperty(['hammerkit.dev/transfer'])

    // an output in or over the folder of the tools would replace them: refused
    created.length = 0
    for (const mountPath of ['/.hammerkit/bin', '/.hammerkit/busybox', '/.hammerkit', '/.hammerkit/', '/']) {
      const over = {
        ...persistence,
        mounts: [{ mount: { ...output, mountPath }, cwd: mountPath, uploadPath: '/dev/hammerkit/job' }],
      }
      await expect(
        getPodForPersistence(instance, env, task, over, 'read', undefined, async () => undefined)
      ).rejects.toThrow(`job: an output can not be at ${mountPath}, /.hammerkit is the folder of hammerkit's tools`)
    }
    expect(created).toEqual([])
    expect(isTransferToolsPath('/.hammerkitx')).toBe(false)
    expect(isTransferToolsPath('/srv/.hammerkit')).toBe(false)
    expect(isTransferToolsPath('/.hammerkit/../bin')).toBe(false)
  })

  // A shell that ignores SIGTERM, as an interactive one or any process 1 without a trap does,
  // is killed after the grace period of its deletion: 30 seconds later, with exit code 137,
  // which the log of a failed run then shows as if the pod had failed.
  it('ends at once and well when it is deleted', async () => {
    const created: any[] = []
    const instance = {
      objectApi: {
        read: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
        create: async (spec: any) => {
          created.push(spec)
          return spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec
        },
      },
      coreApi: {
        deleteNamespacedPod: async () => ({}),
        readNamespacedPod: async () => Promise.reject(Object.assign(new Error('not found'), { code: 404 })),
      },
    } as any
    const env = { type: 'kubernetes', namespace: 'hk', httpRoutes: [], networkPolicyEnforced: false } as any
    const task = { id: () => 'job', name: 'job', data: { type: 'container-task' }, status: { write: () => undefined } }
    const persistence = {
      volumes: [{ name: 'hammerkit-job', persistentVolumeClaim: { claimName: 'hammerkit-job' } }],
      sizes: { 'hammerkit-job': null },
      kept: [],
      workspace: [],
      mounts: [
        { mount: { name: 'hammerkit-job', mountPath: '/repo' }, cwd: '/repo', uploadPath: '/dev/hammerkit/job' },
      ],
      sources: [],
      initCommands: [],
      files: [],
    } as any
    await getPodForPersistence(instance, env, task as any, persistence, 'write', undefined, async () => undefined)
    const [container] = created.find((spec) => spec.kind === 'Pod').spec.containers
    expect(container.tty).toBeUndefined()
    expect(viaBusybox(container.command)).toEqual(['sh', '-c', getTransferPodScript(TRANSFER_BUSYBOX)])
    // it runs in a Linux pod: Windows has no SIGTERM a shell could trap
    if (process.platform === 'win32') {
      return
    }
    // the script with a busybox that says when the trap is set and its sleep runs, run by the shell here
    const dir = mkdtempSync(join(tmpdir(), 'hammerkit-transfer-pod-'))
    try {
      const busybox = join(dir, 'busybox')
      writeFileSync(busybox, '#!/bin/sh\necho ready\nexec "$@"\n', { mode: 0o755 })
      const child = spawn('sh', ['-c', getTransferPodScript(busybox)], { stdio: ['ignore', 'pipe', 'ignore'] })
      const exited = once(child, 'exit')
      await once(child.stdout, 'data')
      const started = Date.now()
      child.kill('SIGTERM')
      const [code] = (await exited) as [number | null]
      expect(code).toBe(0)
      expect(Date.now() - started).toBeLessThan(2000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// a service run that moves to another commit: the pod of the commit before keeps its files
// until the new one is up, and a put back Deployment finds them again
describe('the files of a service of a service run', () => {
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-state-files-'))
    writeFileSync(join(root, 'package.json'), '{}')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  async function upload(
    dir: string,
    inUse: string[],
    uploaded: boolean,
    own = true,
    files: { keep?: string[]; live?: boolean } = {}
  ) {
    const commands: string[][] = []
    const archives: string[][] = []
    const writes: string[] = []
    const api = {
      id: () => 'api',
      name: 'api',
      data: { type: 'container-service' },
      status: { write: (level: string, message: string) => writes.push(`${level} ${message}`) },
    } as any
    const notFound = () => Object.assign(new Error('not found'), { code: 404 })
    const instance = {
      objectApi: {
        read: async () => Promise.reject(notFound()),
        create: async (spec: any) => (spec.kind === 'Pod' ? { ...spec, status: { phase: 'Running' } } : spec),
      },
      coreApi: {
        // the pods of the run: one of a Deployment mounts each folder of `inUse`, a Job's does not count
        listNamespacedPod: async () => ({
          items: [
            ...inUse.map((used) => ({
              metadata: { ownerReferences: [{ kind: 'ReplicaSet' }] },
              status: { phase: 'Running' },
              spec: {
                volumes: [{ name: 'claim', persistentVolumeClaim: { claimName: getVolumeName(api, env) } }],
                containers: [{ volumeMounts: [{ name: 'claim', subPath: `${used}/package.json` }] }],
              },
            })),
            {
              metadata: { ownerReferences: [{ kind: 'Job' }] },
              status: { phase: 'Running' },
              spec: {
                volumes: [{ name: 'claim', persistentVolumeClaim: { claimName: getVolumeName(api, env) } }],
                containers: [{ volumeMounts: [{ name: 'claim', subPath: '.hammerkit-files-job/dist' }] }],
              },
            },
          ],
        }),
        deleteNamespacedPod: async () => ({}),
        readNamespacedPod: async () => Promise.reject(notFound()),
      },
      exec: {
        exec: async (
          _ns: string,
          _pod: string,
          _container: string,
          cmd: string[],
          _out: any,
          _err: any,
          data: any,
          _tty: boolean,
          status: (status: any) => void
        ) => {
          const res = new EventEmitter()
          if (data instanceof Readable) {
            commands.push(viaBusybox(cmd))
            listEntries(data).then((entries) => {
              archives.push(entries)
              res.emit('close')
            })
          } else {
            commands.push(viaBusybox(cmd))
            const failed = cmd[1] === 'test' && !uploaded
            setImmediate(() => {
              status(
                failed
                  ? { status: 'Failure', message: 'command terminated with non-zero exit code' }
                  : { status: 'Success' }
              )
              res.emit('close')
            })
          }
          return res
        },
      },
    } as any
    const env = {
      type: 'kubernetes',
      namespace: 'hk-run',
      httpRoutes: [],
      networkPolicyEnforced: false,
      server: {
        run: 'run_1',
        serviceRun: true,
        pools: [{ name: 'default', platform: { os: 'linux', arch: 'amd64' } }],
      },
    } as unknown as WorkKubernetesEnvironment
    // the claim of the service, or only the one of a dep whose outputs it mounts
    const claim = own ? getVolumeName(api, env) : 'hammerkit-build'
    const persistence = {
      volumes: [{ name: 'hammerkit-api', persistentVolumeClaim: { claimName: claim } }],
      sizes: { 'hammerkit-api': null },
      kept: [],
      workspace: [],
      mounts: [
        {
          mount: {
            name: 'hammerkit-api',
            mountPath: '/app/package.json',
            subPath: `${files.live ? LIVE_FILES_DIR : dir}/package.json`,
          },
          cwd: '/app',
          uploadPath: '/dev/hammerkit/api',
        },
        {
          mount: { name: 'hammerkit-api', mountPath: '/var/lib/data', subPath: 'data' },
          cwd: '/var/lib/data',
          uploadPath: '/dev/hammerkit/api',
        },
      ],
      sources: [
        {
          localPath: join(root, 'package.json'),
          containerPath: '/app/package.json',
          subPath: `${dir}/package.json`,
          stateKey: '',
          matcher: () => true,
        },
      ],
      initCommands: [],
      files: [],
    }
    const environment = { hosted: false, file: { exists: async () => true }, abortCtrl: new AbortController() } as any
    await ensurePersistentData(instance, env, environment, api, persistence, { files: { dir, ...files } })
    return { commands, archives, writes }
  }

  it('go into a folder of their own, and the folders of other commits go apart from the one the pod mounts', async () => {
    const dir = getStateFilesDir('new-state')
    const keep = getStateFilesDir('old-state')
    const { commands, archives } = await upload(dir, [keep], false)
    expect(commands).toEqual([
      ['sh', '-c', REMOVE_OTHER_STATES, 'sh', '/dev/hammerkit/api', dir, keep],
      // what a failed upload left
      ['rm', '-rf', `/dev/hammerkit/api/${dir}`],
      ['tar', 'xf', '-', '-C', '/dev/hammerkit/api'],
      ['sh', '-c', 'mkdir -p "$1" && touch "$1/$2"', 'sh', `/dev/hammerkit/api/${dir}`, '.uploaded'],
    ])
    // not where the pod of the commit before reads its files
    expect(archives).toEqual([[`${dir}/package.json`]])
  })

  it('a restore of a task makes room the same way: other folders go but the mounted ones, its own is emptied', async () => {
    const commands: string[][] = []
    const instance = {
      exec: {
        exec: async (...args: any[]) => {
          commands.push(viaBusybox(args[3]))
          const res = new EventEmitter()
          setImmediate(() => {
            args[8]({ status: 'Success' })
            res.emit('close')
          })
          return res
        },
      },
    } as any
    const dir = getStateFilesDir('new-state')
    const mounted = [getStateFilesDir('b-state'), getStateFilesDir('a-state')]
    const build = { id: () => 'build', name: 'build', status: { write: () => undefined } } as any
    await clearStateFiles(instance, { namespace: 'hk-run' } as any, build, 'build-upload', dir, new Set(mounted))
    expect(commands).toEqual([
      ['sh', '-c', REMOVE_OTHER_STATES, 'sh', '/dev/hammerkit/build', dir, ...mounted.sort()],
      ['rm', '-rf', `/dev/hammerkit/build/${dir}`],
    ])
  })

  it('are not uploaded again into the folder the pod mounts, once they are there', async () => {
    const dir = getStateFilesDir('new-state')
    const { commands, writes } = await upload(dir, [dir], true)
    expect(commands).toEqual([
      ['sh', '-c', REMOVE_OTHER_STATES, 'sh', '/dev/hammerkit/api', dir, dir],
      ['test', '-e', `/dev/hammerkit/api/${dir}/.uploaded`],
    ])
    expect(writes).toContain('info the files of api are there already')
  })

  it('need no upload pod for a service that only mounts what its deps made', async () => {
    const dir = getStateFilesDir('new-state')
    const { commands } = await upload(dir, [], false, false)
    // its sources are uploaded as before, without a folder of its own to prepare
    expect(commands.map((command) => command[0])).toEqual(['tar'])
  })

  it('of a service that watches them are synced into the folder its pod mounts, from the folder of their state', async () => {
    const dir = getStateFilesDir('new-state')
    const before = getStateFilesDir('old-state')
    const { commands } = await upload(dir, [LIVE_FILES_DIR], false, true, { keep: [before], live: true })
    expect(commands).toEqual([
      // the folder of the state it runs at stays, to put back when the move does not get up
      ['sh', '-c', REMOVE_OTHER_STATES, 'sh', '/dev/hammerkit/api', dir, ...[LIVE_FILES_DIR, before].sort()],
      ['rm', '-rf', `/dev/hammerkit/api/${dir}`],
      ['tar', 'xf', '-', '-C', '/dev/hammerkit/api'],
      ['sh', '-c', 'mkdir -p "$1" && touch "$1/$2"', 'sh', `/dev/hammerkit/api/${dir}`, '.uploaded'],
      [
        'sh',
        '-c',
        SYNC_FILES,
        'sh',
        `/dev/hammerkit/api/${dir}`,
        `/dev/hammerkit/api/${LIVE_FILES_DIR}`,
        'package.json',
      ],
    ])
    // and from there also when they were uploaded already (a move back to the state before)
    const again = await upload(before, [LIVE_FILES_DIR], true, true, { keep: [before], live: true })
    expect(again.commands.slice(-1)).toEqual([
      [
        'sh',
        '-c',
        SYNC_FILES,
        'sh',
        `/dev/hammerkit/api/${before}`,
        `/dev/hammerkit/api/${LIVE_FILES_DIR}`,
        'package.json',
      ],
    ])
  })

  it('are uploaded again when the upload of the state did not go through', async () => {
    const dir = getStateFilesDir('new-state')
    const { archives } = await upload(dir, [dir], false)
    expect(archives).toEqual([[`${dir}/package.json`]])
  })

  it('are synced into the folder a service that watches them mounts, changing only what changed', () => {
    const claim = mkdtempSync(join(tmpdir(), 'hammerkit-live-claim-'))
    try {
      const from = join(claim, '.hammerkit-files-b')
      const live = join(claim, '.hammerkit-files-live')
      for (const dir of [from, live]) {
        mkdirSync(join(dir, 'src', 'app'), { recursive: true })
        writeFileSync(join(dir, 'src', 'app', 'same.ts'), 'same')
        writeFileSync(join(dir, 'angular.json'), dir === from ? '{"new":1}' : '{}')
      }
      writeFileSync(join(from, '.uploaded'), '')
      writeFileSync(join(from, 'src', 'app', 'added.ts'), 'added')
      mkdirSync(join(from, 'src', 'was-file'))
      writeFileSync(join(from, 'src', 'was-file', 'inside.ts'), 'inside')
      // a link needs a privilege on Windows
      const links = process.platform !== 'win32'
      if (links) {
        symlinkSync('app/same.ts', join(from, 'src', 'link.ts'))
      }
      writeFileSync(join(live, 'src', 'app', 'removed.ts'), 'removed')
      mkdirSync(join(live, 'src', 'gone', 'deep'), { recursive: true })
      writeFileSync(join(live, 'src', 'gone', 'deep', 'file.ts'), '')
      writeFileSync(join(live, 'src', 'was-file'), 'a file before')
      // a folder the pod mounts that the commit does not have: it is emptied, not removed
      mkdirSync(join(live, '.github', 'workflows'), { recursive: true })
      writeFileSync(join(live, '.github', 'workflows', 'ci.yaml'), '')
      const github = statSync(join(live, '.github'))
      const same = statSync(join(live, 'src', 'app', 'same.ts'))
      const config = statSync(join(live, 'angular.json'))

      execFileSync('sh', ['-c', SYNC_FILES, 'sh', from, live, '.github', 'angular.json'])

      expect(readdirSync(join(live, '.github'))).toEqual([])
      expect(statSync(join(live, '.github')).ino).toEqual(github.ino)
      rmdirSync(join(live, '.github'))
      const tree = (dir: string): string[] =>
        readdirSync(dir, { recursive: true, encoding: 'utf8' })
          .map((path) => path.split('\\').join('/'))
          .sort()
      expect(tree(live)).toEqual(tree(from).filter((path) => path !== '.uploaded'))
      expect(readFileSync(join(live, 'angular.json'), 'utf8')).toEqual('{"new":1}')
      expect(readFileSync(join(live, 'src', 'was-file', 'inside.ts'), 'utf8')).toEqual('inside')
      if (links) {
        expect(readlinkSync(join(live, 'src', 'link.ts'))).toEqual('app/same.ts')
      }
      // a file that did not change is not written, a changed one is written in place: a pod
      // that mounts it alone keeps seeing it
      expect(statSync(join(live, 'src', 'app', 'same.ts')).mtimeMs).toEqual(same.mtimeMs)
      expect(statSync(join(live, 'angular.json')).ino).toEqual(config.ino)
      // and once more changes nothing
      const before = statSync(join(live, 'angular.json')).mtimeMs
      execFileSync('sh', ['-c', SYNC_FILES, 'sh', from, live])
      expect(statSync(join(live, 'angular.json')).mtimeMs).toEqual(before)
    } finally {
      rmSync(claim, { recursive: true, force: true })
    }
  })

  it('are not synced from a folder that is not there', () => {
    const claim = mkdtempSync(join(tmpdir(), 'hammerkit-live-claim-'))
    try {
      expect(() =>
        execFileSync('sh', ['-c', SYNC_FILES, 'sh', join(claim, 'missing'), join(claim, 'live')], { stdio: 'pipe' })
      ).toThrow(/no files at/)
    } finally {
      rmSync(claim, { recursive: true, force: true })
    }
  })

  it('of other states are removed by the folder they are in only', () => {
    const claim = mkdtempSync(join(tmpdir(), 'hammerkit-state-claim-'))
    try {
      const states = ['a', 'b', 'c', 'd'].map((state) => `.hammerkit-files-${state}`)
      for (const name of [...states, 'data', 'package.json']) {
        mkdirSync(join(claim, name))
      }
      // the state of the work, and two that pods mount
      execFileSync('sh', ['-c', REMOVE_OTHER_STATES, 'sh', claim, states[0], states[2], states[3]])
      expect(readdirSync(claim).sort()).toEqual([states[0], states[2], states[3], 'data', 'package.json'])
      execFileSync('sh', ['-c', REMOVE_OTHER_STATES, 'sh', claim, states[0]])
      expect(readdirSync(claim).sort()).toEqual([states[0], 'data', 'package.json'])
    } finally {
      rmSync(claim, { recursive: true, force: true })
    }
  })
})
