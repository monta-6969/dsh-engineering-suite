// 开工注入：在第一次进入模型之前，把「环境事实、当前页、可用符号、技能清单、下一步」
// 一次性算好塞进去，模型不再自己去试 focus / brief / status / 翻源码。
//
// 为什么放在插件里而不是提示词里：
//   提示词是静态文本，写不出「这台机器现在 EPLAN 通不通、项目叫什么、当前是哪一页」。
//   2026-11-27 那次会话 33 步里有 22 步在查环境（focus 报错 → 绑定丢失 → brief 未就绪
//   → 翻 README/INSTALL/server.mjs/Program.cs → 直连桥接器 install → 才拿到项目），
//   根因就是把「侦察」交给了模型。这里改成插件替它做完。
//
// 注入形态：一条 runtime-context 形式的 user 消息（不是 tool 结果 —— 开局还没有工具调用）。
//   source.kind = 'eplan-bootstrap'，客户端可以据此折叠展示，用户看到的是一张环境卡片，
//   不是一段「伪装成用户说话」的文字。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'eplan-bootstrap'

// 只需要 tools 之外的东西都通过 ctx.get 可选取：拿不到就降级，绝不让预设起不来。
export const inject = ['tools']

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

/** 「常用符号 → 库」短表最多列这么几条：模型要的是「DCP/BP 去哪找」，不是一张长表。 */
const SYMBOL_MAP_LIMIT = 10

/**
 * 除了 manifest 之外，仓库里已经确认过的归属。
 *
 * manifest 只收「图鉴里画过的」几个符号，`DCP` 恰恰不在里面 —— 而 DCP 正是这次踩坑的符号
 * （模型去 GB_symbol 查 DCP，拿到 SYMBOL_NOT_FOUND「库里有相近的名字：RCP」，连查 4 个库）。
 * 这些归属有两处独立记载，采信时为每一条都留了出处：
 *   - knowledge/KNOWLEDGE.md「符号库归属」表：DCP / BP / CO / DC / CDPST 在 SPECIAL
 *   - skills/eplan-symbols/SKILL.md：CO、DCP、DC、BP 不在 GB_symbol（在 SPECIAL）
 * manifest 里的实测行优先（它会覆盖同名的种子），这里只补 manifest 没画过的常用符号。
 */
const SYMBOL_LIBRARY_SEED = [
  { symbol: 'DCP', library: 'SPECIAL' },
  { symbol: 'BP', library: 'SPECIAL' },
  { symbol: 'CO', library: 'SPECIAL' },
  { symbol: 'DC', library: 'SPECIAL' },
  { symbol: 'CDPST', library: 'SPECIAL' },
]

