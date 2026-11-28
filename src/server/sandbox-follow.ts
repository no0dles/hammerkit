import { getErrorMessage } from '../log'

// How long a sandbox must stay unchanged before its service runs follow it, and how long
// they may wait while its files keep changing.
const DELAY_MS = 1000
const MAX_WAIT_MS = 5000

/**
 * Batches the changes of each sandbox: a burst of edits (or of runs that wrote) makes one
 * call of `follow` once the sandbox was quiet for `delay`, and at the latest `maxWait` after its
 * first change, so a sandbox that never stops changing is still followed. Each sandbox has
 * its own batch.
 */
export class SandboxFollow {
  private readonly delay: number
  private readonly maxWait: number
  // per sandbox, the timer of its batch and when the batch began
  private readonly batches = new Map<string, { timer: NodeJS.Timeout; since: number }>()
  private closed = false

  constructor(
    private readonly options: {
      delay?: number
      maxWait?: number
      follow: (sandbox: string) => unknown
      log?: (line: string) => void
    }
  ) {
    this.delay = options.delay ?? DELAY_MS
    this.maxWait = options.maxWait ?? MAX_WAIT_MS
  }

  changed(sandbox: string): void {
    if (this.closed) {
      return
    }
    const now = Date.now()
    const batch = this.batches.get(sandbox)
    const since = batch?.since ?? now
    clearTimeout(batch?.timer)
    const wait = Math.min(this.delay, since + this.maxWait - now)
    const timer = setTimeout(() => this.run(sandbox), wait)
    this.batches.set(sandbox, { timer, since })
  }

  close(): void {
    this.closed = true
    for (const { timer } of this.batches.values()) {
      clearTimeout(timer)
    }
    this.batches.clear()
  }

  private async run(sandbox: string): Promise<void> {
    this.batches.delete(sandbox)
    try {
      await this.options.follow(sandbox)
    } catch (e) {
      this.options.log?.(`follow ${sandbox}: ${getErrorMessage(e)}`)
    }
  }
}
