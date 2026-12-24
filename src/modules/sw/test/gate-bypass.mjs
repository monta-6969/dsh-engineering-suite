// F4（绕门后门 + 逃生口）与 C2（2.0.0 拆组后 advanced_api 的 SaveAs/export）回归。
//
// 取证背景：四个会话里交付门被绕过：job submit op=save/export、extension.SaveAs、
// SaveAs4+SaveAs、直连命名管道提交 save/export。F4 的结论是「只有 deliver 能写文件」：
// 未通过交付审批的 save/export 必须 GATE_BYPASS_REFUSED；逃生口是显式
// force:"manual"（写 review/bypass.jsonl 留痕）。
//
// 2.0.0 把 model 的 invoke/object/batch 迁到了 advanced_api 组；旧分类器只认
// `/(^|__)model$/`，advanced_api 的 SaveAs/export 整类绕过。本测试按**真实工具名**
// （从 TOOL_SPLITS 取 advanced_api）覆盖 invoke / object(call) / batch 三种写法。
//
// 这不依赖 SOLIDWORKS / broker：被拒的调用在进入 handler 之前就返回了，
// 分类与判定用纯函数 + 假 live.json。
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SAVE_MEMBERS, SAVE_OPS, checkSavePath, classifySaveCall, deliveryApproved,
} from '../server/review-guard.mjs'
import { bumpRevision, readLiveRecord, recordDeliveryApproval } from '../server/review-live.mjs'
import { TOOL_SPLITS } from '../server/tool-face.mjs'
import { openSession } from './lib/mcp.mjs'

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
const dirroot = mkdtempSync(join(tmpdir(), 'sw-gate-bypass-'))
const image = join(dirroot, 'shot-01.png')
writeFileSync(image, PNG_1x1)

// 真实工具名从 TOOL_SPLITS 派生：不再手写一个已经不存在的老名字。
const splitNames = Object.values(TOOL_SPLITS).flatMap((groups) => groups.map((group) => group.name))
check('前置：TOOL_SPLITS 里有 advanced_api（invoke/object/batch 已迁走）', splitNames.includes('advanced_api'), splitNames)
const advancedActions = TOOL_SPLITS.model.find((group) => group.name === 'advanced_api')?.actions ?? []
check('前置：advanced_api 拥有 invoke / object / batch', ['invoke', 'object', 'batch'].every((a) => advancedActions.includes(a)), advancedActions)