/** 本机固定事实：不依赖 EPLAN 是否可达。 */
function localFacts() {
  const facts = { unit: 'mm', grid: 4 }
  const config = join(process.env.LOCALAPPDATA ?? '', 'eplan-mcp', 'eplan.config.json')
  try {
    if (existsSync(config)) {
      const parsed = JSON.parse(readFileSync(config, 'utf8'))
      // 曾经的字段名是 defaultLibrary，渲染成「默认符号库：GB_symbol」。这句话把「不传
      // library 时工具的落点」说成了「常用符号都在这」：模型照它去 GB_symbol 查 DCP，
      // 拿到 SYMBOL_NOT_FOUND 又连查 4 个库（session-0d24b269）。配置值本身没错，
      // 错的是把它当环境结论 —— 所以改名 configuredLibrary，只在文案里解释「工具默认」。
      if (parsed.symbolLibrary) facts.configuredLibrary = parsed.symbolLibrary
      if (parsed.renderTheme) facts.renderTheme = parsed.renderTheme
    }
  } catch {
    // 配置读不到就用默认值，不影响开工。
  }
  // 符号图鉴：既给「有哪些形状可以看」，也给「这个符号在哪个库」。
  let measured = []
  try {
    const manifest = join(root, 'knowledge', 'symbols', 'manifest.json')
    if (existsSync(manifest)) {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      // manifest 的形状是 { generatedAt, page, paper, pxPerMm, symbols:[{key,library,variant,file,box}] }。
      // 每行的 library 是本机真渲染过的库名 —— 这是仓库里唯一带「符号归属」的事实来源，
      // 比配置里的 symbolLibrary 可靠：配置只说明工具的默认库，不说明符号住在哪。
      const rows = Array.isArray(parsed?.symbols) ? parsed.symbols : []
      facts.symbolGallery = rows
        .map((row) => (typeof row === 'string' ? row : row?.key))
        .filter(Boolean)
        .slice(0, 16)
      measured = rows
        .filter((row) => row !== null && typeof row === 'object')
        .filter((row) => typeof row.key === 'string' && row.key.length > 0)
        .filter((row) => typeof row.library === 'string' && row.library.length > 0)
        .map((row) => ({ symbol: row.key, library: row.library }))
    }
  } catch {
    // 没有图鉴就不提。
  }
  // 实测行覆盖同名的种子；种子补 manifest 没画过的（例如 DCP）。
  const bySymbol = new Map()
  for (const row of [...SYMBOL_LIBRARY_SEED, ...measured]) bySymbol.set(row.symbol, row)
  const merged = [...bySymbol.values()]
    // 只按「SPECIAL 优先」排，其余保持原顺序（Array.sort 是稳定排序）。
    // 比较器必须可传递，所以不写 left/right 互推 -1/1 那种写法。
    .sort((left, right) => Number(right.library === 'SPECIAL') - Number(left.library === 'SPECIAL'))
    .slice(0, SYMBOL_MAP_LIMIT)
  if (merged.length > 0) facts.symbolLibraryMap = merged
  // 「查参数 schema」要读的那个文件。给绝对路径，read 才能一步到位 ——
  // 只说「server/server.mjs」模型还得先猜装在哪。
  try {
    const serverSource = join(root, 'server', 'server.mjs')
    if (existsSync(serverSource)) facts.serverSource = serverSource
  } catch {
    // 路径算不出来就不提，文案会退回相对路径。
  }
  // 只有「怎么画」类技能在这里列；装机/排错那两篇已经并进经验手册，
  // 目录还留在磁盘上只是为了排障时能直接看，不再作为技能加载。
  try {
    const merged = new Set(['eplan-setup', 'eplan-troubleshooting'])
    facts.skillDocs = readdirSync(join(root, 'skills'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => !merged.has(name) && existsSync(join(root, 'skills', name, 'SKILL.md')))
  } catch {
    facts.skillDocs = []
  }
  try {
    facts.knowledgeManual = existsSync(join(root, 'knowledge', 'KNOWLEDGE.md'))
  } catch {
    facts.knowledgeManual = false
  }
  return facts
}

// ── 运行时侦察：能探就探，探不了就明说「未探测」 ───────────────────────────
//
// 这里以前读的是 `tools?.mcp__eplan__workspace` —— 那是死代码，也是「EPLAN 明明
// 就绪却报没就绪」的根因。ctx.tools 是 ToolsService 实例，MCP 工具只以「注册定义」
// 的形式存在于注册表里，读属性永远是 undefined。
//
// 0.3.x 起（升级指南 tool-registry-roots）`ctx.tools.get()/execute()` 只解析「当前
// 根注册表的条目」，而本预设最后一层是 tool-registry-ptc：PTC 根下只有 run_code 是
// 直接可调条目，MCP 绑定只能在程序里调用。于是「注册表里查不到」不再等于「没挂上」，
// 那正是本节要极力避免的假阴性 —— 这种宿主一律报「未探测」（ready:null），让模型
// 自己调一次 workspace({action:"brief"}) 拿真相。
//
// 原生根的宿主仍按老路径侦察（见 @deepseek-ai/dsh-tools 的 index.ts）：
//   get(name, scope)                  -> ToolDefinition | undefined
//   execute({ calls, signal, agent }) -> ToolBatchResult
// 必须传 agent：0.3.x 按 agent 选根，不传就落到「未作用域」的默认根上，查不到预设
// 自己挂的工具。不传 log 就不会写进会话 —— 侦察是我们替模型做的，不该伪装成模型调用。
const BRIEF_TOOL = 'mcp__eplan__workspace'
/** PTC 根下唯一可直接调用的条目；它出现就等于「本作用域用的是 PTC 根」。 */
const RUN_CODE_TOOL = 'run_code'
const PTC_ROOT_REASON =
  '插件没能探测：本预设的根注册表是 PTC（只有 run_code 可直接调用），MCP 工具只在程序里可见，注册表里查不到不等于没挂上。直接调 workspace({action:"brief"}) 即可。'
const BRIEF_TIMEOUT_MS = 15000
const BRIEF_CALL_ID = 'eplan-bootstrap-brief'
// 会话刚开时 MCP 客户端常常比第一步慢几百毫秒到几秒：注册表里暂时没有工具 ≠ 没挂上。
// 2026-11-30 session-47fbd5bc / 73adbb3e：第一步就报 TOOL_NOT_REGISTERED，模型信以为真，
// 转去翻工作区文件、盘符、安装目录找原因。先等一等再下结论。
const MOUNT_WAIT_MS = 5000
const MOUNT_POLL_MS = 400
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 错误对象 → 一行能读的原因。 */
function reasonOf(error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return String(error)
}

/** 从 content 块数组里取第一段文本（MCP 桥的 render 投影就是这个形状）。 */
function firstText(content) {
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      return block.text
    }
  }
  return undefined
}

