// 交付前的纯程序化证据门离线回归（无模型、无哈希）。
// 2.0.0 追加：C4 update_goal 标准参数、C1 拆组工具/action 集合（从真实 TOOL_SPLITS
// 派生）、C2 advanced_api 绕门分类、S4 模块重挂载的会话状态隔离。
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, evaluateDeliveryEvidence } from '../preset/review-gate.js'
import { TOOL_SPLITS } from '../server/tool-face.mjs'
import {
  imageOriginFor, isMutatingCall, isVerifyCall, takesPictureCall,
} from '../server/live-actions.mjs'
import { checkSavePath, classifySaveCall } from '../server/review-guard.mjs'
import { bumpRevision, recordDeliveryApproval } from '../server/review-live.mjs'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) passed += 1
  else failures.push(name)
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}`)
  if (!condition && detail !== undefined) console.log(`      ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
}

const PNG_1x1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001' +
  '0d0a2db40000000049454e44ae426082', 'hex')
const dir = mkdtempSync(join(tmpdir(), 'sw-gate-'))
const shot = join(dir, 'shot.png')
writeFileSync(shot, PNG_1x1)
process.env.SW_MCP_DATA = mkdtempSync(join(tmpdir(), 'sw-gate-data-'))

function makeContext() {
  const handlers = new Map()
  const warnings = []
  const ctx = {
    logger: { warn: (m) => warnings.push(m), info: () => {} },
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    async fire(event, payload, fallback) {
      for (const handler of handlers.get(event) ?? []) return handler(payload, fallback)
      return fallback()
    },
  }
  return { ctx, warnings }
}

const execOf = (name, args = {}, sid = 's1') => ({ name, arguments: args, agent: { id: sid, session: { id: sid } } })
const okEnv = (extra = {}) => ({ content: [{ type: 'text', text: JSON.stringify({ status: 'ok', designId: 'p1', ...extra }) }] })

// 1. 缺 designId 拒绝
{
  const { ctx } = makeContext()
  apply(ctx, {})
  const res = await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', {}, 's1'), async () => ({ kind: 'allow' }))
  check('未提供 designId 时拒绝交付', res.kind === 'deny' && res.reason.includes('DESIGN_ID_REQUIRED'), res)
}

// 2. 无当前版本截图拒绝；补 capture 后放行
{
  const { ctx } = makeContext()
  apply(ctx, {})
  await ctx.fire('tools/execute', execOf('mcp__sw__model', { action: 'build' }, 's2'), async () => okEnv())
  const denied = await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId: 'p1' }, 's2'), async () => ({ kind: 'allow' }))
  check('无当前版本截图时拒绝交付', denied.kind === 'deny' && denied.reason.includes('NO_CURRENT_VIEW'), denied)

  await ctx.fire('tools/execute', execOf('mcp__sw__capture', { view: 'iso' }, 's2'), async () => okEnv({ artifacts: [{ kind: 'image', path: shot }] }))
  const allowed = await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId: 'p1' }, 's2'), async () => ({ kind: 'allow' }))
  check('补当前版本截图后放行', allowed.kind === 'allow', allowed)
}

// 3. 连续 3 次硬失败触发三轮止损熔断
{
  const { ctx } = makeContext()
  apply(ctx, {})
  await ctx.fire('tools/execute', execOf('mcp__sw__model', { action: 'build' }, 's3'), async () => okEnv())
  await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId: 'p1' }, 's3'), async () => ({ kind: 'allow' }))
  await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId: 'p1' }, 's3'), async () => ({ kind: 'allow' }))
  const third = await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId: 'p1' }, 's3'), async () => ({ kind: 'allow' }))
  check('连续 3 次失败触发 GATE_UNREACHABLE 止损', third.kind === 'deny' && third.reason.includes('GATE_UNREACHABLE'), third)
}

// 4. 旧时间戳输出文件被拦截（基于 mtime，不算哈希）
{
  const staleFile = join(dir, 'old.SLDPRT')
  writeFileSync(staleFile, 'old')
  const past = new Date(Date.now() - 60_000)
  utimesSync(staleFile, past, past)
  const ev = evaluateDeliveryEvidence({
    designId: 'p1',
    revision: 1,
    lastMutationAt: Date.now(),
    images: [{ path: shot, atRevision: 1, origin: 'capture' }],
  }, { arguments: { path: staleFile } })
  check('早于最近一次几何修改的旧产物触发 ARTIFACT_STALE', ev.ok === false && ev.code === 'ARTIFACT_STALE', ev)
}

