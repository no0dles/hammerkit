import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import { APPLY_PATHS } from './sync-changes'

vi.mock('./resources', async (original) => ({
  ...(await original<typeof import('./resources')>()),
  getItemSelector: () => 'hammerkit.io/item=svc',
}))

// the script runs in a shell of the pod, which the Windows runners have no sh for
const itUnix = process.platform === 'win32' ? it.skip : it

describe('APPLY_PATHS', () => {
  function claim() {
    const root = mkdtempSync(join(tmpdir(), 'hammerkit-apply-'))
    const dst = join(root, 'folder')
    mkdirSync(join(dst, 'src'), { recursive: true })
    return { root, dst }
  }
  // the records the server writes: `d <path>` for a gone path, `w <path>` for a written one
  const apply = (dst: string, records: string[]) =>
    execFileSync('sh', ['-c', APPLY_PATHS, 'sh', dst], { input: records.join('\0'), stdio: 'pipe' }).toString()

  itUnix('removes a gone path, and leaves the others', () => {
    const { root, dst } = claim()
    try {
      writeFileSync(join(dst, 'src', 'gone.ts'), 'gone')
      writeFileSync(join(dst, 'src', 'kept.ts'), 'kept')
      apply(dst, ['d src/gone.ts'])
      expect(existsSync(join(dst, 'src', 'gone.ts'))).toBe(false)
      expect(readFileSync(join(dst, 'src', 'kept.ts'), 'utf8')).toBe('kept')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('makes the folders of a written path, and clears a link where the file goes', () => {
    const { root, dst } = claim()
    try {
      writeFileSync(join(root, 'outside.ts'), 'outside')
      symlinkSync(join(root, 'outside.ts'), join(dst, 'src', 'link.ts'))
      apply(dst, ['w src/lib/new.ts', 'w src/link.ts'])
      expect(existsSync(join(dst, 'src', 'lib'))).toBe(true)
      expect(existsSync(join(dst, 'src', 'link.ts'))).toBe(false)
      expect(readFileSync(join(root, 'outside.ts'), 'utf8')).toBe('outside')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('makes no folder for a gone path', () => {
    const { root, dst } = claim()
    try {
      apply(dst, ['d src/lib/gone.ts'])
      expect(existsSync(join(dst, 'src', 'lib'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('skips a path with a .. or . segment or a leading slash, and removes nothing outside', () => {
    const { root, dst } = claim()
    try {
      writeFileSync(join(root, 'outside.ts'), 'outside')
      const out = apply(dst, ['d ../outside.ts', 'd src/../../outside.ts', 'd /etc/hosts', 'w ./src/x.ts'])
      expect(existsSync(join(root, 'outside.ts'))).toBe(true)
      expect(out).toContain('skipped ../outside.ts')
      expect(out).toContain('skipped src/../../outside.ts')
      expect(out).toContain('skipped /etc/hosts')
      expect(out).toContain('skipped ./src/x.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('writes and removes nothing through a symlinked folder of the claim', () => {
    const { root, dst } = claim()
    try {
      const outside = join(root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'victim.ts'), 'victim')
      symlinkSync(outside, join(dst, 'src', 'link'))
      const out = apply(dst, ['d src/link/victim.ts', 'w src/link/evil.ts'])
      expect(existsSync(join(outside, 'victim.ts'))).toBe(true)
      expect(existsSync(join(outside, 'evil.ts'))).toBe(false)
      expect(out).toContain('skipped src/link/victim.ts')
      expect(out).toContain('skipped src/link/evil.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
