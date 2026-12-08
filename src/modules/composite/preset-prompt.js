/**
 * 复合子个体（Engineering Orchestrator & Deputy）提示词与三预设装配核心。
 *
 * 三个作用域角色（由 `src/cordis.patch.yml` 里的 `config.role` 选择）：
 *   1. `lead`     (`composite`)        调度与个人工程副手（只读+控制面，默认搭 Gemini 4 Neon）
 *   2. `blank`    (`composite-blank`)  可写白板（极简外壳 + 父级按 Ticket 动态注入片段/角色/权限/上下文）
 *   3. `readonly` (`composite-ro`)     物理只读白板（无写无命令签名 + 父级按 Ticket 动态注入 + run_code 护栏）
 *
 * 核心原则：
 *   - 彻底切除废话（无自我介绍、无闲聊人设、无安全护栏说教）；
 *   - 设置页的 6 段资产转为「可拼接提示词片段库」，父级通过 `dispatch_plan` 按需勾选注入；
 *   - 自定义工具通过 `when({ agent })` 按 Ticket `capabilities` 动态显隐，写工具通过 `guard` 锁定 `writeScope`。
 */
import { createToolRestrictor, shadowPromptSections } from '../../shared/preset-surface.js'
import { resolveDataDir } from './data-dir.js'
import { createStore } from './prompt-store.js'
import { extractTicketIdFromText, getSharedState } from './shared-state.js'
import { createContextLedger, extractTextAndImages, registerContextTools } from './context-ledger.js'
import { renderCompactionAnchor } from './checkpoint-compact.js'
import { createDispatchCoordinator, registerDispatchTools } from './dispatch-engine.js'
import { registerLivenessAndGateTools } from './liveness-gate.js'
import { registerSpecBridgeTools } from './spec-bridge.js'
import { registerDeputyTools } from './deputy-memory.js'

export const name = 'composite-prompt-section'
export const inject = ['systemPrompt', 'tools']

const ROLES = new Set(['lead', 'blank', 'readonly'])

/** 全部角色统一遮蔽的宿主冗余提示段。 */
const SHADOWED = [
  ['harness:identity', 'HARNESS_IDENTITY', ''],
  ['deployment:persona-prefix', 'DEPLOYMENT_PERSONA_PREFIX', ''],
  ['deployment:persona-suffix', 'DEPLOYMENT_PERSONA_SUFFIX', ''],
  ['harness:source', 'HARNESS_SOURCE', ''],
  ['app:web-surface', 'WEB_SURFACE', ''],
  ['team:policy', 'TEAM_POLICY', ''],
]

/** 只有 lead 挂载 `present`，两个白板均遮蔽交付指导段。 */
const NON_LEAD_SHADOWED = [['ui:deliverable-file-references', 'DELIVERABLE_FILE_REFERENCES', '']]

/** 只读角色（lead / readonly）不挂 `pwsh`，遮蔽 `tool:pwsh-runtime`。 */
const READONLY_SHADOWED = [['tool:pwsh-runtime', 'TOOL_PWSH', '']]

/**
 * 每个角色自身在预设作用域内挂载的全部工具名（与 `src/cordis.patch.yml` 及自定义工具 100% 对齐）。
 */
export const MOUNTED_BY_ROLE = {
  lead: [
    'read', 'read_image', 'web_search', 'web_fetch', 'present',
    'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
    'ask_user_question', 'create_goal', 'get_goal', 'update_goal', 'exit_plan_mode',
    'ctx_index', 'ctx_pin', 'ctx_pack',
    'dispatch_plan', 'dispatch_release',
    'agent_health', 'verify_deliverable',
    'eng_status', 'eng_sync_draft', 'eng_next', 'eng_mark', 'eng_check',
    'deputy_memory',
  ],
  blank: [
    'read', 'read_image', 'write', 'edit', 'apply_patch', 'glob', 'grep',
    'pwsh', 'job_list', 'job_output', 'job_kill',
    'web_search', 'web_fetch',
    'subagent', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
    'ctx_index', 'ctx_pin', 'ctx_pack',
    'dispatch_plan', 'dispatch_release',
    'agent_health', 'verify_deliverable',
    'eng_status', 'eng_sync_draft', 'eng_next', 'eng_mark', 'eng_check',
  ],
  readonly: [
    'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch',
    'ctx_index', 'agent_health', 'verify_deliverable', 'eng_status', 'eng_check',
  ],
}

