// the longest delay of setTimeout: Node fires a longer one after 1 ms
export const MAX_TIMER_MS = 2 ** 31 - 1

// setTimeout for any delay. A delay longer than a timer can wait (about 24.8 days) waits
// in steps of the longest one, then fires at its time. The timers do not keep the process
// alive. Returns what cancels the delay.
export function setLongTimeout(callback: () => void, ms: number): () => void {
  let timer: NodeJS.Timeout | undefined
  const wait = (left: number) => {
    const step = Math.min(left, MAX_TIMER_MS)
    timer = setTimeout(() => {
      timer = undefined
      if (left > step) {
        wait(left - step)
      } else {
        callback()
      }
    }, step)
    timer.unref()
  }
  wait(Math.max(0, ms))
  return () => {
    if (timer) {
      clearTimeout(timer)
      timer = undefined
    }
  }
}