// 5. force:"manual" 逃生口放行
{
  const { ctx } = makeContext()
  apply(ctx, {})
  await ctx.fire('tools/execute', execOf('mcp__sw__model', { action: 'build' }, 's5'), async () => okEnv())
  const forced = await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId: 'p1', force: 'manual', reason: 'test' }, 's5'), async () => ({ kind: 'allow' }))
  check('force:"manual" 允许放行并留痕', forced.kind === 'allow', forced)
}

// 6. C4：update_goal complete 用标准参数（DSH schema 没有 designId）必须能完成；deliver 仍要 designId
{
  const { ctx } = makeContext()
  apply(ctx, {})
  const goal = await ctx.fire('tools/pre-execute',
    execOf('update_goal', { goal_id: 'goal_x', revision: 2, action: 'complete' }, 's-goal'), async () => ({ kind: 'allow' }))
  check('C4 update_goal complete（标准参数、无 designId）不被门禁拦', goal?.kind === 'allow', goal)
  const started = await ctx.fire('tools/pre-execute',
    execOf('update_goal', { action: 'start', objective: 'x' }, 's-goal'), async () => ({ kind: 'allow' }))
  check('C4 update_goal 其他 action 也不被门禁拦', started?.kind === 'allow', started)
  const deliver = await ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', {}, 's-goal'), async () => ({ kind: 'allow' }))
  check('C4 移出 update_goal 后 deliver 仍要求 designId（证据门保留）',
    deliver?.kind === 'deny' && /DESIGN_ID_REQUIRED/.test(String(deliver.reason)), deliver)
}

