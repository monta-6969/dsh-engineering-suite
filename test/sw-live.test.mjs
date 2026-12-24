import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs, { promises as files } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createServer } from 'node:http'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { currentStatus, beginProgress, liveDir, modelId, sidecarDir, previewRoot } from '../src/modules/sw-runner/live.js'
import { resolveSource } from '../src/modules/sw/preview/lib/resolve.js'
import { cachePathFor } from '../src/modules/sw/preview/lib/mesh.js'
import { createLiveHost } from '../src/modules/sw/preview/lib/live-host.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(),'sw-live-test-'))
process.env.LOCALAPPDATA = root
process.env.SW_MCP_DATA = path.join(root,'no-legacy-data')
process.env.SW_RUNNER_DESKTOP = 'DSH_SW_RUNNER_v1_test'
process.env.SW_RUNNER_IDLE_MINUTES = '10'
after(async () => { await files.rm(root,{force:true,recursive:true,maxRetries:4}) })
const fromSuite = fileURLToPath(new URL('../src/modules/sw-runner/', import.meta.url))
const json = (p,value) => fs.writeFileSync(p,JSON.stringify(value))
const sample = path.join(root,'Gear-Left.SLDPRT')

test('原生模型按快照、同名、相似 STEP 顺序读取，过期和缺失明确返回',async () => {
  fs.writeFileSync(sample,'native')
  const none = await resolveSource(sample)
  assert.deepEqual([none.ok,none.code,none.path,none.canGenerate],[false,'NO_PREVIEW_SIDECAR',sample,true])
  assert.doesNotMatch(JSON.stringify(none),/deliver|sw-mcp/)
  const fallback = path.join(root,'Gear-Left-v2.step')
  const sibling = path.join(root,'Gear-Left.stp')
  fs.writeFileSync(fallback,'fallback')
  assert.equal((await resolveSource(sample)).meshSource,'fallback-step')
  fs.writeFileSync(sibling,'sibling')
  fs.writeFileSync(path.join(root,'Gear-Left.step'),'')
  const same=await resolveSource(sample)
  assert.equal(same.meshSource,'sibling-step')
  assert.equal(same.sibling,sibling)
  fs.mkdirSync(sidecarDir(sample),{recursive:true})
  const step = path.join(sidecarDir(sample),'preview.step')
  const meta = path.join(sidecarDir(sample),'preview.json')
  fs.writeFileSync(step,'cached')
  const stat = fs.statSync(sample)
  const row = {id:modelId(sample),modelPath:sample,nativeSize:stat.size,nativeMtimeMs:Math.trunc(stat.mtimeMs),
    previewStepPath:step,summary:{verifyPass:true},updatedAt:new Date().toISOString()}
  json(meta,row)
  const result = await resolveSource(sample)
  assert.deepEqual([result.meshSource,result.sibling,result.stale,result.summary.verifyPass],['sidecar-step',step,false,true])
  assert.equal(modelId(sample),modelId(sample.toLowerCase()))
  assert.equal(path.dirname(cachePathFor({path:step})),path.join(previewRoot(),'cache'))
  const later = new Date(Date.now()+10000)
  fs.utimesSync(sample,later,later)
  const stale = await resolveSource(sample)
  assert.ok(stale.ok && stale.stale && !stale.summary)
  fs.appendFileSync(sample,'changed')
  json(meta,{...row,nativeMtimeMs:Math.trunc(fs.statSync(sample).mtimeMs)})
  assert.equal((await resolveSource(sample)).stale,true)
  json(meta,{...row,previewStepPath:sibling})
  assert.equal((await resolveSource(sample)).sibling,sibling)
  fs.unlinkSync(step)
  assert.equal((await resolveSource(sample)).meshSource,'sibling-step')
  assert.equal((await resolveSource(sibling)).meshSource,'step')
  for (const ext of ['obj','stl']) {
    const file=path.join(root,'part.'+ext)
    fs.writeFileSync(file,'example')
    assert.equal((await resolveSource(file)).meshSource,ext)
  }
})

