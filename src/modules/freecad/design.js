/**
 * 设计状态：这块板「**应当**做到什么」，以及「凭什么说它做到了」。
 *
 * ## 为什么要有这个模块
 *
 * 上一版的进度是从**板上已经有什么**推出来的（见 assess.js 的 stageOf）：
 * 有回转件就算传动、有螺孔就算现实化、error 清到 0 就算过关。
 * 这套判据对「已经画出来的东西」是有效的，但它有一个结构性盲区——
 *
 *   **一个根本没建出来的机构，不会出现在任何缺陷清单里。**
 *
 * 实测过两次，都是这个盲区：
 *   · 三轴铣床板，分别驱动 X/Y/Z 电机，仿真只报丝杠转动、平移件列表为空，
 *     而进度条报 100%「这版可以导出」。因为板上确实没有零件撞在一起。
 *   · 给底座和两个固定方柱写上「滑台往返 20 mm」，工具照样提示第 7/7 步可导出；
 *     内部电机为空、转动件为空、传动边为空，仍算出 2380.3 rpm。
 *     用户要求的那个执行件，从来没有进入过验收条件。
 *
 * 所以这个模块把判据从「板上有什么」翻转到「用户要什么」：
 *
 *   requirements  要做什么（作用对象 / 输入 / 观测体 / 工况 / 交付等级 / 来源）
 *   modules+ports 分区与接口（哪一块负责什么、接口在哪、谁来对接）
 *   relations     机械关系的**语义**（几何定位 ≠ 自由度 ≠ 运动转换 ≠ 刚性 ≠ 支承）
 *   decisions     已认可的决定与不变量（认可一处布局 ≠ 认可周围全部实现）
 *   obligations   每项功能在当前交付等级还**欠**什么
 *   evidence      一次测量的预期、实测、容差、覆盖区间、方法和原始记录
 *
 * ## 一条不能破的规矩
 *
 * **状态只记「意图」和「证据」，不记坐标。**
 * 坐标是每一版按约束算出来的（core.js 的 place/mount/insert 已经是这样）。
 * 这里要是存了坐标，宿主一挪它就变成谎话——上一版在 applyEdits 里为此专门删过 at。
 *
 * ## 另外一条
 *
 * 用户没说的，一律标 `from:'assumed'`。模型可以自己往下走，但**假设要留痕**：
 * 用户说「这个布局可以」，下一轮必须知道认可的是哪一版、哪几条。见 `decisions`。
 *
 * 单位：毫米、度、rpm、N·m。角度对外用度。
 */

export const DESIGN_SCHEMA = 'draft-design/1'

/**
 * 交付等级。它决定**哪些义务是必须结清的**，不是「做到第几步」。
 *
 * 这三个等级不是说「概念 < 装配 < 制造」谁更高级，而是三种不同的验收面：
 *   concept        只要原理路径通：执行件能被输入带动、分区和接口说得通。
 *                  允许粗支承、允许没有螺钉、允许不查穿模。
 *   assembly       要能装起来：孔位对得上、轴承有轴向定位、有装拆空间。
 *   manufacturing  要能造出来：材料、受力、工艺、公差、外部文件回读。
 *
 * 「阶段只是视图，阶段序号不等于完成率」——这句话落在这里：
 * 一块 concept 级的板子把 concept 的义务全结清了，就是**完成**，
 * 不该因为它没进 manufacturing 就被报成「才走到 2/3」。
 */
export const DELIVERY_LEVELS = {
  concept: {
    key: 'concept',
    label: '构想',
    note: '只要原理通：执行件被输入带动，分区与接口说得通',
    requires: ['motion', 'partition', 'interface'],
  },
  assembly: {
    key: 'assembly',
    label: '装配',
    note: '要能装：孔位对得上、轴承有轴向定位、有装拆空间',
    requires: ['motion', 'partition', 'interface', 'interface-hole', 'bearing-fix', 'assembly-room'],
  },
  manufacturing: {
    key: 'manufacturing',
    label: '制造',
    note: '要能造：材料、受力、工艺、外部回读',
    requires: ['motion', 'partition', 'interface', 'interface-hole', 'bearing-fix', 'assembly-room', 'load-path', 'material'],
  },
}

export const DELIVERY_KEYS = Object.keys(DELIVERY_LEVELS)

/**
 * 任务类型。它决定**哪一类验证有意义**，而不是决定画什么。
 *
 * 同一个「滑台」，写 motion 要量它走多少；写 locate 要查它夹住没有；
 * 写 structure 要查受力路径。三种问法用同一个入口，这是「同一套机制跨类型」的落点。
 */
export const TASK_KINDS = {
  motion: {
    key: 'motion',
    label: '运动机构',
    ask: '要动的是谁、相对谁动、输入是什么、走多远',
    probe: 'motion',
    defaultObservable: 'displacement',
  },
  locate: {
    key: 'locate',
    label: '定位夹持',
    ask: '定位面在哪、夹紧方向、工件被谁顶住',
    probe: 'locate',
    defaultObservable: 'locate',
  },
  manual: {
    key: 'manual',
    label: '手动机构',
    ask: '人怎么用力、把手在哪、机构把力放大到哪',
    probe: 'motion',
    defaultObservable: 'displacement',
  },
  structure: {
    key: 'structure',
    label: '承载结构',
    ask: '载荷从哪来、经哪些件回到机架',
    probe: 'load',
    defaultObservable: 'load-path',
  },
}

export const TASK_KEYS = Object.keys(TASK_KINDS)

/** 关系语义。**同轴只证同轴，传扭需要独立依据**——这几类是分开的，不许互相冒充。 */
export const RELATION_KINDS = {
  locate: { key: 'locate', label: '几何定位', note: '面贴面 / 孔配孔：只说明位置对得上' },
  dof: { key: 'dof', label: '自由度', note: '明确保留或限制的自由度；止转、导向写这个' },
  motion: { key: 'motion', label: '运动转换', note: '转动↔移动（丝杠、齿条、凸轮）' },
  rigid: { key: 'rigid', label: '刚性连接', note: '焊/栓/压/销：两件一起动' },
  support: { key: 'support', label: '支承', note: '轴承受力、机架顶住' },
  contact: { key: 'contact', label: '允许接触', note: '有意贴着，不算穿模' },
}

