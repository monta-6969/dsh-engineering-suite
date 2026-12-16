/**
 * 统一「按 Agent 动态显隐」的工具注册器（DSH 0.2.x / 0.3.x 双栈）。
 *
 * 背景（0.2.3-alpha.2 `tool-registry-roots` 指南）：
 *   - 0.2.x 的 `ctx.tools.register(definition, { when })` 用第二个参数按 Agent 决定可见性；
 *   - 0.3.x 的 `register(definition)` 只剩一个参数，per-Agent 显隐改由「被
 *     `ctx.tools.include()` 纳入的注册表」在每次 `get/getAll(scope)` 时自己回答。
 *
 * 本模块把两种宿主统一成同一个注册面：调用方仍然写
 * `gate.register(definition, when ? { when } : undefined)`，行为不变：
 *   - 宿主有 `include()`（0.3.x）：工具登记进本模块持有的源注册表，由 `when({ agent })`
 *     在查询时按 Agent 过滤（未命中时模型看不到该工具，调用也解析不到）；
 *   - 宿主只有旧的 `register(def, { when })`（0.2.x 或单测桩）：原样透传，行为与旧版一致。
 *
 * 注意：源注册表必须自包含（不能反过来读 `ctx.tools`），否则会被 DSH 判为
 * INVALID_TOOL_COMPOSITION。
 */

/**
 * @typedef {{ name: string }} ToolDefinitionLike
 * @typedef {(context: { agent?: any }) => boolean} ToolWhen
 */

/**
 * 创建一个工具门。
 *
 * @param {any} ctx 宿主 Context（需要 `tools`；可选 `effect`、`logger`）
 * @param {{ tag?: string }} [options]
 */
export function createToolGate(ctx, options = {}) {
  const tag = options.tag || 'engineering-suite'
  const tools = ctx?.tools
  const logger = ctx?.logger
  const canRegister = typeof tools?.register === 'function'
  const canInclude = typeof tools?.include === 'function'

  /** @type {Map<string, { definition: any, when: ToolWhen | undefined }>} */
  const entries = new Map()
  /** @type {Map<string, () => void>} 旧宿主直接注册的 disposer */
  const direct = new Map()
  let mounted = false
  let reported = false

  /**
   * `when` 只决定某个 Agent 能不能看到/调到；`undefined` 表示对所有 Agent 可见。
   * @param {{ definition: any, when?: ToolWhen }} entry
   * @param {any} scope
   */
  const allows = (entry, scope) => {
    if (entry.when === undefined) return true
    if (scope === undefined || scope === null) return true
    try {
      return entry.when({ agent: scope }) !== false
    } catch {
      return false
    }
  }

  /** 用 `ctx.tools.include()` 纳入的自包含源注册表。 */
  const source = {
    get(name, scope) {
      const entry = entries.get(name)
      if (entry === undefined) return undefined
      return allows(entry, scope) ? entry.definition : undefined
    },
    getAll(scope) {
      const rows = []
      for (const entry of entries.values()) {
        if (allows(entry, scope)) rows.push(entry.definition)
      }
      return rows
    },
  }

  const mount = () => {
    if (mounted || !canInclude) return
    mounted = true
    const attach = () => tools.include(source)
    try {
      if (typeof ctx?.effect === 'function') {
        ctx.effect(attach, `${tag}: include gated tools`)
      } else {
        attach()
      }
    } catch (error) {
      mounted = false
      if (!reported) {
        reported = true
        logger?.error?.(
          `${tag}: tools.include 失败，按 Agent 显隐不可用: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  return {
    /** 该宿主是否可以注册工具（两个时代的宿主都可以）。 */
    get available() {
      return canRegister
    },
    /** 是否走了 0.3.x 的 include 路径。 */
    get gated() {
      return canInclude
    },
    /**
     * 注册一个工具；`options.when` 与 0.2.x 的 `register(def, { when })` 同形。
     * @param {ToolDefinitionLike & Record<string, any>} definition
     * @param {{ when?: ToolWhen } | undefined} [registrationOptions]
     * @returns {() => void} 精确移除本次注册的 disposer
     */
    register(definition, registrationOptions) {
      if (!definition || typeof definition.name !== 'string') return () => {}
      const when = typeof registrationOptions?.when === 'function' ? registrationOptions.when : undefined
      if (!canRegister) {
        logger?.error?.(`${tag}: 宿主没有 ctx.tools，工具 ${definition.name} 未注册`)
        return () => {}
      }
      if (!canInclude) {
        const dispose = tools.register(definition, registrationOptions)
        direct.set(definition.name, dispose)
        return () => {
          direct.delete(definition.name)
          dispose?.()
        }
      }
      entries.set(definition.name, { definition, when })
      mount()
      return () => {
        const current = entries.get(definition.name)
        if (current?.definition === definition) entries.delete(definition.name)
      }
    },
    /** 当前登记的原始条目（调试/测试用）。 */
    source,
    /**
     * 某作用域当前可见的工具名（调试/测试用）。
     * @param {any} [scope]
     */
    visibleNames(scope) {
      return [...entries.values()].filter((entry) => allows(entry, scope)).map((entry) => entry.definition.name)
    },
  }
}

export default { createToolGate }
