// 只读通道的写子动作守卫（2.0.0 拆分工具面后的离线验收：不需要 SOLIDWORKS，也不起 broker）。
//
// 背景（独立审计 S1）：SW_MCP_TOOLS 白名单只按**工具名**裁剪。1.x 的 inspect 一个工具
// 里同时带着读与写子动作 —— relationAction 的 add/remove/edit/apply/clear、
// dimensionAction 的 add/edit/remove 原样转给桥接器的写路径。于是「只读」MCP
// （mcp__sw-ro__inspect）实际能改用户文档。
//
// 2.0.0 把 constraints（relations/dimensions）从 inspect 拆成独立工具后，风险面变成：
//   · 只给 SW_MCP_TOOLS=inspect 时，inspect 组本身只有六个只读 action（不再有
//     relations/dimensions/verify/review），写路径根本不在 schema 里；
//   · 显式把 constraints 加进白名单（只读审查要读关系时）时，写子动作仍必须在进入
//     handler/桥接器之前以 READ_ONLY_TOOLSET 拒；readOnlyWriteAttempt 按原工具名
//     （inspect + constraints）判，而不是只认 inspect。
//
// 怎么证明「在进入桥接器之前」就拒了：把桥接器 exe 钉在一个**不存在**的路径
// （SW_MCP_CONFIG 的 bridgeExe）。守卫生效则报 READ_ONLY_TOOLSET；没生效走到
// startBridge 会报 BRIDGE_MISSING。所以「错误码是 READ_ONLY_TOOLSET 而不是
// BRIDGE_MISSING」本身就是「没碰桥接器」的证据；同时这个测试绝不可能碰到正在
// 运行的 SOLIDWORKS。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSession } from './lib/mcp.mjs'
import { TOOL_SPLITS } from '../server/tool-face.mjs'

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

const work = mkdtempSync(join(tmpdir(), 'sw-mcp-read-only-guard-'))
const dataDir = join(work, 'data')
mkdirSync(dataDir, { recursive: true })
const fakeBridge = join(work, 'no-such-bridge', 'SwBridge.exe')
const configPath = join(work, 'sw.config.json')
writeFileSync(configPath, JSON.stringify({ bridgeExe: fakeBridge }), 'utf8')

const baseEnv = {
  ...process.env,
  SW_MCP_DATA: dataDir,
  SW_MCP_CONFIG: configPath,
  SW_MCP_BROKER: '0',
}
delete baseEnv.SW_MCP_TOOLS

const codeOf = (result) => result?.extra?.error?.code ?? null
const toolsOf = async (session) => {
  const listed = await session.call('tools/list', {})
  return Array.isArray(listed?.tools) ? listed.tools : []
}
const toolNames = async (session) => (await toolsOf(session)).map((tool) => tool.name).sort()
const actionEnum = (tool) => tool?.inputSchema?.properties?.action?.enum ?? null

// 真实分组名 / action 从 TOOL_SPLITS 派生，不手写老名字。
const inspectGroupActions = TOOL_SPLITS.inspect.find((group) => group.name === 'inspect')?.actions ?? []
const constraintsGroupActions = TOOL_SPLITS.inspect.find((group) => group.name === 'constraints')?.actions ?? []
const BRIDGE_PINNED = 'BRIDGE_MISSING'

