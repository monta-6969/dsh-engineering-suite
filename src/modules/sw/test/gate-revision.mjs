// 2.0.0 门禁的 revision 口径 / 关系审计落账版本 / designId 不许猜 —— 离线回归。
//
// 2.0.0 把交付门改成「纯程序化证据门」：
//   · **硬拦**只有两件：designId 必须显式给出；当前 revision 至少有一张自己的图。
//   · verify / 关系审计是**非阻断提示**（WARN 到 logger），版本对不上时提示过期，
//     但不 deny —— 旧版本 1.x 的「RELATIONS_INCOMPLETE 直接拒」已作废。
//   · 关系审计落账必须带本设计自己的实时 revision（tools-observe 取 liveRevisionOf）；
//     取不到可信 revision 就不落账并回 AUDIT_REVISION_UNKNOWN（宁缺勿假）。
//   · resolveDesignId 只认显式值；缺 designId 报 DESIGN_ID_REQUIRED，不回退全局。
//
// 这里用假 ctx + 假 live.json + 假 callBridge，不依赖 DSH / SOLIDWORKS / broker。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../preset/review-gate.js'
import { bumpRevision, recordDeliveryApproval, readLiveRecord } from '../server/review-live.mjs'
import { designIdRequired, resolveDesignId } from '../server/review-guard.mjs'
import { registerObserveTools } from '../server/tools-observe.mjs'
import z from 'zod'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) passed += 1
  else failures.push(name)
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}`)
  if (detail !== undefined) {
    console.log(`      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  }
}

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' +
  '0d0a2db40000000049454e44ae426082', 'hex')
const dir = mkdtempSync(join(tmpdir(), 'sw-gate-revision-'))
const image = join(dir, 'shot-01.png')
writeFileSync(image, PNG_1x1)
process.env.SW_MCP_DATA = mkdtempSync(join(tmpdir(), 'sw-gate-revision-data-'))

// ── 最小 ctx 脚手架：logger.warn 收到「不阻断提示」；execute/pre-execute 走 waterfall ──
function makeContext() {
  const handlers = new Map()
  const warnings = []
  const infos = []
  const ctx = {
    logger: { warn: (m) => warnings.push(String(m)), info: (m) => infos.push(String(m)) },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    async fire(event, payload, fallback) {
      const list = handlers.get(event) ?? []
      if (event === 'tools/execute' || event === 'tools/pre-execute') {
        const run = async (index) => {
          const handler = list[index]
          if (handler === undefined) return fallback()
          return handler(payload, () => run(index + 1))
        }
        return run(0)
      }
      for (const handler of list) await handler(payload)
      return undefined
    },
  }
  return { ctx, warnings, infos }
}

const execOf = (name, args = {}, sid = 's1') => ({ name, arguments: args, agent: { id: sid, session: { id: sid } }, signal: undefined })
const okEnvelope = (extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'ok', ...extra }) }] })
const deliver = (ctx, sid, args = {}) =>
  ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', args, sid), async () => ({ kind: 'allow' }))
let scenario = 0
const newScenario = () => { scenario += 1; return `s${scenario}` }

