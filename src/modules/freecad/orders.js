/**
 * 非标零件的外包：**工单**（work order）。
 *
 * ## 为什么需要这一层
 *
 * 一块真板子上总有几个零件不属于这套形状库：螺旋叶片、异形机架、
 * 铸造件、客户给的 STEP。用 `box`/`cylinder` 硬凑出来的是**假几何**：
 * 它看起来像，但尺寸是编的，下游所有量测、装配序列、穿模检查
 * 都建立在那个编出来的数上。
 *
 * 所以这几件要外包出去：**另起一个干净的子会话**（上下文里没有这块板、
 * 没有一堆无关的零件表），只拿着它需要的东西去画，回来交一个候选。
 *
 * ## 为什么会乱的三个地方（这才是这个模块的全部内容）
 *
 * 1. **子代理会看到太多东西。** 把整块 164 件的板塞进它的上下文，
 *    它会花时间理解无关的 160 件，然后按自己的理解重画整体。
 *    所以工单只带：这件要干什么、局部基准是谁、和谁对接（接口）、
 *    它必须落在多大的包络里、以及验收项。
 *
 * 2. **子代理回来的时候，总板可能已经变了。** 它画了十分钟，
 *    主代理在这十分钟里又加了三个零件、挪了基准。它交回来的候选
 *    是按**十版本前那个世界**画的——直接合并进去，基准就错位了。
 *    这是「过期候选不得覆盖总板」的字面意思。
 *    → 工单记 `baseRev`，回读时**必须**对得上，否则拒绝合并并说明原因。
 *
 * 3. **候选和总板会互相覆盖。** 主代理在等它的十分钟里也可能自己画了那一件。
 *    → 回读不是「覆盖」，是**合并一件**：只把工单点名的那几件写回总板，
 *      其余一律不碰；总板上已有同名件时按 operationId 判定是新是旧。
 *
 * ## 工单存在哪
 *
 * 存在**总板的 design.orders 里**，不在子代理自己的文件夹里。
 * 理由和「一个对话一块板」一样：主代理要能 `draft_peek` 回读整队人的进度，
 * 用户右栏看到的也必须是同一块板。子代理自己的板是临时的草稿纸。
 */

const ORDER_SCHEMA = 'draft-order/1'

/**
 * 工单状态。和 evidence 一样：缺输入是 `insufficient`，不是 `failed`。
 *
 * **存英文 key，只在展示时翻译。** 这一条踩过：第一版把中文字面值
 * （'已下单'）直接存进板里，而 `ORDER_STATUS[order.status]` 是拿英文 key 查的——
 * 于是每一张工单的状态都显示成 `undefined`，而板里的值看着"挺对"，
 * 谁也不觉得是 bug。存 key、显示时查表，是唯一不会分家的一种。
 */
export const ORDER_STATUS = {
  drafted: '已下单',
  working: '在画',
  submitted: '已交候选',
  merged: '已合并',
  rejected: '已拒收',
  stale: '已过期',
}

/** 状态值归一：收英文 key，也收中文标签（老板/模型手写），不认识就是 drafted。 */
export function orderStatusOf(value) {
  const raw = textOf(value, 16)
  if (ORDER_STATUS[raw]) return raw
  for (const [key, label] of Object.entries(ORDER_STATUS)) if (label === raw) return key
  return 'drafted'
}

/** 候选被拒的原因。每一条都对应一种真实会发生的错。 */
export const REJECT_REASON = {
  'no-base-rev': '没说清是基于哪一版的（baseRev）',
  'stale-base': '总板已经往前走了，这份候选是按旧版画的',
  'stale-order': '工单已经结过了（merged / rejected），不再重复收',
  'unknown-part': '候选里有工单没点名的零件',
  'missing-part': '工单点名的零件没交回来',
  'no-interface': '没交回接口尺寸，主程序没法对接',
  'envelope-exceeded': '交回来的包络超出工单给的范围',
}

const isObj = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const textOf = (value, limit) => (typeof value === 'string' ? value.trim().slice(0, limit || 200) : '')
const numOf = (value) => (typeof value === 'number' && isFinite(value) ? value : undefined)
const listOf = (value) => (Array.isArray(value) ? value : [])

