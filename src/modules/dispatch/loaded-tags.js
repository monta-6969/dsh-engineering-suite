import { checkLoopbackAccess, writeJson } from '../../shared/http-guard.js'

const ROUTE = '/api/engineering/loaded-tags'

// The assignment can include executable capabilities delegated by a leader.
// Derive the labels from the same frozen selection as its actual prompt.
export function sectionTags(order) {
  const assembly = order?.assembly
  const perTag = assembly?.toolPlan?.perTag ?? []
  if (!Array.isArray(perTag)) return []
  const withheld = new Set()
  for (const list of [assembly?.toolPlan?.withheldTags, assembly?.withheldTags]) {
    if (list == null) continue
    if (!Array.isArray(list)) return []
    for (const item of list) withheld.add(typeof item === 'string' ? item : item?.tag)
  }
  for (const item of perTag) {
    if (item?.withheldTools?.length || item?.ok === false) withheld.add(item.tag)
  }
  const tags = assembly?.tags ?? order?.tags
  return Array.isArray(tags) ? [...new Set(tags.filter(tag => typeof tag === 'string' && tag.trim() && !withheld.has(tag)))] : []
}

// One read-only stream for the opened child. A completed child keeps its last
// applied labels. An order that never reached prompt injection has no labels.
export function installTagFeed(ctx, getOrder, trace) {
  const loaded = new Map()
  const listeners = new Map()

  function snapshot(sessionId) {
    const current = loaded.get(sessionId)
    if (current) return { sessionId, state: 'loaded', tags: current.tags }
    const order = getOrder(sessionId)
    if (order?.applied === true && (order.actualSessionId ?? order.childId) === sessionId &&
        (order.lastAppliedSectionChars ?? order.appliedSectionChars) > 0) {
      return { sessionId, state: 'previous', tags: sectionTags(order) }
    }
    return { sessionId, state: 'none', tags: [] }
  }

  function push(sessionId) {
    const streams = listeners.get(sessionId)
    if (!streams?.size) return
    const event = 'data: ' + JSON.stringify(snapshot(sessionId)) + '\n\n'
    for (const stream of streams) {
      try { stream.write(event) } catch { streams.delete(stream) }
    }
  }

  ctx.inject?.(['webServer', 'connection', 'connection.authentication'], web => {
    web.effect(() => {
      const off = web.webServer.register({
        kind: 'exact', path: ROUTE,
        handler(req, res) {
          if (checkLoopbackAccess(web, req) !== undefined) return writeJson(res, 403, { ok: false })
          if (req.method !== 'GET') return writeJson(res, 405, { ok: false })
          const sessionId = new URL(req.url, 'http://localhost').searchParams.get('sessionId')
          if (!/^eng-[a-z0-9-]{1,96}$/i.test(sessionId)) return writeJson(res, 400, { ok: false })
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store', 'x-accel-buffering': 'no',
          })
          const streams = listeners.get(sessionId) ?? new Set()
          streams.add(res)
          listeners.set(sessionId, streams)
          const drop = () => {
            streams.delete(res)
            if (!streams.size && listeners.get(sessionId) === streams) listeners.delete(sessionId)
          }
          res.once('close', drop)
          res.once('error', drop)
          res.write('retry: 1500\ndata: ' + JSON.stringify(snapshot(sessionId)) + '\n\n')
        },
      })
      trace?.({ kind:'tag-feed-ready', path:ROUTE })
      return () => {
        for (const streams of listeners.values()) for (const stream of streams) stream.end()
        listeners.clear()
        off?.()
      }
    }, 'engineering: loaded capability tags')
  })

  return {
    mount(agent, order, sectionText) {
      const sessionId = agent.session?.id ?? agent.id
      loaded.set(sessionId, { agent, tags: sectionText ? sectionTags(order) : [] })
      push(sessionId)
    },
    unmount(agent) {
      const sessionId = agent.session?.id ?? agent.id
      if (loaded.get(sessionId)?.agent !== agent) return
      loaded.delete(sessionId)
      push(sessionId)
    },
  }
}
