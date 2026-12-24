// 开工侦察：走工具注册表的真实分发路径，四个分支都不许含糊。
//
// 为什么要有这个测试：这条链路以前是假阴性 —— 读 `tools.mcp__eplan__workspace`
// 这个永远不存在的属性，于是 EPLAN 明明就绪也报「工具没挂上」。模型开局被骗，
// 前几步全花在自证工具通不通上面（session-0d24b269）。这个测试用**假 tools 对象**
// 覆盖四个分支，不需要装 EPLAN，也不需要真的起桥接器：
//
//   1) 工具不在注册表        → ready:false, code:TOOL_NOT_REGISTERED，明说没挂上
//   2) 工具在但调用报错      → ready:false，带出真实错误码与消息
//   3) 调用成功              → ready:true，真实 project / visiblePage / pages 进文本
//   4) locks 是对象          → 渲染成「页名（owner xxx）」，不再是永远不显示
//
//   node test/bootstrap-facts.mjs
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const load = (rel) => import(pathToFileURL(join(root, rel)).href)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  ${detail}` : ''}`)
}

const boot = await load('preset/bootstrap.js')
const { runtimeFacts, renderBootstrap, localFacts } = boot.__testing
const facts = localFacts()

// 真实会话里 brief 的实际返回（session-0d24b269 第 2 步），直接当夹具。
const REAL_BRIEF = {
  mode: 'all',
  ready: true,
  project: 'SRXAC_Stepper',
  projectPath: 'D:\\work\\SRXAC_Stepper.elk',
  pageCount: 2,
  visiblePage: '=EB3+ET1/2',
  pages: ['=EB3+ET1/1', '=EB3+ET1/2'],
  locks: { '=EB3+ET1/1': { owner: 'mcp:3512', at: '2026-11-24T06:32:50.197Z' } },
  readOnly: false,
  eplanProcesses: [3512],
}

/**
 * 按 MCP 桥的真实投影造一个成功结果：
 * canonical value = { content:[{type:'text',text:JSON}] }，
 * render 之后是 [{type:'text',text:JSON}]。
 */
function successResult(payload) {
  const text = JSON.stringify(payload)
  return { isError: false, value: { content: [{ type: 'text', text }] }, content: [{ type: 'text', text }] }
}

/** 把单个 ToolExecutionResult 包成 tools.execute() 真正返回的 ToolBatchResult。 */
function batch(result) {
  return { results: [{ callId: 'eplan-bootstrap-brief', result }], additionalContexts: [], concluded: false }
}

/** 一个记录调用的假 tools：get() 返回定义（或 undefined），execute() 由调用方决定。 */
function fakeTools({ registered = true, execute } = {}) {
  const seen = { get: [], execute: [] }
  return {
    seen,
    tools: {
      get(name) {
        seen.get.push(name)
        return registered ? { name, description: 'workspace', parameters: {} } : undefined
      },
      async execute(input) {
        seen.execute.push(input)
        return execute(input)
      },
    },
  }
}

console.log('── 分支 1：工具不在注册表（MCP 真的没挂上）──────────────────────')
{
  const { tools, seen } = fakeTools({ registered: false })
  const runtime = await runtimeFacts(tools, { mountWaitMs: 0 })
  console.log(`  ready=${JSON.stringify(runtime.ready)} code=${runtime.code}`)
  console.log(`  reason=${runtime.reason}`)
  check('查的是真实注册名 mcp__eplan__workspace', seen.get[0] === 'mcp__eplan__workspace', seen.get[0])
  check('没挂上时 ready 明确为 false', runtime.ready === false, String(runtime.ready))
  check('没挂上时给出 TOOL_NOT_REGISTERED 错误码', runtime.code === 'TOOL_NOT_REGISTERED', String(runtime.code))
  check('没挂上时不发调用（注册表都没有就别指望能通）', seen.execute.length === 0, `${seen.execute.length} 次`)
  const text = renderBootstrap(facts, runtime, null)
  check('文本明说工具没挂上', text.includes('没有挂上'), '')
  check('文本里 EPLAN 就绪为「否」', /EPLAN 就绪：否/.test(text), '')
  // 2026-11-30 session-47fbd5bc：就因为「没挂上」三个字，模型去读 AGENTS.md / README / 项目索引、列盘符。
  check('没挂上时明说先再调一次 brief', text.includes('再调一次 workspace'), '')
  check('没挂上时禁止翻工作区/盘符/安装目录', text.includes('不要为此翻工作区文件'), '')
}

