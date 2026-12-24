// 2026 审计修复的离线回归（EPLAN MCP server 层，全部打到 test/stub-bridge.exe，不启 EPLAN）。
//
// 覆盖：
//   C-1  validate 在任何一部分没跑成时不得 pass；expectDevices 不误报缺失
//   C-2  set_properties 转发 select.index / objectId 原文
//   C-3  宿主绝对坐标的几何/包围盒（真实形状夹具）在 MCP 层的表现
//   C-4  claim 省略 owner = 当前进程；自己的占位自己可写 / page_create 不报占位失败
//   C-5  timeoutMs 写进 bridge args；慢但健康的 present 不再被误判为对话框阻塞 / 90 秒熔断
//   C-6  page_create 的 dryRun / delete / append / page_edit 失效与签名
//   C-7  省略 project 的 page_create 不再有虚假「占位失败」（解析当前项目或跳过）
//   C-8  page_inspect format=both 渲染失败时显式 renderError + isError
//   C-9  hostCovers 不再压制 shared_pin_point / duplicate_symbol
//   C-10 launch 转发配置的 eplanExe/variant；.elk 不再当 exe 传
//   C-11 / S-3 / C-17.7 / C-17.8 / C-17.9 / C-17.10 / C-17.11 / C-17.1 / 5.3
//   C-14 stdin EOF 后退出（S11）
//
//   node test/regression-offline.mjs
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const projectRoot = resolve(here, '..')
const serverPath = join(projectRoot, 'server', 'server.mjs')
const stubPath = join(here, 'stub-bridge.exe')

if (!existsSync(stubPath)) {
  console.error('缺少 test/stub-bridge.exe。先编译：csc /nologo /target:exe /out=test\\stub-bridge.exe test\\stub-bridge.cs')
  process.exit(2)
}

let passed = 0
const failures = []
function check(label, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`  ✓ ${label}${detail ? `  ${detail}` : ''}`)
  } else {
    failures.push(label)
    console.log(`  ✗ ${label}${detail ? `  ${detail}` : ''}`)
  }
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
const waitExit = (child, ms) => new Promise((done) => {
  if (child.exitCode !== null) return done(true)
  const timer = setTimeout(() => done(false), ms)
  child.once('exit', () => { clearTimeout(timer); done(true) })
})

function spawnServer(name, { env = {}, config = {} } = {}) {
  const sandbox = mkdtempSync(join(tmpdir(), `eplan-reg-${name}-`))
  const localAppData = join(sandbox, 'localappdata')
  mkdirSync(localAppData, { recursive: true })
  const log = join(sandbox, 'bridge.log')
  const configPath = join(sandbox, 'eplan.config.json')
  writeFileSync(configPath, JSON.stringify({ bridgeExe: stubPath, requestTimeoutMs: 60000, ...config }), 'utf8')
  const child = spawn(process.execPath, [serverPath], {
    cwd: projectRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      LOCALAPPDATA: localAppData,
      TEMP: sandbox,
      TMP: sandbox,
      EPLAN_MCP_CONFIG: configPath,
      STUB_LOG: log,
      ...env,
    },
  })
  let nextId = 1
  let buffer = ''
  const pending = new Map()
  const stderr = []
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr.push(chunk) })
  child.stdout.on('data', (chunk) => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const waiter = pending.get(message.id)
      if (!waiter) continue
      pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.error) waiter.reject(new Error(message.error.message ?? JSON.stringify(message.error)))
      else waiter.resolve(message.result)
    }
  })
  function rpc(method, params, timeoutMs = 60000) {
    const id = nextId++
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectCall(new Error(`${method} 超时（stderr: ${stderr.join('').slice(-500)}）`))
      }, timeoutMs)
      pending.set(id, { resolve: resolveCall, reject: rejectCall, timer })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }
  const api = {
    name,
    child,
    sandbox,
    localAppData,
    log,
    stderr,
    rpc,
    async callRaw(tool, args, timeoutMs = 60000) {
      return rpc('tools/call', { name: tool, arguments: args }, timeoutMs)
    },
    async callResult(tool, args, timeoutMs = 60000) {
      const result = await api.callRaw(tool, args, timeoutMs)
      const blocks = result?.content ?? []
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      let parsed = null
      try { parsed = JSON.parse(text) } catch { parsed = null }
      return { isError: result?.isError === true, text, parsed, images: blocks.filter((b) => b.type === 'image').length, raw: result }
    },
    async callJson(tool, args, timeoutMs = 60000) {
      const result = await api.callResult(tool, args, timeoutMs)
      if (result.isError) {
        const error = new Error(result.parsed?.message ?? result.text ?? `${tool} failed`)
        error.code = result.parsed?.code
        throw error
      }
      if (result.parsed === null) throw new Error(`${tool} 返回的不是 JSON: ${result.text.slice(0, 200)}`)
      return result.parsed
    },
    entries() {
      if (!existsSync(log)) return []
      return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => {
        try { return JSON.parse(line) } catch { return null }
      }).filter(Boolean)
    },
    last(op) {
      return api.entries().filter((entry) => entry.op === op).pop()
    },
    async close() {
      if (child.exitCode !== null) return
      try { child.kill() } catch { /* ignore */ }
      await waitExit(child, 2000)
    },
  }
  return api
}

