import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { MAX_SEGMENT_CHARS, StoreError, createStore } from '../prompt-store.js'

const ASSET = path.join(import.meta.dirname, '..', 'assets', 'prompt.default.json')
/** A store over a throwaway data directory and the real shipped baseline. */
function open() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-store-'))
  return { dataDir, store: createStore({ assetPath: ASSET, dataDir }) }
}

test('baseline: every fragment is present, ordered, and portable', () => {
  const { store } = open()
  const state = store.state()
  assert.equal(state.revision, 0)
  assert.equal(state.order.length, 6)
  assert.deepEqual(
    state.order,
    [
      'base_ptc',
      'coder',
      'integrator',
      'reviewer',
      'cad_strict',
      'delegator',
    ],
  )
  for (const id of state.order) {
    const segment = state.segments[id]
    assert.ok(segment.en.trim().length > 0, `${id} has no English text`)
    assert.ok(segment.zh.trim().length > 0, `${id} has no seed translation`)
    assert.equal(segment.zhSource, 'seed')
    assert.equal(segment.stale, false)
  }
  assert.match(state.segments.base_ptc.en, /run_code/)
  assert.doesNotMatch(store.render(), /Talk like a capable colleague|rm -rf \$HOME/)
  assert.ok(store.totalChars() < 3500, `baseline grew to ${store.totalChars()} chars`)
})

test('render() & renderIds(): joins enabled fragments in order and only ever uses English', () => {
  const { store } = open()
  const state = store.state()
  const expected = state.order
    .map((id) => state.segments[id].en.trim())
    .filter((value) => value.length > 0)
    .join('\n\n')
  assert.equal(store.render(), expected)
  assert.doesNotMatch(store.render(), /基础 PTC 与语言纪律/)

  const partial = store.renderIds(['coder', 'cad_strict', 'coder', 'unknown_fragment'])
  assert.match(partial, /## Coding and Targeted Edits/)
  assert.match(partial, /## CAD Verification Discipline/)
  assert.doesNotMatch(partial, /## Independent Verification and Recon/)
})

test('save(): writes atomically, bumps the revision, and backs the old file up', () => {
  const { dataDir, store } = open()
  const before = store.state()
  const saved = store.save({
    revision: before.revision,
    segments: { base_ptc: { en: 'Answer in Chinese only.' } },
  })
  assert.equal(saved.revision, 1)
  assert.equal(saved.segments.base_ptc.en, 'Answer in Chinese only.')
  assert.match(store.render(), /Answer in Chinese only\./)

  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'prompt.json'), 'utf8'))
  assert.equal(onDisk.revision, 1)
  assert.equal(onDisk.segments.base_ptc.en, 'Answer in Chinese only.')
  assert.equal(onDisk.segments.base_ptc.zh, '', 'a save must not invent a translation')
  assert.equal(onDisk.segments.coder, undefined, 'untouched fragments stay out of the user file')

  store.save({ revision: 1, segments: { base_ptc: { en: 'Answer in Chinese.' } } })
  const backups = fs.readdirSync(dataDir).filter((name) => name.startsWith('prompt.bak-'))
  assert.equal(backups.length, 1, 'the pre-save file is kept as a backup')
})

test('save(): a stale browser revision is rejected instead of clobbering', () => {
  const { store } = open()
  store.save({ revision: 0, segments: { base_ptc: { en: 'first' } } })
  assert.throws(
    () => store.save({ revision: 0, segments: { base_ptc: { en: 'second' } } }),
    (error) => error instanceof StoreError && error.code === 'CONFLICT',
  )
})

test('save(): unknown segments, oversized text and empty prompts are rejected', () => {
  const { store } = open()
  assert.throws(
    () => store.save({ revision: 0, segments: { nope: { en: 'x' } } }),
    (error) => error instanceof StoreError && error.code === 'UNKNOWN_SEGMENT',
  )
  assert.throws(
    () => store.save({ revision: 0, segments: { base_ptc: { en: 'x'.repeat(MAX_SEGMENT_CHARS + 1) } } }),
    (error) => error instanceof StoreError && error.code === 'TOO_LARGE',
  )
  store.save({ revision: 0, segments: { coder: { enabled: false } } })
  const state = store.state()
  const everything = {}
  for (const id of state.order) everything[id] = { enabled: false }
  assert.throws(
    () => store.save({ revision: store.state().revision, segments: everything }),
    (error) => error instanceof StoreError && error.code === 'EMPTY',
  )
})

