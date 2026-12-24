// state.js 持久化重构回归（纯离线，不启动真实 DSH/Codex/模型；临时文件只在系统临时目录）。
// 覆盖：共享能力库快照/值表去重、journal 增量与压缩阈值、journal 重放、
// fail-closed（主快照/journal 损坏、读取失败、旧 epoch）、旧 v1 兼容、纯内存模式、
// registerOrder 落盘失败回滚（主快照失败与 journal add 失败）。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const STATE_URL = new URL('../src/modules/dispatch/state.js', import.meta.url).href
const {
  resetState, getState, listOrders, getOrder, registerOrder,
  markOrderApplied, markOrderSettled, markOrderRevived,
  nextOrderId, nextBatchId, configurePersistence, loadState, persistenceStatus,
  clearPersistenceProtection, persistencePath, getTrace,
} = await import(STATE_URL)

const TMP_BASE = mkdtempSync(join(tmpdir(), 'dsh-state-journal-'))
after(() => { try { rmSync(TMP_BASE, { recursive: true, force: true }) } catch { /* temp cleanup best effort */ } })

function freshStateFile(name) {
  const dir = mkdtempSync(join(TMP_BASE, `${name}-`))
  const stateFile = join(dir, 'dispatch-state.json')
  return { dir, stateFile, journalFile: `${stateFile}.journal` }
}

function openState(stateFile) {
  resetState()
  configurePersistence({ stateFile })
  return loadState()
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1
}

/** 构造与真实 dispatch 订单同形、带唯一标记的测试能力库快照（长正文用于验证内容去重）。 */
function makeCapability(marker) {
  const bodyA = `CAPBODY_${marker}_${'b'.repeat(120)}`
  const bodyB = `CAPBODY2_${marker}_${'c'.repeat(120)}`
  const materialBody = `MATBODY_${marker}_${'m'.repeat(120)}`
  return {
    schema: 1,
    candidates: [
      { label: '派发子代理', tools: ['dispatch'], body: bodyA, charLength: bodyA.length },
      { label: '查阅项目', tools: ['glob', 'grep', 'read'], body: bodyB, charLength: bodyB.length },
    ],
    materials: [
      { id: 'M1', label: '材料', body: materialBody, charLength: materialBody.length },
    ],
    pending: [],
    sections: [],
    warnings: [],
  }
}

/**
 * 构造订单：刻意保留真实 index.js 里的多副本结构（promptBlocks 两份、inheritedRefs 三份、
 * materials 两份、sections 与 capability 正文重复），用于验证磁盘规范化后只存一份。
 */
function makeOrder({ childId, orderId, batchId, capability, marker }) {
  const bodyA = capability.candidates[0].body
  const refText = `REFTEXT_${marker}_${'r'.repeat(120)}`
  const taskText = `TASKTEXT_${marker}_${'t'.repeat(60)}`
  const promptBlocks = [
    { type: 'text', text: taskText },
    { type: 'text', text: `PROMPT_${marker}_${'p'.repeat(80)}` },
  ]
  const refs = [{
    id: 'U1', kind: 'user', kindLabel: '用户确认', source: 'user.md', text: refText, charLength: refText.length,
  }]
  const assembly = {
    schema: 1,
    frozenAt: '2026-01-01T00:00:00.000Z',
    tags: ['派发子代理'],
    task: { text: taskText, chars: taskText.length },
    sections: { bodyText: bodyA, bodies: [bodyA], labels: ['派发子代理'] },
    capability,
    capabilitySource: 'order-snapshot',
    targetScope: { preset: 'engineering-worker', source: 'parent-scope-fallback', toolCount: 20 },
    promptBlocks: promptBlocks.map(block => ({ ...block })),
    refs: {
      requested: ['U1'],
      items: refs,
      inherited: refs.map(ref => ({ ...ref })),
      materials: [],
    },
    materials: capability.materials.map(material => ({ ...material })),
    toolPlan: {
      inheritedAllowed: ['glob', 'grep', 'read'],
      ownTools: ['dispatch'],
      planTools: ['dispatch', 'glob', 'grep', 'read'],
      perTag: [{ tag: '派发子代理', ok: true, tools: ['dispatch'] }],
      declared: [{ tag: '派发子代理', requirements: ['dispatch'] }],
      mcp: [],
      universeAtRegistration: ['dispatch', 'glob', 'grep', 'read'],
      ownToolDefinitions: {
        dispatch: {
          description: `DISPATCH_DESC_${marker}_${'d'.repeat(120)}`,
          parameters: { type: 'object', properties: { jobs: { type: 'array' } } },
        },
      },
    },
    route: {
      effective: { provider: 'p', model: 'm', reasoningEffort: 'high' },
      source: { route: 'default' },
      requested: { provider: null, model: null, effort: null },
      parent: null,
      agentOptions: null,
    },
    workerPreset: 'engineering-worker',
  }
  return {
    orderId,
    batchId,
    childId,
    parentId: 'main-session',
    parentAgentId: 'main-agent',
    parentPreset: 'engineering',
    tags: ['派发子代理'],
    task: taskText,
    taskChars: taskText.length,
    refs: ['U1'],
    inheritedRefs: refs.map(ref => ({ ...ref })),
    promptBlocks,
    bodyText: bodyA,
    assembly,
    route: { provider: 'p', model: 'm', reasoningEffort: 'high' },
    routeSource: { route: 'default' },
    parentRoute: null,
    plannedTools: ['dispatch', 'glob', 'grep', 'read'],
    requested: { provider: null, model: null, effort: null },
  }
}

// ===== 1) 共享能力库 + 值表去重 + 完整物化 =============================================