console.log('\n── 分支 1b：工具晚一步才挂上（会话刚开的常见现象）──────────────────')
{
  let gets = 0
  const { tools } = fakeTools({ execute: async () => batch(successResult(REAL_BRIEF)) })
  const realGet = tools.get
  tools.get = (name) => {
    gets += 1
    return gets <= 3 ? undefined : realGet(name)
  }
  const runtime = await runtimeFacts(tools, { mountWaitMs: 2000 })
  check('晚挂上时等一等就探到了', runtime.ready === true, `${runtime.ready}（get ${gets} 次）`)
  check('晚挂上时不报 TOOL_NOT_REGISTERED', runtime.code !== 'TOOL_NOT_REGISTERED', String(runtime.code))
  const ready = renderBootstrap(facts, runtime, null)
  check('就绪时不出现「没有挂上」（工具明明挂上了）', !ready.includes('没有挂上'), '')
  check('就绪时也写明不翻工作区文件', ready.includes('不要翻工作区里的文件'), '')
}

console.log('\n── 分支 1c：PTC 根（只有 run_code）→ 立刻「未探测」，不白等 5 秒 ──')
{
  // 2026 审计 C-17.6：PTC 根下 mcp__eplan__workspace 永远查不到；旧代码先等
  // MOUNT_WAIT_MS=5000 再去查 run_code。现在先查 run_code，出现就立刻返回 ready:null。
  const seen = { get: [], execute: [] }
  const tools = {
    get(name) {
      seen.get.push(name)
      return name === 'run_code' ? { name, description: 'run_code', parameters: {} } : undefined
    },
    async execute() {
      seen.execute.push(1)
      return batch(successResult(REAL_BRIEF))
    },
  }
  const started = Date.now()
  const runtime = await runtimeFacts(tools) // 故意用默认 mountWaitMs（5000）
  const elapsedMs = Date.now() - started
  check('PTC 根：ready=null（未探测，不是 false）', runtime.ready === null, String(runtime.ready))
  check('PTC 根：reason 说明 PTC / run_code', String(runtime.reason ?? '').includes('PTC') && String(runtime.reason ?? '').includes('run_code'))
  check('PTC 根：不再空等 MOUNT_WAIT_MS=5 秒（<1.5 s 返回）', elapsedMs < 1500, `${elapsedMs} ms`)
  check('PTC 根：不发起 tools.execute 侦察调用', seen.execute.length === 0)
  check('PTC 根：不报 TOOL_NOT_REGISTERED', runtime.code !== 'TOOL_NOT_REGISTERED', String(runtime.code))
  check('PTC 根：查过 run_code', seen.get.includes('run_code'), seen.get.slice(0, 6).join(','))
}

console.log('\n── 分支 2：工具在注册表里，但调用报错 ─────────────────────────')
{
  const { tools, seen } = fakeTools({
    execute: async () => batch({
      isError: true,
      error: { message: 'EPLAN 进程没有在跑', info: { name: 'Error', code: 'EPLAN_NOT_RUNNING' } },
      content: [{ type: 'text', text: 'Error: EPLAN 进程没有在跑' }],
    }),
  })
  const runtime = await runtimeFacts(tools)
  console.log(`  ready=${JSON.stringify(runtime.ready)} code=${runtime.code}`)
  console.log(`  reason=${runtime.reason}`)
  check('工具在注册表里时确实发起了调用', seen.execute.length === 1, `${seen.execute.length} 次`)
  check('调用传的是 workspace action=brief', JSON.parse(seen.execute[0].calls[0].arguments).action === 'brief', seen.execute[0].calls[0].arguments)
  check('调用目标就是注册名', seen.execute[0].calls[0].name === 'mcp__eplan__workspace', seen.execute[0].calls[0].name)
  check('调用是 tool-call 块形状', seen.execute[0].calls[0].type === 'tool-call', seen.execute[0].calls[0].type)
  check('不带 log（侦察不该伪装成模型发起的调用）', seen.execute[0].log === undefined, String(seen.execute[0].log))
  check('报错时 ready 为 false（不是「未探测」）', runtime.ready === false, String(runtime.ready))
  check('带出真实错误码 EPLAN_NOT_RUNNING', runtime.code === 'EPLAN_NOT_RUNNING', String(runtime.code))
  check('带出真实错误消息', String(runtime.reason).includes('EPLAN 进程没有在跑'), '')
  const text = renderBootstrap(facts, runtime, null)
  check('文本里出现真实错误码', text.includes('EPLAN_NOT_RUNNING'), '')
  check('文本里不出现「没有挂上」（工具明明挂上了）', !text.includes('没有挂上'), '')
}

