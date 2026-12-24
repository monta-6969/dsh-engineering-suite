// 审查状态（2.0.0）：live.json 是唯一的程序化证据盘。
//
// 1.x 的 runs.json + 独立审查子代理已删除。现在 review-gate 只写两类状态：
//   · live.json：revision / images / verify / relationAudit / delivery / documentTitle；
//   · review/bypass.jsonl：force:"manual" 的逃生留痕。
// 本测试覆盖：live 记录生命周期（图片、verify、审批按 revision 失效、文档标题）、
// qa/constraints 拆组后宿主门仍能按真实工具名记账、以及不再产生 runs.json。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../preset/review-gate.js'
import {
  bumpRevision, liveDesignIds, readLive, readLiveRecord, recordDeliveryApproval, recordDocumentTitle, recordImage, recordVerify,
} from '../server/review-live.mjs'

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`PASS  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
  } else {
    failures.push(`${name}: ${JSON.stringify(detail)}`)
    console.log(`FAIL  ${name}\n      ${JSON.stringify(detail)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'sw-review-state-'))
const dataDir = join(root, 'data')
mkdirSync(join(dataDir, 'review'), { recursive: true })
process.env.SW_MCP_DATA = dataDir
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' + '0d0a2db40000000049454e44ae426082', 'hex')
const shot = join(root, 'shot-01.png')
const cmp = join(root, 'cmp-01.png')
writeFileSync(shot, PNG)
writeFileSync(cmp, PNG)

// ─────────────────────────────────────────────── 1. live 记录生命周期（纯函数）
{
  const designId = 'p2-housing'
  bumpRevision({ dataDir, designId })
  recordImage({ dataDir, designId, imagePath: shot, origin: 'capture', view: 'iso' })
  recordVerify({
    dataDir, designId,
    verify: {
      status: 'ok',
      checks: [{ name: '孔位', status: 'pass' }, { name: '外径', status: 'pass' }],
      unmeasured: [],
      summary: '全部量到',
    },
  })
  const rev1 = readLiveRecord({ dataDir, designId })
  check('bumpRevision → revision 1', rev1.revision === 1, rev1.revision)
  check('recordImage 把图挂在当前 revision 上', rev1.images?.[0]?.atRevision === 1 && rev1.images?.[0]?.origin === 'capture', rev1.images)
  check('recordVerify 把结论挂在当前 revision 上', rev1.verify?.revision === 1 && rev1.verify?.status === 'ok', rev1.verify)
  check('recordVerify 保留逐条 checks / unmeasured', rev1.verify?.checks?.length === 2 && Array.isArray(rev1.verify?.unmeasured), rev1.verify)

  bumpRevision({ dataDir, designId })
  const rev2 = readLiveRecord({ dataDir, designId })
  check('再改几何 → revision 2', rev2.revision === 2, rev2.revision)
  check('旧 verify 不被清掉（留着才能判出「量的是改之前那一版」）',
    rev2.verify?.revision === 1 && rev2.verify?.status === 'ok', rev2.verify?.revision)
  check('旧图还在但 atRevision=1（不是当前版的图）', rev2.images?.every((item) => item.atRevision === 1), rev2.images)

  recordImage({ dataDir, designId, imagePath: cmp, origin: 'compare' })
  recordDeliveryApproval({ dataDir, designId, kind: 'sldprt', path: join(root, 'p2.SLDPRT'), bytes: 2048 })
  recordDocumentTitle({ dataDir, designId, title: 'p2-housing.SLDPRT', documentPath: join(root, 'p2.SLDPRT') })
  const rev2b = readLiveRecord({ dataDir, designId })
  check('第二轮有当前 revision 的 compare 图', rev2b.images?.some((item) => item.path === cmp && item.atRevision === 2 && item.origin === 'compare'), rev2b.images)
  check('交付审批钉在当前 revision（approvedAtRevision=2）', rev2b.delivery?.approvedAtRevision === 2 && rev2b.delivery?.kind === 'sldprt', rev2b.delivery)
  check('文档标题登记进 live（F6 期望标题来源）', rev2b.documentTitle === 'p2-housing.SLDPRT' && rev2b.documentPath === join(root, 'p2.SLDPRT'), rev2b.documentTitle)
  check('liveDesignIds 列出该设计', liveDesignIds({ dataDir }).includes(designId), liveDesignIds({ dataDir }))
  check('readLive 按 designId 命中同一条', readLive({ dataDir, designId }).matchedBy === 'designId', readLive({ dataDir, designId }).matchedBy)

  bumpRevision({ dataDir, designId })
  const rev3 = readLiveRecord({ dataDir, designId })
  check('再改一次几何 → 旧审批自动失效（3 ≠ 2）', rev3.delivery?.approvedAtRevision === 2 && rev3.revision === 3, rev3.delivery)
}

