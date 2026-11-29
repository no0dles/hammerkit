// Which version each release task of .hammerkit.release.yaml may make. A minor
// (or major) release is a vX.Y.0 tag and waits for a person's approval on the
// server; a patch and a prerelease (X.Y.Z-next.N) go through release:patch.
// Run as `node scripts/release-guard.mjs <minor|patch> <version|none>`: it exits
// with 1 and the reason when the task may not make that release.
import { fileURLToPath } from 'node:url'

const versionPattern = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/

export function refusal(mode, version) {
  if (mode !== 'minor' && mode !== 'patch') {
    return `unknown release ${JSON.stringify(mode)}: use minor or patch`
  }
  if (version === 'none') {
    return 'there is no release to make'
  }
  if (typeof version !== 'string' || !versionPattern.test(version)) {
    return `not a version: ${JSON.stringify(version)}`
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
}