async function init(api) {
  await api.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: `eplan-${api.name}`, version: '1' } })
  api.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
  return api
}

// 宿主 InspectTool 的真实形状：location / pins[].location / propertyPlacements[].at 全是绝对坐标。
const HOST_INSPECT = {
  page: '=STUB/1',
  pageType: 'Schematic',
  placementTotal: 3,
  placements: [
    {
      type: 'Function', objectId: '1', name: '-K1', symbolName: 'FA3', variant: 0, location: [100, 200],
      pins: [{ location: [100, 204], direction: 'Up', index: 0 }, { location: [100, 196], direction: 'Down', index: 1 }],
      propertyPlacements: [{ at: [112, 204], text: '-K1' }],
    },
    {
      type: 'Function', objectId: '2', name: '-K2', symbolName: 'FA3', variant: 0, location: [100, 200],
      pins: [{ location: [100, 204], direction: 'Up', index: 0 }],
    },
    {
      type: 'Function', objectId: '3', name: '-K3', symbolName: 'CO', variant: 0, location: [160, 200],
      pins: [{ location: [100, 204], direction: 'Up', index: 0 }],
    },
  ],
  functions: [{ name: '=+-K1' }, { name: '=+-K2' }, { name: '=+-K3' }],
}
const HOST_CHECK = {
  problems: [],
  warnings: ['设备标识重复：-K1 ×2'],
  summary: { sharedPinPoints: 1, symbols: 3 },
  duplicateTags: ['-K1 ×2'],
  offGridSample: [],
  noTagSample: [],
  info: [],
}

const READY_STATUS = {
  ready: true,
  currentProject: { name: 'stub', path: 'D:\\projects\\stub.elk', pageCount: 1, isLocked: false, isReadOnly: false },
  visiblePage: '=STUB/1',
  openProjects: [{ name: 'stub', path: 'D:\\projects\\stub.elk' }],
  symbolLibraries: ['GB_symbol'],
}

// ===========================================================================
console.log('\n── C-1：validate 没跑成不得 pass（check + inspect 都失败）──')
{
  const api = await init(spawnServer('errors-both', { env: { STUB_ERROR_OPS: 'check,inspect' } }))
  const r = await api.callResult('validate', { project: 'stub', page: '=STUB/1', expectDevices: ['-F1', '-K9'] })
  const p = r.parsed
  check('validate 仍返回可读结果（非传输错误）', r.isError === false && p !== null)
  check('check+inspect 都失败 → verdict=fail（不再 pass）', p?.verdict === 'fail', String(p?.verdict))
  check('errors 写明「校验未能执行」', (p?.errors ?? []).some((e) => String(e).includes('校验未能执行')), JSON.stringify(p?.errors ?? []).slice(0, 120))
  check('errors 同时带 check 与 inspect 的失败原因', (p?.errors ?? []).some((e) => String(e).includes('check')) && (p?.errors ?? []).some((e) => String(e).includes('inspect')), JSON.stringify(p?.errors ?? []))
  check('hint 不再说「可以交付」', !String(p?.hint ?? '').includes('可以交付') && String(p?.hint ?? '').includes('没跑完'), String(p?.hint ?? '').slice(0, 80))
  check('validationIncomplete=true / geometrySkipped 有值', p?.validationIncomplete === true && typeof p?.geometrySkipped === 'string')
  check('hostError 保留', p?.hostError?.code === 'STUB_ERROR')
  check('expectDevices 未误报器件缺失', Array.isArray(p?.intent?.missing) && p.intent.missing.length === 0 && p?.intent?.found === null && typeof p?.intent?.skipped === 'string', JSON.stringify(p?.intent))
  check('errors 里没有「器件没找到」', !(p?.errors ?? []).some((e) => String(e).includes('器件没找到')))
  await api.close()
}

