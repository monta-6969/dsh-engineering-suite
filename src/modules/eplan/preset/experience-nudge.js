/**
 * EPLAN 预设目标收尾经验提醒（委托给 shared/experience-nudge.js）。
 */
import { createExperienceNudgePlugin } from '../../../shared/experience-nudge.js'

const NUDGE = [
  '',
  '---',
  '📝 结束前把经验留下来。',
  '这次如果踩到坑、发现某个参数/动作名和预想的不一样、或者验证出一条可行的做法，',
  '现在就用 `lesson { action: "add", text: "...", kind: "pitfall|recipe|decision" }` 记下来。',
  '写法是「做了什么 → 看到什么现象 → 结论」，给下一个会话看，别写「见上文」。',
  '确实没有值得记的就直接回一句「无新增经验」，不要为了凑数编。',
].join('\n')

const plugin = createExperienceNudgePlugin({
  name: 'experience-nudge',
  nudgeText: NUDGE,
})

export const name = plugin.name
export const apply = plugin.apply
