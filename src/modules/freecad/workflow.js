/**
 * 工作流：这件事**下一步该做什么**，以及凭什么这么定。
 *
 * ## 为什么要换掉上一版的「七步」
 *
 * 上一版（assess.js 的 `stageOf`）是这么定的：数一数板上有几件、有几个回转件、
 * 有几个缺孔的、error 清到 0 没有，然后给出「走到第 N 步 / 7」。
 * 它有三个具体后果，都被实测抓出来过：
 *
 *   1. **没建出来的东西不算缺**。三轴铣床板驱动 Y 电机，丝杠在转、鞍座不动，
 *      进度照样 100%「这版可以导出」——因为板上确实没有件撞在一起。
 *   2. **阶段序号被当成完成率**。用户明确说过不要这个。一块构想级的板子
 *      把构想级该做的都做完了，它**就是完成的**，不该因为没进「现实化」而显示 4/7。
 *   3. **越往后补越不重要的细节**。第 6 步叫「现实化」，于是模型照着数字
 *      去补越来越细的螺钉，而真正断着的那条传动链一直排在它前面没修。
 *
 * ## 换成什么
 *
 * 不是「更长的阶段表」，是**排队**：
 *
 *   把「当前该做的事」当成一组候选，按**因果优先级**排序，只取第一条。
 *
 * 优先级（这个顺序是硬的，不许为了某一行字通顺去调整）：
 *
 *   P0  用户锁定的东西被破坏了        —— 认可过的构型>一切，改坏了立刻回去
 *   P1  核心功能缺失（没有输入/没建出来） —— 没有这个，后面全是空谈
 *   P2  核心功能验证失败（量了但不对 / 断链）—— 失败要修，但先修上游那条
 *   P3  阻断多少后续工作               —— 卡住别人最多的先修
 *   P4  模型能不能低成本验证            —— 一次调用能做完的先做
 *   P5  数量多但局部的细节              —— 最后才轮到它
 *
 * 这就是用户那句「用户锁定被破坏优先，其次是核心功能缺失或失败，再考虑阻断多少
 * 后续工作，接着是模型能否低成本验证，最后才是数量多但局部的细节」。
 *
 * ## 阶段还在，但只是**视图**
 *
 * `phase` 字段仍然给（构想 / 展开 / 验证 / 现实化 / 交付），因为侧栏要按它分组。
 * 但它**不是进度**，也不算完成率。真正回答「还差多少」的是 `obligations`：
 * 当前交付等级要求的那几条结清了没有。见 completionOf。
 */

import { DELIVERY_LEVELS, designIsEmpty, invariantViolations } from './design.js'
import { firstBreak, measureText, probeLoad, probeLocate, probeMotion } from './measure.js'
import { probeRealization } from './envelope.js'
import { inspectBoard, labelOf, ROLES, roleCounts } from './core.js'
import { orderAnchorHash, orderProgressOf } from './orders.js'

/**
 * 优先级档位。数字越小越先做，也是 `rank` 的第一关键字。
 * 这几个常量和注释里的 P0…P5 一一对应——改一处要改两处，所以直接写成一张表。
 */
export const PRIORITY = {
  invariant: 0,
  missing: 1,
  failed: 2,
  blocking: 3,
  cheap: 4,
  detail: 5,
}

export const PRIORITY_LABEL = {
  0: '你认可的构型被改动',
  1: '功能还没建起来',
  2: '功能验证失败',
  3: '卡住后面的工作',
  4: '一次就能验完',
  5: '局部细节',
}

/**
 * `firstBreak` 里属于「**缺东西**」的那几个 code。
 *
 * 它们在调度里走 P1（功能还没建起来），不属于 P2（验证失败）。
 * 「没有输入」和「量出来不对」是两种完全不同的处境，混在一档会让模型
 * 去修一个根本没建起来的机构的下游。
 */
const MISSING_CODES = new Set(['no-input', 'no-nut', 'lead-missing', 'input-missing-part', 'turns-unknown'])

/** 阶段只是侧栏的分组视图，**不是进度**。 */
export const PHASES = ['frame', 'build', 'verify', 'realize', 'deliver']
export const PHASE_LABEL = {
  frame: '定构型',
  build: '立结构',
  verify: '验动作',
  realize: '做现实',
  deliver: '可交付',
}

