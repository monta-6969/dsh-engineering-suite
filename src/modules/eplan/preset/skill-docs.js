// 按需加载的绘图技能：只在本预设作用域内可见，不和其它 skill 混在一起。
//
// 为什么不用文件系统技能目录：
//   文件系统 provider 扫的是 project / user / bundled 三个根，注册进去的技能会出现在
//   **所有模式**的技能目录里 —— 那就是污染。这里改用 ctx.skills.register()，
//   它把技能登记到「调用上下文所在的层」；预设的插件挂在预设自己的作用域上，
//   所以登记结果只有本模式看得见。
//
// 为什么单独一个工具而不是复用经验手册：
//   两者都是按需加载，但粒度不同 —— 技能是「整篇读一遍照着做」（画法、符号语义、标注层次），
//   手册是「按关键词命中一条」（错误码、装机）。合并成一个大文件会让每次加载都带上无关内容。
//
// compaction 之后自动补回：压缩会把 skill 的正文从上下文里摘掉，模型于是「忘了怎么画」。
// 这里记住本会话加载过哪些技能，压缩结束时把它们的正文重新注入一次。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'eplan-skill-docs'

export const inject = ['skills', 'tools']

const here = dirname(fileURLToPath(import.meta.url))
const SKILL_ROOT = join(here, '..', 'skills')

/** 技能清单：名字即目录名，目录里是 SKILL.md。 */
const SKILLS = [
  {
    name: 'eplan-drawing',
    title: '画法：从意图到坐标',
    whenToUse: '开始摆元件之前；拿不准哪些是 EPLAN 的硬约束、哪些只是参考图的风格时。',
    description:
      '把「这张图要表达什么」变成能画进 EPLAN 的坐标：红线为什么自动生成、栅格怎么取、'
      + '声明式布局怎么写、摆好没摆好怎么用数字判断，以及常见画法错误各自的后果。',
  },
  {
    name: 'eplan-symbols',
    title: '符号与引脚几何',
    whenToUse: '选元件、查引脚坐标、判断两个引脚会不会自动连线、中文搜不到符号时。',
    description:
      '符号库清单与常用元件的引脚相对坐标、变体与方向的关系、中文概念对应表，'
      + '以及「先查再插」的查证方法。',
  },
  {
    name: 'eplan-annotations',
    title: '标注：谁渲染、在哪、什么颜色',
    whenToUse: '补文字、调标签位置、出现重影或叠字时。',
    description:
      '设备标识、连接点代号、手写文字、跨页引用这四类「字」分别由谁渲染、落在哪里、'
      + '深色/浅色主题下的颜色，以及三种实测过的坑。',
  },
  {
    name: 'eplan-review',
    title: '审查契约：什么时候才算画完',
    whenToUse: '准备交付之前；判断一条差异该修还是可放行时。',
    description:
      '放行的三条硬条件、差异必须落进 intent 还是 style、机器能判的先用机器判，'
      + '以及常见的不合格审查做法。',
  },
  {
    name: 'eplan-project',
    title: '多页项目的拆分与闭环',
    whenToUse: '用户要建整个项目、一次画多页，或需要多会话并行改同一个项目时。',
    description:
      '先有页清单再逐页闭环、页号命名规则、台账与占位的用法，以及一页一个功能块的拆分建议。',
  },
]

const bodyCache = new Map()

/** 读一篇技能正文；文件不在就返回一段可读的说明，不让工具直接失败。 */
function readSkillBody(name) {
  if (bodyCache.has(name)) return bodyCache.get(name)
  const path = join(SKILL_ROOT, name, 'SKILL.md')
  let body
  try {
    const raw = existsSync(path) ? readFileSync(path, 'utf8') : ''
    // 去掉 YAML frontmatter：技能注册时正文就是正文，不再带一遍元数据。
    body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
  } catch {
    body = ''
  }
  if (body.length === 0) body = `（技能 ${name} 的正文缺失，请让维护者检查 skills/${name}/SKILL.md）`
  bodyCache.set(name, body)
  return body
}

