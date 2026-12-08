/**
 * EPLAN 预设工具面收敛（委托给 shared/preset-surface.js）。
 */
import { createToolRestrictor } from '../../../shared/preset-surface.js'

export const name = 'eplan-restrict-tools'
export const inject = ['tools']

const DENY_REQUIRED = ['working_directory']
const DENY_OPTIONAL = [
  'edit', 'write', 'glob', 'grep', 'pwsh', 'workflow',
  'todo_write', 'present', 'plugin_manager',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'cordis_inspect_list', 'cordis_inspect_query',
  'load_workspace_dependencies', 'pwsh7_install', 'pwsh7_status',
  'subagent_fork', 'interrupt_agent', 'list_agents', 'send_message', 'wait_agent',
  'job_kill', 'job_list', 'job_output',
  'web_fetch', 'web_search',
  'ops_discover_tools', 'acp_status', 'acp_cache', 'decompress', 'search_context',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
]

export const DENY_LISTS = Object.freeze({
  required: [...DENY_REQUIRED],
  optional: [...DENY_OPTIONAL],
})

export function apply(ctx) {
  if (typeof ctx.tools?.restrict !== 'function') return
  const restrictor = createToolRestrictor(ctx, {
    tag: 'eplan',
    requiredDeny: DENY_REQUIRED,
    optionalDeny: DENY_OPTIONAL,
    retryEvery: 1,
  })
  restrictor.sweep()
  ctx.on('agent/created', () => restrictor.sweep())
  ctx.on('session/event', (_session, event) => {
    if (event?.type === 'turn/start') restrictor.sweep()
  })
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => restrictor.dispose(), 'eplan: restrict tools disposer')
  } else if (typeof ctx.on === 'function') {
    ctx.on('dispose', () => restrictor.dispose())
  }
}