export const RELATION_KEY_LIST = Object.keys(RELATION_KINDS)

/** 证据状态。`不适用` 必须有任务依据——否则它就是「没查」的遮羞布。 */
export const EVIDENCE_STATUS = {
  pending: '待建',
  insufficient: '证据不足',
  failed: '失败',
  passed: '通过',
  na: '不适用',
}

export const OBLIGATION_STATUS = Object.keys(EVIDENCE_STATUS)

const DOF_NAMES = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz']

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit || 200) : ''
}

function num(value) {
  return typeof value === 'number' && isFinite(value) ? value : undefined
}

function designRound(value, digits) {
  const factor = Math.pow(10, digits === undefined ? 3 : digits)
  return Math.round(value * factor) / factor
}

function cleanId(value) {
  const raw = text(value, 64)
  if (!raw) return ''
  // id 会被当键用、也会被写进 prompt 里的示例，所以只留保守字符。
  return raw.replace(/[^0-9A-Za-z_.\-\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '') || ''
}

function listOf(value) {
  return Array.isArray(value) ? value : []
}

/**
 * 「谁说的」——每一处来源都要能回答这个问题。
 *
 * 这是用户明确要求的两件事之一：「哪些是我说的，哪些是它先假设的，记在板里」。
 * 三条取值：
 *   user      用户说的（引用可追）
 *   model     模型暂定的（用户没否，但也还没认可）
 *   measured  从几何里量出来的事实（不是谁的判断）
 *
 * 模型可以自由地做 model 级的决定往下走——**但一旦用户说了「这个布局可以」，
 * 那一版的不变量就翻成 user，之后谁改都要先问**。见 commitDecision。
 */
export const FROM = { user: 'user', model: 'model', measured: 'measured' }

/**
 * 「量什么」的合法取值。
 *
 * `distance` 和 `displacement` 是同一件事：用户说的是「走了多少毫米」，
 * 提示词里的示例写的是 `displacement`。只认一个就会让另一个静默降级成默认值，
 * 而默认值恰好也是位移 —— 于是**看起来没坏，其实「量什么」被换掉了**
 * （比如写了 `rotation` 打成 `rot`，就变成量位移了）。所以两个都收，统一成 displacement。
 */
export const OBSERVABLE_QUANTITIES = ['displacement', 'distance', 'rotation', 'angle', 'clamp', 'load-path']

/** 归一化的量名：distance → displacement，其余原样。 */
export function observableQuantityOf(value) {
  const raw = text(value, 20)
  if (!OBSERVABLE_QUANTITIES.includes(raw)) return 'displacement'
  return raw === 'distance' ? 'displacement' : raw
}

function fromOf(value) {
  const raw = text(value, 12).toLowerCase()
  return FROM[raw] ? raw : FROM.model
}

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

/**
 * 把这轮请求里的 `design` 补进上一版的设计状态。
 *
 * 语义和 params 一样是 **merge**：
 *   - 没提到的字段接着上一版（用户认可的东西不会因为模型这轮没复述就丢掉）
 *   - 数组按 id 合并（给了同 id 就是改那一条，不是再加一条）
 *   - `remove` 显式删（数组里给 {id, remove:true}）
 *
 * 为什么必须 merge：`decisions` 和 `evidence` 是**累积**的。
 * 模型每一轮只会说这一轮关心的一两条；要是按整体替换，上一轮用户认可的布局
 * 在下一次调用时就被静默清空了，而那正是「保留这个，只改这里」会失效的地方。
 */
export function mergeDesign(previous, patch) {
  const warnings = []
  const base = normalizeDesign(previous, { quiet: true }).design || emptyDesign()
  if (patch === undefined || patch === null) return { ok: true, design: base, warnings }
  if (!isObject(patch)) {
    return { ok: false, error: { code: 'DRAFT_INVALID', field: 'design', message: 'design 必须是对象' } }
  }

  // ---- requirements（浅合并 + 数组按 id 合并）-----------------------------
  if (patch.requirements !== undefined) {
    if (!isObject(patch.requirements)) {
      return { ok: false, error: { code: 'DRAFT_INVALID', field: 'design.requirements', message: 'requirements 必须是对象' } }
    }
    const merged = { ...base.requirements }
    for (const [key, value] of Object.entries(patch.requirements)) {
      if (value === undefined) continue
      if (key === 'inputs' || key === 'observables' || key === 'constraints' || key === 'workpieces') {
        // 和 normalizeDesign 走同一套兜底 id 规则：不写 id 的时候拿 part 认人。
        // 只在这里写一遍「必须带 id」，模型就会在「第一次登记」时成功、
        // 「下一轮补一条」时被静默丢掉。
        merged[key] = mergeList(
          listOf(base.requirements[key]),
          listOf(value),
          `requirements.${key}`,
          undefined,
          key === 'inputs' || key === 'observables' ? 'part' : key === 'workpieces' ? 'label' : null,
          warnings,
        )
        continue
      }
      if (key === 'delivery') {
        const level = text(value, 24).toLowerCase()
        if (!DELIVERY_LEVELS[level]) {
          return {
            ok: false,
            error: {
              code: 'DRAFT_INVALID',
              field: 'design.requirements.delivery',
              message: `交付等级只能是 ${DELIVERY_KEYS.join(' / ')}，收到「${value}」`,
            },
          }
        }
        merged.delivery = level
        continue
      }
      if (key === 'task') {
        const task = text(value, 24).toLowerCase()
        if (!TASK_KINDS[task]) {
          return {
            ok: false,
            error: {
              code: 'DRAFT_INVALID',
              field: 'design.requirements.task',
              message: `任务类型只能是 ${TASK_KEYS.join(' / ')}，收到「${value}」`,
            },
          }
        }
        merged.task = task
        continue
      }
      merged[key] = value
    }
    base.requirements = merged
  }

  // ---- 顶层 inputs / observables：接住，别静默丢掉 -------------------------
  //
  // 这两个数组真正的家在 `requirements` 下面（`requirements.inputs` /
  // `requirements.observables`）——量测、调度都读那里。但**顶层是最自然的写法**：
  // 谁都会先写 `design:{inputs:[…], observables:[…]}`，因为这两个词本身就是
  // 「设计状态」里最像顶层概念的两个。
  //
  // 以前这么写的结果是：`mergeDesign` 只认 requirements 里那份，
  // 顶层这两个键被**静默丢掉**，落盘成空数组，然后 `draft_probe` 回头报
  // 「量不了：没说要量哪一件」——用户明明刚写了要量哪一件。
  // 「程序把你给的东西丢了，再回头报你没给」是这里最坏的一种组合：
  // 人会照着提示去补一条**已经写过**的登记，然后发现还是不行。
  //
  // 现在接住它（append 语义，和 requirements 里那份同一个 mergeList），
  // 并且**说一句**「我把它收下了」——收下不说也不行，用户会以为自己写重了。
  for (const key of ['inputs', 'observables']) {
    if (patch[key] === undefined) continue
    const list = listOf(patch[key])
    if (!list.length) continue
    const merged = mergeList(
      listOf(base.requirements[key]),
      list,
      `requirements.${key}`,
      undefined,
      'part',
      warnings,
    )
    base.requirements[key] = merged
    warnings.push(`design.${key} 收到顶层写法，已并入 design.requirements.${key}（两个位置是同一份）`)
  }

  // ---- modules（按 id）----------------------------------------------------
  if (patch.modules !== undefined) {
    base.modules = mergeList(base.modules, listOf(patch.modules), 'modules', (item) => normalizeModule(item, warnings), 'id', warnings)
  }
  if (patch.ports !== undefined) {
    base.ports = mergeList(base.ports, listOf(patch.ports), 'ports', (item) => normalizePort(item, warnings), 'id', warnings)
  }
  if (patch.relations !== undefined) {
    base.relations = mergeList(base.relations, listOf(patch.relations), 'relations', (item) => normalizeRelation(item, warnings), 'id', warnings)
  }
  if (patch.obligations !== undefined) {
    base.obligations = mergeList(base.obligations, listOf(patch.obligations), 'obligations', (item) => normalizeObligation(item, warnings), 'id', warnings)
  }

  // ---- decisions（**不可被模型静默改写**）----------------------------------
  //
  // 认可过的东西只能由「用户/模型显式改它的 status」来变，不能被 omit 掉。
  // 这里不用 mergeById 的默认行为：一条决定被漏写时应当是「保留」，
  // 而一条决定要撤销必须显式写 status:'superseded' —— 见 mergeDecisions。
  if (patch.decisions !== undefined) {
    base.decisions = mergeDecisions(base.decisions, listOf(patch.decisions), warnings)
  }

  // ---- evidence（只能 append 或按 id 覆盖，不能整体清空）------------------
  if (patch.evidence !== undefined) {
    base.evidence = mergeList(base.evidence, listOf(patch.evidence), 'evidence', (item) => normalizeEvidence(item, warnings), 'id', warnings)
  }
  // 工单：按 id 合并。工单的规则在 orders.js，这里只管「同 id 就是改那一单」。
  //
  // 有一处必须小心：`candidate` 和 `status` 是**子代理交回来的结论**，
  // 主代理下一轮只想改个 bounds 时不该被它重置成「已下单」。
  // 所以这里对已提交/已合并的工单保留 status 与 candidate。
  if (patch.orders !== undefined) {
    const before = base.orders || []
    base.orders = mergeList(before, listOf(patch.orders), 'orders', (item) => (isObject(item) && isObject(item) ? { ...item } : null), 'id', warnings)
    for (const order of base.orders) {
      const old = before.find((item) => item && item.id === order.id)
      if (!old) continue
      const settled = old.status === 'submitted' || old.status === 'merged' || old.status === 'rejected'
      if (settled) {
        order.status = old.status
        if (old.candidate !== undefined) order.candidate = old.candidate
      }
    }
  }

  // ---- 显式的整体清空：必须写明，且要留一条警告 ---------------------------
  if (patch.reset === true) {
    warnings.push('design 已整体清空（reset:true）——认可过的不变量都没了，下一步会重新问一遍')
    return { ok: true, design: emptyDesign(patch.requirements), warnings }
  }

  // 最后统一走一遍 normalizeDesign 保证形状一致。
  //
  // 它的 warnings 必须**并进这一轮的 warnings**，不能丢：mergeDesign 自己那几条
  // （认可条目不变量、数组丢项…）全在这一层产生，而「丢了哪几条」正是
  // 「模型以为登记了、程序其实丢了」的唯一出口。以前这里 return 的是
  // `normalizeDesign(base).design`，警告被静默吞掉 —— 上面 mergeList 报什么都白报。
  const normalized = normalizeDesign(base, { quiet: true })
  for (const item of normalized.warnings || []) if (!warnings.includes(item)) warnings.push(item)
  return { ok: true, design: normalized.design, warnings }
}

/**
 * 决定的合并：**只按显式 status 变化，漏写即保留**。
 *
 * 单独写一个函数而不是复用 mergeById，是因为这里的默认行为必须反过来：
 *   mergeById：没提到 = 不动（这次没提就保留）
 *   这里：    没提到 = 保留，**且不许把 approved 降级**
 *
 * 一条 approved 的决定只有在 patch 里写 status:'superseded'|'rejected' 才失效。
 * 这样「用户认可了布局，模型下一轮只说了一句别的」不会把认可弄丢。
 */
function mergeDecisions(previous, incoming, warnings) {
  const out = listOf(previous).map((item) => ({ ...item }))
  for (const raw of incoming) {
    if (!isObject(raw)) continue
    const id = cleanId(raw.id)
    if (!id) {
      warnings.push('design.decisions 有一条没写 id，已忽略（决定必须能被引用）')
      continue
    }
    const at = out.findIndex((item) => item.id === id)
    const status = text(raw.status, 16).toLowerCase()
    if (raw.remove === true) {
      if (at >= 0) out.splice(at, 1)
      continue
    }
    if (at < 0) {
      const entry = normalizeDecision(raw, warnings)
      if (entry) out.push(entry)
      continue
    }
    const target = out[at]
    const wasApproved = target.status === 'approved'
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || key === 'id') continue
      target[key] = value
    }
    // 降级必须是显式的：想撤销一条认可，只能写 status。
    if (wasApproved && !status) {
      target.status = 'approved'
      if (target.approvedAt === undefined) target.approvedAt = target.approvedAt
    }
    const normalized = normalizeDecision(target, warnings)
    if (normalized) out[at] = normalized
  }
  return out.filter(Boolean)
}

