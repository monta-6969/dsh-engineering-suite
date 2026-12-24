// 交付前的纯程序化证据门（不调用任何视觉审查子代理、不计算文件哈希）。
//
// 只检查三件本机可实测的事实（tools/pre-execute）：
//   1. designId 必须显式给出，避免跨设计串台；
//   2. 关系审计与 qa action="verify" 给出非阻断告警提示；
//   3. 当前 revision 至少有一张自己拍的新图（capture / compare），且输出路径上的旧文件
//      不能早于最近一次几何修改（基于存在性、大小与 mtime，绝不计算 SHA-256/MD5）。

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { auditRelations } from '../server/geometry-plan.mjs'
import { isMutatingCall, isVerifyCall, toolBaseName } from '../server/live-actions.mjs'

export const name = 'sw-review-gate'
export const inject = ['tools']

const MAX_STATE_IMAGES = 16
const GATE_FAILURE_LIMIT = 3

const VERIFY_RERUN = '先对当前这一版重新跑 qa action="verify" 带 expect，量到 status:"ok" 才谈交付。'

function sessionKey(agent) {
  return agent?.session?.id ?? agent?.id ?? agent?.session?.header?.id ?? 'unknown'
}

function dataRoot() {
  return process.env.SW_MCP_DATA || join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'sw-mcp')
}

function livePath() {
  return join(dataRoot(), 'review', 'live.json')
}

function isImagePath(p) {
  return typeof p === 'string' && /\.(png|jpe?g|webp|bmp)$/i.test(p)
}

function rememberRevision(state) {
  if (typeof state.designId === 'string' && state.designId.length > 0) {
    state.designRevisions.set(state.designId, state.revision)
  }
}

function activateDesign(state, designId) {
  if (typeof designId !== 'string' || designId.length === 0) return false
  if (state.designId === designId) return false
  const had = typeof state.designId === 'string' && state.designId.length > 0
  rememberRevision(state)
  const known = state.designRevisions.get(designId)
  state.designId = designId
  state.revision = Number.isFinite(known) ? known : 0
  state.liveSynced = false
  state.verify = null
  state.verifyStale = null
  state.relationAudit = null
  state.relationGate = null
  if (had) {
    state.documentId = null
    state.images = []
  }
  return true
}

function originKindOf(origin) {
  const text = String(origin ?? '').toLowerCase()
  if (!text) return null
  if (text.includes('figure') || /^fig\b/.test(text)) return 'figure'
  if (text.includes('compare') || /^cmp\b/.test(text)) return 'compare'
  if (/capture|shot|inspect|model|render/.test(text)) return 'capture'
  return null
}

function pathKindOf(p) {
  const base = basename(String(p ?? '')).toLowerCase()
  if (!base) return null
  if (/^fig(?:ure)?[-_.]|^figure/.test(base)) return 'figure'
  if (/^(?:cmp|compare)[-_.]|^compare/.test(base)) return 'compare'
  if (/^shot|^capture/.test(base)) return 'capture'
  return null
}

export function kindOfImage(item) {
  return originKindOf(item?.origin) ?? pathKindOf(item?.path) ?? 'other'
}

function readProjectRecord(designId) {
  if (typeof designId !== 'string' || designId.length === 0) return null
  try {
    return JSON.parse(readFileSync(join(dataRoot(), 'projects', `${designId}.json`), 'utf8'))
  } catch {
    return null
  }
}

export function evaluateDeliveryEvidence(state, exec = {}) {
  const revision = Number.isFinite(state?.revision) ? state.revision : 0
  const images = Array.isArray(state?.images)
    ? state.images.filter((item) => item.atRevision === revision && kindOfImage(item) !== 'figure')
    : []
  const issues = []
  if (images.length === 0) {
    issues.push({
      code: 'NO_CURRENT_VIEW',
      message: `revision ${revision} 还没有当前版本的模型截图：交付前先 capture 一张当前模型图。`,
    })
  } else if (!images.some((item) => existsSync(item.path) && statSync(item.path).size > 0)) {
    issues.push({
      code: 'VIEW_MISSING_ON_DISK',
      message: `revision ${revision} 记录的截图文件在磁盘上不存在或为空，请重新 capture。`,
    })
  }
  const outPath = typeof exec?.arguments?.path === 'string' && exec.arguments.path.length > 0
    ? exec.arguments.path
    : null
  if (outPath !== null && existsSync(outPath) && Number.isFinite(state?.lastMutationAt) && state.lastMutationAt > 0) {
    const mtime = statSync(outPath).mtimeMs
    if (mtime < state.lastMutationAt - 2000) {
      issues.push({
        code: 'ARTIFACT_STALE',
        message: `${outPath} 上已有一份更早的文件（${new Date(mtime).toISOString()}，早于最近一次几何修改）：换一个新时间戳路径，或先删除旧文件。`,
      })
    }
  }
  return {
    ok: issues.length === 0,
    code: issues[0]?.code ?? 'OK',
    issues,
    detail: {
      designId: state?.designId ?? null,
      revision,
      images: images.length,
      lastMutationAt: state?.lastMutationAt ?? null,
      path: outPath,
    },
  }
}

