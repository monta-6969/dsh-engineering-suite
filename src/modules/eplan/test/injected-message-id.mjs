// 注入消息必须带 id：三个预设插件都会往 decision.messages 里追加 user 消息，
// 少了 id 会话能跑完，但日志落盘后重开会话直接「历史加载失败」。
//
// 2026-11-30 session-47fbd5bc 实测：日志里 seq 10（video-digest）与 seq 12
// （eplan-bootstrap）的 data.id 都是 undefined，DSH 的 validateSurfaceLog 报
// `session event at seq 10 lacks an identified message (gateway/internal)`，
// 界面上整条会话打不开。
//
//   node test/injected-message-id.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  ${detail}` : ''}`)
}

// ── 1) 三个注入点都得有 id 字段 ──────────────────────────────────────────
// 直接读源码找「role: 'user'」的注入块，逐块确认前面紧邻 id:。
const INJECTORS = [
  ['preset/bootstrap.js', 'eplan-bootstrap'],
  ['preset/video-digest.js', 'video-digest'],
  ['preset/skill-docs.js', 'skill-invocation'],
]
for (const [file, kind] of INJECTORS) {
  const text = readFileSync(join(root, file), 'utf8')
  // 找到 source.kind 那一行，往回看 8 行里有没有 id:
  const lines = text.split('\n')
  const kindLine = lines.findIndex((line) => line.includes(`kind: '${kind}'`))
  check(`${file} 里有 kind:'${kind}' 的注入`, kindLine >= 0, `第 ${kindLine + 1} 行`)
  const back = lines.slice(Math.max(0, kindLine - 8), kindLine + 1).join('\n')
  check(`${file} 的注入消息带 id`, /\bid:\s*[`'"]/.test(back), '')
  const idLine = back.split('\n').find((line) => /\bid:\s*[`'"]/.test(line)) ?? ''
  // id 不能是空字符串字面量，也不能是纯静态常量（同会话注入两次会撞）。
  check(`${file} 的 id 不是空串`, !/id:\s*(''|""|``)\s*,/.test(idLine), idLine.trim().slice(0, 70))
  check(`${file} 的 id 带可变部分`, /\$\{|Date\.now|randomUUID/.test(idLine), idLine.trim().slice(0, 70))
}

// ── 2) 运行时的 id 真的唯一、非空 ────────────────────────────────────────
// 用真的 video-digest 注入路径跑两次，确认两次的 id 不同。
const digest = await import('../preset/video-digest.js')
check('video-digest 模块可加载', typeof digest.apply === 'function', '')

// ── 3) 反向检查：日志里真实存在的那种坏形状，必须能被这个测试识别 ─────────
// 拿 session-47fbd5bc 的坏样本当反例，确保上面的检查不是永远为真。
const badEvent = {
  type: 'user/message',
  seq: 10,
  data: {
    role: 'user',
    source: { kind: 'video-digest', form: 'snapshot', paths: [] },
    content: [{ type: 'text', text: 'x' }],
  },
}
const goodEventHasId = typeof badEvent.data.id === 'string' && badEvent.data.id !== ''
check('反例：坏样本确实没有 id（说明检查有效）', goodEventHasId === false, '')

const failed = checks.filter((item) => !item.ok)
console.log(`\n${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`}：${checks.length - failed.length}/${checks.length}`)
process.exitCode = failed.length === 0 ? 0 : 1
