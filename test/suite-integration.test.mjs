import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { assembleClientBundle } from '../scripts/build-client.mjs'
import * as suiteHost from '../src/index.js'
import { resolveMcpConfig as resolveSwMcp } from '../src/modules/sw/preset/sw-mcp-link.js'
import { resolveMcpConfig as resolveEplanMcp } from '../src/modules/eplan/preset/mcp-link.js'
import { restoreInstanceNameAfterTransform } from '../src/modules/sw/server/transform-rename.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

test('package.json and cordis.patch.yml declare slim SW presets (sw-native / sw-assembly) with 170k compaction and zero composite/bili refs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-engineering-suite')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['.'], './src/index.js')
  assert.equal(pkg.exports['./client'], './src/client.js')
  assert.equal('./modules/composite/*.js' in pkg.exports, false)

  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')

  for (const removed of ['dsh-composite-preset/', 'dsh-freecad-draft/', 'dsh-sw-preset/', 'dsh-eplan/', 'bili-bypass', 'preset-composite']) {
    assert.equal(patch.includes(removed), false, `cordis.patch.yml still references removed ${removed}`)
  }

  const bareMatches = [...patch.matchAll(/name:\s*['"]dsh-engineering-suite['"]/g)]
  assert.equal(bareMatches.length, 1, 'should declare exactly one bare-name host row for dsh.client')

  for (const [id, order] of [['freecad-draft', 6], ['sw-native', 7], ['sw-assembly', 8]]) {
    const re = new RegExp(`id:\\s*${id}[\\s\\S]{0,260}?order:\\s*${order}\\b`)
    assert.match(patch, re, `preset ${id} missing or wrong order (expected ${order})`)
  }
  assert.equal((patch.match(/dsh-coding-next-preset\/t3code-compaction\.js/g) ?? []).length, 3, 'all 3 active presets (freecad-draft / sw-native / sw-assembly) must mount 170k t3code-compaction')

  // Every subpath referenced in cordis.patch.yml maps to a real file in src/
  const subpaths = [...patch.matchAll(/dsh-engineering-suite\/([A-Za-z0-9._/-]+)/g)].map((m) => m[1])
  assert.ok(subpaths.length >= 10)
  for (const rel of new Set(subpaths)) {
    const abs = path.join(ROOT, 'src', rel)
    assert.equal(fs.existsSync(abs), true, `missing file referenced in cordis.patch.yml: ${abs}`)
  }

  // SW MCP defaults to single-lane unattended mode; EPLAN source still resolves
  const swMcp = resolveSwMcp()
  assert.equal(swMcp.exists, true)
  assert.equal(swMcp.config.env.SW_MCP_LANES, '1')
  assert.equal(swMcp.config.env.SW_MCP_MAX_INSTANCES, '1')
  assert.equal(swMcp.config.env.SW_MCP_BACKGROUND, '1')
  assert.equal(swMcp.config.env.SW_MCP_ALLOW_ACTIVE_OBJECT, '0')
  assert.equal(swMcp.config.env.SW_MCP_INSTANCE_POLICY, 'isolated')
  assert.equal(swMcp.config.env.SW_MCP_PRELOAD, undefined)
  const worker = resolveSwMcp(undefined, {}, { workerTools:true })
  assert.equal(worker.config.env.SW_MCP_BACKGROUND, '1')
  assert.equal(worker.config.env.SW_MCP_PRELOAD, 'assembly,assembly_inspect,qa,analysis')
  assert.match(swMcp.config.env.SW_MCP_INSTANCES_FILE, /dsh-background[\\/]instances\.json$/)
  assert.equal(resolveEplanMcp().exists, true)
})

test('unified host entry mounts sw-3d-preview by default and keeps freecad-draft disabled unless opted in', () => {
  const mountedDefault = []
  const ctx1 = {
    plugin(mod, cfg) { mountedDefault.push({ name: mod.name, cfg }) },
    logger: { error(msg) { throw new Error(msg) } },
  }
  suiteHost.apply(ctx1, { freecad: { enabled: false }, swPreview: { extToken: '' } })
  assert.deepEqual(mountedDefault.map((m) => m.name), ['sw-3d-preview'])

  const mountedOptIn = []
  const ctx2 = {
    plugin(mod, cfg) { mountedOptIn.push({ name: mod.name, cfg }) },
    logger: { error(msg) { throw new Error(msg) } },
  }
  suiteHost.apply(ctx2, { freecad: { enabled: true, autoOpen: false }, swPreview: { extToken: '' } })
  assert.deepEqual(mountedOptIn.map((m) => m.name), ['freecad-draft', 'sw-3d-preview'])
  assert.equal(mountedOptIn[0].cfg.autoOpen, false)
})

test('unified browser client matches builder and includes the subagent capability label slot', () => {
  const shipped = fs.readFileSync(path.join(ROOT, 'src', 'client.js'), 'utf8').replace(/\r\n/g, '\n')
  const expected = assembleClientBundle(ROOT)
  assert.equal(shipped, expected, 'src/client.js drifted from scripts/build-client.mjs output')

  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: { load(entry) { loaded = entry } },
      addEventListener() {},
      removeEventListener() {},
      location: { origin: 'http://127.0.0.1:65118', href: 'http://127.0.0.1:65118/' },
    },
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      head: { appendChild() {} },
      getElementById: () => null,
    },
    console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder,
    Uint8Array, Float32Array, DataView, ArrayBuffer,
  }
  sandbox.globalThis = sandbox.window
  sandbox.self = sandbox.window

  vm.runInNewContext(shipped, sandbox, { filename: 'src/client.js' })
  assert.ok(loaded)
  assert.equal(loaded.id, 'dsh-engineering-suite')

  const fakeReact = {
    createElement: (...args) => ({ $$args: args }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    Component: class Component {},
    Fragment: Symbol('Fragment'),
  }
  const plugin = loaded.factory((spec) => {
    if (spec === 'react') return fakeReact
    throw new Error(`unexpected require: ${spec}`)
  })
  assert.deepEqual([...plugin.__subModules], ['freecad', 'sw3d', 'dispatch'])

  const previews = []
  const entries = []
  const fakeCtx = {
    locale: { bind: (ns) => (k) => `${ns}.${k}`, register: () => () => {} },
    slots: { inject: (_name, fn) => fn(), register: meta => { entries.push(meta); return () => {} } },
    documentPreviews: { register: (meta) => { previews.push(meta); return () => {} } },
    sidebarRight: { registerTab: () => () => {}, openTab: () => {} },
    get(service) { return this[service] },
    effect(fn) { return typeof fn === 'function' ? fn() : () => {} },
    inject(_deps, fn) { fn(this); return () => {} },
  }
  plugin.apply(fakeCtx)
  assert.ok(entries.some(e => e.name === 'conversation.input.dock' && e.id === 'engineering-loaded-tags'))
  assert.ok(previews.some((p) => p.extensions?.some((ext) => String(ext).includes('sldprt'))), 'sw3d .sldprt preview missing')
})

test('sw transform auto-rename helper restores component instance name', async () => {
  const renamed = await restoreInstanceNameAfterTransform({
    designId: 'ASM-MAIN',
    requestedComponent: 'm1',
    bridgeResult: { applied: true, component: 'm1-1', instanceNameDropped: true },
    callBridge: async () => ({ requested: 'm1', previous: 'm1-1', name: 'm1', renamed: true, saved: true }),
  })
  assert.equal(renamed.restored, true)
  assert.equal(renamed.out.component, 'm1')
})
