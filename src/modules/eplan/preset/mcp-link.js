/**
 * EPLAN MCP 挂载层（委托给 shared/mcp-launcher.js）。
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildStdioMcpConfig, mountStdioMcp } from '../../../shared/mcp-launcher.js'

export const name = 'eplan-mcp-link'

const here = dirname(fileURLToPath(import.meta.url))

export function resolveMcpConfig(baseUrl = here, env = process.env) {
  return buildStdioMcpConfig({
    serverName: 'eplan',
    serverPath: join(baseUrl, '..', 'server', 'server.mjs'),
    explicitEnvKey: 'EPLAN_MCP_NODE',
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
    env,
  })
}

export async function apply(ctx) {
  await mountStdioMcp(ctx, {
    tag: 'eplan',
    serverName: 'eplan',
    serverPath: join(here, '..', 'server', 'server.mjs'),
    explicitEnvKey: 'EPLAN_MCP_NODE',
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
  })
}
