/**
 * 统一预设作用域裁剪库：系统提示词段落遮蔽 + 弹性 tools.restrict 工具面收敛。
 *
 * 消除 composite / sw / eplan 三个预设模块里重复维护的 unknownNames 解析、
 * 异步工具（如 bili/acp_*）重扫与 section 遮蔽逻辑。
 */

/**
 * 从 `tools.restrict()` 的错误消息里提取未知全局工具名。
 * @param {unknown} error
 * @returns {string[]}
 */
export function unknownGlobalTools(error) {
  const message = error instanceof Error ? error.message : String(error)
  // DSH 0.3.0-rc.4 的文案是 `names unknown inherited tool(s) ...`；更早的宿主/
  // 兼容实现用 `names unknown global tool ...`。两种都要认，否则新宿主上一旦
  // 有未知名字就永远收窄不了工具面。
  if (!/names unknown (?:global|inherited) tools?\b/.test(message)) return []
  return [...message.split(';')[0].matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/**
 * 按 `[sectionName, orderKey, replacementText?]` 清单批量遮蔽宿主提示段。
 * 某条 orderKey 在当前宿主版本不存在时只告警跳过，绝不阻断预设装配。
 *
 * @param {any} ctx
 * @param {Array<[string, string, string?]>} entries
 * @param {{ tag?: string }} [options]
 */
export function shadowPromptSections(ctx, entries, options = {}) {
  const sp = ctx?.systemPrompt
  if (!sp || typeof sp.section !== 'function') return
  const tag = options.tag || 'engineering-suite'

  for (const entry of entries) {
    const [section, key, text = ''] = entry
    try {
      const order = sp.getSectionOrder(key)
      if (typeof order !== 'number') {
        ctx.logger?.warn?.(`${tag}: 段排序表里没有 ${key}，跳过遮蔽 ${section}`)
        continue
      }
      ctx.effect(
        () => sp.section({ name: section, order, text, interpolate: false }),
        `${tag}: shadow ${section}`,
      )
    } catch (error) {
      ctx.logger?.warn?.(
        `${tag}: 无法遮蔽 ${section}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}

/**
 * 创建弹性工具面收敛器：
 *   - 区分 `requiredDeny`（缺失记 error）与 `optionalDeny`（缺失仅记 info，等待异步插件就位后重扫）；
 *   - 支持 `mounted` 白名单（绝不误遮本预设自己注册的工具）；
 *   - 支持 `replacePrevious: true`（SW 模式：每次重扫拿完整 deny 列表替换旧 disposer，避免重复堆积）
 *     与增量累积模式（composite/eplan：只对尚未应用的名字补加 restrict）。
 *
 * @param {any} ctx
 * @param {{
 *   tag?: string,
 *   requiredDeny?: string[],
 *   optionalDeny?: string[],
 *   mounted?: Iterable<string>,
 *   replacePrevious?: boolean,
 *   retryEvery?: number,
 * }} options
 */
export function createToolRestrictor(ctx, options = {}) {
  const tag = options.tag || 'engineering-suite'
  const requiredDeny = Array.isArray(options.requiredDeny) ? [...options.requiredDeny] : []
  const optionalDeny = Array.isArray(options.optionalDeny) ? [...options.optionalDeny] : []
  const mounted = new Set(options.mounted ?? [])
  const replacePrevious = options.replacePrevious === true
  const retryEvery = Number.isInteger(options.retryEvery) && options.retryEvery > 0 ? options.retryEvery : 20

  const applied = new Set()
  const absent = new Set()
  const disposers = []
  let activeDisposer = null
  let covered = []
  let sweeps = 0
  let busy = false
  let reportedRequired = false
  let reportedOptional = false
  let reportedFailure = false

  const fullList = [...new Set([...requiredDeny, ...optionalDeny])].filter((t) => !mounted.has(t))

  const sweep = () => {
    const tools = ctx?.tools
    if (typeof tools?.restrict !== 'function' || busy) return
    busy = true
    try {
      sweeps += 1
      if (replacePrevious) {
        let deny = fullList.slice()
        while (deny.length > 0) {
          try {
            const next = tools.restrict({ deny })
            if (typeof activeDisposer === 'function') {
              try { activeDisposer() } catch { /* ignore stale disposer */ }
            }
            activeDisposer = next
            covered = deny.slice()
            return
          } catch (error) {
            const unknown = unknownGlobalTools(error)
            if (unknown.length === 0) {
              if (!reportedFailure) {
                reportedFailure = true
                ctx.logger?.error?.(`${tag}: tools.restrict 失败: ${error instanceof Error ? error.message : String(error)}`)
              }
              return
            }
            const narrowed = deny.filter((tool) => !unknown.includes(tool))
            // C8：如果这次过滤一个名字都没去掉（错误点名的是不在 deny 里的工具，
            // 或反复点名上一轮已经剔除的名字），再重试只会拿到同一条错误 ——
            // 旧代码在这里无限 while 循环直到 OOM。没有进展就记一次失败并退出，
            // 保留调用方原来的工具面（本函数从不先 dispose 旧的 activeDisposer）。
            if (narrowed.length === deny.length) {
              if (!reportedFailure) {
                reportedFailure = true
                ctx.logger?.error?.(
                  `${tag}: tools.restrict 报的未知工具不在当前 deny 里（${unknown.join(', ')}），重试不会有进展，已放弃本次工具面收敛`,
                )
              }
              return
            }
            deny = narrowed
          }
        }
        return
      }

      const retryAbsent = sweeps === 1 || sweeps % retryEvery === 0
      const wanted = fullList.filter(
        (tool) => !applied.has(tool) && (retryAbsent || !absent.has(tool)),
      )
      if (wanted.length === 0) return

      let deny = wanted
      for (let round = 0; round < 2 && deny.length > 0; round += 1) {
        try {
          const dispose = tools.restrict({ deny })
          if (typeof dispose === 'function') disposers.push(dispose)
          for (const tool of deny) {
            applied.add(tool)
            absent.delete(tool)
          }
          covered = [...applied]
          deny = []
        } catch (error) {
          const unknown = unknownGlobalTools(error)
          if (unknown.length === 0) {
            if (!reportedFailure) {
              reportedFailure = true
              ctx.logger?.error?.(`${tag}: tools.restrict 失败: ${error instanceof Error ? error.message : String(error)}`)
            }
            return
          }
          for (const tool of unknown) if (wanted.includes(tool)) absent.add(tool)
          deny = deny.filter((tool) => !unknown.includes(tool))
        }
      }

      if (!reportedRequired) {
        const missingReq = requiredDeny.filter((tool) => absent.has(tool))
        if (missingReq.length > 0) {
          reportedRequired = true
          ctx.logger?.error?.(`${tag}: 必需的工具不在工具表里，无法收敛工具面: ${missingReq.join(', ')}`)
        }
      }
      if (!reportedOptional) {
        const missingOpt = [...absent].filter((tool) => !requiredDeny.includes(tool) && !mounted.has(tool))
        if (missingOpt.length > 0) {
          reportedOptional = true
          ctx.logger?.info?.(`${tag}: 可选 deny 项不存在（对应插件没装）: ${missingOpt.join(', ')}`)
        }
      }
    } finally {
      busy = false
    }
  }

  const disposeAll = () => {
    if (typeof activeDisposer === 'function') {
      try { activeDisposer() } catch { /* ignore */ }
      activeDisposer = null
    }
    while (disposers.length > 0) {
      const fn = disposers.pop()
      try { fn() } catch { /* ignore */ }
    }
  }

  return {
    sweep,
    dispose: disposeAll,
    covered: () => covered.slice(),
  }
}