console.log('\n── C-1：仅 check 失败 / 仅 inspect 失败 ──')
{
  const api = await init(spawnServer('errors-check', { env: { STUB_ERROR_OPS: 'check' } }))
  const r = await api.callResult('validate', { project: 'stub', page: '=STUB/1' })
  check('仅 check 失败 → verdict=fail', r.parsed?.verdict === 'fail', String(r.parsed?.verdict))
  check('仅 check 失败：errors 指出 check', (r.parsed?.errors ?? []).some((e) => String(e).includes('check')), JSON.stringify(r.parsed?.errors ?? []).slice(0, 100))
  check('仅 check 失败：结构读到了（不误报 geometrySkipped）', r.parsed?.geometrySkipped === undefined && r.parsed?.validationIncomplete === true)
  await api.close()
}
{
  const api = await init(spawnServer('errors-inspect', { env: { STUB_ERROR_OPS: 'inspect' } }))
  const r = await api.callResult('validate', { project: 'stub', page: '=STUB/1', expectDevices: ['-F1'] })
  check('仅 inspect 失败 → verdict=fail', r.parsed?.verdict === 'fail', String(r.parsed?.verdict))
  check('仅 inspect 失败：errors 指出 inspect 且带 inspectError', (r.parsed?.errors ?? []).some((e) => String(e).includes('inspect')) && r.parsed?.inspectError?.code === 'STUB_ERROR', JSON.stringify(r.parsed?.inspectError))
  check('仅 inspect 失败：geometrySkipped 有值 / intent 未误报缺失', typeof r.parsed?.geometrySkipped === 'string' && r.parsed?.intent?.missing?.length === 0 && r.parsed?.intent?.found === null)
  await api.close()
}

// ===========================================================================
console.log('\n── C-3 + C-9：宿主形状（绝对坐标）+ hostCovers 不吞 shared_pin_point / duplicate_symbol ──')
{
  const api = await init(spawnServer('shape', {
    env: {
      STUB_CHECK_JSON: JSON.stringify(HOST_CHECK),
      STUB_INSPECT_JSON: JSON.stringify(HOST_INSPECT),
    },
  }))
  const v = await api.callResult('validate', { project: 'stub', page: '=STUB/1', grid: 4, pageSize: [420, 297] })
  const p = v.parsed
  const kinds = (p?.geometry ?? []).map((g) => g.kind)
  const sharedWheres = (p?.geometry ?? []).filter((g) => g.kind === 'shared_pin_point').map((g) => g.where)
  check('宿主有 duplicateTags 时 geometry 仍报 duplicate_symbol', kinds.includes('duplicate_symbol'), JSON.stringify(kinds))
  check('宿主有 sharedPinPoints 时 geometry 仍报 shared_pin_point', kinds.includes('shared_pin_point'), JSON.stringify(kinds))
  check('共点坐标是真实的 (100, 204)，不是二次加 origin 的假坐标', sharedWheres.length === 1 && sharedWheres[0] === '(100, 204)', JSON.stringify(sharedWheres))
  check('不出现 (200, 408) 这类二次加 origin 的假坐标', !JSON.stringify(p?.geometry ?? []).includes('(200, 408)') && !JSON.stringify(p?.geometry ?? []).includes('(400, 408)'))
  check('errors 里有共点 + 叠放（不再被宿主 summary 静默压制）', (p?.errors ?? []).some((e) => String(e).includes('(100, 204)')) && (p?.errors ?? []).some((e) => String(e).includes('同一个符号变体')), JSON.stringify(p?.errors ?? []).slice(0, 200))
  const s = await api.callJson('page_inspect', { format: 'structure', project: 'stub', page: '=STUB/1', view: 'summary' })
  check('summary.bounds = (100,196)-(160,204) 60×8（绝对坐标未再加 origin）',
    s.bounds?.min?.[0] === 100 && s.bounds?.min?.[1] === 196 && s.bounds?.max?.[0] === 160 && s.bounds?.max?.[1] === 204 && s.bounds.width === 60 && s.bounds.height === 8,
    JSON.stringify(s.bounds))
  const l = await api.callJson('page_inspect', { format: 'structure', project: 'stub', page: '=STUB/1', view: 'list' })
  check('view=list 行带 0 基下标 i（可当 select.index 用）', l.rows?.map((row) => row.i).join(',') === '0,1,2', JSON.stringify((l.rows ?? []).map((row) => row.i)))
  check('view=list 行仍带 objectId 对应 id', l.rows?.[0]?.id === '1' && l.rows?.[2]?.id === '3')
  await api.close()
}

