// F1 regression: under Cordis 4.2.1, `connection.admit()` reads
// `connection.authentication` through the context that read `connection`.
// The browser gate plugins must therefore declare that nested dependency;
// otherwise hostRejection() catches the throw and fails closed to 403.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { inject as freecadInject } from '../src/modules/freecad/index.js'
import { inject as swPreviewInject } from '../src/modules/sw/preview/index.js'

const here = path.dirname(fileURLToPath(import.meta.url))

// Root apply() only mounts child plugins; it never calls hostRejection itself.
// Cordis resolves each child's inject from its own module, so these are the two
// contexts that actually run the gate and must declare the nested service.
const gatePlugins = [
  ['sw-3d-preview', swPreviewInject],
  ['freecad-draft', freecadInject],
]

test('F1: browser gate plugins inject connection.authentication for admit()', () => {
  for (const [name, inject] of gatePlugins) {
    assert.ok(Array.isArray(inject), `${name}: inject must be an array`)
    assert.ok(inject.includes('webServer'), `${name}: missing webServer`)
    assert.ok(inject.includes('connection'), `${name}: missing connection`)
    assert.ok(
      inject.includes('connection.authentication'),
      `${name}: connection.authentication is required for Cordis 4.2.1 connection.admit(); without it hostRejection() throws and turns every browser request into 403`,
    )
  }
})

/** The installed DSH runtime, when tests are run inside DSH or its default Windows install exists. */
function findHostRuntime() {
  const exe = process.env.DSH_NODE_EXECUTABLE
  const install = process.env.DSH_INSTALL_DIR
  // Plain Node cannot stat files inside app.asar, so existence of the install
  // path is checked by the child (which runs as Electron's Node). Only the
  // executable is checked here.
  if (exe && install && fs.existsSync(exe)) return { exe, install }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const fallbackExe = path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe')
    const fallbackInstall = path.join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    if (fs.existsSync(fallbackExe)) return { exe: fallbackExe, install: fallbackInstall }
  }
  return null
}

const hostRuntime = findHostRuntime()

test(
  'F1: real Cordis + HostConnectionService admits signed-in browsers (401 unauth / 200 signed in)',
  { skip: hostRuntime ? false : 'DSH runtime not available in this environment' },
  () => {
    const helper = path.join(here, 'helpers', 'f1-real-host-gate.mjs')
    const child = spawnSync(hostRuntime.exe, [helper], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        F1_REAL_HOST_CHILD: '1',
        DSH_NODE_EXECUTABLE: hostRuntime.exe,
        DSH_INSTALL_DIR: hostRuntime.install,
      },
      timeout: 120_000,
      windowsHide: true,
    })
    const output = `status=${child.status} signal=${child.signal ?? ''}\nstdout:\n${child.stdout ?? ''}\nstderr:\n${child.stderr ?? ''}`
    if (child.error) throw child.error
    assert.equal(child.status, 0, `real-host helper failed\n${output}`)
    const sentinel = 'F1_RESULT '
    const line = String(child.stdout).split(/\r?\n/).find((entry) => entry.startsWith(sentinel))
    assert.ok(line, `real-host helper produced no F1_RESULT line\n${output}`)
    const result = JSON.parse(line.slice(sentinel.length))
    assert.equal(result.ok, true, `real-host helper error: ${result.error ?? ''}\n${output}`)
    // The report records the exact host versions; keep this test tolerant of
    // later DSH upgrades, where the same nested-inject contract still applies.
    assert.match(result.versions.cordis, /^\d+\.\d+\.\d+/)
    assert.match(result.versions.clientConnection, /^\d+\.\d+\.\d+/)
    assert.ok(result.routeCount >= 15, `root must mount sw-preview (8) and freecad-draft (7), got ${result.routeCount}`)

    // A signed-out browser reaches the handler gate and gets the host's 401,
    // not the old catch-all 403 caused by the missing nested inject.
    assert.deepEqual(result.swPing, { status: 401, body: '' })

    // freecad maps any rejected host gate to its own 403; with a credential the
    // real gate + real auth registry must admit, and the state handler returns 200.
    assert.equal(result.freecadAuthenticated.status, 200, JSON.stringify(result.freecadAuthenticated))
    const state = JSON.parse(result.freecadAuthenticated.body)
    assert.equal(state.ok, true)
    assert.equal(state.empty, true)
    assert.notEqual(result.freecadUnauthenticated.status, 200, 'unauthenticated freecad request must stay fenced')
  },
)
