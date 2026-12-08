/**
 * Keep code out of the translator.
 *
 * Anonymous machine translation mangles technical content: `await tools.pwsh(...)`
 * comes back as `wait tools.pwsh(...)`, `return` becomes 返回, and a fenced block
 * stops being a fenced block. So every fenced block and inline code span is
 * swapped for an opaque token before the text is split and translated, and put
 * back afterwards.
 *
 * The token shape (`⟦K0⟧`) was chosen because the tested providers pass it through
 * byte for byte; they do not translate it, reorder it or add spaces inside it.
 *
 * `unmaskCode()` refuses to hand back a translation that lost a token: a reference
 * pane that silently drops a command is worse than one that says it failed.
 */

const TOKEN = '⟦K'
const TOKEN_END = '⟧'
const TOKEN_RE = /⟦K(\d+)⟧/g
const FENCE_LINE = /^[ \t]{0,3}(?:`{3,}|~{3,})/
const INLINE_CODE = /`[^`\n]+`/g

/** A translation that lost a protected span. */
export class CodeMaskError extends Error {
  /**
   * @param {string} message
   * @param {{ missing: number, expected: number }} detail
   */
  constructor(message, detail) {
    super(message)
    this.name = 'CodeMaskError'
    this.code = 'CODE_MASK_MISMATCH'
    this.detail = detail
  }
}

/**
 * Replace fenced blocks and inline code with tokens.
 * @param {string} text
 * @returns {{ text: string, slots: string[] }}
 */
export function maskCode(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  const slots = []
  const token = (value) => {
    slots.push(value)
    return `${TOKEN}${slots.length - 1}${TOKEN_END}`
  }

  // Fences first, line based: an opening fence line starts a block, the next fence
  // line closes it. An unclosed fence is still code until the end of the segment.
  const lines = text.split('\n')
  const out = []
  let buffer = null
  for (const line of lines) {
    const isFence = FENCE_LINE.test(line)
    if (buffer === null) {
      if (isFence) buffer = [line]
      else out.push(line)
      continue
    }
    buffer.push(line)
    if (isFence) {
      out.push(token(buffer.join('\n')))
      buffer = null
    }
  }
  if (buffer !== null) out.push(token(buffer.join('\n')))

  // Then inline code, except inside the tokens we just emitted (they contain no
  // backticks, so a plain pass is safe).
  const masked = out.join('\n').replace(INLINE_CODE, (value) => token(value))
  return { text: masked, slots }
}

/**
 * Put the protected spans back.
 * @param {string} translated
 * @param {readonly string[]} slots
 * @returns {string}
 */
export function unmaskCode(translated, slots) {
  if (!Array.isArray(slots) || slots.length === 0) return String(translated ?? '')
  let restored = 0
  const out = String(translated ?? '').replace(TOKEN_RE, (match, index) => {
    const value = slots[Number(index)]
    if (value === undefined) return match
    restored += 1
    return value
  })
  if (restored !== slots.length) {
    throw new CodeMaskError(
      `译文丢失了 ${slots.length - restored} 处代码片段，未写入；请重试或改用其它翻译提供商。`,
      { missing: slots.length - restored, expected: slots.length },
    )
  }
  return out
}

/** True when the text contains anything this module would protect. */
export function hasCode(text) {
  return FENCE_LINE.test(String(text ?? '')) || /`[^`\n]+`/.test(String(text ?? ''))
}

export default { maskCode, unmaskCode, hasCode, CodeMaskError }
