import { execFileSync } from 'child_process'
import { EventEmitter } from 'events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { PassThrough, Readable, Writable } from 'stream'
import { vi } from 'vitest'
import { extract as extractTar } from 'tar'
import { packArchive } from '../utils/tar'
import { KubernetesInstance } from '../kubernetes/kubernetes-instance'
import { getKubernetesPersistence, getSandboxAffinity, getWorkspacePodSpec } from '../kubernetes/volumes'
import { getCallerNamespace } from './kubernetes-backend'
import {
  AnswerReader,
  ConnectionClosedError,
  getFilesPod,
  getSandboxNames,
  KubernetesSandboxStorage,
} from './kubernetes-sandbox-storage'
import { sandboxPriorityClass } from './priority-class'
import { SandboxFileError } from './sandbox-files'
import { sandboxPodMain } from './sandbox-pod'
import { SandboxError, SandboxRegistry } from './sandboxes'
import { entitlementSchema, KubernetesBackend, ServerConfig, serverConfigSchema } from './server-config'

const alice = { iss: 'https://idp.corp', sub: 'alice' }
const bob = { iss: 'https://idp.corp', sub: 'bob' }
const REPO = 'git.test/corp/payments'
// the readyState values of a websocket
const WS_OPEN = 1
const WS_CLOSED = 3

describe('the pod of the files of a sandbox', () => {
  const backend = serverConfigSchema.parse({
    issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
    backend: { type: 'kubernetes', priorityClasses: ['hk-high', 'hk-low'] },
  }).backend as KubernetesBackend
  const order = backend.type === 'kubernetes' ? backend.priorityClasses : undefined
  const key = { id: 'sbx_gQG2IOLhrECejrl2', owner: alice }
  const entitlements = [
    { subject: alice, builds: 'run', priorityClass: 'hk-low' },
    { subject: bob, builds: 'run' },
  ].map((entitlement) => entitlementSchema.parse(entitlement))

  it('takes the priority class its owner’s entitlements give, and none when they give none', () => {
    const owned = getFilesPod(backend, key, 'hammerkit-owner', sandboxPriorityClass(order, entitlements, alice))
    expect(owned.spec?.priorityClassName).toBe('hk-low')
    expect(owned.spec?.containers[0].name).toBe('files')
    const unclassed = getFilesPod(
      backend,
      { ...key, owner: bob },
      'hammerkit-bob',
      sandboxPriorityClass(order, entitlements, bob)
    )
    expect(unclassed.spec).not.toHaveProperty('priorityClassName')
  })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' }
  ).trim()
}

function notFound(): Error {
  return Object.assign(new Error('not found'), { code: 404 })
}

/**
 * A cluster in memory: claims and pods are objects, a claim is a directory, and a command
 * in a pod runs here, on the directory of the claim the pod mounts at /claim, as the pod
 * would run it (`hammerkit server-sandbox`, tar, sh). A claim the pod mounts below /claim
 * is a link there to the claim's directory.
 */
