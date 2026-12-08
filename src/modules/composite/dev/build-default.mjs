/**
 * One-off build step: cut the Codex master prompt out of dcodex and write the
 * package asset `assets/prompt.default.json`.
 *
 * It is NOT shipped behaviour: nothing at runtime imports this file. Run it with
 * `node dev/build-default.mjs` after changing the substitution table or a segment
 * in `dev/manual-segments.mjs`, then read the asset diff by hand.
 *
 * Source of truth for the English text:
 *   <dcodex>/app/assets/models-deepseek.json → models[0].base_instructions
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import MANUAL from './manual-segments.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE = path.join(HERE, '..')
const SOURCE = process.env.CODEX_MODELS_JSON
  ?? path.join(PACKAGE, '..', 'dcodex', 'app', 'assets', 'models-deepseek.json')
const OUT = path.join(PACKAGE, 'assets', 'prompt.default.json')
const BASE_LENGTH = 17730

/** Codex → DeepSeek Harness terminology. Order matters: longer, more specific first. */
const REPLACEMENTS = [
  // program / shell tool names
  [/functions\.exec/g, 'run_code'],
  [/exec_command/g, 'pwsh'],
  // file tool names
  [/read_file/g, 'read'],
  [/write_file/g, 'write'],
  [/view_image/g, 'read_image'],
  [/update_plan/g, 'todo_write'],
  // delegation
  [/spawn_agent/g, 'subagent'],
  [/followup_task/g, 'send_message'],
  // searching
  [/`rg --files` or `rg`/g, '`glob`'],
  [/`rg --files`/g, '`glob`'],
  [/`rg`/g, '`grep`'],
  [/\brg --files\b/g, 'glob'],
  [/\brg\b/g, 'grep'],
  // environment variable names owned by the other product
  [/\$CODEX_HOME/g, '$DSH_HOME'],
  [/`Codex` consulting/g, '`DeepSeek Harness` consulting'],
]

/** Char ranges of one source heading each (offsets in base_instructions). */
const SOURCE_SEGMENTS = [
  { id: 'identity', from: 0, to: 1023 },
  { id: 'writing', from: 1023, to: 2240 },
  { id: 'working', from: 2240, to: 3699 },
  { id: 'intermediate', from: 3699, to: 5044 },
  { id: 'final', from: 5044, to: 7108 },
  { id: 'rules', from: 7108, to: 8211 },
  { id: 'file_editing', from: 8211, to: 9030 },
  { id: 'autonomy', from: 9030, to: 11723 },
  { id: 'destructive', from: 11723, to: 13004 },
  { id: 'skills', from: 13004, to: 17730 },
]

/** Render order. Two of these (`language`, `tools`) exist only in DSH. */
const ORDER = [
  'identity',
  'language',
  'writing',
  'working',
  'intermediate',
  'final',
  'tools',
  'rules',
  'file_editing',
  'autonomy',
  'destructive',
  'skills',
]

/** Page titles, and where each segment came from. */
const META = {
  identity: { title: '身份与人格', kind: 'codex' },
  language: { title: '输出语言', kind: 'local' },
  writing: { title: '写作风格', kind: 'codex' },
  working: { title: '与用户协作', kind: 'codex' },
  intermediate: { title: '过程更新', kind: 'codex' },
  final: { title: '最终答复', kind: 'codex' },
  tools: { title: '工具与 PTC 纪律', kind: 'local' },
  rules: { title: '干活规则', kind: 'codex' },
  file_editing: { title: '文件编辑约束', kind: 'codex' },
  autonomy: { title: '自主性与持续性', kind: 'codex' },
  destructive: { title: '破坏性操作', kind: 'codex' },
  skills: { title: '技能使用', kind: 'codex' },
}

function applyReplacements(text) {
  let out = text
  for (const [pattern, value] of REPLACEMENTS) out = out.replace(pattern, value)
  return out
}

/** Trim trailing whitespace on each line and collapse runs of blank lines. */
function normalize(text) {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const source = JSON.parse(fs.readFileSync(SOURCE, 'utf8'))
const base = source.models[0].base_instructions
if (base.length !== BASE_LENGTH) {
  throw new Error(`unexpected base_instructions length ${base.length}; the heading offsets are stale`)
}

const segments = {}
for (const id of ORDER) {
  const meta = META[id]
  if (meta === undefined) throw new Error(`missing META for ${id}`)
  const manual = MANUAL[id]
  if (typeof manual === 'string' && manual.trim().length > 0) {
    segments[id] = {
      id,
      title: meta.title,
      kind: meta.kind === 'codex' ? 'adapted' : 'local',
      manual: true,
      enabled: true,
      en: normalize(manual),
    }
    continue
  }
  const spec = SOURCE_SEGMENTS.find((item) => item.id === id)
  if (spec === undefined) throw new Error(`no source range for segment ${id} and no manual override`)
  segments[id] = {
    id,
    title: meta.title,
    kind: meta.kind,
    enabled: true,
    en: normalize(applyReplacements(base.slice(spec.from, spec.to))),
  }
}

const out = {
  schemaVersion: 1,
  note: '复合子个体的系统提示词默认基线。en 是唯一会进入请求的字段；zh 只是给人看的译文，永远不注入。',
  source: 'dcodex/app/assets/models-deepseek.json → models[0].base_instructions (17730 chars) + DeepSeek Harness rewrites',
  order: ORDER,
  segments,
}

// The shipped baseline is no longer this raw cut: `dev/apply-slim.mjs` replaced it with
// the 11-segment slimmed version (2026-11-26, 17,898 → 8,203 chars). This script still
// reproduces the original 12-segment cut for reference, so it only writes when forced.
if (!process.argv.includes('--force')) {
  process.stdout.write('refusing to overwrite assets/prompt.default.json — this rebuilds the ORIGINAL 12-segment cut.\n')
  process.stdout.write('the live baseline is written by dev/apply-slim.mjs; pass --force to overwrite anyway.\n')
  process.exit(0)
}

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`, 'utf8')

let total = 0
for (const id of ORDER) {
  const length = segments[id].en.length
  total += length
  process.stdout.write(
    `${id.padEnd(14)} ${String(length).padStart(6)}  ${segments[id].kind === 'local' ? '新写' : 'Codex'}  ${segments[id].title}\n`,
  )
}
process.stdout.write(`total          ${String(total).padStart(6)}\n`)
