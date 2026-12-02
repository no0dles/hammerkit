import { vi } from 'vitest'
import { MAX_TIMER_MS, setLongTimeout } from './long-timer'

const DAY = 86_400_000

describe('setLongTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('fires a delay a timer can wait for at once', () => {
    const fired = vi.fn()
    setLongTimeout(fired, 1000)
    vi.advanceTimersByTime(999)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('fires a delay longer than a timer can wait at its time, not at once', () => {
    const fired = vi.fn()
    setLongTimeout(fired, MAX_TIMER_MS + 5000)
    vi.advanceTimersByTime(MAX_TIMER_MS)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(4999)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('fires a delay of 30 days at its time', () => {
    const fired = vi.fn()
    setLongTimeout(fired, 30 * DAY)
    vi.advanceTimersByTime(30 * DAY - 1)
    expect(fired).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(fired).toHaveBeenCalledTimes(1)
  })

  it('does not fire a cancelled delay, also while it waits in steps', () => {
    const fired = vi.fn()
    const cancel = setLongTimeout(fired, 30 * DAY)
    vi.advanceTimersByTime(25 * DAY)
    cancel()
    vi.advanceTimersByTime(10 * DAY)
    expect(fired).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})