// 7. C1：按真实 TOOL_SPLITS 派生「哪些 action 改几何」，不手写旧 mcp__sw__model/inspect 名单
{
  // 每个真实分组应被覆盖；TOOL_SPLITS 加了新组/新 action 时这里会失败，提醒补分类。
  const expected = {
    model: { mutating: ['build', 'edit', 'create', 'rebuild', 'undo', 'pattern', 'helix', 'sweep', 'loft'], readonly: ['plan', 'diff'] },
    assembly: { mutating: ['assemble', 'mate', 'mateDelete', 'mateLock', 'componentLock', 'componentRotate', 'componentTranslate', 'drive'], readonly: ['components'] },
    drawing: { mutating: ['drawing'], readonly: [] },
    advanced_api: { mutating: ['invoke', 'object', 'batch'], readonly: ['kinds'] },
    qa: { mutating: [], readonly: ['verify', 'evidence', 'review', 'snapshot', 'compare'] },
    inspect: { mutating: [], readonly: ['model', 'faces', 'bodies', 'sketch', 'figure', 'measure'] },
    assembly_inspect: { mutating: [], readonly: ['assembly', 'assemblyFaces', 'mates'] },
    constraints: { mutating: ['relations', 'dimensions'], readonly: [] },
    workspace: { mutating: [], readonly: ['preflight', 'brief', 'projects', 'project', 'resume', 'history', 'read', 'open', 'search', 'lesson'] },
    workspace_ops: { mutating: [], readonly: ['status', 'instances', 'reap', 'ui', 'reload', 'cleanup', 'reclaim', 'closePath', 'close', 'quit', 'logs'] },
  }
  const groups = Object.values(TOOL_SPLITS).flatMap((list) => list)
  const realNames = groups.map((group) => group.name)
  check('C1 覆盖所有真实 TOOL_SPLITS 分组（新增分组必须补分类测试）',
    realNames.every((name) => Object.hasOwn(expected, name)), { real: realNames, covered: Object.keys(expected) })
  for (const group of groups) {
    const spec = expected[group.name]
    if (spec === undefined) continue
    const actualActions = [...group.actions].sort()
    const expectedActions = [...spec.mutating, ...spec.readonly].sort()
    check(`C1 ${group.name}.actions 与真实 TOOL_SPLITS 一致（分类名单没有漏/多）`,
      JSON.stringify(actualActions) === JSON.stringify(expectedActions), { actualActions, expectedActions })
    for (const action of spec.mutating) {
      let args = { action }
      if (action === 'relations') args = { action: 'relations', relationAction: 'add' }
      if (action === 'dimensions') args = { action: 'dimensions', dimensionAction: 'edit' }
      check(`C1 ${group.name}.${action} 是改几何动作（review-gate 会刷新 lastMutationAt / revision）`,
        isMutatingCall(group.name, args) === true && isMutatingCall(`mcp__sw__${group.name}`, args) === true, args)
    }
    for (const action of spec.readonly) {
      if (group.name === 'constraints') continue // constraints 只有写子动作在 spec.mutating，读子动作下面单测
      check(`C1 ${group.name}.${action} 不算改几何`, isMutatingCall(group.name, { action }) === false, action)
    }
  }
  // constraints 的读子动作 / 写子动作按子动作区分（不是整个 relations 都算写）
  check('C1 constraints.relations list/infer 不算写', isMutatingCall('constraints', { action: 'relations', relationAction: 'list' }) === false
    && isMutatingCall('constraints', { action: 'relations', relationAction: 'infer' }) === false)
  check('C1 constraints.relations add/remove/edit/apply/clear 算写',
    ['add', 'remove', 'edit', 'apply', 'clear'].every((relationAction) => isMutatingCall('constraints', { action: 'relations', relationAction }) === true))
  check('C1 constraints.relations apply=true（旧写法）算写', isMutatingCall('constraints', { action: 'relations', apply: true }) === true)
  check('C1 constraints.dimensions add/edit/remove 算写、list 不算',
    ['add', 'edit', 'remove'].every((dimensionAction) => isMutatingCall('constraints', { action: 'dimensions', dimensionAction }) === true)
      && isMutatingCall('constraints', { action: 'dimensions', dimensionAction: 'list' }) === false)

  // verify / 图片归源 / 取图工具：qa 拆组后都要认
  check('C1 qa.verify 被识别为 verify 调用（旧代码只认 inspect）',
    isVerifyCall('qa', { action: 'verify' }) === true && isVerifyCall('mcp__sw__qa', { action: 'verify' }) === true)
  check('C1 legacy inspect.verify 仍识别；constraints/model 的 verify 不算', isVerifyCall('inspect', { action: 'verify' }) === true
    && isVerifyCall('constraints', { action: 'verify' }) === false && isVerifyCall('model', { action: 'verify' }) === false)
  check('C1 takesPicture：capture / inspect 原工具拆出的 qa 都带图',
    takesPictureCall('capture') === true && takesPictureCall('mcp__sw__qa') === true && takesPictureCall('inspect') === true
      && takesPictureCall('deliver') === false && takesPictureCall('model') === false)
  check('C1 图片归源：qa.compare→compare、qa.snapshot→capture、inspect.figure→figure、capture→capture',
    imageOriginFor('qa', { action: 'compare' }) === 'compare' && imageOriginFor('mcp__sw__qa', { action: 'snapshot' }) === 'capture'
      && imageOriginFor('inspect', { action: 'figure' }) === 'figure' && imageOriginFor('capture', {}) === 'capture')
  check('C1 actions 集合含 pattern/helix/sweep/loft 且大小写不敏感的 mcp 前缀不影响判断',
    ['pattern', 'helix', 'sweep', 'loft'].every((action) => isMutatingCall('mcp__sw__model', { action }) === true))
}

