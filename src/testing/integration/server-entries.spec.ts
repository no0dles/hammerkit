import { withServer, submit, untilDone } from '../server-entries-harness'

// alice runs a task that reads an entry her list allows, and is refused one it does not, with the
// local runtime of this host: the secrets are read by the server's own provider command
describe('server entries of secrets (integration)', () => {
  it('runs a task that reads an entry its caller may read, and refuses one outside their list', async () => {
    await withServer(
      'server-entries-host',
      `[${JSON.stringify(process.execPath)}, -e, "process.stdout.write(process.argv[1])", "{{ref}}"]`,
      ['runtimes: [local]'],
      [],
      null,
      async (server, as, hash) => {
        const alice = as('alice')
        const allowed = await submit(server, alice, hash, ['deploy'])
        expect(allowed.status).toBe(202)
        const { id }: { id: string } = (await allowed.json()) as any
        expect(await untilDone(server, alice, id)).toBe('succeeded')

        const outside = await submit(server, alice, hash, ['other'])
        expect(outside.status).toBe(403)
        expect((await outside.json()) as any).toEqual({
          error: 'you may not read echo:pay-other as payments, your entries of it are echo:pay-live',
        })
      }
    )
  })
})
