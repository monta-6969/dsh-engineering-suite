// 「按短设备标识改名改错元件」的回归测试：把 SelectMatch.cs 单独编出来跑。
//
// 报告的原样复现（2026-12-01）：同一页的两个不同结构位置上各有一台 `-K1`。
// `placement_relabel` 走 `ResolveFunction`，那个循环一命中就 `break`，
// 于是「改哪一台」取决于 `page.Functions` 的枚举顺序 —— 同一个请求，
// 顺序一反过来就从设备 A 变成设备 B。`delete`/`move` 走的 `Resolve` 有
// 「多命中报 OBJECT_AMBIGUOUS」这道检查，改名分支漏了。
//
// 修法是把判定抽成不依赖顺序的 SelectMatch：只数命中个数，不接受
// 「取哪一个」这类信息（那等于把枚举顺序偷偷变成决策依据）。
// 这个测试就盯着这一点。
//
//   node test/select-match.mjs
//
// 没有 EPLAN 也能跑；找不到 csc.exe 时按「跳过」处理，不算失败。
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const source = join(repo, 'native', 'host', 'src', 'SelectMatch.cs')
const toolSource = join(repo, 'native', 'host', 'src', 'PlacementEditTool.cs')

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

// 先做两条静态断言：真正的调用点必须用上了这道判定。
const tool = readFileSync(toolSource, 'utf8')
const resolveStart = tool.indexOf('private static void ResolveFunction(')
const resolveEnd = tool.indexOf('先 page_inspect view=\\"list\\" 看 rows[].tag', resolveStart)
const resolveBody = resolveStart >= 0 ? tool.slice(resolveStart, resolveEnd) : ''
check(
  'ResolveFunction 里已经没有「一命中就 break」',
  !/foreach \(Function candidate[\s\S]*?break;/.test(resolveBody),
  '枚举还在第一个命中处 break —— 改哪一台就还是取决于页面顺序',
)
check(
  'ResolveFunction 用了 SelectMatch 的判定，而不是自己比 count > 1',
  /SelectMatch\.Of\(/.test(tool) && /SelectMatch\.Single\(/.test(tool),
  '判定没有走共用的那个文件，回归测试就守不住它',
)

// 把 SelectMatch 和一个极小的探针编成 exe。
const dir = mkdtempSync(join(tmpdir(), 'selectmatch-'))
const probe = join(dir, 'Probe.cs')
writeFileSync(
  probe,
  [
    'using System;',
    'using System.Collections.Generic;',
    'using EplanMcpHost;',
    'internal static class Probe {',
    '  private static int Main(string[] args) {',
    '    Console.OutputEncoding = System.Text.Encoding.UTF8;',
    '    if (args.Length == 0) return 2;',
    '    if (args[0] == "of") {',
    '      Console.WriteLine(SelectMatch.Of(int.Parse(args[1])).ToString());',
    '      return 0;',
    '    }',
    '    if (args[0] == "single") {',
    '      List<string> items = new List<string>();',
    '      for (int i = 1; i < args.Length; i++) items.Add(args[i]);',
    '      string only = SelectMatch.Single(items);',
    '      Console.WriteLine(only == null ? "<null>" : only);',
    '      return 0;',
    '    }',
    '    if (args[0] == "explain") {',
    '      List<string> items = new List<string>();',
    '      for (int i = 2; i < args.Length; i++) items.Add(args[i]);',
    '      Console.WriteLine(SelectMatch.Explain(items, int.Parse(args[1])));',
    '      return 0;',
    '    }',
    '    return 3;',
    '  }',
    '}',
  ].join('\n'),
  'utf8',
)
const exe = join(dir, 'Probe.exe')
try {
  execFileSync(csc, ['/nologo', '/target:exe', `/out:${exe}`, source, probe], { stdio: 'pipe' })
} catch (error) {
  fail += 1
  console.log(`  ✗ 编译失败：${String(error.stdout ?? error.message).slice(0, 200)}`)
  console.log(`\n有失败：${pass}/${pass + fail}`)
  process.exit(1)
}

const run = (...args) => execFileSync(exe, args, { encoding: 'utf8' }).trim()

// ---- 个数 → 判定 ------------------------------------------------------------
check('零命中 = None', run('of', '0') === 'None')
check('一命中 = Unique', run('of', '1') === 'Unique')
// 报告里那一条：同一页两台 -K1，必须报歧义，不许自己挑。
check('两命中 = Ambiguous（报告里的原始缺陷）', run('of', '2') === 'Ambiguous')
check('三命中也是 Ambiguous', run('of', '3') === 'Ambiguous')
// 负数只是病态输入，不能让它变成「可以动手」。
check('负数命中不当作 Unique', run('of', '-1') !== 'Unique')

// ---- 取唯一那一个 ------------------------------------------------------------
check('只有一台时能取到它', run('single', 'id-A') === 'id-A')
// 这一条是真正的判据：多命中时**不许**返回第一个，哪怕它排在最前面。
check('多命中时不许「顺手拿第一个」', run('single', 'id-A', 'id-B') === '<null>')
check('多命中反序也不许拿第一个', run('single', 'id-B', 'id-A') === '<null>')
check('没有候选时返回 null', run('single') === '<null>')

// ---- 报错里的候选列表 --------------------------------------------------------
const explained = run('explain', '8', '=MI+ET1-K1', '=MI+ET2-K1')
check('候选列出完整标识', explained.includes('=MI+ET1-K1') && explained.includes('=MI+ET2-K1'), explained)
check('候选之间用 ; 分隔', explained.includes('; '), explained)
const truncated = run('explain', '2', 'a', 'b', 'c', 'd')
check('超过上限时截断并说明还有几个', truncated.includes('…还有 2 个'), truncated)
check('空候选不产生一段噪声', run('explain', '8') === '')

rmSync(dir, { recursive: true, force: true })
console.log(fail === 0 ? `\n全部通过：${pass}/${pass}` : `\n失败 ${fail} 条（通过 ${pass} 条）`)
process.exit(fail === 0 ? 0 : 1)
