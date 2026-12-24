// 视频「发送即摘要」：用户一发录屏，就在进入模型之前把它换成预处理好的摘要。
//
// 为什么不靠模型自己调 video()：
//   实测 248 s 录屏，模型拿到的是「文件句柄 + 一个 video(path) 工具」，于是一路
//   调 video、抽帧、放大、再抽帧 —— 26 步 0 页。用户要求：第一次输入就该是切分好的内容。
//
// 机制：监听 agent/pre-step（瀑布），在把消息交给模型之前，把 content 里的视频
// （file 附件块，或文本里 @ 出来的路径）换成 [摘要文字 + 每个阶段一张图]。
// 用户原来打的字保持原样。
//
// 注入形态（2026-11-27 改）：
//   以前把摘要文字塞进**用户消息**的 content，等于替用户说话，模型会把它当用户命令，
//   用户也会看到「画面阶段（逐张给图，不拼图）」「已预处理完毕：不要再反复调 video()」
//   这种写给模型的括号注释。现在拆成两半：
//     * 图 + 一句话的位置说明 → 单独一条 source.kind = 'video-digest' 的消息；
//     * 面向模型的操作提示 → 系统提示词里的固定段落（见 persona），不进对话流。
//   用户原消息一个字都不改。
//
// 图片额度（2026-11-30 session-73adbb3e）：
//   三段录屏各 4 张阶段图 = 12 张，服务端一条回复只收 8 张新图，整轮 400。
//   现在多条录屏平分 image-budget 的 TURN_BUDGET（6 张给 3 段 = 2/2/2），
//   用户自己贴的图先占额度；额度用完的那段只给文字。image-budget 在外层兜底。
//
// 分工：
//   server/video.mjs   —— 只算事实：探测、切阶段、取图、量响度、切语音片段
//   本文件             —— 接 DSH 服务：转写（speechToText）、存图（attachments）、改消息
import { existsSync, readFileSync } from 'node:fs'
import { basename, extname, isAbsolute, resolve } from 'node:path'
import { digest as analyzeDigest, decodeWav, encodeWav } from '../server/video.mjs'
import { TURN_BUDGET, countImages, turnWindow } from './image-budget.js'

export const name = 'video-digest'

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mkv', '.mov', '.avi', '.wmv', '.flv', '.webm', '.m4v', '.mpg', '.mpeg', '.ts'])
// 一段录屏最多几张阶段图：留额度给用户贴的图和后面的工具（符号图鉴、focus）。
const DEFAULT_MAX_IMAGES = 4
/** 等本机转写引擎起来的最长时间：模型已缓存时几秒；要下载 241 MB 时更久，但不该拖死整轮。 */
const PREPARE_TIMEOUT_MS = 90_000
const NOT_READY_MESSAGE = 'Prepare the local speech provider before recording'

/** 附件名是不是视频。file 块只有 name / bytes / sha256，没有 mediaType。 */
function isVideoName(name) {
  return VIDEO_EXTENSIONS.has(extname(String(name ?? '')).toLowerCase())
}

const isImage = (block) => block?.type === 'image'
const pathKey = (path) => String(path).toLowerCase()

/**
 * 文本里 @ 出来的视频路径。
 *
 * 为什么要有这条：真实用法是用户在输入框里打 `@C:\...\xxx.mp4`（或直接粘路径），
 * DSH 把它变成一段**纯文本**，不是 file 附件块 —— 2026-11-23 session-a18a4a7f 里
 * 第一次发录屏就是这样，于是 file 块那条路根本没触发，模型只好自己调 video()，
 * 白多一轮，图还丢了（图在 console.log 里被 JSON.stringify 掉）。
 */
export function videoPathsInText(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const EXT = 'mp4|mkv|mov|avi|wmv|flv|webm|m4v|mpe?g|ts'
  const ROOT = '(?:[A-Za-z]:[\\\\/]|\\\\\\\\)'
  // 三种写法，按可信度从高到低：
  //   ① 带引号的（路径里可以有空格）：@"D:\录像\第一讲 01.mp4"
  //   ② @ 开头的：允许空格 —— DSH 的 @ 引用本来就支持带空格的路径
  //   ③ 裸写的：不允许空格，遇到空白/引号/中文标点就停
  const patterns = [
    new RegExp(`"(${ROOT}[^"]*?\\.(?:${EXT}))"`, 'gi'),
    new RegExp(`@(${ROOT}[^\\r\\n"'<>|?*。，；、]*?\\.(?:${EXT}))\\b`, 'gi'),
    new RegExp(`(${ROOT}[^\\s"'<>|?*\\r\\n]*?\\.(?:${EXT}))\\b`, 'gi'),
  ]
  const found = []
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const raw = match[1].replace(/[)\]}>,.;]+$/, '')
      if (raw.length === 0) continue
      if (!found.includes(raw)) found.push(raw)
    }
  }
  return found
}

