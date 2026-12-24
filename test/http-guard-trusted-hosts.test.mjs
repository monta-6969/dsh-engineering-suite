// F4 regression: the shared second fence used to accept loopback authorities
// only. DSH 0.3.0-rc.4's source policy (`isTrustedApiRequest`, applied inside
// `connection.admit`) also accepts `trustedHosts` and the listener's bind IP.
// A host-admitted request for such an authority is legitimate; re-checking it
// against a hard-coded loopback set turned every `--host <LAN-IP>` /
// `--trusted-host <name>` deployment into 403 on the freecad routes.
//
// The fix keeps `hostRejection()` first, keeps Origin / cross-site / credential
// enforcement in the host, and only falls back to the loopback+same-origin
// fence when no host admission service exists (offline/test contexts).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkLoopbackAccess, hostRejection, isTrustedLoopback } from '../src/shared/http-guard.js'

const here = path.dirname(fileURLToPath(import.meta.url))

const loopbackRequest = {
  socket: { remoteAddress: '127.0.0.1' },
  headers: { host: '127.0.0.1:65118', origin: 'http://127.0.0.1:65118' },
}
const trustedRequest = {
  socket: { remoteAddress: '192.168.1.50' },
  headers: { host: 'suite.lan:65118', origin: 'http://suite.lan:65118' },
}
const bindAddressRequest = {
  socket: { remoteAddress: '192.168.1.50' },
  headers: { host: '192.168.1.10:65118', origin: 'http://192.168.1.10:65118' },
}
const foreignOriginRequest = {
  socket: { remoteAddress: '192.168.1.50' },
  headers: { host: 'suite.lan:65118', origin: 'https://evil.example' },
}

test('F4: host admission leads; trustedHosts/bind authorities are not re-fenced as loopback', () => {
  // A stand-in for the real host policy: accepts the deployment's declared
  // authority or its bind address, refuses everything else.
  const admittedHosts = []
  const hostCtx = {
    connection: {
      admit(request) {
        admittedHosts.push(request.headers.host)
        const allowed = ['suite.lan:65118', '192.168.1.10:65118', '127.0.0.1:65118']
        const origin = request.headers.origin
        const sameOrigin = origin === undefined || origin === `http://${request.headers.host}`
        return allowed.includes(request.headers.host) && sameOrigin ? { peer: {} } : { rejection: 403 }
      },
    },
  }

  assert.equal(checkLoopbackAccess(hostCtx, loopbackRequest), undefined)
  assert.equal(checkLoopbackAccess(hostCtx, trustedRequest), undefined)
  assert.equal(checkLoopbackAccess(hostCtx, bindAddressRequest), undefined)
  assert.equal(checkLoopbackAccess(hostCtx, foreignOriginRequest), 403)
  assert.deepEqual(admittedHosts, [
    '127.0.0.1:65118',
    'suite.lan:65118',
    '192.168.1.10:65118',
    'suite.lan:65118',
  ])

  // hostRejection stays first: a host 401/403 is passed through unchanged even
  // for a loopback request, so the loopback fallback can never pre-empt it.
  const deniedCtx = { connection: { admit: () => ({ rejection: 401 }) } }
  assert.equal(hostRejection(deniedCtx, loopbackRequest), 401)
  assert.equal(checkLoopbackAccess(deniedCtx, loopbackRequest), 401)
  assert.equal(checkLoopbackAccess(deniedCtx, trustedRequest), 401)

  // Origin / Host checks are still enforced by the host authority. The helper
  // itself never bypasses a rejection (and a legacy requestRejection host is
  // treated the same way).
  const legacyDenied = { connection: { requestRejection: () => 403 } }
  assert.equal(checkLoopbackAccess(legacyDenied, trustedRequest), 403)
})

