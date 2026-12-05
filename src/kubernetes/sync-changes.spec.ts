import { execFileSync } from 'child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  existsSync,
  chmodSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { describe, expect, it, vi } from 'vitest'
import { tarFiles } from '../utils/tar-files'
import { getChangeTarget, readArchive, restartPods, SYNC_CHANGES } from './sync-changes'
import { LIVE_FILES_DIR } from './volumes'

vi.mock('./resources', () => ({ getItemSelector: () => 'hammerkit.io/item=svc' }))

// the script runs in a shell of the pod, which the Windows runners have no sh for
const itUnix = process.platform === 'win32' ? it.skip : it

describe('readArchive', () => {
  it('keeps the mtime of each entry, so the entries packed again are the archive they came from', async () => {
    const mtime = new Date('2026-01-02T03:04:05Z')
    const archive = tarFiles([{ path: 'a/b.txt', mode: 0o644, content: Buffer.from('x\n'), mtime }])
    const entries = await readArchive(archive)
    expect(entries).toEqual([expect.objectContaining({ path: 'a/b.txt', mtime })])
    expect(tarFiles(entries).equals(archive)).toBe(true)
  })
})

describe('getChangeTarget', () => {
  const state = '.hammerkit-files-abc'

  it('syncs a service that watches its files into the folder its pod mounts, without a restart', () => {
    expect(getChangeTarget(true, false, state)).toEqual({ dir: LIVE_FILES_DIR, rollout: false })
  })

  it('restarts a service that watches its files with the files in the same folder', () => {
    expect(getChangeTarget(true, true, state)).toEqual({ dir: LIVE_FILES_DIR, rollout: true })
  })

  it('leaves a service that keeps its files untouched, unless it restarts', () => {
    expect(getChangeTarget(false, false, state)).toBeUndefined()
  })

  it('puts the files of a restarted service that keeps its files into the folder of its state', () => {
    expect(getChangeTarget(false, true, state)).toEqual({ dir: state, rollout: true })
  })
})

describe('restartPods', () => {
  it('deletes the pods of the service by its item label, so its Deployment starts them again', async () => {
    const deleteCollectionNamespacedPod = vi.fn().mockResolvedValue(undefined)
    const instance = { coreApi: { deleteCollectionNamespacedPod } }
    await restartPods(instance as never, { namespace: 'ns' } as never, {} as never)
    expect(deleteCollectionNamespacedPod).toHaveBeenCalledWith({
      namespace: 'ns',
      labelSelector: 'hammerkit.io/item=svc',
    })
  })
})

