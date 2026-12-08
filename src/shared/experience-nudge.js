/**
 * 统一目标收尾 / 交付完成后的经验记录提醒钩子。
 *
 * 供 modules/sw 与 modules/eplan 共用：挂在 `tools/execute` 上就地追加提醒文本，
 * 不额外起对话轮次，不触碰目标状态机，异常时原样返回原工具结果。
 */

/**
 * @param {{
 *   name: string,
 *   nudgeText: string,
 *   matchExtra?: (exec: any, result: any) => boolean,
 * }} options
 */
export function createExperienceNudgePlugin({ name, nudgeText, matchExtra }) {
  function isGoalDone(exec, result) {
    if (exec?.name !== 'update_goal') return false
    const action = exec.arguments?.action
    return (action === 'complete' || action === 'blocked') && result && !result.isError
  }

  return {
    name,
    apply(ctx) {
      ctx.on('tools/execute', async (exec, next) => {
        const result = await next()
        try {
          const hit = isGoalDone(exec, result) || (typeof matchExtra === 'function' && matchExtra(exec, result))
          if (!hit) return result
          const content = Array.isArray(result.content) ? [...result.content] : []
          content.push({ type: 'text', text: nudgeText })
          return { ...result, content }
        } catch (error) {
          ctx.logger?.warn?.(`${name}: 追加提醒失败，已忽略：${error?.message ?? error}`)
          return result
        }
      })
    },
  }
}
