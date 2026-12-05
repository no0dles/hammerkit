import { serverConfigSchema } from './server-config'

// a config that names two providers, and an account of each of them with a list
const base = {
  issuers: [{ issuer: 'https://idp.corp', audience: 'hammerkit' }],
  secretProviders: {
    gsm: { command: ['gcloud', 'secrets', '{{ref}}'] },
    op: { command: ['op', 'read', '{{ref}}'] },
  },
  accounts: {
    payments: { providers: { gsm: { env: {} }, op: { env: {} } }, secrets: ['gsm:payments-*', 'op:op://payments/**'] },
    ci: { providers: { gsm: { env: {} } } },
  },
}

const subject = { iss: 'https://idp.corp', sub: 'alice' }

const parse = (over: object) => serverConfigSchema.safeParse({ ...base, ...over })

describe('the secrets of accounts and of entitlements', () => {
  it('reads an account with a list of its entries, and an entitlement with the object form and a list', () => {
    const result = parse({
      entitlements: [{ subject, accounts: { payments: { level: 'use', secrets: ['gsm:payments-live'] } }, repos: [] }],
    })
    expect(result.success).toBe(true)
    expect(result.success && result.data.accounts.payments.secrets).toEqual(['gsm:payments-*', 'op:op://payments/**'])
  })

  it('keeps the short form of an entitlement, which names no list', () => {
    const result = parse({ entitlements: [{ subject, accounts: { ci: 'use' }, repos: [] }] })
    expect(result.success).toBe(true)
    expect(result.success && result.data.entitlements[0].accounts).toEqual({ ci: 'use' })
  })

  it('refuses a pattern of an account whose provider the account has no credentials for', () => {
    const result = parse({
      accounts: { ...base.accounts, ci: { providers: { gsm: { env: {} } }, secrets: ['op:ci/*'] } },
    })
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues[0]).toMatchObject({
      path: ['accounts', 'ci', 'secrets', 0],
      message: 'the entry op:ci/* names the provider op, which the account ci has no credentials for',
    })
  })

  it('refuses a pattern of an entitlement whose provider the account has no credentials for', () => {
    const result = parse({
      entitlements: [{ subject, accounts: { ci: { level: 'use', secrets: ['op:ci/*'] } }, repos: [] }],
    })
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues[0]).toMatchObject({
      path: ['entitlements', 0, 'accounts', 'ci', 'secrets', 0],
    })
  })

  it('refuses a pattern that names no provider and ref, or a ref that is never read as an entry', () => {
    expect(
      parse({ accounts: { ...base.accounts, ci: { providers: { gsm: { env: {} } }, secrets: ['gsm'] } } }).success
    ).toBe(false)
    expect(
      parse({ accounts: { ...base.accounts, ci: { providers: { gsm: { env: {} } }, secrets: ['gsm:a/../b'] } } })
        .success
    ).toBe(false)
    expect(
      parse({ accounts: { ...base.accounts, ci: { providers: { gsm: { env: {} } }, secrets: ['gsm:-x'] } } }).success
    ).toBe(false)
  })

  it('refuses an empty list, which would name no entry at all', () => {
    expect(
      parse({ accounts: { ...base.accounts, ci: { providers: { gsm: { env: {} } }, secrets: [] } } }).success
    ).toBe(false)
    expect(
      parse({ entitlements: [{ subject, accounts: { ci: { level: 'use', secrets: [] } }, repos: [] }] }).success
    ).toBe(false)
  })
})

describe('the entitlements that name an account with a list', () => {
  const many = (count: number): object[] =>
    Array.from({ length: count }, (_, index) => ({
      subject: { iss: 'https://idp.corp', sub: `person${index}` },
      accounts: { payments: { level: 'use', secrets: ['gsm:payments-*'] } },
      repos: [],
    }))

  it('keeps 16 of them, and refuses a 17th, which could not be counted with its combinations', () => {
    expect(parse({ entitlements: many(16) }).success).toBe(true)
    const result = parse({ entitlements: many(17) })
    expect(result.success).toBe(false)
    expect(!result.success && result.error.issues[0].message).toBe(
      '17 entitlements name the account payments, which has a secrets list: at most 16 can, merge some of them'
    )
  })

  it('counts every entitlement that names an account whose list applies, with or without a list of its own', () => {
    const plainUse = (index: number) => ({
      subject: { iss: 'https://idp.corp', sub: `plain${index}` },
      accounts: { payments: 'use' },
      repos: [],
    })
    // the account has a list: even the entitlements that name none count
    const result = parse({ entitlements: [...many(10), ...Array.from({ length: 7 }, (_, i) => plainUse(i))] })
    expect(result.success).toBe(false)
    // an account without any list keeps every entitlement it always allowed
    const open = parse({
      accounts: { ...base.accounts, payments: { providers: { gsm: { env: {} } } } },
      entitlements: Array.from({ length: 20 }, (_, i) => plainUse(i)),
    })
    expect(open.success).toBe(true)
  })
})
