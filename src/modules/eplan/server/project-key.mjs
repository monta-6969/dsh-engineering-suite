/**
 * 项目台账（plan.jsonl / lock.json）的目录键 —— 纯函数，单独成文件便于离线单测。
 *
 * 2026 审计 C-11：以前 `projectDir` 只把 `[\\/:*?"<>|]` 换成 `_`，于是
 *   - `project:".."` 会拼出 `projects/..`，把 plan.jsonl / lock.json 写进 `eplan-mcp` 根；
 *   - `project:"..."`、`"CON"`、`"NUL"`、`"COM1"` 等 Windows 保留名/结尾点空格也能落盘；
 *   - 同一项目传项目名（test）和传 .elk 完整路径（D:\proj\test.elk）会落到两个不同台账，
 *     两个会话的占位对不上号。
 *
 * 现在的规则：
 *   1) 路径形态（含斜杠或 .elk 后缀）→ 取 EPLAN 项目名（basename 去 .elk）；
 *   2) 替换非法字符、去掉结尾点/空格；
 *   3) 拒绝空、`.`、`..`、Windows 保留设备名；
 *   4) 其余原样返回（保持与旧台账目录名的兼容）。
 *
 * 抛出的 Error 带 `code='BAD_ARGUMENT'` 与 `detail`，server.mjs 会转成工具错误。
 */

const INVALID_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g
/** CON / PRN / AUX / NUL / COM1-9 / LPT1-9（后面跟扩展名也算保留名，例如 con.txt）。 */
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

function bad(message, detail) {
  const error = new Error(message)
  error.code = 'BAD_ARGUMENT'
  error.detail = detail
  return error
}

export function ledgerProjectKey(project) {
  const raw = String(project ?? '').trim()
  if (raw.length === 0) {
    throw bad('台账动作需要 project。', '传项目名，例如 "test"。')
  }
  let name = raw
  // 路径形态统一成 EPLAN 项目名：D:\proj\test.elk / proj/test / test.elk → test
  if (/[\\/]/.test(name) || /\.elk$/i.test(name)) {
    name = name.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
    name = name.replace(/\.elk$/i, '')
  }
  name = name.replace(INVALID_CHARS, '_').replace(/[. ]+$/g, '').trim()
  if (name.length === 0 || name === '.' || name === '..') {
    throw bad(
      `project 不能用作台账目录名：${JSON.stringify(raw)}。`,
      '传 EPLAN 的项目名（例如 "test"）或 .elk 完整路径；不要传 "." / ".." / 只有点或空格的字符串。',
    )
  }
  // "NUL .txt" / "CON .x" 这类点前带空格的写法在 Windows 上也按设备名解析，先去掉点前空格再判。
  if (RESERVED_NAME.test(name.replace(/ +(?=\.)/g, ''))) {
    throw bad(
      `project「${raw}」是 Windows 保留设备名（${name}），不能用作台账目录。`,
      '换一个真正的 EPLAN 项目名；保留名（CON/NUL/PRN/AUX/COM1…/LPT1…）在 Windows 上不能当目录名。',
    )
  }
  return name
}
