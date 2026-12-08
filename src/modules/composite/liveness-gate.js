/**
 * 子代理活性探针（agent_health）与 0-token 确定性验收门禁（verify_deliverable）。
 *
 * - agent_health：通过 sessionQuery.readSession + 产物 mtime/字节 判断在跑子代理是
 *   progressing（禁止误杀）还是 looping / thinking_runaway / failed_infra / stalled；
 * - verify_deliverable：纯确定性检查文件存在、大小、SHA256 与 spec.json reopened/interference，
 *   并给出 accept / bounce_same_child / escalate_neon / decision_packet 下一步建议。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  cwdOf,
  getSharedState,
  makeToolOutput,
  safeGetService,
} from './shared-state.js'

const INFRA_ERROR_RE = /\b(?:429|401|403)\b|Connection error|Request timed out|overloaded|ACCOUNT_QUOTA|TRANSPORT/i
const DEFAULT_STALL_SEC = 180

function sha256Prefix(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex').slice(0, 12)
}

/** 根据会话事件流 + 监视文件路径 mtime 做纯确定性活性分级。 */
export function classifyHealth({
  events = [],
  nowMs = Date.now(),
  watchPaths = [],
  stallSec = DEFAULT_STALL_SEC,
  running = true,
  pendingInput = null,
} = {}) {
  const stallMs = Math.max(10, Number(stallSec) || DEFAULT_STALL_SEC) * 1000
  let lastEventAt = 0
  let lastToolAt = 0
  let lastToolName = ''
  let lastError = ''
  let stopKind = ''
  const recentToolFailures = []

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const t = Number(event.time) || 0
    if (t > lastEventAt) lastEventAt = t

    if (event.type === 'assistant/message') {
      const calls = Array.isArray(event.data?.toolCalls) ? event.data.toolCalls : []
      if (calls.length > 0) {
        if (t > lastToolAt) lastToolAt = t
        lastToolName = String(calls[calls.length - 1]?.name || '')
      }
      if (event.data?.error) lastError = String(event.data.error)
    } else if (event.type === 'tool/call') {
      if (t > lastToolAt) lastToolAt = t
      lastToolName = String(event.data?.name ?? event.data?.toolName ?? lastToolName)
    } else if (event.type === 'tool/result') {
      if (t > lastToolAt) lastToolAt = t
      const name = String(event.data?.name ?? event.data?.toolName ?? '')
      if (name) lastToolName = name
      const isErr = event.data?.isError === true || event.data?.ok === false || event.data?.error !== undefined
      if (isErr) {
        const msg = String(event.data?.error ?? event.data?.message ?? '').slice(0, 80)
        recentToolFailures.push(`${name}:${msg}`)
      } else {
        recentToolFailures.length = 0
      }
    } else if (event.type === 'turn/end') {
      stopKind = String(event.data?.reason?.kind ?? event.data?.stopKind ?? '')
      if (event.data?.reason?.error || event.data?.error) {
        lastError = String(event.data?.reason?.error ?? event.data?.error)
      }
    }
  }

  if (pendingInput && (Array.isArray(pendingInput) ? pendingInput.length > 0 : Boolean(pendingInput))) {
    return {
      ok: true,
      state: 'waiting_input',
      canKill: false,
      lastToolName,
      evidence: '子代理正在等待人工审批或提问回答。',
      recommendation: '读取待回答提问并处理，不要直接强杀。',
    }
  }

  if (lastError && INFRA_ERROR_RE.test(lastError)) {
    return {
      ok: true,
      state: 'failed_infra',
      canKill: false,
      lastToolName,
      error: lastError,
      evidence: `检测到基础设施/额度报错: ${lastError}`,
      recommendation: '停止同类派工，向用户报告基础设施/额度报错。',
    }
  }

  if (recentToolFailures.length >= 3) {
    const tail3 = recentToolFailures.slice(-3)
    if (tail3.every((x) => x === tail3[0])) {
      return {
        ok: true,
        state: 'looping',
        canKill: true,
        lastToolName,
        evidence: `连续 3 次同款工具报错: ${tail3[0]}`,
        recommendation: '子代理陷入死循环，可 interrupt_agent 并带着报错分析重开。',
      }
    }
  }

  let freshestMtime = 0
  let freshestPath = ''
  for (const p of Array.isArray(watchPaths) ? watchPaths : []) {
    try {
      const st = fs.statSync(p)
      if (st.mtimeMs > freshestMtime) {
        freshestMtime = st.mtimeMs
        freshestPath = p
      }
    } catch {
      /* ignore missing file */
    }
  }

  if (!running && stopKind === 'completed') {
    return {
      ok: true,
      state: 'completed',
      canKill: false,
      lastToolName,
      freshestPath,
      evidence: '子代理已完成当前轮。',
      recommendation: '调用 verify_deliverable 验收产物。',
    }
  }

  const recentArtifact = freshestMtime > 0 && nowMs - freshestMtime < stallMs
  const recentTool = lastToolAt > 0 && nowMs - lastToolAt < stallMs
  if (recentArtifact || recentTool) {
    return {
      ok: true,
      state: 'progressing',
      canKill: false,
      lastToolName,
      freshestPath,
      ageSec: Math.round((nowMs - Math.max(freshestMtime, lastToolAt)) / 1000),
      evidence: recentArtifact
        ? `产物 ${freshestPath} 刚更新，子代理正在推进。`
        : `最近工具调用 ${lastToolName || 'tool'} 仍在活跃窗口内。`,
      recommendation: '禁止 interrupt_agent！继续等待或先读现有产物。',
    }
  }

  if (running && lastToolAt === 0 && !recentArtifact && (lastEventAt === 0 || nowMs - lastEventAt >= stallMs)) {
    return {
      ok: true,
      state: 'thinking_runaway',
      canKill: true,
      ageSec: lastEventAt > 0 ? Math.round((nowMs - lastEventAt) / 1000) : Math.round(stallMs / 1000),
      evidence: `运行中但超过 ${Math.round(stallMs / 1000)}s 无工具调用且无产物更新，疑似长考失控。`,
      recommendation: '可 interrupt_agent 并收敛任务切片或提示词范围。',
    }
  }

  return {
    ok: true,
    state: 'stalled',
    canKill: true,
    lastToolName,
    ageSec: lastEventAt > 0 ? Math.round((nowMs - lastEventAt) / 1000) : undefined,
    evidence: `超过 ${Math.round(stallMs / 1000)}s 无工具调用与文件变化。`,
    recommendation: '先看已有文件与日志再决定 send_message 提醒或重派。',
  }
}

