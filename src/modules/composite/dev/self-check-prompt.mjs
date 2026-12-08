// 自检：读片段库 asset，检查重复句、工具名、无废话（无自我介绍/安全护栏说教）、en/zh 一致性与字符上限。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const asset = JSON.parse(readFileSync(join(HERE, '..', 'assets', 'prompt.default.json'), 'utf8'))
const entries = asset.order.map((id) => ({ id, en: asset.segments[id].en, zh: asset.segments[id].zh }))
const problems = []

const EXPECTED_FRAGMENTS = ['base_ptc', 'coder', 'integrator', 'reviewer', 'cad_strict', 'delegator']
if (JSON.stringify(asset.order) !== JSON.stringify(EXPECTED_FRAGMENTS)) {
  problems.push(`unexpected fragment order: ${asset.order.join(', ')}`)
}

// 1. 跨片段重复行（>=40 字符）
const seen = new Map()
for (const { id, en } of entries) {
  for (const raw of en.split('\n')) {
    const line = raw.trim().replace(/^[-*\d.]+\s*/, '')
    if (line.length < 40) continue
    if (seen.has(line)) problems.push(`duplicate line in ${seen.get(line)} and ${id}: ${line.slice(0, 70)}…`)
    else seen.set(line, id)
  }
}

// 2. 工具名白名单
const SURFACE = new Set([
  'run_code', 'read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep', 'pwsh',
  'job_list', 'job_output', 'job_kill', 'web_search', 'web_fetch', 'skill',
  'ask_user_question', 'exit_plan_mode', 'subagent', 'send_message', 'wait_agent',
  'list_agents', 'interrupt_agent',
  'ctx_index', 'ctx_pin', 'ctx_pack', 'dispatch_plan', 'dispatch_release',
  'agent_health', 'verify_deliverable', 'eng_status', 'eng_next', 'eng_mark', 'eng_check',
])
const NAMES = /(?:^|[\s`(])([a-z][a-z0-9_]{2,})(?=[`(]|\s|$)/gu
const mentioned = new Set()
for (const { en } of entries) for (const m of en.matchAll(NAMES)) if (m[1].includes('_') || m[1] === 'pwsh') mentioned.add(m[1])
for (const name of mentioned) {
  if (!SURFACE.has(name) && !['file_path', 'old_string', 'new_string', 'base_ptc', 'cad_strict', 'interference_mm3'].includes(name)) {
    problems.push(`unknown tool-ish name: ${name}`)
  }
}

// 3. 禁止自我介绍、安全护栏说教、已删除工具或冗余措辞回流
for (const banned of [
  'Talk like a capable colleague',
  'rm -rf $HOME',
  'Stay inside that authorization',
  'subagent_fork',
  'todo_write',
  'TypedDict',
  'Program-only SDK bindings',
  'only tool you can call directly',
]) {
  for (const { id, en } of entries) {
    if (en.includes(banned)) problems.push(`${id} contains banned legacy phrase: ${banned}`)
  }
}

// 4. en/zh 结构一致性
for (const { id, en, zh } of entries) {
  const enBlocks = en.split('\n\n').length
  const zhBlocks = zh.split('\n\n').length
  if (Math.abs(enBlocks - zhBlocks) > 1) problems.push(`${id}: en has ${enBlocks} blocks, zh has ${zhBlocks}`)
}

const totalChars = asset.order.reduce((n, id) => n + asset.segments[id].en.length, 0)
if (totalChars > 3500) problems.push(`baseline grew past 3500 chars (${totalChars})`)

console.log(problems.length === 0 ? 'SELF-CHECK OK' : `SELF-CHECK FAILED (${problems.length})`)
for (const p of problems) console.log(' -', p)
console.log(`fragments=${asset.order.length} chars=${totalChars}`)
if (problems.length > 0) process.exit(1)
