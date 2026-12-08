import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { assembleClientBundle } from '../scripts/build-client.mjs'
import * as suiteHost from '../src/index.js'
import { resolveMcpConfig as resolveSwMcp } from '../src/modules/sw/preset/sw-mcp-link.js'
import { resolveMcpConfig as resolveEplanMcp } from '../src/modules/eplan/preset/mcp-link.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

test('package.json and cordis.patch.yml declare all 7 presets in order 3..9 with valid subpaths and zero legacy refs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'dsh-engineering-suite')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.equal(pkg.exports['.'], './src/index.js')
  assert.equal(pkg.exports['./client'], './src/client.js')

  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')

  // Zero legacy package prefixes
  for (const legacy of ['dsh-composite-preset/', 'dsh-freecad-draft/', 'dsh-sw-preset/', 'dsh-eplan/']) {
    assert.equal(patch.includes(legacy), false, `cordis.patch.yml still references legacy ${legacy}`)
  }

  // Exactly one bare-name host row
  const bareMatches = [...patch.matchAll(/name:\s*['"]dsh-engineering-suite['"]/g)]
  assert.equal(bareMatches.length, 1, 'should declare exactly one bare-name host row for dsh.client')

  // All 7 presets preserved in pipeline order 3..9
  const expected = [
    ['composite', 3],
    ['composite-blank', 4],
    ['composite-ro', 5],
    ['freecad-draft', 6],
    ['sw-native', 7],
    ['sw-assembly', 8],
    ['eplan', 9],
  ]
  for (const [id, order] of expected) {
    const re = new RegExp(`id:\\s*${id}[\\s\\S]{0,260}?order:\\s*${order}\\b`)
    assert.match(patch, re, `preset ${id} missing or wrong order (expected ${order})`)
  }

  // Every subpath referenced in cordis.patch.yml maps to a real file in src/
  const subpaths = [...patch.matchAll(/dsh-engineering-suite\/([A-Za-z0-9._/-]+)/g)].map((m) => m[1])
  assert.ok(subpaths.length >= 15)
  for (const rel of new Set(subpaths)) {
    const abs = path.join(ROOT, 'src', rel)
    assert.equal(fs.existsSync(abs), true, `missing file referenced in cordis.patch.yml: ${abs}`)
  }

  // Both SW and EPLAN MCP servers exist and resolve via shared launcher
  assert.equal(resolveSwMcp().exists, true)
  assert.equal(resolveEplanMcp().exists, true)
})

test('unified host entry mounts composite-prompt, freecad-draft, and sw-3d-preview cleanly', () => {
  const mounted = []
  const ctx = {
    plugin(mod, cfg) {
      mounted.push({ name: mod.name, cfg })
    },
    logger: { error(msg) { throw new Error(msg) } },
  }
  suiteHost.apply(ctx, { freecad: { autoOpen: false }, swPreview: { extToken: '' } })
  assert.deepEqual(
    mounted.map((m) => m.name),
    ['composite-prompt', 'freecad-draft', 'sw-3d-preview'],
  )
  assert.equal(mounted[1].cfg.autoOpen, false)
})

test('unified browser client src/client.js matches builder and materializes all 3 UI sub-clients', () => {
  const shipped = fs.readFileSync(path.join(ROOT, 'src', 'client.js'), 'utf8').replace(/\r\n/g, '\n')
  const expected = assembleClientBundle(ROOT)
  assert.equal(shipped, expected, 'src/client.js drifted from scripts/build-client.mjs output')

  let loaded = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(entry) { loaded = entry },
      },
      addEventListener() {},
      removeEventListener() {},
      location: { origin: 'http://127.0.0.1:65118', href: 'http://127.0.0.1:65118/' },
    },
    document: {
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      head: { appendChild() {} },
      getElementById: () => null,
    },
    console,
    setTimeout,
    clearTimeout,
    URL,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Float32Array,
    DataView,
    ArrayBuffer,
  }
  sandbox.globalThis = sandbox.window
  sandbox.self = sandbox.window

  vm.runInNewContext(shipped, sandbox, { filename: 'src/client.js' })
  assert.ok(loaded, 'client.js must register with __ModuleLoader__')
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
  assert.deepEqual([...plugin.__subModules], ['composite', 'freecad', 'sw3d'])

  // Simulate Cordis client apply() and confirm all 3 UI surfaces register slots/previews
  const slots = []
  const previews = []
  const locales = []
  const fakeCtx = {
    locale: {
      bind: (ns) => (k) => `${ns}.${k}`,
      register: (ns, dict) => { locales.push(ns); return () => {} },
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta) => { slots.push(meta); return () => {} },
    },
    documentPreviews: {
      register: (meta) => { previews.push(meta); return () => {} },
    },
    sidebarRight: {
      registerTab: () => () => {},
      openTab: () => {},
    },
    get(service) {
      return this[service]
    },
    effect(fn) {
      return typeof fn === 'function' ? fn() : () => {}
    },
    inject(_deps, fn) {
      fn(this)
      return () => {}
    },
  }
  plugin.apply(fakeCtx)

  assert.ok(locales.includes('settings.compositePrompt'), 'composite settings locale missing')
  assert.ok(slots.some((s) => s.id === 'composite-prompt'), 'composite settings section missing')
  assert.ok(previews.some((p) => p.extensions?.some((ext) => String(ext).includes('draftboard'))), 'freecad .draftboard preview missing')
  assert.ok(previews.some((p) => p.extensions?.some((ext) => String(ext).includes('sldprt'))), 'sw3d .sldprt preview missing')
})

