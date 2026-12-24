import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { canonicalJson } from './file-commit.mjs'

const positive = v => Number.isFinite(v) && v > 0
const nonNegative = v => Number.isFinite(v) && v >= 0
const count = v => Number.isSafeInteger(v) && v > 0

// 强制指标必须有可机检的验收合同。当前装配回读的 travel 只承载 mm/deg/° 的位移量；
// 其它单位（N、rpm、mm/s…）没有可靠的实测通道，必须显式改为非强制或人工确认，
// 不能因为“不在白名单”就被静默跳过。
export const METRIC_UNITS = ['mm', 'deg', '°']

export function metricContractProblem(m) {
  if (!m || typeof m !== 'object') return '不是对象'
  if (typeof m.id !== 'string' || !m.id.trim()) return '缺少 id'
  if (!Number.isFinite(m.target)) return '缺少有限数字 target'
  if (typeof m.unit !== 'string' || !METRIC_UNITS.includes(m.unit)) {
    return `单位 ${JSON.stringify(m.unit)} 不在可自动验收范围 (${METRIC_UNITS.join('/')})`
  }
  if (m.tolerance != null && (!Number.isFinite(m.tolerance) || m.tolerance < 0)) {
    return 'tolerance 必须是非负有限数字'
  }
  return null
}

/** 禁止核对文件哈希：产物核验仅认存在性、非空字节数与修改时间戳（mtimeMs）。 */
export function fileStamp(file) {
  const info = fs.statSync(file)
  if (!info.isFile() || !info.size) throw new Error('产物须为非空文件 ' + file)
  return { size: info.size, mtimeMs: Math.round(info.mtimeMs) }
}

export function sameStamp(a, b) {
  return Boolean(a && b && a.size === b.size && a.mtimeMs === b.mtimeMs)
}

export function getTarget(spec, id) {
  const parts = (spec.parts || []).filter(p => p.id === id)
  const assemblies = (spec.assemblies || []).filter(a => a.id === id)
  if (!id || parts.length + assemblies.length !== 1) throw new Error('找不到唯一的零件或装配 ' + id)
  const part = parts[0]
  const item = part || assemblies[0]
  const holder = part ? part.cad : item
  if (!holder) throw new Error('缺少 CAD 信息 ' + id)
  return { item, holder, part }
}

export function targetPath(spec, holder, specPath) {
  const root = spec.project?.rootDir
  const dir = root && root !== '.' ? path.resolve(root) : path.dirname(path.resolve(specPath || 'spec.json'))
  if (!holder.targetFile?.trim()) throw new Error('缺少 CAD 目标路径')
  return path.resolve(dir, holder.targetFile)
}

function partGeometry(p) {
  const { id, category, shape, dims_mm, at_mm, rot_deg, features, detail, material, process, deps, acceptance } = p
  return { id, category, shape, dims_mm, at_mm, rot_deg, features, detail, material, process, deps, acceptance,
    geomKey: p.cad?.geomKey, model: p.source?.model }
}

export function designRevision(spec, id) {
  const { part, holder } = getTarget(spec, id)
  const members = new Set(part ? part.deps : holder.parts)
  const inputs = spec.parts.filter(p => members.has(p.id)).map(p => ({
    design: partGeometry(p), file: p.cad?.targetFile, fileStamp: p.cad?.fileStamp ?? null, version: p.cad?.evidenceVersion || 0,
  }))
  inputs.sort((a, b) => a.design.id.localeCompare(b.design.id))
  const interfaces = spec.interfaces.filter(i => part ? i.a === id || i.b === id : members.has(i.a) || members.has(i.b))
    .sort((a, b) => a.id.localeCompare(b.id))
  return canonicalJson({
    project: spec.project.id, id, file: holder.targetFile, version: holder.evidenceVersion || 0,
    design: part ? partGeometry(part) : { parts: holder.parts, mates: holder.mates, requirements: spec.requirements, acceptance: holder.acceptance },
    inputs, interfaces,
  })
}

// 只取文件大小/时间戳与设计版本。不计算任何哈希，不生成几何读数，不修改规格。
export function evidenceFor(spec, id, { specPath } = {}) {
  const { part, holder } = getTarget(spec, id)
  if (part?.category === 'placeholder') throw new Error('工件占位不能作为 CAD 成品验收')
  const file = targetPath(spec, holder, specPath)
  return {
    fileStamp: fileStamp(file),
    designRevision: designRevision(spec, id),
    batchId: randomUUID(),
    capturedAt: new Date().toISOString(),
  }
}

function checkDimensions(actual, expected, tol, name) {
  if (!Array.isArray(actual) || actual.length !== expected.length || !nonNegative(tol) ||
      !expected.every((v, i) => positive(v) && positive(actual[i]) && Math.abs(v - actual[i]) <= tol + 1e-9)) {
    throw new Error(name + ' 缺读数或超出公差')
  }
}

