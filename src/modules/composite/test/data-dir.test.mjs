import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PACKAGE_DIR, resolveDataDir } from '../data-dir.js'

/** Make `<home>/profiles/<profile>/node_modules/dsh-composite-preset` exist. */
function fakeProfile(home, profile, { declares = false } = {}) {
  const dir = path.join(home, 'profiles', profile)
  fs.mkdirSync(path.join(dir, 'node_modules', '@local', 'dsh-composite-preset'), { recursive: true })
  if (declares) {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: `dsh-profile-${profile}`, dsh: { profile: { bundles: ['dsh-composite-preset'] } } }),
      'utf8',
    )
  }
  return dir
}

test('a launch that exports DSH_PROFILE_DIR wins', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const profile = fakeProfile(home, 'desktop')
  const resolved = resolveDataDir({}, { env: { DSH_PROFILE_DIR: profile }, home })
  assert.equal(resolved.source, 'env:DSH_PROFILE_DIR')
  assert.equal(resolved.dir, path.join(profile, 'composite-prompt'))
})

test('a Host process without the environment still finds its own profile', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const profile = fakeProfile(home, 'desktop', { declares: true })
  // A bridge profile that resolves the package through a shared node_modules but
  // does not select this bundle must not win.
  fakeProfile(home, 'bridge-other', { declares: false })
  const resolved = resolveDataDir({}, { env: {}, home })
  assert.equal(resolved.source, 'profile:self-install')
  assert.equal(resolved.dir, path.join(profile, 'composite-prompt'))
})

test('the live profile context wins over the environment', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const live = fakeProfile(home, 'desktop', { declares: true })
  const other = path.join(home, 'from-env')
  fs.mkdirSync(other, { recursive: true })
  const ctx = { get: (name) => (name === 'profileContext' ? { dir: live } : undefined) }
  const resolved = resolveDataDir(ctx, { env: { DSH_PROFILE_DIR: other }, home })
  assert.equal(resolved.source, 'profile:context')
  assert.equal(resolved.dir, path.join(live, 'composite-prompt'))
})

test('a profileContext that is not a directory is ignored', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const profile = fakeProfile(home, 'desktop', { declares: true })
  const ctx = { get: (name) => (name === 'profileContext' ? { dir: path.join(home, 'gone') } : undefined) }
  const resolved = resolveDataDir(ctx, { env: {}, home })
  assert.equal(resolved.source, 'profile:self-install')
  assert.equal(resolved.dir, path.join(profile, 'composite-prompt'))
})

test('two profiles that both declare the bundle resolve deterministically', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const alpha = fakeProfile(home, 'alpha', { declares: true })
  const beta = fakeProfile(home, 'beta', { declares: true })
  const first = resolveDataDir({}, { env: {}, home })
  const second = resolveDataDir({}, { env: {}, home })
  assert.equal(first.source, 'profile:self-install')
  assert.equal(first.dir, path.join(alpha, 'composite-prompt'))
  assert.deepEqual(second, first)
  // A store that already exists keeps winning, even when another name sorts first.
  fs.mkdirSync(path.join(beta, 'composite-prompt'), { recursive: true })
  fs.writeFileSync(path.join(beta, 'composite-prompt', 'prompt.json'), '{}', 'utf8')
  const third = resolveDataDir({}, { env: {}, home })
  assert.equal(third.dir, path.join(beta, 'composite-prompt'))
})

test('nothing available at all falls back to a directory inside the package', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const resolved = resolveDataDir({}, { env: {}, home })
  assert.equal(resolved.source, 'package:data')
  assert.equal(resolved.dir, path.join(PACKAGE_DIR, 'data'))
})

test('DSH_HOME without DSH_PROFILE_DIR still lands under profiles/', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-home-'))
  const resolved = resolveDataDir({}, { env: { DSH_HOME: home, DSH_PROFILE: 'work' }, home })
  assert.equal(resolved.source, 'home:profiles')
  assert.equal(resolved.dir, path.join(home, 'profiles', 'work', 'composite-prompt'))
})
