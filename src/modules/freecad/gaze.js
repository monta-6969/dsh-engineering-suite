/**
 * 目光所及：**用户此刻在看哪一块板、藏了什么、选中了哪一件**。
 *
 * 为什么要有这个模块。
 *
 * 用户的原话是「当我这样打开草稿板同时和 ta 说话时，它的上下文要感知到我在看的项目」，
 * 后面补了两条：「我隐藏和展示的部件分类」「我点中的部件」。
 *
 * 截图里的现场很能说明问题：右栏明明开着 164 件的《竹管四刀分瓣机》，模型回复说
 * 「当前草稿板是空的 —— 这个会话里还没有加载或画出任何东西」，还建议用户
 * 「把文件名告诉我，我 @ 引入进来」。**用户就看着那张图，模型却说板是空的。**
 * 这不是模型笨：右栏那份状态从来没有一条路通向模型。面板是只写不读的。
 *
 * ## 为什么不能直接跑在浏览器里读
 *
 * 面板状态（钉住哪块板、隐藏了哪些层、选中哪件）全在浏览器的 localStorage /
 * React state 里，Host 侧看不见。所以链路是**两跳**：
 *
 *   浏览器（点选/隐藏/换板）──POST /gaze──→ Host（落盘 gaze.json）
 *                                              ↓
 *                                     systemPrompt.context() 每轮组装时读
 *
 * 落盘而不是放内存：`ctx.get('systemPrompt')` 注册的 context 是**每轮重新求值**的，
 * 而插件的 tools 半边和画板半边是**两个 Cordis 行**（preset 行 / 全局行），
 * 它们不是同一个模块实例。落盘是这两跳之间唯一可靠的交接面。
 *
 * ## 这一路最容易犯的错：把「取不到」当成「用户没在看」
 *
 * 用户开着一块板，而浏览器还没上报过（刚刷新、刚装插件、面板没挂载）——
 * 这时候如果写「用户当前没有在看任何草稿」，模型就会当着用户的面说「板是空的」，
 * 而这正是这一轮要修的那个 bug 的**镜像**。
 *
 * 所以这里分三种状态，**不许合并**：
 *
 *   `absent`    从来没收到过上报 —— 只能说「不知道」，不能说「没有」
 *   `empty`     收到过上报，明确说了「我这边没打开任何板」（面板没开 / 空会话）
 *   `watching`  收到过上报，正在看某一块
 *
 * 老 `.draftboard` 一句话都没提这件事，所以「不知道」不能算错；但把「不知道」
 * 说成「没有」就是在编。
 */

import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { ROLES, ROLE_KEYS, roleKey, shapeLabel } from './core.js'

/** 浏览器多久不上报就算「这边已经关了」。比心跳宽一点，别让一次卡顿就判成关掉。 */
export const GAZE_STALE_MS = 120000

/** 一次最多记多少个被藏起来的分类键（整层 + 分类）。单件选中另算，不限。 */
export const GAZE_MAX_HIDDEN = 200

/** 一次最多记多少件被选中的件。按住 Ctrl 一框选可能几十件，但板也就百来件。 */
export const GAZE_MAX_PICKED = 64

export function gazePath(root) {
  return path.join(root, 'gaze.json')
}

/**
 * 归一化浏览器上报的那一份。
 *
 * 只收认识的字段，其余丢掉：这是从浏览器来的输入，别把 localStorage 里手改出来的
 * 任意对象原样转发给模型。
 *
 * 返回 `null` 表示**这条上报本身不成立**（没有 board 字段），不是「用户没在看」——
 * 那个是 `{ watching: null }`（`empty` 状态），显式的。
 */
