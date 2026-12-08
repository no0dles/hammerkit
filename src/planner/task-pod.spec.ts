import { getTaskPodSpec } from './work-runtime-kubernetes'
import { PodPlacement } from '../kubernetes/job-placement'
import { getJobSecretSpec, splitJobSecrets } from '../kubernetes/job-secrets'
import { environmentMock } from '../executer/environment-mock'
import { WorkKubernetesEnvironment, WorkKubernetesServer } from './work-environment'
import { WorkItem } from './work-item'
import { ContainerWorkTask } from './work-task'
import { WorkSecret } from './work-secret'
import { tmpdir } from 'os'

// a task that reads a secret of the account `dev`, which has a credential of its ServiceAccount on the cluster
const server: WorkKubernetesServer = {
  run: 'run_1',
  namespace: 'hammerkit',
  pools: [],
  providers: { gsm: { image: 'gcloud:slim' } },
  accounts: { dev: { serviceAccount: 'dev' } },
}
const kubernetes: WorkKubernetesEnvironment = {
  type: 'kubernetes',
  namespace: 'demo',
  context: 'ctx',
  httpRoutes: [],
  networkPolicyEnforced: true,
  server,
} as WorkKubernetesEnvironment

const task = {
  name: 'deploy',
  id: () => 'deploy-id',
  data: { shell: 'sh', image: 'node:22', capAdd: [], cwd: '/work' },
} as unknown as WorkItem<ContainerWorkTask>

const secret: WorkSecret = {
  source: {
    type: 'provider',
    provider: 'gsm',
    ref: 'api-key',
    account: 'dev',
    binding: {
      definition: {
        name: 'gsm',
        type: 'command',
        command: ['gcloud', 'secrets', 'versions', 'access', 'latest', '--secret={{ref}}'],
        env: {},
        timeoutMs: 1000,
        declaredIn: 'the server config',
      },
      account: { name: 'dev', env: {} },
    },
  },
  target: { type: 'env', name: 'API_KEY' },
  cache: false,
  digest: () => '',
}

describe('the pod of a task that reads a secret of an account', () => {
  const pod = (placement: PodPlacement | null) => {
    const { inJob } = splitJobSecrets([secret], server)
    const credentials = { dev: [{ key: 'dev.token', path: 'token' }] }
    const secretSpec = getJobSecretSpec(task, inJob, server, credentials, environmentMock(tmpdir()))
    return getTaskPodSpec({
      task,
      cmd: { cmd: 'deploy.sh', cwd: '/work' } as any,
      container: 'cmd-1',
      envs: {},
      secrets: { env: [], mounts: [] },
      network: { env: [], initContainers: [] },
      secretSpec,
      mounts: [],
      kubernetes,
      volumes: [...secretSpec.volumes],
      hostAliases: [],
      placement,
    })
  }

  it('has no token of the namespace on a server, and its command does not mount the volume of the account', () => {
    const spec = pod({ nodeSelector: {}, tolerations: [] })
    expect(spec.automountServiceAccountToken).toBe(false)
    expect(spec.volumes?.map((volume) => volume.name)).toContain('hammerkit-account-0')
    const reader = spec.initContainers?.find((container) => container.name === 'secret-0')
    expect(reader?.volumeMounts).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'hammerkit-account-0', readOnly: true })])
    )
    for (const container of spec.containers ?? []) {
      expect(container.volumeMounts?.map((mount) => mount.name)).not.toContain('hammerkit-account-0')
    }
  })

  it('leaves the token to a pod that runs off a server', () => {
    expect(pod(null).automountServiceAccountToken).toBeUndefined()
  })

  it('takes the priority class of its run, with the nodes of its pool', () => {
    const placement = { nodeSelector: { 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' }, tolerations: [] }
    expect(pod({ ...placement, priorityClassName: 'hk-high' })).toEqual({
      initContainers: expect.any(Array),
      containers: expect.any(Array),
      volumes: expect.any(Array),
      hostAliases: [],
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      nodeSelector: placement.nodeSelector,
      tolerations: [],
      priorityClassName: 'hk-high',
    })
  })

  it('takes no priority class when its run has none, or when it runs without a server', () => {
    const placement = { nodeSelector: {}, tolerations: [] }
    expect(pod(placement)).not.toHaveProperty('priorityClassName')
    expect(pod(null)).not.toHaveProperty('priorityClassName')
  })
})