function fakeCluster(root: string) {
  const objects = new Map<string, any>()
  const keyOf = (kind: string, namespace: string, name: string) => `${kind}/${namespace}/${name}`
  const claimDirectory = (namespace: string, claim: string) => join(root, 'claims', namespace, claim)
  const commands: string[][] = []
  // the deletes of pods, with what goes with them
  const podDeletes: { name: string; propagationPolicy?: string }[] = []
  let uids = 0
  let quotaFull = false
  // what goes wrong in the next uploads, one each: `cut` the connection closes while the stdin of
  // the upload is read, `abort` the same with the fetch cancelled then, `fail` tar fails once it
  // read all of its input
  const uploadFaults: ('cut' | 'abort' | 'fail')[] = []
  let onAbort: (() => void) | undefined
  // whether the next download (a tar that writes out of the pod) fails
  let downloadFails = false
  // how many of the next execs the cluster refuses before they get a connection
  let refusals = 0
  // how often the pods of a namespace were listed
  let listed = 0
  // commands (by program) that wait before they run, until `release`
  const holds = new Map<string, { promise: Promise<void>; open: () => void; reached: number }>()
  // namespaces the server can not read: those of another server
  const forbidden = new Set<string>()
  // when the claims made next were made
  let created = Date.now() - 2 * 60 * 60 * 1000
  const read = (kind: string, namespace: string, name: string) => {
    const object = objects.get(keyOf(kind, namespace, name))
    if (!object) {
      throw notFound()
    }
    return object
  }
  const instance = {
    objectApi: {
      async create(spec: any) {
        if (spec.kind === 'PersistentVolumeClaim') {
          if (quotaFull) {
            throw Object.assign(new Error('persistentvolumeclaims "x" is forbidden: exceeded quota'), { code: 403 })
          }
          mkdirSync(claimDirectory(spec.metadata.namespace, spec.metadata.name), { recursive: true })
        }
        const object =
          spec.kind === 'Pod'
            ? { ...spec, metadata: { ...spec.metadata, uid: `uid-${++uids}` }, status: { phase: 'Running' } }
            : spec.kind === 'PersistentVolumeClaim'
              ? { ...spec, metadata: { ...spec.metadata, creationTimestamp: new Date(created) } }
              : spec
        objects.set(keyOf(spec.kind, spec.metadata.namespace, spec.metadata.name), object)
        return object
      },
      async read(spec: any) {
        return read(spec.kind, spec.metadata.namespace, spec.metadata.name)
      },
      async replace(spec: any) {
        read(spec.kind, spec.metadata.namespace, spec.metadata.name)
        objects.set(keyOf(spec.kind, spec.metadata.namespace, spec.metadata.name), spec)
        return spec
      },
      async delete(spec: any) {
        read(spec.kind, spec.metadata.namespace, spec.metadata.name)
        objects.delete(keyOf(spec.kind, spec.metadata.namespace, spec.metadata.name))
      },
    },
    appsApi: {
      async listNamespacedDeployment({ namespace, labelSelector }: any) {
        const held = holds.get('list-deployments')
        if (held) {
          held.reached++
          await held.promise
        }
        const terms: string[][] = labelSelector.split(',').map((term: string) => term.split('='))
        return {
          items: [...objects.values()].filter(
            (object) =>
              object.kind === 'Deployment' &&
              object.metadata.namespace === namespace &&
              terms.every(([key, value]) => object.metadata.labels?.[key] === value)
          ),
        }
      },
      async deleteNamespacedDeployment({ name, namespace }: any) {
        read('Deployment', namespace, name)
        objects.delete(keyOf('Deployment', namespace, name))
      },
    },
    authApi: {
      async createSelfSubjectReview() {
        return { status: { userInfo: { username: 'system:serviceaccount:hammerkit:hammerkit' } } }
      },
    },
    coreApi: {
      async readNamespace({ name }: any) {
        return read('Namespace', '', name)
      },
      async createNamespace({ body }: any) {
        objects.set(keyOf('Namespace', '', body.metadata.name), { kind: 'Namespace', ...body })
      },
      async listNamespace({ labelSelector }: any) {
        const [key, value] = labelSelector.split('=')
        return {
          items: [...objects.values()].filter(
            (object) => object.kind === 'Namespace' && object.metadata.labels?.[key] === value
          ),
        }
      },
      async readNamespacedPod({ name, namespace }: any) {
        return read('Pod', namespace, name)
      },
      async listNamespacedPod({ namespace, labelSelector }: any) {
        listed++
        const terms = labelSelector.split(',')
        const matches = (labels: { [key: string]: string } = {}) =>
          terms.every((term: string) =>
            term.startsWith('!')
              ? !(term.slice(1) in labels)
              : term.includes('=')
                ? labels[term.split('=')[0]] === term.split('=')[1]
                : term in labels
          )
        return {
          items: [...objects.values()].filter(
            (object) =>
              object.kind === 'Pod' && object.metadata.namespace === namespace && matches(object.metadata.labels)
          ),
        }
      },
      async deleteNamespacedPod({ name, namespace, propagationPolicy, body }: any) {
        const pod = read('Pod', namespace, name)
        if (body?.preconditions?.uid && body.preconditions.uid !== pod.metadata.uid) {
          throw Object.assign(new Error('the uid precondition failed'), { code: 409 })
        }
        podDeletes.push({ name, propagationPolicy })
        objects.delete(keyOf('Pod', namespace, name))
      },
      async deleteNamespacedService({ name, namespace }: any) {
        read('Service', namespace, name)
        objects.delete(keyOf('Service', namespace, name))
      },
      async deleteNamespacedPersistentVolumeClaim({ name, namespace }: any) {
        read('PersistentVolumeClaim', namespace, name)
        objects.delete(keyOf('PersistentVolumeClaim', namespace, name))
        await rm(claimDirectory(namespace, name), { recursive: true, force: true })
      },
      async listNamespacedPersistentVolumeClaim({ namespace }: any) {
        if (forbidden.has(namespace)) {
          throw Object.assign(new Error('forbidden'), { code: 403 })
        }
        return {
          items: [...objects.values()].filter(
            (object) => object.kind === 'PersistentVolumeClaim' && object.metadata.namespace === namespace
          ),
        }
      },
    },
    exec: {
      async exec(
        namespace: string,
        podName: string,
        _container: string,
        command: string[],
        stdout: Writable,
        stderr: Writable,
        stdin: Readable | null,
        _tty: boolean,
        status: (status: any) => void
      ) {
        if (refusals > 0) {
          // the cluster refuses the upgrade; the client has read stdin from the start, as it does
          refusals--
          stdin?.on('data', () => undefined)
          // the refusal comes after the throttle has read the first bytes and waits for a connection
          await new Promise((resolve) => setTimeout(resolve, 50))
          throw new Error('unable to upgrade connection: pod not found')
        }
        commands.push(command)
        const pod = read('Pod', namespace, podName)
        const claimOf = (volume: string) =>
          claimDirectory(
            namespace,
            pod.spec.volumes.find((v: any) => v.name === volume).persistentVolumeClaim.claimName
          )
        const [root, ...below] = pod.spec.containers[0].volumeMounts.filter((m: any) =>
          m.mountPath.startsWith('/claim')
        )
        const directory = claimOf(root.name)
        const local = (path: string) => join(directory, path.replace(/^\/claim\/?/, ''))
        for (const mount of below) {
          const target = join(claimOf(mount.name), mount.subPath ?? '')
          mkdirSync(target, { recursive: true })
          const at = local(mount.mountPath)
          if (!existsSync(at)) {
            mkdirSync(join(at, '..'), { recursive: true })
            symlinkSync(target, at)
          }
        }
        // the pod limits the time of a request with timeout
        if (command[0] === 'timeout') {
          command = command.slice(2)
        }
        // a websocket of the cluster: open until it is closed, which the client's own close does
        const socket = Object.assign(new EventEmitter(), {
          readyState: WS_OPEN,
          close: () => {
            socket.readyState = WS_CLOSED
          },
        })
        const run = async () => {
          await holds.get(command[0])?.promise
          if (command[0] === 'hammerkit') {
            await sandboxPodMain(directory, stdin as Readable, stdout)
          } else if (command[0] === 'tar') {
            if (downloadFails) {
              downloadFails = false
              throw new Error('tar: write error')
            }
            const archive: Buffer[] = []
            await new Promise<void>((resolve, reject) =>
              Readable.from(packArchive({ cwd: realpathSync(local(command[4])), portable: true }, ['.']))
                .on('error', reject)
                .on('data', (chunk) => archive.push(Buffer.from(chunk)))
                .on('end', resolve)
            )
            // a pod that was deleted while its command ran ends the stream where it was
            const whole = Buffer.concat(archive)
            stdout.write(objects.get(keyOf('Pod', namespace, podName)) === pod ? whole : whole.subarray(0, 700))
          } else {
            const fault = command[2]?.includes('tar xf') ? uploadFaults.shift() : undefined
            if (fault) {
              let cut = false
              for await (const chunk of stdin as Readable) {
                expect((chunk as Buffer).length).toBeGreaterThan(0)
                if (!cut && fault !== 'fail') {
                  // the connection is closed while the upload is read: the client drops what it is
                  // given from now on, and reports the close only after the stdin ended
                  cut = true
                  socket.readyState = WS_CLOSED
                  if (fault === 'abort') {
                    onAbort?.()
                  }
                }
              }
              if (cut) {
                socket.emit('close')
              }
              throw new Error(
                fault === 'fail'
                  ? 'tar: Damaged archive'
                  : 'tar: Truncated input (needed 512 more bytes, only 0 available)'
              )
            }
            const target = local(command[4])
            await rm(target, { recursive: true, force: true })
            mkdirSync(target, { recursive: true })
            await new Promise<void>((resolve, reject) =>
              (stdin as Readable)
                .pipe(extractTar({ cwd: target }))
                .on('finish', resolve)
                .on('error', reject)
            )
          }
        }
        run().then(
          () => {
            status({ status: 'Success' })
            stdout?.end()
            stderr.end()
            socket.emit('close')
          },
          (e) => {
            stderr.write(String(e))
            status({ status: 'Failure', message: String(e) })
            socket.emit('close')
          }
        )
        return socket
      },
    },
  }
  return {
    instance: instance as unknown as KubernetesInstance,
    objects,
    commands,
    podDeletes,
    claimDirectory,
    fullQuota: () => (quotaFull = true),
    // the next uploads, each with what goes wrong in it (see uploadFaults)
    uploadFaults: (...faults: ('cut' | 'abort' | 'fail')[]) => uploadFaults.push(...faults),
    onAbort: (run: () => void) => (onAbort = run),
    failDownload: () => (downloadFails = true),
    refuseExecs: (times: number) => (refusals = times),
    hold: (program: string) => {
      let open!: () => void
      const promise = new Promise<void>((resolve) => (open = resolve))
      holds.set(program, { promise, open, reached: 0 })
    },
    listed: () => listed,
    // how many commands or calls waited at the hold of `program` so far
    reached: (program: string) => holds.get(program)?.reached ?? 0,
    release: (program: string) => holds.get(program)?.open(),
    forbid: (namespace: string) => forbidden.add(namespace),
    makeClaimsAt: (time: number) => (created = time),
  }
}