/**
 * 把一次 brief 的返回解析成对象。
 * 依次试：canonical value 里的 structuredContent → value.content 的文本 → render 后的 content 文本。
 * 解析不出来返回 null（调用方据此报「探测不明」，绝不据此报「没就绪」）。
 */
function parseBriefValue(result) {
  const candidates = []
  const value = result?.value
  if (value !== null && typeof value === 'object') {
    if (value.structuredContent !== null && typeof value.structuredContent === 'object') {
      candidates.push(value.structuredContent)
    }
    const fromValue = firstText(value.content)
    if (typeof fromValue === 'string') candidates.push(fromValue)
  }
  const rendered = firstText(result?.content)
  if (typeof rendered === 'string') candidates.push(rendered)
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') return candidate
    try {
      const parsed = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      // 这个候选不是 JSON，试下一个。
    }
  }
  return null
}

/**
 * 开工侦察：登记表里有没有 EPLAN 工具、调一次 workspace(action="brief") 通不通。
 *
 * 返回的 ready 是三态，不许含糊：
 *   true  —— 调用成功且 EPLAN 说项目已加载，带真实 project / visiblePage / pages / locks
 *   false —— 工具真的不在注册表（MCP 没挂上），或工具在但调用真的失败了（带真实 code）
 *   null  —— 插件这一侧探测不出来（没有 API、超时、返回无法解析）。这不代表 EPLAN 没就绪，
 *            渲染时会明说「未探测」，让模型照常调一次，绝不重演假阴性。
 */
