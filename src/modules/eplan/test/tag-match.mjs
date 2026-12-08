// 设备标识匹配的回归测试：把 native/host/src/TagMatch.cs 单独编出来跑。
//
// 为什么值得单独测：这是「delete_placement 连撞 28 次 OBJECT_NOT_FOUND」的正解
// （2026-11-30 session-47fbd5bc）。放宽多了会误删别的对象，放宽少了等于没修，
// 而它在 EPLAN 里试错的成本是一个模型回合。纯字符串逻辑，编一个小 dll 就能验。
//
//   node test/tag-match.mjs
//
// 没有 EPLAN 也能跑；找不到 csc.exe 时按「跳过」处理，不算失败。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const source = join(repo, 'native', 'host', 'src', 'TagMatch.cs')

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
if (!existsSync(csc) || !existsSync(source)) {
  console.log(`跳过：找不到 ${existsSync(csc) ? source : csc}`)
  process.exit(0)
}

// 把 TagMatch 和一个极小的探针主程序编成 exe：参数是要比的两个字符串，输出 1 / 0。
const dir = mkdtempSync(join(tmpdir(), 'tagmatch-'))
const probe = join(dir, 'Probe.cs')
writeFileSync(
  probe,
  [
    'using System;',
    'using EplanMcpHost;',
    'internal static class Probe {',
    '  private static int Main(string[] args) {',
    '    if (args.Length < 2) return 2;',
    '    Console.WriteLine(TagMatch.Matches(args[0], args[1]) ? "1" : "0");',
    '    return 0;',
    '  }',
    '}',
  ].join('\n'),
  'utf8',
)
const exe = join(dir, 'Probe.exe')
try {
  execFileSync(csc, ['/nologo', '/target:exe', `/out:${exe}`, source, probe], { stdio: 'pipe' })
} catch (error) {
  // csc 把中文按 GBK 输出，这里不猜编码，只说编译失败。
  fail += 1
  console.log(`  ✗ 编译失败：${String(error.stdout ?? error.message).slice(0, 200)}`)
  console.log(`\n有失败：${pass}/${pass + fail}`)
  process.exit(1)
}

const matches = (full, wanted) => execFileSync(exe, [full, wanted], { encoding: 'utf8' }).trim() === '1'

// ---- 应该匹配 ----
check('完全相等', matches('=+-U16:I0.0', '=+-U16:I0.0'))
check('大小写不敏感', matches('=+-U16:i0.0', '=+-U16:I0.0'))
// 这就是 28 次失败那一条：页上是全名，模型写的是去掉结构前缀的
check('去掉 =+ 前缀也能匹配（28 次空转的正例）', matches('=+-U16:I0.0', '-U16:I0.0'))
check('只去掉 = 前缀也能匹配', matches('=+-U16:I0.0', '+-U16:I0.0'))
check('器件本体去前缀', matches('=+-K1', '-K1'))
check('高层代号有值时也去前缀', matches('=MI+-U16:I0.0', '-U16:I0.0'))
// 结构前缀里带真实位置代号（=MI+ET1）是常见的正式写法，设备标识仍然是结尾那段。
check('前缀含位置代号时也认', matches('=MI+ET1-U16', '-U16'))

// ---- 不该匹配 ----
// 器件本体和它的连接点是两个对象；放宽到能匹配就会误删整台设备。
check('器件本体不匹配它的连接点', !matches('=+-U16:I0.0', '-U16'))
check('连接点不匹配它的器件本体', !matches('=+-U16', '-U16:I0.0'))
check('不同器件不匹配', !matches('=+-S5:1', '-U16:I0.0'))
check('不同连接点不匹配', !matches('=+-U16:I0.1', '-U16:I0.0'))
// 前缀里出现 '-' 以外的分隔符就说明不是「同一台设备的全名 vs 短名」，
// 而是两个不同的名字恰好结尾相同 —— 这种不能被当成去前缀。
check('前缀含连接点分隔符时不匹配', !matches('=+-U16:I0.0-S5', 'S5'))
check('空串不匹配', !matches('', '-U16') && !matches('=+-U16', ''))
// 反例：中间缺一段不算匹配（不是后缀关系）
check('中间不一致不匹配', !matches('=+-U16:I0.0', 'U16:I0.0'))

// ---- 连通性：改坏了这条会先红 ----
check('反例：TagMatch 没有退化成精确比较', matches('=+-U16:I0.0', '-U16:I0.0'))

rmSync(dir, { recursive: true, force: true })
console.log(fail === 0 ? `\n全部通过：${pass}/${pass}` : `\n失败 ${fail} 条（通过 ${pass} 条）`)
process.exit(fail === 0 ? 0 : 1)
