#!/usr/bin/env node
// Windows DSH smoke test. Uses the installed CLI, this checkout and a temporary DSH_HOME.
// node scripts/verify-dsh.mjs                scripted model, real DSH FS + sw_status
// node scripts/verify-dsh.mjs --cad-live     local fixture, real workspace write/edit and SW -> STEP -> OCP
// node scripts/verify-dsh.mjs --luna-low     replace ONLY the file reader with local Luna Low
// node scripts/verify-dsh.mjs --luna-sw      replace ONLY the sw_status caller with local Luna Low
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const file = fileURLToPath(import.meta.url)
const suite = dirname(dirname(file))
const task = '同时核算安装板和电机的孔距，并通过原生工具查询一次 SW 的锁状态。'
const names = ['安装板.txt', '电机.txt']
const sw = 'sw_status'
const native = [sw, 'sw_run', 'sw_verify', 'sw_section', 'read', 'write', 'edit', 'read_image']

function* call(name, args) {
  const id = 'exec-' + randomUUID()
  const json = JSON.stringify(args)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: json }
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: json } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

// Deterministic test double for the orchestration decisions only. All tool results,
// agent lifecycles, native status, file reads and replies go through DSH.
function apply(ctx) {
  const live = process.env.DSH_CHECK_LUNA === '1'
  const liveSw = process.env.DSH_CHECK_LUNA === 'status'
  const cad = process.env.DSH_CHECK_CAD_DIR
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!cad && (native.slice(1,4).includes(exec.name) || (exec.name === sw && exec.arguments?.start)))
      return {kind:'deny',reason:'本测试只查询 SW 状态。'}
    return next()
  })
  const provider = 'fixture'
  const model = { id: provider, provider, name: provider, reasoning: { efforts: [{id:'low',name:'low'}], defaultEffort:'low' } }
  const steps = new Map()
  async function* stream({ sessionId, tools, messages }) {
    const index = steps.get(sessionId) ?? 0
    steps.set(sessionId, index + 1)
    const visible = tools.map(t => t.name)
    const last = messages.filter(m => m.role === 'tool').at(-1)
    const text = m => m.content.map(c => c.text ?? '').join('')
    const inbox = messages.filter(m => m.role === 'user').map(text).join('\n')
    const results = messages.filter(m => m.role === 'tool').map(text).join('\n')
    if (last?.isError) throw Error('DSH tool error ' + last.toolCallId + ' ' + text(last).slice(0,512))
    assert.ok(inbox.includes(task), 'U1 was not passed intact')
    let answer
    if (visible.includes('dispatch')) {
      const main = visible.includes('read')
      if (!index) {
        if (main) return yield* call('dispatch', { tags:['派发子代理'], task:'并行派发两单并汇报结果。', refs:['U1'] })
        return yield* call('dispatch', { jobs: [
          { tags:['机械结构设计','SW 原生工程'], name:'mechanism', label:'原生工程',
            task:cad ? '用本地脚本建半径 10 高 5 的圆盘，只读复测并剖切 STEP，成功答 SW_OK。' : '只调用一次 sw_status，参数为空对象，读回 locked 布尔值后只答 SW_OK。孔距由另一人负责。',
            refs:['U1'], ...(liveSw ? {provider:'codex-local',model:'gpt-6-luna',effort:'low'} : {}) },
          { tags:['查阅项目'], task:'通过 DSH 各读取一次 安装板.txt 和 电机.txt，返回板号、批号、两点距离和能否确认直接安装。', refs:['U1'],
            ...(live ? { provider:'codex-local', model:'gpt-6-luna', effort:'low' } : {}) },
        ] })
      }
      const arrived = ['SW_OK', 'P-07', 'M-271'].every(s => inbox.includes(s)) && /\b55(?:\.0+)?\b/.test(inbox)
      if (!arrived && index <= (main ? 1 : 2)) return yield* call('wait_agent', { timeout_ms:65000 })
      assert.ok(arrived, 'missing result at ' + (main ? 'main' : 'leader'))
      answer = 'SW_OK / P-07 / M-271 / 55 mm'
    } else if (visible.includes(sw)) {
      assert.deepEqual(visible.sort(), [...native].sort())
      if (!index) return yield* call(sw, cad ? {start:true} : {})
      if (index === 1 || index >= 5) {
        const state = JSON.parse(text(last))
        assert.equal(state.ok, true, JSON.stringify(state))
        if (index === 1) assert.equal(typeof state.locked, 'boolean')
        if (index === 6) {
          assert.ok(state.pass && state.readOnly && state.part.solids === 1)
          assert.ok(Math.abs(state.part.volumeMm3 - 500*Math.PI) < .001)
        }
        if (index === 7) assert.ok(state.edges > 0 && existsSync(state.image))
      }
      if (cad) {
        const file_path='Probe.cs'
        const content='public class Script { public static void Run(SwSdk s){ s.NewPart(); s.Disk("盘",0,0,8,0,5); s.Save("盘.SLDPRT"); } }'
        const steps = [
          ['write',{file_path,content}], ['read',{file_path}],
          ['edit',{file_path,old_string:'0,0,8,0,5',new_string:'0,0,10,0,5'}],
          ['sw_run',{workDir:cad,scriptPath:file_path}],
          ['sw_verify',{targetPath:join(cad,'盘.SLDPRT'),outDir:cad,exportStep:true}],
          ['sw_section',{targetPath:join(cad,'盘.step'),action:'section',axis:'Z',at:2,outDir:cad}],
        ]
        if (index <= steps.length) return yield* call(...steps[index-1])
      }
      answer = 'SW_OK'
    } else {
      assert.deepEqual(visible.sort(), ['glob','grep','read'])
      if (index < names.length) return yield* call('read', { file_path:names[index] })
      const points = results.match(/A\((\d+),(\d+)\).*B\((\d+),(\d+)\)/)
      assert.ok(points && results.includes('P-07') && results.includes('M-271'))
      const [,x1,y1,x2,y2] = points.map(Number)
      const distance = Math.hypot(x1-x2,y1-y2)
      assert.ok(results.includes(distance.toFixed(2)))
      answer = 'P-07 / M-271 / ' + distance + ' mm'
    }
    yield { type:'block-start', index:0, blockType:'text' }
    yield { type:'text-delta', index:0, text:answer }
    yield { type:'block-end', index:0, block:{type:'text', text:answer} }
    yield { type:'finish', reason:{kind:'stop'} }
  }
  const release = ctx.llm.registerAdapter([provider], {
    provider, providerInfo:id=>({id,name:id}), providerRetryPolicy:()=>undefined, imageRequestPricing:()=>undefined,
    listModels:async()=>[model], resolveModel:async()=>model, prepareCall:async()=>({model,stream}), stream,
  })
  ctx.effect(() => () => release())
}

