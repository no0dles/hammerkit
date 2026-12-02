import { serverConfigSchema } from './server-config'

const IDP = 'https://idp.corp'

const parse = (approvals?: Record<string, unknown>) =>
  serverConfigSchema.safeParse({
    issuers: [{ issuer: IDP, audience: 'hammerkit' }],
    ...(approvals ? { approvals } : {}),
  })

describe('approvals.timeout', () => {
  it('is not set by default: approvals wait until somebody decides', () => {
    const parsed = parse()
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.approvals.timeout).toBeUndefined()
  })

  it('keeps the timeout a server sets', () => {
    const parsed = parse({ timeout: '30d' })
    expect(parsed.success && parsed.data.approvals.timeout).toBe('30d')
  })

  it('still refuses a timeout that is not a duration', () => {
    expect(parse({ timeout: 'soon' }).success).toBe(false)
  })
})