test('F4: without a host admission service the fallback remains loopback + same-origin only', () => {
  // Offline/test contexts have no ctx.connection; they keep the old strict fence.
  assert.equal(checkLoopbackAccess({}, loopbackRequest), undefined)
  assert.equal(checkLoopbackAccess({}, trustedRequest), 403)
  assert.equal(checkLoopbackAccess({}, bindAddressRequest), 403)

  // The loopback fence itself is unchanged: foreign Origin still refused,
  // missing/invalid Origin is refused only when present and non-matching.
  assert.equal(isTrustedLoopback(loopbackRequest), true)
  assert.equal(isTrustedLoopback(foreignOriginRequest), false)
  assert.equal(isTrustedLoopback({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:65118', origin: 'null' } }), false)
  assert.equal(isTrustedLoopback({ socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'evil.example:65118', origin: 'http://evil.example:65118' } }), false)
  assert.equal(checkLoopbackAccess({}, { socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:65118', origin: 'https://evil.example' } }), 403)
})

/** The installed DSH runtime, when tests are run inside DSH or its default Windows install exists. */
function findHostRuntime() {
  const exe = process.env.DSH_NODE_EXECUTABLE
  const install = process.env.DSH_INSTALL_DIR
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
  'F4: real Cordis + HostConnectionService admits trustedHosts/bind-IP browsers and keeps Origin/auth fences',
  { skip: hostRuntime ? false : 'DSH runtime not available in this environment' },
  () => {
    const helper = path.join(here, 'helpers', 'f4-real-host-trusted.mjs')
    const child = spawnSync(hostRuntime.exe, [helper], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        F4_REAL_HOST_CHILD: '1',
        DSH_NODE_EXECUTABLE: hostRuntime.exe,
        DSH_INSTALL_DIR: hostRuntime.install,
      },
      timeout: 120_000,
      windowsHide: true,
    })
    const output = `status=${child.status} signal=${child.signal ?? ''}\nstdout:\n${child.stdout ?? ''}\nstderr:\n${child.stderr ?? ''}`
    if (child.error) throw child.error
    assert.equal(child.status, 0, `real-host helper failed\n${output}`)
    const sentinel = 'F4_RESULT '
    const line = String(child.stdout).split(/\r?\n/).find((entry) => entry.startsWith(sentinel))
    assert.ok(line, `real-host helper produced no F4_RESULT line\n${output}`)
    const result = JSON.parse(line.slice(sentinel.length))
    assert.equal(result.ok, true, `real-host helper error: ${result.error ?? ''}\n${output}`)
    assert.match(result.versions.cordis, /^\d+\.\d+\.\d+/)
    assert.match(result.versions.clientConnection, /^\d+\.\d+\.\d+/)
    assert.ok(result.routeCount >= 15, `root must mount sw-preview (8) and freecad-draft (7), got ${result.routeCount}`)

    const { results } = result
    // F1 must stay fixed: signed-out loopback browser gets the host's 401.
    assert.deepEqual(results.swPingLoopbackUnauthenticated, { status: 401, bodyLength: 0 })

    // sw3d routes were already aligned with the host; keep them that way for
    // declared trusted authorities and the bind address.
    for (const key of ['swThreeTrusted', 'swThreeBindAddress']) {
      assert.equal(results[key].status, 200, `${key}: ${JSON.stringify(results[key])}`)
    }

    // freecad's second fence used to reject these legitimate authorities (403).
    for (const key of ['freecadLoopback', 'freecadTrusted', 'freecadBindAddress']) {
      assert.equal(results[key].status, 200, `${key} must pass the real host admission: ${JSON.stringify(results[key])}`)
    }

    // Security fences stay: foreign Origin, cross-site fetch, untrusted Host,
    // and missing credentials are all refused.
    for (const key of [
      'swThreeTrustedCrossSite',
      'freecadTrustedForeignOrigin',
      'freecadTrustedCrossSite',
      'freecadUntrustedHost',
      'freecadTrustedNoCookie',
    ]) {
      assert.equal(results[key].status, 403, `${key} must stay rejected: ${JSON.stringify(results[key])}`)
    }
  },
)
