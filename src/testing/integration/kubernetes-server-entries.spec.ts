import { CoreV1Api, KubeConfig } from '@kubernetes/client-node'
import { withServer, submit, untilDone } from '../server-entries-harness'
import { requiresKubernetes } from '../requires-kubernetes'

// The same on a cluster: the Job of the task reads its secrets in an init container, which gets only the
// entries the run was admitted for. CLUSTER_NAME names the context, as the other cluster specs do.
describe('server entries of secrets on a kubernetes cluster (integration)', () => {
  it(
    'runs a Job that reads an entry its caller may read, and refuses one outside their list',
    requiresKubernetes(async () => {
      const kubeConfig = new KubeConfig()
      kubeConfig.loadFromDefault()
      kubeConfig.setCurrentContext(process.env.CLUSTER_NAME as string)
      const core = kubeConfig.makeApiClient(CoreV1Api)
      const namespace = `hammerkit-entries-${Date.now().toString(36)}`
      await core.createNamespace({ body: { metadata: { name: namespace } } })
      try {
        // the Secret of the account's files, which the init container of the account mounts
        await core.createNamespacedSecret({
          namespace,
          body: { metadata: { name: 'payments-files' }, stringData: { 'api-key': 'unused' } },
        })
        await withServer(
          'server-entries-cluster',
          // the provider's image is alpine: the reference is the command's argument, and its value the output
          '["sh", "-c", "printf %s \\"$0\\"", "{{ref}}"]',
          [
            'backend:',
            '  type: kubernetes',
            `  context: ${process.env.CLUSTER_NAME}`,
            `  namespace: ${namespace}`,
            '  providers:',
            '    echo: { image: alpine:3.21 }',
            'runtimes: [docker]',
          ],
          ['    kubernetes: { secret: payments-files }'],
          'alpine:3.21',
          async (server, as, hash) => {
            const alice = as('alice')
            const allowed = await submit(server, alice, hash, ['deploy'])
            expect(allowed.status).toBe(202)
            const { id }: { id: string } = (await allowed.json()) as any
            expect(await untilDone(server, alice, id)).toBe('succeeded')
            const outside = await submit(server, alice, hash, ['other'])
            expect(outside.status).toBe(403)
          }
        )
      } finally {
        await core.deleteNamespace({ name: namespace }).catch(() => undefined)
      }
    })
  )
})