export function normalizeGaze(raw, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  if (!raw || typeof raw !== 'object') return null

  // 「面板关了」是**显式**的一条，和「面板开着但没打开板」不是一回事：
  //
  //   关闭  → 用户根本不在看草稿，这一轮**不必提高见**，说了就是噪声
  //   空面板 → 用户正对着一个空白面板在问话，模型**必须**知道，否则会
  //            把「我屏幕上啥都没有」当成「板上啥都没有」
  //
  // 上一次把这两种合并成一个 `board: ''`，结果关掉页面之后模型仍然被告知
  // 「用户打开着草稿面板」，只是里面没板——多出来一句没用的提示。
  if (raw.closed === true) {
    return { closed: true, board: '', sessionId: '', view: '', explode: false, hidden: [], picked: [], at: new Date(now).toISOString(), atMs: now, rev: 0 }
  }

  // `board: ''` / `null` 是**有意义的**：面板开着但没打开任何板（空会话/刚开）。
  // 所以用 `in` 判断字段在不在，而不是看它真不真。
  if (!('board' in raw)) return null
  const boardKey = typeof raw.board === 'string' ? raw.board.trim() : ''

  const hiddenRaw = Array.isArray(raw.hidden) ? raw.hidden : []
  const hidden = []
  for (const value of hiddenRaw) {
    const key = typeof value === 'string' ? value.trim() : ''
    // 只收 hideRoles 认的三种写法：`drive` / `drive:gear` / `p42`。
    // 不认的直接丢——一个乱码键在面板上什么都不代表，转发给模型只会让它猜。
    if (!key || key.length > 64) continue
    if (hidden.includes(key)) continue
    hidden.push(key)
    if (hidden.length >= GAZE_MAX_HIDDEN) break
  }

  const pickedRaw = Array.isArray(raw.picked) ? raw.picked : []
  const picked = []
  for (const value of pickedRaw) {
    const id = typeof value === 'string' ? value.trim() : ''
    if (!id || id.length > 64) continue
    if (picked.includes(id)) continue
    picked.push(id)
    if (picked.length >= GAZE_MAX_PICKED) break
  }

  // 视角和爆炸是「我在从哪儿看」，不是「我在关注什么」——但用户明确要了这两项。
  // 视角只认那几个已知值：认不出来就当没给，别把随便一个字符串当视角报给模型。
  const view = ['iso', 'front', 'side', 'top', 'custom'].includes(raw.view) ? raw.view : ''
  return {
    board: boardKey,
    // 这块板**属于哪个会话**：右栏是全局的，用户可能正看着别的对话的板。
    // 没有它，模型只知道「有一块板叫 xxx」，说不出「那不是你这个对话的板」。
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId.trim().slice(0, 128) : '',
    view,
    explode: raw.explode === true,
    hidden,
    picked,
    at: new Date(now).toISOString(),
    atMs: now,
    // 用户手上是不是**这一版**。多开窗口 / 翻历史版本时会不一样，
    // 而「他看着 rev 12、我改的是 rev 15」是必须说出来的。
    rev: Number.isFinite(Number(raw.rev)) ? Number(raw.rev) : 0,
  }
}

/**
 * 把一份新上报并进已存的：**后到的整份覆盖**。
 *
 * 这里和 R12 的 `mergePrompts` 恰好相反，理由是两边的东西不同：
 * 提示词是「用户说过的话」，说过就不会变，所以要只增不改；
 * 而目光是「此刻在看什么」，下一秒就可能变，旧的那份**就是过期的**。
 * 用增量合并去处理一个状态量，只会得到一个谁都不认识的混合态。
 */
export function withGaze(previous, incoming) {
  const before = previous && typeof previous === 'object' ? previous : {}
  const next = incoming && typeof incoming === 'object' ? incoming : null
  if (!next) return before
  return next
}

/** 读回上一次上报。文件不存在 = `null`（**不是**「用户没在看」，那个有显式记录）。 */
export async function readGaze(root) {
  try {
    const text = await fs.readFile(gazePath(root), 'utf8')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return parsed
    return null
  } catch {
    return null
  }
}

