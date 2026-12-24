/**
 * 引用（refs）目录与解析。
 *
 * 主控可见的短 ID：
 *   U1..Un  本会话直接用户原话（按发生顺序；Ulast = 最新一条）
 *   I1..In  user.md 已确认意图段落（按空行分段；Ilast）
 *   R1..Rn  下级回报 / 结算消息（agent-message、subagent-settled；Rlast）
 *   M1..Mn  公共提示词「交付参考」材料（总装/部分/机构/构件/零件；也可写标签名）
 *   F:<相对路径>[#L起-L止]  项目内文件片段（派单时读取快照）
 *   F:...@mtime:size        显式版本（若文件在选中后改变则报错，要求重选）
 *
 * 子代理只能沿用自己订单里收到过的引用（含随单继承的 U/I/M/R）；不能读兄弟
 * 会话材料。每次派发都把解析结果存进订单快照，转递仍由程序取原文。
 */
import { closeSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'
import { paragraphsOf } from './prompts.js'

const MAX_REF_CHARS = 24000
// 整文件 F: 读取的字节上限（读前 stat/fstat 判定；不是字符上限）。超过时要求改用行范围或导出小文件。
const MAX_FILE_BYTES = 512 * 1024
// 行范围读取只按需扫描到所需行；为防止超大文件被“从行号很远的位置”拖垮，限制单次顺序扫描字节。
const MAX_RANGE_SCAN_BYTES = 8 * 1024 * 1024
const RANGE_CHUNK_BYTES = 64 * 1024

export const FILE_REF_LIMITS = Object.freeze({
  maxFileBytes: MAX_FILE_BYTES,
  maxRangeScanBytes: MAX_RANGE_SCAN_BYTES,
  maxOutputChars: MAX_REF_CHARS,
})

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = cloneJson(v)
    return out
  }
  return value
}

/**
 * 深拷贝一个 DSH 内容块中的附件引用块（不做任何文本占位符化）。
 * ImageBlock = { type:'image', attachment: ImageAttachmentRef, offloaded? }；
 * FileBlock = { type:'file', attachment: FileAttachmentRef }。附件引用是可序列化的元数据，
 * 不包含二进制；持久化只保存这些引用，由宿主 attachment 服务解析字节。
 */
export function cloneAttachmentBlock(block) {
  if (!block || typeof block !== 'object') return null
  if ((block.type !== 'image' && block.type !== 'file') || !block.attachment || typeof block.attachment !== 'object') return null
  const out = { type: block.type, attachment: cloneJson(block.attachment) }
  if (block.offloaded === true) out.offloaded = true
  return out
}

/**
 * 克隆一个有序内容块：text 块只保留原字符串（不增删、不合并）；
 * image/file 块统一走 cloneAttachmentBlock（深拷贝附件元数据，不转占位符）。
 */
function cloneContentBlock(block) {
  if (!block || typeof block !== 'object') return null
  if (block.type === 'text' && typeof block.text === 'string') return { type: 'text', text: block.text }
  return cloneAttachmentBlock(block)
}

/** 深拷贝有序内容块数组（用于 source/item 的 blocks 字段，避免与原始消息/调用方共享引用）。 */
function cloneBlocks(blocks) {
  if (!Array.isArray(blocks)) return []
  return blocks.map(cloneContentBlock).filter(Boolean)
}

/**
 * 从消息内容提取文本与图片/文件附件块（保持块对象形状，不转占位符、不丢图）。
 * blocks 保留原始 content 的完整顺序（text/image/file 交错，text 原字符串不合并）；
 * text/images/files 仍供目录预览、长度上限与旧调用方兼容使用。
 */
