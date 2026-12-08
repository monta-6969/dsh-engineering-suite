#!/usr/bin/env node
/**
 * 保住草稿板：把磁盘上的 .draftboard 用当前的 normalize 重算一遍。
 *
 * 为什么需要这个：板子是**旧代码**写出来的，字段只保留了当时那几个。
 * 后来给 normalize 补的行为（比如 bearing 的 dims[1] 现在会写进 hole）
 * 对已经落盘的板子不生效——读回来时那些字段直接是 undefined，
 * 于是检查器对着一块摆得好好的板子报「轴承没有内孔」。
 *
 * 工具层每次调 draft 都会走一遍 normalize，所以正常情况下这一点会被自动修好；
 * 但如果用户直接改文件、或者板子停在那儿没再编辑，就会一直带着旧字段。
 *
 * 用法：
 *   node tools/renormalize.mjs <file.draftboard>          # 就地重算（先备份）
 *   node tools/renormalize.mjs <file.draftboard> --dry    # 只报告差异
 */
import { promises as fs, copyFileSync } from 'node:fs'
import path from 'node:path'
import { normalize, inspectBoard } from '../src/core.js'

const file = process.argv[2]
const dry = process.argv.includes('--dry')
if (!file) {
  console.error('用法：node tools/renormalize.mjs <file.draftboard> [--dry]')
  process.exit(2)
}

const before = JSON.parse(await fs.readFile(file, 'utf8'))
const result = normalize({
  title: before.title,
  note: before.note,
  view: before.view,
  params: before.params,
  parts: before.parts,
  links: before.links,
})
if (!result.ok) {
  console.error('❌ normalize 失败：', result.error.field, result.error.message)
  process.exit(1)
}

const board = result.board
const report = (label, b) => {
  const r = inspectBoard(b)
  const seen = Object.entries(r.counts).filter(([, v]) => v > 0)
  console.log(`${label}：errors ${r.counts.errors} · ${seen.map(([k, v]) => `${k} ${v}`).join(' · ')}`)
}
report('改前', before)

// 统计「哪些字段是这一版新补出来的」——别只看错误数变了没。
// 件数一样不代表内容一样：hole / ports / 角色这些派生字段补上了，
// 检查器才看得见它们。
const oldById = new Map(before.parts.map((p) => [p.id, p]))
const added = new Map()
for (const part of board.parts) {
  const old = oldById.get(part.id)
  if (!old) { added.set('(新零件)', (added.get('(新零件)') || 0) + 1); continue }
  for (const key of Object.keys(part)) {
    if (old[key] === undefined && part[key] !== undefined && part[key] !== null) {
      added.set(key, (added.get(key) || 0) + 1)
    }
  }
}
if (added.size) {
  console.log('补出的字段：' + [...added.entries()].map(([k, v]) => `${k}×${v}`).join(' '))
}

report('改后', board)

if (dry) {
  console.log('（--dry：没有写回）')
  process.exit(0)
}

const backup = file.replace(/\.draftboard$/, `-备份-${new Date().toISOString().slice(0, 10)}.draftboard`)
copyFileSync(file, backup)
console.log('备份 →', path.basename(backup))

board.rev = (Number.isInteger(before.rev) ? before.rev : 0) + 1
board.updatedAt = new Date().toISOString()
for (const key of ['sessionId', 'workspaceFile', 'contributors', 'author', 'view', 'pngHash']) {
  if (before[key] !== undefined) board[key] = before[key]
}
await fs.writeFile(file, JSON.stringify(board, null, 1))
console.log(`已写回 → rev ${board.rev}`)
