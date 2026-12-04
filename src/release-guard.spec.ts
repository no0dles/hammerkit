import { spawnSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

// scripts/release-guard.mjs, the verifyReleaseCmd of .releaserc.json: which version
// each release task may make. Run as a process, as semantic-release runs it.
const guard = resolve(__dirname, '../scripts/release-guard.mjs')

function runGuard(mode: string, version: string, versionFile?: string) {
  return spawnSync(process.execPath, [guard, mode, version], {
    encoding: 'utf8',
    env: { ...process.env, RELEASE_VERSION_FILE: versionFile ?? '' },
  })
}

describe('release guard', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-guard-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('minor takes X.Y.0, a major included', () => {
    expect(runGuard('minor', '2.3.0').status).toBe(0)
    expect(runGuard('minor', '3.0.0').status).toBe(0)
    expect(runGuard('minor', '12.10.0').status).toBe(0)
  })

  it('minor refuses a patch and a prerelease, and says where they go', () => {
    for (const version of ['2.3.1', '2.3.0-next.1', '2.10.5']) {
      const result = runGuard('minor', version)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('release:patch')
    }
  })

  it('patch takes a patch and a prerelease', () => {
    for (const version of ['2.3.1', '2.3.10', '2.3.1-next.0', '2.3.0-next.1', '2.10.0-next.0']) {
      expect(runGuard('patch', version).status).toBe(0)
    }
  })

  it('patch refuses X.Y.0 without a prerelease part, a major included', () => {
    for (const version of ['2.3.0', '3.0.0']) {
      const result = runGuard('patch', version)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('release:minor')
    }
  })

  it('refuses no version, and a version that is not one', () => {
    for (const version of ['none', '', 'v2.3.0', '2.3']) {
      expect(runGuard('minor', version).status).toBe(1)
      expect(runGuard('patch', version).status).toBe(1)
      expect(runGuard('version', version).status).toBe(1)
    }
  })

  it('refuses an unknown mode', () => {
    expect(runGuard('major', '3.0.0').status).toBe(1)
    expect(runGuard('', '2.3.1').status).toBe(1)
  })

  it('version writes the version it checked to RELEASE_VERSION_FILE', () => {
    const file = join(dir, 'next-version')
    expect(runGuard('version', '2.3.0', file).status).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe('next version: 2.3.0\n')
  })

  it('writes nothing for a refused version', () => {
    const file = join(dir, 'next-version')
    expect(runGuard('minor', '2.3.1', file).status).toBe(1)
    expect(() => readFileSync(file, 'utf8')).toThrow()
  })
})
