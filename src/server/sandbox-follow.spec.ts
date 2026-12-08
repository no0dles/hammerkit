import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SandboxFollow } from './sandbox-follow'

describe('SandboxFollow', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('follows a burst of changes once, when the sandbox has been quiet for the delay', () => {
    const followed: string[] = []
    const follow = new SandboxFollow({ delay: 1000, follow: (id) => void followed.push(id) })
    follow.changed('sbx_1')
    vi.advanceTimersByTime(300)
    follow.changed('sbx_1')
    vi.advanceTimersByTime(300)
    follow.changed('sbx_1')
    vi.advanceTimersByTime(999)
    expect(followed).toEqual([])
    vi.advanceTimersByTime(1)
    expect(followed).toEqual(['sbx_1'])
  })

  it('does not wait past its maximum wait while the changes keep coming', () => {
    const followed: string[] = []
    const follow = new SandboxFollow({ delay: 1000, maxWait: 3000, follow: (id) => void followed.push(id) })
    for (let at = 0; at <= 2500; at += 500) {
      vi.advanceTimersByTime(at === 0 ? 0 : 500)
      follow.changed('sbx_1')
    }
    expect(followed).toEqual([])
    vi.advanceTimersByTime(500)
    expect(followed).toEqual(['sbx_1'])
  })

  it('follows each sandbox on its own, and a change after a follow follows again', () => {
    const followed: string[] = []
    const follow = new SandboxFollow({ delay: 1000, follow: (id) => void followed.push(id) })
    follow.changed('sbx_1')
    follow.changed('sbx_2')
    vi.advanceTimersByTime(1000)
    expect(followed.sort()).toEqual(['sbx_1', 'sbx_2'])
    follow.changed('sbx_1')
    vi.advanceTimersByTime(1000)
    expect(followed).toEqual(['sbx_1', 'sbx_2', 'sbx_1'])
  })

  it('says a follow that failed to the log, and goes on', async () => {
    const lines: string[] = []
    const follow = new SandboxFollow({
      delay: 1000,
      follow: async (id) => {
        throw new Error(`${id} is gone`)
      },
      log: (line) => lines.push(line),
    })
    follow.changed('sbx_1')
    vi.advanceTimersByTime(1000)
    await vi.waitFor(() => expect(lines).toEqual(['follow sbx_1: sbx_1 is gone']))
  })

  it('follows nothing once closed', () => {
    const followed: string[] = []
    const follow = new SandboxFollow({ delay: 1000, follow: (id) => void followed.push(id) })
    follow.changed('sbx_1')
    follow.close()
    vi.advanceTimersByTime(5000)
    follow.changed('sbx_1')
    vi.advanceTimersByTime(5000)
    expect(followed).toEqual([])
  })
})