// ─────────────────────────────────────────────── 2. 宿主门按真实拆组工具名记账
function makeContext() {
  const handlers = new Map()
  const warnings = []
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info: () => {} },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
  }
  apply(ctx, {})
  const fire = async (event, payload, fallback) => {
    const list = handlers.get(event) ?? []
    const run = async (index) => {
      const handler = list[index]
      if (handler === undefined) return fallback()
      return handler(payload, () => run(index + 1))
    }
    return run(0)
  }
  return { fire, warnings }
}
const execOf = (name, args, sid) => ({ name, arguments: args, agent: { id: sid, session: { id: sid } } })
const okEnv = (extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'ok', designId: 'split-gate', ...extra }) }] })
const allow = async () => ({ kind: 'allow' })
const sid = 'state-2'
const designId = 'split-gate'
const { fire, warnings } = makeContext()

// build（model 组）→ 没有图：硬拦
await fire('tools/execute', execOf('mcp__sw__model', { action: 'build', designId }, sid), async () => okEnv())
const noView = await fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId }, sid), allow)
check('build 之后没有图 → NO_CURRENT_VIEW', noView?.kind === 'deny' && /NO_CURRENT_VIEW/.test(String(noView.reason)), noView?.kind)

// qa verify（拆到 qa 组）→ failed；capture 一张当前图 → 提示不阻断，仍可交付
await fire('tools/execute', execOf('mcp__sw__qa', { action: 'verify', designId }, sid), async () => okEnv({
  status: 'failed',
  changes: { checks: [{ name: '孔位', status: 'fail' }, { name: '外径', status: 'pass' }], unmeasured: [] },
}))
await fire('tools/execute', execOf('mcp__sw__capture', { action: 'capture', designId }, sid), async () => okEnv({
  artifacts: [{ kind: 'image', path: shot }],
}))
const withFailedVerify = await fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId }, sid), allow)
check('qa verify failed 是提示不阻断：有图仍放行', withFailedVerify?.kind === 'allow', withFailedVerify?.kind)
check('宿主门听到了 qa verify（拆组后不再认旧 inspect 名）并能报 VERIFY_FAILED',
  warnings.some((line) => line.includes('VERIFY_FAILED') && line.includes('孔位')), warnings.filter((line) => /VERIFY/.test(line)))

// constraints 改尺寸（拆到 constraints 组）→ revision bump → 旧图失效
const beforeConstraint = warnings.length
await fire('tools/execute', execOf('mcp__sw__constraints', { action: 'dimensions', dimensionAction: 'edit', designId }, sid), async () => okEnv())
const afterEdit = await fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId }, sid), allow)
check('constraints 改尺寸 → 旧 revision 的图失效，deliver 被 NO_CURRENT_VIEW 硬拦',
  afterEdit?.kind === 'deny' && /NO_CURRENT_VIEW/.test(String(afterEdit.reason)), afterEdit?.kind)
check('且旧 verify 被提示过期（VERIFY_NOT_RUN）',
  warnings.slice(beforeConstraint).some((line) => line.includes('VERIFY_NOT_RUN')), warnings.slice(beforeConstraint))

// qa compare 出一张新图 + qa verify 通过（新 revision）→ 放行
await fire('tools/execute', execOf('mcp__sw__qa', { action: 'compare', designId }, sid), async () => okEnv({
  artifacts: [{ kind: 'image', path: cmp }],
}))
await fire('tools/execute', execOf('mcp__sw__qa', { action: 'verify', designId }, sid), async () => okEnv({
  status: 'ok',
  changes: { checks: [{ name: '孔位', status: 'pass' }, { name: '外径', status: 'pass' }], unmeasured: [] },
}))
const beforeFinal = warnings.length
const fixed = await fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId }, sid), allow)
check('qa compare 的图能当当前 revision 证据；qa verify 通过后放行', fixed?.kind === 'allow', fixed?.kind)
check('放行时不再有 VERIFY_* 提示', !warnings.slice(beforeFinal).some((line) => /VERIFY/.test(line)), warnings.slice(beforeFinal))

// force:"manual" 逃生口写 bypass.jsonl（2.0.0 唯一的「审查状态盘」旁路留痕）
await fire('tools/execute', execOf('mcp__sw__constraints', { action: 'dimensions', dimensionAction: 'edit', designId }, sid), async () => okEnv())
const forced = await fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId, force: 'manual', reason: '状态回归：门禁不可达' }, sid), allow)
check('force:"manual" 在没有当前图时放行', forced?.kind === 'allow', forced?.kind)
const bypassPath = join(dataDir, 'review', 'bypass.jsonl')
const bypass = existsSync(bypassPath) ? readFileSync(bypassPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
check('bypass.jsonl 有这笔 force 留痕（source=review-gate，带 reason）',
  bypass.some((line) => line.source === 'review-gate' && line.designId === designId && line.reason === '状态回归：门禁不可达'),
  bypass.at(-1))
check('2.0.0 不再产生 review/runs.json', !existsSync(join(dataDir, 'review', 'runs.json')))

rmSync(root, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('\nfailures:')
  for (const failure of failures) console.log(`  FAIL  ${failure}`)
  process.exitCode = 1
}
