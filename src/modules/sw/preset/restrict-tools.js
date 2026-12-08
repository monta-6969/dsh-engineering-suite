/**
 * SOLIDWORKS 预设工具面收敛（委托给 shared/preset-surface.js）。
 */
import { createToolRestrictor } from '../../../shared/preset-surface.js'

export const name = 'sw-restrict-tools'
export const inject = ['tools']

const GLOBAL_DENY = [
  'working_directory', 'load_workspace_dependencies',
  'edit', 'write', 'glob', 'grep', 'pwsh', 'skill', 'workflow',
  'todo_write', 'present', 'plugin_manager',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'cordis_inspect_list', 'cordis_inspect_query',
  'pwsh7_install', 'pwsh7_status',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'subagent', 'subagent_fork', 'interrupt_agent', 'list_agents',
  'send_message', 'wait_agent',
  'job_kill', 'job_list', 'job_output',
  'web_fetch', 'web_search',
  'ops_discover_tools', 'acp_status', 'acp_cache', 'decompress', 'search_context',
]

const PTC_DENY = [...GLOBAL_DENY, 'compress']
const REVIEW_DENY = [
  ...GLOBAL_DENY,
  'ask_user_question', 'create_goal', 'get_goal', 'update_goal',
]

export function apply(ctx, config = {}) {
  const tools = ctx.tools
  if (typeof tools?.restrict !== 'function') return

  const denyNames = config.preset === 'sw-review' ? REVIEW_DENY : PTC_DENY
  let lastError = null

  const restrictor = createToolRestrictor(ctx, {
    tag: 'sw-restrict-tools',
    optionalDeny: denyNames,
    replacePrevious: true,
  })

  const runSweep = (label) => {
    if (restrictor.covered().length === denyNames.length) return
    try {
      restrictor.sweep()
    } catch (error) {
      lastError = error
      ctx.logger?.warn?.(`sw-restrict-tools: 重扫失败（${label}）：${String(error?.message ?? error)}`)
    }
  }

  runSweep('apply')

  for (const [event, label] of [
    ['agent/created', 'agent/created'],
    ['tools/change', 'tools/change'],
  ]) {
    try {
      ctx.on(event, () => runSweep(label))
    } catch {
      /* ignore unavailable event */
    }
  }

  try {
    ctx.on('session/event', (session, event) => {
      const type = event?.type ?? event?.kind
      if (type === 'turn/start' || type === 'turn_start') runSweep('turn/start')
    })
  } catch {
    /* ignore */
  }

  ctx.logger?.debug?.(`sw-restrict-tools: 已请求遮掉 ${denyNames.join(', ')}`)

  Object.defineProperty(ctx, 'swRestrictState', {
    value: {
      get covered() { return restrictor.covered() },
      get lastError() { return lastError },
    },
    enumerable: false,
    configurable: true,
  })
}
