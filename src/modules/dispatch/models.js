/**
 * 每单路由（provider/model/effort）解析与校验。
 *
 * 三类来源严格区分：
 *   explicit     —— 本单明确给了 provider+model（或只给了 effort：沿用省略时实际生效的路由）
 *   user-default —— 用户配置的 subagentModelSelection.defaultModel（没写路由时）
 *   host-inherit —— 宿主继承：省略时由 DSH 的 resolveChildAgentOptions 用父 agent 当前路由
 *
 * 模型与档位分开校验：provider/model 必须成对；effort 可单独给（针对当前生效路由）。
 * 省略 effort 时由适配器默认档位物化（resolveCallConfig）。
 * 所有错误都带可用选项，最终回执记录真实使用的路由与来源。
 */

const EFFORT_KEYS = ['effort', 'reasoning_effort', 'reasoningEffort']

export function readEffort(job) {
  for (const key of EFFORT_KEYS) {
    const value = job?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function parentCurrent(agent) {
  try {
    const current = agent?.model?.current?.()
    if (current && typeof current === 'object') return current
  } catch { /* ignore */ }
  return {}
}

function routeText(route) {
  return `${route.provider}/${route.model}${route.reasoningEffort ? ` (effort=${route.reasoningEffort})` : ''}`
}

async function listAvailableRoutes(ctx, llm) {
  const out = []
  try {
    for (const p of llm.listProviders()) {
      let models = []
      try { models = await llm.listModels(p.id) } catch { models = [] }
      for (const m of models) out.push({ provider: p.id, model: m.id })
    }
  } catch { /* ignore */ }
  // 已配置的 allowedModels 即使目录暂未列出也提示出来（可能是动态路由）。
  try {
    const allowed = ctx.get('subagentModelSelection')?.allowedRoutes?.()
    for (const r of allowed ?? []) {
      if (!out.some(x => x.provider === r.provider && x.model === r.model)) out.push(r)
    }
  } catch { /* ignore */ }
  return out
}

function optionsHint(routes) {
  if (!routes.length) return '（当前没有可用的 provider/model）'
  return routes.map(r => `${r.provider}/${r.model}`).join('、')
}

/**
 * 解析并校验一单的路由。
 * @returns {Promise<{ok:true, agentOptions: object|undefined, effective:{provider,model,reasoningEffort?,maxTokens?}, source:object}
 *   | {ok:false, error:string, kind:string}>}
 */
export async function resolveJobRoute({ ctx, parentAgent, job, id }) {
  const llm = ctx.get('llm')
  if (!llm) return { ok: false, kind: 'LLM_UNAVAILABLE', error: '宿主 llm 服务不可用，无法校验模型路由' }

  const parent = parentCurrent(parentAgent)
  const explicitProvider = typeof job?.provider === 'string' && job.provider.trim() ? job.provider.trim() : undefined
  const explicitModel = typeof job?.model === 'string' && job.model.trim() ? job.model.trim() : undefined
  const explicitEffort = readEffort(job)

  if ((explicitProvider === undefined) !== (explicitModel === undefined)) {
    const routes = await listAvailableRoutes(ctx, llm)
    return {
      ok: false, kind: 'ROUTE_PAIR_REQUIRED',
      error: `provider 与 model 必须同时给出（或都省略）。可用路由：${optionsHint(routes)}`,
    }
  }

  const policyService = ctx.get('subagentModelSelection')
  let allowedRoutes
  try { allowedRoutes = policyService?.allowedRoutes?.() } catch (error) {
    return { ok: false, kind: 'MODEL_POLICY_INVALID', error: `模型选择设置无效：${error instanceof Error ? error.message : String(error)}` }
  }

  let provider
  let model
  let source
  if (explicitProvider !== undefined) {
    provider = explicitProvider
    model = explicitModel
    source = { route: 'explicit', effort: explicitEffort ? 'explicit' : 'model-default' }
    let permitted
    if (allowedRoutes !== undefined) {
      permitted = allowedRoutes.some(r => r.provider === provider && r.model === model)
    } else {
      permitted = parent.provider === provider && parent.model === model
    }
    if (!permitted) {
      const routes = await listAvailableRoutes(ctx, llm)
      const allowedText = allowedRoutes === undefined
        ? `模型选择设置未启用；显式路由只允许父级当前路由 ${parent.provider ?? '?'}/${parent.model ?? '?'}`
        : `allowedModels 允许：${allowedRoutes.map(r => `${r.provider}/${r.model}`).join('、') || '（空）'}`
      return {
        ok: false, kind: 'MODEL_ROUTE_NOT_ALLOWED',
        error: `子代理模型路由 "${provider}/${model}" 未被允许。${allowedText}。运行时可列出的路由：${optionsHint(routes)}`,
      }
    }
  } else {
    // 省略路由：用户默认（settings.defaultModel）优先，否则宿主继承父级当前路由。
    let defaultRoute
    try { defaultRoute = policyService?.defaultRoute?.() } catch { defaultRoute = undefined }
    if (defaultRoute) {
      provider = defaultRoute.provider
      model = defaultRoute.model
      source = { route: 'user-default', effort: explicitEffort ? 'explicit' : 'model-default' }
    } else {
      provider = parent.provider
      model = parent.model
      source = { route: 'host-inherit', effort: explicitEffort ? 'explicit' : (parent.reasoningEffort ? 'host-inherit' : 'model-default') }
    }
  }

  if (provider === undefined || model === undefined) {
    const routes = await listAvailableRoutes(ctx, llm)
    return { ok: false, kind: 'NO_ROUTE', error: `无法确定本单模型路由：父级当前没有 provider/model，且未配置用户默认路由或显式路由。可用路由：${optionsHint(routes)}` }
  }

  // 档位：explicit > 用户默认/宿主继承（仅当沿用父级路由时）> 适配器默认。
  const routeChanged = provider !== parent.provider || model !== parent.model
  let requestedEffort = explicitEffort
  if (requestedEffort === undefined) {
    if (source.route === 'host-inherit' && !routeChanged && parent.reasoningEffort) requestedEffort = parent.reasoningEffort
    // user-default 路由省略 effort → 模型默认档位（与宿主 tool-subagent 行为一致）
  }

  let callConfig
  try {
    callConfig = await llm.resolveCallConfig({
      provider, model,
      ...(requestedEffort === undefined ? {} : { reasoningEffort: requestedEffort }),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    let details = ''
    try {
      const info = await llm.resolveModelInfo(provider, model)
      const efforts = info?.reasoning?.efforts?.map(e => e.id) ?? []
      details = ` 可用档位：${efforts.length ? efforts.join('、') : '（该模型未声明思考档位）'}`
    } catch { /* ignore */ }
    const routes = await listAvailableRoutes(ctx, llm)
    const kind = /reasoning effort|REASONING/i.test(message) ? 'EFFORT_NOT_SUPPORTED' : 'MODEL_ROUTE_UNAVAILABLE'
    return {
      ok: false, kind,
      error: `模型路由 ${provider}/${model}${requestedEffort ? ` effort=${requestedEffort}` : ''} 不可用：${message}${details}。已注册路由：${optionsHint(routes)}`,
    }
  }

  const effective = {
    provider: callConfig.provider ?? provider,
    model: callConfig.model ?? model,
    ...(callConfig.reasoningEffort === undefined ? {} : { reasoningEffort: callConfig.reasoningEffort }),
    ...(callConfig.maxTokens === undefined ? {} : { maxTokens: callConfig.maxTokens }),
  }
  if (source.effort === 'model-default' && effective.reasoningEffort !== undefined) source.effortResolved = 'model-default'
  if (effective.provider !== provider || effective.model !== model) {
    return { ok: false, kind: 'MODEL_ROUTE_MISMATCH', error: '请求 ' + routeText({ provider, model }) + '，实际解析为 ' + routeText(effective) + '，本单未启动。' }
  }
  if (requestedEffort && effective.reasoningEffort !== requestedEffort) {
    return { ok: false, kind: 'EFFORT_MISMATCH', error: '请求档位 ' + requestedEffort + '，实际解析为 ' + (effective.reasoningEffort ?? '未指定') + '，本单未启动。' }
  }
  return {
    ok: true,
    // 只把明确的选择交给宿主；宿主会按 resolveChildAgentOptions 语义合并父级选项。
    // 省略 effort 时不再传 undefined（避免覆盖源码路径），让宿主/适配器默认生效。
    agentOptions: {
      provider,
      model,
      ...(requestedEffort === undefined ? {} : { reasoningEffort: requestedEffort }),
    },
    effective,
    source,
  }
}

/** 观察父级当前路由（回执/证据用）。 */
export function parentRouteOf(parentAgent) {
  const cur = parentCurrent(parentAgent)
  return {
    provider: cur.provider ?? null,
    model: cur.model ?? null,
    reasoningEffort: cur.reasoningEffort ?? null,
  }
}

/** 可用路由摘要文本（给 dispatch 工具描述/目录）。 */
export async function describeModelOptions(ctx) {
  const llm = ctx.get('llm')
  if (!llm) return 'llm 服务不可用'
  const routes = await listAvailableRoutes(ctx, llm)
  const lines = []
  for (const r of routes) {
    let efforts = ''
    try {
      const info = await llm.resolveModelInfo(r.provider, r.model)
      const ids = info?.reasoning?.efforts?.map(e => e.id) ?? []
      const def = info?.reasoning?.defaultEffort
      if (ids.length) efforts = ` [efforts: ${ids.join(', ')}${def ? `; default=${def}` : ''}]`
      const mods = info?.inputModalities
      if (mods) efforts += ` [input: ${mods.join(',')}]`
    } catch { /* ignore */ }
    lines.push(`  ${r.provider}/${r.model}${efforts}`)
  }
  const policy = ctx.get('subagentModelSelection')
  let allowed
  try { allowed = policy?.allowedRoutes?.() } catch (error) { allowed = undefined; lines.push(`  (模型选择设置无效：${error instanceof Error ? error.message : String(error)})`) }
  return [
    '可用模型路由（逐单可选；省略则走用户默认/宿主继承）：',
    ...lines,
    ...(allowed === undefined ? ['  allowedModels 未启用：显式路由仅允许父级当前路由。'] : []),
  ].join('\n')
}