function partsOfContent(content) {
  if (typeof content === 'string') {
    return { text: content, images: [], files: [], blocks: [{ type: 'text', text: content }] }
  }
  if (!Array.isArray(content)) return { text: '', images: [], files: [], blocks: [] }
  const texts = []
  const images = []
  const files = []
  const blocks = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
      blocks.push({ type: 'text', text: block.text })
      continue
    }
    const copied = cloneAttachmentBlock(block)
    if (!copied) continue
    blocks.push(copied)
    // images/files 与 blocks 各自持有独立副本，改一处不会串改另一处。
    const media = cloneAttachmentBlock(copied)
    if (media.type === 'image') images.push(media)
    else files.push(media)
  }
  return { text: texts.join('\n'), images, files, blocks }
}

function textOfContent(content) {
  return partsOfContent(content).text
}

function mediaFieldsOf(source) {
  const out = {}
  if (Array.isArray(source?.images) && source.images.length > 0) {
    out.images = source.images.map(block => cloneAttachmentBlock(block)).filter(Boolean)
  }
  if (Array.isArray(source?.files) && source.files.length > 0) {
    out.files = source.files.map(block => cloneAttachmentBlock(block)).filter(Boolean)
  }
  if (Array.isArray(source?.blocks) || Array.isArray(source?.attachments)) {
    const raw = Array.isArray(source?.blocks) ? source.blocks : source.attachments
    const blocks = raw.map((entry) => {
      if (!entry || typeof entry !== 'object') return null
      if (entry.type === 'image' || entry.type === 'file') return cloneAttachmentBlock(entry)
      if (entry.attachment && typeof entry.attachment === 'object') {
        return cloneAttachmentBlock({ type: entry.mediaType !== undefined || entry.width !== undefined ? 'image' : 'file', attachment: entry.attachment })
      }
      if (typeof entry.attachmentId === 'string') {
        return cloneAttachmentBlock({ type: entry.mediaType !== undefined || entry.width !== undefined ? 'image' : 'file', attachment: entry })
      }
      return null
    }).filter(Boolean)
    if (blocks.length > 0) out.attachments = blocks
  }
  return out
}

/**
 * 会话来源（已带有序 blocks）的兼容媒体字段：只沿用 images/files/attachments，
 * 不再把有序 blocks 当作旧版“纯附件 blocks”派生 attachments（否则同一附件会重复追加）。
 */
function sourceMediaFieldsOf(source) {
  return mediaFieldsOf({ images: source?.images, files: source?.files, attachments: source?.attachments })
}

function previewOf(text, n = 90) {
  return text.replace(/\s+/g, ' ').slice(0, n)
}

function mediaNote(item) {
  const parts = []
  if (Array.isArray(item?.images) && item.images.length > 0) parts.push(`含图片 ${item.images.length} 张`)
  if (Array.isArray(item?.files) && item.files.length > 0) parts.push(`含附件 ${item.files.length} 个`)
  if (Array.isArray(item?.attachments) && item.attachments.length > 0) parts.push(`含附件块 ${item.attachments.length} 个`)
  return parts.length > 0 ? `（${parts.join('，')}）` : ''
}

/** 读取会话里可作为引用的消息。 */
export function readSessionSources(agent) {
  let events = []
  try { events = agent?.session?.snapshotEvents?.() ?? [] } catch { events = [] }
  const parentSessionId = agent?.session?.session?.header?.parentSession ?? agent?.session?.header?.parentSession ?? null
  const users = []
  const reports = []
  for (const event of events) {
    if (event.type === 'user/message') {
      const msg = event.data
      const kind = msg?.source?.kind
      const parts = partsOfContent(msg?.content)
      const text = parts.text
      // 有序 blocks 不参与 mediaFieldsOf 的旧版附件派生；images/files 仍照旧提供。
      const media = mediaFieldsOf({ images: parts.images, files: parts.files })
      if (kind === 'user') {
        users.push({ messageId: msg.id, seq: event.seq, text, preview: previewOf(text), blocks: parts.blocks, ...media })
      } else if (kind === 'agent-message' || kind === 'subagent-settled') {
        const senderSessionId = msg?.source?.senderSessionId ?? null
        // 子代理收到的上级任务/结算消息是父会话发来的，不是它的下级回报。
        if (parentSessionId !== null && senderSessionId !== null && senderSessionId === parentSessionId) continue
        reports.push({
          messageId: msg.id, seq: event.seq, text, preview: previewOf(text),
          sourceKind: kind, senderSessionId, blocks: parts.blocks, ...media,
        })
      }
    }
  }
  return { users, reports, events }
}

