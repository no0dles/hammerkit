import { describe, expect, it, vi } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { tarFiles } from '../utils/tar-files'
import { HostExecutor, relayWorkerLine } from './executor'

describe('relayWorkerLine of a sync-failed message', () => {
  it('calls the sync failure of the sandboxes with the run id', () => {
    const syncFailed = vi.fn()
    const result = vi.fn()
    relayWorkerLine(JSON.stringify({ kind: 'sync-failed' }), 'run_1', {
      emit: vi.fn(),
      syncFailed,
      result,
    })
    expect(syncFailed).toHaveBeenCalledWith('run_1')
    expect(result).not.toHaveBeenCalled()
  })

  it('ignores a line that is not a message of the worker', () => {
    const syncFailed = vi.fn()
    relayWorkerLine('some output of a task', 'run_1', { emit: vi.fn(), syncFailed, result: vi.fn() })
    expect(syncFailed).not.toHaveBeenCalled()
  })
})

const archive = tarFiles([{ path: 'a.ts', mode: 0o644, content: Buffer.from('A') }])
const changes: FileChanges = { archive, written: ['a.ts'], deleted: ['b.ts'], restart: true }

// an executor whose process of `run_1` is a child that takes input (or has no stdin)
function executorWith(stdin: { write: (line: string) => boolean } | null | undefined) {
  const executor = new HostExecutor({} as never)
  if (stdin !== undefined) {
    const children = (executor as unknown as { children: Map<string, unknown> }).children
    children.set('run_1', { stdin })
  }
  return executor
}

describe('HostExecutor.syncChildFiles', () => {
  it('writes the changes of the sandbox to the process of the run as one sync line, with the archive in it', () => {
    const write = vi.fn(() => true)
    const executor = executorWith({ write })
    expect(executor.syncChildFiles('run_1', changes)).toBe(true)
    expect(write).toHaveBeenCalledWith(`sync ${JSON.stringify({ ...changes, archive: archive.toString('base64') })}\n`)
  })

  it('is false, and writes nothing, for a run with no process here', () => {
    const executor = executorWith(undefined)
    expect(executor.syncChildFiles('run_1', changes)).toBe(false)
  })

  it('is false for a process that takes no input', () => {
    const executor = executorWith(null)
    expect(executor.syncChildFiles('run_1', changes)).toBe(false)
  })
})
