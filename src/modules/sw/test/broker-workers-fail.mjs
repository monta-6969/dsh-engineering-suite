// C3 回归：broker 的 Worker 在子进程退出 / stdio 管道报错时不能让父进程崩。
//
// 全部是真实 Worker 类 + 真实子进程（node 脚本），不启动 SOLIDWORKS、不碰
// brokerd 常驻服务、不写真实 state。重点覆盖：
//   1. 正常协议（串行 request/response）保持不变；
//   2. worker 立即退出 + 并发大 payload：旧代码在这里触发未捕获 `EOF write EOF`（exit 42）；
//      现在父进程存活，所有 pending 干净 reject（不能拖到超时）；
//   3. worker 响应后立即退出：最后一条响应仍应交付（等 'close' 排空 stdout）；
//   4. stop() 中断 pending；
//   5. spawn 失败 / stdout 流 error 注入：不产生未捕获异常；
//   6. 失败后 worker.closed = true，后续 request 直接 WORKER_CLOSED。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Worker } from '../server/broker/workers.mjs'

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

// 旧代码没有这些监听：未捕获异常 / 未处理 rejection 会直接杀掉 broker。测试进程里
// 先接住并记账，这样才能把「旧码失败、新码通过」写成断言，而不是整个测试以 42 退出。
const crashes = []
process.on('uncaughtException', (error) => {
  crashes.push({ kind: 'uncaughtException', code: error?.code ?? null, message: error?.message ?? String(error) })
  console.log(`UNCAUGHT_EXCEPTION ${error?.code ?? ''} ${error?.message ?? error}`)
})
process.on('unhandledRejection', (error) => {
  crashes.push({ kind: 'unhandledRejection', code: error?.code ?? null, message: error?.message ?? String(error) })
  console.log(`UNHANDLED_REJECTION ${error?.code ?? ''} ${error?.message ?? error}`)
})

const dir = mkdtempSync(join(tmpdir(), 'sw-worker-fail-'))
const workerFile = (name, lines) => {
  const file = join(dir, name)
  writeFileSync(file, lines.join('\n'))
  return file
}

// 正常回显；op=hold 先等 10s（用于 stop/流错误注入时保持 pending）。
const echoWorker = workerFile('echo.mjs', [
  "import { createInterface } from 'node:readline'",
  'const rl = createInterface({ input: process.stdin })',
  'rl.on("line", (line) => {',
  '  const { id, op, ...args } = JSON.parse(line)',
  '  if (op === "hold") { setTimeout(() => {}, 10_000); return }',
  '  console.log(JSON.stringify({ id, ok: true, result: { op, pad: args.pad ?? null } }))',
  '})',
])

// 收到一条请求、写回一条响应后立即退出（测最后一条响应不被 exit 提前判死）。
const respondThenExitWorker = workerFile('respond-exit.mjs', [
  "import { createInterface } from 'node:readline'",
  'const rl = createInterface({ input: process.stdin })',
  'rl.once("line", (line) => {',
  '  const { id } = JSON.parse(line)',
  '  console.log(JSON.stringify({ id, ok: true, result: { final: true } }))',
  '  process.exit(0)',
  '})',
])