function verifyExemption(state, options) {
  const kind = typeof options?.deliveryKind === 'string' ? options.deliveryKind.toLowerCase() : ''
  if (kind === 'pdf' || kind === 'dxf') return `工程图交付（kind=${kind}）不做零件尺寸核对`
  const project = readProjectRecord(options?.designId ?? state?.designId)
  const definition = project?.definition ?? null
  if (project?.step === 'sketch-built' || definition?.output === 'sketch') {
    return '仅草图项目按关系审计判'
  }
  return null
}

function availableHint(item) {
  const candidates = Array.isArray(item?.candidates) ? item.candidates.slice(0, 6) : []
  if (candidates.length > 0) return `；候选 ${JSON.stringify(candidates)}`
  const diameters = Array.isArray(item?.available?.diameters) ? item.available.diameters.slice(0, 8) : []
  if (diameters.length > 0) return `；available.diameters = ${JSON.stringify(diameters)}`
  return ''
}

export function evaluateVerifyGate(state, options = {}) {
  const verify = state?.verify
  if (!verify || typeof verify !== 'object') {
    const stale = state?.verifyStale
    if (stale && typeof stale === 'object') {
      return {
        ok: false,
        code: 'VERIFY_NOT_RUN',
        message: `没有当前这一版的 qa action="verify" 结论（记录里那份是 revision ${stale.revision} 量的，现在 revision ${stale.currentRevision}）：` + VERIFY_RERUN,
        detail: { revision: state.revision, verifyRevision: stale.revision ?? null, stale: true },
      }
    }
    return { ok: true, skipped: true }
  }
  const status = String(verify.status ?? '')
  if (typeof verify.atRevision === 'number' && verify.atRevision !== state.revision) {
    return {
      ok: false,
      code: 'VERIFY_NOT_RUN',
      message: `这条 verify 结论是 revision ${verify.atRevision} 量的，现在 revision ${state.revision}：` + VERIFY_RERUN,
      detail: { revision: state.revision, verifyRevision: verify.atRevision, stale: true },
    }
  }
  if (status !== 'failed' && status !== 'incomplete' && status !== 'not-run') return { ok: true, status }
  const summaryTail = typeof verify.summary === 'string' && verify.summary.length > 0 ? `\n服务端摘要：${verify.summary}` : ''
  if (status === 'failed') {
    const failed = Array.isArray(verify.failed) ? verify.failed.map(String).slice(0, 6) : []
    return {
      ok: false,
      code: 'VERIFY_FAILED',
      message: `本轮 qa action=verify 明确 failed${failed.length > 0 ? `（不符：${failed.join('、')}）` : ''}：先按差异改模型再重验。${summaryTail}`,
      detail: { revision: state.revision, status, failed },
    }
  }
  const exemption = verifyExemption(state, options)
  if (exemption !== null) return { ok: true, skipped: true, reason: exemption, status }
  if (status === 'not-run') {
    return {
      ok: false,
      code: 'VERIFY_NOT_RUN',
      message: '本轮 qa action=verify 是 not-run：' + VERIFY_RERUN + summaryTail,
      detail: { revision: state.revision, status },
    }
  }
  const unmeasured = Array.isArray(verify.unmeasured) ? verify.unmeasured.slice(0, 6) : []
  const lines = unmeasured.map((item, i) => `${i + 1}. ${item?.name ?? '?'}：${item?.note ?? item?.reason ?? '没量到'}${availableHint(item)}`)
  return {
    ok: false,
    code: 'VERIFY_INCOMPLETE',
    message: `本轮 qa action=verify 是 incomplete（${unmeasured.length} 项未量成）：\n${lines.join('\n')}${summaryTail}`,
    detail: { revision: state.revision, status, unmeasured },
  }
}

