/**
 * One-off build step: install the approved slimming plan as the shipped baseline.
 *
 * It reads the English from `dev/prompt-slim.draft.json` and the seed Chinese from
 * `dev/prompt-slim.zh.json`, then rewrites `assets/prompt.default.json` (11 segments,
 * 12 → 11: `intermediate` is folded into `working`). Nothing at runtime imports this
 * file; run it with `node dev/apply-slim.mjs`, then reload the plugin so the Host and
 * the preset both pick up the new baseline.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ASSET = path.join(HERE, '..', 'assets', 'prompt.default.json')

const draft = JSON.parse(fs.readFileSync(path.join(HERE, 'prompt-slim.draft.json'), 'utf8'))
const zhMap = JSON.parse(fs.readFileSync(path.join(HERE, 'prompt-slim.zh.json'), 'utf8'))

/** Which segments were authored for this preset rather than cut from the Codex master prompt. */
const MANUAL = new Set(['identity', 'language', 'working', 'tools', 'rules'])

// `min` is optional: the draft claims a size, and the asset must not silently disagree.
const MIN = { identity: 300, language: 180, writing: 380, working: 800, final: 600, tools: 1200, rules: 600, file_editing: 500, autonomy: 1200, destructive: 700, skills: 650 }

const order = draft.order
const segments = {}
let total = 0

for (const id of order) {
  const entry = draft.segments[id]
  if (entry === undefined) throw new Error(`draft is missing segment ${id}`)
  const en = String(entry.en ?? '')
  const zh = String(zhMap[id] ?? '')
  if (en.trim().length === 0) throw new Error(`${id} has no English text`)
  if (zh.trim().length === 0) throw new Error(`${id} has no seed translation`)
  if (MIN[id] !== undefined && en.length < MIN[id]) {
    throw new Error(`${id} is ${en.length} chars, below the planned minimum ${MIN[id]}`)
  }
  total += en.length
  segments[id] = {
    id,
    title: entry.title,
    kind: entry.kind,
    ...(MANUAL.has(id) ? { manual: true } : {}),
    enabled: entry.enabled !== false,
    en,
    zh,
    zhAt: new Date().toISOString(),
    zhSource: 'seed',
  }
}

const asset = {
  schemaVersion: 1,
  note: '复合子个体的系统提示词默认基线。en 是唯一会进入请求的字段；zh 只是给人看的种子译文，永远不注入。',
  source: 'dcodex/app/assets/models-deepseek.json → models[0].base_instructions (17730 chars)，按 pi 的提示词分工原则裁剪后重写；工具机制交给 DSH 注入的 tools:ptc-only 与 tools:sdk，这里只留策略。',
  order,
  segments,
}

fs.writeFileSync(ASSET, `${JSON.stringify(asset, null, 2)}\n`, 'utf8')

const pad = (value, width) => String(value).padStart(width)
process.stdout.write(`${'segment'.padEnd(15)} ${'en'.padStart(6)} ${'zh'.padStart(6)}\n`)
for (const id of order) {
  process.stdout.write(`${id.padEnd(15)} ${pad(segments[id].en.length, 6)} ${pad(segments[id].zh.length, 6)}\n`)
}
process.stdout.write(`\n${order.length} segments, ${total} English chars → ${ASSET}\n`)
