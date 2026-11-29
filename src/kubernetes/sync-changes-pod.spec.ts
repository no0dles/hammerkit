import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { tarFiles } from '../utils/tar-files'
import { APPLY_PATHS, podFolderOf, syncChangedFiles } from './sync-changes'
import { getPodForPersistence } from './ensure-persistent-data'

vi.mock('./resources', () => ({ getItemSelector: () => 'hammerkit.io/item=svc' }))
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
vi.mock('./ensure-kubernetes-deployment-exists', () => ({ getServiceContainerName: () => 'web' }))

// the script runs in a shell of the pod, which the Windows runners have no sh for
const itUnix = process.platform === 'win32' ? it.skip : it

describe('APPLY_PATHS', () => {
  function claim() {
    const root = mkdtempSync(join(tmpdir(), 'hammerkit-apply-'))
    const dst = join(root, 'folder')
    mkdirSync(join(dst, 'src'), { recursive: true })
    return { root, dst }
  }
  // the records the server writes: `d <path>` for a gone path, `w <path>` for a written one
  const apply = (dst: string, records: string[]) =>
    execFileSync('sh', ['-c', APPLY_PATHS, 'sh', dst], { input: records.join('\0'), stdio: 'pipe' }).toString()

  itUnix('removes a gone path, and leaves the others', () => {
    const { root, dst } = claim()
    try {
      writeFileSync(join(dst, 'src', 'gone.ts'), 'gone')
      writeFileSync(join(dst, 'src', 'kept.ts'), 'kept')
      apply(dst, ['d src/gone.ts'])
      expect(existsSync(join(dst, 'src', 'gone.ts'))).toBe(false)
      expect(readFileSync(join(dst, 'src', 'kept.ts'), 'utf8')).toBe('kept')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('makes the folders of a written path, and clears a link where the file goes', () => {
    const { root, dst } = claim()
    try {
      writeFileSync(join(root, 'outside.ts'), 'outside')
      symlinkSync(join(root, 'outside.ts'), join(dst, 'src', 'link.ts'))
      apply(dst, ['w src/lib/new.ts', 'w src/link.ts'])
      expect(existsSync(join(dst, 'src', 'lib'))).toBe(true)
      expect(existsSync(join(dst, 'src', 'link.ts'))).toBe(false)
      expect(readFileSync(join(root, 'outside.ts'), 'utf8')).toBe('outside')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('makes no folder for a gone path', () => {
    const { root, dst } = claim()
    try {
      apply(dst, ['d src/lib/gone.ts'])
      expect(existsSync(join(dst, 'src', 'lib'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('skips a path with a .. or . segment or a leading slash, and removes nothing outside', () => {
    const { root, dst } = claim()
    try {
      writeFileSync(join(root, 'outside.ts'), 'outside')
      const out = apply(dst, ['d ../outside.ts', 'd src/../../outside.ts', 'd /etc/hosts', 'w ./src/x.ts'])
      expect(existsSync(join(root, 'outside.ts'))).toBe(true)
      expect(out).toContain('skipped ../outside.ts')
      expect(out).toContain('skipped src/../../outside.ts')
      expect(out).toContain('skipped /etc/hosts')
      expect(out).toContain('skipped ./src/x.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('writes and removes nothing through a symlinked folder of the claim', () => {
    const { root, dst } = claim()
    try {
      const outside = join(root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'victim.ts'), 'victim')
      symlinkSync(outside, join(dst, 'src', 'link'))
      const out = apply(dst, ['d src/link/victim.ts', 'w src/link/evil.ts'])
      expect(existsSync(join(outside, 'victim.ts'))).toBe(true)
      expect(existsSync(join(outside, 'evil.ts'))).toBe(false)
      expect(out).toContain('skipped src/link/victim.ts')
      expect(out).toContain('skipped src/link/evil.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('podFolderOf', () => {
  // a mount of the claim folder `dir` at `mountPath`, for the folder `rel` of it
  // a writable mount of a live service is a sync mount (its twin of a read-only app mount)
  const mount = (rel: string, mountPath: string, readOnly = false) => ({
    mount: { name: 'claim', mountPath, subPath: `dir/${rel}`, readOnly },
    sync: !readOnly,
  })
  const twin = (rel: string, mountPath: string) => ({
    mount: { name: 'claim', mountPath, subPath: `dir/${rel}`, readOnly: false },
    sync: true,
  })

  it('takes the writable twin of an app mount, at the hidden path, and not the read-only app mount', () => {
    const persistence = { mounts: [mount('src', '/app/src', true), twin('src', '/.hammerkit-sync/app/src')] } as any
    expect(podFolderOf(persistence, 'dir', ['src/a.ts'])).toEqual({ mountPath: '/.hammerkit-sync/app/src', rel: 'src' })
  })

  it('takes no mount when a file the batch writes has a mount of its own (the inode rule)', () => {
    const persistence = {
      mounts: [
        twin('src', '/.hammerkit-sync/app/src'),
        mount('src/config.json', '/app/src/config.json', true),
        twin('src/config.json', '/.hammerkit-sync/app/src/config.json'),
      ],
    } as any
    expect(podFolderOf(persistence, 'dir', ['src/a.ts'])).toBeUndefined()
    expect(podFolderOf(persistence, 'dir', ['src/config.json'])).toBeUndefined()
  })

  it('takes the writable mount that holds every path of the batch, with the folder relative to the claim folder', () => {
    const persistence = { mounts: [mount('src', '/app/src')] } as any
    expect(podFolderOf(persistence, 'dir', ['src/a.ts', 'src/lib/b.ts'])).toEqual({ mountPath: '/app/src', rel: 'src' })
  })

  it('takes the longest mount that holds the paths, when none is inside it', () => {
    const persistence = { mounts: [mount('src', '/app/src'), mount('src/lib', '/app/lib')] } as any
    expect(podFolderOf(persistence, 'dir', ['src/lib/b.ts'])).toEqual({ mountPath: '/app/lib', rel: 'src/lib' })
    // a file of src outside src/lib is in the mount of src, and src/lib is inside that one
    expect(podFolderOf(persistence, 'dir', ['src/a.ts'])).toBeUndefined()
    const apart = { mounts: [mount('src', '/app/src'), mount('docs', '/app/docs')] } as any
    expect(podFolderOf(apart, 'dir', ['docs/a.md'])).toEqual({ mountPath: '/app/docs', rel: 'docs' })
  })

  it('takes no mount when a path is outside it, or when another mount is inside the one it would take', () => {
    const outside = { mounts: [mount('src', '/app/src')] } as any
    expect(podFolderOf(outside, 'dir', ['src/a.ts', 'docs/a.md'])).toBeUndefined()
    const nested = { mounts: [mount('src', '/app/src'), mount('src/lib/file.ts', '/app/lib/file.ts')] } as any
    expect(podFolderOf(nested, 'dir', ['src/a.ts'])).toBeUndefined()
  })

  it('takes no mount that is read only: a pod can not write it', () => {
    // a live service's own mounts are read only, as the deployment mounts them
    const persistence = { mounts: [mount('src', '/app/src', true)] } as any
    expect(podFolderOf(persistence, 'dir', ['src/a.ts'])).toBeUndefined()
  })

  it('takes no mount for a batch with no path', () => {
    expect(podFolderOf({ mounts: [mount('src', '/app/src')] } as any, 'dir', [])).toBeUndefined()
  })
})

// what the exec of the fake cluster ran: the container, the command, and what it was given on stdin
interface Ran {
  container: string
  command: string[]
  input: Buffer
}

// A cluster with one running pod of the service, whose exec answers `answer`: a failure (what the
// status says) or what it prints. Records each exec.
function clusterWith(answer: (ran: Ran) => { failure?: string; output?: string }, pods = ['svc-1']) {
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
        status?: (status: { status: string; message?: string }) => void
      ) => {
        const chunks: Buffer[] = []
        if (stdin) {
          for await (const chunk of stdin) {
            chunks.push(Buffer.from(chunk))
          }
        }
        const entry = { container, command, input: Buffer.concat(chunks) }
        ran.push(entry)
        const result = answer(entry)
        if (result.output) {
          stdout.write(result.output)
        }
        const res = new EventEmitter()
        setImmediate(() => {
          if (result.failure) {
            status?.({ status: 'Failure', message: result.failure })
          }
          res.emit('close')
        })
        return res
      }
    ),
  }
  const coreApi = {
    listNamespacedPod: vi.fn(async () => ({
      items: pods.map((name) => ({ metadata: { name }, status: { phase: 'Running' } })),
    })),
  }
  return { instance: { exec, coreApi } as any, ran }
}

// a service of a build file, whose id is `id`
function serviceOf(id: string) {
  return { id: () => id, name: 'web', data: {}, status: { write: vi.fn() } } as any
}

// the persistence of a service that mounts `src` of the claim folder `dir` at /app/src, as the
// deployment does: read only for a live service (see appendVolume), writable otherwise
function persistenceOf(dir: string, { readOnly = false, others = [] as string[] } = {}) {
  return {
    mounts: [
      { mount: { name: 'claim', mountPath: '/app/src', subPath: `${dir}/src`, readOnly }, sync: !readOnly },
      ...others.map((rel) => ({
        mount: { name: 'claim', mountPath: `/app/src/${rel}`, subPath: `${dir}/src/${rel}`, readOnly: false },
      })),
    ],
    volumes: [],
  } as any
}

const env = { namespace: 'hk-run' } as any

describe('syncChangedFiles into the running pod of a service', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // a batch: a file written and a path gone, both in the folder src of the sandbox
  const archive = tarFiles([{ path: 'src/a.ts', mode: 0o644, content: Buffer.from('A') }])
  const changes: FileChanges = { archive, written: ['src/a.ts'], deleted: ['src/gone.ts'], restart: false }

  it('applies the gone paths, then extracts the archive straight into the mount of the pod', async () => {
    const { instance, ran } = clusterWith(() => ({}))
    const service = serviceOf('svc-a')
    await syncChangedFiles(instance, env, service, persistenceOf('dir-a'), 'dir-a', changes)
    const [apply, extract] = ran.filter((entry) => entry.command.join(' ') !== 'sh -c command -v tar')
    expect(apply.container).toBe('web')
    expect(apply.command.slice(0, 2)).toEqual(['sh', '-c'])
    expect(apply.command[apply.command.length - 1]).toBe('/app/src')
    expect(apply.input.toString('utf8')).toBe('d gone.ts\0w a.ts')
    expect(extract.command).toEqual(['tar', 'xf', '-', '-C', '/app/src', '--strip-components=1'])
    expect(extract.input.equals(archive)).toBe(true)
    expect(getPodForPersistence).not.toHaveBeenCalled()
  })

  it('does not extract when only paths are gone', async () => {
    const { instance, ran } = clusterWith(() => ({}))
    await syncChangedFiles(instance, env, serviceOf('svc-b'), persistenceOf('dir-b'), 'dir-b', {
      ...changes,
      written: [],
      archive: tarFiles([]),
    })
    expect(ran.map((entry) => entry.command[0])).toEqual(['sh', 'sh'])
  })

  it('reports the paths the pod skipped, as its info lines', async () => {
    const { instance } = clusterWith((entry) =>
      entry.command[0] === 'sh' && entry.command[2] !== 'command -v tar'
        ? { output: 'skipped ../x: not a path of the sandbox\n' }
        : {}
    )
    const skipped = await syncChangedFiles(instance, env, serviceOf('svc-c'), persistenceOf('dir-c'), 'dir-c', changes)
    expect(skipped).toEqual(['skipped ../x: not a path of the sandbox'])
  })

  it('fails when the pod can not extract the archive', async () => {
    const { instance } = clusterWith((entry) => (entry.command[0] === 'tar' ? { failure: 'tar: boom' } : {}))
    await expect(
      syncChangedFiles(instance, env, serviceOf('svc-d'), persistenceOf('dir-d'), 'dir-d', changes)
    ).rejects.toThrow('tar: boom')
  })

  it('goes through the transfer pod when a mount of the service is inside the batch folder', async () => {
    const { instance, ran } = clusterWith(() => ({}))
    await syncChangedFiles(
      instance,
      env,
      serviceOf('svc-e'),
      persistenceOf('dir-e', { others: ['lib'] }),
      'dir-e',
      changes
    )
    expect(getPodForPersistence).toHaveBeenCalled()
    expect(ran.some((entry) => entry.container === 'web' && entry.command[0] === 'tar')).toBe(false)
  })

  it('goes through the transfer pod for a live service: its mounts are read only, as the deployment makes them', async () => {
    const { instance, ran } = clusterWith(() => ({}))
    await syncChangedFiles(
      instance,
      env,
      serviceOf('svc-live'),
      persistenceOf('dir-live', { readOnly: true }),
      'dir-live',
      changes
    )
    expect(getPodForPersistence).toHaveBeenCalled()
    expect(ran.some((entry) => entry.container === 'web')).toBe(false)
  })

  it('goes through the transfer pod when no pod of the service runs', async () => {
    const { instance } = clusterWith(() => ({}), [])
    await syncChangedFiles(instance, env, serviceOf('svc-f'), persistenceOf('dir-f'), 'dir-f', changes)
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('goes through the transfer pod when the image has no tar (distroless), and asks the image once', async () => {
    const { instance, ran } = clusterWith((entry) =>
      entry.command[2] === 'command -v tar'
        ? { failure: 'command terminated with non-zero exit code: exit code 1' }
        : {}
    )
    const service = serviceOf('svc-g')
    await syncChangedFiles(instance, env, service, persistenceOf('dir-g'), 'dir-g', changes)
    await syncChangedFiles(instance, env, service, persistenceOf('dir-g'), 'dir-g', changes)
    expect(getPodForPersistence).toHaveBeenCalledTimes(2)
    expect(ran.filter((entry) => entry.command[2] === 'command -v tar')).toHaveLength(1)
    expect(ran.some((entry) => entry.container === 'web' && entry.command[0] === 'tar')).toBe(false)
  })

  it('goes through the transfer pod when the image has no sh at all, which the exec reports as not found', async () => {
    const { instance } = clusterWith((entry) =>
      entry.command[2] === 'command -v tar' ? { failure: 'exec: "sh": executable file not found in $PATH' } : {}
    )
    await syncChangedFiles(instance, env, serviceOf('svc-h'), persistenceOf('dir-h'), 'dir-h', changes)
    expect(getPodForPersistence).toHaveBeenCalled()
  })

  it('fails, and goes nowhere else, when the probe of the image fails for another reason', async () => {
    const { instance } = clusterWith((entry) =>
      entry.command[2] === 'command -v tar' ? { failure: 'the connection to the node was lost' } : {}
    )
    await expect(
      syncChangedFiles(instance, env, serviceOf('svc-i'), persistenceOf('dir-i'), 'dir-i', changes)
    ).rejects.toThrow('connection to the node was lost')
    expect(getPodForPersistence).not.toHaveBeenCalled()
  })
})
