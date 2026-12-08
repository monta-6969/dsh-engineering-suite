import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createContextLedger } from '../context-ledger.js'
import { registerContextTools } from '../context-ledger.js'
import { createDispatchCoordinator, registerDispatchTools } from '../dispatch-engine.js'
import { classifyHealth, registerLivenessAndGateTools, verifyDeliverable } from '../liveness-gate.js'
import { registerSpecBridgeTools } from '../spec-bridge.js'
import { registerDeputyTools } from '../deputy-memory.js'
import { getSharedState } from '../shared-state.js'

function assertMatchesPtcSchema(value, schema, where = 'value') {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `${where} must be an object`)
  for (const [k, prop] of Object.entries(schema.properties || {})) {
    const v = value[k]
    if (v === undefined) continue
    if (prop.type === 'string') assert.equal(typeof v, 'string', `${where}.${k} must be a string, got ${v}`)
    else if (prop.type === 'number') assert.equal(typeof v, 'number', `${where}.${k} must be a number`)
    else if (prop.type === 'boolean') assert.equal(typeof v, 'boolean', `${where}.${k} must be a boolean`)
    else if (prop.type === 'array') assert.ok(Array.isArray(v), `${where}.${k} must be an array`)
    else if (prop.type === 'object') assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v), `${where}.${k} must be an object`)
  }
}

