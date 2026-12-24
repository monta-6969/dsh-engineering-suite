// C1 回归（真实 server.mjs + 真实 broker + 假 worker，不需要 SOLIDWORKS）：
// 2.0.0 把 model/inspect 拆成 constraints / assembly / drawing / advanced_api / qa 之后，
// 每一次成功写入都必须让 review/live.json 的 revision 前进，qa verify 必须落 verify，
// 写动作回包里的 document.title 要学成本设计的登记标题（F6）。
//
// 旧代码只认 name === 'model' / 'inspect'，拆组后的写全部不 bump、qa verify 不落账；
// 本测试按真实工具名逐步调用并读 live.json 断言。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrokerClient } from '../server/broker/client.mjs'
import { openSession } from './lib/mcp.mjs'

const dir = mkdtempSync(join(tmpdir(), 'sw-toolface-live-'))
const pipe = `\\\\.\\pipe\\sw-toolface-live-${process.pid}-${Date.now()}`
const worker = join(dir, 'worker.mjs')
writeFileSync(worker, `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const LOG = ${JSON.stringify(join(dir, 'ops.jsonl'))}
let serial = 0
const doc = (title, path = '') => ({ title, path })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, op, ...args } = JSON.parse(line)
  appendFileSync(LOG, JSON.stringify({ op, args }) + '\\n')
  let response = { ok: true }
  switch (op) {
    case 'version': response = { ok: true, ready: true, revision: 'fake-2026' }; break
    case 'instances': response = { ok: true, instances: [] }; break
    case 'list': response = { ok: true, documents: [] }; break
    case 'cleanup': response = { ok: true, closed: [], remaining: 0, skippedUnknown: 0, skippedOtherSession: 0 }; break
    case 'capture': response = { ok: true, saved: false, error: { message: 'auto-shots disabled in fake' } }; break
    case 'build': {
      serial += 1
      response = {
        ok: true, autoClosed: [], document: doc('零件' + serial), features: [],
        geometry: { massProperties: { volume: 1000 }, boundingBox: { size: [10, 10, 10] }, holes: [] },
        bindings: {}, dimensionBindings: {}, drivers: { mode: 'literal' }, builderSteps: [], notes: [],
      }
      break
    }
    case 'dimensions': {
      const action = args.action ?? 'list'
      const row = { index: 1, name: 'D1', valueMm: 12.5, driving: true, reference: false }
      response = {
        ok: true, sketch: args.sketch ?? 'Sketch1', action, dimensions: [row], driving: 1, reference: 0,
        applied: action === 'add' ? [row] : [], updated: action === 'edit' ? [row] : [], removed: [], failures: [],
        document: doc('TRACK.SLDPRT'),
      }
      break
    }
    case 'relations': {
      const action = args.action ?? 'list'
      response = {
        ok: true, sketch: args.sketch ?? 'Sketch1', action,
        relations: [{ index: 1, type: 'coincident' }], count: 1,
        closed: true, openEnds: 0, constrainedStatus: 'under', fullyConstrained: false,
        accepted: action === 'add' ? 1 : 0, applied: action === 'add' ? [1] : [], rejected: [], removed: [],
        document: doc('TRACK.SLDPRT'),
      }
      break
    }
    case 'patternCircular':
      response = { ok: true, feature: args.feature ?? 'Boss', pattern: '阵列1', count: args.count ?? 4, angleDeg: args.angleDeg ?? 360 }
      break
    case 'feature':
      response = { ok: true, feature: '特征' + args.feature?.kind, volumeBeforeMm3: 1000, volumeAfterMm3: 900, removedMm3: 100, faces: 6 }
      break
    case 'invoke':
      response = { ok: true, member: args.member, result: null, returnsVoid: false, document: doc('TRACK.SLDPRT') }
      break
    case 'mate':
      response = { ok: true, added: true, errorStatus: 1, saved: true, mate: '配合1', kind: args.kind ?? 'coincident' }
      break
    case 'drawingViews':
      response = {
        ok: true, dropped: [{ name: '前视' }], missed: [], palette: [], views: [{ name: '前视' }], viewCountAfter: 1,
        drawing: doc('TRACK.SLDDRW'), projection: { after: 'third', applied: true },
      }
      break
    case 'inspect':
      response = { ok: true, geometry: { massProperties: { volume: 1000 }, boundingBox: { size: [10, 10, 10] }, holes: [], bodies: 1, faces: 6 }, featureTree: [] }
      break
    default:
      response = { ok: true }
  }
  console.log(JSON.stringify({ id, ...response }))
}
`)

