/**
 * user.md 就地维护（record_intent 的纯逻辑，可离线测试）。
 *
 * 只承载“用户已确认的陈述句/条件/术语”；不自动改写、不追加代理计划。
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { normalizeText, readText } from './prompts.js'

/**
 * 计算编辑后的 user.md 文本。
 * @param {string} current 当前全文（UTF-8 文本）
 * @param {{content?: string, append?: string, replace?: Array<{find:string, with:string}>}} edit
 * @returns {{ok:boolean, text?:string, error?:string, action?:string}}
 */
export function applyIntentEdits(current, edit) {
  const base = normalizeText(String(current ?? '')).replace(/\s+$/u, '')
  const e = edit && typeof edit === 'object' ? edit : {}
  const hasContent = typeof e.content === 'string'
  const hasAppend = typeof e.append === 'string' && e.append.trim() !== ''
  const hasReplace = Array.isArray(e.replace) && e.replace.length > 0
  if (!hasContent && !hasAppend && !hasReplace) {
    return { ok: false, error: 'record_intent 需要 content（整篇）、append（追加一段已确认事实）或 replace（就地修改）之一' }
  }
  if (hasContent && (hasAppend || hasReplace)) {
    return { ok: false, error: 'content 整篇写入不能与 append/replace 同时使用' }
  }
  if (hasContent) {
    const text = normalizeText(e.content).replace(/\s+$/u, '') + '\n'
    return { ok: true, text, action: 'write' }
  }
  let text = base
  if (hasReplace) {
    for (const [index, op] of e.replace.entries()) {
      // 主控看到的是 user.md 原文（可能带 BOM / CRLF，见 readConfirmedIntentRaw），
      // 而 base 已归一化为 LF；find/with 同样归一化后再匹配/写回，避免照抄原文的多行片段必然失配。
      const find = typeof op?.find === 'string' ? normalizeText(op.find) : ''
      const withText = typeof op?.with === 'string' ? normalizeText(op.with) : ''
      if (!find) return { ok: false, error: `replace[${index}] 缺少 find` }
      const first = text.indexOf(find)
      if (first < 0) return { ok: false, error: `replace[${index}] 找不到要就地修改的原文片段：${JSON.stringify(find.slice(0, 60))}` }
      if (text.indexOf(find, first + 1) >= 0) {
        return { ok: false, error: `replace[${index}] 的原文片段出现多次，无法确定修改哪一处：${JSON.stringify(find.slice(0, 60))}` }
      }
      text = text.slice(0, first) + withText + text.slice(first + find.length)
    }
  }
  if (hasAppend) {
    const addition = normalizeText(e.append).trim()
    text = text.trim() === '' ? addition : `${text}\n\n${addition}`
  }
  return { ok: true, text: text.replace(/\s+$/u, '') + '\n', action: hasReplace ? 'replace' : 'append' }
}

/**
 * 写入 user.md（保持 UTF-8、无 BOM；先写同目录临时文件再原子改名）。
 * @returns {{ok:true, path:string, bytes:number, mtimeMs:number, action:string} | {ok:false, error:string}}
 */
export function writeIntentFile(filePath, edit, { trace } = {}) {
  let current = ''
  try { current = readText(filePath).text } catch (error) {
    // 首次创建前也有效：文件不存在按空内容处理（仅在 ENOENT 时）。
    if (!(error && /ENOENT/.test(String(error.message)))) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }
  const applied = applyIntentEdits(current, edit)
  if (!applied.ok) return applied
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`
    writeFileSync(tmp, applied.text, 'utf8')
    renameSync(tmp, filePath)
    const stat = statSync(filePath)
    trace?.('record_intent', { path: filePath, action: applied.action, bytes: stat.size, mtimeMs: stat.mtimeMs })
    return { ok: true, path: filePath, bytes: stat.size, mtimeMs: stat.mtimeMs, action: applied.action }
  } catch (error) {
    return { ok: false, error: `写入 user.md 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 读取当前 user.md（不存在按空）。 */
export function readIntentFile(filePath) {
  try { return readText(filePath).text } catch { return '' }
}

/**
 * 读取当前 user.md 原文（不归一化换行/不去 BOM，逐字保留）供注入主控上下文与工具回执。
 * 缺失/不可读按空；空白文件按空；绝不创建或改写文件。
 */
export function readConfirmedIntentRaw(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8')
    return raw.trim() === '' ? '' : raw
  } catch {
    return ''
  }
}