/** `run_code` 只读令牌扫描器：把注释、字符串内容、正则内容划分开，只拦截真正执行的写/进程操作。 */
function analyse(code) {
  let plain = ''
  let bare = ''
  const braces = []
  let state = 'code'
  const emit = (forPlain, forBare) => {
    plain += forPlain
    bare += forBare
  }

  const REGEX_KEYWORDS = new Set([
    'return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'new', 'do', 'else',
    'yield', 'await', 'throw', 'instanceof',
  ])
  const regexAllowed = (at) => {
    let cursor = at - 1
    while (cursor >= 0 && /\s/.test(code[cursor])) cursor -= 1
    if (cursor < 0) return true
    const previous = code[cursor]
    if (!/[A-Za-z0-9_$)\]]/.test(previous)) return true
    let start = cursor
    while (start >= 0 && /[A-Za-z0-9_$]/.test(code[start])) start -= 1
    return REGEX_KEYWORDS.has(code.slice(start + 1, cursor + 1))
  }

  for (let at = 0; at < code.length; at += 1) {
    const char = code[at]
    const next = code[at + 1]

    if (state === 'line') {
      if (char === '\n') { state = 'code'; emit('\n', '\n') } else emit(' ', ' ')
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') { state = 'code'; at += 1; emit('  ', '  ') }
      else if (char === '\n') emit('\n', '\n')
      else emit(' ', ' ')
      continue
    }
    if (state === 'single' || state === 'double') {
      const closer = state === 'single' ? "'" : '"'
      if (char === '\\') {
        const escaped = code[at + 1]
        at += 1
        emit(char + (escaped ?? ''), escaped === '\n' ? '\n' : '  ')
        continue
      }
      if (char === closer) { state = 'code'; emit(char, char); continue }
      if (char === '\n') { state = 'code'; emit('\n', '\n'); continue }
      emit(char, ' ')
      continue
    }
    if (state === 'template') {
      if (char === '\\') {
        const escaped = code[at + 1]
        at += 1
        emit(char + (escaped ?? ''), escaped === '\n' ? '\n' : '  ')
        continue
      }
      if (char === '`') { state = 'code'; emit(char, char); continue }
      if (char === '$' && next === '{') {
        braces.push(0)
        state = 'code'
        at += 1
        emit('${', '${')
        continue
      }
      emit(char, char === '\n' ? '\n' : ' ')
      continue
    }
    if (state === 'regex' || state === 'regexClass') {
      if (char === '\\') {
        const escaped = code[at + 1]
        at += 1
        emit(char + (escaped ?? ''), escaped === '\n' ? '\n' : '  ')
        continue
      }
      if (char === '\n') { state = 'code'; emit('\n', '\n'); continue }
      if (state === 'regex' && char === '[') { state = 'regexClass'; emit(char, ' '); continue }
      if (state === 'regexClass' && char === ']') { state = 'regex'; emit(char, ' '); continue }
      if (state === 'regex' && char === '/') { state = 'code'; emit(char, char); continue }
      emit(char, ' ')
      continue
    }

    if (char === '/' && next === '/') { state = 'line'; at += 1; emit('  ', '  '); continue }
    if (char === '/' && next === '*') { state = 'block'; at += 1; emit('  ', '  '); continue }
    if (char === '/' && regexAllowed(at)) { state = 'regex'; emit('/', '/'); continue }
    if (char === "'") { state = 'single'; emit(char, char); continue }
    if (char === '"') { state = 'double'; emit(char, char); continue }
    if (char === '`') { state = 'template'; emit(char, char); continue }
    if (braces.length > 0) {
      if (char === '{') braces[braces.length - 1] += 1
      else if (char === '}') {
        if (braces[braces.length - 1] === 0) {
          braces.pop()
          state = 'template'
          emit('}', '}')
          continue
        }
        braces[braces.length - 1] -= 1
      }
    }
    emit(char, char)
  }
  return { plain, bare }
}

const WRITE_FLAG_HINT = /[wa+]/
const isWriteFlag = (flag) => /^[rwasx]{1,4}\+?$/.test(flag) && WRITE_FLAG_HINT.test(flag)

