import { beforeEach, describe, expect, it, vi } from 'vitest'
import { kubernetesServiceRuntime } from './work-runtime-kubernetes'
import { restartPods, syncChangedFiles } from '../kubernetes/sync-changes'
import { getKubernetesPersistence, getStateFilesDir, LIVE_FILES_DIR } from '../kubernetes/volumes'
import type { FileChanges } from '../runtime/runtime'

vi.mock('../kubernetes/sync-changes', async (original) => ({
  ...(await original<typeof import('../kubernetes/sync-changes')>()),
  syncChangedFiles: vi.fn(async () => [] as string[]),
  restartPods: vi.fn(async () => undefined),
}))

vi.mock('../kubernetes/volumes', async (original) => ({
  ...(await original<typeof import('../kubernetes/volumes')>()),
  getKubernetesPersistence: vi.fn(async () => ({ mounts: [] })),
}))

vi.mock('../kubernetes/kubernetes-instance', async (original) => ({
  ...(await original<typeof import('../kubernetes/kubernetes-instance')>()),
  // the cluster is not reached: the runtime only hands the instance on
  createKubernetesInstances: () => ({ instance: true }),
}))

const changes: FileChanges = { archive: Buffer.alloc(0), written: ['a.ts'], deleted: [], restart: false }
const serviceRun = { type: 'kubernetes', namespace: 'hk-run', server: { run: 'run_1', serviceRun: true } } as any

// a service of the build file, watching its files or not, in a state that completed
function serviceOf(continuous: boolean) {
  return {
    id: () => 'svc',
    name: 'web',
    data: { type: 'container-service', continuous },
    state: { current: { stateKey: 'state-1' } },
    status: { write: vi.fn() },
  } as any
}

describe('the sync of the changed files into a service run', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('syncs a service that watches its files into its live folder, and restarts it when named', async () => {
    const service = serviceOf(true)
    await kubernetesServiceRuntime(service, serviceRun).syncFiles!({ ...changes, restart: true })
    expect(getKubernetesPersistence).toHaveBeenCalled()
    expect(syncChangedFiles).toHaveBeenCalledWith(
      expect.anything(),
      serviceRun,
      service,
      { mounts: [] },
      LIVE_FILES_DIR,
      { ...changes, restart: true }
    )
    expect(restartPods).toHaveBeenCalledWith(expect.anything(), serviceRun, service)
  })

  it('syncs a service that watches its files without a restart when it is not named', async () => {
    const service = serviceOf(true)
    await kubernetesServiceRuntime(service, serviceRun).syncFiles!(changes)
    expect(syncChangedFiles).toHaveBeenCalledWith(
      expect.anything(),
      serviceRun,
      service,
      expect.anything(),
      LIVE_FILES_DIR,
      changes
    )
    expect(restartPods).not.toHaveBeenCalled()
  })

  it('syncs a service that keeps its files into the folder of its state only when it restarts', async () => {
    const service = serviceOf(false)
    await kubernetesServiceRuntime(service, serviceRun).syncFiles!(changes)
    expect(syncChangedFiles).not.toHaveBeenCalled()
    expect(restartPods).not.toHaveBeenCalled()

    await kubernetesServiceRuntime(service, serviceRun).syncFiles!({ ...changes, restart: true })
    expect(syncChangedFiles).toHaveBeenCalledWith(
      expect.anything(),
      serviceRun,
      service,
      expect.anything(),
      getStateFilesDir('state-1'),
      { ...changes, restart: true }
    )
    expect(restartPods).toHaveBeenCalledTimes(1)
  })

  it('takes nothing outside a service run', async () => {
    const service = serviceOf(true)
    const notARun = { type: 'kubernetes', namespace: 'hk-run', server: { run: 'run_1' } } as any
    await kubernetesServiceRuntime(service, notARun).syncFiles!({ ...changes, restart: true })
    expect(syncChangedFiles).not.toHaveBeenCalled()
    expect(restartPods).not.toHaveBeenCalled()
  })

  it('writes what the sync skipped to the status of the service, as info lines', async () => {
    vi.mocked(syncChangedFiles).mockResolvedValueOnce(['skipped src/link/a.ts: a link or a file is in its way'])
    const service = serviceOf(true)
    await kubernetesServiceRuntime(service, serviceRun).syncFiles!(changes)
    expect(service.status.write).toHaveBeenCalledWith('info', 'skipped src/link/a.ts: a link or a file is in its way')
  })
})
