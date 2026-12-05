import { readdirSync, writeFileSync } from 'fs'
import { mkdir, mkdtemp, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { PassThrough, Readable } from 'stream'
import { pipeline } from 'stream/promises'
import { join } from 'path'
import type { V1Container, V1Pod } from '@kubernetes/client-node'
import { extract, Parser, ReadEntry } from 'tar'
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
import { tarFiles, TarFile } from '../utils/tar-files'
import { getItemSelector } from './resources'

// The folder of the claim the changed files of a sandbox are uploaded to, before they are
// applied to the folder of the service (SYNC_CHANGES). It is not a folder of a state, so the
// removal of other states leaves it be. The pods only see it as a folder of the transfer pod.
export const CHANGES_STAGING_DIR = '.hammerkit-sync'

// how much of an archive goes into the standard input of an exec at once
const PIECE_BYTES = 256 * 1024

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
 * Applies the records on its standard input to the folder `$1` of a pod, NUL-separated: `d <path>`
 * removes a path that is gone; `w <path>` clears the way for a file the archive writes next (a
 * link or a folder at its place). The folder `$1` must exist: a pod whose mount is missing it is
 * not one the files can go into. The checks of SYNC_CHANGES hold: each folder on the way from `$1`
 * down must be a folder, not a link or a file, and a path that is empty, ends in `/`, has a `.` or
 * `..` segment or a leading `/` is skipped and reported as `skipped <path>: <why>`. Only `w` paths
 * get folders made. A path that is skipped is not written by the archive either (see
 * applyThroughServicePod).
 */
export const APPLY_PATHS = `dst="$1"
[ -d "$dst" ] || exit 1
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
  if [ -z "$p" ]; then echo "skipped (empty path): not a path of the sandbox"; continue; fi
  case "$p" in
    /*|*/|.|./*|*/.|*/./*|..|../*|*/..|*/../*) echo "skipped $p: not a path of the sandbox"; continue ;;
  esac
  if ! walk "$p" $made; then echo "skipped $p: a link or a file is in its way"; continue; fi
  t="$dst/$p"
  if [ -z "$made" ] || [ -L "$t" ] || [ -d "$t" ]; then rm -rf "$t" || exit 1; fi
done || exit 1
exit 0`

/**
 * Applies the staged batch at `$1` to the folder `$2`. Its `deleted` file lists the paths that
 * are gone, NUL-separated, and its `files` folder the files that changed. The paths after `$2`
 * are the ones pods mount from the folder: a deleted one of them stays.
 * - Deletions come first. Then each file is written in place, only where its content or mode
 *   differs, so a file a pod mounts keeps its inode.
 * - Nothing is written or removed through a link, or where a file is in the way of a folder:
 *   each folder on the way is checked from `$2` down, one component at a time, and the folder a
 *   file goes into must still resolve under `$2` right before the write (`under`). Such a path,
 *   and one that is empty, ends in `/`, or has a `.` or `..` segment or a leading `/`, is skipped
 *   and reported as `skipped <path>: <why>`.
 * The staged folder goes at the end.
 */
export const SYNC_CHANGES = `src="$1"
dst="$2"
shift 2
mkdir -p "$src" "$dst" || exit 1
if [ -L "$dst" ]; then echo "skipped $dst: it is a link" >&2; exit 1; fi
realdst=$(cd "$dst" && pwd -P) || exit 1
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
# right before a write or a removal of the path $1 under $dst: a link at the path is removed (the
# link itself, not what it points to), and the folder the path is in must resolve under $dst
under() {
  if [ -L "$1" ]; then rm -f "$1" || return 1; fi
  pdir=$(cd "$(dirname "$1")" 2>/dev/null && pwd -P) || return 1
  case "$pdir/" in "$realdst/"*) return 0 ;; *) return 1 ;; esac
}
if [ -f "$src/deleted" ]; then
  tr '\\0' '\\n' < "$src/deleted" | while IFS= read -r p || [ -n "$p" ]; do
    if [ -z "$p" ]; then continue; fi
    case "$p" in
      /*|*/|.|./*|*/.|*/./*|..|../*|*/..|*/../*) echo "skipped $p: not a path of the sandbox"; continue ;;
    esac
    keep=
    for m in "$@"; do
      if [ "$p" = "$m" ]; then keep=1; fi
    done
    if [ -n "$keep" ]; then continue; fi
    if ! walk "$p"; then echo "skipped $p: a link or a file is in its way"; continue; fi
    if ! under "$dst/$p"; then echo "skipped $p: a link is in its way"; continue; fi
    rm -rf "$dst/$p" || exit 1
  done || exit 1
fi
if [ -d "$src/files" ]; then
  find "$src/files" -type f | while IFS= read -r s; do
    f="\${s#"$src/files/"}"
    case "$f" in
      /*|*/|.|./*|*/.|*/./*|..|../*|*/..|*/../*) echo "skipped $f: not a path of the sandbox"; continue ;;
    esac
    if ! walk "$f" yes; then echo "skipped $f: a link or a file is in its way"; continue; fi
    t="$dst/$f"
    if ! under "$t"; then echo "skipped $f: a link is in its way"; continue; fi
    if [ -d "$t" ]; then rm -rf "$t" || exit 1; fi
    if [ -e "$t" ]; then
      if ! cmp -s "$s" "$t"; then cat "$s" > "$t" && touch -r "$s" "$t" || exit 1; fi
    else
      cp -p "$s" "$t" || exit 1
    fi
    m=$(stat -c %a "$s") || exit 1
    if [ "$(stat -c %a "$t")" != "$m" ]; then chmod "$m" "$t" || exit 1; fi
  done || exit 1
fi
rm -rf "$src" || exit 1
exit 0`

// The paths of the folder `dir` that the pods of the service mount, relative to it
function mountedUnder(persistence: Pick<KubernetesPersistence, 'mounts'>, dir: string): string[] {
  return persistence.mounts.flatMap(({ mount }) =>
    mount.subPath?.startsWith(`${dir}/`) ? [mount.subPath.slice(dir.length + 1)] : []
  )
}

/**
 * A writable mount of the service that a file of the batch goes through: `mountPath` is where the
 * pods mount the folder `rel` of the claim folder `dir` (the batch's paths are relative to the
 * sandbox, and `rel` is the start of them).
 */
export interface PodFolder {
  mountPath: string
  rel: string
}

/**
 * The writable mount of the service that holds `path` (a path of the sandbox): the longest folder
 * of the writable twins (see addSyncMounts) that the path is in. Undefined when the path is in
 * none, or when a mount of the service is inside that folder: the archive replaces the files of
 * the folder, and a mount of one of them would lose its file (the inode rule of SYNC_CHANGES).
 */
export function podFolderOf(
  persistence: Pick<KubernetesPersistence, 'mounts'>,
  dir: string,
  path: string
): PodFolder | undefined {
  const mounts = persistence.mounts.flatMap(({ mount, sync }) =>
    mount.subPath?.startsWith(`${dir}/`)
      ? [{ rel: mount.subPath.slice(dir.length + 1), mountPath: mount.mountPath, sync: !!sync && !mount.readOnly }]
      : []
  )
  const [best] = mounts
    .filter((candidate) => candidate.sync && path.startsWith(`${candidate.rel}/`))
    .sort((a, b) => b.rel.length - a.rel.length)
  if (!best) {
    return undefined
  }
  const inside = mounts.some((other) => other.rel.startsWith(`${best.rel}/`))
  return inside ? undefined : { mountPath: best.mountPath, rel: best.rel }
}

// The archive's entries, read whole, in the order they are in
export async function readArchive(archive: Buffer): Promise<TarFile[]> {
  const files: TarFile[] = []
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry: ReadEntry) => {
        // the mtime is kept, so the files are packed again with the times the sandbox gave them
        const file: TarFile = {
          path: entry.path,
          mode: entry.mode ?? 0o644,
          content: Buffer.alloc(0),
          mtime: entry.mtime,
        }
        files.push(file)
        const chunks: Buffer[] = []
        entry.on('data', (chunk: Buffer) => chunks.push(chunk))
        entry.on('end', () => (file.content = Buffer.concat(chunks)))
      },
    })
    parser.on('end', () => resolve())
    parser.on('error', reject)
    parser.end(archive)
  })
  return files
}

