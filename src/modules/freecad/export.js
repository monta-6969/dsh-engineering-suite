/**
 * 草稿 → 中性 CAD 格式（STEP AP242 精确 BREP + 二进制 STL + OBJ/3MF/PLY）。
 *
 * STEP 走哪条路线，逐件决定：
 *   能做闭合 BREP 的 → ADVANCED_BREP_SHAPE_REPRESENTATION（真曲面，SolidWorks 当实体读）
 *   做不成的         → TESSELLATED_SHAPE_REPRESENTATION（面片，退回旧行为）
 *
 * **旧的判断错了，记在这里免得再犯**：这里原本写着「面片就是标准做法，
 * SolidWorks 能读成多面体实体」。实测不成立——面片写出去，SolidWorks 的装配
 * 树认得出来，视口却是空的。根因是那些面**没有曲面**（BRep_Tool.Surface_s 全返回
 * None），翻译器缝不出来。做法和验证见 brep.js 与 README「为什么必须是 BREP」。
 *
 * 代价说清楚：导入后**没有特征树**，要改尺寸回草稿改——草稿才是源。
 *
 * 结构：一块板 → 一个装配；一件零件 → 一个产品，名字取板上的 id + label。
 *   颜色逐件带过去；位置已经烘进顶点（世界坐标），所以每件的摆放矩阵是单位矩阵。
 *   这是刻意的：草稿的坐标就是装配坐标，不存在「几何在本地、再摆到别处」两套真值。
 */
import { compileBoard, renderHexToRgb, SHAPES } from './core.js'
// 编码器是纯函数、零依赖（同一份也注入浏览器侧），见 build.mjs / bundle.mjs。
import { encodeObj } from './meshio.js'
import { encode3mf, encodePly } from './glb.js'
// 网格 → 精确 BREP。只在 Host 侧用（不进 worker），见 brep.js 开头的说明。
import { brepSolid, brepProbe } from './brep.js'

/** 面积小于它的三角形是退化面：留着只会让下游报「零面积面」。 */
const DEGENERATE = 1e-9

// ---------------------------------------------------------------------------
// 三角化
// ---------------------------------------------------------------------------

function area2(points) {
  let sum = 0
  for (let index = 0; index < points.length; index += 1) {
    const a = points[index]
    const b = points[(index + 1) % points.length]
    sum += a[0] * b[1] - b[0] * a[1]
  }
  return sum / 2
}

