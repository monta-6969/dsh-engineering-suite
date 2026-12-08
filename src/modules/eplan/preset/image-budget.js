/**
 * 一条回复最多能带几张图：在插件这一层自己守住，别等模型服务端 400。
 *
 * 服务端的窗口是「最后一条 assistant 消息之后的全部新图」（2026-11-30 实测原话：
 * "This turn adds 12 images (the images after the last assistant message); this model takes
 * at most 8 new images per turn"）。8 是硬限制，这里留 2 张余量给用户自己贴的图 → 6。
 *
 * 两条通路一起盖：
 *   ① agent/pre-step（prepend，排在 video-digest / bootstrap 外层）：进入模型之前，
 *      把窗口里超出的图就地换成一行文字。2026-11-30 session-73adbb3e：三段录屏各 4 张
 *      阶段图 = 12 张，整轮直接 INVALID_REQUEST，程序白跑，用户只看到红字。
 *      旧的实现只在这里「数一数」，真正能挡的只有工具结果那条路。
 *   ② tools/post-execute：工具结果里的图（decision.content 与 PTC 子调用 additionalContexts）
 *      接着窗口里已有的图继续计数。
 *
 * 超额的图换成「原图路径 + 怎么看」—— 图本来已经落盘，换文字不丢信息，
 * 只是让模型下一轮用 read_image 单独看，比整轮失败好得多。
 *
 * 为什么在插件层而不是提示词里：提示词只能说「别多调」，管不住模型真的调两次；
 * 这里按实际进入请求的图片块计数，任何来源（摘要注入、MCP、原生工具、子代理）都盖得住。
 */

export const name = 'eplan-image-budget'

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 服务端硬限制 8 张新图；留 2 张余量给用户自己贴的图。video-digest 也按这个数分摊。 */
export const TURN_BUDGET = 6

const isImage = (block) => block?.type === 'image'
const hasImage = (blocks) => Array.isArray(blocks) && blocks.some(isImage)

/** 服务端计数的窗口：最后一条 assistant 消息之后的那一段；没有 assistant 就是全部。 */
export function turnWindow(messages) {
  const list = Array.isArray(messages) ? messages : []
  let start = 0
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index]?.role === 'assistant') {
      start = index + 1
      break
    }
  }
  return list.slice(start)
}

export function countImages(messages) {
  return (Array.isArray(messages) ? messages : []).reduce(
    (sum, message) => sum + (Array.isArray(message?.content) ? message.content.filter(isImage).length : 0),
    0,
  )
}

/**
 * 把 messages（已经是窗口内的那一段）里第 limit 张之后的图换成文字。
 * 不改原对象：只有换过图的消息复制一份，其余原样返回 —— video-digest 缓存的块不会被改坏。
 * @returns {{ messages: object[], kept: number, dropped: number }}
 */
export function clipImages(messages, limit, replace) {
  let remaining = limit
  let kept = 0
  let dropped = 0
  const out = (Array.isArray(messages) ? messages : []).map((message) => {
    if (!hasImage(message?.content)) return message
    let changed = false
    const content = message.content.map((block) => {
      if (!isImage(block)) return block
      if (remaining > 0) {
        remaining -= 1
        kept += 1
        return block
      }
      dropped += 1
      changed = true
      return replace(block, kept + dropped)
    })
    return changed ? { ...message, content } : message
  })
  return { messages: out, kept, dropped }
}

/** 附件 → 宿主路径 → 执行世界路径。缺服务时只给提示文字，不当成失败。 */
function imagePath(ctx, block) {
  try {
    const attachments = ctx.get('attachments')
    const fsService = ctx.get('fs')
    if (typeof attachments?.imageHostPath !== 'function') return undefined
    if (typeof fsService?.processPathFromHostPath !== 'function') return undefined
    const host = attachments.imageHostPath(block.attachment)
    if (host === undefined) return undefined
    return fsService.processPathFromHostPath(host)
  } catch {
    return undefined
  }
}

/**
 * 给用户/模型一个**带后缀**的副本路径。
 *
 * 附件仓库里的对象是 sha256 名字、没有扩展名：Windows 双击打不开，
 * 图片查看器和聊天界面预览也认不出（2026-11-16 用户反馈「这是无格式的文件」）。
 * 所以抄一份到 eplan-mcp\images\ 下，按 mediaType 补后缀。
 */
