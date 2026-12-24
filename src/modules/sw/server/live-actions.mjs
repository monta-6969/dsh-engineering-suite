/**
 * 「这次工具调用会不会改几何 / 这次是不是 verify / 这张图该怎么归源」—— 纯函数。
 *
 * 为什么单独一个文件：2.0.0 把 `model` / `inspect` 的 action 拆成了
 * constraints / assembly / drawing / advanced_api / qa 等多个工具，server.mjs
 * 与宿主 preset/review-gate.js 都必须按**真实分组**判断，不能再各自硬编码
 * `name === 'model'` 或 `mcp__sw__inspect`（拆组后这些名字对不上，几何版本号
 * 和 verify 记录就不落账，旧证据会继续被当成「当前」）。
 *
 * 工具名 → 分组 → 原工具 的映射直接读 TOOL_SPLITS：以后再加/改分组，
 * 这里自动跟上，不需要在门禁里再维护第二份名单。
 */

import { TOOL_SPLITS } from './tool-face.mjs'

/** 会改几何（或新建/改建文档）的 model 动作。pattern/helix/sweep/loft 也建特征。 */
export const MODEL_MUTATING_ACTIONS = new Set([
  'build', 'edit', 'create', 'rebuild', 'undo', 'pattern', 'helix', 'sweep', 'loft',
])

/** 装配体里真正写文档的动作；components 只读。 */
export const ASSEMBLY_MUTATING_ACTIONS = new Set([
  'assemble', 'mate', 'mateDelete', 'mateLock', 'componentLock',
  'componentRotate', 'componentTranslate', 'drive',
])

/** advanced_api 里可能落到 COM 的写路径；kinds 只读。 */
export const ADVANCED_MUTATING_ACTIONS = new Set(['invoke', 'object', 'batch'])

/** constraints 的写子动作（与 tools-observe.mjs 的取值规则一致）。 */
export const RELATION_WRITE_ACTIONS = new Set(['add', 'remove', 'edit', 'clear', 'apply'])
export const DIMENSION_WRITE_ACTIONS = new Set(['add', 'edit', 'remove'])

/** DSH 的 MCP 工具名是 mcp__<server>__<tool>；只取最后一段，不写死 server 名。 */
export function toolBaseName(toolName) {
  const text = String(toolName ?? '')
  const cut = text.lastIndexOf('__')
  return cut >= 0 ? text.slice(cut + 2) : text
}

/** 某个分组工具名（不含 mcp__ 前缀）对应的原工具名。 */
export function sourceToolOf(toolName) {
  const base = toolBaseName(toolName)
  if (Object.hasOwn(TOOL_SPLITS, base)) return base
  for (const [sourceName, groups] of Object.entries(TOOL_SPLITS)) {
    for (const group of groups) {
      if (group.name === base) return sourceName
    }
  }
  // 整工具按需（job/task/select/...）与未拆分的工具：原样返回。
  return base
}

/** 工具名是不是 TOOL_SPLITS 里真实登记过的一个分组。 */
export function knownToolName(toolName) {
  const base = toolBaseName(toolName)
  if (Object.hasOwn(TOOL_SPLITS, base)) return true
  for (const groups of Object.values(TOOL_SPLITS)) {
    for (const group of groups) {
      if (group.name === base) return true
    }
  }
  return false
}

/** 这个工具调用会不会改几何（成功时用于 bump revision / 刷新 lastMutationAt）。 */
export function isMutatingCall(toolName, args) {
  if (args === null || typeof args !== 'object') return false
  const base = toolBaseName(toolName)
  const action = typeof args.action === 'string' ? args.action : undefined

  if (base === 'model') return MODEL_MUTATING_ACTIONS.has(action)
  if (base === 'assembly') return ASSEMBLY_MUTATING_ACTIONS.has(action)
  if (base === 'drawing') return action === 'drawing'
  if (base === 'advanced_api') return ADVANCED_MUTATING_ACTIONS.has(action)

  const inspectsAction = base === 'constraints' || base === 'inspect'
  if (inspectsAction && action === 'relations') {
    // 2.0.0 里 relations/dimensions 已从 inspect 迁到 constraints；旧名仍按同一
    // 取值规则判断（reviewInspectSchema 还会展示这两个 action）。
    const effective = args.relationAction ?? (args.apply === true ? 'apply' : 'list')
    return RELATION_WRITE_ACTIONS.has(effective)
  }
  if (inspectsAction && action === 'dimensions') {
    return DIMENSION_WRITE_ACTIONS.has(args.dimensionAction ?? 'list')
  }
  // inspect / qa / assembly_inspect / workspace / workspace_ops / job / task / …：
  // 读、出图、验收、交付审批都不改几何版本（文件写入走 deliver 与 F4 守卫）。
  return false
}

/** 这个调用会不会写 verify 结论（qa action=verify；旧名 inspect action=verify 同义）。 */
export function isVerifyCall(toolName, args) {
  const base = toolBaseName(toolName)
  // 只认真实拥有 verify action 的两个工具：qa（2.0.0）与 inspect（legacy/只读旧名）。
  // 不能按「原工具 == inspect」判：constraints 也归属 inspect 原工具，但它没有 verify。
  return (base === 'qa' || base === 'inspect') && args?.action === 'verify'
}

/** 这个工具可能带出图片（capture 工具，或 inspect 原工具拆出来的任一分组）。 */
export function takesPictureCall(toolName) {
  return toolBaseName(toolName) === 'capture' || sourceToolOf(toolName) === 'inspect'
}

/** 回包里的图该按哪种来源记进 live（figure/compare/capture 决定交付门是否采信它）。 */
export function imageOriginFor(toolName, args) {
  const base = toolBaseName(toolName)
  const action = args?.action
  if (base === 'capture') return 'capture'
  if (action === 'compare') return 'compare'
  if (action === 'figure') return 'figure'
  if (action === 'snapshot') return 'capture'
  return undefined
}

/** 供测试核对：TOOL_SPLITS 里真实登记的工具名全集（不含按需整工具）。 */
export function splitToolNames() {
  return Object.values(TOOL_SPLITS).flatMap((groups) => groups.map((group) => group.name))
}
