import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apply as registerDraft } from '../src/modules/freecad/tools.js'
import { draftFileText, saveWorkspaceDraft } from '../src/modules/freecad/host.js'
import { evaluateTiers } from '../src/modules/sw/server/design-store.mjs'
import { sandbox } from '../src/shared/workflow/test-fixture.mjs'

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const blank = () => ({ title: '同名草稿', parts: [{ id: 'p', shape: 'box', dims: [10, 20, 30] }] })

function toolsFor(cwd) {
  const registry = new Map()
  const ctx = {
    effect: fn => fn(),
    tools: { register(def) { registry.set(def.name, def); return () => {} } },
    get: key => key === 'workingDirectory' ? { get: async () => cwd, ensure: async () => cwd } : undefined,
  }
  const exec = { agent: { id: 'session-local', session: { id: 'session-local', cwd } } }
  const call = (name, args) => registry.get(name).execute(args, exec)
  return { ctx, call }
}

test('保留源码的 freecad 草稿保存保护回归仍然成立', async t => {
  const cwd = sandbox(t)
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(cwd, 'home')
  t.after(() => { if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old })
  const { ctx, call } = toolsFor(cwd)
  registerDraft(ctx, { inlineImages: 'never' })
  const first = await call('draft', { ...blank(), board: 'one', create: true })
  assert.equal(first.ok, true, JSON.stringify(first.error))
  assert.equal(first.workspace.status, 'saved')
  const second = await call('draft', { ...blank(), board: 'two', create: true })
  assert.equal(second.workspace.status, 'candidate', JSON.stringify(second.error))
  assert.notEqual(second.file, first.file)
  const previous = { ...blank(), rev: 1, workspaceFile: path.join(cwd, 'prior.draftboard') }
  fs.writeFileSync(previous.workspaceFile, draftFileText(previous))
  assert.equal(saveWorkspaceDraft({ dir: cwd, cwd, slug: 'copy', previous, board: { ...blank(), rev: 2 } }).status, 'saved')
})

test('孔距由两个唯一读回孔计算，平面投影和容差须匹配', () => {
  const def = { a: [0, 0], b: [30, 40], distance: 50 }
  const holes = [{ id: 'a', at: [0, 0] }, { id: 'b', at: [30, 40] }]
  const run = (patch = {}, measured = holes) => evaluateTiers({
    tiers: ['positions'],
    design: { expectations: { pitches: [{ ...def, ...patch }] } },
    geometry: { holes: measured },
  }).find(r => r.name.startsWith('pitch.'))
  const measuredCenter = evaluateTiers({
    tiers: ['positions'],
    design: { expectations: { holePositions: [{ diameter: 5, at: [0, 0] }] } },
    geometry: { holes: [{ diameter: 5, at: [0.02, 0] }] },
  })
  assert.deepEqual(measuredCenter[0].actual, [0.02, 0])
  assert.equal(run({ distance: 80 }).status, 'fail')
  assert.equal(run().status, 'pass')
  assert.equal(run({ tolerance: 0.01 }, [holes[0], { at: [30.03, 40] }]).status, 'fail')
  assert.equal(run({ b: [0, 0] }).status, 'unmeasured')
  const axes = [{ axisPoint: [0, 7, 0], axisDir: [0, 1, 0] }, { axisPoint: [30, 9, 40], axisDir: [0, -1, 0] }]
  assert.equal(run({ plane: 'XZ' }, axes).actual, 50)
})

test('装配干涉测量失败保持未知，仅接受可用的非负整数', () => {
  const row = interference => evaluateTiers({ tiers: ['assembly'], design: { kind: 'assembly' }, geometry: { interference } })[0]
  for (const input of [null, {}, { available: false, count: null }, { available: false, count: 0 }, { count: 0 },
    ...[null, -1, 0.2, '0', '', false, NaN, Infinity].map(count => ({ available: true, count }))]) {
    assert.equal(row(input).status, 'unmeasured')
    assert.equal(row(input).pass, false)
  }
  assert.equal(row({ available: true, count: 0, volumeMm3: 0 }).status, 'pass')
  assert.equal(row({ available: true, count: 1 }).status, 'fail')
  assert.equal(row({ available: true, count: 0, volumeMm3: 1 }).status, 'fail')
})
