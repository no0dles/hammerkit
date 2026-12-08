import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createRequire } from 'module'
import { GitOutputTooLarge } from './git-checkout'
import { EditLimits, HostSandboxFiles, ripgrepBinary, SandboxFileError, SandboxFiles } from './sandbox-files'
import { HostSandboxStorage } from './sandbox-storage'

// The ripgrep of the dev dependency, when the server's setting names none: the search runs
// on a machine without rg on its PATH (the sandbox of a coder) as on one that has it.
function installedRipgrep(): string | undefined {
  try {
    return createRequire(join(process.cwd(), 'package.json'))('@vscode/ripgrep').rgPath as string
  } catch {
    return undefined
  }
}

describe('ripgrep binary', () => {
  it('is rg on the PATH, unless the server names another binary', () => {
    expect(ripgrepBinary({})).toBe('rg')
    expect(ripgrepBinary({ HAMMERKIT_RG_PATH: '' })).toBe('rg')
    expect(ripgrepBinary({ HAMMERKIT_RG_PATH: '/opt/ripgrep/bin/rg' })).toBe('/opt/ripgrep/bin/rg')
  })
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' }
  )
}

// Creating a symbolic link needs a privilege on Windows; where it can not be made, there
// is no link for a task to make either.
function link(target: string, path: string): boolean {
  try {
    symlinkSync(target, path)
    return true
  } catch {
    return false
  }
}

async function failure(promise: Promise<unknown>): Promise<SandboxFileError> {
  try {
    await promise
  } catch (e) {
    if (e instanceof SandboxFileError) {
      return e
    }
    throw e
  }
  throw new Error('expected the call to fail')
}