describe('SYNC_CHANGES', () => {
  // a folder of the claim (dst), the staged changes (src), and the outside of the claim
  function claim() {
    const root = mkdtempSync(join(tmpdir(), 'hammerkit-sync-'))
    const dst = join(root, 'live')
    const src = join(root, 'staging')
    mkdirSync(join(dst, 'src', 'lib'), { recursive: true })
    mkdirSync(src, { recursive: true })
    return { root, dst, src }
  }
  // what the server writes: the deleted paths NUL-separated, the changed files in `files`
  const run = (src: string, dst: string, gone: string[], mounted: string[] = []) => {
    writeFileSync(join(src, 'deleted'), gone.join('\0'))
    return execFileSync('sh', ['-c', SYNC_CHANGES, 'sh', src, dst, ...mounted], { stdio: 'pipe' }).toString()
  }

  itUnix('writes only the staged files, and keeps the inode of each file the pods mount', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(dst, 'src', 'index.ts'), 'old')
      writeFileSync(join(dst, 'src', 'lib', 'same.ts'), 'same')
      writeFileSync(join(dst, 'src', 'lib', 'other.ts'), 'other')
      const inodeOf = (path: string) => statSync(join(dst, path)).ino
      const before = {
        index: inodeOf('src/index.ts'),
        same: inodeOf('src/lib/same.ts'),
        other: inodeOf('src/lib/other.ts'),
      }
      // the staged folder holds what changed: index.ts edited, a new file, and same.ts as it is
      mkdirSync(join(src, 'files', 'src', 'lib'), { recursive: true })
      writeFileSync(join(src, 'files', 'src', 'index.ts'), 'new')
      writeFileSync(join(src, 'files', 'src', 'lib', 'added.ts'), 'added')
      writeFileSync(join(src, 'files', 'src', 'lib', 'same.ts'), 'same')
      run(src, dst, [], ['src/index.ts'])
      expect(readFileSync(join(dst, 'src', 'index.ts'), 'utf8')).toBe('new')
      expect(readFileSync(join(dst, 'src', 'lib', 'added.ts'), 'utf8')).toBe('added')
      // edited in place: the pod that mounts it keeps the same file
      expect(inodeOf('src/index.ts')).toBe(before.index)
      // not in the staged folder, so not touched at all
      expect(inodeOf('src/lib/other.ts')).toBe(before.other)
      expect(readFileSync(join(dst, 'src', 'lib', 'other.ts'), 'utf8')).toBe('other')
      expect(inodeOf('src/lib/same.ts')).toBe(before.same)
      // the staged folder goes with the sync
      expect(existsSync(src)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('removes the deleted paths, and keeps the ones a pod mounts', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(dst, 'src', 'gone.ts'), 'gone')
      writeFileSync(join(dst, 'src', 'lib', 'gone2.ts'), 'gone')
      writeFileSync(join(dst, 'src', 'mounted.ts'), 'kept')
      run(src, dst, ['src/gone.ts', 'src/lib/gone2.ts', 'src/mounted.ts'], ['src/mounted.ts'])
      expect(existsSync(join(dst, 'src', 'gone.ts'))).toBe(false)
      expect(existsSync(join(dst, 'src', 'lib', 'gone2.ts'))).toBe(false)
      expect(existsSync(join(dst, 'src', 'mounted.ts'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('replaces a file that became a folder, which the deletion makes room for first', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(dst, 'src', 'thing'), 'a file')
      mkdirSync(join(src, 'files', 'src', 'thing'), { recursive: true })
      writeFileSync(join(src, 'files', 'src', 'thing', 'inside.ts'), 'inside')
      run(src, dst, ['src/thing'])
      expect(readFileSync(join(dst, 'src', 'thing', 'inside.ts'), 'utf8')).toBe('inside')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('skips a deleted path with a .. segment, and removes nothing outside the claim', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(root, 'outside.ts'), 'outside')
      writeFileSync(join(dst, 'src', 'inside.ts'), 'inside')
      const out = run(src, dst, ['../outside.ts', 'src/../../outside.ts', 'src/inside.ts'])
      expect(existsSync(join(root, 'outside.ts'))).toBe(true)
      expect(existsSync(join(dst, 'src', 'inside.ts'))).toBe(false)
      expect(out).toContain('skipped ../outside.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('skips a deleted path with a . segment, which is not a path of the sandbox either', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(dst, 'src', 'inside.ts'), 'inside')
      const out = run(src, dst, ['./src/inside.ts', 'src/./inside.ts'])
      expect(existsSync(join(dst, 'src', 'inside.ts'))).toBe(true)
      expect(out).toContain('skipped ./src/inside.ts')
      expect(out).toContain('skipped src/./inside.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('a newline in a name can not make a deletion reach outside the claim', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(root, 'outside.ts'), 'outside')
      // the newline splits the name: the second line is a .. path, which is skipped
      const out = run(src, dst, ['src/x\n../../outside.ts'])
      expect(existsSync(join(root, 'outside.ts'))).toBe(true)
      expect(out).toContain('skipped ../../outside.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('writes nothing and removes nothing through a symlinked parent folder', () => {
    const { root, dst, src } = claim()
    try {
      const outside = join(root, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'victim.ts'), 'victim')
      // src/link is a link out of the claim: neither a write nor a deletion may follow it
      symlinkSync(outside, join(dst, 'src', 'link'))
      mkdirSync(join(src, 'files', 'src', 'link'), { recursive: true })
      writeFileSync(join(src, 'files', 'src', 'link', 'evil.ts'), 'evil')
      const out = run(src, dst, ['src/link/victim.ts'])
      expect(existsSync(join(outside, 'evil.ts'))).toBe(false)
      expect(existsSync(join(outside, 'victim.ts'))).toBe(true)
      expect(out).toContain('skipped src/link/victim.ts')
      expect(out).toContain('skipped src/link/evil.ts')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  itUnix('copies a mode-only change, such as the exec bit, although the content is the same', () => {
    const { root, dst, src } = claim()
    try {
      writeFileSync(join(dst, 'src', 'run.sh'), 'echo')
      chmodSync(join(dst, 'src', 'run.sh'), 0o644)
      mkdirSync(join(src, 'files', 'src'), { recursive: true })
      writeFileSync(join(src, 'files', 'src', 'run.sh'), 'echo')
      chmodSync(join(src, 'files', 'src', 'run.sh'), 0o755)
      run(src, dst, [])
      expect(statSync(join(dst, 'src', 'run.sh')).mode & 0o777).toBe(0o755)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
