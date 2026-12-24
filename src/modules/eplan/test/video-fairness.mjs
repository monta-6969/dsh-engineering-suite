// 跨消息图片额度平分回归（2026 审计 C-15）。
//
// 三条录屏各自是**独立的 user 消息**（真实用户一段一段发的情况）时，本轮 6 张图应
// 全局平分 → 2/2/2。旧实现每条消息各自 fairShares(budget, fresh.length)，实测 [4,2,0]。
//
// 现造一段 80 秒、四阶段（黑/白/红/蓝各 20 s）的小视频，复制成三份分别发。
//
//   node test/video-fairness.mjs
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findBinary } from '../server/video.mjs'
import * as plugin from '../preset/video-digest.js'

let pass = 0
let fail = 0
function check(label, ok, extra = '') {
  if (ok) { pass += 1; console.log(`  ✓ ${label}`) } else { fail += 1; console.log(`  ✗ ${label}${extra ? `  ${extra}` : ''}`) }
}

const dir = mkdtempSync(join(tmpdir(), 'eplan-video-fairness-'))
const base = join(dir, 'base.mp4')
const clips = ['black', 'white', 'red', 'blue'].flatMap((color) => ['-f', 'lavfi', '-i', `color=c=${color}:s=320x180:r=5:d=20`])
const made = spawnSync(findBinary('ffmpeg'), [
  '-hide_banner', '-loglevel', 'error', '-y', ...clips,
  '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', base,
], { encoding: 'utf8', timeout: 120000 })
if (made.status !== 0 || !existsSync(base)) {
  console.error('造不出 80 秒四阶段测试视频，跳过：', String(made.stderr ?? '').slice(0, 300))
  process.exit(2)
}
const paths = []
for (const name of ['seg1.mp4', 'seg2.mp4', 'seg3.mp4']) {
  const target = join(dir, name)
  copyFileSync(base, target)
  paths.push(target)
}

let handler = null
let imageCounter = 0
const ctx = {
  on(event, fn) { if (event === 'agent/pre-step') handler = fn },
  get(name) {
    if (name === 'attachments') {
      return {
        fileHostPath: (attachment) => attachment.path,
        saveImages: async (items) => items.map((item) => ({
          attachmentId: `fair-att-${++imageCounter}`,
          mediaType: item.mediaType,
          name: item.name,
          bytes: item.data.length,
        })),
      }
    }
    return undefined
  },
}
plugin.apply(ctx)

// 三条独立 user 消息，每条一个视频附件块。
const messages = paths.map((path, index) => ({
  id: `fair-u${index}`,
  role: 'user',
  source: { kind: 'user' },
  content: [
    { type: 'text', text: `第 ${index + 1} 段照这个画` },
    { type: 'file', attachment: { name: path.split('\\').pop(), bytes: 1, path } },
  ],
}))
const result = await handler({ signal: undefined }, async () => ({ kind: 'enter', messages }))
const digests = result.messages.filter((message) => message.source?.kind === 'video-digest')
const counts = digests.map((message) => message.content.filter((block) => block.type === 'image').length)
const total = counts.reduce((sum, n) => sum + n, 0)
check('三条独立消息各生成一条摘要', digests.length === 3, `${digests.length} 条`)
check('图片按全局额度平分 → [2,2,2]（旧实现 [4,2,0]）', JSON.stringify(counts) === JSON.stringify([2, 2, 2]), JSON.stringify(counts))
check('合计不超过 TURN_BUDGET=6', total <= 6, `total=${total}`)
check('每条摘要都至少有一张阶段图', counts.every((n) => n >= 1), JSON.stringify(counts))
check('三条用户原话都还在且没被改', ['第 1 段照这个画', '第 2 段照这个画', '第 3 段照这个画'].every((text) => result.messages.some((message) => message.role === 'user' && message.source?.kind === 'user' && message.content?.some((block) => block.type === 'text' && block.text === text))))
check('三条摘要各自只记自己那条路径', digests.every((message, index) => message.source.paths?.length === 1 && message.source.paths[0].toLowerCase() === paths[index].toLowerCase()), JSON.stringify(digests.map((message) => message.source?.paths?.length)))

// 已注入过的摘要再跑一次：不重复注入（covered 依然生效）。
const again = await handler({ signal: undefined }, async () => ({ kind: 'enter', messages: result.messages }))
check('二次 pre-step 不重复注入视频摘要', again.messages.filter((message) => message.source?.kind === 'video-digest').length === 3, `${again.messages.filter((message) => message.source?.kind === 'video-digest').length} 条`)

console.log(`\n${fail === 0 ? '全部通过' : `${fail} 项失败`}：${pass}/${pass + fail}`)
process.exitCode = fail === 0 ? 0 : 1
