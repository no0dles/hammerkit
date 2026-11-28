import { readdirSync } from 'fs'
import { Readable } from 'stream'
import { FileChanges } from '../runtime/runtime'
import { WorkKubernetesEnvironment } from '../planner/work-environment'
import { WorkItem } from '../planner/work-item'
import { ContainerWorkService } from '../planner/work-service'
import { KubernetesPersistence, LIVE_FILES_DIR } from './volumes'
import { KubernetesInstance } from './kubernetes-instance'
import { execInPod, getPodForPersistence } from './ensure-persistent-data'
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
 * Applies the changes staged at `$1` to the folder `$2`: first the paths listed in `$3` (one
 * per line) are removed, unless a pod mounts them (the paths after `$3`); then each staged
 * file is written in place, and only where its content differs, so a file a pod mounts keeps
 * its inode. The staging folder goes at the end.
 */
export const SYNC_CHANGES = `src="$1"
dst="$2"
gone="$3"
shift 3
mkdir -p "$src" || exit 1
mkdir -p "$dst" || exit 1
printf '%s\\n' "$gone" | while IFS= read -r p; do
  if [ -z "$p" ]; then continue; fi
  keep=
  for m in "$@"; do
    if [ "$p" = "$m" ]; then keep=1; fi
  done
  if [ -z "$keep" ]; then rm -rf "$dst/$p" || exit 1; fi
done || exit 1
cd "$src" || exit 1
find . -type f | while IFS= read -r f; do
  t="$dst/$f"
  mkdir -p "$(dirname "$t")" || exit 1
  if [ -L "$t" ] || [ -d "$t" ]; then rm -rf "$t" || exit 1; fi
  if [ -e "$t" ]; then
    if cmp -s "$f" "$t"; then continue; fi
    cat "$f" > "$t" || exit 1
  else
    cp -p "$f" "$t" || exit 1
  fi
done || exit 1
rm -rf "$src" || exit 1
exit 0`

// The paths of the folder `dir` that the pods of the service mount, relative to it
function mountedUnder(persistence: Pick<KubernetesPersistence, 'mounts'>, dir: string): string[] {
  return persistence.mounts.flatMap(({ mount }) =>
    mount.subPath?.startsWith(`${dir}/`) ? [mount.subPath.slice(dir.length + 1)] : []
  )
}

// Uploads the files staged in `dir` into `target` of the upload pod `pod`
async function uploadStaged(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  pod: string,
  dir: string,
  target: string
): Promise<void> {
  const entries = readdirSync(dir)
  // a batch of deletions only has nothing to upload
  if (entries.length === 0) {
    return
  }
  const data: Readable = Readable.from(packArchive({ cwd: dir }, entries))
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

/**
 * Syncs the changed files of a sandbox into the folder `dir` of the claim of `service`: only
 * what changed is uploaded and applied, nothing else of the service is touched.
 */
export async function syncChangedFiles(
  instance: KubernetesInstance,
  env: WorkKubernetesEnvironment,
  service: WorkItem<ContainerWorkService>,
  persistence: KubernetesPersistence,
  dir: string,
  changes: FileChanges
): Promise<void> {
  const root = `/dev/hammerkit/${service.id()}`
  const staging = `${root}/${CHANGES_STAGING_DIR}`
  const mounted = mountedUnder(persistence, dir)
  await getPodForPersistence(instance, env, service, persistence, 'write', undefined, async (pod) => {
    const cleared = await execInPod(instance, env, pod, ['sh', '-c', 'rm -rf "$1" && mkdir -p "$1"', 'sh', staging])
    if (cleared) {
      throw new Error(`unable to stage the changes of ${service.name} in ${pod}: ${cleared}`)
    }
    await uploadStaged(instance, env, pod, changes.dir, staging)
    const failure = await execInPod(instance, env, pod, [
      'sh',
      '-c',
      SYNC_CHANGES,
      'sh',
      staging,
      `${root}/${dir}`,
      changes.deleted.join('\n'),
      ...mounted,
    ])
    if (failure) {
      throw new Error(`unable to sync the changed files of ${service.name} into ${dir}: ${failure}`)
    }
  })
}

// Starts the pods of a service again: its Deployment makes new ones from its template, which
// mount the folder the files were synced into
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
