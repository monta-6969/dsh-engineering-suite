/**
 * 用户提示词原件：**把用户说过的话原样存进板里，不经手模型**。
 *
 * 为什么要有这个模块。
 *
 * 现在板里记着 `design.requirements.source.user`，但那是**模型转述的要点**，
 * 每条还被截到 200 字。两份东西差得很远：
 *
 *   · 模型转述会漏。用户说「电机别超过 200W，去年那台烧过」，
 *     要点里可能只剩「功率 200W」——后半句是**理由**，而理由是后面所有取舍的依据。
 *   · 换个会话、换个模型，`source.user` 就是上一任模型的摘要。
 *     新任看不到原话，只能看到摘要，于是**同一句话会被越传越少**。
 *   · 「无准备交接」要的正是**原话**：新会话不该重新问一遍用户已经说过的要求，
 *     也不该拿一份别人嚼过的要点当事实。
 *
 * 所以这里绕开模型：直接从**会话日志**里读 `user/message` 事件，
 * 把用户本人的原话抄进 `board.prompts`。模型碰不到这条链路——
 * 它既不需要记得写，也没法改写。
 *
 * ## 只收 `source.kind === 'user'`
 *
 * 这一条是实测出来的，不是想象的。会话日志里的 `user/message` 事件**不都是用户说的话**：
 *
 *   | `source.kind`      | 是什么                                            |
 *   |--------------------|---------------------------------------------------|
 *   | `user`             | 用户本人打的字                                    |
 *   | `runtime-context`  | 运行时塞进来的 `<system-reminder>`（工作目录、技能表） |
 *   | `video-digest`     | 插件把录屏转成文字后投进来的                      |
 *   | `eplan-bootstrap`  | 插件开工前代查的环境事实                          |
 *
 * 实测某次会话：4 条 `user/message` 里只有 **1 条**是用户本人说的，
 * 而 `eplan-bootstrap` 那条的正文开头自己就写着「这条不是用户说的话」。
 *
 * 全部收下的后果很具体：板里会堆满用户**从没说过**的话，而这个功能的用途正是
 * 「别让新会话重新问一遍」——到时候模型会把插件写的环境说明当成用户的要求去执行，
 * 而真正的原话被埋在里面。
 *
 * 所以：**白名单，不是黑名单**。只认 `kind === 'user'`，其余一律不收；
 * 认不出来源（没有 `source`）也不收——宁可少收一条，不可收错一条。
 */

/** 一条提示词最长存多少字。超了截断并**留下原文长度**，别让人以为原话就这么长。 */
export const PROMPT_MAX_CHARS = 4000

/** 板上最多留多少条。超出丢最老的。 */
export const PROMPT_MAX_COUNT = 60

/**
 * 这条消息是**用户本人**说的吗。
 *
 * 只认 `source.kind === 'user'`。没有 source 的不认——认不出来源就当不是用户说的，
 * 因为错收一条注入消息的代价，比少收一条用户消息大得多：
 * 前者会让模型把插件的说明当作用户要求去执行。
 */
export function promptFromUser(message) {
  const source = message && typeof message === 'object' ? message.source : null
  return !!source && typeof source === 'object' && source.kind === 'user'
}

/** 把一条 user/message 的 content 摊平成正文。图片等非文本块只记个数。 */
export function promptTextOf(message) {
  const blocks = Array.isArray(message && message.content) ? message.content : []
  const texts = []
  let other = 0
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    else other += 1
  }
  return { text: texts.join('\n').trim(), other }
}

/**
 * 一部会话日志 → 用户提示词列表（按 seq 升序）。
 *
 * 只做「挑出来」和「定形」，不做去重和截断——那是 `mergePrompts` 的事。
 * 分开是因为「日志里有什么」和「板上留什么」是两个判断，混在一起以后
 * 改一个必然动到另一个。
 */
