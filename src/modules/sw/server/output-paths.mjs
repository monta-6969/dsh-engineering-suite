import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

export function ensureOutputParent(path) {
  if (!path) return
  const directory = dirname(resolve(path))
  try {
    mkdirSync(directory, { recursive: true })
  } catch (cause) {
    const error = new Error(`不能创建输出目录 ${directory}（${cause.message}）`, { cause })
    error.code = 'OUTPUT_DIRECTORY_FAILED'
    error.detail = { stage: 'mkdir', path, directory, systemCode: cause.code, syscall: cause.syscall }
    throw error
  }
}

// Only output arguments. open.path, drawingViews.model and components[].path
// must never cause input directories to be created.
const writesPath = new Set(['capture', 'save', 'export', 'assemblyNew', 'componentInsert', 'drawingNew', 'drawingViews'])

export function prepareBridgeOutput(op, args) {
  if (writesPath.has(op)) ensureOutputParent(args.path)
  if (op === 'inspect') ensureOutputParent(args.imagePath)
  if (op === 'snapshot') {
    ensureOutputParent(args.imagePath ?? args.path)
    ensureOutputParent(args.stepPath)
  }
}
