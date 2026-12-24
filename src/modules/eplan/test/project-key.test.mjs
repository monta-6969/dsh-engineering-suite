// 项目台账目录键（2026 审计 C-11）：纯函数，不起 server、不碰 EPLAN。
//
//   node test/project-key.test.mjs
import { ledgerProjectKey } from '../server/project-key.mjs'

let pass = 0
let fail = 0
function check(label, ok, detail = '') {
  if (ok) { pass += 1; console.log(`  ✓ ${label}`) } else { fail += 1; console.log(`  ✗ ${label}  ${detail}`) }
}
function keyOf(value) {
  try { return ledgerProjectKey(value) } catch { return null }
}
function throwsBad(value) {
  try { ledgerProjectKey(value); return false } catch (error) { return error?.code === 'BAD_ARGUMENT' }
}

console.log('归一：项目名 / .elk 路径 → 同一个 EPLAN 项目名')
check('项目名原样', keyOf('test') === 'test', String(keyOf('test')))
check('两边空白裁掉', keyOf('  test  ') === 'test')
check('Windows .elk 完整路径 → test', keyOf('D:\\projects\\demo.elk') === 'demo', String(keyOf('D:\\projects\\demo.elk')))
check('正斜杠路径 → test', keyOf('D:/projects/test.elk') === 'test')
check('相对 .elk 文件名 → test', keyOf('test.elk') === 'test')
check('无扩展名路径 → 末段', keyOf('D:\\projects\\test') === 'test')
check('路径末尾的反斜杠不产生空段', keyOf('D:\\projects\\test\\') === 'test', String(keyOf('D:\\projects\\test\\')))
check('项目名与 .elk 路径归一后一致', keyOf('test') === keyOf('D:\\other\\dir\\test.elk'))

console.log('\n围栏：.. / . / 空 / 保留设备名一律 BAD_ARGUMENT')
for (const bad of ['', '   ', '.', '..', '...', '..\\..', 'CON', 'con', 'CON.txt', 'PRN', 'AUX', 'NUL', 'COM1', 'com9', 'LPT1', 'lpt9', 'NUL .txt', 'com1.elk']) {
  check(`拒绝 ${JSON.stringify(bad)}`, throwsBad(bad), `key=${JSON.stringify(keyOf(bad))}`)
}
// 路径里的 .. 段不会穿越：整条路径只取最后的 .elk 文件名当项目名。
check('带 .. 的 .elk 路径只取安全文件名的末段', keyOf('C:\\proj\\..\\..\\evil.elk') === 'evil', String(keyOf('C:\\proj\\..\\..\\evil.elk')))

console.log('\n清洗：非法字符/结尾点空格')
check('非法字符换成下划线', keyOf('a<b>c:d"e|f?g*h*i') === 'a_b_c_d_e_f_g_h_i', String(keyOf('a<b>c:d"e|f?g*h*i')))
check('含斜杠时先按路径取末段再清洗', keyOf('a<b>c/f|g?h*i') === 'f_g_h_i', String(keyOf('a<b>c/f|g?h*i')))
check('结尾点/空格去掉', keyOf('test. .') === 'test', String(keyOf('test. .')))
check('中间的点保留（a..b 不是 ..）', keyOf('a..b') === 'a..b', String(keyOf('a..b')))
check('合法名字里的 + / = 保留', keyOf('=EB3+ET1') === '=EB3+ET1', String(keyOf('=EB3+ET1')))
check('结果里绝不含路径分隔符', ['test', 'D:\\a\\b.elk', 'a/b', 'x<y'].every((raw) => {
  const key = keyOf(raw)
  return key !== null && !/[\\/]/.test(key) && key !== '..' && key !== '.'
}))
check('COM0 不是 Windows 保留名', keyOf('COM0') === 'COM0', String(keyOf('COM0')))
check('_CON 带前缀不是保留名', keyOf('_CON') === '_CON')

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass}/${pass + fail}`)
process.exitCode = fail === 0 ? 0 : 1