// ── F4（纯分类）：哪些调用是绕门写入 ─────────────────────────────────
{
  check('SAVE_OPS 覆盖 save/export', SAVE_OPS.has('save') && SAVE_OPS.has('export'), [...SAVE_OPS])
  check('SAVE_MEMBERS 覆盖四个实测成员',
    ['SaveAs', 'SaveAs3', 'SaveAs4', 'SaveAsSilent'].every((m) => SAVE_MEMBERS.has(m.toLowerCase())),
    [...SAVE_MEMBERS])

  const cases = [
    ['job save', 'job', { action: 'submit', op: 'save', args: { designId: 'd1' } }, true],
    ['job export', 'job', { action: 'submit', op: 'export', args: { designId: 'd1' } }, true],
    ['job build（正常建模不该拦）', 'job', { action: 'submit', op: 'build', args: { designId: 'd1' } }, false],
    ['job status（不是写入）', 'job', { action: 'status', jobId: 'j1' }, false],
    ['model invoke SaveAs4（旧入口，纯函数仍认）', 'model', { action: 'invoke', member: 'SaveAs4', designId: 'd1' }, true],
    ['advanced_api invoke SaveAs4', 'advanced_api', { action: 'invoke', member: 'SaveAs4', designId: 'd1' }, true],
    ['advanced_api invoke extension.SaveAs', 'advanced_api', { action: 'invoke', target: 'extension', member: 'SaveAs', designId: 'd1' }, true],
    ['advanced_api invoke saveas4（小写）', 'advanced_api', { action: 'invoke', member: 'saveas4', designId: 'd1' }, true],
    ['advanced_api invoke FeatureExtrusion3（正常调用）', 'advanced_api', { action: 'invoke', member: 'FeatureExtrusion3', designId: 'd1' }, false],
    ['advanced_api object call SaveAs4', 'advanced_api', { action: 'object', objectAction: 'call', target: 'doc', member: 'SaveAs4', designId: 'd1' }, true],
    ['advanced_api object get SaveAs4（get 不是存盘）', 'advanced_api', { action: 'object', objectAction: 'get', member: 'SaveAs4', designId: 'd1' }, false],
    ['advanced_api object call GetTitle（正常调用）', 'advanced_api', { action: 'object', objectAction: 'call', member: 'GetTitle', designId: 'd1' }, false],
    ['advanced_api batch export', 'advanced_api', { action: 'batch', ops: [{ op: 'export', args: { designId: 'd1' } }], designId: 'd1' }, true],
    ['advanced_api batch invoke SaveAs4', 'advanced_api', { action: 'batch', ops: [{ op: 'invoke', args: { member: 'SaveAs4', target: 'doc', designId: 'd1' } }], designId: 'd1' }, true],
    ['advanced_api batch object call SaveAs', 'advanced_api', { action: 'batch', ops: [{ op: 'object', args: { action: 'call', member: 'SaveAs', target: 'doc', designId: 'd1' } }], designId: 'd1' }, true],
    ['advanced_api batch objectAction call SaveAs2（扁平写法）', 'advanced_api', { action: 'batch', ops: [{ op: 'object', args: { objectAction: 'call', member: 'SaveAs2', target: 'doc', designId: 'd1' } }], designId: 'd1' }, true],
    ['advanced_api batch 只 build（正常）', 'advanced_api', { action: 'batch', ops: [{ op: 'build', args: { designId: 'd1' } }], designId: 'd1' }, false],
    ['task 里的 save', 'task', { action: 'run', tasks: [{ id: 'a', op: 'save', args: { designId: 'd1' } }] }, true],
    ['task 里只有 build', 'task', { action: 'run', tasks: [{ id: 'a', op: 'build', args: { designId: 'd1' } }] }, false],
    ['model batch 里的 export（旧入口）', 'model', { action: 'batch', ops: [{ op: 'export', args: { designId: 'd1' } }], designId: 'd1' }, true],
  ]
  for (const [label, tool, args, expected] of cases) {
    const call = classifySaveCall(tool, args)
    check(`F4 分类：${label} → ${expected ? '绕门' : '放行'}`, (call !== null) === expected, call)
  }
  const adv = classifySaveCall('mcp__sw__advanced_api', { action: 'invoke', member: 'SaveAs4', designId: 'd1' })
  check('F4 分类：带 mcp__sw__ 前缀的 advanced_api 也认', adv?.path === 'advanced_api.invoke', adv)
  check('F4 分类：advanced_api.object 的 path 是 advanced_api.object',
    classifySaveCall('advanced_api', { action: 'object', objectAction: 'call', member: 'SaveAs4', designId: 'd1' })?.path === 'advanced_api.object')
}

