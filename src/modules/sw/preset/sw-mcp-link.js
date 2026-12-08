/**
 * SW MCP 挂载层（委托给 shared/mcp-launcher.js）。
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildStdioMcpConfig, mountStdioMcp } from '../../../shared/mcp-launcher.js'

export const name = 'sw-mcp-link'

const here = dirname(fileURLToPath(import.meta.url))

const SW_ENV = {
  SW_MCP_BROKER: '1',
  SW_MCP_BROKER_ENSURE: '1',
  SW_MCP_LANES: '4',
  SW_MCP_MAX_INSTANCES: '6',
  SW_MCP_WORKER_IDLE_MS: '300000',
}

export function resolveMcpConfig(baseUrl = here, env = process.env) {
  const serverPath = join(baseUrl, '..', 'server', 'server.mjs')
  return buildStdioMcpConfig({
    serverName: 'sw',
    serverPath,
    explicitEnvKey: 'SW_MCP_NODE',
    extraEnv: SW_ENV,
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
    extraEnv: SW_ENV,
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
  })
}
