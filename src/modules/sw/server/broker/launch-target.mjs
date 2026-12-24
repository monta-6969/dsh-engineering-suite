// SOLIDWORKS 自动启动目标解析（C5）。
//
// 旧实现把作者的桌面快捷方式写死成 DEFAULT_SW_LNK，换用户 / 换安装位置后自动启动
// 必然指向一个不存在的路径（甚至误启动别人桌面上的同名快捷方式）。这里按顺序发现：
//
//   1. 显式覆盖：SW_MCP_SW_LAUNCH（exe 或 .lnk）→ SW_MCP_SW_EXE（exe）
//   2. 常见安装目录：%ProgramFiles%\SOLIDWORKS Corp\...\SLDWORKS.exe
//   3. 注册表：HKLM\SOFTWARE\SolidWorks\SOLIDWORKS <年>\Setup 的 "SolidWorks Folder"
//   4. 公共桌面 / 当前用户桌面（含 OneDrive 桌面）上的 SOLIDWORKS 快捷方式
//   5. 公共开始菜单 / 当前用户开始菜单（递归）里的 SOLIDWORKS 主程序快捷方式
//
// 显式覆盖即使文件不存在也照样返回：让预检报出「你指定的路径不存在」，而不是悄悄
// 改用别的目标。只有自动发现全部落空时才返回 target:null + SW_LAUNCH_TARGET_NOT_FOUND，
// 并带上所有检查过的候选路径与可照做的 nextSteps。
//
// 外部世界访问（文件存在 / 目录枚举 / 注册表查询）全部可注入，离线测试不需要真的装
// SOLIDWORKS，也不需要碰真实注册表。
import { existsSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'

export const SW_LAUNCH_TARGET_NOT_FOUND = 'SW_LAUNCH_TARGET_NOT_FOUND'
export const SW_LAUNCH_TARGET_ENV = ['SW_MCP_SW_LAUNCH', 'SW_MCP_SW_EXE']
const EXE_NAME = 'SLDWORKS.exe'
const REGISTRY_KEYS = ['HKLM\\SOFTWARE\\SolidWorks', 'HKLM\\SOFTWARE\\WOW6432Node\\SolidWorks']
const START_MENU_TAIL = ['Microsoft', 'Windows', 'Start Menu', 'Programs']

/** Windows 环境变量名不区分大小写；测试里传普通对象也按同一语义读取。 */
export function envValue(env, name) {
  if (!env || typeof env !== 'object') return undefined
  if (env[name] !== undefined) return env[name]
  const wanted = String(name).toLowerCase()
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === wanted) return env[key]
  }
  return undefined
}

function envText(env, name) {
  const value = envValue(env, name)
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function launchTargetKind(target) {
  return /\.exe$/i.test(String(target ?? '')) ? 'exe' : 'lnk'
}

/** 快捷方式打分：主程序 > 辅助工具/查看器/安装器（后者直接判 0 淘汰）。 */
export function shortcutScore(name) {
  const base = String(name ?? '').replace(/\.lnk$/i, '').trim()
  if (!/solidworks|sldworks/i.test(base)) return 0
  // 非主程序：安装器、查看器、许可/管理工具、各专业模块。
  if (/explorer|uninstall|install|toolbox|\btools?\b|viewer|composer|inspection|visualize|electrical|scheduler|treehouse|routing|network|plastics|flow|edrawings|\bpdm\b|manage|conversion|dxf|dwg|\brx\b|benchmark|performance/i.test(base)) return 0
  if (/快速启动|后台|工具|安装|性能|设置向导|网络|查看|卸载|许可/i.test(base)) return 0
  let score = 1
  if (/^solidworks(\s+design)?\s+20\d\d\s*$/i.test(base)) score += 10
  else if (/^solidworks\s+design\b/i.test(base)) score += 6
  else if (/^solidworks\b/i.test(base)) score += 2
  if (/design/i.test(base)) score += 2
  const year = /\b(20\d\d)\b/.exec(base)
  if (year) score += Number(year[1]) / 10000
  return score
}

function defaultReaddir(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDirectory: typeof entry.isDirectory === 'function' ? entry.isDirectory() : false,
    }))
  } catch {
    return []
  }
}

function defaultExists(path) {
  try { return existsSync(path) } catch { return false }
}

/** 递归收集某个根下的 SOLIDWORKS .lnk（开始菜单层级较深，桌面只看顶层）。 */
function collectShortcuts(root, readdir, { recursive = false, maxDepth = 5 } = {}) {
  const found = []
  const walk = (dir, depth) => {
    const entries = readdir(dir) ?? []
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory) {
        if (recursive && depth < maxDepth) walk(full, depth + 1)
        continue
      }
      if (/\.lnk$/i.test(entry.name) && /solidworks|sldworks/i.test(entry.name)) found.push(full)
    }
  }
  walk(root, 0)
  return found
}