// ── F4（判定）：未审批拒绝 / 审批后放行 / 改几何后再次拒绝 ─────────────
{
  const dataDir = mkdtempSync(join(tmpdir(), 'sw-gate-bypass-data-'))
  const designId = 'lock-cover'
  const jobCall = { action: 'submit', op: 'save', args: { designId, path: 'C:\\x\\锁盖.SLDPRT' } }

  const refused = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'job', args: jobCall })
  check('F4 未通过审查的 job save 被拒', refused.ok === false && refused.error.code === 'GATE_BYPASS_REFUSED',
    refused.error?.code)
  check('F4 拒绝理由说明只有 deliver 能写文件', /只有 deliver 能写文件/.test(refused.error.message))
  check('F4 拒绝理由给出逃生口写法', /force:"manual"/.test(refused.error.message))
  check('F4 拒绝理由带 designId / revision / 最近审批',
    /designId=lock-cover/.test(refused.error.message) && /最近一次通过的交付审查是 无/.test(refused.error.message),
    refused.error.detail)

  // C2：advanced_api 的三条写路径都被同一个门拒
  const invokeCall = { action: 'invoke', target: 'doc', member: 'SaveAs4', designId }
  const refusedInvoke = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'advanced_api', args: invokeCall })
  check('F4 SaveAs4（advanced_api.invoke）被拒（同一个门）',
    refusedInvoke.ok === false && refusedInvoke.error.code === 'GATE_BYPASS_REFUSED', refusedInvoke.error?.code)
  check('F4 拒绝 detail 记的是真实工具路径 advanced_api.invoke', refusedInvoke.error?.detail?.path === 'advanced_api.invoke',
    refusedInvoke.error?.detail)
  const objectCall = { action: 'object', objectAction: 'call', target: 'doc', member: 'SaveAs4', designId }
  const refusedObject = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'advanced_api', args: objectCall })
  check('F4 SaveAs4（advanced_api.object call）被拒',
    refusedObject.ok === false && refusedObject.error.code === 'GATE_BYPASS_REFUSED'
      && refusedObject.error.detail?.path === 'advanced_api.object', refusedObject.error?.detail)
  const batchCall = {
    action: 'batch', designId,
    ops: [
      { op: 'invoke', args: { target: 'doc', member: 'SaveAs4', designId } },
      { op: 'export', args: { designId } },
    ],
  }
  const refusedBatch = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'advanced_api', args: batchCall })
  check('F4 advanced_api.batch 混合步骤被拒（invoke SaveAs4 + export）',
    refusedBatch.ok === false && refusedBatch.error.code === 'GATE_BYPASS_REFUSED'
      && refusedBatch.error.detail?.path === 'advanced_api.batch', refusedBatch.error?.detail)

  const noId = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'job', args: { action: 'submit', op: 'save', args: {} } })
  check('F4 绕门调用缺 designId → DESIGN_ID_REQUIRED（与桥接器同码）',
    noId.ok === false && noId.error.code === 'DESIGN_ID_REQUIRED', noId.error?.code)
  const noIdAdv = checkSavePath({
    dataDir, clientId: 'mcp:111', toolName: 'advanced_api',
    args: { action: 'invoke', target: 'doc', member: 'SaveAs4' },
  })
  check('F4 advanced_api 缺 designId → DESIGN_ID_REQUIRED', noIdAdv.ok === false && noIdAdv.error.code === 'DESIGN_ID_REQUIRED',
    noIdAdv.error?.code)

  // deliver 成功 → 审批钉在当前 revision 上 → 同版的 save/export 放行
  bumpRevision({ dataDir, designId })
  recordDeliveryApproval({ dataDir, designId, kind: 'sldprt', path: 'C:\\x\\锁盖.SLDPRT', bytes: 1234 })
  const record = readLiveRecord({ dataDir, designId })
  check('F4 deliver 审批被记下（判据是服务自己写的账）', deliveryApproved(record) === true, record.delivery)
  const allowed = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'job', args: jobCall })
  check('F4 交付通过后同一版的 job save 放行', allowed.ok === true && allowed.bypassed === false, allowed)
  const allowedAdv = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'advanced_api', args: invokeCall })
  check('F4 交付通过后同一版的 advanced_api SaveAs4 放行', allowedAdv.ok === true && allowedAdv.bypassed === false, allowedAdv)

  // 几何再改一次：旧审批失效，save 回到被拒
  bumpRevision({ dataDir, designId })
  const stale = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'job', args: jobCall })
  check('F4 改过几何后旧审批失效 → save 再次被拒',
    stale.ok === false && stale.error.code === 'GATE_BYPASS_REFUSED', stale.error?.code)
  check('F4 失效时的理由里写出「最近审批是上一版」', /最近一次通过的交付审查是 1/.test(stale.error.message),
    stale.error.detail)
  const staleAdv = checkSavePath({ dataDir, clientId: 'mcp:111', toolName: 'advanced_api', args: invokeCall })
  check('F4 改过几何后 advanced_api SaveAs4 也回到被拒', staleAdv.ok === false && staleAdv.error.code === 'GATE_BYPASS_REFUSED',
    staleAdv.error?.code)

  // 逃生口：force:"manual" 放行并留痕（时间 / designId / op / clientId / 原因）
  const forced = checkSavePath({
    dataDir,
    clientId: 'mcp:222',
    toolName: 'job',
    args: { ...jobCall, force: 'manual', reason: '门禁自己坏了（GATE_UNREACHABLE）' },
  })
  check('F4 force:"manual" 放行', forced.ok === true && forced.bypassed === true, forced)
  const logPath = join(dataDir, 'review', 'bypass.jsonl')
  const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  check('F4 绕门留痕写到 review/bypass.jsonl', lines.length === 1, lines.length)
  const line = lines[0] ?? {}
  check('F4 留痕含时间 / designId / op / clientId / 原因',
    typeof line.at === 'string' && line.designId === designId && line.op === 'save'
      && line.clientId === 'mcp:222' && line.reason === '门禁自己坏了（GATE_UNREACHABLE）',
    line)
  check('F4 留痕里带着当时的 revision 与审批状态', line.detail?.revision === record.revision + 1, line.detail)

  // 没有理由也必须留痕（写「(未说明)」），不能默默放行
  const forcedNoReason = checkSavePath({ dataDir, clientId: 'mcp:333', toolName: 'job', args: { ...jobCall, force: 'manual' } })
  const lines2 = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((entry) => JSON.parse(entry))
  check('F4 没写 reason 时留痕为 (未说明)', forcedNoReason.ok === true && lines2.at(-1)?.reason === '(未说明)',
    lines2.at(-1))
  rmSync(dataDir, { recursive: true, force: true })
}