// ===========================================================================
console.log('\n── 主流程服务器（status ready、项目 stub）：C-4/C-6/C-7/C-2/C-17/S-3 ──')
{
  const api = await init(spawnServer('main', {
    env: {
      STUB_STATUS_JSON: JSON.stringify(READY_STATUS),
      STUB_MOVE_JSON: JSON.stringify({ ok: true, page: '=STUB/B1', moved: true, from: [100, 200], to: [120, 220], dryRun: false }),
      STUB_RELABEL_JSON: JSON.stringify({ ok: true, page: '=STUB/B1', renamed: true, from: '-K1', to: '-K2' }),
      STUB_DELETE_JSON: JSON.stringify({ ok: true, page: '=STUB/B1', deleted: true }),
    },
  }))

  console.log('  · C-4 claim 身份')
  const claim = await api.callJson('workspace', { action: 'claim', project: 'stub', page: '=STUB/C1' })
  check('省略 owner 的 claim 记成 mcp:<pid>（不是 unknown）', claim.claimed === true && String(claim.owner ?? '').startsWith('mcp:'), String(claim.owner))
  const selfEdit = await api.callJson('page_edit', { action: 'set_properties', project: 'stub', page: '=STUB/C1', set: { PAGE_COUNTER: '7' } })
  check('自己 claim 的页自己可写（不再被 CLAIMED 自锁）', selfEdit?.values?.PAGE_COUNTER === '1', JSON.stringify(selfEdit ?? {}).slice(0, 80))
  const claimThenCreate = await api.callJson('page_create', { project: 'stub', name: '=STUB/C1' })
  check('claim 后 page_create 该页不报占位失败', claimThenCreate.created === true && claimThenCreate.claim?.claimed !== false && !String(claimThenCreate.hint ?? '').includes('占位失败'), JSON.stringify(claimThenCreate.claim ?? null))

  console.log('  · C-7 省略 project 的 page_create')
  const auto = await api.callJson('page_create', { name: '=STUB/P8', nodes: [] })
  check('省略 project 建页不带虚假「占位失败」', auto.created === true && auto.claim?.claimed !== false && !String(auto.hint ?? '').includes('占位失败') && auto.claim?.code !== 'BAD_ARGUMENT', JSON.stringify(auto.claim ?? null))
  const locksAfterAuto = (await api.callJson('workspace', { action: 'plan_get', project: 'stub' })).locks ?? {}
  check('省略 project 时从 status 解析当前项目并占位', Boolean(locksAfterAuto['=STUB/P8']) && String(locksAfterAuto['=STUB/P8'].owner ?? '').startsWith('mcp:'), JSON.stringify(locksAfterAuto['=STUB/P8'] ?? null))

  console.log('  · C-6 dryRun 不入缓存 / 不占位')
  const countCreate = () => api.entries().filter((entry) => entry.op === 'page_create').length
  const beforeDry = countCreate()
  const dry = await api.callJson('page_create', { project: 'stub', name: '=STUB/P9', dryRun: true, nodes: [{ symbol: 'FA3', at: [40, 200] }] })
  const locksAfterDry = (await api.callJson('workspace', { action: 'plan_get', project: 'stub' })).locks ?? {}
  check('dryRun 成功返回且不占位', dry.unchanged !== true && locksAfterDry['=STUB/P9'] === undefined, JSON.stringify(dry).slice(0, 60))
  const realAfterDry = await api.callJson('page_create', { project: 'stub', name: '=STUB/P9', nodes: [{ symbol: 'FA3', at: [40, 200] }] })
  check('dryRun 后的正式建页真的发到 bridge（不是 unchanged）', realAfterDry.created === true && realAfterDry.unchanged === undefined && countCreate() - beforeDry === 2, `calls=${countCreate() - beforeDry}`)
  check('正式建页后才写占位', Boolean(((await api.callJson('workspace', { action: 'plan_get', project: 'stub' })).locks ?? {})['=STUB/P9']))

  console.log('  · C-6 删页 / append / page_edit 后缓存失效')
  const firstP2 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P2', nodes: [] })
  const delP2 = await api.callJson('page_delete', { project: 'stub', page: '=STUB/P2' })
  const againP2 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P2', nodes: [] })
  check('create → delete → create 不再 unchanged', firstP2.created === true && delP2.deleted === true && againP2.created === true && againP2.unchanged === undefined, JSON.stringify(againP2).slice(0, 70))
  const firstP3 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P3', nodes: [] })
  const appendP3 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P3', append: true, nodes: [] })
  check('append 不在签名里 → 与普通 create 区分开', firstP3.created === true && appendP3.unchanged === undefined && appendP3.created === true)
  const firstP4 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P4', nodes: [] })
  const editP4 = await api.callJson('page_edit', { action: 'set_properties', project: 'stub', page: '=STUB/P4', set: { PAGE_COUNTER: '9' } })
  const againP4 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P4', nodes: [] })
  check('page_edit 改过这一页后，旧定义重建不回 unchanged', firstP4.created === true && editP4?.values?.PAGE_COUNTER === '1' && againP4.created === true && againP4.unchanged === undefined)
  const forcedP4 = await api.callJson('page_create', { project: 'stub', name: '=STUB/P4', nodes: [], force: true })
  check('force:true 仍可强制重建', forcedP4.created === true && forcedP4.unchanged === undefined)

  console.log('  · C-2 / C-17.2 set_properties 转发 index + objectId')
  const propsCall = await api.callJson('page_edit', { action: 'set_properties', project: 'stub', page: '=STUB/1', select: { objectId: '77', index: 3 }, get: ['FUNC_COMMENT'] })
  const propsArgs = api.last('props')?.args ?? {}
  check('props selector 带 objectId 原文', propsArgs.selector?.objectId === '77', JSON.stringify(propsArgs.selector))
  check('props selector 带 index 原文（以前漏传）', propsArgs.selector?.index === 3, JSON.stringify(propsArgs.selector))
  check('props 调用成功返回', propsCall?.values?.PAGE_COUNTER === '1')

  console.log('  · C-17.10 只读 get 不占位、不续期、不被别人的占位挡')
  const lockPath = join(api.localAppData, 'eplan-mcp', 'projects', 'stub', 'lock.json')
  const foreignLock = { owner: 'other-session', at: new Date().toISOString(), by: 'mcp:999999' }
  const readLocksFile = () => JSON.parse(readFileSync(lockPath, 'utf8')).pages
  writeFileSync(lockPath, JSON.stringify({ updatedAt: new Date().toISOString(), pages: { '=STUB/R1': foreignLock } }), 'utf8')
  let readBlocked = null
  let readBack = null
  try {
    readBack = await api.callJson('page_edit', { action: 'set_properties', project: 'stub', page: '=STUB/R1', get: ['PAGE_COUNTER'] })
  } catch (error) { readBlocked = error }
  check('只读 get 不被别人的占位挡住', !readBlocked && readBack?.values?.PAGE_COUNTER === '1', readBlocked?.message?.slice(0, 80))
  check('只读 get 不改占位归属/时间', readLocksFile()['=STUB/R1']?.owner === 'other-session' && readLocksFile()['=STUB/R1']?.at === foreignLock.at)
  let writeBlocked = null
  try {
    await api.callJson('page_edit', { action: 'set_properties', project: 'stub', page: '=STUB/R1', set: { PAGE_COUNTER: '2' } })
  } catch (error) { writeBlocked = error }
  check('别人占着时写操作仍被 CLAIMED 挡住', writeBlocked?.code === 'CLAIMED', writeBlocked?.message?.slice(0, 70))
  let deleteBlocked = null
  try {
    await api.callJson('page_delete', { project: 'stub', page: '=STUB/R1' })
  } catch (error) { deleteBlocked = error }
  check('别人占着时 page_delete 仍被 CLAIMED 挡住', deleteBlocked?.code === 'CLAIMED', deleteBlocked?.message?.slice(0, 70))

  console.log('  · C-17.11 批量 summarizeEdit 保留 moved / renamed / deleted')
  const batch = await api.callJson('page_edit', {
    project: 'stub',
    page: '=STUB/B1',
    ops: [
      { action: 'relocate', select: { objectId: '1' }, at: [120, 220] },
      { action: 'relabel', select: { objectId: '1' }, to: '-K2' },
      { action: 'delete_placement', select: { objectId: '1' } },
    ],
  })
  check('批量三步都成功', batch?.ok === true && batch?.done === 3, JSON.stringify(batch).slice(0, 100))
  check('relocate 摘要保留 moved:true', batch?.results?.[0]?.summary?.moved === true, JSON.stringify(batch?.results?.[0]?.summary ?? null))
  check('relabel 摘要保留 renamed:true', batch?.results?.[1]?.summary?.renamed === true, JSON.stringify(batch?.results?.[1]?.summary ?? null))
  check('delete_placement 摘要保留 deleted:true', batch?.results?.[2]?.summary?.deleted === true, JSON.stringify(batch?.results?.[2]?.summary ?? null))
  // C-17.2：宿主已支持 relabel 用 select.index（仅 Function）；JS 侧把 index 原样透传。
  const relabelByIndex = await api.callJson('page_edit', { action: 'relabel', project: 'stub', page: '=STUB/B1', select: { index: 0 }, to: '-K9' })
  const relabelArgs = api.last('placement_relabel')?.args ?? {}
  check('relabel 支持 index-only 且原样透传（selector.index=0）', relabelByIndex?.renamed === true && relabelArgs.selector?.index === 0 && relabelArgs.to === '-K9', JSON.stringify(relabelArgs.selector ?? null))

  console.log('  · C-17.1 annotate verified 透传')
  await api.callJson('symbol_catalog', { action: 'annotate', symbol: 'FA3', concept: '三极断路器', usage: '主回路', verified: true, project: 'stub' })
  const verifiedArgs = api.last('knowledge_annotate')?.args ?? {}
  check('annotate verified:true 传给宿主', verifiedArgs.verified === true, JSON.stringify(verifiedArgs).slice(0, 120))
  await api.callJson('symbol_catalog', { action: 'annotate', symbol: 'FA3', concept: '三极断路器', usage: '主回路', project: 'stub' })
  check('annotate 省略 verified → false（derived）', api.last('knowledge_annotate')?.args?.verified === false)

  console.log('  · C-17.7 pins 外层 library 与条目库冲突要报错')
  const libConflict = await api.callResult('symbol_catalog', { action: 'pins', symbols: [{ symbol: 'BP', library: 'SPECIAL' }], library: 'GB_symbol', project: 'stub' })
  check('外层库≠条目库 → BAD_ARGUMENT（不再静默查错库）', libConflict.isError === true && libConflict.parsed?.code === 'BAD_ARGUMENT' && String(libConflict.parsed?.message ?? '').includes('SPECIAL') && String(libConflict.parsed?.message ?? '').includes('GB_symbol'), libConflict.parsed?.message?.slice(0, 90))
  await api.callJson('symbol_catalog', { action: 'pins', symbols: [{ symbol: 'BP', library: 'SPECIAL' }], project: 'stub' })
  check('无外层库时用条目库 SPECIAL', api.last('symbol_info')?.args?.library === 'SPECIAL', JSON.stringify(api.last('symbol_info')?.args ?? null).slice(0, 100))

  console.log('  · C-17.8 中文短词概念不再误配')
  const shortWord = await api.callJson('symbol_catalog', { action: 'search', keyword: '电', project: 'stub' })
  check('单字「电」不返回 concepts', shortWord.concepts === undefined && shortWord.matchedCount === 0, JSON.stringify(shortWord).slice(0, 100))
  const fullWord = await api.callJson('symbol_catalog', { action: 'search', keyword: '断路器', project: 'stub' })
  check('「断路器」仍命中概念（FA3）', Array.isArray(fullWord.concepts) && fullWord.concepts.some((c) => c.symbols?.includes('FA3')), JSON.stringify(fullWord.concepts ?? []).slice(0, 100))

  console.log('  · C-11 台账目录围栏 + 项目名/.elk 路径归一')
  for (const bad of ['..', '.', 'CON', 'NUL', 'COM1', '...', 'prn.txt']) {
    const r = await api.callResult('workspace', { action: 'plan_put', project: bad, plan: [{ page: 'x' }] })
    check(`plan_put project=${JSON.stringify(bad)} → BAD_ARGUMENT`, r.isError === true && r.parsed?.code === 'BAD_ARGUMENT', r.parsed?.message?.slice(0, 70))
  }
  check('projects/ 之外没有落 plan.jsonl', !existsSync(join(api.localAppData, 'eplan-mcp', 'plan.jsonl')))
  const pathPlan = await api.callJson('workspace', { action: 'plan_put', project: 'D:\\projects\\demo.elk', plan: [{ page: '=D/1', title: 't' }] })
  check('.elk 完整路径归一到 projects\\demo\\plan.jsonl', String(pathPlan.file ?? '').endsWith(join('projects', 'demo', 'plan.jsonl')), pathPlan.file)
  const byName = await api.callJson('workspace', { action: 'plan_get', project: 'demo' })
  check('用项目名读得到同一份台账', byName.count === 1 && byName.entries?.[0]?.page === '=D/1')

  console.log('  · S-3 TTL 说明 + 5.3 brief lockPolicy')
  const pg = await api.callJson('workspace', { action: 'plan_get', project: 'stub' })
  check('plan_get 带 lockPolicy（占位 6h / 写入门 20min）', pg.lockPolicy?.claimTtlHours === 6 && pg.lockPolicy?.writeGuardMinutes === 20, JSON.stringify(pg.lockPolicy ?? null).slice(0, 100))
  const brief = await api.callJson('workspace', { action: 'brief' })
  check('brief ready 时也带 lockPolicy', brief.ready === true && brief.lockPolicy?.writeGuardMinutes === 20 && brief.lockPolicy?.claimTtlHours === 6)

  console.log('  · 工具面：假参数 template 已移除、verified / eplanExe 已在 schema')
  const listed = await api.rpc('tools/list', {})
  const tools = listed?.tools ?? []
  const toolOf = (name) => tools.find((tool) => tool.name === name)
  check('page_create schema 不再有 template（宿主没实现的假参数）', toolOf('page_create')?.inputSchema?.properties?.template === undefined, JSON.stringify(Object.keys(toolOf('page_create')?.inputSchema?.properties ?? {})))
  check('symbol_catalog schema 有 verified', Boolean(toolOf('symbol_catalog')?.inputSchema?.properties?.verified))
  check('workspace schema 有 eplanExe / variant / projectPath', Boolean(toolOf('workspace')?.inputSchema?.properties?.eplanExe) && Boolean(toolOf('workspace')?.inputSchema?.properties?.variant) && Boolean(toolOf('workspace')?.inputSchema?.properties?.projectPath))
  check('page_edit select schema 仍是 objectId/deviceTag/index', ['objectId', 'deviceTag', 'index'].every((key) => Boolean(toolOf('page_edit')?.inputSchema?.properties?.select?.properties?.[key])))

  console.log('  · C-5(a) timeoutMs 写进 bridge args')
  const entries = api.entries()
  check('所有 bridge 请求都带数字 timeoutMs', entries.length > 0 && entries.every((entry) => typeof entry.args?.timeoutMs === 'number' && entry.args.timeoutMs > 0), `n=${entries.length} bad=${JSON.stringify(entries.filter((entry) => typeof entry.args?.timeoutMs !== 'number').map((entry) => entry.op))}`)
  await api.close()
}

