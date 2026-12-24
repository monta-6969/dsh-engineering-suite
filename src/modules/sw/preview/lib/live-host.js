import { promises as fs, watch } from 'node:fs'
import path from 'node:path'
import { checkLoopbackAccess, LOOPBACK_HOSTS, readJsonBody, writeJson } from '../../../../shared/http-guard.js'
import { currentStatus, liveDir, readJson } from '../../../sw-runner/live.js'
import { execute, exportPreview } from '../../../sw-runner/tools.js'
import { input } from '../../../sw-runner/paths.js'

const runner = {
  status: options => execute('sw_status', options),
  generate: exportPreview,
}
const idleDelay = () => {
  const value = Number(process.env.SW_RUNNER_IDLE_MINUTES ?? 10)
  return (Number.isFinite(value) && value >= 0 ? value : 10) * 60000
}
const busy = code => ({ ok:false, code, error:code, message:code === 'SW_BUSY'
  ? '后台正在处理模型，请等任务完成后再刷新。' : '后台仍有任务或打开的文档，已保留实例。' })

async function items() {
  const index = await readJson(path.join(liveDir(), 'index.json'))
  const rows = Array.isArray(index?.items) ? index.items.slice(0, 50) : []
  const available = await Promise.all(rows.map(async row => {
    try {
      const model = await fs.stat(row.modelPath)
      if (!model.isFile()) return
      const step = row.previewStepPath && await fs.stat(row.previewStepPath).catch(() => null)
      const available = !!(step?.isFile() && step.size)
      const stale = !available || row.nativeSize !== model.size ||
        Math.trunc(row.nativeMtimeMs) !== Math.trunc(model.mtimeMs) || !!row.previewWarning
      return { ...row, stale, available }
    } catch { return undefined } // Already removed temporary output.
  }))
  return available.filter(Boolean).sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))
}

