#!/usr/bin/env node
// EPLAN 原生 C# host/bridge 修复的离线回归（不启动 EPLAN、不读写真实项目）。
//
// 覆盖：
//   C-2      PropsSelector.cs（objectId / index / deviceTag 唯一性 / 永远不把 Page 当对象目标）
//   C-12     Context.Resolve 不再因只读拒绝；每个写工具都在写路径显式 RequireWritable；读工具不调用
//   C-13     UndoTarget.cs（objectId 精确回退、改名安全、同名不误删、旧记录安全失败）
//   C-17.13  ProjectRef.cs（裸 xxx.elk）
//   C-17.5   prune.mjs 清理 LOCALAPPDATA 可见副本（本文件做静态断言；行为见 prune-offline.mjs）
//   S-1      IpcLayout.cs（LOCALAPPDATA 私有目录、32 位随机 token、路径不穿越）+ bridge/bootstrap 源码静态断言
//   S-2      RenderOutput.cs（独占渲染子目录、兜底只扫本目录、只采信本目录返回值）
//
// 用法（从任意目录；需要 Windows 自带 csc.exe，没有则按跳过处理）：
//   node src/modules/eplan/native/test/eplan-native-offline.mjs
//
// 完整编译检查（需要 EPLAN 程序集）见 eplan-native-compile.mjs。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const nativeDir = resolve(here, '..')
const hostSrc = join(nativeDir, 'host', 'src')
const bridgeSrc = join(nativeDir, 'bridge', 'src')
const scriptDir = join(nativeDir, 'script')
const read = (path) => readFileSync(path, 'utf8')

