// 桥接器源码能不能编译 —— 这条用例是补一次真实事故的。
//
// 2026-12-01：组件表改成递归读子装配时，写的是 `component.IsSubAssembly()`。
// `IComponent2` 上没有这个方法（interop 34.3.2.3 编译期直接 CS1061），但当时
// 手边所有用例都是「假 broker + 假 worker」跑 JS 侧的，C# 一行都没编译过：
// 测试 30/30、15/15 全绿，而 build.ps1 一跑就是红的。更糟的是这个错在仓库里
// 躺了一整天没人发现 —— 因为没人跑 build.ps1，bin 里还是 11-27 的旧 exe，
// 旧 exe 当然能跑，于是「测试过了」被当成了「改动能用」。
//
// 所以这里做三件事：
//   1. 真编译一遍 bridge/src/*.cs（csc + 本机 interop 程序集），不产生任何副作用
//      —— 输出到临时目录，不碰 bin/、不重生成 dispatch.generated.mjs。
//   2. 静态盯住那次事故的形状：不许再出现 IComponent2.IsSubAssembly()；递归必须
//      按文档类型判（GetModelDoc2() as IAssemblyDoc）；环保护必须按祖先文档，
//      不许按组件路径去重（否则两台同样的电机只会剩一台）。
//   3. 用隔离的 MCP inspect/capture 和模拟 COM 接口调用实际 Geometry.Snapshot 和 Observe.RenderTo。
//      默认测刚编译的程序集，也可传入 bridge/bin/SwBridge.exe 检查发布产物。
//
// 没装 csc 或没有 interop 程序集的机器上直接跳过（退出码 0），不算失败。
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { prepareBridgeOutput } from '../server/output-paths.mjs'
import { openSession } from './lib/mcp.mjs'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = resolve(here, '..')
const bridge = join(src, 'bridge')
const bridgeSrc = join(bridge, 'src')
const bin = join(bridge, 'bin')
const solidworks = 'C:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS'

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) passed++
  else failures.push(`${name}: ${JSON.stringify(detail)}`)
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
}

function findCsc() {
  return [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ].find((path) => existsSync(path))
}

function interopDir() {
  // bin 里那两份是随包发布的，优先用它们：没装 SOLIDWORKS 的机器也能编译检查。
  if (existsSync(join(bin, 'SolidWorks.Interop.sldworks.dll'))) return bin
  if (existsSync(join(solidworks, 'SolidWorks.Interop.sldworks.dll'))) return solidworks
  return null
}