test('并行任务独立心跳，队列中的编译失败不能覆盖正在运行的 PID', async () => {
  const dir = fs.mkdtempSync(path.join(root,'job-'))
  const first = await beginProgress('sw_run','part',dir)
  await first.wait()
  json(path.join(dir,'progress.json'),{pid:4321,stage:'modeling',target:'part'})
  for (let i=0;i<40 && (await currentStatus()).pid!==4321;i++) await delay(50)
  assert.equal((await currentStatus()).pid,4321)
  const next = await beginProgress('sw_verify','asm',root)
  assert.equal((await currentStatus()).queued,1)
  assert.equal(await beginProgress('on-demand',sample,root),null)
  await next.finish({ok:false,error:'trial'})
  const active = await currentStatus()
  assert.deepEqual([active.state,active.pid,active.queued],['running',4321,0])
  await first.finish({ok:true,pid:4321})
  assert.equal((await currentStatus()).state,'idle')
  assert.deepEqual(fs.readdirSync(path.join(liveDir(),'jobs')),[])
})

test('宕机残留的状态和过期写锁不会阻塞下一次按需生成', async () => {
  const lock=path.join(liveDir(),'publishing')
  fs.mkdirSync(lock,{recursive:true})
  json(path.join(liveDir(),'status.json'),{state:'running',updatedAt:'invalid'})
  assert.equal((await currentStatus()).stage,'interrupted')
  assert.equal(await beginProgress('on-demand',sample,root),null)
  const old = new Date(Date.now()-15000)
  fs.utimesSync(lock,old,old)
  const running=await beginProgress('on-demand',sample,root)
  assert.ok(running)
  try {assert.equal((await currentStatus()).state,'verifying')}
  finally {await running.finish({ok:true})}
  assert.equal((await currentStatus()).state,'idle')
})

test('草稿与文件页共享查看器，空预览可刷新，只有同版网格复用缓存', async () => {
  let api, resolves=0, meshes=0
  const window={__ModuleLoader__:{load(plugin){api=plugin.factory(()=>({})).__test}}}
  const content=fs.readFileSync(new URL('../src/modules/sw/preview/client.js',import.meta.url),'utf8')
  runInNewContext(content,{window,console,URL,TextDecoder,fetch:async url=>{
    if(url.startsWith('/sw3d/resolve?')) return Response.json(++resolves===1
      ? {ok:false,code:'NO_PREVIEW_SIDECAR'} : {ok:true,cached:{key:'new'}})
    assert.match(url,/^\/sw3d\/mesh\?/)
    return new Response(new Uint8Array([++meshes]))
  }})
  assert.equal(window[Symbol.for('dsh.engineering.sw-draft-view')],api.SwDraftView)
  const initial=api.resolveModel(sample,false)
  assert.equal(api.resolveModel(sample,false),initial)
  assert.equal((await initial).code,'NO_PREVIEW_SIDECAR')
  assert.equal((await api.resolveModel(sample,false)).cached.key,'new')
  const load=revision=>api.fetchMeshBuffer(sample,'mid',false,{revision})
  const before=await load('old')
  assert.equal(await load('old'),before)
  assert.notEqual(await load('new'),before)
  assert.deepEqual([resolves,meshes],[2,2])
  const model={faces:[{partId:1},{partId:2}],index:[0,1,2,3,4,5],faceOfTriangle:[0,1],
    edges:[{faces:[0]},{faces:[0,1]},{faces:[1]}],edgePosition:[]}
  const view=api.visibleGeometry(model,new Set([1]))
  assert.deepEqual(Array.from(view.index),[3,4,5])
  assert.deepEqual(Array.from(view.faceOfTriangle),[1])
  assert.deepEqual(view.edges,[null,model.edges[1],model.edges[2]])
  assert.equal(api.visibleGeometry(model,new Set()),model)
  assert.equal(api.visibleGeometry(model,new Set([1,2])).index.length,0)
})