/** 生成主控/执行者的引用目录（短 ID + 必要来源说明）。 */
export function listRefs({ agent, capability, userText, order }) {
  const { users, reports } = readSessionSources(agent)
  const intents = paragraphsOf(userText ?? '')
  const materials = capability?.materials ?? []
  const out = { U: [], I: [], R: [], M: [], inherited: [], files: [] }
  if (order?.parentId) {
    // 子代理：只沿用本单继承的引用；本地只允许自己的下级回报（用 Rloc# 避免与继承的 R# 撞号）。
    for (const ref of order.inheritedRefs ?? []) out.inherited.push(ref)
    const inheritedIds = new Set((order.inheritedRefs ?? []).map(r => r.id))
    for (let i = 0; i < reports.length; i += 1) {
      const plain = `R${i + 1}`
      const id = inheritedIds.has(plain) ? `Rloc${i + 1}` : plain
      out.R.push({ id, ...reports[i] })
    }
    return out
  }
  for (let i = 0; i < users.length; i += 1) {
    out.U.push({ id: `U${i + 1}`, ...users[i] })
  }
  for (let i = 0; i < intents.length; i += 1) {
    out.I.push({ id: `I${i + 1}`, text: intents[i], preview: previewOf(intents[i]) })
  }
  for (let i = 0; i < reports.length; i += 1) {
    out.R.push({ id: `R${i + 1}`, ...reports[i] })
  }
  for (const m of materials) out.M.push({ id: m.id, label: m.label, charLength: m.charLength, preview: previewOf(m.body) })
  return out
}

/** 给模型看的短目录文本（不含正文）。 */
export function renderCatalog(catalog) {
  const lines = []
  if (catalog.inherited.length > 0) {
    lines.push('本单可续用的继承引用：')
    for (const ref of catalog.inherited) {
      lines.push(`  ${ref.id}（${ref.kindLabel ?? ref.kind}，${ref.text?.length ?? ref.charLength ?? 0} 字）`)
    }
  }
  if (catalog.U.length > 0) {
    lines.push('用户原话：')
    for (const u of catalog.U) lines.push(`  ${u.id}（seq=${u.seq}，messageId=${u.messageId}）：${u.preview}${mediaNote(u)}`)
  }
  if (catalog.I.length > 0) {
    lines.push('user.md 已确认意图：')
    for (const i of catalog.I) lines.push(`  ${i.id}：${i.preview}`)
  }
  if (catalog.R.length > 0) {
    lines.push('下级回报：')
    for (const r of catalog.R) lines.push(`  ${r.id}（${r.sourceKind}，messageId=${r.messageId}）：${r.preview}${mediaNote(r)}`)
  }
  if (catalog.M.length > 0) {
    lines.push('交付参考（M#=标签）：')
    for (const m of catalog.M) lines.push(`  ${m.id}=${m.label}（${m.charLength} 字）`)
  }
  lines.push('项目文件片段用 F:<相对路径>[#L起-L止]（当前 agent 的 cwd 内）。')
  return lines.join('\n')
}