// 8. C2：advanced_api invoke / object(call) / batch 都是绕门存盘
{
  const cases = [
    ['advanced_api invoke SaveAs4', 'advanced_api', { action: 'invoke', target: 'doc', member: 'SaveAs4', designId: 'd' }, true],
    ['advanced_api object call SaveAs4', 'advanced_api', { action: 'object', objectAction: 'call', member: 'SaveAs4', designId: 'd' }, true],
    ['advanced_api batch export', 'advanced_api', { action: 'batch', ops: [{ op: 'export', args: {} }], designId: 'd' }, true],
    ['advanced_api batch invoke SaveAs', 'advanced_api', { action: 'batch', ops: [{ op: 'invoke', args: { member: 'SaveAs' } }], designId: 'd' }, true],
    ['advanced_api batch object call SaveAs3', 'advanced_api', { action: 'batch', ops: [{ op: 'object', args: { action: 'call', member: 'SaveAs3' } }], designId: 'd' }, true],
    ['advanced_api invoke GetTitle（正常）', 'advanced_api', { action: 'invoke', target: 'doc', member: 'GetTitle', designId: 'd' }, false],
    ['advanced_api object get SaveAs4（读不是存）', 'advanced_api', { action: 'object', objectAction: 'get', member: 'SaveAs4', designId: 'd' }, false],
    ['advanced_api batch build（正常）', 'advanced_api', { action: 'batch', ops: [{ op: 'build' }], designId: 'd' }, false],
  ]
  for (const [label, tool, args, expected] of cases) {
    check(`C2 分类：${label} → ${expected ? '绕门' : '放行'}`, (classifySaveCall(tool, args) !== null) === expected, classifySaveCall(tool, args))
  }
  check('C2 mcp__sw__advanced_api 前缀也识别', classifySaveCall('mcp__sw__advanced_api', { action: 'invoke', member: 'SaveAs4', designId: 'd' })?.path === 'advanced_api.invoke')
  const dataDir = mkdtempSync(join(tmpdir(), 'sw-gate-c2-'))
  const refused = checkSavePath({ dataDir, clientId: 'mcp:c2', toolName: 'advanced_api', args: { action: 'invoke', target: 'doc', member: 'SaveAs4', designId: 'd' } })
  check('C2 未审批 advanced_api invoke SaveAs4 → GATE_BYPASS_REFUSED', refused.ok === false && refused.error.code === 'GATE_BYPASS_REFUSED', refused.error?.code)
  bumpRevision({ dataDir, designId: 'd' })
  recordDeliveryApproval({ dataDir, designId: 'd', kind: 'sldprt' })
  const allowed = checkSavePath({ dataDir, clientId: 'mcp:c2', toolName: 'advanced_api', args: { action: 'invoke', target: 'doc', member: 'SaveAs4', designId: 'd' } })
  check('C2 同版已 deliver 审批的 advanced_api save 放行', allowed.ok === true, allowed)
  bumpRevision({ dataDir, designId: 'd' })
  const stale = checkSavePath({ dataDir, clientId: 'mcp:c2', toolName: 'advanced_api', args: { action: 'invoke', target: 'doc', member: 'SaveAs4', designId: 'd' } })
  check('C2 几何再改一次 → advanced_api save 的旧审批失效', stale.ok === false && stale.error.code === 'GATE_BYPASS_REFUSED', stale.error?.code)
}

// 9. S4：同一进程里两次挂载 review-gate，会话内存状态互不继承（模块级 SESSIONS 已移进 apply 闭包）
{
  const a = makeContext()
  const b = makeContext()
  apply(a.ctx, {})
  apply(b.ctx, {})
  const sid = 'remount-1'
  const designId = 'remount-design'
  await a.ctx.fire('tools/execute', execOf('mcp__sw__model', { action: 'build' }, sid), async () => okEnv({ designId }))
  await a.ctx.fire('tools/execute', execOf('mcp__sw__capture', { action: 'capture' }, sid), async () => okEnv({ designId, artifacts: [{ kind: 'image', path: shot }] }))
  const inherited = await b.ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId }, sid), async () => ({ kind: 'allow' }))
  check('S4 新挂载不继承旧挂载的内存证据（NO_CURRENT_VIEW）',
    inherited?.kind === 'deny' && /NO_CURRENT_VIEW/.test(String(inherited.reason)), inherited?.kind)
  await b.ctx.fire('tools/execute', execOf('mcp__sw__model', { action: 'build' }, sid), async () => okEnv({ designId }))
  await b.ctx.fire('tools/execute', execOf('mcp__sw__capture', { action: 'capture' }, sid), async () => okEnv({ designId, artifacts: [{ kind: 'image', path: shot }] }))
  const own = await b.ctx.fire('tools/pre-execute', execOf('mcp__sw__deliver', { designId }, sid), async () => ({ kind: 'allow' }))
  check('S4 新挂载看到自己的 build+capture 后正常放行', own?.kind === 'allow', own?.kind)
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
