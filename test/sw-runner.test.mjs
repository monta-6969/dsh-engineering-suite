import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, readdirSync, utimesSync, existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { apply, execute, findPython } from 'dsh-engineering-suite/modules/sw-runner/tools.js'
import { workspace, writable } from 'dsh-engineering-suite/modules/sw-runner/paths.js'

const tmp = mkdtempSync(join(workspace, '.runner-test-'))
after(() => rmSync(tmp, { recursive:true, force:true, maxRetries:4 }))

test('Cordis 原生注册及宿主输出', () => {
  const tools = new NativeToolRegistry()
  apply({ tools })
  assert.deepEqual(tools.getAll().map(t=>t.name), ['sw_status','sw_run','sw_verify','sw_section'])
  for (const tool of tools.getAll()) {
    const failure = {ok:false, pass:false, error:'raw error'}
    const [block] = tool.output.render({},failure)
    assert.deepEqual(JSON.parse(block.text),failure)
    assert.equal(tool.parameters.additionalProperties,false)
  }
})

test('workDir 和 scriptPath 拦截越界，冻结路径大小写、穿越、ADS 和设备名', async () => {
  for (const path of ['', workspace, workspace.toLowerCase(), '../outside', 'C:/Windows', 'C:local',
    '\\\\server\\share', '\\\\?\\C:\\tmp', 'dsh插件/a', '工程提示词', '子目录/../DSH插件', '竹序-sw/原型/轴',
    '竹序-SW/reports/V2-Z1.DRAFTBOARD', 'DSH插件./abc', '机构/file.cs:stream', '机构/COM1.cs',
    '~/脚本.cs', ' 工程提示词/agent.md', 'DSH~1/脚本.cs']) {
    assert.throws(()=>writable(path),/SW_PATH/,path)
    const result = await execute('sw_run',{workDir:path,scriptPath:'missing.cs'})
    assert.equal(result.phase,'input')
    assert.match(result.error,/SW_PATH/)
  }
  assert.equal(writable('A/params.json',tmp,tmp),join(tmp,'A/params.json'))
  const denied = await execute('sw_run',{workDir:tmp,scriptPath:'../other.cs'})
  assert.match(denied.error,/SW_PATH/)
  assert.equal((await execute('sw_run',{workDir:tmp,scriptPath:'a.cs',code:'x'})).phase,'input')
})

test('禁止以目录联接或硬链接穿过边界', () => {
  const sub = join(tmp,'real')
  mkdirSync(sub)
  symlinkSync(sub,join(tmp,'alias'),'junction')
  const original = join(sub,'test.cs')
  writeFileSync(original,'original')
  linkSync(original,join(tmp,'other.cs'))
  assert.throws(()=>writable(join(tmp,'alias/new.cs')),/SW_PATH/)
  assert.throws(()=>writable(join(tmp,'other.cs')),/SW_PATH/)
  assert.equal(readFileSync(original,'utf8'),'original')
})

test('内联诊断保留 csc 行号，具名脚本保留原文件，编译失败均无残留', async () => {
  const workDir = join(tmp,'compile')
  mkdirSync(workDir)
  const code = 'public class Script {\n public static void Run(SwSdk s) { @@ }\n}'
  const result = await execute('sw_run',{workDir,code})
  assert.equal(result.phase,'compile')
  assert.match(result.stdout+result.stderr,/Inline\.cs\(2,\d+\).*CS\d+/)
  assert.notEqual(result.exitCode,0)
  assert.equal(result.scriptPath,undefined)
  assert.deepEqual(readdirSync(workDir),[])
  const file=join(workDir,'Geometry.cs')
  writeFileSync(file,code)
  const named=await execute('sw_run',{workDir,scriptPath:'Geometry.cs'})
  assert.match(named.stdout+named.stderr,/Geometry\.cs\(2,\d+\).*CS\d+/)
  assert.equal(named.scriptPath,file)
  assert.equal(readFileSync(file,'utf8'),code)
  assert.deepEqual(readdirSync(workDir),['Geometry.cs'])
})