/**
 * 按 id 合并一组数组项。
 *
 * `fallbackId`：没写 id 时拿哪个字段当 id。
 *
 * 为什么需要它：`requirements.inputs` / `requirements.observables` 这两个数组
 * 的「主人」是**零件**，不是记录本身。模型（和用户）天然会写
 * `{part:"滑台", frame:"底座", expect:10}` —— 「量滑台相对底座走 10mm」，
 * 这里面根本没有「这一条观测叫什么名字」这回事。
 *
 * 这里曾经要求必须写 id，没有就 `continue` **静默丢掉**，而且不报警。实测后果：
 *   · 一份写了 observables + inputs 的设计状态，落盘后**两个数组都是空的**；
 *   · `nextStep` 于是报「没说要量哪一件」「板上没有任何输入」；
 *   · 模型照着这个提示去「补」一个它明明已经写过的东西，再写一遍还是不写 id，
 *     再被丢一次——**死循环，而且每一轮都看不出是程序干的**。
 * 缺输入不许判成结论为假；**给了输入却丢掉、再报「你没给」，更坏**：它会让人
 * 以为是自己表达不清楚。
 *
 * 所以：能推的 id 推出来（part → obs/in），推不出来也**不静默丢**，报一条 warning
 * 说明白丢了第几条、为什么。
 */
