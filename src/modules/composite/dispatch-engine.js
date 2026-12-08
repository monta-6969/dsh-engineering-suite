/**
 * 工程派工协调器（写锁、单实例应用互斥、异构模型路由、父级注入单 Ticket 与可控下放）。
 *
 * - 路由策略：叶子节点默认 dsh-opencode-go/deepseek-v4.1-flash (high)；仅调度层/副手、
 *   高耦合复杂任务或经 2-strike 失败升级的任务（每根会话自动升级上限 3 次）才派给
 *   antigravity-acp/gemini-4-neon；达到上限则返回 Decision Packet 触发标识。
 * - 预设自动收束：
 *     · 只读任务 (`mode: 'ro'` 或不含 write/pwsh/eng/delegate) -> `composite-ro`（物理只读白板）
 *     · 通用可写/执行任务                                      -> `composite-blank`（可写白板）
 *     · 专业领域（sw-native / sw-assembly / freecad-draft / eplan / cordis）-> 显式 preset
 * - 父级动态注入：dispatch_plan 签发 `[COMPOSITE-TICKET: <taskId>]`，绑定 fragments、
 *   rolePrompt、capabilities 与 writeScope，子白板启动后动态装配提示词、工具可见性与 guard。
 */
import path from 'node:path'
import {
  MODEL_PROFILES,
  MUTEX_GROUPS,
  cwdOf,
  getSharedState,
  isPathInsideScopes,
  makeToolOutput,
  normalizeLockPath,
  safeGetService,
  sessionIdOf,
} from './shared-state.js'

export const MAX_AUTO_NEON_ESCALATIONS = 3
const WRITABLE_CAPABILITIES = new Set(['write', 'pwsh', 'eng', 'delegate', 'dispatch', 'all'])

const BOARD_SCOPE_RE = /^board:([A-Za-z0-9._-]+)$/i

function isBoardScope(scope) {
  return BOARD_SCOPE_RE.test(String(scope || '').trim())
}

function normalizeScopeEntry(scope, cwd) {
  const trimmed = String(scope || '').trim()
  if (BOARD_SCOPE_RE.test(trimmed)) return trimmed.toLowerCase()
  return normalizeLockPath(trimmed, cwd)
}

function resolveMutexGroup(preset, normalizedScopes = []) {
  const base = MUTEX_GROUPS.get(String(preset || '')) ?? null
  if (base) return base
  if (String(preset || '') === 'freecad-draft') {
    const hasIsolatedBoard = normalizedScopes.some((s) => BOARD_SCOPE_RE.test(s))
    return hasIsolatedBoard ? null : 'freecad-draft-root'
  }
  return null
}

