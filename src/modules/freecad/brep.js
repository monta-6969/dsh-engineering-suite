/**
 * 草稿网格 → STEP 精确 BREP（ADVANCED_FACE 套装）。
 *
 * 为什么要这一层：AP242 的 TESSELLATED_SOLID 只是「面片」。SolidWorks 的 STEP
 * 翻译器遇到它，要么要用户手勾「作为图形实体导入」，要么试图把面片缝成实体、
 * 缝不稳就留下一个「装配树里有、视口里空」的空壳——这正是我们之前反复撞的那堵墙
 * （见 README「导出与导入」一节）。想过那堵墙，面必须是**真曲面**。
 *
 * 关键发现：草稿的网格几乎全是平面面片。
 *   实测 164 件的真实板子：46112 个面里 38672 个严格共面（≤1e-6 mm），
 *   弯曲的 7440 个**全部**集中在 4 根蜗杆上，而且全是四个角点的四边形。
 *   所以不需要「把网格反推成 NURBS」那种工程——平面直接写 PLANE（分毫不差），
 *   弯曲的四边形写**双线性 B 样条曲面**（degree 1、2×2 控制点，就是四个角点本身）。
 *
 * 双线性的边界恰好是四条直线（v=0 那条边是 P00→P10 的直线），所以整份 BREP
 * 只用 LINE 一种曲线，不需要 B_SPLINE_CURVE_WITH_KNOTS。这是这套写法成立的原因，
 * 不是巧合：四边形 + 直边 = 双线性面片。
 *
 * 代价说清楚：
 *   - 曲面上，双线性面片是**近似**（蜗杆螺旋面实测最大偏差 0.021 mm）。平面则精确。
 *     每个面的这张账都记在返回的 maxDeviation 里，不藏着。
 *   - 只有**闭合可定向**的零件才走这条路。网格不水密的（实测 24 件）退回面片，
 *     否则会写出一个读不进去的坏实体。
 *   - 导入后仍然没有特征树（没有「拉伸1」「倒角1」）。要改尺寸回草稿改。
 *
 * 拓扑约束（整个算法就靠这一条）：每条无向边必须**恰好**被两个面各用一次，
 * 而且方向相反。满足它，闭合壳体就是合法的；不满足，立刻退回面片。
 */

/** 焊接精度（毫米）。同一位置的两份顶点副本并成一个，否则边配不上对。 */
const WELD = 1e5

/** 判定「共面」的容差（毫米）。 */
const PLANAR = 1e-6

function brepKey(point) {
  return `${Math.round(point[0] * WELD)},${Math.round(point[1] * WELD)},${Math.round(point[2] * WELD)}`
}

function brepSub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function brepDot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function brepCross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function brepNorm(a) {
  const length = Math.hypot(a[0], a[1], a[2])
  return length < 1e-12 ? null : [a[0] / length, a[1] / length, a[2] / length]
}

/**
 * Newell 法向：对任意多边形都稳（不要求先知道哪三个点）。
 * 顶点顺序按右手定则给法向——这正好就是面片的朝外方向。
 */
function brepNewell(points) {
  let nx = 0
  let ny = 0
  let nz = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    nx += (a[1] - b[1]) * (a[2] + b[2])
    ny += (a[2] - b[2]) * (a[0] + b[0])
    nz += (a[0] - b[0]) * (a[1] + b[1])
  }
  return brepNorm([nx, ny, nz])
}

/** 到平面（过 origin、法向 normal）的最大距离：判断「这个面到底平不平」。 */
function brepFlatness(points, origin, normal) {
  let worst = 0
  for (const point of points) {
    const gap = Math.abs(brepDot(brepSub(point, origin), normal))
    if (gap > worst) worst = gap
  }
  return worst
}

// ---------------------------------------------------------------------------
// STEP 文本（与 export.js 的同名工具一致，但各写一份，避免两个模块互相 import）
// ---------------------------------------------------------------------------

function brepReal(value) {
  if (!Number.isFinite(value)) return '0.'
  if (Math.abs(value) < 1e-9) return '0.'
  let text = value.toFixed(6)
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '.0')
  if (!text.includes('.')) text += '.0'
  return text === '-0.0' ? '0.' : text
}

function brepTriple(point) {
  return `(${brepReal(point[0])},${brepReal(point[1])},${brepReal(point[2])})`
}

// ---------------------------------------------------------------------------
// 焊接 + 半边配对
// ---------------------------------------------------------------------------

