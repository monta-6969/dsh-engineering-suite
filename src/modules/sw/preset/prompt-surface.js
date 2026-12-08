/**
 * SOLIDWORKS 预设提示词收敛层（委托给 shared/preset-surface.js）。
 */
import { shadowPromptSections } from '../../../shared/preset-surface.js'

export const name = 'sw-prompt-surface'
export const inject = ['systemPrompt']

const BASE_SHADOWED = [
  ['harness:identity', 'HARNESS_IDENTITY'],
  ['tool:jobs', 'TOOL_JOBS'],
  ['tool:workflow', 'TOOL_WORKFLOW'],
  ['tool:pwsh', 'TOOL_PWSH'],
  ['tool:bash', 'TOOL_BASH'],
]

const REVIEW_SHADOWED = [
  ['tool:goal', 'TOOL_GOAL'],
  ['tool:subagent', 'TOOL_SUBAGENT'],
]

export function apply(ctx, config = {}) {
  const shadowed = config.preset === 'sw-review'
    ? [...BASE_SHADOWED, ...REVIEW_SHADOWED]
    : BASE_SHADOWED
  shadowPromptSections(ctx, shadowed, { tag: 'sw' })
}
