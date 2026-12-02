import { decideBefore, decideDue } from './remote-work-commands'

describe('decideBefore', () => {
  it('says until when a decision is due', () => {
    expect(decideBefore('2026-10-24T10:41:00.000Z')).toBe('before 2026-10-24T10:41:00.000Z')
  })

  it('says there is no time limit when the server sets none', () => {
    expect(decideBefore(undefined)).toBe('with no time limit')
  })
})

describe('decideDue', () => {
  it('says the decision is due before a time', () => {
    expect(decideDue('2026-10-24T10:41:00.000Z')).toBe('decide before 2026-10-24T10:41:00.000Z')
  })

  it('says there is no time limit to decide', () => {
    expect(decideDue(undefined)).toBe('no time limit to decide')
  })
})
