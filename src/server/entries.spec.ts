import { describe, expect, it } from 'vitest'
import { entryRefusal, isEntryPatternRefused, isRefRefused, patternAllows, splitEntry } from './entries'

describe('entries', () => {
  it('splits an entry at its first colon into the provider and the ref', () => {
    expect(splitEntry('op:op://payments/stripe')).toEqual({ provider: 'op', ref: 'op://payments/stripe' })
    expect(splitEntry('gsm:payments-live')).toEqual({ provider: 'gsm', ref: 'payments-live' })
  })

  it('matches an entry with a pattern of its provider, a ref being matched as a ref is', () => {
    expect(patternAllows('op:op://payments/stripe-*', 'op:op://payments/stripe-live')).toBe(true)
    // `*` stays within one level of the ref
    expect(patternAllows('op:op://payments/stripe-*', 'op:op://payments/stripe-live/x')).toBe(false)
    // a last `**` takes every level below
    expect(patternAllows('op:op://payments/**', 'op:op://payments/a/b')).toBe(true)
    expect(patternAllows('op:op://payments/**', 'op:op://payments')).toBe(false)
    // case-sensitive, and only the provider of the pattern
    expect(patternAllows('op:op://payments/stripe-*', 'op:op://payments/Stripe-live')).toBe(false)
    expect(patternAllows('gsm:payments-*', 'op:payments-live')).toBe(false)
    expect(patternAllows('gsm:payments-*', 'gsm:payments-live')).toBe(true)
  })

  it('refuses a ref with an empty, . or .. level, or one that starts with -', () => {
    expect(isRefRefused('payments/stripe')).toBe(false)
    // the // of a URI scheme is no empty level
    expect(isRefRefused('op://payments/stripe')).toBe(false)
    expect(isRefRefused('/etc/passwd')).toBe(true)
    expect(isRefRefused('payments//stripe')).toBe(true)
    expect(isRefRefused('payments/')).toBe(true)
    expect(isRefRefused('payments/../stripe')).toBe(true)
    expect(isRefRefused('op://payments/./stripe')).toBe(true)
    expect(isRefRefused('-x')).toBe(true)
  })

  it('refuses a pattern whose ref could never be read as an entry', () => {
    expect(isEntryPatternRefused('op:op://payments/stripe-*')).toBe(false)
    expect(isEntryPatternRefused('gsm:payments/../x')).toBe(true)
    expect(isEntryPatternRefused('gsm:-x')).toBe(true)
  })

  it('allows every entry when neither the account nor the caller has a list', () => {
    expect(entryRefusal({ account: null, caller: null }, 'ci', 'env:../x')).toBeUndefined()
  })

  it("refuses an entry outside the account's own list, and outside the caller's", () => {
    const account = ['gsm:payments-*']
    expect(entryRefusal({ account, caller: null }, 'payments', 'gsm:payments-x')).toBeUndefined()
    expect(entryRefusal({ account, caller: null }, 'payments', 'gsm:other')).toBe(
      'the account payments does not allow gsm:other, its entries are gsm:payments-*'
    )
    expect(entryRefusal({ account: null, caller: account }, 'payments', 'gsm:other')).toBe(
      'you may not read gsm:other as payments, your entries of it are gsm:payments-*'
    )
  })

  it('refuses a ref that leaves the entries of a limited account, even when a pattern matches it', () => {
    const refusal = entryRefusal({ account: ['gsm:**'], caller: null }, 'payments', 'gsm:a/../b')
    expect(refusal).toBe('gsm:a/../b is refused for payments: its ref has an empty, . or .. level or starts with -')
  })
})