console.log('\n── 分支 3：调用成功，真实项目/页进文本 ────────────────────────')
{
  const { tools } = fakeTools({ execute: async () => batch(successResult(REAL_BRIEF)) })
  const runtime = await runtimeFacts(tools)
  console.log(`  ready=${JSON.stringify(runtime.ready)} project=${runtime.project} visiblePage=${runtime.visiblePage}`)
  check('成功时 ready 为 true（这就是被修掉的假阴性）', runtime.ready === true, String(runtime.ready))
  check('拿到真实项目名', runtime.project === 'SRXAC_Stepper', String(runtime.project))
  check('拿到真实可见页', runtime.visiblePage === '=EB3+ET1/2', String(runtime.visiblePage))
  check('拿到真实页清单', Array.isArray(runtime.pages) && runtime.pages.length === 2, JSON.stringify(runtime.pages))
  const text = renderBootstrap(facts, runtime, null)
  check('文本里 EPLAN 就绪为「是」', /EPLAN 就绪：是/.test(text), '')
  check('文本里出现真实项目名', text.includes('SRXAC_Stepper'), '')
  check('文本里出现真实当前页 =EB3+ET1/2', text.includes('=EB3+ET1/2'), '')
  check('文本里出现页清单 =EB3+ET1/1', text.includes('=EB3+ET1/1'), '')
  check('第一步直接让 present 当前页', text.includes('present(page="=EB3+ET1/2")'), '')
  check('不再说「还没就绪」', !text.includes('EPLAN 还没就绪'), '')
}

console.log('\n── 分支 4：locks 是对象（真实形状），必须渲染出来 ──────────────')
{
  const { tools } = fakeTools({ execute: async () => batch(successResult(REAL_BRIEF)) })
  const runtime = await runtimeFacts(tools)
  const text = renderBootstrap(facts, runtime, null)
  const line = text.split('\n').find((row) => row.includes('被占用的页'))
  console.log(`  ${line ?? '(这条没渲染 —— 就是原来那个 bug)'}`)
  check('locks 为对象时这行渲染出来了', line !== undefined, '')
  check('锁页名带 owner 渲染成 =EB3+ET1/1（owner mcp:3512）', text.includes('=EB3+ET1/1（owner mcp:3512）'), '')
  check('owner 也带出来了', (line ?? '').includes('owner mcp:3512'), '')
  check('「被占用」行不是空的', (line ?? '').length > '- 被占用的页（别动）：'.length, '')
}

console.log('\n── 兼容性：locks 若变回数组 / 别的形状 ──────────────────────')
{
  const asArray = await runtimeFacts(fakeTools({
    execute: async () => batch(successResult({ ...REAL_BRIEF, locks: ['=EB3+ET1/1', '=EB3+ET1/2'] })),
  }).tools)
  const textA = renderBootstrap(facts, asArray, null)
  check('locks 为字符串数组时仍然渲染', textA.includes('被占用的页') && textA.includes('=EB3+ET1/2'), '')

  const asObjectArray = await runtimeFacts(fakeTools({
    execute: async () => batch(successResult({ ...REAL_BRIEF, locks: [{ page: '=A/1', owner: 'mcp:9' }] })),
  }).tools)
  const textB = renderBootstrap(facts, asObjectArray, null)
  check('locks 为 [{page,owner}] 时带上 owner', textB.includes('=A/1（owner mcp:9）'), '')

  const noLocks = await runtimeFacts(fakeTools({
    execute: async () => batch(successResult({ ...REAL_BRIEF, locks: undefined })),
  }).tools)
  const textC = renderBootstrap(facts, noLocks, null)
  check('locks 缺失时不渲染这一行', !textC.includes('被占用的页'), '')
}

