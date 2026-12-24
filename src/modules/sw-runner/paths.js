import fs from 'node:fs'
import path from 'node:path'

export const workspace = path.resolve('C:/Users/mota/Desktop/工程自动化')
const frozen = ['dsh插件', '工程提示词', '竹序-SW/原型', '竹序-SW/reports/v2-z1.draftboard']
  .map(p => path.resolve(workspace, p))

export function inside(base, target) {
  const rel = path.relative(base, target)
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)
}

// Resolve against the host cwd, never a drive-relative cwd. Reject junctions,
// NTFS alternate streams, hardlinked files, DOS aliases and device names.
export function writable(value, base = workspace, limit = workspace) {
  if (typeof value !== 'string' || !value || value.trim() !== value || /^(?:[\\/]{2}|[a-z]:(?![\\/]))/i.test(value)
    || /[:<>"|?*\x00-\x1f]/.test(value.replace(/^[a-z]:/i, ''))) throw Error('SW_PATH: invalid path')
  const file = path.resolve(base, value)
  if (!path.relative(workspace, file) || !inside(workspace, file) || !inside(limit, file) || frozen.some(dir => inside(dir, file)))
    throw Error('SW_PATH: protected or outside work directory: ' + file)
  let at = workspace
  for (const part of path.relative(workspace, file).split(path.sep)) {
    if (/~|[. ]$|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(part)) throw Error('SW_PATH: invalid segment')
    at = path.join(at, part)
    const st = fs.lstatSync(at, { throwIfNoEntry: false })
    if (st && (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))
      || path.relative(at, fs.realpathSync.native(at)))) throw Error('SW_PATH: indirect path ' + at)
  }
  return file
}

export function input(value, ext, base = workspace) {
  if (typeof value !== 'string' || !ext.test(value)) throw Error('SW_INPUT: expected ' + ext)
  const file = path.resolve(base, value)
  if (!/^[a-z]:[\\/]/i.test(file) || file.slice(2).includes(':') || !fs.statSync(file).isFile())
    throw Error('SW_INPUT: expected a local file')
  return file
}
