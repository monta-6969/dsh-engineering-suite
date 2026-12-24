/**
 * DSH 的 SW 服务只使用后台实例。并发数沿用本机通道配置。
 */
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { buildStdioMcpConfig, mountStdioMcp } from '../../../shared/mcp-launcher.js'

export const name = 'sw-background'

const here = dirname(fileURLToPath(import.meta.url))

function resolveSwEnv(env = process.env, { workerTools = false } = {}) {
  const root = join(env.SW_MCP_DATA || join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'sw-mcp'), 'dsh-background')
  return {
    SW_MCP_BACKGROUND: '1',
    ...(workerTools === true ? { SW_MCP_PRELOAD: 'assembly,assembly_inspect,qa,analysis' } : {}),
    SW_MCP_INSTANCE_POLICY: 'isolated',
    SW_MCP_ALLOW_ACTIVE_OBJECT: '0',
    SW_MCP_UI_MAXIMIZE: '0',
    SW_MCP_BROKER_DIR: join(root, 'broker'),
    SW_MCP_INSTANCES_FILE: join(root, 'instances.json'),
    SW_MCP_LAUNCH_FAILURE_FILE: join(root, 'launch-failure.json'),
    SW_MCP_BROKER: env.SW_MCP_BROKER ?? '1',
    SW_MCP_BROKER_ENSURE: env.SW_MCP_BROKER_ENSURE ?? '1',
    SW_MCP_LANES: env.SW_MCP_LANES ?? '1',
    SW_MCP_MAX_INSTANCES: env.SW_MCP_MAX_INSTANCES ?? '1',
    SW_MCP_WORKER_IDLE_MS: env.SW_MCP_WORKER_IDLE_MS ?? '300000',
  }
}

export function resolveMcpConfig(baseUrl = here, env = process.env, config = {}) {
  const serverPath = join(baseUrl, '..', 'server', 'server.mjs')
  return buildStdioMcpConfig({
    serverName: 'sw',
    serverPath,
    explicitEnvKey: 'SW_MCP_NODE',
    extraEnv: resolveSwEnv(env, config),
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
    env,
  })
}

export async function apply(ctx, config = {}) {
  await mountStdioMcp(ctx, {
    tag: 'sw',
    serverName: 'sw',
    serverPath: join(here, '..', 'server', 'server.mjs'),
    explicitEnvKey: 'SW_MCP_NODE',
    extraEnv: resolveSwEnv(process.env, config),
    toolCallTimeoutMs: 300000,
    failOnStartupError: false,
  })
}
