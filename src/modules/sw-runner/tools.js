import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { workspace, writable, input } from './paths.js'
import { beginProgress, currentStatus } from './live.js'

export const name = 'sw-runner'
export const inject = ['tools']
const here = path.dirname(fileURLToPath(import.meta.url))
const sw = path.resolve(here, '../sw')
const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
const redist = 'C:/Program Files/SOLIDWORKS Corp/SOLIDWORKS/api/redist'
const exec = promisify(execFile)
const env = { ...process.env }
const run = (exe, args, cwd, timeout = 60000) => exec(exe, args, {
  cwd, timeout, windowsHide: true, env, maxBuffer: 4194304, encoding: 'utf8',
})

let python
export async function findPython() {
  if (python) return python
  const failed = []
  for (const [exe, ...prefix] of [[process.env.SW_MCP_PYTHON], ...[sw, path.join(sw, 'server/analysis'), workspace]
    .map(d => [path.join(d, '.venv/Scripts/python.exe')]), ['python'], ['py', '-3']]) {
    if (!exe) continue
    try {
      const { stdout } = await run(exe, [...prefix, '-I', '-B', '-c',
        'import sys,OCP,PIL,numpy; print(sys.executable)'], here, 30000)
      if (path.isAbsolute(stdout.trim())) return python = stdout.trim()
    } catch (e) { failed.push(exe + ': ' + (e.stderr || e.code)) }
  }
  throw Error('Python with OCP/PIL/numpy required: ' + failed.join('\n'))
}

// DSH requires a lossless JSON round trip, including nested coordinates.
function parseResult(text) {
  return JSON.parse(text, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Non-finite SW result at ' + key)
    return Object.is(value, -0) ? 0 : value
  })
}

async function section(a, tmp) {
  const action = a.action || 'info'
  const file = input(a.targetPath, /\.(?:step|stp)$/i)
  const q = { action, path: file, axis: a.axis || 'Z', at: a.at ?? 0 }
  if (action === 'diff') q.other = input(a.otherPath, /\.(?:step|stp)$/i)
  if (action === 'section') {
    const out = writable(a.outDir || 'CAD核验/' + randomUUID())
    q.image = writable('剖面-' + randomUUID() + '.png', out, out)
    await fs.mkdir(out, { recursive: true })
  }
  const py = await findPython()
  await fs.writeFile(path.join(tmp, 'section.json'), JSON.stringify(q))
  const { stdout } = await run(py, ['-I', '-B', '-X', 'utf8', path.join(here, 'section.py')], tmp, 300000)
  return { ok: true, python: py, ...parseResult(stdout.trim().split(/\r?\n/).at(-1)) }
}

const flags = ['/nologo', '/noconfig', '/utf8output', '/codepage:65001', '/optimize+', '/platform:x64', '/r:System.dll', '/r:System.Core.dll']
// Resident hosts retain this list while csc reads the latest files from disk.
const sources = ['Runtime.cs', 'SwSdk.cs', 'SwVerify.cs', 'BackgroundDesktop.cs'].map(f => path.join(here, f))
const dlls = ['sldworks', 'swconst'].map(id => 'SolidWorks.Interop.' + id + '.dll')
const dependencies = [csc, ...sources, ...dlls.map(f => path.join(redist, f))]
const cache = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(),'AppData/Local'), 'DSH', 'sw-runner')
const index = path.join(cache, 'current.json'), lock = path.join(cache, 'building')
const slotName = /^build-[a-z0-9]{6}$/i
const artifacts = dir => ['Runner.exe', ...dlls].map(f => path.join(dir, f))

async function stamp(files) {
  return JSON.stringify(await Promise.all(files.map(async f => {
    const st = await fs.stat(f, { bigint: true })
    return [f, String(st.ino), String(st.size), String(st.mtimeNs), String(st.ctimeNs)]
  })))
}
const version = async () => JSON.stringify([1, flags, await stamp(dependencies)])
async function cached(key) {
  try {
    const entry = JSON.parse(await fs.readFile(index, 'utf8'))
    if (entry?.key !== key || !slotName.test(entry.slot)) return
    const files = artifacts(path.join(cache, entry.slot))
    if (entry.outputs === await stamp(files)) return files[0]
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err
  }
}

