/**
 * 复合子个体 · 执行层提示词 —— 宿主半边。
 *
 * 页面在 `client.js`（Settings → 复合子个体 · 执行层提示词）。这一半负责：
 *   · 六条同源路由读写 `<profile>/composite-prompt/prompt.json`；
 *   · 保存之后把**改动过的那几段**排进翻译队列，段内**一次 LLM 调用**译成中文；
 *   · 反向：把编辑过的中文用一次 LLM 调用译回英文（对照用，写进英文草稿，不自动覆盖）；
 *   · 暴露 `/preview`，返回的就是 `store.render()` 的原文——验收时可以直接读它，
 *     不需要起会话、不需要看日志。
 *
 * 翻译是「对照」，不是「替换」：英文永远是进入请求的那一份，中文只是并排的阅读与
 * 编辑辅助层，任何路径都不会让 `zh` 出现在请求或 `render()` 里。
 *
 * 为什么不用生成的设置 RPC：它每次页面加载只镜像一次命名空间，而本包是「装完之后
 * 立刻要有页面」的那一类（同 profile 里 normal-moxe 的 index.js 也是这么做的）。
 * 所以这里用应用自己的 webServer 挂同源路由，并且只信回环地址 + 同源 Origin。
 */
import { hostRejection, isTrustedLoopback as isTrusted, writeJson } from '../../shared/http-guard.js'
import { createLlmTranslator } from './llm-translate.js'
import { assembleTranslation, planFragments } from './translate-split.js'
import { maskCode, unmaskCode } from './code-mask.js'
import { resolveDataDir } from './data-dir.js'
import { MAX_SEGMENT_CHARS, MAX_TOTAL_CHARS, StoreError, createStore, sha256 } from './prompt-store.js'

export const name = 'composite-prompt'

/** 依赖浏览器 HTTP 载体，以及 Host 的准入服务（见 hostRejection）。 */
export const inject = ['webServer', 'connection']

/** 路由前缀。 */
const PREFIX = '/api/composite-prompt'

/** 单个请求体的上限：一次保存可能带全部 11 段。 */
const MAX_BODY_BYTES = 1024 * 1024

/** 匿名网页翻译兜底时单次提交的字符数上限（LLM 路径不分片）。 */
const FRAGMENT_CHARS = 3000

/** 匿名网页翻译兜底时单次请求的超时。 */
const FRAGMENT_TIMEOUT_MS = 20000

/** 失败后重试一次前的等待。 */
const RETRY_DELAY_MS = 1500

/** 目标语言：简体中文（英文方向用 'en'）。 */
const TARGET_LANGUAGE = 'zh-CN'

/** 反向（中→英）的目标语言。 */
const TARGET_LANGUAGE_EN = 'en'

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** @param {unknown} error */
function messageOf(error) {
  if (error === null || error === undefined) return '未知错误'
  if (typeof error === 'string') return error
  if (error instanceof Error) return error.message
  return String(error)
}

/** Whether the failure looks like "the provider rejected this much text". */
function looksLikeInputLimit(error) {
  const text = `${error?.code ?? ''} ${messageOf(error)}`
  return /INPUT|TOO_LONG|TOOLONG|LIMIT|maxTextChars|too long|payload/i.test(text)
}

/** @param {import('node:http').IncomingMessage} request */
async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(Buffer.from(chunk))
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * 翻译队列：一次只译一段，同段重复入队合并，失败只记在状态里，不影响保存。
 *
 * 每一段 = **一次 LLM 调用**（`ctx.llm`，走用户当前的默认模型路由）。只有当 Host
 * 没有默认模型路由时，才退回匿名网页翻译（那一路才需要分片与代码遮罩）。
 *
 * @param {{ get: (name: string) => any, logger?: any }} ctx
 * @param {ReturnType<typeof createStore>} store
 * @param {ReturnType<typeof createLlmTranslator>} llm
 */