export function promptsFromEvents(events) {
  const out = []
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || event.type !== 'user/message') continue
    const message = event.data
    if (!promptFromUser(message)) continue
    const { text, other } = promptTextOf(message)
    // 空消息（只发了个图、或撤回了）不占位置——它没有可交接的内容。
    if (!text) continue
    out.push({
      // 用 seq 当 id：日志里的位置是**唯一**不会撞的编号。
      // 不用时间戳：同一毫秒内发两条就撞了，而撞了会静默合并成一条。
      id: `seq-${event.seq}`,
      seq: Number(event.seq) || 0,
      at: typeof event.time === 'number' ? new Date(event.time).toISOString() : '',
      text,
      // 非文本块（图、文件）的个数：让人知道「这条还有东西没记」，
      // 而不是以为提示词就这么短。
      blocks: other,
    })
  }
  return out
}

/**
 * 合并进板上已存的提示词：**按 seq 增量追加，已有的原样留着**。
 *
 * 为什么不整份替换成日志里的最新结果：
 * 日志会被压缩、会被归档、`DSH_HOME` 也可能换。板是**要比日志活得久**的那一份
 * （它跟着 `.draftboard` 出门）。整份替换等于让板变成日志的投影——
 * 日志一没了，用户说过的原话跟着没。
 *
 * 所以是「只增不改」：已有的不覆盖（用户说过的话不该被后来的版本改写），
 * 新的按 seq 排序插进去。
 */
export function mergePrompts(existing, incoming) {
  const have = new Map()
  const out = []
  for (const item of Array.isArray(existing) ? existing : []) {
    const one = normalizePrompt(item)
    if (!one || have.has(one.id)) continue
    have.set(one.id, true)
    out.push(one)
  }
  for (const item of Array.isArray(incoming) ? incoming : []) {
    const one = normalizePrompt(item)
    if (!one || have.has(one.id)) continue
    have.set(one.id, true)
    out.push(one)
  }
  out.sort((a, b) => a.seq - b.seq)
  // 超出上限丢最老的，并且**记下丢了几条**——不然「一共 3 条」会是一个谎。
  const dropped = Math.max(0, out.length - PROMPT_MAX_COUNT)
  return { prompts: dropped ? out.slice(dropped) : out, dropped }
}

/** 归一化一条：不认识的形状返回 null（宁可丢，不可塞半条进去）。 */
export function normalizePrompt(raw) {
  if (!raw || typeof raw !== 'object') return null
  const seq = Number(raw.seq)
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : Number.isFinite(seq) ? `seq-${seq}` : ''
  if (!id) return null
  const text = typeof raw.text === 'string' ? raw.text.trim() : ''
  if (!text) return null
  // 截断要**说出来**：存进去的是截断后的文本，但原文多长得留着，
  // 否则读的人会以为用户就说了这么点。
  const truncated = text.length > PROMPT_MAX_CHARS
  return {
    id,
    seq: Number.isFinite(seq) ? seq : 0,
    at: typeof raw.at === 'string' ? raw.at : '',
    text: truncated ? text.slice(0, PROMPT_MAX_CHARS) : text,
    ...(truncated ? { fullLength: text.length } : {}),
    ...(Number(raw.blocks) > 0 ? { blocks: Number(raw.blocks) } : {}),
  }
}

/**
 * 提示词列表 → 一段可读原文。
 *
 * 给工具输出用。**不做摘要**——这个功能的全部意义就是给原话；
 * 在这里再总结一遍就等于又经过一次转述。
 */
