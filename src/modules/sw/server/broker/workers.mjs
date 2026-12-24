// 每个 SolidWorks 实例一个常驻 worker，请求串行。
//
// broker 只管排队与状态；真正的 COM 调用在 worker 的 STA 线程上。
// 这里用一行 JSON 的 stdio 协议，和 MCP 服务端直连桥接器时是同一个协议，
// 所以 worker 可以独立启动、独立诊断。
//
// 失效模型（C3）：worker 退出/被杀时，broker 可能刚好还在往它的 stdin 写请求。
// 未监听的 stdin 'error'（Windows 上是 `EOF write EOF`）会变成未捕获异常，把整个
// 常驻 broker（以及所有会话的 job）直接带走。所以：
//   - stdin/stdout/stderr 每条子进程管道都挂 error 监听；
//   - 每次 write 带回调 + try/catch，写失败立即让全部 pending 失败；
//   - 一旦管道失效或子进程退出，worker 进入 closed，后续 request 直接拒绝。
import { spawn } from 'node:child_process'

export class WorkerError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'WorkerError'
    this.code = code
    this.details = details
  }
}

// 'exit' 触发时 stdout 里可能还有最后一条响应没读完：正常等 'close'（stdio 全关）。
// 这个 grace 只兜底「孙进程继承了管道导致 close 迟迟不来」的情况。
const EXIT_DRAIN_GRACE_MS = 100

export class Worker {
  constructor({ command, instancePid = 0, startupTimeoutMs = 15_000 }) {
    if (!Array.isArray(command) || command.length === 0) {
      throw new WorkerError('WORKER_COMMAND_MISSING', '没有可启动的 worker 命令')
    }
    this.command = command
    this.instancePid = instancePid
    this.startupTimeoutMs = startupTimeoutMs
    this.child = null
    this.nextId = 1
    this.pending = new Map()
    this.buffer = ''
    this.queue = Promise.resolve()
    this.active = 0
    this.closed = false
    this.exitInfo = null
    this.exitTimer = null
    this.lastError = null
  }

  start() {
    if (this.child) return this
    const args = [...this.command.slice(1)]
    if (this.instancePid) args.push('--instance', String(this.instancePid))
    let child
    try {
      child = spawn(this.command[0], args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      // spawn 同步抛错（例如非法参数）：按启动失败收尾，别留下一个半初始化 worker。
      this.#failAll(new WorkerError('WORKER_SPAWN_FAILED', error?.message ?? String(error),
        { cause: error?.code ?? null }))
      return this
    }
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.#onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', () => { })
    // 任何一条 stdio 管道报错都必须在这里被接住：不监听就是未捕获异常。
    child.stdin.on('error', (error) => this.#onPipeError('stdin', error))
    child.stdout.on('error', (error) => this.#onPipeError('stdout', error))
    child.stderr.on('error', (error) => this.#onPipeError('stderr', error))
    child.on('error', (error) => this.#failAll(new WorkerError('WORKER_SPAWN_FAILED',
      error?.message ?? String(error), { cause: error?.code ?? null })))
    child.on('exit', (code, signal) => {
      this.exitInfo = { code: code ?? null, signal: signal ?? null, at: Date.now() }
      // 不在这里立刻 failAll：'exit' 可能早于 stdout 最后一块数据。
      // 等 'close'（stdio 已排空）再收尾；grace 只防管道被孙进程占住。
      if (this.exitTimer) clearTimeout(this.exitTimer)
      this.exitTimer = setTimeout(() => {
        this.exitTimer = null
        this.#failAll(this.#exitedError())
      }, EXIT_DRAIN_GRACE_MS)
    })
    child.on('close', (code, signal) => {
      if (this.exitTimer) { clearTimeout(this.exitTimer); this.exitTimer = null }
      this.#failAll(this.#exitedError(code, signal))
    })
    return this
  }