test('常驻宿主的 32 种源码清单都能编译，含旧 SwMcp 和新 SwRunner 桌面', {timeout:60000}, () => {
  const csc = 'C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
  const redist = 'C:/Program Files/SOLIDWORKS Corp/SOLIDWORKS/api/redist'
  const cwd = new URL('../src/modules/sw-runner/', import.meta.url)
  // Older tools.js used the bridge's identically named desktop source.
  const optional = ['SwSdk.cs', 'SwVerify.cs', 'BackgroundDesktop.cs', 'Preview.cs',
    '../sw/bridge/src/BackgroundDesktop.cs']
  for (let mask = 0; mask < 2 ** optional.length; mask++) {
    const files = ['Runtime.cs', ...optional.filter((_, i) => mask & (1 << i))]
    const result = spawnSync(csc, ['/nologo', '/noconfig', '/utf8output', '/codepage:65001',
      '/optimize+', '/platform:x64', '/target:exe', '/out:' + join(tmp, 'Runner.exe'),
      '/r:System.dll', '/r:System.Core.dll', '/r:System.Web.Extensions.dll',
      ...['sldworks', 'swconst'].map(id => '/r:' + join(redist, 'SolidWorks.Interop.' + id + '.dll')),
      ...files], {cwd, encoding:'utf8', windowsHide:true})
    assert.equal(result.status, 0, [files.join(', '), result.error, result.stdout, result.stderr].join('\n'))
  }
})

test('多个 Node 进程共享一次编译，源码变化、损坏的产物及中断的构建可恢复', {timeout:60000}, async t => {
  const box=mkdtempSync(join(tmpdir(),'runner-cache-'))
  t.after(()=>rmSync(box,{recursive:true,force:true,maxRetries:4}))
  const tool=join(box,'sw-runner')
  mkdirSync(tool)
  writeFileSync(join(box,'package.json'),'{"type":"module"}')
  // Reproduce the source set available to hosts loaded before Preview.cs existed.
  for(const name of ['tools.js','paths.js','live.js','Runtime.cs','SwSdk.cs','SwVerify.cs','BackgroundDesktop.cs'])
    copyFileSync(new URL('../src/modules/sw-runner/'+name,import.meta.url),join(tool,name))
  const root=join(box,'DSH/sw-runner')
  mkdirSync(join(root,'building'),{recursive:true})
  const past = new Date(Date.now()-300000)
  utimesSync(join(root,'building'),past,past)
  const build=async()=>{
    // Invalid input stops at the real C# compiler, before ROT or SW.
    const proc=await promisify(execFile)(process.execPath,['--input-type=module','-e',
      "import {execute} from './sw-runner/tools.js';console.log(JSON.stringify(await execute('sw_run',{workDir:process.env.WORK,code:'@@'})))"],
      {cwd:box,windowsHide:true,env:{...process.env,LOCALAPPDATA:box,TEMP:box,TMP:box,WORK:tmp}})
    const result=JSON.parse(proc.stdout)
    assert.equal(result.phase,'compile',JSON.stringify(result))
    return result.stdout+result.stderr
  }
  const current=()=>JSON.parse(readFileSync(join(root,'current.json'),'utf8')).slot
  const cold=await Promise.all([build(),build(),build()])
  cold.forEach(message=>assert.match(message,/Inline\.cs/))
  const first=current()
  assert.deepEqual(readdirSync(root).sort(),[first,'current.json'])
  await build()
  assert.equal(current(),first)
  assert.deepEqual(readdirSync(join(root, first)).sort(),['Runner.exe','SolidWorks.Interop.sldworks.dll','SolidWorks.Interop.swconst.dll'])
  const runtime=join(tool,'Runtime.cs'), before=readFileSync(runtime,'utf8')
  writeFileSync(runtime,before+'\n@@')
  assert.match(await build(),/Runtime\.cs/)
  assert.equal(current(),first)
  assert.equal(existsSync(join(root,'building')),false)
  writeFileSync(runtime,before+'\n// changed runtime')
  assert.match(await build(),/Inline\.cs/)
  const second=current()
  assert.notEqual(second,first)
  const old = new Date(Date.now()-2*86400000)
  utimesSync(join(root,first),old,old)
  writeFileSync(join(root,second,'Runner.exe'),'damaged')
  assert.match(await build(),/Inline\.cs/)
  assert.notEqual(current(),second)
  assert.equal(existsSync(join(root,first)),false)
  assert.ok(existsSync(join(root,current(),'Runner.exe')))
  assert.ok(!readdirSync(box).some(n=>n.startsWith('dsh-sw-')))
})

