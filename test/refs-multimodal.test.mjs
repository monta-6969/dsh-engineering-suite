// dispatch refs 无损多模态引用顺序回归（纯离线 fake 宿主；直接 import refs.js；不启动真实 DSH/Codex）。
// 覆盖：text/image/file 交错保序、连续多图/纯图、空文本与多段文本、无 blocks 旧 item 兼容、
// 材料 M# 既有 attachments、resolveRefs→refsToBlocks 端到端、继承快照与克隆隔离。
import test from 'node:test'
import assert from 'node:assert/strict'

const REFS_URL = new URL('../src/modules/dispatch/refs.js', import.meta.url).href
const {
  readSessionSources, listRefs, renderCatalog, resolveRefs, refsToBlocks, cloneAttachmentBlock,
} = await import(REFS_URL)

const text = (value) => ({ type: 'text', text: value })
const img = (id, extra = {}) => ({
  type: 'image',
  attachment: { attachmentId: `att-${id}`, mediaType: 'image/png', width: 640, height: 480, name: `${id}.png`, ...extra },
})
const file = (id, extra = {}) => ({
  type: 'file',
  attachment: { attachmentId: `att-${id}`, mediaType: 'application/pdf', name: `${id}.pdf`, size: 1234, ...extra },
})

function fakeAgent(events, header = {}) {
  return { id: 's-refs-multimodal', session: { header, snapshotEvents: () => events } }
}

function userEvent(seq, id, content, source = { kind: 'user' }) {
  return { seq, type: 'user/message', data: { id, source, content } }
}

function env(agent, extra = {}) {
  return { agent, capability: null, cwd: process.cwd(), userText: '', allowedRoots: [], ...extra }
}

test('U1 多段文本/图片/文件交错：readSessionSources 保序，resolveRefs→refsToBlocks 顺序与原文完全一致', () => {
  const content = [
    text('第一段 A\n带换行与尾空格  '),
    img('A'),
    text('第二段 B'),
    img('B'),
    file('C'),
    text('第三段 C'),
  ]
  const frozen = structuredClone(content)
  const events = [userEvent(11, 'm-u1', content)]
  const agent = fakeAgent(events)

  // 1) 会话来源解析：旧字段仍在，blocks 保留完整交错顺序。
  const { users, reports } = readSessionSources(agent)
  assert.equal(reports.length, 0)
  assert.equal(users.length, 1)
  const u = users[0]
  assert.equal(u.messageId, 'm-u1')
  assert.equal(u.seq, 11)
  assert.equal(u.text, '第一段 A\n带换行与尾空格  \n第二段 B\n第三段 C')
  assert.equal(u.preview, '第一段 A 带换行与尾空格 第二段 B 第三段 C')
  assert.deepEqual(u.images.map(b => b.attachment.attachmentId), ['att-A', 'att-B'])
  assert.deepEqual(u.files.map(b => b.attachment.attachmentId), ['att-C'])
  assert.equal(u.attachments, undefined, '有序 blocks 不应被旧附件派生逻辑再复制一份 attachments')
  assert.deepEqual(u.blocks.map(b => b.type), ['text', 'image', 'text', 'image', 'file', 'text'])
  assert.deepEqual(u.blocks, content)
  assert.notEqual(u.blocks, content)
  assert.notEqual(u.blocks[1], content[1])
  assert.notEqual(u.blocks[1].attachment, content[1].attachment)
  assert.notEqual(u.blocks[1].attachment, u.images[0].attachment)

  // 2) 目录预览仍可用（文本预览 + 图片/附件计数）。
  const catalogText = renderCatalog(listRefs({ agent, capability: null, userText: '' }))
  assert.match(catalogText, /U1（seq=11，messageId=m-u1）：第一段 A/)
  assert.match(catalogText, /含图片 2 张/)
  assert.match(catalogText, /含附件 1 个/)

  // 3) resolveRefs 生成的 user item 带有序 blocks，且不派生重复 attachments。
  const resolved = resolveRefs(['U1'], env(agent))
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.errors, [])
  assert.equal(resolved.items.length, 1)
  const item = resolved.items[0]
  assert.equal(item.kind, 'user')
  assert.equal(item.id, 'U1')
  assert.deepEqual(item.blocks, content)
  assert.equal(item.attachments, undefined)
  assert.deepEqual(item.images.map(b => b.attachment.attachmentId), ['att-A', 'att-B'])
  assert.deepEqual(item.files.map(b => b.attachment.attachmentId), ['att-C'])

  // 4) refsToBlocks：header 独立成块，之后按原顺序逐块输出；不是“所有文本在前、附件在后”。
  const blocks = refsToBlocks(resolved.items)
  assert.equal(blocks.length, 1 + content.length)
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[0].text, '【引用 U1｜用户原话｜来源：用户原话 messageId=m-u1 seq=11】')
  assert.deepEqual(blocks.slice(1).map(b => b.type), ['text', 'image', 'text', 'image', 'file', 'text'])
  assert.deepEqual(blocks.slice(1), content)
  assert.equal(blocks[1].text, '第一段 A\n带换行与尾空格  ')
  assert.equal(blocks[3].text, '第二段 B')
  assert.equal(blocks[6].text, '第三段 C')
  assert.deepEqual(blocks.slice(1).filter(b => b.type === 'text').map(b => b.text), [
    '第一段 A\n带换行与尾空格  ', '第二段 B', '第三段 C',
  ])

  // 5) 原始消息未被改动；输出块与 item.blocks / 原始 content 不共享引用。
  assert.deepEqual(content, frozen)
  assert.deepEqual(events[0].data.content, frozen)
  assert.notEqual(blocks[1], item.blocks[0])
  assert.notEqual(blocks[2], item.blocks[1])
  assert.notEqual(blocks[2].attachment, item.blocks[1].attachment)
  assert.notEqual(blocks[2].attachment, content[1].attachment)
  assert.notEqual(blocks[4].attachment, content[3].attachment)
  assert.notEqual(blocks[5].attachment, content[4].attachment)
  assert.notEqual(blocks.slice(1), item.blocks)
  blocks[2].attachment.attachmentId = 'MUTATED'
  blocks[4].attachment.attachmentId = 'MUTATED-FILE'
  assert.equal(item.blocks[1].attachment.attachmentId, 'att-A')
  assert.equal(content[1].attachment.attachmentId, 'att-A')
  assert.equal(content[3].attachment.attachmentId, 'att-B')
  assert.equal(content[4].attachment.attachmentId, 'att-C')
})

