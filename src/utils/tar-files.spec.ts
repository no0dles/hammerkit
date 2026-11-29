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

// the typeflag of each header block at the start of the archive's entries, in order
function typeflags(archive: Buffer): string[] {
  const flags: string[] = []
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const name = archive
      .subarray(offset, offset + 100)
      .toString('utf8')
      .replace(/\0.*$/, '')
    if (name === '') {
      break
    }
    const size = parseInt(archive.subarray(offset + 124, offset + 135).toString('ascii'), 8)
    flags.push(String.fromCharCode(archive[offset + 156]))
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return flags
}

// the path and mtime (in ms) of each entry of an archive
async function readMtimes(archive: Buffer): Promise<{ path: string; mtime: number }[]> {
  const entries: { path: string; mtime: number }[] = []
  await new Promise<void>((resolve, reject) => {
    const parser = new Parser({
      onReadEntry: (entry: ReadEntry) => {
        entry.resume()
        entries.push({ path: entry.path, mtime: entry.mtime?.getTime() ?? 0 })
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

  it('packs a path longer than the 100 bytes of a header name with a pax header, not a GNU long name', async () => {
    // over 255 bytes: a ustar name and prefix can not hold it, so a pax record does
    const path = `${'deep/'.repeat(60)}file-with-a-long-name.ts`
    expect(Buffer.byteLength(path)).toBeGreaterThan(255)
    const archive = tarFiles([{ path, mode: 0o644, content: Buffer.from('long') }])
    expect(typeflags(archive)).toEqual(['x', '0'])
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

  it('keeps the mtime of each file, not 0', async () => {
    const mtime = new Date('2026-03-04T05:06:07Z')
    const archive = tarFiles([{ path: 'a.ts', mode: 0o644, content: Buffer.from('A'), mtime }])
    const entries = await readMtimes(archive)
    expect(entries).toEqual([{ path: 'a.ts', mtime: mtime.getTime() }])
  })

  it('gives a file the time of packing when no mtime is given, never 0', async () => {
    const before = Date.now()
    const archive = tarFiles([{ path: 'a.ts', mode: 0o644, content: Buffer.from('A') }])
    const [entry] = await readMtimes(archive)
    expect(entry.mtime).toBeGreaterThan(0)
    expect(entry.mtime).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 - 1000)
  })
})