// ---------------------------------------------------------------------------
// 1. 真编译
const csc = findCsc()
const interop = interopDir()
if (!csc || !interop) {
  console.log(`SKIP  桥接器编译检查：${!csc ? '没有 csc.exe' : '没有 SolidWorks interop 程序集'}`)
} else {
  const out = mkdtempSync(join(tmpdir(), 'sw-bridge-compile-'))
  try {
    const sources = readdirSync(bridgeSrc)
      .filter((name) => name.endsWith('.cs'))
      .map((name) => join(bridgeSrc, name))
    check('bridge/src 里有源码', sources.length > 0, sources.length)
    const args = [
      '-nologo',
      '-codepage:65001',
      '-optimize+',
      '-target:exe',
      `-out:${join(out, 'SwBridge-check.exe')}`,
      '-r:System.Web.Extensions.dll',
      '-r:System.Drawing.dll',
      '-r:System.Windows.Forms.dll',
      `-r:${join(interop, 'SolidWorks.Interop.sldworks.dll')}`,
      `-r:${join(interop, 'SolidWorks.Interop.swconst.dll')}`,
      ...sources,
    ]
    let compiled = true
    let output = ''
    try {
      execFileSync(csc, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      compiled = false
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`
    }
    // CS0649 是既有告警（Measure.cs 里几个反序列化字段），只拦错误。
    const errors = output
      .split(/\r?\n/)
      .filter((line) => /: error CS\d+/.test(line))
      .slice(0, 5)
    check('bridge/src/*.cs 编译通过（csc，无 error）', compiled, compiled ? undefined : errors)
    if (compiled) {
      const worker = join(out, 'InspectFaces.exe')
      for (const name of ['SolidWorks.Interop.sldworks.dll', 'SolidWorks.Interop.swconst.dll']) {
        copyFileSync(join(interop, name), join(out, name))
      }
      execFileSync(csc, ['-nologo', '-codepage:65001', `-out:${worker}`, '-r:System.Web.Extensions.dll',
        `-r:${join(out, 'SolidWorks.Interop.sldworks.dll')}`, '-r:System.Drawing.dll', join(here, 'lib', 'InspectFaces.cs'), join(here, 'lib', 'Capture.cs')], { stdio: 'inherit' })
      const config = join(out, 'config.json')
      writeFileSync(config, JSON.stringify({ bridgeExe: worker }))
      const assembly = process.argv[2] ? resolve(process.argv[2]) : join(out, 'SwBridge-check.exe')
      const session = openSession({ timeoutMs: 15000, env: {
        ...process.env, SW_MCP_CONFIG: config, SW_MCP_DATA: out, SW_MCP_STA: '0',
        SW_MCP_BROKER: '0', SW_MCP_ALLOW_ACTIVE_OBJECT: '', SW_MCP_INSTANCE: '',
        TEST_SW_ASSEMBLY: assembly,
      } })
      try {
        await session.start()
        const shot = {
          designId: 'ZXV2-1A-Z1_B6001', mutateView: true, view: '*等轴测', zoomToFit: true, hideReferenceGeometry: true,
          path: join(out, '工程自动化', '竹序-SW', 'renders', '20261222-Z1_1A_native', 'Z1_1A_brg_6001.png'),
          width: 960, height: 720,
        }
        const image = await session.tool('capture', shot)
        console.log('capture', JSON.stringify(shot), JSON.stringify(image.extra?.error ?? image.changes))
        check('capture 在调用旧桥前建中文多级目录', image.changes?.highlight?.parentReady === true)
        check('原参数得到 960×720 PNG', image.status === 'ok' && image.changes.view === shot.view &&
          readFileSync(shot.path).subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
          readFileSync(shot.path).readUInt32BE(16) === 960 && readFileSync(shot.path).readUInt32BE(20) === 720)
        const defaultShot = await session.must('capture', { ...shot, path: undefined })
        check('省略 path 走默认图片目录', dirname(defaultShot.changes.path) === join(out, 'images'))
        const views = await session.must('capture', { ...shot, path: join(out, '多视图', 'a.png'), views: ['iso', 'top'] })
        check('多视图均已落盘', views.changes.views.length === 2 && views.changes.views.every(v => existsSync(v.path)))
        const blocked = join(shot.path, 'cannot-create', 'b.png')
        const badDir = await session.tool('capture', { ...shot, path: blocked })
        check('父路径被文件占用时 JS 预检返回系统错误', badDir.extra?.error?.code === 'OUTPUT_DIRECTORY_FAILED' &&
          !!badDir.extra.error.detail.systemCode, badDir.extra?.error)
        for (const [designId, stage, returned] of [
          ['sw-false', 'SaveBMP', false], ['sw-empty', 'SaveBMP', true], ['sw-invalid', 'PNG', true],
        ]) {
          const result = await session.tool('capture', { ...shot, designId })
          const error = result.extra?.error
          check(`${designId} 保留阶段与 SaveBMP 结果，不误用旧图`, error?.code === 'CAPTURE_FAILED' &&
            error.detail?.stage === stage && error.detail.saveBmpReturned === returned && !result._image, error)
        }
        const missed = await session.tool('capture', { ...shot, designId: 'sw-false', views: ['iso', 'top'] })
        check('多视图失败保留每张图的诊断', missed.status === 'failed' && missed.changes?.warnings?.length === 2 &&
          missed.changes.warnings.every(w => w.detail?.saveBmpReturned === false))
        const direct = path => JSON.parse(execFileSync(worker, [], {
          input: JSON.stringify({ ...shot, op: 'capture', id: 1, path }) + '\n',
          encoding: 'utf8', env: { ...process.env, TEST_SW_ASSEMBLY: assembly },
        }))
        for (const ext of ['bmp', 'png']) {
          const path = join(out, '独立桥', ext, '嵌套', 'ring.' + ext)
          const result = direct(path)
          check(`C# 单独创建父目录并写出 ${ext}`, result.saved && !result.highlight.parentReady &&
            result.bytes > 0 && readdirSync(dirname(path)).length === 1)
        }
        check('C# 路径冲突返回目录诊断', direct(blocked).error?.code === 'OUTPUT_DIRECTORY_FAILED')
        for (const op of ['save', 'export', 'assemblyNew', 'componentInsert', 'drawingNew', 'drawingViews', 'inspect', 'snapshot']) {
          const path = join(out, op, '嵌套', 'out.dat')
          const stepPath = join(out, op, 'step', 'out.step')
          const input = join(out, '只读输入', 'input.sldprt')
          prepareBridgeOutput(op, { path: op === 'inspect' ? input : path, model: input, imagePath: path, stepPath })
          check(`${op} 仅创建输出父目录`, existsSync(dirname(path)) && !existsSync(dirname(input)) &&
            (op === 'snapshot') === existsSync(dirname(stepPath)))
        }
        const inspect = async (designId) => {
          const args = { designId, action: 'model', format: 'both' }
          const result = await session.must('inspect', args)
          console.log('inspect', JSON.stringify(args), JSON.stringify(result.measurements.holes))
          if (designId === 'other-surfaces' || designId === 'ZXV2-1A-Z1_B6001') {
            check(`${designId} 未对非圆柱读取 CylinderParams`, result.changes.featureTree[0].invalidReads === 0)
          }
          return result.measurements
        }
        const ring = await inspect('ZXV2-1A-Z1_B6001')
        check('双端 C0.3 保留六面和内外两圆柱，无假孔', ring.faces === 6 &&
          isDeepStrictEqual(ring.holes.map(h => h.diameter), [12, 28]))
        check('圆柱轴点为毫米、方向为负 Y 单位向量', ring.holes.length === 2 && ring.holes.every(h =>
          isDeepStrictEqual(h.axisPoint, [0, 8, 0]) && isDeepStrictEqual(h.axisDir, [0, -1, 0])))
        check('圆锥和圆环面不产生孔', (await inspect('other-surfaces')).holes.length === 0)
        const split = await inspect('split')
        check('斜轴归一化，同轴异点合并，平行偏置保留', isDeepStrictEqual(split.holes,
          [3, 4].map(z => ({ diameter: 10, axisPoint: [1, 2, z], axisDir: [0.6, 0.8, 0] }))))
        check('跳过缺失、短数组、退化及非有限圆柱参数', (await inspect('degenerate')).holes.length === 0)
      } finally {
        const closed = once(session.child, 'close')
        session.close()
        await closed
      }
    }
  } finally {
    // Windows 可能在 server 退出后才释放测试 worker 映像。
    rmSync(out, { recursive: true, force: true, maxRetries: 8 })
  }
}

