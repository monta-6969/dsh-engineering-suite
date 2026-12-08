/**
 * SW 预设收尾经验提醒（委托给 shared/experience-nudge.js）。
 */
import { createExperienceNudgePlugin } from '../../../shared/experience-nudge.js'

const NUDGE = [
  '',
  '---',
  '📝 有值得记的就记一条：`workspace` 传 `{ action: "lesson", lesson: { action: "add", text, kind, status } }`。',
  '一句话写「做了什么 → 看到什么现象 → 结论」；没有就回「无新增经验」。',
].join('\n')

function isDelivered(exec, result) {
  const toolName = String(exec?.name ?? '')
  if (!/(^|__)deliver$/.test(toolName)) return false
  if (!result || result.isError) return false
  const text = Array.isArray(result.content)
    ? result.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
    : ''
  return /"status"\s*:\s*"ok"/.test(text) || /status:\s*ok/.test(text)
}

const plugin = createExperienceNudgePlugin({
  name: 'sw-experience-nudge',
  nudgeText: NUDGE,
  matchExtra: isDelivered,
})

export const name = plugin.name
export const apply = plugin.apply