test('纯图片（连续多张）无文本：blocks 只含图片，refsToBlocks 为 header + 连续图片块，无占位文本', () => {
  const content = [img('1'), img('2'), { ...img('3'), offloaded: true }]
  const agent = fakeAgent([userEvent(1, 'm-img', content)])
  const { users } = readSessionSources(agent)
  assert.equal(users[0].text, '')
  assert.equal(users[0].preview, '')
  assert.equal(users[0].images.length, 3)
  assert.equal(users[0].files, undefined, '无文件时沿用旧行为：不产生 files 字段')
  assert.equal(users[0].attachments, undefined)
  assert.deepEqual(users[0].blocks, content)

  const catalogText = renderCatalog(listRefs({ agent, capability: null, userText: '' }))
  assert.match(catalogText, /U1（seq=1，messageId=m-img）：（含图片 3 张）/)

  const resolved = resolveRefs(['U1'], env(agent))
  assert.equal(resolved.ok, true)
  const blocks = refsToBlocks(resolved.items)
  assert.equal(blocks.length, 4)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /^【引用 U1｜用户原话｜来源：用户原话 messageId=m-img seq=1】$/)
  assert.deepEqual(blocks.slice(1).map(b => b.type), ['image', 'image', 'image'])
  assert.deepEqual(blocks.slice(1).map(b => b.attachment.attachmentId), ['att-1', 'att-2', 'att-3'])
  assert.equal(blocks[3].offloaded, true, 'cloneAttachmentBlock 的 offloaded 标记应保留')
  // 除 header 外没有任何文本块（没有把图片变成占位文本）。
  assert.equal(blocks.filter(b => b.type === 'text').length, 1)
  assert.ok(!blocks.some(b => b.type === 'text' && /图片|附件|\[image|placeholder/i.test(b.text)))
  // 附件克隆独立。
  assert.notEqual(blocks[1].attachment, content[0].attachment)
  assert.notEqual(blocks[3], content[2])
  blocks[1].attachment.attachmentId = 'MUTATED'
  assert.equal(content[0].attachment.attachmentId, 'att-1')
})

