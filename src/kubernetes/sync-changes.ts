import { readdirSync, writeFileSync } from 'fs'
import { PassThrough, Readable } from 'stream'
import { dirname, join } from 'path'
import { FileChanges } from '../runtime/runtime'
import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { WorkItem } from '../planner/work-item'
import { ContainerWorkService } from '../planner/work-service'
import { KubernetesPersistence, LIVE_FILES_DIR } from './volumes'
import { KubernetesInstance } from './kubernetes-instance'
import { getPodForPersistence } from './ensure-persistent-data'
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

// Runs `command` in the upload pod `pod`: what failed (null when it went well), and what it printed
async function execCapturing(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  pod: string,
  command: string[]
): Promise<{ failure: string | null; output: string }> {
  let failure: string | null = null
  let output = ''
  const out = new PassThrough()
  out.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')))
  const res = await instance.exec.exec(
    env.namespace,
    pod,
    'volume',
    inTransferPod(command),
    out,
    process.stderr,
    null,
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

/**
 * Syncs the changed files of a sandbox into the folder `dir` of the claim of `service`: only
 * what changed is uploaded and applied, nothing else of the service is touched. The batch
 * folder of the changes (`dirname` of `changes.dir`) gets its `deleted` list here, NUL-separated.
 * Returns the paths the pod skipped (see SYNC_CHANGES).
 */
export async function syncChangedFiles(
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
  const batch = dirname(changes.dir)
  writeFileSync(join(batch, 'deleted'), changes.deleted.join('\0'))
  const skipped: string[] = []
  await getPodForPersistence(instance, env, service, persistence, 'write', undefined, async (pod) => {
    const cleared = await execCapturing(instance, env, pod, ['sh', '-c', 'rm -rf "$1" && mkdir -p "$1"', 'sh', staging])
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