function splitArgs(text) {
  const args = []
  let current = ''
  let depth = 0
  let quote = ''
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at]
    if (quote !== '') {
      current += char
      if (char === '\\') {
        at += 1
        if (at < text.length) current += text[at]
      } else if (char === quote) quote = ''
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      current += char
      continue
    }
    if (char === '(' || char === '[' || char === '{') depth += 1
    else if (char === ')' || char === ']' || char === '}') depth -= 1
    if (char === ',' && depth === 0) {
      args.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (current.trim().length > 0) args.push(current)
  return args.map((arg) => arg.trim())
}

function opensForWrite(code) {
  for (const match of code.matchAll(/\b(?:fs\.)?open(Sync)?\s*\(/g)) {
    const from = match.index + match[0].length
    let depth = 1
    let end = code.length
    for (let at = from; at < code.length; at += 1) {
      const char = code[at]
      if (char === '(') depth += 1
      else if (char === ')') {
        depth -= 1
        if (depth === 0) {
          end = at
          break
        }
      }
    }
    const args = splitArgs(code.slice(from, end))
    if (args.length < 2) continue
    const second = args[1]
    const literal = /^["'`]([^"'`]*)["'`]$/.exec(second)
    if (literal !== null) {
      if (isWriteFlag(literal[1])) return true
      continue
    }
    const nested = /\bflag\s*:\s*["'`]([^"'`]*)["'`]/.exec(second)
    if (nested !== null && isWriteFlag(nested[1])) return true
  }
  return false
}

const LEAD_FORBIDDEN = [
  [/\bwriteFile(Sync)?\s*\(/, 'writing a file'],
  [/\bappendFile(Sync)?\s*\(/, 'appending to a file'],
  [/\bcreateWriteStream\s*\(/, 'opening a write stream'],
  [/\b(mkdir|mkdirSync|mkdtemp|mkdtempSync)\s*\(/, 'creating a directory'],
  [/\b(rm|rmSync|rmdir|rmdirSync|unlink|unlinkSync)\s*\(/, 'deleting a file'],
  [/\b(rename|renameSync|copyFile|copyFileSync|cp|cpSync|symlink|symlinkSync|chmod|chmodSync|chown|chownSync|truncate|truncateSync|ftruncate|ftruncateSync|utimes|utimesSync)\s*\(/, 'changing a file'],
  [opensForWrite, 'opening a file for writing'],
  [/\b(execSync|execFileSync|spawnSync)\s*\(/, 'starting a process'],
  [/\b(?:cp|child|childProcess|cpPromise|process)\s*\.\s*(exec|execFile|spawn|fork)\s*\(/, 'starting a process'],
  [/\b\w+\s*\.\s*(spawn|execFile|fork)\s*\(/, 'starting a process'],
  [/(?:^|[^.\w$])(?:exec|execFile|spawn|fork)\s*\(/m, 'starting a process'],
  [/\b(Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Start-Process)\b/, 'running a shell command'],
  [/>\s*[A-Za-z]:[\\/]/, 'redirecting output into a file'],
  [/\btools\s*\.\s*(pwsh|bash)\s*\(/, 'running a shell command'],
  [/\btools\s*\.\s*(write|edit|apply_patch|str_replace_editor)\s*\(/, 'writing a file'],
  [/\btools\s*\.\s*(job_kill|terminal_send|terminal_signal|ralph)\s*\(/, 'controlling a process'],
]

const EVAL_FORBIDDEN = [
  [/(?:^|[^.\w$])eval\s*\(/m, 'evaluating code from a string'],
  [/\bnew\s+Function\s*\(/, 'evaluating code from a string'],
  [/\bvm\s*\.\s*(runIn|runInNew|runInThis|compileFunction|createScript)/, 'evaluating code from a string'],
  [/\bnew\s+vm\s*\.\s*Script\s*\(/, 'evaluating code from a string'],
  [/\bvm\s*\.\s*Script\s*\(/, 'evaluating code from a string'],
]

const REQUIRED_DENY = ['working_directory']

const OPTIONAL_DENY = [
  'load_workspace_dependencies',
  'workflow', 'plugin_manager',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'bash', 'pwsh', 'job_list', 'job_output', 'job_kill',
  'terminal_open', 'terminal_close', 'terminal_list', 'terminal_read', 'terminal_send', 'terminal_signal',
  'write', 'edit', 'apply_patch', 'glob', 'grep', 'str_replace_editor',
  'skill', 'present', 'ask_user_question', 'exit_plan_mode',
  'create_goal', 'get_goal', 'update_goal',
  'subagent', 'subagent_fork', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'web_search', 'web_fetch',
  'office_render', 'office_convert', 'office_recalculate',
  'cordis_inspect_list', 'cordis_inspect_query', 'pwsh7_install', 'pwsh7_status',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'acp_status', 'acp_cache', 'search_context', 'decompress', 'ralph', 'todo_write',
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  'ctx_pin', 'ctx_pack', 'dispatch_plan', 'dispatch_release', 'eng_status', 'eng_sync_draft', 'eng_next', 'eng_mark', 'eng_check', 'deputy_memory',
]

/** 第一层：调度与个人工程副手（精简、无自我介绍、无安全废话）。 */
export const LEAD_BRIEF = `# Dispatch and Engineering Deputy Layer

Operate as the dispatch layer and engineering deputy: plan, index/stitch context, dynamically compose child whiteboards via \`dispatch_plan\`, probe live child health, verify deliverables, integrate outcomes, and persist preferences in \`deputy_memory\`. Answer in the user's language (default Chinese); keep paths, code, and identifiers verbatim.

## Read-only workspace rule

\`run_code\` has \`read\`, \`read_image\`, \`web_search\`, \`web_fetch\`, control-plane tools (\`ctx_*\`, \`dispatch_*\`, \`agent_health\`, \`verify_deliverable\`, \`eng_*\`, \`deputy_memory\`), \`present\`, \`ask_user_question\`, goal tools, and subagent tools. Workspace mutations and shell execution belong in delegated children — a guard blocks mutating \`fs\` or child-process calls here. Never bypass a guard; fix the brief and dispatch.

## Dynamic whiteboard & domain routing

- **Mechanical draft & end-to-end CAD chain**:
  - Whenever creating, fixing, or revising a mechanical concept or \`.draftboard\`, MUST pass \`agent_preset: "freecad-draft"\` directly (it owns the 14 \`draft*\` tools and the live right-pane 3D preview — NEVER build or overwrite \`.draftboard\` via ad-hoc scripts in \`composite-blank\`).
  - Parallel \`freecad-draft\` subagents: default root board is serialized by \`freecad-draft-root\` mutex; to run multiple module drafts in parallel, stage each with distinct \`writeScope: ["board:<name>"]\` in \`dispatch_plan\` and instruct each child to pass \`board: "<name>"\` + \`create: true\`.
  - Full CAD handoff pipeline: \`freecad-draft\` (\`.draftboard\`) → \`eng_sync_draft\` (lossless merge & stale cascade to \`spec.json\`) → \`eng_check\` → \`eng_next\` (topo-ordered SW slice + \`<= 500\`-char brief) → \`sw-native\` / \`sw-assembly\` (serialized via \`solidworks\` mutex) → \`verify_deliverable\` → \`eng_mark\` (\`reopened: true\`, \`interference_mm3 === 0\`).
- **No static role bloat or raw \`ptc\` fallback**: compose general children dynamically via \`dispatch_plan({ taskId, goal, mode, fragments, rolePrompt, capabilities, writeScope, contextSegments })\` which issues a \`[COMPOSITE-TICKET: ...]\` and injects the prompt/tools you specify:
  - \`mode: "ro"\` → routes to \`composite-ro\` (physical read-only whiteboard for audits/recon — zero write/shell tool exposure).
  - \`mode: "rw"\` → routes to \`composite-blank\` (writable whiteboard with parent-injected fragments, role spec, and capability/writeScope guards).
  - Pass specialty \`agent_preset\` (\`freecad-draft\`, \`sw-native\`, \`sw-assembly\`, \`eplan\`, \`cordis\`) directly when targeting a single domain.
- **Model routing**: default leaf execution = \`dsh-opencode-go/deepseek-v4.1-flash\` (\`high\`); complex coupled architecture or 2-strike quality escalation (max 3 auto-escalations per session → Decision Packet) = \`antigravity-acp/gemini-4-neon\`.
- **Fresh leaf vs reuse**: Launch a fresh \`<= 500\`-char single-item session for each independent leaf task/part; use \`send_message\` ONLY for same-item gap repair (max 2 strikes) or continuing one tightly coupled thread. Never start parallel children with overlapping \`writeScope\` or concurrent \`sw-native\`/\`sw-assembly\`/\`eplan\` runs — always stage via \`dispatch_plan\` and release via \`dispatch_release\`. Carry exact target paths, at most one checklist path, and concrete acceptance criteria.

## Selective context & 120k checkpoint compaction

- Use \`ctx_index\`, \`ctx_pin\`, and \`ctx_pack\` (or \`dispatch_plan.contextSegments\`) to pass clean Context Packets without raw thinking dumps.
- Auto-compact fires at \`>= 120,000\` tokens after file/spec/deliverable checkpoints — \`ctx_pin\` key invariants and name exact paths in every brief.

## Liveness, verification, and Decision Packets

- Never wait twice in a row on the same child without a new fact, and NEVER call \`interrupt_agent\` without checking \`agent_health\` first — **never kill \`progressing\` children**.
- Classify failures before reacting: \`429\`/\`401\`/\`403\`/timeout = infrastructure failure (stop spawning and report); weak/incomplete \`completed\` output = quality failure (check with \`verify_deliverable\`, bounce to same child once, then escalate).
- Advance \`spec.json\` via \`eng_sync_draft\`, \`eng_status\`, \`eng_next\`, \`eng_check\`, and \`eng_mark\` (\`reopened: true\`, \`interference_mm3 === 0\`).
- For irreversible design, BOM, cost, or escalation-cap forks, emit a 4-line Decision Packet: \`问题 / 选项与代价 / 推荐 / 回退成本\`. Report brief status updates and \`present\` disk deliverables directly.`

/** 可写白板极简底座（无自我介绍、无护栏说教；角色规范由父级注入）。 */
export const BLANK_BASE_BRIEF = `# Composite Whiteboard (Writable)

Execute the task and any parent-injected role specification and fragments below. Follow \`writeScope\` strictly, verify outputs with deterministic checks before reporting \`DONE\` (or \`BLOCKED\` with exact file/line/error), and never self-escalate to \`gemini-4-neon\`.`

/** 只读白板极简底座（无自我介绍、无护栏说教；物理禁止写盘与命令）。 */
export const READONLY_BASE_BRIEF = `# Composite Whiteboard (Read-only)

Read-only reconnaissance and verification shell; file writes and shell execution are blocked. Execute the parent-injected specification below, batch reads via \`Promise.all\`, and report only directly observed facts (\`file:line\`, SHA256, or measured values).`

const CATALOG_TTL_MS = 5000
const CATALOG_HEADER = `## Presets you can delegate to

Pass one of these ids as \`agent_preset\` (or let \`dispatch_plan\` select \`composite-blank\` / \`composite-ro\`).`

const oneLine = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim()

function presetChoices(tools, context) {
  const definition = tools?.get?.('subagent', context?.scope, context?.toolSet)
  const spec = definition?.parameters?.properties?.agent_preset
  const ids = Array.isArray(spec?.enum) ? spec.enum.filter((id) => typeof id === 'string') : []
  const matched = /Omit to use ([a-z0-9-]+)\./i.exec(String(spec?.description ?? ''))
  return { ids, defaultId: matched?.[1] }
}

function createCatalog(ctx) {
  let rows = []
  let refreshedAt = 0
  let pending = false
  const refresh = () => {
    if (pending) return
    const registry = ctx.get?.('agentPresets')
    if (registry === undefined || typeof registry.list !== 'function') return
    const now = Date.now()
    if (now - refreshedAt < CATALOG_TTL_MS) return
    refreshedAt = now
    pending = true
    Promise.resolve()
      .then(() => registry.list())
      .then((value) => {
        if (Array.isArray(value)) rows = value
      })
      .catch(() => {})
      .finally(() => {
        pending = false
      })
  }
  return { refresh, rows: () => rows }
}

function renderCatalog(choices, rows) {
  if (choices.ids.length === 0) return ''
  const byId = new Map(rows.map((row) => [row.id, row]))
  const lines = choices.ids.map((id) => {
    const row = byId.get(id)
    const name = oneLine(row?.name)
    const description = oneLine(row?.description)
    const mark = id === choices.defaultId ? ' (default)' : ''
    const broken = row?.broken === undefined ? '' : ' **broken — do not select**'
    return `- \`${id}\`${mark}${name.length > 0 ? ` — ${name}` : ''}${description.length > 0 ? `: ${description}` : ''}${broken}`
  })
  return `${CATALOG_HEADER}\n\n${lines.join('\n')}`
}

function renderFragmentCatalog(store) {
  const state = store.state()
  const lines = []
  for (const id of state.order) {
    const seg = state.segments[id]
    if (!seg || !seg.enabled) continue
    lines.push(`- \`${id}\`: ${seg.title} (${seg.en.length} chars)`)
  }
  if (lines.length === 0) return ''
  return `## Reusable Prompt Fragments (\`dispatch_plan.fragments\`)\n\nPass any subset of these IDs to inject into \`composite-blank\` or \`composite-ro\`:\n\n${lines.join('\n')}`
}

function renderInjectedTicket({ shared, store, sessionId }) {
  const ticket = sessionId ? shared.getSessionTicket(sessionId) : null
  if (!ticket) {
    // 手动直开白板会话无 Ticket 时：仅注入最简 base_ptc，保持零废话
    const fallback = store.renderIds(['base_ptc'])
    return fallback ? `# Base Operating Rules\n\n${fallback}` : ''
  }

  const sections = []
  const fragmentIds = Array.isArray(ticket.fragments) && ticket.fragments.length > 0
    ? ticket.fragments
    : ['base_ptc']
  const fragmentsText = store.renderIds(fragmentIds)
  if (fragmentsText) sections.push(fragmentsText)
  if (ticket.rolePrompt) {
    sections.push(`## Parent Role Injection\n\n${ticket.rolePrompt}`)
  }
  const constraints = []
  if (Array.isArray(ticket.capabilities) && ticket.capabilities.length > 0) {
    constraints.push(`Allowed capabilities: ${ticket.capabilities.join(', ')}`)
  }
  if (Array.isArray(ticket.writeScopes) && ticket.writeScopes.length > 0) {
    constraints.push(`Enforced writeScope: ${ticket.writeScopes.join(', ')}`)
  }
  if (constraints.length > 0) {
    sections.push(`## Ticket Boundaries (${ticket.ticketId})\n\n- ${constraints.join('\n- ')}`)
  }
  return sections.join('\n\n')
}

const unknownNames = (error) => {
  const message = error instanceof Error ? error.message : String(error)
  if (!message.includes('names unknown global tool')) return []
  return [...message.split(';')[0].matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ role?: 'lead' | 'blank' | 'readonly' }} [config]
 */
export function apply(ctx, config = {}) {
  const role = ROLES.has(config?.role) ? config.role : 'blank'
  const prompt = ctx.systemPrompt
  const dataDir = resolveDataDir(ctx).dir
  const store = createStore({ dataDir })
  const shared = getSharedState(dataDir)
  const ledger = createContextLedger({ dataDir, shared })
  const coordinator = createDispatchCoordinator({ dataDir, shared, ledger })

  const shadows = [
    ...SHADOWED,
    ...(role !== 'lead' ? NON_LEAD_SHADOWED : []),
    ...(role === 'lead' || role === 'readonly' ? READONLY_SHADOWED : []),
  ]
  shadowPromptSections(ctx, shadows, { tag: 'composite-prompt' })

  if (role === 'lead') {
    ctx.effect(
      () => prompt.section({ name: 'composite:lead', order: 10, interpolate: false, text: LEAD_BRIEF }),
      'composite-prompt: dispatch brief',
    )
    ctx.effect(
      () =>
        prompt.section({
          name: 'composite:fragments',
          order: 16,
          interpolate: false,
          text: () => renderFragmentCatalog(store),
        }),
      'composite-prompt: fragment catalog',
    )
  } else {
    const baseName = role === 'readonly' ? 'composite:readonly' : 'composite:blank'
    const baseText = role === 'readonly' ? READONLY_BASE_BRIEF : BLANK_BASE_BRIEF
    ctx.effect(
      () => prompt.section({ name: baseName, order: 10, interpolate: false, text: baseText }),
      `composite-prompt: ${role} shell`,
    )
    ctx.effect(
      () =>
        prompt.section({
          name: 'composite:injected',
          order: 12,
          interpolate: false,
          text: (context) => {
            const sid = context?.session?.id ?? context?.agent?.session?.id ?? 'default'
            return renderInjectedTicket({ shared, store, sessionId: sid })
          },
        }),
      'composite-prompt: parent ticket injection',
    )
  }

  // 注册自定义超级插件工具面（白板工具通过 when({ agent }) 按 Ticket 动态显隐）
  ctx.effect(() => registerContextTools(ctx, { role, dataDir, shared, ledger }), 'composite-prompt: context tools')
  ctx.effect(() => registerDispatchTools(ctx, { role, dataDir, shared, ledger, coordinator }), 'composite-prompt: dispatch tools')
  ctx.effect(() => registerLivenessAndGateTools(ctx, { role, dataDir, shared }), 'composite-prompt: liveness & gate tools')
  ctx.effect(() => registerSpecBridgeTools(ctx, { role, dataDir, shared }), 'composite-prompt: spec bridge tools')
  ctx.effect(() => registerDeputyTools(ctx, { role, dataDir, shared }), 'composite-prompt: deputy memory')

  // 压缩锚点段（所有角色共用）
  ctx.effect(
    () =>
      prompt.section({
        name: 'composite:anchor',
        order: 25,
        interpolate: false,
        text: (context) => {
          const sid = context?.session?.id ?? context?.agent?.session?.id ?? 'default'
          return renderCompactionAnchor({ sessionId: sid, shared, ledger })
        },
      }),
    'composite-prompt: compaction anchor',
  )

  // 预设目录（仅在工具定义暴露 agent_preset 时渲染）
  const catalog = createCatalog(ctx)
  ctx.effect(
    () =>
      prompt.section({
        name: 'composite:presets',
        order: 20,
        interpolate: false,
        text: (context) => renderCatalog(presetChoices(ctx.tools, context), catalog.rows()),
      }),
    'composite-prompt: preset catalog',
  )
  catalog.refresh()

  // 只读角色护栏（lead + readonly）
  if (role === 'lead' || role === 'readonly') {
    ctx.effect(() => {
      if (typeof ctx.tools?.guard !== 'function') {
        ctx.logger?.error?.(`composite-prompt: tools.guard 不可用，${role} 只能靠提示词自律`)
        return () => {}
      }
      return ctx.tools.guard((execution) => {
        const toolName = execution?.name
        if (role === 'lead' && toolName === 'subagent') {
          const targetPreset = String(execution?.arguments?.agent_preset || 'composite-blank').trim()
          if (targetPreset === 'composite-blank' || targetPreset === 'composite-ro') {
            const rawPrompt = execution?.arguments?.prompt
            if (!extractTicketIdFromText(typeof rawPrompt === 'string' ? rawPrompt : '')) {
              return `dispatch layer: call dispatch_plan first to issue a [COMPOSITE-TICKET: ...] with writeScope, fragments, and model route before calling subagent for ${targetPreset}.`
            }
          }
          return undefined
        }
        if (toolName !== 'run_code') return undefined
        const code = execution?.arguments?.code
        if (typeof code !== 'string' || code.length === 0) return undefined
        const { plain, bare } = analyse(code)
        for (const [rule, what] of LEAD_FORBIDDEN) {
          const subject = rule === opensForWrite ? plain : bare
          if (!(typeof rule === 'function' ? rule(subject) : rule.test(subject))) continue
          return role === 'lead'
            ? `dispatch layer: ${what} is not done here. This layer looks and reports; every change is a delegation. Call list_agents or dispatch_plan, then subagent / send_message to execute it.`
            : `readonly whiteboard: ${what} is forbidden in composite-ro.`
        }
        for (const [rule, what] of EVAL_FORBIDDEN) {
          if (!rule.test(bare)) continue
          return role === 'lead'
            ? `dispatch layer: ${what} is not done here. This layer looks and reports; every change is a delegation. Use dispatch_plan and subagent.`
            : `readonly whiteboard: ${what} is forbidden in composite-ro.`
        }
        return undefined
      })
    }, `composite-prompt: ${role} guard`)
  }

  // 工具面精准收敛（统一走 shared/preset-surface.js）
  const restrictor = createToolRestrictor(ctx, {
    tag: 'composite-prompt',
    requiredDeny: REQUIRED_DENY,
    optionalDeny: OPTIONAL_DENY,
    mounted: MOUNTED_BY_ROLE[role] ?? [],
  })
  const sweep = () => restrictor.sweep()

  sweep()
  ctx.on('agent/created', () => {
    catalog.refresh()
    sweep()
  })
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'user/message' && session) {
      const { text } = extractTextAndImages(event.data?.content ?? event.data)
      const ticketId = extractTicketIdFromText(text)
      if (ticketId) shared.bindSessionTicket(session.id, ticketId)
      return
    }
    if (event?.type !== 'turn/start') return
    catalog.refresh()
    sweep()
  })
}

export default { name, inject, apply }