function visibleCopy(ctx, block) {
  const source = imagePath(ctx, block)
  if (!source) return undefined
  try {
    const dir = join(configDir(), 'images')
    mkdirSync(dir, { recursive: true })
    const mediaType = block.attachment?.mediaType ?? 'image/png'
    const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }[mediaType] ?? '.png'
    const id = String(block.attachment?.attachmentId ?? Date.now()).replace(/^sha256:/, '').slice(0, 16)
    const target = join(dir, `budget-${id}${ext}`)
    if (!existsSync(target)) writeFileSync(target, readFileSync(source))
    return target
  } catch {
    return undefined
  }
}

/** 和 server.mjs 用同一个配置目录：%LOCALAPPDATA%\eplan-mcp。 */
function configDir() {
  const base = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  return join(base, 'eplan-mcp')
}

function omission(ctx, block, ordinal) {
  const path = visibleCopy(ctx, block)
  const where = path
    ? `原图已另存为 ${path}`
    : '原图这一轮没取出来'
  return {
    type: 'text',
    text: `[第 ${ordinal} 张图没放进上下文：每条回复最多带 ${TURN_BUDGET} 张新图。${where}；要看就用 read_image 打开它，或下一轮再取。]`,
  }
}

export function apply(ctx) {
  if (typeof ctx.on !== 'function') return

  /** sessionId → 本步窗口里已经放行的图片数。 */
  const spent = new Map()
  /** sessionId → 本步开始前（pre-step）窗口里已有的图片数，等 step/start 再记进 spent。 */
  const pendingPreStep = new Map()
  const keyOf = (session) => {
    const id = session?.header?.id ?? session?.id
    return id === undefined ? 'unknown' : String(id)
  }

  // 视频摘要是在 pre-step 里直接把图塞进消息的（video-digest.js），不经过工具结果。
  // prepend:true 让这里排在 video-digest 外层：next() 回来时看到的就是最终要发出去的消息，
  // 窗口里超出的图在这里就换成文字，并把剩下的张数记给工具那条路继续数。
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision

    const window_ = turnWindow(decision.messages)
    const before = countImages(window_)
    const clipped = clipImages(window_, TURN_BUDGET, (block, ordinal) => omission(ctx, block, ordinal))
    const key = keyOf(payload?.agent?.session)
    pendingPreStep.set(key, clipped.dropped === 0 ? before : clipped.kept)
    if (clipped.dropped === 0) return decision

    ctx.logger?.info?.(
      `eplan: 进入模型前有 ${before} 张新图，超出 ${TURN_BUDGET}，${clipped.dropped} 张换成路径文字`,
    )
    const head = decision.messages.slice(0, decision.messages.length - window_.length)
    return { ...decision, messages: [...head, ...clipped.messages] }
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'step/start') return
    // pre-step 在 step/start 之前跑，所以这里才把「已经发出去的图」记进本步额度。
    const key = keyOf(session)
    const carried = pendingPreStep.get(key) ?? 0
    pendingPreStep.delete(key)
    if (carried > 0) spent.set(key, carried)
    else spent.delete(key)
  })

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    // 只有 accept 且真的带了 content 数组才动；带 value 的决策以值为准，改 content 没用。
    if (decision?.kind !== 'accept' || !Array.isArray(decision.content)) return decision

    const content = decision.content
    const contexts = Array.isArray(decision.additionalContexts) ? decision.additionalContexts : []
    if (!hasImage(content) && !contexts.some((message) => hasImage(message?.content))) {
      return decision
    }

    const key = keyOf(exec?.agent?.session)
    const used = spent.get(key) ?? 0
    let budget = TURN_BUDGET - used
    let kept = 0
    let dropped = 0

    const rewrite = (blocks) => blocks.map((block) => {
      if (!isImage(block)) return block
      if (budget > 0) {
        budget -= 1
        kept += 1
        return block
      }
      dropped += 1
      return omission(ctx, block, kept + dropped)
    })

    // 先算再判断：改动只有一次，kept / dropped 也只在这次改写里累加。
    const rewrittenContent = hasImage(content) ? rewrite(content) : content
    const rewrittenContexts = contexts.map((message) => (
      hasImage(message?.content) ? { ...message, content: rewrite(message.content) } : message
    ))

    // 顶层结果与 PTC 子调用的图会分别经过这里，同一步里累计。计数偏严不会报错。
    spent.set(key, used + kept)

    if (dropped === 0) return decision

    ctx.logger?.info?.(
      `eplan: ${exec.name} 返回 ${kept + dropped} 张图，本步只剩 ${kept} 张额度，其余换成路径文字`,
    )
    return {
      ...decision,
      content: rewrittenContent,
      ...(contexts.length > 0 ? { additionalContexts: rewrittenContexts } : {}),
    }
  })
}
