// 交付前的纯程序化证据门离线回归（无模型、无哈希）。
import { mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, evaluateDeliveryEvidence } from '../preset/review-gate.js'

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

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) process.exit(1)
