// The guard of scripts/release.sh: which version each release task may make.
// Run it with: node --test scripts/release-guard.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { refusal } from './release-guard.mjs'

test('minor takes X.Y.0, a major included', () => {
  assert.equal(refusal('minor', '2.3.0'), null)
  assert.equal(refusal('minor', '3.0.0'), null)
  assert.equal(refusal('minor', '12.10.0'), null)
})

test('minor refuses a patch and a prerelease', () => {
  assert.match(refusal('minor', '2.3.1'), /release:patch/)
  assert.match(refusal('minor', '2.3.0-next.1'), /release:patch/)
  assert.match(refusal('minor', '2.10.5'), /release:patch/)
})

test('patch takes a patch and a prerelease', () => {
  assert.equal(refusal('patch', '2.3.1'), null)
  assert.equal(refusal('patch', '2.3.10'), null)
  assert.equal(refusal('patch', '2.3.1-next.0'), null)
  assert.equal(refusal('patch', '2.3.0-next.1'), null)
  assert.equal(refusal('patch', '2.10.0-next.0'), null)
})

test('patch refuses X.Y.0 without a prerelease part, a major included', () => {
  assert.match(refusal('patch', '2.3.0'), /release:minor/)
  assert.match(refusal('patch', '3.0.0'), /release:minor/)
})

test('no release to make, or no version, is refused by both', () => {
  assert.ok(refusal('minor', 'none'))
  assert.ok(refusal('patch', 'none'))
  assert.ok(refusal('minor', ''))
  assert.ok(refusal('patch', 'v2.3.0'))
  assert.ok(refusal('patch', '2.3'))
})

test('an unknown mode is refused', () => {
  assert.ok(refusal('major', '3.0.0'))
  assert.ok(refusal(undefined, '2.3.1'))
})
