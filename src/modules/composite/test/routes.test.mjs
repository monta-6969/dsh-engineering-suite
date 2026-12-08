import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'

const HOST = '127.0.0.1:64000'
const ORIGIN = `http://${HOST}`
const PREFIX = '/api/composite-prompt'

/** Fake translator: deterministic, records the fragments it was given. */
function fakeTranslator() {
  const calls = []
  return {
    calls,
    availableProviders: async () => ['bing', 'google'],
    resolve(request) {
      calls.push(request)
      return { ...request }
    },
    async translate(spec) {
      return `【译】${spec.text}`
    },
  }
}

/** Fake `llm` service: streams a deterministic answer and records the request. */
function fakeLlm(reply = (text) => `【llm】${text}`) {
  const calls = []
  return {
    calls,
    prepareCall: async (config) => {
      calls.push({ config })
      return {
        config: { ...config },
        async *stream(options) {
          calls[calls.length - 1].options = options
          // The segment arrives framed as JSON so prompt text cannot act as instructions.
          const text = JSON.parse(options.messages[0].content[0].text).segment
          yield { type: 'text-delta', index: 0, text: reply(text) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
}

/**
 * Fake `llm` whose every answer waits on a gate the test opens by hand.
 *
 * It exists for the one thing `fakeLlm` cannot express: a translation that is
 * still in flight while the user saves again. `started` resolves the moment the
 * Host actually asks for the text, so the test never races a `sleep`.
 */
function gatedLlm() {
  const calls = []
  let open = () => {}
  let announce = () => {}
  const gate = new Promise((resolve) => {
    open = resolve
  })
  const started = new Promise((resolve) => {
    announce = resolve
  })
  return {
    calls,
    release: () => open(),
    started,
    prepareCall: async (config) => {
      calls.push({ config })
      return {
        config: { ...config },
        async *stream(options) {
          calls[calls.length - 1].options = options
          const text = JSON.parse(options.messages[0].content[0].text).segment
          announce()
          await gate
          yield { type: 'text-delta', index: 0, text: `【llm】${text}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
}

/** Boot the Host half against a throwaway profile directory. */
function boot({ withLlm = false, customLlm } = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-routes-'))
  process.env.DSH_PROFILE_DIR = profileDir

  const routes = new Map()
  const translator = fakeTranslator()
  const llm = customLlm ?? fakeLlm()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    get(name) {
      if (name === 'llm') return withLlm ? llm : undefined
      if (name === 'agentDefaultModel') {
        return withLlm ? { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } : undefined
      }
      return name === 'translator' ? translator : undefined
    },
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx)
  return { profileDir, routes, translator, llm }
}

function makeRequest({ method = 'POST', body = {}, origin = ORIGIN, host = HOST, remote = '127.0.0.1', raw, headers = {} } = {}) {
  const payload = raw !== undefined ? raw : JSON.stringify(body)
  return {
    method,
    headers: { host, origin, 'content-type': 'application/json', ...headers },
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(payload, 'utf8')
    },
  }
}

function makeResponse() {
  const out = { status: 0, body: undefined }
  return {
    out,
    writeHead(status) {
      out.status = status
    },
    end(chunk) {
      out.body = JSON.parse(chunk)
    },
  }
}

async function invoke(routes, route, options) {
  const handler = routes.get(`${PREFIX}/${route}`)
  assert.ok(handler !== undefined, `route ${route} is not registered`)
  const response = makeResponse()
  await handler(makeRequest(options), response)
  return { status: response.out.status, body: response.out.body }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForQueue(routes) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const { body } = await invoke(routes, 'status')
    if (body.queueBusy === false) return body.queue
    await sleep(15)
  }
  throw new Error('translation queue did not settle')
}

test('read: returns the full segment projection and the translator availability', async () => {
  const { routes } = boot()
  const { status, body } = await invoke(routes, 'read')
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.revision, 0)
  assert.equal(body.segments.length, 6)
  assert.equal(body.translator.available, true)
  assert.ok(body.total > 1200 && body.total < 3500)
  assert.equal(body.segments[0].id, 'base_ptc')
  assert.equal(body.segments[0].zhState, 'idle')
})

test('trust: the host gets asked first, and its 401/403 wins over our own fence', async () => {
  // 一个「本机回环 + 正确 Origin」的请求，我们自己的 isTrusted 是会放行的。
  // 宿主仍然可以拒绝它（令牌不对、来源策略更严）——那时必须照宿主的答复回，
  // 不能因为自己那道栅栏过了就继续往下做。
  const rejections = []

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-routes-'))
  process.env.DSH_PROFILE_DIR = profileDir
  const routes = new Map()
  const ctx = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    },
    get(name) {
      if (name === 'connection') {
        return {
          requestRejection(request) {
            rejections.push(request)
            // 只有带 x-host-refused 头的才拒，其余放行（undefined）。
            return request.headers['x-host-refused'] ? 401 : undefined
          },
        }
      }
      if (name === 'translator') return fakeTranslator()
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      return () => dispose?.()
    },
    logger: { info() {}, warn() {}, error() {} },
  }
  apply(ctx)

  // ① 宿主放行 → 正常 200，且宿主确实被问过。
  const ok = await invoke(routes, 'read')
  assert.equal(ok.status, 200)
  assert.equal(rejections.length, 1, '宿主没被问到——requestRejection 没接上')

  // ② 宿主拒绝 → 401 原样回出去，而且不再走后面的方法/JSON 检查。
  const refused = await invoke(routes, 'read', { headers: { 'x-host-refused': '1' } })
  assert.equal(refused.status, 401, '宿主的拒绝没有被当成终审')
  assert.equal(refused.body.ok, false)
})

test('trust: foreign origin, non-loopback peer, wrong method and broken JSON are refused', async () => {
  const { routes } = boot()
  assert.equal((await invoke(routes, 'read', { origin: 'http://evil.example' })).status, 403)
  assert.equal((await invoke(routes, 'read', { remote: '10.0.0.5' })).status, 403)
  assert.equal((await invoke(routes, 'read', { method: 'GET' })).status, 405)

  const response = makeResponse()
  const handler = routes.get(`${PREFIX}/read`)
  await handler(makeRequest({ raw: '{ not json' }), response)
  assert.equal(response.out.status, 400)
})

test('save: writes the English, then the queue translates exactly that segment', async () => {
  const { routes, translator } = boot()
  const read = await invoke(routes, 'read')
  const edited = 'Answer in Chinese, always.'

  const saved = await invoke(routes, 'save', {
    body: { revision: read.body.revision, segments: { base_ptc: { en: edited } } },
  })
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.revision, 1)
  assert.deepEqual(saved.body.saved.translated, ['base_ptc'])
  assert.equal(translator.calls.length, 1, 'only the changed segment is translated')

  await waitForQueue(routes)
  const after = await invoke(routes, 'read')
  const basePtc = after.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(basePtc.en, edited)
  assert.match(basePtc.zh, /^【译】/)
  assert.equal(basePtc.zhState, 'done')
  assert.equal(basePtc.zhSource, 'web', 'no model route here, so the web fallback ran')
  assert.equal(basePtc.stale, false)
})

test('save with a model route: one LLM call per changed segment, not per fragment', async () => {
  const { routes, llm, translator } = boot({ withLlm: true })
  const read = await invoke(routes, 'read')
  assert.equal(read.body.translator.kind, 'llm')
  assert.equal(read.body.translator.model, 'deepseek-chat')

  const edited = 'Answer in Chinese, always.'
  const saved = await invoke(routes, 'save', {
    body: { revision: read.body.revision, segments: { base_ptc: { en: edited } } },
  })
  assert.deepEqual(saved.body.saved.translated, ['base_ptc'])
  await waitForQueue(routes)

  assert.equal(llm.calls.length, 1, 'exactly one model call for the changed segment')
  assert.equal(translator.calls.length, 0, 'the web fallback must not run when a model route exists')
  const after = await invoke(routes, 'read')
  const basePtc = after.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(basePtc.zh, `【llm】${edited}`)
  assert.equal(basePtc.zhSource, 'llm')
  assert.equal(basePtc.stale, false)
})

test('translate from zh: one call back into English, nothing stored', async () => {
  const { routes, llm } = boot({ withLlm: true })
  const before = await invoke(routes, 'read')
  const result = await invoke(routes, 'translate', {
    body: { id: 'base_ptc', from: 'zh', text: '始终用中文回答。' },
  })
  assert.equal(result.body.ok, true)
  assert.equal(result.body.direction, 'zh->en')
  assert.equal(result.body.text, '【llm】始终用中文回答。')
  assert.equal(llm.calls.length, 1)
  assert.match(llm.calls[0].options.system, /Simplified Chinese into English/)

  const after = await invoke(routes, 'read')
  assert.equal(after.body.revision, before.body.revision, 'a reverse translation stores nothing')
  const basePtc = after.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(basePtc.en, before.body.segments.find((segment) => segment.id === 'base_ptc').en)
})

test('translate from zh: empty text and unknown ids are refused', async () => {
  const { routes } = boot({ withLlm: true })
  const empty = await invoke(routes, 'translate', { body: { id: 'base_ptc', from: 'zh', text: '  ' } })
  assert.equal(empty.body.ok, false)
  assert.match(empty.body.message, /没有要翻译的中文/)
  const unknown = await invoke(routes, 'translate', { body: { id: 'nope', from: 'zh', text: '你好' } })
  assert.equal(unknown.body.ok, false)
  assert.match(unknown.body.message, /未知的提示词段/)
})

test('save: the page may hand back its own Chinese instead of paying for a second call', async () => {
  const { routes, llm } = boot({ withLlm: true })
  const read = await invoke(routes, 'read')
  const saved = await invoke(routes, 'save', {
    body: {
      revision: read.body.revision,
      segments: { base_ptc: { en: 'Always answer in Chinese.' } },
      translations: { base_ptc: '始终用中文回答。' },
    },
  })
  assert.deepEqual(saved.body.saved.keptZh, ['base_ptc'])
  assert.deepEqual(saved.body.saved.translated, [], 'the hand-written Chinese is kept verbatim')
  await waitForQueue(routes)
  assert.equal(llm.calls.length, 0)

  const after = await invoke(routes, 'read')
  const basePtc = after.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(basePtc.zh, '始终用中文回答。')
  assert.equal(basePtc.zhSource, 'user')
  assert.equal(basePtc.stale, false, 'the kept Chinese belongs to the saved English')
})

test('save: a stale revision comes back as CONFLICT, not as a silent overwrite', async () => {
  const { routes } = boot()
  await invoke(routes, 'save', { body: { revision: 0, segments: { base_ptc: { en: 'a' } } } })
  const conflict = await invoke(routes, 'save', { body: { revision: 0, segments: { base_ptc: { en: 'b' } } } })
  assert.equal(conflict.body.ok, false)
  assert.equal(conflict.body.code, 'CONFLICT')
})

test('save: a slow translation of the OLD English never overwrites the newer Chinese', async () => {
  const llm = gatedLlm()
  const { routes } = boot({ withLlm: true, customLlm: llm })

  const first = await invoke(routes, 'save', {
    body: { revision: 0, segments: { base_ptc: { en: 'Answer in English.' } } },
  })
  assert.deepEqual(first.body.saved.translated, ['base_ptc'], 'the old English went to the queue')
  await llm.started

  const second = await invoke(routes, 'save', {
    body: {
      revision: first.body.revision,
      segments: { base_ptc: { en: 'Always answer in Chinese.' } },
      translations: { base_ptc: '始终用中文回答。' },
    },
  })
  assert.deepEqual(second.body.saved.keptZh, ['base_ptc'])
  assert.deepEqual(second.body.saved.translated, [], 'the hand-written Chinese needs no call of its own')

  llm.release()
  await waitForQueue(routes)

  const after = await invoke(routes, 'read')
  const basePtc = after.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(basePtc.en, 'Always answer in Chinese.')
  assert.equal(basePtc.zh, '始终用中文回答。', 'the stale machine translation must not land')
  assert.equal(basePtc.zhSource, 'user')
  assert.equal(basePtc.stale, false, 'the kept Chinese belongs to the saved English')
})

test('save: a translation that start later still wins over an earlier one that lands later', async () => {
  const llm = gatedLlm()
  const { routes } = boot({ withLlm: true, customLlm: llm })

  const first = await invoke(routes, 'save', {
    body: { revision: 0, segments: { base_ptc: { en: 'First wording.' } } },
  })
  await llm.started
  const second = await invoke(routes, 'save', {
    body: { revision: first.body.revision, segments: { base_ptc: { en: 'Second wording.' } } },
  })
  assert.deepEqual(second.body.saved.translated, ['base_ptc'])

  llm.release()
  await waitForQueue(routes)

  const after = await invoke(routes, 'read')
  const basePtc = after.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(basePtc.en, 'Second wording.')
  assert.equal(basePtc.stale, false, 'whatever is shown must describe the saved English')
})

test('preview: returns exactly what the preset injects, English only', async () => {
  const { routes } = boot()
  const { body } = await invoke(routes, 'preview')
  assert.equal(body.ok, true)
  assert.ok(body.chars > 1200 && body.chars < 3500)
  assert.match(body.text, /^## Language and PTC Discipline/)
  assert.match(body.text, /run_code/)
  assert.doesNotMatch(body.text, /【译】/)
  assert.doesNotMatch(body.text, /基础 PTC 与语言纪律/)
})

test('reset: restores one segment and reports it for translation', async () => {
  const { routes } = boot()
  const original = await invoke(routes, 'read')
  const baseline = original.body.segments.find((segment) => segment.id === 'base_ptc').en
  await invoke(routes, 'save', { body: { revision: 0, segments: { base_ptc: { en: 'changed' } } } })
  await waitForQueue(routes)

  const reset = await invoke(routes, 'reset', { body: { revision: 1, id: 'base_ptc' } })
  assert.equal(reset.body.ok, true)
  const after = reset.body.segments.find((segment) => segment.id === 'base_ptc')
  assert.equal(after.en, baseline)
  assert.ok(Array.isArray(reset.body.translated))
})

test('translate: an unknown segment is refused with a reason', async () => {
  const { routes } = boot()
  const { body } = await invoke(routes, 'translate', { body: { id: 'nope' } })
  assert.equal(body.ok, false)
  assert.match(body.message, /未知的提示词段/)
})