/**
 * 把一件零件拆成「焊接后的顶点表 + 若干个环」。
 *
 * 环的顶点是**焊接后的下标**，所以两份坐标完全相同的顶点副本会指向同一个实体。
 * 不焊接的话，每个面各带一份自己的顶点，边永远配不上对，
 * 会假报「每件都不水密」——这个坑实测踩过：不焊接时 164 件里 148 件报坏。
 */
function brepWeld(part) {
  const verts = []
  const seen = new Map()
  const indexAt = (index) => {
    const point = part.verts[index]
    const key = brepKey(point)
    const hit = seen.get(key)
    if (hit !== undefined) return hit
    const id = verts.length
    seen.set(key, id)
    verts.push([point[0], point[1], point[2]])
    return id
  }

  const loops = []
  for (const face of part.faces || []) {
    if (!face || !Array.isArray(face.indices) || face.indices.length < 3) return null
    const outer = []
    for (const index of face.indices) {
      const id = indexAt(index)
      // 相邻重复顶点会让边退化成长度 0 的 LINE，OCCT 读到这里会报错。
      if (outer.length && outer[outer.length - 1] === id) continue
      outer.push(id)
    }
    // 首尾闭合的环（grid 生成的有可能是 P0…P0）去掉重复的收尾点。
    if (outer.length > 1 && outer[0] === outer[outer.length - 1]) outer.pop()
    if (outer.length < 3) return null
    const holes = []
    for (const hole of face.holes || []) {
      const ring = []
      for (const index of hole) {
        const id = indexAt(index)
        if (ring.length && ring[ring.length - 1] === id) continue
        ring.push(id)
      }
      if (ring.length > 1 && ring[0] === ring[ring.length - 1]) ring.pop()
      if (ring.length < 3) return null
      holes.push(ring)
    }
    loops.push({ outer, holes })
  }
  if (!loops.length) return null
  return { verts, loops }
}

/**
 * 半边配对 + **绕向修复**。
 *
 * 为什么需要修：草稿的网格生成器在个别地方（实测是轴承座倒角圈那一带，96 条边/件）
 * 会把相邻两个面的绕向写反——面和面对得上、数量不缺，只是**两个面沿共享边朝同一方向走**。
 * 这在渲染上完全看不出来（那一带几乎共面，着色差不到哪去），但 BREP 要求
 * 「每条边恰好被两个面各用一次、方向相反」，绕反了就拼不出闭合壳体。
 *
 * 修法是标准的：把面当节点、共享边当约束建图——
 *   两个面沿边同向 → 其中一个必须翻转（相对标记 true）
 *   一正一反     → 都不用翻（相对标记 false）
 * BFS 把整片连通区域的翻转标记传下去，然后统一翻。翻面不改形状、只改朝向，
 * 所以这一步是安全的；改完再用体积符号定一次全局朝向（负的要整体翻回来）。
 *
 * 只有**修不动的**才放弃：开着口（某条边只有一个面）、三面共边（真非流形）、
 * 或者一个环里自己跟自己配对。这几种退回面片。
 *
 * 任何一处不满足就返回 null——那件退回面片。
 */
