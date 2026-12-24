/**
 * 统一本地 stdio MCP 服务端定位与挂载器。
 *
 * 供 modules/sw 与 modules/eplan 共用：
 *   - 按模块自身相对位置定位 server.mjs，杜绝绝对路径写死；
 *   - 自动选择解释器：显式环境变量 → node execPath → PATH 中的 node → Electron + ELECTRON_RUN_AS_NODE=1；
 *   - 动态 import `@deepseek-ai/dsh-mcp-client` 并在失败时优雅降级，确保预设本身永远可见。
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const MCP_CLIENT_PKG = '@deepseek-ai/dsh-mcp-client'
const SCOPE_PKG = '@deepseek-ai/dsh-scope'

/**
 * 为一次 MCP 客户端挂载准备隔离注册上下文。
 *
 * dsh-mcp-client 用 `scopeOf(ctx) ?? ctx[Context.root]` 作为 serverName 预留的 owner，
 * 而 `scopeOf` 读的是**它自己加载到的** `@deepseek-ai/dsh-scope` 的私有 symbol。当套件
 * 自带一份旧 mcp-client（套件 `node_modules` 里的 0.3.x，未走宿主 profile 的 linked
 * peer 重定向时）而宿主又给预设上下文打了自己的 scope tag 时，两者 symbol 不同：
 * `scopeOf` 看不到宿主 scope，owner 退化成全局根上下文，两个 SW 预设（sw-native /
 * sw-assembly）各挂一个 `serverName: "sw"` 的客户端就会撞名
 * （`serverName "sw" is already in use`），第二个预设的 SW 工具整批不可用。
 *
 * 这里用本文件解析到的 `dsh-scope` 在预设上下文下再开一个子 scope：旧客户端看到
 * 的是每次挂载独有的 key（不再撞全局根），宿主 `ctx.tools` 仍沿原型链继承预设的 scope
 * tag（工具照常注册在预设作用域、对 agent 可见），`mcp__sw__*` 名称完全不变。
 *
 * 仅当导入的 `dsh-scope` **看不到**调用方已有的 scope tag 时才隔离。若它能看到
 * （`scopeOf(ctx) !== undefined`，说明宿主的 dsh-tools/mcp-client 使用同一 scope
 * 实现，如 0.4 宿主把 linked 插件的 peer 重定向到宿主副本），再套一层新 scope 会
 * 把子 scope tag 变成最近 tag：dsh-tools 会把工具注册到这个新 key 下，预设作用域的
 * agent（原 key）调用 `tools.getAll(presetKey)` 就看不到任何 `mcp__sw__*`。同源时
 * 直接挂载即可，owner 本来按预设 scope 区分，不会撞 `serverName`。
 * 解析不到 dsh-scope（生产安装只由宿主提供 mcp-client）时退回直接挂载。
 *
 * @param {any} ctx 预设作用域上下文（预设挂载要求宿主 scope tag）
 * @returns {Promise<{ ctx: any, dispose: () => Promise<void> }>}
 */
export async function isolatedMountContext(ctx) {
  const noop = { ctx, dispose: async () => {} }
  if (typeof ctx?.extend !== 'function' || typeof ctx?.plugin !== 'function') return noop
  let dshScope
  try {
    dshScope = await import(SCOPE_PKG)
  } catch {
    return noop
  }
  if (typeof dshScope?.createScope !== 'function') return noop
  // 导入的 dsh-scope 能读到 ctx 的 tag：与宿主使用同一 scope 实现/同一副本。
  // 此时必须直接挂载在 ctx 上，避免新子 scope 抢走工具注册的作用域。
  if (typeof dshScope.scopeOf === 'function') {
    let hostScopeSeen
    try {
      hostScopeSeen = dshScope.scopeOf(ctx)
    } catch {
      hostScopeSeen = undefined
    }
    if (hostScopeSeen !== undefined) return noop
  }
  try {
    const scope = dshScope.createScope(ctx, {})
    if (!scope?.ctx) return noop
    return {
      ctx: scope.ctx,
      dispose: async () => {
        try {
          await scope.dispose?.()
        } catch {
          /* 卸载已发生：忽略重复释放 */
        }
      },
    }
  } catch {
    return noop
  }
}

/**
 * 解析可用的 Node 解释器路径及必要的附加环境变量。
 * @param {{ explicitEnvKey?: string, env?: NodeJS.ProcessEnv, execPath?: string, platform?: string }} [options]
 * @returns {{ command: string, isElectron: boolean, env: Record<string, string> }}
 */
