// C7 + S6 regression for the sw3d preview external-token bypass.
//
// C7: `/sw3d/mesh` and `/sw3d/resolve` were classified as `read`, but both
// write state: mesh builds/persists the S3DM cache, resolve succeeds through
// `rememberResolvedPath()` which rewrites recent.json. `read` promises "只读、
// 不落盘", so a read-only external token must not be able to reach them.
//
// S6: an extToken containing internal whitespace or a comma can never be sent
// as a Bearer credential (`readBearerToken` rejects ambiguous headers), yet the
// config used to stay enabled and just log a warning. It must fail closed.
import assert from 'node:assert/strict'
import test from 'node:test'
import { FALLBACK_SCOPE, ROUTE_SCOPES, apply, scopeForRoute } from '../src/modules/sw/preview/index.js'
import {
  MIN_TOKEN_LENGTH,
  readBearerToken,
  resolveExternalAuth,
  validateExtConfig,
} from '../src/modules/sw/preview/lib/ext-token.js'

const TOKEN = 's'.repeat(Math.max(32, MIN_TOKEN_LENGTH))

test('C7: ext-token scope table marks every route that writes as write', () => {
  // Truly read-only (no disk writes).
  for (const route of ['/sw3d/ping', '/sw3d/three.js', '/sw3d/sketches']) {
    assert.equal(scopeForRoute(route, 'GET'), 'read', `${route} is read-only`)
  }
  // GET /sw3d/annotation only lists, POST may upsert annotations.jsonl.
  assert.equal(scopeForRoute('/sw3d/annotation', 'GET'), 'read')
  assert.equal(scopeForRoute('/sw3d/annotation', 'POST'), 'write')
  assert.equal(scopeForRoute('/sw3d/annotation'), 'write', 'method omitted must fall back to the strictest scope')

  // /sw3d/mesh writes the S3DM cache; /sw3d/resolve rewrites the recent-path
  // index via rememberResolvedPath(). Both are GETs but not read-only.
  assert.equal(scopeForRoute('/sw3d/mesh', 'GET'), 'write')
  assert.equal(scopeForRoute('/sw3d/resolve', 'GET'), 'write')
  assert.equal(ROUTE_SCOPES['/sw3d/mesh'], 'write')
  assert.equal(ROUTE_SCOPES['/sw3d/resolve'], 'write')

  // Routes that write a handoff/screenshot are write for every method.
  for (const route of ['/sw3d/handoff', '/sw3d/snapshot']) {
    assert.equal(scopeForRoute(route, 'GET'), 'write')
    assert.equal(scopeForRoute(route, 'POST'), 'write')
  }

  // Unknown routes/methods stay fail-closed.
  assert.equal(FALLBACK_SCOPE, 'write')
  assert.equal(scopeForRoute('/sw3d/does-not-exist', 'GET'), 'write')
})

/** Mount the real preview plugin against a fake WebServer + a host gate that denies browsers. */
function mount(config) {
  const routes = new Map()
  const ctx = {
    effect(fn) {
      const out = fn()
      return () => { if (typeof out === 'function') out() }
    },
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    // Every browser-style request is rejected by the host; only the external
    // token bypass can authorize. (This is the documented non-browser path.)
    connection: { admit: () => ({ rejection: 401 }) },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  }
  apply(ctx, config)
  return routes
}

async function call(routes, pathname, headers = {}) {
  const route = routes.get(pathname)
  assert.ok(route, `route not registered: ${pathname}`)
  const request = {
    method: 'GET',
    url: pathname,
    headers: {
      host: '127.0.0.1:65118',
      origin: 'http://127.0.0.1:65118',
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1' },
  }
  let status = 0
  let body = ''
  const response = {
    writeHead(code) { status = code; return this },
    setHeader() {},
    end(chunk) { if (chunk) body += chunk },
  }
  await route.handler(request, response)
  return { status, body }
}

test('C7: read-scoped ext token cannot reach /sw3d/mesh or /sw3d/resolve; write scope can', async () => {
  const bearer = { authorization: `Bearer ${TOKEN}` }
  const readRoutes = mount({ extToken: TOKEN, extTokenScopes: ['read'] })
  const writeRoutes = mount({ extToken: TOKEN, extTokenScopes: ['write'] })

  // Sanity: the read token still authorizes a genuinely read-only route.
  assert.equal((await call(readRoutes, '/sw3d/three.js', bearer)).status, 200)

  // A read token must be treated like no credential (401), not reach the
  // handler. Before the fix these returned 400 (scope was 'read', so the
  // request passed allowTrusted and only the handler's missing-path check ran).
  for (const pathname of ['/sw3d/mesh', '/sw3d/resolve']) {
    assert.equal((await call(readRoutes, pathname, bearer)).status, 401, `${pathname} must require write scope`)
    // No token at all: same rejection, and no hint about token/scope state in the body.
    const anonymous = await call(readRoutes, pathname)
    assert.equal(anonymous.status, 401)
    assert.equal(anonymous.body, '')
  }

  // With write scope the bypass authorizes and the real handler runs. Omitting
  // `path` makes the handler answer 400 BAD_REQUEST, which proves we got past
  // the trust gate without touching the filesystem.
  for (const pathname of ['/sw3d/mesh', '/sw3d/resolve']) {
    const response = await call(writeRoutes, pathname, bearer)
    assert.equal(response.status, 400, `${pathname} must be reachable with write scope`)
    assert.equal(JSON.parse(response.body).code, 'BAD_REQUEST')
  }
})

test('S6: extToken with internal whitespace or comma fails closed (disabled, no scopes)', () => {
  const badTokens = [
    `${'a'.repeat(16)} ${'b'.repeat(16)}`,
    `${'a'.repeat(16)}\t${'b'.repeat(16)}`,
    `${'a'.repeat(16)},${'b'.repeat(16)}`,
    `${'a'.repeat(16)}\n${'b'.repeat(16)}`,
  ]
  for (const bad of badTokens) {
    const auth = resolveExternalAuth({ extToken: bad, extTokenScopes: ['read', 'write'] })
    assert.equal(auth.enabled, false, `unsendable token must not enable the bypass: ${JSON.stringify(bad)}`)
    assert.equal(auth.token, '')
    assert.deepEqual(auth.scopes, [])
    assert.ok(
      auth.problems.some((problem) => /空白|逗号/.test(problem) && /关闭/.test(problem)),
      `expected a fail-closed diagnostic, got: ${JSON.stringify(auth.problems)}`,
    )
    // The Config validator applies the same rule, so the normalized config
    // never carries a token that cannot be used.
    assert.equal(validateExtConfig({ extToken: bad, extTokenScopes: ['read', 'write'] }).value.extToken, '')
  }

  // A valid token (no internal whitespace/comma) is still enabled, and the
  // default scope remains the least-privileged read.
  const good = resolveExternalAuth({ extToken: TOKEN })
  assert.equal(good.enabled, true)
  assert.equal(good.token, TOKEN)
  assert.deepEqual(good.scopes, ['read'])
  assert.equal(validateExtConfig({ extToken: TOKEN }).value.extToken, TOKEN)

  // readBearerToken independently rejects the comma header ambiguity; the
  // fail-closed config check is what stops the unusable secret from enabling.
  assert.equal(readBearerToken({ headers: { authorization: `Bearer ${'a'.repeat(16)} ${'b'.repeat(16)}` } }), null)
  assert.equal(readBearerToken({ headers: { authorization: `Bearer ${'a'.repeat(16)},${'b'.repeat(16)}` } }), null)
})
