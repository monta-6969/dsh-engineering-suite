import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { convertDraftToSpec, mergeSpec, syncDraft } from './draft2spec.mjs'
import { checkSpec, markItem, markSpecFile, verifyItem } from './runner.mjs'
import { commitFile, snapshot } from './file-commit.mjs'
import { sample, sandbox, markSample } from './test-fixture.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const bundled = fs.existsSync(path.join(here, 'checklists'))
const root = path.resolve(here, bundled ? '../../../../..' : '../..')
const bamboo = path.join(root, '工作文件夹', '竹序')
const box = id => ({ id, shape: 'box', dims: [10,20,30] })
const fresh = t => convertDraftToSpec({ title: 'test', parts: [box('part')] }, { rootDir: sandbox(t) })
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'))

for (const [name, count, n] of [['Box1-四刀分瓣盒', 117, 7], ['Box2-四瓣后加工盒', 77, 5]]) {
  test('两次同步保持原标签、接口和哈希 ' + name, { skip: !fs.existsSync(bamboo) }, t => {
    const folder = path.join(bamboo, name)
    const board = path.join(folder, name + '-重构版.draftboard')
    const copy = path.join(sandbox(t), 'spec.json')
    fs.copyFileSync(path.join(folder, 'spec.json'), copy)
    const before = snapshot(copy)
    const old = read(copy)
    const preview = syncDraft(board, copy, { dryRun: true })
    assert.deepEqual(snapshot(copy), before)
    assert.deepEqual(preview.removed, {})
    const { spec } = syncDraft(board, copy)
    assert.equal(spec.parts.length, count)
    assert.equal(spec.electrical.length, n)
    for (const e of old.electrical) assert.equal(spec.electrical.find(q => q.partId === e.partId).id, e.id)
    for (const row of old.interfaces) assert.ok(spec.interfaces.some(q =>
      q.a === row.a && q.b === row.b && q.kind === row.kind && q.id === row.id))
    const saved = snapshot(copy)
    assert.equal(syncDraft(board, copy).changed, false)
    assert.deepEqual(snapshot(copy), saved)
    assert.ok(checkSpec(read(copy)).ok)
    const incoming = read(board)
    incoming.parts.reverse()
    incoming.links.reverse()
    const reverse = mergeSpec(old, convertDraftToSpec(incoming))
    for (const e of spec.electrical) assert.equal(reverse.electrical.find(q => q.partId === e.partId).id, e.id)
    if (n === 7) {
      for (const k of ['A','B','C']) {
        const candidate = path.join(folder,'drafts','r1-opt'+k+'.draftboard')
        assert.throws(() => syncDraft(candidate, copy), /路径/)
        assert.deepEqual(snapshot(copy), saved)
      }
    }
  })
}

test('不同端口的配合各保留编号，临时编号不能覆盖旧电气标签', () => {
  const parts = [box('motor'), box('base')]
  const link = { a:'motor', b:'base', kind:'bolt' }
  const a = convertDraftToSpec({ parts, links: [{ ...link, aPort:'p1' },{ ...link, aPort:'p2' }] })
  a.electrical[0].eplanTag = 'M1'
  const b = convertDraftToSpec({ parts:[box('sensor'), ...parts], links: [link,{...link,aPort:'p2'}, {...link,aPort:'p1'}] })
  const merged = mergeSpec(a,b)
  assert.deepEqual(merged.interfaces.map(i=>i.id), ['IF-3','IF-2','IF-1'])
  assert.equal(merged.electrical[1].eplanTag, 'M1')
  assert.equal(merged.electrical[1].id,'EL-1')
  assert.ok(checkSpec(merged).ok)
  merged.interfaces[0].id='IF-1'
  assert.equal(checkSpec(merged).ok,false)
})