describe('sandbox files', () => {
  // the search runs the ripgrep of the dev dependency unless the environment names one
  const rgBefore = process.env.HAMMERKIT_RG_PATH
  beforeAll(() => {
    if (process.env.HAMMERKIT_RG_PATH) {
      return
    }
    const bundled = installedRipgrep()
    if (!bundled || !existsSync(bundled)) {
      throw new Error('no ripgrep for the search: set HAMMERKIT_RG_PATH, or install @vscode/ripgrep')
    }
    process.env.HAMMERKIT_RG_PATH = bundled
  })
  afterAll(() => {
    if (rgBefore === undefined) {
      delete process.env.HAMMERKIT_RG_PATH
    } else {
      process.env.HAMMERKIT_RG_PATH = rgBefore
    }
  })

  let root: string
  let repository: string
  let storage: HostSandboxStorage
  let files: SandboxFiles
  let work: string
  const id = 'sbx_test'
  const key = { id, owner: { iss: 'https://idp.test', sub: 'alice' } }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'hammerkit-sandbox-files-'))
    repository = join(root, 'repository')
    mkdirSync(join(repository, 'src', 'deep'), { recursive: true })
    git(repository, 'init', '--quiet', '--initial-branch=main')
    git(repository, 'config', 'core.autocrlf', 'false')
    writeFileSync(join(repository, 'README.md'), '# payments\n\nhello world\n')
    writeFileSync(join(repository, 'src', 'app.ts'), 'export function main() {\n  return 1\n}\n')
    writeFileSync(join(repository, 'src', 'deep', 'util.ts'), 'export const Hello = 2\nexport const other = 3\n')
    writeFileSync(join(repository, '.gitignore'), 'node_modules\n')
    writeFileSync(join(repository, '.env.example'), 'TOKEN=\n')
    git(repository, 'add', '--all')
    git(repository, 'commit', '--quiet', '-m', 'one')
    storage = new HostSandboxStorage(join(root, 'sandboxes'), process.env)
    await storage.create(key, {
      url: repository,
      ref: 'main',
      env: process.env as { [key: string]: string },
      signal: AbortSignal.timeout(60_000),
    })
    work = (await storage.attach(key)).directory
    files = storage.files(key)
    // what tasks leave in a sandbox: ignored files and a credential
    mkdirSync(join(work, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(work, 'node_modules', 'dep', 'index.js'), 'hello from a dependency\n')
    writeFileSync(join(work, '.env'), 'TOKEN=hello-secret\n')
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  describe('tree', () => {
    it('lists what git sees, one level at a time, without the deny list', async () => {
      const top = await files.tree({})
      expect(top.entries).toEqual([
        { path: '.env.example', type: 'file', size: 7 },
        { path: '.gitignore', type: 'file', size: 13 },
        { path: 'README.md', type: 'file', size: 24 },
        { path: 'src', type: 'directory' },
      ])
      expect(top).toMatchObject({ path: '', total: 4, truncated: false, cursor: null })
      const deep = await files.tree({ path: 'src', depth: 5 })
      expect(deep.entries.map((entry) => entry.path)).toEqual(['src/app.ts', 'src/deep', 'src/deep/util.ts'])
    })

    it('matches a glob and pages with a cursor', async () => {
      writeFileSync(join(work, 'src', 'new.ts'), 'new\n')
      const first = await files.tree({ glob: '**/*.ts', limit: 2 })
      expect(first.entries.map((entry) => entry.path)).toEqual(['src/app.ts', 'src/deep/util.ts'])
      expect(first).toMatchObject({ total: 3, truncated: true })
      const second = await files.tree({ glob: '**/*.ts', limit: 2, cursor: first.cursor as string })
      expect(second.entries.map((entry) => entry.path)).toEqual(['src/new.ts'])
      expect(second.truncated).toBe(false)
    })

    it('shows a link as a link and refuses paths outside', async () => {
      if (link('/etc', join(work, 'etc'))) {
        const top = await files.tree({})
        // Windows answers the target as a drive path
        expect(top.entries).toContainEqual({ path: 'etc', type: 'symlink', target: expect.stringMatching(/etc$/) })
        expect((await failure(files.tree({ path: 'etc' }))).message).toBe('etc is a symbolic link')
      }
      expect((await failure(files.tree({ path: '../x' }))).status).toBe(400)
      expect((await failure(files.tree({ path: 'missing' }))).status).toBe(404)
    })
  })

  describe('reading', () => {
    it('numbers the lines and reads a range', async () => {
      const read = await files.read('README.md', {})
      expect(read).toMatchObject({
        path: 'README.md',
        size: 24,
        lines: 3,
        offset: 1,
        content: '     1\t# payments\n     2\t\n     3\thello world',
        truncated: false,
        nextOffset: null,
      })
      expect(read.sha256).toMatch(/^[0-9a-f]{64}$/)
      const range = await files.read('README.md', { offset: 2, limit: 1 })
      expect(range).toMatchObject({ content: '     2\t', truncated: true, nextOffset: 3 })
    })

    it('refuses the deny list, traversal, binary files and links', async () => {
      expect(await failure(files.read('.env', {}))).toMatchObject({ status: 403 })
      expect((await failure(files.read('.git/config', {}))).status).toBe(403)
      expect((await failure(files.read('src/../../x', {}))).status).toBe(400)
      expect((await failure(files.read('/etc/passwd', {}))).status).toBe(400)
      expect((await failure(files.read('src', {}))).message).toBe('src is a directory, list it with tree')
      writeFileSync(join(work, 'image.bin'), Buffer.from([1, 0, 2]))
      expect((await failure(files.read('image.bin', {}))).status).toBe(415)
      expect((await files.raw('image.bin')).content).toEqual(Buffer.from([1, 0, 2]))
      if (link(join(repository, 'README.md'), join(work, 'outside.md'))) {
        expect((await failure(files.read('outside.md', {}))).message).toMatch(/is a symbolic link/)
        expect((await failure(files.raw('outside.md'))).status).toBe(400)
      }
      if (link(repository, join(work, 'linked'))) {
        expect((await failure(files.read('linked/README.md', {}))).message).toBe(
          'linked is a symbolic link, the API does not follow links'
        )
      }
    })

    it('stats files, directories and what is missing', async () => {
      expect(await files.stat('src/app.ts')).toMatchObject({ path: 'src/app.ts', type: 'file', size: 38, exec: false })
      expect(await files.stat('src')).toMatchObject({ type: 'directory' })
      expect(await files.stat('nothing/here')).toBeUndefined()
    })
  })

  describe('search', () => {
    it('finds files, lines with context and counts, as ripgrep does', async () => {
      const found = await files.search({ pattern: 'hello', i: true })
      // node_modules is ignored by .gitignore and .env is on the deny list
      expect(found).toMatchObject({ files: ['README.md', 'src/deep/util.ts'], total: 2, exact: true })
      const content = await files.search({ pattern: 'other', output_mode: 'content', B: 1 })
      expect(content.matches).toEqual([
        { path: 'src/deep/util.ts', line: 1, text: 'export const Hello = 2', context: true },
        { path: 'src/deep/util.ts', line: 2, text: 'export const other = 3' },
      ])
      const counts = await files.search({ pattern: 'export', output_mode: 'count', glob: ['*.ts'] })
      expect(counts.counts).toEqual([
        { path: 'src/app.ts', count: 1 },
        { path: 'src/deep/util.ts', count: 2 },
      ])
      const scoped = await files.search({ pattern: 'export', path: 'src/deep' })
      expect(scoped.files).toEqual(['src/deep/util.ts'])
      // in a folder, with the globs and the .gitignore of the folders above as they are
      writeFileSync(join(work, 'src', '.gitignore'), 'deep/skip.ts\n')
      writeFileSync(join(work, 'src', 'deep', 'skip.ts'), 'export const skipped = 1\n')
      writeFileSync(join(work, 'src', 'deep', 'node_modules.ts'), 'export const kept = 1\n')
      mkdirSync(join(work, 'src', 'deep', 'node_modules'))
      writeFileSync(join(work, 'src', 'deep', 'node_modules', 'dep.ts'), 'export const ignored = 1\n')
      expect((await files.search({ pattern: 'export', path: 'src/deep' })).files).toEqual([
        'src/deep/node_modules.ts',
        'src/deep/util.ts',
      ])
      expect((await files.search({ pattern: 'export', path: 'src', glob: ['src/deep/u*'] })).files).toEqual([
        'src/deep/util.ts',
      ])
      // in a file: its counts and lines carry its path
      expect(
        (await files.search({ pattern: 'export', path: 'src/deep/util.ts', output_mode: 'count' })).counts
      ).toEqual([{ path: 'src/deep/util.ts', count: 2 }])
      expect(
        (await files.search({ pattern: 'other', path: 'src/deep/util.ts', output_mode: 'content' })).matches
      ).toEqual([{ path: 'src/deep/util.ts', line: 2, text: 'export const other = 3' }])
      expect((await files.search({ pattern: 'other', path: 'src/deep/util.ts' })).files).toEqual(['src/deep/util.ts'])
    })

    it('searches what it checked when a task swaps a link into the path meanwhile', async () => {
      if (process.platform !== 'linux') {
        return // the open folder is searched through /proc, as on a server; elsewhere the path is checked
      }
      const outside = join(root, 'outside')
      mkdirSync(join(outside, 'deep'), { recursive: true })
      writeFileSync(join(outside, 'deep', 'util.ts'), 'export const Hello = "outside-secret"\n')
      writeFileSync(join(outside, 'secret.ts'), 'export const Hello = "outside-secret"\n')
      const host = files as any
      const ripgrep = host.ripgrep.bind(host)
      // right before ripgrep starts, src is swapped for a link out of the sandbox
      host.ripgrep = async (...args: unknown[]) => {
        renameSync(join(work, 'src'), join(work, 'src-before'))
        const linked = link(outside, join(work, 'src'))
        try {
          return await ripgrep(...args)
        } finally {
          if (linked) {
            rmSync(join(work, 'src'))
          }
          renameSync(join(work, 'src-before'), join(work, 'src'))
        }
      }
      for (const path of ['src', 'src/deep', 'src/deep/util.ts']) {
        const content = await files.search({ pattern: 'Hello', path, output_mode: 'content' })
        expect(JSON.stringify(content), path).not.toContain('outside-secret')
        expect(content.matches, path).toEqual([{ path: 'src/deep/util.ts', line: 1, text: 'export const Hello = 2' }])
      }
    })

    it('pages with a cursor and answers ripgrep errors', async () => {
      const first = await files.search({ pattern: 'e', head_limit: 2 })
      expect(first).toMatchObject({ total: 4, truncated: true })
      expect(first.files).toEqual(['.gitignore', 'README.md'])
      const second = await files.search({ pattern: 'e', head_limit: 2, cursor: first.cursor as string })
      expect(second.files).toEqual(['src/app.ts', 'src/deep/util.ts'])
      expect(second).toMatchObject({ truncated: false, cursor: null })
      const error = await failure(files.search({ pattern: '(' }))
      expect(error.status).toBe(400)
      expect(error.message).toMatch(/regex parse error/)
      expect((await files.search({ pattern: '--not-a-flag', fixed_strings: true })).files).toEqual([])
    })
  })

  describe('edits', () => {
    it('replaces a string that is there once, or everywhere', async () => {
      const plan = await files.plan([
        { op: 'replace', path: 'src/app.ts', old_string: 'return 1', new_string: 'return 2' },
      ])
      expect(plan.files).toEqual([
        { path: 'src/app.ts', change: 'modified', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), size: 38 },
      ])
      expect(plan.bytes).toBe(0)
      // planned, not written
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 1')
      await plan.commit()
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 2')

      const twice = await failure(
        files.plan([{ op: 'replace', path: 'src/deep/util.ts', old_string: 'export', new_string: 'let' }])
      )
      expect(twice.message).toBe(
        'op 0 (replace): old_string is 2 times in src/deep/util.ts, at lines 1, 2: add lines around it until it is there once, or set replace_all'
      )
      expect(twice.details).toEqual({ lines: [1, 2], op: 0 })
      const all = await files.plan([
        { op: 'replace', path: 'src/deep/util.ts', old_string: 'export ', new_string: '', replace_all: true },
      ])
      await all.commit()
      expect(readFileSync(join(work, 'src', 'deep', 'util.ts'), 'utf8')).toBe('const Hello = 2\nconst other = 3\n')
      const missing = await failure(
        files.plan([{ op: 'replace', path: 'README.md', old_string: 'nope', new_string: 'x' }])
      )
      expect(missing.message).toMatch(/old_string is not in README\.md/)
    })

    it('writes into the sandbox only when a task swaps a link into the path meanwhile', async () => {
      if (process.platform !== 'linux') {
        return
      }
      const outside = join(root, 'outside')
      mkdirSync(join(outside, 'deep'), { recursive: true })
      writeFileSync(join(outside, 'app.ts'), 'outside\n')
      const host = files as any
      // right after the folder above the path was checked and made, src is swapped for a link out of the sandbox
      const swap = () => {
        if (!existsSync(join(work, 'src-before'))) {
          renameSync(join(work, 'src'), join(work, 'src-before'))
          symlinkSync(outside, join(work, 'src'))
        }
      }
      for (const name of ['folder', 'makeParents'].filter((name) => host[name])) {
        const original = host[name].bind(host)
        host[name] = async (...args: unknown[]) => {
          const result = await original(...args)
          swap()
          return result
        }
      }
      for (const ops of [
        [{ op: 'write' as const, path: 'src/new.txt', content: 'x\n' }],
        [{ op: 'write' as const, path: 'src/deep/new/guide.md', content: 'x\n' }],
        [{ op: 'replace' as const, path: 'src/app.ts', old_string: 'return 1', new_string: 'return 2' }],
      ]) {
        const plan = await files.plan(ops)
        await plan.commit().catch(() => undefined)
        if (existsSync(join(work, 'src-before'))) {
          rmSync(join(work, 'src'))
          renameSync(join(work, 'src-before'), join(work, 'src'))
        }
      }
      expect(readdirSync(outside).sort()).toEqual(['app.ts', 'deep'])
      expect(readdirSync(join(outside, 'deep'))).toEqual([])
      expect(readFileSync(join(outside, 'app.ts'), 'utf8')).toBe('outside\n')
      // what was written went into the directory that was checked
      expect(readFileSync(join(work, 'src', 'new.txt'), 'utf8')).toBe('x\n')
      expect(readFileSync(join(work, 'src', 'deep', 'new', 'guide.md'), 'utf8')).toBe('x\n')
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 2')
    })

    it('refuses a replace_all whose result is too large before making it', async () => {
      writeFileSync(join(work, 'many.txt'), 'a'.repeat(1024 * 1024))
      // a GiB of text if it were made: more than a string may hold
      const huge = await failure(
        files.plan([
          { op: 'replace', path: 'many.txt', old_string: 'a', new_string: 'b'.repeat(1024), replace_all: true },
        ])
      )
      expect(huge.status).toBe(413)
      expect(huge.message).toBe(`op 0 (replace): many.txt would take ${1024 * 1024 * 1024} bytes, more than 33554432`)
      // a file with many matches still names the first ten
      const once = await failure(files.plan([{ op: 'replace', path: 'many.txt', old_string: 'a', new_string: 'b' }]))
      expect(once.message).toMatch(/^op 0 \(replace\): old_string is 1048576 times in many\.txt, at lines 1, 1,/)
      expect(once.details).toEqual({ lines: Array(10).fill(1), op: 0 })
    })

    it('refuses a batch that reads and makes more than it may hold', async () => {
      const small = new HostSandboxFiles(
        work,
        {
          run: () => Promise.reject(new Error('no git')),
          withIndex: () => Promise.reject(new Error('no git')),
        },
        process.env,
        undefined,
        { bytes: 1000 }
      )
      writeFileSync(join(work, 'part.txt'), 'x'.repeat(100))
      // the file is read once and copied: 100 + 5 × 100 bytes
      const copies = (count: number) =>
        Array.from(
          { length: count },
          (_, i) =>
            `diff --git a/part.txt b/copy${i}.txt\nsimilarity index 100%\ncopy from part.txt\ncopy to copy${i}.txt\n`
        ).join('')
      const fits = await small.plan([{ op: 'patch', patch: copies(5) }])
      expect(fits.files).toHaveLength(5)
      const over = await failure(small.plan([{ op: 'patch', patch: copies(10) }]))
      expect(over.status).toBe(413)
      expect(over.message).toBe(
        'op 0 (patch): the edits of this batch read and write more than 1000 bytes, send them in smaller batches'
      )
      // a path written twice in a batch holds its last content only
      const rewritten = await small.plan(
        Array.from({ length: 20 }, () => ({ op: 'write' as const, path: 'same.txt', content: 'y'.repeat(500) }))
      )
      expect(rewritten.files).toEqual([expect.objectContaining({ path: 'same.txt', size: 500 })])
    })

    it('refuses a batch that processes more than it may, however small its files', async () => {
      const limited = (limits: Partial<EditLimits>) =>
        new HostSandboxFiles(
          work,
          {
            run: () => Promise.reject(new Error('no git')),
            withIndex: () => Promise.reject(new Error('no git')),
          },
          process.env,
          undefined,
          limits
        )
      writeFileSync(join(work, 'flip.txt'), 'a\n'.repeat(150))
      // each replace decodes, scans and makes the file: 900 bytes
      const flip = (count: number) =>
        Array.from({ length: count }, (_, i) => ({
          op: 'replace' as const,
          path: 'flip.txt',
          old_string: i % 2 === 0 ? 'a\n' : 'b\n',
          new_string: i % 2 === 0 ? 'b\n' : 'a\n',
          replace_all: true,
        }))
      expect((await limited({ work: 1000 }).plan(flip(1))).files).toHaveLength(1)
      const over = await failure(limited({ work: 1000 }).plan(flip(2)))
      expect(over.status).toBe(413)
      expect(over.message).toBe(
        'op 1 (replace): the edits of this batch process more than 1000 bytes of text, send them in smaller batches'
      )

      // the lines the patches compare count for the whole batch, not per patch
      writeFileSync(join(work, 'far.txt'), `${'a\n'.repeat(30)}b\n`)
      const there = '--- a/far.txt\n+++ b/far.txt\n@@ -1,1 +1,1 @@\n-b\n+c\n'
      const back = '--- a/far.txt\n+++ b/far.txt\n@@ -1,1 +1,1 @@\n-c\n+b\n'
      expect((await limited({ compared: 50 }).plan([{ op: 'patch', patch: there }])).files).toHaveLength(1)
      const compared = await failure(
        limited({ compared: 50 }).plan([
          { op: 'patch', patch: there },
          { op: 'patch', patch: back },
        ])
      )
      expect(compared.status).toBe(422)
      expect(compared.message).toMatch(
        /^op 1 \(patch\): far\.txt: the patches of this batch were compared with the files 50 times/
      )
    })

    it('keeps all batches of the server within what they may hold together', async () => {
      const server = { held: 450, max: 500 }
      const shared = new HostSandboxFiles(
        work,
        {
          run: () => Promise.reject(new Error('no git')),
          withIndex: () => Promise.reject(new Error('no git')),
        },
        process.env,
        undefined,
        { server }
      )
      const write = [{ op: 'write' as const, path: 'notes.txt', content: 'x'.repeat(100) }]
      // another batch holds 450 bytes
      const busy = await failure(shared.plan(write))
      expect(busy.status).toBe(503)
      expect(busy.message).toBe('op 0 (write): the server is busy with other edits, send the batch again in a moment')
      expect(server.held).toBe(450)
      server.held = 0
      expect((await shared.plan(write)).files).toHaveLength(1)
      // what a batch held is given back once it is planned
      expect(server.held).toBe(0)
      await failure(shared.plan([...write, { op: 'delete', path: 'missing.txt' }]))
      expect(server.held).toBe(0)
    })

    it('writes, moves and deletes in one batch, or not at all', async () => {
      const failing = await failure(
        files.plan([
          { op: 'write', path: 'docs/new/guide.md', content: 'guide\n' },
          { op: 'delete', path: 'missing.txt' },
        ])
      )
      expect(failing).toMatchObject({ status: 404, message: 'op 1 (delete): missing.txt does not exist' })
      expect(existsSync(join(work, 'docs'))).toBe(false)

      const plan = await files.plan([
        { op: 'write', path: 'docs/new/guide.md', content: 'guide\n' },
        { op: 'move', path: 'README.md', to: 'docs/README.md' },
        { op: 'delete', path: '.env.example' },
        { op: 'write', path: 'bin.dat', content: Buffer.from([0, 1, 2]).toString('base64'), encoding: 'base64' },
      ])
      expect(plan.files.map((file) => [file.path, file.change])).toEqual([
        ['.env.example', 'deleted'],
        ['README.md', 'deleted'],
        ['bin.dat', 'added'],
        ['docs/README.md', 'added'],
        ['docs/new/guide.md', 'added'],
      ])
      expect(plan.bytes).toBe(6 + 3 - 7)
      await plan.commit()
      expect(readFileSync(join(work, 'docs', 'new', 'guide.md'), 'utf8')).toBe('guide\n')
      expect(readFileSync(join(work, 'docs', 'README.md'), 'utf8')).toBe('# payments\n\nhello world\n')
      expect(readFileSync(join(work, 'bin.dat'))).toEqual(Buffer.from([0, 1, 2]))
      expect(existsSync(join(work, 'README.md'))).toBe(false)
      expect(existsSync(join(work, '.env.example'))).toBe(false)
    })

    it('checks the hash a file was read with', async () => {
      const { sha256 } = await files.read('README.md', {})
      writeFileSync(join(work, 'README.md'), 'changed by a run\n')
      const stale = await failure(files.plan([{ op: 'write', path: 'README.md', content: 'x', ifHash: sha256 }]))
      expect(stale.status).toBe(412)
      expect(stale.message).toMatch(/README\.md changed since you read it/)
    })

    it('refuses a patch over a file that changed since it was read, and changes none of its files', async () => {
      const app = await files.read('src/app.ts', {})
      const readme = await files.read('README.md', {})
      writeFileSync(join(work, 'README.md'), 'changed by a run\n')
      const patch = [
        '*** Begin Patch',
        '*** Update File: src/app.ts',
        '@@',
        '-  return 1',
        '+  return 3',
        '*** Update File: README.md',
        '@@',
        '-changed by a run',
        '+changed by you',
        '*** End Patch',
      ].join('\n')
      const stale = await failure(
        files.plan([
          {
            op: 'patch',
            patch,
            ifHash: { 'src/app.ts': app.sha256, 'README.md': readme.sha256 },
          },
        ])
      )
      expect(stale.status).toBe(412)
      expect(stale.message).toMatch(/README\.md changed since you read it.*read it again/)
      // the refusal does not name the hash the file has now
      expect(stale.message).not.toMatch(/sha256|[0-9a-f]{64}/)
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 1')
      expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('changed by a run\n')
    })

    it('refuses an ifHash of a file the patch does not read, and changes no file', async () => {
      const app = await files.read('src/app.ts', {})
      const readme = await files.read('README.md', {})
      const patch = '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-  return 1\n+  return 3\n*** End Patch'
      const unread = await failure(
        files.plan([{ op: 'patch', patch, ifHash: { 'src/app.ts': app.sha256, 'README.md': readme.sha256 } }])
      )
      expect(unread).toMatchObject({ status: 422 })
      expect(unread.message).toMatch(/README\.md is in ifHash, but the patch does not read it/)
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 1')
    })

    it('checks the hash of a file an earlier op of the batch changed', async () => {
      const readme = await files.read('README.md', {})
      const patch = '*** Begin Patch\n*** Update File: README.md\n@@\n-new\n+newer\n*** End Patch'
      // the hash the agent read is not the file's any more: the write before the patch changed it
      const stale = await failure(
        files.plan([
          { op: 'write', path: 'README.md', content: 'new\n' },
          { op: 'patch', patch, ifHash: { 'README.md': readme.sha256 } },
        ])
      )
      expect(stale.status).toBe(412)
      expect(stale.message).toMatch(/README\.md changed since you read it/)
      // the hash of what the write made is the file's, so the patch applies over it
      const written = createHash('sha256').update('new\n').digest('hex')
      await (
        await files.plan([
          { op: 'write', path: 'README.md', content: 'new\n' },
          { op: 'patch', patch, ifHash: { 'README.md': written } },
        ])
      ).commit()
      expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('newer\n')
    })

    it('refuses a patch over a file that does not exist any more, to be read again', async () => {
      const readme = await files.read('README.md', {})
      rmSync(join(work, 'README.md'))
      const patch = '*** Begin Patch\n*** Update File: README.md\n@@\n-hello world\n+hello sandbox\n*** End Patch'
      const gone = await failure(files.plan([{ op: 'patch', patch, ifHash: { 'README.md': readme.sha256 } }]))
      expect(gone.status).toBe(412)
      expect(gone.message).toMatch(/README\.md does not exist any more, read it again/)
    })

    it('applies a patch over the files with the hashes they were read with', async () => {
      const app = await files.read('src/app.ts', {})
      const readme = await files.read('README.md', {})
      const patch = [
        '*** Begin Patch',
        '*** Update File: src/app.ts',
        '@@',
        '-  return 1',
        '+  return 3',
        '*** Update File: README.md',
        '@@',
        '-hello world',
        '+hello sandbox',
        '*** End Patch',
      ].join('\n')
      await (
        await files.plan([
          {
            op: 'patch',
            patch,
            ifHash: { 'src/app.ts': app.sha256, 'README.md': readme.sha256.toUpperCase() },
          },
        ])
      ).commit()
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 3')
      expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('# payments\n\nhello sandbox\n')
    })

    it('applies a patch without ifHash over a file that changed since it was read', async () => {
      await files.read('README.md', {})
      writeFileSync(join(work, 'README.md'), 'changed by a run\n')
      const patch = [
        '*** Begin Patch',
        '*** Update File: README.md',
        '@@',
        '-changed by a run',
        '+kept',
        '*** End Patch',
      ]
      await (await files.plan([{ op: 'patch', patch: patch.join('\n') }])).commit()
      expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('kept\n')
    })

    it('applies a git diff and an apply_patch body', async () => {
      const diff = [
        'diff --git a/src/app.ts b/src/app.ts',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,3 +1,3 @@',
        ' export function main() {',
        '-  return 1',
        '+  return 3',
        ' }',
        'diff --git a/src/added.ts b/src/added.ts',
        'new file mode 100755',
        '--- /dev/null',
        '+++ b/src/added.ts',
        '@@ -0,0 +1 @@',
        '+#!/bin/sh',
        '',
      ].join('\n')
      const applyPatch = [
        '*** Begin Patch',
        '*** Update File: README.md',
        '@@',
        '-hello world',
        '+hello sandbox',
        '*** End Patch',
      ].join('\n')
      await (
        await files.plan([
          { op: 'patch', patch: diff },
          { op: 'patch', patch: applyPatch },
        ])
      ).commit()
      expect(readFileSync(join(work, 'src', 'app.ts'), 'utf8')).toContain('return 3')
      expect(readFileSync(join(work, 'README.md'), 'utf8')).toBe('# payments\n\nhello sandbox\n')
      expect(await files.stat('src/added.ts')).toMatchObject({
        exec: process.platform !== 'win32',
      })
      const wrong = await failure(files.plan([{ op: 'patch', patch: applyPatch }]))
      expect(wrong).toMatchObject({ status: 422, details: { op: 0 } })
      expect(wrong.message).toMatch(/^op 0 \(patch\): README\.md: the lines of chunk 1 are not in the file/)
    })

    it('replaces a link instead of writing through it, and keeps out of the deny list', async () => {
      const outside = join(root, 'outside.txt')
      writeFileSync(outside, 'outside\n')
      if (link(outside, join(work, 'link.txt'))) {
        expect(
          (await failure(files.plan([{ op: 'replace', path: 'link.txt', old_string: 'o', new_string: 'x' }]))).message
        ).toBe('op 0 (replace): link.txt is a symbolic link, the API does not replace in links')
        await (await files.plan([{ op: 'write', path: 'link.txt', content: 'inside\n' }])).commit()
        expect(lstatSync(join(work, 'link.txt')).isSymbolicLink()).toBe(false)
        expect(readFileSync(outside, 'utf8')).toBe('outside\n')
      }
      if (link(root, join(work, 'escape'))) {
        expect((await failure(files.plan([{ op: 'write', path: 'escape/x.txt', content: 'x' }]))).message).toBe(
          'op 0 (write): escape is a symbolic link, not a directory'
        )
        expect(existsSync(join(root, 'x.txt'))).toBe(false)
      }
      expect((await failure(files.plan([{ op: 'write', path: '.npmrc', content: 'x' }]))).status).toBe(403)
      expect((await failure(files.plan([{ op: 'move', path: 'README.md', to: '.git/config' }]))).status).toBe(403)
    })
  })

  describe('what a task leaves behind', () => {
    it('never reads or writes through a link out of the sandbox', async () => {
      const outside = join(root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'secret.txt'), 'outside-secret\n')
      if (!link(outside, join(work, 'escape')) || !link(join(outside, 'secret.txt'), join(work, 'secret.txt'))) {
        return
      }
      for (const path of ['escape/secret.txt', 'secret.txt']) {
        expect((await failure(files.read(path, {}))).status).toBe(400)
        expect((await failure(files.raw(path))).status).toBe(400)
      }
      expect(await files.stat('escape')).toMatchObject({ type: 'symlink' })
      expect((await failure(files.stat('escape/secret.txt'))).status).toBe(400)
      expect((await failure(files.tree({ path: 'escape' }))).status).toBe(400)
      expect((await failure(files.search({ pattern: 'outside', path: 'escape' }))).status).toBe(400)
      expect((await files.search({ pattern: 'outside-secret' })).files).toEqual([])
      const ops = [
        { op: 'write', path: 'escape/new.txt', content: 'x' },
        { op: 'replace', path: 'escape/secret.txt', old_string: 'outside', new_string: 'x' },
        { op: 'replace', path: 'secret.txt', old_string: 'outside', new_string: 'x' },
        { op: 'delete', path: 'escape/secret.txt' },
        { op: 'move', path: 'README.md', to: 'escape/README.md' },
        { op: 'move', path: 'escape/secret.txt', to: 'stolen.txt' },
        { op: 'patch', patch: '--- /dev/null\n+++ b/escape/new.txt\n@@ -0,0 +1 @@\n+x\n' },
        { op: 'patch', patch: '--- a/escape/secret.txt\n+++ b/escape/secret.txt\n@@ -1 +1 @@\n-outside-secret\n+x\n' },
        { op: 'patch', patch: '*** Begin Patch\n*** Add File: escape/new.txt\n+x\n*** End Patch\n' },
      ] as const
      for (const op of ops) {
        expect((await failure(files.plan([op]))).status).toBeGreaterThanOrEqual(400)
      }
      expect(readdirSync(outside)).toEqual(['secret.txt'])
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('outside-secret\n')
      expect(await files.diff('diff', { name: 'a', email: 'a@b', message: 'm' })).not.toContain('outside-secret')
    })

    it('refuses pipes instead of waiting on them', async () => {
      try {
        execFileSync('mkfifo', [join(work, 'pipe')])
      } catch {
        // no pipes to make on this system
        return
      }
      // the mkfifo of Git for Windows succeeds without making a pipe
      if (!existsSync(join(work, 'pipe')) || !lstatSync(join(work, 'pipe')).isFIFO()) {
        return
      }
      expect(await files.stat('pipe')).toMatchObject({ type: 'other', size: 0, exec: false })
      expect((await failure(files.read('pipe', {}))).message).toBe('pipe is a pipe, a socket or a device, not a file')
      expect((await failure(files.raw('pipe'))).status).toBe(400)
      expect((await failure(files.search({ pattern: 'x', path: 'pipe' }))).status).toBe(400)
      expect(
        (await failure(files.plan([{ op: 'replace', path: 'pipe', old_string: 'a', new_string: 'b' }]))).status
      ).toBe(400)
      // git does not see pipes, so tree does not list them
      expect((await files.tree({})).entries.map((entry) => entry.path)).not.toContain('pipe')
    })

    it('does not write through a directory swapped for a link after the edits were planned', async () => {
      const outside = join(root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'app.ts'), 'outside\n')
      const plan = await files.plan([
        { op: 'write', path: 'src/new.ts', content: 'x' },
        { op: 'replace', path: 'src/app.ts', old_string: 'return 1', new_string: 'return 2' },
      ])
      rmSync(join(work, 'src'), { recursive: true })
      if (!link(outside, join(work, 'src'))) {
        return
      }
      const before = statSync(outside).mtimeMs
      await expect(plan.commit()).rejects.toMatchObject({ status: 409, message: 'src is not a directory any more' })
      // not even moved aside and back
      expect(statSync(outside).mtimeMs).toBe(before)
      expect(readdirSync(outside)).toEqual(['app.ts'])
      expect(readFileSync(join(outside, 'app.ts'), 'utf8')).toBe('outside\n')
    })

    it('takes what a search asks for as data, never as flags of ripgrep', async () => {
      const outside = join(root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'flags.txt'), '--pre=sh --follow -L --search-zip\n')
      const linked = link(outside, join(work, 'linked'))
      for (const flag of ['--pre=sh', '--follow', '-L', '--search-zip']) {
        const found = await files.search({ pattern: flag, fixed_strings: true })
        expect(found.files).toEqual([])
        expect((await files.search({ pattern: 'export', glob: [flag] })).files).toEqual([])
        expect((await failure(files.search({ pattern: 'export', type: flag }))).status).toBe(400)
      }
      if (linked) {
        // ripgrep does not go into the linked directory, with any of them
        expect((await files.search({ pattern: 'pre' })).files ?? []).not.toContainEqual(
          expect.stringMatching(/^linked/)
        )
      }
    })

    it('denies credential directories in any case', async () => {
      mkdirSync(join(work, '.SSH'))
      writeFileSync(join(work, '.SSH', 'config'), 'Host *\n')
      expect((await failure(files.read('.SSH/config', {}))).status).toBe(403)
      expect((await failure(files.plan([{ op: 'write', path: '.Git/config', content: 'x' }]))).status).toBe(403)
      for (const path of [
        '.Git/HEAD',
        '.aws./credentials',
        '.git /config',
        'GIT~1/config',
        '.git::$INDEX_ALLOCATION/x',
      ]) {
        expect((await failure(files.plan([{ op: 'write', path, content: 'x' }]))).status).toBe(403)
        expect((await failure(files.read(path, {}))).status).toBe(403)
      }
      expect((await files.search({ pattern: 'Host' })).files).toEqual([])
      expect((await files.tree({})).entries.map((entry) => entry.path)).not.toContain('.SSH')
    })

    it('leaves the output of the commands of runs out of the files, the changes and the diffs', async () => {
      // what a command in the sandbox's runner keeps there while it runs
      const command = join(work, '.hammerkit', 'commands', 'a'.repeat(24), 'b'.repeat(24))
      mkdirSync(command, { recursive: true })
      writeFileSync(join(command, 'out'), 'what the command said\n')
      writeFileSync(join(command, 'exit'), '0\n')
      writeFileSync(join(work, 'added.txt'), 'added\n')
      const path = `.hammerkit/commands/${'a'.repeat(24)}/${'b'.repeat(24)}/out`
      expect(await failure(files.read(path, {}))).toMatchObject({ status: 403 })
      expect((await failure(files.raw(path))).status).toBe(403)
      // nor can anything be put there through the API, which would pass for how a command ended
      expect((await failure(files.plan([{ op: 'write', path: `${path}/../exit`, content: '0\n' }]))).status).toBe(400)
      expect((await failure(files.plan([{ op: 'write', path, content: 'forged\n' }]))).status).toBe(403)
      expect((await files.tree({ depth: 8 })).entries.map((entry) => entry.path)).not.toContainEqual(
        expect.stringContaining('.hammerkit/commands')
      )
      expect((await files.search({ pattern: 'what the command said' })).files).toEqual([])
      expect((await files.changes()).map((file) => file.path)).toEqual(['added.txt'])
      expect(await files.diff('diff', { name: 'a', email: 'a@b', message: 'm' })).not.toContain('.hammerkit')
    })

    it('leaves a repository a task made out of the changes', async () => {
      const nested = join(work, 'nested')
      mkdirSync(nested)
      writeFileSync(join(nested, 'file.txt'), 'nested\n')
      git(nested, 'init', '--quiet')
      git(nested, 'add', '--all')
      git(nested, 'commit', '--quiet', '-m', 'nested')
      const commit = git(nested, 'rev-parse', 'HEAD').trim()
      writeFileSync(join(work, 'added.txt'), 'added\n')
      expect((await files.changes()).map((file) => file.path)).toEqual(['added.txt'])
      const diff = await files.diff('diff', { name: 'a', email: 'a@b', message: 'm' })
      expect(diff).not.toContain(commit)
      expect(diff).not.toContain('Subproject')
      expect(await files.diff('patch', { name: 'a', email: 'a@b', message: 'm' })).not.toContain(commit)
    })

    it('diffs only the files asked for, a rename by both its names', async () => {
      const author = { name: 'a', email: 'a@b', message: 'm' }
      writeFileSync(join(work, 'one.txt'), 'one\n')
      writeFileSync(join(work, 'two.txt'), 'two\n')
      renameSync(join(work, 'README.md'), join(work, 'MOVED.md'))
      const one = await files.diff('diff', author, ['one.txt'])
      expect(one).toContain('diff --git a/one.txt b/one.txt')
      expect(one).not.toContain('two.txt')
      expect(one).not.toContain('MOVED.md')
      const moved = await files.diff('diff', author, ['MOVED.md', 'README.md'])
      expect(moved).toContain('rename from README.md')
      expect(moved).not.toContain('one.txt')
      // a name with glob characters is that file, not a pattern
      expect(await files.diff('diff', author, ['*.txt'])).toBe('')
      // without paths, all of them
      expect(await files.diff('diff', author)).toContain('two.txt')
    })

    it("leaves hammerkit's own run state out of the changes", async () => {
      // where the engine writes it: next to the task, also in a directory below the root
      for (const directory of ['.hammerkit/last-resolved', 'pkg/.hammerkit/state']) {
        mkdirSync(join(work, directory), { recursive: true })
        writeFileSync(join(work, directory, 'test-a94a8fe5.json'), '{"taskId":"x"}\n')
      }
      writeFileSync(join(work, 'pkg', '.hammerkit', 'abc.pid'), '42\n')
      // what only looks like it is the project's
      writeFileSync(join(work, '.hammerkit.yaml'), 'tasks: {}\n')
      mkdirSync(join(work, 'docs', '.hammerkit-notes'), { recursive: true })
      writeFileSync(join(work, 'docs', '.hammerkit-notes', 'a.md'), 'a\n')
      expect((await files.changes()).map((file) => file.path).sort()).toEqual([
        '.hammerkit.yaml',
        'docs/.hammerkit-notes/a.md',
      ])
      for (const format of ['diff', 'patch'] as const) {
        expect(await files.diff(format, { name: 'a', email: 'a@b', message: 'm' })).not.toContain('a94a8fe5')
      }
    })

    it('caps what one read answers', async () => {
      writeFileSync(join(work, 'many.txt'), Array.from({ length: 12_000 }, (_, i) => `line ${i + 1}`).join('\n'))
      const first = await files.read('many.txt', {})
      expect(first).toMatchObject({ lines: 12_000, truncated: true, nextOffset: 2001 })
      expect(first.content.split('\n')).toHaveLength(2000)
      const most = await files.read('many.txt', { limit: 99_999 })
      expect(most).toMatchObject({ truncated: true, nextOffset: 10_001 })
      expect(most.content.split('\n')).toHaveLength(10_000)
      const rest = await files.read('many.txt', { offset: 10_001, limit: 99_999 })
      expect(rest).toMatchObject({ truncated: false, nextOffset: null })
      expect(rest.content.split('\n')[1999]).toBe(' 12000\tline 12000')

      writeFileSync(join(work, 'wide.txt'), `${'x'.repeat(3000)}\n`.repeat(200))
      const wide = await files.read('wide.txt', {})
      expect(wide.content.split('\n')[0]).toBe(`     1\t${'x'.repeat(2000)}… [3000 chars]`)
      // at most 256 KiB of lines
      expect(wide.truncated).toBe(true)
      expect(Buffer.byteLength(wide.content)).toBeLessThanOrEqual(256 * 1024)
      expect(wide.nextOffset).toBe(wide.content.split('\n').length + 1)
    })

    it('stops counting a search past its limit', async () => {
      for (let i = 0; i < 30; i++) {
        writeFileSync(join(work, `match-${String(i).padStart(2, '0')}.txt`), 'needle\n')
      }
      const page = await files.search({ pattern: 'needle', head_limit: 5 })
      expect(page).toMatchObject({ total: 30, exact: true, truncated: true })
      expect(page.files).toHaveLength(5)
      expect(page.cursor).not.toBeNull()
      // 20 000 matches past the page, ripgrep is stopped and the total is a floor
      writeFileSync(join(work, 'needles.txt'), 'needle\n'.repeat(25_000))
      const many = await files.search({ pattern: 'needle', output_mode: 'content', head_limit: 10 })
      expect(many.matches).toHaveLength(10)
      expect(many).toMatchObject({ exact: false, truncated: true })
      expect(many.total).toBeGreaterThanOrEqual(20_010)
    })

    it('answers that changes are too large instead of reading all of them', async () => {
      writeFileSync(join(work, 'large.txt'), 'changed\n'.repeat(1000))
      const small = storage.files(key, 1000)
      expect(await small.changes()).toEqual([{ path: 'large.txt', status: 'added', additions: 1000, deletions: 0 }])
      await expect(small.diff('diff', { name: 'a', email: 'a@b', message: 'm' })).rejects.toBeInstanceOf(
        GitOutputTooLarge
      )
      await expect(small.diff('patch', { name: 'a', email: 'a@b', message: 'm' })).rejects.toBeInstanceOf(
        GitOutputTooLarge
      )
    })

    it('reads a file of many lines without splitting all of it', async () => {
      writeFileSync(join(work, 'lines.txt'), '\n'.repeat(4 * 1024 * 1024))
      const read = await files.read('lines.txt', { offset: 3, limit: 2 })
      expect(read).toMatchObject({ lines: 4 * 1024 * 1024, content: '     3\t\n     4\t', nextOffset: 5 })
      const all = await Promise.all([1, 2, 3, 4, 5, 6].map(() => files.raw('lines.txt')))
      expect(all.map((raw) => raw.content?.length)).toEqual(Array(6).fill(4 * 1024 * 1024))
    })
  })

  describe('changes', () => {
    it('sees an edit of the same size made in the second of the checkout', async () => {
      // README.md keeps its size; git sees the change only by its content when the edit is in
      // the second the files were checked out in
      for (const word of ['earth', 'there', 'mars!', 'venus', 'pluto']) {
        await (
          await files.plan([
            {
              op: 'replace',
              path: 'README.md',
              old_string: /hello .{5}/.exec(readFileSync(join(work, 'README.md'), 'utf8'))?.[0] ?? '',
              new_string: `hello ${word}`,
            },
          ])
        ).commit()
        expect(await files.changes()).toEqual([{ path: 'README.md', status: 'modified', additions: 1, deletions: 1 }])
        expect(await files.diff('diff', { name: 'a', email: 'a@b', message: 'm' })).toContain(`+hello ${word}`)
        expect((await storage.state(key)).clean).toBe(false)
      }
    })

    it('summarizes and diffs the files against the commit, without the deny list', async () => {
      await (
        await files.plan([
          { op: 'replace', path: 'README.md', old_string: 'hello world', new_string: 'hello sandbox' },
          { op: 'write', path: 'src/new.ts', content: 'one\ntwo\n' },
          { op: 'delete', path: 'src/deep/util.ts' },
        ])
      ).commit()
      writeFileSync(join(work, 'id_rsa'), 'a key\n')
      expect(await files.changes()).toEqual([
        { path: 'README.md', status: 'modified', additions: 1, deletions: 1 },
        { path: 'src/deep/util.ts', status: 'deleted', additions: 0, deletions: 2 },
        { path: 'src/new.ts', status: 'added', additions: 2, deletions: 0 },
      ])
      const diff = await files.diff('diff', { name: 'a', email: 'a@b', message: 'm' })
      expect(diff).toContain('+hello sandbox')
      expect(diff).not.toContain('a key')
      expect(diff).not.toContain('hello-secret')

      const patch = await files.diff('patch', { name: 'Agent', email: 'agent@corp', message: 'Say hello' })
      expect(patch).toContain('From: Agent <agent@corp>')
      expect(patch).toContain('Subject: [PATCH] Say hello')
      // the patch makes the same change in a clone, as a commit
      const clone = join(root, 'clone')
      // as the repository holds them, also where git turns line feeds into CRLF on checkout
      git(root, 'clone', '--quiet', '--config', 'core.autocrlf=false', repository, clone)
      execFileSync(
        'git',
        ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'am', '--quiet'],
        { cwd: clone, input: patch }
      )
      expect(readFileSync(join(clone, 'src', 'new.ts'), 'utf8')).toBe('one\ntwo\n')
      expect(existsSync(join(clone, 'id_rsa'))).toBe(false)
      // the sandbox itself is unchanged, its state still names the changes
      expect((await storage.state(key)).clean).toBe(false)
    })
  })
})
