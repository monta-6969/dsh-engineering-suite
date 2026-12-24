// qa action="review" —— 模型能不能问「现在这一版审过没有」。
//
// 2.0.0 的审查是纯程序化证据门：review-gate 不再写 review/runs.json（旧审查子代理
// 那套已删除），唯一的状态盘是 review/live.json 里的 delivery / verify /
// relationAudit / images。所以 qa review 现在只回放 live.json 里这一版的真实事实：
//   · 没有 live 记录（哪怕旧 runs.json 里有一条 passed）→ not-run，并说明来源；
//   · 交付审批落在当前 revision → ok；审批停在旧 revision → not-run 且说明已过期；
//   · 当前 revision 的 verify failed → failed，并给出下一步；
//   · 当前 revision 的图（capture / compare）张数与来源原样带出；
//   · 指定 designId 时绝不串台；不给 designId 不猜「最近一条」。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSession, serverEntry } from './lib/mcp.mjs'
import {
  bumpRevision, recordDeliveryApproval, recordImage, recordVerify,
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

const root = mkdtempSync(join(tmpdir(), 'sw-review-read-'))
const dataDir = join(root, 'data')
mkdirSync(dataDir, { recursive: true })
const capPng = join(root, 'shot-01.png')
const cmpPng = join(root, 'cmp-01.png')
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' + '0d0a2db40000000049454e44ae426082', 'hex')
writeFileSync(capPng, PNG)
writeFileSync(cmpPng, PNG)

// ── 1) 已交付：图 + verify ok + delivery 都落在 revision 1 ────────────────
const deliveredId = 'd-delivered'
bumpRevision({ dataDir, designId: deliveredId })
recordImage({ dataDir, designId: deliveredId, imagePath: capPng, origin: 'capture', view: 'iso' })
recordVerify({
  dataDir,
  designId: deliveredId,
  verify: { status: 'ok', checks: [{ name: '孔位', status: 'pass' }, { name: '外径', status: 'pass' }], unmeasured: [] },
})
recordDeliveryApproval({ dataDir, designId: deliveredId, kind: 'sldprt', path: join(root, 'd.sldprt'), bytes: 123 })

// ── 2) 未交付 + verify failed → failed ────────────────────────────────────
const failedId = 'd-failed'
bumpRevision({ dataDir, designId: failedId })
recordVerify({
  dataDir,
  designId: failedId,
  verify: { status: 'failed', checks: [{ name: '孔位', status: 'fail' }, { name: '外径', status: 'pass' }], unmeasured: [] },
})

// ── 3) 交付后几何又改：旧审批失效 → not-run（审批停在 revision 1）──────────
const staleId = 'd-stale'
bumpRevision({ dataDir, designId: staleId })
recordImage({ dataDir, designId: staleId, imagePath: capPng, origin: 'capture' })
recordVerify({ dataDir, designId: staleId, verify: { status: 'ok', checks: [{ name: '孔位', status: 'pass' }], unmeasured: [] } })
recordDeliveryApproval({ dataDir, designId: staleId, kind: 'sldprt', path: join(root, 'stale.sldprt'), bytes: 10 })
bumpRevision({ dataDir, designId: staleId }) // revision 2

// ── 4) compare 图（qa action=compare 出图）也按当前 revision 记账 ───────────
const compareId = 'd-compare'
bumpRevision({ dataDir, designId: compareId })
recordImage({ dataDir, designId: compareId, imagePath: cmpPng, origin: 'compare' })

// ── 5) 旧 runs.json 里有一条 passed，但 live.json 没有它：不得再当审查记录 ──
const legacyId = 'd-legacy-runs'
mkdirSync(join(dataDir, 'review'), { recursive: true })
writeFileSync(join(dataDir, 'review', 'runs.json'), JSON.stringify({
  version: 1,
  sessions: {
    'sess-old': {
      runId: 'run-old', sessionKey: 'sess-old', designId: legacyId, phase: 'passed', result: 'passed',
      confidence: 0.99, differences: [], observations: [], unresolved: [], updatedAt: new Date().toISOString(),
    },
  },
}, null, 2))

async function withServer(fn) {
  const session = openSession({ entry: serverEntry, env: { ...process.env, SW_MCP_DATA: dataDir } })
  await session.start()
  try {
    return await fn(session)
  } finally {
    await session.close()
  }
}

try {
  await withServer(async (session) => {
    const activated = await session.tool('catalog', { action: 'activate', capability: 'qa' })
    check('前置：激活 qa 分组', activated.status === 'ok', activated.summary?.slice(0, 80))

    // 1) 已交付、证据同版
    const done = await session.tool('qa', { action: 'review', designId: deliveredId })
    check('已交付且证据同版 → status ok', done.status === 'ok', done.status)
    check('review 明说来源是 review/live.json', done.changes?.source === 'review/live.json', done.changes?.source)
    check('带出 delivery 审批与当前 revision', done.changes?.deliveryCurrent === true
      && done.changes?.delivery?.approvedAtRevision === 1 && done.changes?.revision === 1, done.changes?.delivery)
    check('带出 verify 事实且标记同版', done.changes?.verifyCurrent === true && done.changes?.verify?.status === 'ok',
      done.changes?.verify)
    check('带出当前 revision 的图（capture）', done.changes?.imageCount === 1 && done.changes?.images?.[0]?.origin === 'capture',
      done.changes?.images)
    check('摘要说明已通过交付门并给出 revision', /已通过交付门/.test(done.summary ?? '') && /revision 1/.test(done.summary ?? ''), done.summary)
    check('下一步：改过几何旧审批自动失效要重拍', (done.nextActions ?? []).some((a) => /旧审批自动失效/.test(a)), done.nextActions)

    // 2) verify failed
    const bad = await session.tool('qa', { action: 'review', designId: failedId })
    check('当前 revision 的 verify failed → status failed', bad.status === 'failed', bad.status)
    check('deliveryCurrent=false 且没有误报已交付', bad.changes?.deliveryCurrent === false && /这一版还没交付/.test(bad.summary ?? ''),
      bad.summary)
    check('摘要点名 verify failed', /verify：failed/.test(bad.summary ?? ''), bad.summary)
    check('下一步指向按 failed 项改模型再重验', (bad.nextActions ?? []).some((a) => /failed/.test(a) && /verify/.test(a)), bad.nextActions)

    // 3) 交付后改几何：旧审批/旧 verify/旧图都过期
    const stale = await session.tool('qa', { action: 'review', designId: staleId })
    check('交付后改过几何 → 旧审批失效（not-run）', stale.status === 'not-run', stale.status)
    check('rev 2 的 deliveryCurrent=false，审批停在 rev 1', stale.changes?.revision === 2
      && stale.changes?.deliveryCurrent === false && stale.changes?.deliveryApprovedAtRevision === 1,
      { revision: stale.changes?.revision, deliveryApprovedAtRevision: stale.changes?.deliveryApprovedAtRevision })
    check('verify 标记过期（verifyCurrent=false）', stale.changes?.verifyCurrent === false, stale.changes?.verify)
    check('当前 revision 没有图（旧图不算）', stale.changes?.imageCount === 0, stale.changes?.images)
    check('摘要说明审批停在 revision 1 且 verify 已过期',
      /审批停在 revision 1/.test(stale.summary ?? '') && /已过期/.test(stale.summary ?? ''), stale.summary)
    check('关系审计缺失被如实带出', stale.changes?.relationAudit === null && stale.changes?.relationAuditCurrent === false,
      stale.changes?.relationAudit)

    // 4) compare 图按当前 revision 带出
    const compare = await session.tool('qa', { action: 'review', designId: compareId })
    check('compare 图被 review 带出且来源是 compare', compare.changes?.imageCount === 1
      && compare.changes?.images?.[0]?.origin === 'compare', compare.changes?.images)

    // 5) 旧 runs.json 不再被读
    const legacy = await session.tool('qa', { action: 'review', designId: legacyId })
    check('旧 runs.json 的 passed 不再当审查记录（C6 死路径已移除）', legacy.status === 'not-run'
      && legacy.changes?.reason === 'NO_RECORD' && /没有 .* 的程序化审查记录/.test(legacy.summary ?? ''), legacy)
    check('review 读的是 live.json，不是 runs.json', String(legacy.changes?.path ?? '').endsWith(join('review', 'live.json')),
      legacy.changes?.path)

    // 6) 不存在 / 不给 designId
    const unknown = await session.tool('qa', { action: 'review', designId: 'no-such-design' })
    check('给了不存在的 designId 回 not-run', unknown.status === 'not-run' && unknown.changes?.reason === 'NO_RECORD', unknown.summary)
    const latest = await session.tool('qa', { action: 'review' })
    check('不给 designId 时不猜一条，回 not-run 并说明', latest.status === 'not-run'
      && latest.changes?.reason === 'NO_DESIGN_ID' && /不知道你在问哪个件/.test(latest.summary ?? ''), latest.summary)
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('\nfailures:')
  for (const failure of failures) console.log(`  FAIL  ${failure}`)
  process.exitCode = 1
}
