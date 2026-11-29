import { Header, Pax } from 'tar'
import { posix } from 'path'

// A tar archive of regular files, built in memory: what the server sends to the services of a
// sandbox for a batch of changes. node-tar packs from the disk, and a batch is not staged there.
// A path longer than a header's name takes a pax extended header before its own header, as
// node-tar writes it. Each file keeps its own mtime (the sandbox's), so a watcher that compares
// mtimes sees the change.
export interface TarFile {
  path: string
  mode: number
  content: Buffer
  // the file's mtime; the time of packing when left out
  mtime?: Date
}

const BLOCK = 512

// the header of an entry, encoded in one block (node-tar cuts a long name to fit it)
function block(header: Header): Buffer {
  const buf = Buffer.alloc(BLOCK)
  header.encode(buf, 0)
  return buf
}

// the bytes of `content` padded to whole blocks
function padded(content: Buffer): Buffer {
  const rest = content.length % BLOCK
  return rest === 0 ? content : Buffer.concat([content, Buffer.alloc(BLOCK - rest)])
}

/**
 * The archive of `files`: each at its path, with its mode, mtime and content. An empty list is
 * an empty archive, the two blocks that end one.
 */
export function tarFiles(files: TarFile[]): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const mtime = file.mtime ?? new Date()
    const header = new Header({
      path: file.path,
      mode: file.mode,
      size: file.content.length,
      type: 'File',
      mtime,
    })
    // encoding sets `needPax` when the path does not fit a ustar header
    const head = block(header)
    if (header.needPax) {
      const body = Buffer.from(new Pax({ path: file.path }, false).encodeBody())
      const extended = new Header({
        path: `PaxHeader/${posix.basename(file.path)}`.slice(0, 100),
        mode: 0o644,
        size: body.length,
        type: 'ExtendedHeader',
        mtime,
      })
      blocks.push(block(extended), padded(body))
    }
    blocks.push(head, padded(file.content))
  }
  blocks.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(blocks)
}