test('空文本块与连续文本块：逐个保留，不合并、不丢空串、不追加换行', () => {
  const content = [text(''), text('甲'), text(''), img('X'), text('乙'), text('')]
  const agent = fakeAgent([userEvent(2, 'm-empty', content)])
  const { users } = readSessionSources(agent)
  // 旧 text 字段仍按既有语义以 \n 拼接（仅供长度/预览）。
  assert.equal(users[0].text, '\n甲\n\n乙\n')
  assert.deepEqual(users[0].blocks.map(b => b.type), ['text', 'text', 'text', 'image', 'text', 'text'])
  assert.deepEqual(users[0].blocks, content)

  const resolved = resolveRefs(['U1'], env(agent))
  assert.equal(resolved.ok, true)
  const blocks = refsToBlocks(resolved.items)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /^【引用 U1｜用户原话｜来源：用户原话 messageId=m-empty seq=2】$/)
  assert.deepEqual(blocks.slice(1), content)
  assert.deepEqual(blocks.slice(1).map(b => b.type), ['text', 'text', 'text', 'image', 'text', 'text'])
  assert.deepEqual(blocks.slice(1).filter(b => b.type === 'text').map(b => b.text), ['', '甲', '', '乙', ''])
  assert.equal(blocks[1].text, '', '空文本块必须保持空串，不能并入 header 或变成占位符')
  assert.equal(blocks[6].text, '')
  // 文本块数量 = 原始 5 个 + header 1 个；没有把相邻文本合并。
  assert.equal(blocks.filter(b => b.type === 'text').length, 6)
})

test('字符串 content 视为单个 text 块：resolveRefs 后为 header + 原字符串（不额外拼 \\n）', () => {
  const content = '  字符串原文\n第二行  '
  const agent = fakeAgent([userEvent(1, 'm-str', content)])
  const { users } = readSessionSources(agent)
  assert.equal(users[0].text, content)
  assert.deepEqual(users[0].blocks, [{ type: 'text', text: content }])

  const resolved = resolveRefs(['U1'], env(agent))
  assert.equal(resolved.ok, true)
  const blocks = refsToBlocks(resolved.items)
  assert.equal(blocks.length, 2)
  assert.match(blocks[0].text, /^【引用 U1｜用户原话｜来源：用户原话 messageId=m-str seq=1】$/)
  assert.equal(blocks[1].text, content)
  assert.equal(blocks[1].type, 'text')
})