function brepTopology(welded) {
  const collect = (loops) => {
    const edges = new Map()
    for (let li = 0; li < loops.length; li += 1) {
      const loop = loops[li]
      const all = [loop.outer, ...loop.holes]
      for (let ri = 0; ri < all.length; ri += 1) {
        const ring = all[ri]
        for (let index = 0; index < ring.length; index += 1) {
          const a = ring[index]
          const b = ring[(index + 1) % ring.length]
          if (a === b) return { broken: true }
          const low = a < b ? a : b
          const high = a < b ? b : a
          const key = `${low}:${high}`
          let edge = edges.get(key)
          if (!edge) {
            edge = { low, high, uses: [] }
            edges.set(key, edge)
          }
          edge.uses.push({ loop: li, ring: ri, forward: a === low })
        }
      }
    }
    return { edges, broken: false }
  }

  const first = collect(welded.loops)
  if (first.broken) return null

  // ---- 约束图：只接受「恰好两个面、且不是同一个面」的边 ----
  const adjacent = welded.loops.map(() => [])
  for (const edge of first.edges.values()) {
    if (edge.uses.length !== 2) return null // 开口或真非流形，修不了
    const [a, b] = edge.uses
    if (a.loop === b.loop) return null // 环自己咬自己，按面翻转没有意义
    const relative = a.forward === b.forward
    adjacent[a.loop].push({ other: b.loop, relative })
    adjacent[b.loop].push({ other: a.loop, relative })
  }

  // ---- BFS 传播翻转标记 ----
  const flip = new Array(welded.loops.length).fill(null)
  for (let seed = 0; seed < welded.loops.length; seed += 1) {
    if (flip[seed] !== null) continue
    flip[seed] = false
    const queue = [seed]
    while (queue.length) {
      const current = queue.pop()
      for (const link of adjacent[current]) {
        const wanted = flip[current] !== link.relative
        if (flip[link.other] === null) {
          flip[link.other] = wanted
          queue.push(link.other)
        } else if (flip[link.other] !== wanted) {
          // 矛盾：这片区域从两头推出来的朝向对不上（莫比乌斯式的不可定向壳）。
          return null
        }
      }
    }
  }

  const repaired = flip.some(Boolean)
  const loops = repaired
    ? welded.loops.map((loop, index) =>
        flip[index]
          ? { outer: loop.outer.slice().reverse(), holes: loop.holes.map((hole) => hole.slice().reverse()) }
          : loop,
      )
    : welded.loops

  // ---- 复验 ----
  const second = collect(loops)
  if (second.broken) return null
  for (const edge of second.edges.values()) {
    if (edge.uses.length !== 2) return null
    if (edge.uses[0].forward === edge.uses[1].forward) return null
  }

  // ---- 全局朝向：闭合壳体的有符号体积必须为正 ----
  if (brepSignedVolume(welded.verts, loops) < 0) {
    for (let index = 0; index < loops.length; index += 1) {
      loops[index] = {
        outer: loops[index].outer.slice().reverse(),
        holes: loops[index].holes.map((hole) => hole.slice().reverse()),
      }
    }
  }

  // ---- 按最终绕向建立 ORIENTED_EDGE 需要的东西 ----
  const rings = []
  for (const loop of loops) {
    const all = [loop.outer, ...loop.holes]
    const held = []
    for (const ring of all) {
      const list = []
      for (let index = 0; index < ring.length; index += 1) {
        const a = ring[index]
        const b = ring[(index + 1) % ring.length]
        const low = a < b ? a : b
        const high = a < b ? b : a
        list.push({ edge: { low, high }, forward: a === low })
      }
      held.push(list)
    }
    rings.push(held)
  }

  return { edges: second.edges, rings, loops, repaired, bodies: brepBodies(adjacent) }
}

/**
 * 面被共享边连成几块，就是几个**实体**。
 *
 * 为什么要分开：一件零件在草稿里可以是一堆互不相连的东西——实测轴承座是 10 块
 * （内圈、外圈、8 颗滚珠），蜗杆是 2 块。STEP 里一个 CLOSED_SHELL 必须是一个
 * 连通的闭壳；把 10 块塞进一个壳，OCCT 读回来会自己裂成 10 个 SOLID，
 * 于是「164 件」在 SolidWorks 里变成「188 个实体」，装配树对不上账。
 * 按连通块各写一个 MANIFOLD_SOLID_BREP，件数才对得上。
 */
function brepBodies(adjacent) {
  const label = new Array(adjacent.length).fill(-1)
  let bodies = 0
  for (let seed = 0; seed < adjacent.length; seed += 1) {
    if (label[seed] !== -1) continue
    label[seed] = bodies
    const stack = [seed]
    while (stack.length) {
      const current = stack.pop()
      for (const link of adjacent[current]) {
        if (label[link.other] !== -1) continue
        label[link.other] = bodies
        stack.push(link.other)
      }
    }
    bodies += 1
  }
  return { count: bodies, label }
}

/**
 * 有符号体积（散度定理）。每个面从第一个顶点扇形三角化——
 * 闭合壳体下任意一致三角化给的符号都一样，这里只需要**符号**。
 */
function brepSignedVolume(verts, loops) {
  let volume = 0
  for (const loop of loops) {
    const corners = loop.outer
    const origin = verts[corners[0]]
    for (let index = 1; index + 1 < corners.length; index += 1) {
      const b = verts[corners[index]]
      const c = verts[corners[index + 1]]
      volume += brepDot(origin, brepCross(b, c)) / 6
    }
  }
  return volume
}

// ---------------------------------------------------------------------------
// 曲面
// ---------------------------------------------------------------------------

/**
 * 平面。origin 取环上第一个点，参考方向由第一条边投影到平面内得到。
 * 参考方向必须与法向严格垂直——不垂直的 AXIS2_PLACEMENT_3D 在 OCCT 里会读成退化面。
 */
