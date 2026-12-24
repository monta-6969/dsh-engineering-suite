/**
 * 三份长期文本的读取与解析（engineering dispatch）。
 *
 * - agent.md：只进主控系统段正文。
 * - user.md：当前项目已确认意图（主控上下文 / 引用源；record_intent 写入）。
 * - 公共提示词.md：严格按二级标题划分；仅「能力」下的三级标题是候选标签，
 *   每个标签开头 Markdown 引用行里的行内代码是工具需求。
 *
 * 围栏代码块里的 `#` 行一律不当标题；BOM 去除；CRLF 归一为 LF。
 * 正文（标题、工具行之外的文字）完整保留段落、列表、原始空格、单位、代码与换行。
 */
import { readFileSync, statSync } from 'node:fs'

/** 读取 UTF-8 文本：去 BOM、CRLF→LF。返回 text 与读取时的文件元数据。 */
export function readText(filePath) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    const err = new Error(`无法读取 ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
    err.code = 'TEXT_READ_FAILED'
    throw err
  }
  let stat
  try { stat = statSync(filePath) } catch { stat = undefined }
  const bom = raw.charCodeAt(0) === 0xfeff
  const text = (bom ? raw.slice(1) : raw).replace(/\r\n?/g, '\n')
  return {
    text,
    bom,
    bytes: stat?.size ?? raw.length,
    mtimeMs: stat?.mtimeMs ?? null,
    path: filePath,
  }
}

/** 统一换行并去 BOM 的纯函数形式。 */
export function normalizeText(raw) {
  return (raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw).replace(/\r\n?/g, '\n')
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/
const ATX_HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/

/**
 * 扫描 Markdown 标题（围栏代码块内的伪标题忽略）。
 * @returns {{headings: Array<{level:number,title:string,line:number}>, fenceAware:boolean}}
 */
export function scanHeadings(text) {
  const lines = text.split('\n')
  const headings = []
  let fence = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (fence !== null) {
      const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close && close[1][0] === fence[0] && close[1].length >= fence.length) fence = null
      continue
    }
    const open = FENCE_OPEN.exec(line)
    if (open) {
      // 反引号围栏的 info string 不能含反引号（CommonMark）；忽略不合法开围栏。
      if (open[1][0] === '`' && open[2].includes('`')) {
        // not a fence line
      } else {
        fence = open[1]
        continue
      }
    }
    const h = ATX_HEADING.exec(line)
    if (!h) continue
    headings.push({ level: h[1].length, title: h[2].trim(), line: i })
  }
  return { headings, fenceAware: true }
}

/** 取标题自身的正文行（到下一个同级或更高级标题为止）。 */
function sectionLines(lines, headings, index) {
  const self = headings[index]
  let end = lines.length
  for (let j = index + 1; j < headings.length; j += 1) {
    if (headings[j].level <= self.level) { end = headings[j].line; break }
  }
  return { start: self.line + 1, end }
}

/** 去掉首尾纯空行（内容首尾缩进与内部空行保留）。 */
export function trimBlankLines(lines) {
  let a = 0
  let b = lines.length
  while (a < b && lines[a].trim() === '') a += 1
  while (b > a && lines[b - 1].trim() === '') b -= 1
  return lines.slice(a, b)
}

/** 从 Markdown 引用行（可多行连续 `>`）抽取行内代码工具名。 */
function readReferenceLine(bodyLines) {
  let i = 0
  while (i < bodyLines.length && bodyLines[i].trim() === '') i += 1
  if (i >= bodyLines.length || !/^ {0,3}>/.test(bodyLines[i])) return { tools: [], consumed: 0 }
  const tools = []
  let j = i
  while (j < bodyLines.length && /^ {0,3}>/.test(bodyLines[j])) {
    const quote = bodyLines[j].replace(/^ {0,3}> ?/, '')
    for (const m of quote.matchAll(/`([^`\n]+)`/g)) {
      const token = m[1].trim()
      if (token) tools.push(token)
    }
    j += 1
  }
  return { tools, consumed: j - i }
}

function buildEntry(lines, linesRange, includeReference) {
  const slice = lines.slice(linesRange.start, linesRange.end)
  let bodyLines = trimBlankLines(slice)
  let tools = []
  if (includeReference) {
    const ref = readReferenceLine(bodyLines)
    tools = ref.tools
    if (ref.consumed > 0) {
      bodyLines = trimBlankLines(bodyLines.slice(ref.consumed))
    }
  }
  return { tools, body: bodyLines.join('\n') }
}

/**
 * 解析公共提示词.md。
 * @returns {{
 *   candidates: Array<{label:string,tools:string[],body:string,charLength:number}>,
 *   candidateMap: Map<string,{label:string,tools:string[],body:string,charLength:number}>,
 *   pending: string[],
 *   materials: Array<{id:string,label:string,body:string,charLength:number}>,
 *   materialMap: Map<string,{id:string,label:string,body:string,charLength:number}>,
 *   sections: string[],
 *   warnings: string[],
 * }}
 */
