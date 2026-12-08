import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerSpecBridgeTools } from '../spec-bridge.js'
import { registerDeputyTools, renderDeputyBrief } from '../deputy-memory.js'
import { getSharedState } from '../shared-state.js'

function mockCtx(cwd) {
  const registered = new Map()
  const sections = new Map()
  return {
    registered,
    sections,
    ctx: {
      tools: {
        register(def) {
          registered.set(def.name, def)
          return () => registered.delete(def.name)
        },
      },
      systemPrompt: {
        section(def) {
          sections.set(def.name, def)
          return () => sections.delete(def.name)
        },
      },
      get(name) {
        if (name === 'workingDirectory') return { get: async () => cwd, ensure: async () => cwd }
        return undefined
      },
    },
  }
}

test('spec-bridge exposes eng_status/eng_next/eng_mark/eng_check, cascades stale, and sets checkpoint', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-spec-'))
  try {
    const cadFile = path.join(tmp, 'P01.SLDPRT')
    fs.writeFileSync(cadFile, 'cad-v1')
    const specPath = path.join(tmp, 'spec.json')
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        schema: 'engineering-spec/1',
        project: { id: 'T1', name: 'TestProj', rootDir: tmp, updatedAt: new Date().toISOString() },
        requirements: { summary: 'test', taskKind: 'motion', delivery: 'assembly', metrics: [] },
        assumptions: [],
        decisions: [],
        interfaces: [],
        parts: [
          {
            id: 'P01',
            label: '底座',
            category: 'custom',
            dims_mm: [100, 100, 10],
            at_mm: [0, 0, 5],
            rot_deg: [0, 0, 0],
            deps: [],
            cad: { preset: 'sw-native', targetFile: 'P01.SLDPRT', status: 'pending', verify: { reopened: false } },
          },
          {
            id: 'P02',
            label: '立柱',
            category: 'custom',
            dims_mm: [20, 20, 80],
            at_mm: [0, 0, 50],
            rot_deg: [0, 0, 0],
            deps: ['P01'],
            cad: { preset: 'sw-native', targetFile: 'P02.SLDPRT', status: 'verified', verify: { reopened: true, interference_mm3: 0 } },
          },
        ],
        assemblies: [{ id: 'ASM-MAIN', label: '总装', preset: 'sw-assembly', parts: ['P01', 'P02'], targetFile: 'ASM.SLDASM', status: 'verified', verify: { reopened: true, interference_mm3: 0 } }],
        electrical: [],
        history: [],
      }),
    )

    const shared = getSharedState(tmp)
    const { registered, ctx } = mockCtx(tmp)
    registerSpecBridgeTools(ctx, { role: 'lead', dataDir: tmp, shared })
    const exec = { agent: { session: { id: 'lead-1', cwd: tmp } } }

    const st = await registered.get('eng_status').execute({ specPath }, exec)
    assert.equal(st.ok, true)
    assert.equal(st.nextTasks[0].id, 'P01')

    // Verified without reopened: true must fail cleanly
    const rejected = await registered.get('eng_mark').execute({ id: 'P01', status: 'verified', metrics: {} }, exec)
    assert.equal(rejected.ok, false)
    assert.match(rejected.message, /reopened/)

    // Stale cascades to P02 and ASM-MAIN, and sets checkpoint
    const staled = await registered.get('eng_mark').execute({ id: 'P01', status: 'stale', file: 'P01.SLDPRT' }, exec)
    assert.equal(staled.ok, true)
    assert.equal(shared.hasCheckpoint('lead-1'), true)

    const diskSpec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
    assert.equal(diskSpec.parts.find((p) => p.id === 'P02').cad.status, 'stale')
    assert.equal(diskSpec.assemblies[0].status, 'stale')

    // Readonly whiteboard exposes eng_status/eng_check without eng_sync_draft/eng_next/eng_mark
    const roMock = mockCtx(tmp)
    registerSpecBridgeTools(roMock.ctx, { role: 'readonly', dataDir: tmp, shared })
    assert.ok(roMock.registered.has('eng_status'))
    assert.ok(roMock.registered.has('eng_check'))
    assert.equal(roMock.registered.has('eng_sync_draft'), false)
    assert.equal(roMock.registered.has('eng_next'), false)
    assert.equal(roMock.registered.has('eng_mark'), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('end-to-end CAD chain: eng_sync_draft converts .draftboard -> spec.json, merges geometry stale cascade, and eng_next emits SW slices', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-e2e-chain-'))
  try {
    const boardPath = path.join(tmp, 'drafts', 'box1.draftboard')
    fs.mkdirSync(path.dirname(boardPath), { recursive: true })
    const boardV1 = {
      rev: 3,
      title: 'Box1-分瓣测试盒',
      parts: [
        { id: 'base', label: '电机安装座', shape: 'box', dims: [180, 120, 12], at: [0, 0, 6], rot: [0, 0, 0] },
        { id: 'm1', label: '主轴步进电机 57BYG', shape: 'cylinder', dims: [57, 76], at: [0, 0, 50], rot: [0, 0, 0], mount: { hostId: 'base' } },
      ],
      links: [{ a: 'base', b: 'm1', kind: 'bolt', mech: true }],
      design: {
        schema: 'draft-design/1',
        requirements: {
          task: 'motion',
          delivery: 'assembly',
          purpose: '验证端到端工程流水线',
          constraints: [{ id: 'c1', statement: '底面 Z_min >= 0', from: 'user' }],
        },
      },
    }
    fs.writeFileSync(boardPath, JSON.stringify(boardV1, null, 2))

    const shared = getSharedState(tmp)
    const { registered, ctx } = mockCtx(tmp)
    registerSpecBridgeTools(ctx, { role: 'lead', dataDir: tmp, shared })
    const exec = { agent: { session: { id: 'lead-e2e', cwd: tmp } } }

    // 1. Sync draftboard -> spec.json
    const synced = await registered.get('eng_sync_draft').execute({ boardPath: 'drafts/box1.draftboard' }, exec)
    assert.equal(synced.ok, true, synced.message)
    assert.equal(synced.merged, false)
    assert.equal(synced.checkOk, true)
    assert.equal(synced.partsCount, 2)
    assert.equal(synced.electricalCount, 1) // m1 only, NOT 电机安装座
    assert.equal(shared.hasCheckpoint('lead-e2e'), true)

    // 2. eng_next yields base first with SW part slice
    const n1 = await registered.get('eng_next').execute({ count: 2 }, exec)
    assert.equal(n1.ok, true)
    assert.equal(n1.tasks.length, 1) // m1 waits for base
    assert.equal(n1.tasks[0].id, 'base')
    assert.equal(n1.tasks[0].preset, 'sw-native')
    assert.equal(n1.tasks[0].slice.kind, 'part')
    assert.deepEqual(n1.tasks[0].slice.dims_mm, [180, 120, 12])
    assert.ok(n1.tasks[0].slice.targetFile.endsWith('base.SLDPRT'))

    // 3. Verify base & m1 -> eng_next yields ASM-MAIN with assembly slice
    await registered.get('eng_mark').execute({ id: 'base', status: 'verified', metrics: { reopened: true, interference_mm3: 0 } }, exec)
    await registered.get('eng_mark').execute({ id: 'm1', status: 'verified', metrics: { reopened: true, interference_mm3: 0 } }, exec)
    const nAsm = await registered.get('eng_next').execute({ count: 1 }, exec)
    assert.equal(nAsm.tasks[0].id, 'ASM-MAIN')
    assert.equal(nAsm.tasks[0].preset, 'sw-assembly')
    assert.equal(nAsm.tasks[0].slice.kind, 'assembly')
    assert.equal(nAsm.tasks[0].slice.components.length, 2)

    // 4. Modify base in draftboard and re-sync -> incremental merge cascades stale to base, m1, ASM-MAIN
    const boardV2 = structuredClone(boardV1)
    boardV2.rev = 4
    boardV2.parts[0].dims = [200, 120, 12]
    fs.writeFileSync(boardPath, JSON.stringify(boardV2, null, 2))
    const merged = await registered.get('eng_sync_draft').execute({ boardPath }, exec)
    assert.equal(merged.ok, true)
    assert.equal(merged.merged, true)
    assert.deepEqual(merged.staleParts.sort(), ['base', 'm1'])
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('deputy-memory persists global & project notes and renders capped composite:deputy-brief', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-deputy-'))
  try {
    const shared = getSharedState(tmp)
    const { registered, sections, ctx } = mockCtx(tmp)
    registerDeputyTools(ctx, { role: 'lead', dataDir: tmp, shared })
    const exec = { agent: { session: { id: 'lead-1', cwd: tmp } } }

    const w1 = await registered.get('deputy_memory').execute(
      { action: 'replace', scope: 'global', content: '优先使用 6061-T6 与标准 M4 内六角紧固件。' },
      exec,
    )
    assert.equal(w1.ok, true)
    await registered.get('deputy_memory').execute(
      { action: 'append', scope: 'project', content: '本机刀片间隙固定 0.3mm。' },
      exec,
    )

    const brief = sections.get('composite:deputy-brief').text({ session: { id: 'lead-1', cwd: tmp } })
    assert.match(brief, /6061-T6/)
    assert.match(brief, /0\.3mm/)
    assert.ok(brief.length <= 1500)
    assert.equal(renderDeputyBrief({ dataDir: path.join(tmp, 'empty'), cwd: path.join(tmp, 'empty') }), '')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
