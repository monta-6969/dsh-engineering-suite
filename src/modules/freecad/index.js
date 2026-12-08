/**
 * 草稿板的全局半边：只提供画板（HTTP 路由 + SSE + 文件监视），**不注册任何工具**。
 *
 * 工具在 tools.js，挂在预设作用域里。两边通过 `$DSH_HOME/draft/boards/<会话键>/current.json`
 * 交接：一个对话一块板，文件变了就推一条 SSE，浏览器半边据此重画。
 * 一块板一个文件夹，所以右栏可以列出所有对话的草稿、挑一块来看。
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  adoptLegacyBoard,
  boardKey,
  boardPaths,
  boardState,
  listBoards,
  listRevisions,
  readBoard,
  readRevision,
  resolveBoardDir,
  scheduleOf,
  SCHEDULE_UNSET,
} from './host.js'
import { hostRejection, isTrustedLoopback as isTrusted, writeJson } from '../../shared/http-guard.js'
import { normalizeGaze, writeGaze } from './gaze.js'

export const name = 'freecad-draft'

export const inject = ['webServer', 'connection']

const ROUTES = '/api/freecad-draft'
const WORKER_FILE = new URL('./worker.js', import.meta.url)
const HEARTBEAT_MS = 15000
const WATCH_DEBOUNCE_MS = 80
const SAFETY_POLL_MS = 5000

function optionsOf(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    autoOpen: config.autoOpen !== false,
    boardDir: typeof config.boardDir === 'string' ? config.boardDir : '',
    pollMs: Number.isFinite(config.pollMs) && config.pollMs >= 500 ? Math.floor(config.pollMs) : 0,
  }
}

/** 会话标题可能是字符串、也可能包在快照里；认不出来就当没有。 */
function titleText(snapshot) {
  if (!snapshot) return ''
  if (typeof snapshot === 'string') return snapshot.trim()
  for (const value of [snapshot.title, snapshot.text, snapshot.value, snapshot.label]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function apply(ctx, rawConfig) {
  const options = optionsOf(rawConfig)
  const root = resolveBoardDir(options)

  const clients = new Set()
  let signature = ''
  // 会话标题是慢慢长出来的：只缓存拿到了的，没拿到的下次再问。
  const titles = new Map()

  const dirOf = (key) => path.join(root, 'boards', boardKey(key))

  const conversationTitle = async (sessionId) => {
    if (!sessionId) return ''
    if (titles.has(sessionId)) return titles.get(sessionId)
    const service = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    let title = ''
    if (service && typeof service.readTitle === 'function') {
      try {
        title = titleText(await service.readTitle(sessionId))
      } catch {
        title = ''
      }
    }
    if (title) titles.set(sessionId, title)
    return title
  }

  const decorate = async (boards) => {
    const out = []
    for (const entry of boards) {
      out.push({
        ...entry,
        conversation: await conversationTitle(entry.sessionId),
        // 子代理的署名：右栏下拉框据此标「子代理 reviewer」，一眼分得出是谁画的。
        contributors: Array.isArray(entry.contributors) ? entry.contributors : [],
      })
    }
    return out
  }

  const scan = async () => {
    await adoptLegacyBoard(root)
    const boards = await listBoards(root)
    let next = ''
    for (const entry of boards) {
      try {
        const stat = await fs.stat(path.join(dirOf(entry.key), 'current.json'))
        next += `${entry.key}:${entry.rev}:${stat.mtimeMs};`
      } catch {
        next += `${entry.key}:${entry.rev};`
      }
    }
    return { boards, signature: next }
  }

  const broadcast = (payload) => {
    const frame = `event: rev\ndata: ${JSON.stringify(payload)}\n\n`
    for (const client of clients) {
      try {
        client.write(frame)
      } catch {
        clients.delete(client)
      }
    }
  }

  const reload = async (announce) => {
    const next = await scan()
    const changed = next.signature !== signature
    signature = next.signature
    const newest = next.boards[0]
    if (announce && changed) broadcast(newest ? { rev: newest.rev, board: newest.key } : { empty: true })
    return next
  }

  // ---- 文件监视 + 心跳 -----------------------------------------------------
  ctx.effect(() => {
    let disposed = false
    let watcher = null
    let debounce = null
    let poll = null
    let heartbeat = null

    const scheduleReload = () => {
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => {
        debounce = null
        void reload(true)
      }, WATCH_DEBOUNCE_MS)
    }

    void (async () => {
      await fs.mkdir(path.join(root, 'boards'), { recursive: true }).catch(() => {})
      if (disposed) return
      await reload(false)
      try {
        // 一个对话一间房：递归盯着 boards/，谁的板变了都能收到。
        watcher = fs.watch(path.join(root, 'boards'), { persistent: false, recursive: true }, () => scheduleReload())
        watcher.on('error', () => {
          if (watcher) watcher.close()
          watcher = null
        })
      } catch {
        watcher = null
      }
      // fs.watch 在部分文件系统上会漏事件，再兜一层签名轮询。
      poll = setInterval(() => void reload(true), options.pollMs || SAFETY_POLL_MS)
      poll.unref?.()
    })()

    heartbeat = setInterval(() => {
      for (const client of clients) {
        try {
          client.write(': ping\n\n')
        } catch {
          clients.delete(client)
        }
      }
    }, HEARTBEAT_MS)
    heartbeat.unref?.()

    return () => {
      disposed = true
      if (debounce) clearTimeout(debounce)
      if (poll) clearInterval(poll)
      if (heartbeat) clearInterval(heartbeat)
      if (watcher) {
        try {
          watcher.close()
        } catch {
          /* ignore */
        }
      }
      for (const client of clients) {
        try {
          client.end()
        } catch {
          /* ignore */
        }
      }
      clients.clear()
    }
  }, 'freecad-draft: watch')

  // ---- 路由 ---------------------------------------------------------------
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/state`,
        handler: async (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'GET') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          const url = new URL(request.url || '/', 'http://localhost')
          const wanted = String(url.searchParams.get('board') || '')
          await adoptLegacyBoard(root)
          const boards = await listBoards(root)
          const newest = boards.length ? boards[0].key : ''
          const key = wanted && boards.some((entry) => entry.key === wanted) ? wanted : newest
          const menu = await decorate(boards)
          if (!key) {
            return writeJson(response, 200, {
              ok: true,
              empty: true,
              rev: 0,
              board: '',
              boards: [],
              config: { autoOpen: options.autoOpen },
            })
          }
          const dir = dirOf(key)
          const board = await readBoard(dir)
          if (!board) {
            return writeJson(response, 200, {
              ok: true,
              empty: true,
              rev: 0,
              board: key,
              boards: menu,
              config: { autoOpen: options.autoOpen },
            })
          }
          const state = boardState(board, boardPaths(dir), await listRevisions(dir, 12))
          state.board = key
          state.boards = menu
          state.config = { autoOpen: options.autoOpen }
          return writeJson(response, 200, state)
        },
      }),
    'freecad-draft: state route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/worker.js`,
        handler: async (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'GET') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          // 渲染 Worker 的源码：由 build.mjs 从 core.js 生成，改了内核跑一次 node build.mjs 就生效。
          let text
          try {
            text = await fs.readFile(WORKER_FILE, 'utf8')
          } catch {
            return writeJson(response, 404, { ok: false, message: 'missing worker.js' })
          }
          response.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store',
          })
          return response.end(text)
        },
      }),
    'freecad-draft: worker route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/events`,
        handler: (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'GET') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          response.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          })
          response.write('retry: 1500\n\n')
          response.write('event: rev\ndata: {}\n\n')
          clients.add(response)
          const drop = () => clients.delete(response)
          request.on('close', drop)
          request.on('aborted', drop)
        },
      }),
    'freecad-draft: events route',
  )

  // 删掉一块板：右栏那个列表要能删。删的是整个 boards/<会话键>/（current.json
  // 和全部历史版本），不是只删最新一版——用户说「删除」指的是这块草稿没了。
  // 会话本身不动：板子和对话是两件事，删板不该连带把聊天记录也删了。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/remove`,
        handler: async (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'POST') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          let body = ''
          for await (const chunk of request) {
            body += chunk
            if (body.length > 8192) return writeJson(response, 413, { ok: false, message: 'body too large' })
          }
          let wanted = ''
          try {
            wanted = String((JSON.parse(body || '{}') || {}).board || '')
          } catch {
            wanted = ''
          }
          if (!wanted) return writeJson(response, 400, { ok: false, message: '没有指定是哪一块板' })
          // 只允许删 boards/ 底下真实存在的那一间：key 是从目录名读回来的，
          // 不让调用方用 ../ 之类的东西把删除指到别处去。
          const boards = await listBoards(root)
          const target = boards.find((entry) => entry.key === wanted)
          if (!target) return writeJson(response, 404, { ok: false, message: '没有这块草稿' })
          try {
            await fs.rm(dirOf(target.key), { recursive: true, force: true })
          } catch (error) {
            return writeJson(response, 500, { ok: false, message: `删不掉：${error.message}` })
          }
          // 删的要是当前钉住的那块，客户端那边会自己退回最新一块
          // （selectBoard 的注释说过：钉住的板没了不清记忆，宁可先退回）。
          await reload(true)
          return writeJson(response, 200, { ok: true, board: target.key })
        },
      }),
    'freecad-draft: remove route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/board`,
        handler: async (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'GET') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          const url = new URL(request.url || '/', 'http://localhost')
          const key = String(url.searchParams.get('board') || '')
          const requested = Number(url.searchParams.get('rev'))
          if (!key) return writeJson(response, 400, { ok: false, message: '没有指定是哪一块板' })
          const board = Number.isInteger(requested) && requested > 0 ? await readRevision(dirOf(key), requested) : null
          if (!board) return writeJson(response, 404, { ok: false, message: '没有这一版' })
          // 回看某一版时**要把那一版的调度一起带上**。
          //
          // 否则翻到 rev 3 却在看 rev 12 的断点：画面是旧的、读数是最新的，
          // 两者不属于同一修订。用户要的是「画面/读数/交付物属同一修订」，
          // 而那不只是「画得对」——读数也得是那一版算出来的。
          //
          // 算不出来就**不带**（`schedule: null`），不要拿最新版的顶上去：
          // 一块回看用的旧板和一条不属于它的建议放在一起，比空白更坏。
          const schedule = scheduleOf(board, null)
          return writeJson(response, 200, { ...board, schedule: schedule === SCHEDULE_UNSET || !schedule ? null : schedule })
        },
      }),
    'freecad-draft: board route',
  )

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/image`,
        handler: async (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'GET') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          const url = new URL(request.url || '/', 'http://localhost')
          const key = String(url.searchParams.get('board') || '')
          const requested = Number(url.searchParams.get('rev'))
          let dir = ''
          let rev = 0
          if (key) {
            dir = dirOf(key)
            rev = Number.isInteger(requested) && requested > 0 ? requested : 0
            if (!rev) {
              const board = await readBoard(dir)
              rev = board && Number.isInteger(board.rev) ? board.rev : 0
            }
          } else {
            // 没指定板就用最新的那块（老链接/直接开图都还能用）。
            const boards = await listBoards(root)
            if (boards.length) {
              dir = dirOf(boards[0].key)
              rev = boards[0].rev
            }
          }
          if (!dir || !rev) return writeJson(response, 404, { ok: false, message: '还没有草稿' })
          try {
            const png = await fs.readFile(path.join(boardPaths(dir).render, `rev-${rev}.png`))
            response.writeHead(200, {
              'content-type': 'image/png',
              'cache-control': 'public, max-age=31536000, immutable',
              'content-length': png.length,
            })
            response.end(png)
          } catch {
            writeJson(response, 404, { ok: false, message: `没有 rev ${rev} 的渲染图` })
          }
        },
      }),
    'freecad-draft: image route',
  )

  // 右栏报「用户在看什么」：钉住哪块板、藏了哪些层/分类、选中了哪几件、什么视角。
  //
  // 为什么是浏览器主动 POST 而不是 Host 主动问：这些状态全在浏览器里
  // （localStorage + React state），Host 侧一个字都看不见。POST 上来落成
  // `$DSH_HOME/draft/gaze.json`，工具的提示词那一跳再去读——
  // 插件的两个 Cordis 行（全局行的画板 / 预设行的工具）不是一个实例，
  // 落盘是它们之间唯一可靠的交接面。详见 gaze.js 顶上那段。
  //
  // 这份数据**不写进板**：板是设计内容，会跟着 `.draftboard` 出门；
  // 「这台机器上这个人现在开着面板看哪块」不该跟着走，换个人打开是另一回事。
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: `${ROUTES}/gaze`,
        handler: async (request, response) => {
          if (hostRejection(ctx, request) !== undefined) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (!isTrusted(request)) return writeJson(response, 403, { ok: false, message: 'forbidden' })
          if (request.method !== 'POST') return writeJson(response, 405, { ok: false, message: 'method not allowed' })
          let body = ''
          for await (const chunk of request) {
            body += chunk
            if (body.length > 65536) return writeJson(response, 413, { ok: false, message: 'body too large' })
          }
          let raw
          try {
            raw = JSON.parse(body || '{}')
          } catch {
            return writeJson(response, 400, { ok: false, message: 'body 不是 JSON' })
          }
          const gaze = normalizeGaze(raw)
          // 没有 board 字段 = 这条上报本身不成立。**不回 200**：
          // 悄悄收下一条形状不对的上报，等于让「用户在看什么」变成半个真相。
          if (!gaze) return writeJson(response, 400, { ok: false, message: '缺少 board 字段' })
          try {
            await writeGaze(root, gaze)
          } catch (error) {
            return writeJson(response, 500, { ok: false, message: `存不下来：${error.message}` })
          }
          return writeJson(response, 200, { ok: true })
        },
      }),
    'freecad-draft: gaze route',
  )
}