export function evaluateRelationGate(state, designId) {
  const id = designId ?? state?.designId ?? null
  const project = readProjectRecord(id)
  const definition = project?.definition ?? null
  const sketchProject = project?.step === 'sketch-built' || definition?.output === 'sketch'
  const audit = state?.relationAudit ?? null
  if (audit === null && !sketchProject) return { ok: true, skipped: true }
  if (audit === null) {
    return {
      ok: false,
      code: 'RELATIONS_INCOMPLETE',
      message: `项目 ${id ?? '(未知)'} 是仅草图构建，但没有关系审计记录。先 constraints action="relations" 再交付。`,
      detail: { designId: id },
    }
  }
  const accepted = Array.isArray(project?.acceptedAssumptions) ? project.acceptedAssumptions : []
  const result = auditRelations({ audit, project, definition, acceptedAssumptions: accepted })
  if (result.known !== true) {
    return { ok: false, code: 'RELATIONS_INCOMPLETE', message: '关系审计缺少 gaps 字段。', detail: { designId: id } }
  }
  if (typeof audit.revision === 'number' && typeof state?.revision === 'number' && audit.revision < state.revision) {
    const gap = state.revision - audit.revision
    return {
      ok: false,
      code: 'RELATIONS_INCOMPLETE',
      message: `关系审计是 revision ${audit.revision} 的，当前几何已是 revision ${state.revision}（差 ${gap}）。`
        + ' 改过几何之后要重新 constraints action="relations" 再交付 —— 而且**改一次就要重读一次**：'
        + '如果跑完一次差值仍然不变，按提示用 force:"manual" 或在汇报里说明。',
      detail: { designId: id, auditRevision: audit.revision, revision: state.revision, gap },
    }
  }
  if (result.ok !== true) {
    return {
      ok: false,
      code: 'RELATIONS_INCOMPLETE',
      message: '关系审计未通过：请先补全草图关系/圆心/驱动标注。',
      detail: { designId: id, gaps: (result.gaps ?? []).slice(0, 6), rejected: result.rejected },
    }
  }
  return { ok: true, result }
}

