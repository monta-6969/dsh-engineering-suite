/**
 * 工程自动化多级派发入口（engineering dispatch）。
 *
 * 独立 Cordis 插件：不依赖 webServer / SW / FreeCAD。
 *   - agent/created：按会话角色在首请求前注入完整系统段、按能力标签限制继承工具、
 *     注册本作用域自有工具 dispatch（主控/组长）与 record_intent（仅主控）。
 *   - dispatch：解析标签、引用原文与逐单路由，用宿主 subagents.startActivation 创建
 *     agentPreset=配置的 worker 预设（默认 engineering-worker）的子会话，立即返回短回执；
 *     子代理结果由宿主按 delivery=parent 送回直接上级。
 *   - record_intent：仅主控；只写 config.userPath 指向的 user.md（测试用临时副本）。
 *
 * 所有可变状态都按 childId/orderId/batchId 键控（见 state.js），不使用全局“下一单”。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { readText, parseCapabilityLibrary, normalizeTags, resolveRequirements, buildSystemTextFromBodies, buildMainSystemText, materialCatalog, actualNameCandidates, snapshotCapability, restoreCapability } from './prompts.js'
import { listRefs, renderCatalog, resolveRefs, refsToBlocks } from './refs.js'
import { nextOrderId, nextBatchId, newChildId, registerOrder, getOrder, markOrderApplied, markOrderSettled, markOrderRevived, listOrders, trace, configurePersistence, loadState } from './state.js'
import { resolveJobRoute, parentRouteOf, describeModelOptions } from './models.js'
import { writeIntentFile, readIntentFile, readConfirmedIntentRaw } from './intent.js'
import { writable } from '../sw-runner/paths.js'
import { installTagFeed } from './loaded-tags.js'

export const name = 'engineering-dispatch'
export const inject = ['tools', 'systemPrompt', 'subagents', 'llm']

const DEFAULT_TAGS = ['与用户沟通', '派发子代理']
// OWN_TOOLS = 本插件自有、不来自继承层的工具（从继承白名单里排除）。
// WORKER_OWN_TOOLS = 子代理（组长/执行者）按解析出的标签声明工具可获得的 own 工具。
const OWN_TOOLS = new Set(['dispatch', 'record_intent'])
const WORKER_OWN_TOOLS = new Set(['dispatch'])
// 带 dispatch 的组长/主控只保留协作面；其标签里声明的执行工具不授予本人，
// 只作为可向下派发的能力存在于 dispatch 菜单中（见 analyzeTags 的 leader 分支）。
const LEADER_OWN_TOOLS = new Set([
  'ask_user_question', 'dispatch', 'record_intent', 'list_subagent_models', 'list_agents',
  'send_message', 'wait_agent', 'interrupt_agent',
])
const WEB_READINESS = new Map([['web_search', 'searchReady'], ['web_fetch', 'fetchReady']])
const SW_TOOLS = new Set(['sw_status', 'sw_run', 'sw_verify', 'sw_section'])
const cadTool = name => SW_TOOLS.has(name) || name === 'draft' || name.startsWith('draft_')
const CAD_WRITES = new Set(['write','edit','draft','draft_patch','draft_design','draft_order','draft_accept','draft_export'])
function cadWriteError(name, args, cwd) {
  try {
    if (name === 'write' || name === 'edit') {
      const file = writable(args?.file_path, cwd)
      if (!/\.(cs|json|md|txt|csv)$/i.test(file)) return '机构脚本、参数和说明请写入 .cs/.json/.md/.txt/.csv。'
    } else if (name === 'draft_export') {
      if (args.solidworks) return '草稿用于布局，原生建件和装配请用 sw_run。'
      // A baseline may be the source of a branch. Check only the destination.
      const base = args.name?.trim() || 'draft'
      if (/[\\/:]/.test(base)) return '文件名请填 name，目录填 dir。'
      const branch = args.format?.trim().toLowerCase() === 'draftboard' ||
        (args.format === undefined && /\.draftboard$/i.test(base) && /\.draftboard$/i.test(args.board?.trim()))
      const dir = args.dir?.trim()
      const out = writable(dir || 'drafts/exports', dir && !branch ? process.cwd() : cwd)
      const file = branch ? base.replace(/\.draftboard$/i,'') + '.draftboard' : base + '.' + (args.format || 'step')
      writable(file,out,out)
      if (args.format === 'obj') writable(base+'.mtl',out,out)
    } else if (/\.draftboard$/i.test(args?.board?.trim())) writable(args.board.trim(),cwd)
  } catch (error) { return error.message }
}
const SECTION_NAME = 'engineering:dispatch'
const nameField = { type: 'string', description: '简短英文职责名，如 feed-guide、shaft-fit。省略时按能力命名。' }
const labelField = { type: 'string', description: '界面显示的简短中文分工，如“进料导套”。' }
const roleNames = new Map(Object.entries({
  '派发子代理':'coordination', 'SW 原生工程':'cad', '工程图':'drawing',
  '选型':'sourcing', '草稿布局':'draft', '机械结构设计':'mechanism', '快速复核':'review',
  '查阅项目':'project', '编码':'code', '搜索':'research', '读图':'drawing', '文档编辑':'docs',
}))
function jobIdentity(job, tags, parentId) {
  const role = [...roleNames.keys()].find(key => tags.includes(key))
  const suggestion = String(job.name ?? '').trim().toLowerCase()
  const base = /^[a-z][a-z0-9-]{0,31}$/.test(suggestion) && !/^(lead|agent-?\d+)$/.test(suggestion)
    ? suggestion : roleNames.get(role) ?? 'task'
  const used = new Set(listOrders().filter(o => o.parentId === parentId)
    .flatMap(o => [o.requestedName, o.name?.split('/').at(-1)]))
  let name = base
  for (let i=1; used.has(name); i++) {
    let suffix = ''
    for (let n=i; n; n=Math.floor((n-1)/26)) suffix = String.fromCharCode(97+(n-1)%26) + suffix
    name = base.slice(0, 31-suffix.length) + '-' + suffix
  }
  const label = String(job.label ?? '').replace(/\s+/g,' ').trim().slice(0,40) || (role && !suggestion ? role : name)
  return {name, label}
}

// A coding fallback after a failed SW order used COM directly and raised
// a visible application. Keep engineering automation on the broker path.
export function directSwDesktopCall(command) {
  const body = String(command ?? '')
  return (/sldworks\.application|solidworks_pid_|sldworks\.isldworks/i.test(body)
      && /comobject|GetActiveObject|GetTypeFromProgID|CreateInstance|CreateObject|\.Dispatch(?:Ex)?\s*\(|GetRunningObjectTable|\.UserControl\s*=|\.Visible\s*=/i.test(body))
    || /(?:start-process|process\.start|subprocess\.(?:popen|run)|(?:^|[;\r\n])\s*&)\s*[^;\r\n]*\bSLDWORKS\.exe\b/im.test(body)
}
const USER_INTENT_LABEL = '【当前项目已确认条件（user.md 原文；仅用户明确确认的内容；I# 引用按空行分段）】'
const ASSEMBLY_SCHEMA = 2
const DEFAULT_MAIN_PRESETS = ['engineering']
const DEFAULT_WORKER_PRESETS = ['engineering-worker']
const DEFAULT_SUPPRESSED_HOST_INJECTIONS = ['skill-catalog']
const LEGACY_UNSPECIFIED_PRESET = '\u0000legacy-unspecified'

/**
 * 角色工具根：只投影本角色本次允许的工具。
 * 宿主 CUA 等提供者会把 cua_run_code 直接注册进 Agent 自己的作用域层（子作用域 include），
 * 这类“自身层”工具不受 tools.restrict 白名单约束；仅靠 restrict 会让主控/执行者多出桌面执行面。
 * 在 Agent 作用域安装自己的原生根，以同一份实时允许集过滤 getAll/get；随作用域 disposer 撤销，
 * 切回普通预设时根选择移除、恢复宿主全量工具。该根只读宿主注册视图，不另建注册表。
 * @param {Set<string>} allowedNames 本角色实时允许的工具名（主控/组长=协作面+自有；执行者=订单面+自有+按需）。
 */
function createRoleToolRoot(allowedNames) {
  const root = new NativeToolRegistry('engineering-dispatch-role-root')
  return {
    register: root.register.bind(root),
    include: root.include.bind(root),
    get: (name, scope) => (allowedNames.has(name) ? root.get(name, scope) : undefined),
    getAll: (scope) => root.getAll(scope).filter(tool => allowedNames.has(tool.name)),
  }
}

/** 行内工具角色守卫文案。 */
function roleBoundaryReason(name) {
  return `工程角色边界：当前工程主控/执行者未获准调用工具「${name}」。主控只沟通、派发、记录意图、只读文件；执行者只使用本订单装配的能力；越界工具请通过 dispatch 交给获准的执行者。`
}

function stringList(value, fallback) {
  const raw = Array.isArray(value) ? value : (typeof value === 'string' ? [value] : [])
  const out = raw.filter(v => typeof v === 'string' && v.trim() !== '').map(v => v.trim())
  return out.length > 0 ? [...new Set(out)] : [...fallback]
}

/** 递归拷贝纯 JSON 值（附件引用、prompt 块、工具计划）；不含二进制。 */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = cloneValue(v)
    return out
  }
  return value
}

function messageTextChars(message) {
  const content = message?.content
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') n += block.text.length
  }
  return n
}

/**
 * 识别一个 agent 的工程预设身份：
 *   - 优先宿主实际组合的预设（agentPresets.composedPreset(agent.ctx)）；真实根会话的
 *     header.agentPreset 可能是 null，但 profile default=engineering 使其组合预设为 engineering。
 *   - 无组合服务时退回 header.agentPreset；两者都缺失且无 registry（旧 fake 宿主）时，
 *     仅对无 parentSession 的根按 legacy 主控兼容，不用于任何普通预设识别。
 */