function brepPlane(writer, verts, ring, normal) {
  const origin = verts[ring[0]]
  let axis = null
  for (let index = 1; index < ring.length && !axis; index += 1) {
    const along = brepSub(verts[ring[index]], origin)
    const flat = brepSub(along, [
      normal[0] * brepDot(along, normal),
      normal[1] * brepDot(along, normal),
      normal[2] * brepDot(along, normal),
    ])
    axis = brepNorm(flat)
  }
  // 整圈共线（零面积面）就没法定义方向了：退回一个与法向正交的任意方向。
  if (!axis) {
    const seed = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
    axis = brepNorm(brepCross(normal, seed))
  }
  if (!axis) return null
  const pointId = writer.add(`CARTESIAN_POINT('',${brepTriple(origin)})`)
  const axisId = writer.add(`DIRECTION('',${brepTriple(normal)})`)
  const refId = writer.add(`DIRECTION('',${brepTriple(axis)})`)
  const placement = writer.add(`AXIS2_PLACEMENT_3D('',#${pointId},#${axisId},#${refId})`)
  return writer.add(`PLANE('',#${placement})`)
}

/**
 * 双线性 B 样条曲面：degree 1、2×2 控制点，控制点就是四个角点。
 *
 * control_points_list 的下标是 [u][v]：u 从 P00 走到 P10，v 从 P00 走到 P01。
 * 这样曲面法向 (∂S/∂u)×(∂S/∂v) 在角点处等于 (P10-P00)×(P01-P00)，
 * 正好与四边形 P00→P10→P11→P01 的右手法向一致，所以 same_sense 取 .T.。
 */
function brepBilinear(writer, verts, ring) {
  const [p0, p1, p2, p3] = ring.map((index) => verts[index])
  const point = (coords) => writer.add(`CARTESIAN_POINT('',${brepTriple(coords)})`)
  const cp00 = point(p0)
  const cp10 = point(p1)
  const cp01 = point(p3)
  const cp11 = point(p2)
  return writer.add(
    `B_SPLINE_SURFACE_WITH_KNOTS('',1,1,((#${cp00},#${cp01}),(#${cp10},#${cp11})),.UNSPECIFIED.,.F.,.F.,.F.,` +
      `(2,2),(2,2),(0.,1.),(0.,1.),.UNSPECIFIED.)`,
  )
}

// ---------------------------------------------------------------------------
// 主体
// ---------------------------------------------------------------------------

/**
 * 一件零件 → ADVANCED_BREP_SHAPE_REPRESENTATION 里的一组 MANIFOLD_SOLID_BREP。
 *
 * 返回 `null` 表示这件做不成闭合 BREP（网格不水密、有非平面多边形、朝向无法一致……），
 * 调用方应当退回 TESSELLATED_SOLID。**绝不半途而废地写出一个半成品实体**——
 * 那会得到一个「读得进、但转不动」的文件，比干脆用面片更糟。
 *
 * 一件零件 → 可能多个实体：草稿里一件可以是几块互不相连的东西（轴承座 = 内圈 +
 * 外圈 + 8 颗滚珠 = 10 块）。按连通块各写一个实体，件数才和草稿对得上。
 *
 * @param writer 只要有一个 `add(text) → id` 就够（见 export.js 的 Writer）
 * @param part   编译好的零件（`{ verts, faces }`，世界坐标）
 * @returns {solids, stats} 或 null
 */