/** 从注册表读 SOLIDWORKS 安装目录（"SolidWorks Folder" 值）。任何失败都返回 []。 */
export function registryInstallDirs({ exec = execFileSync } = {}) {
  const dirs = []
  for (const key of REGISTRY_KEYS) {
    let out = ''
    try {
      out = exec('reg', ['query', key, '/s', '/f', 'SolidWorks Folder'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      })
    } catch (error) {
      // 没有匹配时 reg 退出码为 1，但 stdout 仍可能有内容。
      out = typeof error?.stdout === 'string' ? error.stdout : ''
    }
    for (const line of String(out).split(/\r?\n/)) {
      const match = /^\s*SolidWorks Folder\s+REG_SZ\s+(.+?)\s*$/i.exec(line)
      if (match && match[1].trim()) dirs.push(match[1].trim())
    }
  }
  return [...new Set(dirs)]
}

function programFilesRoots(env) {
  const roots = []
  for (const name of ['ProgramFiles', 'ProgramW6432', 'ProgramFiles(x86)']) {
    const value = envText(env, name)
    if (value) roots.push(value)
  }
  // 只有 env 完全没给 ProgramFiles 时才兜底默认盘符——测试传自己的假 env/假目录时
  // 不能偷偷去扫本机真实的 C:\Program Files（否则「找不到」用例会被真安装污染）。
  if (roots.length === 0) roots.push('C:\\Program Files', 'C:\\Program Files (x86)')
  const seen = new Set()
  return roots.filter((root) => {
    const key = root.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * 解析启动目标。
 * @returns {{
 *   target: string|null, kind: 'exe'|'lnk'|null, exists: boolean, resolved: boolean,
 *   exePath: string|null, source: string|null,
 *   candidates: Array<{path:string, kind:'exe'|'lnk', source:string, exists:boolean}>,
 *   error: null | { code: string, message: string, nextSteps: string[], candidates: Array<object> },
 *   message: string|null, nextSteps: string[],
 * }}
 */
export function resolveLaunchTarget({
  env = process.env,
  exists = defaultExists,
  readdir = defaultReaddir,
  registryDirs = () => registryInstallDirs(),
} = {}) {
  const candidates = []
  const add = (path, source) => {
    if (typeof path !== 'string' || path.trim().length === 0) return null
    const trimmed = path.trim()
    const key = trimmed.toLowerCase()
    const existing = candidates.find((item) => item.path.toLowerCase() === key)
    if (existing) return existing
    const entry = { path: trimmed, kind: launchTargetKind(trimmed), source, exists: Boolean(exists(trimmed)) }
    candidates.push(entry)
    return entry
  }

  const nextStepsForMissing = () => [
    '设置环境变量 SW_MCP_SW_LAUNCH=<SLDWORKS.exe 或 .lnk 的完整路径>（或 SW_MCP_SW_EXE=<SLDWORKS.exe 的完整路径>），重启 broker 后重试',
    '确认本机已安装 SOLIDWORKS，且路径确实存在（常见：%ProgramFiles%\\SOLIDWORKS Corp\\SOLIDWORKS\\SLDWORKS.exe）',
    '若已设置上述环境变量，先检查它指向的文件是否存在、扩展名是否为 .exe / .lnk',
  ]
  const missingMessage = (tried) => {
    const shown = tried.slice(0, 6).map((item) => item.path)
    return `找不到 SOLIDWORKS 启动入口（${SW_LAUNCH_TARGET_NOT_FOUND}）：已检查 ${tried.length} 个候选位置`
      + `${shown.length ? `，例如 ${shown.join('；')}` : ''}。请用 SW_MCP_SW_LAUNCH 或 SW_MCP_SW_EXE 显式指定 SLDWORKS.exe / 快捷方式路径。`
  }

  const buildResult = (chosen, { overridden = false } = {}) => {
    const exeCandidate = candidates.find((item) => item.kind === 'exe' && item.exists)
    const fallbackExe = join(programFilesRoots(env)[0] ?? 'C:\\Program Files', 'SOLIDWORKS Corp', 'SOLIDWORKS', EXE_NAME)
    const exePath = chosen.kind === 'exe'
      ? chosen.path
      : (envText(env, 'SW_MCP_SW_EXE') ?? exeCandidate?.path ?? fallbackExe)
    const resolved = chosen.exists === true
    const error = resolved ? null : {
      code: 'SW_LAUNCH_TARGET_MISSING',
      message: `SOLIDWORKS 启动入口不存在：${chosen.path}`
        + (overridden ? `（来自环境变量 ${chosen.source.replace(/^env:/, '')}）` : '') + '。',
      nextSteps: nextStepsForMissing(),
      candidates,
    }
    return {
      target: chosen.path,
      kind: chosen.kind,
      exists: chosen.exists === true,
      resolved,
      exePath,
      source: chosen.source,
      candidates,
      error,
      message: error?.message ?? null,
      nextSteps: error?.nextSteps ?? [],
    }
  }

  // 1. 显式 env 覆盖优先，且不再做自动发现（用户指定了就以它为准）。
  const launchOverride = envText(env, 'SW_MCP_SW_LAUNCH')
  if (launchOverride) {
    const entry = add(launchOverride, 'env:SW_MCP_SW_LAUNCH')
    return buildResult(entry, { overridden: true })
  }
  const exeOverride = envText(env, 'SW_MCP_SW_EXE')
  if (exeOverride) {
    const entry = add(exeOverride, 'env:SW_MCP_SW_EXE')
    return buildResult(entry, { overridden: true })
  }

  // 2. 常见 Program Files 安装目录：先固定默认位置，再扫 SOLIDWORKS Corp 下的同级安装目录
  //    （例如 SOLIDWORKS (2) / 版本化目录）。
  for (const root of programFilesRoots(env)) {
    const corp = join(root, 'SOLIDWORKS Corp')
    add(join(corp, 'SOLIDWORKS', EXE_NAME), 'program-files')
    for (const entry of readdir(corp) ?? []) {
      if (!entry || !entry.isDirectory) continue
      const siblingExe = join(corp, entry.name, EXE_NAME)
      // 同级目录（eDrawings / CAM / Composer ...）只有真的含 SLDWORKS.exe 才收，
      // 免得「找不到」时候选列表被一堆必然不存在的路径淹没。
      if (exists(siblingExe)) add(siblingExe, 'program-files')
    }
  }

  // 3. 注册表记录的安装目录。
  let regDirs = []
  try { regDirs = registryDirs() ?? [] } catch { regDirs = [] }
  for (const dir of regDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue
    add(/\.exe$/i.test(dir.trim()) ? dir.trim() : join(dir.trim(), EXE_NAME), 'registry')
  }

  // 4. 桌面快捷方式（公共桌面 / 当前用户桌面 / OneDrive 桌面，只看顶层）。
  const publicRoot = envText(env, 'PUBLIC') ?? 'C:\\Users\\Public'
  const userProfile = envText(env, 'USERPROFILE') ?? homedir()
  const programData = envText(env, 'ProgramData') ?? 'C:\\ProgramData'
  const appData = envText(env, 'APPDATA') ?? join(userProfile, 'AppData', 'Roaming')
  const shortcutRoots = [
    [join(publicRoot, 'Desktop'), 'public-desktop', false],
    [join(userProfile, 'Desktop'), 'user-desktop', false],
  ]
  const oneDrive = envText(env, 'OneDrive') ?? envText(env, 'OneDriveConsumer') ?? envText(env, 'OneDriveCommercial')
  if (oneDrive) shortcutRoots.push([join(oneDrive, 'Desktop'), 'user-desktop', false])
  // 5. 开始菜单（递归）：主程序快捷方式通常在这里，如 "SOLIDWORKS 2026\SOLIDWORKS Design 2026.lnk"。
  shortcutRoots.push(
    [join(programData, ...START_MENU_TAIL), 'public-start-menu', true],
    [join(appData, ...START_MENU_TAIL), 'user-start-menu', true],
  )

  for (const [root, source, recursive] of shortcutRoots) {
    const shortcuts = collectShortcuts(root, readdir, { recursive })
    const scored = shortcuts
      .map((path, order) => ({ path, score: shortcutScore(path.split(/[\\/]/).pop() ?? path), order }))
      .filter((item) => item.score > 0)
      .sort((a, b) => (b.score - a.score) || (a.order - b.order))
    for (const item of scored) add(item.path, source)
  }

  const chosen = candidates.find((item) => item.exists) ?? null
  if (chosen) return buildResult(chosen)

  return {
    target: null,
    kind: null,
    exists: false,
    resolved: false,
    exePath: null,
    source: null,
    candidates,
    error: {
      code: SW_LAUNCH_TARGET_NOT_FOUND,
      message: missingMessage(candidates),
      nextSteps: nextStepsForMissing(),
      candidates,
    },
    message: missingMessage(candidates),
    nextSteps: nextStepsForMissing(),
  }
}
