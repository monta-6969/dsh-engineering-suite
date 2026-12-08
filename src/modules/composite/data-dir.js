/**
 * Where this profile keeps its prompt file.
 *
 * The Host process does not inherit `DSH_PROFILE_DIR` / `DSH_HOME` from the
 * launcher — those reach *shell calls* through `ctx.shellEnv`, whose `list()` only
 * enumerates bin values for contributors and deliberately omits the built-in
 * profile variables (see `dsh-shell-env`'s `list()`, and its own TODO about it), so
 * there is no value to read there. A naive `process.env` lookup once fell back to
 * the OS temp directory: data that disappears on reboot and is shared by every
 * profile. This module therefore resolves the directory from the strongest live
 * evidence first and reports which step won, so the settings page footer and the
 * log can show it:
 *
 *   1. `ctx.get('profileContext').dir` — the facts of the profile this Host is
 *      actually running. Authoritative, and needs no environment variable.
 *   2. `DSH_PROFILE_DIR` in the process environment (a non-Desktop launch).
 *   3. The profile directory that contains this plugin *and* declares its bundle.
 *      This is what a linked local install looks like. Several profiles can
 *      resolve the package through a shared `node_modules`, so the bundled
 *      declaration is what separates the live profile from its look-alikes; ties
 *      are broken deterministically (an existing store first, then by name).
 *   4. `<home>/profiles/<DSH_PROFILE or desktop>`, with `home` from `DSH_HOME`
 *      when set and `~/.dsh` otherwise.
 *   5. `<package>/data` — stable and writable even in an unlinked layout.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Directory holding `index.js`, `assets/`, … (the source tree for a linked install). */
export const PACKAGE_DIR = path.dirname(fileURLToPath(import.meta.url))

/** Package names this plugin may be installed under (unified suite + legacy standalone). */
const SELF_PACKAGES = ['dsh-engineering-suite', 'dsh-composite-preset']
const SELF_DIRS = [
  'dsh-engineering-suite',
  path.join('@local', 'dsh-engineering-suite'),
  'dsh-composite-preset',
  path.join('@local', 'dsh-composite-preset'),
]

/** The subdirectory this plugin owns inside a profile. */
const STORE_DIR = 'composite-prompt'

/** @param {unknown} value @returns {string} */
const clean = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * Whether a profile's manifest selects this bundle. Bridge profiles created by
 * other tooling resolve the package through a shared `node_modules` but do not
 * declare the bundle, so this is the signal that separates the live profile from
 * the look-alikes on a machine that has several.
 *
 * @param {string} profileDir
 * @returns {boolean}
 */
function declaresBundle(profileDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
    const bundles = manifest?.dsh?.profile?.bundles
    return Array.isArray(bundles) && SELF_PACKAGES.some((pkg) => bundles.includes(pkg))
  } catch {
    return false
  }
}

/**
 * The directory this Host process is running under, straight from the Host's own
 * profile facts. Absent on a bare `node` run, which is why the chain continues.
 *
 * @param {{ get?: (name: string) => any }} ctx
 * @returns {string}
 */
function profileContextDir(ctx) {
  try {
    const facts = ctx?.get?.('profileContext')
    const dir = clean(facts?.dir)
    if (dir.length === 0) return ''
    return fs.statSync(dir).isDirectory() ? dir : ''
  } catch {
    return ''
  }
}

/**
 * Pick one profile among the candidates, deterministically.
 *
 * A tie means the user enabled this bundle in more than one profile. Prefer a
 * profile that already has a store (so an existing install keeps its data), then
 * the lexicographically first name: stable across runs, never a random winner and
 * never a silent fall-through to the package directory.
 *
 * @param {string[]} candidates
 * @returns {string | undefined}
 */
function pick(candidates) {
  if (candidates.length === 0) return undefined
  const sorted = [...candidates].sort((left, right) => left.localeCompare(right))
  const withStore = sorted.find((dir) => fs.existsSync(path.join(dir, STORE_DIR, 'prompt.json')))
  return withStore ?? sorted[0]
}

/**
 * The profile directory that has this plugin installed *and* declares its bundle.
 * @param {string} home - `DSH_HOME` candidate.
 * @returns {string | undefined}
 */
function profileBySelf(home) {
  const root = path.join(home, 'profiles')
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  const installed = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(root, entry.name)
    try {
      if (SELF_DIRS.some((rel) => fs.existsSync(path.join(candidate, 'node_modules', rel)))) installed.push(candidate)
    } catch {
      /* unreadable entry, skip */
    }
  }
  const declared = installed.filter(declaresBundle)
  if (declared.length > 0) return pick(declared)
  // Nothing declares the bundle: only trust a single install, never guess between several.
  return installed.length === 1 ? installed[0] : undefined
}

/**
 * Resolve the store directory.
 * @param {{ get?: (name: string) => any }} [ctx]
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [options]
 * @returns {{ dir: string, source: string }}
 */
export function resolveDataDir(ctx = {}, options = {}) {
  const env = options.env ?? process.env
  // `clean()` returns '' (not undefined) for a missing variable, so a `??` here
  // would keep the empty string and join paths against the process cwd.
  const envHome = clean(env.DSH_HOME)
  const home = clean(options.home) || (envHome.length > 0 ? envHome : path.join(os.homedir(), '.dsh'))

  const fromContext = profileContextDir(ctx)
  if (fromContext.length > 0) return { dir: path.join(fromContext, STORE_DIR), source: 'profile:context' }

  const fromEnv = clean(env.DSH_PROFILE_DIR)
  if (fromEnv.length > 0) return { dir: path.join(fromEnv, STORE_DIR), source: 'env:DSH_PROFILE_DIR' }

  const self = profileBySelf(home)
  if (self !== undefined) return { dir: path.join(self, STORE_DIR), source: 'profile:self-install' }

  if (clean(env.DSH_HOME).length > 0 || fs.existsSync(path.join(home, 'profiles'))) {
    const profile = clean(env.DSH_PROFILE) || 'desktop'
    return { dir: path.join(home, 'profiles', profile, STORE_DIR), source: 'home:profiles' }
  }

  return { dir: path.join(PACKAGE_DIR, 'data'), source: 'package:data' }
}

export default { PACKAGE_DIR, resolveDataDir }
