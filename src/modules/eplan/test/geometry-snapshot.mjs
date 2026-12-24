// 宿主形状快照回归（2026 审计 C-3）：用一份 Host InspectTool 真实坐标语义的
// inspect 快照（test/fixtures/host-inspect-absolute.json）钉住 compact 的几何输出。
//
// 宿主输出：location / pins[].location / propertyPlacements[].at 全是页面绝对坐标；
// 旧代码把它们当相对坐标再加 origin，于是真实页面上的 bounds / 共点 / 重叠全错。
//
//   node test/geometry-snapshot.mjs
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appearanceReport, compactInspect, geometryProblems } from '../server/compact.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const snapshot = JSON.parse(readFileSync(join(here, 'fixtures', 'host-inspect-absolute.json'), 'utf8'))

let pass = 0
let fail = 0
function check(label, ok, detail = '') {
  if (ok) { pass += 1; console.log(`  ✓ ${label}${detail ? `  ${detail}` : ''}`) }
  else { fail += 1; console.log(`  ✗ ${label}${detail ? `  ${detail}` : ''}`) }
}

console.log('C-3 宿主绝对坐标：summary 投影')
const summary = compactInspect(snapshot, { view: 'summary', pageSize: [420, 297] })
const bounds = summary.bounds
check('bounds = (40,196)-(180,260)，140×64 mm', bounds?.min?.[0] === 40 && bounds?.min?.[1] === 196 && bounds?.max?.[0] === 180 && bounds?.max?.[1] === 260 && bounds.width === 140 && bounds.height === 64, JSON.stringify(bounds))
check('totals.pins = 10', summary.totals?.pins === 10, JSON.stringify(summary.totals))
check('placements/Function/InterruptionPoint/Text 计数正确', summary.totals?.placements === 5 && summary.totals?.Function === 3 && summary.totals?.InterruptionPoint === 1 && summary.totals?.Text === 1, JSON.stringify(summary.totals))
check('deviceTags 来自 functions（3 个）', summary.deviceTagCount === 3 && summary.deviceTags?.includes('=+-K1'), JSON.stringify(summary.deviceTags))

console.log('\nC-3 几何门禁（快照 → 精确问题清单）')
const problems = geometryProblems(snapshot, { grid: 4, pageSize: [420, 297] })
check('只有一条问题：shared_pin_point@(100,204)', problems.length === 1 && problems[0].kind === 'shared_pin_point' && problems[0].where === '(100, 204)', JSON.stringify(problems.map((p) => `${p.kind}@${p.where}`)))
check('共点涉及 FA3 与 CO', problems[0]?.detail?.includes('FA3') && problems[0]?.detail?.includes('CO'), problems[0]?.detail)
check('没有把 (100,204) 当相对坐标算成 (200,408)/(208,404) 之类', !JSON.stringify(problems).includes('408') && !JSON.stringify(problems).includes('404') && !JSON.stringify(problems).includes('(200,'))
check('不误报 duplicate_symbol / symbol_overlap / text_on_symbol / label_overlap', !problems.some((p) => ['duplicate_symbol', 'symbol_overlap', 'text_on_symbol', 'label_overlap'].includes(p.kind)), JSON.stringify(problems.map((p) => p.kind)))
check('summary.problems 与 geometryProblems 一致', summary.problems?.length === 1 && summary.problems[0].kind === 'shared_pin_point')

console.log('\nC-3 属性放置点 at 是绝对坐标（不是相对 origin）')
// 把引脚清空、只留属性放置点：footprint 只能用 origin + 绝对 at；若再叠加 origin，maxX 会是 212 而不是 112。
const propOnly = {
  placements: [{
    type: 'Function', objectId: '1', symbolName: 'FA3', location: [100, 200],
    pins: [],
    propertyPlacements: [{ at: [112, 204], text: '-K1' }, { at: [112, 196], text: 'FA3' }],
  }],
}
const propSummary = compactInspect(propOnly, { view: 'summary' })
check('仅属性放置点时 bounds=(100,196)-(112,204)', propSummary.bounds?.min?.[0] === 100 && propSummary.bounds?.min?.[1] === 196 && propSummary.bounds?.max?.[0] === 112 && propSummary.bounds?.max?.[1] === 204, JSON.stringify(propSummary.bounds))

console.log('\nC-3 看相 appearance 用绝对坐标')
const appearance = appearanceReport(snapshot, { pageSize: [420, 297] })
check('分组：{FA3,CO} 贴边一组、TLRU 远的一组 → 2 组', appearance.groups === 2 && appearance.items === 3, `groups=${appearance.groups} items=${appearance.items}`)
check('组间空隙 = [48]', appearance.gaps?.length === 1 && appearance.gaps[0] === 48, JSON.stringify(appearance.gaps))
// appearance 只量 Function（元件）的包围盒：x 100..172、y 196..204（不含 Text 与中断点）。
check('四边余量（仅 Function 包络）：left=100 bottom=196 right=248 top=93', appearance.margins?.left === 100 && appearance.margins?.bottom === 196 && appearance.margins?.right === 248 && appearance.margins?.top === 93, JSON.stringify(appearance.margins))

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass}/${pass + fail}`)
process.exitCode = fail === 0 ? 0 : 1