async function runtimeFacts(tools, { agent, mountWaitMs = MOUNT_WAIT_MS } = {}) {
  const get = typeof tools?.get === 'function' ? (name) => tools.get(name, agent) : null
  const execute = typeof tools?.execute === 'function' ? (input) => tools.execute(input) : null
  if (get === null || execute === null) {
    return {
      ready: null,
      reason: '插件没能探测：这版 tools 服务没有 get/execute 方法。这不代表 EPLAN 没就绪，工具照常可用。',
    }
  }

  let definition
  try {
    definition = get(BRIEF_TOOL)
  } catch (error) {
    return {
      ready: null,
      reason: `插件没能探测：读工具注册表时抛错（${reasonOf(error)}）。这不代表 EPLAN 没就绪。`,
    }
  }
  // 2026 审计 C-17.6：PTC 根下 BRIEF_TOOL 永远查不到，以前还要空等 MOUNT_WAIT_MS=5000
  // 才去检查 run_code。先查 run_code：它出现就说明是 PTC 根，立刻报「未探测」（ready:null），
  // 不白等这 5 秒；原生根仍按老路径等 MCP 客户端挂上来。
  const isPtcRoot = () => {
    try {
      return get(RUN_CODE_TOOL) !== undefined
    } catch {
      return false
    }
  }
  if ((definition === undefined || definition === null) && isPtcRoot()) {
    return { ready: null, reason: PTC_ROOT_REASON }
  }
  for (let waited = 0; (definition === undefined || definition === null) && waited < mountWaitMs; waited += MOUNT_POLL_MS) {
    await sleep(MOUNT_POLL_MS)
    try {
      definition = get(BRIEF_TOOL)
    } catch {
      definition = null
    }
  }
  if (definition === undefined || definition === null) {
    // PTC 根下只有 run_code 是直接可调条目，MCP 绑定只在程序里可见：
    // 查不到 ≠ 没挂上，报「未探测」，把判断交给模型那一次真实调用。
    if (isPtcRoot()) {
      return { ready: null, reason: PTC_ROOT_REASON }
    }
    return {
      ready: false,
      code: 'TOOL_NOT_REGISTERED',
      reason: `EPLAN 工具没有挂上（注册表里没有 ${BRIEF_TOOL}，等了 ${Math.round(mountWaitMs / 1000)} 秒，MCP 服务不可用），只能离线查符号与经验。`,
    }
  }

  // 真的分发一次调用。带上超时：MCP 卡住不该把整轮开工拖死。
  //
  // 为什么必须走 tools.execute() 而不是 definition.execute(args, exec)：
  // 分发权在根注册表手里，pipeline / 策略 / 超时都在那条路上；直接调定义会绕过它们。
  // 也不传 log：这次侦察是我们替模型做的，不该进会话。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('brief 超时')), BRIEF_TIMEOUT_MS)
  let batch
  try {
    batch = await execute({
      calls: [
        {
          id: BRIEF_CALL_ID,
          type: 'tool-call',
          name: BRIEF_TOOL,
          arguments: JSON.stringify({ action: 'brief' }),
        },
      ],
      signal: controller.signal,
      ...(agent === undefined ? {} : { agent }),
    })
  } catch (error) {
    return {
      ready: null,
      reason: `插件没能探测：调用没能完成（${reasonOf(error)}）。这不代表 EPLAN 没就绪，照常调 workspace 就行。`,
    }
  } finally {
    clearTimeout(timer)
  }

  const settled = batch?.results?.[0]?.result
  if (settled === undefined || settled === null) {
    return { ready: null, reason: '插件没能探测：执行器没有返回结果。这不代表 EPLAN 没就绪。' }
  }

  if (settled.isError === true) {
    const code = settled.error?.info?.code
    if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH') {
      return {
        ready: null,
        code,
        reason: `插件没能探测：超过 ${BRIEF_TIMEOUT_MS / 1000} 秒没回来，已放弃。这不代表 EPLAN 没就绪，直接调 workspace({action:"brief"}) 即可。`,
      }
    }
    const detail = String(settled.error?.message ?? firstText(settled.content) ?? '未知错误')
    return {
      ready: false,
      code,
      message: detail,
      reason: `EPLAN 工具在注册表里，但这次调用失败了${code ? `（${code}）` : ''}：${detail}`,
    }
  }

  const facts = parseBriefValue(settled)
  if (facts === null) {
    return {
      ready: null,
      reason: '插件没能探测：brief 的内容解析不了。这不代表 EPLAN 没就绪，直接调 workspace({action:"brief"}) 即可。',
    }
  }
  if (facts.ready === true) return facts

  // 调用成功，但 EPLAN 自己说没就绪（例如没开、没加载项目）：这确实是「否」。
  return {
    ...facts,
    ready: false,
    code: facts.code ?? facts.eplan?.code,
    message: facts.message ?? facts.reason ?? facts.eplan?.message,
    reason: facts.reason ?? facts.message ?? facts.eplan?.message ?? 'brief 说还没就绪，但没给原因。',
  }
}

