/**
 * 复合子个体专属「120k + 落盘检查点」自动压缩器，外加压缩锚点渲染。
 *
 * 硬隔离契约：
 *   1. 只对 COMPOSITE_PRESET_IDS（composite / composite-worker / composite-stitch /
 *      composite-inspector / composite-integrator）生效，绝对不干预任何其它预设；
 *   2. 软门槛：contextPressure >= 120,000 tokens 且本周期有过真实持久化检查点（写文件 /
 *      deliver / present / eng_mark / ctx_pin / handoff 落盘）；
 *   3. 硬兜底：>= 220,000 tokens 无条件触发（防止纯对话把窗口顶爆）；
 *   4. 时机与重入安全：`turn/end` 只置 pending，仅在 `agent/status === 'idle'`（`prepend: true`）
 *      时调用 `ctx.commands.execute(agent, '/compact', [], abort.signal)`，且 teardown 绝不
 *      abort 进行中的压缩（遵循 compact-panel/auto-compact.js 不变量）。
 */
import { resolveDataDir } from './data-dir.js'
import {
  getSharedState,
  isCompositePreset,
  presetOf,
  safeGetService,
} from './shared-state.js'

export const name = 'composite-checkpoint-compact'
export const inject = ['commands', 'agents', 'tokenMeter']

export const DEFAULT_SOFT_TOKENS = 120_000
export const DEFAULT_HARD_TOKENS = 220_000
export const RETRY_GROWTH = 1.05
export const SUMMARY_INPUT_LIMIT = 0.9
export const CHARS_PER_TOKEN = 3.5

const REENTRY = /cannot reenter|reenter while/i
const MUTATION_HINTS = /"toolName"\s*:\s*"?(?:write|edit|apply_patch|present|eng_mark|ctx_pin|draft)"?|(?:wrote|created|updated|saved)\s+(?:file|spec\.json|handoff)/i

/** 渲染动态压缩锚点（<=1200 字），确保 /compact 之后不会丢掉工程现场。 */
export function renderCompactionAnchor({ sessionId, shared, ledger, maxChars = 1200 }) {
  if (!sessionId || !shared) return ''
  const parts = []
  const specPath = shared.getBoundSpec(sessionId)
  if (specPath) parts.push(`- Bound spec.json: \`${specPath}\``)

  const locks = []
  for (const lock of shared.activeLocks.values()) {
    if (lock.ownerSessionId === sessionId || !lock.ownerSessionId) {
      const scope = lock.writeScopes?.length ? ` writes=[${lock.writeScopes.join(', ')}]` : ''
      const mutex = lock.mutexGroup ? ` mutex=${lock.mutexGroup}` : ''
      locks.push(`${lock.lockId}(${lock.preset}${mutex}${scope})`)
    }
  }
  if (locks.length > 0) parts.push(`- Active child locks: ${locks.join('; ')}`)

  const handoffs = shared.getHandoffs(sessionId)
  if (handoffs.length > 0) {
    parts.push(`- Latest handoffs: ${handoffs.slice(-3).map((h) => `${h.taskId} -> \`${h.path}\``).join('; ')}`)
  }

  const pins = ledger?.listPinned?.(sessionId, 5) ?? []
  if (pins.length > 0) {
    parts.push(
      `- Pinned context:\n${pins.map((p) => `  - [${p.id}] ${p.label ? `${p.label}: ` : ''}${p.summary}`).join('\n')}`,
    )
  }

  if (parts.length === 0) return ''
  const body = `## Compaction Anchor\n\n${parts.join('\n')}`
  return body.length <= maxChars ? body : `${body.slice(0, maxChars - 1)}…`
}

