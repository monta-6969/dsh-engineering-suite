import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  checkLoopbackAccess,
  hostRejection,
  hostnameOf,
  isTrustedLoopback,
  readJsonBody,
  writeJson,
} from '../src/shared/http-guard.js'
import {
  createToolRestrictor,
  shadowPromptSections,
  unknownGlobalTools,
} from '../src/shared/preset-surface.js'
import { buildStdioMcpConfig, resolveNodeExecutable } from '../src/shared/mcp-launcher.js'
import { createExperienceNudgePlugin } from '../src/shared/experience-nudge.js'

test('shared/http-guard enforces hostRejection first, then loopback & same-origin', async () => {
  assert.equal(hostnameOf('127.0.0.1:65118'), '127.0.0.1')
  assert.equal(hostnameOf('[::1]:8080'), '::1')

  const okReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:65118', origin: 'http://127.0.0.1:65118' },
  }
  assert.equal(isTrustedLoopback(okReq), true)
  assert.equal(checkLoopbackAccess({}, okReq), undefined)

  // Host rejection takes precedence
  const deniedCtx = { connection: { requestRejection: () => 401 } }
  assert.equal(hostRejection(deniedCtx, okReq), 401)
  assert.equal(checkLoopbackAccess(deniedCtx, okReq), 401)

  // Foreign origin rejected
  const badOriginReq = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:65118', origin: 'https://evil.example' },
  }
  assert.equal(isTrustedLoopback(badOriginReq), false)
  assert.equal(checkLoopbackAccess({}, badOriginReq), 403)

  // writeJson & readJsonBody
  let written = null
  const res = {
    writeHead(status, headers) { written = { status, headers } },
    end(body) { written.body = body },
  }
  writeJson(res, 200, { ok: true })
  assert.equal(written.status, 200)
  assert.equal(JSON.parse(written.body).ok, true)

  const reqStream = new EventEmitter()
  const parsedPromise = readJsonBody(reqStream, 1024)
  reqStream.emit('data', Buffer.from('{"a":1}'))
  reqStream.emit('end')
  assert.deepEqual(await parsedPromise, { a: 1 })
})

test('shared/preset-surface shadows sections and restricts async global tools safely', () => {
  assert.deepEqual(
    unknownGlobalTools(new Error('tools.restrict() names unknown global tool "acp_status", "bili"; known: read')),
    ['acp_status', 'bili'],
  )

  const registeredSections = []
  const spCtx = {
    systemPrompt: {
      getSectionOrder: (key) => (key === 'HARNESS_IDENTITY' ? 10 : undefined),
      section: (s) => { registeredSections.push(s); return () => {} },
    },
    effect: (fn) => fn(),
    logger: { warn() {} },
  }
  shadowPromptSections(spCtx, [
    ['harness:identity', 'HARNESS_IDENTITY'],
    ['missing:sec', 'UNKNOWN_KEY'],
  ], { tag: 'test' })
  assert.equal(registeredSections.length, 1)
  assert.equal(registeredSections[0].name, 'harness:identity')
  assert.equal(registeredSections[0].text, '')

  // Restrictor retries unknown tools once they appear later
  const known = new Set(['working_directory', 'pwsh'])
  const activeDenied = new Set()
  const toolCtx = {
    tools: {
      restrict({ deny }) {
        const missing = deny.filter((n) => !known.has(n))
        if (missing.length > 0) {
          throw new Error(`tools.restrict() names unknown global tool ${missing.map((m) => `"${m}"`).join(', ')}; known: ...`)
        }
        for (const n of deny) activeDenied.add(n)
        return () => { for (const n of deny) activeDenied.delete(n) }
      },
    },
    logger: { info() {}, error() {} },
  }
  const r = createToolRestrictor(toolCtx, {
    tag: 'test',
    requiredDeny: ['working_directory'],
    optionalDeny: ['pwsh', 'acp_status', 'read'],
    mounted: ['read'],
    replacePrevious: true,
  })
  r.sweep()
  assert.deepEqual(r.covered().sort(), ['pwsh', 'working_directory'])
  assert.equal(activeDenied.has('read'), false)

  // Async tool arrives later
  known.add('acp_status')
  r.sweep()
  assert.deepEqual(r.covered().sort(), ['acp_status', 'pwsh', 'working_directory'])
})

test('shared/mcp-launcher resolves node and builds valid stdio MCP config', () => {
  const node = resolveNodeExecutable({ execPath: process.execPath })
  assert.ok(node.command.length > 0)
  const cfg = buildStdioMcpConfig({
    serverName: 'sw',
    serverPath: 'C:/nonexistent/server.mjs',
    extraEnv: { SW_MCP_BROKER: '1' },
  })
  assert.equal(cfg.exists, false)
  assert.equal(cfg.config.serverName, 'sw')
  assert.equal(cfg.config.transport, 'stdio')
  assert.equal(cfg.config.env.SW_MCP_BROKER, '1')
})

test('shared/experience-nudge appends nudge on update_goal complete and custom matcher', async () => {
  const plugin = createExperienceNudgePlugin({
    name: 'test-nudge',
    nudgeText: 'NUDGE_MARKER',
    matchExtra: (exec) => exec?.name === 'mcp__sw__deliver',
  })
  let hook = null
  plugin.apply({ on: (ev, fn) => { if (ev === 'tools/execute') hook = fn } })
  assert.ok(hook)

  const r1 = await hook(
    { name: 'update_goal', arguments: { action: 'complete' } },
    async () => ({ content: [{ type: 'text', text: 'done' }] }),
  )
  assert.equal(r1.content.at(-1).text, 'NUDGE_MARKER')

  const r2 = await hook(
    { name: 'mcp__sw__deliver', arguments: {} },
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  )
  assert.equal(r2.content.at(-1).text, 'NUDGE_MARKER')

  const r3 = await hook(
    { name: 'read', arguments: {} },
    async () => ({ content: [{ type: 'text', text: 'content' }] }),
  )
  assert.equal(r3.content.length, 1)
})