  #exitedError(code = this.exitInfo?.code ?? null, signal = this.exitInfo?.signal ?? null) {
    const suffix = signal ? `, signal=${signal}` : ''
    return new WorkerError('WORKER_EXITED', `worker 退出（code=${code ?? 'null'}${suffix}）`)
  }

  /** 子进程 stdio 管道坏了：pending 全部失败、worker 关闭、残余子进程杀掉。 */
  #onPipeError(stream, error) {
    const cause = error?.code ?? null
    const detail = error?.message ?? String(error)
    this.#failAll(new WorkerError('WORKER_PIPE_FAILED',
      `worker ${stream} 管道错误：${detail}`, { stream, cause }))
    // 管道断了这个 worker 已经不可用；下一次 request 会由 broker 重建。
    try { this.child?.kill() } catch { /* 已经退了 */ }
  }

  #onData(chunk) {
    if (this.closed) return
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const waiter = this.pending.get(message.id)
      if (!waiter) continue
      this.pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.ok) waiter.resolve(message)
      else waiter.reject(new WorkerError(message.error?.code ?? 'WORKER_ERROR',
        message.error?.message ?? 'worker 返回失败', message.error?.detail))
    }
  }

  #failAll(error) {
    this.closed = true
    if (!this.lastError) this.lastError = error
    if (this.exitTimer) { clearTimeout(this.exitTimer); this.exitTimer = null }
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.pending.clear()
  }

  /** 写一条请求；任何同步/异步写失败都会让该 worker 的全部 pending 失败。 */
  #write(id, message) {
    const stdin = this.child?.stdin
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      this.#failAll(new WorkerError('WORKER_PIPE_FAILED', 'worker stdin 已关闭，无法写入请求',
        { stream: 'stdin', cause: 'STDIN_CLOSED' }))
      return
    }
    let line
    try {
      line = `${JSON.stringify(message)}\n`
    } catch (error) {
      // 只有这一条请求无法序列化：单独拒绝，别误伤其它 pending。
      const waiter = this.pending.get(id)
      if (waiter) {
        this.pending.delete(id)
        clearTimeout(waiter.timer)
        waiter.reject(new WorkerError('WORKER_BAD_REQUEST', `请求无法序列化：${error?.message ?? error}`))
      }
      return
    }
    try {
      stdin.write(line, (error) => {
        if (error) this.#onPipeError('stdin', error)
      })
    } catch (error) {
      // write 在已销毁的流上可能同步抛 ERR_STREAM_DESTROYED / ERR_STREAM_WRITE_AFTER_END。
      this.#onPipeError('stdin', error)
    }
  }

  /** 串行执行：同一个实例同一时刻只有一个请求，和 SOLIDWORKS 的 STA 一致。 */
  request(op, args = {}, { timeoutMs = 240_000 } = {}) {
    const run = () => new Promise((resolve, reject) => {
      if (this.closed || !this.child) {
        reject(new WorkerError('WORKER_CLOSED', 'worker 已关闭'))
        return
      }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new WorkerError('WORKER_TIMEOUT', `${op} 超过 ${timeoutMs}ms 没有响应`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.#write(id, { id, op, ...args })
    })
    this.active += 1
    const result = this.queue.then(run, run)
    this.queue = result.then(() => undefined, () => undefined)
    const done = () => { this.active = Math.max(0, this.active - 1) }
    result.then(done, done)
    return result
  }

  stop() {
    this.closed = true
    this.#failAll(new WorkerError('WORKER_STOPPED', 'broker 正在停止 worker'))
    try { this.child?.kill() } catch { }
  }

  describe() {
    return {
      instancePid: this.instancePid || null,
      pid: this.child?.pid ?? null,
      pending: this.pending.size,
      active: this.active,
      queued: Math.max(0, this.active - this.pending.size),
      closed: this.closed,
      lastError: this.lastError ? { code: this.lastError.code, message: this.lastError.message } : null,
    }
  }
}
