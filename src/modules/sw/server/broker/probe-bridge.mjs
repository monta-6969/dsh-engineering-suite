// 只读健康探针：起一个 `--no-attach` 桥接子进程，发一条 JSON 请求，读第一条 JSON 响应。
//
// 从 brokerd.mjs 抽出来是为了能离线测试（brokerd 一 import 就会起常驻服务）。
// S5：旧实现只给 child 挂了 error/exit，没给 stdin/stdout 挂 error 监听——探针子进程
// 提前退出时，写 stdin 会触发未捕获的 EOF/EPIPE，把 broker 带走（与 C3 同类）。
// 这里每个流都挂 error 监听；任何失败都走同一个 finish()：清定时器、销毁管道、杀子进程。
import { spawn } from 'node:child_process'

const PROBE_ERRORS = {
  timeout: 'BRIDGE_PROBE_TIMEOUT',
  exited: 'BRIDGE_PROBE_EXITED',
  stdin: 'BRIDGE_PROBE_STDIN_FAILED',
  stdout: 'BRIDGE_PROBE_STDOUT_FAILED',
  spawn: 'BRIDGE_PROBE_SPAWN_FAILED',
  command: 'BRIDGE_PROBE_COMMAND_MISSING',
}

/**
 * @param {{ command: string[], op: string, args?: object, timeoutMs?: number, spawnImpl?: Function }} options
 * @returns {Promise<object>} 桥接器返回的 JSON（附 error 字段）；失败时 { error: 'BRIDGE_PROBE_*' }
 */
export function probeBridge({ command, op, args = {}, timeoutMs = 15_000, spawnImpl = spawn } = {}) {
  return new Promise((resolvePromise) => {
    const argv = Array.isArray(command) ? command : []
    if (argv.length === 0) {
      resolvePromise({ error: PROBE_ERRORS.command })
      return
    }
    let child
    try {
      child = spawnImpl(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    } catch (error) {
      resolvePromise({ error: PROBE_ERRORS.spawn, detail: error?.message ?? String(error) })
      return
    }
    let out = ''
    let settled = false
    let timer = null

    const cleanup = () => {
      // 只摘 data 监听、清定时器、关管道、杀子进程。error 监听保留到子进程真正退出：
      // kill 之后 stdin/stdout 还可能补发一次 EOF/EPIPE，摘早了就是未捕获异常。
      // 迟到的事件会再进 finish()，settled 守卫让它直接返回。
      try { child.stdout?.removeAllListeners?.('data') } catch { }
      try { child.stdin?.destroy?.() } catch { }
      try { child.stdout?.destroy?.() } catch { }
      try { child.kill() } catch { /* 已经退了 */ }
    }
    const finish = (value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      cleanup()
      resolvePromise(value)
    }

    timer = setTimeout(() => finish({ error: PROBE_ERRORS.timeout }), timeoutMs)

    // spawn 本身失败（ENOENT/EACCES）走 child 'error'；stdout/stdin 的管道错误各走各的。
    child.on('error', (error) => finish({ error: PROBE_ERRORS.spawn, detail: error?.message ?? String(error) }))
    child.on('exit', () => finish({ error: PROBE_ERRORS.exited }))
    child.on('close', () => finish({ error: PROBE_ERRORS.exited }))
    // 探针子进程提前退出后：write → EPIPE/EOF 是异步 'error'，不监听就是未捕获异常。
    child.stdin?.on('error', (error) => finish({ error: PROBE_ERRORS.stdin, detail: error?.message ?? String(error) }))
    child.stdout?.on('error', (error) => finish({ error: PROBE_ERRORS.stdout, detail: error?.message ?? String(error) }))

    child.stdout?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => {
      out += chunk
      const line = String(out).split('\n').find((item) => item.trim().length > 0)
      if (!line) return
      try {
        const parsed = JSON.parse(line)
        finish({ ...parsed, error: parsed.ok === false ? parsed.code ?? 'BRIDGE_ERROR' : null })
      } catch {
        // 等下一行；桥接器可能先打日志。
      }
    })

    try {
      child.stdin.write(`${JSON.stringify({ id: 1, op, ...args })}\n`, (error) => {
        if (error) finish({ error: PROBE_ERRORS.stdin, detail: error?.message ?? String(error) })
      })
    } catch (error) {
      finish({ error: PROBE_ERRORS.stdin, detail: error?.message ?? String(error) })
    }
  })
}
