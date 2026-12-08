// 提示词表面、经验手册、按需技能、开工注入 —— 四件事的离线验证。
//
// 这四块都是 2026-11-27 新增的，共同目标是「模型不用自己侦察环境、不用把知识塞进提示词、
// 用户看不到写给模型的内部话」。它们互相独立，但都容易在改动中悄悄退化，所以一并守。
//
//   node test/surface-offline.mjs
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
/** Windows 上动态 import 绝对路径必须先转成 file:// URL。 */
const load = (rel) => import(pathToFileURL(join(root, rel)).href)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  ${detail}` : ''}`)
}

// ── 1) 经验手册：合并成了一份，且每条都能被关键词命中 ──────────────────────
const knowledgeFile = join(root, 'knowledge', 'KNOWLEDGE.md')
check('经验手册存在（已合并成一份）', existsSync(knowledgeFile), '')
const knowledge = existsSync(knowledgeFile) ? readFileSync(knowledgeFile, 'utf8') : ''

const { __testing: kb, TOOL_NAME } = await load('preset/knowledge-tool.js')
const entries = kb.parseEntries(knowledge)
check('手册被切成多条条目', entries.length >= 15, `${entries.length} 条`)
check('每条都有标题和关键词', entries.every((e) => e.title && e.keywords.length > 0), '')
check('没有空正文的条目', entries.every((e) => e.body.trim().length > 0), '')