test('有冲突或原件变动时保留原件，并清理自己的临时文件', t => {
  const dir = sandbox(t), file = path.join(dir, 'spec.json')
  const before = Buffer.from('before')
  fs.writeFileSync(file, before)
  fs.writeFileSync(file+'.lock','other')
  assert.throws(() => commitFile(file,before,'unexpected'), /占用/)
  assert.deepEqual(snapshot(file),before)
  assert.equal(fs.readFileSync(file+'.lock','utf8'),'other')
  fs.unlinkSync(file+'.lock')
  assert.throws(() => commitFile(file,before,'unexpected', () => fs.writeFileSync(file,'other')), /变化/)
  assert.equal(fs.readFileSync(file,'utf8'),'other')
  assert.throws(() => commitFile(file,null,'unexpected'), /变化/)
  assert.deepEqual(fs.readdirSync(dir),['spec.json'])
})

test('残缺草稿、重号、错源不落盘，删除必须与已预演的版本一致', t => {
  const dir = sandbox(t), file = path.join(dir, 'spec.json'), source = path.join(dir,'board.draftboard')
  const publish = obj => fs.writeFileSync(source, JSON.stringify(obj))
  publish({parts:[box('a'),box('b')]})
  syncDraft(source,file)
  const original = snapshot(file)
  for (const obj of [{parts:[]}, {parts:[box('a'),box('a')]}, {parts:[box('a'),box('b')],links:[{a:'a',b:'missing'}]}]) {
    publish(obj)
    assert.throws(() => syncDraft(source,file))
    assert.deepEqual(snapshot(file),original)
  }
  publish({parts:[box('a')]})
  const { review, removed } = syncDraft(source,file,{dryRun:true})
  assert.deepEqual(removed.parts,['b'])
  assert.throws(() => syncDraft(source,file), /删除/)
  publish({parts:[box('a')],rev:2})
  assert.throws(() => syncDraft(source,file,{review}), /删除/)
  assert.deepEqual(snapshot(file), original)
  const next = syncDraft(source,file,{dryRun:true})
  syncDraft(source,file,{review:next.review})
  assert.equal(read(file).parts.length,1)
})

test('文件、版本、尺寸、体积和干涉缺一不可，拒绝时不改变内存与磁盘', t => {
  const spec = fresh(t)
  const specPath = path.join(spec.project.rootDir,'spec.json')
  fs.writeFileSync(specPath,JSON.stringify(spec))
  const { file, metrics } = sample(spec,'part')
  const before = snapshot(specPath)
  const other = path.join(spec.project.rootDir,'other.SLDPRT')
  fs.copyFileSync(file,other)
  for (const patch of [
    {reopened:false},{interference_mm3:-1},{interference_mm3:'0'},{interference_mm3:null},{interference_mm3:1},
    {interferenceAvailable:false},{bodies:0},{bodies:1.2},{bodies:'1'},{volume_mm3:0},{volume_mm3:9000},
    {bbox_mm:[10,20]}, {bbox_mm:[10,20,31]}, {bbox_mm:[10,20,null]},
    {designRevision:'other'}, {batchId:''},{capturedAt:null},{fileStamp:{size:999,mtimeMs:1}}
  ]) {
    const opts = {file,metrics:{...metrics,...patch}}
    assert.throws(() => markItem(spec,'part','verified',opts))
    assert.throws(() => markSpecFile(specPath,'part','verified',opts))
    assert.deepEqual(snapshot(specPath),before)
    assert.deepEqual(spec,read(specPath))
  }
  for (const wrong of [undefined, other, specPath]) {
    assert.throws(() => markItem(spec,'part','verified',{file:wrong,metrics}))
  }
  markSpecFile(specPath,'part','verified',{file,metrics})
  const marked = read(specPath)
  assert.ok(checkSpec(marked).ok)
  assert.deepEqual(verifyItem(marked,'part'),metrics.fileStamp)
  assert.throws(() => markSpecFile(specPath,'part','verified',{file,metrics}),/批次/)
  markItem(marked,'part','stale')
  assert.throws(() => markItem(marked,'part','verified',{file,metrics:{...metrics,batchId:'another'}}),/版本/)
  assert.throws(() => markItem(marked,'part','verified',{file,metrics:{reopened:true}}))
  fs.writeFileSync(file,'changed-longer-payload')
  assert.equal(checkSpec(read(specPath)).ok,false)
  assert.throws(() => markItem(spec,'part','verified',{file,metrics}), /大小\/时间戳/)
  fs.writeFileSync(file,'')
  assert.throws(() => markItem(spec,'part','verified',{file,metrics}), /非空/)
})

