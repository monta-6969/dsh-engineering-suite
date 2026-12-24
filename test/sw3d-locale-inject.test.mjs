// F7 regression: the sw3d sub-client reads `ctx.locale` inside its apply() to
// register its dictionary, but its Cordis `inject` list only named
// `documentPreviews` and `slots`. `dsh.client.inject` in package.json is
// informational only, so Cordis threw on `ctx.locale` and the try/catch
// swallowed it: the dictionary was never registered and the UI stayed on the
// Chinese fallback in every locale.
//
// scripts/build-client.mjs derives the child `ctx.inject(extra, ...)` list from
// the sub-client's own `inject`, so the source list is the single place to fix;
// src/client.js must then be rebuilt. The second test mounts the *shipped*
// bundle in the repo's real Cordis 4.2.1 with provider fibers and checks that
// the sw3d locale dictionary is actually registered and bound.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assembleClientBundle } from '../scripts/build-client.mjs'
import { Context } from '@deepseek-ai/cordis'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SW_SOURCE = path.join(ROOT, 'src', 'modules', 'sw', 'preview', 'client.js')
const BUNDLED = path.join(ROOT, 'src', 'client.js')

function innerInjectOf(text, label) {
  const tail = text.slice(text.lastIndexOf('var plugin = {'))
  assert.ok(tail.length > 0, `${label}: inner sw3d plugin object not found`)
  const match = /inject:\s*\[([^\]]*)\]/.exec(tail)
  assert.ok(match, `${label}: inner sw3d plugin has no inject list`)
  return match[1]
    .split(',')
    .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
}

test('F7: sw3d source injects locale and the shipped bundle is built from that source', () => {
  const source = fs.readFileSync(SW_SOURCE, 'utf8')
  const sourceInject = innerInjectOf(source, 'source')
  assert.ok(sourceInject.includes('documentPreviews'), `source inject: ${sourceInject}`)
  assert.ok(sourceInject.includes('slots'), `source inject: ${sourceInject}`)
  assert.ok(
    sourceInject.includes('locale'),
    `sw3d inner plugin must inject locale; otherwise ctx.locale throws and is swallowed: ${sourceInject}`,
  )
  assert.equal(typeof Context, 'function', 'real Cordis 4.2.1 must be available from repo node_modules')

  const shipped = fs.readFileSync(BUNDLED, 'utf8').replace(/\r\n/g, '\n')
  assert.equal(shipped, assembleClientBundle(ROOT), 'src/client.js drifted from scripts/build-client.mjs output')
  const builtInject = innerInjectOf(shipped, 'src/client.js')
  assert.ok(builtInject.includes('locale'), `shipped bundle sw3d inject: ${builtInject}`)
})

test('F7: shipped bundle registers and binds the sw3d locale under real Cordis 4.2.1', async () => {
  // Materialize the shipped bundle exactly like the DSH client loader does:
  // capture the entry from window.__ModuleLoader__, then call its factory.
  let loaded = null
  const previousWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load(entry) { loaded = entry } } }
  try {
    await import(`${pathToFileURL(BUNDLED).href}?f7=${Date.now()}`)
  } catch (error) {
    globalThis.window = previousWindow
    throw error
  }
  assert.ok(loaded, 'src/client.js did not register itself with __ModuleLoader__')
  assert.equal(loaded.id, 'dsh-engineering-suite')

  const FakeComponent = class FakeComponent {}
  const fakeReact = new Proxy(function ReactStub() {}, {
    get(_target, prop) {
      if (prop === '__esModule') return true
      if (prop === 'createElement') return (...args) => ({ $$args: args })
      if (prop === 'Fragment') return Symbol.for('react.fragment')
      if (prop === 'Component' || prop === 'PureComponent') return FakeComponent
      if (prop === 'useState') return (value) => [typeof value === 'function' ? value() : value, () => {}]
      if (prop === 'useEffect' || prop === 'useLayoutEffect') return () => {}
      if (prop === 'useRef') return (value) => ({ current: value })
      if (prop === 'useCallback') return (fn) => fn
      if (prop === 'useMemo') return (fn) => fn()
      if (prop === 'useReducer') return (reducer, initial) => [reducer(initial), () => {}]
      if (prop === 'createContext') return (value) => ({ Provider: FakeComponent, Consumer: FakeComponent, _currentValue: value })
      if (prop === 'useContext') return () => null
      if (prop === 'forwardRef' || prop === 'memo') return (component) => component
      if (prop === 'createRef') return () => ({ current: null })
      if (prop === 'Children') return { map: (children) => children, toArray: (children) => children, count: (children) => children?.length ?? 0 }
      if (prop === 'isValidElement') return () => false
      if (prop === 'cloneElement') return (element) => element
      if (prop === 'default') return fakeReact
      return (...args) => ({ __reactStub: String(prop), args })
    },
    apply() { return null },
  })
  let plugin
  try {
    plugin = loaded.factory((spec) => {
      if (spec === 'react') return fakeReact
      throw new Error(`unexpected require: ${spec}`)
    })
  } finally {
    globalThis.window = previousWindow
  }
  assert.deepEqual([...plugin.__subModules], ['freecad', 'sw3d', 'dispatch'])

  const localeRegistrations = []
  const localeBinds = []
  const previews = []
  const slots = []
  const dictionaries = new Map()
  const root = new Context()
  const provider = (name, value) => ({ name: `f7-provider-${name}`, apply(ctx) { ctx.provide(name, value) } })
  await root.plugin(provider('slots', {
    inject(_name, fn) { return fn() },
    register(spec) { slots.push(spec); return () => {} },
  }))
  await root.plugin(provider('locale', {
    register(ns, dict) {
      dictionaries.set(ns, dict)
      localeRegistrations.push({ ns, langs: Object.keys(dict ?? {}) })
      return () => {}
    },
    bind(ns) {
      localeBinds.push(ns)
      return (key) => dictionaries.get(ns)?.en?.[key] ?? key
    },
  }))
  await root.plugin(provider('documentPreviews', {
    register(meta) {
      previews.push({ id: meta.id, title: typeof meta.title === 'function' ? meta.title() : meta.title })
      return () => {}
    },
  }))
  try {
    await root.plugin({ name: 'suite-client-wrapper', inject: plugin.inject, apply: plugin.apply })
    await new Promise((resolve) => setTimeout(resolve, 200))

    // The dictionary was actually registered and bound through ctx.locale.
    const swLocale = localeRegistrations.find((entry) => entry.ns === 'sw3d')
    assert.ok(swLocale, `sw3d locale was not registered; registrations=${JSON.stringify(localeRegistrations)}`)
    assert.deepEqual(swLocale.langs.sort(), ['en', 'zh'])
    assert.ok(localeBinds.includes('sw3d'), `locale.bind('sw3d') was not called: ${JSON.stringify(localeBinds)}`)
    // The bound translator is live inside the registered preview definition:
    // with an English binding the title must come from LOCALE_DICT.en, not the
    // hard-coded Chinese fallback.
    const swPreview = previews.find((entry) => entry.id === 'sw3d-preview')
    assert.ok(swPreview, `sw3d preview definition missing: ${JSON.stringify(previews)}`)
    assert.equal(swPreview.title, '3D result preview')
  } finally {
    await root.fiber.dispose()
  }
})