export function parseCapabilityLibrary(raw) {
  const text = normalizeText(String(raw ?? ''))
  const lines = text.split('\n')
  const { headings } = scanHeadings(text)
  const warnings = []
  const h2 = headings.map((h, index) => ({ h, index })).filter(x => x.h.level === 2)

  const candidates = []
  const candidateMap = new Map()
  const pending = []
  const materials = []
  const materialMap = new Map()
  const sections = []

  for (let s = 0; s < h2.length; s += 1) {
    const { h, index } = h2[s]
    const sectionTitle = h.title
    sections.push(sectionTitle)
    const range = sectionLines(lines, headings, index)
    // 本 H2 下的 H3（只取直接位于本 H2 区段内的三级标题）
    const h3s = headings
      .map((hh, ii) => ({ hh, ii }))
      .filter(x => x.hh.level === 3 && x.hh.line > h.line && x.hh.line < range.end)

    if (sectionTitle === '能力') {
      for (const { hh, ii } of h3s) {
        const sub = sectionLines(lines, headings, ii)
        const entry = buildEntry(lines, sub, true)
        const record = { label: hh.title, tools: entry.tools, body: entry.body, charLength: entry.body.length }
        if (candidateMap.has(record.label)) {
          warnings.push(`能力标签重复：${record.label}（保留第一个）`)
          continue
        }
        if (!record.body) warnings.push(`能力标签正文为空：${record.label}`)
        candidates.push(record)
        candidateMap.set(record.label, record)
      }
    } else if (sectionTitle === '待接通') {
      for (const { hh } of h3s) pending.push(hh.title)
    } else if (sectionTitle.startsWith('交付参考')) {
      for (const { hh, ii } of h3s) {
        const sub = sectionLines(lines, headings, ii)
        const entry = buildEntry(lines, sub, false)
        const record = { id: `M${materials.length + 1}`, label: hh.title, body: entry.body, charLength: entry.body.length }
        materials.push(record)
        materialMap.set(record.id, record)
        materialMap.set(record.label, record)
      }
    }
    // 「示例」等其余二级节内容只供人读，不进入候选或材料。
  }

  return { candidates, candidateMap, pending, materials, materialMap, sections, warnings }
}

const CAPABILITY_SNAPSHOT_SCHEMA = 1

function clonePlain(value) {
  if (Array.isArray(value)) return value.map(clonePlain)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = clonePlain(v)
    return out
  }
  return value
}

/**
 * 把解析后的能力库压成可持久化的纯 JSON 快照（随订单冻结，恢复时无需重读最新文件）。
 * 只保留执行 dispatch 所需的候选标签/材料及诊断字段；Map 不在快照里。
 */
export function snapshotCapability(capability) {
  return {
    schema: CAPABILITY_SNAPSHOT_SCHEMA,
    candidates: (capability?.candidates ?? []).map(c => ({
      label: String(c.label ?? ''),
      tools: Array.isArray(c.tools) ? [...c.tools] : [],
      body: typeof c.body === 'string' ? c.body : '',
      charLength: typeof c.body === 'string' ? c.body.length : 0,
    })),
    materials: (capability?.materials ?? []).map(m => ({
      id: String(m.id ?? ''),
      label: String(m.label ?? ''),
      body: typeof m.body === 'string' ? m.body : '',
      charLength: typeof m.body === 'string' ? m.body.length : 0,
      ...(m.attachments !== undefined ? { attachments: clonePlain(m.attachments) } : {}),
    })),
    pending: Array.isArray(capability?.pending) ? [...capability.pending] : [],
    sections: Array.isArray(capability?.sections) ? [...capability.sections] : [],
    warnings: Array.isArray(capability?.warnings) ? [...capability.warnings] : [],
  }
}

/** 从快照还原与 parseCapabilityLibrary 同形的对象；结构不合法返回 null（调用方降级并 trace）。 */
export function restoreCapability(snapshot) {
  try {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null
    if (snapshot.schema !== CAPABILITY_SNAPSHOT_SCHEMA) return null
    if (!Array.isArray(snapshot.candidates) || !Array.isArray(snapshot.materials)) return null
    const candidates = []
    const candidateMap = new Map()
    for (const item of snapshot.candidates) {
      if (!item || typeof item !== 'object' || typeof item.label !== 'string' || item.label === '') return null
      if (candidateMap.has(item.label)) return null
      const tools = Array.isArray(item.tools) ? item.tools.filter(t => typeof t === 'string') : []
      const body = typeof item.body === 'string' ? item.body : ''
      const record = { label: item.label, tools: [...tools], body, charLength: body.length }
      candidates.push(record)
      candidateMap.set(record.label, record)
    }
    const materials = []
    const materialMap = new Map()
    for (const item of snapshot.materials) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.label !== 'string') return null
      const body = typeof item.body === 'string' ? item.body : ''
      const record = { id: item.id, label: item.label, body, charLength: body.length }
      if (item.attachments !== undefined) record.attachments = clonePlain(item.attachments)
      materials.push(record)
      materialMap.set(record.id, record)
      materialMap.set(record.label, record)
    }
    return {
      candidates,
      candidateMap,
      pending: Array.isArray(snapshot.pending) ? snapshot.pending.filter(s => typeof s === 'string') : [],
      materials,
      materialMap,
      sections: Array.isArray(snapshot.sections) ? snapshot.sections.filter(s => typeof s === 'string') : [],
      warnings: Array.isArray(snapshot.warnings) ? snapshot.warnings.filter(s => typeof s === 'string') : [],
    }
  } catch {
    return null
  }
}