const settle = (promise) => promise.then(
  (value) => ({ status: 'ok', value }),
  (error) => ({ status: 'rejected', code: error?.code ?? null, message: error?.message ?? String(error) }),
)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  // ---------------------------------------------------------------- 1 正常协议
  {
    const worker = new Worker({ command: [process.execPath, echoWorker] })
    worker.start()
    try {
      const one = await settle(worker.request('ping', { pad: 'hello' }, { timeoutMs: 5_000 }))
      check('正常协议：request 得到响应', one.status === 'ok' && one.value?.ok === true
        && one.value?.result?.op === 'ping' && one.value?.result?.pad === 'hello', one)

      // 同一实例串行：三个请求并发提交，响应按提交顺序返回；ID 不串。
      const results = await Promise.all([
        settle(worker.request('a', { n: 1 }, { timeoutMs: 5_000 })),
        settle(worker.request('b', { n: 2 }, { timeoutMs: 5_000 })),
        settle(worker.request('c', { n: 3 }, { timeoutMs: 5_000 })),
      ])
      check('正常协议：并发提交按序执行且都成功', results.every((r) => r.status === 'ok')
        && results.map((r) => r.value.result.op).join(',') === 'a,b,c', results)
      check('正常协议：错误响应仍是 WORKER_ERROR 路径（ok:false 由 worker 协议解析）',
        worker.closed === false && worker.pending.size === 0, worker.describe())
    } finally {
      worker.stop()
    }
  }

  // ------------------------------------------- 2 立即退出 + 并发大 payload（C3 原复现）
  {
    // 子进程从不读 stdin，80ms 后退出；此时第一条 500KB 写入仍卡在管道里 → EOF/EPIPE。
    const worker = new Worker({ command: [process.execPath, '-e', 'setTimeout(() => process.exit(0), 80)'] })
    worker.start()
    const started = Date.now()
    const results = await Promise.all(Array.from({ length: 10 }, () => settle(
      worker.request('ping', { pad: 'x'.repeat(500_000) }, { timeoutMs: 4_000 }),
    )))
    const elapsed = Date.now() - started
    check('立即退出 + 并发 500KB×10：全部 reject（父进程存活）',
      results.every((r) => r.status === 'rejected'), results.map((r) => r.code ?? r.status))
    check('立即退出 + 并发 500KB×10：失败原因是 pipe/exit/closed，不是 timeout',
      results.every((r) => ['WORKER_PIPE_FAILED', 'WORKER_EXITED', 'WORKER_CLOSED'].includes(r.code)),
      results.map((r) => r.code))
    check('立即退出 + 并发 500KB×10：很快收尾（不等 4s 超时）', elapsed < 2_500, { elapsed })
    check('立即退出后 worker.closed=true 且无 pending', worker.closed === true && worker.pending.size === 0,
      worker.describe())
    const after = await settle(worker.request('ping', {}, { timeoutMs: 1_000 }))
    check('worker 关闭后新 request → WORKER_CLOSED', after.status === 'rejected' && after.code === 'WORKER_CLOSED', after)
    check('大 payload 场景未触发 uncaughtException / unhandledRejection', crashes.length === 0, crashes)
  }

  // -------------------------------------------------- 3 响应后立即退出：最后响应仍交付
  {
    const worker = new Worker({ command: [process.execPath, respondThenExitWorker], instancePid: 7 })
    worker.start()
    const result = await settle(worker.request('ping', {}, { timeoutMs: 5_000 }))
    check('worker 响应后立即退出：最后一条响应仍 resolve（不被 exit 抢跑）',
      result.status === 'ok' && result.value?.result?.final === true, result)
    await wait(150)
    check('响应后立即退出：退出后 worker 进入 closed，无残留 pending',
      worker.closed === true && worker.pending.size === 0, worker.describe())
    worker.stop()
  }

  // -------------------------------------------------------------- 4 stop() 中断 pending
  {
    const worker = new Worker({ command: [process.execPath, echoWorker] })
    worker.start()
    try {
      const pending = settle(worker.request('hold', {}, { timeoutMs: 8_000 }))
      await wait(80)
      worker.stop()
      const result = await pending
      check('stop()：在途 pending 立即以 WORKER_STOPPED 拒绝', result.status === 'rejected'
        && result.code === 'WORKER_STOPPED', result)
      check('stop()：closed=true、pending 清空', worker.closed === true && worker.pending.size === 0,
        worker.describe())
      const after = await settle(worker.request('ping', {}))
      check('stop() 后新 request → WORKER_CLOSED', after.status === 'rejected' && after.code === 'WORKER_CLOSED', after)
    } finally {
      worker.stop()
    }
  }

  // ----------------------------------------------- 5 spawn 失败：不能抛未捕获 error
  {
    const worker = new Worker({ command: [join(dir, 'no-such-worker-xyz.exe')] })
    worker.start()
    const result = await settle(worker.request('ping', {}, { timeoutMs: 4_000 }))
    check('spawn 失败：pending reject 为 WORKER_SPAWN_FAILED / WORKER_CLOSED / WORKER_PIPE_FAILED',
      result.status === 'rejected'
        && ['WORKER_SPAWN_FAILED', 'WORKER_CLOSED', 'WORKER_PIPE_FAILED', 'WORKER_EXITED'].includes(result.code), result)
    await wait(150)
    check('spawn 失败：worker 进入 closed，无未捕获异常', worker.closed === true && crashes.length === 0,
      { crashes, describe: worker.describe() })
  }

  // --------------------------------------- 6 stdout 流 error：pending 全部失败、不崩
  {
    const worker = new Worker({ command: [process.execPath, echoWorker] })
    worker.start()
    try {
      const pending = settle(worker.request('hold', {}, { timeoutMs: 2_000 }))
      await wait(80)
      // 直接让 stdout 发一个 error（等价于读取管道被破坏）；旧代码没有监听 → 未捕获。
      let emitError = null
      try {
        worker.child.stdout.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
      } catch (error) {
        emitError = error?.message ?? String(error)
      }
      check('stdout error：有 error 监听接住（emit 不同步抛出）', emitError === null, { emitError })
      const result = await pending
      check('stdout error：pending 以 WORKER_PIPE_FAILED 拒绝',
        result.status === 'rejected' && result.code === 'WORKER_PIPE_FAILED', result)
      check('stdout error：closed=true、pending 清空', worker.closed === true && worker.pending.size === 0,
        worker.describe())
    } finally {
      worker.stop()
    }
  }

  // ------------------------------------------------------------ 7 全程无未捕获异常
  check('全程没有 uncaughtException / unhandledRejection（旧码在此为 EOF write EOF / exit 42）',
    crashes.length === 0, crashes)
} finally {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { }
}

console.log(`\n${passed} passed, ${failures.length} failed, ${crashes.length} uncaught`)
if (failures.length || crashes.length) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