async function host(t, service) {
  const routes = new Map(), cleanup=[]
  const live=createLiveHost(service)
  live.install({
    effect(callback){cleanup.push(callback())},
    webServer:{register(route){routes.set(route.path,route); return () => routes.delete(route.path)}},
  })
  const server=createServer((req,res)=>routes.get(req.url).handler(req,res))
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const base='http://127.0.0.1:'+server.address().port
  t.after(()=>{
    cleanup.reverse().forEach(dispose=>dispose())
    server.closeAllConnections()
    server.close()
  })
  return { live, routes, get:(route,options)=>fetch(base+route,options),
    post:(route,body)=>fetch(base+route,{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'}}) }
}
const mockStatus = { ok:true, backgroundPid:12, running:true, foregroundPids:[11], documentCount:0, rot:true, locked:false,
  processStartedAt:'2000-01-01T00:00:00Z', resources:{workingSetBytes:128*1048576,gdi:423} }

test('实时路由拒绝非回环、异源和错误方法，忙时生成及退休立即返回 409', async t => {
  const calls=[]
  const {routes,get,post}=await host(t,{
    async status(q){calls.push(q);return mockStatus},
    async generate(){throw Error('unexpected')}
  })
  for(const [url,route] of routes){
    const req={socket:{remoteAddress:'192.0.2.3'},headers:{host:'localhost'},method:url.includes('retire')||url.includes('generate')?'POST':'GET',url}
    let status
    await route.handler(req,{writeHead(n){status=n},end(){}})
    assert.equal(status,403,url)
    assert.equal(route.auth,'required')
    assert.equal((await get(url,{headers:{origin:'http://untrusted.invalid'}})).status,403)
  }
  assert.equal((await get('/sw3d/sw-retire')).status,405)
  assert.equal((await post('/sw3d/live/generate',{path:'../outside.SLDPRT'})).status,400)
  assert.equal((await post('/sw3d/sw-retire',{expectedPid:-5})).status,400)
  const job=await beginProgress('sw_verify',sample,root)
  try {
    for (const [route,code] of [['/sw3d/live/generate','SW_BUSY'],['/sw3d/sw-retire','SW_RETIRE_BUSY']]) {
      const r=await post(route,{path:sample})
      assert.equal(r.status,409)
      assert.equal((await r.json()).code,code)
    }
    assert.equal(calls.length,0)
  } finally { await job.finish({ok:true}) }
})

test('同源 SSE 推送初始快照、成果变更和运行状态，状态读取始终 start:false', {timeout:15000}, async t=>{
  const calls=[]
  const { get }=await host(t,{async status(q){calls.push(q);return mockStatus}})
  const state=await (await get('/sw3d/live/state')).json()
  assert.deepEqual([state.ok,state.sw.backgroundPid,state.sw.memoryMB,state.sw.gdi,state.canRetire],[true,12,128,423,true])
  const controller=new AbortController()
  const res=await get('/sw3d/live/events',{signal:controller.signal})
  assert.match(res.headers.get('content-type'),/event-stream/)
  const stream=res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function until(predicate) {
    for(;;) {
      const cut=buffer.indexOf('\n\n')
      if(cut<0){
        const {done,value}=await stream.read()
        assert.ok(!done)
        buffer+=value
        continue
      }
      const block=buffer.slice(0,cut)
      buffer=buffer.slice(cut+2)
      if(!block.startsWith('event: sw-live\n'))continue
      const data=JSON.parse(block.split('data: ')[1])
      if(predicate(data))return data
    }
  }
  try {
    await until(value=>value.status.state==='idle')
    const step=path.join(root,'stream.stp')
    fs.writeFileSync(step,'stream')
    const st=fs.statSync(step)
    const row={id:modelId(step),modelPath:step,name:path.basename(step),kind:'step',previewStepPath:step,
      nativeSize:st.size,nativeMtimeMs:Math.trunc(st.mtimeMs),updatedAt:new Date().toISOString()}
    json(path.join(liveDir(),'pending'),{items:[row]})
    fs.renameSync(path.join(liveDir(),'pending'),path.join(liveDir(),'index.json'))
    assert.equal((await until(value=>value.latest?.id===row.id)).latest.stale,false)
    const job=await beginProgress('sw_verify',sample,root)
    try {await until(value=>value.status.state==='verifying')}
    finally {await job.finish({ok:true})}
    await until(value=>value.status.state==='idle')
    assert.ok(calls.length>0 && calls.every(q=>q.start===false && !q.stop))
  } finally {controller.abort()}
})

test('宿主自动休眠只尝试空闲、已知 PID、文档为零的实例，保留 PID 和时间校验', async t=>{
  fs.rmSync(path.join(liveDir(),'status.json'),{force:true})
  const stops=[]
  let status=mockStatus
  const {live}=await host(t,{async status(q){if(q.stop)stops.push(q);return status}})
  for(const change of [{locked:true},{documentCount:1},{documents:[{}]},{rot:false},{running:false,backgroundPid:null},{processStartedAt:new Date().toISOString()}]){
    status={...mockStatus,...change}
    await live.retireIfIdle()
  }
  assert.equal(stops.length,0)
  status=mockStatus
  await live.retireIfIdle()
  assert.equal(stops.length,1)
  assert.equal(stops[0].expectedPid,12)
  assert.ok(Date.parse(stops[0].idleBefore)<=Date.now()-600000)
  process.env.SW_RUNNER_IDLE_MINUTES='0'
  try {await createLiveHost({status(){throw Error('disabled')}}).retireIfIdle()}
  finally {process.env.SW_RUNNER_IDLE_MINUTES='10'}
})

test('退出超时在状态条可见，自动释放不会反复占锁或把故障带给下一个 PID',async t=>{
  fs.rmSync(path.join(liveDir(),'status.json'),{force:true})
  let calls=0, current=mockStatus
  const {live}=await host(t,{async status(q){
    if(!q.stop)return current
    calls++
    return {ok:false,code:'SW_RETIRE_TIMEOUT',message:'后台退出超时'}
  }})
  await live.retireIfIdle()
  assert.equal((await live.state(true)).sw.error,'后台退出超时')
  await live.retireIfIdle()
  assert.equal(calls,1)
  current={...mockStatus,backgroundPid:42}
  assert.equal((await live.state(true)).sw.error,undefined)
})

test('SW_FILE_LOCKED 检查真实 Windows 共享冲突与 SOLIDWORKS 锁文件，全程无需 SW 实例', () => {
  const compiler='C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe'
  const redist='C:/Program Files/SOLIDWORKS Corp/SOLIDWORKS/api/redist'
  const source=path.join(root,'LockProbe.cs')
  fs.writeFileSync(source, `
using System;
using System.IO;
class LockProbe {
    static bool Locked(string path) {
        try {SwFileLocked.CheckTarget(path);return false;}
        catch(SwFileLocked e) {return e.FilePath==path && e.Message=="SW_FILE_LOCKED: "+path;}
    }
    public static int Main() {
        string p=Path.GetFullPath("gear.SLDPRT");
        File.WriteAllText(p,"unchanged");
        File.WriteAllText("~$gear.SLDPRT","owner");
        if (!Locked(p))return 1;
        File.Delete("~$gear.SLDPRT");
        using(var handle=File.Open(p,FileMode.Open,FileAccess.Read,FileShare.Read))
            if(!Locked(p))return 2;
        return Locked(p)||File.ReadAllText(p)!="unchanged"?3:0;
    }
}`)
  const output = path.join(root,'LockProbe.exe')
  execFileSync(compiler,['/nologo','/noconfig','/codepage:65001','/platform:x64','/target:exe','/main:LockProbe','/out:'+output,
    '/r:System.dll','/r:System.Core.dll','/r:System.Web.Extensions.dll',
    ...['swconst','sldworks'].map(key=>'/r:'+path.join(redist,'SolidWorks.Interop.'+key+'.dll')),
    path.join(fromSuite,'Runtime.cs'), source],{cwd:root,windowsHide:true})
  execFileSync(output,[],{cwd:root,windowsHide:true})
})