function checkReadings(spec, item, part, v) {
  if (v?.reopened !== true) throw new Error('必须提供本次关闭重开回读 reopened: true')
  if (v.interference_mm3 !== 0 ||
      ('interferenceAvailable' in v && v.interferenceAvailable !== true) ||
      ('available' in v && v.available !== true) ||
      ('interference' in v && (v.interference?.available !== true || v.interference.count !== 0 ||
        ('volumeMm3' in v.interference && v.interference.volumeMm3 !== 0)))) {
    throw new Error('干涉必须实测为零，收到 interference_mm3=' + String(v.interference_mm3))
  }
  if (!count(v.bodies)) throw new Error('bodies 必须为正整数')
  const box = v.bbox_mm
  if (!Array.isArray(box) || box.length !== 3 || !Array.from(box).every(positive)) throw new Error('bbox_mm 需要三项正读数')
  if (!positive(v.volume_mm3) || v.volume_mm3 > box[0] * box[1] * box[2] * (1 + 1e-6)) {
    throw new Error('volume_mm3 必须为正且不大于包围盒体积')
  }
  const a = item.acceptance || {}
  if (a.bodies != null && a.bodies !== v.bodies) throw new Error('实体数与目标不符')
  if (a.volume_mm3 != null && (!positive(a.volume_mm3) || !nonNegative(a.volume_tol_mm3 ?? 0) ||
      Math.abs(a.volume_mm3 - v.volume_mm3) > (a.volume_tol_mm3 ?? 0))) throw new Error('体积超出公差')
  if (a.bbox_mm) checkDimensions(box, a.bbox_mm, a.dims_tol_mm, '包围盒')
  if (part) {
    const dims = item.dims_mm
    if (!Array.isArray(dims) || !dims.length) throw new Error('缺少设计尺寸')
    const plainBox = item.shape === 'box' && dims.length === 3
    if (plainBox && !a.bbox_mm) checkDimensions(box, dims, a.dims_tol_mm, '包围盒')
    if (!plainBox || v.dims_mm != null) checkDimensions(v.dims_mm, dims, a.dims_tol_mm, '关键尺寸 dims_mm')
    return
  }
  if (!count(v.components) || v.components !== item.parts?.length) throw new Error('components 与装配清单不符')
  if (!Number.isSafeInteger(v.dof) || v.dof < 0 || (a.dof != null && v.dof !== a.dof)) throw new Error('自由度 dof 缺失或不符')
  if (v.motionChecked !== true || !Array.isArray(v.travel) || !v.travel.length) throw new Error('需要行程回读 motionChecked、travel')
  const seen = new Set()
  for (const m of v.travel) {
    if (!m || typeof m.id !== 'string' || !m.id.trim() || seen.has(m.id) || !Number.isFinite(m.actual) ||
        typeof m.unit !== 'string' || !m.unit.trim()) throw new Error('行程需要唯一 id、有限 actual 和 unit')
    seen.add(m.id)
  }
  for (const m of spec.requirements?.metrics || []) {
    if (!m.mandatory) continue
    const problem = metricContractProblem(m)
    if (problem) throw new Error(`强制验收项 ${m.id || '?'} 无法自动验收: ${problem}`)
    const row = v.travel.find(r => r.id === m.id)
    if (!row || row.unit !== m.unit ||
        Math.abs(row.actual - m.target) > (m.tolerance ?? 0) + 1e-9) throw new Error('缺测或超差 ' + m.id)
  }
}

export function validateEvidence(spec, id, metrics, { file, specPath, stored = false } = {}) {
  const { part, item, holder } = getTarget(spec, id)
  if (spec.schema !== 'engineering-spec/1' || !spec.project?.id) throw new Error('缺少有效项目规格')
  if (part?.category === 'placeholder') throw new Error('占位件不能验收')
  checkReadings(spec, item, part, metrics)
  const expected = targetPath(spec, holder, specPath)
  if (!stored && (!file || path.relative(expected, path.resolve(file)) !== '')) throw new Error('请提供指定目标文件 ' + expected)
  if (typeof metrics.batchId !== 'string' || !metrics.batchId.trim() ||
      typeof metrics.capturedAt !== 'string' || !Number.isFinite(Date.parse(metrics.capturedAt)) ||
      Date.parse(metrics.capturedAt) > Date.now()) throw new Error('缺少有效的本次测量批次和时间')
  if (stored && (!metrics.checkedAt || !Number.isFinite(Date.parse(metrics.checkedAt)) ||
      Date.parse(metrics.checkedAt) < Date.parse(metrics.capturedAt))) throw new Error('验收时间与测量批次不符')
  if (metrics.designRevision !== designRevision(spec, id)) throw new Error('证据与当前设计版本不匹配')
  if (!part) {
    for (const memberId of new Set(item.parts)) {
      const member = getTarget(spec, memberId)
      if (!member.part || !['built', 'verified'].includes(member.holder.status) ||
          !sameStamp(member.holder.fileStamp, fileStamp(targetPath(spec, member.holder, specPath)))) {
        throw new Error('装配引用未完成或文件已变化 ' + memberId)
      }
    }
  }
  const stamp = fileStamp(expected)
  if (!sameStamp(metrics.fileStamp, stamp) || (stored && !sameStamp(holder.fileStamp, stamp))) {
    throw new Error('证据与磁盘产物大小/时间戳不符')
  }
  if (!stored && (holder.verify?.batchId === metrics.batchId ||
      (spec.history || []).some(h => h.target === id && h.batchId === metrics.batchId))) {
    throw new Error('该测量批次已登记，请重新回读')
  }
  return stamp
}

export function verifyItem(spec, id, opts = {}) {
  const { holder } = getTarget(spec, id)
  if (holder.status !== 'verified') throw new Error(id + ' 尚未验收，当前状态 ' + holder.status)
  return validateEvidence(spec, id, holder.verify, { specPath: opts.specPath, stored: true })
}