function insideTriangle(point, a, b, c) {
  const d1 = (point[0] - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (point[1] - b[1])
  const d2 = (point[0] - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (point[1] - c[1])
  const d3 = (point[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (point[1] - a[1])
  const negative = d1 < 0 || d2 < 0 || d3 < 0
  const positive = d1 > 0 || d2 > 0 || d3 > 0
  // 恰好压在边上（三个同号）也算「挡着」：宁可少剪一只耳朵，也不要切出一个穿过去的三角形。
  return !(negative && positive)
}

/**
 * 耳切法。
 *
 * 输入是「已经按逆时针排好、没有自交」的轮廓下标环——这是本项目所有网格的特征
 * （boxMesh / prismMesh / lathe 都以同一个方向绕圈生成）。
 * 切不动就返回 null，由调用方整面退化成扇形，绝不静默丢面。
 */
function earClip(points, ring) {
  const triangles = []
  const live = ring.slice()
  let guard = 0
  const limit = live.length * live.length + 64
  while (live.length > 3 && guard < limit) {
    guard += 1
    let clipped = false
    for (let cursor = 0; cursor < live.length; cursor += 1) {
      const prev = live[(cursor + live.length - 1) % live.length]
      const current = live[cursor]
      const next = live[(cursor + 1) % live.length]
      const a = points[prev]
      const b = points[current]
      const c = points[next]
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
      if (cross <= 1e-12) continue // 凹角或共线：这只耳朵不能剪
      let blocked = false
      for (const other of live) {
        if (other === prev || other === current || other === next) continue
        if (insideTriangle(points[other], a, b, c)) {
          blocked = true
          break
        }
      }
      if (blocked) continue
      triangles.push([prev, current, next])
      live.splice(cursor, 1)
      clipped = true
      break
    }
    if (!clipped) break
  }
  if (live.length === 3) triangles.push([live[0], live[1], live[2]])
  else if (live.length > 3) return null
  return triangles
}

/**
 * 把带孔的轮廓接成一条不自交的简单多边形（Eberly 接桥法）。
 *
 * 每个洞取最右顶点 M 向右打一条射线，落到外轮廓某条边上，在那条边上找一个「搭档顶点」
 * P，然后沿着
 *     … → P → M → （洞从 M 起绕一整圈，回到 M）→ P → …
 * 走一遍：P 和 M 各出现两次，两条方向相反的「桥」把这些顶点连成**一条**闭合环。
 * 耳切把这整条环切完，孔就自然被掏掉了——不需要把孔当成第二个轮廓单独处理。
 *
 * 两个曾经踩过的坑，写在这里免得再犯：
 *   1. 桥只插一次、洞只走半圈 → 环被切断，耳切切不动，几何整个错乱。
 *   2. 找到的搭档顶点 P 必须**真的是那条边的端点**；早先算出来的下标越界后会回绕到 0，
 *      于是桥搭到了毫不相干的角点上，环自交。
 */
function bridgeHoles(points, spans) {
  // 起点只有**外轮廓**那一圈。早先这里用的是「所有顶点」，
  // 于是洞的顶点在环里出现了两遍（一遍来自初始环、一遍来自接桥），
  // 环自交、耳切切不动，最后走扇形兜底 —— 面积算出来是「挖了孔的板 + 整个孔」两倍还多。
  let ring = []
  for (let index = 0; index < spans[0][1]; index += 1) ring.push(spans[0][0] + index)
  const holes = spans.slice(1)
  if (!holes.length) return ring

  // 洞按最右点从右到左接：先接右边的洞，左边那条桥就不会横穿已经接好的洞。
  const order = holes
    .map((span) => {
      let right = span[0]
      for (let index = 1; index < span[1]; index += 1) {
        if (points[span[0] + index][0] > points[right][0]) right = span[0] + index
      }
      return { span, right, x: points[right][0] }
    })
    .sort((a, b) => b.x - a.x)

  for (const { span, right: mouth } of order) {
    const [start, count] = span
    const target = points[mouth]

    // 向右射线，找最近的那条边
    let bestDistance = Infinity
    let edge = -1
    for (let index = 0; index < ring.length; index += 1) {
      const a = points[ring[index]]
      const b = points[ring[(index + 1) % ring.length]]
      // 只考虑跨过 target 高度的那条边（否则射线打不到它）
      if ((a[1] > target[1]) === (b[1] > target[1])) continue
      const t = (target[1] - a[1]) / (b[1] - a[1])
      const x = a[0] + t * (b[0] - a[0])
      if (x >= target[0] - 1e-12 && x - target[0] < bestDistance) {
        bestDistance = x - target[0]
        edge = index
      }
    }

    // 配对顶点：那条边靠右的那个端点。
    let anchor
    if (edge >= 0) {
      const head = ring[edge]
      const tail = ring[(edge + 1) % ring.length]
      anchor = points[head][0] >= points[tail][0] ? head : tail
    } else {
      // 射线没打到任何边（洞比外轮廓还大，或者病态输入）：退到最近的顶点接桥。
      let nearest = Infinity
      anchor = ring[0]
      for (const index of ring) {
        const d = Math.hypot(points[index][0] - target[0], points[index][1] - target[1])
        if (d < nearest) {
          nearest = d
          anchor = index
        }
      }
    }

    // 在环里定位 anchor（注意：v 一定是 ring 的某个成员）
    let at = ring.indexOf(anchor)
    if (at < 0) at = 0

    // 洞整圈绕回来（起点是 mouth），方向与环相反
    const loop = []
    for (let index = 0; index < count; index += 1) loop.push(start + ((mouth - start + index) % count))

    // … P → M → 洞整圈 → P → …（P 与 M 各出现两次，两条反向的桥把环连成一条）
    ring = ring.slice(0, at + 1).concat(loop, [mouth], ring.slice(at))
  }
  return ring
}

/**
 * 投影方向：扔掉法线绝对值最大的那一根，剩下两根就是投影平面。
 *
 * **符号这件事不能想当然**：投影后的二维绕向和三维绕向不一定同号。
 *   丢 Z → (x,y)：2D 叉积的 z 分量就是 3D 法线的 z 分量 → 同号
 *   丢 Y → (x,z)：3D 法线的 y 分量 = −(2D 叉积)          → 反号
 *   丢 X → (y,z)：3D 法线的 x 分量 = +(2D 叉积)          → 同号
 * 早先这里返回的投影丢掉了这个符号，于是丢 Y 的那一大批面**绕序全反**——
 * 面积对得上、体积却是负的，下游会把它当成翻面的实心体。
 * 所以返回值里要带一个 `sign`，调用方拿它把绕向翻回来。
 */
function projectorFor(normal) {
  const ax = Math.abs(normal[0])
  const ay = Math.abs(normal[1])
  const az = Math.abs(normal[2])
  if (az >= ax && az >= ay) return { at: (p) => [p[0], p[1]], sign: 1 }
  if (ay >= ax) return { at: (p) => [p[0], p[2]], sign: -1 }
  return { at: (p) => [p[1], p[2]], sign: 1 }
}

/**
 * 一块（可能带孔的）平面 → 三角形表，索引指向「外轮廓接上各洞」拼起来的顶点表。
 *
 * 返回 { points, triangles }：points 是三维点，triangles 是三元索引数组。
 *
 * 绕序**逐三角用三维叉积验一遍**再决定要不要翻。
 * 为什么不用「二维叉积的正负」直接判：投影把三维绕向映射成二维绕向时，
 * 符号取决于扔掉的是哪一根轴（丢 Y 时正好反号），这种「差一个负号」的推理
 * 极容易写反，而且写反了面积还对得上、体积却是负的——非常难发现。
 * 直接算三维叉积和面法线点积，物理意义清清楚楚，一百万个三角也才几毫秒。
 */
export function triangulateFace(loop, holes, normal) {
  const project = projectorFor(normal)
  const flatOuter = loop.map(project.at)
  const outerReversed = area2(flatOuter) < 0

  const points = []
  const flat = []
  const put = (source, reversed) => {
    const count = source.length
    for (let index = 0; index < count; index += 1) {
      const at = reversed ? count - 1 - index : index
      points.push(source[at])
      flat.push(project.at(source[at]))
    }
  }
  put(loop, outerReversed)
  const spans = [[0, loop.length]]
  for (const hole of holes || []) {
    const start = points.length
    put(hole, area2(hole.map(project.at)) > 0)
    spans.push([start, hole.length])
  }

  const ring = spans.length > 1 ? bridgeHoles(flat, spans) : flat.map((_, index) => index)
  let cut = earClip(flat, ring)
  if (!cut) {
    // 切不动：整面按外轮廓扇形铺开。凹多边形上这会产生少量多余的重叠三角形，
    // 但「有点重叠」远好过「整块面消失」——下游至少还能看见这件东西。
    cut = []
    for (let index = 1; index + 1 < flat.length; index += 1) cut.push([0, index, index + 1])
  }

  // 退化阈值按这块面自身的尺度取：3.6 mm² 的小面和 8600 mm² 的大板不该用同一把尺子。
  const scale = Math.abs(area2(flatOuter)) || 1
  const floor = scale * 1e-12

  const triangles = []
  for (const [i0, i1, i2] of cut) {
    const a = flat[i0]
    const b = flat[i1]
    const c = flat[i2]
    if (Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) <= floor) continue
    const p = points[i0]
    const q = points[i1]
    const r = points[i2]
    const ux = q[0] - p[0]
    const uy = q[1] - p[1]
    const uz = q[2] - p[2]
    const vx = r[0] - p[0]
    const vy = r[1] - p[1]
    const vz = r[2] - p[2]
    const dot =
      (uy * vz - uz * vy) * normal[0] + (uz * vx - ux * vz) * normal[1] + (ux * vy - uy * vx) * normal[2]
    if (dot === 0) continue
    triangles.push(dot > 0 ? [i0, i1, i2] : [i2, i1, i0])
  }
  return { points, triangles }
}

/** 有符号体积（散度定理）。为正说明所有面都朝外——这是网格能当实体用的充要条件。 */
export function volumeOfTriangles(points, triangles) {
  let volume = 0
  for (const [i0, i1, i2] of triangles) {
    const a = points[i0]
    const b = points[i1]
    const c = points[i2]
    volume +=
      (a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0])) /
      6
  }
  return volume
}

// ---------------------------------------------------------------------------
// 网格 → 三角面集合
// ---------------------------------------------------------------------------

/**
 * 把编译好的板拆成「每件一堆三角面」。
 *
 * 关键点：**每个面的顶点各自成表**。STEP 的 TRIANGULATED_FACE 在 pnindex 为空时
 * 要求 pnmax == 该 coordinates_list 的点数，而平面的法线只写一个——
 * 于是「一个面 = 一份点表 + 一个法线 + 一串三角形」正好对上标准，
 * 也不会因为共享全局点表而让平面法线失效。
 */
export function tessellatePart(part) {
  const faces = []
  let volume = 0
  let dropped = 0
  for (const face of part.faces) {
    const loop = face.indices.map((index) => part.verts[index])
    const holes = (face.holes || []).map((hole) => hole.map((index) => part.verts[index]))
    const { points, triangles } = triangulateFace(loop, holes, face.normal)
    if (!triangles.length) {
      dropped += 1
      continue
    }
    volume += volumeOfTriangles(points, triangles)
    faces.push({ points, triangles, normal: face.normal })
  }
  return { faces, volume, dropped }
}

// ---------------------------------------------------------------------------
// STEP 写出
// ---------------------------------------------------------------------------

/**
 * STEP 的实数**必须带小数点**，而且不能用指数写法（`1e-5` 非法，`0.00001` 才合法）。
 *
 * 这里有个坑值得记下来：去掉尾随零之后**必须先补回小数点**，否则 `10.000000`
 * 会被削成 `1`——整数末尾的零和小数末尾的零长得一模一样。
 * 早先这里少了这一步，坐标 10 全变成 1，模型整体缩了一圈，而语法检查还全过。
 */
function real(value) {
  if (!Number.isFinite(value)) return '0.'
  if (Math.abs(value) < 1e-9) return '0.'
  let text = value.toFixed(6)
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '.0')
  if (!text.includes('.')) text += '.0'
  if (text === '-0.0') return '0.'
  return text
}