try {
  // ────────────────────────────────────────── 1. SW_MCP_TOOLS=inspect：只有只读 inspect
  const ro = openSession({ env: { ...baseEnv, SW_MCP_TOOLS: 'inspect' } })
  await ro.start()
  try {
    const names = await toolNames(ro)
    check('SW_MCP_TOOLS=inspect：tools/list 只有 inspect', names.length === 1 && names[0] === 'inspect', names)

    const inspectTool = (await toolsOf(ro)).find((tool) => tool.name === 'inspect')
    check('只读实例 inspect 的 action 枚举 = 真实 inspect 组的只读 action（从 TOOL_SPLITS 派生）',
      JSON.stringify(actionEnum(inspectTool)) === JSON.stringify(inspectGroupActions),
      { got: actionEnum(inspectTool), expected: inspectGroupActions })
    const props = inspectTool?.inputSchema?.properties ?? {}
    check('只读 inspect 的展示 schema 不再列已迁走的 relations/dimensions/verify/review',
      props.relationAction === undefined && props.dimensionAction === undefined
        && !(actionEnum(inspectTool) ?? []).some((a) => ['relations', 'dimensions', 'verify', 'review'].includes(a)),
      actionEnum(inspectTool))

    // 旧 1.x 的写子动作经 inspect 调：现在连 handler 都到不了（schema 直接拒），不碰桥接器。
    for (const [label, args] of [
      ['relations add', { action: 'relations', relationAction: 'add', relations: [{ type: 'coincident', refs: ['l1:end', 'l2:start'] }] }],
      ['dimensions edit', { action: 'dimensions', dimensionAction: 'edit', dimensions: [{ index: 1, valueMm: 41 }] }],
      ['verify', { action: 'verify', expect: {} }],
    ]) {
      const result = await ro.tool('inspect', { ...args, designId: 'guard-fixture' })
      check(`只读实例：inspect ${label} 被 schema 拒（旧写路径已不在 inspect 组，没碰桥接器）`,
        result?.status === 'error' && /Invalid option|Invalid arguments/.test(String(result?.summary ?? '')),
        { status: result?.status, summary: String(result?.summary ?? '').slice(0, 100) })
      check(`只读实例：inspect ${label} 的拒绝不是桥接器错误`, codeOf(result) !== BRIDGE_PINNED, codeOf(result))
    }

    // 只读 action 照常放行到桥接器（桥接器被钉死 → BRIDGE_MISSING）。
    for (const [what, args] of [['model', { action: 'model' }], ['bodies', { action: 'bodies' }], ['measure holes', { action: 'measure', measure: { kind: 'holes' } }]]) {
      const result = await ro.tool('inspect', { ...args, designId: 'guard-fixture' })
      check(`只读实例：inspect ${what} 不被守卫拦截（能走到桥接器）`, codeOf(result) === BRIDGE_PINNED, codeOf(result))
    }

    // SW_MCP_TOOLS=inspect 时 catalog 本身也不在工具面：按需组无法靠激活绕过白名单。
    for (const capability of ['qa', 'constraints', 'assembly']) {
      const activated = await ro.tool('catalog', { action: 'activate', capability })
      check(`只读实例（仅 inspect）：catalog 不可用，无法 activate ${capability} 绕过白名单`,
        activated?.status === 'error' && /catalog not found/i.test(String(activated?.summary ?? '')),
        { status: activated?.status, summary: String(activated?.summary ?? '').slice(0, 80) })
    }
  } finally {
    ro.close()
  }

  // 若把 catalog 也放进白名单（有人想「只看不写」地用它查能力），activateCapability
  // 自己还要按白名单拒掉不在名单里的按需组 —— 不能靠激活长出写工具。
  const roCatalog = openSession({ env: { ...baseEnv, SW_MCP_TOOLS: 'inspect,catalog' } })
  await roCatalog.start()
  try {
    for (const capability of ['qa', 'assembly']) {
      const activated = await roCatalog.tool('catalog', { action: 'activate', capability })
      check(`只读实例（inspect,catalog）：catalog.activate ${capability} 被 READ_ONLY_TOOLSET 拒`,
        codeOf(activated) === 'READ_ONLY_TOOLSET', { code: codeOf(activated), summary: String(activated?.summary ?? '').slice(0, 120) })
    }
    // constraints 是核心组：activate 回 ALREADY_CORE（「启动即注册」），但它被白名单
    // 裁掉了，并不在工具面里 —— 不能靠这一句就以为能调它。
    const activateConstraints = await roCatalog.tool('catalog', { action: 'activate', capability: 'constraints' })
    check('只读实例（inspect,catalog）：constraints 不在白名单 → 虽回 ALREADY_CORE 但未注册',
      codeOf(activateConstraints) === 'ALREADY_CORE' && !(await toolNames(roCatalog)).includes('constraints'),
      { code: codeOf(activateConstraints), names: await toolNames(roCatalog) })
    const namesAfter = await toolNames(roCatalog)
    check('只读实例（inspect,catalog）：被拒后工具面仍只有 catalog + inspect',
      namesAfter.length === 2 && namesAfter.includes('inspect') && namesAfter.includes('catalog'), namesAfter)
  } finally {
    roCatalog.close()
  }

  // ────────────────────────────────────────── 2. SW_MCP_TOOLS=inspect,constraints：读关系/尺寸，写子动作仍拒
  const rc = openSession({ env: { ...baseEnv, SW_MCP_TOOLS: 'inspect,constraints' } })
  await rc.start()
  try {
    const names = await toolNames(rc)
    check('SW_MCP_TOOLS=inspect,constraints：工具面是 inspect + constraints',
      names.length === 2 && names.includes('inspect') && names.includes('constraints'), names)

    const constraintsTool = (await toolsOf(rc)).find((tool) => tool.name === 'constraints')
    check('constraints 的 action 枚举 = 真实 constraints 组（relations / dimensions，从 TOOL_SPLITS 派生）',
      JSON.stringify(actionEnum(constraintsTool)) === JSON.stringify(constraintsGroupActions),
      { got: actionEnum(constraintsTool), expected: constraintsGroupActions })

    // 2.0.0 的写子动作在 constraints 工具下：守卫按原工具名判，进桥接器之前拒。
    const writeCases = [
      { name: 'relations add', args: { action: 'relations', relationAction: 'add', relations: [{ type: 'coincident', refs: ['l1:end', 'l2:start'] }] }, field: 'relationAction' },
      { name: 'relations remove', args: { action: 'relations', relationAction: 'remove', relationIds: [1] }, field: 'relationAction' },
      { name: 'relations edit', args: { action: 'relations', relationAction: 'edit', relationIds: [1] }, field: 'relationAction' },
      { name: 'relations apply', args: { action: 'relations', relationAction: 'apply' }, field: 'relationAction' },
      { name: 'relations clear', args: { action: 'relations', relationAction: 'clear', confirm: true }, field: 'relationAction' },
      { name: 'relations apply=true（旧写法）', args: { action: 'relations', apply: true }, field: 'apply' },
      { name: 'dimensions add', args: { action: 'dimensions', dimensionAction: 'add', dimensions: [{ kind: 'distance', refs: ['seg:1'], valueMm: 40 }] }, field: 'dimensionAction' },
      { name: 'dimensions edit', args: { action: 'dimensions', dimensionAction: 'edit', dimensions: [{ index: 1, valueMm: 41 }] }, field: 'dimensionAction' },
      { name: 'dimensions remove', args: { action: 'dimensions', dimensionAction: 'remove', dimensions: [{ index: 1 }] }, field: 'dimensionAction' },
    ]
    for (const item of writeCases) {
      const result = await rc.tool('constraints', { ...item.args, designId: 'guard-fixture' })
      const code = codeOf(result)
      const detail = result?.extra?.error?.detail ?? {}
      check(`只读实例：constraints ${item.name} 被 READ_ONLY_TOOLSET 拒（没碰桥接器）`,
        result?.status === 'failed'
        && code === 'READ_ONLY_TOOLSET'
        && detail.field === item.field
        && /进入桥接器之前/.test(result?.extra?.error?.message ?? ''),
        { status: result?.status, code, detail })
    }

    // 「没碰桥接器」的另一半证据：写调用没有报被钉死的 BRIDGE_MISSING。
    const add = await rc.tool('constraints', { action: 'relations', relationAction: 'add', designId: 'guard-fixture' })
    check('只读实例：constraints 写子动作没有落到桥接器（错误码不是 BRIDGE_MISSING）',
      codeOf(add) !== BRIDGE_PINNED, codeOf(add))

    // 读子动作照样放行到桥接器（BRIDGE_MISSING 说明过了守卫）。
    for (const [what, args] of [
      ['relations list', { action: 'relations', relationAction: 'list' }],
      ['relations 默认（不写 relationAction）', { action: 'relations' }],
      ['relations infer（只推断不写入）', { action: 'relations', relationAction: 'infer' }],
      ['dimensions list', { action: 'dimensions', dimensionAction: 'list' }],
    ]) {
      const result = await rc.tool('constraints', { ...args, designId: 'guard-fixture' })
      check(`只读实例：constraints ${what} 不被只读守卫拦截（能走到桥接器）`, codeOf(result) === BRIDGE_PINNED, codeOf(result))
    }
  } finally {
    rc.close()
  }

  // ────────────────────────────────────────── 3. 默认实例（无白名单）：行为不变，写调用照旧放行到桥接器
  const full = openSession({ env: baseEnv })
  await full.start()
  try {
    const names = await toolNames(full)
    check('不带白名单：核心工具都在（inspect / constraints / model 等）',
      names.includes('inspect') && names.includes('constraints') && names.includes('model') && names.length > 3, names)

    for (const [what, args] of [
      ['relations relationAction=add', { action: 'relations', relationAction: 'add', relations: [{ type: 'coincident', refs: ['l1:end', 'l2:start'] }] }],
      ['relations apply=true', { action: 'relations', apply: true }],
      ['dimensions dimensionAction=add', { action: 'dimensions', dimensionAction: 'add', dimensions: [{ kind: 'distance', refs: ['seg:1'], valueMm: 40 }] }],
    ]) {
      const result = await full.tool('constraints', { ...args, designId: 'guard-fixture' })
      check(`不带白名单：constraints ${what} 不被只读守卫拦截（没有 READ_ONLY 类错误）`,
        codeOf(result) !== 'READ_ONLY_TOOLSET' && codeOf(result) === BRIDGE_PINNED, { code: codeOf(result) })
    }
  } finally {
    full.close()
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('\nfailures:')
  for (const failure of failures) console.log(`  FAIL  ${failure}`)
  process.exitCode = 1
}