// ===========================================================================
console.log('\n── C-17.9 page_delete 失败时还原占位（不留下幽灵锁）──')
{
  const api = await init(spawnServer('delete-fail', { env: { STUB_ERROR_OPS: 'page_delete' } }))
  const claim = await api.callJson('workspace', { action: 'claim', project: 'stub', page: '=STUB/GHOST' })
  const before = (await api.callJson('workspace', { action: 'plan_get', project: 'stub' })).locks?.['=STUB/GHOST']
  const failed = await api.callResult('page_delete', { project: 'stub', page: '=STUB/GHOST' })
  check('page_delete 失败如实返回错误', failed.isError === true && failed.parsed?.code === 'STUB_ERROR')
  const after = (await api.callJson('workspace', { action: 'plan_get', project: 'stub' })).locks ?? {}
  check('失败后原有占位被还原（owner/at 不变）', after['=STUB/GHOST']?.owner === before?.owner && after['=STUB/GHOST']?.at === before?.at && after['=STUB/GHOST']?.by === before?.by, JSON.stringify(after['=STUB/GHOST'] ?? null))
  const failed2 = await api.callResult('page_delete', { project: 'stub', page: '=STUB/GHOST2' })
  const after2 = (await api.callJson('workspace', { action: 'plan_get', project: 'stub' })).locks ?? {}
  check('删除不存在的页失败后不留下占位', failed2.isError === true && after2['=STUB/GHOST2'] === undefined)
  await api.close()
}