function mergeById(previous, incoming, normalizeItem, fallbackId) {
  const out = listOf(previous).map((item) => ({ ...item }))
  const dropped = []
  for (let at0 = 0; at0 < incoming.length; at0 += 1) {
    const raw = incoming[at0]
    if (!isObject(raw)) {
      dropped.push(`第 ${at0 + 1} 条不是对象`)
      continue
    }
    // 没有 id 的时候按 fallbackId 指定的字段兜底：这两类数组的 id 就是那一件零件的 id。
    const derived = fallbackId ? cleanId(raw[fallbackId]) : ''
    const id = cleanId(raw.id) || derived
    // **没有 id 也照样往下走**：normalizer 内部还会用序号兜一层（`obs1` / `in1`）。
    // 以前这里在 id 空着时就 continue，于是 normalizer 里那些
    // `cleanId(item.id) || cleanId(item.part) || 'obs'` 的兜底**永远执行不到** ——
    // 兜底写在了走不到的地方，等于没写。
    const at = id ? out.findIndex((item) => item.id === id) : -1
    if (raw.remove === true) {
      if (at >= 0) out.splice(at, 1)
      continue
    }
    const normalized = normalizeItem ? normalizeItem(raw, at0) : { ...raw, id }
    const finalId = id || cleanId(normalized && normalized.id) || ''
    if (!normalized || !finalId) {
      dropped.push(`第 ${at0 + 1} 条既没写 id 也没写 ${fallbackId || '能当 id 的字段'}`)
      continue
    }
    // 兜底出来的 id 要写回去：下一轮 mergeDesign 靠它认人，missing 的话又会重来一遍。
    const patch = { ...normalized }
    if (!cleanId(raw.id)) patch.from = normalized.from || FROM.model
    if (at >= 0) out[at] = { ...out[at], ...patch, id: finalId }
    else out.push({ ...patch, id: finalId })
  }
  return { list: out, dropped }
}

/**
 * `mergeById` 的调用外壳：把「丢了哪几条」变成一条 warning。
 *
 * 一切「程序把用户/模型给的东西丢掉了」的地方都必须走这里，不许静默 continue。
 * 见 mergeById 的长注释：静默丢弃 + 回头报「你没给」是最坏的一种组合。
 */
function mergeList(previous, incoming, label, normalizeItem, fallbackId, warnings) {
  const merged = mergeById(previous, incoming, normalizeItem, fallbackId)
  if (merged.dropped.length && Array.isArray(warnings)) {
    warnings.push(
      `design.${label} 里有 ${merged.dropped.length} 条被忽略（${merged.dropped.slice(0, 3).join('；')}）`,
    )
  }
  return merged.list
}

function normalizeModule(raw, warnings) {
  const id = cleanId(raw.id)
  if (!id) {
    warnings.push('design.modules 有一条没写 id，已忽略')
    return null
  }
  const role = text(raw.role, 12)
  return {
    id,
    label: text(raw.label, 40),
    // 模块靠在哪个层上。空 = 还没分（不是错误，是待定的分区）。
    role: ['shell', 'fix', 'drive', 'act'].includes(role) ? role : '',
    parts: listOf(raw.parts).map((part) => cleanId(part)).filter(Boolean),
    // 这个模块的局部基准：谁给它定位。空 = 它自己就是基准（机架/底座才该为空）。
    frame: cleanId(raw.frame),
    note: text(raw.note, 200),
    from: fromOf(raw.from),
  }
}