test('无 blocks 的旧 item 兼容：仍按 header\\n原文 + images→files→attachments 旧行为输出', () => {
  const oldImages = [img('old-1'), img('old-2')]
  const oldFiles = [file('old-f')]
  const oldAttachments = [img('old-att'), file('old-att-f')]
  const legacy = {
    id: 'M7', kind: 'material', kindLabel: '交付参考·总装', source: '公共提示词.md「交付参考」·总装（M7）',
    text: '材料正文\n第二行', images: oldImages, files: oldFiles, attachments: oldAttachments,
  }
  const blocks = refsToBlocks([legacy])
  assert.equal(blocks.length, 1 + 2 + 1 + 2)
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[0].text, '【引用 M7｜交付参考·总装｜来源：公共提示词.md「交付参考」·总装（M7）】\n材料正文\n第二行')
  assert.deepEqual(blocks.slice(1), [...oldImages, ...oldFiles, ...oldAttachments])
  assert.equal(legacy.blocks, undefined)

  // 旧行为：仅有附件、没有文本时只输出 header（不拼尾部换行）。
  const mediaOnly = {
    id: 'M8', kind: 'material', kindLabel: '交付参考·图册', source: 's', text: '',
    images: [img('z')], attachments: [file('zf')],
  }
  const mediaBlocks = refsToBlocks([mediaOnly])
  assert.equal(mediaBlocks[0].text, '【引用 M8｜交付参考·图册｜来源：s】')
  assert.deepEqual(mediaBlocks.slice(1), [img('z'), file('zf')])

  // 旧行为：无附件时即使 text 为空也保留 header\n。
  const emptyLegacy = { id: 'I1', kind: 'intent', kindLabel: 'user.md 已确认意图', source: 'user.md 第 1 段', text: '' }
  assert.equal(refsToBlocks([emptyLegacy])[0].text, '【引用 I1｜user.md 已确认意图｜来源：user.md 第 1 段】\n')

  // F: 文件片段 kind=file 但无 attachment：继续走文本渲染，不能被当作纯附件丢掉。
  const fItem = { id: 'F:a.txt', kind: 'file', kindLabel: '项目文件片段', source: '文件 a.txt', text: '文件正文' }
  const fBlocks = refsToBlocks([fItem])
  assert.equal(fBlocks.length, 1)
  assert.equal(fBlocks[0].text, '【引用 F:a.txt｜项目文件片段｜来源：文件 a.txt】\n文件正文')

  // 纯附件 item 通道不变（没有 header）。
  const single = { kind: 'image', block: img('single') }
  assert.deepEqual(refsToBlocks([single]), [img('single')])

  // 旧 item 输出附件也必须是深拷贝。
  assert.notEqual(blocks[1], oldImages[0])
  assert.notEqual(blocks[1].attachment, oldImages[0].attachment)
  assert.notEqual(blocks[4].attachment, oldAttachments[0].attachment)

  // 旧式“纯附件 blocks”若还带 text，blocks 里没有可还原的文本：退回旧通道，不丢原文。
  const oldBlocksWithText = { id: 'M9', kind: 'material', kindLabel: '交付参考·旧图册', source: 's', text: '旧正文', blocks: [img('b1')] }
  assert.equal(refsToBlocks([oldBlocksWithText])[0].text, '【引用 M9｜交付参考·旧图册｜来源：s】\n旧正文')
  const emptyBlocksWithText = { id: 'M10', kind: 'material', kindLabel: '交付参考·空块', source: 's', text: '仍保留', blocks: [] }
  assert.equal(refsToBlocks([emptyBlocksWithText])[0].text, '【引用 M10｜交付参考·空块｜来源：s】\n仍保留')
  // 有序但确实没有任何块、也没有文本：只输出 header（不凭空补换行）。
  const emptyOrdered = { id: 'U9', kind: 'user', kindLabel: '用户原话', source: 's', text: '', blocks: [] }
  assert.equal(refsToBlocks([emptyOrdered])[0].text, '【引用 U9｜用户原话｜来源：s】')
})

test('材料 M# 已有 attachments 的解析与输出不变（resolveRefs + refsToBlocks）', () => {
  const capability = {
    materials: [{
      id: 'M1', label: '总装', body: '总装材料正文', charLength: 6,
      attachments: [img('mat-1'), file('mat-2')],
    }],
  }
  const agent = fakeAgent([])
  const resolved = resolveRefs(['M1'], env(agent, { capability }))
  assert.equal(resolved.ok, true)
  const item = resolved.items[0]
  assert.equal(item.kind, 'material')
  assert.equal(item.blocks, undefined)
  assert.deepEqual(item.attachments, [img('mat-1'), file('mat-2')])
  assert.notEqual(item.attachments[0].attachment, capability.materials[0].attachments[0].attachment)

  const blocks = refsToBlocks(resolved.items)
  assert.equal(blocks[0].text, '【引用 M1｜交付参考·总装｜来源：公共提示词.md「交付参考」·总装（M1）】\n总装材料正文')
  assert.deepEqual(blocks.slice(1), [img('mat-1'), file('mat-2')])
})