/**
 * 把 locks 渲染成「页名（谁占着）」。
 *
 * 真实 brief 返回的是对象：{"=EB3+ET1/1":{"owner":"mcp:3512","at":"..."}}。
 * 以前只判断 Array.isArray，对象形状永远不渲染，模型因此不知道某页被 lock 着，
 * 会直接上去改。这里以对象为主、兼容将来变回数组。
 */
function renderLocks(locks) {
  if (locks === null || locks === undefined) return []
  if (Array.isArray(locks)) {
    return locks
      .map((entry) => {
        if (typeof entry === 'string') return entry
        if (entry !== null && typeof entry === 'object') {
          const page = entry.page ?? entry.name
          const owner = entry.owner
          if (typeof page === 'string') return owner ? `${page}（owner ${owner}）` : page
        }
        return null
      })
      .filter((row) => typeof row === 'string' && row.length > 0)
  }
  if (typeof locks === 'object') {
    return Object.entries(locks)
      .map(([page, holder]) => {
        if (typeof holder === 'string') return `${page}（${holder}）`
        if (holder !== null && typeof holder === 'object' && holder.owner) return `${page}（owner ${holder.owner}）`
        return page
      })
      .filter((row) => row.length > 0)
  }
  return []
}

/** 一道工序一行，直接把「现在该做什么」写死，不留解释空间。 */
function renderBootstrap(facts, runtime, taskHint) {
  const lines = []
  lines.push('<eplan-bootstrap>')
  lines.push('这条不是用户说的话：是本机在开工前代你查好的环境事实。已经查过了，不要重复查。')
  lines.push('')

  lines.push('## 现在必须做的第一件事')
  if (runtime?.ready === true && runtime?.visiblePage) {
    lines.push(`把绘图板呈现出来：present(page="${runtime.visiblePage}")。`)
    lines.push('它会切到软件内的当前页并出一张渲染图 —— 先看这张图，再决定画什么。')
    lines.push('如果这页不是要画的目标，先 page_create 建新页，再 present 新页。')
  } else if (runtime?.ready === true) {
    lines.push('EPLAN 已就绪但没有可见页：先 list_pages 看现有页，再 present 或 page_create。')
  } else if (runtime?.ready === false) {
    lines.push('EPLAN 还没就绪，先看下面「环境」那几行，按 nextStep 走一步，不要自己去找原因。')
  } else {
    // 探测不明 ≠ 没就绪。让模型自己去调一次，而不是被一句错误结论带着兜圈。
    lines.push('开局先说一句「开工侦察」的结论就好：调一次 workspace({action:"brief"})，')
    lines.push('按它返回的 ready / project / visiblePage 直接干活 —— 不要为了确认环境连着调好几次。')
  }
  lines.push('')

  lines.push('## 环境')
  lines.push(`- 坐标：${facts.unit}，原点在页面左下角，X 向右、Y 向上；元件坐标取 ${facts.grid} mm 的倍数。`)
  // 符号库那行以前是「默认符号库：GB_symbol（换库前先 symbol_catalog search 确认存在）」。
  // 那句话是错误引导：配置里的 symbolLibrary 只说明「不传 library 时工具落在哪」，
  // 不说明符号住在哪。常用小符号 DCP/BP/CO 全在 SPECIAL，模型照那句话去 GB_symbol 查，
  // 拿到 SYMBOL_NOT_FOUND 再连查 4 个库。现在改成「归属表 + 查法」，不给强断言。
  const libraryMap = Array.isArray(facts.symbolLibraryMap) ? facts.symbolLibraryMap : []
  if (libraryMap.length > 0) {
    const rows = libraryMap.map((row) => `${row.symbol}→${row.library}`).join(' ')
    lines.push(`- 符号住哪个库（本机实测过，别猜）：${rows}。`)
    lines.push('  - 表里没有的符号：symbol_catalog{action:"visual", symbols:[...]} 画出来认（不传 library 时工具按默认库找，找不到就换库再查，别只在一个库里反复搜）。')
  } else if (facts.configuredLibrary) {
    // 拿不到归属表就别硬编一张：只陈述「配置里是什么」，并明说它不代表符号归属。
    lines.push(`- 符号库：配置里的默认库是 ${facts.configuredLibrary}，但那只决定「不传 library 时工具落在哪个库」，不代表符号都在这。`)
    lines.push('  - 常用的小符号 DCP / BP / CO / TOUL 通常在 SPECIAL，不在 GB_symbol；查不到先换库，别只在一个库里反复搜。')
  } else {
    lines.push('- 符号库：常用的小符号 DCP / BP / CO / TOUL 通常在 SPECIAL，不在 GB_symbol；')
    lines.push('  查不到先换库（SPECIAL ↔ GB_symbol），换完还没有才说明真没有。')
  }
  lines.push(`- EPLAN 就绪：${runtime?.ready === true ? '是' : runtime?.ready === false ? '否' : '未探测（不代表没就绪）'}`)
  if (runtime?.project) lines.push(`- 当前项目：${runtime.project}${runtime.pageCount != null ? `（${runtime.pageCount} 页）` : ''}`)
  if (runtime?.visiblePage) lines.push(`- 界面上那一页：${runtime.visiblePage}`)
  if (Array.isArray(runtime?.pages) && runtime.pages.length > 0) {
    lines.push(`- 页清单：${runtime.pages.slice(0, 40).join('、')}${runtime.pages.length > 40 ? ` …共 ${runtime.pages.length} 页` : ''}`)
  }
  const locked = renderLocks(runtime?.locks)
  if (locked.length > 0) {
    lines.push(`- 被占用的页（别动）：${locked.join('、')}`)
  }
  if (typeof runtime?.readOnly === 'boolean') lines.push(`- 项目只读：${runtime.readOnly ? '是（只能看，不能写）' : '否'}`)
  if (Array.isArray(runtime?.eplanProcesses) && runtime.eplanProcesses.length > 1) {
    lines.push(`- 本机有 ${runtime.eplanProcesses.length} 个 EPLAN 在跑（pid ${runtime.eplanProcesses.join('、')}），只连其中一个。`)
  }
  if (runtime?.ready === false) {
    lines.push(`- 没就绪的原因：${runtime?.message ?? runtime?.reason ?? '未知'}`)
    if (runtime?.code) lines.push(`- 错误码：${runtime.code}`)
    if (runtime?.code === 'TOOL_NOT_REGISTERED') {
      // 2026-11-30 session-47fbd5bc：就因为这一行「没挂上」，模型去读 AGENTS.md / README / 项目索引、
      // 列盘符、翻安装目录。工具多半只是晚一步挂上：再调一次就知道，不值得侦察。
      lines.push('  - 这多半只是会话刚开、MCP 还在连：直接再调一次 workspace({action:"brief"})，通了就照常干活；连着两次都不通才是 MCP 没起。')
      lines.push('  - 不要为此翻工作区文件、盘符、安装目录或 README：EPLAN 的状态只从 EPLAN 工具和 handbook 来。')
    }
    if (Array.isArray(runtime?.nextSteps)) {
      for (const step of runtime.nextSteps.slice(0, 4)) lines.push(`  - ${step}`)
    }
    if (runtime?.doNotRetry) lines.push(`  - ${runtime.doNotRetry}`)
  } else if (runtime?.ready !== true) {
    lines.push(`- 插件没探到的原因：${runtime?.reason ?? '未知'} —— EPLAN 可能完全是好的。`)
  }
  lines.push('')

  lines.push('## 手上有哪些东西')
  if (Array.isArray(facts.skillDocs) && facts.skillDocs.length > 0) {
    lines.push(`- 技能（整篇读，照着做）：${facts.skillDocs.join('、')} —— 用 skill(name) 加载。`)
  }
  if (facts.knowledgeManual) {
    lines.push('- 经验手册：handbook(action="search", query=...)。任何不认识的错误码、卡住、画出来不对，先查它。')
  }
  if (Array.isArray(facts.symbolGallery) && facts.symbolGallery.length > 0) {
    lines.push(`- 符号图鉴（EPLAN 真渲染）：${facts.symbolGallery.join('、')} —— 要看形状用 symbol_catalog visual{symbols:[...]} 一次出图。`)
  }
  lines.push('- 常用元件引脚在 symbol_catalog action="pins" 里，一次查一批，不要逐个试。')
  lines.push('')

  if (taskHint) {
    lines.push('## 这次的活儿')
    lines.push(taskHint)
    lines.push('')
  }

  lines.push('## 不要做的事')
  lines.push('- 不要再调 focus / brief / status 确认环境：上面就是全部答案。')
  // 这条以前是「不要读源码或说明文件找原因」—— 一刀切，把唯一可靠的查证途径也堵死了。
  // 模型要知道 insert_symbol 的 insert 接受哪些字段，handbook 里查不到（connectionPoint 零命中），
  // 又不敢读源码，只好传空参数试探（8 次报错里 5 次是这个原因）。现在分成两件事讲清楚：
  // 「查环境」不许读源码，「查参数 schema」鼓励读源码。
  lines.push('- 不要读源码查环境：就绪状态、项目、页、符号库上面都给了，翻代码只会更慢。')
  lines.push('- 不要翻工作区里的文件找 EPLAN 的信息：AGENTS.md / README / 规范 / 索引 / 别的项目的目录都不是来源。要找项目只看 brief 给的项目目录及其上一级，找不到就问用户要路径，不要全盘搜 .elk。')
  // 2026-11-30 session-47fbd5bc 第二轮：用户说「同时还出现了试图查找已有文件的偷懒行为」。
  // 当时用户要 JQR2623，本机只有别的项目 —— 模型没有从零建，而是列盘符、全盘搜 .elk、
  // 翻回收站 $I/$R 指针、扒 .edb 里的导出图，想找一份现成的照着抄，花了 3 分钟 0 张图。
  // 缺页就是缺页：要么建页，要么问用户，不要去找现成的替身。
  lines.push('- 用户要的页本机没有，就 page_create 建出来（或问用户要路径），不要去找替代品：不要列盘符、不要全盘搜 .elk / .edb、不要翻回收站、不要从别的项目的导出图里找「差不多的那一页」照着抄。')
  if (facts.serverSource) {
    lines.push(`- 但要知道某个工具接受哪些参数，先 handbook(action="search")；查不到就直接 read ${facts.serverSource} 里的 schema 定义 —— 那比传空参数试错快得多。`)
  } else {
    lines.push('- 但要知道某个工具接受哪些参数，先 handbook(action="search")；查不到就直接 read server/server.mjs 里的 schema 定义 —— 那比传空参数试错快得多。')
  }
  lines.push('- 不要用传空参数 / 省略必填项的方式试探 schema：报错只说缺哪个，不会告诉你完整字段。')
  lines.push('- 不要在同一步里连开多个页面：先画一页，present 这一页，再画下一页。')
  // 2026-11-30 session-47fbd5bc：13 次 run_code 异常里有 9 次是语法/类型错（`: any`、
  // `const a=await f(), b=await g(),` 这种一行两个声明的写法在 ts 解析器里直接崩），
  // 另有 3 次是它自己用 PowerShell / System.Drawing 裁图，扩展名和内容对不上、路径也没生成。
  // 两件事写一句话：脚本是纯 JS，别加类型注解；要量尺寸/裁图有现成的工具。
  lines.push('- run_code 里是纯 JS，不要写类型注解（`: any`、`as X`）和一行多声明；要看图量尺寸用 page_inspect / measure，不要自己调 PowerShell 或 System.Drawing 造图片。')
  lines.push('</eplan-bootstrap>')
  return lines.join('\n')
}

