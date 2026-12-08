/**
 * `client.js` 的形状测试。
 *
 * 客户端半边是「传统脚本 + `window.__ModuleLoader__.load`」，没有 ESM 导出，
 * `node --check` 只能验语法，验不了「注册了什么」「两种语言的词典是否齐全」。
 * 这里用 vm 把它跑一遍（不碰 DOM、不渲染 React），检查：
 *   1. 模块 id 与工厂函数的返回值形状（`inject` / `apply`）；
 *   2. `apply` 真的往 `settings.section` 注册了一页，id 与 order 稳定；
 *   3. 源码里所有字面量 `t('key')` 在 zh / en 词典里都存在。
 *
 * 第 3 条是真正的防线：漏一条词典不会报错，只会在界面上显示成 `key` 本身。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import test from 'node:test'
import assert from 'node:assert/strict'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

/** 用 vm 执行客户端脚本，拿到交给 `__ModuleLoader__` 的那份描述。 */
const loadSpec = () => {
  let spec
  const window = {
    __ModuleLoader__: {
      load(value) {
        spec = value
      },
    },
  }
  const sandbox = { window, console, setTimeout, clearTimeout, setInterval, clearInterval }
  vm.runInNewContext(SOURCE, vm.createContext(sandbox), { filename: 'client.js' })
  assert.ok(spec, 'client.js must call window.__ModuleLoader__.load()')
  return spec
}

/** 只够工厂函数用的 React 替身：createElement 记录下来即可。 */
const fakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: 'Fragment',
  useState: () => {
    throw new Error('the component must not be rendered by this test')
  },
}

/** 记录注册动作的 ctx 替身。 */
const fakeCtx = () => {
  const seen = { effects: [], sections: [], dictionaries: null, injected: [] }
  const ctx = {
    effect(fn, label) {
      seen.effects.push(label)
      return fn()
    },
    locale: {
      bind: (namespace) => (key) => `[${namespace}:${key}]`,
      register(namespace, dictionaries) {
        seen.dictionaries = { namespace, dictionaries }
      },
    },
    slots: {
      inject(name, register) {
        seen.injected.push(name)
        return register()
      },
      register(spec, render) {
        seen.sections.push({ spec, render })
      },
    },
  }
  return { ctx, seen }
}

test('client.js: 模块 id 与工厂返回形状', () => {
  const spec = loadSpec()
  assert.equal(spec.id, 'dsh-composite-preset')
  assert.equal(typeof spec.factory, 'function')

  const module = spec.factory(() => fakeReact)
  assert.ok(Array.isArray(module.inject), 'inject must be an array')
  assert.deepEqual([...module.inject].sort(), ['locale', 'slots'])
  assert.equal(typeof module.apply, 'function')
})

test('client.js: apply 注册一页设置，id 与 order 稳定', () => {
  const spec = loadSpec()
  const module = spec.factory(() => fakeReact)
  const { ctx, seen } = fakeCtx()
  module.apply(ctx)

  assert.deepEqual(seen.injected, ['settings.section'])
  assert.equal(seen.sections.length, 1)

  const [entry] = seen.sections
  assert.equal(entry.spec.name, 'settings.section')
  assert.equal(entry.spec.id, 'composite-prompt')
  assert.equal(entry.spec.order, 25)
  assert.equal(entry.spec.locale, 'settings.compositePrompt')
  assert.equal(typeof entry.spec.label, 'function')
  assert.equal(entry.spec.label(), '[settings.compositePrompt:nav]')
  assert.equal(typeof entry.render, 'function')

  assert.ok(seen.dictionaries, 'the dictionaries must be registered')
  assert.equal(seen.dictionaries.namespace, 'settings.compositePrompt')
  assert.ok(seen.effects.length >= 1, 'the dictionaries register through ctx.effect')
})

test('client.js: 每个字面量 t(\'key\') 在 zh 与 en 里都有', () => {
  const spec = loadSpec()
  const module = spec.factory(() => fakeReact)
  const { ctx, seen } = fakeCtx()
  module.apply(ctx)

  const { dictionaries } = seen.dictionaries
  const languages = ['zh', 'en']
  for (const language of languages) {
    assert.ok(dictionaries[language], `${language} dictionary is missing`)
  }

  const used = new Set([...SOURCE.matchAll(/\bt\('([^']+)'\)/g)].map((match) => match[1]))
  assert.ok(used.size >= 20, `expected the page to use many keys, saw ${used.size}`)

  const missing = []
  for (const key of used) {
    for (const language of languages) {
      if (typeof dictionaries[language][key] !== 'string') missing.push(`${language}:${key}`)
    }
  }
  assert.deepEqual(missing, [], 'a used key is missing from a dictionary')
})

test('client.js: zh 与 en 的键集合一致（避免一边加了一边忘了）', () => {
  const spec = loadSpec()
  const module = spec.factory(() => fakeReact)
  const { ctx, seen } = fakeCtx()
  module.apply(ctx)

  const { zh, en } = seen.dictionaries.dictionaries
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
})