export function createLiveHost(service = runner) {
  const subscribers = new Set()
  let watching, poll, debounce, idleTimer, closed = false, retiring = false
  let last = '', pending, again = false, check, sw, checkedAt = 0, retirement
  const idleMs = idleDelay()
  const empty = info => !!(info.ok && info.running && info.backgroundPid && info.rot === true &&
    info.documentCount === 0 && !info.hasDocuments && !info.locked)
  async function probe(force = false) {
    if (check) return check
    if (!force && sw && Date.now() - checkedAt < 5000) return sw
    check = service.status({ start:false }).then(value => {
      const { ok, running, locked, backgroundPid, foregroundPids, documentCount, resources, version, journalWarning,
        processStartedAt, desktop, rot, error } = value
      if (retirement && (backgroundPid !== retirement.pid || processStartedAt !== retirement.started)) retirement = null
      sw = { ok, running, locked, backgroundPid, foregroundPids:foregroundPids || [], documentCount,
        hasDocuments:!!value.documents?.length, resources, version, journalWarning, processStartedAt, desktop, rot,
        error:error || retirement?.message,
        memoryMB: resources ? Math.round(resources.workingSetBytes / 1048576) : null, gdi:resources?.gdi }
      checkedAt = Date.now()
      return sw
    }).finally(() => { check = null })
    return check
  }
  async function state(force = false) {
    const [status, rows, info] = await Promise.all([currentStatus(), items(), probe(force)])
    const canRetire = !retiring && empty(info) && status.state === 'idle'
    return { ok:true, items:rows, latest:rows[0] || null, status, sw:info, canRetire, idleMinutes:idleMs / 60000 }
  }

  function broadcast(force = false) {
    if (closed || !subscribers.size) return
    if (pending) { again = true; return pending }
    pending = state(force).then(value => {
      const text = JSON.stringify(value)
      if (text === last) return
      last = text
      for (const res of subscribers) {
        if (!res.destroyed && !res.writableEnded) res.write('event: sw-live\ndata: ' + text + '\n\n')
      }
    }).catch(() => { last = '' }).finally(() => {
      pending = null
      if (again) { again = false; broadcast(true) }
    })
    return pending
  }
  function stopWatch() {
    clearInterval(poll); clearTimeout(debounce)
    watching?.close()
    watching = poll = debounce = null
    last = ''
  }
  function subscribe(res) {
    const remove = () => {
      subscribers.delete(res)
      if (!subscribers.size) stopWatch()
    }
    res.on('close',remove)
    res.on('error',remove)
    res.writeHead(200, { 'content-type':'text/event-stream; charset=utf-8',
      'cache-control':'no-store, no-transform', 'x-accel-buffering':'no', connection:'keep-alive' })
    res.write('retry: 2400\n\n')
    subscribers.add(res)
    if (!poll) {
      try {
        watching = watch(liveDir(), {persistent:false}, (_,file) => {
          if (file && file !== 'index.json' && file !== 'status.json') return
          clearTimeout(debounce)
          debounce = setTimeout(() => broadcast(file === 'status.json'), 65)
        })
        watching.on('error', () => { watching?.close(); watching = null })
      } catch { /* polling also covers unavailable directory notifications */ }
      let ticks = 0
      poll = setInterval(() => {
        if (++ticks % 8 === 0) for (const client of subscribers) client.write(': heartbeat\n\n')
        broadcast()
      }, 2000)
      poll.unref()
    }
    if (last) res.write('event: sw-live\ndata: ' + last + '\n\n')
    broadcast(!last)
  }
  async function retireIfIdle() {
    if (closed || retiring || !idleMs) return
    retiring = true
    try {
      const status = await currentStatus()
      const limit = Date.now() - idleMs
      if (status.state !== 'idle' || Date.parse(status.lastFinishedAt) > limit) return
      const info = await probe(true)
      if (closed || !empty(info) || !(Date.parse(info.processStartedAt) <= limit) ||
          (retirement && Date.now() < retirement.retryAfter)) return
      const result = await service.status({stop:true, expectedPid:info.backgroundPid, idleBefore:new Date(limit).toISOString()})
      if (!result.ok && result.code !== 'SW_RETIRE_BUSY') {
        retirement = { pid:info.backgroundPid, started:info.processStartedAt,
          message:result.message || result.error || '后台 SW 退出失败。', retryAfter:Date.now() + 300000 }
      } else retirement = null
      checkedAt = 0
      broadcast(true)
    } finally { retiring = false }
  }

  const methods = { '/sw3d/live/state':'GET', '/sw3d/live/events':'GET', '/sw3d/live/generate':'POST', '/sw3d/sw-retire':'POST' }
  function install(ctx) {
    // Keep process control local, including when the legacy preview token is configured.
    for (const [route,method] of Object.entries(methods)) {
      ctx.effect(() => ctx.webServer.register({kind:'exact', path:route, auth:'required', async handler(req,res) {
        try {
          const rejected = checkLoopbackAccess(ctx,req)
          if (rejected !== undefined || !LOOPBACK_HOSTS.has(req.socket?.remoteAddress))
            return writeJson(res, rejected || 403, {ok:false,code:'FORBIDDEN'})
          if (req.method !== method) return writeJson(res,405,{ok:false,code:'METHOD_NOT_ALLOWED'},{allow:method})
          if (route === '/sw3d/live/state') return writeJson(res,200,await state())
          if (route === '/sw3d/live/events') {
            await fs.mkdir(liveDir(),{recursive:true})
            if (!res.destroyed && !closed) subscribe(res)
            return
          }
          const body = await readJsonBody(req, 16384)
          const stop = route === '/sw3d/sw-retire'
          if ((await currentStatus()).state !== 'idle')
            return writeJson(res,409,busy(stop?'SW_RETIRE_BUSY':'SW_BUSY'))
          let result
          if (stop) {
            if (body?.expectedPid !== undefined && (!Number.isSafeInteger(body.expectedPid) || body.expectedPid <= 0))
              return writeJson(res,400,{ok:false,code:'INVALID_PID'})
            result = await service.status({stop:true,expectedPid:body?.expectedPid})
            if (result.ok) retirement = null
          } else {
            const file = body?.path ?? body?.targetPath
            if (typeof file !== 'string' || !/^[a-z]:[\\/][^:]*\.sld(?:prt|asm)$/i.test(file))
              return writeJson(res,400,{ok:false,code:'INVALID_MODEL',message:'请选择本机 SW 零件或装配体。'})
            let target
            try { target = input(file,/\.sld(?:prt|asm)$/i) }
            catch { return writeJson(res,404,{ok:false,code:'NOT_FOUND',message:'找不到这个原生模型。'}) }
            result = await service.generate(target)
          }
          checkedAt = 0
          broadcast(true)
          if (['SW_BUSY','SW_RETIRE_BUSY'].includes(result.code)) return writeJson(res,409,busy(result.code))
          return writeJson(res,result.ok ? 200 : 422,result)
        } catch (e) {
          if (res.headersSent) return res.end()
          return writeJson(res, e.code === 'INVALID_JSON' ? 400 : e.code === 'BODY_TOO_LARGE' ? 413 : 500,
            {ok:false,code:e.code || 'SW_LIVE_FAILED',message:e.message})
        }
      }}), 'sw-live:' + route)
    }
    ctx.effect(() => {
      if (idleMs) {
        idleTimer = setInterval(() => retireIfIdle().catch(() => {}), Math.max(1000,Math.min(idleMs,60000)))
        idleTimer.unref()
      }
      return () => {
        closed = true
        clearInterval(idleTimer)
        stopWatch()
        for (const res of subscribers) res.end()
        subscribers.clear()
      }
    },'sw-live:lifecycle')
  }
  return { install, state, retireIfIdle }
}