// `data` as a stream of pieces of PIECE_BYTES: an exec's standard input takes them as they come
function piecesOf(data: Buffer): Readable {
  return Readable.from(
    (function* () {
      for (let offset = 0; offset < data.length; offset += PIECE_BYTES) {
        yield data.subarray(offset, offset + PIECE_BYTES)
      }
    })()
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
): Promise<{ failure: string | null; output: string; exitCode?: number }> {
  let failure: string | null = null
  let exitCode: number | undefined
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
        // the exit code of the command, as the API gives it in its causes
        const code = status.details?.causes?.find((cause) => cause.reason === 'ExitCode')?.message
        exitCode = code === undefined ? undefined : Number(code)
      }
    }
  )
  await new Promise<void>((resolve, reject) => {
    res.on('error', reject)
    res.on('close', () => resolve())
  })
  return { failure, output, exitCode }
}

// The key of the tools answer for a container: the image it runs
function toolsKey(env: WorkKubernetesEnvironment, container: V1Container): string {
  return `${env.namespace}/${container.image}`
}

// one line of what a group took: how many paths, and the first few of them
function describePaths(paths: string[]): string {
  const shown = paths.slice(0, 5).join(', ')
  return `${paths.length} path${paths.length === 1 ? '' : 's'}: ${shown}${paths.length > 5 ? ', ...' : ''}`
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

// Whether the image of a container has sh, tar, tr and rm, by image. A probe that says one of them
// is missing (`command -v` exits 127 or 1, or the shell is not in the image) answers no; any other
// failure (a pod that is gone, an out of memory exit) is thrown, and asked again next time.
const toolsOf = new Map<string, boolean>()

// The running pod of the service whose container mounts `mountPath`, with that container
async function podMounting(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  mountPath: string
): Promise<{ pod: V1Pod; container: V1Container } | undefined> {
  const pods = await instance.coreApi.listNamespacedPod({
    namespace: env.namespace,
    labelSelector: getItemSelector(service, env),
  })
  const name = getServiceContainerName(service)
  for (const pod of pods.items) {
    if (pod.status?.phase !== 'Running' || pod.metadata?.deletionTimestamp) {
      continue
    }
    const container = pod.spec?.containers.find((candidate) => candidate.name === name)
    if (container?.volumeMounts?.some((mount) => mount.mountPath === mountPath)) {
      return { pod, container }
    }
  }
  return undefined
}

// Whether the container's image has the tools a batch is applied with
async function hasTools(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  pod: V1Pod,
  container: V1Container
): Promise<boolean> {
  const key = toolsKey(env, container)
  const known = toolsOf.get(key)
  if (known !== undefined) {
    return known
  }
  const { failure, exitCode } = await execIn(
    instance,
    env,
    pod.metadata?.name ?? '',
    getServiceContainerName(service),
    ['sh', '-c', 'command -v tar && command -v tr && command -v rm'],
    null
  )
  if (failure === null) {
    toolsOf.set(key, true)
    return true
  }
  const missing = exitCode === 127 || exitCode === 1 || /executable file not found/.test(failure)
  if (!missing) {
    throw new Error(`unable to find out whether ${service.name} has its tools: ${failure}`)
  }
  toolsOf.set(key, false)
  return false
}

/**
 * The batch of one writable mount, into the pod that mounts it: the records of the gone and the
 * written paths are applied by APPLY_PATHS, then the archive is extracted into the mount. When the
 * script skipped a path (a link or a file is on its way), nothing is extracted and `applied` is
 * false: the caller sends the batch another way. A failure of the extract is thrown.
 */
async function applyThroughServicePod(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  pod: V1Pod,
  folder: PodFolder,
  written: TarFile[],
  deleted: string[],
  // the key of the tools answer of the container's image (see toolsKey)
  imageKey: string
): Promise<{ skipped: string[]; applied: boolean }> {
  const name = pod.metadata?.name ?? ''
  const container = getServiceContainerName(service)
  // the paths are relative to the folder the pod mounts
  const relative = (path: string) => path.slice(folder.rel.length + 1)
  const records = [
    ...deleted.map((path) => `d ${relative(path)}`),
    ...written.map((file) => `w ${relative(file.path)}`),
  ]
  const checked = await execIn(
    instance,
    env,
    name,
    container,
    ['sh', '-c', APPLY_PATHS, 'sh', folder.mountPath],
    piecesOf(Buffer.from(records.join('\0')))
  )
  if (checked.failure) {
    throw new Error(`unable to sync the changed files of ${service.name} into ${folder.mountPath}: ${checked.failure}`)
  }
  const skipped = checked.output.split('\n').filter((line) => line.startsWith('skipped '))
  if (skipped.length > 0 || written.length === 0) {
    return { skipped, applied: skipped.length === 0 }
  }
  // the archive names the paths from the sandbox: the folder's own depth is stripped off them
  const depth = folder.rel.split('/').length
  const extracted = await execIn(
    instance,
    env,
    name,
    container,
    ['tar', 'xf', '-', '-C', folder.mountPath, `--strip-components=${depth}`],
    piecesOf(tarFiles(written))
  )
  if (extracted.failure) {
    // the image can not take the archive in its pod: the group goes through the transfer pod, and
    // the image is not asked for the fast path again
    toolsOf.set(imageKey, false)
    service.status.write('info', `the archive could not be extracted into ${folder.mountPath}: ${extracted.failure}`)
    return { skipped, applied: false }
  }
  return { skipped, applied: true }
}

// Stages the changes into `batch`: the files the archive holds, and the gone paths
async function stageArchive(batch: string, changes: FileChanges): Promise<void> {
  await mkdir(join(batch, 'files'))
  await pipeline(Readable.from([changes.archive]), extract({ cwd: join(batch, 'files') }))
  writeFileSync(join(batch, 'deleted'), changes.deleted.join('\0'))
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
  // the folder is made first and removed in every case: a failure while it is staged leaves none
  const batch = await mkdtemp(join(tmpdir(), 'hammerkit-sync-'))
  const skipped: string[] = []
  try {
    await stageArchive(batch, changes)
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
 * changed is applied, nothing else of the service is touched. The batch is grouped by the writable
 * mount each path is in. A group goes into the pod that mounts it, when that pod has the tools and
 * nothing of the group was skipped; any other group, and the paths in none, go through the
 * transfer pod (see syncThroughTransferPod). Each group's outcome is written to the status of the
 * service. Returns the paths the pods skipped (see SYNC_CHANGES and APPLY_PATHS).
 */
export async function syncChangedFiles(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  persistence: KubernetesPersistence,
  dir: string,
  changes: FileChanges
): Promise<string[]> {
  const written = await readArchive(changes.archive)
  const groups = new Map<string, { folder?: PodFolder; written: TarFile[]; deleted: string[] }>()
  const groupOf = (path: string) => {
    const folder = podFolderOf(persistence, dir, path)
    const key = folder?.mountPath ?? ''
    const group = groups.get(key) ?? { folder, written: [], deleted: [] }
    groups.set(key, group)
    return group
  }
  for (const file of written) {
    groupOf(file.path).written.push(file)
  }
  for (const path of changes.deleted) {
    groupOf(path).deleted.push(path)
  }

  const skipped: string[] = []
  const transfer = { written: [] as TarFile[], deleted: [] as string[] }
  for (const group of groups.values()) {
    const paths = [...group.written.map((file) => file.path), ...group.deleted]
    if (!group.folder) {
      transfer.written.push(...group.written)
      transfer.deleted.push(...group.deleted)
      continue
    }
    const target = await podMounting(instance, env, service, group.folder.mountPath)
    if (target && (await hasTools(instance, env, service, target.pod, target.container))) {
      const result = await applyThroughServicePod(
        instance,
        env,
        service,
        target.pod,
        group.folder,
        group.written,
        group.deleted,
        toolsKey(env, target.container)
      )
      skipped.push(...result.skipped)
      if (result.applied) {
        service.status.write('info', `synced ${describePaths(paths)} through ${group.folder.mountPath}`)
        continue
      }
    }
    // no pod of the service mounts it with the tools, the script skipped a path of it, or the
    // archive did not extract
    service.status.write('info', `synced ${describePaths(paths)} through the transfer pod`)
    transfer.written.push(...group.written)
    transfer.deleted.push(...group.deleted)
  }
  if (transfer.written.length + transfer.deleted.length > 0) {
    skipped.push(
      ...(await syncThroughTransferPod(instance, env, service, persistence, dir, {
        archive: tarFiles(transfer.written),
        written: transfer.written.map((file) => file.path),
        deleted: transfer.deleted,
        restart: false,
      }))
    )
  }
  return skipped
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