let pass = 0
let fail = 0
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}  ${detail}`)
  }
}

const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
if (!existsSync(csc)) {
  console.log(`跳过：找不到 ${csc}`)
  process.exit(0)
}

// ---------------------------------------------------------------------------
// 1. 纯逻辑 C# 探针：把单个逻辑文件 + 探针编成 exe 跑。不引用任何 EPLAN 程序集。
// ---------------------------------------------------------------------------
const sandbox = mkdtempSync(join(tmpdir(), 'eplan-native-offline-'))

function runProbe(title, probeFile, sources, runArgs = []) {
  const exe = join(sandbox, `${probeFile.replace(/\.cs$/, '')}.exe`)
  const args = [
    '-nologo',
    '-target:exe',
    '-platform:x64',
    '-langversion:5',
    `-out:${exe}`,
    join(here, probeFile),
    ...sources,
  ]
  let compileOutput = ''
  try {
    execFileSync(csc, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    compileOutput = `${error.stdout ?? ''}${error.stderr ?? ''}`.trim()
  }
  check(`[${title}] 探针编译通过`, existsSync(exe), compileOutput.split(/\r?\n/).slice(0, 3).join(' | '))
  if (!existsSync(exe)) return

  let output = ''
  let runOk = true
  try {
    output = execFileSync(exe, runArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    runOk = false
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  }
  const lines = output.split(/\r?\n/).filter((line) => /^(PASS|FAIL|SUMMARY)\|/.test(line))
  if (lines.length === 0) {
    check(`[${title}] 探针有输出`, false, `no PASS/FAIL lines; exitOk=${runOk}`)
    return
  }
  for (const line of lines) {
    const parts = line.split('|')
    if (parts[0] === 'PASS') {
      pass += 1
      console.log(`  ✓ [${title}] ${parts[1]}`)
    } else if (parts[0] === 'FAIL') {
      fail += 1
      console.log(`  ✗ [${title}] ${parts[1]}  ${parts.slice(2).join('|')}`)
    }
  }
  const summary = lines.find((line) => line.startsWith('SUMMARY|'))
  const reportedFail = summary ? Number((summary.match(/fail=(\d+)/) ?? [])[1] ?? 0) : 0
  check(`[${title}] 探针退出状态与断言一致`, runOk === (reportedFail === 0), `runOk=${runOk} reportedFail=${reportedFail}`)
}

runProbe('C-2 PropsSelector', 'props-selector-probe.cs', [join(hostSrc, 'PropsSelector.cs'), join(hostSrc, 'TagMatch.cs')])
runProbe('C-13 UndoTarget', 'undo-target-probe.cs', [join(hostSrc, 'UndoTarget.cs')])
runProbe('C-17.13 ProjectRef', 'project-ref-probe.cs', [join(hostSrc, 'ProjectRef.cs')])
runProbe('S-2 RenderOutput', 'render-output-probe.cs', [join(hostSrc, 'RenderOutput.cs')], [sandbox])
runProbe('S-1 IpcLayout', 'ipc-layout-probe.cs', [join(bridgeSrc, 'IpcLayout.cs')])

// ---------------------------------------------------------------------------
// 2. 源码静态断言（把「规则真的接进了真实调用路径」钉住）。
// ---------------------------------------------------------------------------
const props = read(join(hostSrc, 'PropsTool.cs'))
const propsSelector = read(join(hostSrc, 'PropsSelector.cs'))
const context = read(join(hostSrc, 'Context.cs'))
const oplog = read(join(hostSrc, 'OpLog.cs'))
const symbolInsert = read(join(hostSrc, 'SymbolInsertTool.cs'))
const pageCreate = read(join(hostSrc, 'PageCreateTool.cs'))
const placementEdit = read(join(hostSrc, 'PlacementEditTool.cs'))
const drawTool = read(join(hostSrc, 'DrawTool.cs'))
const boxTool = read(join(hostSrc, 'BoxTool.cs'))
const tagLocTool = read(join(hostSrc, 'TagLocTool.cs'))
const probeProps = read(join(hostSrc, 'ProbePropsTool.cs'))
const lookTool = read(join(hostSrc, 'LookTool.cs'))
const bridgeProgram = read(join(bridgeSrc, 'Program.cs'))
const ipcLayout = read(join(bridgeSrc, 'IpcLayout.cs'))
const bootstrapTemplate = read(join(scriptDir, 'EplanMcpBootstrap.cs'))
const prune = read(join(scriptDir, 'prune.mjs'))

// C-2
check('C-2 PropsTool 真的调用 objectId / deviceTag / index 三个判据',
  props.includes('PropsSelector.MatchObjectId') && props.includes('PropsSelector.MatchDeviceTag') && props.includes('PropsSelector.IndexInRange'))
check('C-2 PropsTool 读取 selector.objectId 与 selector.index', props.includes('selector["objectId"]') && props.includes('selector["index"]'))
check('C-2 同时有 page 与对象选择器时，对象分支里绝不出现 PageInfo/ProjectInfo',
  (() => {
    const start = props.indexOf('// 选对象：page 只是搜索范围')
    const end = props.indexOf('private static void AddCandidates', start)
    if (start < 0 || end <= start) return false
    return !/PageInfo\(|ProjectInfo\(/.test(props.slice(start, end))
  })())
check('C-2 只有 !objectSelector（显式 page/project）分支才返回 Page/Project',
  props.includes('if (!objectSelector)') && props.includes('found.Add(PageInfo(page))') && props.includes('found.Add(ProjectInfo(projectTarget))'))
check('C-2 旧的「只给了 objectId 或什么都没给 → 退到项目」已移除', !props.includes('只给了 objectId 或什么都没给'))
check('C-2 0 命中和多命中分别报 OBJECT_NOT_FOUND / OBJECT_AMBIGUOUS', props.includes('OBJECT_NOT_FOUND') && props.includes('OBJECT_AMBIGUOUS'))
check('C-2 返回行带 objectId 供回读核对', props.includes('row.Set("objectId", info.ObjectId)'))
check('C-2 空 selector（既无对象也无显式 page/project）报 BAD_ARGUMENT，不再默认 Project',
  props.includes('selector 没有定位条件') && !props.includes('退到当前项目'))
check('C-2 deviceTag 宽松比较与 placement_* 一致（TagMatch）', propsSelector.includes('TagMatch.Matches'))

// C-12
const resolveStart = context.indexOf('public static Project Resolve(string wanted)')
const requireStart = context.indexOf('public static Project RequireWritable(Project project)')
const resolveBody = resolveStart >= 0 && requireStart > resolveStart ? context.slice(resolveStart, requireStart) : ''
check('C-12 Context.Resolve 里没有任何 IsReadOnly 拒绝检查', resolveBody.length > 0 && !/IsReadOnly/.test(resolveBody))
check('C-12 Context.RequireWritable 存在且内部才检查 IsReadOnly / 抛 PROJECT_READONLY',
  requireStart >= 0 && /RequireWritable\(Project project\)[\s\S]*?project\.IsReadOnly[\s\S]*?PROJECT_READONLY/.test(context.slice(requireStart)))

const readTools = [
  'PagesTool.cs', 'InspectTool.cs', 'LookTool.cs', 'CheckTool.cs', 'SymbolsTool.cs', 'ExportTool.cs',
  'SymbolInfoTool.cs', 'StatusTool.cs', 'PageOpenTool.cs', 'ActionsTool.cs', 'DiagnoseTool.cs',
  'ProjectTool.cs', 'KnowledgeTool.cs',
]
for (const file of readTools) {
  const text = read(join(hostSrc, file))
  check(`C-12 读工具 ${file} 不调用 RequireWritable / ResolveForWrite / 不自抛 PROJECT_READONLY`,
    !/RequireWritable|ResolveForWrite|PROJECT_READONLY/.test(text))
}

const writeChecks = [
  ['SymbolInsertTool.cs', symbolInsert, 1],
  ['DrawTool.cs', drawTool, 1],
  ['BoxTool.cs', boxTool, 1],
  ['TagLocTool.cs', tagLocTool, 1],
  ['ProbePropsTool.cs', probeProps, 1],
  ['PageCreateTool.cs', pageCreate, 2],
  ['PlacementEditTool.cs', placementEdit, 3],
  ['OpLog.cs', oplog, 2],
]
for (const [file, text, expected] of writeChecks) {
  const count = (text.match(/Context\.RequireWritable\(/g) ?? []).length
  check(`C-12 写路径 ${file} 显式 RequireWritable（至少 ${expected} 处，实际 ${count}）`, count >= expected)
}
check('C-12 PropsTool 有 set 且非 dryRun 才 RequireWritable（get-only / dryRun 在只读项目可用）',
  props.includes('bool willWrite = set != null && set.IsObject && set.Count > 0 && !dryRun') &&
  props.includes('if (willWrite)'))
check('C-12 SymbolInsert 在 variant.Create(page) 之前 RequireWritable',
  symbolInsert.indexOf('Context.RequireWritable(page.Project)') >= 0 &&
  symbolInsert.indexOf('Context.RequireWritable(page.Project)') < symbolInsert.indexOf('variant.Create(page)'))
check('C-12 BoxTool 在 rect.Create(page) 之前 RequireWritable',
  boxTool.indexOf('Context.RequireWritable(page.Project)') >= 0 &&
  boxTool.indexOf('Context.RequireWritable(page.Project)') < boxTool.indexOf('rect.Create(page)'))
check('C-12 DrawTool 在创建图元之前 RequireWritable',
  drawTool.indexOf('Context.RequireWritable(page.Project)') >= 0 &&
  drawTool.indexOf('Context.RequireWritable(page.Project)') < drawTool.indexOf('CreateOne(page, kind, item)'))
check('C-12 PageCreate 在 page.Create 之前 RequireWritable',
  pageCreate.indexOf('Context.RequireWritable(project)') >= 0 &&
  pageCreate.indexOf('Context.RequireWritable(project)') < pageCreate.indexOf('page.Create(project, docType, parts)'))
check('C-12 PageCreate.Delete 在 page.Remove 之前 RequireWritable',
  pageCreate.indexOf('Context.RequireWritable(page.Project)') >= 0 &&
  pageCreate.indexOf('Context.RequireWritable(page.Project)') < pageCreate.indexOf('page.Remove()'))
check('C-12 PlacementEditTool 在 target.Location / function.Name / target.Remove 写之前 RequireWritable',
  (() => {
    const guard = placementEdit.indexOf('if (!dryRun) Context.RequireWritable(page.Project)')
    const move = placementEdit.indexOf('target.Location = to')
    const relabel = placementEdit.indexOf('function.Name = to')
    const remove = placementEdit.indexOf('target.Remove()')
    return guard >= 0 && move > guard && relabel > guard && remove > guard
  })())
check('C-12 OpLog.Rollback 两个删除分支都在 Remove 之前 RequireWritable',
  (() => {
    const guards = [...oplog.matchAll(/Context\.RequireWritable\(page\.Project\)/g)].map((m) => m.index)
    const pageRemove = oplog.indexOf('page.Remove()')
    const targetRemove = oplog.indexOf('target.Remove()')
    return guards.length >= 2 && guards[0] < pageRemove && guards[guards.length - 1] < targetRemove
  })())

// C-13
check('C-13 OpLog 不再按 Function.Name 找第一个同名对象', !/function\.Name\s*==\s*objectName/.test(oplog) && !oplog.includes('Function target = null'))
check('C-13 OpLog 使用 UndoTarget.Find + 指纹构造', oplog.includes('UndoTarget.Find(candidates, wanted)') && oplog.includes('FingerprintFromUndo') && oplog.includes('CandidateFromPlacement'))
check('C-13 回退失败码：缺失 / 歧义 / 旧记录不安全', oplog.includes('ROLLBACK_TARGET_MISSING') && oplog.includes('ROLLBACK_TARGET_AMBIGUOUS') && oplog.includes('ROLLBACK_TARGET_UNSAFE'))
check('C-13 remove_object 回退候选来自 page.AllPlacements，不再 foreach page.Functions 按名字找', (() => {
  const start = oplog.indexOf('else if (kind == "remove_object")')
  if (start < 0) return false
  const rest = oplog.slice(start)
  const boundary = rest.match(/\n\s*else\s*\r?\n\s*\{/)
  const block = boundary ? rest.slice(0, boundary.index) : rest
  return block.includes('page.AllPlacements') && !/foreach\s*\(\s*Function\s+\w+\s+in\s+page\.Functions/.test(block)
})())
check('C-13 SymbolInsert 记录 objectId + 类型/符号/名称/位置指纹（符号取 SymbolVariant.SymbolName，与回退读取同源）',
  symbolInsert.includes('undo.Set("objectId", createdId)') && symbolInsert.includes('undo.Set("type", placement.GetType().Name)') &&
  symbolInsert.includes('undo.Set("symbol", createdVariant.SymbolName)') && symbolInsert.includes('undo.Set("location", Context.PointJson(location))'))
check('C-13 SymbolInsert 没有 objectId 时标 undoable=false（不再按 name 回退）',
  symbolInsert.includes('读不到稳定的 ObjectIdentifier') && symbolInsert.includes('undo, false'))
check('C-13 新建页的子节点不单独记 remove_object（__journal=false），append 时保留',
  pageCreate.includes('if (created) nodeArgs.Set("__journal", JsonValue.NewBool(false))') && symbolInsert.includes('bool journal = args["__journal"].AsBool(true)'))
check('C-13 page_create 记录 pageObjectId，回退时核对同名页身份',
  pageCreate.includes('undo.Set("pageObjectId"') && oplog.includes('expectedPageId') && oplog.includes('actualPageId'))

// C-17.13
check('C-17.13 Context.FindOpenProject 用 ProjectRef.LeafName 统一项目名/裸 .elk/路径',
  context.includes('ProjectRef.LeafName(trimmed)') && !context.includes("if (trimmed.IndexOf('\\\\') >= 0) leaf"))

// S-1
check('S-1 IpcLayout 用 LocalApplicationData 且不再出现 Public', ipcLayout.includes('SpecialFolder.LocalApplicationData') && !ipcLayout.includes('Users\\Public'))
check('S-1 IpcLayout: 32 位 token 校验、request-/reply- 文件名、IsInside',
  ipcLayout.includes('TokenLength = 32') && ipcLayout.includes('IsSafeToken') && ipcLayout.includes('TokenFromFileName') && ipcLayout.includes('IsInside'))
check('S-1 bridge StateDir 改为 IpcLayout.StateDir', bridgeProgram.includes('StateDir = IpcLayout.StateDir'))
check('S-1 bridge 使用随机 requestId + request-/reply- 文件名 + 路径在 IPC 目录内检查',
  bridgeProgram.includes('IpcLayout.NewToken()') && bridgeProgram.includes('IpcLayout.RequestPath(ipcDir, requestId)') &&
  bridgeProgram.includes('IpcLayout.ReplyPath(ipcDir, requestId)') && bridgeProgram.includes('IpcLayout.IsInside(ipcDir, replyPath)'))
check('S-1 bridge 校验回包 requestId 并解包 reply；不再读裸内容',
  bridgeProgram.includes('string replyId = wrapped["id"].AsString(null)') && bridgeProgram.includes('string.Equals(replyId, requestId, StringComparison.Ordinal)') &&
  bridgeProgram.includes('JsonValue innerReply = wrapped["reply"]'))
check('S-1 bridge 不再使用固定 request.json / Public 目录',
  !bridgeProgram.includes('"request.json"') && !bridgeProgram.includes('Users\\Public') && !bridgeProgram.includes('Path.Combine(ipcDir, "reply-'))
check('S-1 bridge 请求文件第一行写 requestId（脚本按行校验），后面才是 JSON 信封',
  bridgeProgram.includes('string requestText = requestId + "\\n" + Json.Write(envelope);'))
check('S-1 bridge 清理陈旧 IPC 文件且只认合法 token 名', bridgeProgram.includes('CleanupStaleIpcFiles(ipcDir') && bridgeProgram.includes('IpcLayout.TokenFromFileName(baseName'))

const bootstrapFiles = readdirSync(scriptDir)
  .filter((name) => /^EplanMcpBootstrap-.*\.cs$/.test(name))
  .map((name) => ({ name, path: join(scriptDir, name), time: statSync(join(scriptDir, name)).mtimeMs }))
  .sort((a, b) => b.time - a.time)
const latestBootstrap = bootstrapFiles.length > 0 ? read(bootstrapFiles[0].path).replace(/^\uFEFF/, '') : ''
for (const [label, text] of [['模板 EplanMcpBootstrap.cs', bootstrapTemplate], [`最新生成脚本 ${bootstrapFiles[0]?.name ?? '(缺失)'}`, latestBootstrap]]) {
  check(`S-1 ${label}: IPC/日志目录走 LocalApplicationData，无 Public 固定路径`,
    text.length > 0 && text.includes('SpecialFolder.LocalApplicationData') && !text.includes('Users\\Public') && !text.includes('Public\\EPLAN'))
  check(`S-1 ${label}: 只认 request-<32hex>.json，token 校验 + 响应路径由校验过的 token 拼出`,
    text.includes('RequestPrefix = "request-"') && text.includes('ReplyPrefix = "reply-"') &&
    text.includes('TokenFromRequestFileName') && text.includes('IsSafeRequestId') &&
    text.includes('ReplyPrefix + requestId') && text.includes('lineToken') &&
    text.includes("requestText.IndexOf('\\n')"))
  check(`S-1 ${label}: 不再引用固定 RequestPath/request.json 路径`,
    !text.includes('RequestPath') && !text.includes('IpcDir + @"\\request.json"'))
  check(`S-1 ${label}: 回包包装 requestId（供 bridge 校验）`, text.includes('string wrapped = "{\\"id\\":\\"" + requestId + "\\",\\"reply\\":" + replyText + "}"'))
}
if (latestBootstrap.length > 0) {
  const expected = bootstrapTemplate.replace('__HOST_DLL_DIR__', join(nativeDir, 'host', 'bin'))
  check('S-1 最新生成脚本 = 当前模板（仅替换 HostDir 占位符）', latestBootstrap === expected,
    '生成脚本落后于模板：重新跑 native/script/prepare-install.ps1')
}

// S-2
check('S-2 LookTool 每次渲染新建独占 render-<id> 子目录', lookTool.includes('RenderOutput.NewRenderDir(outDir)') && lookTool.includes('Directory.CreateDirectory(renderDir)'))
check('S-2 LookTool 只采信独占目录内的返回值，兜底只扫 renderDir',
  lookTool.includes('RenderOutput.FirstOwnedExisting(produced, renderDir)') && lookTool.includes('RenderOutput.NewestPng(renderDir)'))
check('S-2 LookTool 不再扫共享 outDir 的 NewestPng / 时间窗兜底',
  !lookTool.includes('NewestPng(outDir') && !lookTool.includes('AddSeconds(-Math.Max(5'))

// C-17.5 prune
check('C-17.5 prune 清理 LOCALAPPDATA 的 renders / images / video-digest',
  prune.includes("const localRoot = join(process.env.LOCALAPPDATA") && prune.includes("trimDir(localRoot, 'renders'") &&
  prune.includes("trimDir(localRoot, 'images'") && prune.includes("trimDir(localRoot, 'video-digest'") && prune.includes('includeDirs: true'))

// ---------------------------------------------------------------------------
rmSync(sandbox, { recursive: true, force: true })

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