function insideRoot(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function fileErrorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function binaryError(rawPath) {
  return `F:${rawPath} 含 NUL 字节，判定为二进制文件，已拒绝按文本读取（F: 只支持 UTF-8 文本；图片/附件请走消息附件引用）`
}

function utf8Error(rawPath) {
  return `F:${rawPath} 不是有效 UTF-8 文本（可能是二进制或非 UTF-8 编码），已拒绝读取；请转存为 UTF-8 文本或改用附件引用`
}

function parseFileSpec(spec) {
  // spec: path[#L10-L20][@mtime:size]
  let rest = spec.slice(2)
  let version = null
  const vm = /@([^{}]+):(\d+)\s*$/.exec(rest)
  if (vm) { version = { mtimeMs: Number(vm[1]), size: Number(vm[2]) }; rest = rest.slice(0, vm.index) }
  let range = null
  const rm = /#L(\d+)(?:-L?(\d+))?\s*$/.exec(rest)
  if (rm) {
    const from = Number(rm[1])
    const to = rm[2] === undefined ? from : Number(rm[2])
    range = { from, to }
    rest = rest.slice(0, rm.index)
  }
  return { rawPath: rest.trim(), version, range }
}

/** 词法根 + 各根经 realpath 后的真实根；用于在解析链接后重新校验根边界。 */
function canonicalRootsOf(roots) {
  const out = new Set()
  for (const root of roots) {
    const abs = resolve(root)
    out.add(abs)
    try { out.add(realpathSync(abs)) } catch { /* 根不存在时保留词法路径 */ }
  }
  return [...out]
}

function decodeFullText(buffer, rawPath) {
  if (buffer.includes(0)) return { error: binaryError(rawPath) }
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer) } catch { return { error: utf8Error(rawPath) } }
  return { text: text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') }
}

function readAllBounded(fd, maxBytes, rawPath) {
  const chunks = []
  let total = 0
  const buf = Buffer.allocUnsafe(RANGE_CHUNK_BYTES)
  while (true) {
    let n = 0
    try { n = readSync(fd, buf, 0, buf.length, null) } catch (error) { return { error: `F:${rawPath} 读取失败：${fileErrorText(error)}` } }
    if (n === 0) break
    total += n
    if (total > maxBytes) {
      return { error: `F:${rawPath} 文件在读取过程中超过整文件读取上限 ${maxBytes} 字节；请改用 F:${rawPath}#L起-L止 选取片段或导出小文件` }
    }
    chunks.push(Buffer.from(buf.subarray(0, n)))
  }
  return { buffer: Buffer.concat(chunks, total) }
}

/**
 * 超过整读上限的文件：只顺序读取到所需行区间为止（不把整个大文件读入内存/解码）。
 * 读到区间末尾即停；只有确实扫到 EOF 才报告总行数。
 */
