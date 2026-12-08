import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { CodeMaskError, maskCode, unmaskCode } from '../code-mask.js'
import { assembleTranslation, planFragments } from '../translate-split.js'

const ASSET = path.join(import.meta.dirname, '..', 'assets', 'prompt.default.json')
const segments = JSON.parse(fs.readFileSync(ASSET, 'utf8')).segments

test('planFragments(): every real segment round-trips at the production limit', () => {
  for (const [id, segment] of Object.entries(segments)) {
    const plans = planFragments(segment.en, 3000)
    assert.ok(plans.length >= 1, `${id} produced no fragments`)
    for (const plan of plans) assert.ok(plan.text.length <= 3000, `${id} produced an oversized fragment`)
    const rebuilt = assembleTranslation(plans, plans.map((plan) => plan.text))
    assert.equal(rebuilt, segment.en.replace(/\r\n/g, '\n').trim(), `${id} did not round-trip`)
  }
})

test('planFragments(): a single oversized paragraph is split, not truncated', () => {
  const paragraph = 'word '.repeat(2000).trim()
  const plans = planFragments(paragraph, 1000)
  assert.ok(plans.length > 1)
  for (const plan of plans) assert.ok(plan.text.length <= 1000)
  // `text + sep` is the exact source: a boundary space moves into the separator so
  // trimming a translated fragment cannot swallow it.
  assert.equal(plans.map((plan) => plan.text + plan.sep).join(''), paragraph)
})

test('planFragments(): line breaks survive a split inside one long block', () => {
  const block = Array.from({ length: 400 }, (_, index) => `line ${index} that is long enough`).join('\n')
  assert.ok(block.length > 1000)
  const plans = planFragments(block, 1000)
  assert.ok(plans.length > 1)
  const rebuilt = assembleTranslation(plans, plans.map((plan) => plan.text))
  assert.equal(rebuilt, block)
  // Every source line is still its own line after a round trip through trimming.
  assert.equal(rebuilt.split('\n').length, block.split('\n').length)
})

test('planFragments(): a split never cuts a code-mask token in half', () => {
  const token = '⟦K12⟧'
  const filler = 'x'.repeat(1200)
  const text = `${filler}${token}${filler}`
  // A limit that lands exactly inside the token when splitting greedily.
  const limit = 1204
  const plans = planFragments(text, limit)
  for (const plan of plans) {
    const opens = (plan.text.match(/⟦/g) ?? []).length
    const closes = (plan.text.match(/⟧/g) ?? []).length
    assert.equal(opens, closes, 'a fragment carries half of a code-mask token')
  }
  assert.equal(plans.map((plan) => plan.text + plan.sep).join(''), text)
})

test('planFragments(): tiny limits and empty text are handled', () => {
  assert.deepEqual(planFragments('   \n\n  ', 500), [])
  assert.throws(() => planFragments('x', 10), TypeError)
})

test('assembleTranslation(): a length mismatch is a programming error, not silent data loss', () => {
  const plans = planFragments(`${'a'.repeat(400)}\n\n${'b'.repeat(400)}`, 500)
  assert.ok(plans.length > 1)
  assert.throws(() => assembleTranslation(plans, ['only one']), TypeError)
})

test('maskCode(): fenced blocks and inline code never reach the translator', () => {
  const sample = `${segments.base_ptc.en}\n\n\`\`\`js\nawait tools.pwsh({ command: 'echo 1' })\n\`\`\``
  const { text, slots } = maskCode(sample)
  assert.ok(slots.length > 0)
  assert.doesNotMatch(text, /```/, 'no fence survived masking')
  assert.doesNotMatch(text, /tools\.pwsh\(/, 'no inline code survived masking')
  assert.match(text, /⟦K0⟧/)
  assert.equal(unmaskCode(text, slots), sample, 'mask/unmask is lossless')
})

test('maskCode(): an unclosed fence is still protected', () => {
  const sample = 'before\n```js\nconst a = 1\n'
  const { text, slots } = maskCode(sample)
  assert.equal(slots.length, 1)
  assert.equal(unmaskCode(text, slots), sample)
})

test('unmaskCode(): a translation that lost a code span is rejected', () => {
  const { text, slots } = maskCode(segments.base_ptc.en)
  const damaged = text.replace(/⟦K0⟧/, '')
  assert.throws(
    () => unmaskCode(damaged, slots),
    (error) => error instanceof CodeMaskError && error.code === 'CODE_MASK_MISMATCH',
  )
})