/**
 * 同步版：提示词组装那一跳**必须**用它。
 *
 * 为什么不能用上面那个 `async`：`systemPrompt.context()` 的 `text` 允许是函数，
 * 但那个函数是**同步调用**的（DSH 里 `resolveContext` 直接 `entry.text(context)`），
 * 返回 Promise 的话渲染出来就是字面的 `[object Promise]` —— 一个字符串，
 * 不报错、不抛异常，只是每轮系统提示词里多一行乱码。
 * 这种错最难查：没有任何一处报错，只是模型永远收不到那段话。
 *
 * 用同步读是安全的：这个文件只有几 KB，而且它就在本机的 `$DSH_HOME/draft/` 下。
 */
export function readGazeSync(root) {
  try {
    const text = readFileSync(gazePath(root), 'utf8')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') return parsed
    return null
  } catch {
    return null
  }
}

/**
 * 写一份上报（原子写：先写临时文件再改名）。
 *
 * 为什么非原子不可：这个文件会被**每轮提示词组装**读到，而组装可能正好撞上写入。
 * 半截 JSON 读出来是 `null`，`null` 又被当成「没上报过」，于是模型这一轮
 * 就不知道用户在看的什么——一次撕裂换一次失忆，不值得。
 *
 * ## 两处实测撞出来的坑
 *
 * ① 临时文件名必须**唯一**。第一版写成 `${pid}.${Date.now()}.tmp`，
 *    并发写 30 次时同一毫秒里几个写入拿到**同一个**临时名：一个改名走了，
 *    其余全部 ENOENT。加了自增序号 + 随机后缀才修掉。
 *
 * ② 光有唯一临时名**还不够**：Windows 上对同一个目标并发 `rename` 会直接
 *    EPERM（`operation not permitted`），不是「后一个赢」。实测 30 个并发写里
 *    有十几个抛 EPERM。所以还要串行化——只让一个写在飞，后面的排在它后面。
 *
 *    串行化不损失什么：上报本来就是「状态量覆盖状态量」，中间那几份旧状态
 *    没有任何意义，排队写下去，最后留在盘上的就是最后一份。
 */
let gazeQueue = Promise.resolve()
let gazeTempSeq = 0

/**
 * 改名的重试：Windows 上「目标文件正被别人打开」时 `rename` 会直接 EPERM。
 *
 * 实测：一边每轮同步读这个文件、一边并发写 30 次，能稳定复现
 * `EPERM: operation not permitted, rename`。这不是路径写错、也不是权限问题——
 * 是 Windows 的文件语义：目标被打开着（哪怕对方只是读一下就关）时不许覆盖。
 *
 * POSIX 上不会发生这件事，但插件的用户几乎都在 Windows 上，所以必须处理。
 * 读那一侧只开一瞬间（`readFileSync` 读完就关），所以退避几毫秒重试就够了；
 * 试满还是不行才把错误抛出去——**静静放弃会让这份状态停在上一次**，
 * 那比抛错更难查。
 */
async function renameWithRetry(from, to) {
  const delays = [0, 2, 5, 12, 30, 60]
  let last
  for (const delay of delays) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      if (error && (error.code === 'EPERM' || error.code === 'EBUSY' || error.code === 'EACCES')) {
        last = error
        continue
      }
      throw error
    }
  }
  // 实在改不过去：把临时文件收掉再抛，别在 boards/ 里留一地 .tmp。
  await fs.unlink(from).catch(() => {})
  throw last
}

