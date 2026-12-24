/**
 * 统一宿主 HTTP 信任栅栏与 JSON 响应辅助。
 *
 * 供 modules/composite、modules/freecad、modules/sw/preview 三套同源路由共用，
 * 消除跨插件重复实现的环回与 Origin 校验逻辑。
 */

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

/**
 * 从 Host / Authority 头提取纯主机名（支持 IPv6 `[::1]:port`）。
 * @param {unknown} authority
 * @returns {string}
 */
export function hostnameOf(authority) {
  const value = String(authority ?? '').trim()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? value : value.slice(1, end).toLowerCase()
  }
  const colon = value.indexOf(':')
  return (colon === -1 ? value : value.slice(0, colon)).toLowerCase()
}

/**
 * 第一道准入栅栏：询问 DSH 宿主的连接准入。
 *
 * 0.2.2-rc.2 起 `Connection` 用 `admit(request)` 取代了 `requestRejection(request)`
 * （见升级指南 `connection-page-peer`）：前者同步返回 `{ peer }` 或 `{ rejection: 401|403|503 }`，
 * 并在凭据之前先做 Host / Origin 来源校验。这里两种宿主都兼容：
 * 有 `admit` 就走 `admit`，只剩旧方法时才退回旧的 `requestRejection`。
 * 返回状态码表示拒绝，`undefined` 表示放行或宿主未提供该服务。
 * @param {any} ctx
 * @param {import('node:http').IncomingMessage} request
 * @returns {number | undefined}
 */
export function hostRejection(ctx, request) {
  const connection = ctx?.connection ?? ctx?.get?.('connection')
  if (!connection) return undefined
  try {
    if (typeof connection.admit === 'function') {
      const admission = connection.admit({
        headers: request?.headers ?? {},
        socket: request?.socket,
        method: request?.method,
        url: request?.url,
      })
      return typeof admission?.rejection === 'number' ? admission.rejection : undefined
    }
    if (typeof connection.requestRejection === 'function') {
      const code = connection.requestRejection(request)
      return typeof code === 'number' ? code : undefined
    }
    return undefined
  } catch {
    return 403
  }
}

/**
 * 第二道准入栅栏（无宿主栅栏时的兜底）：校验环回远端地址 + 环回 Host 头 + 同源 Origin。
 *
 * 注意：DSH 0.3.0-rc.4 的来源策略（`isTrustedApiRequest`）还接受 `trustedHosts`
 * 与监听器绑定的本机地址，并由 `connection.admit()` 在凭据之前统一裁决。真实宿主上
 * 以第一道 `hostRejection()` 的结果为准；本函数只认 loopback，不能再拿来否决宿主的放行。
 * @param {import('node:http').IncomingMessage} request
 * @returns {boolean}
 */
export function isTrustedLoopback(request) {
  const remote = String(request?.socket?.remoteAddress ?? '')
  if (!LOOPBACK_HOSTS.has(remote)) return false
  const host = request?.headers?.host
  if (typeof host !== 'string' || !LOOPBACK_HOSTS.has(hostnameOf(host))) return false
  const origin = request?.headers?.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * 是否真的有一个可询问的宿主准入栅栏（0.3.x 的 `admit` 或旧的 `requestRejection`）。
 * 只用来决定「第一道栅栏没有拒绝时要不要退回环回兜底」，不代表鉴权结果。
 * @param {any} ctx
 * @returns {boolean}
 */
function hasHostGate(ctx) {
  const connection = ctx?.connection ?? ctx?.get?.('connection')
  return Boolean(connection)
    && (typeof connection.admit === 'function' || typeof connection.requestRejection === 'function')
}

/**
 * 组合准入判定：先问宿主；仅当拿不到宿主栅栏时，才退回环回同源兜底。
 * 返回 `undefined` 表示允许，否则返回 HTTP 状态码。
 *
 * F4：DSH 0.3.0-rc.4 的 `connection.admit()` 用 `isTrustedApiRequest()` 校验 Host/Origin：
 * 它接受环回、deployment 绑定的本机地址（`webServer.host`）与配置的 `trustedHosts`，
 * 并拒绝跨站 / 异源 Origin，通过后还会继续做凭据认证。以前这里无条件追加
 * `isTrustedLoopback()`，会把 `dsh web --host <LAN-IP>` / `--trusted-host <name>` 的
 * 合法同源访问在 freecad 路由上拒成 403，与宿主策略及 sw3d 路由不一致。
 *
 * 有宿主栅栏时以它的裁决为准（Host / Origin / 跨站 / 凭据都已由第一道栅栏处理，
 * 不是「全部放行」）；拿不到宿主栅栏（离线、单元测试上下文）时才保留严格的
 * 环回 + 同源兜底，仍然 fail-closed。
 * @param {any} ctx
 * @param {import('node:http').IncomingMessage} request
 * @returns {number | undefined}
 */
export function checkLoopbackAccess(ctx, request) {
  const rejected = hostRejection(ctx, request)
  if (rejected !== undefined) return rejected
  if (hasHostGate(ctx)) return undefined
  return isTrustedLoopback(request) ? undefined : 403
}

/**
 * 统一输出无缓存 JSON 响应。
 * @param {import('node:http').ServerResponse} response
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [extraHeaders]
 */
export function writeJson(response, status, body, extraHeaders = {}) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  })
  response.end(text)
}

/**
 * 读取带字节上限的 JSON 请求体。
 * @param {import('node:http').IncomingMessage} request
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
export function readJsonBody(request, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let done = false
    const fail = (code, message) => {
      if (done) return
      done = true
      reject(Object.assign(new Error(message), { code }))
    }
    request.on('data', (chunk) => {
      if (done) return
      bytes += chunk.length
      if (bytes > maxBytes) {
        fail('BODY_TOO_LARGE', `请求体超过上限 ${maxBytes} 字节`)
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(Object.assign(new Error('请求体不是合法 JSON'), { code: 'INVALID_JSON' }))
      }
    })
    request.on('error', (error) => fail('READ_ERROR', error instanceof Error ? error.message : String(error)))
  })
}
