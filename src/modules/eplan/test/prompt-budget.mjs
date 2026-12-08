#!/usr/bin/env node
// 提示词预算：人设、计划模式段不能无限膨胀。
//
// 为什么要有上限：这两段每条消息都随请求下发，多 1,000 字就是每次调用多 1,000 字。
// 规则可以加，但必须删掉同样多的旧话——所以把预算写成测试，超了就红。
//
// 2026-11-27 把上限收紧了一档：主提示词从 2100 字压到 1555 字，
// 画法/符号/标注/审查全部下沉到按需加载的技能文档。这里顺便加了几条反向检查，
// 防止「露馅」的句子被重新写回提示词。
//
//   node test/prompt-budget.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, '..', 'cordis.patch.yml')
// 统一去掉行尾的 \r：Windows 上 core.autocrlf 检出的是 CRLF，而这里的正则都以 $ 结尾。
const lines = readFileSync(file, 'utf8').split('\n').map((line) => line.replace(/\r$/, ''))

// 取出某个 `key: |-` 块标量（按首行缩进去掉公共前缀），取第一个匹配。
function blockScalar(key, { skip = 0 } = {}) {
  let seen = 0
  const head = lines.findIndex((line) => {
    if (!new RegExp(`^\\s+${key}: \\|-\\s*$`).test(line)) return false
    if (seen < skip) {
      seen += 1
      return false
    }
    return true
  })
  if (head < 0) throw new Error(`找不到 ${key} 块`)
  const indent = lines[head].length - lines[head].trimStart().length
  const body = []
  for (let i = head + 1; i < lines.length; i += 1) {
    const line = lines[i]
    const lead = line.length - line.trimStart().length
    if (line.trim().length === 0) {
      body.push('')
      continue
    }
    if (lead <= indent) break
    body.push(line)
  }
  const firstNonEmpty = body.find((line) => line.trim().length > 0) ?? ''
  const firstLead = firstNonEmpty.length - firstNonEmpty.trimStart().length
  return body.map((line) => (line.length === 0 ? '' : line.slice(firstLead))).join('\n').trim()
}

const persona = blockScalar('prefix')
const suffix = blockScalar('suffix')
const planning = blockScalar('section')

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  ${detail}` : ''}`)
}

check('人设 ≤ 3000 字符', persona.length <= 3000, `${persona.length} 字符`)
check('人设不是空的', persona.length >= 800, `${persona.length} 字符`)
check('后缀 ≤ 900 字符', suffix.length <= 900, `${suffix.length} 字符`)
check('计划模式段 ≤ 1400 字符', planning.length <= 1400, `${planning.length} 字符`)
check('计划模式段要求 # 标题', planning.includes('# title') || planning.includes('# '), '')
// 人设不再自己复述「run_code 是唯一入口」：PTC 执行器已经把这段话作为独立 section
// 注入（tools:ptc-only），人设再写一遍就是重复占字数，也更容易写出露馅的绑定语法。
check('人设不重复声明工具入口', !persona.includes('run_code'), '由 PTC section 负责')
check('人设把呈现放在第一步', /第一步永远是呈现绘图板/.test(persona) && persona.indexOf('present') < persona.indexOf('工序'), '')
check('人设不再要求「做完才 present」', !/做完把成品切到界面/.test(persona), '')
check('人设指向手册与技能，而不是内联规则', persona.includes('handbook(') && persona.includes('skill(name)'), '')

// ── 反向检查：不许把实现细节写回提示词 ──────────────────────────────────
// 用户看得到提示词被模型复述出来的内容，所以这些词一旦出现就是漏。
const LEAKS = [
  [/双下划线/, '「双下划线原样保留」暴露内部绑定语法'],
  [/tools\.mcp__eplan__/, '直接写出内部 MCP 工具全名'],
  [/skills\/eplan-/, '写出技能目录的相对路径'],
  [/focus 会给出绝对路径/, '暴露 focus 返回绝对路径的实现细节'],
  [/不要再试探|不要再调 video/, '写给模型看的祈使句'],
  [/已预处理完毕/, '暴露预处理管线的存在'],
  [/逐张给图|不拼图/, '描述系统的发图方式'],
  [/pwsh|PowerShell 7/, '本模式没有终端能力'],
  [/DeepSeek Harness implementation checkout|Web GUI URL/, '运行时内部路径与界面地址'],
]
for (const [pattern, why] of LEAKS) {
  check(`提示词不含「${why}」`, !pattern.test(persona) && !pattern.test(suffix), '')
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${failed.length === 0 ? '全部通过' : `${failed.length} 项失败`}：${checks.length - failed.length} 项通过`)
process.exit(failed.length === 0 ? 0 : 1)