function normalizePort(raw, warnings) {
  const id = cleanId(raw.id)
  if (!id) {
    warnings.push('design.ports 有一条没写 id，已忽略')
    return null
  }
  const kind = text(raw.kind, 16)
  return {
    id,
    module: cleanId(raw.module),
    kind: ['bore', 'face', 'end', 'press', 'mount', 'drive', 'locate', 'support'].includes(kind) ? kind : 'face',
    at: Array.isArray(raw.at) && raw.at.length >= 3 ? raw.at.slice(0, 3).map((v) => designRound(num(v) || 0)) : undefined,
    axis: Array.isArray(raw.axis) && raw.axis.length >= 3 ? raw.axis.slice(0, 3).map((v) => designRound(num(v) || 0)) : undefined,
    dia: num(raw.dia),
    // 这个接口能承担什么职能。同轴只给「定位」，传扭要另写一条。
    duty: listOf(raw.duty).map((item) => text(item, 16)).filter(Boolean),
    // 对接的另一头（另一个端口 id）。空 = 还没接上，这是可诊断的状态。
    mate: cleanId(raw.mate),
    from: fromOf(raw.from),
  }
}

function normalizeRelation(raw, warnings) {
  const a = cleanId(raw.a)
  const b = cleanId(raw.b)
  if (!a || !b) {
    warnings.push('design.relations 有一条缺 a 或 b，已忽略')
    return null
  }
  const kind = text(raw.kind, 16).toLowerCase()
  const resolved = RELATION_KINDS[kind] ? kind : 'locate'
  if (kind && !RELATION_KINDS[kind]) {
    warnings.push(`design.relations 有一条 kind「${kind}」不认，按「几何定位」处理`)
  }
  const dof = listOf(raw.dof)
    .map((item) => text(item, 4).toLowerCase())
    .filter((item) => DOF_NAMES.includes(item))
  const axis = text(raw.axis, 4).toLowerCase()
  return {
    // id 可以不写：成对关系天然有 a/b，用它们合成稳定 id。
    id: cleanId(raw.id) || `${resolved}:${a}~${b}`,
    a,
    b,
    kind: resolved,
    // 方向：x/y/z 或自由文本（沿公垂线之类）。运动转换必须给方向，否则量不了。
    axis: ['x', 'y', 'z'].includes(axis) ? axis : '',
    dof,
    // 单位与出处。传扭和定位要在同一条关系上区分清楚，所以有 duty。
    duty: listOf(raw.duty).map((item) => text(item, 16)).filter(Boolean),
    note: text(raw.note, 200),
    from: fromOf(raw.from),
  }
}

function normalizeObligation(raw, warnings) {
  const id = cleanId(raw.id)
  if (!id) {
    warnings.push('design.obligations 有一条没写 id，已忽略')
    return null
  }
  const status = text(raw.status, 16).toLowerCase()
  return {
    id,
    // 一句话说清「还欠什么」。这个是给人看的，别写成编号。
    statement: text(raw.statement, 200) || id,
    kind: ['function', 'interface', 'realization', 'delivery'].includes(text(raw.kind, 16))
      ? text(raw.kind, 16)
      : 'function',
    // 挂在哪个模块/接口上。用于按工位挑义务。
    module: cleanId(raw.module),
    port: cleanId(raw.port),
    // 前置义务：没结清之前这条不该被算成通过。
    dependsOn: listOf(raw.dependsOn).map((item) => cleanId(item)).filter(Boolean),
    // 用哪个检查器验。空 = 还没登记验证方法，那它只能是「待建」。
    checker: text(raw.checker, 40),
    status: OBLIGATION_STATUS.includes(status) ? status : 'pending',
    // 不适用必须给依据，否则它等于「没查」的遮羞布。
    naReason: text(raw.naReason, 200),
    evidence: listOf(raw.evidence).map((item) => cleanId(item)).filter(Boolean),
    // 什么改动会让这条证据失效。
    failsWhen: text(raw.failsWhen, 200),
    from: fromOf(raw.from),
  }
}

function normalizeEvidence(raw, warnings) {
  const id = cleanId(raw.id)
  if (!id) {
    warnings.push('design.evidence 有一条没写 id，已忽略')
    return null
  }
  const status = text(raw.status, 16).toLowerCase()
  const measured = num(raw.measured) !== undefined || raw.measured !== null && isObject(raw.measured)
    ? raw.measured
    : undefined
  return {
    id,
    obligation: cleanId(raw.obligation),
    // 这条证据属于哪一版。过期证据按修订号比对（见 staleEvidence）。
    rev: num(raw.rev),
    // 输入：这一轮给的是什么（电机转速、圈数、载荷）。
    input: isObject(raw.input) ? raw.input : undefined,
    // 测什么、量的是谁相对谁。
    probe: text(raw.probe, 60),
    target: cleanId(raw.target),
    frame: cleanId(raw.frame),
    quantity: text(raw.quantity, 20),
    expected: isObject(raw.expected) ? raw.expected : num(raw.expected) !== undefined ? { value: num(raw.expected) } : undefined,
    measured: isObject(measured) ? measured : num(measured) !== undefined ? { value: num(measured) } : undefined,
    tol: num(raw.tol),
    unit: text(raw.unit, 12) || 'mm',
    // 覆盖区间：只测了一个点的时候这里要说明只测了哪一点。
    cover: isObject(raw.cover) ? raw.cover : undefined,
    method: text(raw.method, 60),
    status: EVIDENCE_STATUS[status] ? status : 'pending',
    why: text(raw.why, 300),
    at: text(raw.at, 40),
    // 原始记录的引用（哪一版、哪个文件、哪次运行）。
    record: text(raw.record, 200),
  }
}

