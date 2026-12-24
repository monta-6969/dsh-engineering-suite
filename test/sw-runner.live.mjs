// Opt-in only. Run with "node test/sw-runner.live.mjs --z1" on the SW 2026 host.
// All four tools run through DSH's native registry. Temporary models and reports are removed.
import assert from 'node:assert/strict'
import { readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { apply } from 'dsh-engineering-suite/modules/sw-runner/tools.js'
import { workspace } from 'dsh-engineering-suite/modules/sw-runner/paths.js'

const tools = new NativeToolRegistry()
apply({ tools })
async function call(name, args = {}, ok = true) {
  const tool = tools.getAll().find(t => t.name === name)
  const value = await tool.execute(args)
  const result = JSON.parse(tool.output.render({}, value)[0].text)
  assert.equal(result.ok, ok, JSON.stringify(result))
  return result
}

// Involute flank splines, addendum/root arcs, shaft and flat. Only the tooth
// body of G20 moves down 1 mm in the negative control, leaving both axes fixed.
const source = `using System;
using System.Collections.Generic;
public class Pair {
    const double PI=Math.PI;
    static double Inv(double r,double rb) { double t=Math.Sqrt(Math.Max(0,r*r/(rb*rb)-1));return t-Math.Atan(t); }
    static void Arc(SwSdk s,double r,double a,double b) {
        s.Arc(r*Math.Cos(a),r*Math.Sin(a),r*Math.Cos(b),r*Math.Sin(b),r*Math.Cos((a+b)/2),r*Math.Sin((a+b)/2));
    }
    static void Gear(SwSdk s,int teeth,double axialOffset) {
        double pitch=teeth,rb=pitch*Math.Cos(PI/9),rt=pitch+2,rf=pitch-2.6,step=2*PI/teeth;
        double half=PI/(2*teeth)-.07/pitch+Inv(pitch,rb),tip=half-Inv(rt,rb);
        s.NewPart();s.Begin();
        for(int i=0;i<teeth;i++) {
            double a=i*step+(teeth==20?0:step/2);
            foreach(int k in new[]{-1,1}) {
                double g=a+k*half;
                s.Line(rf*Math.Cos(g),rf*Math.Sin(g),rb*Math.Cos(g),rb*Math.Sin(g));
                var pts=new List<double>();
                for(int j=0;j<=12;j++) {
                    double r=Math.Sqrt(rb*rb+(rt*rt-rb*rb)*j*j/144.0),t=a+k*(half-Inv(r,rb));
                    pts.Add(r*Math.Cos(t));pts.Add(r*Math.Sin(t));
                }
                s.Spline(pts.ToArray());
            }
            Arc(s,rt,a-tip,a+tip);Arc(s,rf,a+half,a+step-half);
        }
        s.Ext("渐开线m2 Z"+teeth,-axialOffset,8-axialOffset);
        s.Disk("轴",0,0,4,-10,14);
        s.Notch("轴端扁位",5,0,6,10,15,10);
        s.Color(teeth==20?.9:.2,.6,teeth==20?.2:.85);
        s.Save("G"+teeth+".SLDPRT");s.CloseOwned();
    }
    public static void Build(SwSdk s) {
        s.NewPart();
        s.Slab("底板",25,0,90,30,-10,0);
        s.Bore("孔20",0,0,4.1,-11,1);
        s.Bore("孔30",50,0,4.1,-11,1);
        s.Color(.5,.6,.7);s.Save("Frame.SLDPRT");s.CloseOwned();
        Gear(s,20,s.Param("offset"));Gear(s,30,0);
        Assemble(s);
    }
    public static void Assemble(SwSdk s) {
        s.NewAssembly("Frame.SLDPRT","G20.SLDPRT","G30.SLDPRT");
        var f=s.Insert("Frame.SLDPRT",fix:true);
        var a=s.Insert("G20.SLDPRT"); var b=s.Insert("G30.SLDPRT",50);
        s.MateConcentric("轴20",s.Axis(f,4.1),s.Axis(a,4));
        s.MateCoincident("端20",s.EndFace(f,-10),s.EndFace(a,-10));
        s.MateConcentric("轴30",s.Axis(f,4.1,2,50),s.Axis(b,4));
        s.MateCoincident("端30",s.EndFace(f,-10),s.EndFace(b,-10));
        s.MateGear("精确齿比",s.Axis(a,4),s.Axis(b,4),20,30,false);
        s.MateAngle("输入角",s.PlaneFace(f,15,1),s.PlaneFace(a,2,0),90);
        s.Save("Pair.SLDASM");
    }
}`
const dir = mkdtempSync(join(workspace, '.runner-live-'))
const good = join(dir, 'good')
const bad = join(dir, 'bad')
const near = (v, expected, tolerance = .01) => assert.ok(Number.isFinite(v) && Math.abs(v - expected) < tolerance, v + ' vs ' + expected)
const csv = ['组件引用.csv', '整机物料清单.csv', '配合复核.csv']
function verifyFiles(r, names) {
  for (const file of r.files) assert.ok(statSync(file).size > 0, file)
  for (const name of [...names, '验尸报告.json']) assert.ok(r.files.some(f => basename(f) === name), name)
  return JSON.parse(readFileSync(r.files.find(f => f.endsWith('验尸报告.json')), 'utf8'))
}
async function inspect(targetPath, outDir, poses = [], extra = {}, pass = true) {
  const r = await call('sw_verify', {targetPath, outDir, poses, ...extra})
  assert.equal(r.pass, pass, JSON.stringify(r))
  assert.ok(r.readOnly && r.forceRebuilt && r.rebuilt)
  const asm = targetPath.endsWith('.SLDASM')
  const full = verifyFiles(r, [...(asm ? csv : []), ...(poses.length ? ['运动与干涉.csv'] : [])])
  assert.equal(full.pass, r.pass)
  if (asm) {
    assert.equal(r.virtualCount + r.referenceErrors + r.mateErrors, 0)
    assert.ok(full.references.every(c => c.exists && c.match && !c.suppressed && !c.isVirtual))
    assert.ok(full.mates.every(m => !m.code && !m.suppressed && !m.warning))
    if (pass) assert.equal(r.clash.count, 0)
  }
  if (poses.length) {
    assert.equal(r.restored, true)
    assert.equal(r.poses.length, poses.length)
    assert.equal(r.files.filter(f => basename(f).startsWith('姿态-')).length, poses.length)
    for (const [i,p] of r.poses.entries()) {
      assert.ok(p.pass && p.rebuilt && !p.mateErrors && !p.clash.count)
      for (const [name, v] of Object.entries(poses[i].inputs)) near(p.inputReadback[name], v)
      for (const [id, expected] of Object.entries(poses[i].expected)) {
        for (const [key, v] of Object.entries(typeof expected === 'number' ? {angleDeg:expected} : expected))
          near(p.observed[id][key], v)
      }
    }
    assert.ok(Number.isFinite(r.maxErrorDeg) && r.maxErrorDeg < .01)
  }
  const { componentCount, topMates, mateCount, mateErrors, virtualCount, clash, openWarning, maxErrorDeg, maxErrorMm } = r
  console.log(basename(targetPath), JSON.stringify({pass, componentCount, topMates, mateCount, mateErrors, virtualCount,
    clash, openWarning, poses:poses.length, maxErrorDeg, maxErrorMm, part:r.part, pose:r.poses?.[2]?.observed}))
  return full
}
async function build(workDir, offset) {
  mkdirSync(workDir)
  writeFileSync(join(workDir, 'Pair.cs'), source)
  writeFileSync(join(workDir, 'params.json'), JSON.stringify({offset}))
  const r = await call('sw_run', {workDir, entry:'Pair.Build', scriptPath:'Pair.cs', paramsPath:'params.json'})
  assert.match(r.stdout, /20:30 reverse=False/)
  assert.equal(r.files.length, 4)
  console.log('sw_run', offset, r.stdout.trim())
}
const gearPoses = (angles, reverse = false) => angles.map(angle => ({
  name:'输入' + angle, inputs:{输入角:angle}, observe:['G20-1','G30-1'],
  expected:{'G20-1':90-angle, 'G30-1':(angle-90)*2/3*(reverse ? -1 : 1)},
}))
function checkGear(r, reverse) {
  assert.equal(r.topMates, 6)
  assert.equal(r.componentCount, 3)
  const gear = r.mates.find(m => m.type.startsWith('MateGear'))
  assert.deepEqual([gear.num, gear.den, gear.reverse], [20,30,reverse])
}
async function variants() {
  const code = source.replace('20,30,false);','20,30,true);').replace('Pair.SLDASM','Reverse.SLDASM')
  await call('sw_run', {workDir:good, code, entry:'Pair.Assemble'})
  checkGear(await inspect(join(good,'Reverse.SLDASM'), join(dir,'reverse'), gearPoses([108,72,90], true)), true)
  // Linear guide on a straight edge. The tested stroke is r*theta in mm.
  for (const reverse of [false, true]) {
    const label = 'rack' + reverse
    const code = `public class Script { public static void Run(SwSdk s) {
      s.NewAssembly("Frame.SLDPRT","G20.SLDPRT");
      var f=s.Insert("Frame.SLDPRT",fix:true);
      var a=s.Insert("G20.SLDPRT");
      var rack=s.Insert("Frame.SLDPRT",0,-38,10);
      s.MateConcentric("轴20",s.Axis(f,4.1),s.Axis(a,4));
      s.MateCoincident("端20",s.EndFace(f,-10),s.EndFace(a,-10));
      s.MateCoincident("滑动基准",s.EndFace(f,0),s.EndFace(rack,-10));
      s.MateDistance("导向",s.PlaneFace(f,-15,1),s.PlaneFace(rack,15,1),8);
      s.MateRackPinion("齿条",s.Edge(rack,0,0,15,0),s.Axis(a,4),40,__REVERSE__);
      s.MateAngle("输入角",s.PlaneFace(f,15,1),s.PlaneFace(a,2,0),90);
      s.Save("__LABEL__.SLDASM");
    }}`.replace('__REVERSE__', String(reverse)).replace('__LABEL__', label)
    await call('sw_run', {workDir:good, code})
    const r = await inspect(join(good,label+'.SLDASM'), join(dir,label), [105,60].map(angle => ({
      name:'输入'+angle, inputs:{输入角:angle},
      expected:{'G20-1':90-angle,'Frame-2':{x:(angle-90)*Math.PI/9*(reverse ? -1 : 1)}},
    })))
    const rack = r.mates.find(m => m.name==='齿条')
    near(rack.pitchDiameterMm, 40)
    assert.equal(rack.reverse, reverse)
  }
}
async function bamboo() {
  const file = join(workspace, '竹序-SW/r44-原生工程/Z1-1A/装配/Z1_1A_Full.SLDASM')
  const poses = [[0,27],[30,27],[44,29],[8,24],[0,27]].map(([p,z]) => {
    const a = (Math.asin((z-4.5)/37.5)-Math.asin(.6))*180/Math.PI
    const x = 61-Math.sqrt(37.5**2-(z-4.5)**2)
    return {name:'下轴'+p+'上轴Z'+z, inputs:{'输入角 下辊轴':90+p,'开合角 摇臂':90-a},
      observe:['F44_S1-1','F44_S2-1','F44_Rocker-1'],
      expected:{'F44_S1-1':p,'F44_S2-1':{angleDeg:5*a/3-p,x,z},'F44_Rocker-1':a}}
  })
  const r = await inspect(file, join(dir,'竹序'), poses)
  assert.deepEqual([r.topComponents,r.componentCount,r.partInstances,r.uniqueParts,r.topMates,r.mateCount], [29,123,118,60,45,218])
}
try {
  const status = await call('sw_status', {start:true})
  assert.ok(status.background && !status.locked && status.rot && !status.documents.length)
  assert.match(status.version,/^34\./)
  for (const key of ['privateBytes','workingSetBytes','handles','gdi','user'])
    assert.ok(Number.isSafeInteger(status.resources[key]) && status.resources[key] > 0, key)
  assert.equal(status.resources.recycleRecommended, false, JSON.stringify(status.resources))
  console.log('SW', status.pid, status.version)
  // Probe the mutex from a different Runner.exe while a real assembly is being built.
  const [built,busy] = await Promise.allSettled([build(good,0), (async () => {
    for (let i=0; i<5; i++) {
      await delay(1200)
      if ((await call('sw_status')).locked) return true
    }
    return false
  })()])
  if (built.status === 'rejected') throw built.reason
  assert.equal(busy.value, true, 'Did not observe cross-process lock')
  const frame = await inspect(join(good,'Frame.SLDPRT'),join(dir,'part'))
  assert.equal(frame.part.solids, 1)
  near(frame.part.volumeMm3, (90*30-2*Math.PI*4.1**2)*10)
  frame.part.bboxMm.forEach((v,i) => near(v,[-20,-15,-10,70,15,0][i]))
  frame.part.centroidMm.forEach((v,i) => near(v,[25,0,-5][i]))
  assert.ok(frame.featureCount && frame.dimensionCount && frame.equations)
  const p = await inspect(join(good,'Pair.SLDASM'),join(dir,'正例'),gearPoses([90,105,120,60,90]),{exportStep:true,views:['iso']})
  checkGear(p, false)
  assert.ok(p.files.some(f => f.endsWith('视图-iso.png')))
  await build(bad,1)
  const n = await inspect(join(bad,'Pair.SLDASM'),join(dir,'反例'),[],{exportStep:true},false)
  checkGear(n, false)
  assert.equal(n.clash.count,1)
  assert.deepEqual(n.clash.pairs[0].components.sort(),['Frame-1','G20-1'])
  assert.ok(n.clash.volumeMm3 > 0 && n.failures.length===1 && n.failures[0].includes('interference'))
  const targetPath=p.files.find(f=>f.endsWith('.step')), otherPath=n.files.find(f=>f.endsWith('.step'))
  const slice=await call('sw_section',{targetPath,action:'section',axis:'Z',at:4,outDir:dir})
  assert.equal(slice.solids,3)
  assert.ok(slice.edges>100 && statSync(slice.image).size>1000)
  assert.equal((await call('sw_section',{targetPath,action:'clash'})).count,0)
  const clash=await call('sw_section',{targetPath:otherPath,action:'clash'})
  assert.equal(clash.count,1)
  near(clash.volumeInterferenceMm3,n.clash.volumeMm3,.2)
  const diff=await call('sw_section',{targetPath,action:'diff',otherPath})
  assert.ok(!diff.equalMetrics && diff.solidChanges.length)
  console.log('OCP',slice.python,slice.edges,'edges',clash.volumeInterferenceMm3,'mm3',diff.solidChanges.length,'changed')
  if (process.argv.includes('--variants')) await variants()
  if (process.argv.includes('--z1')) await bamboo()
  for (const folder of [good,bad])
    assert.deepEqual(readdirSync(folder).filter(f=>f.endsWith('.cs')),['Pair.cs'])
  const end=await call('sw_status')
  assert.deepEqual([end.pid,end.locked,end.documents],[status.pid,false,[]])
  console.log('PASS. Workspace clean, no open documents.')
} finally {
  rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:400})
}
