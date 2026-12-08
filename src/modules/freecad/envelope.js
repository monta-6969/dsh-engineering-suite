/**
 * 现实化检查：**这个东西到底装得进去、动得开吗**。
 *
 * ## 为什么它必须单独一个模块
 *
 * `inspectBoard` 判的是「这一版的静态构型里，两件有没有撞在一起」。
 * 它对「正在装配」「正在运动」这两件事一个字都说不了，而现实里装不进去
 * 恰恰不发生在静止构型上：
 *
 *   · 一根 300 长的轴要穿过两个轴承座，中间还得过一件立板——
 *     静止时它穿在孔里，几何上干干净净；**装配时**它要从立板外面一路推进去，
 *     那一路会撞上立板。
 *   · 滑台在行程中点上离机架 50mm，静止看没事；
 *     **走到行程末端**时它压到行程开关、或者和底座撞了。
 *
 * 上一版对这两件事的答案是同一个：`assembly-room` 返回
 *   「N 个螺孔，但装拆空间还没有包络求解——这一项目前只能人工确认」
 * 也就是 `insufficient`——**诚实，但不解决问题**。用户的验收条件是
 * 「装得进去、动得开」，一条永远判不出来的义务等于永远过不了的验收。
 *
 * ## 这一版判三件事，每件都只用板上已有的几何
 *
 *   1. `sweep`     全行程扫掠：按登记的行程把运动件依次摆到区间里的若干个位姿，
 *                  每个位姿查一遍碰撞。撞了的报「在行程的哪一段、撞到谁、深多少」。
 *   2. `assembly`  装拆通路：对每一件，沿它的拆出方向（轴向件沿轴、板件沿法向）
 *                  做一条射线，看这条路被谁挡住。挡住的不一定错（轴承座就是挡着的），
 *                  所以只在**挡的那件与它没有装配关系**时才报。
 *   3. `tools`     拧螺钉的手/工具空间：螺孔沿轴向留出一个「工具包络」，
 *                  看那个圆柱里有没有别的件。
 *
 * ## 一条硬规矩（和 measure.js 同一个）
 *
 * **判不出来就说判不出来。** 缺行程、缺方向、缺几何，都返回 `insufficient`
 * 并说清缺哪一样。绝不因为「大概率没事」返回 `passed`——
 * 「装不进去」只有在装配现场才会发现，那时候代价已经是重做零件了。
 *
 * 单位：毫米。
 */

import { fitsThroughHole, labelOf, obbPenetration, axisOfPart, rotationMatrix } from './core.js'

/** 小于这个深度不算撞：装配间隙、倒角、未注公差都在这个量级以内。 */
const CONTACT_TOL = 0.6

/** 扫掠取多少个位姿。太少会漏掉中间的撞击，太多则一条轴就要几万次求交。 */
const SWEEP_STEPS = 9

/** 工具包络：从螺孔口往外留多长一段（拧螺钉要有扳手/批头的位置）。 */
const TOOL_REACH = {
  m3: 30, m4: 35, m5: 40, m6: 45, m8: 55, m10: 65, m12: 75,
}

