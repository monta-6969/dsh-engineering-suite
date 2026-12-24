// Exercise the advanced_api tool (2.0.0: invoke/object/batch moved out of model) over
// MCP with a fake bridge. No SOLIDWORKS is used.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrokerClient } from '../server/broker/client.mjs'
import { bumpRevision, recordDeliveryApproval } from '../server/review-live.mjs'
import { openSession } from './lib/mcp.mjs'

const dir = mkdtempSync(join(tmpdir(), 'sw-invoke-batch-'))
const pipe = `\\\\.\\pipe\\sw-invoke-batch-${process.pid}-${Date.now()}`
const worker = join(dir, 'worker.mjs')
writeFileSync(worker, `
import { createInterface } from 'node:readline'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, op, ...args } = JSON.parse(line)
  let response = { ok: true }
  if (op === 'batch') {
    response = { ok: true, count: args.ops.length, results: args.ops.map((step) => ({ ok: true, step })), sent: args }
  } else if (op === 'invoke') {
    if (args.member === 'CreateLine' || args.member === 'AddDimension2') {
      response = { ok: false, error: { code: 'INVOKE_NULL_RESULT', message: 'missing created entity',
        detail: { member: args.member, signature: args.member + '(Double)', result: null } } }
    } else {
      const returnsVoid = args.member === 'ClearSelection2'
      response = { ok: true, member: args.member, returnsVoid, result: returnsVoid ? { void: true } : null }
    }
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
}
for (const key of ['SW_MCP_BROKER_ENSURE', 'SW_MCP_BROKER_INSTANCE', 'SW_MCP_SESSION_ID', 'SW_MCP_TOOLS']) delete env[key]
const session = openSession({ env, timeoutMs: 15_000 })
try {
  await session.start()
  // 2.0.0 的工具面拆分：model 不再有 batch/invoke；它们归 advanced_api（按需组）。
  // 不先 activate 就调 advanced_api = MCP 未知工具（旧测试调旧 model action 则是 schema
  // 校验先拒，broker 从未启动；finally 里 connect 抛错又把真正的 AssertionError 盖住）。
  const activated = await session.tool('catalog', { action: 'activate', capability: 'advanced_api' })
  assert.equal(activated.status, 'ok')
  const advanced = (args) => session.tool('advanced_api', args)
  const invokeStep = { op: 'invoke', args: { target: 'activeDoc', member: 'GetTitle', args: [] } }

  for (const [step, field] of [
    [{ op: 'invoke', args: [] }, 'ops[1].args'],
    [{ op: 'invoke', args: { member: 'GetTitle', args: {} } }, 'ops[1].args.args'],
    [{ op: 'invoke', args: { target: 'activeDoc' } }, 'ops[1].args.member'],
  ]) {
    const value = await advanced({ action: 'batch', ops: [invokeStep, step] })
    const error = value.extra?.error
    assert.equal(value.status, 'failed')
    assert.equal(error?.code, 'BAD_ARGUMENT')
    assert.equal(error.detail.index, 1)
    assert.equal(error.detail.field, field)
    assert.deepEqual(error.detail.example, invokeStep)
  }

  const blocked = await advanced({ action: 'batch', designId: 'fixture', ops: [
    { op: 'invoke', args: { target: 'doc', member: 'SaveAs4', args: [] } },
  ] })
  assert.equal(blocked.extra?.error?.code, 'GATE_BYPASS_REFUSED')

  bumpRevision({ dataDir: env.SW_MCP_DATA, designId: 'fixture' })
  recordDeliveryApproval({ dataDir: env.SW_MCP_DATA, designId: 'fixture', kind: 'sldprt' })
  const mixedSave = await advanced({ action: 'batch', designId: 'fixture', ops: [
    { op: 'export', args: {} },
    { op: 'export', args: { DesignId: 'unapproved' } },
  ] })
  assert.equal(mixedSave.extra?.error?.code, 'GATE_BYPASS_REFUSED')
  assert.equal(mixedSave.extra.error.detail.designId, 'unapproved')

  const batch = await advanced({ action: 'batch', designId: 'fixture', ops: [invokeStep, { op: 'measure' }], stopOnError: false })
  assert.equal(batch.status, 'ok')
  assert.equal(batch.changes.sent.designId, 'fixture')
  assert.equal(batch.changes.sent.stopOnError, false)
  assert.deepEqual(batch.changes.sent.ops, [
    { op: 'invoke', target: 'activeDoc', member: 'GetTitle', args: [] }, { op: 'measure' },
  ])

  for (const member of ['CreateLine', 'AddDimension2']) {
    const value = await advanced({ action: 'invoke', target: 'activeDoc', member, args: [] })
    assert.equal(value.status, 'failed')
    assert.equal(value.extra?.error?.code, 'INVOKE_NULL_RESULT')
    assert.equal(value.extra.error.detail.member, member)
    assert.equal(value.extra.error.detail.result, null)
  }

  const nullable = await advanced({ action: 'invoke', target: 'activeDoc', member: 'GetActiveSketch2', args: [] })
  assert.equal(nullable.status, 'ok')
  assert.equal(nullable.changes.result, null)
  assert.equal(nullable.extra.returnsVoid, false)
  assert.deepEqual(nullable.nextActions, [])

  const voidCall = await advanced({ action: 'invoke', target: 'activeDoc', member: 'ClearSelection2', args: [true] })
  assert.equal(voidCall.status, 'ok')
  assert.equal(voidCall.extra.returnsVoid, true)
  assert.deepEqual(voidCall.changes.result, { void: true })
  console.log('PASS advanced_api invoke null/void and batch wire contract')
} finally {
  // 清理阶段的任何失败都不能盖住 try 里的原始断言错误（旧 finally 的 connect 抛
  // BROKER_UNAVAILABLE 就把 "model action=batch 已迁走" 的 AssertionError 吞了）。
  try {
    if (session.child.exitCode === null) {
      const exited = once(session.child, 'exit')
      session.close()
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))])
    }
  } catch { /* 进程已经退出 */ }
  try {
    const client = await BrokerClient.connect({ pipe, spawnIfMissing: false, timeoutMs: 1000 })
    try { await client.request('shutdown', {}, { timeoutMs: 1000 }) } finally { client.close() }
  } catch { /* broker 从未启动（例如前面断言失败提前退出）：忽略 */ }
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* 临时目录清理失败不影响结果 */ }
}
