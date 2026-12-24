// 运行全部「不需要真实 SOLIDWORKS」的 SW 离线测试（77 个）。
//
// 与 `npm test` 里的 test:sw（快测）不同，这个套件包含较慢的离线测试（calculate 约 60s、
// attach-hardening 约 30s、bridge-errors 约 20s 等，整套约 3–4 分钟）。环境规则：
//   - 清掉 SW_MCP_ALLOW_ACTIVE_OBJECT / SW_MCP_TOOLS / SW_MCP_DATA 等外部注入；
//   - 显式 SW_MCP_BROKER_ENSURE=0 + SW_MCP_ALLOW_ACTIVE_OBJECT=''，禁止测试自动拉起/连接
//     真实 SOLIDWORKS；SW_MCP_REAP_GRACE_MS 调大，避免清理进程误伤；
//   - 开始前若发现 SLDWORKS.exe 已在运行，直接拒绝运行（绝不 attach / 干扰用户实例）；
//   - 每个测试独立超时；默认 150s，慢测 90–180s。
//
// 45 个 LIVE_ONLY 测试（真实 COM/交付/UI 等）不在本文件清单里；它们必须由用户在真实
// SOLIDWORKS + 临时文档下手动执行（清单见 suite-sw-final-qa.md）。
//
// 用法：node scripts/test-sw-offline.mjs [过滤子串 ...]
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(repo, 'src', 'modules', 'sw', 'test')

const OFFLINE = [
  'actions.mjs', 'affinity.mjs', 'analysis-mesh.mjs', 'analysis.mjs',
  'assemble-designid.mjs', 'assemble-receipt.mjs', 'attach-hardening.mjs',
  'bridge-compile.mjs', 'bridge-errors.mjs', 'bridge2.mjs',
  'broker-launch-target.mjs', 'broker-launch.mjs', 'broker-probe-bridge.mjs',
  'broker-run.mjs', 'broker-workers-fail.mjs', 'broker.mjs',
  'calculate.mjs', 'catalog.mjs', 'compact-surface.mjs', 'contracts.mjs', 'cwd.mjs',
  'definition-arg.mjs', 'deliver-route.mjs', 'delivery-check.mjs',
  'design-contract.mjs', 'design-store.mjs', 'dispatch.mjs', 'doc-sweep.mjs',
  'dof.mjs', 'drawing-schema.mjs', 'envelope-shape.mjs', 'equation-reject.mjs',
  'evidence-schema.mjs', 'experience-digest-remount.mjs', 'export-degenerate.mjs',
  'feature-tree.mjs', 'gate-bypass.mjs', 'gate-revision.mjs', 'gear-params.mjs',
  'images.mjs', 'instance-reap.mjs', 'invoke-units.mjs', 'isolation-pid.mjs',
  'isolation.mjs', 'jobs.mjs', 'lane-routing.mjs', 'lane-processes.mjs', 'lesson.mjs', 'mcp-ops.mjs',
  'model-invoke-batch.mjs', 'native-preflight.mjs', 'params.mjs', 'patch.mjs',
  'plugin-digest.mjs', 'plugin-fixes.mjs', 'plugins.mjs', 'polite-mode.mjs',
  'presets.mjs', 'prompt-surface.mjs', 'prompt.mjs', 'read-only-guard.mjs',
  'relations-edit.mjs', 'review-gate.mjs', 'review-live-concurrency.mjs',
  'review-read.mjs', 'review-state.mjs', 'sketch-plan.mjs', 'smoke.mjs',
  'snapshot.mjs', 'stage-runtime.mjs', 'syntax.mjs', 'tasks.mjs',
  'tool-face-smoke.mjs', 'toolface-live-tracking.mjs', 'transform-rename.mjs',
  'verify-designid.mjs', 'verify-hints.mjs', 'workspace.mjs',
]

// `--fast` 供 `npm run test:sw` / `npm test` 使用：只跑与门禁/状态/2.0 回归直接相关、
// 合计约 30 秒的快测；不带参数（`test:sw:offline`）跑全部 77 个。
const FAST = [
  'syntax.mjs', 'transform-rename.mjs', 'plugin-fixes.mjs', 'review-gate.mjs', 'plugins.mjs',
  'review-state.mjs', 'review-read.mjs', 'gate-revision.mjs', 'gate-bypass.mjs', 'read-only-guard.mjs',
  'model-invoke-batch.mjs', 'toolface-live-tracking.mjs', 'review-live-concurrency.mjs',
  'experience-digest-remount.mjs', 'cwd.mjs', 'instance-reap.mjs', 'smoke.mjs', 'design-contract.mjs',
  'broker-workers-fail.mjs', 'broker-launch-target.mjs', 'broker-probe-bridge.mjs', 'doc-sweep.mjs',
  'catalog.mjs', 'delivery-check.mjs', 'native-preflight.mjs', 'isolation-pid.mjs', 'mcp-ops.mjs',
  'presets.mjs', 'relations-edit.mjs', 'sketch-plan.mjs', 'verify-hints.mjs', 'workspace.mjs',
]

