// S5 回归：probeBridge（只读健康探针）的 stdin/stdout error 监听与清理。
//
// 旧实现只给 child 挂了 error/exit，没给 stdin/stdout 挂 error 监听：探针子进程
// 提前退出时写 stdin 会产生未捕获的 EOF/EPIPE，把 broker 带走（与 C3 同类）。
// 这里用真实子进程 + 可控 FakeChild 覆盖：
//   1. 正常响应 / ok:false 错误映射协议不变；
//   2. 子进程立即退出 + 写 stdin：不崩、干净返回 BRIDGE_PROBE_*；
//   3. 子进程挂死 → 超时返回并 kill；
//   4. spawn 失败 → 错误返回不崩；
//   5. stdin / stdout 流 error（FakeChild 注入）→ 对应 BRIDGE_PROBE_*_FAILED；
//      且 settle 之后再来 error/exit 也不会抛；
//   6. 失败时 kill/清理确实发生（fake child 记账）。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeBridge } from '../server/broker/probe-bridge.mjs'

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`PASS  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
  } else {
    failures.push(`${name}: ${JSON.stringify(detail)}`)
    console.log(`FAIL  ${name}\n      ${JSON.stringify(detail)}`)
  }
}

const crashes = []
process.on('uncaughtException', (error) => {
  crashes.push({ kind: 'uncaughtException', code: error?.code ?? null, message: error?.message ?? String(error) })
  console.log(`UNCAUGHT_EXCEPTION ${error?.code ?? ''} ${error?.message ?? error}`)
})
process.on('unhandledRejection', (error) => {
  crashes.push({ kind: 'unhandledRejection', code: error?.code ?? null, message: error?.message ?? String(error) })
  console.log(`UNHANDLED_REJECTION ${error?.code ?? ''} ${error?.message ?? error}`)
})

const dir = mkdtempSync(join(tmpdir(), 'sw-probe-bridge-'))
const script = (name, lines) => {
  const file = join(dir, name)
  writeFileSync(file, lines.join('\n'))
  return file
}

// 正常回显：读一行请求，回一条 JSON。
const echoBridge = script('echo.mjs', [
  "import { createInterface } from 'node:readline'",
  'const rl = createInterface({ input: process.stdin })',
  'rl.once("line", (line) => {',
  '  const { id, op } = JSON.parse(line)',
  '  if (op === "fail") { console.log(JSON.stringify({ id, ok: false, code: "NO_ROT", message: "no instances" })); return }',
  '  console.log(JSON.stringify({ id, ok: true, instances: [{ pid: 4242, title: "SOLIDWORKS" }] }))',
  '})',
])
// 立即退出、从不读 stdin。
const exitBridge = script('exit.mjs', ['process.exit(0)'])
// 挂死、不响应也不退出（测超时 + kill）。
const hangBridge = script('hang.mjs', ['setInterval(() => {}, 1000)'])

function fakeChild() {
  const child = new EventEmitter()
  child.stdin = new PassThrough()
  child.stdout = new PassThrough()
  child.killed = 0
  child.kill = () => { child.killed += 1; return true }
  child.pid = 12345
  return child
}

try {
  // ---------------------------------------------------------------- 1 正常协议
  {
    const result = await probeBridge({ command: [process.execPath, echoBridge], op: 'instances' })
    check('正常协议：返回桥接器 JSON，error=null',
      result?.ok === true && result?.error === null && result?.instances?.[0]?.pid === 4242, result)
    const failed = await probeBridge({ command: [process.execPath, echoBridge], op: 'fail' })
    check('正常协议：ok:false 仍映射成 error=<code>', failed?.error === 'NO_ROT' && failed?.message === 'no instances', failed)
  }

  // ---------------------------------------------- 2 子进程立即退出 + 写 stdin（S5 原缺陷）
  {
    const started = Date.now()
    const result = await probeBridge({ command: [process.execPath, exitBridge], op: 'instances', timeoutMs: 4_000 })
    const elapsed = Date.now() - started
    check('立即退出：干净返回 BRIDGE_PROBE_* 错误（不是挂到超时）',
      typeof result?.error === 'string' && result.error.startsWith('BRIDGE_PROBE_')
        && result.error !== 'BRIDGE_PROBE_TIMEOUT' && elapsed < 2_000, { result, elapsed })
    check('立即退出：未触发 uncaughtException / unhandledRejection', crashes.length === 0, crashes)
  }

  // ------------------------- 2b 立即退出 + 大 payload（顶满管道，旧码复现 EOF 未捕获）
  {
    const started = Date.now()
    const result = await probeBridge({
      command: [process.execPath, exitBridge], op: 'instances', args: { pad: 'x'.repeat(500_000) }, timeoutMs: 4_000,
    })
    const elapsed = Date.now() - started
    check('立即退出 + 500KB payload：未捕获 EOF 被接住，返回 BRIDGE_PROBE_* 且不挂到超时',
      typeof result?.error === 'string' && result.error.startsWith('BRIDGE_PROBE_')
        && result.error !== 'BRIDGE_PROBE_TIMEOUT' && elapsed < 2_000 && crashes.length === 0,
      { result, elapsed, crashes })
  }

  // ---------------------------------------------------------------- 3 超时 + kill
  {
    const { spawn } = await import('node:child_process')
    let child = null
    const result = await probeBridge({
      command: [process.execPath, hangBridge], op: 'instances', timeoutMs: 250,
      spawnImpl: (...args) => { child = spawn(...args); return child },
    })
    check('挂死子进程：到时间返回 BRIDGE_PROBE_TIMEOUT', result?.error === 'BRIDGE_PROBE_TIMEOUT', result)
    await wait(150)
    check('挂死子进程：超时后已 kill 子进程', child !== null && (child.killed === true || child.exitCode !== null),
      { killed: child?.killed, exitCode: child?.exitCode, signalCode: child?.signalCode })
  }

  // ---------------------------------------------------------------- 4 spawn 失败
  {
    const result = await probeBridge({ command: [join(dir, 'no-such-bridge-xyz.exe')], op: 'instances', timeoutMs: 3_000 })
    check('spawn 失败：返回 BRIDGE_PROBE_* 错误，不抛未捕获异常',
      typeof result?.error === 'string' && result.error.startsWith('BRIDGE_PROBE_') && crashes.length === 0, result)
  }

  // --------------------------------------- 5 FakeChild：stdin/stdout error 监听与迟到事件
  {
    const child = fakeChild()
    const pending = probeBridge({ command: ['fake-bridge'], op: 'instances', timeoutMs: 3_000, spawnImpl: () => child })
    await wait(20)
    check('监听器已就位：child/stdin/stdout 都有 error 监听',
      child.listenerCount('error') >= 1 && child.stdin.listenerCount('error') >= 1 && child.stdout.listenerCount('error') >= 1,
      { child: child.listenerCount('error'), stdin: child.stdin.listenerCount('error'), stdout: child.stdout.listenerCount('error') })
    child.stdin.emit('error', Object.assign(new Error('write EOF'), { code: 'EOF' }))
    const result = await pending
    check('stdin error → BRIDGE_PROBE_STDIN_FAILED（含 detail）',
      result?.error === 'BRIDGE_PROBE_STDIN_FAILED' && /write EOF/.test(result?.detail ?? ''), result)
    check('stdin error 后已清理：kill 子进程 + 销毁管道',
      child.killed >= 1 && child.stdin.destroyed === true && child.stdout.destroyed === true,
      { killed: child.killed, stdinDestroyed: child.stdin.destroyed, stdoutDestroyed: child.stdout.destroyed })
    // settle 之后再补发 error / exit：监听器仍在，必须不抛（旧代码这里会未捕获）。
    let lateThrew = null
    try {
      child.stdin.emit('error', new Error('late EOF'))
      child.stdout.emit('error', new Error('late ECONNRESET'))
      child.emit('error', new Error('late spawn error'))
      child.emit('exit', 1, null)
    } catch (error) { lateThrew = error?.message ?? String(error) }
    check('settle 之后迟到的 stdin/stdout/child error 不会再抛', lateThrew === null && crashes.length === 0,
      { lateThrew, crashes })
  }
  {
    const child = fakeChild()
    const pending = probeBridge({ command: ['fake-bridge'], op: 'instances', timeoutMs: 3_000, spawnImpl: () => child })
    await wait(20)
    child.stdout.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
    const result = await pending
    check('stdout error → BRIDGE_PROBE_STDOUT_FAILED（含 detail）',
      result?.error === 'BRIDGE_PROBE_STDOUT_FAILED' && /read ECONNRESET/.test(result?.detail ?? ''), result)
    check('stdout error 后已清理', child.killed >= 1 && child.stdin.destroyed === true && child.stdout.destroyed === true,
      { killed: child.killed })
  }
  {
    // write 回调报错（而不是流 error 事件）也必须收尾。
    const child = fakeChild()
    child.stdin.write = (_chunk, cb) => { if (typeof cb === 'function') cb(Object.assign(new Error('write EOF'), { code: 'EOF' })); return false }
    const result = await probeBridge({ command: ['fake-bridge'], op: 'instances', timeoutMs: 3_000, spawnImpl: () => child })
    check('write 回调带 error → BRIDGE_PROBE_STDIN_FAILED 并 kill',
      result?.error === 'BRIDGE_PROBE_STDIN_FAILED' && /write EOF/.test(result?.detail ?? '') && child.killed >= 1, result)
  }
  {
    // 正常响应后也要 kill 子进程并清定时器（不能留一个常驻探针）。
    const child = fakeChild()
    const pending = probeBridge({ command: ['fake-bridge'], op: 'list', timeoutMs: 3_000, spawnImpl: () => child })
    await wait(20)
    child.stdout.write(`${JSON.stringify({ ok: true, documents: [{ title: 'Part1' }] })}\n`)
    const result = await pending
    check('正常响应后：kill 子进程 + 销毁管道 + error=null',
      result?.error === null && result?.documents?.[0]?.title === 'Part1' && child.killed >= 1
        && child.stdin.destroyed === true && child.stdout.destroyed === true, { result, killed: child.killed })
    await wait(30)
  }

  // ------------------------------------------------------------ 6 全程无未捕获异常
  check('全程没有 uncaughtException / unhandledRejection', crashes.length === 0, crashes)
} finally {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { }
}

function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

console.log(`\n${passed} passed, ${failures.length} failed, ${crashes.length} uncaught`)
if (failures.length || crashes.length) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