console.log('\n── 分支 5：探测不明 ≠ 没就绪（不许再制造假阴性）──────────────')
{
  // 只有 get 没有 execute：这版 API 探测不了。
  const runtimeA = await runtimeFacts({ get: () => ({}) })
  console.log(`  [只有 get] ready=${JSON.stringify(runtimeA.ready)}`)
  check('API 不全时 ready 为 null（未探测），不是 false', runtimeA.ready === null, String(runtimeA.ready))
  const textA = renderBootstrap(facts, runtimeA, null)
  check('未探测时不说「还没就绪」', !textA.includes('EPLAN 还没就绪'), '')
  check('未探测时明说「不代表没就绪」', textA.includes('不代表没就绪'), '')
  check('未探测时让模型自己去调一次 brief', textA.includes('workspace({action:"brief"})'), '')
  check('未探测时不渲染成「否」', textA.includes('未探测'), '')

  // execute 抛错。
  const runtimeB = await runtimeFacts(fakeTools({ execute: async () => { throw new Error('执行器没挂上') } }).tools)
  console.log(`  [execute 抛错] ready=${JSON.stringify(runtimeB.ready)} reason=${runtimeB.reason}`)
  check('execute 抛错时也是 null，不误报没就绪', runtimeB.ready === null, String(runtimeB.ready))
  check('execute 抛错时带出原因', String(runtimeB.reason).includes('执行器没挂上'), '')

  // 返回内容解析不了。
  const notJson = { isError: false, value: { content: [{ type: 'text', text: 'not json at all' }] }, content: [{ type: 'text', text: 'not json at all' }] }
  const runtimeC = await runtimeFacts(fakeTools({ execute: async () => batch(notJson) }).tools)
  console.log(`  [解析不了] ready=${JSON.stringify(runtimeC.ready)}`)
  check('内容解析不了时也是 null', runtimeC.ready === null, String(runtimeC.ready))

  // 调用成功但 EPLAN 自己说没就绪：这才是真的「否」。
  const runtimeD = await runtimeFacts(fakeTools({
    execute: async () => batch(successResult({ ready: false, eplan: { reachable: false, code: 'EPLAN_NOT_RUNNING', message: 'EPLAN 没在运行' } })),
  }).tools)
  console.log(`  [brief 说没就绪] ready=${JSON.stringify(runtimeD.ready)} code=${runtimeD.code}`)
  check('brief 自己说没就绪时才是 false', runtimeD.ready === false, String(runtimeD.ready))
  check('这种「否」也要带出真实错误码', runtimeD.code === 'EPLAN_NOT_RUNNING', String(runtimeD.code))

  // structuredContent 形状也要认。
  const structured = { isError: false, value: { content: [], structuredContent: REAL_BRIEF }, content: [] }
  const runtimeE = await runtimeFacts(fakeTools({ execute: async () => batch(structured) }).tools)
  check('structuredContent 形状也能解析', runtimeE.ready === true && runtimeE.project === 'SRXAC_Stepper', String(runtimeE.project))
}

console.log('\n── 回归：旧判据确实死了（防止有人把它写回去）──────────────────')
{
  // 老写法读属性；这里用「只有注册表方法、没有任何工具属性」的假 tools 复现。
  const legacyTools = {
    get: () => ({ name: 'mcp__eplan__workspace' }),
    execute: async () => batch(successResult(REAL_BRIEF)),
  }
  check('ToolsService 形状的假对象上没有 mcp__eplan__workspace 属性',
    legacyTools.mcp__eplan__workspace === undefined, '')
  const runtime = await runtimeFacts(legacyTools)
  check('但真路径能拿到 ready:true', runtime.ready === true, String(runtime.ready))
}