const extraTimeouts = {
  'bridge-compile.mjs': 120_000,
  'doc-sweep.mjs': 180_000,
  'tool-face-smoke.mjs': 90_000,
  'images.mjs': 90_000,
  'catalog.mjs': 90_000,
  'analysis.mjs': 90_000,
  'analysis-mesh.mjs': 120_000,
  'calculate.mjs': 90_000,
  'params.mjs': 90_000,
  'bridge2.mjs': 90_000,
  'broker-launch.mjs': 90_000,
  'instance-reap.mjs': 90_000,
}
const DEFAULT_TIMEOUT = Number(process.env.SW_TEST_TIMEOUT_MS ?? 150_000)

function solidworksCount() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq SLDWORKS.exe', '/NH'], { encoding: 'utf8' })
    return (out.match(/SLDWORKS\.exe/gi) ?? []).length
  } catch {
    return 0
  }
}

const argv = process.argv.slice(2)
const fast = argv.includes('--fast')
const filters = argv.filter((part) => part !== '--fast')
const pool = fast ? FAST : OFFLINE
const selected = filters.length === 0 ? pool : pool.filter((name) => filters.some((part) => name.includes(part)))
if (selected.length === 0) {
  console.error('没有匹配的 SW 离线测试。')
  process.exit(2)
}
const missing = selected.filter((name) => !existsSync(join(testDir, name)))
if (missing.length > 0) {
  console.error(`缺少测试文件：${missing.join(', ')}`)
  process.exit(2)
}
if (solidworksCount() !== 0) {
  console.error('检测到 SLDWORKS.exe 正在运行：拒绝跑离线批测（本套件绝不应 attach 或干扰真实实例）。')
  process.exit(3)
}

const env = { ...process.env }
for (const key of ['SW_MCP_ALLOW_ACTIVE_OBJECT', 'SW_MCP_INSTANCE', 'SW_MCP_BROKER', 'SW_MCP_TOOLS', 'SW_MCP_DATA', 'SW_MCP_CONFIG', 'SW_MCP_WORKER_CMD']) delete env[key]
env.SW_MCP_BROKER_ENSURE = '0'
env.SW_MCP_ALLOW_ACTIVE_OBJECT = ''
env.SW_MCP_REAP_GRACE_MS = '3600000'

const runOne = (name) => new Promise((resolvePromise) => {
  const at = Date.now()
  const child = spawn(process.execPath, [join(testDir, name)], {
    cwd: repo,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let output = ''
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { /* ignore */ }
    try { child.kill('SIGKILL') } catch { /* ignore */ }
  }, extraTimeouts[name] ?? DEFAULT_TIMEOUT)
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stderr.on('data', (chunk) => { output += chunk })
  child.on('error', (error) => { output += `\nSPAWN_ERROR ${error.message}\n` })
  child.on('close', (code) => {
    clearTimeout(timer)
    const ms = Date.now() - at
    const ok = code === 0 && !timedOut
    const lines = output.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean)
    if (!ok) {
      const fails = lines.filter((line) => /^FAIL\b|AssertionError|Error:|timed out|ETIMEDOUT/.test(line)).slice(0, 8)
      console.log(`FAIL  ${name}  [${ms} ms]${timedOut ? '  TIMEOUT' : ''}`)
      for (const line of fails.length > 0 ? fails : lines.slice(-10)) console.log(`      ${line}`)
    } else {
      console.log(`PASS  ${name}  [${ms} ms]`)
    }
    if (process.env.SW_TEST_VERBOSE === '1') console.log(output.trimEnd())
    resolvePromise({ name, ok, ms })
  })
})

const started = Date.now()
const results = []
for (const name of selected) {
  if (solidworksCount() !== 0) {
    console.error(`检测到 SLDWORKS.exe 在测试 ${name} 前出现：中止离线批测。`)
    process.exitCode = 4
    break
  }
  const result = await runOne(name)
  results.push(result)
  if (solidworksCount() !== 0) {
    console.error(`检测到 SLDWORKS.exe 在测试 ${name} 后出现：中止离线批测。`)
    process.exitCode = 4
    break
  }
}
const failed = results.filter((result) => !result.ok)
console.log(`\nSW ${fast ? '快测（--fast）' : '离线测试'}：${results.length - failed.length}/${results.length} 通过，${((Date.now() - started) / 1000).toFixed(1)}s`)
if (failed.length > 0) {
  console.error('失败：' + failed.map((item) => item.name).join(', '))
  process.exit(1)
}
if (results.length !== selected.length) process.exit(4)