export function promptsText(prompts, options) {
  const opts = options || {}
  const list = Array.isArray(prompts) ? prompts : []
  if (!list.length) {
    return '这块板里还没有存过用户的原话。\n'
      + '（每次调工具时会自动从会话日志同步。如果用户确实还没说过话，这里就是空的。）'
  }
  const from = Number.isInteger(opts.from) && opts.from >= 0 ? opts.from : 0
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 10
  // 取「从最近往前数第 from 条」起、往前 limit 条。
  //
  // 这一段原来写成了 `list.slice(list.length - 1 - from).slice(-limit)`：
  // 第一个 slice 取的是「从第 N 条一直到末尾」——那永远包含最后一条，
  // 而 `from` 的本意是**跳过最近的几条**去看更早的。于是 `from:2, limit:1`
  // 返回的还是最新那条，翻页完全没用（实测撞到的）。
  //
  // 正确的窗口：end = 末尾 - from，begin = max(0, end - limit)。
  // 顺序保持**从旧到新**（人要按时间读），所以直接取 [begin, end) 这一段。
  const end = Math.max(0, list.length - from)
  const begin = Math.max(0, end - limit)
  const slice = list.slice(begin, end)
  // from 超过总数 = 翻过头了。不许显示成「第 1–0 条」那种空页——
  // 那看着像「一条都没有」，而实际上只是走过头了。要说清并把他送回去。
  if (!slice.length) {
    return `用户原话 · 共 ${list.length} 条\n\n`
      + `from:${from} 已经超过总数了（一共 ${list.length} 条），这里是空的。\n`
      + '看最近的用 from:0。'
  }
  const head = `用户原话 · 共 ${list.length} 条${list.length > slice.length ? `，这里显示第 ${begin + 1}–${end} 条` : ''}`
  const lines = [head]
  for (const item of slice) {
    const when = item.at ? item.at.replace('T', ' ').slice(0, 16) : ''
    const cut = item.fullLength ? `（原话 ${item.fullLength} 字，这里截到 ${item.text.length}）` : ''
    const extra = item.blocks ? `（另有 ${item.blocks} 个非文字块，没有存进来）` : ''
    lines.push('')
    lines.push(`[${item.id}]${when ? ` ${when}` : ''}${cut}${extra}`)
    lines.push(item.text)
  }
  if (list.length > slice.length) {
    lines.push('')
    // 说清**两头**各还有多少：只说「还有 N 条」的话，翻到中间时分不清哪边还有。
    //
    // 「下一页的 from」必须**按实际算出来的位置**给，不能凭印象写。
    // 这里踩过一次：正文说「from:1 接着往更早看」，而正确的值是 2——
    // 照着它翻，第二次看到的还是已经看过的那批，人会觉得翻页功能是坏的。
    // 指引写错比不给指引更坏：至少没有指引时，人会自己试。
    const newer = list.length - end
    const older = begin
    const bits = []
    if (newer > 0) bits.push(`更新的 ${newer} 条`)
    if (older > 0) bits.push(`更早的 ${older} 条`)
    const tips = []
    if (older > 0) {
      // 下一页的 from 是 `from + limit`，**两个都不是凭直觉能猜对的写法**。
      //
      // 这里连着踩过两次，都表现为「指引写着，但照着走会漏」：
      //   · 写成 `end`（= length - from）：`limit:2` 看到第 5–6 条时给出 from:6，
      //     而 from:6 已经是空页，等于说「往后再没有了」，其实还有 4 条。
      //   · 写成 `begin`（= end - limit）：给出 from:4，算出来是第 1–2 条，
      //     把第 3、4 条整页跳过去了——实测照着翻，6 条只看到 4 条。
      //
      // 正确关系：窗口是 [end-limit, end)，end = length - from。
      // 再往前一页要让新的 end 落在这一页的 begin 上，即 length - from' = end - limit，
      // 解出来 **from' = from + limit**。
      //
      // 用 older（begin > 0）当条件也是对的：begin 一旦夹到 0 就没有更早的了，
      // 而 begin = end - limit > 0 时 from' = from + limit 必然 ≤ length - 1，算出来不会是空页。
      tips.push(`再往更早看用 from:${from + limit}`)
    } else {
      // 走到最早端要**明确说出来**。
      // 不说的话，「没显示的：更新的 4 条。」这句读起来像是还有更早的没给，
      // 而照着读的人会停在这里，以为翻页断了（实测走到这里就停了）。
      tips.push('已经是最早一条，不用再往前翻了')
    }
    // 往回走给**最近的那一页**（from - limit），不给 from:0。
    // 给 from:0 会从第 1–2 条直接弹到最新，中间那几页想看还得重新猜；
    // from - limit 是往前一页，两步之间的 from 差正好是一个 limit，读的人能自己接着走。
    if (newer > 0) tips.push(`往回一页（更新些的）用 from:${Math.max(0, from - limit)}`)
    lines.push(`没显示的：${bits.join('、')}。${tips.join('；')}。`)
  }
  return lines.join('\n')
}
