#!/usr/bin/env node
// EPLAN 原生 C# 的编译级回归：只编到临时目录，不覆盖 native/**/bin、不启动 EPLAN。
//
// 覆盖：
//   * native/host/src/*.cs + bridge/src/Json.cs 整份编成 DLL（与 native/host/build.ps1 同引用/语言版本）
//   * native/bridge/src/*.cs 整份编成 EXE（与 native/bridge/build.ps1 同引用）
//   * native/script/EplanMcpBootstrap.cs 模板 + 最新生成的 EplanMcpBootstrap-*.cs 编成 DLL
//     （EPLAN 脚本编译器引用集的最小近似：Baseu/AFu/Guiu/EServicesu/RecorderToolsu + 系统程序集）
//
// 用法：
//   node src/modules/eplan/native/test/eplan-native-compile.mjs
//
// 没有 csc.exe 或 EPLAN Bin 时按「跳过」处理，不算失败。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const nativeDir = resolve(here, '..')
const hostSrc = join(nativeDir, 'host', 'src')
const bridgeSrc = join(nativeDir, 'bridge', 'src')
const scriptDir = join(nativeDir, 'script')

let pass = 0
let fail = 0
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}  ${detail}`)
  }
}

const csc = join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
if (!existsSync(csc)) {
  console.log(`跳过：找不到 ${csc}`)
  process.exit(0)
}

function findEplanBin() {
  const fromEnv = process.env.EPLAN_BIN
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const configFile = join(process.env.LOCALAPPDATA ?? '', 'eplan-mcp', 'eplan.config.json')
  if (existsSync(configFile)) {
    try {
      const eplanExe = JSON.parse(readFileSync(configFile, 'utf8')).eplanExe
      if (eplanExe && existsSync(eplanExe)) return dirname(eplanExe)
    } catch {
      /* 配置坏了就接着试默认路径 */
    }
  }
  for (const candidate of ['D:\\EPLAN\\Platform\\2.9.4\\Bin', 'C:\\EPLAN\\Platform\\2.9.4\\Bin']) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

const eplanBin = findEplanBin()
if (!eplanBin) {
  console.log('跳过：找不到 EPLAN 的 Bin 目录（设 EPLAN_BIN 或先跑一次 setup.mjs）')
  process.exit(0)
}

function ref(name) {
  const path = join(eplanBin, name)
  if (!existsSync(path)) throw new Error(`缺引用: ${path}`)
  return `-r:${path}`
}

const sandbox = mkdtempSync(join(tmpdir(), 'eplan-native-compile-'))

function compile(label, outFile, args) {
  let output = ''
  let ok = true
  try {
    execFileSync(csc, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    ok = false
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  }
  const errors = output
    .split(/\r?\n/)
    .filter((line) => /: error CS\d+/.test(line))
    .slice(0, 6)
  check(`${label} 编译通过（无 error）；产出 ${outFile.split(/[\\/]/).pop()}`, ok && existsSync(outFile), errors.join(' | ') || output.trim().split(/\r?\n/).slice(0, 2).join(' | '))
}

try {
  // 1. 宿主（与 native/host/build.ps1 相同：-target:library -platform:x64 -optimize+ -langversion:5）
  const hostSources = [
    join(bridgeSrc, 'Json.cs'),
    ...readdirSync(hostSrc)
      .filter((name) => name.endsWith('.cs'))
      .sort()
      .map((name) => join(hostSrc, name)),
  ]
  check('宿主源码齐全（含 PropsSelector / UndoTarget / ProjectRef / RenderOutput）',
    ['PropsSelector.cs', 'UndoTarget.cs', 'ProjectRef.cs', 'RenderOutput.cs'].every((name) => hostSources.some((p) => p.endsWith(name))),
    `${hostSources.length} 个文件`)
  const hostOut = join(sandbox, 'EplanMcpHost-check.dll')
  compile('宿主 native/host/src/*.cs', hostOut, [
    '-nologo', '-target:library', '-platform:x64', '-optimize+', '-langversion:5',
    `-out:${hostOut}`,
    ref('Eplan.EplApi.Baseu.dll'), ref('Eplan.EplApi.DataModelu.dll'), ref('Eplan.EplApi.AFu.dll'),
    ref('Eplan.EplApi.HEServicesu.dll'), ref('Eplan.EplApi.Systemu.dll'),
    ...hostSources,
  ])

  // 2. 桥接器（与 native/bridge/build.ps1 相同）
  const bridgeSources = readdirSync(bridgeSrc)
    .filter((name) => name.endsWith('.cs'))
    .sort()
    .map((name) => join(bridgeSrc, name))
  check('桥接器源码齐全（IpcLayout / Json / Program）',
    ['IpcLayout.cs', 'Json.cs', 'Program.cs'].every((name) => bridgeSources.some((p) => p.endsWith(name))),
    `${bridgeSources.length} 个文件`)
  const bridgeOut = join(sandbox, 'EplanBridge-check.exe')
  compile('桥接器 native/bridge/src/*.cs', bridgeOut, [
    '-nologo', '-target:exe', '-platform:x64', '-optimize+',
    `-out:${bridgeOut}`,
    ref('Eplan.EplApi.Remotingu.dll'), ref('Eplan.EplApi.RemoteClientu.dll'),
    ref('Eplan.EplApi.Baseu.dll'), ref('Eplan.EplApi.AFu.dll'),
    ...bridgeSources,
  ])

  // 3. 引导脚本：模板 + 最新生成脚本（生成的脚本决定 EPLAN 实际加载的那份）。
  const bootstrapRefs = [
    ref('Eplan.EplApi.Baseu.dll'), ref('Eplan.EplApi.AFu.dll'), ref('Eplan.EplApi.Guiu.dll'),
    ref('Eplan.EplApi.EServicesu.dll'), ref('Eplan.EplApi.RecorderToolsu.dll'),
    '-r:System.dll', '-r:System.Core.dll', '-r:System.Drawing.dll', '-r:System.Windows.Forms.dll',
    '-r:System.Xml.dll', '-r:System.Xml.Linq.dll', '-r:System.IO.Compression.FileSystem.dll',
  ]
  const generated = readdirSync(scriptDir)
    .filter((name) => /^EplanMcpBootstrap-.*\.cs$/.test(name))
    .map((name) => ({ name, path: join(scriptDir, name), time: statSync(join(scriptDir, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time)
  const template = join(scriptDir, 'EplanMcpBootstrap.cs')
  compile('引导脚本模板 EplanMcpBootstrap.cs', join(sandbox, 'bootstrap-template.dll'), [
    '-nologo', '-target:library', '-platform:x64', '-langversion:5',
    `-out:${join(sandbox, 'bootstrap-template.dll')}`,
    ...bootstrapRefs,
    template,
  ])
  check('存在生成好的 EplanMcpBootstrap-*.cs', generated.length > 0)
  if (generated.length > 0) {
    const text = readFileSync(generated[0].path, 'utf8')
    check('最新生成脚本的 HostDir 指向 native/host/bin 且占位符已替换',
      !text.includes('__HOST_DLL_DIR__') && text.includes(join(nativeDir, 'host', 'bin')),
      generated[0].name)
    compile(`最新生成引导脚本 ${generated[0].name}`, join(sandbox, 'bootstrap-generated.dll'), [
      '-nologo', '-target:library', '-platform:x64', '-langversion:5',
      `-out:${join(sandbox, 'bootstrap-generated.dll')}`,
      ...bootstrapRefs,
      generated[0].path,
    ])
  }

  // 4. 产物存在性（重建过）：bin 里应有最新的宿主 DLL / 桥接 EXE。
  const hostBin = join(nativeDir, 'host', 'bin')
  const bridgeBin = join(nativeDir, 'bridge', 'bin')
  const hostDlls = existsSync(hostBin) ? readdirSync(hostBin).filter((name) => /^EplanMcpHost-.*\.dll$/.test(name)) : []
  const bridgeExes = existsSync(bridgeBin) ? readdirSync(bridgeBin).filter((name) => /^EplanBridge-.*\.exe$/.test(name)) : []
  check('native/host/bin 有已提交的宿主 DLL 产物', hostDlls.length > 0, `${hostDlls.length} 个`)
  check('native/bridge/bin 有已提交的桥接 EXE 产物', bridgeExes.length > 0, `${bridgeExes.length} 个`)
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