function isObj(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function finite(value) {
  return typeof value === 'number' && isFinite(value)
}

function round(value, digits) {
  const factor = Math.pow(10, digits === undefined ? 2 : digits)
  return Math.round(value * factor) / factor
}

function listOf(value) {
  return Array.isArray(value) ? value : []
}

/**
 * 两件**真的**撞上了吗（穿透深度，null = 没撞）。
 *
 * 这是整个模块唯一的碰撞判据，三处（扫掠、装拆序列、工具空间）都走它。
 *
 * ## 为什么不能直接用 `obbPenetration`
 *
 * `obbPenetration` 把零件当**实心体**。而在装配里最常见的一件事恰恰是
 * 「一件穿过另一件的孔」——轴穿过轴承、螺栓穿过通孔、丝杠穿过支撑座。
 * `inspectBoard` 早就处理了这件事：它有个 `fitsThroughHole` 专门判
 * 「这是穿孔，不是穿模」。**这个模块的第一版没有复用它**，直接拿
 * `obbPenetration` 判挡路，于是在真实台式铣床板上：
 *
 *   22 处「轴穿在孔里」全部被报成「拆出路上撞到」——
 *   底座被 4 个地脚螺栓挡住（螺栓穿在底座的孔里）、
 *   主轴被主轴箱挡住（主轴穿在主轴箱的轴承孔里）……
 *   整台 30 件的机器只解出 5 步装配序列。
 *
 * 这就是这个仓库反复吃过的同一类亏：**同一个物理判断在两处各写一份**，
 * 一份判对了（inspectBoard），另一份没判（envelope）。
 * 现在两份共用 core 里的 `fitsThroughHole`。
 */
function clashDepth(a, b) {
  const depth = obbPenetration(a, b)
  if (depth === null || depth <= CONTACT_TOL) return null
  // 轴穿孔：机械上最普遍的配合，不是挡路。两个方向都试（谁穿谁都可能）。
  if (fitsThroughHole(a, b) || fitsThroughHole(b, a)) return null
  return depth
}

function tripleOf(value, fallback) {
  if (!Array.isArray(value) || value.length < 3) return fallback
  return [finite(value[0]) ? value[0] : fallback[0], finite(value[1]) ? value[1] : fallback[1], finite(value[2]) ? value[2] : fallback[2]]
}

/** 包围盒体积：只用来给「谁是基准」排序，不参与任何几何判定。 */
function volumeOf(part) {
  const extent = tripleOf(part && part.extent, [0, 0, 0])
  return Math.abs(extent[0] * extent[1] * extent[2])
}

/**
 * 两件之间有没有「它们本来就该在一起」的关系。
 *
 * 装拆通路上挡路的那一件，如果和拆出件之间有装配关系（栓、压、套、落在上面、
 * 啮合），那它是**该挡的**——你拆轴承座本来就得先松开压在它上面的端盖。
 * 只有「毫无关系的一件横在路中间」才是真的装不进去。
 *
 * 判据和 `inspectBoard` 里 allied 的判据保持一致：同一个「有关系」
 * 不能一处认一处不认，否则两个检查器会给出互相矛盾的结论。
 */
function relatedPair(board, a, b) {
  if (!a || !b || a === b) return false
  for (const link of listOf(board && board.links)) {
    if (!link || typeof link !== 'object') continue
    const left = String(link.a || '').split('/')[0]
    const right = String(link.b || '').split('/')[0]
    if ((left === a && right === b) || (left === b && right === a)) return true
  }
  const byId = new Map(listOf(board && board.parts).map((part) => [part.id, part]))
  const partA = byId.get(a)
  const partB = byId.get(b)
  const hostsOf = (part) => {
    const out = []
    if (part.place && part.place.hostId) out.push(part.place.hostId)
    if (part.insert && part.insert.host) out.push(part.insert.host)
    if (part.mountedOn && part.mountedOn.host) out.push(part.mountedOn.host)
    if (part.meshed) out.push(part.meshed)
    return out
  }
  if (partA && hostsOf(partA).includes(b)) return true
  if (partB && hostsOf(partB).includes(a)) return true
  return false
}

/**
 * 预先算好的「谁和谁有关系」查询表。
 *
 * 为什么要预先算：`probeRealization` 对每一件都调一次 `sweepOut`，
 * 而 `sweepOut` 对每个候选件都问一次 `relatedPair`——每次都新建 Map、
 * 每次都在 links 数组上线性扫。一块 164 件的板子是 164 × 164 × 164 ≈ 440 万次，
 * 实测要跑十几秒。这属于「结果一样、只是慢得没法用」，而且慢在
 * `draft_probe` 这种每轮都要调的入口上。
 *
 * 所以：**一次建表，之后 O(1) 查。**
 */
function relatedIndex(board) {
  const parts = listOf(board && board.parts)
  const byId = new Map(parts.map((part) => [part.id, part]))
  const pairs = new Set()
  const holds = new Map(parts.map((part) => [part.id, new Set()]))
  const key = (a, b) => (a < b ? `${a}~${b}` : `${b}~${a}`)
  for (const link of listOf(board && board.links)) {
    if (!link || typeof link !== 'object') continue
    const left = String(link.a || '').split('/')[0]
    const right = String(link.b || '').split('/')[0]
    if (left && right) pairs.add(key(left, right))
  }
  for (const part of parts) {
    const hosts = []
    if (part.place && part.place.hostId) hosts.push(part.place.hostId)
    if (part.insert && part.insert.host) hosts.push(part.insert.host)
    if (part.mountedOn && part.mountedOn.host) hosts.push(part.mountedOn.host)
    if (part.meshed) hosts.push(part.meshed)
    for (const host of hosts) {
      if (!host) continue
      pairs.add(key(part.id, host))
      // `holds` 记的是**装配层次**：宿主身上装了谁。
      // 它决定拆卸顺序——装在别人身上的件必须先走，宿主才能动。
      if (holds.has(host) && host !== part.id) holds.get(host).add(part.id)
    }
  }
  return { byId, holds, has: (a, b) => pairs.has(key(a, b)) }
}

/**
 * 装配序列：**按拆卸的相反顺序验证整台机器装得起来**。
 *
 * ## 为什么必须是序列，不是逐件
 *
 * 第一版对每一件独立问「它能不能挪出去」，在真实台式铣床板上得到 12 处
 * 「装不进去」——其中 11 处是假的：
 *
 *   底座 p1 挪出去撞到立柱 p2、工作台 p6、X 丝杠 p10…（8 件）
 *   工作台 p6 挪出去撞到立铣刀 p7
 *   立铣刀 p7 挪出去撞到主轴箱 p3
 *
 * 机械上全对：底座是**最后**拆的那一件，它上面的东西本来就得先一个个走。
 * 逐件判据看不见「先拆谁后拆谁」，于是把**装配顺序**报成了**装不进去**。
 * 这正是这个仓库反复吃过的那类亏：判据用错了层级，结论看着像真的。
 *
 * ## 正确的问法
 *
 * 把问题当成一个**序列存在性**问题：
 *   反复在「还没拆的件」里找一个**当前挪得出去**的；找到就拆掉（从世界里拿走）；
 *   找不到任何一个了——剩下的那批就是**真的拆不开**的。
 *
 * 这是一个直接的贪心可行性判定，在装配序列规划里叫「alternating removal」。
 * 对机械装配它够用：真正的死锁（A 挡 B、B 挡 A）很少，而它恰好是我们想抓的。
 *
 * 拆解顺序反过来读就是装配顺序，所以结果直接告诉用户：
 * 「先装什么、最后装什么」，以及**卡在哪一批**。
 */
export function assemblySequence(board, options) {
  const opts = options || {}
  const parts = listOf(board && board.parts)
  if (!parts.length) return { ok: false, reason: '板上还没有零件' }

  // ---- 前置：没有装配层次，就判不了装配序列 --------------------------------
  //
  // 这一条是被一块 164 件的真实板子逼出来的。那块板一个 place / insert / mount
  // 都没写（164 件全部「无宿主」），只有 8 条带传动链——几何上它们当然互相穿插，
  // 于是序列解得只剩 9 件，报出 155 条「拆不开」。
  //
  // 那 155 条**一条都不该报**：它不是一个装不进去的机器，它是一块**没有声明
  // 装配关系**的板子。装配序列这个问题的输入（谁装在谁身上）根本没给。
  // 把「输入缺失」报成「结论为假」，正是这个模块自己开头写着不许做的事。
  //
  // 判据取「有宿主的件占比」：真实装配里绝大多数件都装在别的件上
  // （台式铣床板 30 件里有 26 件有宿主）。一件都没有，就是还没到这一步。
  const hosted = parts.filter((part) => part.place || part.insert || part.mountedOn || part.meshed).length
  const ratio = hosted / parts.length
  if (parts.length >= 4 && ratio < 0.1) {
    return {
      ok: false,
      insufficient: true,
      order: [],
      stuck: [],
      hosted,
      total: parts.length,
      reason: `${parts.length} 件里只有 ${hosted} 件写了装配关系（place / insert / mount）——`
        + '装拆序列无从解起，这不是「装不进去」，是装配层次还没声明',
    }
  }

  const related = opts.related || relatedIndex(board)
  // 世界里还留着的件。拆掉的从这里删，之后查碰撞只看剩下的。
  //
  // `exclude`：调用方已经查明「这些件没说装在哪」的，直接不进世界。
  // 它们留在序列里会让装配顺序出现一串毫无意义的步骤（「先装冷却管」）——
  // 一根不知道自己装在哪的管子，谈不上装配顺序。
  const excluded = opts.exclude instanceof Set ? opts.exclude : new Set(listOf(opts.exclude))
  const alive = new Map(parts.filter((part) => !excluded.has(part.id)).map((part) => [part.id, part]))
  const order = []
  const steps = Math.min(opts.steps && opts.steps > 0 ? opts.steps : SWEEP_STEPS, 60)

  /**
   * 挑这一轮先试哪一件。
   *
   * ## 为什么不能按原板顺序试
   *
   * 第一版就是按原板顺序遍历、找到第一个拆得开的就拆。对「底座 → 支板 → 轴」
   * 这样从下往上写的板子，它会给出一条看似正常、实则颠倒的装配顺序：
   * 轴（写在最后、但一开始就自由）先被「拆」掉，于是 `assemblyOrder` 的反面
   * 把轴排在了最前面——**「先装轴，再装支板」**，机械上根本装不进去。
   *
   * ## 正确的偏好：先拆「叶子」
   *
   * 现实里拆机器，先下来的一定是**没托着别人**的那些件（端盖、轴、垫圈），
   * 最后才是机架。所以每一轮优先在所有「当前拆得开的」里挑
   * **托着别人最少**的那一件；数量相同时，挑原板顺序里靠后的
   * （模型通常按装配顺序写：先底座后零件，所以靠后的更靠外）。
   *
   * 这只影响**同层自由件之间**的选择，不影响可行性判定：
   * 无论先拆哪个，能解出来的板子照样解出来，解不出来的照样卡住。
   */
  const childrenCount = (id) => (related.holds.get(id) || new Set()).size
  const indexOfId = new Map(parts.map((part, index) => [part.id, index]))
  const order0 = parts.filter((part) => !excluded.has(part.id)).map((part) => part.id)

  let guard = 0
  while (alive.size > 0 && guard < parts.length + 2) {
    guard += 1
    let removedThisRound = null

    // 第一步：把这一轮**所有**拆得开的件都找出来（不急着拆）。
    const freeNow = []
    for (const id of order0) {
      if (!alive.has(id)) continue
      const result = freedomOf(alive, related, id, steps, opts)
      if (result.free) freeNow.push({ id, result })
    }
    // 第二步：挑叶子。托着别人最少的优先；一样多时，原板顺序靠后的优先。
    freeNow.sort((left, right) => {
      const byChildren = childrenCount(left.id) - childrenCount(right.id)
      if (byChildren !== 0) return byChildren
      return (indexOfId.get(right.id) || 0) - (indexOfId.get(left.id) || 0)
    })
    const pick = freeNow[0]
    if (pick) {
      order.push({ id: pick.id, directionSource: pick.result.directionSource, travel: pick.result.travel })
      alive.delete(pick.id)
      removedThisRound = pick.id
    }
    if (!removedThisRound) break
  }

  const stuck = [...alive.keys()]
  if (!stuck.length) {
    return {
      ok: true,
      order,
      stuck: [],
      reason: '',
      // 装配顺序 = 拆解顺序的反面。这是给用户看的那一句。
      assemblyOrder: order.map((item) => item.id).reverse(),
    }
  }

  // 卡住的那一批：给出它们互相挡的证据，而不是一句「拆不开」。
  const deadlock = []
  for (const id of stuck) {
    const result = freedomOf(alive, related, id, steps, opts)
    deadlock.push({
      id,
      label: labelOf(alive.get(id)),
      blocked: result.blocked,
      reason: result.reason,
    })
  }

  return {
    ok: false,
    order,
    stuck,
    deadlock,
    assemblyOrder: order.map((item) => item.id).reverse(),
    reason: `${stuck.length} 件拆不开：${deadlock.slice(0, 3).map((item) => `${item.id} 被 ${(item.blocked || []).map((block) => block.id).join('/') || '?'} 挡住`).join('；')}`,
  }
}

/**
 * 一件在「当前还留在世界里的那些件」中间，能不能挪出去。
 *
 * 这是 `sweepOut` 的内核，区别只在于**世界是活的**：调用方把已经拆掉的件
 * 从这个 Map 里删掉，于是「底座被立柱挡着」不会出现——立柱早被拆走了。
 */
function freedomOf(alive, related, partId, steps, opts) {
  const part = alive.get(partId)
  if (!part) return { free: false, blocked: [], reason: `${partId} 已经不在世界里` }

  const direction = pullDirectionOf(part, opts)
  if (!direction.vector) {
    // 判不出方向：不算「挡着」，但也不算「拆得开」。归到 stuck 里并说清原因。
    return { free: false, blocked: [], reason: `${partId}（${part.shape}）判不出拆出方向` }
  }

  const travel = projectionHalf(part, direction.vector) * 2 + (finite(opts.clearance) ? opts.clearance : 10)
  const radius = Math.hypot(...(Array.isArray(part.extent) ? part.extent.map((value) => value / 2) : [1, 1, 1]))
  const others = []
  for (const other of alive.values()) {
    if (other.id === partId) continue
    if (related.has(partId, other.id)) continue
    const otherRadius = Math.hypot(...(Array.isArray(other.extent) ? other.extent.map((value) => value / 2) : [1, 1, 1]))
    const gap = Math.hypot(
      (other.at?.[0] || 0) - (part.at?.[0] || 0),
      (other.at?.[1] || 0) - (part.at?.[1] || 0),
      (other.at?.[2] || 0) - (part.at?.[2] || 0),
    )
    if (gap <= radius + otherRadius + travel) others.push(other)
  }
  if (!others.length) {
    return { free: true, blocked: [], travel: round(travel, 2), directionSource: direction.source }
  }

  const blocked = []
  const seen = new Set()
  for (let index = 1; index <= steps; index += 1) {
    const distance = (travel * index) / steps
    const moved = {
      ...part,
      at: [
        (part.at?.[0] || 0) + direction.vector[0] * distance,
        (part.at?.[1] || 0) + direction.vector[1] * distance,
        (part.at?.[2] || 0) + direction.vector[2] * distance,
      ],
    }
    for (const other of others) {
      const depth = clashDepth(moved, other)
      if (depth === null || depth <= CONTACT_TOL) continue
      if (seen.has(other.id)) continue
      seen.add(other.id)
      blocked.push({ id: other.id, label: labelOf(other), at: round(distance, 2), depth: round(depth, 2) })
    }
  }

  return {
    free: blocked.length === 0,
    blocked,
    travel: round(travel, 2),
    directionSource: direction.source,
    reason: blocked.length
      ? `${partId} 沿拆出方向挪 ${round(travel, 1)} mm 撞到 ${blocked.map((item) => item.id).join('、')}`
      : '',
  }
}

/**
 * 拆出方向：声明的优先，其次按形状推。
 *
 * 为什么可以按形状推：轴向件（轴、销、螺栓、套管）在机械里只有一种拆法——
 * 沿它的轴抽出去。板件沿它最薄的那个方向拆。这不是猜，是这两类零件的
 * 装配工艺决定的。判不出来的时候（形状不是这两类）返回 null，由上层明说。
 */
function pullDirectionOf(part, opts) {
  const declared = opts && opts.direction
  if (Array.isArray(declared) && declared.length >= 3) {
    return { vector: normalizeVec([declared[0], declared[1], declared[2]]), source: 'declared' }
  }
  if (AXIAL_PULL_SHAPES.has(part.shape)) {
    return { vector: axisOfPart(part), source: 'axis' }
  }
  if (THIN_PULL_SHAPES.has(part.shape)) {
    const extent = tripleOf(part.extent, [1, 1, 1])
    const order = [0, 1, 2].sort((left, right) => extent[left] - extent[right])
    const local = [0, 0, 0]
    local[order[0]] = 1
    const matrix = rotationMatrix(part.rot || [0, 0, 0])
    return {
      vector: normalizeVec([
        matrix[0][0] * local[0] + matrix[0][1] * local[1] + matrix[0][2] * local[2],
        matrix[1][0] * local[0] + matrix[1][1] * local[1] + matrix[1][2] * local[2],
        matrix[2][0] * local[0] + matrix[2][1] * local[1] + matrix[2][2] * local[2],
      ]),
      source: 'thin',
    }
  }
  return { vector: null, source: 'none' }
}

/**
 * 把一件沿某个方向挪开，看它一路会不会撞上别人。
 *
 * 和 `assemblySequence` 的区别：这里的世界是**静态的**（所有件都在）。
 * 用在「我只关心这一件能不能拆」的场合（比如 `draft_probe` 里点名单件）。
 * 整机验收应该用 `assemblySequence`——逐件判会把装配顺序误报成装不进去。
 *
 * 返回：{ ok, blocked: [{ id, at, depth }], steps, reason }
 *   ok      这条路走得通（或者本来就不用走——没有别的件）
 *   blocked 挡路的件（已排除「和它装配在一起」的那些，也排除了「装在它上面、得先拆」的那些）
 *   steps   实际挪了几步才完全脱离（告诉用户「要留多长的通道」）
 */
export function sweepOut(board, partId, options) {
  const opts = options || {}
  const parts = listOf(board && board.parts)
  const byId = new Map(parts.map((part) => [part.id, part]))
  const part = byId.get(partId)
  if (!part) return { ok: false, reason: `板上没有 ${partId}` }

  const direction = pullDirectionOf(part, opts)
  if (!direction.vector) {
    return {
      ok: false,
      reason: `${partId}（${part.shape}）判不出拆出方向——给 design 里写一条 direction，或者说明它怎么装进去的`,
    }
  }

  // 通道要多长：零件自身在该方向上的投影长度 + 一个「完全脱离」的余量。
  const half = projectionHalf(part, direction.vector)
  const travel = half * 2 + (finite(opts.clearance) ? opts.clearance : 10)

  const related = opts.related || relatedIndex(board)

  // ---- 谁算「挡路」：必须先扣掉**本来就装在它身上**的那些 ------------------
  //
  // 这一条是把第一版（报 12 处装不进去，其中 11 处是假的）改对的关键。
  //
  // 第一版的判据是「挪出去的路上撞到谁就报谁」，在真实台式铣床板上得到：
  //   底座 p1 挪出去撞到 p23、p22、p40…p30 —— 12 个件。
  // 而机械上完全正常：底座是整台机器最后拆的那一件，它上面的立柱、工作台、
  // 螺栓本来就得先一个个拆走，然后底座才拿得出来。
  // **「要先把装在它上面的件拆掉」不是「装不进去」**，那是正常的装配顺序。
  //
  // 正确的判据是：挡路的件如果**在装配层次上高于它**（是被它托着的、装在它上面的），
  // 那它先走一步就腾开了，不算障碍。只有「同层级或者更高一层、且和它没有装配关系」
  // 的件横在路上，才是真的装不进去。
  //
  // 这一条判据只能靠 `holds`（宿主 → 装在上面的件）算，不能靠坐标——
  // 坐标只知道谁在哪，不知道**谁先拆**。
  //
  // ⚠ 但这一条**不足以**判整机：真实板上底座仍然会被 X 丝杠 p10、Z 丝杠 p16 挡住，
  // 而那两根丝杠是穿在轴承座里、最终压在底座上的——它们确实得先拆，
  // 只是「先拆」这件事不是 `holds` 一层能表达的。整机验收用 `assemblySequence`。
  const above = new Set()
  {
    const queue = [...(related.holds.get(partId) || [])]
    while (queue.length) {
      const id = queue.shift()
      if (above.has(id) || id === partId) continue
      above.add(id)
      for (const child of related.holds.get(id) || []) queue.push(child)
    }
  }

  // 只查「挡得住的候选」：中心到这条轴线的距离超过两件外接球半径之和的，不可能挡。
  const radius = Math.hypot(...(Array.isArray(part.extent) ? part.extent.map((value) => value / 2) : [1, 1, 1]))
  const candidates = parts.filter((other) => {
    if (other.id === partId) return false
    // 装在自己身上的：先拆它们，不算挡路。见上面那段。
    if (above.has(other.id)) return false
    // 有直接装配关系的（栓/压/套/落位）：本来就是配合，不算挡路。
    if (related.has(partId, other.id)) return false
    const otherRadius = Math.hypot(...(Array.isArray(other.extent) ? other.extent.map((value) => value / 2) : [1, 1, 1]))
    const gap = Math.hypot(
      (other.at?.[0] || 0) - (part.at?.[0] || 0),
      (other.at?.[1] || 0) - (part.at?.[1] || 0),
      (other.at?.[2] || 0) - (part.at?.[2] || 0),
    )
    return gap <= radius + otherRadius + travel
  })

  if (!candidates.length) {
    return {
      ok: true,
      blocked: [],
      steps: 0,
      travel: round(travel, 2),
      directionSource: direction.source,
      direction: direction.vector.map((v) => round(v, 3)),
      removedFirst: [...above],
    }
  }

  const blocked = []
  const seen = new Set()
  const steps = Math.min(opts.steps && opts.steps > 0 ? opts.steps : SWEEP_STEPS, 60)
  for (let index = 1; index <= steps; index += 1) {
    const distance = (travel * index) / steps
    const moved = {
      ...part,
      at: [
        (part.at?.[0] || 0) + direction.vector[0] * distance,
        (part.at?.[1] || 0) + direction.vector[1] * distance,
        (part.at?.[2] || 0) + direction.vector[2] * distance,
      ],
    }
    for (const other of candidates) {
      const depth = clashDepth(moved, other)
      if (depth === null || depth <= CONTACT_TOL) continue
      if (seen.has(other.id)) continue
      seen.add(other.id)
      blocked.push({
        id: other.id,
        label: labelOf(other),
        at: round(distance, 2),
        depth: round(depth, 2),
      })
    }
  }

  return {
    ok: blocked.length === 0,
    blocked,
    steps,
    travel: round(travel, 2),
    directionSource: direction.source,
    direction: direction.vector.map((value) => round(value, 3)),
    // 拆它之前必须先拆走的件：这是**装配顺序**，不是错误。
    removedFirst: [...above],
    reason: blocked.length
      ? `${partId} 沿拆出方向挪 ${round(travel, 1)} mm 的路上撞到 ${blocked.map((item) => item.id).join('、')}`
      : '',
  }
}

/** 能沿轴抽出去的形状：它们在装配工艺上只有这一种拆法。 */
const AXIAL_PULL_SHAPES = new Set([
  'cylinder', 'rod', 'screw', 'worm', 'sleeve', 'pin', 'bolt', 'spring', 'cone', 'capsule',
  'gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'worm', 'bearing', 'washer', 'torus', 'nut',
])

/** 沿最薄方向拆的形状：板、方箱、支架。 */
const THIN_PULL_SHAPES = new Set(['box', 'plate', 'bracket', 'yoke', 'base', 'frame', 'rib'])

function normalizeVec(vector) {
  const length = Math.hypot(vector[0], vector[1], vector[2])
  return length > 1e-9 ? [vector[0] / length, vector[1] / length, vector[2] / length] : [0, 0, 1]
}

/** 一件在某个方向上的半投影长度（OBB 在该轴上的支撑半径）。 */
function projectionHalf(part, direction) {
  const extent = tripleOf(part.extent, [1, 1, 1])
  const matrix = rotationMatrix(part.rot || [0, 0, 0])
  let half = 0
  for (let axis = 0; axis < 3; axis += 1) {
    const local = [matrix[0][axis], matrix[1][axis], matrix[2][axis]]
    const dot = local[0] * direction[0] + local[1] * direction[1] + local[2] * direction[2]
    half += (extent[axis] / 2) * Math.abs(dot)
  }
  return half
}

/**
 * 全行程扫掠：把运动件依次摆到行程里的若干个位姿，每个位姿查一遍碰撞。
 *
 * 为什么必须在**行程**上查，而不是在静止构型上查：
 * 一块滑台在行程中点离机架 50mm，静止看干干净净；走到末端时压到行程开关。
 * `inspectBoard` 永远看不见这件事——它只有一版构型。
 *
 * 行程从哪来（按可靠性排）：
 *   design.requirements 里该件的 travel / stroke   —— 声明的
 *   观测里的 expect                                  —— 要走到那儿的距离
 *   都没有 → insufficient，**不许假设一个行程**
 *
 * 用户原话：「缺输入保留未知」。一个假设出来的行程会让「全行程碰撞」变成
 * 「某个我编出来的位置的碰撞」，比不检查更坏。
 */
export function sweepTravel(board, partId, options) {
  const opts = options || {}
  const parts = listOf(board && board.parts)
  const byId = new Map(parts.map((part) => [part.id, part]))
  const part = byId.get(partId)
  if (!part) return { ok: false, reason: `板上没有 ${partId}` }
  const related = opts.related || relatedIndex(board)

  const stroke = strokeOf(board, part, opts)
  if (stroke.value === null) {
    return { ok: false, reason: stroke.why, insufficient: true }
  }

  // 行程方向。
  //
  // 这一处第一版写的是「没声明就用 `axisOfPart(part)`」，那是把**回转轴**
  // 当成**行程方向**了，两件事完全不同：
  //
  //   回转轴   圆柱/齿轮/丝杠 的本地 +Z —— 它绕这条线转
  //   行程方向 滑台/鞍座/拖板 实际走的直线 —— 由**导向件**决定
  //
  // 实测症状：一块「滑台落在导轨上、前方 80mm 有挡块」的板子，滑台该沿 X 走，
  // 但 `axisOfPart` 给的是 Z（滑台是 box），于是它「走」的方向是竖直向上——
  // 一头扎进空气里，一路什么都不撞，`sweepTravel` 报 **ok:true**。
  // 一个该报碰撞的板子报通过，这比不检查更坏。
  //
  // 正确的判据有两个来源，按可靠性排：
  //   1. 声明的 direction（观测或关系里写的）
  //   2. **宿主的方向**：平移件装在什么上，就沿那个东西的延伸方向走。
  //      这是机械上的事实——滑台沿导轨走，导轨是它的宿主。
  //      导向件是细长件（plate/box 且某一维明显更长），它的长轴就是导向方向。
  //   3. 还判不出来：**轴线件**用 `axisOfPart`（丝杠上的螺母确实沿轴走），
  //      其它的明说判不出来，不猜。
  const directionOf = resolveTravelDirection(board, part, stroke, related)
  if (!directionOf.vector) {
    return {
      ok: false,
      reason: `${part.id}（${part.shape}）判不出它往哪个方向走——在观测里写 direction:[1,0,0]，或者把它 place 到导轨上`,
      insufficient: true,
    }
  }
  const direction = directionOf.vector
  const directionSource = directionOf.source
  const others = parts.filter((other) => {
    if (other.id === partId) return false
    if (related.has(partId, other.id)) return false
    return true
  })
  const base = tripleOf(part.at, [0, 0, 0])
  const steps = Math.min(opts.steps && opts.steps > 0 ? opts.steps : SWEEP_STEPS, 60)
  const hits = []
  const seen = new Set()
  for (let index = 0; index <= steps; index += 1) {
    // 从 0 走到 stroke，**两端都算**：末端的撞击最常见（撞行程开关、撞底座）。
    const distance = (stroke.value * index) / steps
    const posed = {
      ...part,
      at: [
        base[0] + direction[0] * distance,
        base[1] + direction[1] * distance,
        base[2] + direction[2] * distance,
      ],
    }
    for (const other of others) {
      const depth = clashDepth(posed, other)
      if (depth === null || depth <= CONTACT_TOL) continue
      const key = `${other.id}`
      if (seen.has(key)) continue
      seen.add(key)
      hits.push({
        id: other.id,
        label: labelOf(other),
        at: round(distance, 2),
        depth: round(depth, 2),
        // 「在行程的哪一段」比「撞了」有用得多：0 附近是起点就撞，
        // 末端是行程超了，中间是必经之路上有东西。
        where: distance <= stroke.value * 0.02 ? 'start'
          : distance >= stroke.value * 0.98 ? 'end'
            : 'middle',
      })
    }
  }

  return {
    ok: hits.length === 0,
    hits,
    stroke: round(stroke.value, 2),
    strokeSource: stroke.source,
    direction: direction.map((value) => round(value, 3)),
    steps,
    reason: hits.length
      ? `${partId} 走 ${round(stroke.value, 1)} mm 的路上撞到 ${hits.map((item) => `${item.id}（${item.where === 'end' ? '行程末端' : item.where === 'start' ? '起点' : '半路'}，深 ${item.depth}mm）`).join('、')}`
      : '',
  }
}

/**
 * 「这件往哪个方向走」。
 *
 * 顺序（越靠前越可信，理由见调用处那段注释）：
 *   1. 声明的 direction
 *   2. **宿主/导向件的长轴** —— 平移件沿它装在上面的东西延伸的方向走
 *   3. 轴线件的回转轴 —— 丝杠上的螺母确实沿丝杠轴走
 *   4. 都判不出来 → null，由上层报 insufficient，**不猜**
 */
function resolveTravelDirection(board, part, stroke, related) {
  if (Array.isArray(stroke.direction) && stroke.direction.length >= 3) {
    return { vector: normalizeVec([stroke.direction[0], stroke.direction[1], stroke.direction[2]]), source: 'declared' }
  }
  const byId = new Map(listOf(board && board.parts).map((item) => [item.id, item]))

  // 宿主链：它直接装在谁身上、那件又装在谁身上——取第一个「看得出导向方向」的。
  //
  // 为什么取「长轴」：导轨、丝杠、燕尾槽这些导向件在几何上就是细长的，
  // 长轴即导向方向。这不是按名字猜，是按形状算：三边里最长的那条轴。
  const queue = []
  for (const host of [part.place && (part.place.hostId || part.place.on), part.insert && part.insert.host, part.mountedOn && part.mountedOn.host]) {
    if (host) queue.push(host)
  }
  const seen = new Set()
  while (queue.length) {
    const id = String(queue.shift()).split('/')[0]
    if (seen.has(id)) continue
    seen.add(id)
    const host = byId.get(id)
    if (!host) continue
    // 宿主是轴线件：沿它的轴走（螺母在丝杠上）。
    if (AXIAL_PULL_SHAPES.has(host.shape) && (host.shape === 'screw' || host.shape === 'worm' || host.shape === 'rod' || host.shape === 'cylinder')) {
      // 只在宿主**明显细长**时才算导向件：一根 ⌀90×160 的电机不是导轨。
      const extent = tripleOf(host.extent, [0, 0, 0])
      const longest = Math.max(...extent)
      const second = extent.slice().sort((a, b) => b - a)[1]
      if (longest > second * 2.5) return { vector: axisOfPart(host), source: 'host-axis' }
    }
    // 宿主是细长板/方条：长轴就是导向方向。
    const extent = tripleOf(host.extent, [0, 0, 0])
    const order = [0, 1, 2].sort((left, right) => extent[right] - extent[left])
    const longest = extent[order[0]]
    const second = extent[order[1]]
    if (longest > second * 2.5) {
      const local = [0, 0, 0]
      local[order[0]] = 1
      const matrix = rotationMatrix(host.rot || [0, 0, 0])
      return {
        vector: normalizeVec([
          matrix[0][0] * local[0] + matrix[0][1] * local[1] + matrix[0][2] * local[2],
          matrix[1][0] * local[0] + matrix[1][1] * local[1] + matrix[1][2] * local[2],
          matrix[2][0] * local[0] + matrix[2][1] * local[1] + matrix[2][2] * local[2],
        ]),
        source: 'host-long-axis',
      }
    }
    // 继续往上找。
    for (const next of [host.place && (host.place.hostId || host.place.on), host.insert && host.insert.host, host.mountedOn && host.mountedOn.host]) {
      if (next) queue.push(next)
    }
  }

  // 它自己在轴线件上（螺母套在丝杠上）：沿轴走。
  if (part.mountedOn && part.mountedOn.host) {
    const host = byId.get(part.mountedOn.host)
    if (host && (host.shape === 'screw' || host.shape === 'worm')) return { vector: axisOfPart(host), source: 'screw-axis' }
  }

  return { vector: null, source: 'none' }
}

/**
 * 这件是不是**悬空**的：既没有宿主，也不在任何关系里，
 * **而且几何上也没有穿进任何一件的孔里**。
 *
 * 最后那半句是实测补上的。第一版只查「没有宿主 + 不在 links 里」，于是把
 * 一根**穿在两块支板孔里的轴**报成了「没声明装在哪」——它确实没写 place，
 * 因为它压根不是落在某个面上的：它是穿过去的。机械上这两件事完全不同：
 *
 *   place/mount/insert   落在面上 / 套在轴上 / 压进孔里 —— 有明确的宿主
 *   穿孔贯穿              轴穿过两个孔 —— **不需要**宿主，孔就是它的约束
 *
 * 判据用 core 的 `fitsThroughHole`：和 `inspectBoard`、`clashDepth` 同一套，
 * 不另写一份。同一件事两处各写一遍，这个仓库已经因此错过三次。
 */
function isDangling(board, part) {
  if (!part || part.place || part.insert || part.mountedOn || part.meshed) return false
  for (const link of listOf(board && board.links)) {
    if (!link || typeof link !== 'object') continue
    const left = String(link.a || '').split('/')[0]
    const right = String(link.b || '').split('/')[0]
    if (left === part.id || right === part.id) return false
  }
  // 穿在别的件的孔里：孔就是它的约束，不算悬空。
  for (const other of listOf(board && board.parts)) {
    if (other.id === part.id) continue
    if (fitsThroughHole(part, other)) return false
  }
  return true
}

/**
 * 行程从哪来。三档，前两档可信，第三档**不猜**。
 * 这里刻意不写「按形状给一个默认行程」：丝杠的行程取决于螺母装在哪、
 * 导轨有多长，板上一件没写就说明还没定。编一个 100mm 出来，
 * 得到的是「100mm 内不撞」这个既不能证明也不能证伪的结论。
 */
function strokeOf(board, part, opts) {
  if (opts.stroke !== undefined && finite(opts.stroke) && opts.stroke > 0) {
    return { value: opts.stroke, source: 'argument', direction: opts.direction }
  }
  const design = isObj(board && board.design) ? board.design : {}
  const requirements = isObj(design.requirements) ? design.requirements : {}
  for (const item of listOf(requirements.observables)) {
    if (!item || item.part !== part.id) continue
    if (!finite(item.expect) || item.expect <= 0) continue
    if (item.quantity && item.quantity !== 'displacement') continue
    return { value: item.expect, source: 'observable', direction: item.direction }
  }
  for (const item of listOf(design.relations)) {
    if (!item || (item.a !== part.id && item.b !== part.id)) continue
    if (item.kind !== 'dof' && item.kind !== 'motion') continue
    if (finite(item.travel) && item.travel > 0) return { value: item.travel, source: 'relation', direction: item.direction }
  }
  return {
    value: null,
    source: 'none',
    why: `${part.id} 没有登记行程（observables 里的 expect、或 relations 里的 travel）——全行程碰撞无从查起，**不替你假设一个行程**`,
  }
}

/**
 * 拧螺钉的工具空间：螺孔沿轴向留出 TOOL_REACH 那么长的一段，看里面有没有别的件。
 *
 * 这是「装拆空间」里最常被忽略、也最常真的装不上的那一条：
 * 螺孔开在零件内侧、离隔壁的板只有 20mm，M8 的螺栓加批头根本伸不进去。
 * 静态几何上什么都不撞——**装的时候才发现**。
 *
 * 判据用「沿孔轴往外的一个圆柱」而不是射线：螺钉头加套筒是有直径的，
 * 一根射线从孔的轴心穿出去永远不撞东西。圆柱直径按公称直径的 2.2 倍
 * （套筒外径的量级），长度按螺钉规格。
 */
export function sweepToolRoom(board, options) {
  const opts = options || {}
  const parts = listOf(board && board.parts)
  const taps = []
  for (const part of parts) {
    for (const feature of listOf(part.features)) {
      if (!feature || feature.kind !== 'tap') continue
      taps.push({ part, feature })
    }
  }
  if (!taps.length) return { ok: true, taps: 0, blocked: [], reason: '' }

  const rotationOf = (part) => rotationMatrix(part.rot || [0, 0, 0])
  const related = opts.related || relatedIndex(board)
  const blocked = []
  for (const item of taps) {
    const matrix = rotationOf(item.part)
    const axis = normalizeVec([matrix[0][2], matrix[1][2], matrix[2][2]])
    const extent = tripleOf(item.part.extent, [1, 1, 1])
    const halfZ = extent[2] / 2
    const local = [
      matrix[0][0] * (item.feature.at?.[0] || 0) + matrix[0][1] * (item.feature.at?.[1] || 0) + matrix[0][2] * halfZ,
      matrix[1][0] * (item.feature.at?.[0] || 0) + matrix[1][1] * (item.feature.at?.[1] || 0) + matrix[1][2] * halfZ,
      matrix[2][0] * (item.feature.at?.[0] || 0) + matrix[2][1] * (item.feature.at?.[1] || 0) + matrix[2][2] * halfZ,
    ]
    const mouth = [
      (item.part.at?.[0] || 0) + local[0],
      (item.part.at?.[1] || 0) + local[1],
      (item.part.at?.[2] || 0) + local[2],
    ]
    const nominal = tapSizeOf(item.feature)
    const reach = TOOL_REACH[`m${Math.round(nominal)}`] || Math.max(30, nominal * 6)

    // 工具包络：一个沿孔的轴、从孔口往外伸 reach 的包围盒（用 OBB 近似，
    // 走 obbPenetration 的同一套几何，不另写一套圆柱求交）。
    const sleeve = {
      shape: 'cylinder',
      at: [mouth[0] + axis[0] * (reach / 2), mouth[1] + axis[1] * (reach / 2), mouth[2] + axis[2] * (reach / 2)],
      extent: [nominal * 2.2, nominal * 2.2, reach],
      rot: eulerOfAxis(axis),
    }
    for (const other of parts) {
      if (other.id === item.part.id) continue
      // ⚠ 这里**不能**像装拆通路那样排除「有关系的件」。
      //
      // 两者的语义完全不同：
      //   装拆通路  挡住的那个如果本来就装着，先拆它就行 —— 排除是对的
      //   工具空间  螺钉扳手要伸进去的那个位置，**恰恰最常被自己压着的件占住**
      //             （压盖压在座的螺孔上、端盖挡着轴承压盖的螺孔）
      // 第一版照抄了排除逻辑，于是在「压盖正好压住座顶螺孔」的板上
      // 报 `blocked: []`——一个必然装不上的构型被报成通过。
      const depth = clashDepth(sleeve, other)
      if (depth === null || depth <= CONTACT_TOL) continue
      blocked.push({
        id: other.id,
        label: labelOf(other),
        on: item.part.id,
        tapAt: item.feature.at,
        nominal: round(nominal, 2),
        depth: round(depth, 2),
        reach: round(reach, 2),
      })
    }
  }

  return {
    ok: blocked.length === 0,
    taps: taps.length,
    blocked,
    reason: blocked.length
      ? `${blocked.length} 个螺孔的工具空间被占：${blocked.slice(0, 5).map((item) => `${item.on} 的 M${Math.round(item.nominal)} 孔口外 ${item.reach}mm 内挡着 ${item.id}`).join('；')}`
      : '',
  }
}

/** 螺孔的公称直径（M6 → 6）。和 core 的 tapNominalOf 同一个算式，收在这里不导出。 */
function tapSizeOf(feature) {
  const spec = typeof feature.spec === 'string' ? /^m(\d+(?:\.\d+)?)$/i.exec(feature.spec.trim()) : null
  if (spec) return Number(spec[1])
  return (feature.dia || 0) + (feature.pitch || 0)
}

/**
 * 世界方向 → 欧拉角（本地 +Z 指向该方向）。**必须和 core 的 `rotationMatrix` 配套。**
 *
 * 这一处第一版写错过，错法很典型：顺手写了 `pitch = asin(-x)` / `yaw = atan2(y, z)`，
 * 那是另一套（Y 轴朝上的）常用约定。而 `core.rotationMatrix` 用的是
 * Rz·Ry·Rx 内旋、Z 轴朝上，两套一比就错位——工具包络的包围盒被转到
 * 一个无关的方向上，于是「挡不挡」判得毫无意义，而且**照样返回 passed**。
 *
 * 正确做法是直接从 `rotationMatrix` 的第 3 列反解（第 3 列就是本地 +Z 的像）。
 * 取 rx = 0 这一支（合法的，因为绕自身轴的姿态对圆柱没影响）：
 *
 *   rotationMatrix([0, ry, rz]) 的第 3 列 = (cz·sy, sz·sy, cy)
 *
 * 于是 cy = z、sy = hypot(x, y)、rz = atan2(y, x)。sy ≥ 0 保证 ry ∈ [0, π]，解唯一。
 */
function eulerOfAxis(axis) {
  const [x, y, z] = normalizeVec(axis)
  const sy = Math.hypot(x, y)
  if (sy < 1e-9) {
    // 轴就是 ±Z：不用转；朝 −Z 时绕 X 翻 180°。
    return z >= 0 ? [0, 0, 0] : [180, 0, 0]
  }
  const ry = Math.acos(Math.max(-1, Math.min(1, z)))
  const rz = Math.atan2(y, x)
  return [0, (ry * 180) / Math.PI, (rz * 180) / Math.PI]
}

/**
 * 一次现实化检查：跑全部三项，给检查器一个统一的答案。
 *
 * 返回的 `status` 直接进 obligations：
 *   passed        三项都查了，都没问题
 *   failed        有件装不进去 / 动不开 / 拧不上
 *   insufficient  有项**判不出来**（缺行程、缺方向），并且没有已知的失败
 *
 * 关键：`failed` 优先于 `insufficient`。已知一处装不进去，就先把那处修了，
 * 剩下的「判不出来」可以之后再补——反过来会让模型先去补数据，
 * 而手边明明有一条确定的错误。
 */
export function probeRealization(board, options) {
  const opts = options || {}
  const parts = listOf(board && board.parts)
  if (!parts.length) return { ok: false, status: 'insufficient', why: '板上还没有零件' }

  // ---- 1. 全行程扫掠 ------------------------------------------------------
  //
  // 只扫「会动的件」：有输入带动的、或者登记了行程的。
  // 全部件都扫一遍没有意义（静止件没有行程），而且 164 件 × 9 位姿会明显变慢。
  const design = isObj(board && board.design) ? board.design : {}
  const requirements = isObj(design.requirements) ? design.requirements : {}
  const movable = new Set()
  for (const item of listOf(requirements.observables)) {
    if (item && item.part) movable.add(item.part)
  }
  for (const item of listOf(requirements.inputs)) {
    if (item && item.part) movable.add(item.part)
  }
  for (const item of listOf(design.relations)) {
    if (item && finite(item.travel) && item.travel > 0) {
      if (item.a) movable.add(item.a)
      if (item.b) movable.add(item.b)
    }
  }

  const travels = []
  let travelUnknown = 0
  for (const id of movable) {
    if (!parts.some((part) => part.id === id)) continue
    const result = sweepTravel(board, id, opts)
    if (result.ok === false && result.insufficient) {
      travelUnknown += 1
      continue
    }
    travels.push({ id, ...result })
  }

  // ---- 2. 悬空件：既没宿主也不在任何关系里 --------------------------------
  //
  // 这一项**独立于装拆序列**，不能挂在「序列解不出来」下面。
  //
  // 第一版把它写进了 `sequence.ok === false` 分支，于是出现了这么一块板：
  // 底座 + 立柱 + 盖板都正常装配，另外放一件凭空摆着的冷却管——序列解得出来
  // （冷却管谁都不挡），于是整块板报 **passed**，那根悬空的管子一条都没报。
  // 而「有一件没声明装在哪」本身就该被指出来：它的坐标是凭空摆的，
  // 下一轮谁动了坐标它就跟谁撞，而且 `inspectBoard` 也查不出来
  // （没有关系就没有「该贴没贴」可比）。
  //
  // 基准怎么认：一块板上有且只有一个件是**真的不需要宿主**的——机架/底座。
  //
  // 判据是「**它托着别人、而没人托着它**」——这就是基准的定义。
  // 不能按体积、不能按原板顺序：实测一块 30 件的板上有 4 个完全对称的
  // 地脚螺栓，全都既无宿主也不在 links 里。按「顺序第一个当基准」
  // 会放过 p40 只报另外三个——同一种缺陷报一半，比全报还难查。
  //
  // 所以：**只有当某个悬空件确实托着别人时，它才是基准**。
  // 一个都没有，就全都是悬空件，全报。
  const dangling = listOf(board && board.parts).filter((part) => isDangling(board, part))
  const hostsOf = new Set()
  for (const part of listOf(board && board.parts)) {
    for (const host of [
      part.place && (part.place.hostId || part.place.on),
      part.insert && part.insert.host,
      part.mountedOn && part.mountedOn.host,
    ]) {
      if (host) hostsOf.add(String(host).split('/')[0])
    }
  }
  const anchor = dangling.find((part) => hostsOf.has(part.id)) || null
  const loose = dangling.filter((part) => part !== anchor)

  // ---- 3. 装拆序列 --------------------------------------------------------
  //
  // 用**序列**判据，不用逐件判据。两者的差别在真实板上是 12 处 vs 0 处误报，
  // 且逐件的那个把「底座最后拆」这种正常工艺报成了「装不进去」。
  // 详见 assemblySequence 上面那段注释。
  //
  // 悬空件（`loose`）不进序列：它们不知道自己装在哪，谈不上「第几步装」。
  // 把它们留在世界里只会让装配顺序多出一串莫名其妙的步骤。
  const sequence = assemblySequence(board, {
    ...opts,
    related: opts.related,
    exclude: loose.map((part) => part.id),
  })

  // ---- 4. 工具空间 --------------------------------------------------------
  const tools = sweepToolRoom(board, opts)

  // ---- 汇总 ---------------------------------------------------------------
  const failures = []
  for (const item of travels) {
    if (item.ok) continue
    failures.push({
      kind: 'travel',
      code: 'travel-collision',
      parts: [item.id, ...(item.hits || []).map((hit) => hit.id)],
      message: item.reason,
      hint: `缩短 ${item.id} 的行程，或者把挡路的件挪开；也可以把它们本来就该贴着这件事声明掉（links 的 contact/weld）`,
    })
  }
  // ---- 悬空件：独立于序列，无条件报 --------------------------------------
  //
  // 这一项以前写在 `sequence.ok === false` 分支里，于是有一块板
  // （底座 + 立柱 + 盖板都正常，另外放一件凭空摆着的冷却管）报了 passed：
  // 冷却管谁都不挡，序列解得出来，于是它一条都没被报。
  // 而「有一件没声明装在哪」本身就该被指出来——它的坐标是凭空摆的，
  // 下一轮谁动了坐标它就跟谁撞，`inspectBoard` 也查不出来。
  if (loose.length) {
    failures.push({
      kind: 'assembly',
      code: 'no-mount',
      parts: loose.map((part) => part.id),
      message: `${loose.length} 件既没有宿主（place/insert/mount）也不在任何关系里：`
        + `${loose.slice(0, 6).map((part) => `${part.id}（${labelOf(part)}）`).join('、')}`
        + (loose.length > 6 ? ` 等 ${loose.length} 件` : ''),
      hint: '给它们写装在哪：place 落在某个面、insert 压进某个孔、mount 套在轴上。'
        + '悬空件的位置是凭空摆的，几何上会跟谁都撞，装配序列也会因此解不出来——'
        + '这不是「装不进去」，是「没声明装在哪」',
    })
  }

  if (sequence.ok === false && sequence.deadlock) {
    // 拆不开这件事要**先归因**，再报。
    //
    // 一块 92 件的真实板上有 6 件卡住，看「谁挡住谁」全是噪音：
    //   screwY 被 yblockF 挡住、yblockF 被 screwY 挡住（互相挡）
    // 追下去根因只有一个：**screwY、stud1/stud2、cool2/cool3、zlink 这 5 件
    // 既没有宿主、也不在任何 link 里**——它们是悬空的，几何位置凭空摆在那儿，
    // 于是跟谁都「撞」。直接报「6 件装不进去」，用户会去挪零件；
    // 而真问题是那 5 件没声明装在哪。
    //
    // 悬空件已经在上一步单独报过了，这里只处理**剩下的**那些。
    // 而且悬空件得**先从世界里拿走再重解一次**：它们是占着位置的幽灵，
    // 挡住 base/column 的那些碰撞里有一部分就是它们造成的。不重解就会
    // 同时报「5 件没声明装在哪」和「底座被那些件挡住」——后一句是前一句的
    // **后果**，一起报等于让用户去修两遍。
    const looseIds = new Set(loose.map((part) => part.id))
    const deadlockOf = () => {
      if (!looseIds.size) return sequence.deadlock
      const trimmed = {
        ...board,
        parts: listOf(board.parts).filter((part) => !looseIds.has(part.id)),
        links: listOf(board.links).filter((link) => {
          if (!link || typeof link !== 'object') return true
          const left = String(link.a || '').split('/')[0]
          const right = String(link.b || '').split('/')[0]
          return !looseIds.has(left) && !looseIds.has(right)
        }),
      }
      const retry = assemblySequence(trimmed, options)
      const remaining = new Set(listOf(retry.deadlock).map((item) => item.id))
      return sequence.deadlock.filter((item) => remaining.has(item.id) && !looseIds.has(item.id))
    }
    for (const item of deadlockOf()) {
      failures.push({
        kind: 'assembly',
        code: 'assembly-blocked',
        parts: [item.id, ...(item.blocked || []).map((block) => block.id)],
        message: `${item.id}（${item.label}）拆不出来：${(item.blocked || []).map((block) => `${block.id}（${block.label}）`).join('、') || '方向判不出，且拆不掉'}`,
        hint: `给 ${item.id} 让出一条拆出通道：挪开 ${(item.blocked || []).map((block) => block.id).join('、') || '挡住它的件'}，`
          + '或者如果它们本来就该在一起，用 links 声明关系（bolt/press/weld）——声明过的不再算挡路',
      })
    }
  }
  for (const item of tools.blocked) {
    failures.push({
      kind: 'tools',
      code: 'tool-room',
      parts: [item.on, item.id],
      message: `${item.on} 的 M${Math.round(item.nominal)} 螺孔工具空间不足：孔口外 ${item.reach}mm 内挡着 ${item.label}`,
      hint: `把这个螺孔挪到别处，或者换更短的螺钉/加长杆；也可以把挡路件改薄`,
    })
  }

  if (failures.length) {
    return {
      ok: true,
      status: 'failed',
      why: `${failures.length} 处装拆/行程问题：${failures[0].message}`,
      failures,
      travels,
      sequence,
      tools,
      unknown: { travel: travelUnknown, assembly: sequence.ok === false ? (sequence.stuck || []).length : 0 },
    }
  }

  const assembleUnknown = 0
  // 「装配层次还没声明」不是失败，是判不了。这一支必须排在 failed 之后、
  // 但要在 insufficient 里单独说出来——否则用户看到「装拆查过了」会以为查过。
  if (sequence.insufficient) {
    return {
      ok: true,
      status: 'insufficient',
      why: sequence.reason,
      failures: [],
      travels,
      sequence,
      tools,
      unknown: { travel: travelUnknown, assembly: parts.length - (sequence.hosted || 0) },
    }
  }
  const unknown = travelUnknown + assembleUnknown
  if (unknown > 0) {
    return {
      ok: true,
      status: 'insufficient',
      why: travels.length
        ? `${travels.length} 件查过了行程和装拆，另有 ${unknown} 处判不出来（缺方向或行程）`
        : `装拆通路查过了，但 ${unknown} 处判不出拆出方向；全行程也没有可扫的件（缺登记行程）`,
      failures: [],
      travels,
      assemble,
      tools,
      unknown: { travel: travelUnknown, assembly: assembleUnknown },
    }
  }

  return {
    ok: true,
    status: 'passed',
    why: `${parts.length} 件的装拆序列解得出来（装配顺序 ${(sequence.assemblyOrder || []).length} 步），${travels.length} 件的行程扫过，${tools.taps} 个螺孔有工具空间`,
    failures: [],
    travels,
    sequence,
    tools,
    unknown: { travel: 0, assembly: 0 },
  }
}

export { CONTACT_TOL, SWEEP_STEPS }