// Separate DSH processes share a compiler lock. Publish only the complete
// Runner + Interop set. Requests, user DLLs and results stay per invocation.
async function runner() {
  const key = await version()
  await fs.mkdir(cache, { recursive: true })
  const since = Date.now()
  for (;;) {
    const exe = await cached(key)
    if (exe) return exe
    try { await fs.mkdir(lock); break } catch (err) {
      if (err.code !== 'EEXIST') throw err
      const state = await fs.stat(lock).catch(() => null)
      if (state && Date.now() - state.mtimeMs > 70000) await fs.rmdir(lock).catch(() => {})
      if (Date.now() - since > 75000) throw Error('SW_COMPILE: cache lock timeout')
      await new Promise(resolve => setTimeout(resolve, 60))
    }
  }
  let staging
  try {
    const existing = await cached(key)
    if (existing) return existing
    staging = await fs.mkdtemp(path.join(cache, 'build-'))
    const files = artifacts(staging)
    await Promise.all(dlls.map(f => fs.copyFile(path.join(redist, f), path.join(staging, f))))
    await run(csc, [...flags, '/target:exe', '/out:Runner.exe', '/r:System.Web.Extensions.dll',
      ...dlls.map(f => '/r:' + f), ...sources], staging)
    if (key !== await version()) throw Error('SW_COMPILE: inputs changed while building')
    const manifest = { key, slot: path.basename(staging), outputs: await stamp(files) }
    const ready = path.join(staging, 'ready.json')
    await fs.writeFile(ready, JSON.stringify(manifest))
    await fs.rename(ready, index)
    staging = undefined
    return files[0]
  } finally {
    await fs.rmdir(lock)
    if (staging) await fs.rm(staging, { recursive: true, force: true })
  }
}

// Old host versions may still be in use. Only retire known files from aged slots.
let nextSweep = 0
async function sweep(live) {
  const now = Date.now()
  if (now < nextSweep) return
  nextSweep = now + 3600000
  for (const entry of await fs.readdir(cache, { withFileTypes: true })) {
    if (!entry.isDirectory() || !slotName.test(entry.name) || entry.name === live) continue
    const dir = path.join(cache, entry.name)
    try {
      if (now - (await fs.lstat(dir)).mtimeMs < 86400000) continue
      for (const file of [...artifacts(dir), path.join(dir, 'ready.json')]) await fs.rm(file, { force: true })
      await fs.rmdir(dir)
    } catch { /* a busy slot can wait */ }
  }
}

export function exportPreview(targetPath) { return execute('on-demand', { targetPath }) }
export async function execute(mode, a = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-sw-'))
  let phase = 'input', scriptPath, source, progress, output, warning
  try {
    if (mode === 'sw_section') return await section(a, tmp)
    const timeout = a.timeoutMs ?? (mode === 'sw_verify' ? 900000 : 300000)
    if (!Number.isInteger(timeout) || timeout < 100 || timeout > 900000) throw Error('timeoutMs 100..900000')
    const q = { mode, timeout, start: a.start === true, stop: a.stop === true, workspace }
    if (mode === 'sw_run') {
      if (!!a.scriptPath === !!a.code) throw Error('Supply one of scriptPath / code')
      q.dir = writable(a.workDir)
      q.entry = a.entry || 'Script.Run'
      if (!/^[\p{L}_][\p{L}\d_]*(?:\.[\p{L}_][\p{L}\d_]*)+$/u.test(q.entry)) throw Error('entry: Class.Method')
      if (a.scriptPath) {
        scriptPath = source = writable(a.scriptPath, q.dir, q.dir)
        if (!/\.cs$/i.test(scriptPath)) throw Error('scriptPath must end in .cs')
      }
      if (a.paramsPath) q.parameters = JSON.parse((await fs.readFile(input(a.paramsPath, /\.json$/i, q.dir), 'utf8')).replace(/^\uFEFF/, ''))
      if (a.code) {
        source = path.join(tmp, 'Inline.cs')
        await fs.writeFile(source, a.code, { flag: 'wx' })
      }
    } else if (mode === 'sw_verify') {
      q.target = input(a.targetPath, /\.sld(?:prt|asm)$/i)
      q.dir = writable(a.outDir || 'CAD核验/' + randomUUID())
      q.poses = a.poses ?? []
      q.views = a.views ?? []
      q.step = a.exportStep === true
    } else if (mode === 'on-demand') {
      q.target = input(a.targetPath, /\.sld(?:prt|asm)$/i)
      q.dir = tmp
    } else if (mode === 'sw_status') {
      if (q.start && q.stop) throw Error('Choose start or stop')
      if (q.stop) {
        if ((await currentStatus()).state !== 'idle') return { ok:false, code:'SW_RETIRE_BUSY', error:'SW_RETIRE_BUSY', locked:true }
        if (a.expectedPid) q.expectedPid = a.expectedPid
        if (a.idleBefore) q.idleBefore = a.idleBefore
      }
    } else throw Error('Unknown SW tool')
    phase = 'compile'
    if (mode !== 'sw_status') {
      try {
        progress = await beginProgress(mode, q.target || scriptPath || q.dir, tmp)
        if (!progress) return { ok:false, code:'SW_BUSY', error:'SW_BUSY', locked:true }
      } catch (err) { warning = err.message }
    }
    const exe = await runner()
    await sweep(path.basename(path.dirname(exe))).catch(() => {})
    if (mode === 'sw_run') await run(csc, [...flags, '/target:library', '/out:Mechanism.dll', '/r:' + exe, source], tmp)
    await fs.writeFile(path.join(tmp, 'request.json'), JSON.stringify(q))
    phase = 'runtime'
    await progress?.wait()
    const { stdout, stderr } = await run(exe, [], tmp, timeout + 240000)
    const result = parseResult(await fs.readFile(path.join(tmp, 'result.json'), 'utf8'))
    return output = { ok: true, ...result, ...(scriptPath && { scriptPath }), stdout, stderr, exitCode: 0 }
  } catch (err) {
    return output = { ok: false, pass: false, phase, ...(scriptPath && { scriptPath }), exitCode: err.code ?? null, stdout: err.stdout || '',
      stderr: err.stderr || '', error: err.stderr || err.stdout || err.message }
  } finally {
    const last = await progress?.finish(output)
    if (output && (warning || last)) output.previewWarning = [output.previewWarning, warning, last].filter(Boolean).join('\n')
    await fs.rm(tmp, { force: true, recursive: true, maxRetries: 4, retryDelay: 250 })
  }
}