export async function writeGaze(root, gaze) {
  const task = async () => {
    await fs.mkdir(root, { recursive: true }).catch(() => {})
    const target = gazePath(root)
    gazeTempSeq += 1
    const temp = `${target}.${process.pid}.${gazeTempSeq}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await fs.writeFile(temp, JSON.stringify(gaze), 'utf8')
    await renameWithRetry(temp, target)
  }
  // 接在上一写后面，无论它成功还是失败（失败也要放行，不然一次写坏就把队列焊死了）。
  const next = gazeQueue.then(task, task)
  gazeQueue = next.catch(() => {})
  return next
}

/** 三态里的另两种，和 `watching` 一起构成 `gazeState` 的返回值。 */
export const GAZE_ABSENT = Symbol('gaze-absent')

/**
 * 「这一轮不必说话」在**提示词那一跳**该返回的东西：空字符串。
 *
 * 为什么不是 `null`——这是线上事故，不是洁癖：
 *
 * DSH 的 `renderContextSections` 长这样（app.asar 里就这几行）：
 *
 *     assembly.contexts.map((context) => ({
 *       name: context.name,
 *       text: context.interpolate === false
 *         ? context.text
 *         : interpolate(context, assembly.variables, 'context'),
 *     })).filter((section) => section.text.length > 0)
 *
 * 里面**没有 null 检查**：`interpolate` 第一句就是 `text.indexOf('{{')`，
 * 后面还有 `section.text.length`。任何一个 context 的 text 返回 `null`，
 * 整个组装就抛 `Cannot read properties of null (reading 'indexOf')`。
 *
 * 实测后果：整个会话**每发一条消息就报错一次**，turn 15ms 内结束，
 * 一个字都发不出去；而设置里一切正常、板也画得出来。
 * 空字符串就不一样：`interpolate('')` 正常返回 `''`，
 * `filter(length > 0)` 把它筛掉——**效果和「不说话」一模一样**。
 */
export const GAZE_SILENT = ''

/**
 * 一份 gaze 记录 → 这一轮该跟模型说的话；`null` 表示**这一轮不必说话**。
 *
 * 返回 `null` 的两种情况要分清（判定在 `gazeState` 里做）：
 *   · 从来没收到过上报（`GAZE_ABSENT`）—— 说了就是编，所以不说
 *   · 上报太旧（浏览器关了）—— 说了就是拿旧状态当现状
 */
export function gazeText(state, options) {
  if (!state || state === GAZE_ABSENT) return null
  const opts = options && typeof options === 'object' ? options : {}
  const myKey = typeof opts.myKey === 'string' ? opts.myKey : ''
  const lines = []

  // 面板关着：用户没在看草稿。这一轮不提这件事。
  // 说了只会让模型以为「用户正在看什么」是个需要处理的输入。
  if (state.closed === true) return null

  if (!state.board) {
    // 面板开着但没打开任何板。这句话**必须说**，因为用户很可能正对着一个
    // 显示「还没有草稿」的面板在问「你画的是什么」。
    lines.push('用户在右栏打开着草稿面板，但**没有打开任何一块板**（面板是空的）。')
    return lines.join('\n')
  }

  const mine = myKey && state.board === myKey
  if (mine) {
    lines.push(`用户正在右栏看**这块板**（rev ${state.rev || '?'}）。`)
  } else if (opts.unknownSelf) {
    // 连「我自己是哪块板」都不知道（拿不到会话身份）：
    // 这时候既不能说「就是这块」，也不能说「不是这块」——两句话都是在编。
    lines.push(
      `用户右栏看的是这块板（${state.board}，会话 ${state.sessionId || '未知'}）。`
        + '程序拿不到本次会话的身份，**没法确认它是不是你正在写的这块**——'
        + `要用它上面的话之前先说清你在做哪块板；若确定要读写右栏这块板，可传 board:"${state.board}"。`,
    )
  } else {
    // 这一条是这一轮的重点之一。
    //
    // 右栏是**全局**的：所有对话共用「钉住哪块板」这一个状态。于是你在 A 对话里
    // 完全可能看着 B 对话的板。此时 A 的模型如果不知道这件事，就会做两件坏事之一：
    // 把 B 板上的东西当成自己的（改错板），或者根本没发现用户在指 B 板上的东西。
    //
    // 指引必须**可行**：这里原来写的是「先问清，或者用 draft_import 读他给的文件」，
    // 两条都是死路——用户刚打完一句「修复bug」就被连着追问三次（真机 session-e68a5844），
    // 而 draft_import 只认 STL/OBJ/GLB 这类网格，喂它一个 .draftboard 会
    // 「认不出这是什么格式」。正确的做法是读和改都在相应工具里直接带 board 这个键。
    lines.push(
      `用户右栏看的是**另一块板**（${state.board}，会话 ${state.sessionId || '未知'}），不是这一块。`
        + `他说的「这个」「这件」多半指的是那一块。要读或改它：在 draft_peek / draft_patch / draft / draft_design / draft_probe / draft_check 等工具上直接传 board:"${state.board}"`
        + '（不传 board 默认只操作本会话自己的板）——'
        + '**别问他那是哪块板，也别让他导出文件**，这个键就是跨会话读写它所需要的全部信息。',
    )
  }

  const viewLabel = { iso: '等轴', front: '正视', side: '侧视', top: '俯视', custom: '自定义' }[state.view]
  const bits = []
  if (viewLabel) bits.push(viewLabel)
  if (state.explode) bits.push('已爆炸')
  if (bits.length) lines.push(`看的视角：${bits.join('、')}。`)

  // 隐藏：这是用户明确点名的需求之一。
  //
  // 关键是把「藏了什么东西」翻成**人能读的说法**，而不是把内部键原样转过去。
  // `drive:gear` 对模型是黑话（它得先去猜这套编码规则），`传动里的齿轮` 才是
  // 能用来推理的信息。翻译用 core 里的同一份表（ROLES / shapeLabel），
  // 不在这里手抄——手抄的层名表一定会和板上新增的层分家。
  if (Array.isArray(state.hidden) && state.hidden.length) {
    const words = state.hidden.map((key) => hiddenWord(key))
    const shown = words.slice(0, 12)
    const rest = words.length - shown.length
    lines.push(
      `他藏起来了：${shown.join('、')}${rest > 0 ? ` 等 ${words.length} 项` : ''}。`
        + '**藏起来不等于板上没有**——别把它当成「这些件被删了」，也别因为看不见就不检查它们。',
    )
  }

  // 点选：用户原话里要的第二条。
  if (Array.isArray(state.picked) && state.picked.length) {
    const shown = state.picked.slice(0, 8)
    const rest = state.picked.length - shown.length
    lines.push(
      `他点中了：${shown.join('、')}${rest > 0 ? ` 等 ${state.picked.length} 件` : ''}。`
        + '「这件」「这个」指的就是它——要改尺寸/位置就改它，别猜成别的件。',
    )
  }

  return lines.join('\n')
}

/**
 * 一个隐藏键 → 一句人话。
 *
 * 键的三种写法（见 core 的 hideRoles）：`drive` / `drive:gear` / `p42`。
 * 翻不出来就把原键还回去——**别丢**：丢一个键等于告诉模型「他没藏那个」，
 * 而这正是「取不到被当成没有」的那种错。
 */
export function hiddenWord(key) {
  const text = typeof key === 'string' ? key.trim() : ''
  if (!text) return ''
  const pieces = text.split(':')
  if (pieces.length === 1) {
    const role = roleKey(pieces[0])
    if (role && ROLES[role]) return `整个「${ROLES[role].label}」层`
    return `零件 ${pieces[0]}`
  }
  if (pieces.length === 2) {
    const role = roleKey(pieces[0])
    if (role && ROLES[role]) return `「${ROLES[role].label}」层里的${shapeLabel(pieces[1]) || pieces[1]}`
    return `零件 ${pieces[0]}`
  }
  return `零件 ${pieces[2] || text}`
}

/** 组装那一跳：一份文件 → 三态 + 要说的话。 */
export function gazeOf(record, myKey, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const now = Number.isFinite(opts.now) ? opts.now : Date.now()
  if (!record || typeof record !== 'object') return GAZE_ABSENT
  const atMs = Number(record.atMs)
  // 心跳断了 = 浏览器那边已经不在了。这时候**什么都不说**比说一件上次的事要好：
  // 模型会把「上次在看 X」当成「现在在看 X」，然后对着一个已经关掉的窗口说话。
  if (Number.isFinite(atMs) && now - atMs > GAZE_STALE_MS) return null
  return record
}
