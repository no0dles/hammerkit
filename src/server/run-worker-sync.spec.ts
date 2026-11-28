import { describe, expect, it } from 'vitest'
import type { FileChanges } from '../runtime/runtime'
import { getRunNetwork, syncServices } from './run-worker'

const changes: FileChanges = { dir: '/staged/1/files', written: ['a.ts'], deleted: [], restart: false }

describe('syncServices', () => {
  // a planned tree with a service per name, each runtime says what it was handed
  function tree(names: string[], handed: { name: string; restart: boolean }[]) {
    const services = Object.fromEntries(
      names.map((name) => [
        name,
        {
          name,
          runtime: {
            syncFiles: async (received: FileChanges) => {
              handed.push({ name, restart: received.restart })
            },
          },
        },
      ])
    )
    return { tasks: {}, services } as any
  }

  it('hands the changed files to the services that are up, and restarts only those the run names', async () => {
    const handed: { name: string; restart: boolean }[] = []
    await syncServices(tree(['web', 'api', 'db'], handed), { services: ['web', 'api'], restart: ['api'] }, changes)
    // the db is not up in this run: it is not handed anything
    expect(handed).toEqual([
      { name: 'web', restart: false },
      { name: 'api', restart: true },
    ])
  })

  it('tells no service to restart when the run lists no restart', async () => {
    const handed: { name: string; restart: boolean }[] = []
    await syncServices(tree(['web'], handed), { services: ['web'] }, changes)
    expect(handed).toEqual([{ name: 'web', restart: false }])
  })
})

describe('getRunNetwork of a run from a sandbox', () => {
  // the ceiling of the services is the lower of sandboxes.network and runs.network, in the worker
  it('takes the lower of the two, whichever is lower', () => {
    expect(getRunNetwork({ network: 'open', sandboxNetwork: 'none' } as any)).toEqual(
      getRunNetwork({ sandboxNetwork: 'none' } as any)
    )
    expect(getRunNetwork({ network: 'none', sandboxNetwork: 'open' } as any)).toEqual(
      getRunNetwork({ network: 'none' } as any)
    )
  })
})