function normalizeDecision(raw, warnings) {
  const id = cleanId(raw.id)
  if (!id) return null
  const status = text(raw.status, 16).toLowerCase()
  const scope = text(raw.scope, 16).toLowerCase()
  return {
    id,
    label: text(raw.label, 200) || id,
    // 这一条是谁说的。approved 的 from 才有意义：模型自己批自己不算数。
    //
    // `source` 是 `from` 的别名。用户原话是「哪些是我说的，哪些是它先假设的」，
    // 而提示词/字段名一直是 `from`——两套词指同一件事，模型写哪个都对。
    // 只认 from 的话，写了 source:'user' 的决定会静默变成 model，
    // 于是「用户说过的话」在右栏和 mergeDecisions 里都降级成模型假设。
    from: fromOf(raw.from || raw.source),
    status: ['proposed', 'approved', 'rejected', 'superseded'].includes(status) ? status : 'proposed',
    scope: ['layout', 'module', 'interface', 'detail'].includes(scope) ? scope : 'layout',
    // 认可时是第几版：之后要能说「第 4 版那会儿你认可的布局」。
    approvedAt: num(raw.approvedAt),
    // 认可之后不许动的东西。写法见 invariantViolations。
    invariants: listOf(raw.invariants).map((item) => text(item, 80)).filter(Boolean),
    note: text(raw.note, 200),
  }
}

/**
 * 定稿归一化：把 merge 之后的整体收拾一遍。
 *
 * 这里做的是**跨字段的一致性**，不是重复校验：
 *   · modules 引用不存在的端口 → 端口留着但标出来（端口比模块先建是正常的）
 *   · 义务引用了不存在的前置 → 前置当作「外部未登记」，不静默删
 *   · 一条 approved 决定必须至少有一条不变量，否则它无从验收
 */
export function normalizeDesign(input, options) {
  const opts = options || {}
  const warnings = []
  const raw = isObject(input) ? input : {}
  if (!isObject(input) && input !== undefined && input !== null && !opts.quiet) {
    warnings.push('design 不是对象，已按空设计状态处理')
  }

  const requirementsRaw = isObject(raw.requirements) ? raw.requirements : {}
  const task = TASK_KINDS[text(requirementsRaw.task, 24).toLowerCase()] ? text(requirementsRaw.task, 24).toLowerCase() : ''
  const delivery = DELIVERY_LEVELS[text(requirementsRaw.delivery, 24).toLowerCase()]
    ? text(requirementsRaw.delivery, 24).toLowerCase()
    : ''
  const requirements = {
    task,
    purpose: text(requirementsRaw.purpose, 300),
    workpieces: mergeList([], listOf(requirementsRaw.workpieces), 'requirements.workpieces', (item) =>
      isObject(item)
        ? { id: cleanId(item.id) || cleanId(item.label) || 'wp', label: text(item.label || item.id, 60), spec: text(item.spec, 60), from: fromOf(item.from) }
        : { id: cleanId(item) || 'wp', label: text(item, 60), from: 'user' },
    null, warnings),
    // inputs / observables 的 id 兜底规则：
    //   · 有 part 就用 part 名 —— 「量滑台」这件事本来就叫滑台，重复登记同一件是**改那一条**，
    //     不是加一条新的。这也正好对上 mergeDesign 的 merge 语义。
    //   · 没有 part 才用 'in'/'obs'，而且要带序号，否则两条无名输入会撞成一个 id 互相覆盖。
    inputs: mergeList([], listOf(requirementsRaw.inputs), 'requirements.inputs', (item, at) => {
      if (!isObject(item)) return null
      const part = cleanId(item.part)
      const id = cleanId(item.id) || part || `in${at + 1}`
      return {
        id,
        // 输入的种类：转动 / 直线 / 力 / 人手。决定 probe 怎么算。
        kind: ['rotation', 'linear', 'force', 'manual'].includes(text(item.kind, 12)) ? text(item.kind, 12) : 'rotation',
        // 输入作用在哪一件上。没有件就没法量——所以这是 probe 的必需项。
        part,
        // 转速 / 线速度 / 力的大小。
        //
        // **`spin` 不许落到 `value` 里**。`spin` 的语义是「转多快」（rpm），
        // `value` 配合 `unit` 才是「转多少 / 走多远」。两者混在一个字段里，
        // 下游 `turnsOf` 看到空 unit 就会把 rpm 当成圈数——
        // 实测差 6 倍，而且量测会报 `failed 实测 0`，看起来像机械问题。
        // 所以 spin 单独存，`turns` 单独存；真正算圈数的是 `turns`。
        value: num(item.value),
        spin: num(item.spin),
        // 「转几圈」——缺它就算不出转角，量测会判 insufficient（不是 0）。
        turns: num(item.turns),
        unit: text(item.unit, 12),
        from: fromOf(item.from),
      }
    }, 'part', warnings),
    observables: mergeList([], listOf(requirementsRaw.observables), 'requirements.observables', (item, at) => {
      if (!isObject(item)) return null
      const part = cleanId(item.part)
      const id = cleanId(item.id) || part || `obs${at + 1}`
      return {
        id,
        label: text(item.label, 60),
        // 要量谁
        part,
        // 相对谁量。空 = 相对世界，那通常没意义——probe 会要求补。
        frame: cleanId(item.frame),
        // 量什么：位移 / 转角 / 夹紧 / 受力路径
        // `distance` 是用户最直白的说法（「走了多少」），等价于 displacement。
        quantity: observableQuantityOf(item.quantity),
        axis: ['x', 'y', 'z'].includes(text(item.axis, 4).toLowerCase()) ? text(item.axis, 4).toLowerCase() : '',
        // 预期值：可以给数，也可以给算式（导程×圈数这种由程序展开，见 expectFromDrive）
        expect: num(item.expect) !== undefined ? designRound(item.expect) : text(item.expect, 60) || undefined,
        tol: num(item.tol) !== undefined ? Math.abs(num(item.tol)) : 0.5,
        unit: text(item.unit, 12) || 'mm',
        from: fromOf(item.from),
      }
    }, 'part', warnings),
    constraints: mergeList([], listOf(requirementsRaw.constraints), 'requirements.constraints', (item, at) => {
      if (!isObject(item)) return null
      return {
        id: cleanId(item.id) || `c${at + 1}`,
        statement: text(item.statement || item.label, 200),
        from: fromOf(item.from),
      }
    }, null, warnings),
    delivery,
    // 来源：哪些是用户说的、哪些是模型先假设的。这一条要能一眼看出来。
    source: {
      user: listOf(requirementsRaw.source && requirementsRaw.source.user).map((item) => text(item, 200)).filter(Boolean),
      assumed: listOf(requirementsRaw.source && requirementsRaw.source.assumed).map((item) => text(item, 200)).filter(Boolean),
    },
  }

  const modules = listOf(raw.modules).map((item) => (isObject(item) ? normalizeModule(item, warnings) : null)).filter(Boolean)
  const ports = listOf(raw.ports).map((item) => (isObject(item) ? normalizePort(item, warnings) : null)).filter(Boolean)
  const relations = listOf(raw.relations).map((item) => (isObject(item) ? normalizeRelation(item, warnings) : null)).filter(Boolean)
  const obligations = listOf(raw.obligations).map((item) => (isObject(item) ? normalizeObligation(item, warnings) : null)).filter(Boolean)
  const evidence = listOf(raw.evidence).map((item) => (isObject(item) ? normalizeEvidence(item, warnings) : null)).filter(Boolean)
  const decisions = listOf(raw.decisions).map((item) => (isObject(item) ? normalizeDecision(item, warnings) : null)).filter(Boolean)

  // 工单（外包给子代理的非标零件）。
  //
  // 这里**只做形状保持**：把上一轮存下的工单原样带过去，不在这里重新校验
  // 语义。理由和「同一个判断不许写两份」一样——工单的规则（点名哪几件、
  // 包络多大、候选过期与否）全在 orders.js，这里再写一遍就会有一份先过时。
  //
  // 但也不许整个丢掉：它记着 `baseRev`，那是「过期候选不得覆盖总板」
  // 唯一的依据。丢了它，下一次合并就永远判不出过期。
  const orders = listOf(raw.orders)
    .filter((item) => isObject(item) && cleanId(item.id))
    .map((item) => ({ ...item, id: cleanId(item.id) }))

  // 认可一条决定却不给不变量 = 这条认可无从验收（改了也没人知道）。
  // 不报错（用户可能就是先说一句「可以」），但要在摘要里点出来，让模型补。
  for (const decision of decisions) {
    if (decision.status === 'approved' && decision.invariants.length === 0) {
      warnings.push(`决定「${decision.label}」标了 approved 却没给 invariants，改坏了也检测不出来`)
    }
  }

  const design = {
    schema: DESIGN_SCHEMA,
    requirements,
    modules,
    ports,
    relations,
    decisions,
    obligations,
    evidence,
    // 外包工单：非标零件交给干净的子代理去画，回来按 baseRev 判过期。
    orders,
    // 工作流的书签：上一轮说到哪、下一项待解问题是什么。
    // 这是「关闭重开还能继续」的锚点，不是进度条。
    focus: isObject(raw.focus)
      ? {
          obligation: cleanId(raw.focus.obligation),
          port: cleanId(raw.focus.port),
          module: cleanId(raw.focus.module),
          note: text(raw.focus.note, 200),
          at: text(raw.focus.at, 40),
        }
      : {},
  }

  return { ok: true, design, warnings }
}

