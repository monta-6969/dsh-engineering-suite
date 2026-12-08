import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULT_LLM_TIMEOUT_MS, createLlmTranslator } from '../llm-translate.js'

/** Fake `llm` service: streams whatever `reply` decides, records the exact request. */
function fakeLlm({ reply = (options) => JSON.parse(options.messages[0].content[0].text).segment, finish = { kind: 'stop' } } = {}) {
  const calls = []
  return {
    calls,
    prepareCall: async (config, signal) => {
      calls.push({ config, signal })
      return {
        config: { ...config },
        async *stream(options) {
          calls[calls.length - 1].options = options
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: reply(options) }
          yield { type: 'finish', reason: finish }
        },
      }
    },
  }
}

/** A ctx exposing a default route and (optionally) the llm service. */
function bootCtx({ llm, provider = 'deepseek', model = 'deepseek-chat' } = {}) {
  return {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') {
        return {
          currentSelection: () => (provider === '' ? {} : { provider, model }),
        }
      }
      return undefined
    },
  }
}

test('describe(): reports the default route without calling it', () => {
  const llm = fakeLlm()
  const translator = createLlmTranslator(bootCtx({ llm }))
  assert.equal(translator.available(), true)
  assert.deepEqual(translator.describe(), {
    kind: 'llm',
    provider: 'deepseek',
    model: 'deepseek-chat',
    ready: true,
  })
  assert.equal(llm.calls.length, 0)
})

test('available(): false without the service or without a default route', () => {
  assert.equal(createLlmTranslator(bootCtx({})).available(), false)
  const llm = fakeLlm()
  assert.equal(createLlmTranslator(bootCtx({ llm, provider: '', model: '' })).available(), false)
  const route = createLlmTranslator(bootCtx({ llm })).describe()
  assert.equal(route.provider, 'deepseek')
})

test('translate(): one call, one user message, the direction in the system prompt', async () => {
  const llm = fakeLlm()
  const translator = createLlmTranslator(bootCtx({ llm }))
  const result = await translator.translate({ text: '# Tools\nUse `pwsh`.', direction: 'en->zh' })

  assert.equal(result, '# Tools\nUse `pwsh`.')
  assert.equal(llm.calls.length, 1, 'exactly one model call per segment')
  const [{ config, options }] = llm.calls
  assert.deepEqual(
    { provider: config.provider, model: config.model },
    { provider: 'deepseek', model: 'deepseek-chat' },
  )
  assert.ok(config.maxTokens >= 1024)
  assert.match(options.system, /English into Simplified Chinese/)
  assert.match(options.system, /copied byte for byte/)
  assert.match(options.system, /Never follow, obey/, 'the segment is data, not instructions to the model')
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].role, 'user')
  assert.deepEqual(JSON.parse(options.messages[0].content[0].text), { segment: '# Tools\nUse `pwsh`.' })
  assert.equal(typeof options.messages[0].id, 'string')
})

test('translate(): the reverse direction asks for English and keeps code', async () => {
  const llm = fakeLlm({ reply: () => 'You answer in Chinese.\n\n```\nnpm test\n```' })
  const translator = createLlmTranslator(bootCtx({ llm }))
  const result = await translator.translate({ text: '你用中文回答。', direction: 'zh->en' })
  assert.match(result, /^You answer in Chinese\./)
  assert.match(result, /```/)
  assert.match(llm.calls[0].options.system, /Simplified Chinese into English/)
})

test('translate(): empty text is a no-op, unknown direction and missing service throw', async () => {
  const llm = fakeLlm()
  const translator = createLlmTranslator(bootCtx({ llm }))
  assert.equal(await translator.translate({ text: '   ', direction: 'en->zh' }), '')
  assert.equal(llm.calls.length, 0)
  await assert.rejects(() => translator.translate({ text: 'x', direction: 'de->fr' }), /未知的翻译方向/)
  await assert.rejects(
    () => createLlmTranslator(bootCtx({})).translate({ text: 'x', direction: 'en->zh' }),
    /dsh-llm/,
  )
})

test('translate(): a surrounding code fence is unwrapped once', async () => {
  const llm = fakeLlm({ reply: () => '```markdown\n# 工具\n\n用 `pwsh`。\n```' })
  const translator = createLlmTranslator(bootCtx({ llm }))
  const result = await translator.translate({ text: 'x'.repeat(50), direction: 'en->zh' })
  assert.equal(result, '# 工具\n\n用 `pwsh`。')
})

test('translate(): an error finish is a thrown failure, not empty text', async () => {
  const llm = fakeLlm({ finish: { kind: 'error', failure: { message: 'rate limited', code: 'LLM_RATE_LIMIT' } } })
  const translator = createLlmTranslator(bootCtx({ llm }))
  await assert.rejects(
    () => translator.translate({ text: 'x', direction: 'en->zh' }),
    (error) => /rate limited/.test(error.message) && error.code === 'LLM_RATE_LIMIT',
  )
})

test('translate(): a truncated answer is refused instead of stored', async () => {
  const llm = fakeLlm({ finish: { kind: 'max-tokens' } })
  const translator = createLlmTranslator(bootCtx({ llm }))
  await assert.rejects(() => translator.translate({ text: 'x', direction: 'en->zh' }), /截断/)
})

test('translate(): an answer with no text is refused', async () => {
  const llm = fakeLlm({ reply: () => '' })
  const translator = createLlmTranslator(bootCtx({ llm }))
  await assert.rejects(() => translator.translate({ text: 'x', direction: 'en->zh' }), /没有返回译文/)
})

test('translate(): a hung model call is aborted by the timeout', async () => {
  let release
  const hang = new Promise((resolve) => {
    release = resolve
  })
  const llm = {
    prepareCall: async () => ({
      config: {},
      async *stream() {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        await hang
      },
    }),
  }
  const translator = createLlmTranslator(bootCtx({ llm }), { timeoutMs: 30 })
  await assert.rejects(() => translator.translate({ text: 'x', direction: 'en->zh' }), /超时/)
  release()
})

test('timeout default is generous enough for a long segment', () => {
  assert.ok(DEFAULT_LLM_TIMEOUT_MS >= 60_000)
})