// 手册里不许再有旧的四段链路架构图、伪造错误码、旧版本号。
const KNOWLEDGE_LEAKS = [
  [/DSH 预设\s*→|桥接器\(EplanBridge/, '四段链路架构图'],
  [/HOST_NOT_READY/, '不存在的错误码 HOST_NOT_READY'],
  [/PAGE_OPEN_UNCONFIRMED/, '不存在的错误码 PAGE_OPEN_UNCONFIRMED'],
  [/0\.11\.1|143\.5 kB/, '旧版本号/体积'],
  [/hostcheck\.exe/, '不存在的文件'],
]
for (const [pattern, why] of KNOWLEDGE_LEAKS) {
  check(`手册不含${why}`, !pattern.test(knowledge), '')
}

// 检索真的能命中：错误码、中文现象、工具名各来一发。
for (const [query, expect] of [
  ['HOST_NOT_INSTALLED', '错误码'],
  ['红线', '红线'],
  ['EPLAN_BLOCKED_BY_DIALOG', '对话框'],
  ['BAD_LAYOUT', '布局'],
]) {
  const result = kb.search(query, 5)
  const hit = result.entries.some((e) => e.title.includes(expect) || e.body.includes(expect))
  check(`检索「${query}」能命中${expect}`, result.returned > 0 && hit, `${result.returned} 条`)
}
check('工具名叫 handbook（不与 MCP 的 manual 重名）', TOOL_NAME === 'handbook', TOOL_NAME)

// ── 2) 按需技能：注册在本作用域，且正文不含实现细节 ────────────────────────
const skills = await load('preset/skill-docs.js')
check('技能声明了 inject: skills', skills.inject.includes('skills'), '')
check('技能声明了 inject: tools', skills.inject.includes('tools'), '')

const manifest = skills.SKILL_MANIFEST
check('注册了多篇技能（按需加载）', manifest.length >= 4, `${manifest.length} 篇`)
for (const skill of manifest) {
  const file = join(root, 'skills', skill.name, 'SKILL.md')
  check(`技能 ${skill.name} 存在`, existsSync(file), '')
  if (!existsSync(file)) continue
  const body = readFileSync(file, 'utf8')
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(body)?.[1] ?? ''
  check(`技能 ${skill.name} 的 frontmatter 名字对得上`, new RegExp(`name:\\s*${skill.name}`).test(front), '')
  check(`技能 ${skill.name} 有 description`, /description:\s*\S/.test(front), '')
}

// 技能正文里不许有的实现细节（这些会随 skill() 原样进上下文、也会被模型复述）。
const SKILL_LEAKS = [
  [/%LOCALAPPDATA%|%TEMP%/, '内部缓存路径'],
  [/DSH 预设|桥接器|宿主 DLL/, '内部架构'],
  [/zod|JSONL|schema 里没声明/, '实现细节'],
]
for (const skill of manifest) {
  const file = join(root, 'skills', skill.name, 'SKILL.md')
  if (!existsSync(file)) continue
  const body = readFileSync(file, 'utf8')
  for (const [pattern, why] of SKILL_LEAKS) {
    check(`技能 ${skill.name} 不含${why}`, !pattern.test(body), '')
  }
}

// 已合并掉的两篇不再作为技能注册（否则内容重复、上下文翻倍）。
check('装机器/排错两篇已并入手册，不再注册为技能',
  !manifest.some((s) => s.name === 'eplan-setup' || s.name === 'eplan-troubleshooting'), '')

// focus 交给模型的技能名必须真的注册过。
// 这条是补上一个真 bug（2026-11-30）：TOOL_MODES.check.skills 里还留着
// 'eplan-troubleshooting'，而那一篇早已并进 KNOWLEDGE.md、目录也删了。
// focus 把这个名字原样回给模型，模型拿着它去 skill() 只会拿到「没有这个技能」，
// 而此前没有任何用例覆盖 TOOL_MODES 的 skills 字段，所以漂移了一整批都没人发现。
// server.mjs 是 CRLF（git 的 autocrlf 会再改回来），按 \n 切的正则会整段读不到。
const serverSource = readFileSync(join(root, 'server', 'server.mjs'), 'utf8').replace(/\r\n/g, '\n')
const modesBlock = /const TOOL_MODES = \{\n([\s\S]*?)\n\}\n/.exec(serverSource)?.[1] ?? ''
check('能从 server.mjs 里读到 TOOL_MODES', modesBlock.includes('page:') && modesBlock.includes('check:'), '')

const declaredSkills = [...modesBlock.matchAll(/skills:\s*\[([^\]]*)\]/g)]
  .flatMap((match) => [...match[1].matchAll(/'([^']+)'/g)].map((name) => name[1]))
const registeredNames = new Set(manifest.map((s) => s.name))
const dangling = [...new Set(declaredSkills)].filter((name) => !registeredNames.has(name))
check(`focus 给出的技能名都注册过（共 ${new Set(declaredSkills).size} 个）`, dangling.length === 0,
  dangling.length > 0 ? `悬空：${dangling.join(', ')}` : '')

// ── 3) 开工注入：环境事实一次给全，且不出现「自己去查」的指令 ──────────────
const boot = await load('preset/bootstrap.js')
const facts = boot.__testing.localFacts()

check('localFacts 给出坐标系与栅格', facts.unit === 'mm' && facts.grid === 4, `${facts.unit} / ${facts.grid}mm`)
check('localFacts 给出符号图鉴清单', Array.isArray(facts.symbolGallery) && facts.symbolGallery.length > 0,
  (facts.symbolGallery ?? []).join(','))
check('localFacts 列出可加载的技能', Array.isArray(facts.skillDocs) && facts.skillDocs.length > 0,
  (facts.skillDocs ?? []).join(','))
check('localFacts 标明手册是否存在', facts.knowledgeManual === true, '')

const ready = boot.__testing.renderBootstrap(facts, {
  ready: true, project: 'P', pageCount: 2, visiblePage: '=A/1', pages: ['=A/1', '=A/2'], readOnly: false, locks: [],
}, null)
check('注入里点明第一步是呈现绘图板', ready.includes('现在必须做的第一件事') && ready.includes('present('), '')
check('注入里带当前页', ready.includes('=A/1'), '')
check('注入里带页清单', ready.includes('=A/2'), '')
check('注入里写明不再是用户说的话', ready.includes('不是用户说的话'), '')
check('注入里不许模型再查环境', ready.includes('不要再调 focus'), '')
check('注入里给出技能入口', ready.includes('skill(name)'), '')
check('注入里给出手册入口', ready.includes('handbook(action="search"'), '')

const notReady = boot.__testing.renderBootstrap(facts, {
  ready: false, message: 'EPLAN 里还没有装宿主', code: 'HOST_NOT_INSTALLED',
  nextSteps: ['workspace{action:"launch"}'], doNotRetry: '别再调 status',
}, null)
check('未就绪时给出原因', notReady.includes('EPLAN 里还没有装宿主'), '')
check('未就绪时给出下一步', notReady.includes('launch'), '')
check('未就绪时仍给出技能与手册', notReady.includes('skill(name)') && notReady.includes('handbook('), '')

check('识别录屏任务', boot.__testing.taskHintOf([{ content: [{ type: 'text', text: '<video-digest>…' }] }])?.includes('录屏'), '')
// bootstrap 跑在 video-digest 内层，看到的是用户原话：认 @ 出来的路径，不认摘要标签。
check('识别 @ 出来的录屏路径（注入前）', boot.__testing.taskHintOf([{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '新建页 @C:\\a\\x.mp4 @C:\\a\\y.mp4' }] }])?.includes('2 段录屏'), '')
check('识别参考图任务', boot.__testing.taskHintOf([{ content: [{ type: 'text', text: '看 C:\\a\\b.png' }] }])?.includes('参考图'), '')
check('普通对话不硬塞任务提示', boot.__testing.taskHintOf([{ content: [{ type: 'text', text: '你好' }] }]) === null, '')

// ── 4) 提示词遮蔽名单：只能遮真实存在的 section ──────────────────────────
const surface = readFileSync(join(root, 'preset', 'prompt-surface.js'), 'utf8')
check('提示词层声明 inject: systemPrompt', surface.includes("inject = ['systemPrompt']"), '')
// 这几个是本模式实际挂载的能力，绝不能出现在遮蔽名单里。
for (const keep of ['tool:read', 'tool:subagent', 'tool:goal', 'tool:ask_user_question']) {
  check(`不遮蔽 ${keep}`, !new RegExp(`\\[\\s*'${keep}'`).test(surface), '')
}
// 这几个必须遮掉：本模式没有对应能力，说明写进提示词只会把模型引向不存在的工具。
for (const shadow of ["'tool:pwsh'", "'tool:bash'", "'tool:workflow'", "'tool:jobs'", "'harness:identity'"]) {
  check(`遮蔽 ${shadow}`, surface.includes(shadow), '')
}
check('调用 suppressRuntimeContext 压掉运行时路径', surface.includes('suppressRuntimeContext'), '')

const failed = checks.filter((item) => !item.ok)
console.log(`\n${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`}：${checks.length - failed.length}/${checks.length}`)
process.exitCode = failed.length === 0 ? 0 : 1