// ---------------------------------------------------------------------------
// 2. 那次事故的形状
const assemblyPath = join(bridgeSrc, 'Assembly.cs')
const assembly = readFileSync(assemblyPath, 'utf8')

check(
  '不再调用 IComponent2.IsSubAssembly()（interop 34.3.2.3 没有这个成员）',
  !/\.IsSubAssembly\s*\(/.test(assembly),
  (assembly.match(/.*\.IsSubAssembly\s*\(.*/) ?? [])[0]?.trim(),
)

check(
  '递归按文档类型判子装配（GetModelDoc2() as IAssemblyDoc）',
  /GetModelDoc2\(\)\s*as\s+IAssemblyDoc/.test(assembly),
)

check('递归有深度上限', /MaxComponentDepth/.test(assembly), undefined)

check(
  '环保护按祖先文档，不按组件路径去重',
  /ancestors\.Contains\(/.test(assembly) && !/seen\.Contains\(componentPath\)/.test(assembly),
  {
    ancestorsGuard: /ancestors\.Contains\(/.test(assembly),
    componentPathDedupe: /seen\.Contains\(componentPath\)/.test(assembly),
  },
)

// 组件表必须「每一件都进表」：同一个文件的两个实例是两件。
check(
  '组件表按实例计数，不去重同名文件',
  /items\.Add\(Describe\(null,\s*component,\s*null\)\)/.test(assembly) &&
    !/if\s*\(\s*seen\.Contains\(/.test(assembly),
)

// ---------------------------------------------------------------------------
console.log(`\n${failures.length === 0 ? 'ALL PASS' : 'FAILED'}  ${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