test('save(): rejecting after validation leaves the file and the cache untouched', () => {
  const { store } = open()
  store.save({ revision: 0, segments: { base_ptc: { en: 'kept' } } })
  const revision = store.state().revision
  assert.throws(() => store.save({ revision, segments: { base_ptc: { en: 'x'.repeat(MAX_SEGMENT_CHARS + 5) } } }))
  assert.equal(store.state().revision, revision)
  assert.equal(store.state().segments.base_ptc.en, 'kept')
})

test('reset(): one segment, then everything, returns to the shipped baseline', () => {
  const { store } = open()
  const baselineBase = store.state().segments.base_ptc.en
  store.save({ revision: 0, segments: { base_ptc: { en: 'changed' }, coder: { enabled: false } } })
  store.reset({ revision: 1, id: 'base_ptc' })
  assert.equal(store.state().segments.base_ptc.en, baselineBase)
  assert.equal(store.state().segments.coder.enabled, false, 'resetting one segment leaves the rest alone')

  store.reset({ revision: 2 })
  assert.equal(store.state().segments.coder.enabled, true)
  assert.equal(store.state().revision, 3)
})

test('corrupt user file: quarantined, defaults restored, next save works', () => {
  const { dataDir, store } = open()
  store.save({ revision: 0, segments: { base_ptc: { en: 'hello' } } })
  fs.writeFileSync(path.join(dataDir, 'prompt.json'), '{ this is not json', 'utf8')

  const state = store.state()
  assert.equal(state.revision, 0)
  assert.deepEqual(
    fs.readdirSync(dataDir).filter((name) => name.startsWith('prompt.corrupt-')).length,
    1,
  )
  store.save({ revision: 0, segments: { base_ptc: { en: 'recovered' } } })
  assert.equal(store.state().segments.base_ptc.en, 'recovered')
})

test('setTranslation(): stores the translation with a hash and reports staleness', () => {
  const { store } = open()
  const english = store.state().segments.base_ptc.en
  store.setTranslation({ id: 'base_ptc', zh: '用中文回答。', hash: 'hash-of-english' })
  const segment = store.state().segments.base_ptc
  assert.equal(segment.zh, '用中文回答。')
  assert.equal(segment.zhSource, 'runtime')
  assert.equal(segment.stale, true, 'hash does not match the current English')

  store.setTranslation({ id: 'base_ptc', zh: '用中文回答。' })
  assert.equal(store.state().segments.base_ptc.stale, false)
  assert.equal(store.state().segments.base_ptc.en, english, 'translating never rewrites the English')
})

test('setTranslation(): unknown segments are rejected', () => {
  const { store } = open()
  assert.throws(
    () => store.setTranslation({ id: 'nope', zh: 'x' }),
    (error) => error instanceof StoreError && error.code === 'UNKNOWN_SEGMENT',
  )
})

test('setTranslation(): a later-started translation is not rolled back by an older one', () => {
  const { store } = open()
  const older = store.nextTicket()
  const newer = store.nextTicket()
  assert.ok(newer > older, 'tickets are handed out in order')

  assert.equal(store.setTranslation({ id: 'base_ptc', zh: '新的', seq: newer }), true)
  assert.equal(store.setTranslation({ id: 'base_ptc', zh: '旧的', seq: older }), false)
  assert.equal(store.state().segments.base_ptc.zh, '新的')

  assert.equal(store.setTranslation({ id: 'base_ptc', zh: '更新的', seq: newer + 1 }), true)
  assert.equal(store.state().segments.base_ptc.zh, '更新的')
})

test('nextTicket(): survives a restart above whatever the file already recorded', () => {
  const { store, dataDir } = open()
  const written = store.nextTicket() + 100
  store.setTranslation({ id: 'base_ptc', zh: 'x', seq: written })

  const reopened = createStore({ assetPath: ASSET, dataDir })
  assert.ok(reopened.nextTicket() > written, 'a restarted process must not reuse a ticket')
})
