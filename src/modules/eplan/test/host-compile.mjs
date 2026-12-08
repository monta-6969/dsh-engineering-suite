// 宿主 DLL 能不能整份编译 —— 补的是「改了 C# 但没人编译过」这类事故。
//
// 2026-12-01 在隔壁 sw-mcp 上撞到的形状：为了修一个行为，代码里写了个
// 本机 interop 里并不存在的成员，提交、推上去、离线用例全绿，而真编译是红的
// —— 因为离线用例只跑 JS，谁也没跑 build.ps1。这里把这个洞堵上：
// 用和 native/host/build.ps1 同一套引用与语言版本，把整个宿主编一遍，
// 输出到临时目录，不碰 native/host/bin、不影响正在跑的 EPLAN。
//
//   node test/host-compile.mjs
//
// 没有 EPLAN 程序集或 csc.exe 的机器上按「跳过」处理，不算失败。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const hostSrc = join(repo, 'native', 'host', 'src')
const sharedJson = join(repo, 'native', 'bridge', 'src', 'Json.cs')

let pass = 0
let fail = 0
const check = (name, condition, detail = '') => {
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

/** EPLAN 的 Bin 目录：EPLAN_BIN → setup.mjs 写的配置 → 本机默认路径。 */
function findEplanBin() {
  const fromEnv = process.env.EPLAN_BIN
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  const configFile = join(process.env.LOCALAPPDATA ?? '', 'eplan-mcp', 'eplan.config.json')
  if (existsSync(configFile)) {
    try {
      const eplanExe = JSON.parse(readFileSync(configFile, 'utf8')).eplanExe
      if (eplanExe && existsSync(eplanExe)) return dirname(eplanExe)
    } catch {
      /* 配置坏了就当没有，接着试默认路径 */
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

const references = [
  'Eplan.EplApi.Baseu.dll',
  'Eplan.EplApi.DataModelu.dll',
  'Eplan.EplApi.AFu.dll',
  'Eplan.EplApi.HEServicesu.dll',
  'Eplan.EplApi.Systemu.dll',
]
const missing = references.filter((name) => !existsSync(join(eplanBin, name)))
if (missing.length > 0) {
  console.log(`跳过：EPLAN Bin 里缺 ${missing.join(', ')}（${eplanBin}）`)
  process.exit(0)
}

const sources = [
  sharedJson,
  ...readdirSync(hostSrc)
    .filter((name) => name.endsWith('.cs'))
    .sort()
    .map((name) => join(hostSrc, name)),
]
check('宿主源码齐全', sources.length > 1, `${sources.length} 个`)

const out = mkdtempSync(join(tmpdir(), 'eplan-host-compile-'))
try {
  const args = [
    '-nologo',
    '-target:library',
    '-platform:x64',
    '-optimize+',
    '-langversion:5',
    `-out:${join(out, 'EplanMcpHost-check.dll')}`,
    ...references.map((name) => `-r:${join(eplanBin, name)}`),
    ...sources,
  ]
  let output = ''
  let ok = true
  try {
    execFileSync(csc, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    ok = false
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`
  }
  // CS0618 是既有的过时 API 告警（InspectTool 里 PropertyPlacement.IsFromDevice），只拦错误。
  const errors = output
    .split(/\r?\n/)
    .filter((line) => /: error CS\d+/.test(line))
    .slice(0, 5)
  check('native/host/src/*.cs 整份编译通过（csc，无 error）', ok, errors.join(' | '))
} finally {
  rmSync(out, { recursive: true, force: true })
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