const str = { type: 'string', minLength: 1 }, bool = { type: 'boolean' }, num = { type: 'number' }
const array = items => ({ type: 'array', items })
const shape = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required })
const pose = shape({
  name: str, inputs: { type: 'object', additionalProperties: num }, observe: array(str),
  expected: { type: 'object', description: '组件名 → 相对初始角度数值或 {angleDeg,x,y,z}。位置绝对 mm，角度沿主旋转轴右手为正。' },
}, ['name', 'inputs'])

export function apply(ctx) {
  function register(name, description, parameters) {
    ctx.tools.register({
      name, description, parameters, timeoutMs: 1200000, isConcurrencySafe: () => name === 'sw_section',
      output: {
        schema: { type: 'object', properties: { ok: bool, pass: bool }, required: ['ok'], additionalProperties: true },
        render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: args => execute(name, args),
    })
  }
  register('sw_status', '查询专用后台 SW 的 PID、资源、文档、锁和其他桌面 PID。start:true 启动，stop:true 仅关闭无任务且无文档的后台实例。', shape({ start: bool, stop: bool }))
  register('sw_run', 'C# 5。scriptPath 指定 workDir 下的长期脚本，code 为一次性源码，二选一。入口默认 public static void Script.Run(SwSdk s)。'
    + '例 public class Script { public static void Run(SwSdk s){ s.NewPart(); s.Disk("盘",0,0,10,0,5); s.Save("盘.SLDPRT"); } }'
    + ' 用 System.Math、Linq、集合与 SwSdk，Console.WriteLine 输出。s.Param("键") 读取 paramsPath。mm、度。'
    + '用 read 查 dsh插件/dsh-engineering-suite/src/modules/sw-runner/Runtime.cs 中 #region SwSdk 的 public 签名。', shape({
    workDir: str, scriptPath: str, code: str, entry: str, paramsPath: str, timeoutMs: { type: 'integer', minimum: 100, maximum: 900000 },
  }, ['workDir']))
  register('sw_verify', '关闭并只读重开原生件，复核几何、配合、引用、干涉与姿态，输出 JSON/CSV。inputs 按原生角度配合名给绝对度数，距离配合给 mm。'
    + 'observe 用组件实例名，如 齿轮-1。expected 按组件名给相对初始角度或 {angleDeg,x,y,z}，误差限 0.01°/mm。views 用 front/top/right/iso 等。', shape({
    targetPath: str, outDir: str, poses: array(pose), exportStep: bool, views: array(str),
  }, ['targetPath']))
  register('sw_section', 'OCP 复核 STEP。info 为实体、包围盒、体积。section 按 axis/at (mm) 切 PNG。clash 复测实体干涉。diff 另给 otherPath。', shape({
    targetPath: str, outDir: str, action: { enum: ['info', 'section', 'clash', 'diff'], type: 'string' },
    otherPath: str, axis: { type: 'string', enum: ['X', 'Y', 'Z'] }, at: num,
  }, ['targetPath']))
}
