import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  MAX_HANDOFF_IMAGES,
  createContextLedger,
  extractTextAndImages,
  extractTurnsFromEvents,
} from '../context-ledger.js'
import { getSharedState } from '../shared-state.js'

test('extractTextAndImages strips thinking/reasoning blocks and preserves images', () => {
  const { text, imageRefs } = extractTextAndImages([
    { type: 'thinking', text: 'secret chain of thought' },
    { type: 'reasoning', text: 'internal reasoning' },
    { type: 'text', text: 'Done updating Box2-P01.SLDPRT' },
    { type: 'image', attachment: { attachmentId: 'att-1', name: 'view.png', mediaType: 'image/png' } },
  ])
  assert.doesNotMatch(text, /secret chain of thought|internal reasoning/)
  assert.equal(text, 'Done updating Box2-P01.SLDPRT')
  assert.equal(imageRefs.length, 1)
  assert.equal(imageRefs[0].attachmentId, 'att-1')
})

test('extractTurnsFromEvents + ledger index/pin/pack works inline and spills >6KB + media to .dsh-handoffs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'composite-ledger-'))
  try {
    const shared = getSharedState(tmp)
    const ledger = createContextLedger({ dataDir: tmp, shared })

    const events = [
      { type: 'turn/start', seq: 1 },
      { type: 'user/message', seq: 2, data: { content: 'Build P01 base plate per spec.json' } },
      {
        type: 'assistant/message',
        seq: 3,
        data: {
          content: [{ type: 'thinking', text: 'hidden' }, { type: 'text', text: 'Created P01 at cad/parts/P01.SLDPRT' }],
          toolCalls: [{ name: 'write', arguments: { file_path: 'cad/parts/P01.SLDPRT' } }],
        },
      },
      { type: 'turn/end', seq: 4 },
    ]
    const added = ledger.syncFromEvents('s-1', events)
    assert.equal(added.length, 1)
    assert.ok(added[0].partIds.includes('P01'))
    assert.ok(added[0].files.includes('cad/parts/P01.SLDPRT'))
    assert.equal(shared.hasCheckpoint('s-1'), true)

    ledger.pin('s-1', { segId: added[0].id, label: '基准底座基准面', tags: ['cad'] })
    const idx = ledger.index('s-1', { pinnedOnly: true })
    assert.equal(idx.pins.length, 1)
    assert.equal(idx.segments[0].pinned, true)

    // Small pack stays inline
    const small = await ledger.pack({
      sessionId: 's-1',
      segmentIds: [added[0].id],
      taskId: 'small-task',
      cwd: tmp,
      inlineLimitBytes: 6144,
    })
    assert.equal(small.mode, 'inline')
    assert.match(small.text, /cad\/parts\/P01\.SLDPRT/)
    assert.doesNotMatch(small.text, /hidden/)

    // Oversized pack or images spills to .dsh-handoffs and caps images <= 6
    const manyImages = Array.from({ length: 9 }, (_, i) => ({
      attachmentId: `img-${i}`,
      name: `shot-${i}.png`,
      mediaType: 'image/png',
    }))
    const bigSeg = ledger.recordSegment('s-1', {
      label: '大段日志',
      body: 'X'.repeat(5000),
      imageRefs: manyImages,
    })
    const big = await ledger.pack({
      sessionId: 's-1',
      segmentIds: [bigSeg.id],
      taskId: 'big-task',
      cwd: tmp,
      inlineLimitBytes: 4096,
      readImageFn: async () => Buffer.from([137, 80, 78, 71]),
    })
    assert.equal(big.mode, 'file')
    assert.ok(fs.existsSync(big.path))
    assert.equal(big.imagesCopied.length, MAX_HANDOFF_IMAGES)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