export function emptyDesign(requirements) {
  return normalizeDesign({
    requirements: isObject(requirements) ? requirements : {},
    modules: [],
    ports: [],
    relations: [],
    decisions: [],
    obligations: [],
    evidence: [],
    focus: {},
  }).design
}

/** 设计状态是不是「还没开始」：规划阶段全靠它决定要不要先问意图。 */
export function designIsEmpty(design) {
  if (!isObject(design)) return true
  const req = design.requirements || {}
  return (
    !req.task &&
    !req.purpose &&
    listOf(req.workpieces).length === 0 &&
    listOf(req.inputs).length === 0 &&
    listOf(req.observables).length === 0 &&
    listOf(design.modules).length === 0 &&
    listOf(design.obligations).length === 0 &&
    listOf(design.decisions).length === 0
    // 工单也算「说过要做什么」：一块只登记了 `orders` 的板不是空板——
    // 它已经明确说了「这几件要外包，别用 box 硬凑」。
    && listOf(design.orders).length === 0
  )
}

// ---------------------------------------------------------------------------
// 不变量：认可过的构型被改坏了没有
// ---------------------------------------------------------------------------

/**
 * 不变量写法（`decisions[].invariants`）：
 *
 *   part:p12                p12 还在，且位置/形状/尺寸都没变
 *   part:p12@at            只锁位置（允许改尺寸）
 *   part:p12@shape         只锁形状与尺寸（允许挪）
 *   link:p1~p2             这两件的关系还在
 *   module:upper           upper 这个模块的成员没变
 *   count:act>=1           执行层至少还有 1 件
 *
 * 为什么要这个粒度：用户说「保留这个，只改这里」时，
 * 他要保住的往往**只是位置**（「刀就在这个角上」），并不反对把那把刀换大一号。
 * 一刀切成「要么全锁要么全放」会逼用户每次都说清楚，那正是要消掉的负担。
 */