/** 造一条 live 记录：revision + 关系审计 + 一张「这一版」的图（可选 verify）。 */
function writeDesign({ designId, revision, auditRevision, image: imagePath = image, withAudit = true, verify = null }) {
  const dataDir = process.env.SW_MCP_DATA
  mkdirSync(join(dataDir, 'review'), { recursive: true })
  const file = join(dataDir, 'review', 'live.json')
  let store = { version: 1, designs: {} }
  try { store = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  store.designs[designId] = {
    designId,
    revision,
    updatedAt: new Date().toISOString(),
    ...(imagePath ? { images: [{ path: imagePath, atRevision: revision, origin: 'capture' }] } : { images: [] }),
    ...(withAudit
      ? {
        relationAudit: {
          at: new Date().toISOString(),
          gaps: [],
          rejected: 0,
          openEnds: 0,
          closed: true,
          relationCount: 6,
          revision: auditRevision,
        },
      }
      : {}),
    ...(verify ? { verify } : {}),
  }
  writeFileSync(file, JSON.stringify(store, null, 2))
}

// ── 1) 2.0 语义：关系审计/verify 过期只是非阻断提示，证据（当前图）仍硬拦 ──────
{
  const sid = newScenario()
  const { ctx, warnings } = makeContext()
  apply(ctx, {})
  // 几何 revision 5，审计还停在 4；verify 是 revision 4 量的 failed（旧版）。
  writeDesign({
    designId: 'p1', revision: 5, auditRevision: 4,
    verify: { status: 'failed', checks: [{ name: '孔位', status: 'fail' }], unmeasured: [], revision: 4 },
  })
  const res = await deliver(ctx, sid, { designId: 'p1' })
  check('2.0 门禁：关系审计落后一版不再 deny（放行）', res?.kind === 'allow', res)
  const relationWarn = warnings.find((line) => line.includes('RELATIONS_INCOMPLETE'))
  check('2.0 门禁：关系审计过期给 WARN，并带实际差值（audit 4 / 当前 5）',
    relationWarn !== undefined && /revision 4/.test(relationWarn) && /revision 5/.test(relationWarn),
    relationWarn)
  const verifyWarn = warnings.find((line) => line.includes('VERIFY_'))
  check('2.0 门禁：旧 revision 的 verify failed 给 VERIFY 提示但不阻断',
    verifyWarn !== undefined && res?.kind === 'allow', verifyWarn)
  check('2.0 提示明确写「不阻断」', warnings.some((line) => /不阻断/.test(line)), warnings[0])

  // 当前图缺失时才是硬拦：同一条设计把图去掉（新 revision 6）→ NO_CURRENT_VIEW
  writeDesign({ designId: 'p1', revision: 6, auditRevision: 4, image: null })
  const denied = await deliver(ctx, sid, { designId: 'p1' })
  check('2.0 门禁：当前 revision 没有图 → NO_CURRENT_VIEW 硬拦', denied?.kind === 'deny' && /NO_CURRENT_VIEW/.test(String(denied.reason)), denied?.kind)
  check('2.0 硬拦理由写的是新 revision（6）', /revision 6/.test(String(denied.reason)), String(denied.reason).slice(0, 120))

  // 审计追平后不再有 RELATIONS_INCOMPLETE 提示（同一 state 从 live 同步新审计）
  const before = warnings.length
  writeDesign({ designId: 'p1', revision: 6, auditRevision: 6 })
  const allowed = await deliver(ctx, sid, { designId: 'p1' })
  check('2.0 审计追平后放行', allowed?.kind === 'allow', allowed)
  check('2.0 审计追平后不再重复 RELATIONS_INCOMPLETE',
    !warnings.slice(before).some((line) => line.includes('RELATIONS_INCOMPLETE')), warnings.slice(before))
}

// ── 2) 换 designId 不继承旧设计的 revision / 图 ─────────────────────────────
{
  const sid = newScenario()
  const { ctx } = makeContext()
  apply(ctx, {})
  writeDesign({ designId: 'big-a', revision: 21, auditRevision: 21 })
  const a = await deliver(ctx, sid, { designId: 'big-a' })
  check('第一条设计（revision 21，有图）能正常交付', a?.kind === 'allow', a?.kind)

  // B 设计是新的：revision 0、没图。旧状态里 21 的残留必须不带过来。
  writeDesign({ designId: 'small-b', revision: 0, auditRevision: 0, image: null })
  const b = await deliver(ctx, sid, { designId: 'small-b' })
  check('换设计后新设计的 revision 从 0 起（不继承 21）',
    b?.kind === 'deny' && /revision 0/.test(String(b.reason)) && !/revision 21/.test(String(b.reason)),
    String(b.reason ?? '').slice(0, 160))
  check('新设计没图 → NO_CURRENT_VIEW（不是旧设计的图/审计）', /NO_CURRENT_VIEW/.test(String(b?.reason)), b?.kind)
}

// ── 3) hydrate 不借「别的设计」的图 ───────────────────────────────────────
{
  const sid = newScenario()
  const { ctx } = makeContext()
  apply(ctx, {})
  writeDesign({ designId: 'other-design', revision: 3, auditRevision: 3 })
  writeDesign({ designId: 'mine-empty', revision: 0, auditRevision: 0, image: null, withAudit: false })
  const gate = await deliver(ctx, sid, { designId: 'mine-empty' })
  check('没有自己的图时不会借别条设计的图（NO_CURRENT_VIEW）', gate?.kind === 'deny' && /NO_CURRENT_VIEW/.test(String(gate.reason)), gate?.kind)
  check('拒绝理由指向「还没有当前版本的模型截图」', /还没有当前版本的模型截图/.test(String(gate.reason ?? '')), String(gate.reason ?? '').slice(0, 120))
}

// ── 4) F3：deliver 缺 designId 直接报 DESIGN_ID_REQUIRED（不再回退全局）─────────
{
  const sid = newScenario()
  const { ctx } = makeContext()
  apply(ctx, {})
  // 先让本会话在 live 里见过一个设计（但本会话没显式给过 designId）
  writeDesign({ designId: 'seen-before', revision: 2, auditRevision: 2 })
  const gate = await deliver(ctx, sid, {})
  check('deliver 省略 designId → DESIGN_ID_REQUIRED', String(gate?.reason ?? '').includes('DESIGN_ID_REQUIRED'),
    String(gate?.reason ?? '').slice(0, 160))
  check('省略 designId 的错误里不带 live 里别的设计的 id', !String(gate?.reason ?? '').includes('seen-before'))
}

// ── 5) F3（纯函数）：resolveDesignId 只认显式值；错误详情带候选 ───────────────
{
  check('F3 resolveDesignId 只认显式值', resolveDesignId('abc') === 'abc', resolveDesignId('abc'))
  check('F3 resolveDesignId(undefined) → null（不再猜上一个）', resolveDesignId(undefined) === null)
  check('F3 resolveDesignId("") → null', resolveDesignId('') === null)
  const error = designIdRequired({ dataDir: process.env.SW_MCP_DATA, tool: 'model', action: 'build', projectIds: ['proj-1'] })
  check('F3 DESIGN_ID_REQUIRED 错误码与候选列表',
    error.code === 'DESIGN_ID_REQUIRED' && error.detail.knownDesignIds.includes('proj-1'),
    error.detail)
  check('F3 错误文案说明「不会退回最近一次用过的设计」', /不会退回/.test(error.message))
}

// ── 6) F2：constraints action=relations 落账必须带本设计实时的 revision ──────
// 2.0.0 里 relations 在 constraints 工具下；这里用假 callBridge 直接驱动 tools-observe
// 的 handler（不碰 SOLIDWORKS）。deps 的 liveRevisionOf 给什么，审计就记什么版本。
{
  const designId = 'p2-audit'
  bumpRevision({ dataDir: process.env.SW_MCP_DATA, designId })
  bumpRevision({ dataDir: process.env.SW_MCP_DATA, designId })
  const revision = readLiveRecord({ dataDir: process.env.SW_MCP_DATA, designId }).revision
  check('F2 测试前置：这一版 revision 是 2', revision === 2, revision)

  let captured = null
  let recorded = 0
  let tools = 0
  let liveRevision = 2
  const fakeServer = {
    registerTool(name, definition, handler) {
      if (name !== 'inspect') return
      tools += 1
      fakeServer.handler = handler
    },
  }
  const deps = {
    envelope: (value) => value,
    ok: (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] }),
    failed: ({ error, op }) => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'failed', summary: `${op}: ${error.message}`, extra: { error: { code: error.code, message: error.message } } }) }] }),
    fail: (code, message, detail) => Object.assign(new Error(message), { code, detail }),
    callBridge: async () => ({ sketch: '草图1', count: 4, relations: [{ type: 'coincident' }], closed: true, openEnds: 0, document: { title: '零件1.SLDPRT', path: 'C:\\x\\零件1.SLDPRT' } }),
    resolveDesignId: (value) => (typeof value === 'string' && value.length > 0 ? value : null),
    designIdArg: z.string().optional(),
    readFileSync,
    join,
    tmpdir,
    dataDir: process.env.SW_MCP_DATA,
    handlePartCheck: async () => ({}),
    handlePartInspect: async () => ({}),
    handlePartExport: async () => ({}),
    recordRelationAudit: (payload) => { recorded += 1; captured = payload; return { designId: payload.designId } },
    liveRevisionOf: () => liveRevision,
    documentIdentityCheck: () => ({ ok: true }),
    requireDesignId: (value) => { if (typeof value === 'string' && value.length > 0) return value; throw Object.assign(new Error('DESIGN_ID_REQUIRED'), { code: 'DESIGN_ID_REQUIRED' }) },
  }
  registerObserveTools(fakeServer, z, deps)
  check('F2 假 server 登记了 inspect', tools === 1 && typeof fakeServer.handler === 'function', tools)

  const result = await fakeServer.handler({ action: 'relations', designId, relationAction: 'list' })
  const envelope = JSON.parse(result.content[0].text)
  check('F2 relations 回读成功', envelope.status === 'ok', envelope.status)
  check('F2 落账时带上了本设计实时的 revision=2', recorded === 1 && captured?.revision === 2, captured)
  check('F2 回包里 changes.audit.recorded=true', envelope.changes?.audit?.recorded === true, envelope.changes?.audit)

  // 取不到可信 revision：不落账，并如实回 AUDIT_REVISION_UNKNOWN
  recorded = 0
  captured = null
  liveRevision = null
  const result2 = await fakeServer.handler({ action: 'relations', designId, relationAction: 'list' })
  const envelope2 = JSON.parse(result2.content[0].text)
  check('F2 取不到可信 revision 时不落账（不再拿旧值凑）', recorded === 0, recorded)
  check('F2 回 AUDIT_REVISION_UNKNOWN', envelope2.changes?.audit?.code === 'AUDIT_REVISION_UNKNOWN',
    envelope2.changes?.audit)
  check('F2 摘要里也写明了这次没落账', /AUDIT_REVISION_UNKNOWN/.test(envelope2.summary ?? ''), envelope2.summary)
}

// ── 7) F4 的 revision 判据：交付审批按 revision 失效 ───────────────────────────
{
  const dataDir = process.env.SW_MCP_DATA
  const designId = 'f4-approve'
  bumpRevision({ dataDir, designId })
  recordDeliveryApproval({ dataDir, designId, kind: 'sldprt', path: 'C:\\x\\a.SLDPRT' })
  const approved = readLiveRecord({ dataDir, designId })
  check('审批落在 live.json 上并带上当时的 revision',
    approved.delivery?.approvedAtRevision === approved.revision, approved.delivery)
  bumpRevision({ dataDir, designId })
  const afterChange = readLiveRecord({ dataDir, designId })
  check('几何再改一次 → 审批自动失效（revision 不再相等）',
    afterChange.delivery?.approvedAtRevision !== afterChange.revision,
    { approvedAt: afterChange.delivery?.approvedAtRevision, revision: afterChange.revision })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const failure of failures) console.log(`  · ${failure}`)
  process.exit(1)
}
