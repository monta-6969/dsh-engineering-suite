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

  ctx.plugin(McpClient, config)
  process.stderr.write(`[${tag}] MCP 服务端: ${server}\n[${tag}] 解释器: ${config.command}\n`)
  return true
}