function readStreamedRange(fd, { rawPath, range }) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const buf = Buffer.allocUnsafe(RANGE_CHUNK_BYTES)
  let pending = ''
  let lineNo = 0
  let scanned = 0
  let selectedChars = 0
  const selected = []
  let stoppedEarly = false
  let eof = false

  const accept = (line) => {
    lineNo += 1
    if (lineNo < range.from || lineNo > range.to) return null
    selectedChars += (selected.length > 0 ? 1 : 0) + line.length
    if (selectedChars > MAX_REF_CHARS) {
      return `F:${rawPath} 行范围 ${range.from}-${range.to} 原文超过本单可携带上限 ${MAX_REF_CHARS} 字；请缩小行范围（F:${rawPath}#L起-L止）`
    }
    selected.push(line)
    return null
  }

  while (!stoppedEarly) {
    let bytesRead = 0
    try { bytesRead = readSync(fd, buf, 0, buf.length, null) } catch (error) { return { error: `F:${rawPath} 读取失败：${fileErrorText(error)}` } }
    if (bytesRead === 0) { eof = true; break }
    scanned += bytesRead
    const slice = buf.subarray(0, bytesRead)
    if (slice.includes(0)) return { error: binaryError(rawPath) }
    let text
    try { text = decoder.decode(slice, { stream: true }) } catch { return { error: utf8Error(rawPath) } }
    pending += text
    let cursor = 0
    while (true) {
      const nl = pending.indexOf('\n', cursor)
      const cr = pending.indexOf('\r', cursor)
      let sep = -1
      let sepLen = 1
      if (nl >= 0 && (cr < 0 || nl < cr)) {
        sep = nl
      } else if (cr >= 0) {
        // 块尾单独的 CR 可能是被切开的 CRLF（也可能只是孤立 CR）：等下一块或 EOF 再判定。
        // （即使已到扫描预算也先等 EOF/下一块，避免把被切开的 CRLF 误记成两个换行。）
        if (cr === pending.length - 1) break
        sep = cr
        sepLen = pending[cr + 1] === '\n' ? 2 : 1
      }
      if (sep < 0) break
      const line = pending.slice(cursor, sep)
      cursor = sep + sepLen
      const problem = accept(line)
      if (problem) return { error: problem }
      if (lineNo >= range.to) { stoppedEarly = true; break }
    }
    if (stoppedEarly) break
    pending = pending.slice(cursor)
    if (scanned >= MAX_RANGE_SCAN_BYTES) {
      return {
        error: `F:${rawPath} 行范围起点 ${range.from} 超出单次扫描预算（已扫描 ${scanned} 字节，上限 ${MAX_RANGE_SCAN_BYTES} 字节）；请将所需片段另存为小文件后再引用`,
      }
    }
  }

  if (!stoppedEarly) {
    if (!eof) return { error: `F:${rawPath} 读取失败` }
    try { pending += decoder.decode() } catch { return { error: utf8Error(rawPath) } }
    // EOF 时 pending 是最后一行；文件以换行结尾时它为空串（与 split('\n') 的行数语义一致）。
    if (pending.endsWith('\r')) {
      // 文件以孤立 CR 结尾：CR 是换行符，其后还有一个空行。
      const problem = accept(pending.slice(0, -1))
      if (problem) return { error: problem }
      const tailProblem = accept('')
      if (tailProblem) return { error: tailProblem }
    } else {
      const problem = accept(pending)
      if (problem) return { error: problem }
    }
    if (range.from > lineNo) {
      return { error: `F:${rawPath} 行范围无效：${range.from}-${range.to}（文件共 ${lineNo} 行）` }
    }
  }

  const toActual = stoppedEarly ? range.to : Math.min(range.to, lineNo)
  const label = stoppedEarly
    ? `文件 ${rawPath} 第 ${range.from}-${toActual} 行`
    : `文件 ${rawPath} 第 ${range.from}-${toActual} 行（共 ${lineNo} 行）`
  return {
    text: selected.join('\n'),
    label,
    meta: { range },
  }
}

