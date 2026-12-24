// C5 回归：SOLIDWORKS 启动目标解析（不启动 SOLIDWORKS、不碰真实注册表/桌面）。
//
// 用临时目录搭出假的 Program Files / 桌面 / 开始菜单 / 注册表安装目录，验证：
//   - env 覆盖（SW_MCP_SW_LAUNCH / SW_MCP_SW_EXE）最优先，且找不到时如实报缺失；
//   - Program Files 常见位置、同级安装目录、注册表安装目录、公共/用户桌面、
//     公共/用户开始菜单（递归）都能发现；
//   - 开始菜单里只挑主程序快捷方式（Inspection/Visualize/Viewer 等辅助入口淘汰）；
//   - 全部落空 → SW_LAUNCH_TARGET_NOT_FOUND，带候选与可照做的 nextSteps，
//     且候选里绝不出现旧代码写死的作者桌面路径；
//   - preflightLaunch 对「无目标」给 SW_LAUNCH_TARGET_MISSING + 候选 + 环境变量提示。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  SW_LAUNCH_TARGET_NOT_FOUND,
  launchTargetKind,
  registryInstallDirs,
  resolveLaunchTarget,
  shortcutScore,
} from '../server/broker/launch-target.mjs'
import { launchFailureMessage, preflightLaunch } from '../server/broker/instances.mjs'

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`PASS  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
  } else {
    failures.push(`${name}: ${JSON.stringify(detail)}`)
    console.log(`FAIL  ${name}\n      ${JSON.stringify(detail)}`)
  }
}

const tempDirs = []
function freshEnv() {
  const root = mkdtempSync(join(tmpdir(), 'sw-launch-target-'))
  tempDirs.push(root)
  const env = {
    ProgramFiles: join(root, 'PF'),
    ProgramW6432: join(root, 'PF'),
    'ProgramFiles(x86)': join(root, 'PF86'),
    PUBLIC: join(root, 'Public'),
    USERPROFILE: join(root, 'User'),
    ProgramData: join(root, 'ProgramData'),
    APPDATA: join(root, 'AppData'),
  }
  return { root, env }
}
function put(file, text = 'fake') {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const EXE = 'SLDWORKS.exe'
const pfExe = (env) => join(env.ProgramFiles, 'SOLIDWORKS Corp', 'SOLIDWORKS', EXE)
const desktop = (env) => join(env.PUBLIC, 'Desktop')
const userDesktop = (env) => join(env.USERPROFILE, 'Desktop')
const publicMenu = (env) => join(env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
const userMenu = (env) => join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
const NO_REG = () => []

try {
  // ---------------------------------------------------------- 基础函数
  check('launchTargetKind：.exe → exe，其余 → lnk',
    launchTargetKind('C:\\x\\SLDWORKS.EXE') === 'exe' && launchTargetKind('C:\\x\\a.lnk') === 'lnk'
      && launchTargetKind('C:\\x\\noext') === 'lnk')
  check('shortcutScore：主程序快捷方式得分最高，辅助入口为 0',
    shortcutScore('SOLIDWORKS Design 2026.lnk') > shortcutScore('SOLIDWORKS 2026.lnk')
      && shortcutScore('SOLIDWORKS 2026.lnk') > 0
      && shortcutScore('SOLIDWORKS Inspection 2026.lnk') === 0
      && shortcutScore('SOLIDWORKS Visualize 2026.lnk') === 0
      && shortcutScore('SOLIDWORKS Design Electrical Viewer.lnk') === 0
      && shortcutScore('SOLIDWORKS 2026 快速启动.lnk') === 0
      && shortcutScore('Unrelated App.lnk') === 0,
    {
      design: shortcutScore('SOLIDWORKS Design 2026.lnk'),
      plain: shortcutScore('SOLIDWORKS 2026.lnk'),
      inspection: shortcutScore('SOLIDWORKS Inspection 2026.lnk'),
    })

  // ---------------------------------------------------------- 1 env override 最优先
  {
    const { env } = freshEnv()
    put(pfExe(env)) // 默认安装也存在，但 env 覆盖必须赢
    const lnk = join(env.PUBLIC, 'Desktop', 'SOLIDWORKS Design 2026.lnk')
    put(lnk)
    const resolved = resolveLaunchTarget({ env: { ...env, SW_MCP_SW_LAUNCH: lnk }, registryDirs: NO_REG })
    check('SW_MCP_SW_LAUNCH 覆盖一切：target=快捷方式、kind=lnk、source=env',
      resolved.target === lnk && resolved.kind === 'lnk' && resolved.exists === true && resolved.resolved === true
        && resolved.source === 'env:SW_MCP_SW_LAUNCH', resolved)

    const exe = join(env.USERPROFILE, 'custom', 'SLDWORKS.exe')
    put(exe)
    const byExe = resolveLaunchTarget({ env: { ...env, SW_MCP_SW_EXE: exe }, registryDirs: NO_REG })
    check('SW_MCP_SW_EXE 覆盖：target=exe、source=env',
      byExe.target === exe && byExe.kind === 'exe' && byExe.source === 'env:SW_MCP_SW_EXE' && byExe.exists === true, byExe)
    check('SW_MCP_SW_LAUNCH 优先于 SW_MCP_SW_EXE',
      resolveLaunchTarget({ env: { ...env, SW_MCP_SW_LAUNCH: lnk, SW_MCP_SW_EXE: exe }, registryDirs: NO_REG }).target === lnk)

    // 空字符串视作未设置 → 走自动发现。
    const ignored = resolveLaunchTarget({ env: { ...env, SW_MCP_SW_LAUNCH: '  ', SW_MCP_SW_EXE: '' }, registryDirs: NO_REG })
    check('空白的 env 覆盖被忽略，回落到自动发现', ignored.source === 'program-files' && ignored.target === pfExe(env), ignored)
  }

  // ---------------------------------------------------------- 2 env override 指向不存在
  {
    const { env } = freshEnv()
    const missingExe = join(env.USERPROFILE, 'custom', 'missing.exe')
    const resolved = resolveLaunchTarget({ env: { ...env, SW_MCP_SW_EXE: missingExe }, registryDirs: NO_REG })
    check('env 指向不存在的 exe：不静默改目标，target 仍为该路径且 exists=false',
      resolved.target === missingExe && resolved.exists === false && resolved.resolved === false
        && resolved.source === 'env:SW_MCP_SW_EXE', resolved)
    check('env 指向不存在的 exe：error.code=SW_LAUNCH_TARGET_MISSING + 提示检查环境变量',
      resolved.error?.code === 'SW_LAUNCH_TARGET_MISSING'
        && /SW_MCP_SW_EXE/.test(resolved.error?.message ?? '')
        && resolved.error.nextSteps.some((step) => /SW_MCP_SW_LAUNCH/.test(step)), resolved.error?.message)
    const message = launchFailureMessage('SW_LAUNCH_TARGET_MISSING', resolved.error)
    check('缺失 env 覆盖的失败消息含路径与环境变量提示',
      message.includes(missingExe) && message.includes('SW_MCP_SW_LAUNCH'), message)
  }

  // ---------------------------------------------------------- 3 Program Files 发现
  {
    const { env } = freshEnv()
    put(pfExe(env))
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('Program Files 默认安装：发现 SOLIDWORKS Corp\\SOLIDWORKS\\SLDWORKS.exe',
      resolved.target === pfExe(env) && resolved.kind === 'exe' && resolved.source === 'program-files'
        && resolved.resolved === true && resolved.exePath === pfExe(env), resolved)
  }
  {
    const { env } = freshEnv()
    // 默认位置没有，但在同级安装目录 SOLIDWORKS (2) 里。
    const alt = join(env.ProgramFiles, 'SOLIDWORKS Corp', 'SOLIDWORKS (2)', EXE)
    put(alt)
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('Program Files 同级安装目录（SOLIDWORKS (2)）也能发现',
      resolved.target === alt && resolved.source === 'program-files' && resolved.resolved === true, resolved)
  }

  // ---------------------------------------------------------- 4 注册表发现
  {
    const sample = [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\SolidWorks\\SOLIDWORKS 2026\\Setup',
      '    SolidWorks Folder    REG_SZ    D:\\SW\\SOLIDWORKS\\',
      '',
      'End of search: 1 match(es) found.',
    ].join('\r\n')
    check('registryInstallDirs：解析 "SolidWorks Folder" 值',
      JSON.stringify(registryInstallDirs({ exec: () => sample })) === JSON.stringify(['D:\\SW\\SOLIDWORKS\\']))
    let calls = 0
    const fromStderrExit = registryInstallDirs({
      exec: () => { calls++; throw Object.assign(new Error('reg exit 1'), { stdout: sample }) },
    })
    check('registryInstallDirs：reg 非零退出仍解析 stdout，最多查询两个键',
      calls === 2 && fromStderrExit.length === 1, { calls, fromStderrExit })
    check('registryInstallDirs：reg 完全失败 → []（不抛）', registryInstallDirs({ exec: () => { throw new Error('no reg') } }).length === 0)
  }
  {
    const { env, root } = freshEnv()
    const regDir = join(root, 'RegSW', 'SOLIDWORKS')
    put(join(regDir, EXE))
    const resolved = resolveLaunchTarget({ env, registryDirs: () => [regDir] })
    check('注册表安装目录：target=注册表目录下 SLDWORKS.exe，source=registry',
      resolved.target === join(regDir, EXE) && resolved.source === 'registry' && resolved.resolved === true, resolved)
  }

  // ---------------------------------------------------------- 5 公共/用户桌面快捷方式
  {
    const { env } = freshEnv()
    const lnk = join(desktop(env), 'SOLIDWORKS 2026.lnk')
    put(lnk)
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('公共桌面快捷方式：发现并优先于开始菜单', resolved.target === lnk && resolved.kind === 'lnk'
      && resolved.source === 'public-desktop' && resolved.resolved === true, resolved)
    check('快捷方式目标的 exePath 是常见安装路径（仅诊断用，不要求存在）',
      resolved.exePath === pfExe(env), resolved.exePath)
  }
  {
    const { env } = freshEnv()
    const lnk = join(userDesktop(env), 'SOLIDWORKS Design 2026.lnk')
    put(lnk)
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('当前用户桌面快捷方式：发现，source=user-desktop',
      resolved.target === lnk && resolved.source === 'user-desktop' && resolved.resolved === true, resolved)
  }

  // ---------------------------------------------------------- 6 开始菜单（递归 + 选主程序）
  {
    const { env } = freshEnv()
    put(join(publicMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Design 2026.lnk'))
    put(join(publicMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Inspection 2026.lnk'))
    put(join(publicMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Visualize 2026.lnk'))
    put(join(publicMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Design Electrical Viewer.lnk'))
    put(join(publicMenu(env), 'SOLIDWORKS 工具 2026', 'SOLIDWORKS Rx 2026.lnk'))
    put(join(publicMenu(env), 'Startup', 'SOLIDWORKS 2026 快速启动.lnk'))
    const main = join(publicMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Design 2026.lnk')
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('公共开始菜单（递归）：只选主程序快捷方式，辅助入口被淘汰',
      resolved.target === main && resolved.source === 'public-start-menu' && resolved.resolved === true,
      { target: resolved.target, candidates: resolved.candidates.map((c) => c.path) })
  }
  {
    const { env } = freshEnv()
    const main = join(userMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Design 2026.lnk')
    put(main)
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('当前用户开始菜单（递归）：发现主程序快捷方式，source=user-start-menu',
      resolved.target === main && resolved.source === 'user-start-menu' && resolved.resolved === true, resolved)
  }

  // ---------------------------------------------------------- 7 全部落空 → 可操作错误
  {
    const { env } = freshEnv()
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    check('全部落空：target=null、resolved=false、error.code=SW_LAUNCH_TARGET_NOT_FOUND',
      resolved.target === null && resolved.resolved === false && resolved.error?.code === SW_LAUNCH_TARGET_NOT_FOUND
        && resolved.error?.candidates?.length === resolved.candidates.length && resolved.candidates.length > 0, resolved)
    check('全部落空：消息列出候选并提示两个 env 覆盖',
      /SW_LAUNCH_TARGET_NOT_FOUND/.test(resolved.error.message)
        && resolved.error.message.includes(pfExe(env))
        && resolved.error.message.includes('SW_MCP_SW_LAUNCH') && resolved.error.message.includes('SW_MCP_SW_EXE'),
      resolved.error.message)
    check('全部落空：nextSteps 可照做（env 覆盖 / 安装位置 / 检查扩展名）',
      Array.isArray(resolved.nextSteps) && resolved.nextSteps.length >= 2
        && resolved.nextSteps.some((s) => /SW_MCP_SW_LAUNCH/.test(s))
        && resolved.nextSteps.some((s) => /SLDWORKS\.exe/.test(s)), resolved.nextSteps)
    check('全部落空：候选里没有旧代码写死的作者桌面路径（...\\Desktop\\sw\\SOLIDWORKS*.lnk）',
      resolved.candidates.length > 0
        && resolved.candidates.every((c) => !/Desktop[\\/]+sw[\\/]+SOLIDWORKS/i.test(c.path))
        && !resolved.candidates.some((c) => c.path.toLowerCase() === 'c:\\users\\mota\\desktop\\sw\\solidworks design 2026.lnk'),
      resolved.candidates.map((c) => c.path))
  }

  // ---------------------------------------------------------- 8 preflight 集成（不启动任何进程）
  {
    const { env, root } = freshEnv()
    const failureFile = join(root, 'launch-failure.json')
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    let probed = false
    const preflight = await preflightLaunch({
      env, now: Date.now(), cooldownMs: 60_000, failureFile, target: resolved, exePath: resolved.exePath,
      probe: async () => { probed = true; return { instances: [] } },
      sampleWindow: async () => null,
    })
    check('preflight：无目标 → SW_LAUNCH_TARGET_MISSING，且不去探测/启动',
      preflight.ok === false && preflight.code === 'SW_LAUNCH_TARGET_MISSING' && probed === false, preflight)
    check('preflight：错误消息带已检查候选与 env 提示',
      preflight.message.includes('已检查候选') && preflight.message.includes(pfExe(env))
        && preflight.message.includes('SW_MCP_SW_LAUNCH'), preflight.message)
    check('preflight：details.candidates 非空，供调用方列出全部候选',
      Array.isArray(preflight.details?.candidates) && preflight.details.candidates.length > 0
        && preflight.details.source === null, preflight.details)
  }
  {
    const { env, root } = freshEnv()
    const failureFile = join(root, 'launch-failure.json')
    put(pfExe(env))
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    const preflight = await preflightLaunch({
      env, now: Date.now(), cooldownMs: 60_000, failureFile, target: resolved, exePath: resolved.exePath,
      probe: async () => ({ instances: [] }), sampleWindow: async () => null,
    })
    check('preflight：发现到的 exe 通过预检（可继续走启动路径）',
      preflight.ok === true && preflight.code === null
        && preflight.checks.some((c) => c.id === 'launch-target' && c.ok === true), preflight)
  }
  {
    const { env, root } = freshEnv()
    const failureFile = join(root, 'launch-failure.json')
    const main = join(publicMenu(env), 'SOLIDWORKS 2026', 'SOLIDWORKS Design 2026.lnk')
    put(main)
    const resolved = resolveLaunchTarget({ env, registryDirs: NO_REG })
    const preflight = await preflightLaunch({
      env, now: Date.now(), cooldownMs: 60_000, failureFile, target: resolved, exePath: resolved.exePath,
      probe: async () => ({ instances: [] }), sampleWindow: async () => null,
    })
    check('preflight：开始菜单 .lnk 目标（exe 不存在）也通过（exe-path 检查 skipped）',
      preflight.ok === true && preflight.code === null
        && preflight.checks.some((c) => c.id === 'exe-path' && c.skipped === true)
        && preflight.checks.some((c) => c.id === 'launch-target' && c.ok === true), preflight)
  }
} finally {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { }
  }
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length) {
  for (const failure of failures) console.log(`  - ${failure}`)
  process.exit(1)
}
process.exit(0)
