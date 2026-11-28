import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { HostExecutor } from './executor'

const changes: FileChanges = { dir: '/staged/run_1/1/files', written: ['a.ts'], deleted: ['b.ts'], restart: true }

// an executor whose process of `run_1` is a child that takes input (or has no stdin)
function executorWith(staging: string | undefined, stdin: { write: (line: string) => boolean } | null | undefined) {
  const executor = new HostExecutor({ sandboxes: staging ? { staging } : undefined } as never)
  if (stdin !== undefined) {
    const children = (executor as unknown as { children: Map<string, unknown> }).children
    children.set('run_1', { stdin })
  }
  return executor
}

describe('HostExecutor.syncChildFiles', () => {
  it('writes the changes of the sandbox to the process of the run as one sync line, with the run staging folder', () => {
    const write = vi.fn(() => true)
    const executor = executorWith('/staging', { write })
    expect(executor.syncChildFiles('run_1', changes)).toBe(true)
    expect(write).toHaveBeenCalledWith(`sync ${JSON.stringify({ staging: join('/staging', 'run_1'), changes })}\n`)
  })

  it('is false, and writes nothing, for a run with no process here', () => {
    const executor = executorWith('/staging', undefined)
    expect(executor.syncChildFiles('run_1', changes)).toBe(false)
  })

  it('is false for a process that takes no input', () => {
    const executor = executorWith('/staging', null)
    expect(executor.syncChildFiles('run_1', changes)).toBe(false)
  })

  it('is false when the executor has no staging folder to say where the batch is', () => {
    const write = vi.fn(() => true)
    const executor = executorWith(undefined, { write })
    expect(executor.syncChildFiles('run_1', changes)).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })
})