function pathsOverlap(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function isExplicitNeonRequest(args = {}) {
  const model = String(args.model || '').toLowerCase()
  const provider = String(args.provider || '').toLowerCase()
  return model.includes('neon') || provider === 'antigravity-acp'
}

function rootSessionIdOf(ctx, exec, fallbackSessionId) {
  const subagents = safeGetService(ctx, 'subagents')
  const agent = exec?.agent
  if (subagents && agent && typeof subagents.rootOf === 'function') {
    try {
      const root = subagents.rootOf(agent)
      const sid = root?.session?.id ?? root?.id
      if (typeof sid === 'string' && sid.length > 0) return sid
    } catch {
      /* fallback below */
    }
  }
  return fallbackSessionId
}

export function createDispatchCoordinator(options = {}) {
  const shared = options.shared ?? getSharedState(options.dataDir)
  const ledger = options.ledger
  const maxEscalations =
    Number.isInteger(options.maxEscalations) && options.maxEscalations >= 0
      ? options.maxEscalations
      : MAX_AUTO_NEON_ESCALATIONS

  const checkConflicts = ({ lockId, preset, writeScopes }) => {
    const mutexGroup = resolveMutexGroup(preset, writeScopes)
    for (const active of shared.activeLocks.values()) {
      if (active.lockId === lockId) continue
      if (mutexGroup && active.mutexGroup === mutexGroup) {
        const extraHint =
          mutexGroup === 'freecad-draft-root'
            ? ' 若需并行画多块草稿，请在 writeScope 传不同独立子板标识（如 "board:box1" / "board:box2"）并在子代理指令中要求传 board + create:true。'
            : ''
        return {
          ok: false,
          code: 'MUTEX_BUSY',
          message: `单实例应用互斥锁 "${mutexGroup}" 正被 ${active.lockId} (${active.preset}) 占用；禁止并发启动第二个实例。${extraHint}`,
          conflictLockId: active.lockId,
        }
      }
      for (const reqPath of writeScopes) {
        for (const heldPath of active.writeScopes) {
          if (pathsOverlap(reqPath, heldPath)) {
            return {
              ok: false,
              code: 'WRITE_SCOPE_CONFLICT',
              message: `写入范围冲突：${reqPath} 与在跑任务 ${active.lockId} 的 ${heldPath} 重叠。`,
              conflictLockId: active.lockId,
            }
          }
        }
      }
    }
    return { ok: true, mutexGroup }
  }

  return {
    shared,

    resolveModel({ callerRole = 'lead', callerSessionId, rootSessionId, requestedModel = 'auto', strikeCount = 0 }) {
      const req = String(requestedModel || 'auto').toLowerCase()
      const canUseNeon = callerRole === 'lead' || shared.hasNeonGrant(callerSessionId)

      if (req === 'flash') {
        return { ok: true, route: MODEL_PROFILES.flash, escalated: false }
      }

      if (req === 'neon' || req === 'gemini-4-neon') {
        if (!canUseNeon) {
          return {
            ok: false,
            code: 'DELEGATION_DENIED',
            message: '非调度层的 Flash 白板无权自行升级派遣 gemini-4-neon；请直接报 BLOCKED 由调度层升级决策。',
          }
        }
        return { ok: true, route: MODEL_PROFILES.neon, escalated: false }
      }

      if (Number(strikeCount) >= 2) {
        if (!canUseNeon) {
          return {
            ok: false,
            code: 'DELEGATION_DENIED',
            message: '已累计 2 次质量失败但当前层无 Neon 升级授权，请返回 BLOCKED 交由调度层决定是否升级。',
          }
        }
        const used = shared.getEscalationCount(rootSessionId)
        if (used >= maxEscalations) {
          return {
            ok: false,
            code: 'ESCALATION_CAP',
            needsDecisionPacket: true,
            escalationsUsed: used,
            limit: maxEscalations,
            message: `本根会话自动升级 gemini-4-neon 次数已达上限 (${used}/${maxEscalations})，请向用户呈报 4 行 Decision Packet 决策。`,
          }
        }
        const nextCount = shared.incrementEscalation(rootSessionId)
        return { ok: true, route: MODEL_PROFILES.neon, escalated: true, escalationsUsed: nextCount }
      }

      return { ok: true, route: MODEL_PROFILES.flash, escalated: false }
    },

    resolvePreset({ preset, mode, capabilities }) {
      if (typeof preset === 'string' && preset.trim().length > 0) return preset.trim()
      if (mode === 'ro') return 'composite-ro'
      if (Array.isArray(capabilities) && capabilities.length > 0) {
        const lower = capabilities.map((c) => String(c).trim().toLowerCase())
        const hasWrite = lower.some((c) => WRITABLE_CAPABILITIES.has(c))
        if (!hasWrite) return 'composite-ro'
      }
      return 'composite-blank'
    },

    async plan(args = {}) {
      const taskId = String(args.taskId || `task-${Date.now()}`).replace(/[^A-Za-z0-9._-]+/g, '-')
      const goal = String(args.goal || '').trim()
      if (!goal) {
        return { ok: false, code: 'INVALID_GOAL', message: 'dispatch_plan 需要明确的 goal。' }
      }

      const cwd = args.cwd || process.cwd()
      const callerRole = args.callerRole || 'lead'
      const callerSessionId = args.callerSessionId || 'default'
      const rootSessionId = args.rootSessionId || callerSessionId

      const capabilities = Array.isArray(args.capabilities)
        ? args.capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
        : []
      const targetPreset = this.resolvePreset({
        preset: args.preset,
        mode: args.mode,
        capabilities,
      })
      const effectiveMode = targetPreset === 'composite-ro' || args.mode === 'ro' ? 'ro' : 'rw'

      const rawScopes = Array.isArray(args.writeScope) ? args.writeScope.map(String).filter(Boolean) : []
      const writeScopes = effectiveMode === 'ro' ? [] : rawScopes.map((p) => normalizeScopeEntry(p, cwd))
      const fsScopes = rawScopes.filter((p) => !isBoardScope(p))
      const boardScopes = rawScopes.filter((p) => isBoardScope(p)).map((p) => p.trim().toLowerCase())
      const resolvedFsScopes = fsScopes.map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p)))
      const displayScopes = [...resolvedFsScopes, ...boardScopes]
      const lockCheck = checkConflicts({ lockId: taskId, preset: targetPreset, writeScopes })
      if (!lockCheck.ok) return lockCheck

      const routeRes = this.resolveModel({
        callerRole,
        callerSessionId,
        rootSessionId,
        requestedModel: args.model,
        strikeCount: args.strikeCount,
      })
      if (!routeRes.ok) return routeRes

      const fragments = Array.isArray(args.fragments) ? args.fragments.map(String).filter(Boolean) : []
      const rolePrompt = typeof args.rolePrompt === 'string' ? args.rolePrompt.trim() : ''

      const ticket = shared.registerTicket({
        ticketId: taskId,
        ownerSessionId: callerSessionId,
        mode: effectiveMode,
        fragments,
        rolePrompt,
        capabilities,
        writeScopes: resolvedFsScopes,
        allowNeon: routeRes.route.key === 'neon',
      })

      let contextSection = ''
      let handoffPath = null
      let segmentsUsed = []
      if (ledger && (Array.isArray(args.contextSegments) || Array.isArray(args.files))) {
        const packed = await ledger.pack({
          sessionId: callerSessionId,
          segmentIds: args.contextSegments ?? [],
          taskId,
          cwd,
          files: args.files ?? [],
          extraNotes: args.extraNotes ?? '',
          readImageFn: args.readImageFn,
        })
        segmentsUsed = packed.segmentsUsed ?? []
        if (packed.mode === 'file') {
          handoffPath = packed.path
          contextSection = `Context Packet: ${packed.path}`
        } else if (packed.text) {
          contextSection = packed.text
        }
      }

      const briefLines = [
        `[COMPOSITE-TICKET: ${ticket.ticketId}]`,
        `Task: ${taskId} (${targetPreset})`,
        `Goal: ${goal}`,
        rolePrompt ? `RoleSpec: ${rolePrompt}` : '',
        effectiveMode === 'ro'
          ? 'WriteScope: read-only (no writes or shell)'
          : displayScopes.length > 0
            ? `WriteScope: ${displayScopes.join(', ')}`
            : 'WriteScope: declared targets only',
        args.checklist ? `Checklist: ${args.checklist}` : '',
        args.acceptance ? `Acceptance: ${args.acceptance}` : 'Acceptance: verify output on disk and report DONE/BLOCKED + exact metrics.',
        routeRes.route.key === 'flash'
          ? 'DelegationRule: Never escalate or spawn gemini-4-neon.'
          : '',
        contextSection,
      ].filter(Boolean)

      const prompt = briefLines.join('\n')
      shared.activeLocks.set(taskId, {
        lockId: taskId,
        ownerSessionId: callerSessionId,
        preset: targetPreset,
        mutexGroup: lockCheck.mutexGroup,
        writeScopes,
        createdAt: Date.now(),
      })

      return {
        ok: true,
        ticketId: ticket.ticketId,
        lockId: taskId,
        mode: effectiveMode,
        agent_preset: targetPreset,
        provider: routeRes.route.provider,
        model: routeRes.route.model,
        reasoning_effort: routeRes.route.reasoning_effort,
        escalated: Boolean(routeRes.escalated),
        fragments: ticket.fragments,
        capabilities: ticket.capabilities,
        mutexGroup: lockCheck.mutexGroup ?? '',
        writeScopes: displayScopes,
        handoffPath: handoffPath ?? '',
        segmentsUsed,
        prompt,
      }
    },

    release({ lockId, ownerSessionId, all = false } = {}) {
      const released = []
      if (all && ownerSessionId) {
        for (const [id, lock] of shared.activeLocks.entries()) {
          if (lock.ownerSessionId === ownerSessionId) {
            shared.activeLocks.delete(id)
            released.push(id)
          }
        }
      } else if (typeof lockId === 'string' && shared.activeLocks.has(lockId)) {
        shared.activeLocks.delete(lockId)
        released.push(lockId)
      }
      return { ok: true, released, remaining: [...shared.activeLocks.keys()] }
    },
  }
}