function presetIdentityOf(agent) {
  const header = agent?.session?.header ?? {}
  const headerPreset = typeof header.agentPreset === 'string' && header.agentPreset.trim() !== ''
    ? header.agentPreset.trim()
    : null
  let composedPreset = null
  let headlessPreset = null
  let registryPresent = false
  let error = null
  try {
    const ctx = agent?.ctx
    if (ctx && typeof ctx.get === 'function') {
      const registry = ctx.get('agentPresets')
      if (registry && typeof registry.composedPreset === 'function') {
        registryPresent = true
        const value = registry.composedPreset(ctx)
        if (typeof value === 'string' && value.trim() !== '') composedPreset = value.trim()
        // dsh-headless creates an uncomposed root. Respect an explicit session preset
        // or the profile's selected default only in that runner, never on desktop.
        if (!composedPreset && !headerPreset && !header.parentSession && ctx.get('headlessStartup')) {
          const selected = registry.presetForSession?.(agent.session) ?? registry.defaultId
          if (typeof selected === 'string' && selected.trim()) headlessPreset = selected.trim()
        }
      }
    }
  } catch (caught) {
    error = errorText(caught)
  }
  let preset = composedPreset ?? headerPreset ?? headlessPreset
  let legacyUnspecified = false
  if (preset === null && !registryPresent && !header.parentSession && !error) {
    preset = LEGACY_UNSPECIFIED_PRESET
    legacyUnspecified = true
  }
  const source = headlessPreset !== null ? 'headless' : composedPreset !== null
    ? 'composed'
    : (headerPreset !== null ? 'header' : (legacyUnspecified ? 'legacy-unspecified' : (error ? 'error' : 'unknown')))
  return { preset, headerPreset, composedPreset, registryPresent, legacyUnspecified, source, error }
}