test('共享能力库与值表：多单同能力库磁盘只存一份，promptBlocks/refs/materials 不重复，加载后完整物化', () => {
  const { stateFile, journalFile } = freshStateFile('shared')
  assert.equal(openState(stateFile).reason, 'absent')
  const capability = makeCapability('SHARED')
  const records = []
  for (let i = 0; i < 4; i++) {
    records.push(registerOrder(makeOrder({
      childId: `child-${i}`, orderId: `JOB-000${i + 1}`, batchId: 'BATCH-0001', capability, marker: `M${i}`,
    })))
  }

  // 内存：四单共享同一份深冻结能力库对象，订单对象仍是完整形状。
  const orders = listOrders()
  assert.equal(orders.length, 4)
  for (const order of orders) {
    assert.equal(order.assembly.capability, orders[0].assembly.capability)
    assert.equal(Object.isFrozen(order.assembly.capability), true)
    assert.deepEqual(order.assembly.capability, capability)
  }

  // 首单写 v2 主快照，后 3 单走 journal add：能力库内容不进 journal，add 记录只引用同一 cap key。
  let mainRaw = readFileSync(stateFile, 'utf8')
  let main = JSON.parse(mainRaw)
  assert.equal(main.version, 2)
  assert.equal(main.orders.length, 1)
  assert.equal(Object.keys(main.tables.capabilities).length, 1)
  const capKey = Object.keys(main.tables.capabilities)[0]
  const journalRaw = readFileSync(journalFile, 'utf8')
  const addRecords = journalRaw.trim().split(/\r?\n/).slice(1).map(line => JSON.parse(line))
  assert.equal(addRecords.length, 3)
  for (const record of addRecords) {
    assert.equal(record.t, 'add')
    assert.equal(record.capabilities, undefined, '同能力库的新增订单不应重复写入能力库内容')
    const assemblyNode = record.nodes[record.order.assembly.$dsh$node]
    assert.equal(assemblyNode.capability.$dsh$cap, capKey)
  }
  const bodyA = capability.candidates[0].body
  const materialBody = capability.materials[0].body
  assert.equal(countOccurrences(mainRaw, bodyA), 1)
  assert.equal(countOccurrences(journalRaw, bodyA), 0)
  assert.equal(countOccurrences(mainRaw, materialBody), 1)
  assert.equal(countOccurrences(journalRaw, materialBody), 0)

  // 触发一次压缩：主快照含 4 单；能力正文/材料正文/引用原文/任务正文/提示块各只出现一次。
  for (let i = 0; i < 5; i++) {
    markOrderRevived('child-0', { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: [] })
  }
  mainRaw = readFileSync(stateFile, 'utf8')
  main = JSON.parse(mainRaw)
  assert.equal(main.orders.length, 4)
  assert.equal(Object.keys(main.tables.capabilities).length, 1)
  assert.equal(countOccurrences(mainRaw, bodyA), 1)
  assert.equal(countOccurrences(mainRaw, materialBody), 1)
  for (let i = 0; i < 4; i++) {
    assert.equal(countOccurrences(mainRaw, `REFTEXT_M${i}_`), 1, `REFTEXT_M${i}_ 应只存一份`)
    assert.equal(countOccurrences(mainRaw, `PROMPT_M${i}_`), 1, `PROMPT_M${i}_ 应只存一份`)
    assert.equal(countOccurrences(mainRaw, `TASKTEXT_M${i}_`), 1, `TASKTEXT_M${i}_ 应只存一份`)
  }
  // 磁盘 orders 只留值表引用，不内联完整 assembly/capability。
  assert.equal(typeof main.orders[0].assembly.$dsh$node, 'string')
  assert.equal(main.orders[0].assembly.capability, undefined)
  assert.equal(main.orders[0].promptBlocks.$dsh$node !== undefined, true)

  // 跨进程加载：完整物化回原对象形状，四单仍共享同一冻结能力库对象。
  resetState()
  configurePersistence({ stateFile })
  const loaded = loadState()
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.orders, 4)
  const reloaded = listOrders()
  assert.equal(reloaded.length, 4)
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(reloaded[i], JSON.parse(JSON.stringify(records[i])))
    assert.equal(reloaded[i].assembly.capability, reloaded[0].assembly.capability)
    assert.equal(Object.isFrozen(reloaded[i].assembly.capability), true)
  }
  // 恢复所需字段齐全：toolPlan / refs / materials / promptBlocks / bodyText / task。
  const o = reloaded[0]
  assert.ok(o.assembly.toolPlan.ownToolDefinitions.dispatch.description.includes('DISPATCH_DESC_M0_'))
  assert.equal(o.assembly.refs.items[0].text, o.inheritedRefs[0].text)
  assert.deepEqual(o.assembly.materials, [capability.materials[0]])
  assert.equal(o.promptBlocks[0].text, o.task)
  assert.equal(o.bodyText, bodyA)
  assert.equal(o.assembly.sections.bodyText, bodyA)
})

// ===== 2) journal 增量与阈值压缩 ======================================================