export function resolveNodeExecutable(options = {}) {
  const env = options.env ?? process.env
  const execPath = options.execPath ?? process.execPath
  const platform = options.platform ?? process.platform

  if (options.explicitEnvKey) {
    const explicit = env[options.explicitEnvKey]
    if (typeof explicit === 'string' && explicit.trim() && existsSync(explicit.trim())) {
      const command = explicit.trim()
      const isElectron = !/[\\/]node(\.exe)?$/i.test(command)
      return { command, isElectron, env: isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {} }
    }
  }

  if (execPath && /[\\/]node(\.exe)?$/i.test(execPath)) {
    return { command: execPath, isElectron: false, env: {} }
  }

  const sep = platform === 'win32' ? ';' : ':'
  const paths = String(env.PATH ?? '').split(sep).filter(Boolean)
  const names = platform === 'win32' ? ['node.exe'] : ['node']
  for (const dir of paths) {
    for (const file of names) {
      const candidate = join(dir, file)
      try {
        if (existsSync(candidate)) {
          return { command: candidate, isElectron: false, env: {} }
        }
      } catch {
        /* skip unreadable PATH entries */
      }
    }
  }

  return {
    command: execPath,
    isElectron: true,
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}

/**
 * 组装交给 `@deepseek-ai/dsh-mcp-client` 的纯配置对象（便于离线单测）。
 * @param {{
 *   serverName: string,
 *   serverPath: string,
 *   explicitEnvKey?: string,
 *   extraEnv?: Record<string, string>,
 *   toolCallTimeoutMs?: number,
 *   failOnStartupError?: boolean,
 *   env?: NodeJS.ProcessEnv,
 *   execPath?: string,
 * }} options
 */
export function buildStdioMcpConfig(options) {
  const node = resolveNodeExecutable({
    explicitEnvKey: options.explicitEnvKey,
    env: options.env,
    execPath: options.execPath,
  })
  const mergedEnv = { ...(options.extraEnv ?? {}), ...node.env }
  return {
    server: options.serverPath,
    exists: existsSync(options.serverPath),
    command: node.command,
    config: {
      serverName: options.serverName,
      transport: 'stdio',
      command: node.command,
      args: [options.serverPath],
      ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
      toolCallTimeoutMs: options.toolCallTimeoutMs ?? 300000,
      failOnStartupError: options.failOnStartupError ?? false,
    },
  }
}

/**
 * 将本地 stdio MCP 服务端挂载到 Cordis 预设作用域。
 * @param {any} ctx
 * @param {{
 *   tag: string,
 *   serverName: string,
 *   serverPath: string,
 *   explicitEnvKey?: string,
 *   extraEnv?: Record<string, string>,
 *   toolCallTimeoutMs?: number,
 *   failOnStartupError?: boolean,
 * }} options
 */
export async function mountStdioMcp(ctx, options) {
  const { server, exists, config } = buildStdioMcpConfig(options)
  const tag = options.tag || options.serverName
  if (!exists) {
    process.stderr.write(`[${tag}] 缺少 MCP 服务端 ${server}（请检查 dsh-engineering-suite 安装完整性）\n`)
    return false
  }

  let McpClient
  try {
    McpClient = await import(MCP_CLIENT_PKG)
  } catch (error) {
    process.stderr.write(
      `[${tag}] 挂不上 MCP 客户端（${MCP_CLIENT_PKG}）: ${error instanceof Error ? error.message : String(error)}\n` +
        `[${tag}] 工具本次不可用，预设其它部分照常运行。\n`,
    )
    return false
  }

  // Cordis 4.2 的 ctx.plugin() 返回可 await 的 fiber。必须等初次连接/工具同步完成，
  // 才能把“已挂载”当成功：旧代码不 await、不检查结果，mcp-client 挂载或首次连接
  // 失败时仍打印成功并返回 true。这里强制 failOnStartupError，但错误在本地捕获并
  // 返回 false，保证其余预设仍可用，同时把真实原因明确写进 stderr。
  const mount = await isolatedMountContext(ctx)
  let fiber
  try {
    fiber = mount.ctx.plugin(McpClient, { ...config, failOnStartupError: true })
    if (fiber && typeof fiber.then === 'function') fiber = await fiber
    else if (fiber && typeof fiber.await === 'function') fiber = await fiber.await()
    if (fiber && 'uid' in fiber && fiber.uid === null) throw new Error('MCP 客户端在挂载完成前已卸载')
  } catch (error) {
    await mount.dispose()
    const cause = error instanceof Error && error.cause
      ? `\n[${tag}] 原因: ${error.cause instanceof Error ? error.cause.message : String(error.cause)}`
      : ''
    process.stderr.write(
      `[${tag}] 挂载 MCP 客户端失败（${MCP_CLIENT_PKG}）: ${error instanceof Error ? error.message : String(error)}${cause}\n` +
        `[${tag}] 工具本次不可用，预设其它部分照常运行。\n`,
    )
    return false
  }

  process.stderr.write(`[${tag}] MCP 服务端: ${server}\n[${tag}] 解释器: ${config.command}\n`)
  return true
}
