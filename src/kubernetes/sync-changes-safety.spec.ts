import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  existsSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { tarFiles } from '../utils/tar-files'
import { getPodForPersistence } from './ensure-persistent-data'
import { APPLY_PATHS, podFolderOf, SYNC_CHANGES, syncChangedFiles } from './sync-changes'
import { WRITABLE_MOUNT_DIR } from './volumes'

vi.mock('./resources', async (original) => ({
  ...(await original<typeof import('./resources')>()),
  getItemSelector: () => 'hammerkit.io/item=svc',
}))
vi.mock('./ensure-persistent-data', () => ({
  getPodForPersistence: vi.fn(
    async (
      _i: unknown,
      _e: unknown,
      _s: unknown,
      _p: unknown,
      _t: unknown,
      _g: unknown,
      fn: (pod: string) => Promise<void>
    ) => fn('transfer-pod')
  ),
}))
vi.mock('./ensure-kubernetes-deployment-exists', () => ({ getServiceContainerName: () => 'api' }))

const itUnix = process.platform === 'win32' ? it.skip : it

// one exec of the fake cluster
interface Ran {
  container: string
  command: string[]
  input: Buffer
  // how many pieces the standard input came in
  pieces: number
}

// A cluster of the service's pods (each with the mount paths of its container), whose exec answers
// `answer`: a failure as the status says it, or the output it prints
// each cluster has an image of its own: the tools of an image are asked once, for the whole run
let images = 0
function clusterWith(
  pods: { name: string; image?: string; mounts: string[] }[],
  answer: (ran: Ran) => { failure?: string; exitCode?: number; output?: string } = () => ({})
) {
  const image = `api:${++images}`
  const ran: Ran[] = []
  const exec = {
    exec: vi.fn(
      async (
        _namespace: string,
        _pod: string,
        container: string,
        command: string[],
        stdout: NodeJS.WritableStream,
        _stderr: NodeJS.WritableStream,
        stdin: Readable | null,
        _tty: boolean,
        status?: (status: { status: string; message?: string; details?: unknown }) => void
      ) => {
        const chunks: Buffer[] = []
        let pieces = 0
        if (stdin) {
          for await (const chunk of stdin) {
            chunks.push(Buffer.from(chunk))
            pieces++
          }
        }
        const entry = { container, command, input: Buffer.concat(chunks), pieces }
        ran.push(entry)
        const result = answer(entry)
        if (result.output) {
          stdout.write(result.output)
        }
        const res = new EventEmitter()
        setImmediate(() => {
          if (result.failure) {
            status?.({
              status: 'Failure',
              message: result.failure,
              details:
                result.exitCode === undefined
                  ? undefined
                  : { causes: [{ reason: 'ExitCode', message: String(result.exitCode) }] },
            })
          }
          res.emit('close')
        })
        return res
      }
    ),
  }
  const coreApi = {
    listNamespacedPod: vi.fn(async () => ({
      items: pods.map((pod) => ({
        metadata: { name: pod.name },
        status: { phase: 'Running' },
        spec: {
          containers: [
            {
              name: 'api',
              image: pod.image ?? image,
              volumeMounts: pod.mounts.map((mountPath) => ({ name: 'claim', mountPath })),
            },
          ],
        },
      })),
    })),
  }
  return { instance: { exec, coreApi } as any, ran }
}

// a service with a writable twin at WRITABLE_MOUNT_DIR for each folder `rel` (its app mount is
// read only), and `others` for mounts that are not twins
function persistenceOf(dir: string, folders: string[], others: { rel: string; readOnly: boolean }[] = []) {
  return {
    mounts: [
      ...folders.flatMap((rel) => [
        {
          mount: { name: 'claim', mountPath: `/app/${rel}`, subPath: `${dir}/${rel}`, readOnly: true },
          sync: undefined,
        },
        {
          mount: {
            name: 'claim',
            mountPath: `${WRITABLE_MOUNT_DIR}/app/${rel}`,
            subPath: `${dir}/${rel}`,
            readOnly: false,
          },
          sync: true,
        },
      ]),
      ...others.map(({ rel, readOnly }) => ({
        mount: { name: 'claim', mountPath: `/app/${rel}`, subPath: `${dir}/${rel}`, readOnly },
        sync: undefined,
      })),
    ],
    volumes: [],
  } as any
}