function isObj(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function listOf(value) {
  return Array.isArray(value) ? value : []
}

function finite(value) {
  return typeof value === 'number' && isFinite(value)
}

/**
 * 检查器登记：每项义务「用什么验、什么时候适用、怎么判定」。
 *
 * 这一张表是**程序负责**的那一半。上一版把「还欠什么」全压在提示词里，
 * 于是模型得自己记得去查；对话一长、换个模型、断点续作，它就不记得了。
 *
 * 每条登记四个东西（和施工指南里 draft_check 的要求一一对应）：
 *   applies  适用条件——不适用就标 na，**但要给依据**（不是「跳过」）
 *   needs    判它需要什么数据；缺数据就是 `insufficient`，不许当成通过
 *   run      真的去查，返回 passed / failed / insufficient / na
 *   cost     耗时档：'light' 只读板上已有字段，'heavy' 要跑几何
 *
 * 关键设计：**判不出来就说判不出来**。`insufficient` 和 `failed` 一样算未结清，
 * 但它给出的下一步是「去补数据」而不是「去修」。混为一谈会让模型去修一个
 * 根本没量过的结论。
 */
export const CHECKERS = {
  motion: {
    label: '执行件被输入带动，并且走的距离符合预期',
    applies: (design) => {
      const req = isObj(design.requirements) ? design.requirements : {}
      return listOf(req.observables).length > 0 || listOf(req.inputs).length > 0
    },
    cost: 'light',
    run: (context) => {
      const probe = context.probe
      if (!probe || !probe.ok) return { status: 'insufficient', why: (probe && probe.why) || '没有可量的观测' }
      if (probe.status === 'passed') return { status: 'passed', why: probe.why }
      if (probe.status === 'failed') return { status: 'failed', why: probe.why }
      return { status: 'insufficient', why: probe.why }
    },
  },
  partition: {
    label: '每件都归到了某个模块，模块有基准',
    applies: () => true,
    cost: 'light',
    run: (context) => {
      const modules = listOf(context.design.modules)
      const parts = listOf(context.board.parts)
      if (!modules.length) return { status: 'pending', why: '还没分区：design.modules 是空的' }
      const assigned = new Set()
      for (const module of modules) for (const id of listOf(module.parts)) assigned.add(id)
      const orphans = parts.filter((part) => !assigned.has(part.id)).map((part) => part.id)
      // 恰好一件没有 frame 是正常的：那就是整台机器的基准。
      const frameless = modules.filter((module) => !module.frame)
      if (orphans.length) {
        return { status: 'failed', why: `${orphans.length} 件没归到任何模块：${orphans.slice(0, 8).join('、')}` }
      }
      if (frameless.length > 1) {
        return {
          status: 'failed',
          why: `${frameless.length} 个模块都没写 frame（局部基准），只有一个是正常的基准，其余要以它为基准`,
        }
      }
      return { status: 'passed', why: `${modules.length} 个模块覆盖全部 ${parts.length} 件` }
    },
  },  interface: {
    label: '登记的接口都接上了对侧',
    applies: () => true,
    cost: 'light',
    run: (context) => {
      const ports = listOf(context.design.ports)
      // 没登记接口**不是「通过」**，但那也不是「欠着」——
      // 它属于「还没到这一步」。归成 pending，由调度器按「缺东西」处理；
      // 归成 na 会被 completionOf 当成「没写依据的不适用」，报一句莫名其妙的话。
      if (!ports.length) return { status: 'pending', why: '还没登记接口：design.ports 是空的' }
      const open = ports.filter((port) => !port.mate)
      if (open.length) {
        return { status: 'failed', why: `${open.length} 个接口没接上：${open.slice(0, 6).map((port) => port.id).join('、')}` }
      }
      return { status: 'passed', why: `${ports.length} 个接口都接上了` }
    },
  },
  'interface-hole': {
    label: '有装配关系的孔位对得上（该有孔的地方有孔、孔径配得上轴/螺钉）',
    applies: () => true,
    cost: 'heavy',
    run: (context) => {
      const counts = context.report.counts || {}
      const bad = (counts.bore || 0) + (counts.buried || 0) + (counts.fasten || 0)
      if (!bad) return { status: 'passed', why: '孔位这一层没查出问题' }
      const bits = []
      if (counts.bore) bits.push(`缺内孔 ${counts.bore}`)
      if (counts.buried) bits.push(`埋进实体 ${counts.buried}`)
      if (counts.fasten) bits.push(`螺孔空着 ${counts.fasten}`)
      return { status: 'failed', why: bits.join(' · ') }
    },
  },
  'bearing-fix': {
    label: '轴承有轴向定位（不是「套在轴上」就算装好了）',
    applies: (_design, context) => listOf(context && context.board && context.board.parts).some((part) => part.shape === 'bearing'),
    cost: 'light',
    run: (context) => {
      const bearings = listOf(context.board.parts).filter((part) => part.shape === 'bearing')
      if (!bearings.length) return { status: 'na', why: '板上没有轴承' }
      const unfixed = bearings.filter((bearing) => {
        // 轴向定位的三种合法依据：装在孔里（insert / place 到孔）、有挡圈/端盖挨着、
        // 或者显式声明了 support 关系。**只看「套在轴上」不算**——那是径向定位。
        const hasRetention = listOf(context.board.parts).some((other) => {
          if (other.id === bearing.id) return false
          const near = Array.isArray(other.at) && Array.isArray(bearing.at)
            && Math.abs((other.at[2] || 0) - (bearing.at[2] || 0)) < (bearing.extent?.[2] || 10) / 2 + 6
          return near && ['washer', 'nut', 'plate', 'bracket', 'yoke', 'sleeve'].includes(other.shape)
        })
        const declared = listOf(context.design.relations).some(
          (relation) =>
            (relation.kind === 'support' || relation.kind === 'rigid') &&
            (relation.a === bearing.id || relation.b === bearing.id),
        )
        return !hasRetention && !declared
      })
      if (unfixed.length) {
        return {
          status: 'failed',
          why: `${unfixed.length} 个轴承没有轴向定位：${unfixed.slice(0, 5).map((part) => part.id).join('、')}`,
        }
      }
      return { status: 'passed', why: `${bearings.length} 个轴承都有轴向定位依据` }
    },
  },
  'assembly-room': {
    label: '装得进去：拆出来再装回去解得出一条装配序列，拧螺钉有工具空间',
    applies: () => true,
    cost: 'heavy',
    run: (context) => {
      // 这一条以前只会返回 `insufficient`：「装拆空间还没有包络求解——这一项目前只能人工确认」。
      // 诚实，但等于永远过不了的验收——用户要的正是「装得进去」。
      //
      // 现在真的算了，而且判据是**序列存在性**而不是逐件：
      // 逐件判在真实台式铣床板上报了 12 处「装不进去」，其中 11 处是假的
      // （底座是最后拆的那一件，它上面的一切本来就得先走）。
      // 详见 envelope.js 里 assemblySequence 上面那段。
      const realization = probeRealization(context.board, { related: context.related })
      const out = {
        status: realization.status,
        why: realization.why,
        failures: realization.failures || [],
        sequence: realization.sequence,
        travels: realization.travels,
        tools: realization.tools,
      }
      return out
    },
  },
  'load-path': {
    label: '受力路径能回到机架',
    applies: (design) => {
      const req = isObj(design.requirements) ? design.requirements : {}
      return req.task === 'structure' || req.task === 'motion' || req.task === 'manual'
    },
    cost: 'light',
    run: (context) => {
      const probe = context.loadProbe
      if (!probe || !probe.ok) return { status: 'insufficient', why: (probe && probe.why) || '算不出受力路径' }
      if (probe.status === 'passed') return { status: 'passed', why: probe.why }
      if (probe.status === 'failed') return { status: 'failed', why: probe.why }
      return { status: 'insufficient', why: probe.why || '缺数据' }
    },
  },
  material: {
    label: '材质与质量不是按「默认钢」算的',
    applies: () => true,
    cost: 'light',
    run: (context) => {
      const parts = listOf(context.board.parts)
      if (!parts.length) return { status: 'pending', why: '板上还没有零件' }
      const missing = parts.filter((part) => !part.material)
      if (missing.length) {
        return {
          status: 'failed',
          why: `${missing.length}/${parts.length} 件没写材料，按钢算——质量为真是假取决于这一句`,
        }
      }
      return { status: 'passed', why: `${parts.length} 件都写了材料` }
    },
  },
}

/**
 * 按交付等级**自动派生**义务。
 *
 * 为什么自动派生而不是让模型手写：用户（和施工指南）要的是「程序负责展开」。
 * 一个中等能力的模型不会在每轮都记得把八项义务登记一遍；它只会记得刚说的那件事。
 * 自动派生之后，模型只要说清 delivery 等级，剩下的「还欠什么」由程序填。
 *
 * 模型**仍然可以**手工加义务（design.obligations），手工的不被覆盖——
 * 那些是这台机器特有的要求（「刀盘要能单独抽出来」，程序猜不到）。
 */
export function deriveObligations(design) {
  const req = isObj(design && design.requirements) ? design.requirements : {}
  const level = DELIVERY_LEVELS[req.delivery] ? req.delivery : ''
  const required = level ? DELIVERY_LEVELS[level].requires : []
  const existing = listOf(design && design.obligations)
  const have = new Set(existing.map((item) => item.id))
  const out = existing.slice()
  for (const key of required) {
    const checker = CHECKERS[key]
    if (!checker) continue
    const id = `auto:${key}`
    if (have.has(id)) continue
    out.push({
      id,
      statement: checker.label,
      kind: obligationKindOf(key),
      checker: key,
      status: 'pending',
      // 这些是程序派生的，不是谁手写的判断。
      from: 'model',
      auto: true,
    })
  }
  return out
}

function obligationKindOf(key) {
  if (key === 'motion' || key === 'partition' || key === 'load-path') return 'function'
  if (key === 'interface' || key === 'interface-hole') return 'interface'
  if (key === 'material') return 'delivery'
  return 'realization'
}

/**
 * 跑检查器，算出每条义务现在是什么状态。
 *
 * `context` 的约定（每个检查器都按这个读）：
 *   board     整块板
 *   design    设计状态
 *   report    inspectBoard 的结果（静态检查的 counts / issues）
 *   probe     运动/定位/受力某一次量测的结果
 *   loadProbe 受力路径那一次（可能和 probe 是同一个）
 *
 * **手动登记了 status 的不覆盖**（那可能是人工评审的结论），
 * 但自动派生的那些每轮重算——它们是「程序负责判定」的那一半。
 */
export function evaluateObligations(design, context) {
  const obligations = deriveObligations(design)
  const results = new Map()
  // 检查器里 applies() 会直接读 context.board，所以这里必须给全。
  // 早先这里只传了 design，于是 bearing-fix 的 applies 一读 board.parts 就抛，
  // 整条调度链跟着挂——症状是 draft_design 报一个和设计状态毫无关系的
  // 「Cannot read properties of undefined」。
  const ctx = {
    board: (context && context.board) || { parts: [] },
    design: isObj(design) ? design : {},
    report: (context && context.report) || { counts: {}, issues: [] },
    probe: (context && context.probe) || null,
    loadProbe: (context && context.loadProbe) || null,
  }
  for (const item of obligations) {
    if (!item.auto) {
      // 手写的义务：状态由模型/人维护，这里只补一条提醒。
      if (item.status === 'na' && !String(item.naReason || '').trim()) {
        results.set(item.id, { status: 'pending', why: '标了「不适用」却没写依据——等于没查' })
      }
      continue
    }
    const checker = CHECKERS[item.checker]
    if (!checker) {
      results.set(item.id, { status: 'insufficient', why: `登记了检查器「${item.checker}」但程序里没有实现` })
      continue
    }
    try {
      if (typeof checker.applies === 'function' && !checker.applies(ctx.design, ctx)) {
        results.set(item.id, { status: 'na', why: `这个任务不涉及：${checker.label}` })
        continue
      }
      results.set(item.id, checker.run(ctx))
    } catch (error) {
      results.set(item.id, { status: 'insufficient', why: `检查器出错：${error instanceof Error ? error.message : String(error)}` })
    }
  }
  return { obligations, results }
}

/**
 * 结清率：当前交付等级要求的义务，结清了几条。
 *
 * **这是唯一该被当成「完成度」的数。**
 * 分母只算这个等级要求的，所以构想级任务把构想级的做完了就是 100%——
 * 不会被「你还没做现实化」压着。这正是用户反对的那件事：
 * 阶段序号不等于完成率。
 *
 * `na` 状态要算结清，但**必须有 naReason**：没依据的「不适用」是没查的遮羞布，
 * 这里按未结清算，并在结果里单列出来。
 *
 * 传了 `results`（来自 evaluateObligations）就用程序算出来的状态；
 * 没传就只看登记的状态。
 */
export function completionOf(design, results) {
  const req = isObj(design && design.requirements) ? design.requirements : {}
  const level = DELIVERY_LEVELS[req.delivery] ? req.delivery : ''
  const obligations = deriveObligations(design)
  // 交付等级没定：**返回 null，不返回一个小数**。
  // 以前这里把所有义务都算进分母，于是「还没定等级」显示成一个低的完成率，
  // 看着像做砸了——而实际上只是还没开始评估。
  if (!level) {
    return {
      level: '',
      levelLabel: '未定',
      required: [],
      total: 0,
      done: 0,
      open: 0,
      ratio: null,
      openList: [],
      sloppy: [],
      evaluable: false,
    }
  }
  const required = DELIVERY_LEVELS[level].requires
  const inScope = obligations.filter((item) => required.includes(item.kind) || required.includes(item.checker))

  const done = []
  const open = []
  const sloppy = []
  for (const item of inScope) {
    const evaluated = results && results.get(item.id)
    const status = evaluated ? evaluated.status : item.status
    const why = evaluated ? evaluated.why : ''
    const entry = { ...item, status, why }
    if (status === 'passed') {
      done.push(entry)
      continue
    }
    if (status === 'na') {
      // 检查器自己判的「不适用」**有依据**（它在 why 里说了为什么不涉及），
      // 和模型手写一个空的 na 是两件事。后者才是遮羞布。
      const justified = (evaluated && typeof why === 'string' && why.trim()) || String(item.naReason || '').trim()
      if (justified) done.push(entry)
      else sloppy.push(entry)
      continue
    }
    open.push(entry)
  }
  const total = inScope.length
  return {
    level,
    levelLabel: DELIVERY_LEVELS[level].label,
    required,
    total,
    done: done.length,
    open: open.length + sloppy.length,
    // 分母为 0 时**不报 100%**：那是「还没登记义务」，不是「做完了」。
    ratio: total > 0 ? done.length / total : null,
    openList: open,
    sloppy,
    evaluable: total > 0,
  }
}

/**
 * 算下一步。返回**一条**建议，不是一张清单。
 *
 * 返回结构（每轮都会原样进摘要，模型照着做）：
 *   item      { code, priority, message, hint, target }
 *   phase     侧栏分组用
 *   done      这一轮已经拿到了证据的事（让模型知道哪件事结清了）
 *   open      还有几件没结清（只说数，不列全）
 *   completion 结清率（唯一该被当成完成度的数）
 *   probe     这一轮的独立量测（有输入时才有）
 */
export function nextStep(board, options) {
  const opts = options || {}
  const design = isObj(board && board.design) ? board.design : {}
  const parts = listOf(board && board.parts)
  const previous = opts.previous || null

  // ---- 量测先跑：它同时给出「证据」和「断点」，是判断下一步的第一手材料 ----
  const req = isObj(design.requirements) ? design.requirements : {}
  const task = req.task || ''
  let probe = null
  if (parts.length) {
    if (task === 'locate') probe = probeLocate(board, opts)
    else if (task === 'structure') probe = probeLoad(board, opts)
    else if (task === 'motion' || task === 'manual') probe = probeMotion(board, opts)
    else if (listOf(req.observables).length || listOf(req.inputs).length) probe = probeMotion(board, opts)
  }

  const candidates = []

  // ---- P0：认可过的构型被破坏 --------------------------------------------
  //
  // 这是**唯一会让程序否决模型判断的**一项，所以它排在最前面。
  // 判据来自 decisions[].invariants，不是猜的。
  if (previous) {
    const violations = invariantViolations(previous, board, design.decisions, opts)
    for (const violation of violations) {
      candidates.push({
        code: 'invariant-broken',
        priority: PRIORITY.invariant,
        message: violation.message,
        hint: violation.hint,
        target: violation.decision,
        decision: violation.decisionLabel,
      })
    }
  }

  // ---- P1：功能还没建起来 ------------------------------------------------
  //
  // 「没建起来」和「建错了」是两件事，而上一版只能看见后者。
  // 这里的三条判据都来自**声明**（requirements），不是从板上反推的。
  const empty = designIsEmpty(design)
  if (empty) {
    candidates.push({
      code: 'no-intent',
      priority: PRIORITY.missing,
      message: '这块板还没有登记设计意图：要做什么、输入是什么、量谁相对谁',
      hint:
        '先调 draft_design，一次说清四件事：task（motion/locate/manual/structure）、'
        + 'requirements.observables（量谁、相对谁、量什么、预期多少）、'
        + 'requirements.inputs（谁被驱动、转几圈）、requirements.delivery（concept/assembly/manufacturing）。'
        + '这一步不画零件，只把话说清楚——下一轮的「下一步」才会具体到某一件。',
      target: '',
    })
  } else if (!req.task) {
    candidates.push({
      code: 'no-task-kind',
      priority: PRIORITY.missing,
      message: '还没说这是哪一类机构（运动 / 定位夹持 / 手动 / 承载），不同类别的验证方式不一样',
      hint: 'design.requirements.task 写 motion / locate / manual / structure',
      target: '',
    })
  } else if (!req.delivery) {
    candidates.push({
      code: 'no-delivery',
      priority: PRIORITY.missing,
      message: '还没定交付等级，于是「还欠什么」无从判断',
      hint: 'design.requirements.delivery 写 concept（原理通即可）/ assembly（要能装）/ manufacturing（要能造）',
      target: '',
    })
  }

  // 有输入但传不出去 / 没输入：这是「功能缺失」里最要紧的一种。
  if (!empty && probe && probe.ok) {
    const blocker = firstBreak(board, probe)
    // 用 MISSING_CODES 而不是再手抄一遍列表。
    //
    // 手抄过，代价很具体：`turns-unknown`（只写了转速、没写转多久）加进
    // MISSING_CODES 之后，这里仍在用旧的那四个 code，于是它掉进下面的 P2 分支，
    // 报成「功能验证失败」——而实际上姿态一步都没推进，什么都没验。
    // 同一份判断在两处各写一遍，就一定会有一处先过时。
    if (blocker && MISSING_CODES.has(blocker.code)) {
      candidates.push({
        code: blocker.code,
        priority: PRIORITY.missing,
        message: blocker.message,
        hint: blocker.hint,
        target: probe.target || '',
      })
    }
  }

  // 观测登记了但执行件不在板上：用户要求的那个东西**根本没建出来**。
  for (const observable of listOf(req.observables)) {
    if (!observable || !observable.part) continue
    if (parts.some((part) => part.id === observable.part)) continue
    candidates.push({
      code: 'observable-missing',
      priority: PRIORITY.missing,
      message: `要量的 ${observable.part} 不在板上——执行件还没建出来`,
      hint: `把 ${observable.part} 加进 parts（它是这台机器的执行端，从它倒推传动、导向和支承）`,
      target: observable.part,
    })
  }

  // ---- P2：验证失败 -------------------------------------------------------
  //
  // 断点只报**第一条**。后面那些是它的后果，先修上游。
  if (probe && probe.ok) {
    const blocker = firstBreak(board, probe)
    // 「缺东西」那一档已经在上面按 PRIORITY.missing 报过了，这里只接验证类的。
    if (blocker && !MISSING_CODES.has(blocker.code)) {
      candidates.push({
        code: blocker.code,
        priority: blocker.code === 'measure-insufficient' ? PRIORITY.cheap : PRIORITY.failed,
        message: blocker.message,
        hint: blocker.hint,
        target: probe.target || '',
      })
    }
  }

  // 静态检查里的 error：只取**第一条**，而且只在它比量测更根本时才排前面。
  //
  // 为什么不一上来就报穿模：一块 164 件的板子上有上百条，而「电机转、滑台不走」
  // 那一条才是这台机器不能用。用户在旧会话里追问的顺序也是传动 > 固定 > 穿模。
  const report = opts.report || (parts.length ? inspectBoard(board) : { issues: [], counts: {} })
  const errors = listOf(report.issues).filter((issue) => issue.level === 'error')
  const structural = errors.filter((issue) => issue.code === 'axis' || issue.code === 'drive' || issue.code === 'mesh')
  if (structural.length) {
    const first = structural[0]
    candidates.push({
      code: 'drive-broken',
      priority: PRIORITY.failed,
      message: first.message,
      hint: first.hint || '把这条传动关系修好，它下游的件都在等它',
      target: listOf(first.parts).join('、'),
    })
  }

  // ---- P3：阻断多少后续 ---------------------------------------------------
  //
  // 「挡着别人最多」的那件先修。当前实现取**未接端口所在模块的成员数**：
  // 一个模块有 20 件而它的接口没接上，比一个 1 件的模块没接上更值得先做。
  if (parts.length) {
    const moduleSize = new Map(listOf(design.modules).map((item) => [item.id, listOf(item.parts).length]))
    const openPorts = listOf(design.ports).filter((port) => !port.mate)
    if (openPorts.length) {
      const ranked = openPorts
        .map((port) => ({ port, weight: moduleSize.get(port.module) || 0 }))
        .sort((a, b) => b.weight - a.weight)
      const worst = ranked[0]
      candidates.push({
        code: 'open-interface',
        priority: worst.weight > 1 ? PRIORITY.blocking : PRIORITY.cheap,
        message: `接口 ${worst.port.id} 还没接上${worst.weight ? `（它所在的模块有 ${worst.weight} 件在等它）` : ''}`,
        hint: `给 ${worst.port.id} 写 mate 指向对侧的端口 id，或者用 draft 把两件的 place/mount 连起来`,
        target: worst.port.id,
      })
    }
  }

  // ---- 外包工单：派出去的活卡在哪 ------------------------------------------
  //
  // 非标零件的正常做法是外包给干净子代理，而不是用 box/cylinder 硬凑。
  // 但「派出去」和「收回来」之间隔着十分钟，中间这块板还在变——
  // 所以工单也要有调度，而且**过期要提前说**，不是等候选交回来才拒收。
  //
  // 排在 P3（卡住后面的工作）：工单没画完，下游那些装配/穿模根本轮不到。
  if (parts.length) {
    const orderList = listOf(design.orders).filter((item) => item && item.id)
    const open = orderList
      .map((order) => ({ order, state: orderProgressOf(order, board.rev, { anchorHash: orderAnchorHash(board, order) }) }))
      .filter((item) => item.state && item.state.status !== 'merged' && item.state.status !== 'rejected')
    if (open.length) {
      // 过期的最优先：它再画下去也合不进去，越拖越浪费。
      const stale = open.find((item) => item.state.stale)
      if (stale) {
        candidates.push({
          code: 'order-stale',
          priority: PRIORITY.blocking,
          message: `外包工单「${stale.state.id}」已过期：它基于 rev ${stale.state.baseRev}，总板现在是 rev ${stale.state.boardRev}`,
          hint: `按当前版重开一单（draft_order action:"draft" id:"${stale.state.id}"，baseRev 会自动取当前版），再让子代理重画。`
            + '**别让它按旧版交回来**——那个坐标合不进去。',
          target: stale.state.id,
        })
      } else {
        // 没过期但材料不全：派出去也画不准，先补齐再派。
        const thin = open.find((item) => item.state.missing.length)
        if (thin) {
          candidates.push({
            code: 'order-incomplete',
            priority: PRIORITY.blocking,
            message: `外包工单「${thin.state.id}」还欠${thin.state.missing.join(' · ')}——现在派出去子代理只能猜`,
            hint: '子代理看不到邻居，只能靠工单给的基准/包络/接口。缺这些它画出来的东西装不进去，'
              + '而回来之后主程序也没有对侧尺寸可对——这一单等于白做。',
            target: thin.state.id,
          })
        } else {
          // 材料齐了、还没交：这是「在等」，不是「该做什么」。
          // 报成 cheap 是因为主代理此刻**能做的只有等待或自己画**，不该去催。
          const waiting = open.find((item) => item.state.status === 'drafted' || item.state.status === 'working')
          if (waiting) {
            candidates.push({
              code: 'order-pending',
              priority: PRIORITY.detail,
              message: `外包工单「${waiting.state.id}」在等子代理交候选（${waiting.state.parts.join('、')}）`,
              hint: '要么等它交回来用 draft_accept 合并，要么先用 box/cylinder 给个占位继续往下画——'
                + '但占位件的尺寸是编的，别把它当成真几何去量。',
              target: waiting.state.id,
            })
          }
          // 已交候选待合并：这是主代理**现在就能做**的一件事，排在 cheap。
          const ready = open.find((item) => item.state.status === 'submitted')
          if (ready) {
            candidates.push({
              code: 'order-ready',
              priority: PRIORITY.cheap,
              message: `外包工单「${ready.state.id}」交了候选，等合并`,
              hint: `draft_accept id:"${ready.state.id}"——合并前先看一眼 design.orders[].candidate 里的实测接口对不对得上。`,
              target: ready.state.id,
            })
          }
        }
      }
    }
  }

  // ---- 义务：由**程序**按交付等级派生并跑检查器，不是等模型自己登记 --------
  //
  // 这一段是「程序负责确定性工作」的落点。模型只要说清 delivery 等级，
  // 「还欠什么」就由程序填：派生义务 → 跑对应检查器 → 只把没结清的挑出来。
  //
  // 上一版把这件事全压在提示词里（「把 error 清到 0」），于是模型得自己记得
  // 去查，而且它查的和程序算的经常不是一回事。现在两者的答案来自同一处。
  const evaluated = parts.length ? evaluateObligations(design, { board, design, report, probe, loadProbe: probe && probe.quantity === 'load-path' ? probe : null }) : null
  const completion = completionOf(design, evaluated && evaluated.results)
  const ready = completion.openList.filter((item) => {
    const deps = listOf(item.dependsOn)
    if (!deps.length) return true
    return deps.every((dep) => {
      const target = completion.openList.find((entry) => entry.id === dep)
      return !target
    })
  })
  for (const item of ready.slice(0, 3)) {
    // 检查器给了 why 就用它——那是「实际查到什么」，比义务标题有用得多。
    const why = item.why ? `：${item.why}` : ''
    const priority =
      item.kind === 'function' || item.statement
        ? item.status === 'failed'
          ? PRIORITY.failed
          : PRIORITY.cheap
        : PRIORITY.cheap
    candidates.push({
      code: 'obligation-open',
      priority: item.status === 'insufficient' ? PRIORITY.cheap : priority,
      message: `还欠：${item.statement}${why}`,
      hint:
        item.status === 'insufficient'
          ? `判不出来，先补数据：${item.why || '缺输入'}。**不要用估计值顶替**`
          : item.checker === 'material'
            ? '给零件写 material（钢/铝/6061/304/竹…）。不写就按钢算，质量为真是假取决于这一句'
            : item.checker === 'partition'
              ? '用 design.modules 把零件分块，每块写 frame（局部基准）'
              : item.checker === 'interface'
                ? '用 design.ports 登记接口并写 mate 指向对侧'
                : item.checker === 'bearing-fix'
                  ? '给轴承加轴向定位：挡圈/端盖/轴肩，或写 design.relations kind:"support"'
                  : '按检查器的读数改，改完这一项会自动重算',
      target: item.id,
    })
  }
  if (completion.sloppy.length) {
    const first = completion.sloppy[0]
    candidates.push({
      code: 'na-without-reason',
      priority: PRIORITY.cheap,
      message: `义务「${first.statement}」标了不适用却没写依据`,
      hint: 'design.obligations 里给它补 naReason（为什么这个任务不需要它），否则它就是「没查」的遮羞布',
      target: first.id,
    })
  }

  // ---- P5：局部细节 -------------------------------------------------------
  //
  // 只有前面全都空了才轮到它，而且**一次只提一件事**。
  const soft = listOf(report.issues).filter((issue) => issue.level !== 'error')
  if (soft.length) {
    const first = soft[0]
    candidates.push({
      code: 'detail',
      priority: PRIORITY.detail,
      message: first.message,
      hint: first.hint || '这一类是「还没细化」，不是「装错了」',
      target: listOf(first.parts).join('、'),
    })
  }

  candidates.sort((a, b) => a.priority - b.priority)

  const phase = phaseOf({ design, probe, parts, report, completion })
  const top = candidates[0] || null

  return {
    ok: true,
    phase,
    phaseLabel: PHASE_LABEL[phase],
    item: top,
    // 队列里还有几件，但不列出来——列三条并列建议等于没建议。
    queued: Math.max(0, candidates.length - 1),
    completion,
    probe,
    // 已经拿到证据的事：这一轮**结清**了什么。和「下一步」一样重要，
    // 因为模型需要知道自己刚做的那件事算不算数。
    done: evidenceDone(design, probe, completion),
    counts: report.counts || {},
    report,
    parts: parts.length,
    roles: roleCounts(parts),
  }
}

/**
 * 阶段视图。只看**已经走到哪儿**，不参与决定下一步。
 *
 * 判定顺序按「越靠前的越根本」：
 *   定构型 → 立结构 → 验动作 → 做现实 → 可交付
 */
function phaseOf(context) {
  const { design, probe, parts, report, completion } = context
  if (!parts.length || designIsEmpty(design)) return 'frame'
  const req = isObj(design.requirements) ? design.requirements : {}

  // 构型阶段：还没分区、或者执行件还没到位。
  if (!listOf(design.modules).length) return 'frame'
  const hasAct = roleCounts(parts).act > 0
  if (!hasAct && req.task !== 'structure') return 'frame'

  // 立结构：有输入、但执行件还没被带动过。
  if (probe && probe.ok) {
    if (probe.status === 'failed' || probe.status === 'insufficient') return 'verify'
  }
  const moved = probe && probe.ok && probe.status === 'passed'
  if (!moved) {
    // 有输入就说明进「验动作」了；没输入还在立结构。
    const hasInput = listOf(req.inputs).length > 0 || parts.some((part) => finite(part.spin))
    return hasInput ? 'verify' : 'build'
  }

  // 动作验过了：看现实化到哪。
  if (completion.level === 'assembly' || completion.level === 'manufacturing') {
    const realizeOpen = completion.openList.some(
      (item) => item.kind === 'realization' || item.kind === 'interface',
    )
    if (realizeOpen) return 'realize'
  }
  if (completion.ratio !== null && completion.ratio >= 1) return 'deliver'
  if (listOf(report.issues).some((issue) => issue.level === 'error')) return 'realize'
  return 'deliver'
}

/** 这一轮拿到了哪些证据。 */
function evidenceDone(design, probe, completion) {
  const out = []
  for (const item of listOf(design && design.evidence)) {
    if (!item || item.status !== 'passed') continue
    out.push(`${item.quantity || item.probe}${item.target ? ` ${item.target}` : ''}：${item.method || '已验'}`)
  }
  if (probe && probe.ok && probe.status === 'passed') {
    out.push(`${probe.target} 相对 ${probe.frame || '世界'} ${probe.actual} ${probe.unit}（符合预期）`)
  }
  for (const item of listOf(design && design.obligations)) {
    if (item && item.status === 'passed') out.push(`义务已结清：${item.statement}`)
  }
  return [...new Set(out)].slice(0, 6)
}

/**
 * 调度结果 → 摘要里那几行。
 *
 * **这几行取代了上一版的「进度：■■■□□□□ （3/7）」和「下一步：…」。**
 *
 * 为什么不能再留进度条：用户明确反对「照着一个阶段数字补越来越不重要的细节」。
 * 一个进度条会让人（和模型）盯着数字，而不是盯着还欠什么。
 * 现在只报：
 *   阶段（视图，不给分母）
 *   结清率（唯一该被当成完成度的数，且分母是当前交付等级要求的那些）
 *   断在哪（第一条）
 *   接下来能怎么试（一条）
 *   已经拿到什么证据
 */
export function nextStepText(step) {
  if (!step || !step.ok) return ''
  const lines = []

  const completion = step.completion || {}
  // 三种情况要说成三句不同的话。混成一句会在**什么都没评估**的时候
  // 显示成「都结清了」——那正是上一版「空板子报可以导出」的同一种错误。
  let count
  if (!completion.level) count = '交付等级还没定，欠什么都无从判断'
  else if (!completion.evaluable) count = `${completion.levelLabel}级还没有可评估的义务`
  else count = `已结清 ${completion.done}/${completion.total} 项（${completion.levelLabel}级要求）`
  lines.push(`阶段：${step.phaseLabel || step.phase} · ${count}`)

  if (step.item) {
    lines.push(`下一步（${PRIORITY_LABEL[step.item.priority] || '—'}）：${step.item.message}`)
    if (step.item.hint) lines.push(`  怎么试：${step.item.hint}`)
  } else if (completion.ratio === 1) {
    lines.push(`下一步：${completion.levelLabel}级要求的都结清了，可以交付；要更严就往上一级细化`)
  } else {
    // 没有待办但也没结清：说明程序还没法评估（缺意图/缺交付等级/缺数据）。
    // 这时**不许说「都做完了」**——那是最坏的一句谎话。
    lines.push('下一步：程序还判不出完整与否——先把设计意图和交付等级登记清楚（draft_design）')
  }
  if (step.queued > 0) lines.push(`  （另有 ${step.queued} 件排在它后面，先别管）`)
  if (step.probe && step.probe.ok) {
    const text = measureText(step.probe)
    if (text) lines.push(text)
  }
  if (step.done && step.done.length) lines.push(`已有证据：${step.done.join('；')}`)
  return lines.join('\n').replace(/\n\n$/, '')
}

/**
 * 「这个板子上哪几件是执行件」——给「从执行端倒推」那一步用。
 *
 * 判据用 role（先看声明的），没有 role 时用形状 + 是否被驱动。
 * 不看名字：名字是随口起的。
 */
export function actuatorOf(board) {
  const parts = listOf(board && board.parts)
  const declared = parts.filter((part) => part.role === 'act')
  if (declared.length) return declared
  const shapes = ['cam', 'geneva', 'ratchet', 'rack', 'link', 'spring']
  const byShape = parts.filter((part) => shapes.includes(part.shape))
  if (byShape.length) return byShape
  // 最后才退回「没被别的件托着、又不是基座」的那一堆里最靠外的。
  return []
}

/** 给人看的一行：这一版有多少件、分了几层。**不带任何进度含义**。 */
export function compositionText(board) {
  const parts = listOf(board && board.parts)
  const roles = roleCounts(parts)
  const bits = []
  for (const key of Object.keys(ROLES)) {
    if (roles[key] > 0) bits.push(`${ROLES[key].label}${roles[key]}`)
  }
  return `${parts.length} 件${bits.length ? `（${bits.join(' ')}）` : ''}`
}

export { labelOf }
