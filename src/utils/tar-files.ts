// A tar archive of regular files, built in memory: what the server sends to the services of a
// sandbox for a batch of changes. node-tar packs from the disk, and a batch is not staged there.
// A path longer than a header's name takes a GNU long name entry before its header.
export interface TarFile {
  path: string
  mode: number
  content: Buffer
}

const BLOCK = 512
const NAME_BYTES = 100

// the octal digits of `value` in a field of `width` bytes, ended by a NUL
function octal(value: number, width: number): Buffer {
  return Buffer.from(`${value.toString(8).padStart(width - 1, '0')}\0`, 'ascii')
}

// one header block: a name of up to 100 bytes, the mode, the size and type, with the checksum
function header(name: Buffer, mode: number, size: number, type: string): Buffer {
  const block = Buffer.alloc(BLOCK)
  name.copy(block, 0, 0, NAME_BYTES)
  octal(mode, 8).copy(block, 100)
  octal(0, 8).copy(block, 108)
  octal(0, 8).copy(block, 116)
  octal(size, 12).copy(block, 124)
  octal(Math.floor(Date.now() / 1000), 12).copy(block, 136)
  block.fill(0x20, 148, 156)
  block.write(type, 156, 1, 'ascii')
  block.write('ustar\0', 257, 6, 'ascii')
  block.write('00', 263, 2, 'ascii')
  octal(0, 8).copy(block, 329)
  octal(0, 8).copy(block, 337)
  const sum = block.reduce((total, byte) => total + byte, 0)
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return block
}

// the bytes of `content` padded to whole blocks
function padded(content: Buffer): Buffer {
  const rest = content.length % BLOCK
  return rest === 0 ? content : Buffer.concat([content, Buffer.alloc(BLOCK - rest)])
}

// a GNU long name: an entry of the name, which the header after it takes its name from
function longName(name: Buffer): Buffer[] {
  const body = Buffer.concat([name, Buffer.from([0])])
  return [header(Buffer.from('././@LongLink'), 0, body.length, 'L'), padded(body)]
}

/**
 * The archive of `files`: each at its path, with its mode and content. An empty list is an
 * empty archive, the two blocks that end one.
 */
export function tarFiles(files: TarFile[]): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const name = Buffer.from(file.path, 'utf8')
    if (name.length > NAME_BYTES) {
      blocks.push(...longName(name))
    }
    blocks.push(header(name, file.mode, file.content.length, '0'), padded(file.content))
  }
  blocks.push(Buffer.alloc(BLOCK * 2))
  return Buffer.concat(blocks)
}
