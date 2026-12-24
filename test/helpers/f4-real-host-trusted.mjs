// Real-host regression probe for F4 (loopback second fence vs DSH trustedHosts).
//
// The parent test launches this file with ELECTRON_RUN_AS_NODE=1 so the
// installed app.asar packages can be imported in place: Cordis 4.2.1 and
// HostConnectionService 0.3.0-rc.4 are the real services. Only the webServer
// route collector and the credential provider are test doubles.
//
// The real HostConnectionService is constructed with `trustedHosts:
// ['suite.lan:65118']` and the fake WebServer binds `192.168.1.10` (the way
// `dsh web --host 192.168.1.10 --trusted-host suite.lan:65118` would). Requests
// then arrive through the real plugin handlers. The host admission must let
// those authorities in while still rejecting foreign origins, cross-site
// fetches, and untrusted Host headers.
//
// If a bare `node --test` discovers this helper directly, it exits quietly;
// the parent sets F4_REAL_HOST_CHILD=1 and expects one F4_RESULT line.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (process.env.F4_REAL_HOST_CHILD !== '1') process.exit(0)

const repo = fileURLToPath(new URL('../../', import.meta.url))
const hostBase = path.resolve(process.env.DSH_INSTALL_DIR ?? '', '..')
const fromHost = (relative) => pathToFileURL(path.join(hostBase, relative)).href
const versionOf = (relative) => JSON.parse(fs.readFileSync(path.join(hostBase, relative, 'package.json'), 'utf8')).version

const { Context } = await import(fromHost('cordis/lib/index.js'))
const { HostConnectionService, ConnectionAuthentication } = await import(fromHost('dsh-client-connection/lib/index.js'))
const suiteRoot = await import(pathToFileURL(path.join(repo, 'src/index.js')).href)

const COOKIE = 'suite-f4-login'
const TRUSTED_HOST = 'suite.lan:65118'
const BIND_HOST = '192.168.1.10'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Collect routes the way DSH's WebServer would, without opening a port. */
async function makeHost(routes) {
  const root = new Context()
  await root.plugin({
    name: 'f4-fake-webserver',
    apply(ctx) {
      ctx.provide('webServer', {
        // Same shape as dsh-host-webserver: the listener's bind address and protocol.
        host: BIND_HOST,
        protocol: 'http:',
        port: 65118,
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      })
    },
  })
  await root.plugin({ name: 'f4-connection-auth', apply(ctx) { new ConnectionAuthentication(ctx) } })
  // One fake credential provider, held by the real registry and host gate.
  const peer = { signal: new AbortController().signal }
  await root.plugin({
    name: 'f4-connection-service',
    inject: ['connection.authentication', 'webServer'],
    apply(ctx) {
      const connection = new HostConnectionService(ctx, [TRUSTED_HOST])
      connection.authentication.register({
        authenticate(request) {
          return request.headers.cookie === COOKIE ? peer : undefined
        },
      })
    },
  })
  return root
}

/**
 * Call one real route handler. `hop` describes the authority the client dialed:
 * `host`, optional `origin`, `remoteAddress` of the socket, and optional cookie.
 */
async function callRoute(routes, pathname, hop = {}) {
  const route = routes.get(pathname)
  if (!route) throw new Error(`route not registered: ${pathname}`)
  const headers = {
    host: hop.host ?? '127.0.0.1:65118',
    ...(hop.origin === undefined ? {} : { origin: hop.origin }),
    ...(hop.cookie === undefined ? {} : { cookie: hop.cookie }),
    ...(hop.headers ?? {}),
  }
  const request = {
    method: 'GET',
    url: pathname,
    headers,
    socket: { remoteAddress: hop.remoteAddress ?? '127.0.0.1' },
  }
  let status = 0
  let body = ''
  const response = {
    writeHead(code) { status = code },
    setHeader() {},
    end(chunk) { if (chunk) body += chunk },
  }
  await route.handler(request, response)
  return { status, bodyLength: body.length }
}

async function run() {
  const routes = new Map()
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-f4-real-host-'))
  const root = await makeHost(routes)
  try {
    await root.plugin(suiteRoot, { freecad: { enabled: true, boardDir: tempDir, autoOpen: false } })
    await wait(250)

    // Authorities the real host must accept: the configured trusted authority,
    // and the listener's own bind IP literal. `remoteAddress` is deliberately a
    // LAN address: DSH's source policy keys on Host/Origin, not the socket peer.
    const trusted = { host: TRUSTED_HOST, origin: `http://${TRUSTED_HOST}`, remoteAddress: '192.168.1.50' }
    const bindAddress = { host: `${BIND_HOST}:65118`, origin: `http://${BIND_HOST}:65118`, remoteAddress: '192.168.1.50' }
    const loopback = { host: '127.0.0.1:65118', origin: 'http://127.0.0.1:65118', remoteAddress: '127.0.0.1' }
    const evilHost = { host: 'evil.example:65118', origin: 'http://evil.example:65118', remoteAddress: '192.168.1.50' }

    const results = {}
    // F1 contract stays: a signed-out loopback browser gets the host's 401.
    results.swPingLoopbackUnauthenticated = await callRoute(routes, '/sw3d/ping', loopback)
    // sw3d routes (anonymous, own gate) with a trusted authority + credential.
    results.swThreeTrusted = await callRoute(routes, '/sw3d/three.js', { ...trusted, cookie: COOKIE })
    results.swThreeBindAddress = await callRoute(routes, '/sw3d/three.js', { ...bindAddress, cookie: COOKIE })
    results.swThreeTrustedCrossSite = await callRoute(routes, '/sw3d/three.js', {
      ...trusted,
      cookie: COOKIE,
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    // freecad routes (required auth at the WebServer, tested here through its handler).
    results.freecadLoopback = await callRoute(routes, '/api/freecad-draft/state', { ...loopback, cookie: COOKIE })
    results.freecadTrusted = await callRoute(routes, '/api/freecad-draft/state', { ...trusted, cookie: COOKIE })
    results.freecadBindAddress = await callRoute(routes, '/api/freecad-draft/state', { ...bindAddress, cookie: COOKIE })
    // Still refused: foreign origin, cross-site marker, untrusted Host, no credential.
    results.freecadTrustedForeignOrigin = await callRoute(routes, '/api/freecad-draft/state', {
      ...trusted,
      origin: 'https://evil.example',
      cookie: COOKIE,
    })
    results.freecadTrustedCrossSite = await callRoute(routes, '/api/freecad-draft/state', {
      ...trusted,
      cookie: COOKIE,
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    results.freecadUntrustedHost = await callRoute(routes, '/api/freecad-draft/state', { ...evilHost, cookie: COOKIE })
    results.freecadTrustedNoCookie = await callRoute(routes, '/api/freecad-draft/state', trusted)

    return {
      ok: true,
      versions: {
        cordis: versionOf('cordis'),
        clientConnection: versionOf('dsh-client-connection'),
      },
      trustedHost: TRUSTED_HOST,
      bindHost: BIND_HOST,
      routeCount: routes.size,
      results,
    }
  } finally {
    await root.fiber.dispose()
    await wait(150)
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

try {
  process.stdout.write(`F4_RESULT ${JSON.stringify(await run())}\n`)
} catch (error) {
  process.stdout.write(`F4_RESULT ${JSON.stringify({ ok: false, error: String(error?.stack ?? error) })}\n`)
  process.exitCode = 1
}
