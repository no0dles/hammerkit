import { decideBefore } from './remote-work-commands'

describe('decideBefore', () => {
  it('says until when a decision is due', () => {
    expect(decideBefore('2026-10-24T10:41:00.000Z')).toBe('before 2026-10-24T10:41:00.000Z')
  })

  it('says there is no time limit when the server sets none', () => {
    expect(decideBefore(undefined)).toBe('with no time limit')
  })
})