test('增量 journal：mark* 只追加小记录不重写主快照；历史订单增长后重写频率与单次写量不升', () => {
  const { stateFile, journalFile } = freshStateFile('incremental')
  openState(stateFile)
  const capability = makeCapability('INCR')
  registerOrder(makeOrder({
    childId: 'child-0', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'I0',
  }))
  const main0 = readFileSync(stateFile, 'utf8')
  const mainSize0 = Buffer.byteLength(main0, 'utf8')

  // 前 4 次更新：只追加 journal，主快照字节不变。
  for (let i = 0; i < 4; i++) {
    markOrderRevived('child-0', { lastReviveAllowedInherited: [`tool-${i}`], lastReviveMissingInherited: [] })
    assert.equal(readFileSync(stateFile, 'utf8'), main0, `第 ${i + 1} 次更新不应重写主快照`)
  }
  const journalLines = readFileSync(journalFile, 'utf8').trim().split(/\r?\n/)
  assert.equal(journalLines.length, 5, 'journal 应为 1 行头 + 4 条 patch')
  assert.equal(JSON.parse(journalLines[0]).journal, true)
  for (const line of journalLines.slice(1)) {
    const record = JSON.parse(line)
    assert.equal(record.t, 'patch')
    assert.equal(record.id, 'child-0')
    assert.ok(record.set && !('assembly' in record.set) && !('promptBlocks' in record.set) && !('inheritedRefs' in record.set))
  }
  assert.equal(persistenceStatus().journal.entries, 4)
  assert.equal(persistenceStatus().readOnly, false)

  // 第 5 次达到阈值：原子压缩一次主快照并清空 journal。
  markOrderRevived('child-0', { lastReviveAllowedInherited: ['tool-final'], lastReviveMissingInherited: [] })
  const mainAfterCompact = readFileSync(stateFile, 'utf8')
  assert.notEqual(mainAfterCompact, main0)
  assert.equal(JSON.parse(mainAfterCompact).orders[0].reviveCount, 5)
  assert.equal(existsSync(journalFile), false, '压缩后旧 journal 应被清掉')

  const measure = (updates) => {
    let prev = readFileSync(stateFile, 'utf8')
    let rewrites = 0
    let maxAppend = 0
    let prevJournalSize = existsSync(journalFile) ? statSync(journalFile).size : 0
    for (let i = 0; i < updates; i++) {
      markOrderRevived('child-0', {
        lastReviveAllowedInherited: [`tool-${i % 3}`], lastReviveMissingInherited: i % 2 ? ['x'] : [],
      })
      const now = readFileSync(stateFile, 'utf8')
      if (now !== prev) { rewrites += 1; prev = now }
      const journalSize = existsSync(journalFile) ? statSync(journalFile).size : 0
      if (journalSize > prevJournalSize) maxAppend = Math.max(maxAppend, journalSize - prevJournalSize)
      prevJournalSize = journalSize
    }
    return { rewrites, maxAppend, endSize: prev.length }
  }

  // 小历史（1 单）下连续 40 次更新：主快照只按阈值重写，单次 journal 增量远小于主快照。
  const small = measure(40)
  assert.ok(small.rewrites > 0, '应至少发生一次阈值压缩')
  assert.ok(small.rewrites <= Math.ceil(40 / 5), `40 次更新只应压缩 ≤8 次，实际 ${small.rewrites}`)
  assert.ok(small.rewrites < 40, '不应每次更新都重写主快照')
  assert.ok(small.maxAppend > 0 && small.maxAppend < mainSize0 / 2, `单次 journal 增量 ${small.maxAppend}B 应远小于主快照 ${mainSize0}B`)

  // 增加 12 单共享同一能力库（每单 add 增量），形成大历史；清空 journal 尾巴后同样做 40 次更新。
  for (let i = 1; i <= 12; i++) {
    registerOrder(makeOrder({
      childId: `child-${i}`, orderId: `JOB-${String(i + 1).padStart(4, '0')}`, batchId: 'BATCH-0001', capability, marker: `I${i}`,
    }))
  }
  let guard = 0
  while (persistenceStatus().journal.entries !== 0 && guard < 100) {
    markOrderRevived('child-0', { lastReviveAllowedInherited: ['tool-drain'], lastReviveMissingInherited: [] })
    guard += 1
  }
  assert.equal(persistenceStatus().journal.entries, 0)
  const largeMainSize = statSync(stateFile).size
  assert.ok(largeMainSize > mainSize0 * 2, '大历史主快照应明显变大')

  const large = measure(40)
  assert.ok(large.rewrites > 0)
  assert.ok(large.rewrites <= small.rewrites, `历史变大后主快照重写次数不应上升：小历史 ${small.rewrites}，大历史 ${large.rewrites}`)
  assert.ok(large.rewrites <= 40 / 2, `大历史下 40 次更新重写 ${large.rewrites} 次，应远少于 40`)
  assert.ok(large.maxAppend <= small.maxAppend * 2, `单次增量写量不应随历史增长：小 ${small.maxAppend}B，大 ${large.maxAppend}B`)
  assert.ok(large.maxAppend < largeMainSize / 4)
})

// ===== 3) journal 重放 ================================================================

