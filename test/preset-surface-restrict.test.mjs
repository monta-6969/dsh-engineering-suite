// C8 regression for the shared preset tool restrictor.
//
// The old `replacePrevious` loop kept retrying `tools.restrict({ deny })` as
// long as the *same* unknown names came back. If the error named a tool that
// was never in the request — or named one that had already been filtered out on
// the previous round — `deny.length` never changed, the loop never exited, and
// the preset apply exhausted memory (src/modules/sw/test/plugins.mjs OOM'd).
//
// DSH 0.3.0-rc.4 also changed the wording from "names unknown global tool" to
// "names unknown inherited tool(s)"; `unknownGlobalTools()` must understand
// both contracts so the narrowing still works at all.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createToolRestrictor, unknownGlobalTools } from '../src/shared/preset-surface.js'

const MAX_CALLS = 25
// Message used by the pre-rc.4/host-compat fake; the sentinel below turns an
// unbounded retry loop into a fast, deterministic test failure.
const ghostError = () => new Error('tools.restrict() names unknown global tool "ghost"; known global tools: read')

test('C8: unknownGlobalTools accepts both the pre-rc.4 and rc.4 error wording', () => {
  assert.deepEqual(
    unknownGlobalTools(new Error('tools.restrict() names unknown global tool "acp_status", "bili"; known: read')),
    ['acp_status', 'bili'],
  )
  // Real DSH 0.3.0-rc.4: plural form, "inherited" instead of "global".
  assert.deepEqual(
    unknownGlobalTools(new Error('tools.restrict() names unknown inherited tools "acp_status", "decompress"; known inherited tools: compress, read')),
    ['acp_status', 'decompress'],
  )
  // Real DSH 0.3.0-rc.4 singular form.
  assert.deepEqual(
    unknownGlobalTools(new Error('tools.restrict() names unknown inherited tool "only_one"; known inherited tools: read')),
    ['only_one'],
  )
  // Unrelated errors (including reserved-name / empty-filter errors) yield no names.
  assert.deepEqual(unknownGlobalTools(new Error('tools.restrict() cannot name reserved PTC program entry "run_code"; restrict the tools programs call instead')), [])
  assert.deepEqual(unknownGlobalTools(new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny`')), [])
  assert.deepEqual(unknownGlobalTools(new Error('something else entirely "quoted"')), [])
})

test('C8: replacePrevious stops when repeated unknown names make no progress (not in deny)', () => {
  const calls = []
  const errors = []
  const ctx = {
    tools: {
      restrict({ deny }) {
        calls.push([...deny])
        if (calls.length >= MAX_CALLS) {
          throw new Error(`C8_LOOP_GUARD: restrict was called ${calls.length} times without progress`)
        }
        throw ghostError()
      },
    },
    logger: { error: (message) => errors.push(String(message)), info() {} },
  }
  const restrictor = createToolRestrictor(ctx, {
    tag: 'c8-test',
    optionalDeny: ['read', 'write'],
    replacePrevious: true,
  })
  restrictor.sweep()

  assert.ok(calls.length <= 2, `no-progress retry loop was not stopped; restrict called ${calls.length} times`)
  assert.deepEqual(calls.map((deny) => deny.slice()), [['read', 'write']])
  assert.deepEqual(restrictor.covered(), [])
  assert.equal(errors.length, 1, `failure must be reported once, got ${JSON.stringify(errors)}`)
  assert.match(errors[0], /ghost/)
})

test('C8: replacePrevious stops after a partial narrowing when the same names keep coming back', () => {
  const calls = []
  const errors = []
  const ctx = {
    tools: {
      restrict({ deny }) {
        calls.push([...deny])
        if (calls.length >= MAX_CALLS) {
          throw new Error(`C8_LOOP_GUARD: restrict was called ${calls.length} times without progress`)
        }
        throw ghostError()
      },
    },
    logger: { error: (message) => errors.push(String(message)), info() {} },
  }
  const restrictor = createToolRestrictor(ctx, {
    tag: 'c8-test',
    optionalDeny: ['read', 'ghost'],
    replacePrevious: true,
  })
  restrictor.sweep()

  // Round 1 narrows ['read','ghost'] -> ['read']; round 2 sees "ghost" again,
  // which is not in the request, so nothing would ever change afterwards.
  assert.ok(calls.length <= 2, `expected at most 2 restrict calls, got ${calls.length}: ${JSON.stringify(calls)}`)
  assert.deepEqual(calls, [['read', 'ghost'], ['read']])
  assert.deepEqual(restrictor.covered(), [])
  assert.equal(errors.length, 1)
})

test('C8: rc.4 worded unknown names are narrowed, and a later sweep covers the newly available tool', () => {
  const known = new Set(['read', 'pwsh'])
  const calls = []
  // Model the real host's layered restrictions: a new `restrict()` replaces the
  // previous layer (the plugin disposes the old disposer right after). `active`
  // is the union of all live layers, recomputed on both add and dispose.
  const layers = new Set()
  let active = new Set()
  const refresh = () => { active = new Set([...layers].flatMap((layer) => [...layer])) }
  const ctx = {
    tools: {
      restrict({ deny }) {
        calls.push([...deny])
        const missing = deny.filter((name) => !known.has(name))
        if (missing.length > 0) {
          throw new Error(
            `tools.restrict() names unknown inherited tool${missing.length > 1 ? 's' : ''} ${missing.map((name) => `"${name}"`).join(', ')}; known inherited tools: ${[...known].sort().join(', ')}`,
          )
        }
        const layer = new Set(deny)
        layers.add(layer)
        refresh()
        return () => { layers.delete(layer); refresh() }
      },
    },
    logger: { error() {}, info() {} },
  }
  const restrictor = createToolRestrictor(ctx, {
    tag: 'c8-test',
    requiredDeny: ['read'],
    optionalDeny: ['pwsh', 'extra_tool'],
    replacePrevious: true,
  })
  restrictor.sweep()
  assert.deepEqual(restrictor.covered().sort(), ['pwsh', 'read'])
  assert.deepEqual([...active].sort(), ['pwsh', 'read'])
  assert.equal(calls.length, 2, `one rc.4 narrowing round expected, got ${JSON.stringify(calls)}`)

  known.add('extra_tool')
  restrictor.sweep()
  assert.deepEqual(restrictor.covered().sort(), ['extra_tool', 'pwsh', 'read'])
  assert.deepEqual([...active].sort(), ['extra_tool', 'pwsh', 'read'])
})
