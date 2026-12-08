/**
 * Splitting a prompt segment into translation-sized fragments.
 *
 * Shared by the Host translation queue (`index.js`) and the dev seeding script
 * (`dev/seed-zh.mjs`), so a seeded translation has exactly the shape a runtime
 * translation would have.
 *
 * The only hard requirement is that nothing is lost: `assembleTranslation()`
 * reproduces the source's paragraph structure by re-appending the separator that
 * followed each fragment. Anything the provider does to a fragment's own leading
 * or trailing whitespace is therefore irrelevant.
 */

/** Conservative default: anonymous providers reject long bodies, and 3000 keeps a retry cheap. */
export const DEFAULT_MAX_FRAGMENT_CHARS = 3000

/**
 * Split one block that is itself longer than the limit.
 * Prefers line boundaries, then sentence boundaries, then a word boundary, and
 * only then a hard cut — a hard cut inside a word is the last resort.
 *
 * Each piece reports the whitespace that followed it in the source as `sep`, so the
 * separator survives: `assembleTranslation()` trims a translated fragment's own
 * edges, and a boundary that lived on that edge would otherwise disappear (two
 * lines merging into one, or two words losing their space).
 *
 * A cut never lands inside a code-mask token (`⟦K0⟧`): splitting one would make the
 * translator mangle it and `unmaskCode()` would have no token to restore.
 *
 * @param {string} block
 * @param {number} maxChars
 * @returns {Array<{ text: string, sep: string }>}
 */
function splitOversized(block, maxChars) {
  /** Move a cut back off a code-mask token; 0 when it cannot be helped. */
  const offToken = (source, cut) => {
    const head = source.slice(0, cut)
    const open = head.lastIndexOf('⟦')
    if (open === -1) return cut
    if (head.lastIndexOf('⟧') > open) return cut
    return open > 0 ? open : cut
  }
  /** The whitespace right after `cut`, which moves into the separator. */
  const separatorAt = (source, cut) => {
    const match = /^\s+/.exec(source.slice(cut))
    return match === null ? '' : match[0]
  }

  const pieces = []
  let rest = block
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars)
    let cut = -1
    // Prefer the last newline, then the last sentence end, then the last space.
    const newline = window.lastIndexOf('\n')
    if (newline > maxChars * 0.4) cut = newline
    if (cut === -1) {
      const sentence = Math.max(
        window.lastIndexOf('. '),
        window.lastIndexOf('! '),
        window.lastIndexOf('? '),
        window.lastIndexOf('。'),
        window.lastIndexOf('；'),
      )
      if (sentence > maxChars * 0.4) cut = sentence + 1
    }
    if (cut === -1) {
      const space = window.lastIndexOf(' ')
      if (space > maxChars * 0.4) cut = space
    }
    if (cut <= 0) cut = maxChars
    cut = offToken(rest, cut)
    const sep = separatorAt(rest, cut)
    pieces.push({ text: rest.slice(0, cut), sep })
    rest = rest.slice(cut + sep.length)
  }
  if (rest.length > 0) pieces.push({ text: rest, sep: '' })
  return pieces
}

/**
 * Turn one segment into an ordered list of fragments plus the separator each one
 * was followed by in the source.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {Array<{ text: string, sep: string }>}
 */
export function planFragments(text, maxChars = DEFAULT_MAX_FRAGMENT_CHARS) {
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  if (!Number.isSafeInteger(maxChars) || maxChars < 200) {
    throw new TypeError('maxChars must be an integer >= 200')
  }
  const source = text.replace(/\r\n/g, '\n')
  if (source.trim().length === 0) return []

  // Split into blocks on blank lines, remembering the separator of each block.
  const blocks = []
  const pattern = /\n{2,}/g
  let cursor = 0
  let match
  while ((match = pattern.exec(source)) !== null) {
    blocks.push({ text: source.slice(cursor, match.index), sep: match[0] })
    cursor = match.index + match[0].length
  }
  blocks.push({ text: source.slice(cursor), sep: '' })

  const fragments = []
  let buffer = ''
  let bufferSep = ''
  const flush = () => {
    if (buffer.length > 0) fragments.push({ text: buffer, sep: bufferSep })
    buffer = ''
    bufferSep = ''
  }

  for (const block of blocks) {
    if (block.text.length === 0) {
      // A blank block only carries a separator; fold it into the previous fragment.
      if (fragments.length > 0) fragments[fragments.length - 1].sep = block.sep
      continue
    }
    const piece = block.text
    if (piece.length > maxChars) {
      flush()
      const parts = splitOversized(piece, maxChars)
      parts.forEach((part, index) => {
        const last = index === parts.length - 1
        fragments.push({ text: part.text, sep: last ? part.sep + block.sep : part.sep })
      })
      continue
    }
    const crowded = buffer.length > 0 && buffer.length + bufferSep.length + piece.length > maxChars
    if (crowded) flush()
    if (buffer.length > 0) buffer += bufferSep
    buffer += piece
    bufferSep = block.sep
  }
  flush()
  return fragments
}

/**
 * Rebuild one translated text from the fragments and their source separators.
 * @param {Array<{ sep: string }>} plans
 * @param {readonly string[]} translated
 * @returns {string}
 */
export function assembleTranslation(plans, translated) {
  if (!Array.isArray(translated) || translated.length !== plans.length) {
    throw new TypeError('translated length does not match the fragment plan')
  }
  let out = ''
  for (let index = 0; index < plans.length; index += 1) {
    out += String(translated[index] ?? '').trim() + plans[index].sep
  }
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

export default { DEFAULT_MAX_FRAGMENT_CHARS, planFragments, assembleTranslation }
