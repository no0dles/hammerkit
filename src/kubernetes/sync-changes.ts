import { readdirSync, writeFileSync } from 'fs'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { PassThrough, Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { join } from 'path'
import type { V1Pod } from '@kubernetes/client-node'
import { extract } from 'tar'
import { FileChanges } from '../runtime/runtime'
import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { WorkItem } from '../planner/work-item'
import { ContainerWorkService } from '../planner/work-service'
import { KubernetesPersistence, LIVE_FILES_DIR } from './volumes'
import { KubernetesInstance } from './kubernetes-instance'
import { getPodForPersistence } from './ensure-persistent-data'
import { getServiceContainerName } from './ensure-kubernetes-deployment-exists'
import { inTransferPod } from './transfer-tools'
import { packArchive } from '../utils/tar'
import { getItemSelector } from './resources'

// The folder of the claim the changed files of a sandbox are uploaded to, before they are
// applied to the folder of the service (SYNC_CHANGES). It is not a folder of a state, so the
// removal of other states leaves it be.
export const CHANGES_STAGING_DIR = '.hammerkit-sync'

/**
 * Where the changed files of a service of a service run go, and whether its Deployment starts
 * again with them. A service that watches its files (`live`) gets them into the folder its
 * pod mounts, and keeps running. One that doesn't keeps the files it started with, unless it
 * restarts: then they go into the folder of its state, the one its pod mounts, and its pods
 * start again. Undefined for a service that takes nothing.
 */
export function getChangeTarget(
  live: boolean,
  restart: boolean,
  stateDir: string
): { dir: string; rollout: boolean } | undefined {
  if (live) {
    return { dir: LIVE_FILES_DIR, rollout: restart }
  }
  return restart ? { dir: stateDir, rollout: true } : undefined
}

/**
 * Applies the staged batch at `$1` to the folder `$2`. Its `deleted` file lists the paths that
 * are gone, NUL-separated, and its `files` folder the files that changed. The paths after `$2`
 * are the ones pods mount from the folder: a deleted one of them stays.
 * - Deletions come first. Then each file is written in place, only where its content or mode
 *   differs, so a file a pod mounts keeps its inode.
 * - Nothing is written or removed through a link, or where a file is in the way of a folder:
 *   each folder on the way is checked from `$2` down, one component at a time. Such a path, and
 *   one with a `.` or `..` segment or a leading `/`, is skipped and reported as `skipped <path>: <why>`.
 * The staged folder goes at the end.
 */
export const SYNC_CHANGES = `src="$1"
dst="$2"
shift 2
mkdir -p "$src" "$dst" || exit 1
if [ -L "$dst" ]; then echo "skipped $dst: it is a link" >&2; exit 1; fi
# checks the folders of the relative path $1 under $dst: none may be a link or a file, and with
# $2 set the missing ones are made. False when one is a link or a file on the way.
walk() {
  cur="$dst"
  rest="$1"
  while [ "$rest" != "\${rest#*/}" ]; do
    comp="\${rest%%/*}"
    rest="\${rest#*/}"
    cur="$cur/$comp"
    if [ -L "$cur" ]; then return 1; fi
    if [ -e "$cur" ]; then
      if [ ! -d "$cur" ]; then return 1; fi
    elif [ -n "$2" ]; then
      mkdir "$cur" || return 1
    else
      return 0
    fi
  done
  return 0
}
if [ -f "$src/deleted" ]; then
  tr '\\0' '\\n' < "$src/deleted" | while IFS= read -r p || [ -n "$p" ]; do
    if [ -z "$p" ]; then continue; fi
    case "$p" in
      /*|.|./*|*/.|*/./*|..|../*|*/..|*/../*) echo "skipped $p: not a path of the sandbox"; continue ;;
    esac
    keep=
    for m in "$@"; do
      if [ "$p" = "$m" ]; then keep=1; fi
    done
    if [ -n "$keep" ]; then continue; fi
    if ! walk "$p"; then echo "skipped $p: a link or a file is in its way"; continue; fi
    rm -rf "$dst/$p" || exit 1
  done || exit 1
fi
if [ -d "$src/files" ]; then
  find "$src/files" -type f | while IFS= read -r s; do
    f="\${s#"$src/files/"}"
    case "$f" in
      /*|.|./*|*/.|*/./*|..|../*|*/..|*/../*) echo "skipped $f: not a path of the sandbox"; continue ;;
    esac
    if ! walk "$f" yes; then echo "skipped $f: a link or a file is in its way"; continue; fi
    t="$dst/$f"
    if [ -L "$t" ] || [ -d "$t" ]; then rm -rf "$t" || exit 1; fi
    if [ -e "$t" ]; then
      if ! cmp -s "$s" "$t"; then cat "$s" > "$t" || exit 1; fi
    else
      cp -p "$s" "$t" || exit 1
    fi
    m=$(stat -c %a "$s") || exit 1
    if [ "$(stat -c %a "$t")" != "$m" ]; then chmod "$m" "$t" || exit 1; fi
  done || exit 1
fi
rm -rf "$src" || exit 1
exit 0`

/**
 * Applies the records on its standard input to the folder `$1` of a pod, NUL-separated: `d <path>`
 * removes a path that is gone; `w <path>` clears the way for a file the archive writes next (a
 * link or a folder at its place). The checks of SYNC_CHANGES hold: each folder on the way from
 * `$1` down must be a folder, not a link or a file, and a path with a `.` or `..` segment or a
 * leading `/` is skipped and reported as `skipped <path>: <why>`. Only `w` paths get folders made.
 */
export const APPLY_PATHS = `dst="$1"
mkdir -p "$dst" || exit 1
if [ -L "$dst" ]; then echo "skipped $dst: it is a link" >&2; exit 1; fi
# checks the folders of the relative path $1 under $dst: none may be a link or a file, and with
# $2 set the missing ones are made. False when one is a link or a file on the way.
walk() {
  cur="$dst"
  rest="$1"
  while [ "$rest" != "\${rest#*/}" ]; do
    comp="\${rest%%/*}"
    rest="\${rest#*/}"
    cur="$cur/$comp"
    if [ -L "$cur" ]; then return 1; fi
    if [ -e "$cur" ]; then
      if [ ! -d "$cur" ]; then return 1; fi
    elif [ -n "$2" ]; then
      mkdir "$cur" || return 1
    else
      return 0
    fi
  done
  return 0
}
tr '\\0' '\\n' | while IFS= read -r rec || [ -n "$rec" ]; do
  case "$rec" in
    "d "*) p="\${rec#d }"; made= ;;
    "w "*) p="\${rec#w }"; made=yes ;;
    *) continue ;;
  esac
  case "$p" in
    /*|.|./*|*/.|*/./*|..|../*|*/..|*/../*) echo "skipped $p: not a path of the sandbox"; continue ;;
  esac
  if ! walk "$p" $made; then echo "skipped $p: a link or a file is in its way"; continue; fi
  t="$dst/$p"
  if [ -z "$made" ] || [ -L "$t" ] || [ -d "$t" ]; then rm -rf "$t" || exit 1; fi
done || exit 1
exit 0`

// The paths of the folder `dir` that the pods of the service mount, relative to it
function mountedUnder(persistence: Pick<KubernetesPersistence, 'mounts'>, dir: string): string[] {
  return persistence.mounts.flatMap(({ mount }) =>
    mount.subPath?.startsWith(`${dir}/`) ? [mount.subPath.slice(dir.length + 1)] : []
  )
}

// Uploads the entries of the batch folder `batch` into `target` of the upload pod `pod`
async function uploadStaged(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  pod: string,
  batch: string,
  target: string
): Promise<void> {
  const entries = readdirSync(batch)
  const data: Readable = Readable.from(packArchive({ cwd: batch }, entries))
  const res = await instance.exec.exec(
    env.namespace,
    pod,
    'volume',
    inTransferPod(['tar', 'xf', '-', '-C', target]),
    process.stdout,
    process.stderr,
    data,
    false
  )
  await new Promise<void>((resolve, reject) => {
    res.on('error', reject)
    res.on('close', () => resolve())
  })
}

// Runs `command` in the container `container` of the pod `pod`, with `stdin` as its standard
// input (null for none): what failed (null when it went well), and what it printed
async function execIn(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  pod: string,
  container: string,
  command: string[],
  stdin: Readable | null
): Promise<{ failure: string | null; output: string }> {
  let failure: string | null = null
  let output = ''
  const out = new PassThrough()
  out.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  const res = await instance.exec.exec(
    env.namespace,
    pod,
    container,
    command,
    out,
    process.stderr,
    stdin,
    false,
    (status) => {
      if (status.status !== 'Success') {
        failure = status.message ?? status.reason ?? 'unknown'
      }
    }
  )
  await new Promise<void>((resolve, reject) => {
    res.on('error', reject)
    res.on('close', () => resolve())
  })
  return { failure, output }
}

// Runs `command` in the upload pod `pod`: what failed (null when it went well), and what it printed
function execCapturing(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  pod: string,
  command: string[]
): Promise<{ failure: string | null; output: string }> {
  return execIn(instance, env, pod, 'volume', inTransferPod(command), null)
}

// A folder of a service's pods that the batch goes into: `mountPath` is where a pod mounts the
// folder `rel` of the claim folder it is in (`dir`), which the paths of the batch are relative to.
export interface PodFolder {
  mountPath: string
  rel: string
}

/**
 * The writable mount of the service that holds every path of a batch, when the batch can go into
 * its pod: the longest folder `rel` under `dir` that all the paths are inside of, and no other
 * mount of the service is in it or is it (so the archive replaces no file a pod mounts). Undefined
 * otherwise, and the batch goes through the transfer pod.
 */
export function podFolderOf(
  persistence: Pick<KubernetesPersistence, 'mounts'>,
  dir: string,
  paths: string[]
): PodFolder | undefined {
  const mounts = persistence.mounts.flatMap(({ mount, sync }) =>
    mount.subPath?.startsWith(`${dir}/`)
      ? [{ rel: mount.subPath.slice(dir.length + 1), mountPath: mount.mountPath, sync: !!sync && !mount.readOnly }]
      : []
  )
  if (paths.length === 0) {
    return undefined
  }
  // the writable twins of the mounts of a live service are the ones a pod writes through
  const [best] = mounts
    .filter((candidate) => candidate.sync && paths.every((path) => path.startsWith(`${candidate.rel}/`)))
    .sort((a, b) => b.rel.length - a.rel.length)
  if (!best) {
    return undefined
  }
  // a mount of a file or a folder inside the one taken would have what the archive replaces (the
  // inode rule of SYNC_CHANGES); the mounts of the same folder are its own twin and the app's mount
  const inside = mounts.some((other) => other.rel.startsWith(`${best.rel}/`))
  return inside ? undefined : { mountPath: best.mountPath, rel: best.rel }
}

// What an exec reports when the image has no shell or no tar in it: the program is not found,
// or the shell says the tar is not there (a non-zero exit)
const NO_TOOLS = /not found|executable file|no such file|exit code|OCI runtime/i

// Whether the image of a service has the shell and the tar the files are applied with, by
// service and namespace, once it is known. An image without them (distroless) gets the transfer pod.
const toolsOf = new Map<string, boolean>()

// A pod of the service that runs now, if one does
async function runningPodOf(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>
): Promise<V1Pod | undefined> {
  const pods = await instance.coreApi.listNamespacedPod({
    namespace: env.namespace,
    labelSelector: getItemSelector(service, env),
  })
  return pods.items.find((pod) => pod.status?.phase === 'Running' && !pod.metadata?.deletionTimestamp)
}

// Whether the running pod's image has sh and tar. Asked of the image once; another failure than
// a missing tool is thrown, not taken for an image without one.
async function hasTools(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  pod: V1Pod
): Promise<boolean> {
  const key = `${env.namespace}/${service.id()}`
  const known = toolsOf.get(key)
  if (known !== undefined) {
    return known
  }
  const { failure } = await execIn(
    instance,
    env,
    pod.metadata?.name ?? '',
    getServiceContainerName(service),
    ['sh', '-c', 'command -v tar'],
    null
  )
  if (failure !== null && !NO_TOOLS.test(failure)) {
    throw new Error(`unable to find out whether ${service.name} has tar: ${failure}`)
  }
  toolsOf.set(key, failure === null)
  return failure === null
}

/**
 * The files of the batch that the pod applies to the folder `folder` (see APPLY_PATHS), then the
 * archive of the written ones, extracted there from the standard input of the exec, as kubectl cp
 * does. Returns the paths the pod skipped.
 */
async function applyThroughServicePod(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  pod: V1Pod,
  folder: PodFolder,
  changes: FileChanges
): Promise<string[]> {
  const name = pod.metadata?.name ?? ''
  const container = getServiceContainerName(service)
  // the paths are relative to the folder the pod mounts: the archive names them from the
  // sandbox, so `--strip-components` takes off the folder's own depth
  const relative = (path: string) => path.slice(folder.rel.length + 1)
  const records = [
    ...changes.deleted.map((path) => `d ${relative(path)}`),
    ...changes.written.map((path) => `w ${relative(path)}`),
  ]
  const target = folder.mountPath
  const checked = await execIn(
    instance,
    env,
    name,
    container,
    ['sh', '-c', APPLY_PATHS, 'sh', target],
    Readable.from([records.join('\0')])
  )
  if (checked.failure) {
    throw new Error(`unable to sync the changed files of ${service.name} into ${target}: ${checked.failure}`)
  }
  if (changes.written.length > 0) {
    const depth = folder.rel.split('/').length
    const extracted = await execIn(
      instance,
      env,
      name,
      container,
      ['tar', 'xf', '-', '-C', target, `--strip-components=${depth}`],
      Readable.from([changes.archive])
    )
    if (extracted.failure) {
      throw new Error(`unable to sync the changed files of ${service.name} into ${target}: ${extracted.failure}`)
    }
  }
  return checked.output.split('\n').filter((line) => line.startsWith('skipped '))
}

// The batch of a transfer, as a folder of this process: the files the archive holds (`files`), and
// the paths that are gone (`deleted`, NUL-separated), as SYNC_CHANGES reads them
async function stageArchive(changes: FileChanges): Promise<string> {
  const batch = await mkdtemp(join(tmpdir(), 'hammerkit-sync-'))
  await mkdir(join(batch, 'files'))
  await pipeline(Readable.from([changes.archive]), extract({ cwd: join(batch, 'files') }))
  writeFileSync(join(batch, 'deleted'), changes.deleted.join('\0'))
  return batch
}

// Syncs the batch through a transfer pod that mounts the claim: SYNC_CHANGES puts the files into
// the folder, and keeps the inode of each file a pod mounts. Returns the paths the pod skipped.
async function syncThroughTransferPod(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  persistence: KubernetesPersistence,
  dir: string,
  changes: FileChanges
): Promise<string[]> {
  const root = `/dev/hammerkit/${service.id()}`
  const staging = `${root}/${CHANGES_STAGING_DIR}`
  const mounted = mountedUnder(persistence, dir)
  const batch = await stageArchive(changes)
  const skipped: string[] = []
  try {
    await getPodForPersistence(instance, env, service, persistence, 'write', undefined, async (pod) => {
      const cleared = await execCapturing(instance, env, pod, [
        'sh',
        '-c',
        'rm -rf "$1" && mkdir -p "$1"',
        'sh',
        staging,
      ])
      if (cleared.failure) {
        throw new Error(`unable to stage the changes of ${service.name} in ${pod}: ${cleared.failure}`)
      }
      await uploadStaged(instance, env, pod, batch, staging)
      const { failure, output } = await execCapturing(instance, env, pod, [
        'sh',
        '-c',
        SYNC_CHANGES,
        'sh',
        staging,
        `${root}/${dir}`,
        ...mounted,
      ])
      skipped.push(...output.split('\n').filter((line) => line.startsWith('skipped ')))
      if (failure) {
        throw new Error(`unable to sync the changed files of ${service.name} into ${dir}: ${failure}`)
      }
    })
  } finally {
    await rm(batch, { recursive: true, force: true })
  }
  return skipped
}

/**
 * Syncs the changed files of a sandbox into the folder `dir` of the claim of `service`: only what
 * changed is applied, nothing else of the service is touched. Where a writable mount of the service
 * holds the whole batch, and its running pod has sh and tar, the archive goes straight into that
 * pod (see applyThroughServicePod); otherwise it goes through a transfer pod (see syncThroughTransferPod).
 * Returns the paths the pod skipped (see SYNC_CHANGES and APPLY_PATHS).
 */
export async function syncChangedFiles(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  persistence: KubernetesPersistence,
  dir: string,
  changes: FileChanges
): Promise<string[]> {
  const folder = podFolderOf(persistence, dir, [...changes.written, ...changes.deleted])
  const pod = folder ? await runningPodOf(instance, env, service) : undefined
  if (folder && pod && (await hasTools(instance, env, service, pod))) {
    return applyThroughServicePod(instance, env, service, pod, folder, changes)
  }
  return syncThroughTransferPod(instance, env, service, persistence, dir, changes)
}

/**
 * Starts the pods of a service again: its Deployment makes new ones from its template, which
 * mount the folder the files were synced into. A service that keeps its files is down for the
 * time the new pods take to start.
 */
export async function restartPods(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>
): Promise<void> {
  await instance.coreApi.deleteCollectionNamespacedPod({
    namespace: env.namespace,
    labelSelector: getItemSelector(service, env),
  })
}