/** 0-token 确定性验收门禁。 */
export function verifyDeliverable({
  requiredFiles = [],
  baseDir = process.cwd(),
  specPath = '',
  itemId = '',
  checkReopened = false,
  maxInterference = 0,
  minBytes = 1,
  strikeCount = 0,
} = {}) {
  const checks = []
  const failures = []

  for (const relOrAbs of Array.isArray(requiredFiles) ? requiredFiles : []) {
    const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(baseDir, relOrAbs)
    if (!fs.existsSync(abs)) {
      failures.push(`缺少必填产物文件: ${abs}`)
      checks.push({ file: abs, exists: false })
      continue
    }
    const stat = fs.statSync(abs)
    if (stat.size < minBytes) {
      failures.push(`产物文件过小/为空 (${stat.size}B < ${minBytes}B): ${abs}`)
      checks.push({ file: abs, exists: true, bytes: stat.size, ok: false })
      continue
    }
    checks.push({
      file: abs,
      exists: true,
      bytes: stat.size,
      mtime: new Date(stat.mtimeMs).toISOString(),
      sha256: sha256Prefix(abs),
      ok: true,
    })
  }

  if (specPath && itemId) {
    const absSpec = path.isAbsolute(specPath) ? specPath : path.resolve(baseDir, specPath)
    if (!fs.existsSync(absSpec)) {
      failures.push(`找不到 spec.json: ${absSpec}`)
    } else {
      try {
        const spec = JSON.parse(fs.readFileSync(absSpec, 'utf8'))
        const part = (spec.parts || []).find((p) => p.id === itemId)
        const asm = (spec.assemblies || []).find((a) => a.id === itemId)
        const holder = part ? part.cad : asm
        if (!holder) {
          failures.push(`spec.json 中找不到条目 ${itemId}`)
        } else {
          if (checkReopened && holder.verify?.reopened !== true) {
            failures.push(`${itemId} 缺少关闭重开回读证据 (verify.reopened !== true)`)
          }
          const interference = holder.verify?.interference_mm3
          if (typeof interference === 'number' && interference > maxInterference) {
            failures.push(`${itemId} 干涉体积 ${interference} mm^3 > 允许上限 ${maxInterference}`)
          }
          checks.push({
            itemId,
            status: holder.status,
            reopened: holder.verify?.reopened ?? false,
            interference_mm3: interference ?? null,
          })
        }
      } catch (err) {
        failures.push(`解析 spec.json 失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  const ok = failures.length === 0
  let suggestedAction = 'accept'
  if (!ok) {
    if (strikeCount >= 3) suggestedAction = 'decision_packet'
    else if (strikeCount >= 2) suggestedAction = 'escalate_neon'
    else suggestedAction = 'bounce_same_child'
  }

  return { ok, checks, failures, suggestedAction }
}

export function registerLivenessAndGateTools(ctx, { role, dataDir, shared }) {
  const disposers = []
  const state = shared ?? getSharedState(dataDir)
  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return () => {}

  const whenHealth =
    role === 'lead'
      ? undefined
      : ({ agent }) => state.capabilityEnabled(agent?.session?.id, role, 'health')

  const whenVerify =
    role === 'lead'
      ? undefined
      : ({ agent }) => state.capabilityEnabled(agent?.session?.id, role, 'verify')

  disposers.push(
    tools.register(
      {
        name: 'agent_health',
        description:
          '探测在跑子代理活性（读取最近事件与产物 mtime）：判断 progressing（严禁打断）/ looping / thinking_runaway / failed_infra / waiting_input / stalled。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', description: '目标子代理 sessionId。' },
            agent: { type: 'string', description: '或目标子代理名字（来自 list_agents）。' },
            watchPaths: { type: 'array', items: { type: 'string' }, description: '关注的输出文件路径清单，用于检查 mtime。' },
            stallSec: { type: 'number', description: '停滞判定秒数（默认 180）。' },
          },
        },
        output: makeToolOutput(
          {
            ok: { type: 'boolean' },
            state: { type: 'string' },
            canKill: { type: 'boolean' },
            evidence: { type: 'string' },
            recommendation: { type: 'string' },
          },
          (v) => `[${v?.state ?? 'unknown'}] canKill=${v?.canKill} — ${v?.evidence || ''} (${v?.recommendation || ''})`,
        ),
        isConcurrencySafe: () => true,
        timeoutMs: 10000,
        async execute(args, exec) {
          let targetSessionId = typeof args?.sessionId === 'string' ? args.sessionId.trim() : ''
          let running = true
          const agentsSvc = safeGetService(ctx, 'agents')
          if (!targetSessionId && typeof args?.agent === 'string' && agentsSvc?.list) {
            for (const a of agentsSvc.list() || []) {
              if (a?.name === args.agent || a?.id === args.agent || a?.session?.id === args.agent) {
                targetSessionId = a?.session?.id || ''
                running = a?.status === 'running'
                break
              }
            }
          } else if (targetSessionId && agentsSvc?.list) {
            const matched = (agentsSvc.list() || []).find((a) => a?.session?.id === targetSessionId)
            if (matched) running = matched.status === 'running'
          }

          let events = []
          const query = safeGetService(ctx, 'sessionQuery')
          if (targetSessionId && query && typeof query.readSession === 'function') {
            try {
              const snap = await query.readSession(targetSessionId)
              if (Array.isArray(snap?.events)) events = snap.events
            } catch {
              /* fallback to watchPaths */
            }
          }

          const cwd = await cwdOf(ctx, exec)
          const watchPaths = (Array.isArray(args?.watchPaths) ? args.watchPaths : []).map((p) =>
            path.isAbsolute(p) ? p : path.resolve(cwd, p),
          )
          return classifyHealth({
            events,
            watchPaths,
            stallSec: args?.stallSec,
            running,
          })
        },
      },
      whenHealth ? { when: whenHealth } : undefined,
    ),
  )

  disposers.push(
    tools.register(
      {
        name: 'verify_deliverable',
        description:
          '0-token 确定性产物门禁：核对必填文件存在性/非空/SHA256，以及 spec.json 的 reopened=true 与零干涉证据，返回 accept / bounce_same_child / escalate_neon / decision_packet。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            requiredFiles: { type: 'array', items: { type: 'string' }, description: '必须存在的输出文件清单。' },
            specPath: { type: 'string', description: '可选 spec.json 路径。' },
            itemId: { type: 'string', description: '可选 spec.json 中的零件/装配 ID。' },
            checkReopened: { type: 'boolean', description: '是否强校验 verify.reopened === true。' },
            maxInterference: { type: 'number', description: '允许的最大干涉体积 mm^3（默认 0）。' },
            minBytes: { type: 'number', description: '文件最小字节数（默认 1）。' },
            strikeCount: { type: 'number', description: '当前已累计失败次数，用于路由下一步建议。' },
          },
        },
        output: makeToolOutput(
          {
            ok: { type: 'boolean' },
            checks: { type: 'array', items: { type: 'object' } },
            failures: { type: 'array', items: { type: 'string' } },
            suggestedAction: { type: 'string' },
          },
          (v) =>
            v?.ok
              ? `验收通过 (${(v.checks ?? []).length} 项检查) -> ${v.suggestedAction}`
              : `验收未过 (${(v?.failures ?? []).length} 项): ${(v?.failures ?? []).join('; ')} -> 建议: ${v?.suggestedAction}`,
        ),
        isConcurrencySafe: () => true,
        timeoutMs: 10000,
        async execute(args, exec) {
          const cwd = await cwdOf(ctx, exec)
          const res = verifyDeliverable({
            ...(args || {}),
            baseDir: cwd,
          })
          if (res.ok && exec?.agent?.session?.id && (args?.requiredFiles?.length ?? 0) > 0) {
            state.markCheckpoint(exec.agent.session.id, 'verify_deliverable', args.requiredFiles)
          }
          return res
        },
      },
      whenVerify ? { when: whenVerify } : undefined,
    ),
  )

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

export default {
  classifyHealth,
  verifyDeliverable,
  registerLivenessAndGateTools,
}
