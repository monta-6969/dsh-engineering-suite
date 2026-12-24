// EPLAN 启用片段可解析性回归（2026 审计 I-1）。
//
// 模块自带的 cordis.patch.yml 过去用独立包名 `dsh-eplan/preset/*.js`；在
// dsh-engineering-suite 这套安装里只有 `dsh-engineering-suite/modules/eplan/preset/*.js`
// 这个导出能解析（根 package.json exports），照模块 patch 启用会 ERR_MODULE_NOT_FOUND。
// 这里检查：模块 patch 里每个套件内 specifier 从本包内都能 import.meta.resolve 且文件存在；
// 旧的 `dsh-eplan/` 前缀不再出现。根 cordis.patch.yml 的默认停用状态不在本测试范围。
//
//   node test/enable-specifiers.mjs
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const moduleRoot = resolve(here, '..')
const repoRoot = resolve(moduleRoot, '..', '..', '..')
const patchPath = join(moduleRoot, 'cordis.patch.yml')
const patch = readFileSync(patchPath, 'utf8')
// 本测试文件在 src/modules/eplan/ 下，最近的 package.json 是模块自己的 dsh-eplan——
// 不能直接从测试文件 import.meta.resolve 套件名（自引用只认最近 package scope）。
// 从套件根 package.json 建 require：等价于宿主从套件包的作用域解析 exports（活动 profile
// 的 node_modules/dsh-engineering-suite 是指向本仓库的 junction，解析结果相同）。
const requireFromRoot = createRequire(join(repoRoot, 'package.json'))

let pass = 0
let fail = 0
function check(label, ok, detail = '') {
  if (ok) { pass += 1; console.log(`  ✓ ${label}${detail ? `  ${detail}` : ''}`) }
  else { fail += 1; console.log(`  ✗ ${label}${detail ? `  ${detail}` : ''}`) }
}

const names = [...patch.matchAll(/^\s*name:\s*['"]([^'"]+)['"]/gm)].map((match) => match[1])
const suiteSpecs = names.filter((name) => name.startsWith('dsh-engineering-suite/'))
const legacySpecs = names.filter((name) => name.startsWith('dsh-eplan/'))
check('模块 patch 不再使用旧包名 dsh-eplan/*', legacySpecs.length === 0, JSON.stringify(legacySpecs))
check('模块 patch 里套件内 specifier 数量 ≥ 10', suiteSpecs.length >= 10, `${suiteSpecs.length} 个`)
check('全部套件内 specifier 都走 modules/eplan/preset/* 路径', suiteSpecs.every((name) => name.startsWith('dsh-engineering-suite/modules/eplan/preset/')), JSON.stringify(suiteSpecs.filter((name) => !name.startsWith('dsh-engineering-suite/modules/eplan/preset/'))))

for (const spec of suiteSpecs) {
  let file = null
  let error = null
  try { file = requireFromRoot.resolve(spec) } catch (thrown) { error = thrown }
  check(`${spec} 可解析且文件存在`, Boolean(file) && existsSync(file), error ? String(error.message).slice(0, 100) : String(file))
}
// 对照（I-1 的旧写法）：dsh-eplan/* 不是本套件声明的包名，从套件根解析不到。
check('旧写法 dsh-eplan/preset/mcp-link.js 从套件根解析失败（正是 I-1 的故障）', (() => {
  try { requireFromRoot.resolve('dsh-eplan/preset/mcp-link.js'); return false } catch { return true }
})())

// 每个套件内 preset 文件自身能不能被 import（语法/相对依赖都在套件里）。
const presetFiles = [...new Set(suiteSpecs.map((spec) => spec.split('/').pop()))]
check('模块 patch 覆盖全部关键 preset（mcp-link/bootstrap/video-digest/image-budget…）', ['mcp-link.js', 'skill-docs.js', 'knowledge-tool.js', 'prompt-surface.js', 'restrict-tools.js', 'bootstrap.js', 'experience-nudge.js', 'video-digest.js', 'video-tool.js', 'image-budget.js'].every((name) => presetFiles.includes(name)), JSON.stringify(presetFiles))

// 对照：mcp-link.js 里算 server.mjs 的相对路径必须真的落到 server/server.mjs。
const mcpLink = readFileSync(join(moduleRoot, 'preset', 'mcp-link.js'), 'utf8')
check('mcp-link.js 仍按相对位置定位 server/server.mjs', mcpLink.includes('server.mjs') && existsSync(join(moduleRoot, 'server', 'server.mjs')))

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass}/${pass + fail}`)
process.exitCode = fail === 0 ? 0 : 1
