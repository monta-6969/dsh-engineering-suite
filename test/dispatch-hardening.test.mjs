// A 线 dispatch 模块加固回归（纯离线 fake 宿主；不启动真实 DSH 会话/模型/Codex/SW/CAD）。
// 覆盖：状态持久化 fail-closed、恢复不改写首次基线、F: 真实路径边界/二进制/大文件、
// 标签改名后的自有工具与 worker 预设、目标 worker 工具面、主控链路 skill-catalog 过滤、
// 能力库快照与跨进程恢复。所有临时文件都在系统临时目录，测试结束清理。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SUITE = new URL('../src/modules/dispatch/', import.meta.url)
const U = (f) => new URL(f, SUITE).href
const { apply, directSwDesktopCall } = await import(U('index.js'))
const {
  resetState, listOrders, markOrderSettled, loadState, persistenceStatus, configurePersistence, registerOrder,
} = await import(U('state.js'))
const { resolveRefs, FILE_REF_LIMITS } = await import(U('refs.js'))
const { parseCapabilityLibrary, snapshotCapability, restoreCapability } = await import(U('prompts.js'))

const TMP_BASE = mkdtempSync(join(tmpdir(), 'dsh-dispatch-hardening-'))
const FIXTURES = join(TMP_BASE, 'fixtures')
after(() => { try { rmSync(TMP_BASE, { recursive: true, force: true }) } catch { /* temp cleanup best effort */ } })

const AGENT_MD = '工程主控系统段（离线测试夹具）。\n只做沟通、派单、收回报。\n'
const LIBRARY = [
  '## 能力',
  '',
  '### 与用户沟通',
  '',
  '> `ask_user_question`',
  '',
  '向用户提问并确认条件，只记录用户确认的内容。',
  '',
  '### 派发子代理',
  '',
  '> `dispatch` `list_subagent_models` `list_agents` `send_message` `wait_agent` `interrupt_agent`',
  '',
  '组织子代理并按单汇总，不直接执行。',
  '',
  '### 快速复核',
  '',
  '无需工具，直接复核结论。',
  '',
  '### 查阅项目',
  '',
  '> `glob` `grep` `read`',
  '',
  '只读查阅项目文件。',
  '',
  '### 读取样品',
  '',
  '> `dsh_probe_supplier`',
  '',
  '读取样品读数并回报。',
  '',
  '### 组队',
  '',
  '> `dispatch` `list_agents` `send_message` `wait_agent` `interrupt_agent` `list_subagent_models`',
  '',
  '换名的组长标签，仍声明 dispatch。',
  '',
  '### 目标域工具',
  '',
  '> `worker_only_tool`',
  '',
  '只有目标 worker 预设工具面才有的能力。',
  '',
  '### 父域工具',
  '',
  '> `parent_only_tool`',
  '',
  '只有父作用域工具面才有的能力。',
  '',
  '### 依赖协作',
  '',
  '> `dispatch` `team_helper_x`',
  '',
  '需要 dispatch 与 worker 预设里的协作工具。',
  '',
  '### SW 原生工程',
  '',
  '> `sw_status` `sw_run` `sw_verify` `sw_section` `read` `write` `edit` `read_image`',
  '',
  '用 SwSdk 建件、装配和复测。',
  '',
  '### 搜索',
  '',
  '> `web_search` `web_fetch`',
  '',
  '查阅公开资料。',
  '',
  '### 浏览器选型',
  '',
  '> `web_search` `web_fetch` `浏览器`',
  '',
  '浏览器选型正文。',
  '',
  '## 待接通',
  '',
  '### 尚未接通标签',
  '',
  '> `future_tool`',
  '',
  '未接通。',
  '',
  '## 交付参考',
  '',
  '### 总装',
  '',
  '总装交付说明正文。',
  '',
].join('\n')

mkdirSync(FIXTURES, { recursive: true })
writeFileSync(join(FIXTURES, '公共提示词.md'), LIBRARY, 'utf8')
writeFileSync(join(FIXTURES, 'agent.md'), AGENT_MD, 'utf8')

const HOST_TOOLS = [
  'apply_patch', 'ask_user_question', 'dsh_probe_supplier', 'edit', 'get_goal', 'glob', 'grep',
  'interrupt_agent', 'list_agents', 'list_subagent_models', 'pwsh', 'read', 'read_image', 'send_message',
  'skill', 'subagent', 'subagent_fork', 'todo_write', 'wait_agent', 'web_fetch', 'web_search', 'workflow', 'write',
]

const mainEvents = [{
  seq: 1, type: 'user/message',
  data: { id: 'm-user-1', source: { kind: 'user' }, content: [{ type: 'text', text: '请核对安装板与样品读数。' }] },
}]

function toolNamed(agent, name) { return agent.toolbox.own.find(def => def.name === name) }