test('end-to-end internal workflow: freecad -> composite eng_sync_draft -> sw task slice -> sw auto-rename', async () => {
  const { apply: applyFreecad } = await import('../src/modules/freecad/tools.js')
  const { getSharedState } = await import('../src/modules/composite/shared-state.js')
  const { registerSpecBridgeTools } = await import('../src/modules/composite/spec-bridge.js')
  const { restoreInstanceNameAfterTransform } = await import('../src/modules/sw/server/transform-rename.mjs')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-e2e-'))
  const home = path.join(tmp, 'home')
  const ws = path.join(tmp, 'ws')
  const dataDir = path.join(tmp, 'data')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(ws, { recursive: true })
  fs.mkdirSync(dataDir, { recursive: true })
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const fcTools = new Map()
    applyFreecad({
      effect: (fn) => fn(),
      tools: { register: (d) => { fcTools.set(d.name, d); return () => {} } },
      get: (n) => (n === 'workingDirectory' ? { ensure: async () => ws, get: async () => ws } : undefined),
    }, { inlineImages: 'never' })

    const drafted = await fcTools.get('draft').execute({
      board: 'mod-a',
      create: true,
      title: '套件端到端测试盒',
      design: {
        requirements: {
          task: 'motion',
          delivery: 'assembly',
          constraints: [{ id: 'c1', statement: '底面 Z_min >= 0', from: 'user' }],
        },
      },
      parts: [
        { id: 'base', label: '电机安装座', shape: 'box', dims: [150, 100, 12], at: [0, 0, 6] },
        { id: 'm1', label: '步进电机 57', shape: 'cylinder', dims: [57, 76], at: [0, 0, 50], mount: { on: 'base' } },
      ],
      links: [{ a: 'base', b: 'm1', kind: 'bolt' }],
    }, { agent: { id: 'sess-root' } })
    assert.equal(drafted.ok, true, JSON.stringify(drafted.error))

    const compTools = new Map()
    const shared = getSharedState(dataDir)
    registerSpecBridgeTools({
      tools: { register: (d) => { compTools.set(d.name, d); return () => {} } },
      get: (n) => (n === 'workingDirectory' ? { ensure: async () => ws, get: async () => ws } : undefined),
    }, { role: 'lead', dataDir, shared })

    const exec = { agent: { session: { id: 'sess-root', cwd: ws } } }
    const synced = await compTools.get('eng_sync_draft').execute({ boardPath: drafted.file }, exec)
    assert.equal(synced.ok, true, synced.message)
    assert.equal(synced.electricalCount, 1)

    const next = await compTools.get('eng_next').execute({ count: 1 }, exec)
    assert.equal(next.tasks[0].id, 'base')
    assert.equal(next.tasks[0].slice.kind, 'part')

    const renamed = await restoreInstanceNameAfterTransform({
      designId: 'ASM-MAIN',
      requestedComponent: 'm1',
      bridgeResult: { applied: true, component: 'm1-1', instanceNameDropped: true },
      callBridge: async () => ({ requested: 'm1', previous: 'm1-1', name: 'm1', renamed: true, saved: true }),
    })
    assert.equal(renamed.restored, true)
    assert.equal(renamed.out.component, 'm1')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