export default { name:'fixture-provider', inject:['llm'], apply }

function run(live, liveSw, realCad) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-check-'))
  let cad
  try {
    if (realCad) cad=mkdtempSync(join(resolve(suite,'../..'),'.dsh-cad-'))
    return check(root, live, liveSw, cad)
  } finally {
    if (cad) rmSync(cad,{recursive:true,force:true,maxRetries:4})
    if (!process.env.DSH_CHECK_KEEP) rmSync(root, { recursive:true, force:true, maxRetries:4 })
  }
}
function check(root, live, liveSw, cad) {
  const profile = join(root,'profiles/verify')
  const modules = join(profile,'node_modules')
  const project = cad || join(root,'project')
  const prompts = process.env.DSH_CHECK_PROMPTS || resolve(suite,'../../工程提示词')
  const plugin = process.env.DSH_CHECK_CODEX || resolve(suite,'../dsh-bundle-codex')
  const runtime = process.env.DSH_CHECK_RUNTIME || join(process.env.LOCALAPPDATA,'Programs/DeepSeek Harness')
  const cli = join(runtime,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
  const bin = join(runtime,'DeepSeek Harness.exe')
  const put = (p,value) => writeFileSync(p,value,'utf8')
  const quote = value => JSON.stringify(value.replaceAll('\\','/'))
  const logs = name => readFileSync(join(root,name),'utf8').trim().split(/\r?\n/).map(JSON.parse)
  console.log('临时目录', root)
  assert.ok(existsSync(bin) && existsSync(join(runtime,'resources/app.asar')), '设置 DSH_CHECK_RUNTIME 指向 DSH 安装目录')
  for (const p of ['agent.md','公共提示词.md']) assert.ok(existsSync(join(prompts,p)), '找不到 ' + join(prompts,p))
  mkdirSync(join(modules,'fixture-provider'),{recursive:true})
  if (!cad) mkdirSync(project)
  put(join(project,names[0]), '板号 P-07，定位孔中心 A(6,8) 和 B(39,52)。止口直径 28 H7。单位 mm。')
  put(join(project,names[1]), '批号 M-271，孔距实测 55.00 mm。止口外径待测。')
  symlinkSync(suite,join(modules,'dsh-engineering-suite'),'junction')
  put(join(modules,'fixture-provider/package.json'), JSON.stringify({name:'fixture-provider', type:'module', main:'index.js'}))
  put(join(modules,'fixture-provider/index.js'), 'export {default} from ' + JSON.stringify(import.meta.url))
  const bundles = ['@deepseek-ai/dsh-base','@deepseek-ai/dsh-headless']
  const patches = [
    {id:'session-title-llm', disabled:true},
    {id:'agent-default-model', config:{provider:'fixture', model:'fixture', reasoningEffort:'low'}},
    {id:'subagent', config:{maxDepth:4,maxActiveSubagents:3}},
    {id:'tool-subagent-control',config:{interrupt:true}},
    {id:'tool-subagent',config:{provider:'spawn',toolName:'subagent',modelSelection:true,modelDiscovery:true}},
    {id:'agent-preset-registry',config:{default:'engineering'}},
  ]
  const allowedModels = [{provider:'fixture',model:'fixture'}]
  if (live) {
    const model = 'gpt-6-luna'
    const catalog = join(process.env.CODEX_HOME || join(homedir(),'.codex'),'models_cache.json')
    assert.ok(existsSync(catalog) && existsSync(join(plugin,'package.json')), '检查本机模型目录与 DSH_CHECK_CODEX 路径')
    symlinkSync(plugin,join(modules,'dsh-bundle-codex'),'junction')
    bundles.push('dsh-bundle-codex')
    allowedModels.push({provider:'codex-local',model})
    patches.push({id:'llm-codex-local',config:{
      codexArgs:['-c','model_catalog_json='+quote(catalog),'-c','model='+quote(model),'-c','model_reasoning_effort="low"'],
      traceFile:join(root,'codex.jsonl'), exposedModels:[model],
      allowedEfforts:{[model]:['low']}, defaultEfforts:{[model]:'low'},
    }})
  }
  patches.push({insert:[
    {id:'fixture-provider',name:'fixture-provider'},
    {id:'subagent-model-selection-settings',name:'@deepseek-ai/dsh-tool-subagent/model-selection-settings',config:{enabled:true,allowedModels}},
    {id:'engineering-dispatch',name:'dsh-engineering-suite/modules/dispatch/index.js',config:{
      promptsDir:prompts,projectDir:project,userPath:join(project,'user.md'),traceFile:join(root,'dispatch.jsonl'),maxDepth:4,
    }},
    {id:'preset-engineering',name:'@deepseek-ai/dsh-agent-preset',config:{id:'engineering',name:'工程主控',order:1,plugins:[]}},
    {id:'preset-engineering-worker',name:'@deepseek-ai/dsh-agent-preset',config:{id:'engineering-worker',name:'工程执行',order:2,
      plugins:[{id:'sw-runner',name:'dsh-engineering-suite/modules/sw-runner/tools.js'}]}},
  ]})
  put(join(profile,'package.json'),JSON.stringify({name:'dsh-profile-verify',private:true,dsh:{profile:{bundles}}}))
  put(join(profile,'cordis.yml'),'[]\n')
  put(join(profile,'cordis.patch.yml'),JSON.stringify(patches,null,2))
  const proc = spawnSync(bin,['--expose-internals',cli,'--profile','verify','--json','--permission-mode',cad?'workspace-write':'read-only','--approval-policy','never',task],{
    cwd:project,windowsHide:true,timeout:125000,encoding:'utf8',
    env:{...process.env,DSH_HOME:root,DSH_CHECK_CAD_DIR:cad||'',ELECTRON_RUN_AS_NODE:'1',SW_MCP_BROKER_ENSURE:'0',DSH_CHECK_LUNA:liveSw?'status':live?'1':'0'},
  })
  if (proc.error) throw proc.error
  put(join(root,'run.jsonl'),proc.stdout)
  if (proc.status) throw Error((proc.stderr.slice(-1200) || 'DSH 退出码 '+proc.status) + '\n详情 ' + join(root, 'dispatch.jsonl'))
  const events = logs('dispatch.jsonl')
  const orders = events.filter(e=>e.kind==='order-registered')
  assert.equal(orders.length,3)
  assert.equal(orders.filter(e=>e.parentId===orders[0].childId).length,2)
  assert.equal(events.filter(e=>e.kind==='order-settled' && e.stopReason==='completed').length,3)
  assert.deepEqual(orders.find(order=>order.tags.includes('SW 原生工程')).plannedTools.sort(), [...native].sort())
  const result = logs('run.jsonl').find(e=>e.type==='final')
  assert.equal(result?.reason.kind,'completed')
  assert.match(result.text,/SW_OK .*P-07 .*M-271 .*55 mm/)
  if (cad) {
    const report=JSON.parse(readFileSync(join(cad,'验尸报告.json'),'utf8'))
    assert.ok(report.pass && report.readOnly && Math.abs(report.part.volumeMm3-500*Math.PI)<.001)
    console.log('DSH write/read/edit → sw_run → sw_verify → sw_section',report.part.volumeMm3,'mm³')
  }
  if (liveSw) {
    const events = logs('codex.jsonl')
    const starts = events.filter(e=>e.kind==='thread-start')
    assert.equal(starts.length,1)
    for (const item of starts) {
      assert.equal(item.actualModel,'gpt-6-luna')
      assert.equal(item.threadResponseEffort,'low')
      for (const n of native) assert.ok(item.toolNames.includes('dsh_' + n), n)
      assert.ok(!item.toolNames.includes('dsh_pwsh'))
      assert.ok(!item.toolNames.some(n=>n.startsWith('mcp__')))
      assert.ok(item.threadCwd && item.cwd !== item.threadCwd)
    }
    const results = events.filter(e=>e.kind==='tool-results-delivered').flatMap(e=>e.answered)
    assert.equal(results.length,1)
    assert.ok(results.every(r=>r.dshName===sw && !r.isError))
    assert.equal(events.filter(e=>e.kind==='turn-completed' && e.status==='completed').length,1)
    console.log('Luna Low 实测了 sw_status 的一次读回。')
    return
  }
  if (live) {
    const events = logs('codex.jsonl')
    const starts = events.filter(e=>e.kind==='thread-start')
    assert.equal(starts.length,1)
    const thread = starts[0]
    assert.equal(thread.actualModel,'gpt-6-luna')
    assert.equal(thread.threadResponseEffort,'low')
    assert.deepEqual(thread.toolNames.sort(), ['dsh_glob','dsh_grep','dsh_read'])
    const reads = events.filter(e=>e.kind==='tool-results-delivered').flatMap(e=>e.answered).filter(r=>r.dshName==='read'&&!r.isError)
    assert.equal(reads.length,2)
    const answer = events.find(e=>e.kind==='turn-completed'&&e.status==='completed')
    assert.equal(answer?.threadId,thread.threadId)
  }
  console.log(live ? 'GPT-6 Luna Low 读取文件，主控、组长和 SW 分支使用脚本' : '全程使用本地脚本，未调用模型')
  console.log(result.text)
}
if (process.argv[1] && resolve(process.argv[1]) === file) {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 1 || !['--luna-low','--luna-sw','--cad-live'].includes(args[0]))) throw Error('参数可用 --cad-live、--luna-low 或 --luna-sw')
  run(args[0]?.startsWith('--luna'), args[0] === '--luna-sw', args[0] === '--cad-live')
}