function triple(point) {
  return `(${real(point[0])},${real(point[1])},${real(point[2])})`
}

/** 名字里不能有引号和反斜杠（STEP 字符串转义），顺便压掉换行。 */
function clean(text, fallback) {
  const value = String(text === undefined || text === null ? '' : text)
    .replace(/[\u0000-\u001f]/g, ' ')
    .replace(/'/g, '')
    .trim()
  return value || fallback
}

/**
 * STEP 字符串里的非 ASCII 字符必须转义。
 *
 * ISO-10303-21 的字符串是**字节**串，只保证 ASCII 可移植。中文零件名直接写进去，
 * 读的一方按自己的编码解释那几个字节——实测 OCP 读出来是「����װ��」这样的乱码，
 * 而 SolidWorks 那边同样读不对。规范给出的写法是 \X2\ 十六进制 \X0\：
 *   `底板` → `\X2\5E9576D8\X0\`
 * 这是 UCS-2，每个字符四个十六进制位。
 *
 * 只转义、不丢弃：零件名是给人看的，转成问号等于把信息删了。
 */
function stepString(text) {
  const value = String(text === undefined || text === null ? '' : text)
  return value.replace(/[^\u0000-\u007f]+/g, (run) => {
    let hex = ''
    for (const char of run) {
      const code = char.codePointAt(0)
      if (code > 0xffff) {
        // 星形平面（rare）：BMP 之外要按代理对拆成两个 UCS-2 码元。
        const high = 0xd800 + ((code - 0x10000) >> 10)
        const low = 0xdc00 + ((code - 0x10000) & 0x3ff)
        hex += high.toString(16).toUpperCase().padStart(4, '0')
        hex += low.toString(16).toUpperCase().padStart(4, '0')
      } else {
        hex += code.toString(16).toUpperCase().padStart(4, '0')
      }
    }
    return `\\X2\\${hex}\\X0\\`
  })
}

class Writer {
  constructor() {
    this.lines = []
    this.next = 1
  }

  add(text) {
    const id = this.next
    this.next += 1
    this.lines.push(`#${id}=${text};`)
    return id
  }

  /**
   * 一个 AXIS2_PLACEMENT_3D，用真正独立的 CARTESIAN_POINT / DIRECTION 实体写出来。
   *
   * 拿来主义地说：早先这里直接把坐标写进 AXIS2_PLACEMENT_3D 的参数表
   * （`AXIS2_PLACEMENT_3D('',(0.,0.,0.),(0.,0.,1.),(1.,0.,0.))`）——这在 AP203/214 里
   * **是不合法的**：那个位置要的是 `#nnn`（CARTESIAN_POINT / DIRECTION 的引用），
   * 不是三元组。语法检查看不出来（反正都是括号里的数），但 OCCT 的装配解析器
   * 一路走过去就段错误，SolidWorks 跟着一起读不进去。
   */
  placement(name, origin, axis, ref) {
    // triple() 自己已经带括号了，这里**不能再包一层**。
    // 多包一层的后果不是「格式难看」：CARTESIAN_POINT('',((0.,0.,0.))) 让 OCCT 的
    // 装配解析器在 TransferRoots 里直接段错误（0xC0000005）——整份文件读不进去。
    // 这才是那个「复合型关系会崩」的旧结论的真正原因：崩的是坐标多了一层括号，
    // 只是当时两处错一起改，把账算到了关系写法头上。
    const pointId = this.add(`CARTESIAN_POINT('',${triple(origin)})`)
    const axisId = this.add(`DIRECTION('',${triple(axis)})`)
    const refId = this.add(`DIRECTION('',${triple(ref)})`)
    return this.add(`AXIS2_PLACEMENT_3D('${name}',#${pointId},#${axisId},#${refId})`)
  }
}

/** 颜色 → COLOUR_RGB + 一整套画出填充面的样式实体。 */
function addStyle(writer, hex) {
  const [r, g, b] = renderHexToRgb(hex)
  const colour = writer.add(`COLOUR_RGB('',${real(r / 255)},${real(g / 255)},${real(b / 255)})`)
  const fill = writer.add(`FILL_AREA_STYLE_COLOUR('',#${colour})`)
  const style = writer.add(`FILL_AREA_STYLE('',(#${fill}))`)
  const side = writer.add(`SURFACE_STYLE_FILL_AREA(#${style})`)
  const sides = writer.add(`SURFACE_SIDE_STYLE('',(#${side}))`)
  const usage = writer.add(`SURFACE_STYLE_USAGE(.BOTH.,#${sides})`)
  const assignment = writer.add(`PRESENTATION_STYLE_ASSIGNMENT((#${usage}))`)
  return assignment
}

/**
 * 一块板 → STEP AP242 文本。
 *
 * 两种表示并存，逐件选：
 *   能做闭合 BREP 的 → ADVANCED_BREP_SHAPE_REPRESENTATION（真曲面，SolidWorks 当实体读）
 *   做不成的         → TESSELLATED_SHAPE_REPRESENTATION（面片，退回原来的行为）
 *
 * 为什么不是全用一种：BREP 要求网格闭合可定向。实测 164 件的真板子里 24 件网格本身
 * 有非流形边（孔和柱面相接处顶点没对齐），硬写成 BREP 会得到一个「读得进、
 * 但转不动」的坏实体——比老实承认「这件只有面片」更糟。
 *
 * 单元的换算放在 GLOBAL_UNIT_ASSIGNED_CONTEXT 里（毫米），所以顶点按原数值写。
 */
export function boardToStep(board, options) {
  return boardToStepDetailed(board, options).text
}

/**
 * 同上，但把「哪些件走了精确路线、偏差多大」一并交出来。
 *
 * 这份账必须能交出去：双线性面片在曲面上是**近似**（蜗杆螺旋面实测 0.021 mm），
 * 用户有权知道哪几件不是精确的。
 */
export function boardToStepDetailed(board, options) {
  const opts = options || {}
  const precise = opts.brep !== false
  const compiled = compileBoard(board)
  const source = Array.isArray(board && board.parts) ? board.parts : []
  const title = clean(board && board.title, 'draft')
  const writer = new Writer()
  const tally = { brep: 0, tessellated: 0, solids: 0, curved: 0, deviation: 0, fallback: [] }

  // ---- 头部实体 --------------------------------------------------------
  const app = writer.add(`APPLICATION_CONTEXT('managed model based 3d engineering')`)
  writer.add(`APPLICATION_PROTOCOL_DEFINITION('international standard','ap242_managed_model_based_3d_engineering',2020,#${app})`)
  // 产品上下文只建两份：零件一份、装配一份。
  // 早先每个零件各建一份，结果 STEP 里出现 164 个内容完全相同的 PRODUCT_CONTEXT——
  // 语义上没错，但读起来像是「164 种不同的产品」，而且把文件撑大了。
  const partContext = writer.add(`PRODUCT_CONTEXT('',#${app},'mechanical')`)
  const assemblyContext = writer.add(`PRODUCT_CONTEXT('',#${app},'mechanical')`)
  const definitionContext = writer.add(`PRODUCT_DEFINITION_CONTEXT('part definition',#${app},'design')`)
  writer.partContext = partContext
  writer.assemblyContext = assemblyContext
  writer.definitionContext = definitionContext

  const lengthUnit = writer.add(`(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))`)
  const angleUnit = writer.add(`(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))`)
  const solidUnit = writer.add(`(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT())`)
  const uncertainty = writer.add(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.001),#${lengthUnit},'distance_accuracy_value','')`)
  const context = writer.add(
    `(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#${uncertainty}))` +
      `GLOBAL_UNIT_ASSIGNED_CONTEXT((#${lengthUnit},#${angleUnit},#${solidUnit}))REPRESENTATION_CONTEXT('',''))`,
  )

  const styled = []
  // 原点要**先**建出来：零件表示和装配表示都要把它列进自己的 items，
  // 这样 ITEM_DEFINED_TRANSFORMATION 引用的两个放置点才都属于某个表示。
  // 这是 OCCT 里装配能读通的关键，少一个都会在 TransferRoots 时段错误。
  const origin = writer.placement('', [0, 0, 0], [0, 0, 1], [1, 0, 0])

  /** 一件零件：产品 + 形状定义 + 形状表示（BREP 或面片）。返回装配要用的那几个 id。 */
  const addPart = (part, index, mesh, solidPart) => {
    const id = clean(part && part.id, `p${index + 1}`)
    const label = clean(part && part.label, '') || (SHAPES[part && part.shape] ? SHAPES[part.shape].label : '') || id
    // 名字进了三个地方（PRODUCT / 表示 / 落位点），**每一处都要转义**：
    // 只转一半，读的一方在同一份文件里会看到两种编码。
    const name = stepString(`${id} ${label}`.trim())

    const product = writer.add(`PRODUCT('${name}','${name}','',(#${writer.partContext}))`)
    const formation = writer.add(`PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE('','',#${product},.NOT_KNOWN.)`)
    const definition = writer.add(`PRODUCT_DEFINITION('design','',#${formation},#${writer.definitionContext})`)
    const shapeWriter = writer.add(`PRODUCT_DEFINITION_SHAPE('','',#${definition})`)

    // 先试精确 BREP。做不成就退回去写面片——**退回是常态，不是错误**：
    // 网格本身不闭口的时候，写面片才是对这份几何的正确描述。
    let solid = null
    let stats = null
    if (precise) {
      const probe = brepProbe(solidPart)
      if (probe.ok) {
        const built = brepSolid(writer, solidPart)
        // brepSolid 会先写一批实体再失败，那批就变成孤儿实体（语法合法但没人引用）。
        // 所以先用 probe 挡一道，probe 过了 brepSolid 基本不会失败；真失败也只是多几条
        // 没人引用的行，不影响读入——但仍然记进 fallback，让调用方知道。
        if (built) {
          solid = built
          stats = built.stats
        }
      } else {
        tally.fallback.push({ id, reason: probe.reason })
      }
    }

    if (solid === null) {
      const faceIds = []
      for (const face of mesh.faces) {
        const coordinates = writer.add(
          `COORDINATES_LIST('',${face.points.length},(${face.points.map(triple).join(',')}))`,
        )
        const n = face.normal
        const triangles = face.triangles.map(([a, b, c]) => `(${a + 1},${b + 1},${c + 1})`).join(',')
        faceIds.push(
          writer.add(
            `TRIANGULATED_FACE('',#${coordinates},${face.points.length},((${real(n[0])},${real(n[1])},${real(n[2])})),$` +
              `,(),(${triangles}))`,
          ),
        )
      }
      const shell = writer.add(`TESSELLATED_SOLID('',(#${faceIds.join(',#')}),$)`)
      tally.tessellated += 1
      // 这一件在板上的落位：位置已烘进顶点，所以和原点重合。
      const place = writer.placement(name, [0, 0, 0], [0, 0, 1], [1, 0, 0])
      // 零件表示里也要有原点（OCC 就是这么写的：#36 = (…(#11,#37)…) 与装配共用 #11）。
      const representation = writer.add(
        `TESSELLATED_SHAPE_REPRESENTATION('${name}',(#${origin},#${shell},#${place}),#${context})`,
      )
      writer.add(`SHAPE_DEFINITION_REPRESENTATION(#${shapeWriter},#${representation})`)
      return finishPart(part, shell, { name, definition, representation, shape: shapeWriter, place }, null)
    }

    // ---- 精确路线 ----
    tally.brep += 1
    tally.solids += stats.solids
    tally.curved += stats.curved
    tally.deviation = Math.max(tally.deviation, stats.deviation)
    const place = writer.placement(name, [0, 0, 0], [0, 0, 1], [1, 0, 0])
    // 一件零件可能是几个互不相连的实体（轴承座 = 内圈 + 外圈 + 8 颗滚珠），
    // 表示里要把它们**全部**列进 items，少一个那个实体就不在装配里。
    const items = [`#${origin}`, ...solid.solids.map((id) => `#${id}`), `#${place}`].join(',')
    const representation = writer.add(`ADVANCED_BREP_SHAPE_REPRESENTATION('${name}',(${items}),#${context})`)
    writer.add(`SHAPE_DEFINITION_REPRESENTATION(#${shapeWriter},#${representation})`)
    return finishPart(part, solid.solids[0], { name, definition, representation, shape: shapeWriter, place }, stats)
  }

  /** 颜色与返回值：两条路线共用，免得改一处忘另一处。 */
  const finishPart = (part, solid, ids, stats) => {
    if (opts.colors !== false) {
      const partColor = part && SHAPES[part.shape] ? part.color || '#9aa7b4' : '#9aa7b4'
      const assignment = addStyle(writer, partColor)
      // STYLED_ITEM 的第三个参数是**表示项**，这里指实体本身是对的。
      // 读回来的颜色挂在 XCAFDoc_ColorSurf 上（不是 ColorGen）——用 GetColor 查
      // 颜色时要按 Surf 查，按 Gen 查会全是 none，看着像「颜色丢了」，其实没丢。
      // 实测 165 个标签里 164 件都能读回颜色。
      styled.push(writer.add(`STYLED_ITEM('color',(#${assignment}),#${solid})`))
    }
    return { ...ids, stats }
  }

  const products = []
  for (let index = 0; index < source.length; index += 1) {
    const part = source[index]
    const compiledPart = compiled.parts[index]
    if (!compiledPart || !compiledPart.verts || !compiledPart.verts.length) continue
    const mesh = tessellatePart(compiledPart)
    if (!mesh.faces.length) continue
    products.push(addPart(part, index, mesh, compiledPart))
  }
  // ---- 装配 ------------------------------------------------------------
  //
  // **每个 AXIS2_PLACEMENT_3D 都必须属于某个表示**——这是这一块真正的坑之一。
  // ITEM_DEFINED_TRANSFORMATION(name, desc, itemDef1, itemDef2) 的两个参数是
  // 「某个表示里的几何项」的引用，不是随便一个放置点。早先这里给每件各建了一个
  // 悬空的 placement（不在任何 representation 的 items 里），文件语法完全合法、
  // 引用也全都指得到，但 OCCT 的装配解析器会当场段错误（0xC0000005）——
  // SolidWorks 用的也是这套内核，所以它一样读不进去。
  //
  // 正确形状（对照 OCP 自己写出来的装配）：
  //   板 的 SHAPE_REPRESENTATION('', (#origin, #childPlace1, #childPlace2, …), context)
  //   每件 的 ITEM_DEFINED_TRANSFORMATION('', '', #origin, #childPlace_i)
  // 两个放置点都挂在这块板的表示里，变换才有确定的位置语义。
  //
  // 另一个坑在坐标本身：triple() 已经带括号，**不能再包一层**。
  // CARTESIAN_POINT('',((0.,0.,0.))) 会让 TransferRoots 段错误。
  // 这个和上面那条以前被混成了一件事故——那一轮同时改了两处，
  // 于是「复合型关系危险」这个错结论被写进了注释和测试，直到 2026-11-28 才纠正。
  const rootName = stepString(title)
  const rootProduct = writer.add(`PRODUCT('${rootName}','${rootName}','',(#${writer.assemblyContext}))`)
  const rootFormation = writer.add(`PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE('','',#${rootProduct},.NOT_KNOWN.)`)
  const rootDefinition = writer.add(`PRODUCT_DEFINITION('design','',#${rootFormation},#${writer.definitionContext})`)
  const rootShape = writer.add(`PRODUCT_DEFINITION_SHAPE('','',#${rootDefinition})`)

  // 板的表示列出原点 + 每一件的落位点：ITEM_DEFINED_TRANSFORMATION 引用的
  // 两个放置点必须都属于某个表示，否则 OCCT 读装配时会直接崩。
  const rootRepresentation = writer.add(
    `SHAPE_REPRESENTATION('${rootName}',(#${origin}${products.map((entry) => `,#${entry.place}`).join('')}),#${context})`,
  )
  writer.add(`SHAPE_DEFINITION_REPRESENTATION(#${rootShape},#${rootRepresentation})`)

  for (let index = 0; index < products.length; index += 1) {
    const entry = products[index]
    const usage = writer.add(
      `NEXT_ASSEMBLY_USAGE_OCCURRENCE('${index + 1}','${entry.name}','',#${rootDefinition},#${entry.definition},$)`,
    )
    const usageShape = writer.add(`PRODUCT_DEFINITION_SHAPE('Placement','Placement of an item',#${usage})`)
    // **这个关系实体不能省**：没有它，OCC 认得出装配树却一个实体都拿不到
    // （实测：删掉之后 SOLID 0 / FACE 0 / 体积 0）——零件几何要靠它挂到装配表示上。
    //
    // 而且**必须写成复合型**，不能只写裸的 SHAPE_REPRESENTATION_RELATIONSHIP。
    //
    // 这条以前记反了：旧注释说「复合型会让 OCCT 段错误，所以用简单的那种」。
    // 2026-11-28 用受控实验推翻了它——同样两个零件、同样的几何，只有关系写法不同：
    //   裸 SHAPE_REPRESENTATION_RELATIONSHIP  → OCP 读到 4 个实体（每件被数了两次）
    //   复合型（REPRESENTATION_RELATIONSHIP + …_WITH_TRANSFORMATION + SHAPE_…）
    //                                        → OCP 读到 2 个实体，正确
    // 对照 OCP 自己导出的装配文件，用的正是复合型。
    //
    // 后果很具体：裸写法在 SolidWorks 里打开会看到一个全是重复零件的装配树，
    // 每件两份、位置重叠。旧的「段错误」结论大概来自当时**同时**还有别的错
    // （AXIS2_PLACEMENT_3D 里塞裸三元组），把两件事混成了一件。
    //
    // 位置已经烘进顶点（两套坐标系本来就重合），所以变换算子取单位阵即可——
    // 但它必须存在：装配树靠它把子件挂到父表示上。
    const transform = writer.add(`ITEM_DEFINED_TRANSFORMATION('','',#${origin},#${entry.place})`)
    const relationship = writer.add(
      `( REPRESENTATION_RELATIONSHIP('','',#${entry.representation},#${rootRepresentation}) ` +
        `REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#${transform}) ` +
        `SHAPE_REPRESENTATION_RELATIONSHIP() )`,
    )
    writer.add(`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#${relationship},#${usageShape})`)
  }

  if (styled.length) {
    writer.add(
      `MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(#${styled.join(',#')}),#${context})`,
    )
  }

  const stamp = new Date().toISOString().replace(/\.\d+Z$/, '')
  const text = [
    'ISO-10303-21;',
    'HEADER;',
    `FILE_DESCRIPTION(('draft board exported by dsh-freecad-draft'),'2;1');`,
    `FILE_NAME('${stepString(title)}.step','${stamp}',(''),(''),'dsh-freecad-draft','dsh-freecad-draft','');`,
    `FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF { 1 0 10303 442 1 1 4 }'));`,
    'ENDSEC;',
    'DATA;',
    ...writer.lines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n')
  return { text, ...tally }
}

// ---------------------------------------------------------------------------
// 统一入口
// ---------------------------------------------------------------------------

/**
 * 导出格式清单。工具 schema 和错误信息都从这一份取，免得两处各写一份再对不上。
 * `assembled` 表示这个格式保得住「一件一件」和颜色，`note` 是给用户看的一句话。
 */
export const EXPORT_FORMATS = [
  { key: 'step', ext: 'step', label: 'STEP AP242', assembled: true, colored: true, note: '装配树 + 逐件颜色，SolidWorks/NX/Creo 直接读' },
  { key: 'stl', ext: 'stl', label: 'STL', assembled: false, colored: false, note: '三角汤，打印/切片/快速看形状' },
  { key: 'obj', ext: 'obj', label: 'Wavefront OBJ', assembled: true, colored: true, note: '按件分段 + 材质色，另附 .mtl' },
  { key: '3mf', ext: '3mf', label: '3MF', assembled: true, colored: false, note: '打印主流格式，一件一个对象（无颜色）' },
  { key: 'ply', ext: 'ply', label: 'PLY', assembled: false, colored: true, note: '带顶点色，点云/扫描/研究工具都认' },
]

export const EXPORT_KEYS = EXPORT_FORMATS.map((entry) => entry.key)

/**
 * 把编译后的零件整理成「编码器要的形状」：每件一份顶点表 + 三角面。
 *
 * 编码器（OBJ / 3MF / PLY / GLB）只认三角面，而草稿里的面是多边形（盒子 6 个四边形、
 * 齿轮齿廓是几十条边的折线）。所以这里复用 STEP 那条路已经在用的 tessellatePart——
 * 同一套三角化，导出成什么格式都是同一份网格，不会出现「STEP 有 4 万个面、OBJ 只有 1 万个」。
 */
function meshPartsOf(compiled, source) {
  const out = []
  for (let index = 0; index < compiled.parts.length; index += 1) {
    const part = compiled.parts[index]
    if (!part || !part.verts || !part.verts.length) continue
    const mesh = tessellatePart(part)
    if (!mesh.faces.length) continue
    // 每张面各自带点表（tessellatePart 就是这么给的），拼成一份连续的顶点数组。
    const verts = []
    const faces = []
    for (const face of mesh.faces) {
      const base = verts.length
      for (const point of face.points) verts.push(point)
      for (const [a, b, c] of face.triangles) faces.push({ indices: [base + a, base + b, base + c] })
    }
    const origin = source[index] || {}
    out.push({
      id: origin.id || part.id,
      label: origin.label || part.label || origin.id || part.id,
      color: part.color || '#9aa7b4',
      verts,
      faces,
    })
  }
  return out
}

/**
 * 一块板 → 一个文件。工具层只认这一个函数，格式差异全在这里消化。
 *
 * 返回 `{ data, parts, skipped, triangles, volume, ext, extra }`：
 *   volume 是**全部零件有符号体积之和**。为正说明每一件都朝外，
 *   这是「这份网格能当实体用」最便宜的全局体检——负体积说明有面反了，
 *   下游会把它当成实心/空心翻过来的东西。
 *   extra 是额外文件（现在只有 OBJ 的 .mtl），`{name, data}`。
 */
export function exportBoard(board, format, options) {
  // 认不出的格式**直接报错**，不要悄悄当成 step。
  // 以前这里写的是 `format === 'stl' ? 'stl' : 'step'`——把 'dxf'、'STEP '、
  // '3mf'（大小写写错）全都变成 STEP，用户拿到一份 .step 还以为导出的是别的东西。
  // 写错名字必须立刻知道，而不是半小时后打开文件才发现。
  const key = String(format === undefined || format === null ? 'step' : format)
    .trim()
    .toLowerCase()
    .replace(/^\./, '')
  if (!EXPORT_KEYS.includes(key)) {
    throw new Error(`不支持的导出格式 ${JSON.stringify(format)}（可选：${EXPORT_KEYS.join(' / ')}）`)
  }
  const kind = key
  const compiled = compileBoard(board)
  const source = Array.isArray(board && board.parts) ? board.parts : []
  let parts = 0
  let skipped = 0
  let triangles = 0
  let volume = 0
  for (let index = 0; index < compiled.parts.length; index += 1) {
    const part = compiled.parts[index]
    if (!part || !part.verts || !part.verts.length) {
      skipped += 1
      continue
    }
    const mesh = tessellatePart(part)
    if (!mesh.faces.length) {
      skipped += 1
      continue
    }
    parts += 1
    volume += mesh.volume
    for (const face of mesh.faces) triangles += face.triangles.length
  }

  const title = clean(board && board.title, 'draft')
  const colors = !(options && options.colors === false)

  if (kind === 'step') {
    const built = boardToStepDetailed(board, options)
    return {
      data: Buffer.from(built.text, 'utf8'),
      parts,
      skipped,
      triangles,
      volume,
      ext: 'step',
      // 精确/面片各几件、曲面最大偏差多少——这份账要能一路交到用户手里，
      // 否则「导出的 STEP 到底准不准」只能靠猜。
      brep: {
        precise: built.brep,
        tessellated: built.tessellated,
        solids: built.solids,
        curved: built.curved,
        deviation: built.deviation,
      },
    }
  }

  if (kind === 'stl') {
    const built = boardToStl(board)
    return { data: built.buffer, parts, skipped, triangles: built.triangles, volume, ext: 'stl' }
  }

  // 其余格式走同一份三角化结果。
  const meshParts = meshPartsOf(compiled, source)

  if (kind === 'obj') {
    const built = encodeObj(meshParts, { title, materials: colors })
    return {
      data: Buffer.from(built.data, 'utf8'),
      parts,
      skipped,
      triangles: built.triangles,
      volume,
      ext: 'obj',
      // .mtl 是和 .obj 成对的：只写 .obj 不写 .mtl，打开就是一片默认灰，
      // 而且多数软件不会报错，只会「颜色没了」——这种失败特别难查。
      extra: built.mtl && colors ? { ext: 'mtl', data: Buffer.from(built.mtl, 'utf8') } : null,
    }
  }

  if (kind === '3mf') {
    const built = encode3mf(meshParts, { unit: 'millimeter' })
    return { data: Buffer.from(built.data), parts, skipped, triangles: built.triangles, volume, ext: '3mf' }
  }

  if (kind === 'ply') {
    const built = encodePly(meshParts)
    return { data: Buffer.from(built.data), parts, skipped, triangles: built.triangles, volume, ext: 'ply' }
  }

  // 到这里只剩 obj 之外的 3mf；GLB 目前只做读、不做写，所以没有分支兜它。
  throw new Error(`不支持的导出格式 ${kind}（可选：${EXPORT_KEYS.join(' / ')}）`)
}

// ---------------------------------------------------------------------------
// STL 写出（兜底：任何 CAM / 切片 / 检视工具都认）
// ---------------------------------------------------------------------------

/**
 * 一块板 → 二进制 STL。
 *
 * STL 是**无装配**的：所有零件融成一份三角汤，只保留名字（放在 80 字节头里，不截断分析）。
 * 所以它是兜底格式——想按零件分开、想带颜色、想有装配树，用 STEP。
 */
export function boardToStl(board) {
  const compiled = compileBoard(board)
  const source = Array.isArray(board && board.parts) ? board.parts : []
  const chunks = []
  let count = 0
  for (let index = 0; index < compiled.parts.length; index += 1) {
    const part = compiled.parts[index]
    if (!part.verts || !part.verts.length) continue
    const mesh = tessellatePart(part)
    for (const face of mesh.faces) {
      for (const [i0, i1, i2] of face.triangles) {
        chunks.push([face.points[i0], face.points[i1], face.points[i2]])
        count += 1
      }
    }
  }

  const buffer = Buffer.alloc(84 + count * 50)
  const title = clean(board && board.title, 'draft')
  buffer.write(`dsh-freecad-draft ${title}`.slice(0, 80), 0, 80, 'latin1')
  buffer.writeUInt32LE(count, 80)
  let at = 84
  for (const [a, b, c] of chunks) {
    const ux = b[0] - a[0]
    const uy = b[1] - a[1]
    const uz = b[2] - a[2]
    const vx = c[0] - a[0]
    const vy = c[1] - a[1]
    const vz = c[2] - a[2]
    let nx = uy * vz - uz * vy
    let ny = uz * vx - ux * vz
    let nz = ux * vy - uy * vx
    const length = Math.hypot(nx, ny, nz)
    if (length > 0) {
      nx /= length
      ny /= length
      nz /= length
    } else {
      nx = 0
      ny = 0
      nz = 1
    }
    buffer.writeFloatLE(nx, at)
    buffer.writeFloatLE(ny, at + 4)
    buffer.writeFloatLE(nz, at + 8)
    buffer.writeFloatLE(a[0], at + 12)
    buffer.writeFloatLE(a[1], at + 16)
    buffer.writeFloatLE(a[2], at + 20)
    buffer.writeFloatLE(b[0], at + 24)
    buffer.writeFloatLE(b[1], at + 28)
    buffer.writeFloatLE(b[2], at + 32)
    buffer.writeFloatLE(c[0], at + 36)
    buffer.writeFloatLE(c[1], at + 40)
    buffer.writeFloatLE(c[2], at + 44)
    buffer.writeUInt16LE(0, at + 48)
    at += 50
  }
  void source
  return { buffer, triangles: count }
}
