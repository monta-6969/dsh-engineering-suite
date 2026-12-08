/**
 * 复合子个体运行时共享状态、父级注入单（Ticket）注册表与 DSH 服务安全访问辅助。
 *
 * 严格作用域隔离：所有会话级状态只服务于 3 个复合预设：
 *   - `composite`       主控 / 工程副手
 *   - `composite-blank` 可写白板（供父级动态注入）
 *   - `composite-ro`    物理只读白板（供父级动态注入）
 */
import fs from 'node:fs'
import path from 'node:path'

export const COMPOSITE_PRESET_IDS = new Set([
  'composite',
  'composite-blank',
  'composite-ro',
])

export const MODEL_PROFILES = {
  flash: {
    key: 'flash',
    provider: 'dsh-opencode-go',
    model: 'deepseek-v4.1-flash',
    reasoning_effort: 'high',
  },
  neon: {
    key: 'neon',
    provider: 'antigravity-acp',
    model: 'gemini-4-neon',
    reasoning_effort: 'high',
  },
}

/** 单实例桌面应用互斥组。 */
export const MUTEX_GROUPS = new Map([
  ['sw-native', 'solidworks'],
  ['sw-assembly', 'solidworks'],
  ['eplan', 'eplan'],
])

const TICKET_TAG_RE = /\[COMPOSITE-TICKET:\s*([A-Za-z0-9._-]+)\]/
const MAX_TICKET_FILES = 64

/** 无 Ticket 时（手动直开白板会话）的默认自定义工具能力集。 */
const DEFAULT_CAPABILITIES_BY_ROLE = {
  lead: new Set(['all']),
  blank: new Set(['read', 'write', 'pwsh', 'web', 'delegate', 'ctx', 'verify', 'health', 'dispatch', 'eng', 'eng_read']),
  readonly: new Set(['read', 'web', 'ctx', 'verify', 'health', 'eng_read']),
}

/** 全局共享池，按 dataDir 隔离不同 profile/测试实例。 */
const SHARED_STORES = new Map()

function safeTicketName(ticketId) {
  return String(ticketId || 'ticket').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'ticket'
}

/** 从文本中提取父级注入单标记 `[COMPOSITE-TICKET: <id>]`。 */
export function extractTicketIdFromText(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const match = TICKET_TAG_RE.exec(text)
  return match ? match[1] : null
}

/**
 * 安全读取 Cordis 可选服务：未 inject 或不存在时返回 undefined，不抛异常。
 * @param {any} ctx
 * @param {string} name
 */
