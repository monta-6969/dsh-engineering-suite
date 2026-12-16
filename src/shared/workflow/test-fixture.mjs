// 仅供离线测试。文件内容和读数均为模拟值。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { evidenceFor, getTarget, targetPath } from './cad-evidence.mjs'
import { markItem } from './runner.mjs'

export function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function sample(spec, id) {
  const { part, holder } = getTarget(spec, id)
  const file = targetPath(spec, holder)
  const root = path.resolve(spec.project.rootDir)
  if (!root.startsWith(path.resolve(os.tmpdir()) + path.sep) || !file.startsWith(root + path.sep)) {
    throw new Error('模拟产物只能写在测试临时目录')
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (!fs.existsSync(file)) fs.writeFileSync(file, 'test-fixture-' + id, { flag: 'wx' })
  const dims = part?.dims_mm
  const bbox_mm = dims ? (dims.length === 2 ? [dims[0], dims[0], dims[1]] : dims) : [400, 400, 400]
  return { file, metrics: {
    ...evidenceFor(spec, id), reopened: true, interference_mm3: 0, bodies: 1, bbox_mm,
    volume_mm3: bbox_mm.reduce((a,b) => a*b, 1) / 2,
    ...(part ? { dims_mm: dims } : { components: holder.parts.length, dof: 0, motionChecked: true,
      travel: [{ id: 'fixture', actual: 0, unit: 'mm' }] }),
  } }
}

export function markSample(spec, id) {
  return markItem(spec, id, 'verified', sample(spec, id))
}