// ── F4（接线）：真 MCP 会话里 job/model/task/advanced_api 的存盘调用在进 handler 之前就被拒 ──
// 被拒发生在碰 broker / 桥接器之前，所以这条用例不需要 SOLIDWORKS，也不会拉起任何进程。
{
  const dataDir = mkdtempSync(join(tmpdir(), 'sw-gate-wire-'))
  const session = openSession({
    env: {
      ...process.env,
      SW_MCP_DATA: dataDir,
      SW_MCP_SESSION_ID: 'mcp:wire-test',
      SW_MCP_BROKER_PIPE: `\\\\.\\pipe\\sw-mcp-gate-bypass-nonexistent-${process.pid}`,
    },
  })
  try {
    await session.start()
    const listed0 = await session.call('tools/list', {})
    const initial = (listed0.tools ?? []).map((tool) => tool.name)
    check('前置：默认工具面没有 job/task/advanced_api（按需组）',
      !initial.includes('job') && !initial.includes('task') && !initial.includes('advanced_api'), initial)

    // job / task 是整工具按需；advanced_api 是 model 的按需分组。
    for (const capability of ['job', 'task', 'advanced_api']) {
      const act = await session.tool('catalog', { action: 'activate', capability })
      check(`前置：激活按需组 ${capability}`, act.status === 'ok', act.summary?.slice(0, 60))
    }

    const jobSave = await session.tool('job', { action: 'submit', op: 'save', args: { designId: 'x', path: 'C:\\x\\a.sldprt' } })
    check('F4 真会话：job submit op=save 被 GATE_BYPASS_REFUSED 拒',
      jobSave.status === 'failed' && jobSave.extra?.error?.code === 'GATE_BYPASS_REFUSED',
      jobSave.extra?.error?.code ?? jobSave.summary)
    check('F4 真会话：拒绝理由告诉它先 capture + deliver',
      /先 capture/.test(jobSave.summary ?? '') && /deliver/.test(jobSave.summary ?? ''), jobSave.summary)

    const invoke = await session.tool('advanced_api', { action: 'invoke', designId: 'x', target: 'doc', member: 'SaveAs4' })
    check('F4 真会话：advanced_api invoke SaveAs4 被拒',
      invoke.extra?.error?.code === 'GATE_BYPASS_REFUSED', invoke.extra?.error?.code ?? invoke.summary)

    const objectCall = await session.tool('advanced_api', {
      action: 'object', objectAction: 'call', designId: 'x', target: 'doc', member: 'SaveAs4',
    })
    check('F4 真会话：advanced_api object call SaveAs4 被拒',
      objectCall.extra?.error?.code === 'GATE_BYPASS_REFUSED', objectCall.extra?.error?.code ?? objectCall.summary)

    const task = await session.tool('task', {
      action: 'run',
      tasks: [{ id: 'a', op: 'export', args: { designId: 'x' } }],
    })
    check('F4 真会话：task 里的 export 被拒',
      task.extra?.error?.code === 'GATE_BYPASS_REFUSED', task.extra?.error?.code ?? task.summary)

    // C2：advanced_api.batch 先过参数校验，再看保存门；非法 ops 回 BAD_ARGUMENT
    const badBatch = await session.tool('advanced_api', { action: 'batch', designId: 'x', ops: [{ op: 'invoke', args: { target: 'doc' } }] })
    check('C2 真会话：advanced_api.batch 缺 member 的参数错误回 BAD_ARGUMENT（不再跳过校验）',
      badBatch.status === 'failed' && badBatch.extra?.error?.code === 'BAD_ARGUMENT', badBatch.extra?.error?.code ?? badBatch.summary)

    const batch = await session.tool('advanced_api', { action: 'batch', designId: 'x', ops: [{ op: 'export', args: { designId: 'x' } }] })
    check('C2 真会话：advanced_api.batch export 被 GATE_BYPASS_REFUSED 拒',
      batch.extra?.error?.code === 'GATE_BYPASS_REFUSED', batch.extra?.error?.code ?? batch.summary)
    check('C2 真会话：batch 被拒时 op 记的是 advanced_api.batch 而不是 model.batch',
      String(batch.summary ?? '').includes('advanced_api.batch'), batch.summary?.slice(0, 120))

    const noId = await session.tool('job', { action: 'submit', op: 'export', args: {} })
    check('F4 真会话：绕门调用缺 designId → DESIGN_ID_REQUIRED',
      noId.extra?.error?.code === 'DESIGN_ID_REQUIRED', noId.extra?.error?.code ?? noId.summary)

    // 工具描述必须写明 save/export 受交付门约束 —— 否则模型只会撞墙。
    const listed = await session.call('tools/list', {})
    const jobTool = (listed.tools ?? []).find((tool) => tool.name === 'job')
    const advancedTool = (listed.tools ?? []).find((tool) => tool.name === 'advanced_api')
    const deliverTool = (listed.tools ?? []).find((tool) => tool.name === 'deliver')
    check('F4 job 工具描述写明 save/export 绕门并给出逃生口',
      /GATE_BYPASS_REFUSED/.test(jobTool?.description ?? '') && /force:"manual"/.test(jobTool?.description ?? ''),
      (jobTool?.description ?? '').slice(0, 160))
    check('F4 advanced_api 工具描述写明 SaveAs*/save/export 会被拒',
      /SaveAs/.test(advancedTool?.description ?? '') && /GATE_BYPASS_REFUSED/.test(advancedTool?.description ?? ''),
      (advancedTool?.description ?? '').slice(-160))
    check('F4 deliver 工具描述写明只有它能写文件 / 需要 designId 与当前图',
      /只有 deliver|只能走 deliver/.test(deliverTool?.description ?? '') && /designId/.test(deliverTool?.description ?? '')
        && /图/.test(deliverTool?.description ?? ''),
      (deliverTool?.description ?? '').slice(0, 160))
  } finally {
    session.close()
  }
  rmSync(dataDir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const failure of failures) console.log(`  · ${failure}`)
  process.exit(1)
}
