/**
 * EPLAN 预设提示词收敛层（委托给 shared/preset-surface.js）。
 */
import { shadowPromptSections } from '../../../shared/preset-surface.js'

export const name = 'eplan-prompt-surface'
export const inject = ['systemPrompt']

const SHADOWED = [
  ['harness:identity', 'HARNESS_IDENTITY'],
  ['tool:bash', 'TOOL_BASH'],
  ['tool:pwsh', 'TOOL_PWSH'],
  ['tool:glob', 'TOOL_GLOB'],
  ['tool:grep', 'TOOL_GREP'],
  ['tool:jobs', 'TOOL_JOBS'],
  ['tool:web-search', 'TOOL_WEB_SEARCH'],
  ['tool:web-fetch', 'TOOL_WEB_FETCH'],
  ['tool:workflow', 'TOOL_WORKFLOW'],
  ['tool:report', 'TOOL_REPORT'],
  ['deliverables:file-references', 'DELIVERABLE_FILE_REFERENCES'],
]

export function apply(ctx) {
  shadowPromptSections(ctx, SHADOWED, { tag: 'eplan' })
  try {
    ctx.effect(() => ctx.systemPrompt.suppressRuntimeContext(), 'eplan: suppress runtime context')
  } catch (error) {
    ctx.logger?.warn?.(`eplan: suppressRuntimeContext failed: ${String(error?.message ?? error)}`)
  }
}