function makeHarness(opts = {}) {
  resetState()
  const {
    hostTools = HOST_TOOLS,
    promptsDir = FIXTURES,
    workerScopeTools = null,
    acquireMode = 'ok',
    applyConfig = {},
    baseDir = null,
    leakedTools = [],
  } = opts
  const dir = baseDir ?? mkdtempSync(join(TMP_BASE, 'h-'))
  const projectDir = opts.projectDir ?? join(dir, 'project')
  mkdirSync(projectDir, { recursive: true })
  const traceFile = join(dir, 'trace.jsonl')
  const harness = {
    tmp: dir, traceFile, projectDir, promptsDir,
    userPath: join(dir, 'user.md'),
    stateFile: opts.stateFile ?? join(dir, 'dispatch-state.json'),
    starts: [], handlers: {}, agents: [], restrictCalls: [], suppressCalls: [],
    leakedTools: [...leakedTools],
    leases: { acquired: 0, disposed: 0, ids: [] },
  }
  const llm = {
    listProviders: () => [{ id: 'dsh-opencode-go' }],
    listModels: async () => [{ id: 'deepseek-v4.1-flash' }],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }] } }),
    resolveCallConfig: async ({ provider, model, reasoningEffort }) => ({ provider, model, reasoningEffort: reasoningEffort ?? 'high' }),
  }
  const policy = {
    allowedRoutes: () => [{ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash' }],
    defaultRoute: () => undefined,
  }
  const presetKey = {}
  const composedByCtx = new WeakMap()
  const registryService = workerScopeTools ? {
    composedPreset: (agentCtx) => composedByCtx.get(agentCtx),
    async acquireScope(id) {
      harness.leases.ids.push(id)
      if (acquireMode === 'late' && harness.leases.ids.length === 1) throw new Error('Unknown agent preset: engineering-worker')
      if (acquireMode === 'throw') throw new Error('模拟 acquireScope 失败')
      if (acquireMode === 'invalid') return {}
      harness.leases.acquired += 1
      return { key: presetKey, [Symbol.asyncDispose]: async () => { harness.leases.disposed += 1 } }
    },
  } : undefined
  const ctx = {
    inject: opts.inject,
    on(event, handler) { harness.handlers[event] = handler; return () => {} },
    get(name) {
      if (name === 'web') return opts.web
      if (name === 'llm') return llm
      if (name === 'subagentModelSelection') return policy
      if (name === 'agentPresets') return registryService
      if (name === 'agents') return { get: (id) => harness.agents.find(agent => agent.id === id) }
      return undefined
    },
    subagents: {
      async startActivation(spec) {
        harness.starts.push(spec)
        let resolveResult
        const result = new Promise((resolve) => { resolveResult = resolve })
        return {
          childId: spec.childId, name: `agent-${harness.starts.length}`, messageId: `msg-${harness.starts.length}`,
          result, resolveResult, dispose: async () => {},
        }
      },
    },
  }
  if (workerScopeTools) {
    ctx.tools = {
      getAll(scope) {
        if (scope === presetKey) return workerScopeTools.map(name => ({ name }))
        return [...hostTools].map(name => ({ name }))
      },
    }
  }
  let agentSeq = 0
  harness.makeAgent = ({ id, preset = null, parentSession = null, allNames = null, events = [], mainPreset = 'engineering', leakedTools: agentLeakedTools = null } = {}) => {
    const agentId = id ?? `s-${++agentSeq}`
    const restrictions = []
    let roleRoot = null
    const leaked = [...(agentLeakedTools ?? harness.leakedTools)]
    const toolbox = {
      allNames: allNames ? [...allNames] : [...hostTools],
      allowed: null,
      own: [],
      guards: [],
      /** 模拟宿主新增工具。 */
      addInherited(name) {
        if (!toolbox.allNames.includes(name)) toolbox.allNames.push(name)
        toolbox.recomputeAllowed()
      },
      recomputeAllowed() {
        if (restrictions.length === 0) { toolbox.allowed = null; return }
        toolbox.allowed = toolbox.allNames.filter(name => restrictions.every(entry => {
          if (entry.filter.allow !== undefined && !entry.filter.allow.includes(name)) return false
          if (Array.isArray(entry.filter.deny) && entry.filter.deny.includes(name)) return false
          return true
        }))
      },
      /** 模拟继承层全量工具（restrict 前）＋自身层泄漏工具（如 CUA 子作用域注册）：restriction 管不到自身层。 */
      baseGetAll(scope) {
        const inherited = toolbox.allowed === null ? toolbox.allNames : toolbox.allowed
        const names = [...inherited, ...leaked.filter(name => !inherited.includes(name)), ...toolbox.own.map(def => def.name)]
        return names.map(name => ({ name }))
      },
      baseGet(name, scope) {
        return toolbox.baseGetAll(scope).find(def => def.name === name)
      },
      getAll(scope) {
        if (scope === presetKey) return workerScopeTools.map(name => ({ name }))
        if (roleRoot && scope === agent) return roleRoot.getAll(scope)
        return toolbox.baseGetAll(scope)
      },
      get(name, scope) {
        if (scope === presetKey) return workerScopeTools.includes(name) ? { name } : undefined
        if (roleRoot && scope === agent) return roleRoot.get(name, scope)
        return toolbox.baseGet(name, scope)
      },
      /** 模拟 ToolsService.setRoot：把本作用域注册视图 include 给根，根的输出即 getAll/get 的结果。 */
      setRoot(registry) {
        if (roleRoot) throw new Error('Only one root tool registry may be installed in each scope')
        const removeInclusion = registry.include({
          get: (name, scope) => toolbox.baseGet(name, scope),
          getAll: (scope) => toolbox.baseGetAll(scope),
        })
        roleRoot = registry
        return () => {
          if (roleRoot === registry) roleRoot = null
          if (typeof removeInclusion === 'function') removeInclusion()
        }
      },
      guard(handler) {
        toolbox.guards.push(handler)
        return () => { const index = toolbox.guards.indexOf(handler); if (index >= 0) toolbox.guards.splice(index, 1) }
      },
      register(def) {
        if (toolbox.own.some(d => d.name === def.name)) throw new Error(`duplicate tool ${def.name}`)
        toolbox.own.push(def)
        return () => { const index = toolbox.own.indexOf(def); if (index >= 0) toolbox.own.splice(index, 1) }
      },
      restrict(filter) {
        const known = new Set(toolbox.allNames)
        for (const name of filter.allow ?? []) {
          if (!known.has(name)) throw new Error(`tools.restrict() names unknown inherited tool "${name}"`)
        }
        const entry = { filter }
        restrictions.push(entry)
        harness.restrictCalls.push({ agentId, filter: JSON.parse(JSON.stringify(filter)) })
        toolbox.recomputeAllowed()
        if (opts.synchronousChange) harness.handlers['tools/change']?.()
        return () => {
          const index = restrictions.indexOf(entry)
          if (index >= 0) restrictions.splice(index, 1)
          toolbox.recomputeAllowed()
          if (opts.synchronousChange) harness.handlers['tools/change']?.()
        }
      },
    }
    const sections = []
    const agentCtx = {
      tools: toolbox,
      systemPrompt: {
        getSectionOrder: () => 9500,
        section(def) {
          sections.push(def)
          return () => { const index = sections.indexOf(def); if (index >= 0) sections.splice(index, 1) }
        },
        suppressRuntimeContext() {
          harness.suppressCalls.push({ agentId })
          let active = true
          return () => { if (active) { active = false; const index = harness.suppressCalls.findIndex(entry => entry.agentId === agentId) ; if (index >= 0) harness.suppressCalls.splice(index, 1) } }
        },
      },
      get(name) { return name === 'agentPresets' ? registryService : undefined },
    }
    const agent = {
      id: agentId,
      session: {
        id: agentId,
        header: {
          cwd: projectDir,
          ...(preset ? { agentPreset: preset } : {}),
          ...(parentSession ? { parentSession } : {}),
        },
        snapshotEvents: () => events,
      },
      model: { current: () => ({ provider: 'dsh-opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' }) },
      ctx: agentCtx,
      toolbox,
      sections,
    }
    composedByCtx.set(agentCtx, preset ?? (parentSession ? null : mainPreset))
    harness.agents.push(agent)
    return agent
  }
  /** 模拟宿主 agentPresets.select 完成 recompose：同步改组合预设与 header。 */
  harness.setPreset = (agent, preset) => {
    composedByCtx.set(agent.ctx, preset)
    if (preset === null || preset === undefined) delete agent.session.header.agentPreset
    else agent.session.header.agentPreset = preset
  }
  harness.ctx = ctx
  apply(ctx, {
    promptsDir, projectDir, userPath: harness.userPath, traceFile, stateFile: harness.stateFile, maxDepth: 5,
    ...applyConfig,
  })
  harness.trace = () => {
    try {
      return readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch { return [] }
  }
  harness.emitCreated = async (agent) => harness.handlers['agent/created']({ agent, source: 'fresh' })
  harness.preStep = (agent, messages) => harness.handlers['agent/pre-step']({ agent }, async () => ({ kind: 'continue', messages }))
  harness.mainEvents = mainEvents
  return harness
}

// ===== 1) 状态持久化 fail-closed =====================================================

test('状态 fail-closed：损坏/无效/读失败的已有文件进入只读保护，拒绝覆盖且不启动；人工修复后可恢复', async () => {
  // 1a) 损坏 JSON
  const corruptDir = mkdtempSync(join(TMP_BASE, 'corrupt-'))
  const corruptFile = join(corruptDir, 'dispatch-state.json')
  writeFileSync(corruptFile, '{not-json{{{', 'utf8')
  const h = makeHarness({ baseDir: corruptDir })
  const loaded = h.trace().find(e => e.kind === 'state-loaded')
  assert.equal(loaded.reason, 'corrupt')
  assert.equal(persistenceStatus().readOnly, true)
  assert.equal(persistenceStatus().protection.kind, 'corrupt')
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  assert.ok(toolNamed(main, 'dispatch'))
  const out = await toolNamed(main, 'dispatch').execute(
    { tags: ['读取样品'], task: '损坏状态后派单' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(out.content[0].text, /未启动（error）｜状态文件处于只读保护/)
  assert.match(out.content[0].text, /STATE_READ_ONLY/)
  assert.equal(h.starts.length, 0)
  assert.equal(listOrders().length, 0)
  assert.equal(readFileSync(corruptFile, 'utf8'), '{not-json{{{')
  const tr = h.trace()
  assert.ok(tr.some(e => e.kind === 'order-register-refused' && e.readOnly === true))
  assert.ok(tr.some(e => e.kind === 'state-write-refused' && e.readOnly === true))
  // 人工修复：改回有效空状态并重新加载 → 解除保护，可正常落盘/启动
  writeFileSync(corruptFile, JSON.stringify({ version: 1, savedAt: new Date().toISOString(), counters: { order: 0, batch: 0 }, orders: [], batches: [] }), 'utf8')
  const reloaded = loadState()
  assert.equal(reloaded.loaded, true)
  assert.equal(persistenceStatus().readOnly, false)
  const out2 = await toolNamed(main, 'dispatch').execute(
    { tags: ['读取样品'], task: '修复状态后派单' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(out2.content[0].text, /JOB-0001 已启动/)
  assert.equal(h.starts.length, 1)
  assert.equal(JSON.parse(readFileSync(corruptFile, 'utf8')).orders.length, 1)

  // 1b) 版本不支持 → 视为无效状态，只读保护，不覆盖未来版本文件
  const versionDir = mkdtempSync(join(TMP_BASE, 'future-'))
  const versionFile = join(versionDir, 'dispatch-state.json')
  const futureRaw = JSON.stringify({ version: 99, orders: [], batches: [], counters: { order: 7, batch: 7 } })
  writeFileSync(versionFile, futureRaw, 'utf8')
  const hv = makeHarness({ baseDir: versionDir })
  assert.equal(hv.trace().find(e => e.kind === 'state-loaded').reason, 'invalid')
  const mainV = hv.makeAgent({ events: mainEvents })
  await hv.emitCreated(mainV)
  const outV = await toolNamed(mainV, 'dispatch').execute(
    { tags: ['快速复核'], task: '未来版本状态不应被覆盖' },
    { agent: mainV, signal: new AbortController().signal },
  )
  assert.match(outV.content[0].text, /未启动（error）｜状态文件处于只读保护/)
  assert.equal(hv.starts.length, 0)
  assert.equal(readFileSync(versionFile, 'utf8'), futureRaw)

  // 1c) 读取失败（非 ENOENT）：状态路径是目录
  const readDir = mkdtempSync(join(TMP_BASE, 'readerr-'))
  const asDir = join(readDir, 'state-as-dir')
  mkdirSync(asDir)
  const hr = makeHarness({ baseDir: readDir, stateFile: asDir })
  const loadR = hr.trace().find(e => e.kind === 'state-loaded')
  assert.equal(loadR.reason, 'read-error')
  assert.equal(loadR.readOnly, true)
  const mainR = hr.makeAgent({ events: mainEvents })
  await hr.emitCreated(mainR)
  const outR = await toolNamed(mainR, 'dispatch').execute(
    { tags: ['快速复核'], task: '读取失败不应覆盖' },
    { agent: mainR, signal: new AbortController().signal },
  )
  assert.match(outR.content[0].text, /未启动（error）｜状态文件处于只读保护/)
  assert.equal(hr.starts.length, 0)
  assert.equal(existsSync(asDir) && !existsSync(join(asDir, 'dispatch-state.json')), true)
})

test('启动前落盘失败：registerOrder 回滚内存订单并拒绝启动；修好路径后正常派单', async () => {
  const dir = mkdtempSync(join(TMP_BASE, 'wfail-'))
  const blocker = join(dir, 'nested')
  const h = makeHarness({ baseDir: dir, stateFile: join(blocker, 'dispatch-state.json') })
  // apply 时 nested 不存在 → loadState 为 absent（可写）；随后用普通文件堵住目录创建。
  assert.equal(persistenceStatus().readOnly, false)
  writeFileSync(blocker, 'not a directory', 'utf8')
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  const out = await toolNamed(main, 'dispatch').execute(
    { tags: ['读取样品'], task: '状态写失败时不应启动' },
    { agent: main, signal: new AbortController().signal },
  )
  const receipt = out.content[0].text
  assert.match(receipt, /JOB-0001 未启动（error）｜订单 JOB-0001 未能落盘/)
  assert.match(receipt, /已回滚内存订单且未启动子代理/)
  assert.equal(h.starts.length, 0)
  assert.equal(listOrders().length, 0)
  assert.equal(readFileSync(blocker, 'utf8'), 'not a directory')
  assert.equal(existsSync(join(blocker, 'dispatch-state.json')), false)
  const tr = h.trace()
  assert.ok(tr.some(e => e.kind === 'state-persist-failed' && e.path === join(blocker, 'dispatch-state.json')))
  assert.ok(tr.some(e => e.kind === 'order-register-aborted' && e.rolledBack === true))
  // 写失败不进入“已有文件损坏”的只读保护；修好路径后下一次派单即可成功落盘
  assert.equal(persistenceStatus().readOnly, false)
  rmSync(blocker, { force: true })
  mkdirSync(blocker, { recursive: true })
  const ok = await toolNamed(main, 'dispatch').execute(
    { tags: ['读取样品'], task: '修复路径后派单' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(ok.content[0].text, /JOB-0002 已启动/)
  assert.equal(h.starts.length, 1)
  assert.equal(listOrders().length, 1)
  assert.equal(JSON.parse(readFileSync(join(blocker, 'dispatch-state.json'), 'utf8')).orders[0].orderId, 'JOB-0002')
})

test('未配置 stateFile 的仅内存模式仍兼容：registerOrder 不因 disabled 回滚', () => {
  resetState()
  configurePersistence({})
  assert.equal(loadState().reason, 'disabled')
  const record = registerOrder({ childId: 'c-memory', orderId: 'JOB-0001', batchId: 'BATCH-0001' })
  assert.equal(record.status, 'starting')
  assert.equal(record.applied, false)
  assert.equal(listOrders().length, 1)
  assert.equal(persistenceStatus().stateFile, null)
})

// ===== 2) 恢复不改写首次基线 =========================================================

test('恢复不回写首次基线：工具临时缺失后再恢复仍可复得，且跨进程保持', async () => {
  const h = makeHarness()
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  const r = await toolNamed(main, 'dispatch').execute(
    { tags: ['读取样品'], task: '恢复基线用例' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(r.content[0].text, /JOB-0001 已启动/)
  const childId = h.starts[0].childId
  const order = listOrders()[0]
  // fake 宿主在 execute 内已提前写过一次 applied；复位为“尚未物化”，让第一次 emitCreated 走
  // markOrderApplied，写入真实的首次基线。
  order.applied = false
  delete order.startedAt
  delete order.materializedAllowedInherited
  delete order.appliedOwnTools

  // 1) 首次物化：工具齐全 → 首次基线 = [dsh_probe_supplier]
  const w1 = h.makeAgent({ id: childId, preset: 'engineering-worker', parentSession: main.id })
  await h.emitCreated(w1)
  assert.deepEqual([...w1.toolbox.allowed], ['dsh_probe_supplier'])
  assert.deepEqual(order.materializedAllowedInherited, ['dsh_probe_supplier'])
  assert.equal(order.reviveCount, undefined)
  assert.equal(order.applied, true)
  markOrderSettled(childId, 'completed', { stopReason: 'completed' })

  // 2) 恢复时工具临时缺失 → 本次 allowed 为空，但只写 lastRevive*；首次基线不变；trace 明确
  const w2 = h.makeAgent({
    id: childId, preset: 'engineering-worker', parentSession: main.id,
    allNames: HOST_TOOLS.filter(name => name !== 'dsh_probe_supplier'),
  })
  await h.emitCreated(w2)
  assert.deepEqual([...w2.toolbox.allowed], [])
  assert.deepEqual(order.materializedAllowedInherited, ['dsh_probe_supplier'])
  assert.deepEqual(order.lastReviveAllowedInherited, [])
  assert.deepEqual(order.lastReviveMissingInherited, ['dsh_probe_supplier'])
  assert.equal(order.reviveCount, 1)
  assert.equal(order.status, 'completed')
  let tr = h.trace()
  const drift = tr.filter(e => e.kind === 'tool-plan-drift').at(-1)
  assert.ok(drift)
  assert.deepEqual(drift.missing, ['dsh_probe_supplier'])
  assert.equal(drift.revived, true)
  assert.equal(drift.baselineSource, 'materialized')
  assert.deepEqual(drift.baselineInherited, ['dsh_probe_supplier'])
  const injMissing = tr.filter(e => e.kind === 'agent-injected' && e.role === 'worker').at(-1)
  assert.deepEqual(injMissing.snapshot.missingFromSnapshot, ['dsh_probe_supplier'])
  const revivedMissing = tr.filter(e => e.kind === 'agent-revived').at(-1)
  assert.deepEqual(revivedMissing.missingFromBaseline, ['dsh_probe_supplier'])

  // 3) 再次恢复工具回来了 → 从不可变基线求交恢复，不被上次缺失固化
  const w3 = h.makeAgent({ id: childId, preset: 'engineering-worker', parentSession: main.id })
  await h.emitCreated(w3)
  assert.deepEqual([...w3.toolbox.allowed], ['dsh_probe_supplier'])
  assert.deepEqual(order.materializedAllowedInherited, ['dsh_probe_supplier'])
  assert.deepEqual(order.lastReviveAllowedInherited, ['dsh_probe_supplier'])
  assert.deepEqual(order.lastReviveMissingInherited, [])
  assert.equal(order.reviveCount, 2)
  let disk = JSON.parse(readFileSync(h.stateFile, 'utf8')).orders.find(o => o.childId === childId)
  assert.deepEqual(disk.materializedAllowedInherited, ['dsh_probe_supplier'])
  assert.deepEqual(disk.lastReviveAllowedInherited, ['dsh_probe_supplier'])
  assert.equal(disk.reviveCount, 2)

  // 4) 跨进程：resetState + 新 apply 读回同一状态文件，仍从不可变基线对当前可见工具求交
  resetState()
  const h2 = makeHarness({ baseDir: h.tmp })
  assert.equal(listOrders().length, 1)
  const o2 = listOrders()[0]
  assert.deepEqual(o2.materializedAllowedInherited, ['dsh_probe_supplier'])
  const w4 = h2.makeAgent({
    id: childId, preset: 'engineering-worker', parentSession: main.id,
    allNames: HOST_TOOLS.filter(name => name !== 'dsh_probe_supplier'),
  })
  await h2.emitCreated(w4)
  assert.deepEqual([...w4.toolbox.allowed], [])
  assert.deepEqual(o2.materializedAllowedInherited, ['dsh_probe_supplier'])
  assert.equal(o2.reviveCount, 3)
  const w5 = h2.makeAgent({ id: childId, preset: 'engineering-worker', parentSession: main.id })
  await h2.emitCreated(w5)
  assert.deepEqual([...w5.toolbox.allowed], ['dsh_probe_supplier'])
  assert.deepEqual(o2.materializedAllowedInherited, ['dsh_probe_supplier'])
  assert.deepEqual(o2.lastReviveAllowedInherited, ['dsh_probe_supplier'])
  assert.equal(o2.reviveCount, 4)
})

// ===== 3) F: 引用边界 / 二进制 / 大文件 =================================================

test('F: 引用：symlink/junction 真实路径越界被拒；NUL/非 UTF-8 明确拒绝；大文件整读受限、行范围按需读取', () => {
  const base = mkdtempSync(join(TMP_BASE, 'refs-'))
  const project = join(base, 'project')
  const outside = join(base, 'outside')
  const sub = join(project, 'sub')
  mkdirSync(sub, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(project, 'lines.txt'), 'L1\r\nL2\r\nL3\r\n', 'utf8')
  writeFileSync(join(sub, 'inside.txt'), 'INSIDE-OK\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'OUTSIDE-SECRET-9f3\n', 'utf8')
  symlinkSync(outside, join(project, 'escape'), 'junction')
  symlinkSync(sub, join(project, 'inside-link'), 'junction')
  const env = (extra = {}) => ({
    agent: { id: 's-refs', session: { header: {}, snapshotEvents: () => [] } },
    capability: null, cwd: project, userText: '', allowedRoots: [project], ...extra,
  })
  const one = (ref) => resolveRefs([ref], env())

  // 3a) 正常小文件/内部链接仍可用，行范围与 CRLF 归一保持旧行为
  const normal = one('F:lines.txt#L2-L3')
  assert.equal(normal.ok, true)
  assert.equal(normal.items[0].text, 'L2\nL3')
  assert.match(normal.items[0].source, /第 2-3 行（共 4 行）/)
  const insideLink = one('F:inside-link/inside.txt')
  assert.equal(insideLink.ok, true)
  assert.equal(insideLink.items[0].text, 'INSIDE-OK\n')

  // 3b) 词法越界 / 链接越界
  const lexical = one('F:../outside/secret.txt')
  assert.equal(lexical.ok, false)
  assert.match(lexical.errors[0], /不在本任务允许的项目目录内/)
  const escaped = one('F:escape/secret.txt')
  assert.equal(escaped.ok, false)
  assert.match(escaped.errors[0], /不在本任务允许的项目目录内|真实路径/)
  assert.ok(!escaped.items.some(item => String(item.text ?? '').includes('OUTSIDE-SECRET')))
  // 指向根内的 junction 允许（真实路径仍在允许根内）
  const nested = one('F:sub/../inside-link/inside.txt')
  assert.equal(nested.ok, true)

  // 3c) 二进制/非 UTF-8 文本明确拒绝，不乱码
  writeFileSync(join(project, 'fake.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]))
  const png = one('F:fake.png')
  assert.equal(png.ok, false)
  assert.match(png.errors[0], /二进制|NUL/)
  assert.equal(png.items.length, 0)
  writeFileSync(join(project, 'bad-utf8.bin'), Buffer.from([0xff, 0xfe, 0xfd, 0xfc, 0x80]))
  const badUtf8 = one('F:bad-utf8.bin')
  assert.equal(badUtf8.ok, false)
  assert.match(badUtf8.errors[0], /UTF-8|二进制/)

  // 3d) 超过整读上限的大文件：整读拒绝并提示行范围；行范围只读取到所需行为止
  const bigLines = []
  for (let i = 1; i <= 3000; i += 1) bigLines.push(`line-${i}-` + 'x'.repeat(200) + '-END')
  const bigText = bigLines.join('\n')
  assert.ok(Buffer.byteLength(bigText, 'utf8') > FILE_REF_LIMITS.maxFileBytes)
  writeFileSync(join(project, 'big.txt'), bigText, 'utf8')
  const tooBig = one('F:big.txt')
  assert.equal(tooBig.ok, false)
  assert.match(tooBig.errors[0], /超过 F: 整文件读取上限/)
  assert.ok(!tooBig.errors[0].includes('line-2-'))
  assert.equal(tooBig.items.length, 0)

  const ranged = one('F:big.txt#L2-L3')
  assert.equal(ranged.ok, true)
  assert.equal(ranged.items[0].text, `${bigLines[1]}\n${bigLines[2]}`)
  assert.match(ranged.items[0].source, /第 2-3 行/)
  const rangedTail = one('F:big.txt#L2999-L3000')
  assert.equal(rangedTail.ok, true)
  assert.equal(rangedTail.items[0].text, `${bigLines[2998]}\n${bigLines[2999]}`)

  // 大文件上的 @mtime:size 仍校验：匹配可通过，过期报“已改变”
  const bigStat = statSync(join(project, 'big.txt'))
  const rangedVersioned = one(`F:big.txt#L2-L3@${Math.round(bigStat.mtimeMs)}:${bigStat.size}`)
  assert.equal(rangedVersioned.ok, true)
  assert.equal(rangedVersioned.items[0].text, `${bigLines[1]}\n${bigLines[2]}`)
  const stale = one(`F:big.txt#L2-L3@${Math.round(bigStat.mtimeMs) - 5000}:${bigStat.size}`)
  assert.equal(stale.ok, false)
  assert.match(stale.errors[0], /已改变/)

  // 超大行范围：输出超过 24000 字时早停并明确报错
  const tooMany = one('F:big.txt#L1-L999999')
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.errors[0], /24000|可携带上限/)
  // 起点超出总行数：扫到 EOF 后报范围无效（含总行数）
  const outOfRange = one('F:big.txt#L99999-L100000')
  assert.equal(outOfRange.ok, false)
  assert.match(outOfRange.errors[0], /行范围无效.*99999-100000.*共 3000 行/)
})

test('能力库快照：纯 JSON 往返保真；损坏快照返回 null', () => {
  const cap = parseCapabilityLibrary(LIBRARY)
  const snap = snapshotCapability(cap)
  const round = JSON.parse(JSON.stringify(snap))
  assert.deepEqual(round, snap)
  const restored = restoreCapability(round)
  assert.ok(restored)
  assert.deepEqual(restored.candidates.map(c => [c.label, c.tools, c.body]), cap.candidates.map(c => [c.label, c.tools, c.body]))
  assert.deepEqual(restored.materials.map(m => [m.id, m.label, m.body]), cap.materials.map(m => [m.id, m.label, m.body]))
  assert.equal(restoreCapability({ schema: 999, candidates: [], materials: [] }), null)
  assert.equal(restoreCapability({ schema: 1, candidates: 'bad', materials: [] }), null)
  assert.equal(restoreCapability(null), null)
})

// ===== 4) 标签改名 / 配置的 worker 预设 / record_intent 门 ==============================

test('标签改名仍可给组长 dispatch：ownTools 按解析出的声明工具判定；startActivation 用配置的 worker 预设', async () => {
  const h = makeHarness({ applyConfig: { workerPreset: 'my-worker' } })
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  const desc = toolNamed(main, 'dispatch').description
  assert.match(desc, /组队（工具：dispatch、/)
  assert.match(desc, /组长标签 [^。]*组队/)
  const r = await toolNamed(main, 'dispatch').execute(
    { tags: ['组队'], task: '按改名的组长标签派单' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(r.content[0].text, /JOB-0001 已启动/)
  assert.equal(h.starts[0].agentPreset, 'my-worker')
  const order = listOrders()[0]
  assert.equal(order.assembly.workerPreset, 'my-worker')
  assert.deepEqual(order.assembly.toolPlan.ownTools, ['dispatch'])
  assert.ok(order.plannedTools.includes('dispatch'))

  const leader = h.makeAgent({ id: h.starts[0].childId, preset: 'my-worker', parentSession: main.id })
  await h.emitCreated(leader)
  assert.deepEqual(leader.toolbox.own.map(def => def.name), ['dispatch'])
  assert.equal(toolNamed(leader, 'record_intent'), undefined)
  assert.equal(leader.sections[0].text, parseCapabilityLibrary(LIBRARY).candidateMap.get('组队').body)
  // 组长自派下一级也用配置的 worker 预设（不是固定字面量）
  const r2 = await toolNamed(leader, 'dispatch').execute(
    { tags: ['快速复核'], task: '组长派下级' },
    { agent: leader, signal: new AbortController().signal },
  )
  assert.match(r2.content[0].text, /JOB-0002 已启动/)
  assert.equal(h.starts[1].agentPreset, 'my-worker')

  // 未配置 workerPreset 时保持默认 engineering-worker 兼容
  const hDef = makeHarness()
  const mainDef = hDef.makeAgent({ events: mainEvents })
  await hDef.emitCreated(mainDef)
  const rDef = await toolNamed(mainDef, 'dispatch').execute(
    { tags: ['快速复核'], task: '默认预设兼容' },
    { agent: mainDef, signal: new AbortController().signal },
  )
  assert.match(rDef.content[0].text, /JOB-0001 已启动/)
  assert.equal(hDef.starts[0].agentPreset, 'engineering-worker')
  assert.equal(listOrders()[0].assembly.workerPreset, 'engineering-worker')
})

test('record_intent 仅在「与用户沟通」能力有效时注册；能力缺失时只保留 dispatch 并 trace 原因', async () => {
  // 正常：ask_user_question 可用 → record_intent 注册
  const h = makeHarness()
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  assert.ok(toolNamed(main, 'record_intent'))
  assert.equal(h.trace().find(e => e.kind === 'agent-injected' && e.role === 'main').intentGate.registered, true)

  // 缺少 ask_user_question → 与用户沟通无效 → 不注册 record_intent，但 dispatch 照旧
  const hNo = makeHarness({ hostTools: HOST_TOOLS.filter(name => name !== 'ask_user_question') })
  const mainNo = hNo.makeAgent({ events: mainEvents })
  await hNo.emitCreated(mainNo)
  assert.equal(toolNamed(mainNo, 'record_intent'), undefined)
  assert.ok(toolNamed(mainNo, 'dispatch'))
  const injNo = hNo.trace().find(e => e.kind === 'agent-injected' && e.role === 'main')
  assert.equal(injNo.intentGate.effective, false)
  assert.equal(injNo.intentGate.registered, false)
  assert.match(injNo.intentGate.reason, /与用户沟通|record_intent/)
  assert.deepEqual(injNo.ownTools, ['dispatch'])
  assert.ok(!injNo.visibleAfter.includes('record_intent'))
  const r = await toolNamed(mainNo, 'dispatch').execute(
    { tags: ['快速复核'], task: '缺沟通工具时仍可派单' },
    { agent: mainNo, signal: new AbortController().signal },
  )
  assert.match(r.content[0].text, /JOB-0001 已启动/)
  assert.equal(typeof toolNamed(mainNo, 'dispatch').execute, 'function')
})

// ===== 5) 目标 worker 工具面 ==========================================================

const PARENT_TOOLS = [
  'ask_user_question', 'list_subagent_models', 'list_agents', 'send_message', 'wait_agent',
  'interrupt_agent', 'parent_only_tool',
]
const WORKER_SCOPE_TOOLS = [
  'ask_user_question', 'list_subagent_models', 'list_agents', 'send_message', 'wait_agent',
  'interrupt_agent', 'dsh_probe_supplier', 'worker_only_tool', 'glob', 'grep', 'read',
]

test('子代理标签只跟随成功注入的系统段，屏蔽项、旧快照及断开连接均独立处理', async () => {
  let handler, dispose
  const h = makeHarness({ inject(services, apply) {
    assert.ok(services.includes('connection.authentication'))
    apply({
      webServer:{ register(route) { handler = route.handler; return () => { handler = null } } },
      connection:{ admit: req => req.headers.allow ? {} : { rejection:401 } },
      effect(start) { dispose = start() },
    })
  } })
  const main = h.makeAgent({ events:mainEvents })
  await h.emitCreated(main)
  await toolNamed(main, 'dispatch').execute({ tags:['派发子代理','读取样品','快速复核'], task:'不要返回这句测试正文' }, { agent:main })
  const order = listOrders()[0]
  assert.ok(order)
  const child = h.makeAgent({ id:order.childId, preset:'engineering-worker', parentSession:main.id })
  function observe(sessionId, allow = true) {
    const out = Object.assign(new EventEmitter(), {
      messages:[], writeHead(status) { this.statusCode = status },
      write(chunk) { this.messages.push(JSON.parse(chunk.split('data: ')[1])) },
      end() { this.ended = true; this.emit('close') },
    })
    handler({ method:'GET', headers:{allow}, url:'/api/engineering/loaded-tags?sessionId='+sessionId }, out)
    return out
  }
  assert.equal(observe(order.childId,false).statusCode,403)
  assert.equal(observe('session-main').statusCode,400)
  const stream = observe(order.childId)
  assert.deepEqual(stream.messages[0], { sessionId:order.childId, state:'none', tags:[] })
  await h.emitCreated(child)
  const active = { sessionId:order.childId, state:'loaded', tags:['派发子代理','快速复核'] }
  assert.deepEqual(stream.messages.at(-1), active)
  const late = observe(order.childId)
  assert.deepEqual(late.messages[0], active)
  late.emit('close')
  h.handlers['agent/disposed']({agent:child})
  assert.equal(late.messages.length, 1)
  assert.deepEqual(stream.messages.at(-1), {...active,state:'previous'})
  await h.emitCreated(child)
  assert.deepEqual(stream.messages.at(-1), active)
  h.handlers['agent/disposed']({agent:child})
  // A damaged UI annotation must never undo a valid frozen system section.
  order.assembly.toolPlan.perTag = {}
  await h.emitCreated(child)
  assert.ok(child.sections.some(s=>s.text === order.assembly.sections.systemText))
  assert.deepEqual(stream.messages.at(-1).tags, [])
  assert.equal(JSON.stringify(stream.messages).includes('不要返回这句测试正文'),false)
  dispose()
  assert.equal(stream.ended, true)
  assert.equal(handler, null)
})

test('插件热加载时主控先就绪，worker 预设稍后就绪，自动恢复同一个派单菜单', async () => {
  const h = makeHarness({ hostTools: PARENT_TOOLS, workerScopeTools: WORKER_SCOPE_TOOLS, acquireMode: 'late' })
  const main = h.makeAgent({ events: mainEvents })
  await h.handlers['agent-preset/selected'](main.id, 'engineering')
  const tool = toolNamed(main, 'dispatch')
  assert.match(tool.description, /读取样品（不可用/)
  for (let n = 0; n < 40 && !h.trace().some(e => e.kind === 'dispatch-menu-ready'); n++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(toolNamed(main, 'dispatch'), tool)
  assert.match(tool.description, /读取样品（工具：dsh_probe_supplier）/)
  assert.equal(h.leases.disposed, h.leases.acquired)
  assert.equal(h.leases.acquired, 1)
})

test('工程编码避免直接拉起前台 SW，保留普通文件读取和命令', () => {
  assert.equal(directSwDesktopCall('[Type]::GetTypeFromProgID("SldWorks.Application.34")'), true)
  assert.equal(directSwDesktopCall('New-Object -ComObject SldWorks.Application'), true)
  assert.equal(directSwDesktopCall('Get-Content ./SldWorks.Application.txt'), false)
  assert.equal(directSwDesktopCall('Get-Process SLDWORKS'), false)
})

test('目标 worker 工具面：按预设作用域判定标签（子有父无/父有子无），租约释放；不支持时退回父域并明确标记', async () => {
  // 5a) 宿主支持 agentPresets.acquireScope + tools.getAll(scopeKey)
  const h = makeHarness({ hostTools: PARENT_TOOLS, workerScopeTools: WORKER_SCOPE_TOOLS })
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  assert.ok(h.leases.acquired >= 1)
  assert.equal(h.leases.disposed, h.leases.acquired)
  assert.ok(h.leases.ids.every(id => id === 'engineering-worker'))
  const desc = toolNamed(main, 'dispatch').description
  // 子有父无：读取样品按目标 worker 工具面应可用
  assert.match(desc, /读取样品（工具：dsh_probe_supplier）/)
  // 父有子无：父域专属工具在目标 worker 作用域不存在 → 标签不可用（不再误判可用）
  assert.match(desc, /父域工具（不可用：缺 parent_only_tool；声明工具：parent_only_tool）/)
  const u0 = h.trace().filter(e => e.kind === 'worker-tool-universe').at(-1)
  assert.equal(u0.source, 'preset-scope')
  assert.equal(u0.preset, 'engineering-worker')
  assert.ok(u0.tools.includes('dsh_probe_supplier') && u0.tools.includes('worker_only_tool'))
  assert.ok(!u0.tools.includes('parent_only_tool'))

  const r = await toolNamed(main, 'dispatch').execute(
    { tags: ['读取样品'], task: '用 worker 预设才有的工具' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(r.content[0].text, /JOB-0001 已启动/)
  assert.equal(h.starts.length, 1)
  const order = listOrders()[0]
  assert.equal(order.assembly.targetScope.source, 'preset-scope')
  assert.equal(order.assembly.targetScope.preset, 'engineering-worker')
  assert.ok(order.assembly.toolPlan.universeAtRegistration.includes('dsh_probe_supplier'))
  assert.equal(h.leases.disposed, h.leases.acquired)
  const leaf = h.makeAgent({
    id: h.starts[0].childId, preset: 'engineering-worker', parentSession: main.id, allNames: WORKER_SCOPE_TOOLS,
  })
  await h.emitCreated(leaf)
  assert.deepEqual([...leaf.toolbox.allowed], ['dsh_probe_supplier'])
  assert.equal(leaf.sections[0].text, parseCapabilityLibrary(LIBRARY).candidateMap.get('读取样品').body)

  // 父有子无：派单在 analyzeTags 阶段就拒绝，不登记订单、不启动
  const bad = await toolNamed(main, 'dispatch').execute(
    { tags: ['父域工具'], task: '父域专属工具，worker 没有' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(bad.content[0].text, /未启动（error）｜能力标签「父域工具」当前不可用：缺少 parent_only_tool/)
  assert.equal(h.starts.length, 1)
  assert.equal(listOrders().length, 1)

  // 5b) 宿主不提供预设作用域 API：退回父作用域并在 trace 明示；子代理物化时缺工具仍明确 trace
  const hf = makeHarness({ hostTools: PARENT_TOOLS })
  const mainF = hf.makeAgent({ events: mainEvents })
  await hf.emitCreated(mainF)
  assert.ok(toolNamed(mainF, 'dispatch').description.includes('父域工具（工具：parent_only_tool）'))
  const rF = await toolNamed(mainF, 'dispatch').execute(
    { tags: ['父域工具'], task: '退回父域后由物化校验缺工具' },
    { agent: mainF, signal: new AbortController().signal },
  )
  assert.match(rF.content[0].text, /JOB-0001 已启动/)
  const uF = hf.trace().filter(e => e.kind === 'worker-tool-universe').at(-1)
  assert.equal(uF.source, 'parent-scope-fallback')
  assert.match(uF.reason, /agentPresets\.acquireScope|父作用域/)
  const leafF = hf.makeAgent({
    id: hf.starts[0].childId, preset: 'engineering-worker', parentSession: mainF.id,
    allNames: PARENT_TOOLS.filter(name => name !== 'parent_only_tool'),
  })
  await hf.emitCreated(leafF)
  assert.deepEqual([...leafF.toolbox.allowed], [])
  const driftF = hf.trace().filter(e => e.kind === 'tool-plan-drift').at(-1)
  assert.ok(driftF)
  assert.deepEqual(driftF.missing, ['parent_only_tool'])
  const injF = hf.trace().filter(e => e.kind === 'agent-injected' && e.role === 'worker').at(-1)
  assert.deepEqual(injF.snapshot.missingFromSnapshot, ['parent_only_tool'])

  // 5c) acquireScope 抛错：降级不崩，trace 写清原因
  const ht = makeHarness({ hostTools: PARENT_TOOLS, workerScopeTools: WORKER_SCOPE_TOOLS, acquireMode: 'throw' })
  const mainT = ht.makeAgent({ events: mainEvents })
  await ht.emitCreated(mainT)
  const uT = ht.trace().filter(e => e.kind === 'worker-tool-universe').at(-1)
  assert.equal(uT.source, 'parent-scope-fallback')
  assert.match(uT.reason, /acquireScope|模拟 acquireScope 失败/)
  assert.ok(toolNamed(mainT, 'dispatch'))
})

// ===== 6) pre-step 注入清理 ==========================================================

test('pre-step 清理：engineering main 根会话与 worker 都去掉 skill-catalog，保留 runtime-context；普通预设/普通子会话不动', async () => {
  const h = makeHarness()
  const messages = () => [
    { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'BASE runtime-context 必须保留' }] },
    { source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 'SKILL-CATALOG 可选目录' }] },
    { source: { kind: 'user' }, content: [{ type: 'text', text: '用户消息' }] },
    { source: { kind: 'host:other' }, content: [{ type: 'text', text: '其他宿主注入' }] },
  ]
  const kindsOf = (result) => result.messages.map(message => message?.source?.kind)

  // 6a) worker/leader
  const worker = h.makeAgent({ id: 'w-1', preset: 'engineering-worker', parentSession: 'main-x' })
  const wRes = await h.preStep(worker, messages())
  assert.deepEqual(kindsOf(wRes), ['runtime-context', 'user', 'host:other'])
  let cleaned = h.trace().filter(e => e.kind === 'host-injection-cleaned').at(-1)
  assert.equal(cleaned.managedRole, 'worker')
  assert.equal(cleaned.preset, 'engineering-worker')
  assert.deepEqual(cleaned.removed.map(r => r.kind), ['skill-catalog'])
  assert.ok(cleaned.remainingKinds.includes('runtime-context'))

  // 6b) engineering 主控根会话
  const mainEng = h.makeAgent({ id: 'm-1', preset: 'engineering' })
  const mRes = await h.preStep(mainEng, messages())
  assert.deepEqual(kindsOf(mRes), ['runtime-context', 'user', 'host:other'])
  cleaned = h.trace().filter(e => e.kind === 'host-injection-cleaned').at(-1)
  assert.equal(cleaned.managedRole, 'main')
  assert.equal(cleaned.preset, 'engineering')

  // 6c) 旧宿主（无 registry）下被本插件当主控接管的 legacy 根（engine main 兼容）
  const legacy = h.makeAgent({ id: 'm-legacy' })
  const lRes = await h.preStep(legacy, messages())
  assert.deepEqual(kindsOf(lRes), ['runtime-context', 'user', 'host:other'])
  const legacyCleaned = h.trace().filter(e => e.kind === 'host-injection-cleaned').at(-1)
  assert.equal(legacyCleaned.managedRole, 'main')

  // 6d) 普通预设根、普通预设子会话、工程 main 预设下的非管理子会话：完全不动（同一 decision 对象）
  for (const [label, agent] of [
    ['standard-root', h.makeAgent({ id: 'std-root', preset: 'standard' })],
    ['ptc-root', h.makeAgent({ id: 'ptc-root', preset: 'ptc' })],
    ['engineering-child', h.makeAgent({ id: 'eng-child', preset: 'engineering', parentSession: 'm-1' })],
  ]) {
    const before = h.trace().length
    const decision = { kind: 'continue', messages: messages() }
    const result = await h.handlers['agent/pre-step']({ agent }, async () => decision)
    assert.equal(result, decision, `${label} 不应被改动`)
    assert.equal(result.messages.length, 4, `${label} 应保留 skill-catalog`)
    assert.equal(h.trace().length, before, `${label} 不应写 host-injection-cleaned trace`)
  }
  // 带 registry 的宿主：未接管的普通预设根同样完全不动（即使没有 parentSession）
  const hReg = makeHarness({ hostTools: PARENT_TOOLS, workerScopeTools: WORKER_SCOPE_TOOLS })
  const unknownRoot = hReg.makeAgent({ id: 'unknown-root', preset: 'coding' })
  const decisionReg = { kind: 'continue', messages: messages() }
  const resultReg = await hReg.handlers['agent/pre-step']({ agent: unknownRoot }, async () => decisionReg)
  assert.equal(resultReg, decisionReg)
  assert.equal(resultReg.messages.length, 4)
})

// ===== 7) 能力库快照冻结（旧组长描述 vs 执行一致；跨进程恢复不读最新库） ==============

test('旧组长用注册时冻结的能力库执行 dispatch：删除/改写能力库后同会话与跨进程恢复仍一致', async () => {
  const fx = join(TMP_BASE, 'fx-snapshot')
  mkdirSync(fx, { recursive: true })
  writeFileSync(join(fx, '公共提示词.md'), LIBRARY, 'utf8')
  writeFileSync(join(fx, 'agent.md'), AGENT_MD, 'utf8')
  const original = parseCapabilityLibrary(LIBRARY)
  const h = makeHarness({ promptsDir: fx })
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  const r1 = await toolNamed(main, 'dispatch').execute(
    { tags: ['派发子代理'], task: '先派一个组长，后面改能力库', refs: ['U1'] },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(r1.content[0].text, /JOB-0001 已启动/)
  const mainOrder = listOrders().find(o => o.orderId === 'JOB-0001')
  assert.equal(mainOrder.assembly.capabilitySource, 'agent-snapshot')
  assert.ok(mainOrder.assembly.capability.candidates.some(c => c.label === '派发子代理'))
  const leaderId = h.starts[0].childId
  const leader = h.makeAgent({ id: leaderId, preset: 'engineering-worker', parentSession: main.id })
  await h.emitCreated(leader)
  assert.deepEqual(leader.toolbox.own.map(def => def.name), ['dispatch'])

  // 把能力库改写后删除：旧组长执行 dispatch 仍按注册时冻结的标签/正文（描述与行为一致）。
  writeFileSync(join(fx, '公共提示词.md'), ['## 能力', '', '### 新标签', '', '> `new_tool`', '', '新正文。', ''].join('\n'), 'utf8')
  rmSync(join(fx, '公共提示词.md'), { force: true })
  const r2 = await toolNamed(leader, 'dispatch').execute(
    { tags: ['查阅项目'], task: '旧组长继续用旧能力库派单', refs: ['U1'] },
    { agent: leader, signal: new AbortController().signal },
  )
  assert.match(r2.content[0].text, /JOB-0002 已启动/)
  assert.equal(h.starts.length, 2)
  const leafId = h.starts[1].childId
  const leaf = h.makeAgent({ id: leafId, preset: 'engineering-worker', parentSession: leaderId })
  await h.emitCreated(leaf)
  assert.equal(leaf.sections[0].text, original.candidateMap.get('查阅项目').body)
  assert.deepEqual([...leaf.toolbox.allowed].sort(), ['glob', 'grep', 'read'])
  const o2 = listOrders().find(o => o.orderId === 'JOB-0002')
  assert.equal(o2.assembly.capabilitySource, 'order-snapshot')
  assert.equal(o2.assembly.capability.candidates.some(c => c.label === '查阅项目'), true)
  // 新子单的 prompt 仍带 U1 原文（叶子接收；这里用继承快照验证 F/引用未受能力库影响）
  const u1Inherited = o2.inheritedRefs.find(ref => ref.id === 'U1')
  assert.ok(u1Inherited && typeof u1Inherited.text === 'string' && u1Inherited.text.length > 0)

  // 跨进程：resetState + 重新 apply（能力库文件已删）。旧组长冷恢复后仍能按订单快照派单。
  resetState()
  const h2 = makeHarness({ promptsDir: fx, baseDir: h.tmp })
  assert.equal(listOrders().length, 2)
  const leader2 = h2.makeAgent({ id: leaderId, preset: 'engineering-worker', parentSession: main.id })
  await h2.emitCreated(leader2)
  assert.deepEqual(leader2.toolbox.own.map(def => def.name), ['dispatch'])
  const r3 = await toolNamed(leader2, 'dispatch').execute(
    { tags: ['读取样品'], task: '跨进程旧组长按旧快照派单' },
    { agent: leader2, signal: new AbortController().signal },
  )
  assert.match(r3.content[0].text, /JOB-0003 已启动/)
  assert.equal(h2.starts.length, 1)
  const leaf2 = h2.makeAgent({ id: h2.starts[0].childId, preset: 'engineering-worker', parentSession: leaderId })
  await h2.emitCreated(leaf2)
  assert.equal(leaf2.sections[0].text, original.candidateMap.get('读取样品').body)
  assert.deepEqual([...leaf2.toolbox.allowed], ['dsh_probe_supplier'])
  const cold = h2.trace()
  assert.ok(!cold.some(e => e.kind === 'capability-snapshot-missing' || e.kind === 'capability-snapshot-invalid'))
  const reg3 = cold.filter(e => e.kind === 'order-registered').at(-1)
  assert.equal(reg3.capabilitySource, 'order-snapshot')
  assert.equal(reg3.universeSource, 'parent-scope-fallback')
})

// ===== 8) GUI 新建会话先 standard、首轮前切 engineering 的补注 ==========================
// DSH 的 agentPresets.select 只就地 recompose 并追加 agent-preset/selected，不再发 agent/created。
test('首轮前切到工程主控：agent-preset/selected 补做注入/收紧/注册，且不重复注入', async () => {
  const h = makeHarness({ workerScopeTools: null })
  const agent = h.makeAgent({ id: 's-switch', preset: 'standard' })
  // 模拟 GUI 新会话：先以默认 standard 创建 agent/created（本插件不管，直接跳过）
  await h.emitCreated(agent)
  assert.equal(agent.sections.length, 0)
  assert.equal(agent.toolbox.allowed, null)
  assert.equal(toolNamed(agent, 'dispatch'), undefined)
  assert.equal(toolNamed(agent, 'record_intent'), undefined)
  assert.ok(!h.trace().some(e => e.kind === 'agent-injected'))

  // 首轮前用户选「工程主控」：DSH 就地 recompose 后追加 agent-preset/selected 事件。
  agent.session.header.agentPreset = 'engineering'
  await h.handlers['agent-preset/selected']('s-switch', 'engineering')
  assert.equal(agent.sections.length, 1)
  assert.match(agent.sections[0].text, /工程主控系统段/)
  assert.match(agent.sections[0].text, /与用户沟通|派发子代理|只做沟通/)
  assert.ok(toolNamed(agent, 'dispatch'))
  assert.ok(toolNamed(agent, 'record_intent'))
  assert.deepEqual([...agent.toolbox.allowed].sort(), [
    'ask_user_question', 'interrupt_agent', 'list_agents', 'list_subagent_models', 'read', 'read_image', 'send_message', 'wait_agent',
  ])
  assert.equal(agent.toolbox.allowed.includes('pwsh'), false)
  assert.ok(!agent.toolbox.allowed.includes('subagent'))
  const inj = h.trace().filter(e => e.kind === 'agent-injected')
  assert.equal(inj.length, 1)
  assert.equal(inj[0].role, 'main')
  assert.ok(h.trace().some(e => e.kind === 'agent-preset-injected' && e.agentId === 's-switch' && e.agentPreset === 'engineering'))

  // 重复事件/后续 agent/created 不得二次注入或重复注册自有工具。
  await h.handlers['agent-preset/selected']('s-switch', 'engineering')
  await h.emitCreated(agent)
  assert.equal(agent.sections.length, 1)
  assert.equal(agent.toolbox.own.filter(def => def.name === 'dispatch').length, 1)
  assert.equal(h.trace().filter(e => e.kind === 'agent-injected').length, 1)

  // 无关 preset 的选择不触发注入；找不到实时 agent 时安全返回。
  await h.handlers['agent-preset/selected']('missing-agent', 'engineering')
  assert.equal(h.trace().filter(e => e.kind === 'agent-inject-failed').length, 0)
})

// ===== 9) 预设生命周期：切回普通预设彻底撤销，再切回可重注入 =============================

test('预设切回普通会话：完整撤销工程段/restrict/dispatch/record_intent，再切回可幂等重注入；同步安装无空窗', async () => {
  const h = makeHarness({ workerScopeTools: null })
  const agent = h.makeAgent({ id: 's-cycle', preset: 'standard' })
  await h.emitCreated(agent)
  assert.equal(agent.sections.length, 0)
  assert.equal(agent.toolbox.allowed, null)
  assert.equal(toolNamed(agent, 'dispatch'), undefined)

  // 首轮前 standard → engineering：调用 handler 后不 await 就应已完成段/限制/自有工具安装，
  // 证明同步路径不等异步目录/租约。
  h.setPreset(agent, 'engineering')
  const pending = h.handlers['agent-preset/selected']('s-cycle', 'engineering')
  assert.equal(agent.sections.length, 1)
  assert.ok(toolNamed(agent, 'dispatch'))
  assert.ok(toolNamed(agent, 'record_intent'))
  assert.deepEqual([...agent.toolbox.allowed].sort(), [
    'ask_user_question', 'interrupt_agent', 'list_agents', 'list_subagent_models', 'read', 'read_image', 'send_message', 'wait_agent',
  ])
  await pending
  const firstInject = h.trace().filter(e => e.kind === 'agent-injected')
  assert.equal(firstInject.length, 1)

  // engineering → standard：宿主 recompose 后只发 agent-preset/selected，不发 agent/created。
  h.setPreset(agent, 'standard')
  await h.handlers['agent-preset/selected']('s-cycle', 'standard')
  assert.equal(agent.sections.length, 0, '工程提示词段必须被撤销')
  assert.equal(agent.toolbox.allowed, null, '工具限制必须被解除，回到普通预设全集')
  assert.equal(toolNamed(agent, 'dispatch'), undefined, 'dispatch 必须被撤销')
  assert.equal(toolNamed(agent, 'record_intent'), undefined, 'record_intent 必须被撤销')
  const un = h.trace().filter(e => e.kind === 'agent-uninjected').at(-1)
  assert.ok(un)
  assert.equal(un.role, 'main')
  assert.match(un.reason, /main:engineering->unmanaged/)
  assert.deepEqual(un.errors, [])
  assert.deepEqual(un.disposed.sort(), ['restrict', 'runtime-context-suppress', 'section', 'tool-guard', 'tool-root', 'tool:dispatch', 'tool:record_intent'])
  assert.equal(agent.toolbox.guards.length, 0, '角色守卫必须随卸载撤销')
  // 根已撤掉：宿主默认全集恢复，restriction 解除后 getAll 不再只投影工程允许集。
  assert.equal(agent.toolbox.allNames.every(name => agent.toolbox.getAll(agent).some(def => def.name === name)), true)

  // 再切回 engineering：重新安装成功且不累积旧段/旧工具；重复事件不再重复注入。
  h.setPreset(agent, 'engineering')
  await h.handlers['agent-preset/selected']('s-cycle', 'engineering')
  assert.equal(agent.sections.length, 1)
  assert.equal(agent.toolbox.own.filter(d => d.name === 'dispatch').length, 1)
  assert.equal(agent.toolbox.own.filter(d => d.name === 'record_intent').length, 1)
  assert.equal(h.trace().filter(e => e.kind === 'agent-injected').length, 2)
  await h.handlers['agent-preset/selected']('s-cycle', 'engineering')
  assert.equal(agent.sections.length, 1)
  assert.equal(h.trace().filter(e => e.kind === 'agent-injected').length, 2)
  // 普通会话选择 engineering 不会污染其他 agent；缺失 agent 安全返回。
  const other = h.makeAgent({ id: 's-other', preset: 'standard' })
  await h.emitCreated(other)
  assert.equal(other.sections.length, 0)
  assert.equal(toolNamed(other, 'dispatch'), undefined)
})

// ===== 10) 组长不得亲自执行：dispatch 在场时剥离执行工具与执行型正文 =====================

test('带 dispatch 的组长：只保留协作工具；编码/查阅类执行标签不授予本人，但仍可向下派发', async () => {
  const h = makeHarness()
  const main = h.makeAgent({ preset: 'engineering' })
  await h.emitCreated(main)
  // 父派一个同时写了「派发子代理」与执行标签「查阅项目」的组长。
  const made = await toolNamed(main, 'dispatch').execute(
    { tags: ['派发子代理', '查阅项目'], task: '分组并推进查阅' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(made.content[0].text, /JOB-0001 已启动/)
  const leader = h.makeAgent({ id: h.starts[0].childId, preset: 'engineering-worker', parentSession: main.id })
  await h.emitCreated(leader)

  // 6 个协作工具 + 自有 dispatch；glob/grep/read 不应授予组长本人。
  assert.deepEqual([...leader.toolbox.allowed].sort(), [
    'interrupt_agent', 'list_agents', 'list_subagent_models', 'send_message', 'wait_agent', 'ask_user_question',
  ].filter(n => n !== 'ask_user_question').sort())
  assert.ok(toolNamed(leader, 'dispatch'))
  assert.equal(toolNamed(leader, 'record_intent'), undefined)
  for (const denied of ['glob', 'grep', 'read', 'edit', 'write', 'pwsh']) {
    assert.equal(leader.toolbox.allowed.includes(denied), false, `${denied} 不应授予组长`)
  }
  assert.match(leader.sections[0].text, /组织子代理/)
  assert.doesNotMatch(leader.sections[0].text, /只读查阅项目/, '执行型能力正文不应进入组长系统段')
  const leaderTrace = h.trace().filter(e => e.kind === 'agent-injected' && e.agentId === leader.id).at(-1)
  assert.equal(leaderTrace.leaderMode, true)
  assert.deepEqual(leaderTrace.withheldTags, ['查阅项目'])
  // dispatch 菜单仍列出「查阅项目」可用，组长可以把它派给下级。
  const menu = toolNamed(leader, 'dispatch').description
  assert.match(menu, /查阅项目（工具：glob、grep、read）/)

  // 组长把查阅项目派给叶子执行者：叶子才获得执行工具与能力正文。
  const leafMade = await toolNamed(leader, 'dispatch').execute(
    { tags: ['查阅项目'], task: '查项目文件' },
    { agent: leader, signal: new AbortController().signal },
  )
  assert.match(leafMade.content[0].text, /已启动/)
  const leaf = h.makeAgent({ id: h.starts[1].childId, preset: 'engineering-worker', parentSession: leader.id })
  await h.emitCreated(leaf)
  assert.deepEqual([...leaf.toolbox.allowed].sort(), ['glob', 'grep', 'read'])
  assert.match(leaf.sections[0].text, /只读查阅项目/)
})

// ===== 11) 原生 CAD 工具固定装配与写边界 ======================================
const swTools = ['sw_status', 'sw_run', 'sw_verify', 'sw_section']
const nativeTools = [...swTools, 'read', 'write', 'edit', 'read_image']
const projectPrompts = process.env.DSH_TEST_PROMPTS_DIR ?? new URL('../../../工程提示词/', import.meta.url)

test('项目的 SW 原生工程起单即装齐八个工具，主控只读文本和图像', {
  skip: !existsSync(projectPrompts) && '独立插件未附项目提示词',
}, async () => {
  const { fileURLToPath } = await import('node:url')
  const promptsDir = typeof projectPrompts === 'string' ? projectPrompts : fileURLToPath(projectPrompts)
  const scope = [...HOST_TOOLS, ...swTools]
  const h = makeHarness({ promptsDir, workerScopeTools: scope })
  const main = h.makeAgent({ preset: 'engineering' })
  await h.emitCreated(main)
  const dispatch = toolNamed(main, 'dispatch')
  assert.match(dispatch.description, /SW 原生工程（工具：sw_status、sw_run、sw_verify、sw_section、read、write、edit、read_image）/)
  assert.doesNotMatch(dispatch.description, /mcp__sw__|SW 建模|SW 装配体|运动与干涉|草稿备料|待接通/)
  assert.ok(main.toolbox.allowed.includes('read_image'))
  assert.ok(!main.toolbox.allowed.some(n => swTools.includes(n) || ['pwsh','write','edit'].includes(n)))
  const result = await dispatch.execute({ tags: ['机械结构设计', 'SW 原生工程', '读图'], task: '原生试装' }, { agent: main })
  assert.match(result.content[0].text, /已启动/)
  const id = h.starts[0].childId
  const worker = h.makeAgent({ id, preset: 'engineering-worker', parentSession: main.id, allNames: scope })
  await h.emitCreated(worker)
  assert.deepEqual([...worker.toolbox.allowed].sort(), [...nativeTools].sort())
  assert.match(worker.sections[0].text, /SwSdk/)
  assert.doesNotMatch(worker.sections[0].text, /catalog|按需激活/)
  h.handlers['agent/disposed']({ agent: worker })
  assert.equal(worker.toolbox.allowed, null)
  assert.equal(worker.toolbox.guards.length, 0)
})

test('CAD 写入守卫拦截冻结目录、绝对路径、穿越与越权宿主调用，恢复后仍生效', async () => {
  const {workspace} = await import('../src/modules/sw-runner/paths.js')
  const scope = [...HOST_TOOLS, ...swTools]
  const h = makeHarness({ workerScopeTools: scope, projectDir:workspace, leakedTools:['pwsh','cua_run_code'] })
  const main = h.makeAgent({ preset: 'engineering' })
  await h.emitCreated(main)
  await toolNamed(main,'dispatch').execute({ tags:['SW 原生工程'], task:'保存机构' }, {agent:main})
  const id=h.starts[0].childId
  for (let i=0;i<2;i++) {
    const worker=h.makeAgent({ id, preset:'engineering-worker', parentSession:main.id, allNames:scope })
    await h.emitCreated(worker)
    const guard = (name,file_path) => worker.toolbox.guards[0]({agent:worker,name,arguments:{file_path}})
    for(const tool of swTools) assert.equal(guard(tool),undefined)
    for(const tool of ['pwsh','apply_patch','cua_run_code']) assert.ok(guard(tool))
    for(const tool of ['write','edit']) {
      for(const path of ['机构/试样.cs','机构/params.json','机构/说明.md']) assert.equal(guard(tool,path),undefined)
      for(const path of ['dsh插件/SwVerify.cs','机构/../工程提示词/agent.md','竹序-SW/原型/Z1/脚本.cs',
          '竹序-SW/reports/v2-z1.draftboard','机构/任意.ps1','../外部.cs',join(workspace,'DSH插件','tool.cs')]) {
        assert.ok(guard(tool,path),path)
        const result=await h.handlers['tools/pre-execute']({agent:worker,name:tool,arguments:{file_path:path}},()=>({kind:'allow'}))
        assert.equal(result.kind,'deny',path)
      }
    }
    h.handlers['agent/disposed']({agent:worker})
  }
})

test('草稿可以读基线和分支，直接改基线、导出至冻结目录或调旧 SW 均拦截', async () => {
  const {workspace} = await import('../src/modules/sw-runner/paths.js')
  const promptsDir=mkdtempSync(join(TMP_BASE,'layout-'))
  writeFileSync(join(promptsDir,'agent.md'), AGENT_MD)
  const tags='### 草稿布局\n\n> `draft` `draft_patch` `draft_peek` `draft_export`\n\n分支比选。\n\n'
  writeFileSync(join(promptsDir,'公共提示词.md'),LIBRARY.replace('## 待接通',tags+'## 待接通'))
  const scope=[...HOST_TOOLS,'draft','draft_patch','draft_peek','draft_export']
  const h=makeHarness({promptsDir,workerScopeTools:scope,projectDir:workspace})
  const main=h.makeAgent({preset:'engineering'})
  await h.emitCreated(main)
  await toolNamed(main,'dispatch').execute({tags:['草稿布局'],task:'比较布局'},{agent:main})
  const worker=h.makeAgent({id:h.starts[0].childId,preset:'engineering-worker',parentSession:main.id,allNames:scope})
  await h.emitCreated(worker)
  const board='竹序-SW/reports/v2-z1.draftboard'
  const branch={board,format:'draftboard',dir:'机构',name:'新布局'}
  for (const [name,args,allowed] of [
    ['draft_peek',{board},true], ['draft',{board:'test'},true], ['draft_patch',{board:'机构/新布局.draftboard'},true],
    ['draft',{board},false], ['draft_patch',{board},false], ['draft_export',branch,true],
    ['draft_export',{...branch,dir:'竹序-SW/reports',name:'v2-z1'},false],
    ['draft_export',{...branch,dir:'工程提示词'},false], ['draft_export',{board,solidworks:true},false],
    ['draft_export',{board,name:'../../dsh插件/file'},false],
  ]) {
    const exec={agent:worker,name,arguments:args}
    assert.equal(!worker.toolbox.guards[0](exec),allowed,JSON.stringify(args))
    assert.equal((await h.handlers['tools/pre-execute'](exec,()=>({kind:'allow'}))).kind,allowed?'allow':'deny')
  }
})

test('四个原生工具逐一与 pwsh、编码标签互斥，工具缺失时拒绝部分装配', async () => {
  const promptsDir=mkdtempSync(join(TMP_BASE,'native-'))
  const tags=swTools.map(n=>'### '+n+'\n\n> `'+n+'`\n\n原生读数。\n').join('\n')
  const source=LIBRARY.replace('## 能力','## 能力\n\n'+tags+'\n### 编码\n\n> `edit`\n\n修改。\n\n### 终端\n\n> `pwsh`\n\n运行。\n')
  writeFileSync(join(promptsDir,'公共提示词.md'),source)
  writeFileSync(join(promptsDir,'agent.md'),AGENT_MD)
  const h=makeHarness({promptsDir,workerScopeTools:[...HOST_TOOLS,...swTools]})
  const root=h.makeAgent({preset:'engineering'})
  await h.emitCreated(root)
  for(const sw of swTools)for(const other of ['编码','终端']) {
    const result=await toolNamed(root,'dispatch').execute({tags:[sw,other],task:'互斥检查'},{agent:root})
    assert.match(result.content[0].text,/互斥/)
  }
  assert.equal(h.starts.length,0)
  const missing=makeHarness({workerScopeTools:[...HOST_TOOLS,...swTools.slice(1)]})
  const main=missing.makeAgent({preset:'engineering'})
  await missing.emitCreated(main)
  assert.match(toolNamed(main,'dispatch').description,/SW 原生工程（不可用：缺 sw_status/)
})

// ===== 12) 浏览器资源误判：cua_run_code 不等于浏览器页面工具 =============================

test('选型资源：cua_run_code 不命中浏览器；无真实页面工具时不可派，有 playwright 页面工具时才可用', async () => {
  const tools = [...HOST_TOOLS, 'cua_run_code']
  const h = makeHarness({ hostTools: tools, workerScopeTools: tools })
  const main = h.makeAgent({ preset: 'engineering' })
  await h.emitCreated(main)
  const desc = toolNamed(main, 'dispatch').description
  assert.match(desc, /浏览器选型（不可用：缺 浏览器/)
  const rejected = await toolNamed(main, 'dispatch').execute(
    { tags: ['浏览器选型'], task: '查选型' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(rejected.content[0].text, /未启动（error）｜能力标签「浏览器选型」当前不可用：缺少 浏览器/)
  assert.equal(h.starts.length, 0)

  const tools2 = [...tools, 'mcp__playwright__browser_navigate']
  const h2 = makeHarness({ hostTools: tools2, workerScopeTools: tools2 })
  const main2 = h2.makeAgent({ preset: 'engineering' })
  await h2.emitCreated(main2)
  const desc2 = toolNamed(main2, 'dispatch').description
  assert.match(desc2, /浏览器选型（工具：web_search、web_fetch、mcp__playwright__browser_navigate）/)
})

// ===== 13) 自身层工具泄漏：CUA 子作用域注册的 cua_run_code 必须被角色工具根挡住 =========

test('角色工具根：主控/组长/执行者的可见工具均不含 cua_run_code，切回普通预设恢复宿主全集', async () => {
  const h = makeHarness({ workerScopeTools: null, leakedTools: ['cua_run_code'] })
  const guardOf = (agent, name) => {
    let denial
    for (const guard of agent.toolbox.guards) denial = guard({ agent, name, arguments: {} }) ?? denial
    return denial
  }
  const visibleNames = agent => agent.toolbox.getAll(agent).map(def => def.name).sort()

  // 主控直读文本与图像，执行工具仍受角色根约束。
  const main = h.makeAgent({ id: 's-root-main', preset: 'engineering' })
  await h.emitCreated(main)
  assert.deepEqual(visibleNames(main), [
    'ask_user_question', 'dispatch', 'interrupt_agent', 'list_agents', 'list_subagent_models', 'read', 'read_image', 'record_intent', 'send_message', 'wait_agent',
  ])
  assert.equal(guardOf(main, 'read_image'), undefined)
  assert.doesNotMatch(toolNamed(main, 'dispatch').description, /可引用项目文件|node_modules|\.git\//)
  for (const notDirect of ['write', 'edit', 'pwsh', 'glob', 'grep', 'subagent', 'workflow']) {
    assert.equal(visibleNames(main).includes(notDirect), false, `主控不应直接获得执行工具 ${notDirect}`)
  }
  assert.equal(main.toolbox.allowed.includes('cua_run_code'), false)
  const mainTrace = h.trace().filter(e => e.kind === 'agent-injected' && e.agentId === main.id).at(-1)
  assert.equal(mainTrace.visibleAfter.includes('cua_run_code'), false)
  assert.deepEqual(mainTrace.directTools, ['read', 'read_image'])
  assert.equal(mainTrace.roleToolRoot.installed, true)
  assert.equal(mainTrace.roleToolRoot.error, null)
  assert.equal(mainTrace.roleToolGuard.installed, true)
  assert.equal(mainTrace.roleToolGuard.error, null)
  assert.match(guardOf(main, 'cua_run_code'), /工程角色边界/)
  assert.equal(guardOf(main, 'read'), undefined, '主控直读 read 不应被角色守卫拦下')
  assert.equal(guardOf(main, 'dispatch'), undefined, '允许的工具不受守卫影响')
  assert.equal(main.toolbox.guards.every(guard => guard({ agent: { id: 'other' }, name: 'cua_run_code', arguments: {} }) === undefined), true, '守卫不得误伤其他 Agent')

  // 组长只拿协作面 + dispatch；执行标签派给叶子，叶子只拿 glob/grep/read，均看不到 cua_run_code 也调用不了。
  const leaderMade = await toolNamed(main, 'dispatch').execute(
    { tags: ['派发子代理', '查阅项目'], task: '组织查阅' },
    { agent: main, signal: new AbortController().signal },
  )
  assert.match(leaderMade.content[0].text, /已启动/)
  const leader = h.makeAgent({ id: h.starts[0].childId, preset: 'engineering-worker', parentSession: main.id })
  await h.emitCreated(leader)
  assert.deepEqual(visibleNames(leader), ['dispatch', 'interrupt_agent', 'list_agents', 'list_subagent_models', 'send_message', 'wait_agent'])
  assert.match(guardOf(leader, 'cua_run_code'), /工程角色边界/)
  const leafMade = await toolNamed(leader, 'dispatch').execute(
    { tags: ['查阅项目'], task: '只读查阅' },
    { agent: leader, signal: new AbortController().signal },
  )
  assert.match(leafMade.content[0].text, /已启动/)
  const leaf = h.makeAgent({ id: h.starts[1].childId, preset: 'engineering-worker', parentSession: leader.id })
  await h.emitCreated(leaf)
  assert.deepEqual(visibleNames(leaf), ['glob', 'grep', 'read'])
  assert.match(guardOf(leaf, 'cua_run_code'), /工程角色边界/)

  // 主控切回普通预设：根/守卫撤销后，普通会话自身层 cua_run_code 重新可见（证明过滤只在本角色生命周期内生效）。
  h.setPreset(main, 'standard')
  await h.handlers['agent-preset/selected'](main.id, 'standard')
  assert.ok(visibleNames(main).includes('cua_run_code'))
  assert.equal(guardOf(main, 'cua_run_code'), undefined)
  assert.equal(visibleNames(main).includes('dispatch'), false)
})
test('按子代理的模型查询 web 工具，尚未创建子会话时也能派发，未就绪时只拒绝相关任务', async () => {
  const queried = []
  const web = { searchReady: async provider => { queried.push(provider); return true }, fetchReady: async () => true }
  const h = makeHarness({ workerScopeTools: WORKER_SCOPE_TOOLS.filter(t => !t.startsWith('web_')), web, applyConfig: { routeWeb: true } })
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  const dispatch = toolNamed(main, 'dispatch')
  const ask = { tags: ['搜索'], task: '找官网' }
  assert.match(dispatch.description, /搜索（工具：web_search、web_fetch）/)
  const result = await dispatch.execute(ask, { agent: main })
  assert.match(result.content[0].text, /已启动/)
  assert.deepEqual(queried, ['dsh-opencode-go'])
  assert.deepEqual(listOrders()[0].plannedTools, ['web_search','web_fetch'])
  web.searchReady = async () => false
  const partial = await dispatch.execute({ jobs:[ask, {tags:['快速复核'],task:'复核结果'}] }, { agent: main })
  assert.match(partial.content[0].text, /缺少 web_search/)
  assert.equal(h.starts.length, 2)
})

test('组长派单菜单只列本单可转交的原文编号，不枚举项目文件', async () => {
  const h = makeHarness({ workerScopeTools: WORKER_SCOPE_TOOLS })
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  await toolNamed(main,'dispatch').execute({tags:['派发子代理'],task:'组织小组', refs:['U1']}, {agent:main})
  const group = h.makeAgent({id:h.starts[0].childId,preset:'engineering-worker',parentSession:main.id})
  await h.emitCreated(group)
  const menu = toolNamed(group,'dispatch').description
  assert.match(menu, /可转交上级原文 U1/)
  assert.doesNotMatch(menu, /F:|I1|Ulast/)
})

test('热重载新实例抢先接管同一个 agent，旧实例的卸载不会撤掉新注入', async () => {
  const h=makeHarness({workerScopeTools:WORKER_SCOPE_TOOLS})
  const agent=h.makeAgent({events:mainEvents})
  await h.emitCreated(agent)
  const oldDispose=h.handlers.dispose
  const next=makeHarness({workerScopeTools:WORKER_SCOPE_TOOLS})
  await next.emitCreated(agent)
  oldDispose()
  assert.equal(agent.sections.length,1)
  assert.equal(agent.toolbox.own.filter(tool=>tool.name==='dispatch').length,1)
  next.handlers.dispose()
  assert.equal(agent.sections.length,0)
  assert.equal(agent.toolbox.guards.length,0)
  assert.equal(agent.toolbox.allowed,null)
})
test('注入中途失败也会完整释放已注册的权限与段落', async () => {
  const h=makeHarness({workerScopeTools:WORKER_SCOPE_TOOLS})
  const agent=h.makeAgent({events:mainEvents})
  agent.ctx.tools.register=()=>{throw Error('simulated register failure')}
  await assert.rejects(h.emitCreated(agent),/simulated register failure/)
  assert.equal(agent.sections.length,0)
  assert.equal(agent.toolbox.allowed,null)
  assert.equal(agent.toolbox.guards.length,0)
  assert.equal(h.suppressCalls.length,0)
})

test('headless 根会话采用其选中预设或默认值，普通会话和子会话保持独立', async () => {
  const h = makeHarness({ workerScopeTools: WORKER_SCOPE_TOOLS })
  for (const [id, headless, current, parentSession, expected] of [
    ['cli', true, null, null, true],
    ['cli-standard', true, 'standard', null, false],
    ['desktop', false, null, null, false],
    ['nested', true, null, 'cli', false],
  ]) {
    const agent = h.makeAgent({ id, parentSession, events: mainEvents })
    h.setPreset(agent, null)
    const original = agent.ctx.get
    agent.ctx.get = name => {
      if (name === 'headlessStartup') return headless ? {} : undefined
      if (name === 'agentPresets') return { ...original(name), defaultId: 'engineering', presetForSession: () => current }
      return original(name)
    }
    await h.emitCreated(agent)
    assert.equal(Boolean(toolNamed(agent, 'dispatch')), expected, id)
  }
})

test('批量派发并发启动，慢单与拒绝项保持输入顺序', async () => {
  const h = makeHarness()
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  let resume
  const first = new Promise(resolve => { resume = resolve })
  const started = []
  const activate = h.ctx.subagents.startActivation
  h.ctx.subagents.startActivation = async spec => {
    started.push([spec.label, spec.name])
    if (spec.name === 'guide-fit') await first
    return activate(spec)
  }
  const batch = toolNamed(main, 'dispatch').execute({ jobs: [
    { name:'guide-fit', label:'导套配合', tags:['快速复核'], task:'慢启动' },
    { tags:['未知能力'], task:'拒绝' },
    { name:'guide-fit', label:'轴肩配合', tags:['快速复核'], task:'立即启动' },
  ] }, { agent:main, signal:new AbortController().signal })
  await new Promise(resolve => setImmediate(resolve))
  const beforeRelease = [...started]
  resume()
  const result = await batch
  assert.deepEqual(beforeRelease, [['导套配合','guide-fit'],['轴肩配合','guide-fit-a']])
  assert.match(result.content[0].text, /JOB-0001 已启动「导套配合」.*JOB-0002 未启动.*JOB-0003 已启动「轴肩配合」/s)
  assert.equal(h.starts.length,2)
})

test('CAD 专用标签与编码脚本标签互斥，拒绝同单混挂；CAD+只读或纯编码照常放行', async () => {
  const fx = mkdtempSync(join(tmpdir(), 'dispatch-mutex-'))
  try {
    writeFileSync(join(fx, 'agent.md'), AGENT_MD, 'utf8')
    writeFileSync(join(fx, '公共提示词.md'), [
      '# 公共提示词', '', '## 能力', '',
      '### 与用户沟通', '', '> `ask_user_question`', '', '沟通。', '',
      '### 派发子代理', '', '> `dispatch` `list_agents` `send_message` `wait_agent` `interrupt_agent` `list_subagent_models`', '', '派发。', '',
      '### 查阅项目', '', '> `glob` `grep` `read`', '', '只读。', '',
      '### 编码', '', '> `glob` `grep` `read` `edit` `write` `pwsh`', '', '编码。', '',
      '### 草稿布局', '', '> `draft_mech` `draft` `draft_peek` `draft_order`', '', '草稿。', '',
      '### SW 原生工程', '', '> `sw_status` `sw_run` `sw_verify` `sw_section` `read` `write` `edit` `read_image`', '', '装配体。', '',
    ].join('\n'), 'utf8')
    const h = makeHarness({
      promptsDir: fx,
      workerScopeTools: [
        ...WORKER_SCOPE_TOOLS,
        'edit', 'write', 'pwsh',
        'draft', 'draft_mech', 'draft_peek', 'draft_order',
        ...swTools, 'read_image',
      ],
    })
    const main = h.makeAgent({ events: mainEvents })
    await h.emitCreated(main)
    const dispatch = toolNamed(main, 'dispatch')

    const mixedSw = await dispatch.execute(
      { tags: ['SW 原生工程', '编码'], task: '试图混挂脚本权限做装配' },
      { agent: main, signal: new AbortController().signal },
    )
    assert.match(mixedSw.content[0].text, /未启动（error）.*互斥/)
    assert.equal(h.starts.length, 0, 'SW 与编码混挂不得创建子会话')

    const mixedDraft = await dispatch.execute(
      { tags: ['草稿布局', '编码'], task: '试图混挂脚本权限做草稿' },
      { agent: main, signal: new AbortController().signal },
    )
    assert.match(mixedDraft.content[0].text, /未启动（error）.*互斥/)
    assert.equal(h.starts.length, 0, '草稿与编码混挂不得创建子会话')

    const allowedSwRead = await dispatch.execute(
      { tags: ['SW 原生工程', '查阅项目'], task: '只读查参数并用 SW 插件装配' },
      { agent: main, signal: new AbortController().signal },
    )
    assert.match(allowedSwRead.content[0].text, /已启动/)
    assert.equal(h.starts.length, 1)

    const pureCode = await dispatch.execute(
      { tags: ['编码'], task: '单独派单修复插件代码' },
      { agent: main, signal: new AbortController().signal },
    )
    assert.match(pureCode.content[0].text, /已启动/)
    assert.equal(h.starts.length, 2)
  } finally {
    rmSync(fx, { recursive: true, force: true })
  }
})

test('tool-guard 限制单次 wait_agent 不超过 120000 ms，避免底层会话 180 秒断链冷重放', async () => {
  const h = makeHarness()
  const main = h.makeAgent({ events: mainEvents })
  await h.emitCreated(main)
  const guard = main.toolbox.guards[0]
  assert.ok(typeof guard === 'function')
  const blocked = guard({ agent: main, name: 'wait_agent', arguments: { timeout_ms: 600000 } })
  assert.match(String(blocked || ''), /120000/)
  const ok120 = guard({ agent: main, name: 'wait_agent', arguments: { timeout_ms: 120000 } })
  assert.equal(ok120, undefined)
  const okDefault = guard({ agent: main, name: 'wait_agent', arguments: {} })
  assert.equal(okDefault, undefined)
})