function createTranslationQueue(ctx, store, llm) {
  /** @type {{ id: string, seq: number }[]} */
  const queue = []
  /** @type {Map<string, { state: 'queued' | 'running' | 'done' | 'error', error: string, at: string }>} */
  const stats = new Map()
  let running = false

  const setState = (id, state, error = '') => {
    stats.set(id, { state, error, at: new Date().toISOString() })
  }

  /**
   * One fragment through the anonymous web translator, with one retry and one
   * optional halving for oversized input.
   * @param {any} translator
   * @param {string} text
   * @param {string} targetLanguage
   * @param {string} provider
   * @param {number} depth
   * @returns {Promise<string>}
   */
  async function translateFragmentWeb(translator, text, targetLanguage, provider, depth = 0) {
    const call = async () => {
      const request = { text, targetLanguage }
      if (provider.length > 0) request.provider = provider
      const spec = translator.resolve(request)
      return await translator.translate(spec, AbortSignal.timeout(FRAGMENT_TIMEOUT_MS))
    }
    try {
      return await call()
    } catch (error) {
      if (depth < 2 && looksLikeInputLimit(error)) {
        const plans = planFragments(text, Math.max(400, Math.ceil(text.length / 2)))
        const parts = []
        for (const plan of plans) {
          parts.push(await translateFragmentWeb(translator, plan.text, targetLanguage, provider, depth + 1))
        }
        return assembleTranslation(plans, parts)
      }
      await sleep(RETRY_DELAY_MS)
      return await call()
    }
  }

  /**
   * Whole-text translation in one direction, LLM first.
   *
   * @param {string} text
   * @param {'en->zh' | 'zh->en'} direction
   * @returns {Promise<{ text: string, via: 'llm' | 'web' }>}
   */
  async function translateText(text, direction) {
    if (text.trim().length === 0) return { text: '', via: llm.available() ? 'llm' : 'web' }
    if (llm.available()) return { text: await llm.translate({ text, direction }), via: 'llm' }

    // Fallback: anonymous web translation, code masked and text fragmented.
    const translator = ctx.get('translator')
    if (translator === undefined || translator === null) {
      throw new Error(
        '翻译服务不可用：Host 既没有可用的默认模型路由（agentDefaultModel），也没有挂载 dsh-experimental-translator。',
      )
    }
    const targetLanguage = direction === 'zh->en' ? TARGET_LANGUAGE_EN : TARGET_LANGUAGE
    const settings = store.state().settings
    const provider = typeof settings.provider === 'string' ? settings.provider : ''
    const { text: masked, slots } = maskCode(text)
    const plans = planFragments(masked, FRAGMENT_CHARS)
    if (plans.length === 0) return { text: '', via: 'web' }
    const parts = []
    for (const plan of plans) parts.push(await translateFragmentWeb(translator, plan.text, targetLanguage, provider))
    return { text: unmaskCode(assembleTranslation(plans, parts), slots).trim(), via: 'web' }
  }

  /**
   * Translate one segment's stored English and keep the result as its reference.
   * @param {string} id
   * @param {number} seq the ticket this attempt was started under.
   */
  async function translateSegment(id, seq) {
    const state = store.state()
    const segment = state.segments[id]
    if (segment === undefined) throw new Error(`未知的提示词段：${id}`)
    const english = segment.en
    if (english.trim().length === 0) {
      store.setTranslation({ id, zh: '', hash: sha256(english), seq })
      return
    }
    const result = await translateText(english, 'en->zh')
    store.setTranslation({ id, zh: result.text, source: result.via, hash: sha256(english), seq })
  }

  async function pump() {
    if (running) return
    running = true
    try {
      while (queue.length > 0) {
        const entry = queue.shift()
        if (entry === undefined) break
        const { id, seq } = entry
        setState(id, 'running')
        try {
          await translateSegment(id, seq)
          setState(id, 'done')
        } catch (error) {
          const message = messageOf(error)
          setState(id, 'error', message)
          ctx.logger?.warn?.(`composite-prompt: 翻译 ${id} 失败: ${message}`)
        }
      }
    } finally {
      running = false
    }
  }

  return {
    /** @param {string[]} ids */
    enqueue(ids) {
      const queued = []
      for (const id of ids) {
        const known = store.baseline.segments[id]
        if (known === undefined) continue
        const seq = store.nextTicket()
        // 同一段已经在排队时，新的一次**顶掉**旧的那次并取到更大的票：
        // 被顶掉的那次哪怕已经在路上，回来时也会因为票更小而写不进去。
        const at = queue.findIndex((entry) => entry.id === id)
        if (at >= 0) queue.splice(at, 1)
        queue.push({ id, seq })
        setState(id, 'queued')
        queued.push(id)
      }
      if (queued.length > 0 && !running) void pump()
      return queued
    },
    status() {
      return Object.fromEntries([...stats].map(([id, entry]) => [id, { ...entry }]))
    },
    busy() {
      return running || queue.length > 0
    },
    /** On-demand translation for the反向 button: one call, nothing stored. */
    translateText,
  }
}

