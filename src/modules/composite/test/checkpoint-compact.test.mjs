import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply, renderCompactionAnchor } from '../checkpoint-compact.js'
import { createContextLedger } from '../context-ledger.js'
import { getSharedState } from '../shared-state.js'

function bootHarness({ presetId = 'composite', pressure = 100_000, window = 1_000_000 } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-compact-'))
  const shared = getSharedState(dataDir)
  const handlers = new Map()
  const compactCalls = []
  let currentPreset = presetId
  let currentPressure = pressure

  const session = {
    id: 'sess-1',
    requestHeader: () => ({ tools: [] }),
  }
  const agent = {
    id: 'agent-1',
    status: 'running',
    session,
  }

  const ctx = {
    effect(fn) {
      return fn()
    },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
    get(name) {
      if (name === 'agentPresets') return { presetForSession: () => currentPreset }
      if (name === 'tokenMeter') {
        return {
          contextPressure: () => ({ pressureTokens: currentPressure, contextWindow: window }),
          measure: () => ({ totalTokens: 50000 }),
        }
      }
      if (name === 'commands') {
        return {
          execute: async (_agent, line) => {
            compactCalls.push(line)
            for (const fn of handlers.get('session/event') || []) fn(session, { type: 'compaction/end', data: {} })
            return { result: { kind: 'success' } }
          },
        }
      }
      return undefined
    },
  }

  apply(ctx, { shared, softTokens: 120_000, hardTokens: 220_000 })

  const emitEvent = (event) => {
    for (const fn of handlers.get('session/event') || []) fn(session, event)
  }
  const setStatus = async (status) => {
    agent.status = status
    for (const fn of handlers.get('agent/status') || []) fn({ agent, status })
    await new Promise((r) => setTimeout(r, 15))
  }

  return {
    dataDir,
    shared,
    compactCalls,
    setPreset: (p) => { currentPreset = p },
    setPressure: (v) => { currentPressure = v },
    emitEvent,
    setStatus,
  }
}

test('checkpoint-compact ignores non-composite presets completely (ptc / cordis / freecad-draft)', async () => {
  const h = bootHarness({ presetId: 'ptc', pressure: 250_000 })
  try {
    h.shared.markCheckpoint('sess-1', 'file-write')
    h.emitEvent({ type: 'turn/end' })
    await h.setStatus('idle')
    assert.equal(h.compactCalls.length, 0, 'non-composite preset must never be compacted by this plugin')
  } finally {
    fs.rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('checkpoint-compact requires checkpoint at 120k, fires on idle once checkpoint exists, and has 220k hard fallback', async () => {
  const h = bootHarness({ presetId: 'composite-blank', pressure: 130_000 })
  try {
    // 1. 130k without checkpoint -> no compact
    h.emitEvent({ type: 'turn/end' })
    await h.setStatus('idle')
    assert.equal(h.compactCalls.length, 0)

    // 2. Write tool checkpoint arrives + turn/end + idle -> compacts!
    h.emitEvent({ type: 'tool/result', data: { name: 'write' } })
    h.emitEvent({ type: 'turn/end' })
    await h.setStatus('idle')
    assert.deepEqual(h.compactCalls, ['/compact'])
    assert.equal(h.shared.hasCheckpoint('sess-1'), false, 'checkpoint clears after successful compaction')

    // 3. Hard fallback at 225k without any checkpoint -> compacts!
    h.setPressure(225_000)
    h.emitEvent({ type: 'turn/end' })
    await h.setStatus('idle')
    assert.equal(h.compactCalls.length, 2)
  } finally {
    fs.rmSync(h.dataDir, { recursive: true, force: true })
  }
})

test('renderCompactionAnchor preserves bound spec, locks, handoffs, and pinned segments within cap', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-anchor-'))
  try {
    const shared = getSharedState(tmp)
    const ledger = createContextLedger({ dataDir: tmp, shared })
    shared.setBoundSpec('s-a', 'C:/proj/spec.json')
    shared.activeLocks.set('P01', { lockId: 'P01', ownerSessionId: 's-a', preset: 'sw-native', mutexGroup: 'solidworks', writeScopes: ['cad/P01.SLDPRT'] })
    shared.recordHandoff('s-a', { taskId: 'P01', path: 'C:/proj/.dsh-handoffs/P01.md' })
    ledger.pin('s-a', { label: '不可变基准', summary: 'Z轴零点在底座顶面' })

    const anchor = renderCompactionAnchor({ sessionId: 's-a', shared, ledger })
    assert.match(anchor, /C:\/proj\/spec\.json/)
    assert.match(anchor, /P01\(sw-native mutex=solidworks/)
    assert.match(anchor, /\.dsh-handoffs\/P01\.md/)
    assert.match(anchor, /Z轴零点在底座顶面/)
    assert.ok(anchor.length <= 1200)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