test('journal 重放：add/patch/counters 还原 applied/settled/revive/字段删除/计数器，重复加载幂等', () => {
  const { stateFile, journalFile } = freshStateFile('replay')
  openState(stateFile)
  const capability = makeCapability('REPLAY')
  const batch1 = nextBatchId()                 // BATCH-0001（主快照不存在时先写 journal 计数器）
  const order1 = nextOrderId()                 // JOB-0001
  registerOrder(makeOrder({ childId: 'child-a', orderId: order1, batchId: batch1, capability, marker: 'RA' }))
  const order2 = nextOrderId()                 // JOB-0002
  registerOrder(makeOrder({ childId: 'child-b', orderId: order2, batchId: batch1, capability, marker: 'RB' }))
  // 第二单登记时主快照已是 v2 → journal add 增量（此后达到阈值会被压缩进主快照）。
  const addRecords = readFileSync(journalFile, 'utf8').trim().split(/\r?\n/).slice(1).map(line => JSON.parse(line))
  assert.ok(addRecords.some(record => record.t === 'add' && record.id === 'child-b'), 'journal 应包含 add 记录')
  assert.ok(addRecords.some(record => record.t === 'counters'), 'journal 应包含 counters 记录')

  const childId = 'child-a'
  const order = getOrder(childId)
  markOrderApplied(childId, {
    materializedAllowedInherited: ['glob', 'grep', 'read'],
    appliedOwnTools: ['dispatch'],
    assemblySchema: 1,
    allowedInherited: ['glob'],
    snapshot: { mode: 'frozen', baselineInherited: ['glob', 'grep', 'read'] },
  })
  // 兼容旧测试：直接改 listOrders()/getOrder() 返回的可变对象，再走 mark* 更新。
  order.applied = false
  delete order.startedAt
  delete order.materializedAllowedInherited
  delete order.appliedOwnTools
  markOrderApplied(childId, {
    materializedAllowedInherited: ['glob', 'grep', 'read'],
    appliedOwnTools: ['dispatch'],
    assemblySchema: 1,
    allowedInherited: ['glob'],
  })
  markOrderSettled(childId, 'completed', {
    stopReason: 'completed', outputChars: 12, outputPreview: 'preview', diagnostic: null,
  })
  markOrderRevived(childId, { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: ['grep'] })
  delete order.stopReason // 顶层字段删除应通过 journal del 持久化
  markOrderRevived(childId, { lastReviveAllowedInherited: ['glob', 'grep', 'read'], lastReviveMissingInherited: [] })
  assert.equal(nextOrderId(), 'JOB-0003')
  assert.equal(nextBatchId(), 'BATCH-0002')

  const before = JSON.parse(JSON.stringify(listOrders()))
  const journalRecords = readFileSync(journalFile, 'utf8').trim().split(/\r?\n/).slice(1).map(line => JSON.parse(line))
  const kinds = new Set(journalRecords.map(record => record.t))
  assert.ok(kinds.has('patch'), 'journal 应包含 patch 记录')
  assert.ok(kinds.has('counters'), 'journal 应包含 counters 记录')
  const delPatch = journalRecords.find(record => record.t === 'patch' && Array.isArray(record.del))
  assert.deepEqual(delPatch.del, ['stopReason'])

  // 模拟进程重启：主快照（首单）+ journal（add 第二单、patch、counters）重放。
  resetState()
  configurePersistence({ stateFile })
  const loaded = loadState()
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.orders, 2)
  assert.equal(loaded.journal.status, 'ok')
  assert.ok(loaded.journal.applied >= 1)
  const after = JSON.parse(JSON.stringify(listOrders()))
  assert.deepEqual(after, before)

  const a = getOrder('child-a')
  assert.equal(a.applied, true)
  assert.equal(a.status, 'completed')
  assert.equal(typeof a.startedAt, 'string')
  assert.equal(typeof a.settledAt, 'string')
  assert.equal(a.reviveCount, 2)
  assert.equal(typeof a.revivedAt, 'string')
  assert.deepEqual(a.materializedAllowedInherited, ['glob', 'grep', 'read'])
  assert.deepEqual(a.appliedOwnTools, ['dispatch'])
  assert.deepEqual(a.allowedInherited, ['glob'])
  assert.deepEqual(a.lastReviveAllowedInherited, ['glob', 'grep', 'read'])
  assert.deepEqual(a.lastReviveMissingInherited, [])
  assert.equal('stopReason' in a, false)
  assert.equal(a.outputChars, 12)
  assert.equal(a.outputPreview, 'preview')
  assert.equal(a.diagnostic, null)
  assert.equal(a.assembly.capability, getOrder('child-b').assembly.capability)
  assert.equal(Object.isFrozen(a.assembly.capability), true)
  assert.deepEqual(a.promptBlocks, before[0].promptBlocks)
  assert.deepEqual(a.inheritedRefs, before[0].inheritedRefs)
  assert.deepEqual(a.assembly.toolPlan, before[0].assembly.toolPlan)
  assert.deepEqual(a.assembly.refs, before[0].assembly.refs)
  // 计数器从 journal 恢复，不重号。
  assert.equal(getState().counters.order, 3)
  assert.equal(getState().counters.batch, 2)
  assert.equal(nextOrderId(), 'JOB-0004')
  assert.equal(nextBatchId(), 'BATCH-0003')

  // 再次重启：同一 journal 重放应幂等（reviveCount 不会被重放两次）。
  resetState()
  configurePersistence({ stateFile })
  const again = loadState()
  assert.equal(again.loaded, true)
  assert.equal(getOrder('child-a').reviveCount, 2)
  assert.equal(getOrder('child-a').applied, true)
  assert.equal(getOrder('child-b').applied, false)
  assert.equal(getState().counters.order, 4)
  assert.equal(getState().counters.batch, 3)
})

// ===== 4) fail-closed：主快照损坏 =====================================================