export function apply(ctx) {
  // Both halves of this package resolve the same directory (see data-dir.js).
  const resolved = resolveDataDir(ctx)
  const store = createStore({ dataDir: resolved.dir })
  const llm = createLlmTranslator(ctx)
  const queue = createTranslationQueue(ctx, store, llm)

  /** What the page needs to know about the translation backend. */
  const translatorInfo = () => {
    const llmInfo = llm.describe()
    const hasWeb = ctx.get('translator') !== undefined && ctx.get('translator') !== null
    return {
      available: llmInfo.ready || hasWeb,
      kind: llmInfo.ready ? 'llm' : hasWeb ? 'web' : 'none',
      provider: llmInfo.provider,
      model: llmInfo.model,
    }
  }

  /** Project the store into the page payload. */
  const project = () => {
    const state = store.state()
    const translations = queue.status()
    let total = 0
    const segments = state.order.map((id) => {
      const segment = state.segments[id]
      if (segment.enabled) total += segment.en.trim().length
      const translation = translations[id]
      return {
        ...segment,
        zhState: translation?.state ?? 'idle',
        zhError: translation?.error ?? '',
      }
    })
    return {
      revision: state.revision,
      updatedAt: state.updatedAt,
      settings: state.settings,
      limits: { segment: MAX_SEGMENT_CHARS, total: MAX_TOTAL_CHARS, fragment: FRAGMENT_CHARS },
      total,
      segments,
      translator: translatorInfo(),
      storage: { file: store.dataFile, dir: store.dataDir, source: resolved.source },
    }
  }

  /** Segment ids whose `en` differs between the current stored state and a save body. */
  const changedEnglish = (body) => {
    const current = store.state()
    const changes = body?.segments
    if (changes === null || typeof changes !== 'object') return []
    const ids = []
    for (const [id, patch] of Object.entries(changes)) {
      const segment = current.segments[id]
      if (segment === undefined) continue
      if (patch === null || typeof patch !== 'object') continue
      if (typeof patch.en === 'string' && patch.en !== segment.en) ids.push(id)
    }
    return ids
  }

  const handlers = {
    async read() {
      return { ok: true, ...project(), queueBusy: queue.busy() }
    },

    async save(body) {
      const changed = changedEnglish(body)
      const state = store.save(body)

      // The page can hand back its own Chinese (it edited the reference pane and
      // translated that into English): keep it verbatim instead of paying for a
      // second call that would only paraphrase the reader's own words.
      //
      // 手写译文也算一次「写入」：它取到的票必须比在路上的那些机器翻译都新，
      // 否则「先存新版英文 + 手改中文，旧请求后回来」照样会被旧译文盖掉。
      const kept = []
      const handed = body?.translations
      if (handed !== null && typeof handed === 'object') {
        const after = store.state()
        for (const [id, zh] of Object.entries(handed)) {
          if (typeof zh !== 'string') continue
          if (store.baseline.segments[id] === undefined) continue
          const segment = after.segments[id]
          if (segment === undefined) continue
          try {
            const hash = sha256(segment.en)
            store.setTranslation({ id, zh, source: 'user', hash, seq: store.nextTicket() })
            kept.push(id)
          } catch (error) {
            ctx.logger?.warn?.(`composite-prompt: 保存手改译文 ${id} 失败: ${messageOf(error)}`)
          }
        }
      }

      const pending = changed.filter((id) => !kept.includes(id))
      const queued = pending.length > 0 ? queue.enqueue(pending) : []
      return {
        ok: true,
        ...project(),
        saved: { segments: Object.keys(body?.segments ?? {}), translated: queued, keptZh: kept },
        revisionEcho: state.revision,
      }
    },

    async reset(body) {
      const state = store.reset(body)
      const ids = typeof body?.id === 'string' && body.id.length > 0 ? [body.id] : state.order
      const needsTranslation = ids.filter((id) => {
        const segment = store.state().segments[id]
        return segment !== undefined && segment.en.trim().length > 0 && (segment.zh.length === 0 || segment.stale)
      })
      const queued = needsTranslation.length > 0 ? queue.enqueue(needsTranslation) : []
      return { ok: true, ...project(), translated: queued }
    },

    /**
     * Translation.
     *
     * Two shapes:
     *   · `{ id | all: true }` — queue the stored English for its Chinese reference
     *     (one LLM call per segment, background, state visible through `/status`);
     *   · `{ id, from: 'zh', text }` — translate the page's edited Chinese back into
     *     English with one call and return it. Nothing is stored: the page puts it in
     *     the English draft, and the human decides whether to save it.
     */
    async translate(body) {
      const state = store.state()
      const info = translatorInfo()
      if (!info.available) {
        return {
          ok: false,
          message:
            '翻译服务不可用：Host 既没有可用的默认模型路由（agentDefaultModel），也没有挂载 dsh-experimental-translator。',
        }
      }

      if (body?.from === 'zh') {
        const id = typeof body?.id === 'string' ? body.id : ''
        if (store.baseline.segments[id] === undefined) {
          return { ok: false, message: `未知的提示词段：${id}` }
        }
        const text = typeof body?.text === 'string' ? body.text : ''
        if (text.trim().length === 0) return { ok: false, message: '没有要翻译的中文。' }
        if (text.length > MAX_SEGMENT_CHARS) {
          return { ok: false, code: 'TOO_LARGE', message: `中文超过单段上限 ${MAX_SEGMENT_CHARS} 字符。` }
        }
        const result = await queue.translateText(text, 'zh->en')
        return { ok: true, direction: 'zh->en', via: result.via, text: result.text, translator: info }
      }

      const ids =
        body?.all === true
          ? state.order.filter((id) => state.segments[id].en.trim().length > 0)
          : typeof body?.id === 'string'
            ? [body.id]
            : []
      if (ids.length === 0) return { ok: false, message: '没有要翻译的段。' }
      const unknown = ids.filter((id) => store.baseline.segments[id] === undefined)
      if (unknown.length > 0) return { ok: false, message: `未知的提示词段：${unknown.join(', ')}` }
      const queued = queue.enqueue(ids)
      return { ok: true, queued, ...project() }
    },

    async status() {
      return { ok: true, revision: store.revision(), queue: queue.status(), queueBusy: queue.busy() }
    },

    async preview() {
      const text = store.render()
      return { ok: true, chars: text.length, text }
    },

    /** Where the file lives and why — the page shows it, and a human can check it. */
    async info() {
      return {
        ok: true,
        dataFile: store.dataFile,
        dataDir: store.dataDir,
        resolution: resolved.source,
        revision: store.revision(),
      }
    },
  }

  ctx.effect(() => {
    const disposeRoutes = Object.entries(handlers).map(([route, handler]) =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${PREFIX}/${route}`,
        handler: async (request, response) => {
          // 先问宿主：它给的 401/403 就是终审，直接照它回。
          const rejection = hostRejection(ctx, request)
          if (rejection !== undefined) {
            writeJson(response, rejection, { ok: false, message: 'forbidden' })
            return
          }
          if (!isTrusted(request)) {
            writeJson(response, 403, { ok: false, message: 'forbidden' })
            return
          }
          if (request.method !== 'POST') {
            writeJson(response, 405, { ok: false, message: 'method not allowed' })
            return
          }
          const body = await readBody(request)
          if (body === undefined) {
            writeJson(response, 400, { ok: false, message: '请求体不是合法 JSON，或超过大小上限。' })
            return
          }
          try {
            writeJson(response, 200, await handler(body))
          } catch (error) {
            if (error instanceof StoreError) {
              writeJson(response, 200, { ok: false, code: error.code, message: error.message })
              return
            }
            writeJson(response, 200, { ok: false, message: messageOf(error) })
          }
        },
      }),
    )
    return () => {
      for (const dispose of disposeRoutes) dispose?.()
    }
  }, 'composite-prompt: routes')

  ctx.logger?.info?.(`composite-prompt: 提示词文件 ${store.dataFile}（来源 ${resolved.source}）`)
}

export default { name, inject, apply }