/** 把额度平分给几段录屏：6 张给 3 段就是 2/2/2，余数给靠前的；每段最多 cap 张。 */
export function fairShares(budget, count, cap = DEFAULT_MAX_IMAGES) {
  if (!(count > 0)) return []
  const pool = Math.max(0, Math.floor(Number(budget) || 0))
  const each = Math.floor(pool / count)
  const extra = pool % count
  return Array.from({ length: count }, (_, index) => Math.min(cap, each + (index < extra ? 1 : 0)))
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function describeNotReady(state, timeoutMs) {
  const detail = []
  if (state.step) detail.push(`步骤 ${state.step}`)
  if (Number.isFinite(state.completedBytes) && state.totalBytes) {
    detail.push(`下载 ${Math.round(state.completedBytes / 1048576)}/${Math.round(state.totalBytes / 1048576)} MB`)
  }
  if (state.message) detail.push(state.message)
  return new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒仍没就绪（阶段 ${state.phase}${detail.length ? `，${detail.join('，')}` : ''}）`)
}

/**
 * 把本机转写引擎拉起来，等到它真的能用。
 *
 * DSH 的 speechToText.prepare(id) 是同步的、只负责启动准备任务，不等它完成；
 * transcribe 在引擎没就绪（phase 不是 ready / standby）时直接拒绝。2026-11-30
 * session-73adbb3e：三段录屏的讲解全丢，摘要里只剩一句英文报错 —— 旧代码只在
 * transcribe 失败之后才 prepare，而且立刻重试，引擎根本来不及起来。
 *
 * @returns {Promise<{ok: true} | {ok: false, error: Error}>}
 */
async function ensureSpeechReady(service, providerId, { signal, timeoutMs = PREPARE_TIMEOUT_MS } = {}) {
  const read = () => {
    try {
      const entry = service.snapshot?.()?.providers?.find((item) => item.id === providerId)
      const state = entry?.preparation
      return state?.phase ? state : null
    } catch {
      return null
    }
  }
  const usable = (state) => state?.phase === 'ready' || state?.phase === 'standby'
  let state = read()
  if (usable(state)) return { ok: true }

  const kick = () => {
    try {
      service.prepare?.(providerId, {})
      return null
    } catch (error) {
      return error
    }
  }
  let failure = kick()
  if (failure) return { ok: false, error: failure }

  let restarts = 0
  const deadline = Date.now() + timeoutMs
  for (;;) {
    state = read()
    if (state === null) {
      // 这版服务没有 snapshot 可看：给引擎一点启动时间，剩下的交给 transcribe 自己的报错。
      await sleep(2000, signal).catch(() => {})
      return { ok: true }
    }
    if (usable(state)) return { ok: true }
    if (state.phase === 'failed') {
      if (restarts >= 1) return { ok: false, error: new Error(state.message ?? '准备失败') }
      restarts += 1
      failure = kick()
      if (failure) return { ok: false, error: failure }
    }
    if (Date.now() > deadline) return { ok: false, error: describeNotReady(state, timeoutMs) }
    await sleep(250, signal)
  }
}

const friendly = (message) => (
  String(message ?? '').includes(NOT_READY_MESSAGE) ? '本机转写引擎没就绪（transcribe 被拒）' : String(message ?? '')
)

/**
 * 逐段转写。失败必须带出原因 —— 旧的实现把 error 丢掉，只留空字符串，
 * 模型看到「有音频、有 1 步、没文字」只能去抽帧猜（2026-11-23 实测）。
 */
async function transcribeSpans(ctx, spans, audioPath, { language, signal, prepareTimeoutMs } = {}) {
  const service = ctx.get('speechToText')
  if (!service) {
    return spans.map((span) => ({ ...span, text: '', error: '本机没有语音转写服务（speechToText 未启用）' }))
  }
  const cancel = signal ?? new AbortController().signal
  const samples = decodeWav(readFileSync(audioPath))
  const out = []
  /** 已经确认就绪的 provider：同一段视频的后续片段不再重复等。 */
  let readyProvider = null
  /** 引擎等不起来：后面的片段直接给同一句原因，不每段再等一遍。 */
  let engineDown = null
  for (const span of spans) {
    const from = Math.max(0, Math.floor(span.t0 * 16000))
    const to = Math.min(samples.length, Math.ceil(span.t1 * 16000))
    if (to - from < 1600) {
      out.push({ ...span, text: '', error: '片段短于 0.1 秒' })
      continue
    }
    if (engineDown) {
      out.push({ ...span, text: '', error: engineDown })
      continue
    }
    const audio = encodeWav(samples.subarray(from, to))
    let spec
    try {
      spec = service.resolve({ audio, ...(language ? { language } : {}) })
    } catch (error) {
      out.push({ ...span, text: '', error: `转写参数无法解析：${error.message}` })
      continue
    }
    const attempt = async () => {
      if (readyProvider !== spec.provider) {
        const state = await ensureSpeechReady(service, spec.provider.info.id, { signal: cancel, timeoutMs: prepareTimeoutMs })
        if (!state.ok) return { error: `本机转写引擎没就绪：${state.error.message}`, fatal: true }
        readyProvider = spec.provider
      }
      try {
        return { result: await service.transcribe(spec, cancel) }
      } catch (error) {
        readyProvider = null
        return { error: friendly(error?.message ?? error) }
      }
    }
    let outcome = await attempt()
    // 引擎中途退出之类的：重新拉起来再试一次；等不起来的那种不再等第二遍。
    if (outcome.error && !outcome.fatal) outcome = await attempt()
    if (outcome.error) {
      if (outcome.fatal) engineDown = outcome.error
      out.push({ ...span, text: '', error: outcome.error })
      continue
    }
    const text = String(outcome.result?.text ?? '').trim()
    out.push({ ...span, text, ...(text ? {} : { error: '转写返回空文本' }) })
  }
  return out
}

/**
 * 跑一次视频摘要并拼成 content 块（文字 + 逐张图）。
 * maxImages = 0 表示本轮图片额度已用完：阶段照常划、讲解照常转，只是不附图。
 * @returns {Promise<{blocks: object[], digest: object}>}
 */
export async function buildDigest(ctx, path, {
  at = null, maxImages = DEFAULT_MAX_IMAGES, language, signal, workRoot, prepareTimeoutMs,
} = {}) {
  const textOnly = at === null && !(maxImages > 0)
  const result = await analyzeDigest(path, {
    maxPages: textOnly ? DEFAULT_MAX_IMAGES : Math.min(Math.max(maxImages, 1), 8),
    at,
    workRoot,
    transcribe: (spans, audioPath) => transcribeSpans(ctx, spans, audioPath, { language, signal, prepareTimeoutMs }),
  })

  // 只要「某一秒的那张图」，而且摘要是缓存命中的 → 只发那一张 + 一行说明。
  //
  // 2026-11-24 session-400917a2：模型用 video({path, at:245/500/565/700/742}) 连要 5 张图，
  // 每次都把 3.5 KB 的全量摘要重发一遍（前后 17.6 KB 重复上下文）。它要的是图，不是摘要。
  const frameOnly = at !== null && result.cached === true && result.extra.length > 0
  let shots = frameOnly
    ? result.extra.map((item) => item.shot)
    : [...result.pages.map((page) => page.shot), ...result.extra.map((item) => item.shot)]
  if (textOnly) shots = []
  else if (at === null) shots = shots.slice(0, Math.max(maxImages, 1))

  const attachments = ctx.get('attachments')
  const blocks = []
  let images = []
  if (attachments && shots.length > 0) {
    const asImage = (shot) => ({
      data: readFileSync(shot.path),
      mediaType: shot.mimeType ?? 'image/png',
      name: basename(shot.path),
    })
    try {
      images = await attachments.saveImages(shots.map(asImage))
    } catch (error) {
      // 图片总量超限时逐张退让，一张都进不去就只给路径 —— 绝不因此让整轮失败。
      images = []
      for (const shot of shots) {
        try {
          const [saved] = await attachments.saveImages([asImage(shot)])
          images.push(saved)
        } catch {
          break
        }
      }
      result.text += `\n（部分图片因总量限制没进上下文：${error.message}）`
    }
  }

  if (frameOnly) {
    const shotAt = result.extra[0]
    blocks.push({
      type: 'text',
      text: `录屏 ${clockOf(result.meta.duration)} 的 ${clockOf(shotAt.t)} 这一帧。`,
    })
  } else {
    if (textOnly) {
      // 只陈述事实：为什么没图、图在哪。要不要去看由 persona 里的固定段落说。
      result.text += '\n（这条摘要没有附阶段图：本轮的图片额度已用在其它录屏或图片上。各阶段的整页图在「原图目录」下的 stage-XX.png。）'
    }
    blocks.push({ type: 'text', text: result.text })
  }
  for (let index = 0; index < images.length; index += 1) {
    blocks.push({ type: 'image', attachment: images[index] })
  }
  return { blocks, digest: result, frameOnly, meta: result.meta }
}

/** 秒 → m:ss；本地一份，别为了一个格式化去 import 整条管线。 */
function clockOf(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 摘要失败时的一句话：路径留着，模型还能自己试一次。 */
function failureBlocks(path, error) {
  return [{
    type: 'text',
    text: `[视频「${basename(path)}」预处理失败：${String(error?.message ?? error)}。`
      + `可以直接用 video({path:"${path}"}) 再试一次，或先问用户要关键页的截图。]`,
  }]
}

/** 同一份文件、同样张数只摘要一次；张数变了要重取图（阶段划分走磁盘缓存，不重新解码）。 */
async function digestForPath(ctx, path, { cache, signal, maxImages, workRoot }) {
  const key = `${pathKey(path)}:${maxImages}`
  const hit = cache.get(key)
  if (hit) return hit
  let entry
  try {
    entry = await buildDigest(ctx, path, { signal, maxImages, workRoot })
  } catch (error) {
    entry = { blocks: failureBlocks(path, error) }
  }
  cache.set(key, entry)
  return entry
}

/**
 * 扫一条用户消息里的视频目标（file 附件块 + 文本里 @ 的路径）。
 *
 * 单独拿出来是为了让 apply() 能先全局扫一遍窗口里的所有新录屏、再统一平分图片额度
 * （2026 审计 C-15：以前每条消息各自 fairShares，三份分三条发就变成 4/2/0）。
 */
function scanMessage(ctx, message) {
  const content = Array.isArray(message?.content) ? message.content : []
  const targets = []
  const add = (path) => {
    const key = pathKey(path)
    if (!targets.some((target) => target.key === key)) targets.push({ path, key })
  }
  const notes = []
  const isVideoFile = (block) => block.type === 'file' && isVideoName(block.attachment?.name)

  for (const block of content) {
    // ① file 附件块：视频
    if (isVideoFile(block)) {
      const path = ctx.get('attachments')?.fileHostPath?.(block.attachment)
      if (!path) {
        notes.push({ type: 'text', text: `[视频「${block.attachment.name}」已上传，但当前环境拿不到可读路径，无法预处理。]` })
        continue
      }
      add(path)
    }
    // ② 文本块里 @ 出来的视频路径：保留用户原话，摘要另起一条
    if (block.type === 'text' && !String(block.text ?? '').includes('<video-digest>')) {
      for (const raw of videoPathsInText(block.text)) {
        const path = isAbsolute(raw) ? raw : resolve(raw)
        if (existsSync(path)) add(path)
      }
    }
  }

  const kept = content.filter((block) => !isVideoFile(block))
  const removedAny = kept.length !== content.length
  return { targets, notes, kept, removedAny }
}

/**
 * 一条用户消息 → { userMessage, digestMessage, imageCount } | null。
 *
 * userMessage 只删掉「视频附件块」；用户打的字一律原样保留，摘要单独成一条消息，
 * 不再顶替用户说话。同一路径已在会话里有过摘要（covered）的不再注入。
 *
 * `planned` 是 apply() 对**本轮窗口内全部新录屏**统一分好的 pathKey → 张数（C-15）。
 * 没有 planned（窗口外的旧消息）时才退回旧的「按本条消息平分」或沿用上次张数。
 */
async function splitMessage(ctx, message, { cache, shares, covered, budget, signal, planned }) {
  const { targets, notes, kept, removedAny } = scanMessage(ctx, message)
  const fresh = targets.filter((target) => !covered.has(target.key))
  if (fresh.length === 0 && notes.length === 0 && !removedAny) return null

  // 没有全局计划时（窗口外的消息）：按本条消息平分或沿用上次张数。
  const shares_ = !planned && budget !== null ? fairShares(budget, fresh.length) : null
  const digestContent = [...notes]
  for (const [index, target] of fresh.entries()) {
    const previous = shares.get(target.key) ?? DEFAULT_MAX_IMAGES
    const share = planned ? (planned.get(target.key) ?? 0) : (shares_ === null ? previous : shares_[index])
    const maxImages = Math.min(previous, share)
    const entry = await digestForPath(ctx, target.path, { cache, signal, maxImages })
    shares.set(target.key, maxImages)
    covered.add(target.key)
    digestContent.push(...entry.blocks)
  }

  return {
    userMessage: kept.length > 0 ? { ...message, content: kept } : null,
    digestMessage: digestContent.length > 0
      ? {
        // 2026-11-30：注入的 user 消息必须带非空 id，否则日志落盘后重开会话直接
        // 「历史加载失败」（lacks an identified message）。用路径+时间的确定性前缀，
        // 同一段录屏重复注入也不会撞成同一个 id。
        id: `eplan-video-digest-${Date.now().toString(36)}-${digestContent.length}`,
        role: 'user',
        source: { kind: 'video-digest', form: 'snapshot', paths: fresh.map((target) => target.path) },
        content: digestContent,
      }
      : null,
    imageCount: digestContent.filter(isImage).length,
  }
}

export function apply(ctx) {
  const cache = new Map()
  /** pathKey → 上次这段录屏分到的张数（窗口外重新注入时沿用，缓存才命中）。 */
  const shares = new Map()
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    const messages = decision.messages
    // 服务端只数「最后一条 assistant 之后」的新图：窗口里已有的图（用户自己贴的）先占额度。
    const window_ = turnWindow(messages)
    const windowImages = countImages(window_)
    // 会话里已经有的摘要（source.paths）覆盖了的文件不再注入第二次。
    const covered = new Set()
    for (const message of messages) {
      if (message?.source?.kind !== 'video-digest') continue
      for (const path of Array.isArray(message.source.paths) ? message.source.paths : []) covered.add(pathKey(path))
    }

    const isDirectMessage = (message) =>
      message.role === 'user' && (message.source?.kind === 'user' || message.source?.kind === undefined)
    const windowStart = messages.length - window_.length

    // C-15：先按消息顺序扫一遍窗口里所有新的录屏目标（同一路径只算一次），把本轮剩余
    // 图片额度（TURN_BUDGET - 窗口里已有的图）一次性平分后再逐条构造摘要。
    // 三段录屏分三条用户消息发，也是 2/2/2，而不是各自 fairShares 得到的 4/2/0。
    const freshTargets = []
    const seenTargets = new Set()
    for (let index = windowStart; index < messages.length; index += 1) {
      const message = messages[index]
      if (!isDirectMessage(message)) continue
      try {
        for (const target of scanMessage(ctx, message).targets) {
          if (covered.has(target.key) || seenTargets.has(target.key)) continue
          seenTargets.add(target.key)
          freshTargets.push(target)
        }
      } catch {
        // 某条消息扫描失败：留给主循环按原路兜底，不影响其它消息。
      }
    }
    const planned = new Map()
    if (freshTargets.length > 0) {
      const turnShares = fairShares(Math.max(0, TURN_BUDGET - windowImages), freshTargets.length)
      freshTargets.forEach((target, position) => planned.set(target.key, turnShares[position]))
    }

    let touched = false
    const out = []
    for (let index = 0; index < messages.length; index += 1) {
      const message = messages[index]
      // 只看真正的用户输入；摘要自己那条、系统提醒、技能注入一律不碰。
      if (!isDirectMessage(message)) {
        out.push(message)
        continue
      }
      const inWindow = index >= windowStart
      try {
        const split = await splitMessage(ctx, message, {
          cache,
          shares,
          covered,
          budget: inWindow ? Math.max(0, TURN_BUDGET - windowImages) : null,
          planned: inWindow ? planned : undefined,
          signal: payload.signal,
        })
        if (split) {
          if (split.userMessage) out.push(split.userMessage)
          if (split.digestMessage) out.push(split.digestMessage)
          touched = true
          continue
        }
      } catch {
        // 摘要出任何问题都不能挡住这一轮：退回原消息，模型还有 video() 可用。
      }
      out.push(message)
    }
    return touched ? { ...decision, messages: out } : decision
  }, { prepend: true })
}