test('dispatch coordinator routes rw -> composite-blank and ro -> composite-ro, issues tickets, enforces locks/mutex & 3-escalation cap', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-dispatch-'))
  try {
    const shared = getSharedState(tmp)
    const ledger = createContextLedger({ dataDir: tmp, shared })
    const seg = ledger.recordSegment('lead-1', { label: '任务上下文', summary: '需要改动 foo.js', files: ['src/foo.js'] })
    const coord = createDispatchCoordinator({ shared, ledger, maxEscalations: 3 })

    // 1. Writable task routes to composite-blank + issues [COMPOSITE-TICKET: t-rw]
    const p1 = await coord.plan({
      taskId: 't-rw',
      goal: 'Edit foo.js',
      mode: 'rw',
      fragments: ['base_ptc', 'coder'],
      rolePrompt: 'Only touch foo.js.',
      capabilities: ['read', 'write', 'pwsh'],
      contextSegments: [seg.id],
      writeScope: ['src/foo.js'],
      cwd: tmp,
      callerRole: 'lead',
      callerSessionId: 'lead-1',
    })
    assert.equal(p1.ok, true)
    assert.equal(p1.agent_preset, 'composite-blank')
    assert.equal(p1.model, 'deepseek-v4.1-flash')
    assert.match(p1.prompt, /^\[COMPOSITE-TICKET: t-rw\]/)
    assert.deepEqual(shared.getTicket('t-rw').fragments, ['base_ptc', 'coder'])

    // 2. Read-only task auto-routes to composite-ro
    const pRo = await coord.plan({
      taskId: 't-ro',
      goal: 'Audit spec.json',
      capabilities: ['read', 'eng_read', 'verify'],
      cwd: tmp,
      callerRole: 'lead',
      callerSessionId: 'lead-1',
    })
    assert.equal(pRo.ok, true)
    assert.equal(pRo.agent_preset, 'composite-ro')
    assert.equal(pRo.mode, 'ro')

    // 3. Overlapping writeScope blocked
    const pOverlap = await coord.plan({
      taskId: 't-overlap',
      goal: 'Also edit src/',
      writeScope: ['src'],
      cwd: tmp,
      callerRole: 'lead',
      callerSessionId: 'lead-1',
    })
    assert.equal(pOverlap.ok, false)
    assert.equal(pOverlap.code, 'WRITE_SCOPE_CONFLICT')

    // 4. SolidWorks single-instance mutex
    const sw1 = await coord.plan({
      taskId: 'sw-1',
      goal: 'Build P01',
      preset: 'sw-native',
      cwd: tmp,
      callerRole: 'lead',
      callerSessionId: 'lead-1',
    })
    assert.equal(sw1.ok, true)
    const sw2 = await coord.plan({
      taskId: 'sw-2',
      goal: 'Assemble ASM-MAIN',
      preset: 'sw-assembly',
      cwd: tmp,
      callerRole: 'lead',
      callerSessionId: 'lead-1',
    })
    assert.equal(sw2.ok, false)
    assert.equal(sw2.code, 'MUTEX_BUSY')

    // 5. Flash non-lead whiteboard cannot self-escalate to Neon
    const denied = await coord.plan({
      taskId: 'flash-try-neon',
      goal: 'Self escalate',
      model: 'neon',
      cwd: tmp,
      callerRole: 'blank',
      callerSessionId: 'blank-9',
    })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'DELEGATION_DENIED')

    // 6. Lead auto-escalates 3 times at strikeCount >= 2, then hits escalation cap -> Decision Packet
    coord.release({ lockId: 't-rw' })
    coord.release({ lockId: 't-ro' })
    coord.release({ lockId: 'sw-1' })
    for (let i = 1; i <= 3; i += 1) {
      const esc = await coord.plan({
        taskId: `esc-${i}`,
        goal: `Fix hard bug ${i}`,
        strikeCount: 2,
        cwd: tmp,
        callerRole: 'lead',
        callerSessionId: 'lead-1',
        rootSessionId: 'root-A',
      })
      assert.equal(esc.ok, true)
      assert.equal(esc.model, 'gemini-4-neon')
      coord.release({ lockId: `esc-${i}` })
    }
    const capped = await coord.plan({
      taskId: 'esc-4',
      goal: 'Fix hard bug 4',
      strikeCount: 2,
      cwd: tmp,
      callerRole: 'lead',
      callerSessionId: 'lead-1',
      rootSessionId: 'root-A',
    })
    assert.equal(capped.ok, false)
    assert.equal(capped.code, 'ESCALATION_CAP')
    assert.equal(capped.needsDecisionPacket, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('blank whiteboard guard enforces ticket capabilities, writeScope containment, and Neon delegation policy', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-guard-'))
  try {
    const shared = getSharedState(tmp)
    shared.registerTicket({
      ticketId: 'tk-strict',
      ownerSessionId: 'lead-1',
      mode: 'rw',
      capabilities: ['read', 'write'],
      writeScopes: [path.join(tmp, 'allowed')],
    })
    shared.bindSessionTicket('blank-1', 'tk-strict')

    const guards = []
    const ctx = {
      tools: {
        guard(fn) {
          guards.push(fn)
          return () => {}
        },
        register() {
          return () => {}
        },
      },
      on() {
        return () => {}
      },
    }
    registerDispatchTools(ctx, { role: 'blank', dataDir: tmp, shared })
    assert.equal(guards.length, 1)
    const guard = guards[0]

    // Neon escalation rejected
    assert.match(
      guard({
        name: 'subagent',
        arguments: { prompt: 'do work', provider: 'antigravity-acp', model: 'gemini-4-neon' },
        agent: { session: { id: 'blank-1' } },
      }),
      /delegation policy/,
    )

    // pwsh rejected when omitted from capabilities
    assert.match(
      guard({
        name: 'pwsh',
        arguments: { command: 'dir' },
        agent: { session: { id: 'blank-1' } },
      }),
      /ticket capability guard/,
    )

    // write outside writeScope rejected, inside allowed
    assert.match(
      guard({
        name: 'write',
        arguments: { file_path: path.join(tmp, 'secret', 'x.js'), content: 'x' },
        agent: { session: { id: 'blank-1', cwd: tmp } },
      }),
      /writeScope guard/,
    )
    assert.equal(
      guard({
        name: 'write',
        arguments: { file_path: path.join(tmp, 'allowed', 'x.js'), content: 'x' },
        agent: { session: { id: 'blank-1', cwd: tmp } },
      }),
      undefined,
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('classifyHealth distinguishes progressing, looping, failed_infra, and thinking_runaway', () => {
  const now = 1_000_000
  const progressing = classifyHealth({
    nowMs: now,
    events: [{ type: 'tool/call', time: now - 15_000, data: { name: 'pwsh' } }],
    running: true,
    stallSec: 180,
  })
  assert.equal(progressing.state, 'progressing')
  assert.equal(progressing.canKill, false)

  const looping = classifyHealth({
    nowMs: now,
    events: [
      { type: 'tool/result', time: now - 5000, data: { name: 'edit', isError: true, error: 'not found' } },
      { type: 'tool/result', time: now - 4000, data: { name: 'edit', isError: true, error: 'not found' } },
      { type: 'tool/result', time: now - 3000, data: { name: 'edit', isError: true, error: 'not found' } },
    ],
    running: true,
  })
  assert.equal(looping.state, 'looping')
  assert.equal(looping.canKill, true)

  const infra = classifyHealth({
    nowMs: now,
    events: [{ type: 'turn/end', time: now - 1000, data: { error: 'HTTP 429 overloaded' } }],
    running: false,
  })
  assert.equal(infra.state, 'failed_infra')
  assert.equal(infra.canKill, false)

  const runaway = classifyHealth({
    nowMs: now,
    events: [{ type: 'turn/start', time: now - 240_000 }],
    running: true,
    stallSec: 180,
  })
  assert.equal(runaway.state, 'thinking_runaway')
  assert.equal(runaway.canKill, true)
})

test('verifyDeliverable verifies files, reopened=true, interference, and bounce/escalate recommendation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-verify-'))
  try {
    const outFile = path.join(tmp, 'P01.SLDPRT')
    fs.writeFileSync(outFile, 'cad-binary-payload')
    const specFile = path.join(tmp, 'spec.json')
    fs.writeFileSync(
      specFile,
      JSON.stringify({
        parts: [{ id: 'P01', cad: { status: 'verified', verify: { reopened: true, interference_mm3: 0 } } }],
        assemblies: [],
      }),
    )

    const ok = verifyDeliverable({
      requiredFiles: ['P01.SLDPRT'],
      baseDir: tmp,
      specPath: specFile,
      itemId: 'P01',
      checkReopened: true,
    })
    assert.equal(ok.ok, true)
    assert.equal(ok.suggestedAction, 'accept')

    const bad = verifyDeliverable({
      requiredFiles: ['missing.SLDPRT'],
      baseDir: tmp,
      strikeCount: 2,
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.suggestedAction, 'escalate_neon')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('all registered custom tools conform strictly to their PTC output.schema (never return null for string)', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-ptc-schema-'))
  try {
    const shared = getSharedState(tmp)
    const toolsMap = new Map()
    const ctx = {
      tools: {
        guard() {
          return () => {}
        },
        register(def) {
          toolsMap.set(def.name, def)
          return () => toolsMap.delete(def.name)
        },
      },
      systemPrompt: { section() { return () => {} } },
      on() {
        return () => {}
      },
      get(name) {
        if (name === 'workingDirectory') return { get: async () => tmp, ensure: async () => tmp }
        return undefined
      },
    }
    registerContextTools(ctx, { role: 'lead', dataDir: tmp, shared })
    registerDispatchTools(ctx, { role: 'lead', dataDir: tmp, shared })
    registerLivenessAndGateTools(ctx, { role: 'lead', dataDir: tmp, shared })
    registerSpecBridgeTools(ctx, { role: 'lead', dataDir: tmp, shared })
    registerDeputyTools(ctx, { role: 'lead', dataDir: tmp, shared })

    const exec = { agent: { session: { id: 'lead-schema', cwd: tmp } } }

    const dpRes = await toolsMap.get('dispatch_plan').execute(
      { taskId: 'schema-tk', goal: 'Test inline dispatch_plan without contextSegments', mode: 'rw', fragments: ['base_ptc', 'coder'] },
      exec,
    )
    assert.equal(dpRes.ok, true)
    assert.equal(dpRes.handoffPath, '')
    assert.equal(dpRes.mutexGroup, '')
    assertMatchesPtcSchema(dpRes, toolsMap.get('dispatch_plan').output.schema, 'dispatch_plan')

    const drRes = await toolsMap.get('dispatch_release').execute({ lockId: 'schema-tk' }, exec)
    assertMatchesPtcSchema(drRes, toolsMap.get('dispatch_release').output.schema, 'dispatch_release')

    const idxRes = await toolsMap.get('ctx_index').execute({}, exec)
    assertMatchesPtcSchema(idxRes, toolsMap.get('ctx_index').output.schema, 'ctx_index')

    const pinRes = await toolsMap.get('ctx_pin').execute({ label: 'p1', summary: 's1' }, exec)
    assertMatchesPtcSchema(pinRes, toolsMap.get('ctx_pin').output.schema, 'ctx_pin')

    const packRes = await toolsMap.get('ctx_pack').execute({ taskId: 'pack-1' }, exec)
    assertMatchesPtcSchema(packRes, toolsMap.get('ctx_pack').output.schema, 'ctx_pack')

    const healthRes = await toolsMap.get('agent_health').execute({ sessionId: 'missing' }, exec)
    assertMatchesPtcSchema(healthRes, toolsMap.get('agent_health').output.schema, 'agent_health')

    const verRes = await toolsMap.get('verify_deliverable').execute({ requiredFiles: [] }, exec)
    assertMatchesPtcSchema(verRes, toolsMap.get('verify_deliverable').output.schema, 'verify_deliverable')

    const depRes = await toolsMap.get('deputy_memory').execute({ action: 'read', scope: 'global' }, exec)
    assertMatchesPtcSchema(depRes, toolsMap.get('deputy_memory').output.schema, 'deputy_memory')

    const syncErrRes = await toolsMap.get('eng_sync_draft').execute({ boardPath: 'missing.draftboard' }, exec)
    assert.equal(syncErrRes.ok, false)
    assertMatchesPtcSchema(syncErrRes, toolsMap.get('eng_sync_draft').output.schema, 'eng_sync_draft')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('dispatch-engine serializes default freecad-draft root board but allows parallel isolated board:<name> sub-boards', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-freecad-mutex-'))
  try {
    const shared = getSharedState(tmp)
    const coord = createDispatchCoordinator({ dataDir: tmp, shared })

    // Default root board -> serialized
    const r1 = await coord.plan({ taskId: 'draft-root-1', goal: '画总装草稿', preset: 'freecad-draft', cwd: tmp })
    assert.equal(r1.ok, true)
    assert.equal(r1.mutexGroup, 'freecad-draft-root')
    const r2 = await coord.plan({ taskId: 'draft-root-2', goal: '再画总装草稿', preset: 'freecad-draft', cwd: tmp })
    assert.equal(r2.ok, false)
    assert.equal(r2.code, 'MUTEX_BUSY')
    assert.match(r2.message, /board:box1/)
    coord.release('draft-root-1')

    // Isolated sub-boards board:box1 vs board:box2 -> parallel allowed
    const b1 = await coord.plan({
      taskId: 'draft-box1',
      goal: '画 Box1 草稿',
      preset: 'freecad-draft',
      writeScope: ['board:box1'],
      cwd: tmp,
    })
    const b2 = await coord.plan({
      taskId: 'draft-box2',
      goal: '画 Box2 草稿',
      preset: 'freecad-draft',
      writeScope: ['board:box2'],
      cwd: tmp,
    })
    assert.equal(b1.ok, true)
    assert.equal(b2.ok, true)
    assert.equal(b1.mutexGroup, '')
    assert.equal(b2.mutexGroup, '')
    assert.deepEqual(b1.writeScopes, ['board:box1'])
    assert.match(b1.prompt, /WriteScope: board:box1/)

    // Duplicate board:box1 -> blocked by WRITE_SCOPE_CONFLICT
    const b1Dup = await coord.plan({
      taskId: 'draft-box1-dup',
      goal: '冲突写 Box1',
      preset: 'freecad-draft',
      writeScope: ['board:box1'],
      cwd: tmp,
    })
    assert.equal(b1Dup.ok, false)
    assert.equal(b1Dup.code, 'WRITE_SCOPE_CONFLICT')

    coord.release('draft-box1')
    coord.release('draft-box2')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