function mcpBindingsFromAnalysis(analysis) {
  const out = []
  const seen = new Set()
  for (const perTag of analysis.perTag ?? []) {
    for (const resolved of perTag.resolved ?? []) {
      const requirement = resolved.requirement ?? resolved.actual
      const actuals = resolved.kind === 'resource' ? [...(resolved.all ?? [resolved.actual])] : [resolved.actual]
      const candidates = actualNameCandidates(requirement)
      const mcpLike = candidates.some(c => c.startsWith('mcp__')) || actuals.some(a => typeof a === 'string' && a.startsWith('mcp__'))
      if (!mcpLike) continue
      const key = `${perTag.tag}|${requirement}|${actuals.join(',')}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        tag: perTag.tag, requirement, kind: resolved.kind ?? 'tool', actual: resolved.actual ?? null,
        actuals: [...actuals], candidates: [...candidates],
      })
    }
  }
  return out
}

function resolvePaths(config = {}) {
  const base = resolve(config.projectDir || config.cwd || process.cwd())
  const promptsDir = resolve(config.promptsDir || join(base, 'prompts'))
  return {
    projectDir: base,
    promptsDir,
    agentPath: config.agentPath ? resolve(config.agentPath) : join(promptsDir, 'agent.md'),
    publicPath: config.publicPath ? resolve(config.publicPath) : join(promptsDir, '公共提示词.md'),
    userPath: config.userPath ? resolve(config.userPath) : join(promptsDir, 'user.md'),
    allowedRoots: [base, ...(config.allowedRoots ?? []).map(p => resolve(p))],
    maxDepth: config.maxDepth,
  }
}

function makeTracer(config) {
  const file = config.traceFile ? resolve(config.traceFile) : null
  return (event) => {
    const rec = { at: new Date().toISOString(), ...event }
    try {
      if (file) {
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, JSON.stringify(rec) + '\n', 'utf8')
      }
    } catch { /* trace failure must not change tool behaviour */ }
    return rec
  }
}

function readToolList(getter) {
  try { return { definitions: getter() ?? [], error: null } } catch (error) { return { definitions: [], error: errorText(error) } }
}

/**
 * 读取该 agent 作用域可见工具与全量注册。宿主按定义身份解析同名工具，若同名但来源/配置不同，
 * `getAll()` 会抛 ToolCompositionError 并给出工具名与各定义说明；这里保留原始冲突文本，不再吞掉。
 */
function probeToolState(agent) {
  const local = readToolList(() => agent.ctx.tools.getAll(agent))
  const global = readToolList(() => agent.ctx.tools.getAll())
  const namesOf = (defs) => new Set(defs.map(def => def?.name).filter(name => typeof name === 'string'))
  const inherited = namesOf(local.definitions)
  const names = new Set([...inherited, ...namesOf(global.definitions)])
  const conflicts = []
  for (const error of [local.error, global.error]) if (error && !conflicts.includes(error)) conflicts.push(error)
  return { names, inherited, conflicts }
}

function conflictText(conflicts) {
  return `工具声明冲突（同名工具来自不同来源或配置）：${conflicts.join('；')}。请只保留一个定义或改用不重名工具后再派单。`
}

function resolveRequirementsForJob(requirements, universe) {
  return resolveRequirements(requirements, { actualTools: universe })
}

function availableTagNames(capability, universe, except = []) {
  return capability.candidates
    .filter(c => !except.includes(c.label))
    .filter(c => resolveRequirementsForJob(c.tools, universe).ok)
    .map(c => c.label)
}

function previewOf(text, n = 160) {
  return String(text ?? '').replace(/\s+/g, ' ').slice(0, n)
}

function outputTextOf(result) {
  const out = result?.output
  if (typeof out === 'string') return out
  if (!Array.isArray(out)) return ''
  return out.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
}

/** 项目目录内可作为 F: 引用的短目录（不读内容，仅相对路径与字节数）。 */
/** 分析一组标签：逐个解析能力正文与工具需求；不可用标签给出缺项。
 *  带 dispatch 的代理按“领导者”装配：只保留协作工具与不含执行工具的能力正文；
 *  标签里的执行工具/执行能力正文不授予本人（它们仍可被 dispatch 派给下级执行者）。
 *  没有 dispatch 的执行者按标签完整授予。own 工具由“解析出的实际声明工具”决定。 */
function analyzeTags(tags, capability, universe) {
  const result = {
    ok: true, errors: [], bodies: [], inheritedTools: [], ownTools: [], withheld: [], leader: false, perTag: [],
  }
  const prepared = []
  for (const tag of tags) {
    const entry = capability.candidateMap.get(tag)
    if (!entry) {
      result.errors.push(`未知能力标签「${tag}」`)
      result.perTag.push({ tag, ok: false, missing: ['未知标签'], requirements: [], resolved: [] })
      continue
    }
    const res = resolveRequirementsForJob(entry.tools, universe)
    const resolvedPlan = res.resolved.map(r => ({
      requirement: r.requirement, kind: r.kind, actual: r.actual,
      ...(Array.isArray(r.all) ? { all: [...r.all] } : {}),
    }))
    if (!res.ok) {
      const missing = res.missing.map(m => `${m.requirement}（${m.reason}）`)
      result.errors.push(`能力标签「${tag}」当前不可用：缺少 ${missing.join('、')}`)
      result.perTag.push({
        tag, ok: false, missing: res.missing.map(m => m.requirement),
        requirements: Array.isArray(entry.tools) ? [...entry.tools] : [], resolved: resolvedPlan,
      })
      continue
    }
    const actuals = [...new Set(res.resolved.flatMap(r => r.kind === 'resource' ? (r.all ?? [r.actual]) : [r.actual]))]
    prepared.push({ tag, entry, resolvedPlan, actuals })
  }
  result.leader = prepared.some(p => p.actuals.includes('dispatch'))
  const cadTags = prepared.filter(p => p.actuals.some(cadTool)).map(p => p.tag)
  const scripts = prepared.filter(p => p.tag === '编码' || p.actuals.includes('pwsh')).map(p => p.tag)
  if (cadTags.length && scripts.length) {
    result.errors.push(`CAD 专用标签（${cadTags.join('、')}）与编码或 pwsh（${scripts.join('、')}）互斥。插件故障请保留原始报错，另派编码单。`)
  }
  const seenTools = new Set()
  for (const p of prepared) {
    let allowedActuals = p.actuals
    let withheldTools = []
    if (result.leader) {
      allowedActuals = p.actuals.filter(a => LEADER_OWN_TOOLS.has(a) || OWN_TOOLS.has(a))
      withheldTools = p.actuals.filter(a => !allowedActuals.includes(a))
    }
    // 执行型能力正文不进入领导者系统段，避免“只有派发权却被提示亲自编码/SW”而越权尝试。
    // 纯领域/无工具的能力（如机械结构设计、快速复核）仍保留正文，作为组长的专业判断背景。
    if (withheldTools.length === 0) {
      result.bodies.push(p.entry.body)
    } else {
      result.withheld.push({ tag: p.tag, tools: [...withheldTools], retainedTools: [...allowedActuals] })
    }
    result.perTag.push({
      tag: p.tag, ok: true, tools: allowedActuals,
      requirements: Array.isArray(p.entry.tools) ? [...p.entry.tools] : [], resolved: p.resolvedPlan,
      ...(withheldTools.length > 0 ? { withheldTools: [...withheldTools] } : {}),
    })
    for (const actual of allowedActuals) {
      if (WORKER_OWN_TOOLS.has(actual)) {
        if (!result.ownTools.includes(actual)) result.ownTools.push(actual)
        continue
      }
      if (OWN_TOOLS.has(actual)) continue
      if (!seenTools.has(actual)) {
        seenTools.add(actual)
        result.inheritedTools.push(actual)
      }
    }
  }
  result.ok = result.errors.length === 0
  return result
}

/** 单个能力标签的通用目录行：可用→标签（工具：实际解析到的工具名）；不可用→缺项+声明工具。
 *  只出现标签名与工具名，不出现能力正文、首句提示或场景词。 */
function describeTagLine(entry, universe) {
  const res = resolveRequirementsForJob(entry.tools, universe)
  if (res.ok) {
    const actuals = [...new Set(res.resolved.flatMap(r => r.kind === 'resource' ? (r.all ?? [r.actual]) : [r.actual]))]
    return `${entry.label}（工具：${actuals.join('、') || '无'}）`
  }
  const declared = (entry.tools ?? []).join('、') || '无'
  return `${entry.label}（不可用：缺 ${res.missing.map(m => m.requirement).join('、')}；声明工具：${declared}）`
}

/** 组装 dispatch 工具描述：可用/不可用标签与工具名、材料短目录、项目文件短目录、输入格式。
 *  能力目录只给标签、缺项/声明工具与解析到的实际工具名；不摘录任何能力正文，正文只在被选中时进入对应子代理系统段。 */
function describeDispatch({ capability, universe, inherited, routeWeb }) {
  const menu = new Set(universe)
  // DSH only publishes route-dependent web tools after an agent exists.
  if (routeWeb) for (const name of WEB_READINESS.keys()) menu.add(name)
  const tagLines = capability.candidates.map(entry => describeTagLine(entry, menu))
  const leaders = capability.candidates.filter(e => e.tools?.includes('dispatch')).map(e => e.label)
  const materials = (capability.materials ?? []).map(m => m.id + '=' + m.label)
  return [
    '单项传 tags、task、refs，平行任务用 jobs 一次发出。用 name 和 label 标出分工。每单可选 provider + model 和 effort。结果自动回到本会话。',
    leaders.length ? '组长标签 ' + leaders.join('、') + '。组长负责细分、并行派发、收齐回报。执行者按所选标签获得工具。' : '',
    tagLines.join('\n'),
    inherited
      ? '可转交上级原文 ' + (inherited.join('、') || '（空）') + '。自己的下级回报用 Rloc1、Rloclast。'
      : 'refs 原文引用用 U1、Ulast（用户），I1（已确认意图），R1、Rlast（回报），F:相对路径#L1-L5（文件，可省略行号）。' +
        (materials.length ? '交付参考 ' + materials.join('、') : ''),
  ].filter(Boolean).join('\n')
}

/** 把模型传入的单项/批量统一成 jobs 数组。 */
function normalizeJobs(args) {
  const list = []
  if (Array.isArray(args?.jobs) && args.jobs.length > 0) {
    for (const j of args.jobs) list.push({ ...(j && typeof j === 'object' ? j : {}) })
    return list
  }
  if (args && typeof args === 'object' && ('tags' in args || 'task' in args || 'provider' in args || 'model' in args || 'effort' in args)) {
    list.push({
      tags: args.tags, task: args.task, refs: args.refs, name:args.name, label:args.label,
      provider: args.provider, model: args.model, effort: args.effort,
    })
  }
  return list
}

function errorText(error) {
  const e = error instanceof Error ? error : new Error(String(error))
  return `${e.message}${e.code ? ` [${e.code}]` : ''}`
}

export function apply(ctx, config = {}) {
  const traceEvent = makeTracer(config)
  const paths = resolvePaths(config)
  const mainAgents = new Set()
  // 本插件在 agent.ctx 上安装的全部可撤销措施（系统段、restrict、自有工具、runtime-context 抑制）。
  // 预设切回普通/其他角色时必须逐项释放，不能把工程提示词、白名单和 dispatch 残留给普通会话。
  const agentStates = new Map()
  // Agent scopes live longer than a Cordis plugin generation. Release the previous
  // generation before registering tools, even if host disposal is deferred.
  const ownerKey = Symbol.for('dsh-engineering-suite.dispatch.owners')
  const owners = globalThis[ownerKey] ??= new WeakMap()
  let stopped = false
  // worker 预设工具面缓存：插件加载后在后台预热。GUI 首轮前切预设的 agent-preset/selected
  // 事件没有可等待的异步窗口，注入路径必须同步完成，不能等 acquireScope 回来再装段/收紧工具。
  let workerUniverseCache = null
  let workerUniverseRefresh = null
  let workerWarmupTimer
  // 预设作用域内、restriction 之前的工具全集（按 agent 对象身份记）。
  // dispatch 在 restriction 之后执行；不能把受限后仅剩的可见工具当成可派能力全集，
  // 否则主控/组长会把本预设已挂载、但故意不给自己用的执行工具判成“缺少工具”。
  const scopeUniverse = new WeakMap()
  // 每个主控/组长 agent 注册 dispatch 时读到的能力库解析结果。execute 复用同一份，
  // 避免“工具描述是注册时冻结的、执行时却读最新能力库”的错位；新会话才看到新库。
  const capabilitySnapshots = new WeakMap()
  // 仅这些宿主组合预设的根/子会话归工程插件管理；其余（standard/ptc/coding 等）完全原样跳过。
  const mainPresets = new Set(stringList(config.mainPresets ?? config.mainPreset, DEFAULT_MAIN_PRESETS))
  const workerPresets = new Set(stringList(config.workerPresets ?? config.workerPreset, DEFAULT_WORKER_PRESETS))
  // 本插件派生子代理时使用的 worker 预设：配置列表的第一项（默认 engineering-worker）。
  const selectedWorkerPreset = [...workerPresets][0]
  const suppressedHostInjections = new Set(stringList(config.suppressedHostInjections, DEFAULT_SUPPRESSED_HOST_INJECTIONS))
  // 订单快照隔离落盘：优先 config.stateFile；否则 traceFile 同目录 dispatch-state.json；都没有则不写盘。
  const stateFile = config.stateFile
    ? resolve(config.stateFile)
    : (config.traceFile ? join(dirname(resolve(config.traceFile)), 'dispatch-state.json') : null)
  configurePersistence({ stateFile, onEvent: traceEvent })
  const loadedState = loadState()
  const tagFeed = installTagFeed(ctx, id => getOrder(id) ??
    listOrders().find(order => order.actualSessionId === id), traceEvent)
  traceEvent({
    kind: 'state-loaded',
    batchScheduling: 'parallel',
    stateFile,
    loaded: loadedState.loaded,
    ...(loadedState.reason ? { reason: loadedState.reason } : {}),
    ...(loadedState.readOnly ? { readOnly: true, protection: loadedState.protection ?? null } : {}),
    ...(loadedState.loaded ? { orders: loadedState.orders, counters: loadedState.counters } : {}),
  })

  function loadLibrary() {
    const publicRaw = readText(paths.publicPath)
    return { capability: parseCapabilityLibrary(publicRaw.text), publicRaw }
  }

  /**
   * 目标 worker 预设的真实工具面（不启动任何 agent）：
   *   宿主 agentPresets.acquireScope(presetId) 借到一个预设作用域租约，再以它的 scope key
   *   调 tools.getAll(scopeKey)——得到的是该预设结合全局/预设行后、尚未被本插件按 agent
   *   restrict 的工具全集。因此标签可用性按“目标 worker 实际能拿到的工具”判定，而不是
   *   父 agent（restriction 前）的作用域。
   * 宿主无此 API（旧版/测试假宿主）或调用失败时退回父作用域全集，并在 trace 中明确标记
   *   parent-scope-fallback；子代理物化时仍会按真实可见工具求交并记录 tool-plan-drift。
   */
  async function resolveWorkerUniverse(parent, { role = null, stage = 'runtime' } = {}) {
    const fallback = (reason) => {
      let names
      try { names = scopeUniverse.get(parent) ?? probeToolState(parent).names } catch { names = new Set() }
      return { tools: new Set(names), source: 'parent-scope-fallback', preset: selectedWorkerPreset, reason }
    }
    let resolved
    let lease = null
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
      if (!registry || typeof registry.acquireScope !== 'function') {
        resolved = fallback('宿主未提供 agentPresets.acquireScope（无法在不启动 agent 的前提下读取目标 worker 预设工具面）')
      } else {
        const toolsService = ctx.tools ?? parent?.ctx?.tools
        if (!toolsService || typeof toolsService.getAll !== 'function') {
          resolved = fallback('宿主 tools.getAll(scopeKey) 不可用，无法读取目标 worker 预设工具面')
        } else {
          lease = await registry.acquireScope(selectedWorkerPreset)
          if (!lease || lease.key === undefined || lease.key === null) throw new Error('agentPresets.acquireScope 未返回 scope key')
          const defs = toolsService.getAll(lease.key)
          const names = new Set((defs ?? []).map(def => def?.name).filter(name => typeof name === 'string'))
          resolved = { tools: names, source: 'preset-scope', preset: selectedWorkerPreset, reason: null }
        }
      }
    } catch (error) {
      resolved = fallback(`读取目标 worker 预设作用域工具面失败：${errorText(error)}；已退回父作用域全集`)
    } finally {
      if (lease) {
        try {
          if (typeof lease[Symbol.asyncDispose] === 'function') await lease[Symbol.asyncDispose]()
          else if (typeof lease.dispose === 'function') await lease.dispose()
        } catch { /* 释放租约失败不影响判定结果 */ }
      }
    }
    try {
      traceEvent({
        kind: 'worker-tool-universe',
        agentId: parent?.id ?? null,
        role,
        stage,
        preset: resolved.preset,
        source: resolved.source,
        toolCount: resolved.tools.size,
        tools: [...resolved.tools].sort(),
        ...(resolved.reason ? { reason: resolved.reason } : {}),
      })
    } catch { /* trace failure must not change dispatch */ }
    return resolved
  }

  /** 预热目标 worker 预设的真实工具面；成功后注入路径可零等待使用。 */
  function refreshWorkerUniverseCache(attempt = 0) {
    if (workerUniverseRefresh) return workerUniverseRefresh
    clearTimeout(workerWarmupTimer)
    workerUniverseRefresh = resolveWorkerUniverse(null, { role: 'prefetch', stage: 'cache-refresh' })
      .then((target) => {
        if (stopped) return null
        if (target.source === 'preset-scope') {
          workerUniverseCache = { tools: new Set(target.tools), preset: target.preset, source: target.source }
          // DSH keeps the registered definition by reference. Repair only a provisional
          // main menu. Live workers keep their exact per-order snapshot.
          for (const [agent, state] of agentStates) {
            if (!state.provisionalDispatch) continue
            const universe = new Set([...target.tools, ...OWN_TOOLS])
            state.provisionalDispatch.description = buildDispatchParts(capabilitySnapshots.get(agent), universe).description
            delete state.provisionalDispatch
            traceEvent({ kind: 'dispatch-menu-ready', agentId: agent.id, preset: target.preset, toolCount: target.tools.size })
          }
        } else if (attempt < 3 && /agent-preset\/not-found|Unknown agent preset/i.test(target.reason)) {
          workerWarmupTimer = setTimeout(() => refreshWorkerUniverseCache(attempt + 1), [100, 300, 1000][attempt])
          workerWarmupTimer.unref?.()
        }
        return workerUniverseCache
      })
      .catch(() => null)
      .finally(() => { workerUniverseRefresh = null })
    return workerUniverseRefresh
  }

  function buildDispatchParts(capability, universe, inherited) {
    return {
      description: describeDispatch({ capability, universe, inherited, routeWeb: config.routeWeb }),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobs: {
            type: 'array',
            description: '批量派单；每项与单项字段相同。给出 jobs 时忽略顶层 tags/task/refs。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name:nameField, label:labelField,
                tags: { type: 'array', items: { type: 'string' }, description: '能力标签，按首次出现去重。' },
                task: { type: 'string', description: '任务全文（原样作为子代理第一块内容）。' },
                refs: { type: 'array', items: { type: 'string' }, description: '要随单转交的引用短 ID：U#/I#/R#/M#/F:...' },
                provider: { type: 'string', description: '模型路由 provider；与 model 成对给出。' },
                model: { type: 'string', description: '模型 id；与 provider 成对给出。' },
                effort: { type: 'string', description: '思考档位 id；可单独给出。' },
              },
            },
          },
          name:nameField, label:labelField,
          tags: { type: 'array', items: { type: 'string' }, description: '能力标签，按首次出现去重。' },
          task: { type: 'string', description: '任务全文（原样作为子代理第一块内容）。' },
          refs: { type: 'array', items: { type: 'string' }, description: '要随单转交的引用短 ID：U#/I#/R#/M#/F:...' },
          provider: { type: 'string', description: '模型路由 provider；与 model 成对给出。' },
          model: { type: 'string', description: '模型 id；与 provider 成对给出。' },
          effort: { type: 'string', description: '思考档位 id；可单独给出。' },
        },
      },
    }
  }

  function buildDispatchDefinition(agent, capability, universe, frozenParts = null) {
    const parts = frozenParts ?? buildDispatchParts(capability, universe)
    return {
      name: 'dispatch',
      description: parts.description,
      parameters: parts.parameters,
      output: {
        schema: {
          type: 'object',
          properties: {
            content: {
              type: 'array',
              items: {
                type: 'object',
                properties: { type: { type: 'string' }, text: { type: 'string' } },
                required: ['type', 'text'],
              },
            },
          },
          required: ['content'],
        },
        render: (_args, value) => value.content,
      },
      async execute(args, exec) {
        const parent = exec?.agent
        if (!parent) throw new Error('dispatch 需要调用方 agent 上下文')
        const signal = exec.signal ?? new AbortController().signal
        const parentOrder = getOrder(parent.id)
        const userText = readIntentFile(paths.userPath)
        const toolState = probeToolState(parent)
        if (toolState.conflicts.length > 0) {
          const message = conflictText(toolState.conflicts)
          traceEvent({ kind: 'tool-conflict', agentId: parent.id, stage: 'dispatch', error: message })
          throw new Error(message)
        }
        // 能力库快照：dispatch 描述在 agent 创建/订单注册时已冻结，执行也必须用同一份，
        // 避免“描述列出的标签/工具”和“执行时按最新能力库判定/取正文”错位。
        // 订单快照（跨进程恢复）优先；旧状态缺快照时才读最新库并在 trace 里标明降级。
        let capability = null
        let capabilitySource = 'live'
        const orderSnapshot = parentOrder?.assembly?.capability
        if (orderSnapshot !== undefined) {
          const restored = restoreCapability(orderSnapshot)
          if (restored) { capability = restored; capabilitySource = 'order-snapshot' }
          else traceEvent({ kind: 'capability-snapshot-invalid', agentId: parent.id, orderId: parentOrder?.orderId ?? null, source: 'order' })
        }
        if (!capability) {
          const agentCapability = capabilitySnapshots.get(parent)
          if (agentCapability) { capability = agentCapability; capabilitySource = 'agent-snapshot' }
        }
        if (!capability) {
          capability = loadLibrary().capability
          // 旧订单缺快照（升级前写入的状态）或快照损坏：明确记录降级为最新库，不静默。
          if (parentOrder) {
            traceEvent({
              kind: 'capability-snapshot-missing', agentId: parent.id, orderId: parentOrder.orderId ?? null,
              reason: orderSnapshot === undefined ? 'legacy-order-without-snapshot' : 'snapshot-invalid', fallback: 'live',
            })
          }
        }
        // 标签可用性按目标 worker 预设的真实工具面判定（宿主支持时）；不支持则退回父作用域并 trace。
        const target = await resolveWorkerUniverse(parent, { role: parentOrder ? 'worker' : 'main', stage: 'dispatch' })
        const baseUniverse = new Set([...target.tools, ...OWN_TOOLS])
        const parentCatalog = listRefs({ agent: parent, capability, userText, order: parentOrder })
        const catalogText = () => renderCatalog(parentCatalog)
        const jobs = normalizeJobs(args)
        if (jobs.length === 0) {
          throw new Error('dispatch 需要单项 {tags, task, refs?} 或批量 {jobs:[...]}')
        }
        const batchId = nextBatchId()
        traceEvent({ kind: 'batch', batchId, parentId: parent.session.id, parentAgentId: parent.id, jobs: jobs.length })

        // Allocate IDs in input order. Let slow provider discovery and startup
        // overlap across independent jobs. DSH owns the active-agent limit.
        const receipts = await Promise.all(jobs.map(async job => {
          const orderId = nextOrderId()
          const receipt = { orderId, status: 'error' }
          try {
            if (signal.aborted) throw new Error('已取消：派发信号已中断，本单未启动')
            if (job === null || typeof job !== 'object') throw new Error('作业项必须是对象')
            const norm = normalizeTags(job.tags)
            if (norm.invalid.length > 0) throw new Error(`tags 含无效项：${norm.invalid.map(v => JSON.stringify(v)).join('、')}`)
            const tags = norm.tags
            if (tags.length === 0) throw new Error('tags 不能为空；请从可用能力标签中选择')
            if (typeof job.task !== 'string' || job.task.trim() === '') throw new Error('task 不能为空')
            const task = job.task
            let refsInput = []
            if (job.refs !== undefined) {
              if (!Array.isArray(job.refs) || job.refs.some(r => typeof r !== 'string')) throw new Error('refs 必须是字符串数组')
              refsInput = job.refs
            }

            const routeJob = { ...job, effort: job.effort ?? job.reasoningEffort ?? job.reasoning_effort }
            const route = await resolveJobRoute({ ctx, parentAgent: parent, job: routeJob, id: orderId })
            if (!route.ok) throw new Error(route.error)

            const universe = new Set(baseUniverse)
            if (config.routeWeb) {
              const required = new Set(tags.flatMap(tag => capability.candidateMap.get(tag)?.tools ?? []))
              const web = ctx.get('web')
              await Promise.all([...WEB_READINESS].map(async ([tool, method]) => {
                if (!required.has(tool) || universe.has(tool)) return
                if (await web?.[method]?.(route.effective.provider)) universe.add(tool)
              }))
            }
            const analysis = analyzeTags(tags, capability, universe)
            if (!analysis.ok) {
              const avail = availableTagNames(capability, universe).join('、')
              throw new Error(`${analysis.errors.join('；')}。当前可用标签：${avail}`)
            }

            const refsResult = resolveRefs(refsInput, {
              agent: parent,
              order: parentOrder,
              capability,
              cwd: paths.projectDir,
              userText,
              allowedRoots: paths.allowedRoots,
            })
            if (!refsResult.ok) {
              throw new Error(`引用无效：${refsResult.errors.join('；')}。当前可用引用目录：\n${catalogText()}`)
            }

            const childId = newChildId()
            const bodyText = buildSystemTextFromBodies(analysis.bodies)
            const promptBlocks = [{ type: 'text', text: task }, ...refsToBlocks(refsResult.items)]
            // 自有工具来自“解析出的声明工具”（dispatch），不再按标签字面名判断。
            const ownTools = [...analysis.ownTools]
            const planTools = [...new Set([...ownTools, ...analysis.inheritedTools])]
            const parentRoute = parentRouteOf(parent)
            const requested = {
              provider: typeof job.provider === 'string' ? job.provider : null,
              model: typeof job.model === 'string' ? job.model : null,
              effort: typeof routeJob.effort === 'string' ? routeJob.effort : null,
            }
            const frozenRefs = refsResult.items.map(item => cloneValue(item))
            const frozenPromptBlocks = cloneValue(promptBlocks)
            const mcpBindings = mcpBindingsFromAnalysis(analysis)
            const ownToolDefinitions = ownTools.includes('dispatch') ? { dispatch: cloneValue(buildDispatchParts(capability, universe, frozenRefs.map(r => r.id))) } : {}
            // 完整装配快照：注册时一次冻结；首次物化与冷恢复（含重启后）都只读这里，
            // 不再按最新能力库、最新工具全集或当前 MCP 状态重算提示词/白名单/ownTools。
            const assembly = {
              schema: ASSEMBLY_SCHEMA,
              frozenAt: new Date().toISOString(),
              tags: [...tags],
              task: { text: task, chars: task.length },
              sections: {
                bodyText, systemText: bodyText, bodies: [...analysis.bodies], labels: [...tags],
              },
              leaderMode: analysis.leader === true,
              withheldTags: cloneValue(analysis.withheld ?? []),
              // 能力库解析快照：旧组长跨进程恢复后继续按注册时同一份标签/正文/材料执行 dispatch。
              capability: snapshotCapability(capability),
              capabilitySource,
              targetScope: {
                preset: selectedWorkerPreset, source: target.source, toolCount: target.tools.size,
                ...(target.reason ? { reason: target.reason } : {}),
              },
              promptBlocks: frozenPromptBlocks,
              refs: {
                requested: [...refsInput],
                items: frozenRefs,
                inherited: cloneValue(frozenRefs),
                materials: frozenRefs.filter(item => item.kind === 'material').map(item => cloneValue(item)),
              },
              materials: (capability.materials ?? []).map(m => ({
                id: m.id, label: m.label, body: m.body, charLength: m.body.length,
                ...(Array.isArray(m.attachments) ? { attachments: cloneValue(m.attachments) } : {}),
              })),
              toolPlan: {
                inheritedAllowed: [...analysis.inheritedTools],
                ownTools: [...ownTools],
                withheldTags: cloneValue(analysis.withheld ?? []),
                leaderMode: analysis.leader === true,
                planTools: [...planTools],
                perTag: cloneValue(analysis.perTag),
                declared: tags.map(tag => ({ tag, requirements: [...(capability.candidateMap.get(tag)?.tools ?? [])] })),
                mcp: cloneValue(mcpBindings),
                universeAtRegistration: [...universe].sort(),
                ownToolDefinitions,
              },
              route: {
                effective: cloneValue(route.effective),
                source: cloneValue(route.source),
                requested: cloneValue(requested),
                parent: cloneValue(parentRoute),
                agentOptions: route.agentOptions ? cloneValue(route.agentOptions) : null,
              },
              workerPreset: selectedWorkerPreset,
            }
            if (signal.aborted || stopped) throw new Error('派发已中断，本单未启动')
            const identity = jobIdentity(job, tags, parent.session.id)
            const order = registerOrder({
              requestedName:identity.name, label:identity.label,
              orderId,
              batchId,
              childId,
              parentId: parent.session.id,
              parentAgentId: parent.id,
              parentPreset: parent.session.header?.agentPreset ?? null,
              tags,
              task,
              taskChars: task.length,
              refs: refsInput,
              inheritedRefs: cloneValue(frozenRefs),
              promptBlocks: cloneValue(frozenPromptBlocks),
              bodyText,
              assembly,
              route: route.effective,
              routeSource: route.source,
              parentRoute,
              plannedTools: planTools,
              requested,
            })
            traceEvent({
              kind: 'order-registered', batchId, orderId, childId, parentId: parent.session.id, parentAgentId: parent.id,
              tags, taskChars: task.length, refs: refsInput, inheritedRefs: refsResult.items.map(i => ({ id: i.id, kind: i.kind, chars: i.text?.length ?? 0 })),
              bodyChars: bodyText.length, route: route.effective, routeSource: route.source, plannedTools: planTools,
              leaderMode: analysis.leader === true, withheldTags: (analysis.withheld ?? []).map(w => w.tag),
              assemblySchema: ASSEMBLY_SCHEMA, plannedOwnTools: ownTools, mcpBindings: mcpBindings.map(b => ({ tag: b.tag, requirement: b.requirement, actuals: b.actuals })),
              capabilitySource, universeSource: target.source, targetPreset: selectedWorkerPreset,
              imageRefs: frozenRefs.filter(item => item.images?.length || item.attachments?.length).map(item => ({ id: item.id, images: item.images?.length ?? 0, files: item.files?.length ?? 0 })),
            })

            receipt.childId = childId
            receipt.tags = tags
            receipt.route = route.effective
            receipt.routeSource = route.source
            receipt.tools = planTools

            try {
              const spec = {
                provider: 'spawn',
                parent,
                childId,
                // 配置的 worker 预设（默认 engineering-worker）；与 assembly.workerPreset 一致。
                agentPreset: order.assembly?.workerPreset ?? selectedWorkerPreset,
                agentOptions: route.agentOptions,
                prompt: promptBlocks,
                delivery: 'parent',
                signal,
                name: identity.name, label: identity.label,
                ...(paths.maxDepth === undefined ? {} : { maxDepth: paths.maxDepth }),
              }
              const started = await ctx.subagents.startActivation(spec)
              const registered = getOrder(childId)
              markOrderApplied(childId, {
                name: started.name ?? null,
                messageId: started.messageId ?? null,
                ...(Array.isArray(registered?.materializedAllowedInherited) ? {} : {
                  materializedAllowedInherited: analysis.inheritedTools.filter(tool => universe.has(tool)),
                  appliedOwnTools: [...ownTools],
                  assemblySchema: ASSEMBLY_SCHEMA,
                }),
              })
              traceEvent({
                kind: 'order-started', batchId, orderId, childId, name: started.name ?? null, messageId: started.messageId ?? null,
                plannedTools: planTools,
              })
              receipt.status = 'started'
              receipt.name = started.name ?? null
              receipt.label = identity.label
              receipt.messageId = started.messageId ?? null
              Promise.resolve(started.result).then((result) => {
                const output = outputTextOf(result)
                const stopReason = result?.stopReason ?? null
                markOrderSettled(childId, stopReason === 'completed' ? 'completed' : 'settled', {
                  stopReason,
                  outputChars: output.length,
                  outputPreview: previewOf(output, 200),
                  diagnostic: result?.diagnostic ? String(result.diagnostic).slice(0, 300) : null,
                })
                traceEvent({
                  kind: 'order-settled', batchId, orderId, childId, stopReason, outputChars: output.length,
                  outputPreview: previewOf(output, 160),
                  ...(result?.diagnostic ? { diagnostic: String(result.diagnostic).slice(0, 300) } : {}),
                })
              }, (error) => {
                const message = errorText(error)
                markOrderSettled(childId, 'failed', { error: message, stopReason: 'error' })
                traceEvent({ kind: 'order-result-failed', batchId, orderId, childId, error: message })
              })
            } catch (error) {
              const message = errorText(error)
              markOrderSettled(childId, 'failed', { error: message })
              traceEvent({ kind: 'order-start-failed', batchId, orderId, childId, error: message })
              receipt.status = 'error'
              receipt.error = message
            }
          } catch (error) {
            const message = errorText(error)
            receipt.status = 'error'
            receipt.error = message
            traceEvent({ kind: 'job-rejected', batchId, orderId, error: message })
          }
          return receipt
        }))

        const lines = [`受理批次 ${batchId}（共 ${jobs.length} 单）`]
        for (const r of receipts) {
          if (r.status === 'started') {
            const effort = r.route?.reasoningEffort ? ` effort=${r.route.reasoningEffort}` : ''
            lines.push(
              `- ${r.orderId} 已启动「${r.label ?? r.name}」｜childId=${r.childId}｜name=${r.name ?? '-'}｜messageId=${r.messageId ?? '-'}｜tags=${r.tags.join('、')}｜route=${r.route?.provider}/${r.route?.model}${effort}（来源 ${r.routeSource?.route ?? '?'}）｜tools=${r.tools?.join('、') || '（无）'}｜结果将由宿主送回本会话`,
            )
          } else {
            lines.push(`- ${r.orderId} 未启动（error）｜${r.error}`)
          }
        }
        lines.push('每单的起止与回报去向见 order 记录；未启动的单未创建子会话。')
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      },
    }
  }

  function buildRecordIntentDefinition() {
    return {
      name: 'record_intent',
      description: '写入用户明确决定长期采用的项目条件。新增用 append，更正用 replace，重写用 content。临时提问、样例数据和操作要求用 refs 随单传递。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          append: { type: 'string', description: '追加一段用户已确认的事实（与 replace 二选一，或同时给出多个 replace）。' },
          replace: {
            type: 'array',
            description: '就地改写：每项 {find, with}；find 必须在当前 user.md 中恰好出现一次。',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                find: { type: 'string', description: '当前 user.md 中要替换的唯一原文片段。' },
                with: { type: 'string', description: '替换后的确认陈述。' },
              },
            },
          },
          content: { type: 'string', description: '整篇 user.md（仅整篇重写时使用，不能与 append/replace 同时给）。' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            content: {
              type: 'array',
              items: {
                type: 'object',
                properties: { type: { type: 'string' }, text: { type: 'string' } },
                required: ['type', 'text'],
              },
            },
          },
          required: ['content'],
        },
        render: (_args, value) => value.content,
      },
      async execute(args, exec) {
        const agent = exec?.agent
        if (!agent) throw new Error('record_intent 需要主控 agent 上下文')
        if (!mainAgents.has(agent)) throw new Error('record_intent 仅主控会话可用（子代理不得改写 user.md）')
        const edit = {}
        if (typeof args?.content === 'string') edit.content = args.content
        if (typeof args?.append === 'string') edit.append = args.append
        if (Array.isArray(args?.replace)) {
          const bad = args.replace.findIndex(op => !op || typeof op.find !== 'string' || typeof op.with !== 'string')
          if (bad >= 0) throw new Error(`replace[${bad}] 必须包含字符串 find 与 with`)
          edit.replace = args.replace.map(op => ({ find: op.find, with: op.with }))
        }
        const result = writeIntentFile(paths.userPath, edit, { trace })
        traceEvent({ kind: 'record-intent', agentId: agent.id, ok: result.ok, ...(result.ok ? { action: result.action, bytes: result.bytes } : { error: result.error }) })
        if (!result.ok) throw new Error(result.error)
        // 把写入后的 user.md 全文（逐字）随工具结果返回，便于主控在同一会话即时看到当前已确认内容。
        const confirmedRaw = readConfirmedIntentRaw(paths.userPath)
        return {
          content: [{
            type: 'text',
            text: `已写入 user.md（${result.action}）：path=${result.path} bytes=${result.bytes} mtimeMs=${Math.round(result.mtimeMs)}\n\n当前已确认 user.md 全文（可据此引用 I# 段落）：\n${confirmedRaw}`,
          }],
        }
      },
    }
  }

  /** 按当前组合预设与订单表分类：main / worker / worker-orphan / null（普通会话）。 */
  function classifyAgent(agent) {
    const header = agent?.session?.header ?? {}
    const identity = presetIdentityOf(agent)
    const parentSession = header.parentSession ?? null
    const order = getOrder(agent.id)
    const workerPreset = identity.preset !== null && workerPresets.has(identity.preset)
    const mainPreset = identity.preset !== null
      && (mainPresets.has(identity.preset) || (identity.legacyUnspecified && !parentSession))
    let role = null
    if (order && workerPreset) role = 'worker'
    else if (!order && workerPreset) role = 'worker-orphan'
    else if (!parentSession && !order && mainPreset) role = 'main'
    const resolvedPreset = identity.preset === LEGACY_UNSPECIFIED_PRESET ? null : identity.preset
    return { header, identity, parentSession, order, role, resolvedPreset }
  }

  function modeOf(agent, cls) {
    return cls.role ? `${cls.role}:${cls.resolvedPreset ?? 'legacy'}` : null
  }

  /** 撤销本插件在该 agent 上安装的全部措施（切换普通预设、角色变化、agent 销毁时调用）。 */
  function disposeAgentState(agent, reason = 'unspecified') {
    const state = agentStates.get(agent)
    if (!state) return false
    agentStates.delete(agent)
    tagFeed.unmount(agent)
    if (owners.get(agent)?.owner === agentStates) owners.delete(agent)
    mainAgents.delete(agent)
    const errors = []
    const cleanup = [...state.cleanup].reverse()
    for (const item of cleanup) {
      if (typeof item?.dispose !== 'function') continue
      try { item.dispose() } catch (error) { errors.push({ kind: item.kind, error: errorText(error) }) }
    }
    traceEvent({
      kind: 'agent-uninjected', agentId: agent?.id ?? state.agentId ?? null, role: state.role, mode: state.mode, reason,
      disposed: cleanup.map(item => item.kind), ...(errors.length > 0 ? { errors } : { errors: [] }),
    })
    return true
  }

  async function onAgentCreated(agent, options = {}) {
    if (!agent || stopped || agentStates.has(agent)) return false
    const cls = classifyAgent(agent)
    const { header, identity, parentSession, order, role, resolvedPreset } = cls
    if (!role) return false // 普通编码预设根/子会话：完全不注入、不限制、不注册、不改工具、不动状态。
    owners.get(agent)?.release()
    const cleanup = []
    const pending = { role, mode: modeOf(agent, cls), cleanup }
    agentStates.set(agent, pending)
    owners.set(agent, { owner: agentStates, release: () => disposeAgentState(agent, 'hot-reload') })

    // 0) 工程会话采用宿主提供的精简上下文，保留其 required 项。
    //    按宿主 API 在调用方作用域生效；不支持/抛错只记 trace，绝不打断注入。
    const runtimeContextSuppression = { applicable: role === 'main' || (role === 'worker' && Boolean(order)), supported: null, called: false, ok: null }
    if (runtimeContextSuppression.applicable) {
      const systemPrompt = agent?.ctx?.systemPrompt
      if (typeof systemPrompt?.suppressRuntimeContext === 'function') {
        runtimeContextSuppression.supported = true
        runtimeContextSuppression.called = true
        try {
          const release = systemPrompt.suppressRuntimeContext()
          if (typeof release === 'function') {
            cleanup.push({ kind: 'runtime-context-suppress', dispose: release })
            runtimeContextSuppression.reversible = true
          } else {
            runtimeContextSuppression.reversible = false
          }
          runtimeContextSuppression.ok = true
        } catch (error) {
          runtimeContextSuppression.ok = false
          runtimeContextSuppression.error = errorText(error)
        }
      } else {
        runtimeContextSuppression.supported = false
      }
      traceEvent({ kind: 'runtime-context-suppress', agentId: agent.id, role, orderId: order?.orderId ?? null, ...runtimeContextSuppression })
    }

    let toolState = probeToolState(agent)
    // In 0.3.0-rc.4 a previous setRoot disposer leaves an unavailable selection.
    // Restore the native root once for agents still open from the older plugin.
    if (options.source === 'plugin-apply' && typeof agent.ctx.tools?.setHosts === 'function' &&
        toolState.conflicts.some(s => s.includes('TOOL_REGISTRY_UNAVAILABLE'))) {
      agent.ctx.tools.setRoot(new NativeToolRegistry('engineering-recovered-native'))
      toolState = probeToolState(agent)
      traceEvent({kind:'legacy-root-restored',agentId:agent.id,tools:toolState.inherited.size})
    }
    const before = toolState.inherited
    // restriction 前抓一次预设作用域完整工具面；之后 dispatch 以此校验可派标签，
    // 同时自身可见工具仍由下面的 restrict 白名单严格限制。
    scopeUniverse.set(agent, new Set(before))
    const universe = new Set([...toolState.names, ...OWN_TOOLS])
    if (toolState.conflicts.length > 0) {
      traceEvent({ kind: 'tool-conflict', role, agentId: agent.id, stage: 'agent-created', error: conflictText(toolState.conflicts) })
    }
    let sectionText = ''
    let allowList = []
    let registerDispatch = false
    let registerIntent = false
    let tags = null
    let userIntent = null
    let activeAssembly = null
    let snapshotInfo = null
    let observedCapability = null
    let intentGate = null
    let missingInherited = []
    let assembledLeaderMode = false
    let assembledWithheld = []
    let directTools = []

    if (role === 'main') {
      const agentRaw = readText(paths.agentPath)
      const { capability } = loadLibrary()
      observedCapability = capability
      capabilitySnapshots.set(agent, capability)
      const baseMain = buildMainSystemText(agentRaw.text, capability, DEFAULT_TAGS)
      // user.md 非空：逐字追加到主控系统段并清晰标注；空/缺文件时与旧行为逐字节一致，绝不写文件。
      const rawIntent = readConfirmedIntentRaw(paths.userPath)
      const injectUserIntent = rawIntent !== ''
      sectionText = injectUserIntent ? `${baseMain}\n\n${USER_INTENT_LABEL}\n${rawIntent}` : baseMain
      userIntent = { path: paths.userPath, chars: rawIntent.length, injected: injectUserIntent }
      const defs = analyzeTags(DEFAULT_TAGS, capability, universe)
      for (const tool of defs.inheritedTools) if (before.has(tool)) allowList.push(tool)
      directTools = ['read', 'read_image'].filter(name => before.has(name))
      allowList.push(...directTools)
      registerDispatch = true
      // record_intent 是“与用户沟通”能力的写入面：该标签在本主控实际工具面下有效才注册；
      // 能力缺失时只保留 dispatch，并在 trace 里明确原因（不假装有沟通工具）。
      const communication = defs.perTag.find(entry => entry.tag === '与用户沟通')
      const communicationEffective = Boolean(communication && communication.ok === true)
      registerIntent = communicationEffective
      intentGate = {
        capability: '与用户沟通', effective: communicationEffective, registered: registerIntent,
        ...(registerIntent ? {} : {
          reason: communication
            ? `「与用户沟通」标签不可用（缺 ${(communication.missing ?? []).join('、') || '声明工具'}），未注册 record_intent；补齐工具并重建主控会话后可用`
            : `能力库缺少默认标签「与用户沟通」，未注册 record_intent`,
        }),
      }
      tags = DEFAULT_TAGS
      snapshotInfo = { mode: 'main' }
    } else {
      const assembly = order?.assembly && typeof order.assembly === 'object' ? order.assembly : null
      activeAssembly = assembly
      const assemblyTags = Array.isArray(assembly?.tags) ? assembly.tags : null
      tags = assemblyTags ? [...assemblyTags] : (Array.isArray(order?.tags) ? [...order.tags] : [])
      if (role === 'worker' && order) {
        const frozenBody = assembly?.sections?.systemText ?? assembly?.sections?.bodyText
        sectionText = typeof frozenBody === 'string'
          ? frozenBody
          : (typeof order.bodyText === 'string' ? order.bodyText : '')
        const plan = assembly?.toolPlan && typeof assembly.toolPlan === 'object' ? assembly.toolPlan : null
        assembledLeaderMode = plan?.leaderMode === true
        assembledWithheld = Array.isArray(plan?.withheldTags) ? cloneValue(plan.withheldTags) : []
        // ownTools 同样冻结：旧只读代理不会因能力库/标签语义升级而获得 dispatch。
        // 仅按订单里冻结的“解析出的自有工具”恢复；不再用标签字面名兜底。
        const rawOwn = Array.isArray(plan?.ownTools)
          ? plan.ownTools
          : (Array.isArray(order.plannedTools) ? order.plannedTools.filter(tool => OWN_TOOLS.has(tool)) : [])
        const ownTools = [...new Set(rawOwn.filter(tool => typeof tool === 'string' && tool === 'dispatch'))]
        const declaredInherited = Array.isArray(plan?.inheritedAllowed)
          ? plan.inheritedAllowed
          : (Array.isArray(order.plannedTools) ? order.plannedTools.filter(tool => !OWN_TOOLS.has(tool)) : [])
        // 首次物化时落盘的基线（已按宿主可见性求交）优先；旧状态缺该字段时退回冻结计划。
        // 恢复时只与当前可见工具求交：新增工具永不会被授予；缺失的计划工具安全降级并留 trace。
        const baseline = Array.isArray(order.materializedAllowedInherited)
          ? order.materializedAllowedInherited
          : declaredInherited
        const allowed = []
        const missing = []
        for (const tool of baseline) {
          if (typeof tool !== 'string' || tool === '' || OWN_TOOLS.has(tool) || allowed.includes(tool) || missing.includes(tool)) continue
          if (before.has(tool) || (config.routeWeb && WEB_READINESS.has(tool))) allowed.push(tool)
          else missing.push(tool)
        }
        // Restored orders also keep shell and CAD mutually exclusive.
        if (allowed.some(cadTool) && allowed.includes('pwsh')) {
          allowed.splice(allowed.indexOf('pwsh'), 1)
          missing.push('pwsh')
        }
        allowList = allowed
        registerDispatch = ownTools.includes('dispatch')
        missingInherited = [...new Set(missing)]
        snapshotInfo = {
          mode: assembly
            ? (plan ? 'frozen' : 'frozen-missing-toolplan')
            : (Array.isArray(order.plannedTools) ? 'legacy-planned-tools' : 'missing'),
          assemblySchema: assembly?.schema ?? null,
          targetPreset: assembly?.workerPreset ?? null,
          declaredInherited: [...new Set(declaredInherited.filter(tool => typeof tool === 'string' && !OWN_TOOLS.has(tool)))],
          baselineSource: Array.isArray(order.materializedAllowedInherited) ? 'materialized' : 'frozen-plan',
          baselineInherited: [...new Set(baseline.filter(tool => typeof tool === 'string' && !OWN_TOOLS.has(tool)))],
          ownTools: [...ownTools],
          missingFromSnapshot: [...new Set(missing)],
        }
        if (!assembly || !plan) {
          traceEvent({
            kind: 'assembly-legacy', orderId: order.orderId, childId: order.childId, mode: snapshotInfo.mode,
            degraded: plan ? 'legacy-prompt-and-tools' : 'frozen-toolplan-missing; legacy plannedTools/bodyText only',
            ...(missing.length > 0 ? { missing: [...new Set(missing)] } : {}),
          })
        }
        if (missing.length > 0) {
          traceEvent({
            kind: 'tool-plan-drift', orderId: order.orderId, childId: order.childId,
            missing: [...new Set(missing)], baselineSource: snapshotInfo.baselineSource,
            baselineInherited: snapshotInfo.baselineInherited, allowedInherited: [...allowList],
            revived: order.applied === true, targetPreset: snapshotInfo.targetPreset,
            degraded: 'intersection-with-visible; no expansion; missing tool not written back to baseline',
          })
        }
      } else {
        // 工程 worker 预设但没有订单/装配快照：不给任何继承工具，也不给派发能力。
        sectionText = '本单缺少装配快照，无法执行任务；请向上级报告此问题。'
        snapshotInfo = { mode: 'orphan-missing-order' }
      }
    }
    allowList = [...new Set(allowList)]
    const injectedOwnTools = [...(registerDispatch ? ['dispatch'] : []), ...(registerIntent ? ['record_intent'] : [])]

    // 0) 角色工具根 + 行内守卫：必须早于 section/restrict/自有工具安装。
    //    宿主 CUA 把 cua_run_code 注册到本 Agent 自己的作用域层，tools.restrict 的 allow 遮罩
    //    对自身层无效；这里用本 Agent 作用域的原生根只投影「继承白名单 + 自有工具」，
    //    并以实时同一允许集做 guard 兜底（根不可用/失败时仍拒绝越界调用）。
    const roleAllowed = new Set([...allowList, ...injectedOwnTools])
    const cad = allowList.some(cadTool)
    // DSH delivers the final answer itself. Its global subagent:identity also asks
    // for two control tools a leaf does not own. Shadow just that contribution
    // in this agent scope, leaving the rest of the host context intact.
    const prompt = agent.ctx.systemPrompt
    if (role === 'worker' && order && !roleAllowed.has('send_message') && !roleAllowed.has('list_agents') &&
        typeof prompt?.context === 'function' && typeof prompt.getContextOrder === 'function') {
      try {
        const release = prompt.context({
          name: 'subagent:identity', order: prompt.getContextOrder('SUBAGENT_DELEGATION'),
          required: true, interpolate: false, text: '完成后直接回复结果，DSH 自动回传给上级。',
        })
        if (typeof release === 'function') cleanup.push({ kind: 'automatic-report', dispose: release })
      } catch (error) {
        traceEvent({ kind: 'automatic-report-unavailable', agentId: agent.id, error: errorText(error) })
      }
    }
    let rootError = null
    let rootDispose = null
    // setHosts adds a removable view above the preset's live root. Disposing
    // setRoot would instead leave an unavailable root on desktop preset changes.
    const registryMethod = typeof agent.ctx.tools?.setHosts === 'function' ? 'setHosts' : 'setRoot'
    if (typeof agent.ctx.tools?.[registryMethod] === 'function') {
      try {
        const release = agent.ctx.tools[registryMethod](createRoleToolRoot(roleAllowed))
        rootDispose = typeof release === 'function' ? release : null
      } catch (error) {
        rootError = errorText(error)
      }
    } else {
      rootError = 'host tools.setRoot() unavailable'
    }
    if (rootDispose) cleanup.push({ kind: 'tool-root', dispose: rootDispose })
    let guardError = null
    let guardDispose = null
    if (typeof agent.ctx.tools?.guard === 'function') {
      try {
        const release = agent.ctx.tools.guard((execution) => {
          if (!execution || execution.agent !== agent) return undefined
          if (!roleAllowed.has(execution.name)) return roleBoundaryReason(execution.name)
          if (execution.name === 'wait_agent') {
            const timeoutMs = Number(execution.arguments?.timeout_ms)
            if (Number.isFinite(timeoutMs) && timeoutMs > 120000) {
              return '单次 wait_agent 不超过 120000 ms（避免底层会话 180 秒通道超时断链）。请改传 timeout_ms: 120000，timedOut 后再续等。'
            }
            return
          }
          if (cad && CAD_WRITES.has(execution.name)) return cadWriteError(execution.name, execution.arguments, paths.projectDir)
        })
        guardDispose = typeof release === 'function' ? release : null
      } catch (error) {
        guardError = errorText(error)
      }
    } else {
      guardError = 'host tools.guard() unavailable'
    }
    if (guardDispose) cleanup.push({ kind: 'tool-guard', dispose: guardDispose })

    // 1) 完整系统段（同 scope 唯一 complete）；保存 disposer，预设切走时撤销。
    const sectionDispose = agent.ctx.systemPrompt.section({
      name: SECTION_NAME,
      order: 9500,
      complete: true,
      interpolate: false,
      text: sectionText,
    })
    if (typeof sectionDispose === 'function') cleanup.push({ kind: 'section', dispose: sectionDispose })

    // 2) 固定本单的继承工具范围，切走时释放。
    let restrictionError = null
    let restrictDispose = null
    try {
      const release = agent.ctx.tools.restrict({ allow: allowList })
      restrictDispose = typeof release === 'function' ? release : null
    } catch (error) {
      restrictionError = errorText(error)
      // 允许集合异常时保守收紧为全禁，避免子代理越权。
      try {
        const release = agent.ctx.tools.restrict({ allow: [] })
        restrictDispose = typeof release === 'function' ? release : null
      } catch { /* ignore */ }
    }
    if (restrictDispose) cleanup.push({ kind: 'restrict', dispose: restrictDispose })

    // 3) own 工具（注册在当前 agent 作用域：随会话销毁/切换预设释放）
    let provisionalDispatch
    if (registerDispatch) {
      const frozenDispatch = activeAssembly?.toolPlan?.ownToolDefinitions?.dispatch
      let registeredDispose
      if (frozenDispatch && typeof frozenDispatch.description === 'string' && frozenDispatch.parameters && typeof frozenDispatch.parameters === 'object') {
        // 恢复/再唤醒时复用注册时冻结的工具定义（描述/参数模式），不按最新能力库重写。
        registeredDispose = agent.ctx.tools.register(buildDispatchDefinition(agent, null, null, cloneValue(frozenDispatch)))
      } else {
        const capability = observedCapability ?? loadLibrary().capability
        if (!observedCapability) capabilitySnapshots.set(agent, capability)
        // 新生成的 dispatch 描述按目标 worker 预设的工具面列出可用标签。
        // agent-preset/selected 路径必须同步完成注入：优先用预热缓存/父作用域，绝不等异步 acquireScope。
        let target
        if (options.sync) {
          if (workerUniverseCache) {
            target = {
              tools: new Set(workerUniverseCache.tools), preset: workerUniverseCache.preset,
              source: 'preset-scope-cache', reason: null,
            }
          } else {
            target = {
              tools: new Set(before), preset: selectedWorkerPreset, source: 'parent-scope-fallback',
              reason: 'preset 切换同步注入：worker 预设作用域缓存尚未就绪，先按父作用域全集判定；不等待异步装配',
            }
            void refreshWorkerUniverseCache()
          }
          traceEvent({
            kind: 'worker-tool-universe', agentId: agent.id, role, stage: 'preset-selected-inject',
            preset: target.preset, source: target.source, toolCount: target.tools.size,
            tools: [...target.tools].sort(), ...(target.reason ? { reason: target.reason } : {}),
          })
        } else {
          target = await resolveWorkerUniverse(agent, { role, stage: 'agent-created' })
          if (agentStates.get(agent) !== pending) return false
        }
        if (role === 'main' && target.source === 'parent-scope-fallback' && workerUniverseCache) target = workerUniverseCache
        const definition = buildDispatchDefinition(agent, capability, new Set([...target.tools, ...OWN_TOOLS]))
        if (role === 'main' && target.source === 'parent-scope-fallback') provisionalDispatch = definition
        registeredDispose = agent.ctx.tools.register(definition)
      }
      if (typeof registeredDispose === 'function') cleanup.push({ kind: 'tool:dispatch', dispose: registeredDispose })
    }
    if (registerIntent) {
      const registeredDispose = agent.ctx.tools.register(buildRecordIntentDefinition())
      if (typeof registeredDispose === 'function') cleanup.push({ kind: 'tool:record_intent', dispose: registeredDispose })
    }

    const after = probeToolState(agent).inherited
    traceEvent({
      kind: 'agent-injected',
      role,
      agentId: agent.id,
      sessionId: agent.session?.id ?? agent.id,
      agentPreset: header.agentPreset ?? null,
      resolvedPreset,
      presetSource: identity.source,
      headerPreset: identity.headerPreset,
      composedPreset: identity.composedPreset,
      parentSession: header.parentSession ?? null,
      orderId: order?.orderId ?? null,
      tags,
      sectionName: SECTION_NAME,
      sectionChars: sectionText.length,
      sectionHead: previewOf(sectionText, 80),
      inheritedBefore: [...before].sort(),
      allowedInherited: allowList,
      hiddenInherited: [...before].filter(n => !allowList.includes(n)).sort(),
      visibleAfter: [...after].sort(),
      ownTools: injectedOwnTools,
      ...(directTools.length > 0 ? { directTools: [...directTools] } : {}),
      ...(assembledLeaderMode || role === 'main' ? { leaderMode: true } : {}),
      ...(assembledWithheld.length > 0 ? { withheldTags: assembledWithheld.map(w => w.tag ?? w) } : {}),
      restrictionError,
      roleToolRoot: { installed: Boolean(rootDispose), registryMethod, error: rootError, allowed: [...roleAllowed].sort() },
      roleToolGuard: { installed: Boolean(guardDispose), error: guardError },
      runtimeContextSuppression,
      ...(intentGate ? { intentGate } : {}),
      ...(snapshotInfo ? { snapshot: snapshotInfo } : {}),
      ...(activeAssembly ? { assemblySchema: activeAssembly.schema ?? null } : {}),
      ...(userIntent ? { userIntent } : {}),
      ...(identity.error ? { presetError: identity.error } : {}),
      ...(toolState.conflicts.length > 0 ? { toolConflicts: toolState.conflicts } : {}),
    })

    if (order) {
      const detail = {
        actualAgentId: agent.id,
        actualSessionId: agent.session?.id ?? agent.id,
        actualPreset: resolvedPreset,
        appliedSectionChars: sectionText.length,
        allowedInherited: allowList,
        hiddenInherited: [...before].filter(n => !allowList.includes(n)).sort(),
        ownTools: injectedOwnTools,
        materializedAllowedInherited: [...allowList],
        assemblySchema: activeAssembly?.schema ?? null,
        snapshot: snapshotInfo,
      }
      if (order.applied === true) {
        // 同一子会话被唤醒/冷恢复（旧订单从隔离状态文件读回）时宿主会再次发出 agent/created：
        // 重新注入即可，不把已结算订单的状态改回 running；恢复计数、时间与本次实际允许集落盘。
        // 关键：这里只记本次实际允许集（lastReviveAllowedInherited），绝不回写首次物化基线
        // materializedAllowedInherited——临时缺失不会永久固化，下次恢复仍从不可变基线对当前可见工具求交。
        markOrderRevived(agent.id, {
          lastAppliedSectionChars: sectionText.length,
          lastReviveAllowedInherited: [...allowList],
          lastReviveMissingInherited: [...missingInherited],
        })
        traceEvent({
          kind: 'agent-revived', orderId: order.orderId, childId: order.childId, reviveCount: order.reviveCount, status: order.status,
          allowedInherited: [...allowList], missingFromBaseline: [...missingInherited],
          baselineSource: snapshotInfo?.baselineSource ?? null,
          snapshotMode: snapshotInfo?.mode ?? null,
        })
      } else {
        markOrderApplied(agent.id, detail)
      }
    }
    agentStates.set(agent, {
      agentId: agent.id, role, mode: `${role}:${resolvedPreset ?? 'legacy'}`, orderId: order?.orderId ?? null,
      cleanup, provisionalDispatch, cad,
    })
    if (role === 'main') mainAgents.add(agent)
    if (role === 'worker' && order) tagFeed.mount(agent, order, sectionText)
    return true
  }

  async function injectAgent(agent, options = {}) {
    if (!agent || stopped) return false
    const cls = classifyAgent(agent)
    const mode = modeOf(agent, cls)
    const existing = agentStates.get(agent)
    if (existing) {
      if (mode && existing.mode === mode) return false
      // 预设切走/角色变化：先完整撤销旧工程注入（段、restrict、自有工具、runtime-context 抑制）。
      disposeAgentState(agent, `role-changed:${existing.mode}->${mode ?? 'unmanaged'}`)
      if (!mode) return false
    }
    if (!mode) return false
    try {
      return await onAgentCreated(agent, options)
    } catch (error) {
      // 装配中途失败时尽量回收已安装项；绝不在普通会话里留下半套工程工具。
      if (agentStates.has(agent)) disposeAgentState(agent, 'injection-failed')
      throw error
    }
  }

  ctx.on('agent/created', async (payload) => {
    const agent = payload?.agent
    if (!agent) return
    try {
      await injectAgent(agent, { sync: false, source: 'agent/created' })
    } catch (error) {
      traceEvent({ kind: 'agent-inject-failed', agentId: agent.id, error: errorText(error) })
      throw error
    }
  })

  /**
   * DSH 的 agentPresets.select 只就地 recompose 工具/提示词作用域，再追加 agent-preset/selected，
   * 不会重新发出 agent/created。GUI 新会话通常先以默认 standard 创建，首轮前才切到工程主控。
   * 该事件没有可等待的异步窗口，因此这里用 sync 路径：段/限制/工具注册都在第一个 await 之前
   * 同步完成，worker 工具面优先读预热缓存，缓存未就绪时退回父作用域全集（并 trace），绝不
   * 把注册 dispatch 的异步工具目录查询挡在首请求之前。
   * 切换到普通预设时，existing 状态会先被 disposeAgentState 完整撤销，避免工程段/工具残留。
   */
  ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    const run = async () => {
      const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const agent = registry && typeof registry.get === 'function' ? registry.get(sessionId) : undefined
      if (!agent) return false
      const injected = await injectAgent(agent, { sync: true, source: 'agent-preset/selected' })
      if (injected) {
        traceEvent({
          kind: 'agent-preset-injected', agentId: agent.id, sessionId, agentPreset,
          composedPreset: presetIdentityOf(agent).preset, mode: agentStates.get(agent)?.mode ?? null,
        })
      }
      return injected
    }
    return run().catch((error) => {
      traceEvent({
        kind: 'agent-inject-failed', agentId: sessionId, stage: 'agent-preset/selected', agentPreset,
        error: errorText(error),
      })
      return false
    })
  })

  // agent 销毁：释放状态表引用（其自身 scope 会释放注册；这里只做书签清理与 trace）。
  ctx.on('agent/disposed', (payload) => {
    try {
      const agent = payload?.agent ?? payload
      if (agent && agentStates.has(agent)) disposeAgentState(agent, 'agent-disposed')
    } catch (error) {
      traceEvent({ kind: 'agent-dispose-cleanup-failed', error: errorText(error) })
    }
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    const state = agentStates.get(exec.agent)
    if (state?.cad && CAD_WRITES.has(exec.name)) {
      const working = exec.agent.ctx.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
      const cwd = await working?.ensure?.(exec.agent, exec.signal) ?? paths.projectDir
      const reason = cadWriteError(exec.name, exec.arguments, cwd)
      if (reason) return { kind: 'deny', reason }
    }
    if (state?.cad && exec.name === 'pwsh') return { kind: 'deny', reason: 'CAD 与 pwsh 互斥。' }
    if (exec.name === 'pwsh' && state && directSwDesktopCall(exec.arguments?.command)) {
      traceEvent({kind:'sw-desktop-redirect', agentId:exec.agent.id})
      return {kind:'deny', reason:'请用「SW 原生工程」派单，调用后台实例。'}
    }
    return next()
  })

  /**
   * 工程会话的宿主注入清理：outermost pre-step（prepend）等下游 skill 插件把 skill-catalog
   * 等可选宿主消息加入 decision.messages 后，按 source.kind 过滤掉。
   * 覆盖本插件接管的 worker/leader 预设，以及本插件接管的 engineering 主控根会话（主控链路
   * 同样只保留必要内容，不再白收 skill-catalog）；普通预设会话完全不动。保留基础
   * runtime-context（cwd、委派关系与基本通信指令）。
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const agent = payload?.agent
      if (!agent || !decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) return decision
      const identity = presetIdentityOf(agent)
      const header = agent?.session?.header ?? {}
      const managedWorker = identity.preset !== null && workerPresets.has(identity.preset)
      // 主控仅指本插件管理的根会话：显式 mainPresets，或旧宿主（无预设 registry）下的根 legacy 主控。
      // 有 parentSession 的工程预设子会话、以及 standard/ptc/coding 等普通预设一律不碰。
      const managedMain = !header.parentSession && identity.preset !== null
        && (mainPresets.has(identity.preset) || identity.legacyUnspecified)
        && !getOrder(agent.id)
      if (!managedWorker && !managedMain) return decision
      const managedRole = managedWorker ? 'worker' : 'main'
      const removed = []
      const kept = []
      for (const message of decision.messages) {
        const kind = message?.source?.kind
        if (typeof kind === 'string' && suppressedHostInjections.has(kind)) {
          removed.push({ kind, chars: messageTextChars(message) })
          continue
        }
        kept.push(message)
      }
      if (removed.length === 0) return decision
      traceEvent({
        kind: 'host-injection-cleaned', agentId: agent.id, preset: identity.preset, managedRole,
        removed, remainingKinds: [...new Set(kept.map(message => message?.source?.kind ?? null))],
        remainingChars: kept.reduce((sum, message) => sum + messageTextChars(message), 0),
      })
      return { ...decision, messages: kept }
    } catch (error) {
      traceEvent({ kind: 'host-injection-clean-failed', agentId: payload?.agent?.id ?? null, error: errorText(error) })
      return decision
    }
  }, { prepend: true })

  // 插件卸载/热重载：先撤销已接管会话上的段、工具根、守卫、白名单与自有工具，避免旧注入残留；
  // 新实例 apply 末尾再重新接管这些会话。workspace/state 文件不受影响。
  const stop = () => {
    stopped = true
    clearTimeout(workerWarmupTimer)
    for (const agent of [...agentStates.keys()]) {
      try { disposeAgentState(agent, 'plugin-disposed') } catch (error) {
        traceEvent({ kind: 'agent-dispose-cleanup-failed', agentId: agent?.id ?? null, error: errorText(error) })
      }
    }
    workerUniverseCache = null
  }
  if (typeof ctx.effect === 'function') ctx.effect(() => stop)
  else ctx.on('dispose', stop)

  // 插件加载后后台预热 worker 预设工具面，供首轮前预设切换的同步注入使用。
  // 不阻塞 apply；失败时仍由父作用域回退保证注入完成。
  void refreshWorkerUniverseCache()

  // 热重载后重新接管仍存活的工程会话（旧实例已在 dispose 中撤销其注入）。
  // 新实例若已通过 agent/created 先行接管，agentStates 去重会直接跳过。
  try {
    const agentsService = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (agentsService && typeof agentsService.list === 'function') {
      queueMicrotask(() => {
        if (stopped) return
        let list
        try { list = [...agentsService.list()] } catch (error) {
          traceEvent({ kind: 'agent-inject-failed', stage: 'plugin-apply-list', error: errorText(error) })
          return
        }
        for (const agent of list) {
          if (!agent || agentStates.has(agent)) continue
          Promise.resolve()
            .then(() => injectAgent(agent, { sync: true, source: 'plugin-apply' }))
            .catch(error => traceEvent({ kind: 'agent-inject-failed', agentId: agent?.id ?? null, stage: 'plugin-apply', error: errorText(error) }))
        }
      })
    }
  } catch (error) {
    traceEvent({ kind: 'agent-inject-failed', stage: 'plugin-apply', error: errorText(error) })
  }
}
