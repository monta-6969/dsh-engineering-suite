// symbol_catalog 的参数归一：symbols 收 ["A","B"] 也收 [{symbol,library},…]。
//
// 2026-11-30 session-47fbd5bc：模型写了对象数组，被 zod 挡成
// "symbols.0: Invalid input: expected string, received object"，整条调用白丢。
//   node test/symbol-args.mjs
import { normalizeSymbolList } from '../server/symbol-args.mjs'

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

// 纯名字：原样、保持顺序、不产生库名
const plain = normalizeSymbolList(['FA3', 'TLRU'], null)
check('纯名字原样保留', JSON.stringify(plain.list) === '["FA3","TLRU"]')
check('纯名字不猜库名', plain.library === null && plain.libraries.length === 0)

// 对象数组：取 symbol 字段
const objects = normalizeSymbolList(
  [
    { symbol: 'BP', library: 'SPECIAL' },
    { symbol: 'DCP', library: 'SPECIAL' },
  ],
  null,
)
check('对象数组取出符号名', JSON.stringify(objects.list) === '["BP","DCP"]')
check('整批同一个库时带回库名', objects.library === 'SPECIAL')

// 混杂写法：字符串和对象混在一批里也收
const mixed = normalizeSymbolList(['FA3', { symbol: 'KM2' }], null)
check('字符串与对象混批', JSON.stringify(mixed.list) === '["FA3","KM2"]')

// name / id 也能当符号名（模型偶尔换个键）
const aliases = normalizeSymbolList([{ name: 'SON' }, { id: 'SSA' }], null)
check('name / id 当符号名收', JSON.stringify(aliases.list) === '["SON","SSA"]')

// 单个 symbol 参数
const single = normalizeSymbolList(null, 'KM2')
check('单个 symbol 也收', JSON.stringify(single.list) === '["KM2"]')

// 去重（大小写不敏感），保留第一次出现的位置
const dup = normalizeSymbolList(['fa3', 'FA3', 'TLRU'], null)
check('去重且保留首次出现', JSON.stringify(dup.list) === '["fa3","TLRU"]')

// 多库时报出来，让调用方分批（不猜）
const multi = normalizeSymbolList([{ symbol: 'BP', library: 'SPECIAL' }, { symbol: 'KM2', library: 'GB_symbol' }], null)
check('多库时不带回单一库名', multi.library === null)
check('多库时库名都列出来', multi.libraries.length === 2 && multi.libraries.includes('SPECIAL') && multi.libraries.includes('GB_symbol'))

// 垃圾条目：丢掉但计数，不整条报错
const junk = normalizeSymbolList(['FA3', null, 42, { library: 'X' }], null)
check('垃圾条目被丢掉并计数', JSON.stringify(junk.list) === '["FA3"]' && junk.dropped === 3)

// 空输入
const empty = normalizeSymbolList([], null)
check('空输入得到空列表', empty.list.length === 0)

// 反例：纯名字批次不会凭空产生库名（真收下对象写法才行）
const noInvent = normalizeSymbolList(['BP'], null)
check('反例：纯名字不产生库名', noInvent.library === null)

console.log(fail === 0 ? `全部通过：${pass}/${pass}` : `失败 ${fail} 条（通过 ${pass} 条）`)
process.exit(fail === 0 ? 0 : 1)
