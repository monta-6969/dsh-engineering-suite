// Regression: two SW presets (sw-native / sw-assembly) each mount an MCP client with
// serverName "sw" from their own preset scope. The suite may resolve a bundled
// dsh-mcp-client whose dsh-scope symbol differs from the host's (a nested or copied
// install), so the client can neither reserve a per-preset serverName owner nor share
// registrations with the host tool registry unless the launcher isolates its mount.
//
// Equally important, the launcher must NOT isolate when the dsh-scope it resolves sees
// the host tag already (e.g. a 0.4 host that redirects linked plugins to its own
// dsh-scope/dsh-mcp-client copies): a new child scope would then become the nearest
// tag, dsh-tools would file every mcp__sw__* registration under the child key, and an
// agent in the preset scope (the original key) would see none of them.
//
// The simulations below use the real suite Cordis and a scope-aware tool service that
// mirrors 0.4 dsh-tools' contract: `register` records the tool under
// `hostScope.scopeOf(this.ctx)`, where Cordis binds `this.ctx` to the calling plugin's
// context. That is the exact mechanism by which registration lands in a preset key.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CORDIS = pathToFileURL(path.join(ROOT, 'node_modules/@deepseek-ai/cordis/lib/index.js')).href
const SUITE_SCOPE = pathToFileURL(path.join(ROOT, 'node_modules/@deepseek-ai/dsh-scope/lib/index.js')).href

async function captureStderr(run) {
  const chunks = []
  const original = process.stderr.write
  process.stderr.write = function capture(chunk) {
    chunks.push(String(chunk))
    return true
  }
  try {
    const result = await run()
    return { result, text: chunks.join('') }
  } finally {
    process.stderr.write = original
  }
}

/** A host scope implementation with its own private tag, like 0.4's dsh-scope when seen from a foreign copy. */
function createHostScopeImplementation(name) {
  const kScope = Symbol('dsh.scope')
  const createScope = (ctx, key) => {
    const fiber = ctx.plugin({ name: `host-scope:${name}`, apply() {} })
    const scoped = fiber.ctx.extend({ [kScope]: key })
    let disposing
    return {
      ctx: scoped,
      dispose: () => (disposing ??= Promise.resolve(fiber.dispose()).then(async () => {
        while (fiber.inertia !== undefined) await fiber.inertia
      })),
    }
  }
  return { createScope, scopeOf: ctx => ctx[kScope] }
}

/** Mirror 0.4 dsh-tools.register/getAll: store each registration under the caller's host scope key. */
function makeHostToolsPlugin(Service, hostScope) {
  return {
    name: 'scope-aware-host-tools',
    apply(ctx) {
      class HostTools extends Service {
        constructor(inner) {
          super(inner, 'tools')
          this.hostScope = hostScope
          this.layers = new Map()
        }

        register(definition) {
          const scope = this.hostScope.scopeOf(this.ctx)
          return this.ctx.effect(() => {
            let layer = this.layers.get(scope)
            if (!layer) {
              layer = new Map()
              this.layers.set(scope, layer)
            }
            if (layer.has(definition.name)) throw new Error(`tool "${definition.name}" is already registered in this scope`)
            layer.set(definition.name, definition)
            return () => {
              if (layer.get(definition.name) === definition) layer.delete(definition.name)
              if (layer.size === 0 && this.layers.get(scope) === layer) this.layers.delete(scope)
            }
          }, 'tools.register()')
        }

        getAll(scope) {
          return [...(this.layers.get(scope)?.values() ?? [])]
        }

        get(name, scope) {
          return this.layers.get(scope)?.get(name)
        }

        include() { return () => {} }
        restrict() { return () => {} }
      }
      new HostTools(ctx)
    },
  }
}

async function createHost(t, hostScope) {
  const { Context, Service } = await import(CORDIS)
  const root = new Context()
  t.after(async () => {
    try { await root.dispose?.() } catch { /* ignore */ }
  })
  await root.plugin(makeHostToolsPlugin(Service, hostScope))
  return root
}

function makeOptions(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-mcp-scope-'))
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }))
  return {
    tag: 'sw',
    serverName: 'sw',
    serverPath: path.join(ROOT, 'src/modules/sw/server/server.mjs'),
    extraEnv: {
      SW_MCP_BROKER: '0',
      SW_MCP_BROKER_ENSURE: '0',
      SW_MCP_DATA: dataDir,
    },
    toolCallTimeoutMs: 5000,
  }
}

function assertSwToolsVisible(root, key, label) {
  const names = root.tools.getAll(key).map(tool => tool.name)
  assert.ok(
    names.includes('mcp__sw__catalog'),
    `preset ${label} must see the mounted SW MCP tools through tools.getAll(presetKey); got: ${names.join(', ') || '(none)'}`,
  )
  assert.ok(
    names.filter(name => name.startsWith('mcp__sw__')).length >= 8,
    `preset ${label} must receive the full SW tool set; got: ${names.join(', ') || '(none)'}`,
  )
}