/** 去重标签（保留首次出现的顺序）；空/非字符串被忽略或报错。 */
export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return { tags: [], duplicates: [], invalid: ['tags 必须是字符串数组'] }
  const out = []
  const seen = new Set()
  const duplicates = []
  const invalid = []
  for (const raw of tags) {
    if (typeof raw !== 'string' || !raw.trim()) { invalid.push(String(raw)); continue }
    const tag = raw.trim()
    if (seen.has(tag)) { duplicates.push(tag); continue }
    seen.add(tag)
    out.push(tag)
  }
  return { tags: out, duplicates, invalid }
}

/** 逻辑工具名 -> 实际注册工具名的候选（sw/workspace -> mcp__sw__workspace 等）。 */
export function actualNameCandidates(required) {
  const name = String(required)
  const slash = name.indexOf('/')
  if (slash < 0) return [name]
  const service = name.slice(0, slash)
  const member = name.slice(slash + 1)
  return [
    name,
    `mcp__${service}__${member}`,
    `${service}__${member}`,
    `${service}_${member}`,
    `${service}-${member}`,
    `${service}.${member}`,
  ]
}

// 只认真实浏览器/页面工具；通用电脑操作（如 cua_run_code）不等于已登录浏览器页面。
// 不能把 cua 当成“选型”的浏览器资源，否则会在没有可操作页面时误判可用。
const BROWSER_PATTERN = /(^|[_\-.])browser([_\-.]|$)|playwright|chrome|chromium|(^|[_\-.])edge.*(page|tab)|(^|[_\-.])page.*(goto|navigate|snapshot|screenshot)|(^|[_\-.])tab.*(goto|navigate|snapshot|screenshot)/i

/** 浏览器是逻辑资源：当前 profile 已提供浏览器/页面类工具才算挂载。 */
export function detectBrowserTools(actualNames) {
  return [...actualNames].filter(name => BROWSER_PATTERN.test(name)).sort()
}

/**
 * 把能力声明的逻辑工具需求解析为实际工具。
 * @param {string[]} requirements
 * @param {{ actualTools: Iterable<string>, browserTools?: string[] }} env
 * @returns {{ ok: boolean, resolved: Array<{requirement:string, actual:string, kind:'tool'|'resource'}>,
 *   missing: Array<{requirement:string, kind:'tool'|'resource', reason:string}> }}
 */
export function resolveRequirements(requirements, env) {
  const actual = new Set(env.actualTools ?? [])
  const resolved = []
  const missing = []
  for (const req of requirements ?? []) {
    if (req === '浏览器') {
      const browser = env.browserTools ?? detectBrowserTools(actual)
      if (browser.length > 0) {
        // 浏览器是逻辑资源：命中当前 profile 的全部浏览器/页面类工具，允许集合按实际工具名授予。
        resolved.push({ requirement: req, actual: browser[0], all: browser, kind: 'resource' })
      } else {
        missing.push({
          requirement: req,
          kind: 'resource',
          reason: '浏览器能力未挂载：当前 profile 没有浏览器页面工具/页面引用（需要已登录页面的引用）',
        })
      }
      continue
    }
    const candidates = actualNameCandidates(req)
    const found = candidates.find(c => actual.has(c))
    if (found !== undefined) {
      resolved.push({ requirement: req, actual: found, kind: 'tool' })
    } else {
      missing.push({ requirement: req, kind: 'tool', reason: `当前 profile 未挂载必需工具 ${req}` })
    }
  }
  return { ok: missing.length === 0, resolved, missing }
}

/** 按所选标签（已去重）拼系统正文：按首次出现顺序，段间统一两个换行。 */
export function buildSystemTextFromBodies(bodies) {
  return bodies.filter(s => typeof s === 'string' && s.trim() !== '').join('\n\n')
}

/** 主控默认系统正文：agent.md 正文 + 默认能力正文，段间两个换行。 */
export function buildMainSystemText(agentText, capability, defaultTags = ['与用户沟通', '派发子代理']) {
  const parts = [normalizeText(String(agentText ?? '')).trim()]
  for (const tag of defaultTags) {
    const entry = capability?.candidateMap?.get(tag)
    if (entry?.body) parts.push(entry.body)
  }
  return buildSystemTextFromBodies(parts)
}

/** user.md 段落（按空行分）；作为可引用已确认意图的 I1..In。 */
export function paragraphsOf(text) {
  const normalized = normalizeText(String(text ?? '')).trim()
  if (!normalized) return []
  return normalized.split(/\n[ \t]*\n+/).map(s => s.replace(/^\s+|\s+$/g, '')).filter(Boolean)
}

/** 交付参考的短目录（给主控看，不送正文）。 */
export function materialCatalog(capability) {
  return (capability?.materials ?? []).map(m => `${m.id}=${m.label}`)
}
