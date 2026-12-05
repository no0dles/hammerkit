import { getTaskJobPodSpec } from './work-runtime-kubernetes'

describe('the pod of the Job of a task', () => {
  const containers = { containers: [{ name: 'cmd-1', image: 'alpine' }] }
  const placement = { nodeSelector: { 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' }, tolerations: [] }
  const base = { containers, volumes: [], hostAliases: [] }

  it('takes the priority class of its run, with the nodes of its pool', () => {
    const pod = getTaskJobPodSpec({ ...base, placement: { ...placement, priorityClassName: 'hk-high' } })
    expect(pod).toEqual({
      containers: [{ name: 'cmd-1', image: 'alpine' }],
      volumes: [],
      hostAliases: [],
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      nodeSelector: placement.nodeSelector,
      tolerations: [],
      priorityClassName: 'hk-high',
    })
  })

  it('takes no priority class when its run has none, or when it runs without a server', () => {
    expect(getTaskJobPodSpec({ ...base, placement })).not.toHaveProperty('priorityClassName')
    expect(getTaskJobPodSpec({ ...base, placement: null })).not.toHaveProperty('priorityClassName')
  })
})