test('0.4-like host: isolated mount keeps SW tools visible in each preset scope', { timeout: 60_000 }, async t => {
  const suiteScope = await import(SUITE_SCOPE)
  const hostScope = createHostScopeImplementation('0.4-like')
  const root = await createHost(t, hostScope)
  const { mountStdioMcp, isolatedMountContext } = await import('../src/shared/mcp-launcher.js')

  const keyA = {}
  const keyB = {}
  const presetA = hostScope.createScope(root, keyA)
  const presetB = hostScope.createScope(root, keyB)
  t.after(async () => { try { await presetA.dispose() } catch { /* ignore */ } })
  t.after(async () => { try { await presetB.dispose() } catch { /* ignore */ } })

  assert.equal(hostScope.scopeOf(presetA.ctx), keyA)
  assert.equal(hostScope.scopeOf(presetB.ctx), keyB)
  // The launcher's suite copy of dsh-scope cannot see the host tag: this is the
  // nested/copied layout that causes the serverName "sw" collision.
  assert.equal(suiteScope.scopeOf(presetA.ctx), undefined)
  assert.equal(suiteScope.scopeOf(presetB.ctx), undefined)

  const probe = await isolatedMountContext(presetA.ctx)
  assert.notEqual(probe.ctx, presetA.ctx, 'a foreign dsh-scope must mount under an isolated child scope')
  assert.equal(hostScope.scopeOf(probe.ctx), keyA, 'host dsh-tools must still resolve the preset scope through the child')
  assert.notEqual(suiteScope.scopeOf(probe.ctx), undefined, 'the isolated child carries a fresh suite scope key')
  assert.notEqual(suiteScope.scopeOf(probe.ctx), keyA, 'the fresh key is per-mount, not the host preset key')
  await probe.dispose()

  const options = makeOptions(t)
  const { result, text } = await captureStderr(async () => {
    const first = await mountStdioMcp(presetA.ctx, options)
    const second = await mountStdioMcp(presetB.ctx, options)
    return [first, second]
  })
  assert.deepEqual(result, [true, true], `both SW presets must mount; stderr:\n${text}`)
  assert.doesNotMatch(text, /already in use|挂载 MCP 客户端失败/, text)
  assert.match(text, /\[sw\] MCP 服务端:/)

  assertSwToolsVisible(root, keyA, 'A')
  assertSwToolsVisible(root, keyB, 'B')

  await presetA.dispose()
  await presetB.dispose()
})

test('matching scope: no child scope is created and SW tools stay in the preset scope', { timeout: 60_000 }, async t => {
  // Here the host scope is the exact dsh-scope instance the launcher resolves (like a
  // 0.4 host whose linked plugin imports the host's dsh-scope and dsh-mcp-client).
  // Unconditional isolation would file every tool under a fresh child key and make
  // getAll(presetKey) empty.
  const suiteScope = await import(SUITE_SCOPE)
  const root = await createHost(t, suiteScope)
  const { mountStdioMcp, isolatedMountContext } = await import('../src/shared/mcp-launcher.js')

  const keyA = {}
  const keyB = {}
  const presetA = suiteScope.createScope(root, keyA)
  const presetB = suiteScope.createScope(root, keyB)
  t.after(async () => { try { await presetA.dispose() } catch { /* ignore */ } })
  t.after(async () => { try { await presetB.dispose() } catch { /* ignore */ } })

  assert.equal(suiteScope.scopeOf(presetA.ctx), keyA)
  assert.equal(suiteScope.scopeOf(presetB.ctx), keyB)

  const probe = await isolatedMountContext(presetA.ctx)
  assert.equal(probe.ctx, presetA.ctx, 'no isolated scope may be created when the imported dsh-scope sees the host tag')
  assert.equal(suiteScope.scopeOf(probe.ctx), keyA)
  await probe.dispose()

  const options = makeOptions(t)
  const { result, text } = await captureStderr(async () => {
    const first = await mountStdioMcp(presetA.ctx, options)
    const second = await mountStdioMcp(presetB.ctx, options)
    return [first, second]
  })
  assert.deepEqual(result, [true, true], `both SW presets must mount; stderr:\n${text}`)
  assert.doesNotMatch(text, /already in use|挂载 MCP 客户端失败/, text)
  assert.match(text, /\[sw\] MCP 服务端:/)

  assertSwToolsVisible(root, keyA, 'A')
  assertSwToolsVisible(root, keyB, 'B')

  await presetA.dispose()
  await presetB.dispose()
})