const service = (id: string) => ({ id: () => id, name: 'api', data: {}, status: { write: vi.fn() } }) as any
const env = { namespace: 'hk-run' } as any
const twinOf = (rel: string) => `${WRITABLE_MOUNT_DIR}/app/${rel}`

describe('APPLY_PATHS does not take a path that is not a path of the folder', () => {
  let root: string
  let dst: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-safety-'))
    dst = join(root, 'folder')
    mkdirSync(join(dst, 'src'), { recursive: true })
  })

  itUnix('refuses a deletion of the folder itself, written as a trailing slash or an empty segment', () => {
    try {
      writeFileSync(join(dst, 'src', 'kept.ts'), 'kept')
      for (const record of ['d src/', 'd src//', 'd ', 'd /']) {
        execFileSync('sh', ['-c', APPLY_PATHS, 'sh', dst], { input: record, stdio: 'pipe' })
      }
      expect(existsSync(join(dst, 'src', 'kept.ts'))).toBe(true)
      expect(existsSync(dst)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('does not create the folder of the pod: a folder that is not there is an error', () => {
    try {
      const missing = join(root, 'missing')
      expect(() => execFileSync('sh', ['-c', APPLY_PATHS, 'sh', missing], { input: '', stdio: 'pipe' })).toThrow()
      expect(existsSync(missing)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('a batch into the pods of a service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const archive = tarFiles([{ path: 'src/a.ts', mode: 0o644, content: Buffer.from('A') }])
  const changes: FileChanges = { archive, written: ['src/a.ts'], deleted: [], restart: false }

  it('does not extract a batch when the script skipped one of its paths: a link is on its way, the file goes through the transfer pod', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-1', mounts: [twinOf('src')] }], (entry) =>
      entry.command[0] === 'sh' && entry.command[2] !== 'command -v tar && command -v tr && command -v rm'
        ? { output: 'skipped src/a.ts: a link or a file is in its way\n' }
        : {}
    )
    await syncChangedFiles(instance, env, service('svc-link'), persistenceOf('dir-link', ['src']), 'dir-link', changes)
    expect(ran.some((entry) => entry.command[0] === 'tar' && entry.container === 'api')).toBe(false)
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('takes only a pod whose container mounts the writable folder: a pod of an old template goes to the transfer pod', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-old', mounts: ['/app/src'] }])
    await syncChangedFiles(instance, env, service('svc-old'), persistenceOf('dir-old', ['src']), 'dir-old', changes)
    expect(ran.some((entry) => entry.container === 'api' && entry.command[0] === 'tar')).toBe(false)
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('takes a pod that mounts the writable folder, and extracts into that mount', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-new', mounts: ['/app/src', twinOf('src')] }])
    await syncChangedFiles(instance, env, service('svc-new'), persistenceOf('dir-new', ['src']), 'dir-new', changes)
    const extract = ran.find((entry) => entry.command[0] === 'tar' && entry.command[1] === 'xf')
    expect(extract?.command.slice(3, 5)).toEqual(['-C', twinOf('src')])
  })

  it('sends a large archive to the exec in pieces, not as one buffer', async () => {
    const big = tarFiles([{ path: 'src/big.bin', mode: 0o644, content: Buffer.alloc(2 * 1024 * 1024, 7) }])
    const { instance, ran } = clusterWith([{ name: 'api-big', mounts: [twinOf('src')] }])
    await syncChangedFiles(instance, env, service('svc-big'), persistenceOf('dir-big', ['src']), 'dir-big', {
      archive: big,
      written: ['src/big.bin'],
      deleted: [],
      restart: false,
    })
    const extract = ran.find((entry) => entry.command[0] === 'tar' && entry.command[1] === 'xf')
    expect(extract?.input.equals(big)).toBe(true)
    expect(extract?.pieces).toBeGreaterThan(1)
  })

  it('probes the tools of the image with tar, tr and rm, and answers "no tools" only on exit 127 or 1', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-probe', mounts: [twinOf('src')] }], (entry) =>
      entry.command[2]?.startsWith('command -v')
        ? { failure: 'command terminated with non-zero exit code', exitCode: 127 }
        : {}
    )
    await syncChangedFiles(
      instance,
      env,
      service('svc-probe'),
      persistenceOf('dir-probe', ['src']),
      'dir-probe',
      changes
    )
    const probe = ran.find((entry) => entry.command[2]?.startsWith('command -v'))
    expect(probe?.command[2]).toContain('command -v tar')
    expect(probe?.command[2]).toContain('command -v tr')
    expect(probe?.command[2]).toContain('command -v rm')
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('does not take a transient failure of the probe for an image without tar, and asks again', async () => {
    let fail = true
    const { instance, ran } = clusterWith([{ name: 'api-transient', mounts: [twinOf('src')] }], (entry) =>
      entry.command[2]?.startsWith('command -v') && fail ? { failure: 'pods "api-transient" not found' } : {}
    )
    const persistence = persistenceOf('dir-transient', ['src'])
    await expect(
      syncChangedFiles(instance, env, service('svc-transient'), persistence, 'dir-transient', changes)
    ).rejects.toThrow('not found')
    fail = false
    await syncChangedFiles(instance, env, service('svc-transient'), persistence, 'dir-transient', changes)
    expect(ran.filter((entry) => entry.command[2]?.startsWith('command -v'))).toHaveLength(2)
    expect(ran.some((entry) => entry.container === 'api' && entry.command[0] === 'tar')).toBe(true)
  })

  it('does not take an out-of-memory exit for an image without tar', async () => {
    const { instance } = clusterWith([{ name: 'api-oom', mounts: [twinOf('src')] }], (entry) =>
      entry.command[2]?.startsWith('command -v') ? { failure: 'killed', exitCode: 137 } : {}
    )
    await expect(
      syncChangedFiles(instance, env, service('svc-oom'), persistenceOf('dir-oom', ['src']), 'dir-oom', changes)
    ).rejects.toThrow('killed')
  })

  it('takes a missing executable as an image without the tools, from the probe of its image', async () => {
    const { instance } = clusterWith([{ name: 'api-distroless', mounts: [twinOf('src')] }], (entry) =>
      entry.command[2]?.startsWith('command -v') ? { failure: 'exec: "sh": executable file not found in $PATH' } : {}
    )
    await syncChangedFiles(instance, env, service('svc-distroless'), persistenceOf('dir-d', ['src']), 'dir-d', changes)
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('asks the probe again for a pod of another image, the answer is kept per image', async () => {
    const { instance: noTools, ran: first } = clusterWith(
      [{ name: 'api-a', image: 'api:old', mounts: [twinOf('src')] }],
      (entry) =>
        entry.command[2]?.startsWith('command -v')
          ? { failure: 'command terminated with non-zero exit code', exitCode: 1 }
          : {}
    )
    const id = 'svc-image'
    await syncChangedFiles(noTools, env, service(id), persistenceOf('dir-image', ['src']), 'dir-image', changes)
    expect(first.filter((entry) => entry.command[2]?.startsWith('command -v'))).toHaveLength(1)
    const { instance: withTools, ran: second } = clusterWith([
      { name: 'api-b', image: 'api:new', mounts: [twinOf('src')] },
    ])
    await syncChangedFiles(withTools, env, service(id), persistenceOf('dir-image', ['src']), 'dir-image', changes)
    expect(second.filter((entry) => entry.command[2]?.startsWith('command -v'))).toHaveLength(1)
    expect(second.some((entry) => entry.container === 'api' && entry.command[0] === 'tar')).toBe(true)
  })

  it('takes each batch part through the writable folder of its own mount, and logs which one', async () => {
    const persistence = persistenceOf('dir-groups', ['src', 'docs'])
    const { instance, ran } = clusterWith([{ name: 'api-groups', mounts: [twinOf('src'), twinOf('docs')] }])
    const both: FileChanges = {
      archive: tarFiles([
        { path: 'src/a.ts', mode: 0o644, content: Buffer.from('A') },
        { path: 'docs/b.md', mode: 0o644, content: Buffer.from('B') },
      ]),
      written: ['src/a.ts', 'docs/b.md'],
      deleted: [],
      restart: false,
    }
    const svc = service('svc-groups')
    await syncChangedFiles(instance, env, svc, persistence, 'dir-groups', both)
    const targets = ran.filter((entry) => entry.command[0] === 'tar').map((entry) => entry.command[4])
    expect(targets.sort()).toEqual([twinOf('docs'), twinOf('src')].sort())
    expect(svc.status.write).toHaveBeenCalledWith('info', expect.stringContaining('docs/b.md'))
    expect(getPodForPersistence).not.toHaveBeenCalled()
  })

  it('sends only the group a mount of a file touches through the transfer pod, and the others through their pod', async () => {
    // a file of the app is mounted inside src: src goes through the transfer pod, docs through its pod
    const persistence = persistenceOf('dir-mixed', ['src', 'docs'], [{ rel: 'src/config.json', readOnly: true }])
    const { instance, ran } = clusterWith([{ name: 'api-mixed', mounts: [twinOf('src'), twinOf('docs')] }])
    const both: FileChanges = {
      archive: tarFiles([
        { path: 'src/a.ts', mode: 0o644, content: Buffer.from('A') },
        { path: 'docs/b.md', mode: 0o644, content: Buffer.from('B') },
      ]),
      written: ['src/a.ts', 'docs/b.md'],
      deleted: [],
      restart: false,
    }
    await syncChangedFiles(instance, env, service('svc-mixed'), persistence, 'dir-mixed', both)
    expect(ran.filter((entry) => entry.command[0] === 'tar').map((entry) => entry.command[4])).toEqual([twinOf('docs')])
    expect(getPodForPersistence).toHaveBeenCalledTimes(1)
  })

  it('removes its temporary folder when the transfer pod fails after the folder is made', async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('hammerkit-sync-')).length
    // the transfer pod can not clear its staging folder: the upload never starts
    const { instance } = clusterWith([], () => ({ failure: 'boom' }))
    await expect(
      syncChangedFiles(instance, env, service('svc-tmp'), persistenceOf('dir-tmp', []), 'dir-tmp', changes)
    ).rejects.toThrow('boom')
    const after = readdirSync(tmpdir()).filter((name) => name.startsWith('hammerkit-sync-')).length
    expect(after).toBe(before)
  })

  it('sends a group through the transfer pod when its archive does not extract in the pod, and does not throw', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-x', mounts: [twinOf('src')] }], (entry) =>
      entry.command[0] === 'tar' ? { failure: 'tar: boom' } : {}
    )
    await expect(
      syncChangedFiles(
        instance,
        env,
        service('svc-extract'),
        persistenceOf('dir-extract', ['src']),
        'dir-extract',
        changes
      )
    ).resolves.toEqual([])
    expect(getPodForPersistence).toHaveBeenCalled()
    expect(ran.filter((entry) => entry.command[0] === 'tar' && entry.container === 'api')).toHaveLength(1)
  })

  it('does not ask an image again for the fast path once its archive failed to extract', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-y', mounts: [twinOf('src')] }], (entry) =>
      entry.command[0] === 'tar' ? { failure: 'tar: boom' } : {}
    )
    const svc = service('svc-extract-again')
    await syncChangedFiles(instance, env, svc, persistenceOf('dir-again', ['src']), 'dir-again', changes)
    ran.length = 0
    await syncChangedFiles(instance, env, svc, persistenceOf('dir-again', ['src']), 'dir-again', changes)
    expect(ran.some((entry) => entry.container === 'api')).toBe(false)
  })

  it('writes the count and the first five paths of a group to the status, not every path', async () => {
    const paths = Array.from({ length: 9 }, (_, i) => `src/f${i}.ts`)
    const many: FileChanges = {
      archive: tarFiles(paths.map((path) => ({ path, mode: 0o644, content: Buffer.from('x') }))),
      written: paths,
      deleted: [],
      restart: false,
    }
    const { instance } = clusterWith([{ name: 'api-many', mounts: [twinOf('src')] }])
    const svc = service('svc-many')
    await syncChangedFiles(instance, env, svc, persistenceOf('dir-many', ['src']), 'dir-many', many)
    const lines = svc.status.write.mock.calls.map((call: unknown[]) => String(call[1]))
    const line = lines.find((text: string) => text.includes('9 paths'))
    expect(line).toBe(`synced 9 paths: ${paths.slice(0, 5).join(', ')}, ... through ${twinOf('src')}`)
  })

  it('keeps the mtime of a file the transfer pod writes over an old one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hammerkit-mtime-'))
    try {
      const dst = join(root, 'claim')
      mkdirSync(dst, { recursive: true })
      writeFileSync(join(dst, 'a.ts'), 'old content')
      const src = join(root, 'staging')
      mkdirSync(join(src, 'files'), { recursive: true })
      writeFileSync(join(src, 'files', 'a.ts'), 'new content')
      const sandboxTime = new Date('2020-05-06T07:08:09Z')
      utimesSync(join(src, 'files', 'a.ts'), sandboxTime, sandboxTime)
      writeFileSync(join(src, 'deleted'), '')
      execFileSync('sh', ['-c', SYNC_CHANGES, 'sh', src, dst], { stdio: 'pipe' })
      expect(readFileSync(join(dst, 'a.ts'), 'utf8')).toBe('new content')
      expect(statSync(join(dst, 'a.ts')).mtime.getTime()).toBe(sandboxTime.getTime())
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('sends a group to the transfer pod when no pod of the service mounts its folder', async () => {
    const { instance, ran } = clusterWith([{ name: 'api-old', mounts: ['/app/src'] }])
    await syncChangedFiles(
      instance,
      env,
      service('svc-nopod'),
      persistenceOf('dir-nopod', ['src']),
      'dir-nopod',
      changes
    )
    expect(ran.some((entry) => entry.container === 'api' && entry.command[0] === 'tar')).toBe(false)
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('reports the paths the transfer pod skipped, as the result of the sync', async () => {
    const { instance } = clusterWith([], (entry) =>
      entry.command[0] === '/.hammerkit/busybox' && entry.command.includes(SYNC_CHANGES)
        ? { output: 'skipped src/x.ts: a link is in its way\n' }
        : {}
    )
    const skipped = await syncChangedFiles(
      instance,
      env,
      service('svc-skip'),
      persistenceOf('dir-skip', []),
      'dir-skip',
      changes
    )
    expect(skipped).toEqual(['skipped src/x.ts: a link is in its way'])
  })
})

describe('podFolderOf', () => {
  // a writable twin of the folder `rel` of the claim folder `dir`, and the app's read only mount
  const twinMount = (rel: string) => ({
    mount: { name: 'claim', mountPath: twinOf(rel), subPath: `dir/${rel}`, readOnly: false },
    sync: true,
  })
  const appMount = (rel: string, mountPath: string) => ({
    mount: { name: 'claim', mountPath, subPath: `dir/${rel}`, readOnly: true },
    sync: undefined,
  })

  it('takes the twin of the folder the path is in, and nothing for a path in none', () => {
    const persistence = { mounts: [appMount('src', '/app/src'), twinMount('src')] } as any
    expect(podFolderOf(persistence, 'dir', 'src/a.ts')).toEqual({ mountPath: twinOf('src'), rel: 'src' })
    expect(podFolderOf(persistence, 'dir', 'docs/a.md')).toBeUndefined()
  })

  it('takes nothing for a path under a folder that has a mount inside it (the inode rule)', () => {
    const persistence = { mounts: [twinMount('src'), appMount('src/config.json', '/app/src/config.json')] } as any
    expect(podFolderOf(persistence, 'dir', 'src/a.ts')).toBeUndefined()
  })
})

describe('the transfer pod writes through no link', () => {
  itUnix('replaces a link at the final place of a file, and leaves what it points to untouched', () => {
    const root = mkdtempSync(join(tmpdir(), 'hammerkit-final-'))
    try {
      const dst = join(root, 'claim')
      const outside = join(root, 'outside.ts')
      mkdirSync(dst, { recursive: true })
      writeFileSync(outside, 'victim')
      symlinkSync(outside, join(dst, 'link.ts'))
      const src = join(root, 'staging')
      mkdirSync(join(src, 'files'), { recursive: true })
      writeFileSync(join(src, 'files', 'link.ts'), 'new')
      writeFileSync(join(src, 'deleted'), '')
      // the transfer pod's script, as the staged folder and the claim folder are given
      execFileSync('sh', ['-c', SYNC_CHANGES, 'sh', src, dst], { stdio: 'pipe' })
      expect(readFileSync(outside, 'utf8')).toBe('victim')
      expect(readFileSync(join(dst, 'link.ts'), 'utf8')).toBe('new')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
