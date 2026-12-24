// Real-host regression probe for F1 (browser routes fail closed to 403).
//
// The parent test launches this file with ELECTRON_RUN_AS_NODE=1 so the
// installed app.asar packages can be imported in place: Cordis 4.2.1 and
// HostConnectionService 0.3.0-rc.4 are the real services, while only the
// webServer route collector and the credential provider are test doubles.
// It mounts the real package entry (root -> sw-preview + freecad-draft) and
// calls the registered HTTP handlers exactly as the WebServer would.
//
// If a bare `node --test` discovers this helper directly, it exits quietly;
// the parent sets F1_REAL_HOST_CHILD=1 and expects one F1_RESULT line.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (process.env.F1_REAL_HOST_CHILD !== '1') process.exit(0)

const repo = fileURLToPath(new URL('../../', import.meta.url))
const hostBase = path.resolve(process.env.DSH_INSTALL_DIR ?? '', '..')
const fromHost = (relative) => pathToFileURL(path.join(hostBase, relative)).href
const versionOf = (relative) => JSON.parse(fs.readFileSync(path.join(hostBase, relative, 'package.json'), 'utf8')).version

const { Context } = await import(fromHost('cordis/lib/index.js'))
const { HostConnectionService, ConnectionAuthentication } = await import(fromHost('dsh-client-connection/lib/index.js'))
const swPreview = await import(pathToFileURL(path.join(repo, 'src/modules/sw/preview/index.js')).href)
const freecad = await import(pathToFileURL(path.join(repo, 'src/modules/freecad/index.js')).href)
const suiteRoot = await import(pathToFileURL(path.join(repo, 'src/index.js')).href)

const COOKIE = 'suite-f1-login'
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Collect routes the way DSH's WebServer would, without opening a port. */
async function makeHost(routes) {
  const root = new Context()
  await root.plugin({
    name: 'f1-fake-webserver',
    apply(ctx) {
      ctx.provide('webServer', {
        host: '127.0.0.1',
        protocol: 'http:',
        port: 65118,
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      })
    },
  })
  await root.plugin({ name: 'f1-connection-auth', apply(ctx) { new ConnectionAuthentication(ctx) } })
  // One fake credential provider, held by the real registry and host gate.
  const peer = { signal: new AbortController().signal }
  await root.plugin({
    name: 'f1-connection-service',
    inject: ['connection.authentication', 'webServer'],
    apply(ctx) {
      const connection = new HostConnectionService(ctx, [])
      connection.authentication.register({
        authenticate(request) {
          return request.headers.cookie === COOKIE ? peer : undefined
        },
      })
    },
  })
  return root
}

async function callRoute(routes, url, headers = {}) {
  const pathname = new URL(url, 'http://127.0.0.1').pathname
  const route = routes.get(pathname)
  if (!route) throw new Error(`route not registered: ${pathname}`)
  const request = {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1:65118', origin: 'http://127.0.0.1:65118', ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  }
  let status = 0
  let body = ''
  const response = {
    writeHead(code) { status = code },
    setHeader() {},
    end(chunk) { if (chunk) body += chunk },
  }
  await route.handler(request, response)
  return { status, body }
}

async function run() {
  const routes = new Map()
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-f1-real-host-'))
  const root = await makeHost(routes)
  try {
    await root.plugin(suiteRoot, { freecad: { enabled: true, boardDir: tempDir, autoOpen: false } })
    await wait(250)
    return {
      ok: true,
      versions: {
        cordis: versionOf('cordis'),
        clientConnection: versionOf('dsh-client-connection'),
      },
      inject: { root: suiteRoot.inject, swPreview: swPreview.inject, freecad: freecad.inject },
      routeCount: routes.size,
      // Anonymous browser route: old code threw in admit() -> 403; fixed -> 401.
      swPing: await callRoute(routes, '/sw3d/ping'),
      // freecad maps any host rejection to its own 403 body. A request the real
      // gate + real registry admit must get past both fences to the actual handler.
      freecadUnauthenticated: await callRoute(routes, '/api/freecad-draft/state'),
      freecadAuthenticated: await callRoute(routes, '/api/freecad-draft/state', { cookie: COOKIE }),
    }
  } finally {
    await root.fiber.dispose()
    await wait(150)
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

try {
  process.stdout.write(`F1_RESULT ${JSON.stringify(await run())}\n`)
} catch (error) {
  process.stdout.write(`F1_RESULT ${JSON.stringify({ ok: false, error: String(error?.stack ?? error) })}\n`)
  process.exitCode = 1
}