// ===========================================================================
console.log('\n── C-5(b)：慢但健康的 present（12.5 s page_open）不被误判/不被 90 s 熔断 ──')
{
  const api = await init(spawnServer('slow', { env: { STUB_DELAYS: 'page_open=12500' } }))
  const started = Date.now()
  const firstRaw = await api.callRaw('workspace', { action: 'present', project: 'stub', page: '=STUB/1', present: { waitMs: 20000 } }, 30000)
  const elapsed = Date.now() - started
  const first = JSON.parse(firstRaw.content?.find?.((b) => b.type === 'text')?.text ?? '{}')
  const images = (firstRaw.content ?? []).filter((b) => b.type === 'image').length
  check('12.5 秒的 present 等到 done（没有被 10 秒探针提前收摊）', first.state === 'done' && elapsed >= 12000, `state=${first.state} elapsed=${elapsed}ms`)
  check('done 带渲染图', images === 1 && first.visible === true, `images=${images}`)
  check('不再出现 epanUnresponsive 误报', first.epanUnresponsive === undefined && !String(first.hint ?? '').includes('2 秒探针'), JSON.stringify(Object.keys(first)))
  const second = await api.callJson('workspace', { action: 'present', project: 'stub', page: '=STUB/1', present: { waitMs: 1000 } }, 15000)
  check('紧接着再 present 同一页不被 90 秒熔断（state=running，不是 failed）', second.state === 'running' && second.error === undefined && second.blocked === undefined, JSON.stringify(second).slice(0, 120))
  check('页面没有被 markStuck（第二次拿到新 jobId）', second.jobId !== first.jobId)
  await api.close()
}