test('脚本元数据白名单在连接前拒绝文件、进程、反射及外部函数', async () => {
  for (const body of ['System.IO.File.Exists("x");','System.Diagnostics.Process.GetCurrentProcess();',
    'System.Type.GetType("System.Object");','Native();']) {
    const code = 'public class Script { '+ (body==='Native();' ? '[System.Runtime.InteropServices.DllImport("invalid")] static extern void Native();' : '')
      + ' public static void Run(SwSdk s){' + body + '} }'
    const result=await execute('sw_run',{workDir:tmp,code})
    assert.equal(result.ok,false)
    assert.match(result.stderr,/SW_SCRIPT:/,JSON.stringify(result))
    assert.equal(result.exitCode,1)
  }
})

test('系统 Python 探测回退、真实 OCP STEP 计量、剖面、干涉复查和差异', {timeout:150000}, async () => {
  const previous=process.env.SW_MCP_PYTHON
  process.env.SW_MCP_PYTHON=join(tmp,'missing-python.exe')
  let py
  try {
    py=await findPython()
    assert.equal(py,await findPython())
    assert.ok(existsSync(py))
  } finally {
    if(previous===undefined)delete process.env.SW_MCP_PYTHON
    else process.env.SW_MCP_PYTHON=previous
  }
  execFileSync(py,['-I','-B','-X','utf8','-c',[
    'from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox',
    'from OCP.BRep import BRep_Builder',
    'from OCP.TopoDS import TopoDS_Compound',
    'from OCP.STEPControl import STEPControl_Writer, STEPControl_AsIs',
    'from OCP.gp import gp_Pnt',
    'for x in [12,9]:',
    ' b=BRep_Builder(); c=TopoDS_Compound(); b.MakeCompound(c)',
    ' for i in [0,x]: b.Add(c,BRepPrimAPI_MakeBox(gp_Pnt(i-5,0,0),10,10,10).Shape())',
    ' w=STEPControl_Writer(); w.Transfer(c,STEPControl_AsIs); w.Write(str(x)+".step")',
  ].join('\n')],{cwd:tmp,windowsHide:true,stdio:'pipe'})
  const a=join(tmp,'12.step'),b=join(tmp,'9.step')
  const run=async(action,targetPath=a,options={})=>{
    const v=await execute('sw_section',{targetPath,action,outDir:tmp,...options})
    assert.equal(v.ok,true,v.error)
    return v
  }
  const info=await run('info')
  assert.equal(info.solids,2)
  assert.ok(Math.abs(info.volumeMm3-2000)<1e-5)
  assert.ok(Math.abs(info.bboxMm[0]+5)<1e-5 && Math.abs(info.bboxMm[3]-17)<1e-5)
  const slice=await run('section',a,{axis:'Z',at:4})
  assert.ok(slice.edges>=8 && statSync(slice.image).size>1000)
  const negative=await run('section',a,{axis:'X',at:-3.5})
  assert.deepEqual(negative.origin,[-3.5,0,0])
  assert.deepEqual(negative,JSON.parse(JSON.stringify(negative)))
  assert.equal((await run('clash')).count,0)
  const clash=await run('clash',b)
  assert.equal(clash.count,1)
  assert.ok(Math.abs(clash.volumeInterferenceMm3-100)<1e-5)
  assert.equal((await run('diff',a,{otherPath:b})).equalMetrics,false)
  assert.equal((await run('diff',a,{otherPath:a})).equalMetrics,true)
  assert.match((await execute('sw_section',{action:'section',targetPath:a,outDir:'工程提示词'})).error,/SW_PATH/)
})