export function brepSolid(writer, part) {
  const welded = brepWeld(part)
  if (!welded) return null
  const topology = brepTopology(welded)
  if (!topology) return null
  const { verts } = welded
  const loops = topology.loops
  const bodies = topology.bodies

  // ---- 顶点 ----
  const vertexIds = verts.map((point) => {
    const at = writer.add(`CARTESIAN_POINT('',${brepTriple(point)})`)
    return writer.add(`VERTEX_POINT('',#${at})`)
  })

  // ---- 边：一条无向边一个 LINE + 一个 EDGE_CURVE ----
  const edgeIds = new Map()
  for (const [key, edge] of topology.edges) {
    const a = verts[edge.low]
    const b = verts[edge.high]
    const direction = brepNorm(brepSub(b, a))
    if (!direction) return null // 长度为 0 的边
    const base = writer.add(`CARTESIAN_POINT('',${brepTriple(a)})`)
    const vectorDir = writer.add(`DIRECTION('',${brepTriple(direction)})`)
    const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
    const vector = writer.add(`VECTOR('',#${vectorDir},${brepReal(length)})`)
    const line = writer.add(`LINE('',#${base},#${vector})`)
    edgeIds.set(
      key,
      writer.add(`EDGE_CURVE('',#${vertexIds[edge.low]},#${vertexIds[edge.high]},#${line},.T.)`),
    )
  }
  const orientedIds = new Map()
  const orientedOf = (use) => {
    const key = `${use.edge.low}:${use.edge.high}:${use.forward}`
    const hit = orientedIds.get(key)
    if (hit !== undefined) return hit
    const id = writer.add(
      `ORIENTED_EDGE('',*,*,#${edgeIds.get(`${use.edge.low}:${use.edge.high}`)},${use.forward ? '.T.' : '.F.'})`,
    )
    orientedIds.set(key, id)
    return id
  }

  // ---- 面（顺便按实体分桶）----
  const perBody = Array.from({ length: bodies.count }, () => [])
  let curved = 0
  let deviation = 0
  for (let index = 0; index < loops.length; index += 1) {
    const loop = loops[index]
    const rings = topology.rings[index]
    const points = loop.outer.map((vertex) => verts[vertex])
    const normal = brepNewell(points)
    if (!normal) return null
    // 弯不弯只跟点的集合有关，跟顶点顺序无关，所以用翻转后的环算出来的平面度是可信的。
    const gap = brepFlatness(points, points[0], normal)

    let surface = null
    let sameSense = '.T.'
    if (gap <= PLANAR) {
      surface = brepPlane(writer, verts, loop.outer, normal)
      if (surface === null || surface === undefined) return null
    } else if (loop.outer.length === 4 && loop.holes.length === 0) {
      // 弯的四边形：双线性面片。**绕向必须保留**——控制点顺序决定曲面法向，
      // 也决定边界上 DIRECTION 的取向；翻过的面在这里自然取到相反的法向。
      surface = brepBilinear(writer, verts, loop.outer)
      curved += 1
      deviation = Math.max(deviation, gap)
      // 双线性曲面的 (∂u×∂v) 恒等于 (P00→P10)×(P00→P01)，也就是这个环的右手法向，
      // 所以曲面法向与面法向同向，不需要取反。
      sameSense = '.T.'
    } else {
      return null
    }

    const bounds = []
    for (let ringIndex = 0; ringIndex < rings.length; ringIndex += 1) {
      const held = rings[ringIndex]
      const oriented = held.map((use) => `#${orientedOf(use)}`).join(',')
      const edgeLoop = writer.add(`EDGE_LOOP('',(${oriented}))`)
      // 外环与孔环的朝向必须相反，否则孔会被当成实体的一部分。
      const flag = ringIndex === 0 ? '.T.' : '.F.'
      const kind = ringIndex === 0 ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'
      bounds.push(writer.add(`${kind}('',#${edgeLoop},${flag})`))
    }
    perBody[bodies.label[index]].push(
      writer.add(`ADVANCED_FACE('',(#${bounds.join(',#')}),#${surface},${sameSense})`),
    )
  }

  const solids = []
  for (const faceIds of perBody) {
    if (!faceIds.length) return null
    const shell = writer.add(`CLOSED_SHELL('',(#${faceIds.join(',#')}))`)
    solids.push(writer.add(`MANIFOLD_SOLID_BREP('',#${shell})`))
  }
  return {
    solids,
    stats: {
      faces: loops.length,
      edges: topology.edges.size,
      verts: verts.length,
      solids: solids.length,
      curved,
      deviation,
      repaired: topology.repaired,
    },
  }
}

/**
 * 试算一件零件能不能做成 BREP，**不写任何东西**。
 * 给「要不要走精确路线」的判断用，也方便测试。
 */
export function brepProbe(part) {
  const welded = brepWeld(part)
  if (!welded) return { ok: false, reason: '环退化' }
  const topology = brepTopology(welded)
  if (!topology) return { ok: false, reason: '网格不水密' }
  let curved = 0
  let deviation = 0
  for (const loop of topology.loops) {
    const points = loop.outer.map((vertex) => welded.verts[vertex])
    const normal = brepNewell(points)
    if (!normal) return { ok: false, reason: '面退化' }
    const gap = brepFlatness(points, points[0], normal)
    if (gap <= PLANAR) continue
    if (loop.outer.length !== 4 || loop.holes.length) return { ok: false, reason: '弯曲面不是四边形' }
    curved += 1
    deviation = Math.max(deviation, gap)
  }
  return {
    ok: true,
    faces: topology.loops.length,
    edges: topology.edges.size,
    verts: welded.verts.length,
    solids: topology.bodies.count,
    curved,
    deviation,
    repaired: topology.repaired,
  }
}
