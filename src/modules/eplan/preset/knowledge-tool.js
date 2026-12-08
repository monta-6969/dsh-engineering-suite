// 经验手册：一份按关键词查的 Markdown，模型用 `manual` 一样的检索而不是把全文塞进上下文。
//
// 为什么要做成工具而不是技能文档：
//   技能文档是「按需加载的一整段指令」，一加载就是几千字；而排错时模型要的是
//   「这个错误码怎么办」那一条。所以这里做成检索，只回命中的条目。
//
// 为什么和技能分开：
//   技能文档（skills/）回答「怎么画」，这份手册回答「出错了怎么办、这机器怎么装」。
//   两者都按需加载，但检索粒度不同：技能整篇读，手册按条命中。
//
// 文件格式（knowledge/KNOWLEDGE.md）：
//   ## 条目标题
//
//   关键词: 逗号, 分隔, 的, 词
//
//   ...正文...
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'eplan-knowledge'

export const inject = ['tools']

const here = dirname(fileURLToPath(import.meta.url))
const KNOWLEDGE_FILE = join(here, '..', 'knowledge', 'KNOWLEDGE.md')

/** 一条经验条目：标题 + 关键词 + 正文。 */
function parseEntries(text) {
  const lines = text.split(/\r?\n/)
  const entries = []
  let current = null
  let inFence = false
  for (const raw of lines) {
    // 代码块里的 ## 不算标题。
    if (/^\s*```/.test(raw)) inFence = !inFence
    const heading = !inFence && /^##\s+(.+?)\s*$/.exec(raw)
    if (heading) {
      if (current) entries.push(current)
      current = { title: heading[1], keywords: [], body: [] }
      continue
    }
    if (!current) continue
    const kw = /^\s*关键词[:：]\s*(.*)$/.exec(raw)
    if (kw && current.keywords.length === 0) {
      current.keywords = kw[1]
        .split(/[,，、;；]/)
        .map((word) => word.trim())
        .filter(Boolean)
      continue
    }
    current.body.push(raw)
  }
  if (current) entries.push(current)
  return entries
    .map((entry) => ({ ...entry, body: entry.body.join('\n').replace(/^\s*\n+|\n+\s*$/g, '') }))
    .filter((entry) => entry.body.length > 0 || entry.keywords.length > 0)
}

let cache = null
function loadEntries() {
  if (cache) return cache
  if (!existsSync(KNOWLEDGE_FILE)) return []
  try {
    cache = parseEntries(readFileSync(KNOWLEDGE_FILE, 'utf8'))
  } catch {
    cache = []
  }
  return cache
}

/** 命中打分：标题命中权重最高，关键词次之，正文最低。 */
function score(entry, terms) {
  const title = entry.title.toLowerCase()
  const keywords = entry.keywords.join(' ').toLowerCase()
  const body = entry.body.toLowerCase()
  let total = 0
  for (const term of terms) {
    if (title.includes(term)) total += 6
    if (entry.keywords.some((word) => word.toLowerCase().includes(term))) total += 4
    if (body.includes(term)) total += 1
  }
  return total
}

function search(query, limit) {
  const entries = loadEntries()
  const text = String(query ?? '').trim()
  if (text.length === 0) {
    return { query: text, total: entries.length, returned: 0, entries: [] }
  }
  // 整串先当一次；再按空白/标点切词，让「HOST_NOT_INSTALLED 装不上」这种混合查询也能中。
  const terms = [...new Set([text.toLowerCase(), ...text.toLowerCase().split(/[\s,，、;；()（）/]+/).filter(Boolean)])]
  const ranked = entries
    .map((entry) => ({ entry, score: score(entry, terms) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
  return {
    query: text,
    total: entries.length,
    returned: Math.min(ranked.length, limit),
    entries: ranked.slice(0, limit).map((row) => ({
      title: row.entry.title,
      keywords: row.entry.keywords,
      body: row.entry.body,
    })),
  }
}

/** 目录：只回标题和关键词，方便看全貌再决定查哪条。 */
function outline() {
  const entries = loadEntries()
  return {
    total: entries.length,
    entries: entries.map((entry) => ({ title: entry.title, keywords: entry.keywords })),
  }
}

export function apply(ctx) {
  ctx.tools.register({
    // 名字叫 handbook 而不是 manual：`manual` 已经是 MCP 那个「读 PDF 手册」的工具，
    // 同名会互相顶掉（scoped 注册覆盖 global 的话，读手册的能力就静默消失了）。
    name: 'handbook',
    description: [
      '经验手册：按关键词查「踩过的坑、错误码怎么处理、这台机器怎么装、某个现象是什么原因」。',
      '',
      'action="search"（默认）：传 query，只回命中的条目（最多 limit 条），不占整篇的上下文。',
      'action="section"：传 title，取回某一条的完整正文。',
      'action="outline"：只列全部条目的标题和关键词，用来先看有什么。',
      '',
      '什么时候该查：任何工具返回了你不认识的错误码、调用卡住不返回、画出来和预期不一样、',
      '要确认某个参数或动作名的正确写法。先查这里，比试探性重试便宜得多。',
      '查不到再走技能文档或问用户。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['search', 'section', 'outline'],
          description: 'search 按关键词查；section 取一条全文；outline 列全部标题。',
        },
        query: { type: 'string', description: 'search 的关键词，可以是错误码、动作名、中文现象描述，空格分隔多个。' },
        title: { type: 'string', description: 'section 的条目标题（来自 search 或 outline 的 title）。' },
        limit: { type: 'integer', description: 'search 最多回几条，默认 3，上限 8。' },
      },
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const entries = loadEntries()
      if (entries.length === 0) {
        return { ok: false, message: '经验手册还没生成（knowledge/KNOWLEDGE.md 不存在）。' }
      }
      if (args.action === 'outline') return outline()
      if (args.action === 'section') {
        const wanted = String(args.title ?? '').trim().toLowerCase()
        const hit = entries.find((entry) => entry.title.toLowerCase() === wanted)
          ?? entries.find((entry) => entry.title.toLowerCase().includes(wanted))
        if (!hit) return { ok: false, message: `没有标题为「${args.title}」的条目。用 action="outline" 看全部标题。` }
        return { title: hit.title, keywords: hit.keywords, body: hit.body }
      }
      const limit = Math.min(Math.max(Number(args.limit) || 3, 1), 8)
      const result = search(args.query, limit)
      return result.returned === 0
        ? { ...result, hint: '没有命中。换成更短的关键词（错误码 / 动作名 / 一个名词），或用 action="outline" 看全部标题。' }
        : result
    },
  })
}

/** 测试用：直接暴露解析结果，别让测试自己去读文件格式。 */
export const __testing = { parseEntries, search, outline, KNOWLEDGE_FILE: resolve(KNOWLEDGE_FILE) }

/** 工具名同时被测试与文档引用，导出一份避免抄错。 */
export const TOOL_NAME = 'handbook'