function idOf(value) {
  const raw = textOf(value, 64)
  if (!raw) return ''
  return raw.replace(/[^0-9A-Za-z_.\-\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '')
}

/** 三向尺寸：给两个数就当它是 [x, y]，第三维留空（由程序按形状补）。 */
function sizeOf(value) {
  if (!Array.isArray(value)) return []
  return value
    .slice(0, 3)
    .map((item) => (typeof item === 'number' && isFinite(item) && item > 0 ? Math.round(item * 1000) / 1000 : null))
}

/**
 * 工单局部锚点哈希：只看工单依赖的局部基准件 `frame` 与接口对侧件 `ports[].mate` 的几何位姿。
 *
 * 只要这些锚点没变，总板上其它无关模块的 rev 推进就不会误杀并行工单。
 */
export function orderAnchorHash(board, order) {
  if (!isObj(order)) return ''
  const ids = new Set()
  const frameId = idOf(order.frame)
  if (frameId) ids.add(frameId)
  for (const port of listOf(order.ports)) {
    if (!isObj(port)) continue
    const mateRaw = textOf(port.mate, 80)
    if (!mateRaw) continue
    const slash = mateRaw.indexOf('/')
    const matePart = idOf(slash >= 0 ? mateRaw.slice(0, slash) : mateRaw)
    if (matePart) ids.add(matePart)
  }
  if (!ids.size) return ''
  const partsById = new Map()
  for (const part of listOf(board && board.parts)) {
    if (isObj(part) && part.id) partsById.set(part.id, part)
  }
  const snapshot = [...ids].sort().map((id) => {
    const part = partsById.get(id)
    if (!part) return { id, missing: true }
    return {
      id,
      shape: part.shape || '',
      dims: Array.isArray(part.dims) ? part.dims : [],
      at: Array.isArray(part.at) ? part.at : [],
      rot: Array.isArray(part.rot) ? part.rot : [],
    }
  })
  const text = JSON.stringify(snapshot)
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + (i & 255)
    h2 = Math.imul(h2, 0x01000193)
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')
}

function isStaleRev(order, baseRev, currentRev, anchorHash) {
  if (currentRev === null || baseRev === null || baseRev === currentRev) return false
  if (order && order.anchorHash && anchorHash && order.anchorHash === anchorHash) return false
  return true
}

/**
 * 开一张工单。**不画零件，只把话说到位上。**
 *
 * @param {object} raw
 * @returns {{ok:boolean, order?:object, error?:object}}
 */
export function draftOrder(raw) {
  const input = isObj(raw) ? raw : {}
  const id = idOf(input.id)
  if (!id) {
    return {
      ok: false,
      error: { code: 'DRAFT_INVALID', field: 'orders[].id', message: '工单要有个 id（比如 impeller、frame-casting）' },
    }
  }
  const parts = listOf(input.parts).map((item) => idOf(item)).filter(Boolean)
  if (!parts.length) {
    return {
      ok: false,
      error: {
        code: 'DRAFT_INVALID',
        field: 'orders[].parts',
        message: '工单要点名它负责**哪几件**（parts）。不点名就不知道回来的是哪一件，合并时只能整块覆盖',
      },
    }
  }
  // 基准件：这件零件靠谁定位。不给就说明「它自己是基准」，那通常意味着
  // 子代理要自己定一个绝对位置——而绝对位置是主代理的世界坐标，它看不到。
  const frame = idOf(input.frame)
  // 包络：子代理必须在多大的盒子里画完。不给就等于允许它画出界，
  // 而它看不到邻居，画多大都没人拦。
  const bounds = sizeOf(input.bounds)
  if (bounds.length && bounds.some((item) => item === null || item === undefined)) {
    return {
      ok: false,
      error: { code: 'DRAFT_INVALID', field: 'orders[].bounds', message: '包络 bounds 是三个正数 [x,y,z]，收到 ' + JSON.stringify(input.bounds) },
    }
  }
  // 接口：这件和谁怎么对接。主程序回读后靠它把候选挪到正确位置——
  // 只给尺寸不给接口，回来的是一个孤零零的零件，装不到机器上。
  const ports = listOf(input.ports)
    .map((item) => {
      if (!isObj(item)) return null
      const portId = idOf(item.id)
      if (!portId) return null
      return {
        id: portId,
        // 对接的总板上的哪一件 / 哪个面 / 哪个孔。这是**唯一**允许跨世界的引用。
        mate: textOf(item.mate, 80),
        at: Array.isArray(item.at) ? item.at.slice(0, 3).map((v) => numOf(v)) : [],
        // 接口的配合尺寸：轴径 / 孔距 / 螺栓规格。主程序回读后拿它对总板上的配对件。
        spec: textOf(item.spec, 40),
        note: textOf(item.note, 120),
      }
    })
    .filter(Boolean)
  // 验收项：回来之后主程序要能**独立**判断它做没做到。
  // 「好看」「合理」不是验收项，「外径 ≤ 120」才是。
  const checks = listOf(input.checks)
    .map((item) => {
      if (typeof item === 'string') return { statement: textOf(item, 200) }
      if (!isObj(item)) return null
      return {
        statement: textOf(item.statement || item.label, 200),
        // 数值型的验收项要能机检：量哪件、量什么、上限多少。
        part: idOf(item.part),
        quantity: textOf(item.quantity, 40),
        max: numOf(item.max),
        min: numOf(item.min),
        tol: numOf(item.tol),
      }
    })
    .filter((item) => item && item.statement)

  return {
    ok: true,
    order: {
      schema: ORDER_SCHEMA,
      id,
      status: 'drafted',
      // 这一单是基于**哪一版**开出来的。子代理交回来时对不上就是过期的。
      baseRev: Number.isInteger(input.baseRev) ? input.baseRev : null,
      anchorHash: textOf(input.anchorHash, 64),
      parts,
      // 局部基准：这件零件相对谁定位。空 = 它自己就是基准（很少见，要问）。
      frame,
      // 它要在多大的盒子里画完。
      bounds,
      // 和谁对接。
      ports,
      // 验收项。
      checks,
      // 子代理拿到的**全部**上下文就是这些——不是整块板。
      brief: textOf(input.brief, 600),
      // 外包给它时允许用的工具名。默认只有画图那两件：
      // 不给它 draft_export / draft_import / draft_animate，它就没法把时间花在别的事上。
      tools: listOf(input.tools).map((item) => textOf(item, 40)).filter(Boolean),
      // 审核通过后按 operationId 认人：同一个 id 的候选再交一次算「改」，不算「又一件」。
      operationId: idOf(input.operationId) || '',
      at: textOf(input.at, 40),
      // 交回来的东西。空的 = 还没交。
      candidate: null,
    },
  }
}

/** 一份刚开的工单该怎么写进板里：按 id 合并，同 id 就是改那一单。 */
export function mergeOrder(previous, incoming) {
  const before = listOf(previous).filter(isObj)
  const draft = draftOrder(incoming)
  if (!draft.ok) return draft
  const out = before.map((item) => ({ ...item }))
  const at = out.findIndex((item) => item.id === draft.order.id)
  if (at >= 0) {
    // 已合并/已拒收的工单不许被静默重置回「已下单」：那会把它的结论抹掉。
    const status = out[at].status
    if (status === 'merged' || status === 'rejected') {
      out[at] = { ...out[at], ...draft.order, status }
      return { ok: true, order: out[at], orders: out }
    }
    out[at] = { ...out[at], ...draft.order }
    return { ok: true, order: out[at], orders: out }
  }
  out.push(draft.order)
  return { ok: true, order: draft.order, orders: out }
}

/**
 * 子代理交候选。
 *
 * 这一步**只做校验，不写总板**——写总板是 `acceptCandidate` 的事。
 * 分开的理由：主代理要能先看一眼（「它画的这个能用吗」），
 * 而不是交上来就直接覆盖。
 */
export function proposeCandidate(order, raw, context) {
  const opts = isObj(context) ? context : {}
  const currentRev = Number.isInteger(opts.boardRev) ? opts.boardRev : null
  const input = isObj(raw) ? raw : {}
  const reject = (code, detail) => ({ ok: false, reason: code, message: REJECT_REASON[code], detail: detail || '' })

  if (!isObj(order)) return reject('unknown-part', '工单不存在')
  if (orderStatusOf(order.status) === 'merged' || orderStatusOf(order.status) === 'rejected') {
    return reject('stale-order', `这一单已经是「${ORDER_STATUS[orderStatusOf(order.status)]}」了`)
  }
  // ---- 过期判定：这是整个协议的核心 --------------------------------------
  //
  // 子代理画了十分钟，主代理在这十分钟里可能又改了三版。
  // 它交回来的坐标是**十版前那个世界**里的坐标——合并进去基准就错位了。
  // 所以 baseRev 必须对得上当前 rev，对不上就拒收，并说清差了多少。
  const baseRev = Number.isInteger(input.baseRev) ? input.baseRev : null
  if (baseRev === null) {
    return reject('no-base-rev', '候选里要写 baseRev（你是基于哪一版画的），否则没法判断过期')
  }
  if (isStaleRev(order, baseRev, currentRev, opts.anchorHash)) {
    return reject('stale-base', `候选基于 rev ${baseRev}，总板已经是 rev ${currentRev}`)
  }

  // ---- 只收工单点名的那几件 --------------------------------------------
  //
  // 「顺手也把旁边那件改了一下」是最常见的污染源：子代理看不到整体，
  // 它改的旁边那件往往和总板上别人刚改的冲突。
  const declared = new Set(listOf(order.parts))
  const reported = {}
  for (const item of listOf(input.parts)) {
    if (!isObj(item)) continue
    const partId = idOf(item.id)
    if (!partId) continue
    if (!declared.has(partId)) {
      return reject('unknown-part', `工单只点了 ${[...declared].join('、')}，候选里有 ${partId}`)
    }
    reported[partId] = item
  }
  const missing = [...declared].filter((partId) => !reported[partId])
  if (missing.length) return reject('missing-part', `没交回来：${missing.join('、')}`)

  // ---- 接口必须交回来 ----------------------------------------------------
  //
  // 光给零件不给接口，主程序只知道「有个零件」，不知道它该装到哪。
  // 那这一单就白做了——尺寸对不上，装进去就撞。
  const ports = listOf(input.ports)
    .map((item) => {
      if (!isObj(item)) return null
      const portId = idOf(item.id)
      if (!portId) return null
      // `mate` 必须留着：它是「这个接口插到总板上的哪一件」。
      // 以前只留了 id/at/actual/axis，于是合并那一步拿不到 mate，
      // 关系一条都写不进去——候选合并了、接口丢了，等于这单白做。
      return {
        id: portId,
        part: idOf(item.part) || '',
        mate: idOf(item.mate) || '',
        at: Array.isArray(item.at) ? item.at.slice(0, 3).map((v) => numOf(v)) : [],
        // 实测的配合尺寸（不是工单里要求的，是它真的做出来的）。
        actual: textOf(item.actual || item.spec, 40),
        axis: ['x', 'y', 'z'].includes(textOf(item.axis, 4).toLowerCase()) ? textOf(item.axis, 4).toLowerCase() : '',
      }
    })
    .filter(Boolean)
  const wantedPorts = listOf(order.ports).map((item) => item.id)
  if (wantedPorts.length) {
    const got = new Set(ports.map((item) => item.id))
    const lost = wantedPorts.filter((id) => !got.has(id))
    if (lost.length) return reject('no-interface', `工单要的接口没交回：${lost.join('、')}`)
  }

  // ---- 包络不能超 --------------------------------------------------------
  //
  // 子代理看不到邻居，它不知道「画大一点会撞到隔壁的立柱」。
  // 工单给的 bounds 就是**唯一**的边界，超了必须拒收而不是硬塞进去。
  const bounds = sizeOf(input.bounds)
  if (listOf(order.bounds).length && bounds.length) {
    const over = []
    const want = listOf(order.bounds)
    for (let i = 0; i < Math.min(want.length, bounds.length); i += 1) {
      if (typeof want[i] === 'number' && typeof bounds[i] === 'number' && bounds[i] > want[i] + 1e-6) {
        over.push(`${'xyz'[i]} ${bounds[i]} > ${want[i]}`)
      }
    }
    if (over.length) return reject('envelope-exceeded', over.join('，'))
  }

  return {
    ok: true,
    candidate: {
      baseRev,
      operationId: idOf(input.operationId) || order.operationId || '',
      parts: listOf(order.parts).map((partId) => ({ ...reported[partId], id: partId })),
      ports,
      bounds,
      // 「我是怎么画的、靠什么保证的」——主代理回读时要能看懂，而不是照单全收。
      notes: listOf(input.notes).map((item) => textOf(item, 200)).filter(Boolean),
      warnings: listOf(input.warnings).map((item) => textOf(item, 200)).filter(Boolean),
      at: textOf(input.at, 40),
    },
  }
}

/**
 * 把候选写回总板。**这是唯一会动总板的一步。**
 *
 * 只做三件事：
 *   1. 该工单点名的零件，按 id 写进 parts（同名改，不同名加）
 *   2. 接口记进 design.relations（kind:'locate'，from:'measured'——那是子代理量出来的）
 *   3. 工单标 merged，附上它交回的实测值
 *
 * 其余一律不碰：总板上别的零件、别的决定、别的义务，一个字段都不动。
 * 「过期候选不得覆盖总板」在这里落地成**先检查再合**，而不是「合完再后悔」。
 */
export function acceptCandidate(spec, orderId, candidate, context) {
  const opts = isObj(context) ? context : {}
  const currentRev = Number.isInteger(opts.boardRev) ? opts.boardRev : null
  if (!isObj(candidate)) {
    return { ok: false, error: { code: 'DRAFT_INVALID', field: 'candidate', message: '没有候选可合并' } }
  }
  // ---- 先看工单结没结过 --------------------------------------------------
  //
  // 顺序很重要：**这一条必须排在过期检查之前**。
  // 反过来的话，对一张已经合并完的工单再合并一次，报出来的是
  // 「候选基于 rev 0，总板已经是 rev 1」——听起来像坐标过期，
  // 于是主代理会去重开一单，而实际上这单早就画完合进去了。
  // 报错要报**真正的原因**，不然照着改也是白改。
  const order = listOf(spec && spec.design && spec.design.orders).find((item) => isObj(item) && item.id === orderId)
  if (order) {
    const status = orderStatusOf(order.status)
    if (status === 'merged') {
      return {
        ok: false,
        error: {
          code: 'DRAFT_ORDER_SETTLED',
          field: 'id',
          message: `工单「${orderId}」已经合并过了（rev ${order.mergedRev || '?'}）。`
            + '要再改这件，直接 draft 改就行；要重画就重开一单（新 id 或 operationId 不同）。',
        },
      }
    }
    if (status === 'rejected') {
      return {
        ok: false,
        error: {
          code: 'DRAFT_ORDER_SETTLED',
          field: 'id',
          message: `工单「${orderId}」已拒收${order.rejectReason ? `（${order.rejectReason}）` : ''}。要重画就重开一单。`,
        },
      }
    }
  }
  if (isStaleRev(order, Number.isInteger(candidate.baseRev) ? candidate.baseRev : null, currentRev, opts.anchorHash)) {
    return {
      ok: false,
      error: {
        code: 'DRAFT_STALE',
        field: 'candidate.baseRev',
        message: `这份候选基于 rev ${candidate.baseRev}，总板已经是 rev ${currentRev}——不许拿旧世界的坐标覆盖现在的板。重开一单（baseRev:${currentRev}）再画。`,
      },
    }
  }
  const next = isObj(spec) ? { ...spec } : {}
  next.parts = listOf(spec && spec.parts).map((item) => ({ ...item }))
  const byId = new Map(next.parts.map((item, index) => [item.id, index]))
  const added = []
  const updated = []
  for (const item of listOf(candidate.parts)) {
    const partId = idOf(item && item.id)
    if (!partId) continue
    const clean = { ...item, id: partId }
    // 子代理交回的是**它那个世界**里的坐标。工单给了局部基准 frame，
    // 坐标就该相对 frame 表达；这里原样写进去，由 normalize 的约束求解去落位。
    if (byId.has(partId)) {
      next.parts[byId.get(partId)] = clean
      updated.push(partId)
    } else {
      byId.set(partId, next.parts.length)
      next.parts.push(clean)
      added.push(partId)
    }
  }
  // 接口记成关系：这是「这件和总板上那件怎么对上」的唯一凭据。
  const relations = listOf(spec && spec.design && spec.design.relations).map((item) => ({ ...item }))
  const candPartIds = new Set(listOf(candidate.parts).map((item) => idOf(item && item.id)).filter(Boolean))
  for (const port of listOf(candidate.ports)) {
    const mate = port && port.mate ? idOf(port.mate) : ''
    // 只在接口指名了总板上的对侧件时才记关系；不指名就是个孤立接口，记了也没用。
    if (!mate) continue
    const targetIds = port && port.part && candPartIds.has(port.part) ? [port.part] : [...candPartIds]
    for (const partId of targetIds) {
      const id = `locate:${partId}~${mate}`
      if (relations.some((item) => item && item.id === id)) continue
      relations.push({
        id,
        a: partId,
        b: mate,
        kind: 'locate',
        axis: (port && port.axis) || '',
        dof: [],
        duty: [],
        note: textOf(port.actual || port.id, 120),
        // measured：这条是**量出来的**，不是谁决定的。
        from: 'measured',
      })
    }
  }
  // 工单结掉，附上候选——主代理回读时要能看到「它到底交了什么」，
  // 而不是只有一句「已合并」。
  const orders = listOf(spec && spec.design && spec.design.orders).map((item) => {
    if (!isObj(item) || item.id !== orderId) return item
    return {
      ...item,
      status: 'submitted',
      candidate,
    }
  })
  // **一次写完 design**：先 relations 再 orders 各写一遍 `next.design = {...}`，
  // 后写的会把先写的盖掉——实测就是「候选合并成功了、接口关系却一条都没有」，
  // 而那正是合并唯一的意义（不然这单白做）。
  if (relations.length || orders.length) {
    const design = { ...(isObj(spec && spec.design) ? spec.design : {}) }
    if (relations.length) design.relations = relations
    if (orders.length) design.orders = orders
    next.design = design
  }
  return { ok: true, spec: next, added, updated }
}

/**
 * 一张工单现在到底卡在哪。
 *
 * 和 `nextStep` 一样只报**一条**，而且要能回答「还能不能等」。
 */
export function orderProgressOf(order, boardRev, context) {
  if (!isObj(order)) return null
  const opts = isObj(context) ? context : {}
  const status = orderStatusOf(order.status)
  const baseRev = Number.isInteger(order.baseRev) ? order.baseRev : null
  const currentRev = Number.isInteger(boardRev) ? boardRev : null
  const stale = isStaleRev(order, baseRev, currentRev, opts.anchorHash)
  return {
    id: order.id,
    status,
    statusLabel: ORDER_STATUS[status],
    parts: listOf(order.parts),
    // 过期是**工单**层面的结论，不是候选层面的：工单一开始就基于旧版，
    // 那它画完也一定是旧世界。这时候提前告诉主代理「重开一单」，
    // 而不是等它画完十分钟再拒收。
    stale,
    baseRev,
    boardRev: Number.isInteger(boardRev) ? boardRev : null,
    // 缺什么才能开工：缺基准 / 缺包络 / 缺接口。
    missing: [
      order.frame ? '' : 'frame（局部基准）',
      listOf(order.bounds).length ? '' : 'bounds（包络）',
      listOf(order.ports).length ? '' : 'ports（和谁对接）',
      listOf(order.checks).length ? '' : 'checks（验收项）',
    ].filter(Boolean),
  }
}

/** 给人看的一段。进摘要，也进工单工具的回执。 */
export function ordersText(orders, boardRev, board) {
  const list = listOf(orders).filter(isObj)
  if (!list.length) return ''
  const lines = []
  const stale = []
  for (const order of list) {
    const state = orderProgressOf(order, boardRev, board ? { anchorHash: orderAnchorHash(board, order) } : undefined)
    if (!state) continue
    if (state.stale) {
      stale.push(`${state.id}（基于 rev ${state.baseRev}）`)
      continue
    }
    lines.push(`  ${state.id} · ${state.statusLabel} · ${state.parts.join('、')}`)
    if (state.missing.length) lines.push(`    还欠：${state.missing.join(' · ')}——这单现在派出去也画不准`)
  }
  if (stale.length) {
    lines.push(`  过期：${stale.join('、')}——总板已经往前走了，按旧版画出来的坐标合不进去，要重开一单`)
  }
  return lines.join('\n')
}