test('装配需组件、自由度、有效行程与零干涉，重建上游后证据失效', t => {
  const spec = fresh(t)
  markSample(spec,'part')
  const id = 'ASM-MAIN'
  const { file, metrics } = sample(spec,id)
  for (const bad of [{components:2},{dof:null},{dof:-1},{motionChecked:false},{travel:[]},
      {travel:[{id:'x',actual:null,unit:'mm'}]},{interference_mm3:null}]) {
    assert.throws(()=>markItem(spec,id,'verified',{file,metrics:{...metrics,...bad}}))
  }
  markItem(spec,id,'verified',{file,metrics})
  assert.ok(checkSpec(spec).ok)
  const component = path.join(spec.project.rootDir,spec.parts[0].cad.targetFile)
  fs.writeFileSync(component,'replaced-by-other-session')
  assert.throws(() => verifyItem(spec,id),/装配引用/)
  markItem(spec,'part','stale')
  assert.equal(spec.assemblies[0].status,'stale')
  assert.throws(()=>verifyItem(spec,id))
})

test('命令行可用 JSON 文件登记完整报告，失效后不能仅用 reopened 再通过', t => {
  const spec = fresh(t)
  const dir = spec.project.rootDir
  const specPath = path.join(dir, 'spec.json'), report = path.join(dir,'report.json')
  fs.writeFileSync(specPath, JSON.stringify(spec))
  const cli = (action,...args) => spawnSync(process.execPath,[path.join(here,'runner.mjs'),action,specPath,...args],{encoding:'utf8'})
  const {file,metrics} = sample(spec,'part')
  const context = cli('evidence','part')
  assert.equal(context.status,0,context.stderr)
  fs.writeFileSync(report,'\uFEFF'+JSON.stringify({...metrics,...JSON.parse(context.stdout)}))
  const run = () => cli('mark','part','verified','--file',file,'--metrics-file',report)
  const ok=run()
  assert.equal(ok.status,0,ok.stderr)
  assert.equal(cli('check').status,0)
  assert.equal(cli('mark','part','stale').status,0)
  const before=snapshot(specPath)
  fs.writeFileSync(report,JSON.stringify({reopened:true}))
  assert.notEqual(run().status,0)
  assert.deepEqual(snapshot(specPath),before)
})

test('命令行与套件工作流使用相同发布内容', {skip: !fs.existsSync(path.join(root,'工作流本体/工具/runner.mjs'))}, () => {
  const published = path.join(root, 'dsh插件/dsh-engineering-suite/src/shared/workflow')
  const source = path.join(root, '工作流本体/工具')
  const normalized = f => fs.readFileSync(f, 'utf8').replaceAll('\\r\\n', '\\n')
  for (const name of ['file-commit.mjs','cad-evidence.mjs','runner.mjs','draft2spec.mjs']) {
    assert.equal(normalized(path.join(source,name)),normalized(path.join(published,name)),name)
  }
  assert.deepEqual(read(path.join(source,'../协议/spec.schema.json')),read(path.join(published,'spec.schema.json')))
  for (const name of fs.readdirSync(path.join(source,'../清单')).filter(s=>s.endsWith('.md'))) {
    assert.equal(normalized(path.join(source,'../清单',name)),normalized(path.join(published,'checklists',name)),name)
  }
})

test('更换端口仍能保留未变的连接，同一零件对可有多条配合', () => {
  const parts=[box('a'),box('b')]
  const edge=n=>({a:'a/f'+n,b:'b/end',kind:'press'})
  const old=convertDraftToSpec({parts,links:[edge(1),edge(2)]})
  const next=mergeSpec(old,convertDraftToSpec({parts,links:[edge(3),edge(2)]}))
  assert.deepEqual(next.interfaces.map(i=>[i.aPort,i.id]),[['f3','IF-3'],['f2','IF-2']])
  assert.equal(checkSpec(next).ok,true)
})
