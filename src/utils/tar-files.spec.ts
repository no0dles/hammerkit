import { Parser, ReadEntry } from 'tar'
import { describe, expect, it } from 'vitest'
import { tarFiles } from './tar-files'

// the entries of an archive in memory, with the content of each file
async function readEntries(archive: Buffer): Promise<{ path: string; mode: number; content: string; type: string }[]> {
  const entries: { path: string; mode: number; content: string; type: string }[] = []
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry: ReadEntry) => {
        const chunks: Buffer[] = []
        entry.on('data', (chunk: Buffer) => chunks.push(chunk))
        entry.on('end', () => {
          entries.push({
            path: entry.path,
            mode: entry.mode ?? 0,
            content: Buffer.concat(chunks).toString('utf8'),
            type: entry.type ?? '',
          })
        })
      },
    })
    parser.on('end', () => resolve())
    parser.on('error', reject)
    parser.end(archive)
  })
  return entries
}

describe('tarFiles', () => {
  it('packs each file with its path, mode and content, and reads back the same', async () => {
    const archive = tarFiles([
      { path: 'src/a.ts', mode: 0o644, content: Buffer.from('export const a = 1\n') },
      { path: 'run.sh', mode: 0o755, content: Buffer.from('echo hi\n') },
    ])
    expect(await readEntries(archive)).toEqual([
      { path: 'src/a.ts', mode: 0o644, content: 'export const a = 1\n', type: 'File' },
      { path: 'run.sh', mode: 0o755, content: 'echo hi\n', type: 'File' },
    ])
  })

  it('packs a path longer than the 100 bytes of a header name, as a long name', async () => {
    const path = `${'deep/'.repeat(30)}file-with-a-long-name.ts`
    expect(Buffer.byteLength(path)).toBeGreaterThan(100)
    const archive = tarFiles([{ path, mode: 0o644, content: Buffer.from('long') }])
    expect(await readEntries(archive)).toEqual([{ path, mode: 0o644, content: 'long', type: 'File' }])
  })

  it('packs an empty file and a multi-block file', async () => {
    const big = 'x'.repeat(1300)
    const archive = tarFiles([
      { path: 'empty.txt', mode: 0o644, content: Buffer.alloc(0) },
      { path: 'big.txt', mode: 0o644, content: Buffer.from(big) },
    ])
    expect(await readEntries(archive)).toEqual([
      { path: 'empty.txt', mode: 0o644, content: '', type: 'File' },
      { path: 'big.txt', mode: 0o644, content: big, type: 'File' },
    ])
  })

  it('is a whole number of 512 byte blocks, and an empty archive when there are no files', () => {
    expect(tarFiles([]).length).toBe(1024)
    expect(tarFiles([{ path: 'a', mode: 0o644, content: Buffer.from('a') }]).length % 512).toBe(0)
  })
})