function parseEnvelope(result) {
  if (!Array.isArray(result?.content)) return null
  const text = result.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function syncFromLive(state, preferredId) {
  let store
  try {
    store = JSON.parse(readFileSync(livePath(), 'utf8'))
  } catch {
    return false
  }
  const wanted = preferredId ?? state.designId
  if (!(typeof wanted === 'string' && wanted.length > 0)) return false
  const record = store?.designs?.[wanted] ?? null
  if (record === null) return false
  activateDesign(state, typeof record.designId === 'string' && record.designId.length > 0 ? record.designId : wanted)
  const revision = typeof record.revision === 'number' ? record.revision : state.revision
  const merged = state.images.filter((item) => isImagePath(item.path))
  for (const item of Array.isArray(record.images) ? record.images : []) {
    if (!isImagePath(item?.path)) continue
    const atRevision = typeof item.atRevision === 'number' ? item.atRevision : revision
    const known = merged.find((x) => x.path === item.path)
    if (known !== undefined) {
      known.atRevision = Math.max(known.atRevision ?? 0, atRevision)
      if (item.at) known.at = item.at
      if (originKindOf(known.origin) === null) known.origin = originKindOf(item?.origin) ?? pathKindOf(item.path) ?? 'mcp'
      continue
    }
    merged.push({
      path: item.path,
      atRevision,
      at: item.at,
      origin: originKindOf(item?.origin) ?? pathKindOf(item.path) ?? 'mcp',
    })
  }
  state.images = merged.slice(-MAX_STATE_IMAGES)
  state.revision = state.liveSynced ? (Number.isFinite(revision) ? revision : state.revision) : Math.max(state.revision, revision)
  state.liveSynced = true
  if (typeof record.documentPath === 'string' && record.documentPath.length > 0) state.documentId = record.documentPath
  if (record.relationAudit && typeof record.relationAudit === 'object') state.relationAudit = record.relationAudit
  if (record.verify && typeof record.verify === 'object') {
    const vr = Number.isFinite(record.verify.revision) ? record.verify.revision : (Number.isFinite(record.verify.atRevision) ? record.verify.atRevision : revision)
    const localFresh = state.verify && state.verify.atRevision === state.revision
    if (vr !== revision) {
      if (!localFresh) {
        state.verify = null
        state.verifyStale = { revision: vr, currentRevision: revision, status: record.verify.status ?? null }
      }
    } else {
      state.verify = { ...record.verify, atRevision: vr }
      state.verifyStale = null
    }
  }
  return true
}

function collectImages(state, envelope, origin) {
  const paths = []
  if (isImagePath(envelope?.image?.path)) paths.push(envelope.image.path)
  for (const artifact of envelope?.artifacts ?? []) {
    if (isImagePath(artifact?.path)) paths.push(artifact.path)
  }
  for (const p of paths) {
    const existing = state.images.find((item) => item.path === p)
    if (existing !== undefined) {
      existing.atRevision = state.revision
      existing.at = new Date().toISOString()
      if (origin && origin !== 'mcp') existing.origin = origin
    } else {
      state.images.push({
        path: p,
        atRevision: state.revision,
        at: new Date().toISOString(),
        origin: origin ?? pathKindOf(p) ?? 'unknown',
      })
    }
  }
  while (state.images.length > MAX_STATE_IMAGES) state.images.shift()
}

function writeBypassLine(ctx, entry) {
  try {
    const file = join(dataRoot(), 'review', 'bypass.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), source: 'review-gate', ...entry }) + '\n', 'utf8')
    return 'review/bypass.jsonl'
  } catch (error) {
    ctx.logger?.warn?.(`review-gate: 写入 bypass.jsonl 失败：${error?.message ?? error}`)
    return null
  }
}

function noteGateFailure(state, designId, code) {
  const key = `${designId ?? '(none)'}::${code}`
  const count = (state.gateFailures.get(key) ?? 0) + 1
  state.gateFailures.set(key, count)
  return count
}

function clearGateFailures(state, designId) {
  const prefix = `${designId}::`
  for (const key of [...state.gateFailures.keys()]) {
    if (key.startsWith(prefix)) state.gateFailures.delete(key)
  }
}

function knownDesignIds(state) {
  return [...new Set([state.designId, ...state.designRevisions.keys()].filter((x) => typeof x === 'string' && x.length > 0))].slice(0, 20)
}

export function apply(ctx, config = {}) {
  const gateNames = config.gate ?? [/(^|__)deliver$/]
  // 每个挂载实例（预设重载 / 同进程多预设）各自一份会话账本。模块级 Map 会被
  // 同一进程里的多次 apply 共享：重载后旧状态的残留会继续生效，两个挂载还会
  // 对同一个事件各自累加 revision。放到 apply 闭包里，dispose 后随闭包回收。
  const SESSIONS = new Map()

  function stateOf(agent) {
    const key = sessionKey(agent)
    let state = SESSIONS.get(key)
    if (state === undefined) {
      state = {
        key,
        revision: 0,
        images: [],
        designId: null,
        documentId: null,
        lastMutationAt: 0,
        relationAudit: null,
        relationGate: null,
        verify: null,
        verifyStale: null,
        designRevisions: new Map(),
        liveSynced: false,
        gateFailures: new Map(),
      }
      SESSIONS.set(key, state)
    }
    return state
  }

  // 只拦 deliver。update_goal 的 DSH 工具 schema 没有 designId，也不是交付动作：
  // 把它当门禁调用会让「目标完成」永远缺 designId 被拒（C4）。交付证据门仍由
  // deliver 自己把守，update_goal 不代替它。
  const isGateCall = (exec) => gateNames.some((pattern) => pattern.test(String(exec?.name ?? '')))

  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    try {
      const toolName = String(exec?.name ?? '')
      const envelope = parseEnvelope(result)
      const state = stateOf(exec.agent)
      const syncedLive = syncFromLive(state, envelope?.designId)
      if (!syncedLive) activateDesign(state, envelope?.designId)
      // 按真实工具分组判断（constraints/assembly/drawing/advanced_api/qa…），
      // 不按旧的 mcp__sw__model / mcp__sw__inspect 名字猜。
      if (isMutatingCall(toolName, exec?.arguments) && envelope?.status !== 'failed') {
        state.lastMutationAt = Date.now()
        if (!syncedLive && envelope?.status === 'ok') {
          state.revision += 1
          rememberRevision(state)
        }
      }
      if (envelope !== null) {
        const action = exec?.arguments?.action
        if (isVerifyCall(toolName, exec?.arguments) && typeof envelope?.status === 'string') {
          const checks = Array.isArray(envelope?.changes?.checks) ? envelope.changes.checks : []
          const checkStatus = (c) => String(c?.status ?? (c?.pass ? 'pass' : 'fail'))
          state.verifyStale = null
          state.verify = {
            status: envelope.status,
            atRevision: state.revision,
            at: new Date().toISOString(),
            summary: typeof envelope?.summary === 'string' ? envelope.summary.slice(0, 400) : null,
            failed: checks.filter((c) => checkStatus(c) === 'fail').map((c) => String(c?.name ?? '?')).slice(0, 8),
            unmeasured: checks.filter((c) => checkStatus(c) === 'unmeasured').slice(0, 6),
          }
        }
        const origin = `${toolBaseName(toolName)}${action ? `.${action}` : ''}`
        collectImages(state, envelope, origin)
      }
    } catch (error) {
      ctx.logger?.warn?.(`review-gate: 记账失败（已忽略）：${error?.message ?? error}`)
    }
    return result
  })

  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!isGateCall(exec) || exec.agent === undefined) return next()
    const state = stateOf(exec.agent)
    const toolName = String(exec?.name ?? '')
    const explicitId = typeof exec?.arguments?.designId === 'string' && exec.arguments.designId.length > 0 ? exec.arguments.designId : undefined

    if (!syncFromLive(state, explicitId)) activateDesign(state, explicitId)
    const deliverId = explicitId ?? state.designId
    if (!(typeof deliverId === 'string' && deliverId.length > 0)) {
      const known = knownDesignIds(state)
      return {
        kind: 'deny',
        reason: 'DESIGN_ID_REQUIRED: deliver 必须显式传 designId。'
          + (known.length ? ` 本会话见过的 designId：${known.join(', ')}。` : ''),
      }
    }

    const relationGate = evaluateRelationGate(state, deliverId)
    state.relationGate = relationGate.skipped ? null : relationGate
    const verifyGate = evaluateVerifyGate(state, { deliveryKind: exec?.arguments?.kind, designId: deliverId })
    const warnings = []
    if (!relationGate.ok) warnings.push(`${relationGate.code}: ${relationGate.message}`)
    if (!verifyGate.ok) warnings.push(`${verifyGate.code}: ${verifyGate.message}`)
    if (warnings.length > 0) {
      ctx.logger?.warn?.('review-gate: 交付提示（不阻断）— ' + warnings.map((line) => line.split('\n')[0]).join(' | '))
    }

    if (exec?.arguments?.force === 'manual') {
      const logged = writeBypassLine(ctx, {
        tool: toolName,
        designId: deliverId,
        op: exec?.arguments?.kind ?? exec?.arguments?.action ?? 'deliver',
        reason: exec?.arguments?.reason ?? '(未说明)',
        revision: state.revision,
        code: 'FORCE_MANUAL',
      })
      clearGateFailures(state, deliverId)
      ctx.logger?.warn?.(`review-gate: force:"manual" 放行 ${toolName}（designId=${deliverId}，审计=${logged ?? '未落盘'}）`)
      return next()
    }

    const evidence = evaluateDeliveryEvidence(state, exec)
    if (!evidence.ok) {
      const count = noteGateFailure(state, deliverId, evidence.code)
      const reason = `${evidence.code}: ${evidence.issues.map((i) => i.message).join('\n')}`
      if (count >= GATE_FAILURE_LIMIT) {
        return {
          kind: 'deny',
          reason: `GATE_UNREACHABLE: ${evidence.code} 在 designId=${deliverId} 上连续失败 ${count} 次，停止原地重试。最后理由：${reason}。排查工具链或使用 force:"manual" 并写明原因。`,
        }
      }
      return { kind: 'deny', reason }
    }

    clearGateFailures(state, deliverId)
    ctx.logger?.info?.(`review-gate: 程序化证据检查通过（revision ${state.revision}，新图 ${evidence.detail.images} 张）`)
    return next()
  })
}