// ─────────────────────────────────────────────────────────────────────────────
// task-6：两条误导性指引。（一）禁读源码把查 schema 的唯一途径也堵死了；
// （二）「默认符号库：GB_symbol」把「工具不传 library 时的落点」说成「符号都在这」，
// 模型照它去 GB_symbol 查 DCP，拿到 SYMBOL_NOT_FOUND 又连查 4 个库。
// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 指引 1：允许读源码查参数 schema，但查环境仍交给 bootstrap ──────────')
{
  const readyRuntime = await runtimeFacts(fakeTools({ execute: async () => batch(successResult(REAL_BRIEF)) }).tools)
  const text = renderBootstrap(facts, readyRuntime, null)
  const schemaLine = text.split('\n').find((row) => row.includes('schema') && row.includes('read')) ?? ''
  console.log(`  ${schemaLine.trim()}`)

  // 验收要求：出现 schema 或 server.mjs 字样。
  check('文本允许读源码查 schema（出现 server.mjs）', text.includes('server.mjs'), '')
  check('文本允许读源码查 schema（出现「schema 定义」）', text.includes('schema 定义'), '')
  check('schema 那条指引明确指向 read', /read \S*server\.mjs/.test(text), '')
  check('schema 那条给了具体文件路径（而不是只说相对目录）',
    schemaLine.includes('server.mjs'), schemaLine.slice(0, 40))
  check('schema 那条说明读源码比试错快', /比传空参数试错快|比试错快/.test(schemaLine), '')
  check('仍然明确「查环境不必读源码」', text.includes('不要读源码查环境'), '')
  check('老的「一刀切禁读」文案已消失', !text.includes('不要读源码或说明文件找原因'), '')
  check('handbook 仍是查参数的第一站', /先 handbook\(action="search"\)/.test(text), '')
  check('点明「传空参数试错」是反模式', text.includes('不要用传空参数'), '')

  // 探测不明 / 未就绪两种分支也必须带着这条指引，别只在就绪时给。
  const unknownText = renderBootstrap(facts, { ready: null, reason: '没探到' }, null)
  check('未探测分支也允许读源码查 schema', unknownText.includes('schema'), '')
  const downText = renderBootstrap(facts, { ready: false, message: '没装宿主', code: 'HOST_NOT_INSTALLED' }, null)
  check('未就绪分支也允许读源码查 schema', downText.includes('schema'), '')
}

console.log('\n── 指引 2：符号库归属，不再有「默认符号库：GB_symbol」强断言 ──────────')
{
  const text = renderBootstrap(facts, { ready: true, visiblePage: '=A/1', locks: [] }, null)
  const symbolLines = text.split('\n').filter((row) => row.includes('符号住哪个库') || row.includes('默认符号库'))
  for (const row of symbolLines) console.log(`  ${row.trim()}`)

  // 核心回归：旧断言文案必须彻底消失，哪怕本机配置里确实写着 GB_symbol。
  check('不再出现「默认符号库：GB_symbol」这种强断言', !/默认符号库：\s*GB_symbol/.test(text), '')
  check('不再出现「默认符号库」这个说法', !text.includes('默认符号库'), '')
  check('不再把「换库前先 symbol_catalog search 确认存在」当指引', !text.includes('换库前先 symbol_catalog search'), '')
  check('就绪分支里也点了 GB_symbol（说明它存在，只是不是 DCP 的家）', text.includes('GB_symbol'), '')

  // 验收要求：若给了映射，DCP 与 SPECIAL 必须同时出现。
  const map = facts.symbolLibraryMap
  check('localFacts 给出了「符号 → 库」映射', Array.isArray(map) && map.length > 0, `${(map ?? []).length} 条`)
  check('映射不超过 10 条（短表，不把上下文撑爆）', Array.isArray(map) && map.length <= 10, `${(map ?? []).length} 条`)
  check('映射里 DCP 与 SPECIAL 同时出现（本次踩坑的符号）',
    text.includes('DCP') && text.includes('SPECIAL'), '')

  const dcp = (map ?? []).find((row) => row.symbol === 'DCP')
  check('DCP 被归到 SPECIAL（不是 GB_symbol）', dcp?.library === 'SPECIAL', JSON.stringify(dcp))
  check('渲染文本里 DCP 后面直接跟着 SPECIAL', /DCP→SPECIAL/.test(text), '')

  // 映射来源双保险：manifest 的 library 字段 + 已核实的种子。
  check('manifest 里画过的符号按 library 字段归属（FA3→GB_symbol 不是 SPECIAL）',
    (map ?? []).some((row) => row.symbol === 'FA3' && row.library === 'GB_symbol'), '')
  check('映射每一项都有符号名与非空库名',
    (map ?? []).every((row) => typeof row.symbol === 'string' && row.symbol.length > 0
      && typeof row.library === 'string' && row.library.length > 0), '')

  const hint = text.split('\n').find((row) => row.includes('表里没有的符号')) ?? ''
  check('映射行下面给了「表里没有的符号怎么办」', hint.length > 0, '')
  check('并提醒别只在一个库里反复搜', hint.includes('别只在一个库里反复搜'), '')

  // 没有映射时也不许退回强断言：走中性陈述。
  const bare = renderBootstrap({ unit: 'mm', grid: 4, configuredLibrary: 'GB_symbol' }, { ready: true, locks: [] }, null)
  const bareLine = bare.split('\n').find((row) => row.includes('符号库')) ?? ''
  console.log(`  [无映射] ${bareLine.trim()}`)
  check('没有映射时不出现「默认符号库：GB_symbol」', !/默认符号库：\s*GB_symbol/.test(bare), '')
  check('没有映射时明说配置值不代表符号归属', bareLine.includes('不代表符号都在这'), '')
  check('没有映射时仍提示常用小符号在 SPECIAL', bare.includes('SPECIAL'), '')
  check('没有映射时仍指出 DCP 在 SPECIAL', bare.includes('DCP'), '')

  // 连配置都没有的极端情况：也不许崩，也不许编一个默认库出来。
  const empty = renderBootstrap({ unit: 'mm', grid: 4 }, { ready: true, locks: [] }, null)
  check('配置都读不到时也不编默认库', !empty.includes('默认符号库'), '')
  check('配置都读不到时仍给出 SPECIAL 提示', empty.includes('SPECIAL'), '')
}