// ===========================================================================
console.log('\n── C-5：只有真的 EPLAN_BLOCKED_BY_DIALOG 才 markStuck；blocked 结果不能把熔断清掉 ──')
{
  const api = await init(spawnServer('blocked', { env: { STUB_BLOCK_OPS: 'page_open' } }))
  const first = await api.callJson('workspace', { action: 'present', project: 'stub', page: '=STUB/1', present: { waitMs: 8000 } }, 20000)
  check('被模态框挡住：结果 blocked=true 且 opened.code=EPLAN_BLOCKED_BY_DIALOG', first.state === 'done' && first.blocked === true && first.opened?.code === 'EPLAN_BLOCKED_BY_DIALOG', JSON.stringify(first).slice(0, 140))
  const second = await api.callJson('workspace', { action: 'present', project: 'stub', page: '=STUB/1', present: { waitMs: 3000 } }, 15000)
  check('真实阻塞后的同页 present → 90 秒熔断仍生效（failed）', second.state === 'failed' && second.error?.code === 'EPLAN_BLOCKED_BY_DIALOG', JSON.stringify(second).slice(0, 140))
  await api.close()
}

// ===========================================================================
console.log('\n── C-8 page_inspect format=both 在 look 失败时显式 renderError + isError ──')
{
  const api = await init(spawnServer('look-fail', { env: { STUB_ERROR_OPS: 'look' } }))
  const r = await api.callResult('page_inspect', { format: 'both', project: 'stub', page: '=STUB/1' }, 20000)
  check('both 渲染失败 → isError=true', r.isError === true)
  check('文本里保留结构 + renderError{code,message}', r.parsed !== null && r.parsed.totals !== undefined && r.parsed.renderError?.code === 'STUB_ERROR' && String(r.parsed.renderError?.message ?? '').includes('STUB'), JSON.stringify(r.parsed?.renderError ?? null))
  check('hint 明说不是「结构+图」都成功', String(r.parsed?.hint ?? '').includes('渲染失败') && !String(r.parsed?.hint ?? '').includes('可以交付'))
  check('没有图片块', r.images === 0)
  await api.close()
}

