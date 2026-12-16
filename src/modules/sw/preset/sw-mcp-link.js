/**
 * SW MCP 挂载层（委托给 shared/mcp-launcher.js）。
 * 无人值守稳态默认单通道（SW_MCP_LANES=1, SW_MCP_MAX_INSTANCES=1），允许环境变量显式覆盖。
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildStdioMcpConfig, mountStdioMcp } from '../../../shared/mcp-launcher.js'

export const name = 'sw-mcp-link'

const here = dirname(fileURLToPath(import.meta.url))

function resolveSwEnv(env = process.env) {
  return {
    SW_MCP_BROKER: env.SW_MCP_BROKER ?? '1',
    SW_MCP_BROKER_ENSURE: env.SW_MCP_BROKER_ENSURE ?? '1',
    SW_MCP_LANES: env.SW_MCP_LANES ?? '1',
    SW_MCP_MAX_INSTANCES: env.SW_MCP_MAX_INSTANCES ?? '1',
    SW_MCP_WORKER_IDLE_MS: env.SW_MCP_WORKER_IDLE_MS ?? '300000',
  }
}

export function resolveMcpConfig(baseUrl = here, env = process.env) {
  const serverPath = join(baseUrl, '..', 'server', 'server.mjs')
  return buildStdioMcpConfig({
    serverName: 'sw',
    serverPath,
    explicitEnvKey: 'SW_MCP_NODE',
    extraEnv: resolveSwEnv(env),
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
    env,
  })
}

export async function apply(ctx) {
  await mountStdioMcp(ctx, {
    tag: 'sw',
    serverName: 'sw',
    serverPath: join(here, '..', 'server', 'server.mjs'),
    explicitEnvKey: 'SW_MCP_NODE',
    extraEnv: resolveSwEnv(process.env),
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
  })
}