console.log('\n── 指引 3：缺页就建页，不许去找「现成的替身」────────────────────')
{
  // 2026-11-30 session-47fbd5bc：用户要 JQR2623，本机只有别的项目。模型不建页，
  // 而是列盘符、全盘搜 .elk、翻回收站 $I/$R、扒 .edb 里的导出图，想找一份现成的照着抄。
  const text = renderBootstrap(facts, { ready: true, visiblePage: '=A/1', locks: [] }, null)
  const line = text.split('\n').find((row) => row.includes('不要去找替代品')) ?? ''
  console.log(`  ${line.trim()}`)
  check('就绪时也写明「缺页就建页，不找替身」', line.length > 0, '')
  check('点名不要列盘符', line.includes('盘符'), '')
  check('点名不要全盘搜 .elk', line.includes('.elk'), '')
  check('点名不要翻回收站', line.includes('回收站'), '')
  check('给出正确动作 page_create', line.includes('page_create'), '')
  // 未就绪 / 未探测分支也不能漏：那时候更容易去找「现成的」。
  const down = renderBootstrap(facts, { ready: false, message: 'x', code: 'EPLAN_NOT_RUNNING' }, null)
  check('未就绪分支也带着这条', down.includes('不要去找替代品'), '')
  const unknown = renderBootstrap(facts, { ready: null, reason: '没探到' }, null)
  check('未探测分支也带着这条', unknown.includes('不要去找替代品'), '')
}

console.log('\n── 导出面：__testing 一个都不能少 ────────────────────────────')
{
  const expected = ['renderBootstrap', 'localFacts', 'taskHintOf', 'runtimeFacts', 'renderLocks']
  for (const key of expected) check(`__testing.${key} 仍然导出`, typeof boot.__testing[key] === 'function', typeof boot.__testing[key])
  check('renderBootstrap 仍是三参数签名', boot.__testing.renderBootstrap.length === 3, String(boot.__testing.renderBootstrap.length))
  check('runtimeFacts 仍是单参数签名', boot.__testing.runtimeFacts.length === 1, String(boot.__testing.runtimeFacts.length))
  // 追加的字段只能加，不能顶掉 task-1 已经验证过的字段。
  check('localFacts 保留 unit / grid', facts.unit === 'mm' && facts.grid === 4, `${facts.unit}/${facts.grid}`)
  check('localFacts 保留 symbolGallery', Array.isArray(facts.symbolGallery) && facts.symbolGallery.length > 0, '')
  check('localFacts 新增 serverSource（查 schema 用）', typeof facts.serverSource === 'string' && facts.serverSource.endsWith('server.mjs'), String(facts.serverSource))
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`}：${checks.length - failed.length}/${checks.length}`)
process.exitCode = failed.length === 0 ? 0 : 1
