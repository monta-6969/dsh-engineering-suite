/**
 * symbol_catalog 的参数归一化 —— 只做「符号名列表」这一件事。
 *
 * 为什么单独成文件：和 edit-args.mjs 一样，纯函数、值得单独测，不想为了测一个数组
 * 归一就把整个 MCP 服务加载起来（server.mjs 一 import 就连 bridge、注册工具）。
 *
 * 为什么需要它：2026-11-30 session-47fbd5bc，模型写了
 *   symbols:[{symbol:"BP",library:"SPECIAL"},{symbol:"KM2",library:"GB_symbol"},…]
 * 看着比 ["BP","KM2"] 更自然（每个符号自带库），但符号库是真按库查的，
 * schema 只收字符串，于是整条调用被 zod 挡成
 *   "symbols.0: Invalid input: expected string, received object"
 * —— 一条 INPUT_VALIDATION，白丢一个回合。
 *
 * 这里把两种写法都收下来：
 *   * 纯名字 → 直接用外层 library；
 *   * 对象   → 取里面的符号名，库名从对象里带出来（整批只一个库时用它）。
 * 牵涉多个库时不猜，回一个说得清的错误让调用方分批。
 */

/** 从一条可能是字符串、也可能是 {symbol,library} 的条目里取符号名。 */
function nameOf(item) {
  if (typeof item === 'string') return item.trim()
  if (item && typeof item === 'object') {
    for (const key of ['symbol', 'name', 'id']) {
      const value = item[key]
      if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    }
  }
  return ''
}

/** 从一条对象条目里取库名（没有就返回空串）。 */
function libraryOf(item) {
  if (item && typeof item === 'object' && typeof item.library === 'string') return item.library.trim()
  return ''
}

/**
 * 归一化 symbols。
 *
 * @param {unknown} raw      调用方给的 symbols（数组），或 undefined
 * @param {unknown} single   调用方给的 symbol（单个名字），或 undefined
 * @returns {{list: string[], library: string|null, libraries: string[], dropped: number}}
 *   list      去重后的符号名（保持原顺序）
 *   library   从对象里带出来的库名（恰好一个时非空，否则 null）
 *   libraries 出现过的全部库名
 *   dropped   丢掉的不合格条目数
 */
export function normalizeSymbolList(raw, single) {
  const source = Array.isArray(raw) && raw.length > 0 ? raw : single ? [single] : []
  const list = []
  const seen = new Set()
  const libraries = new Set()
  let dropped = 0

  for (const item of source) {
    const name = nameOf(item)
    if (!name) {
      dropped += 1
      continue
    }
    const library = libraryOf(item)
    if (library) libraries.add(library)
    const key = name.toUpperCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(name)
  }

  const names = [...libraries]
  return {
    list,
    library: names.length === 1 ? names[0] : null,
    libraries: names,
    dropped,
  }
}