describe('sandboxes on a cluster', () => {
  let root: string
  let repository: string
  let commit: string
  let cluster: ReturnType<typeof fakeCluster>
  let config: ServerConfig & { backend: KubernetesBackend }
  let holder: string | undefined
  const limits = { count: 5, bytes: 100 * 1024 * 1024, total: 1024 * 1024 * 1024 }
  const namespace = getCallerNamespace('hammerkit-', alice)

  const storageWith = () =>
    new KubernetesSandboxStorage(config, limits, process.env, join(root, 'staging'), cluster.instance)

  const registryWith = (storage = storageWith()) => {
    const registry = new SandboxRegistry({
      storage,
      records: join(root, 'records'),
      limits,
      repos: {
        url: () => repository,
        credentials: async () => ({ env: { ...(process.env as { [key: string]: string }) }, values: [] }),
        pushCredentials: async () => ({ env: { ...(process.env as { [key: string]: string }) }, values: [] }),
        source: () =>
          ({
            match: 'git.test/corp/*',
            secret: { from: 'echo:scm-token', account: 'scm', username: 'x-access-token' },
          }) as any,
        resolve: async (_repo, ref) => git(repository, 'rev-parse', ref),
        scrub: (e) => (e instanceof Error ? e : new Error(String(e))),
      },
    })
    registry.useRuns({ holder: () => holder, stop: async () => undefined })
    return registry
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-kubernetes-sandboxes-'))
    repository = join(root, 'repository')
    holder = undefined
    mkdirSync(join(repository, 'src'), { recursive: true })
    git(repository, 'init', '--quiet', '--initial-branch=main')
    git(repository, 'config', 'core.autocrlf', 'false')
    writeFileSync(join(repository, 'src', 'app.ts'), 'export const answer = 41\n')
    writeFileSync(join(repository, '.gitignore'), 'node_modules\n')
    git(repository, 'add', '--all')
    git(repository, 'commit', '--quiet', '-m', 'one')
    commit = git(repository, 'rev-parse', 'HEAD')
    cluster = fakeCluster(root)
    config = serverConfigSchema.parse({
      issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
      backend: { type: 'kubernetes', namespace: 'hammerkit', sandboxes: { storageClass: 'sandboxes' } },
    }) as ServerConfig & { backend: KubernetesBackend }
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  // the uploads the cluster ran: each attempt of one is a command with `tar xf`
  const uploads = () => cluster.commands.filter((command) => command[2]?.includes('tar xf')).length

  it('retries a small upload whose connection closed while its stdin was read, once', async () => {
    cluster.uploadFaults('cut')
    const sandbox = await registryWith().create(alice, REPO, 'main')
    expect(sandbox.commit).toBe(commit)
    expect(uploads()).toBe(2)
    const files = cluster.claimDirectory(namespace, getSandboxNames(sandbox.id).claim)
    expect(readFileSync(join(files, 'files', 'src', 'app.ts'), 'utf8')).toContain('41')
  })

  it('fails with ConnectionClosedError when the retry closes too, and says so', async () => {
    cluster.uploadFaults('cut', 'cut')
    const storage = storageWith()
    const fetch = {
      url: pathToFileURL(repository).href,
      ref: 'main',
      env: { ...(process.env as Record<string, string>) },
    }
    const failed = await storage
      .create({ id: 'sbx_closed', owner: alice }, { ...fetch, signal: AbortSignal.timeout(60_000) })
      .catch((e: unknown) => e)
    expect(failed).toBeInstanceOf(ConnectionClosedError)
    expect((failed as Error).message).toBe('the connection to the files pod closed during the upload')
    expect(uploads()).toBe(2)
  })

  it('keeps tar’s error for an upload whose stdin was sent whole, and does not retry it', async () => {
    cluster.uploadFaults('fail')
    await expect(registryWith().create(alice, REPO, 'main')).rejects.toThrow(
      'sh in the pod of the sandbox failed: Error: tar: Damaged archive'
    )
    expect(uploads()).toBe(1)
  })

  it('keeps the error of a download, whose stdin is none, and does not retry it', async () => {
    const storage = storageWith()
    const sandbox = await registryWith(storage).create(alice, REPO, 'main')
    cluster.failDownload()
    const uploadsBefore = uploads()
    const pod = { namespace, name: getSandboxNames(sandbox.id).pod }
    const out = new Writable({ write: (_chunk, _encoding, callback) => callback() })
    const download = (storage as unknown as { exec: (...args: unknown[]) => Promise<void> }).exec(
      pod,
      ['tar', 'cf', '-', '-C', '/claim/files', '.'],
      null,
      out,
      new AbortController().signal
    )
    await expect(download).rejects.toThrow('tar in the pod of the sandbox failed: Error: tar: write error')
    expect(uploads()).toBe(uploadsBefore)
  })

  it('stops reading the stdin of an exec the cluster refused, and polls for nothing after', async () => {
    const storage = storageWith()
    const sandbox = await registryWith(storage).create(alice, REPO, 'main')
    const pod = { namespace, name: getSandboxNames(sandbox.id).pod }
    // a stdin with its first bytes and no end yet: the throttle reads it, and waits for a connection
    const stdin = new PassThrough()
    stdin.write(Buffer.from('archive'))
    cluster.refuseExecs(1)
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const exec = (storage as unknown as { exec: (...args: unknown[]) => Promise<void> }).exec.bind(storage)
    await expect(exec(pod, ['sh', '-c', 'tar xf -'], stdin, null, new AbortController().signal)).rejects.toThrow(
      'unable to upgrade connection'
    )
    expect(stdin.destroyed).toBe(true)
    // the throttle waits in steps of 10 ms: none is taken once the exec settled
    const steps = () => timers.mock.calls.filter(([, delay]) => delay === 10).length
    await new Promise((resolve) => setTimeout(resolve, 100))
    const after = steps()
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(steps()).toBe(after)
    timers.mockRestore()
  })

  it('does not retry an upload whose fetch was cancelled while it went', async () => {
    const storage = storageWith()
    const controller = new AbortController()
    cluster.uploadFaults('abort')
    cluster.onAbort(() => controller.abort())
    const fetch = {
      url: pathToFileURL(repository).href,
      ref: 'main',
      env: { ...(process.env as { [key: string]: string }) },
      signal: controller.signal,
    }
    await expect(storage.create({ id: 'sbx_cancelled', owner: alice }, fetch)).rejects.toThrow(
      'in the pod of the sandbox was cancelled'
    )
    expect(uploads()).toBe(1)
  })

  it('keeps a sandbox as a claim in the caller’s namespace, which its pod fetches into', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    expect(sandbox.commit).toBe(commit)
    const names = getSandboxNames(sandbox.id)
    for (const name of [names.claim, names.git]) {
      const claim = cluster.objects.get(`PersistentVolumeClaim/${namespace}/${name}`)
      expect(claim.spec).toMatchObject({
        accessModes: ['ReadWriteOnce'],
        storageClassName: 'sandboxes',
        resources: { requests: { storage: String(4 * 1024 * 1024 * 1024) } },
      })
      expect(claim.metadata.annotations).toMatchObject({ 'hammerkit.dev/sandbox-id': sandbox.id })
    }
    // the files are alone in their claim, which tasks mount; the git data is in the other,
    // and the fetched repository is gone
    const files = cluster.claimDirectory(namespace, names.claim)
    const data = cluster.claimDirectory(namespace, names.git)
    expect(readFileSync(join(files, 'files', 'src', 'app.ts'), 'utf8')).toContain('41')
    expect(existsSync(join(files, 'files', '.git'))).toBe(false)
    expect(existsSync(join(data, sandbox.id, 'git', 'HEAD'))).toBe(true)
    expect(existsSync(join(data, 'incoming'))).toBe(false)
    // the pod of the files: no network, no token, no more rights than it needs, both claims,
    // on the pool of the tasks and near the pods of runs
    const pod = cluster.objects.get(`Pod/${namespace}/${names.pod}`)
    // left out by the namespace's policy for pods with an open network
    expect(pod.metadata.labels).toMatchObject({ 'hammerkit.dev/network': 'limited' })
    expect(pod.spec).toMatchObject({
      automountServiceAccountToken: false,
      nodeSelector: { 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' },
      securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
      containers: [
        {
          image: config.backend.sandboxes.image,
          resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '2Gi' } },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ['ALL'] },
          },
          volumeMounts: [
            { name: 'git', mountPath: '/claim' },
            { name: 'files', mountPath: `/claim/${sandbox.id}/files`, subPath: 'files' },
            { name: 'tmp', mountPath: '/tmp' },
          ],
        },
      ],
      volumes: [
        { name: 'git', persistentVolumeClaim: { claimName: names.git } },
        { name: 'files', persistentVolumeClaim: { claimName: names.claim } },
        { name: 'tmp', emptyDir: {} },
      ],
    })
    expect(pod.spec.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution[0]).toMatchObject({
      labelSelector: { matchLabels: { 'hammerkit.dev/sandbox': names.label } },
      topologyKey: 'kubernetes.io/hostname',
    })
    const policy = cluster.objects.get(`NetworkPolicy/${namespace}/hammerkit-sandbox-files`)
    expect(policy.spec).toEqual({
      podSelector: { matchLabels: { 'hammerkit.dev/sandbox-files': 'true' } },
      policyTypes: ['Ingress', 'Egress'],
    })
    const quota = cluster.objects.get(`ResourceQuota/${namespace}/hammerkit-sandboxes`)
    expect(quota.spec.hard).toEqual({
      'sandboxes.storageclass.storage.k8s.io/requests.storage': String(2 * limits.bytes),
      'sandboxes.storageclass.storage.k8s.io/persistentvolumeclaims': '10',
    })
    // the read credential stayed with the server: the pod only ran tar and hammerkit
    expect(cluster.commands.map((command) => command.slice(0, 3))).toEqual([
      ['sh', '-c', 'rm -rf "$1" && mkdir -p "$1" && tar xf - -C "$1"'],
      ['timeout', '600', 'hammerkit'],
      ['timeout', '300', 'hammerkit'],
    ])
  })

  it('reads, edits and diffs the files in the pod with the rules of a host', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const edited = await registry.edit(alice, sandbox.id, [
      { op: 'replace', path: 'src/app.ts', old_string: '41', new_string: '42' },
      { op: 'write', path: 'data.bin', content: Buffer.from([0, 1, 2, 255]) },
    ])
    expect(edited.map((file) => [file.path, file.change])).toEqual([
      ['data.bin', 'added'],
      ['src/app.ts', 'modified'],
    ])
    const files = registry.files(alice, sandbox.id)
    expect((await files.read('src/app.ts', {})).content).toContain('export const answer = 42')
    const raw = await files.raw('data.bin')
    expect(raw.content).toEqual(Buffer.from([0, 1, 2, 255]))
    expect(raw.stat).toMatchObject({ path: 'data.bin', type: 'file', size: 4 })
    expect(await files.stat('missing.txt')).toBeUndefined()
    const error = await files.read('.env', {}).catch((e) => e)
    expect(error).toBeInstanceOf(SandboxFileError)
    expect(error.status).toBe(403)
    const changes = await registry.read(alice, sandbox.id, (sandboxFiles) => sandboxFiles.changes())
    expect(changes.map((change) => [change.path, change.status])).toEqual([
      ['data.bin', 'added'],
      ['src/app.ts', 'modified'],
    ])
    expect((await registry.state(sandbox.id)).clean).toBe(false)
    // a stale edit is refused as on a host
    const stale = await registry
      .edit(alice, sandbox.id, [{ op: 'replace', path: 'src/app.ts', old_string: '41', new_string: '43' }])
      .catch((e) => e)
    expect(stale).toBeInstanceOf(SandboxFileError)
    expect(stale.status).toBe(422)
  })

  it('exports the files of a tree from the pod for a check, within the size limit', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    await registry.edit(alice, sandbox.id, [
      { op: 'replace', path: 'src/app.ts', old_string: '41', new_string: '42' },
      { op: 'write', path: 'data.bin', content: Buffer.from([0, 1, 2, 255]) },
    ])
    const { tree } = await registry.state(sandbox.id)
    const into = join(root, 'export')
    await registry.exportTree(sandbox.id, tree, into, AbortSignal.timeout(60_000))
    expect(readFileSync(join(into, 'src', 'app.ts'), 'utf8')).toBe('export const answer = 42\n')
    expect(readFileSync(join(into, 'data.bin'))).toEqual(Buffer.from([0, 1, 2, 255]))
    expect(existsSync(join(into, '.git'))).toBe(false)

    // another tree than the one of the files is refused in the pod
    const other = 'f'.repeat(40)
    await expect(
      registry.exportTree(sandbox.id, other, join(root, 'other'), AbortSignal.timeout(60_000))
    ).rejects.toThrow(`not ${other}`)
    // and files over the limit are not written out
    const small = new KubernetesSandboxStorage(
      config,
      { ...limits, bytes: 16 },
      process.env,
      join(root, 'staging'),
      cluster.instance
    )
    await expect(
      small.exportTree({ id: sandbox.id, owner: alice }, tree, join(root, 'small'), AbortSignal.timeout(60_000))
    ).rejects.toThrow('take more than')
  })

  it('reads one file while a run holds the sandbox, as on a host, and edits nothing', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const attached = await registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
    holder = 'run_1'
    expect((await registry.files(alice, sandbox.id).read('src/app.ts', {})).content).toContain('41')
    const edit = await registry.edit(alice, sandbox.id, [{ op: 'write', path: 'x.txt', content: 'x' }]).catch((e) => e)
    expect(edit).toBeInstanceOf(SandboxError)
    expect(edit.status).toBe(409)
    attached.release?.()
  })

  it('keeps the sandboxes of callers apart, each in its own namespace', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const notMine = async (call: () => unknown) => {
      const error: any = await Promise.resolve()
        .then(call)
        .catch((e) => e)
      expect(error).toBeInstanceOf(SandboxError)
      expect(error.status).toBe(404)
    }
    await notMine(() => registry.files(bob, sandbox.id))
    await notMine(() => registry.read(bob, sandbox.id, (files) => files.changes()))
    await notMine(() => registry.edit(bob, sandbox.id, [{ op: 'write', path: 'x.txt', content: 'x' }]))
    await notMine(() => registry.fetch(bob, sandbox.id, 'main'))
    await notMine(() =>
      registry.push(bob, sandbox.id, 'agent/one', { name: 'bob', email: 'b@corp', message: 'm' }, ['agent/**'])
    )
    expect(await registry.remove(bob, sandbox.id)).toBe(false)
    expect(registry.get(bob, sandbox.id)).toBeUndefined()
    expect(registry.get(alice, sandbox.id)).toBeDefined()

    const other = await registry.create(bob, REPO, 'main')
    const theirs = getCallerNamespace('hammerkit-', bob)
    expect(theirs).not.toBe(namespace)
    for (const id of [sandbox.id, other.id]) {
      const names = getSandboxNames(id)
      const at = id === sandbox.id ? namespace : theirs
      const elsewhere = id === sandbox.id ? theirs : namespace
      expect(cluster.objects.has(`PersistentVolumeClaim/${at}/${names.claim}`)).toBe(true)
      expect(cluster.objects.has(`PersistentVolumeClaim/${elsewhere}/${names.claim}`)).toBe(false)
    }
    expect(existsSync(join(cluster.claimDirectory(namespace, getSandboxNames(sandbox.id).claim), 'files'))).toBe(true)
  })

  it('does not follow a link a task made in the files, in the pod either', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const outside = join(root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n')
    const files = join(cluster.claimDirectory(namespace, getSandboxNames(sandbox.id).claim), 'files')
    try {
      // as a task can: one link out of the claim, one to where the pod has the git data
      symlinkSync(join(outside, 'secret.txt'), join(files, 'secret.txt'))
      symlinkSync('../git/config', join(files, 'config'))
    } catch {
      // no links to make on this system, so no task makes them either
      return
    }
    const api = registry.files(alice, sandbox.id)
    for (const path of ['secret.txt', 'config']) {
      expect(await api.stat(path)).toMatchObject({ type: 'symlink' })
      expect((await api.read(path, {}).catch((e) => e)).message).toMatch(/is a symbolic link/)
      expect((await api.raw(path).catch((e) => e)).status).toBe(400)
      const replaced = await registry
        .edit(alice, sandbox.id, [{ op: 'replace', path, old_string: 'o', new_string: 'x' }])
        .catch((e) => e)
      expect(replaced).toBeInstanceOf(SandboxFileError)
    }
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('outside-secret\n')
  })

  it('copies the files for the run and hands its tasks the claim, next to the pod of the files', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const names = getSandboxNames(sandbox.id)
    const attached = await registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
    const pod = `Pod/${namespace}/${names.pod}`
    // with the pod that holds it, which what stays with the sandbox (a task's egress
    // proxy) goes with
    expect(attached).toEqual({
      directory: join(root, 'run', 'sandbox'),
      claim: {
        name: names.claim,
        namespace,
        subPath: 'files',
        label: names.label,
        pod: { name: names.pod, uid: cluster.objects.get(pod).metadata.uid },
      },
      release: expect.any(Function),
    })
    expect(readFileSync(join(attached.directory, 'src', 'app.ts'), 'utf8')).toContain('41')
    // the pod of the files stays while the run works, and the run's pods go to its node
    expect(cluster.objects.get(pod).spec.affinity).toEqual(getSandboxAffinity(names.label))

    // a task of the run mounts its sources from the claim, read and write, and goes
    // where the other pods of the sandbox are
    const kubernetes = {
      server: {
        run: 'run_1',
        namespace: 'hammerkit',
        pools: [],
        providers: {},
        accounts: {},
        workspace: { root: attached.directory, claim: names.claim, subPath: 'files', label: names.label },
      },
    }
    const task = {
      id: () => 'task-1',
      data: {
        type: 'container-task',
        mounts: [],
        src: [
          { absolutePath: join(attached.directory, 'src'), isFile: false, inherited: false },
          { absolutePath: join(attached.directory, 'missing'), isFile: false, inherited: false },
          { absolutePath: join(root, 'elsewhere'), isFile: false, inherited: false },
        ],
        generates: [],
      },
    } as any
    const persistence = await getKubernetesPersistence(task, kubernetes)
    expect(persistence.workspace).toEqual([
      { name: 'hammerkit-sandbox', persistentVolumeClaim: { claimName: names.claim } },
    ])
    expect(persistence.mounts.filter((m) => m.workspace).map((m) => m.mount)).toEqual([
      {
        name: 'hammerkit-sandbox',
        mountPath: join(attached.directory, 'src'),
        subPath: 'files/src',
        readOnly: false,
      },
    ])
    // a source outside of the sandbox is uploaded into the task's own claim, as before
    expect(persistence.sources.map((source) => source.localPath)).toEqual([join(root, 'elsewhere')])
    expect(getWorkspacePodSpec(kubernetes, persistence)).toEqual({
      labels: { 'hammerkit.dev/sandbox': names.label },
      affinity: getSandboxAffinity(names.label),
    })
    // the pod of the files is on the first pool: a task of another pool would never start
    const pools = serverConfigSchema.parse({
      issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
      backend: {
        type: 'kubernetes',
        namespace: 'hammerkit',
        pools: [
          { name: 'build', platform: { os: 'linux', arch: 'amd64' } },
          { name: 'tools', platform: { os: 'linux', arch: 'amd64' }, toolImage: 'tools:1' },
        ],
      },
    }).backend as KubernetesBackend
    const onPools = { server: { ...kubernetes.server, pools: pools.pools } } as any
    expect(getWorkspacePodSpec(onPools, persistence, { name: 'lint', pool: 'build' }).labels).toEqual({
      'hammerkit.dev/sandbox': names.label,
    })
    expect(() => getWorkspacePodSpec(onPools, persistence, { name: 'lint', pool: 'tools' })).toThrow(
      'task lint: runs on the pool tools, and the tasks of a run on a sandbox run on the first pool, build, where its files are'
    )

    // a second release is none
    attached.release?.()
    attached.release?.()
    expect(cluster.objects.has(pod)).toBe(true)
  })

  it('keeps the pod of the files while a run works, and lets it go after the run when idle', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const registry = registryWith()
      const sandbox = await registry.create(alice, REPO, 'main')
      const pod = `Pod/${namespace}/${getSandboxNames(sandbox.id).pod}`
      const attached = await registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
      // longer than `idle` with no request: the run still has it
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
      expect(cluster.objects.has(pod)).toBe(true)
      attached.release?.()
      await vi.advanceTimersByTimeAsync(30 * 1000)
      expect(cluster.objects.has(pod)).toBe(true)
      await vi.advanceTimersByTimeAsync(31 * 1000)
      expect(cluster.objects.has(pod)).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes the pod of the files away when a pod of the run finds no room on its node', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const registry = registryWith()
      const sandbox = await registry.create(alice, REPO, 'main')
      const names = getSandboxNames(sandbox.id)
      const pod = `Pod/${namespace}/${names.pod}`
      const attached = await registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
      const uid = cluster.objects.get(pod).metadata.uid
      // egress proxies of the run's tasks, which the pod owns, and one of a pod after it
      const proxy = (name: string, owner: string) => {
        const metadata = {
          name,
          namespace,
          labels: { 'hammerkit.dev/proxy-of-sandbox': names.label },
          ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: names.pod, uid: owner }],
        }
        cluster.objects.set(`Deployment/${namespace}/${name}`, { kind: 'Deployment', metadata })
        cluster.objects.set(`Service/${namespace}/${name}`, { kind: 'Service', metadata })
        cluster.objects.set(`NetworkPolicy/${namespace}/${name}`, { kind: 'NetworkPolicy', metadata })
      }
      proxy('proxy-a', uid)
      proxy('proxy-b', 'uid-of-a-later-pod')
      const job = (reason: string, since: number) =>
        cluster.objects.set(`Pod/${namespace}/job-1`, {
          kind: 'Pod',
          metadata: { name: 'job-1', namespace, labels: { 'hammerkit.dev/sandbox': names.label } },
          status: {
            phase: 'Pending',
            conditions: [
              { type: 'PodScheduled', status: 'False', reason, lastTransitionTime: new Date(since).toISOString() },
            ],
          },
        })
      // a pod of the run that waits on its image, or found no room only just now: the pod stays
      job('ContainersNotReady', Date.now() - 60 * 1000)
      await vi.advanceTimersByTimeAsync(3100)
      job('Unschedulable', Date.now())
      await vi.advanceTimersByTimeAsync(3100)
      expect(cluster.objects.has(pod)).toBe(true)
      // no room for long: it goes, and a request after it starts a new one
      job('Unschedulable', Date.now() - 60 * 1000)
      await vi.advanceTimersByTimeAsync(3100)
      expect(cluster.objects.has(pod)).toBe(false)
      // what it owns stays while the run works: the run's tasks still use their proxies
      expect(cluster.podDeletes).toEqual([{ name: names.pod, propagationPolicy: 'Orphan' }])
      expect(cluster.objects.has(`Deployment/${namespace}/proxy-a`)).toBe(true)
      cluster.objects.delete(`Pod/${namespace}/job-1`)
      expect((await registry.files(alice, sandbox.id).read('src/app.ts', {})).content).toContain('41')
      expect(cluster.objects.has(pod)).toBe(true)
      attached.release?.()
      // and goes with the run; a proxy of a pod after it stays
      await vi.advanceTimersByTimeAsync(10)
      for (const kind of ['Deployment', 'Service', 'NetworkPolicy']) {
        expect(cluster.objects.has(`${kind}/${namespace}/proxy-a`)).toBe(false)
        expect(cluster.objects.has(`${kind}/${namespace}/proxy-b`)).toBe(true)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  // Lets timers and the work of the files go on, in turns, until `condition` holds. The bound is
  // real time: a slow machine does real file work between the turns.
  const until = async (condition: () => boolean) => {
    const give = Date.now() + 60 * 1000
    while (!condition() && Date.now() < give) {
      await vi.advanceTimersByTimeAsync(10)
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(condition()).toBe(true)
  }

  // What can start after a look at the pods of the run has started: a few turns past it
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(500)
    for (let turn = 0; turn < 20; turn++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  it('does not take the pod a request started while the pod of the run made way, and so cuts its copy', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const storage = storageWith()
      const entered = vi.spyOn(storage, 'attach')
      const registry = registryWith(storage)
      const sandbox = await registry.create(alice, REPO, 'main')
      const names = getSandboxNames(sandbox.id)
      const attached = await registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
      // a request under way (a read of the sync of a service run) which the pod answers first
      cluster.hold('hammerkit')
      const before = cluster.commands.length
      const reading = registry.files(alice, sandbox.id).read('src/app.ts', {})
      await until(() => cluster.commands.length > before)
      cluster.objects.set(`Pod/${namespace}/job-1`, {
        kind: 'Pod',
        metadata: { name: 'job-1', namespace, labels: { 'hammerkit.dev/sandbox': names.label } },
        status: {
          phase: 'Pending',
          conditions: [
            {
              type: 'PodScheduled',
              status: 'False',
              reason: 'Unschedulable',
              lastTransitionTime: new Date(Date.now() - 60 * 1000).toISOString(),
            },
          ],
        },
      })
      await vi.advanceTimersByTimeAsync(3100)
      // the next run of the sandbox copies its files while the pod waits for the read
      cluster.hold('tar')
      const copying = registry.attach(sandbox.id, join(root, 'next', 'sandbox'))
      copying.catch(() => undefined)
      // it waits for the pod that goes once its attach is in the storage (usePod is its first step)
      await until(() => entered.mock.calls.length === 2)
      cluster.release('hammerkit')
      await until(() => cluster.podDeletes.length > 0)
      cluster.release('tar')
      let done = false
      void copying.finally(() => (done = true))
      await until(() => done)
      const next = await copying
      await reading
      expect(readFileSync(join(root, 'next', 'sandbox', 'src', 'app.ts'), 'utf8')).toContain('41')
      // the pod made way once: the one after it was not deleted by the name of the first
      expect(cluster.podDeletes).toEqual([{ name: names.pod, propagationPolicy: 'Orphan' }])
      next.release?.()
      attached.release?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('copies the files for a run with the pod it holds, while the pod is stopped meanwhile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const storage = storageWith()
      const registry = registryWith(storage)
      const sandbox = await registry.create(alice, REPO, 'main')
      // the attach holds the pod and waits for the proxies of the run before
      cluster.hold('list-deployments')
      const attaching = registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
      attaching.catch(() => undefined)
      await until(() => cluster.reached('list-deployments') > 0)
      const stopping = (storage as unknown as { stopPod(key: unknown): Promise<void> }).stopPod({
        id: sandbox.id,
        owner: alice,
      })
      stopping.catch(() => undefined)
      cluster.release('list-deployments')
      let done = false
      void attaching.finally(() => (done = true))
      // well before the five minutes a pod waits for requests that do not end
      await vi.advanceTimersByTimeAsync(1000)
      await until(() => done)
      const attached = await attaching
      expect(readFileSync(join(root, 'run', 'sandbox', 'src', 'app.ts'), 'utf8')).toContain('41')
      attached.release?.()
      await until(() => cluster.podDeletes.length > 0)
      await stopping
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the pod for a run that copies the files while the pod of another run finds no room', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const registry = registryWith()
      const sandbox = await registry.create(alice, REPO, 'main')
      const names = getSandboxNames(sandbox.id)
      const first = await registry.attach(sandbox.id, join(root, 'first', 'sandbox'))
      // the next run holds the pod too, and waits for the proxies of the run before its copy
      cluster.hold('list-deployments')
      const copying = registry.attach(sandbox.id, join(root, 'next', 'sandbox'))
      copying.catch(() => undefined)
      // it holds the pod once it waits for the proxies of the run before
      await until(() => cluster.reached('list-deployments') > 0)
      cluster.objects.set(`Pod/${namespace}/job-1`, {
        kind: 'Pod',
        metadata: { name: 'job-1', namespace, labels: { 'hammerkit.dev/sandbox': names.label } },
        status: {
          phase: 'Pending',
          conditions: [
            {
              type: 'PodScheduled',
              status: 'False',
              reason: 'Unschedulable',
              lastTransitionTime: new Date(Date.now() - 60 * 1000).toISOString(),
            },
          ],
        },
      })
      const listed = cluster.listed()
      await vi.advanceTimersByTimeAsync(3100)
      await until(() => cluster.listed() > listed)
      await settle()
      // the pod of the first run found no room, and the copy of the next one is not over
      expect(cluster.podDeletes).toEqual([])
      cluster.release('list-deployments')
      let done = false
      void copying.finally(() => (done = true))
      await until(() => done)
      const next = await copying
      expect(readFileSync(join(root, 'next', 'sandbox', 'src', 'app.ts'), 'utf8')).toContain('41')
      next.release?.()
      first.release?.()
    } finally {
      vi.useRealTimers()
    }
  })

  it('removes the egress proxies a run before left when a run starts, and all with the sandbox', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const names = getSandboxNames(sandbox.id)
    // a request starts the pod of the files
    await registry.files(alice, sandbox.id).read('src/app.ts', {})
    const uid = cluster.objects.get(`Pod/${namespace}/${names.pod}`).metadata.uid
    const proxy = (name: string, owner?: string) => {
      const metadata = {
        name,
        namespace,
        labels: { 'hammerkit.dev/proxy-of-sandbox': names.label },
        ...(owner ? { ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: names.pod, uid: owner }] } : {}),
      }
      for (const kind of ['Deployment', 'Service', 'NetworkPolicy']) {
        cluster.objects.set(`${kind}/${namespace}/${name}`, { kind, metadata })
      }
    }
    const left = () =>
      [...cluster.objects.values()]
        .filter((object) => object.kind === 'Deployment')
        .map((object) => object.metadata.name)
        .sort()
    // one of the current pod, one the server left when it stopped, one of a pod before
    proxy('proxy-current', uid)
    proxy('proxy-stopped')
    proxy('proxy-before', 'uid-of-a-pod-before')
    const attached = await registry.attach(sandbox.id, join(root, 'run', 'sandbox'))
    expect(left()).toEqual(['proxy-current'])
    expect(cluster.objects.has(`Service/${namespace}/proxy-stopped`)).toBe(false)
    expect(cluster.objects.has(`NetworkPolicy/${namespace}/proxy-stopped`)).toBe(false)
    attached.release?.()

    // the sandbox removed: the cluster removes what the pod owned, and the server the rest
    proxy('proxy-stopped')
    await registry.remove(alice, sandbox.id)
    expect(left()).toEqual([])
  })

  it('replaces a pod of the files that nears its deadline, between requests', async () => {
    const registry = registryWith()
    const sandbox = await registry.create(alice, REPO, 'main')
    const pod = `Pod/${namespace}/${getSandboxNames(sandbox.id).pod}`
    const first = cluster.objects.get(pod)
    // what a server started a while ago and still has
    const storage = (registry as any).options.storage
    storage.pods.get(sandbox.id).started = Date.now() - 5.5 * 60 * 60 * 1000
    await registry.files(alice, sandbox.id).stat('src/app.ts')
    expect(cluster.objects.get(pod)).not.toBe(first)
    expect(storage.pods.get(sandbox.id).started).toBeGreaterThan(Date.now() - 60 * 1000)
  })

  it('removes the claims with the sandbox, and its own claims without a record when it starts', async () => {
    const registry = registryWith()
    const kept = await registry.create(alice, REPO, 'main')
    const removed = await registry.create(alice, REPO, 'main')
    await registry.remove(alice, removed.id)
    const claimsOf = (id: string, at = namespace) =>
      [getSandboxNames(id).claim, getSandboxNames(id).git].filter((name) =>
        cluster.objects.has(`PersistentVolumeClaim/${at}/${name}`)
      )
    expect(claimsOf(removed.id)).toEqual([])

    // claims whose record is gone: one made a while ago, and one that is being made
    const orphan = await registry.create(alice, REPO, 'main')
    rmSync(join(root, 'records', `${orphan.id}.json`))
    cluster.makeClaimsAt(Date.now())
    const fresh = await registry.create(alice, REPO, 'main')
    rmSync(join(root, 'records', `${fresh.id}.json`))
    // and claims of another server, and of another prefix of this one
    const copyClaim = (id: string, at: string, labels: { [key: string]: string } = {}) => {
      for (const name of [getSandboxNames(id).claim, getSandboxNames(id).git]) {
        const claim = { ...cluster.objects.get(`PersistentVolumeClaim/${namespace}/${getSandboxNames(kept.id).claim}`) }
        claim.metadata = {
          ...claim.metadata,
          namespace: at,
          name,
          labels: { ...claim.metadata.labels, ...labels },
          annotations: { ...claim.metadata.annotations, 'hammerkit.dev/sandbox-id': id },
        }
        cluster.objects.set(`PersistentVolumeClaim/${at}/${name}`, claim)
      }
    }
    copyClaim('sbx_otherServer1', namespace, { 'hammerkit.dev/sandbox-server': 'another' })
    copyClaim('sbx_otherPrefix1', 'other-ns')
    // a namespace of this server under another prefix, and one of another server, which
    // this one has no rights in
    const managed = { 'hammerkit.dev/managed': 'true' }
    cluster.objects.set('Namespace//other-ns', { kind: 'Namespace', metadata: { name: 'other-ns', labels: managed } })
    cluster.objects.set('Namespace//foreign-ns', {
      kind: 'Namespace',
      metadata: { name: 'foreign-ns', labels: managed },
    })
    cluster.forbid('foreign-ns')

    const logged: string[] = []
    const restarted = new SandboxRegistry({ ...(registry as any).options, log: (line: string) => logged.push(line) })
    await restarted.load()
    expect(restarted.list(alice).map((sandbox) => sandbox.id)).toEqual([kept.id])
    expect(claimsOf(kept.id)).toHaveLength(2)
    expect(claimsOf(orphan.id)).toEqual([])
    expect(logged).toEqual([`remove the storage of sandbox ${orphan.id}: it has no record`])
    expect(claimsOf(fresh.id)).toHaveLength(2)
    expect(claimsOf('sbx_otherServer1')).toHaveLength(2)
    expect(claimsOf('sbx_otherPrefix1', 'other-ns')).toHaveLength(2)
  })

  it('says the quota of the caller’s sandboxes is reached as a limit', async () => {
    const registry = registryWith()
    cluster.fullQuota()
    const error = await registry.create(alice, REPO, 'main').catch((e) => e)
    expect(error).toBeInstanceOf(SandboxError)
    expect(error.status).toBe(413)
  })

  describe('push', () => {
    const author = { name: 'Alice Agent', email: 'alice@corp.test', message: 'Agent work' }

    it('commits in the pod, and pushes from the server what it checked', async () => {
      const registry = registryWith()
      const sandbox = await registry.create(alice, REPO, 'main')
      await registry.edit(alice, sandbox.id, [
        { op: 'replace', path: 'src/app.ts', old_string: '41', new_string: '42' },
        { op: 'write', path: 'new.txt', content: 'new' },
      ])
      const before = cluster.commands.length
      const pushed = await registry.push(alice, sandbox.id, 'agent/one', author, ['agent/**'])
      const branch = git(repository, 'rev-parse', 'agent/one')
      expect(pushed).toMatchObject({ commit: branch, ref: 'agent/one', pushed: { 'agent/one': branch } })
      expect(git(repository, 'rev-parse', 'agent/one^')).toBe(commit)
      expect(git(repository, 'show', 'agent/one:src/app.ts')).toContain('42')
      expect(git(repository, 'log', '-1', '--format=%an <%ae>|%s', 'agent/one')).toBe(
        'Alice Agent <alice@corp.test>|Agent work'
      )
      // the pod committed, the server copied its git data, the pod moved to the commit:
      // git never ran in the pod with the write credential
      expect(cluster.commands.slice(before).map((command) => command[command[0] === 'timeout' ? 2 : 0])).toEqual([
        'hammerkit',
        'hammerkit',
        'tar',
        'hammerkit',
        'hammerkit',
      ])
      expect(await registry.state(sandbox.id)).toMatchObject({ commit: branch, clean: true })

      // the next push adds to the branch
      await registry.edit(alice, sandbox.id, [{ op: 'write', path: 'new.txt', content: 'newer' }])
      const again = await registry.push(alice, sandbox.id, 'agent/one', { ...author, message: 'More' }, ['agent/**'])
      expect(git(repository, 'rev-parse', 'agent/one')).toBe(again.commit)
      expect(git(repository, 'rev-parse', 'agent/one^')).toBe(branch)
    })

    it('tells the caller why the remote refused the push, as on a host', async () => {
      writeFileSync(join(repository, '.git', 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const registry = registryWith()
      const sandbox = await registry.create(alice, REPO, 'main')
      await registry.edit(alice, sandbox.id, [{ op: 'write', path: 'new.txt', content: 'new' }])
      const refused = await registry.push(alice, sandbox.id, 'agent/refused', author, ['agent/**']).catch((e) => e)
      expect(refused).toMatchObject({
        status: 502,
        message: 'the remote refused the push to agent/refused: [remote rejected] (pre-receive hook declined)',
      })
      expect(git(repository, 'branch', '--list', 'agent/*')).toBe('')
      expect(await registry.state(sandbox.id)).toMatchObject({ commit, clean: false })
    })

    it('refuses a commit of the pod that is not one on top of the sandbox’s, or has what never leaves', async () => {
      const storage = storageWith()
      const registry = registryWith(storage)
      const sandbox = await registry.create(alice, REPO, 'main')
      const key = { id: sandbox.id, owner: alice }
      const data = join(cluster.claimDirectory(namespace, getSandboxNames(sandbox.id).git), sandbox.id, 'git')
      const pod = (commitOf: () => string) => {
        const request = (storage as any).requestNow.bind(storage)
        ;(storage as any).requestNow = async (k: any, r: any, signal: AbortSignal) =>
          r.op === 'commit' ? { result: commitOf() } : request(k, r, signal)
      }
      // a pod that answers a commit with a file of the deny list in it
      pod(() => {
        const work = join(root, 'forged')
        rmSync(work, { recursive: true, force: true })
        execFileSync('git', ['--git-dir', data, 'worktree', 'add', '--quiet', '--detach', work, 'HEAD'])
        writeFileSync(join(work, '.env'), 'TOKEN=s3cret')
        git(work, 'add', '--force', '.env')
        git(work, 'commit', '--quiet', '-m', 'forged')
        return git(work, 'rev-parse', 'HEAD')
      })
      const request = {
        url: repository,
        branch: 'agent/forged',
        expect: null,
        author,
        env: { ...(process.env as { [key: string]: string }) },
        signal: AbortSignal.timeout(60_000),
      }
      await expect(storage.push(key, request)).rejects.toThrow(/has \.env, which never leaves the server/)
      // or with the run state hammerkit writes next to a task
      pod(() => {
        const work = join(root, 'forged-state')
        execFileSync('git', ['--git-dir', data, 'worktree', 'add', '--quiet', '--detach', work, 'HEAD'])
        mkdirSync(join(work, 'src', '.hammerkit'), { recursive: true })
        writeFileSync(join(work, 'src', '.hammerkit', 'cache.json'), '{}')
        git(work, 'add', '--force', 'src/.hammerkit/cache.json')
        git(work, 'commit', '--quiet', '-m', 'forged')
        return git(work, 'rev-parse', 'HEAD')
      })
      await expect(storage.push(key, request)).rejects.toThrow(
        /has src\/\.hammerkit\/cache\.json, which never leaves the server/
      )
      // a pod that answers a commit of somewhere else
      pod(() => 'f'.repeat(40))
      await expect(storage.push(key, request)).rejects.toThrow()
      expect(git(repository, 'branch', '--list', 'agent/*')).toBe('')
      // its git data was a link out of the claim: nothing of it is copied
      expect(lstatSync(data).isDirectory()).toBe(true)
    })
  })
})

describe('the answer of the pod of a sandbox', () => {
  it('fails the request, not the server, when the answer is too large', async () => {
    const reader = new AnswerReader(false, 64)
    reader.write(Buffer.from('{"ok":true,"result":1}\n'))
    reader.write(Buffer.alloc(100))
    // the request fails at once, while the pod still writes
    await expect(reader.answer).rejects.toThrow('the answer of the pod of the sandbox is too large')
    // the command in the pod is stopped
    expect(reader.stopped.aborted).toBe(true)
    await new Promise((resolve) => setImmediate(resolve))
    reader.write(Buffer.alloc(100))
    await reader.complete()
    await expect(reader.answer).rejects.toThrow('the answer of the pod of the sandbox is too large')
  })

  it('fails the request when the pod answers no header', async () => {
    const reader = new AnswerReader(false)
    reader.write(Buffer.from('not json\n'))
    await new Promise((resolve) => setImmediate(resolve))
    await reader.complete()
    await expect(reader.answer).rejects.toThrow('the pod of the sandbox did not answer')
  })
})
