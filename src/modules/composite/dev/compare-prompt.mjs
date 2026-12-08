// 对比现行基线 (assets/prompt.default.json) 与精简草案 (dev/prompt-slim.draft.json)。
// 用法：node dev/compare-prompt.mjs
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const baseline = JSON.parse(await readFile(join(root, 'assets', 'prompt.default.json'), 'utf8'))
const draft = JSON.parse(await readFile(join(here, 'prompt-slim.draft.json'), 'utf8'))

const en = (entry) => (entry && typeof entry.en === 'string' ? entry.en : '')
const total = (order, segments) => order.reduce((sum, id) => sum + en(segments[id]).length, 0)
/** `/preview` joins the non-empty segments with a two-character separator. */
const preview = (order, segments) => total(order, segments) + Math.max(0, order.filter((id) => en(segments[id]).trim().length > 0).length - 1) * 2

const oldTotal = total(baseline.order, baseline.segments)
const newTotal = total(draft.order, draft.segments)

const rows = []
const ids = [...new Set([...baseline.order, ...draft.order])]
for (const id of ids) {
  const before = en(baseline.segments[id]).length
  const after = en(draft.segments[id]).length
  const title = (draft.segments[id] ?? baseline.segments[id]).title
  rows.push({ id, title, before, after, delta: after - before })
}

const pad = (value, width) => String(value).padStart(width)
console.log(`${'segment'.padEnd(16)} ${'title'.padEnd(12)} ${'before'.padStart(7)} ${'after'.padStart(7)} ${'delta'.padStart(8)}`)
console.log('-'.repeat(58))
for (const row of rows) {
  console.log(`${row.id.padEnd(16)} ${row.title.padEnd(12)} ${pad(row.before, 7)} ${pad(row.after || '—', 7)} ${pad(row.delta === 0 ? '0' : row.delta, 8)}`)
}
console.log('-'.repeat(58))
const dropped = baseline.order.filter((id) => !(id in draft.segments))
console.log(`segments: ${baseline.order.length} → ${draft.order.length}${dropped.length ? ` (dropped: ${dropped.join(', ')})` : ''}`)
console.log(`chars:    ${oldTotal} → ${newTotal}  (${(((newTotal - oldTotal) / oldTotal) * 100).toFixed(1)}%)`)
console.log(`preview:  ${preview(baseline.order, baseline.segments)} → ${preview(draft.order, draft.segments)} chars (含段间分隔符，按 /preview 口径)`)