const env = {
  ...process.env,
  SW_MCP_BROKER: '1',
  SW_MCP_BROKER_PIPE: pipe,
  SW_MCP_BROKER_DIR: join(dir, 'broker'),
  SW_MCP_BROKER_WORKER_CMD: JSON.stringify([process.execPath, worker]),
  SW_MCP_DATA: join(dir, 'data'),
  SW_MCP_INSTANCES_FILE: join(dir, 'instances.json'),
  SW_MCP_MIN_WARM: '0',
  SW_MCP_SESSION_SWEEP: '0',
  SW_MCP_SESSION_ID: 'mcp:toolface-live-tracking',
}
for (const key of ['SW_MCP_BROKER_ENSURE', 'SW_MCP_BROKER_INSTANCE', 'SW_MCP_TOOLS']) delete env[key]

let passed = 0
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`PASS  ${name}`) }
  else { console.log(`FAIL  ${name}\n      ${JSON.stringify(detail)}`); throw new Error(`${name}: ${JSON.stringify(detail)}`) }
}
const liveOf = (designId) => {
  try { return JSON.parse(readFileSync(join(env.SW_MCP_DATA, 'review', 'live.json'), 'utf8')).designs?.[designId] ?? null }
  catch { return null }
}

const session = openSession({ env, timeoutMs: 30_000 })
let failure = null
try {
  await session.start()
  const designId = 'TRACK'

  // 1) build（model 组）→ revision 1，documentTitle 学自 build 回包（零件1）
  const built = await session.tool('model', { action: 'build', designId, definition: { designId, schemaVersion: 3, units: 'mm', params: {}, features: [] } })
  assert.equal(built.status, 'ok', built.summary)
  let live = liveOf(designId)
  check('C1 build：revision 1', live?.revision === 1, live?.revision)
  check('C1 build：documentTitle 学自回包 document.title', live?.documentTitle === '零件1', live?.documentTitle)

  // 2) constraints dimensions edit → revision 2；documentTitle 更新为写动作回包标题
  const dims = await session.tool('constraints', {
    action: 'dimensions', dimensionAction: 'edit', designId, sketch: 'Sketch1', dimensions: [{ index: 1, valueMm: 12.5 }],
  })
  assert.equal(dims.status, 'ok', dims.summary)
  live = liveOf(designId)
  check('C1 constraints.dimensions edit：revision 2', live?.revision === 2, live?.revision)
  check('C1 constraints 写动作也学 documentTitle（不再只有 name===model 才学）', live?.documentTitle === 'TRACK.SLDPRT', live?.documentTitle)

  // 3) constraints relations add → revision 3；relationAudit 必须按**新** revision 重记
  const rels = await session.tool('constraints', {
    action: 'relations', relationAction: 'add', designId, sketch: 'Sketch1',
    relations: [{ type: 'horizontal', refs: ['seg:1'] }],
  })
  assert.equal(rels.status, 'ok', rels.summary)
  live = liveOf(designId)
  check('C1 constraints.relations add：revision 3', live?.revision === 3, live?.revision)
  check('C1 relations 审计 revision 跟到新版本（不是停在 bump 前的 2）', live?.relationAudit?.revision === 3, live?.relationAudit?.revision)

  // 4) model pattern / helix / sweep / loft 每个都建特征 → 每个都 +1
  const pattern = await session.tool('model', { action: 'pattern', designId, feature: 'Boss', count: 4 })
  assert.equal(pattern.status, 'ok', pattern.summary)
  check('C1 model.pattern：revision 4', liveOf(designId)?.revision === 4, liveOf(designId)?.revision)
  const beforeHelix = liveOf(designId)?.revision
  const helix = await session.tool('model', { action: 'helix', designId, profile: 'Sketch1', height: 20, pitch: 5 })
  assert.equal(helix.status, 'ok', helix.summary)
  check('C1 model.helix（旧 MUTATING_MODEL_ACTIONS 漏项）：revision +1', liveOf(designId)?.revision === beforeHelix + 1, liveOf(designId)?.revision)
  const beforeSweep = liveOf(designId)?.revision
  const sweep = await session.tool('model', { action: 'sweep', designId, profile: 'Sketch1', path: 'Helix1' })
  assert.equal(sweep.status, 'ok', sweep.summary)
  check('C1 model.sweep：revision +1', liveOf(designId)?.revision === beforeSweep + 1, liveOf(designId)?.revision)
  const beforeLoft = liveOf(designId)?.revision
  const loft = await session.tool('model', { action: 'loft', designId, sections: ['Sketch1', 'Sketch2'] })
  assert.equal(loft.status, 'ok', loft.summary)
  check('C1 model.loft：revision +1', liveOf(designId)?.revision === beforeLoft + 1, liveOf(designId)?.revision)

  // 5) advanced_api invoke（从 model 拆出）→ revision +1
  const actAdv = await session.tool('catalog', { action: 'activate', capability: 'advanced_api' })
  assert.equal(actAdv.status, 'ok')
  const beforeInvoke = liveOf(designId)?.revision
  const inv = await session.tool('advanced_api', { action: 'invoke', designId, target: 'doc', member: 'GetTitle', args: [] })
  assert.equal(inv.status, 'ok', inv.summary)
  check('C1 advanced_api.invoke：revision +1', liveOf(designId)?.revision === beforeInvoke + 1, liveOf(designId)?.revision)

  // 6) assembly mate（从 model 拆出；回包 added/solved/saved 全 true 才 ok）→ revision +1
  const actAsm = await session.tool('catalog', { action: 'activate', capability: 'assembly' })
  assert.equal(actAsm.status, 'ok')
  const beforeMate = liveOf(designId)?.revision
  const mate = await session.tool('assembly', { action: 'mate', designId, mateFirst: 'face:1', mateSecond: 'face:2', mateKind: 'coincident' })
  assert.equal(mate.status, 'ok', mate.summary)
  check('C1 assembly.mate：revision +1', liveOf(designId)?.revision === beforeMate + 1, liveOf(designId)?.revision)

  // 7) drawing（独立组）→ revision +1
  const beforeDrawing = liveOf(designId)?.revision
  const drawing = await session.tool('drawing', { action: 'drawing', designId, model: join(dir, 'TRACK.SLDPRT'), views: ['*前视'] })
  assert.equal(drawing.status, 'ok', drawing.summary)
  check('C1 drawing.drawing：revision +1', liveOf(designId)?.revision === beforeDrawing + 1, liveOf(designId)?.revision)

  // 8) qa verify（从 inspect 拆出）→ verify 落账，也不是 mutation（不 bump）
  const actQa = await session.tool('catalog', { action: 'activate', capability: 'qa' })
  assert.equal(actQa.status, 'ok')
  const revisionBeforeVerify = liveOf(designId)?.revision
  const verify = await session.tool('qa', { action: 'verify', designId, expect: {} })
  assert.equal(verify.status, 'not-run', verify.summary)
  live = liveOf(designId)
  check('C1 qa.verify：verify 落进 live（旧代码只认 inspect，永远 null）',
    live?.verify?.status === 'not-run' && live?.verify?.revision === revisionBeforeVerify, live?.verify)
  check('C1 qa.verify 是读动作：不推 revision', live?.revision === revisionBeforeVerify, live?.revision)

  console.log(`\n${passed} passed, 0 failed`)
} catch (error) {
  failure = error
  console.log(`\nFAILED: ${error?.stack ?? error}`)
} finally {
  try {
    if (session.child.exitCode === null) {
      const exited = once(session.child, 'exit')
      session.close()
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))])
    }
  } catch {}
  try {
    const client = await BrokerClient.connect({ pipe, spawnIfMissing: false, timeoutMs: 1000 })
    try { await client.request('shutdown', {}, { timeoutMs: 1000 }) } finally { client.close() }
  } catch {}
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
}
if (failure !== null) process.exit(1)
