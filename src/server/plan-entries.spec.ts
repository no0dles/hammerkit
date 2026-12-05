import { tmpdir } from 'os'
import { environmentMock } from '../executer/environment-mock'
import { Environment } from '../executer/environment'
import { Bundle } from '../remote/bundle'
import { planBundle } from './plan'
import { getSecretCatalog, serverConfigSchema } from './server-config'

// an account with a list of its entries, and one without
const config = serverConfigSchema.parse({
  issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
  secretProviders: { gsm: { command: ['gcloud', 'secrets', '{{ref}}'] } },
  accounts: {
    ci: { providers: { gsm: { env: {} } }, secrets: ['gsm:ci-*'] },
    prod: { providers: { gsm: { env: {} } } },
  },
})

const hosted: Environment = {
  ...environmentMock(tmpdir()),
  processEnvs: { PATH: '/bin' },
  hosted: { catalog: getSecretCatalog(config) },
}
const policy = { envs: ['PATH'], accountEntries: { ci: ['gsm:ci-*'] } }

const bundle = (secret: string): Bundle => ({
  entry: '.hammerkit.yaml',
  files: {
    '.hammerkit.yaml': `
tasks:
  deploy:
    secrets:
      - { from: "${secret}", account: ci, env: TOKEN }
    cmds: [echo deploy]
`,
  },
})

describe('planBundle refuses a secret outside the entries of its account when it is published', () => {
  it('publishes a secret whose entry the account lists', async () => {
    await expect(planBundle(bundle('gsm:ci-deploy'), hosted, { policy })).resolves.toMatchObject({ tasks: ['deploy'] })
  })

  it('refuses a secret whose entry the list of its account does not name, by the entry and the account', async () => {
    await expect(planBundle(bundle('gsm:prod-token'), hosted, { policy })).rejects.toThrow(
      'deploy: the secret TOKEN: the account ci does not allow gsm:prod-token, its entries are gsm:ci-*'
    )
  })

  it('refuses a ref with an empty level for an account with a list', async () => {
    await expect(planBundle(bundle('gsm:ci/../deploy'), hosted, { policy })).rejects.toThrow(
      'deploy: the secret TOKEN: gsm:ci/../deploy is refused for ci: its ref has an empty, . or .. level or starts with -'
    )
  })

  it('reads any entry of an account that lists none', async () => {
    const prod: Bundle = {
      entry: '.hammerkit.yaml',
      files: {
        '.hammerkit.yaml': `
tasks:
  deploy:
    secrets:
      - { from: "gsm:anything", account: prod, env: TOKEN }
    cmds: [echo deploy]
`,
      },
    }
    await expect(planBundle(prod, hosted, { policy })).resolves.toMatchObject({ tasks: ['deploy'] })
  })
})