export function invariantViolations(previous, next, decisions, options) {
  const opts = options || {}
  const violations = []
  const list = listOf(decisions).filter((item) => item && item.status === 'approved')
  if (!list.length || !previous || !next) return violations

  const before = indexBoard(previous)
  const after = indexBoard(next)

  const push = (decision, invariant, message, hint) => {
    violations.push({
      decision: decision.id,
      decisionLabel: decision.label,
      invariant,
      // 严重度：用户认可的构型被破坏，优先级高于任何功能缺口。
      level: 'error',
      message,
      hint,
    })
  }

  for (const decision of list) {
    for (const invariant of listOf(decision.invariants)) {
      const raw = text(invariant, 80)
      if (!raw) continue
      const [head, ...tail] = raw.split('@')
      const selector = head.trim()
      const field = tail.join('@').trim()

      if (selector.startsWith('part:')) {
        const id = cleanId(selector.slice(5))
        const was = before.parts.get(id)
        const now = after.parts.get(id)
        if (!was) continue // 上一版就没有：这条不变量本来就空着
        if (!now) {
          push(decision, raw, `${id} 被删掉了，而它是你认可过的构型的一部分`, `把 ${id} 加回来，或者显式撤销决定 ${decision.id}`)
          continue
        }
        if (field === 'at' || field === '') {
          const moved = designDistance(was.at, now.at)
          if (moved > (opts.moveTol || 0.01)) {
            push(
              decision,
              raw,
              `${id} 挪了 ${designRound(moved, 2)} mm（${pointText(was.at)} → ${pointText(now.at)}），这是认可过的位置`,
              `把它放回原处；真要挪，先撤销决定 ${decision.id} 或改它的 invariants`,
            )
          }
        }
        if (field === 'shape' || field === '') {
          if (was.shape !== now.shape) {
            push(decision, raw, `${id} 的形状从 ${was.shape} 改成了 ${now.shape}`, `改回 ${was.shape}`)
          } else if (designDistance(was.extent, now.extent) > 0.01) {
            push(
              decision,
              raw,
              `${id} 的尺寸从 ${designDimsText(was)} 改成了 ${designDimsText(now)}`,
              '尺寸只在下一轮的细化里改；要改先撤销这条认可',
            )
          }
        }
        continue
      }

      if (selector.startsWith('link:')) {
        const pair = selector.slice(5).split('~')
        const a = cleanId(pair[0])
        const b = cleanId(pair[1])
        if (!a || !b) continue
        const had = hasLink(before.links, a, b)
        const has = hasLink(after.links, a, b)
        if (had && !has) {
          push(decision, raw, `${a} 和 ${b} 之间的关系被拆掉了`, `把 links 里 ${a}–${b} 那条加回来`)
        }
        continue
      }

      if (selector.startsWith('module:')) {
        const id = cleanId(selector.slice(7))
        const was = listOf(previous.design && previous.design.modules).find((item) => item.id === id)
        const now = listOf(next.design && next.design.modules).find((item) => item.id === id)
        if (!was) continue
        if (!now) {
          push(decision, raw, `模块「${was.label || id}」被删掉了`, `加回来，或者撤销决定 ${decision.id}`)
          continue
        }
        const lost = listOf(was.parts).filter((part) => !listOf(now.parts).includes(part))
        if (lost.length) {
          push(decision, raw, `模块「${was.label || id}」少了 ${lost.join('、')}`, '这些件是认可过的分区的一部分')
        }
        continue
      }

      if (selector.startsWith('count:')) {
        const match = /^count:(\w+)\s*(>=|<=|=)\s*(\d+)$/.exec(selector)
        if (!match) continue
        const roleKey = match[1]
        const op = match[2]
        const want = Number(match[3])
        const got = listOf(next.parts).filter((part) => part.role === roleKey).length
        const ok = op === '>=' ? got >= want : op === '<=' ? got <= want : got === want
        if (!ok) {
          push(decision, raw, `${roleKey} 层的件数从约定「${op}${want}」变成了 ${got}`, '把这一层补回来，或者改这条不变量')
        }
        continue
      }
    }
  }
  return violations
}

function indexBoard(board) {
  const parts = new Map()
  for (const part of listOf(board && board.parts)) {
    if (!part || !part.id) continue
    parts.set(part.id, part)
  }
  return { parts, links: listOf(board && board.links) }
}

function hasLink(links, a, b) {
  for (const link of listOf(links)) {
    if (!link) continue
    const left = String(link.a || '')
    const right = String(link.b || '')
    if ((left === a && right === b) || (left === b && right === a)) return true
  }
  return false
}

function designDistance(a, b) {
  const left = Array.isArray(a) ? a : [0, 0, 0]
  const right = Array.isArray(b) ? b : [0, 0, 0]
  return Math.hypot((left[0] || 0) - (right[0] || 0), (left[1] || 0) - (right[1] || 0), (left[2] || 0) - (right[2] || 0))
}

function pointText(at) {
  if (!Array.isArray(at)) return '(?)'
  return `(${at.map((value) => designRound(value, 1)).join(',')})`
}

/**
 * 尺寸 → `[80,60,10]`。
 *
 * 名字刻意避开 `dimsText`：core.js 已经导出了一个同名函数，而 design.js 会和 core.js
 * 拼进同一作用域（见 build.mjs）。两个同名声明**不报错**、后一个静默覆盖前一个，
 * 这种 bug 只在某些提示语里显形，极难定位。加前缀是这一带的统一做法。
 */
function designDimsText(part) {
  const dims = Array.isArray(part && part.dims) ? part.dims : []
  return `[${dims.map((value) => designRound(value, 1)).join(',')}]`
}

/** 把模型漏写的不变量补成具体字符串（给「认可」这一步用）。 */
export function invariantsFor(scope, board, hint) {
  const parts = listOf(board && board.parts)
  const at = hint && hint.part
  if (scope === 'layout') {
    // 布局级认可：把这一版**所有零件的当前位置**记成不变量。
    // 「这个布局可以，接着细化」说的就是这件事——细化不该把东西搬走。
    return parts.map((part) => `part:${part.id}@at`)
  }
  if (scope === 'module') {
    const module = listOf(board && board.design && board.design.modules).find((item) => item.id === (hint && hint.module))
    return module ? [`module:${module.id}`] : []
  }
  if (scope === 'interface') {
    return at ? [`part:${at}@shape`] : []
  }
  return at ? [`part:${at}`] : []
}