/** 清缓存：文件改过之后压缩补注路径下一次读能拿到新内容（已注册的技能正文仍是注册时那一份）。 */
export function invalidateSkillCache() {
  bodyCache.clear()
}

export function apply(ctx) {
  // 注册到本作用域：只有选择本预设的 agent 能看到这几个技能。
  for (const skill of SKILLS) {
    ctx.effect(
      () => ctx.skills.register({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        // 模型可以调；用户也可以用 /eplan-drawing 直接呼出。
        invocation: { modelInvocable: true, userInvocable: true },
        provider: 'eplan',
        resourceBase: { kind: 'directory', path: join(SKILL_ROOT, skill.name) },
        // 0.3.x 的 SkillRegistration.content 是字符串：注册时读一次正文（技能文件是静态的，
        // 改文件后重装载插件即可生效）。传函数会被原样存进定义，模型读到的就是函数源码。
        content: readSkillBody(skill.name),
      }),
      `eplan: skill ${skill.name}`,
    )
  }

  // ── compaction 之后自动补回 ────────────────────────────────────────────
  // 压缩会把技能正文从上下文里摘掉，模型于是忘了画法。记住本会话加载过哪些，
  // 压缩结束时（以及之后第一次进入步之前）重新注入一次。
  const loaded = new Map() // sessionId → Set<skillName>
  const pending = new Set() // sessionId 待补注入

  const keyOf = (agent) => String(agent?.session?.id ?? 'unknown')

  // 记录模型真正加载过的技能：skill 工具的成功结果里带 name。
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (exec?.name !== 'skill') return decision
      if (decision?.kind !== 'accept' || !Array.isArray(decision.content)) return decision
      const text = decision.content
        .filter((block) => block?.type === 'text')
        .map((block) => String(block.text ?? ''))
        .join('\n')
      const hit = SKILLS.find((skill) => text.includes(`skill ${skill.name}`) || text.includes(skill.name))
      if (!hit) return decision
      const key = keyOf(exec?.agent)
      const set = loaded.get(key) ?? new Set()
      set.add(hit.name)
      loaded.set(key, set)
    } catch {
      // 记录失败不能影响工具本身的返回。
    }
    return decision
  })

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'compaction/end') return
    const key = String(session?.header?.id ?? session?.id ?? 'unknown')
    if ((loaded.get(key)?.size ?? 0) > 0) pending.add(key)
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    const key = keyOf(payload?.agent)
    if (!pending.has(key)) return decision
    pending.delete(key)
    const names = [...(loaded.get(key) ?? [])]
    if (names.length === 0) return decision

    const text = names
      .map((name) => {
        const meta = SKILLS.find((skill) => skill.name === name)
        return `## ${meta?.title ?? name}（${name}）\n\n${readSkillBody(name)}`
      })
      .join('\n\n')

    return {
      ...decision,
      messages: [
        ...decision.messages,
        {
          // 2026-11-30：注入的 user 消息必须带非空 id，否则会话日志重放时报
          // 「lacks an identified message」，整条会话在界面上变成「历史加载失败」。
          id: `eplan-skill-docs-${Date.now().toString(36)}-${names.join('+').replace(/[^a-z0-9+-]/gi, '').slice(0, 40)}`,
          role: 'user',
          source: { kind: 'skill-invocation', form: 'instructions' },
          content: [{
            type: 'text',
            text: `<system-reminder>\n上下文压缩之后重新附上本会话已加载的绘图技能正文：\n\n${text}\n</system-reminder>`,
          }],
        },
      ],
    }
  })
}

/** 测试用：技能清单就是注册出去的那一份，别让测试自己抄。 */
export const SKILL_MANIFEST = Object.freeze(SKILLS.map(({ name, title, description }) => ({ name, title, description })))