export function registerDispatchTools(ctx, { role, dataDir, shared, ledger, coordinator }) {
  const disposers = []
  const state = shared ?? getSharedState(dataDir)
  const engine = coordinator ?? createDispatchCoordinator({ shared: state, ledger, dataDir })

  // 白板运行时硬约束（按 Ticket capabilities / writeScopes + Flash 禁自升 Neon）
  if (role === 'blank') {
    if (typeof ctx.tools?.guard === 'function') {
      const unguard = ctx.tools.guard((exec) => {
        const name = exec?.name
        const sid = sessionIdOf(exec)
        const ticket = state.getSessionTicket(sid)

        if (name === 'subagent' && isExplicitNeonRequest(exec?.arguments) && !state.hasNeonGrant(sid)) {
          return 'delegation policy: Flash whiteboards cannot escalate to gemini-4-neon directly. Return BLOCKED with failure evidence to the dispatch layer.'
        }

        if (ticket && Array.isArray(ticket.capabilities) && ticket.capabilities.length > 0 && !ticket.capabilities.includes('all')) {
          const caps = new Set(ticket.capabilities)
          if ((name === 'pwsh' || name === 'job_list' || name === 'job_output' || name === 'job_kill') && !caps.has('pwsh')) {
            return `ticket capability guard: '${name}' is disabled by parent ticket ${ticket.ticketId} (capabilities: ${ticket.capabilities.join(', ')}).`
          }
          if ((name === 'web_search' || name === 'web_fetch') && !caps.has('web')) {
            return `ticket capability guard: '${name}' is disabled by parent ticket ${ticket.ticketId}.`
          }
          if ((name === 'subagent' || name === 'send_message' || name === 'wait_agent' || name === 'interrupt_agent') && !caps.has('delegate')) {
            return `ticket capability guard: subagent delegation is disabled by parent ticket ${ticket.ticketId}.`
          }
          if ((name === 'write' || name === 'edit' || name === 'apply_patch') && !caps.has('write')) {
            return `ticket capability guard: file mutation '${name}' is disabled by parent ticket ${ticket.ticketId}.`
          }
        }

        if (ticket && Array.isArray(ticket.writeScopes) && ticket.writeScopes.length > 0) {
          if (name === 'write' || name === 'edit') {
            const target = exec?.arguments?.file_path ?? exec?.arguments?.path
            if (typeof target === 'string' && target.length > 0) {
              const baseDir = exec?.agent?.cwd ?? exec?.agent?.session?.cwd ?? process.cwd()
              if (!isPathInsideScopes(target, ticket.writeScopes, baseDir)) {
                return `writeScope guard: '${target}' is outside ticket ${ticket.ticketId} writeScope [${ticket.writeScopes.join(', ')}].`
              }
            }
          }
        }
        return undefined
      })
      if (typeof unguard === 'function') disposers.push(unguard)
    }
  }

  if (typeof ctx.on === 'function') {
    const offDispose = ctx.on('agent/disposed', ({ agent }) => {
      const sid = agent?.session?.id
      if (sid) engine.release({ all: true, ownerSessionId: sid })
    })
    if (typeof offDispose === 'function') disposers.push(offDispose)
  }

  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return () => disposers.forEach((d) => d?.())

  if (role === 'lead' || role === 'blank') {
    const whenDispatch =
      role === 'lead'
        ? undefined
        : ({ agent }) => state.capabilityEnabled(agent?.session?.id, role, 'dispatch')

    disposers.push(
      tools.register(
        {
          name: 'dispatch_plan',
          description:
            '父级向白板（composite-blank / composite-ro）或专业预设派工并签发注入单（Ticket）：指定 mode(rw/ro)、fragments 片段 ID、rolePrompt 角色指令、capabilities 权限、writeScope 写锁与按需上下文段。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['taskId', 'goal'],
            properties: {
              taskId: { type: 'string', description: '唯一任务/注入单标识（如 P03-base 或 audit-spec）。' },
              goal: { type: 'string', description: '清晰、可验收的任务目标。' },
              mode: { type: 'string', enum: ['rw', 'ro'], description: 'rw=可写白板(composite-blank)；ro=物理只读白板(composite-ro)。' },
              preset: { type: 'string', description: '显式覆盖目标 preset id（如 sw-native / freecad-draft / composite-blank / composite-ro）。' },
              fragments: { type: 'array', items: { type: 'string' }, description: '注入白板的可拼接片段 ID（如 ["base_ptc","coder"]）。' },
              rolePrompt: { type: 'string', description: '父级即席编写的专属角色指令与约束（直接注入白板提示词）。' },
              capabilities: {
                type: 'array',
                items: { type: 'string', enum: ['read', 'write', 'pwsh', 'web', 'delegate', 'ctx', 'eng', 'eng_read', 'verify', 'health', 'dispatch', 'all'] },
                description: '授予白板的能力白名单；控制自定义工具可见性与写/终端/联网/下放边界。',
              },
              model: { type: 'string', enum: ['auto', 'flash', 'neon'], description: 'auto=默认 Flash 并在 2-strike 时升级 Neon；flash/neon 显式指定。' },
              contextSegments: { type: 'array', items: { type: 'string' }, description: '要拼装给子代理的 seg-XXX 上下文分段列表。' },
              files: { type: 'array', items: { type: 'string' }, description: '相关文件列表。' },
              writeScope: { type: 'array', items: { type: 'string' }, description: '允许写入的文件/目录范围（防并发冲突并做写路径守卫）。' },
              checklist: { type: 'string', description: '可选红线清单路径。' },
              acceptance: { type: 'string', description: '验收判据。' },
              extraNotes: { type: 'string', description: '附加补充说明。' },
              strikeCount: { type: 'number', description: '该项当前累计质量失败次数（>=2 时 auto 路由触发 Neon 升级）。' },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              code: { type: 'string' },
              message: { type: 'string' },
              needsDecisionPacket: { type: 'boolean' },
              ticketId: { type: 'string' },
              lockId: { type: 'string' },
              mode: { type: 'string' },
              agent_preset: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoning_effort: { type: 'string' },
              escalated: { type: 'boolean' },
              fragments: { type: 'array', items: { type: 'string' } },
              capabilities: { type: 'array', items: { type: 'string' } },
              mutexGroup: { type: 'string' },
              writeScopes: { type: 'array', items: { type: 'string' } },
              handoffPath: { type: 'string' },
              segmentsUsed: { type: 'array', items: { type: 'string' } },
              prompt: { type: 'string' },
            },
            (v) =>
              v?.ok
                ? `派工单 [${v.ticketId}] 已签发 preset=${v.agent_preset} mode=${v.mode} model=${v.provider}/${v.model}${v.handoffPath ? ` handoff=${v.handoffPath}` : ''}`
                : `派工受阻 [${v?.code ?? 'ERR'}]: ${v?.message ?? ''}`,
          ),
          isConcurrencySafe: () => false,
          timeoutMs: 15000,
          async execute(args, exec) {
            const sid = sessionIdOf(exec)
            const cwd = await cwdOf(ctx, exec)
            const attachments = safeGetService(ctx, 'attachments')
            const readImageFn =
              attachments && typeof attachments.readImage === 'function'
                ? async (attachmentId) => {
                    const res = await attachments.readImage(attachmentId)
                    return res?.bytes ?? res?.data ?? res
                  }
                : undefined
            return await engine.plan({
              ...(args || {}),
              callerRole: role,
              callerSessionId: sid,
              rootSessionId: rootSessionIdOf(ctx, exec, sid),
              cwd,
              readImageFn,
            })
          },
        },
        whenDispatch ? { when: whenDispatch } : undefined,
      ),
    )

    disposers.push(
      tools.register(
        {
          name: 'dispatch_release',
          description: '释放子代理完成后占用的写入范围锁与单实例互斥锁。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              lockId: { type: 'string', description: '要释放的任务 lockId。' },
              all: { type: 'boolean', description: 'true = 释放当前会话登记的全部锁。' },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              released: { type: 'array', items: { type: 'string' } },
              remaining: { type: 'array', items: { type: 'string' } },
            },
            (v) => `已释放锁: ${(v?.released ?? []).join(', ') || '无'}（剩余 ${(v?.remaining ?? []).length}）`,
          ),
          isConcurrencySafe: () => false,
          timeoutMs: 5000,
          async execute(args, exec) {
            return engine.release({
              lockId: args?.lockId,
              all: args?.all === true,
              ownerSessionId: sessionIdOf(exec),
            })
          },
        },
        whenDispatch ? { when: whenDispatch } : undefined,
      ),
    )
  }

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

export default {
  MAX_AUTO_NEON_ESCALATIONS,
  createDispatchCoordinator,
  registerDispatchTools,
}
