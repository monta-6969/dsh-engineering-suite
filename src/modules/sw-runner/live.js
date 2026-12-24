import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export function previewRoot() {
  const root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'DSH', 'sw-preview')
  const desktop = process.env.SW_RUNNER_DESKTOP || 'DSH_SW_RUNNER_v1'
  if (!/^DSH_SW_RUNNER_v1(?:_[a-zA-Z0-9_-]{1,48})?$/.test(desktop)) throw Error('SW_INVALID_DESKTOP')
  return desktop === 'DSH_SW_RUNNER_v1' ? root : path.join(root, desktop)
}
export function liveDir() { return path.join(previewRoot(), 'live') }
export function modelId(file) {
  return createHash('sha256').update(path.resolve(file).toLowerCase()).digest('hex')
}
export function sidecarDir(file) { return path.join(previewRoot(), 'sidecar', modelId(file)) }
export async function readJson(file, fallback = null) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')) }
  catch (err) { if (err.code === 'ENOENT' || err instanceof SyntaxError) return fallback; throw err }
}
async function atomic(file, body) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    await fs.writeFile(tmp, JSON.stringify(body), { flag: 'wx' })
    await fs.rename(tmp, file)
  } finally { await fs.rm(tmp, { force: true }) }
}

const idle = { state: 'idle', mode: null, target: null, startedAt: null, pid: null, lastError: null, lastFinishedAt: null }
const expired = job => !Number.isFinite(Date.parse(job?.updatedAt)) || Date.now() - Date.parse(job.updatedAt) > 45000
export async function currentStatus() {
  const status = await readJson(path.join(liveDir(), 'status.json'), idle)
  if (status.state !== 'idle' && expired(status))
    return { ...idle, lastError: '后台任务心跳中断，请查看 SW 状态。', stage: 'interrupted' }
  return status
}

// Each Node process may have jobs compiling or waiting for the single SW STA.
// Serialize only the short status-file transaction. A queued job cannot replace
// an active job's PID or mark the runner idle when a different job finishes.
async function publish(job, finished = false, exclusive = false) {
  const dir = liveDir(), jobs = path.join(dir, 'jobs'), lock = path.join(dir, 'publishing')
  await fs.mkdir(jobs, { recursive: true })
  const since = Date.now()
  for (;;) {
    try { await fs.mkdir(lock); break }
    catch (e) {
      if (e.code !== 'EEXIST') throw e
      const age = await fs.stat(lock).catch(() => null)
      if (age && Date.now() - age.mtimeMs > 5000) {
        await fs.rmdir(lock).catch(() => {})
      } else if (exclusive) return false
      if (Date.now() - since > 5500) throw Error('SW_STATUS_WRITE_TIMEOUT')
      await delay(20)
    }
  }
  try {
    const all = []
    for (const file of await fs.readdir(jobs)) {
      if (!/^[0-9a-f-]{36}\.json$/i.test(file)) continue
      const entry = path.join(jobs, file)
      const item = await readJson(entry)
      if (expired(item)) await fs.rm(entry, { force: true })
      else if (item.requestId !== job.requestId) all.push(item)
    }
    const previous = await currentStatus()
    if (exclusive && (all.length || previous.state !== 'idle')) return false
    const filename = path.join(jobs, job.requestId + '.json')
    job.updatedAt = new Date().toISOString()
    if (finished) await fs.rm(filename, { force: true })
    else { await atomic(filename, job); all.push(job) }
    const score = item => item.stage === 'compile' ? 2 : item.stage === 'waiting' ? 1 : 0
    all.sort((a,b) => score(a) - score(b) || a.startedAt.localeCompare(b.startedAt))
    const top = all[0] || { ...job, state: 'idle', stage: 'finished' }
    await atomic(path.join(dir, 'status.json'), { ...top, queued: Math.max(0, all.length - 1),
      lastFinishedAt: finished ? job.updatedAt : previous.lastFinishedAt, lastError: finished ? job.lastError : null })
    return true
  } finally { await fs.rmdir(lock) }
}

export async function beginProgress(mode, target, tmp) {
  const job = { ...idle, requestId: randomUUID(), state: mode === 'sw_run' ? 'running' : 'verifying',
    mode, target, stage: 'compile', startedAt: new Date().toISOString() }
  if (!await publish(job, false, mode === 'on-demand')) return null
  let pending = Promise.resolve(), timer, previous, warning
  const queue = fn => pending = pending.then(fn).catch(e => { warning = e.message })
  async function poll() {
    const value = await readJson(path.join(tmp, 'progress.json'))
    const key = JSON.stringify(value)
    if (value) {
      job.pid = value.pid || job.pid
      job.stage = value.stage
      job.target = value.target || job.target
    }
    if (key !== previous || Date.now() - Date.parse(job.updatedAt) >= 5000) {
      previous = key
      await publish(job)
    }
  }
  timer = setInterval(() => queue(poll), 300)
  timer.unref()
  return {
    wait() { return queue(async () => { job.stage = 'waiting'; await publish(job) }) },
    async finish(result) {
      clearInterval(timer)
      await queue(async () => {
        const last = await readJson(path.join(tmp, 'progress.json'))
        job.pid = result?.pid || last?.pid || job.pid
        job.target = result?.preview?.modelPath || last?.target || job.target
        const error = result?.error || result?.failures?.join('\n') || (!result?.ok ? 'SW_RUNNER_FAILED' : null)
        job.lastError = error ? String(error).slice(0, 2048) : null
        await publish(job, true)
      })
      return warning
    },
  }
}