export function safeGetService(ctx, name) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') return ctx.get(name)
  } catch {
    return undefined
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/** @param {any} exec */
export function sessionOf(exec) {
  return exec?.agent?.session ?? exec?.session
}

/** @param {any} exec */
export function sessionIdOf(exec) {
  const s = sessionOf(exec)
  return typeof s?.id === 'string' && s.id.length > 0 ? s.id : 'default'
}

/**
 * 从 ToolRunContext 确定真实工作目录（DSH 的 exec 上没有 exec.cwd）。
 * @param {any} ctx
 * @param {any} exec
 * @returns {Promise<string>}
 */
export async function cwdOf(ctx, exec) {
  const workdir = safeGetService(ctx, 'workingDirectory')
  const session = sessionOf(exec)
  if (workdir) {
    try {
      if (session && typeof workdir.get === 'function') {
        const current = await workdir.get(session)
        if (typeof current === 'string' && current.length > 0) return current
      }
      if (exec?.agent && typeof workdir.ensure === 'function') {
        const ensured = await workdir.ensure(exec.agent)
        if (typeof ensured === 'string' && ensured.length > 0) return ensured
      }
    } catch {
      /* fallback below */
    }
  }
  const direct = exec?.agent?.cwd ?? session?.cwd
  if (typeof direct === 'string' && direct.length > 0) return direct
  return process.cwd()
}

/**
 * 读取 session 所属预设 id；拿不到服务时返回 null。
 * @param {any} ctx
 * @param {any} session
 * @returns {string | null}
 */
export function presetOf(ctx, session) {
  if (!session) return null
  const presets = safeGetService(ctx, 'agentPresets')
  if (!presets || typeof presets.presetForSession !== 'function') return null
  try {
    const id = presets.presetForSession(session)
    return typeof id === 'string' && id.length > 0 ? id : null
  } catch {
    return null
  }
}

/** @param {string | null | undefined} presetId */
export function isCompositePreset(presetId) {
  return typeof presetId === 'string' && COMPOSITE_PRESET_IDS.has(presetId)
}

/** 规范化路径以便跨平台对比写作用域重叠。 */
export function normalizeLockPath(filePath, baseDir = process.cwd()) {
  const resolved = path.isAbsolute(String(filePath)) ? path.normalize(String(filePath)) : path.resolve(baseDir, String(filePath))
  const forward = resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? forward.toLowerCase() : forward
}

/** 判断路径 target 是否位于 allowedScopes（任一允许前缀）之内。 */
export function isPathInsideScopes(targetPath, allowedScopes = [], baseDir = process.cwd()) {
  if (!Array.isArray(allowedScopes) || allowedScopes.length === 0) return true
  const normTarget = normalizeLockPath(targetPath, baseDir)
  for (const scope of allowedScopes) {
    const normScope = normalizeLockPath(scope, baseDir)
    if (normTarget === normScope || normTarget.startsWith(`${normScope}/`)) return true
  }
  return false
}

/** 获取或创建按 dataDir 隔离的共享运行时状态。 */
export function getSharedState(dataDir = '__default__') {
  const isRealDir = typeof dataDir === 'string' && dataDir.length > 0 && dataDir !== '__default__'
  const key = path.resolve(String(dataDir || '__default__'))
  let state = SHARED_STORES.get(key)
  if (state) return state

  const ticketsDir = isRealDir ? path.join(key, 'tickets') : null

  /** @type {Map<string, { hasCheckpoint: boolean, reason: string, at: number, files: string[] }>} */
  const checkpoints = new Map()
  /** @type {Map<string, string>} */
  const boundSpecs = new Map()
  /** @type {Map<string, Array<{ taskId: string, path: string, at: number }>>} */
  const handoffs = new Map()
  /** @type {Map<string, { lockId: string, ownerSessionId: string, preset: string, mutexGroup: string | null, writeScopes: string[], createdAt: number }>} */
  const activeLocks = new Map()
  /** @type {Map<string, number>} */
  const escalations = new Map()
  /** @type {Set<string>} */
  const neonGrants = new Set()
  /** @type {Map<string, any>} */
  const tickets = new Map()
  /** @type {Map<string, string>} */
  const sessionTickets = new Map()

  const pruneTicketFiles = () => {
    if (!ticketsDir) return
    try {
      const files = fs.readdirSync(ticketsDir).filter((f) => f.endsWith('.json'))
      if (files.length <= MAX_TICKET_FILES) return
      const stats = files
        .map((f) => {
          const full = path.join(ticketsDir, f)
          try {
            return { full, mtime: fs.statSync(full).mtimeMs }
          } catch {
            return null
          }
        })
        .filter(Boolean)
        .sort((a, b) => a.mtime - b.mtime)
      for (const entry of stats.slice(0, stats.length - MAX_TICKET_FILES)) {
        try {
          fs.unlinkSync(entry.full)
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  state = {
    dataDir: key,
    checkpoints,
    boundSpecs,
    handoffs,
    activeLocks,
    escalations,
    neonGrants,
    tickets,
    sessionTickets,

    registerTicket(raw = {}) {
      const ticketId = safeTicketName(raw.ticketId || `tk-${Date.now()}`)
      const ticket = {
        ticketId,
        ownerSessionId: String(raw.ownerSessionId || 'default'),
        mode: raw.mode === 'ro' ? 'ro' : 'rw',
        fragments: Array.isArray(raw.fragments) ? raw.fragments.map(String).filter(Boolean) : [],
        rolePrompt: typeof raw.rolePrompt === 'string' ? raw.rolePrompt.trim() : '',
        capabilities: Array.isArray(raw.capabilities) ? raw.capabilities.map((c) => String(c).trim().toLowerCase()).filter(Boolean) : [],
        writeScopes: Array.isArray(raw.writeScopes) ? raw.writeScopes.map(String).filter(Boolean) : [],
        allowNeon: raw.allowNeon === true,
        createdAt: raw.createdAt || Date.now(),
      }
      tickets.set(ticketId, ticket)
      if (ticketsDir) {
        try {
          fs.mkdirSync(ticketsDir, { recursive: true })
          const file = path.join(ticketsDir, `${ticketId}.json`)
          const tmp = `${file}.${process.pid}.tmp`
          fs.writeFileSync(tmp, `${JSON.stringify(ticket, null, 2)}\n`, 'utf8')
          fs.renameSync(tmp, file)
          pruneTicketFiles()
        } catch {
          /* sidecar persistence is best effort */
        }
      }
      return ticket
    },

    getTicket(ticketId) {
      if (!ticketId) return null
      const safe = safeTicketName(ticketId)
      if (tickets.has(safe)) return tickets.get(safe)
      if (ticketsDir) {
        const file = path.join(ticketsDir, `${safe}.json`)
        try {
          if (fs.existsSync(file)) {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
            if (parsed && parsed.ticketId) {
              tickets.set(safe, parsed)
              return parsed
            }
          }
        } catch {
          /* ignore corrupt sidecar */
        }
      }
      return null
    },

    bindSessionTicket(sessionId, ticketId) {
      if (!sessionId || !ticketId) return null
      const ticket = this.getTicket(ticketId)
      if (!ticket) return null
      sessionTickets.set(sessionId, ticket.ticketId)
      if (ticket.allowNeon) neonGrants.add(sessionId)
      return ticket
    },

    getSessionTicket(sessionId) {
      if (!sessionId) return null
      const tid = sessionTickets.get(sessionId)
      return tid ? this.getTicket(tid) : null
    },

    capabilityEnabled(sessionId, role, capGroup) {
      if (role === 'lead') return true
      const group = String(capGroup || '').toLowerCase()
      const ticket = sessionId ? this.getSessionTicket(sessionId) : null
      if (ticket && Array.isArray(ticket.capabilities) && ticket.capabilities.length > 0) {
        if (ticket.capabilities.includes('all')) return true
        if (group === 'eng_read' && ticket.capabilities.includes('eng')) return true
        return ticket.capabilities.includes(group)
      }
      const defaults = DEFAULT_CAPABILITIES_BY_ROLE[role] ?? DEFAULT_CAPABILITIES_BY_ROLE.blank
      return defaults.has('all') || defaults.has(group)
    },

    markCheckpoint(sessionId, reason = 'file-write', files = []) {
      if (!sessionId) return
      const prev = checkpoints.get(sessionId)
      const mergedFiles = [...new Set([...(prev?.files ?? []), ...files.filter(Boolean)])].slice(-20)
      checkpoints.set(sessionId, {
        hasCheckpoint: true,
        reason,
        at: Date.now(),
        files: mergedFiles,
      })
    },

    hasCheckpoint(sessionId) {
      return Boolean(checkpoints.get(sessionId)?.hasCheckpoint)
    },

    clearCheckpoint(sessionId) {
      checkpoints.delete(sessionId)
    },

    setBoundSpec(sessionId, specPath) {
      if (!sessionId || !specPath) return
      boundSpecs.set(sessionId, String(specPath))
    },

    getBoundSpec(sessionId) {
      return boundSpecs.get(sessionId) ?? null
    },

    recordHandoff(sessionId, entry) {
      if (!sessionId || !entry?.path) return
      const list = handoffs.get(sessionId) ?? []
      list.push({ taskId: String(entry.taskId || 'handoff'), path: String(entry.path), at: Date.now() })
      handoffs.set(sessionId, list.slice(-10))
    },

    getHandoffs(sessionId) {
      return handoffs.get(sessionId) ?? []
    },

    getEscalationCount(rootSessionId) {
      return escalations.get(rootSessionId || 'default') ?? 0
    },

    incrementEscalation(rootSessionId) {
      const k = rootSessionId || 'default'
      const next = (escalations.get(k) ?? 0) + 1
      escalations.set(k, next)
      return next
    },

    grantNeon(sessionId) {
      if (sessionId) neonGrants.add(sessionId)
    },

    hasNeonGrant(sessionId) {
      return neonGrants.has(sessionId)
    },

    clearSession(sessionId) {
      checkpoints.delete(sessionId)
      boundSpecs.delete(sessionId)
      handoffs.delete(sessionId)
      neonGrants.delete(sessionId)
      sessionTickets.delete(sessionId)
      for (const [lockId, lock] of activeLocks.entries()) {
        if (lock.ownerSessionId === sessionId) activeLocks.delete(lockId)
      }
    },
  }

  SHARED_STORES.set(key, state)
  return state
}

/** 构造符合 DSH PTC 要求（含 mandatory output.schema 与 render）的工具输出描述。 */
export function makeToolOutput(properties, summaryFn) {
  return {
    schema: {
      type: 'object',
      properties,
    },
    render(_args, value) {
      const text =
        typeof summaryFn === 'function'
          ? summaryFn(value)
          : JSON.stringify(value ?? {}, null, 2)
      return [{ type: 'text', text: String(text) }]
    },
  }
}

export default {
  COMPOSITE_PRESET_IDS,
  MODEL_PROFILES,
  MUTEX_GROUPS,
  extractTicketIdFromText,
  safeGetService,
  sessionOf,
  sessionIdOf,
  cwdOf,
  presetOf,
  isCompositePreset,
  normalizeLockPath,
  isPathInsideScopes,
  getSharedState,
  makeToolOutput,
}