test('R1/R2（agent-message、subagent-settled）同样保留交错顺序；子代理本地 Rloc1 也带 blocks', () => {
  const reportContent = [text('回报开头'), img('r1'), text('回报结尾'), file('r1f')]
  const settledContent = [img('r2'), text('结算说明')]
  const events = [
    userEvent(3, 'm-r1', reportContent, { kind: 'agent-message', senderSessionId: 'child-a' }),
    userEvent(5, 'm-r2', settledContent, { kind: 'subagent-settled', senderSessionId: 'child-b' }),
  ]
  const agent = fakeAgent(events)
  const { reports } = readSessionSources(agent)
  assert.equal(reports.length, 2)
  assert.deepEqual(reports.map(r => r.sourceKind), ['agent-message', 'subagent-settled'])
  assert.deepEqual(reports[0].blocks, reportContent)
  assert.deepEqual(reports[1].blocks, settledContent)
  assert.equal(reports[0].attachments, undefined)
  assert.equal(reports[1].attachments, undefined)

  const resolved = resolveRefs(['R1', 'R2'], env(agent))
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.items[0].blocks, reportContent)
  assert.deepEqual(resolved.items[1].blocks, settledContent)
  const blocks = refsToBlocks(resolved.items)
  assert.equal(blocks.length, 1 + 4 + 1 + 2)
  assert.equal(blocks[0].text, '【引用 R1｜下级回报｜来源：agent-message messageId=m-r1 seq=3】')
  assert.deepEqual(blocks.slice(1, 5), reportContent)
  assert.equal(blocks[5].text, '【引用 R2｜下级回报｜来源：subagent-settled messageId=m-r2 seq=5】')
  assert.deepEqual(blocks.slice(6), settledContent)

  // 子代理本地回报（order.parentId）也走有序 blocks；Rloc1 避免与继承的 R# 撞号。
  const childResolved = resolveRefs(['Rloc1'], env(fakeAgent(events), { order: { parentId: 'parent-session', inheritedRefs: [] } }))
  assert.equal(childResolved.ok, true)
  assert.deepEqual(childResolved.items[0].blocks, reportContent)
  assert.equal(childResolved.items[0].attachments, undefined)
  assert.deepEqual(refsToBlocks(childResolved.items).slice(1), reportContent)
})

test('子代理继承的 U1 快照带 blocks：按原序输出，且不共享/不改写继承快照', () => {
  const inheritedBlocks = [text('上级转交原文'), img('inh'), text('续'), file('inhf')]
  const inheritedRef = {
    id: 'U1', kind: 'user', kindLabel: '用户原话', source: '用户原话 messageId=m-inh seq=1',
    text: '上级转交原文\n续', messageId: 'm-inh', seq: 1,
    blocks: inheritedBlocks,
    images: [img('inh')], files: [file('inhf')],
  }
  const order = { parentId: 'parent-session', inheritedRefs: [inheritedRef] }
  const resolved = resolveRefs(['U1'], env(fakeAgent([]), { order }))
  assert.equal(resolved.ok, true)
  assert.equal(resolved.items[0].kind, 'user')
  assert.deepEqual(resolved.items[0].blocks, inheritedBlocks)
  assert.notEqual(resolved.items[0].blocks, inheritedRef.blocks)
  assert.notEqual(resolved.items[0].blocks[1].attachment, inheritedRef.blocks[1].attachment)

  const blocks = refsToBlocks(resolved.items)
  assert.match(blocks[0].text, /^【引用 U1｜用户原话｜来源：用户原话 messageId=m-inh seq=1】$/)
  assert.deepEqual(blocks.slice(1), inheritedBlocks)
  assert.notEqual(blocks[2], resolved.items[0].blocks[1])
  assert.notEqual(blocks[2].attachment, resolved.items[0].blocks[1].attachment)
  blocks[2].attachment.attachmentId = 'MUTATED-INH'
  assert.equal(inheritedRef.blocks[1].attachment.attachmentId, 'att-inh')
  assert.equal(resolved.items[0].blocks[1].attachment.attachmentId, 'att-inh')
})

test('cloneAttachmentBlock 仍拒绝非附件块并保留 offloaded；refsToBlocks 不修改入参 item', () => {
  assert.equal(cloneAttachmentBlock({ type: 'text', text: 'x' }), null)
  assert.equal(cloneAttachmentBlock({ type: 'image' }), null)
  const block = { type: 'image', attachment: { attachmentId: 'a' }, offloaded: true }
  const copy = cloneAttachmentBlock(block)
  assert.deepEqual(copy, block)
  assert.notEqual(copy, block)
  assert.notEqual(copy.attachment, block.attachment)

  const content = [text('原样'), img('freeze'), text('收尾')]
  const agent = fakeAgent([userEvent(1, 'm-frozen', content)])
  const resolved = resolveRefs(['U1'], env(agent))
  assert.equal(resolved.ok, true)
  const item = resolved.items[0]
  const itemSnapshot = structuredClone(item)
  const blocks = refsToBlocks([item])
  assert.deepEqual(item, itemSnapshot, 'refsToBlocks 不应改写 item')
  assert.notEqual(blocks.slice(1), item.blocks)
})
