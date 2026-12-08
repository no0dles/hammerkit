// Which version each release task of .hammerkit.release.yaml may make. A minor
// (or major) release is a vX.Y.0 tag and waits for a person's approval on the
// server; a patch and a prerelease (X.Y.Z-next.N) go through release:patch.
//
// semantic-release runs this as the verifyReleaseCmd of .releaserc.json, with the
// version it computed as nextRelease.version: before prepare, so a refusal stops
// the release before anything is pushed, and also in a dry run. Usage:
//   node scripts/release-guard.mjs <minor|patch|version> <version>
// It exits with 1 and the reason when the task may not make that release. Either
// way it writes `next version: <version>` to RELEASE_VERSION_FILE (stdout when that
// is not set), so release.sh reads the version the guard checked, not a log line.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const versionPattern = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

export function refusal(mode, version) {
  if (mode !== 'minor' && mode !== 'patch' && mode !== 'version') {
    return `unknown release ${JSON.stringify(mode)}: use minor, patch or version`
  }
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    return `not a version: ${JSON.stringify(version)}`
  }
  if (mode === 'version') {
    return null
  }
  const isMinorOrMajor = /^\d+\.\d+\.0$/.test(version)
  if (mode === 'minor' && !isMinorOrMajor) {
    return `${version} is a patch or a prerelease: release it with release:patch`
  }
  if (mode === 'patch' && isMinorOrMajor) {
    return `${version} is a minor or a major: release it with release:minor`
  }
  return null
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [mode, version] = process.argv.slice(2)
  const reason = refusal(mode, version)
  if (reason) {
    console.error(`refused: ${reason}`)
    process.exit(1)
  }
  const line = `next version: ${version}\n`
  if (process.env.RELEASE_VERSION_FILE) {
    writeFileSync(process.env.RELEASE_VERSION_FILE, line)
  } else {
    process.stdout.write(line)
  }
}