function readFileRef(spec, { cwd, allowedRoots }) {
  const { rawPath, version, range } = parseFileSpec(spec)
  const roots = [cwd, ...(allowedRoots ?? [])].filter(Boolean).map(p => resolve(p))
  let target = rawPath
  if (!isAbsolute(target)) target = resolve(cwd, rawPath)
  target = resolve(target)
  if (!roots.some(root => insideRoot(root, target))) {
    return { error: `F:${rawPath} 不在本任务允许的项目目录内（cwd=${cwd}）` }
  }
  // 先解析真实路径（symlink/junction），再按真实根重新校验；任何脱离允许根的目标直接拒绝。
  let realTarget
  try { realTarget = realpathSync(target) } catch (error) {
    return { error: `F:${rawPath} 文件不存在或不可读（${target}；真实路径解析失败：${fileErrorText(error)}）` }
  }
  if (!canonicalRootsOf(roots).some(root => insideRoot(root, realTarget))) {
    return { error: `F:${rawPath} 不在本任务允许的项目目录内：真实路径指向允许根之外（${realTarget}；符号链接/junction 不得逃出允许目录）` }
  }
  let earlyStat
  try { earlyStat = statSync(realTarget) } catch {
    return { error: `F:${rawPath} 文件不存在或不可读（${realTarget}）` }
  }
  if (!earlyStat.isFile()) return { error: `F:${rawPath} 不是文件` }

  let fd
  try { fd = openSync(realTarget, 'r') } catch (error) {
    return { error: `F:${rawPath} 读取失败（无法打开：${fileErrorText(error)}）` }
  }
  try {
    let stat
    try { stat = fstatSync(fd) } catch (error) {
      return { error: `F:${rawPath} 读取失败（无法获取文件信息：${fileErrorText(error)}）` }
    }
    if (!stat.isFile()) return { error: `F:${rawPath} 不是文件` }
    if (version && (Math.round(stat.mtimeMs) !== Math.round(version.mtimeMs) || stat.size !== version.size)) {
      return {
        error: `F:${rawPath} 在选中后已改变（选中时 mtime=${version.mtimeMs}/size=${version.size}，现在 mtime=${stat.mtimeMs}/size=${stat.size}）；请重新选取原文`,
      }
    }
    const baseMeta = {
      path: target,
      realPath: realTarget,
      relativePath: relative(cwd, target).split(sep).join('/'),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      range,
    }

    // 行范围大于整读上限的文件：走按需流式读取，只读/校验到所需区间。
    if (range !== null && stat.size > MAX_FILE_BYTES) {
      if (!Number.isSafeInteger(range.from) || !Number.isSafeInteger(range.to) || range.from < 1 || range.to < range.from) {
        return { error: `F:${rawPath} 行范围无效：${range.from}-${range.to}` }
      }
      const streamed = readStreamedRange(fd, { rawPath, range })
      if (streamed.error) return streamed
      return { text: streamed.text, label: streamed.label, meta: { ...baseMeta, range: streamed.meta.range } }
    }
    if (stat.size > MAX_FILE_BYTES) {
      return {
        error: `F:${rawPath} 文件 ${stat.size} 字节，超过 F: 整文件读取上限 ${MAX_FILE_BYTES} 字节；请改用 F:${rawPath}#L起-L止 选取片段（单次仍受 ${MAX_REF_CHARS} 字上限约束）或导出小文件后再引用`,
      }
    }
    const read = readAllBounded(fd, MAX_FILE_BYTES, rawPath)
    if (read.error) return { error: read.error }
    const decoded = decodeFullText(read.buffer, rawPath)
    if (decoded.error) return { error: decoded.error }
    const allLines = decoded.text.split('\n')
    let lines = allLines
    let label = `文件 ${rawPath}`
    if (range) {
      if (range.from < 1 || range.to < range.from || range.from > allLines.length) {
        return { error: `F:${rawPath} 行范围无效：${range.from}-${range.to}（文件共 ${allLines.length} 行）` }
      }
      const to = Math.min(range.to, allLines.length)
      lines = allLines.slice(range.from - 1, to)
      label = `文件 ${rawPath} 第 ${range.from}-${to} 行（共 ${allLines.length} 行）`
    }
    return { text: lines.join('\n'), label, meta: baseMeta }
  } finally {
    try { closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * 解析一组 refs 为原文块。
 * @param {string[]} refs
 * @param {object} env { agent, order, capability, cwd, userText, allowedRoots }
 * @returns {{ ok:boolean, items:Array<{id,kind,kindLabel,source,text,messageId?,seq?,image?}>, errors:string[] }}
 */
export function resolveRefs(refs, env) {
  const { agent, order, capability, userText } = env
  const cwd = resolve(env.cwd ?? agent?.session?.header?.cwd ?? process.cwd())
  const allowedRoots = env.allowedRoots ?? []
  const { users, reports } = readSessionSources(agent)
  const intents = paragraphsOf(userText ?? '')
  const materials = capability?.materials ?? []

  const items = []
  const errors = []
  const seen = new Set()
  const list = Array.isArray(refs) ? refs : []

  for (const raw of list) {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (!id) { errors.push('refs 里有空引用'); continue }
    if (seen.has(id)) continue
    seen.add(id)

    if (order?.parentId) {
      // 子代理：只允许本单继承的原文快照，以及它自己的下级回报；不得读取兄弟/父会话本地材料。
      const inherited = (order.inheritedRefs ?? []).find(r => r.id === id)
      if (inherited) {
        items.push({
          ...inherited,
          // 继承快照里的有序 blocks 也克隆一份，避免调用方改动 item 时回写到订单快照。
          ...(Array.isArray(inherited.blocks) ? { blocks: cloneBlocks(inherited.blocks) } : {}),
        })
        continue
      }
      const loc = /^Rloc(\d+)$/.exec(id)
      const plain = /^R(\d+)$/.exec(id)
      const isLocalAlias = id === 'Rloclast' || id === 'Rlast'
      const plainTaken = (plain !== null || id === 'Rlast') && (order.inheritedRefs ?? []).some(r => r.id === id)
      if ((loc !== null || id === 'Rloclast' || ((plain !== null || id === 'Rlast') && !plainTaken))) {
        const idx = id === 'Rloclast' || id === 'Rlast'
          ? reports.length
          : Number(loc !== null ? loc[1] : plain[1])
        const r = reports[idx - 1]
        if (!r) { errors.push(`引用 ${id} 无效：当前会话只有 ${reports.length} 条下级回报`); continue }
        items.push({
          id, kind: 'report', kindLabel: '下级回报', source: `${r.sourceKind} messageId=${r.messageId} seq=${r.seq}`,
          text: r.text, messageId: r.messageId, seq: r.seq,
          ...(Array.isArray(r.blocks) ? { blocks: cloneBlocks(r.blocks) } : {}),
          ...sourceMediaFieldsOf(r),
        })
        continue
      }
      errors.push(`引用 ${id} 未随本单交付：子代理只能沿用上级随单转交的原文（或引用自己的下级回报）`)
      continue
    }

    if (id.startsWith('F:')) {
      const r = readFileRef(id, { cwd, allowedRoots })
      if (r.error) { errors.push(r.error); continue }
      items.push({ id, kind: 'file', kindLabel: '项目文件片段', source: r.label, text: r.text, meta: r.meta })
      continue
    }

    if (id === 'Ulast' || /^U\d+$/.test(id)) {
      const idx = id === 'Ulast' ? users.length : Number(id.slice(1))
      const u = users[idx - 1]
      if (!u) { errors.push(`引用 ${id} 无效：当前会话只有 ${users.length} 条用户原话`); continue }
      items.push({
        id, kind: 'user', kindLabel: '用户原话', source: `用户原话 messageId=${u.messageId} seq=${u.seq}`,
        text: u.text, messageId: u.messageId, seq: u.seq,
        ...(Array.isArray(u.blocks) ? { blocks: cloneBlocks(u.blocks) } : {}),
        ...sourceMediaFieldsOf(u),
      })
      continue
    }

    if (id === 'Ilast' || /^I\d+$/.test(id)) {
      const idx = id === 'Ilast' ? intents.length : Number(id.slice(1))
      const text = intents[idx - 1]
      if (text === undefined) { errors.push(`引用 ${id} 无效：user.md 当前只有 ${intents.length} 段已确认意图`); continue }
      items.push({ id, kind: 'intent', kindLabel: 'user.md 已确认意图', source: `user.md 第 ${idx} 段`, text })
      continue
    }

    if (id === 'Rlast' || /^R\d+$/.test(id)) {
      const idx = id === 'Rlast' ? reports.length : Number(id.slice(1))
      const r = reports[idx - 1]
      if (!r) { errors.push(`引用 ${id} 无效：当前会话只有 ${reports.length} 条下级回报`); continue }
      items.push({
        id, kind: 'report', kindLabel: '下级回报', source: `${r.sourceKind} messageId=${r.messageId} seq=${r.seq}`,
        text: r.text, messageId: r.messageId, seq: r.seq,
        ...(Array.isArray(r.blocks) ? { blocks: cloneBlocks(r.blocks) } : {}),
        ...sourceMediaFieldsOf(r),
      })
      if (id === 'Rlast' && /^R\d+$/.test('Rlast') === false) {
        // Rlast 作为别名追加在末尾；保持稳定排序由调用方决定。
      }
      continue
    }

    const material = materials.find(m => m.id === id) ?? materials.find(m => m.label === id)
    if (material) {
      items.push({
        id: material.id, kind: 'material', kindLabel: `交付参考·${material.label}`,
        source: `公共提示词.md「交付参考」·${material.label}（${material.id}）`, text: material.body,
        ...mediaFieldsOf(material),
      })
      continue
    }

    // 明确告知两类失败，避免模型误以为可以读兄弟材料。
    if (/^[A-Za-z]:\\|^\.{0,2}[\\/]/.test(id)) {
      errors.push(`引用 ${id} 未按 F:<相对路径>[#L起-L止] 形式给出`)
    } else {
      errors.push(`引用 ${id} 无法解析：不是当前可用的 U#/I#/R#/M#/F: 引用`)
    }
  }

  for (const item of items) {
    if (typeof item.text === 'string' && item.text.length > MAX_REF_CHARS) {
      errors.push(`引用 ${item.id} 原文 ${item.text.length} 字，超过本单可携带上限 ${MAX_REF_CHARS} 字；请上级选取所需片段（F:...#L起-L止）`)
    }
  }
  return { ok: errors.length === 0, items, errors }
}

/**
 * 把解析后的引用块渲染为 prompt 内容块（task 块由调用方先放）。
 * - 带有序 blocks 的 item（会话 user/report 来源）：先输出独立的 header 文本块，再按原始
 *   content 顺序逐块输出 text/image/file；text 不合并、不改写（空串也保留），附件块深拷贝，
 *   不转占位符。
 * - 没有 blocks 的 item（I#/F:/旧 item、材料等）：保持既有行为——header\n原文 的单一 text 块，
 *   再按 images → files → attachments 的顺序原样追加附件块。
 */
export function refsToBlocks(items) {
  const blocks = []
  for (const item of items) {
    // 仅“纯附件块”走附件通道；F: 项目文件片段的 kind 也是 'file'，但它带 text 而无 attachment，
    // 必须继续走下面的文本渲染（否则 F: 引用会被静默丢掉）。
    if (item.kind === 'image' || item.kind === 'file') {
      const single = cloneAttachmentBlock(item.block ?? { type: item.kind, ...(item.attachment ? { attachment: item.attachment } : {}) })
      if (single) { blocks.push(single); continue }
    }
    const header = `【引用 ${item.id}｜${item.kindLabel}｜来源：${item.source}】`
    // 有序 blocks 是权威顺序；但若旧式 item 只带“纯附件 blocks”且另有 text，则 blocks 里没有
    // 可还原的文本，退回旧通道以免丢原文（空 blocks + 非空 text 同理）。
    const hasOrderedText = Array.isArray(item.blocks)
      && item.blocks.some(block => block?.type === 'text' && typeof block.text === 'string')
    const hasLegacyText = typeof item.text === 'string' && item.text !== ''
    if (Array.isArray(item.blocks) && (hasOrderedText || !hasLegacyText)) {
      // header 独立成块；随后每个原始块原样输出（空 text 块也保留，不合并、不追加换行）。
      blocks.push({ type: 'text', text: header })
      for (const block of cloneBlocks(item.blocks)) blocks.push(block)
      continue
    }
    const imageBlocks = Array.isArray(item.images) ? item.images.map(cloneAttachmentBlock).filter(Boolean) : []
    const fileBlocks = Array.isArray(item.files) ? item.files.map(cloneAttachmentBlock).filter(Boolean) : []
    const extraBlocks = Array.isArray(item.attachments) ? item.attachments.map(cloneAttachmentBlock).filter(Boolean) : []
    const hasAttachments = imageBlocks.length + fileBlocks.length + extraBlocks.length > 0
    const hasText = typeof item.text === 'string' && item.text !== ''
    if (hasText || !hasAttachments) blocks.push({ type: 'text', text: `${header}\n${item.text ?? ''}` })
    else blocks.push({ type: 'text', text: header })
    for (const block of [...imageBlocks, ...fileBlocks, ...extraBlocks]) blocks.push(block)
  }
  return blocks
}