export function apply(ctx, config = {}) {
  const dataDir = resolveDataDir(ctx).dir
  const shared = config?.shared ?? getSharedState(dataDir)
  const softTokens = Number.isFinite(config?.softTokens) && config.softTokens > 0 ? config.softTokens : DEFAULT_SOFT_TOKENS
  const hardTokens = Number.isFinite(config?.hardTokens) && config.hardTokens > 0 ? config.hardTokens : DEFAULT_HARD_TOKENS

  const sessions = new Map()
  const abort = new AbortController()

  // 绝不在 teardown 中 abort 进行中的 /compact（属于会话生命周期）。
  ctx.effect?.(
    () => () => {
      sessions.clear()
    },
    'composite-checkpoint-compact: teardown',
  )

  const stateOf = (sessionId) => {
    let state = sessions.get(sessionId)
    if (!state) {
      state = {
        pending: false,
        busy: false,
        attemptedAt: -1,
        outcome: null,
        sawCompaction: false,
      }
      sessions.set(sessionId, state)
    }
    return state
  }

  const measureOf = (session) => {
    try {
      const meter = safeGetService(ctx, 'tokenMeter')
      const pressure = meter?.contextPressure?.(session)
      const used = pressure?.pressureTokens
      const window = pressure?.contextWindow
      if (!Number.isFinite(used) || used <= 0) return undefined
      if (!Number.isInteger(window) || window <= 0) return undefined
      return { pressure: used, window }
    } catch {
      return undefined
    }
  }

  const shouldRetry = (state, pressure) => {
    if (state.attemptedAt < 0) return true
    const floor = state.outcome === 'error' ? state.attemptedAt * RETRY_GROWTH : state.attemptedAt
    return pressure > floor
  }

  const summaryOverflow = (session, window) => {
    try {
      const meter = safeGetService(ctx, 'tokenMeter')
      const surfaceTokens = meter?.measure?.(session)?.totalTokens ?? 0
      let toolChars = 0
      try {
        toolChars = JSON.stringify(session.requestHeader?.()?.tools ?? null).length
      } catch {
        toolChars = 0
      }
      const tokens = surfaceTokens + Math.ceil(toolChars / CHARS_PER_TOKEN)
      const limit = Math.floor(window * SUMMARY_INPUT_LIMIT)
      return tokens > limit ? { tokens, limit } : undefined
    } catch {
      return undefined
    }
  }

  const evaluateTrigger = (session, pressureTokens) => {
    if (pressureTokens >= hardTokens) return 'hard'
    if (pressureTokens >= softTokens && shared.hasCheckpoint(session.id)) return 'checkpoint'
    return null
  }

  const attempt = async (agent, state) => {
    if (state.busy || agent?.status !== 'idle') return
    const session = agent.session
    if (!session) return
    if (!isCompositePreset(presetOf(ctx, session))) return

    const measure = measureOf(session)
    if (!measure) return
    const trigger = evaluateTrigger(session, measure.pressure)
    if (!trigger) return
    if (!shouldRetry(state, measure.pressure)) return
    if (summaryOverflow(session, measure.window) !== undefined) {
      state.attemptedAt = measure.pressure
      state.outcome = 'error'
      return
    }

    const commands = safeGetService(ctx, 'commands')
    if (!commands || typeof commands.execute !== 'function') return

    state.attemptedAt = measure.pressure
    state.outcome = null
    state.sawCompaction = false
    state.busy = true
    try {
      const execution = await commands.execute(agent, '/compact', [], abort.signal)
      const result = execution?.result ?? execution
      const kind = result?.kind ?? 'unknown'
      if (kind === 'success') {
        if (state.sawCompaction) {
          state.attemptedAt = -1
          state.outcome = 'ok'
          shared.clearCheckpoint(session.id)
        } else {
          state.outcome = 'empty'
        }
      } else {
        state.outcome = 'error'
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (REENTRY.test(msg)) {
        state.attemptedAt = -1
        const timer = setTimeout(() => {
          if (agent.status === 'idle') void attempt(agent, state)
        }, 0)
        timer.unref?.()
      } else {
        state.outcome = 'error'
      }
    } finally {
      state.busy = false
    }
  }

  ctx.on('session/event', (session, event) => {
    if (!session || !event) return
    if (!isCompositePreset(presetOf(ctx, session))) return

    const state = stateOf(session.id)
    if (event.type === 'compaction/end') {
      if (event.data?.error === undefined) {
        if (state.busy) state.sawCompaction = true
        else {
          state.attemptedAt = -1
          state.outcome = null
          shared.clearCheckpoint(session.id)
        }
      }
      return
    }

    if (event.type === 'tool/result') {
      const toolName = event.data?.name ?? event.data?.toolName
      if (toolName && ['write', 'edit', 'apply_patch', 'present', 'eng_mark', 'ctx_pin'].includes(toolName)) {
        shared.markCheckpoint(session.id, `event:${toolName}`)
      } else if (toolName === 'run_code') {
        const text = JSON.stringify(event.data?.content ?? event.data?.result ?? '')
        if (MUTATION_HINTS.test(text)) shared.markCheckpoint(session.id, 'event:run_code-write')
      }
      return
    }

    if (event.type === 'turn/end') {
      const measure = measureOf(session)
      if (!measure) return
      const trigger = evaluateTrigger(session, measure.pressure)
      if (!trigger) return
      if (!shouldRetry(state, measure.pressure)) return
      state.pending = true
    }
  })

  ctx.on(
    'agent/status',
    ({ agent, status }) => {
      if (!agent || status !== 'idle') return
      const session = agent.session
      if (!session || !isCompositePreset(presetOf(ctx, session))) return
      const state = stateOf(session.id)
      if (!state.pending) return
      state.pending = false
      void attempt(agent, state)
    },
    { prepend: true },
  )

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.session) sessions.delete(agent.session.id)
  })
}

export default {
  name,
  inject,
  apply,
  DEFAULT_SOFT_TOKENS,
  DEFAULT_HARD_TOKENS,
  renderCompactionAnchor,
}