/**
 * 用户这一轮发的是什么：录屏还是参考图 —— 有就说明这是「照着画」的活儿。
 *
 * 这里跑在 video-digest 注入摘要之前（bootstrap 在它内层），看到的是用户原话：
 * 所以认的是 @ 出来的视频路径和视频附件块，而不是摘要消息本身。
 */
function taskHintOf(messages) {
  const list = Array.isArray(messages) ? messages : []
  const text = list
    .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
    .filter((block) => block?.type === 'text')
    .map((block) => String(block.text ?? ''))
    .join('\n')
  const videos = new Set()
  let attachedImage = false
  for (const message of list) {
    if (message?.source?.kind === 'video-digest') videos.add('digest')
    for (const block of (Array.isArray(message?.content) ? message.content : [])) {
      if (block?.type === 'file' && /\.(mp4|mkv|mov|avi|wmv|flv|webm|m4v|mpe?g|ts)$/i.test(String(block.attachment?.name ?? ''))) {
        videos.add(String(block.attachment.name).toLowerCase())
      }
      if (block?.type === 'image') attachedImage = true
    }
  }
  for (const match of text.matchAll(/[A-Za-z]:[\\/][^\r\n"'<>|]*?\.(?:mp4|mkv|mov|avi|wmv|flv|webm|m4v|mpe?g|ts)\b/gi)) {
    videos.add(match[0].toLowerCase())
  }
  if (/<video-digest>/.test(text)) videos.add('tag')
  if (videos.size > 0) {
    const count = videos.size
    // 别把「一定讲解文字」说死：本机转写引擎可能没就绪（2026-11-30 实测），
    // 摘要里那条会是「讲解：失败」，模型信了这句话就会去找声音、找别的转写工具。
    const what = count > 1
      ? `用户发了 ${count} 段录屏，每段都附了摘要（阶段划分 + 部分阶段的整页图 + 讲解原文，讲解拿不到时摘要会写明原因）；图片额度有限，有的阶段图可能没附上`
      : '用户发了一段录屏，摘要已随消息附上（阶段 + 每阶段一张整页图 + 讲解原文，讲解拿不到时摘要会写明原因）'
    return `${what}。先读摘要里的阶段与讲解，再动手。`
  }
  if (attachedImage || /\.(png|jpe?g|webp|bmp)\b/i.test(text)) {
    return '用户给了参考图：先拆单元表（一行一个器件），再画。'
  }
  return null
}

export function apply(ctx) {
  const facts = localFacts()
  /** sessionId → 已经注入过，避免每一步都塞一遍。 */
  const bootstrapped = new Set()
  /** sessionId → 同一轮里只真正查一次 brief。 */
  const inflight = new Map()

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision

    const agent = payload?.agent
    const key = String(agent?.session?.id ?? 'unknown')
    if (bootstrapped.has(key)) return decision
    // 先占位再侦察：同一个会话两个 pre-step 并发时，第二个不再重复注入一份。
    bootstrapped.add(key)

    let runtime
    try {
      runtime = inflight.get(key) ?? runtimeFacts(ctx.tools, { agent })
      inflight.set(key, runtime)
      runtime = await runtime
    } catch (error) {
      // 侦察自己崩了，只说明「没探到」，不能让模型以为 EPLAN 挂了。
      runtime = { ready: null, reason: `插件没能探测：${reasonOf(error)}。这不代表 EPLAN 没就绪。` }
    } finally {
      inflight.delete(key)
    }

    try {
      const text = renderBootstrap(facts, runtime, taskHintOf(decision.messages))
      return {
        ...decision,
        messages: [
          ...decision.messages,
          {
            // 2026-11-30：注入的 user 消息必须带非空 id。不带的话会话能跑完，但日志落盘后
            // 重开会话时 validateSurfaceLog 报 `session event at seq N lacks an identified
            // message`，整条会话变成「历史加载失败」—— 界面上一片空白。三个注入点都得带。
            id: `eplan-bootstrap-${key}-${Date.now().toString(36)}`,
            role: 'user',
            source: { kind: 'eplan-bootstrap', form: 'snapshot' },
            content: [{ type: 'text', text }],
          },
        ],
      }
    } catch (error) {
      // 渲染自己崩了就放开占位，下一步还能再试。
      bootstrapped.delete(key)
      throw error
    }
  }, { prepend: true })
}

/** 测试用：渲染器是纯函数，直接喂假事实就能验；runtimeFacts 喂假 tools 就能验四分支。 */
export const __testing = { renderBootstrap, localFacts, taskHintOf, runtimeFacts, renderLocks }