// ===========================================================================
console.log('\n── 5.3 status/brief：桥接通但无项目 → NO_PROJECT + open_project（不是 launch）──')
{
  const api = await init(spawnServer('guidance', { env: { STUB_STATUS_JSON: JSON.stringify({ ready: false, currentProject: null, openProjects: [] }) } }))
  const status = await api.callJson('workspace', { action: 'status' })
  check('status: eplanCode=NO_PROJECT（不再是 EPLAN_NOT_RUNNING）', status.ready === false && status.eplanCode === 'NO_PROJECT', String(status.eplanCode))
  check('status: nextSteps 指向 open_project', String(status.nextSteps?.[0] ?? '').includes('open_project') && !String(status.nextSteps?.[0] ?? '').includes('launch'), String(status.nextSteps?.[0] ?? '').slice(0, 80))
  check('status: message 说明没有加载项目', String(status.message ?? '').includes('没有加载任何项目'))
  const brief = await api.callJson('workspace', { action: 'brief' })
  check('brief: eplanCode=NO_PROJECT 且给出 eplan 原因', brief.ready === false && brief.eplanCode === 'NO_PROJECT' && brief.eplan?.reachable === true && brief.eplan?.code === 'NO_PROJECT', JSON.stringify(brief.eplan ?? null).slice(0, 100))
  check('brief: message 说明没有加载项目', String(brief.message ?? '').includes('没有加载任何项目'))
  check('brief: nextSteps 指向 open_project，不是 launch', String(brief.nextSteps?.[0] ?? '').includes('open_project') && !String(brief.nextSteps?.[0] ?? '').includes('launch'), String(brief.nextSteps?.[0] ?? '').slice(0, 80))
  // C-7 skip path：status 解析不到当前项目 → page_create 跳过自动占位，不报错不告警。
  const noProjCreate = await api.callJson('page_create', { name: '=STUB/N1', nodes: [] })
  check('解析不到当前项目时跳过占位且不告警', noProjCreate.created === true && noProjCreate.claim === undefined && !String(noProjCreate.hint ?? '').includes('占位失败') && !String(noProjCreate.hint ?? '').includes('台账动作需要 project'), JSON.stringify(noProjCreate).slice(0, 120))
  await api.close()
}

// ===========================================================================
console.log('\n── C-10 launch 转发配置 eplanExe/variant；.elk 不再当 exe ──')
{
  const customExe = 'C:\\CustomEPLAN\\Platform\\2.9.4\\Bin\\Eplan.exe'
  const api = await init(spawnServer('launch', {
    env: { STUB_STATUS_JSON: JSON.stringify({ ready: false, currentProject: null, openProjects: [] }) },
    config: { eplanExe: customExe, eplanVariant: 'Electric P8 Custom' },
  }))
  const launched = await api.callJson('workspace', { action: 'launch', force: true, projectPath: 'D:\\projects\\demo.elk' }, 90000)
  const args1 = api.last('launch')?.args ?? {}
  check('launch 转发配置的 eplanExe', args1.path === customExe, String(args1.path))
  check('launch 转发配置的 eplanVariant', args1.variant === 'Electric P8 Custom', String(args1.variant))
  check('projectPath 作为项目传给 bridge', String(args1.project ?? '').toLowerCase().endsWith('demo.elk'), String(args1.project))
  check('launch 结果带 projectPath', String(launched.projectPath ?? '').toLowerCase().endsWith('demo.elk'))
  await api.callJson('workspace', { action: 'launch', force: true, path: 'D:\\projects\\demo2.elk' }, 90000)
  const args2 = api.last('launch')?.args ?? {}
  check('顶层 path 传 .elk 时不会被当成 exe', args2.path === customExe && String(args2.project ?? '').toLowerCase().endsWith('demo2.elk'), `path=${args2.path} project=${args2.project}`)
  await api.close()
}

// ===========================================================================
console.log('\n── C-14 stdin EOF 后自动清理 bridge 并退出 ──')
{
  const api = await init(spawnServer('eof'))
  const status = await api.callJson('workspace', { action: 'status' }, 20000)
  check('EOF 前 server 正常工作（已拉起 stub bridge）', status.ready === false && api.entries().length > 0)
  api.child.stdin.end()
  const exited = await waitExit(api.child, 4000)
  check('stdin.end() 后 4 秒内 server 自行退出（不再悬挂）', exited, `exitCode=${api.child.exitCode}`)
  check('退出码为 0', api.child.exitCode === 0 || api.child.signalCode !== null, `code=${api.child.exitCode} signal=${api.child.signalCode}`)
  await api.close()
}

console.log(`\n${failures.length === 0 ? '全部通过' : `${failures.length} 项失败`}：${passed} 项通过`)
if (failures.length > 0) {
  console.log('失败项：')
  for (const label of failures) console.log(`  - ${label}`)
}
process.exitCode = failures.length === 0 ? 0 : 1