test('fail-closed：主快照损坏进入只读保护、拒绝覆盖与登记；人工修复后重放 journal 恢复', () => {
  const { stateFile, journalFile } = freshStateFile('corrupt-main')
  openState(stateFile)
  const capability = makeCapability('CORRUPT')
  registerOrder(makeOrder({
    childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'C0',
  }))
  const mainBackup = readFileSync(stateFile, 'utf8')
  markOrderRevived('child-a', { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: [] })
  const journalBackup = readFileSync(journalFile, 'utf8')

  const corruptRaw = '{"version":2,"orders":['
  writeFileSync(stateFile, corruptRaw, 'utf8')
  resetState()
  configurePersistence({ stateFile })
  const loaded = loadState()
  assert.equal(loaded.loaded, false)
  assert.equal(loaded.reason, 'corrupt')
  assert.equal(loaded.readOnly, true)
  assert.equal(persistenceStatus().readOnly, true)
  assert.equal(persistenceStatus().protection.kind, 'corrupt')
  assert.equal(listOrders().length, 0)
  assert.equal(readFileSync(stateFile, 'utf8'), corruptRaw)
  assert.equal(readFileSync(journalFile, 'utf8'), journalBackup)

  assert.throws(
    () => registerOrder(makeOrder({ childId: 'child-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability, marker: 'C1' })),
    error => error.code === 'STATE_READ_ONLY',
  )
  nextOrderId()
  assert.equal(readFileSync(stateFile, 'utf8'), corruptRaw, '保护状态下不得覆盖损坏主快照')
  assert.equal(readFileSync(journalFile, 'utf8'), journalBackup, '保护状态下不得追加/覆盖 journal')
  assert.ok(getTrace().some(entry => entry.kind === 'state-write-refused' && entry.readOnly === true))
  assert.equal(persistenceStatus().readOnly, true)

  // 显式解除保护只改内存标志、不写文件；随后 loadState 会再次判定损坏并重新保护。
  const cleared = clearPersistenceProtection()
  assert.equal(cleared.readOnly, false)
  assert.equal(readFileSync(stateFile, 'utf8'), corruptRaw)
  const reloaded = loadState()
  assert.equal(reloaded.readOnly, true)
  assert.equal(reloaded.reason, 'corrupt')

  // 人工修复主快照：恢复为合法 v2 后 loadState 清保护并重放 journal 里的 revive patch。
  writeFileSync(stateFile, mainBackup, 'utf8')
  const fixed = loadState()
  assert.equal(fixed.loaded, true)
  assert.equal(fixed.orders, 1)
  assert.equal(persistenceStatus().readOnly, false)
  assert.equal(getOrder('child-a').reviveCount, 1)
  assert.deepEqual(getOrder('child-a').lastReviveAllowedInherited, ['glob'])
})

// ===== 5) fail-closed：journal 损坏 / 无效 / 读取失败 ================================

test('fail-closed：journal 损坏或无效进入只读保护、不覆盖主快照与 journal；修复后恢复', () => {
  const { stateFile, journalFile } = freshStateFile('corrupt-journal')
  openState(stateFile)
  const capability = makeCapability('JCORRUPT')
  registerOrder(makeOrder({
    childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'J0',
  }))
  markOrderRevived('child-a', { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: [] })
  markOrderRevived('child-a', { lastReviveAllowedInherited: ['glob', 'grep'], lastReviveMissingInherited: [] })
  const goodMain = readFileSync(stateFile, 'utf8')
  const goodJournal = readFileSync(journalFile, 'utf8')

  // 5a) 追加半行坏 JSON → corrupt 保护。
  const torn = `${goodJournal}{"v":2,"seq":999,`
  writeFileSync(journalFile, torn, 'utf8')
  resetState()
  configurePersistence({ stateFile })
  const corrupt = loadState()
  assert.equal(corrupt.loaded, false)
  assert.equal(corrupt.reason, 'corrupt')
  assert.equal(corrupt.part, 'journal')
  assert.equal(corrupt.readOnly, true)
  assert.equal(persistenceStatus().protection.kind, 'corrupt')
  assert.equal(persistenceStatus().protection.part, 'journal')
  assert.equal(listOrders().length, 0)
  assert.equal(readFileSync(stateFile, 'utf8'), goodMain)
  assert.equal(readFileSync(journalFile, 'utf8'), torn)
  assert.throws(
    () => registerOrder(makeOrder({ childId: 'child-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability, marker: 'J1' })),
    error => error.code === 'STATE_READ_ONLY',
  )
  nextOrderId()
  assert.equal(readFileSync(stateFile, 'utf8'), goodMain)
  assert.equal(readFileSync(journalFile, 'utf8'), torn)

  // 5b) 坏行改成语义无效记录（patch 引用未知订单）→ invalid 保护，仍不覆盖。
  const invalidRecord = `${goodJournal}${JSON.stringify({ v: 2, seq: 99, t: 'patch', id: 'no-such-order', set: { status: 'x' } })}\n`
  writeFileSync(journalFile, invalidRecord, 'utf8')
  resetState()
  configurePersistence({ stateFile })
  const invalid = loadState()
  assert.equal(invalid.loaded, false)
  assert.equal(invalid.reason, 'invalid')
  assert.equal(invalid.part, 'journal')
  assert.equal(readFileSync(stateFile, 'utf8'), goodMain)
  assert.equal(readFileSync(journalFile, 'utf8'), invalidRecord)

  // 5c) 恢复原 journal → 正常重放。
  writeFileSync(journalFile, goodJournal, 'utf8')
  resetState()
  configurePersistence({ stateFile })
  const fixed = loadState()
  assert.equal(fixed.loaded, true)
  assert.equal(persistenceStatus().readOnly, false)
  assert.equal(getOrder('child-a').reviveCount, 2)
})

test('journal 读取失败（路径被目录占用）同样只读保护；旧 epoch 的 journal 安全忽略', () => {
  const { stateFile, journalFile } = freshStateFile('journal-readerr')
  openState(stateFile)
  const capability = makeCapability('JREAD')
  registerOrder(makeOrder({
    childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'R0',
  }))
  const mainRaw = readFileSync(stateFile, 'utf8')

  // 读取失败（非 ENOENT）：journal 路径是目录。
  mkdirSync(journalFile)
  resetState()
  configurePersistence({ stateFile })
  const readErr = loadState()
  assert.equal(readErr.loaded, false)
  assert.equal(readErr.reason, 'read-error')
  assert.equal(readErr.part, 'journal')
  assert.equal(readErr.readOnly, true)
  assert.equal(readFileSync(stateFile, 'utf8'), mainRaw)
  rmSync(journalFile, { recursive: true, force: true })
  resetState()
  configurePersistence({ stateFile })
  assert.equal(loadState().loaded, true)

  // 旧 epoch 的合法 journal（上次压缩/登记前的遗留）：忽略且不误报损坏。
  writeFileSync(journalFile, [
    JSON.stringify({ v: 2, journal: true, epoch: 'old-epoch', at: '2026-01-01T00:00:00.000Z' }),
    JSON.stringify({ v: 2, seq: 999, t: 'counters', order: 999, batch: 999 }),
    '',
  ].join('\n'), 'utf8')
  resetState()
  configurePersistence({ stateFile })
  const stale = loadState()
  assert.equal(stale.loaded, true)
  assert.equal(stale.journal.status, 'stale')
  assert.equal(persistenceStatus().readOnly, false)
  // 旧 journal 的 999 不生效；计数器仅按主快照订单号/批次号最大值兜底为 1。
  assert.equal(getState().counters.order, 1, '旧 journal 的计数器不应生效')
  assert.equal(getState().counters.batch, 1)
  assert.equal(readFileSync(stateFile, 'utf8'), mainRaw)
})

// ===== 6) 旧 v1 单文件兼容 ============================================================

test('旧 v1 单文件兼容：读回并共享能力库、journal 增量重放、首次登记升级 v2', () => {
  const { stateFile, journalFile } = freshStateFile('legacy-v1')
  const capability = makeCapability('LEGACY')
  const base = (childId, orderId, marker) => ({
    applied: false,
    status: 'starting',
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    settledAt: null,
    ...makeOrder({ childId, orderId, batchId: 'BATCH-0001', capability, marker }),
  })
  const legacy = {
    version: 1,
    savedAt: '2026-01-01T00:00:00.000Z',
    counters: { order: 2, batch: 1 },
    orders: [base('child-a', 'JOB-0001', 'L0'), base('child-b', 'JOB-0002', 'L1')],
    batches: [['BATCH-0001', { parentId: 'main', jobs: ['child-a', 'child-b'], createdAt: '2026-01-01T00:00:00.000Z' }]],
  }
  writeFileSync(stateFile, JSON.stringify(legacy), 'utf8')
  openState(stateFile)
  assert.equal(persistenceStatus().readOnly, false)
  const orders = listOrders()
  assert.equal(orders.length, 2)
  assert.deepEqual(orders[0].assembly.capability, capability)
  assert.equal(orders[0].assembly.capability, orders[1].assembly.capability)
  assert.equal(Object.isFrozen(orders[0].assembly.capability), true)
  assert.deepEqual(orders[0].promptBlocks, legacy.orders[0].promptBlocks)
  assert.equal(getState().batches.get('BATCH-0001').parentId, 'main')

  // v1 主快照 + journal 增量：mark* 只追加 patch，主文件仍是 v1；重启后可重放。
  markOrderApplied('child-a', {
    materializedAllowedInherited: ['glob', 'grep', 'read'], appliedOwnTools: ['dispatch'], assemblySchema: 1,
  })
  markOrderSettled('child-a', 'completed', { stopReason: 'completed' })
  const v1Raw = readFileSync(stateFile, 'utf8')
  assert.equal(JSON.parse(v1Raw).version, 1)
  assert.equal(existsSync(journalFile), true)
  assert.equal(JSON.parse(readFileSync(journalFile, 'utf8').trim().split(/\r?\n/)[0]).epoch, null)
  resetState()
  configurePersistence({ stateFile })
  const replayed = loadState()
  assert.equal(replayed.loaded, true)
  assert.equal(replayed.orders, 2)
  assert.equal(getOrder('child-a').applied, true)
  assert.equal(getOrder('child-a').status, 'completed')
  assert.equal(getOrder('child-a').stopReason, 'completed')
  assert.equal(getOrder('child-a').assembly.capability, getOrder('child-b').assembly.capability)

  // 在 v1 基线上首次登记：升级为 v2 主快照（能力库只存一份），不再依赖旧格式。
  const batchId = nextBatchId() // BATCH-0002 → journal counters
  const orderId = nextOrderId() // JOB-0003 → journal counters
  registerOrder(makeOrder({ childId: 'child-c', orderId, batchId, capability, marker: 'L2' }))
  const upgradedRaw = readFileSync(stateFile, 'utf8')
  const upgraded = JSON.parse(upgradedRaw)
  assert.equal(upgraded.version, 2)
  assert.equal(upgraded.orders.length, 3)
  assert.equal(Object.keys(upgraded.tables.capabilities).length, 1)
  assert.equal(countOccurrences(upgradedRaw, capability.candidates[0].body), 1)

  // 升级后再重启：3 单全部恢复，能力库共享。
  resetState()
  configurePersistence({ stateFile })
  const reloaded = loadState()
  assert.equal(reloaded.loaded, true)
  assert.equal(reloaded.orders, 3)
  assert.equal(listOrders()[0].assembly.capability, listOrders()[2].assembly.capability)
  assert.equal(getOrder('child-a').stopReason, 'completed')
  assert.equal(getOrder('child-c').orderId, 'JOB-0003')
})

// ===== 7) 纯内存模式 ==================================================================

test('纯内存模式：未配置 stateFile 时不写盘、不因 disabled 回滚，共享能力库与状态更新照常', () => {
  resetState()
  configurePersistence({})
  assert.equal(loadState().reason, 'disabled')
  const capability = makeCapability('MEMORY')
  const r1 = registerOrder(makeOrder({
    childId: 'mem-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'ME0',
  }))
  const r2 = registerOrder(makeOrder({
    childId: 'mem-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability, marker: 'ME1',
  }))
  assert.equal(r1.assembly.capability, r2.assembly.capability)
  assert.equal(Object.isFrozen(r1.assembly.capability), true)

  markOrderApplied('mem-a', { materializedAllowedInherited: ['glob'], appliedOwnTools: ['dispatch'] })
  markOrderSettled('mem-a', 'completed', { stopReason: 'completed' })
  markOrderRevived('mem-a', { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: [] })
  assert.equal(getOrder('mem-a').applied, true)
  assert.equal(getOrder('mem-a').status, 'completed')
  assert.equal(getOrder('mem-a').reviveCount, 1)
  assert.equal(getOrder('mem-a').stopReason, 'completed')
  assert.equal(nextOrderId(), 'JOB-0003')
  assert.equal(nextBatchId(), 'BATCH-0002')
  assert.equal(persistenceStatus().stateFile, null)
  assert.equal(persistenceStatus().readOnly, false)
  assert.equal(persistenceStatus().journal, null)
  assert.equal(persistencePath(), null)
  assert.equal(listOrders().length, 2)
})

// ===== 8) 可变订单对象 / 重型字段回退 / 新能力库 add 增量 ==============================

test('可变订单对象：直接改重型字段回退全量快照，普通顶层字段/删除继续走 journal', () => {
  const { stateFile, journalFile } = freshStateFile('mutable-heavy')
  openState(stateFile)
  const capability = makeCapability('MUTABLE')
  registerOrder(makeOrder({
    childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'MU0',
  }))
  const main0 = readFileSync(stateFile, 'utf8')
  const order = listOrders()[0]
  // 直接改嵌套 promptBlocks / toolPlan（重型字段）：与落盘影子不一致 → 回退一次原子全量快照。
  order.promptBlocks[0].text = `MUTATED_PROMPT_TEXT_${'x'.repeat(80)}`
  order.assembly.toolPlan.ownTools.push('dispatch-extra')
  markOrderRevived('child-a', { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: [] })
  const main1 = readFileSync(stateFile, 'utf8')
  assert.notEqual(main1, main0)
  assert.equal(JSON.parse(main1).orders[0].reviveCount, 1)

  // 之后的普通顶层字段更新重新走 journal：主快照不变、journal 出现 patch。
  order.customNote = 'note-1'
  markOrderRevived('child-a', { lastReviveAllowedInherited: ['glob', 'grep'], lastReviveMissingInherited: [] })
  assert.equal(readFileSync(stateFile, 'utf8'), main1)
  assert.equal(existsSync(journalFile), true)
  assert.equal(persistenceStatus().journal.entries, 1)

  resetState()
  configurePersistence({ stateFile })
  assert.equal(loadState().loaded, true)
  const restored = getOrder('child-a')
  assert.equal(restored.promptBlocks[0].text, `MUTATED_PROMPT_TEXT_${'x'.repeat(80)}`)
  assert.deepEqual(restored.assembly.toolPlan.ownTools, ['dispatch', 'dispatch-extra'])
  assert.equal(restored.customNote, 'note-1')
  assert.equal(restored.reviveCount, 2)
  assert.deepEqual(restored.lastReviveAllowedInherited, ['glob', 'grep'])
})

test('journal add 携带新能力库：capabilities/nodes 增量可重放、可压缩，同内容能力仍只存一份', () => {
  const { stateFile, journalFile } = freshStateFile('add-capability')
  openState(stateFile)
  const capA = makeCapability('CAPA')
  const capB = makeCapability('CAPB')
  registerOrder(makeOrder({ childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability: capA, marker: 'CA0' }))
  registerOrder(makeOrder({ childId: 'child-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability: capB, marker: 'CB0' }))
  registerOrder(makeOrder({ childId: 'child-c', orderId: 'JOB-0003', batchId: 'BATCH-0001', capability: capA, marker: 'CA1' }))

  let main = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(Object.keys(main.tables.capabilities).length, 1)
  const addRecords = readFileSync(journalFile, 'utf8').trim().split(/\r?\n/).slice(1).map(line => JSON.parse(line))
  const addB = addRecords.find(record => record.t === 'add' && record.id === 'child-b')
  const addC = addRecords.find(record => record.t === 'add' && record.id === 'child-c')
  assert.equal(Object.keys(addB.capabilities).length, 1, '新能力库应作为 add 的 capabilities 增量写入')
  assert.equal(addC.capabilities, undefined, '同内容能力库不应重复写入')
  const capBKey = Object.keys(addB.capabilities)[0]

  // 重启：主快照 1 个能力 + journal add 的 1 个新能力 → 3 单；A 共享、B 独立且冻结。
  resetState()
  configurePersistence({ stateFile })
  const loaded = loadState()
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.orders, 3)
  assert.equal(getOrder('child-a').assembly.capability, getOrder('child-c').assembly.capability)
  assert.deepEqual(getOrder('child-b').assembly.capability, capB)
  assert.notEqual(getOrder('child-b').assembly.capability, getOrder('child-a').assembly.capability)
  assert.equal(Object.isFrozen(getOrder('child-b').assembly.capability), true)

  // 压缩：主快照含 2 个能力库条目，各自正文只出现一次。
  for (let i = 0; i < 5; i++) {
    markOrderRevived('child-a', { lastReviveAllowedInherited: ['glob'], lastReviveMissingInherited: [] })
  }
  const mainRaw = readFileSync(stateFile, 'utf8')
  main = JSON.parse(mainRaw)
  assert.equal(Object.keys(main.tables.capabilities).length, 2)
  assert.ok(Object.keys(main.tables.capabilities).includes(capBKey))
  assert.equal(countOccurrences(mainRaw, capA.candidates[0].body), 1)
  assert.equal(countOccurrences(mainRaw, capB.candidates[0].body), 1)

  resetState()
  configurePersistence({ stateFile })
  assert.equal(loadState().orders, 3)
  assert.equal(getOrder('child-a').assembly.capability, getOrder('child-c').assembly.capability)
  assert.deepEqual(getOrder('child-b').assembly.capability, capB)
})

test('无 assembly/capability 的轻量订单：add 增量、journal patch 与重放均正常', () => {
  const { stateFile } = freshStateFile('minimal-order')
  openState(stateFile)
  registerOrder({ childId: 'min-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', task: '轻量订单一' })
  registerOrder({ childId: 'min-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', task: '轻量订单二' })
  markOrderSettled('min-b', 'completed', { stopReason: 'completed' })
  resetState()
  configurePersistence({ stateFile })
  const loaded = loadState()
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.orders, 2)
  assert.equal(getOrder('min-a').status, 'starting')
  assert.equal(getOrder('min-a').task, '轻量订单一')
  assert.equal(getOrder('min-b').status, 'completed')
  assert.equal(getOrder('min-b').stopReason, 'completed')
})

// ===== 9) registerOrder 落盘失败回滚 ==================================================

test('registerOrder 落盘失败回滚：主快照失败与 journal add 失败都抛 STATE_PERSIST_FAILED', () => {
  // 8a) 主快照路径被普通文件堵住（目录创建失败）。
  const dir = mkdtempSync(join(TMP_BASE, 'blocked-'))
  const blocker = join(dir, 'nested')
  const blockedFile = join(blocker, 'dispatch-state.json')
  resetState()
  configurePersistence({ stateFile: blockedFile })
  assert.equal(loadState().reason, 'absent')
  writeFileSync(blocker, 'not a directory', 'utf8')
  const capability = makeCapability('FAIL')
  assert.throws(
    () => registerOrder(makeOrder({
      childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'F0',
    })),
    error => error.code === 'STATE_PERSIST_FAILED' && /已回滚内存订单且未启动子代理/.test(error.message),
  )
  assert.equal(listOrders().length, 0)
  assert.equal(persistenceStatus().readOnly, false)
  assert.equal(readFileSync(blocker, 'utf8'), 'not a directory')
  assert.ok(getTrace().some(entry => entry.kind === 'state-persist-failed' && entry.path === blockedFile))
  assert.ok(getTrace().some(entry => entry.kind === 'order-register-aborted' && entry.rolledBack === true))
  // 修复路径后重新登记成功，主快照含该单。
  rmSync(blocker, { force: true })
  mkdirSync(blocker, { recursive: true })
  const ok = registerOrder(makeOrder({
    childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability, marker: 'F0',
  }))
  assert.equal(ok.status, 'starting')
  assert.equal(JSON.parse(readFileSync(blockedFile, 'utf8')).orders[0].orderId, 'JOB-0001')

  // 8b) 增量 add 追加失败（journal 路径被目录占用）：回滚内存订单，主快照与既有订单不变。
  const { stateFile, journalFile } = freshStateFile('add-fail')
  openState(stateFile)
  const cap = makeCapability('ADDFAIL')
  registerOrder(makeOrder({
    childId: 'child-a', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability: cap, marker: 'A0',
  }))
  const mainBefore = readFileSync(stateFile, 'utf8')
  mkdirSync(journalFile)
  assert.throws(
    () => registerOrder(makeOrder({
      childId: 'child-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability: cap, marker: 'A1',
    })),
    error => error.code === 'STATE_PERSIST_FAILED',
  )
  assert.equal(listOrders().length, 1)
  assert.equal(getOrder('child-b'), undefined)
  assert.equal(readFileSync(stateFile, 'utf8'), mainBefore)
  assert.equal(persistenceStatus().readOnly, false)
  assert.ok(getTrace().some(entry => entry.kind === 'order-register-aborted' && entry.childId === 'child-b'))
  // 修复 journal 路径后重新登记成功，重启可恢复两单且能力库仍共享。
  rmSync(journalFile, { recursive: true, force: true })
  registerOrder(makeOrder({
    childId: 'child-b', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability: cap, marker: 'A1',
  }))
  resetState()
  configurePersistence({ stateFile })
  const loaded = loadState()
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.orders, 2)
  assert.equal(listOrders()[0].assembly.capability, listOrders()[1].assembly.capability)
})

test('9) 重启重放 journal 后继续追加写，seq 与 capSeq 保持递增，二次重启不触发只读保护', () => {
  const { stateFile, journalFile } = freshStateFile('restart-append')
  openState(stateFile)
  const capA = makeCapability('RESTART-A')
  const capB = makeCapability('RESTART-B')
  const capC = makeCapability('RESTART-C')

  // 首单落 v2 主快照（此时无 journal）。
  registerOrder(makeOrder({
    childId: 'child-1', orderId: 'JOB-0001', batchId: 'BATCH-0001', capability: capA, marker: 'R1',
  }))
  // 追加 1 条新订单（含新能力库 capB）到 journal，但不触发压缩。
  registerOrder(makeOrder({
    childId: 'child-2', orderId: 'JOB-0002', batchId: 'BATCH-0001', capability: capB, marker: 'R2',
  }))
  const mainBefore = JSON.parse(readFileSync(stateFile, 'utf8'))
  assert.equal(existsSync(journalFile), true)

  // 第一次重启：重放 journal 中的 child-2 与 capB。
  resetState()
  configurePersistence({ stateFile })
  const firstReload = loadState()
  assert.equal(firstReload.loaded, true)
  assert.equal(firstReload.orders, 2)
  assert.equal(firstReload.journal.status, 'ok')
  assert.equal(persistenceStatus().readOnly, false)

  // 重启后继续写（新能力库 capC + 补丁），seq 与 capSeq 必须紧接上次重放值递增。
  registerOrder(makeOrder({
    childId: 'child-3', orderId: 'JOB-0003', batchId: 'BATCH-0002', capability: capC, marker: 'R3',
  }))
  markOrderApplied('child-3', { appliedSectionChars: 333 })
  assert.equal(persistenceStatus().readOnly, false)

  // 检查磁盘上的 journal 记录 seq 严格递增（主快照仍未压缩时）。
  if (existsSync(journalFile)) {
    const lines = readFileSync(journalFile, 'utf8').trim().split('\n').slice(1).map(l => JSON.parse(l))
    let prev = mainBefore.seq
    for (const entry of lines) {
      assert.ok(entry.seq > prev, `journal seq 必须严格递增：prev=${prev}, got=${entry.seq}`)
      prev = entry.seq
    }
  }

  // 第二次重启：必须无损加载全部 3 单及各自独立能力库，不进入只读保护。
  resetState()
  configurePersistence({ stateFile })
  const secondReload = loadState()
  assert.equal(secondReload.loaded, true)
  assert.equal(secondReload.orders, 3)
  assert.equal(persistenceStatus().readOnly, false)
  assert.equal(getOrder('child-3').applied, true)
  assert.equal(getOrder('child-3').appliedSectionChars, 333)
  assert.notEqual(getOrder('child-2').assembly.capability, getOrder('child-3').assembly.capability)
  assert.equal(getOrder('child-2').assembly.capability.candidates[0].body, capB.candidates[0].body)
  assert.equal(getOrder('child-3').assembly.capability.candidates[0].body, capC.candidates[0].body)
})
