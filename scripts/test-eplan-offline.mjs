// 运行全部「不需要 EPLAN 本体」的 EPLAN 离线测试（33 个文件）。
//
// 与 `npm test` 中的 test:eplan 不同，这里包含较慢的回归（stub-bridge / 视频摘要 /
// 文档一致性等，约 40 s）。所有测试都放在一个临时沙箱里跑：
//   LOCALAPPDATA / APPDATA / TEMP / TMP / USERPROFILE 指向本次 mkdtemp 目录，
// 因此台账、锁、视频缓存、stub 日志等不会碰真实的 %LOCALAPPDATA%\eplan-mcp 或用户
// profile；跑完删除沙箱。不会启动 EPLAN、SOLIDWORKS、FreeCAD 或任何 GUI 程序。
//
// 用法：node scripts/test-eplan-offline.mjs [过滤子串 ...]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(repo, 'src', 'modules', 'eplan', 'test')

// 与审计 probes/suite-eplan/final-run.tsv 的 33 个文件一致。新增离线测试时请加在这里。
const TESTS = [
  'regression-offline.mjs',
  'project-key.test.mjs',
  'geometry-snapshot.mjs',
  'enable-specifiers.mjs',
  'compact-offline.mjs',
  'appearance-offline.mjs',
  'launch-offline.mjs',
  'fuzzy-offline.mjs',
  'page-edit-args.mjs',
  'symbol-args.mjs',
  'image-budget.mjs',
  'idempotent-offline.mjs',
  'offline-guidance.mjs',
  'notes-offline.mjs',
  'preferences-offline.mjs',
  'restrict-tools.test.mjs',
  'nudge-offline.mjs',
  'injected-message-id.mjs',
  'present-offline.mjs',
  'video-mention.mjs',
  'video-fairness.mjs',
  'video-offline.mjs',
  'video-cache.mjs',
  'video-decode.mjs',
  'tool-face.mjs',
  'surface-offline.mjs',
  'prompt-budget.mjs',
  'measure-offline.mjs',
  'check-docs.mjs',
  'select-match.mjs',
  'tag-match.mjs',
  'bootstrap-facts.mjs',
  'arg-shape.mjs',
]

const filters = process.argv.slice(2)
const selected = filters.length === 0 ? TESTS : TESTS.filter((name) => filters.some((part) => name.includes(part)))
if (selected.length === 0) {
  console.error('没有匹配的 EPLAN 离线测试。')
  process.exit(2)
}

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-eplan-offline-'))
const dirs = {
  LOCALAPPDATA: join(sandbox, 'LOCALAPPDATA'),
  APPDATA: join(sandbox, 'APPDATA'),
  TEMP: join(sandbox, 'TEMP'),
  TMP: join(sandbox, 'TEMP'),
  USERPROFILE: join(sandbox, 'USERPROFILE'),
}
for (const dir of new Set(Object.values(dirs))) mkdirSync(dir, { recursive: true })
const env = { ...process.env, ...dirs }
const missing = selected.filter((name) => !existsSync(join(testDir, name)))
if (missing.length > 0) {
  console.error(`缺少测试文件：${missing.join(', ')}`)
  process.exit(2)
}

const started = Date.now()
const failed = []
const results = []
try {
  for (const name of selected) {
    const at = Date.now()
    const result = spawnSync(process.execPath, [join(testDir, name)], {
      cwd: repo,
      env,
      encoding: 'utf8',
      timeout: 120_000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    const ms = Date.now() - at
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    const timedOut = result.error?.code === 'ETIMEDOUT'
    const ok = result.status === 0 && !timedOut
    results.push({ name, ok, ms })
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  [${ms} ms]${timedOut ? '  TIMEOUT' : ''}`)
    if (!ok) {
      failed.push({ name, status: result.status, signal: result.signal, error: result.error?.message })
      const lines = output.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean)
      for (const line of lines.slice(-12)) console.log(`      ${line}`)
    }
    if (process.env.EPLAN_TEST_VERBOSE === '1' && ok) console.log(output.trimEnd())
  }
} finally {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* best effort */ }
}

console.log(`\nEPLAN 离线测试：${results.length - failed.length}/${results.length} 通过，${(Date.now() - started) / 1000}s`)
if (failed.length > 0) {
  console.error('失败：' + failed.map((item) => item.name).join(', '))
  process.exit(1)
}
console.log(`沙箱已删除（真实用户数据未被读写）：${sandbox}`)
