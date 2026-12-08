/**
 * 独立量测：把「这一版到底动没动、动的是不是该动的那一件、固定的地方有没有跟着动」量出来。
 *
 * ## 它和渲染/仿真的分工
 *
 * `core.js` 的 `simulate()` 回答的是「按传动比，每件该转多快」——那是**转速**。
 * `core.js` 的 `createAnimation()` 回答的是「画面怎么动」——那是**给人看的**。
 * 这个模块回答的是第三种问题，也是上一版从来没回答过的那一种：
 *
 *   **给一个输入，执行件相对它的基准走了多少毫米；说好不动的件，有没有跟着动。**
 *
 * 三者共用同一份 `board` 和同一套姿态推进（见 `solveAssembly`），
 * 所以「画面」「读数」「交付物」属于同一修订。渲染层要画运动时也该来取这里的姿态，
 * 否则又是「画一套、量一套」。
 *
 * ## 为什么转速不等于动作
 *
 * 实测：三轴铣床板驱动 Y 电机，仿真报丝杠在转——**丝杠确实在转**。
 * 但鞍座没走。因为「丝杠转」和「鞍座走」之间隔着两个必须成立的环节：
 *   1. 丝杠与螺母之间要有旋转→平移的转换（导程）
 *   2. 螺母与鞍座之间要有刚性连接
 *   3. 还要有止转：螺母不转，它才会走
 * 上一版一个环节都不检查，于是 `slides` 里永远只有 `rack`（core.js:9699-9734），
 * 丝杠、滑台、螺母座全部落在形状白名单外，永久静止，而进度条照样 100%。
 *
 * ## 一条硬规矩
 *
 * **量不出来就说量不出来，不许补一个数出来。**
 * 缺导程、缺输入、缺基准、缺基准件几何，都返回 `status:'insufficient'` 加具体缺什么。
 * 用户原话：「没有 spin 就什么都不算——不能凭空编一个转速出来。」
 * 这条比任何一条检查都重要：一个编出来的数会被拿去选电机、算惯量、判堵转。
 *
 * 单位：毫米、弧度（内部）/ 度（对外）、rpm。坐标 Z 向上。
 */

import {
  axisOfPart,
  holesOf,
  labelOf,
  obbPenetration,
  portWorld,
} from './core.js'

const DEG = Math.PI / 180

/** 姿态解算的容差：小于这个数就不算动了。 */
const MOVE_TOL = 0.01

/**
 * 「刚性连接」——这些关系成立时，两件**一起动**。
 *
 * 注意 `mount` 不在这里：装在丝杠上的螺母不是刚性的，它**转换**运动。
 * 这个区分就是「丝杠转了、螺母走了」那一环。见 conversionOf。
 */
const RIGID_LINKS = new Set(['bolt', 'press', 'pin', 'weld'])

/** 声明为「允许接触」的关系不算刚性连接，但算「贴住了」。 */
const CONTACT_LINKS = new Set(['slide', 'auto'])

function isObj(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function finite(value) {
  return typeof value === 'number' && isFinite(value)
}

function round(value, digits) {
  const factor = Math.pow(10, digits === undefined ? 3 : digits)
  return Math.round(value * factor) / factor
}

function add(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

function sub(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

function scale(a, k) {
  return [a[0] * k, a[1] * k, a[2] * k]
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function norm(a) {
  const length = Math.hypot(a[0], a[1], a[2])
  return length > 1e-12 ? [a[0] / length, a[1] / length, a[2] / length] : [0, 0, 1]
}

function length(a) {
  return Math.hypot(a[0], a[1], a[2])
}

function triple(value, fallback) {
  if (!Array.isArray(value) || value.length < 3) return fallback
  return [finite(value[0]) ? value[0] : fallback[0], finite(value[1]) ? value[1] : fallback[1], finite(value[2]) ? value[2] : fallback[2]]
}

/** 绕「过 center、方向 axis」的直线转 angle 弧度。 */
export function rotateAbout(pos, center, axis, angle) {
  const u = norm(axis)
  const v = sub(pos, center)
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  // Rodrigues：v·cos + (u×v)·sin + u(u·v)(1−cos)
  const rotated = add(
    add(scale(v, cos), scale(cross(u, v), sin)),
    scale(u, dot(u, v) * (1 - cos)),
  )
  return add(center, rotated)
}

/** 零件的本地 Z 轴在世界里的方向（和 core.axisOfPart 同一个约定）。 */
function worldAxis(part) {
  return norm(axisOfPart(part))
}

/**
 * 轴向件（丝杠 / 蜗杆）的导程：转一圈走多远。
 *
 * 三种写法，按可靠性从高到低：
 *   part.lead      直接写（毫米 / 转）—— 最可靠，优先
 *   part.pitch     × starts（螺距 × 头数）—— 多头的丝杠就是这样
 *   starts × 螺距估算（直径的 1/6）—— **估算**，会在结果里标成 assumed
 *
 * 没有导程的丝杠**量不出位移**。这不是「用默认值兜一下」的场合：
 * 一颗 M8 的螺母和一个 5mm 导程的丝杠，转两圈差 10mm 还是 2mm，
 * 直接决定这台机器的分辨率，编一个数等于把结论弄反。
 */
export function leadOf(part) {
  if (!part) return { value: 0, source: 'missing' }
  if (finite(part.lead) && part.lead > 0) return { value: part.lead, source: 'lead' }
  const starts = finite(part.starts) && part.starts >= 1 ? Math.round(part.starts) : 1
  if (finite(part.pitch) && part.pitch > 0) return { value: part.pitch * starts, source: 'pitch' }
  // 丝杠默认尺寸是 [直径, 长度]；没有螺距时按直径的 1/6 估一个，
  // **但一定要标出来**：这个数只是让量测能往下走，不是设计结论。
  const dia = Array.isArray(part.dims) ? part.dims[0] : 0
  if (finite(dia) && dia > 0) return { value: round((dia / 6) * starts, 3), source: 'assumed' }
  return { value: 0, source: 'missing' }
}

/**
 * 姿态解算：每一件在这一「工况」下处在哪儿。
 *
 * 做法是**正向运动学**，不是重新排版：
 *   1. 每件先站在自己这一版算出来的位置（`normalize` 的成果），不重排。
 *   2. 给每个输入（`design.requirements.inputs`）算出它驱动的那个件怎么动。
 *   3. 沿**刚性关系**把它带动的东西一起推过去。
 *   4. 冲突（一件被两个输入以不同方式带动）**不静默取一个**，记进 `conflicts`。
 *
 * 为什么不在这里重新求解约束：`normalize` 已经把 place/mount/insert/move/seat/meshed
 * 全部解过了，那套解算有 400 多个测试盯着。这里再解一遍等于开第二套几何，
 * 迟早两边答案不一样——上一版 `headsOf` 和 `holesOf` 对同一个孔给出两个 z 就是这么坏的。
 * 这里只做**运动**：在已解好的构型上推姿态。
 */
export function solveAssembly(board) {
  const parts = Array.isArray(board && board.parts) ? board.parts : []
  const byId = new Map(parts.map((part) => [part.id, part]))

  /** 静止姿态：这一版 `normalize` 算出来的位置，谁都不动的时候就是这样。 */
  const rest = new Map()
  for (const part of parts) {
    rest.set(part.id, {
      id: part.id,
      pos: triple(part.at, [0, 0, 0]),
      axis: worldAxis(part),
      rot: Array.isArray(part.rot) ? part.rot : [0, 0, 0],
    })
  }

  // ---- 刚性邻接表 ---------------------------------------------------------
  //
  // 谁和谁一起动。三个来源都算上，因为它们在板子上说的是同一件事：
  //   links 里的 bolt/press/pin/weld  —— 显式声明
  //   place / insert                  —— 「贴在这件上」「压进这件里」
  //   mount                           —— 「套在这根轴上」
  const rigid = new Map(parts.map((part) => [part.id, new Set()]))
  const link = (a, b) => {
    if (!a || !b || a === b) return
    if (!rigid.has(a) || !rigid.has(b)) return
    rigid.get(a).add(b)
    rigid.get(b).add(a)
  }

  for (const item of Array.isArray(board && board.links) ? board.links : []) {
    if (!item || typeof item !== 'object') continue
    // 只有 bolt / press / pin / weld 进刚性边。
    //
    // `coaxial` 和 `idler` **不在** RIGID_LINKS 里，这是刻意的：
    // 同轴只说明「两件绕同一条轴」，不说明「一起动」——齿轮和轴同轴，
    // 但惰轮转轴不转也是常见构型。真实板上「Y 丝杠 和 Y 进给滑块」写了 coaxial，
    // 要是让它进刚性边，滑块就被当刚性件跟着丝杠转；转换那一步又让它沿轴走 10mm，
    // 两笔叠起来报出「p9 被 p14 和 p22 同时带到两个不同位置」——
    // 那是程序自己造的过约束，板上没有对应的错误。
    // 这句「同轴只证同轴」在代码里就是白名单本身，不需要额外一排 if。
    if (!RIGID_LINKS.has(item.kind)) continue
    const a = String(item.a || '').split('/')[0]
    const b = String(item.b || '').split('/')[0]
    link(a, b)
  }

  // `mount` 有一个**必须排除**的情形：驱动源本身装在被驱动的轴上。
  // 真实台式铣床板上就是这样——「Y 步进电机」写的是 mount:{on:"Y 丝杠"}，
  // 它是**动力源**，不是螺母；把它当螺母处理会得到「电机被丝杠带着走了 150mm」
  // 这种荒谬结论（实测报出来是「过约束，差 5.33mm」，而真正的问题是鞍座没连上）。
  //
  // 判据：**有 spin 的件是源，不是从动件。** 所以：
  //   有 spin            → 它是驱动，不转换、也不被带
  //   没 spin 且套在丝杠上 → 螺母（运动转换件，走 lead×圈数）**不建刚性边**
  //   套在别的轴上        → 普通套装件（跟着轴一起转）
  //
  // 螺母**不能**进刚性集合，这一条是实测换来的：它套在丝杠上，通常还有
  // insert / place 指向那根丝杠，于是会被当套装件跟丝杠一起转；随后转换那一步
  // 又让它沿轴走 10mm。两笔叠在一起，程序报出「p22 被 p14 和 p22 同时带到
  // 两个不同位置」——那是**程序自己造的过约束**，板上没有对应的错误。
  // 物理上也对：螺母套在丝杠上，但它不跟丝杠一起转（有止转），只沿轴走。
  const converterHosts = new Set()
  for (const part of parts) {
    // `place` 是**落位关系**，不是刚性连接。
    //
    // 这条判据比它看起来细：place 说的是「这一版它落在这个面上」，
    // 不说明「它和宿主一起动」。真实的 Y 鞍座就是 place:{on:"底座/top"}——
    // 它落在底座上，但它要沿 Y 走。把 place 当刚性边，
    // 整个鞍座就被钉死在底座上了（实测：量出来「鞍座被 p14 和 p22 同时带到
    // 两个不同位置」）。
    //
    // 那为什么以前要建这条边？因为**旧版只有 place 能表达「跟着宿主走」**。
    // 现在有 links 的 bolt/press/weld 专门表达刚性，place 就该退回它本来的语义：
    // 「这一版的落位参考面」。真要表达「焊在底座上」，写 weld。
    //
    // 同理 `insert`（压进孔里）也是一样的道理——压配确实传力，
    // 但压进机架孔的轴承座不会跟着轴转。所以 insert 也不进刚性边，
    // 要传力就写 links 的 press/bolt。
    if (part.mountedOn && part.mountedOn.host) {
      const host = byId.get(part.mountedOn.host)
      const hostIsScrew = host && (host.shape === 'screw' || host.shape === 'worm')
      if (!hostIsScrew) link(part.id, part.mountedOn.host)
      // 套在丝杠上的、又不是驱动源的：这是运动转换件（螺母），登记它的宿主。
      else if (!(finite(part.spin) && part.spin !== 0)) converterHosts.add(host.id)
    }
  }

  // 转换件（螺母）从所有刚性边里摘掉：它和丝杠之间是**运动转换**，不是刚性连接。
  // 摘的位置必须在 `link` 都被建完之后、姿态推演之前。
  for (const hostId of converterHosts) {
    const host = byId.get(hostId)
    if (!host) continue
    const nuts = parts.filter((part) => {
      if (!part.mountedOn || part.mountedOn.host !== hostId || part.id === hostId) return false
      if (finite(part.spin) && part.spin !== 0) return false
      return !['bearing', 'washer', 'sleeve'].includes(part.shape)
    })
    for (const nut of nuts) {
      // 只摘「和丝杠之间」那条边。螺母和滑台之间的螺栓连接要留着——
      // 那正是「螺母走了、滑台跟着走」的通路，摘错了整台机器量出来就是不动。
      if (rigid.has(hostId)) rigid.get(hostId).delete(nut.id)
      if (rigid.has(nut.id)) rigid.get(nut.id).delete(hostId)
    }
  }

  // ---- 输入 ---------------------------------------------------------------
  const inputs = collectInputs(board, byId)

  const poses = new Map()
  for (const [id, base] of rest) {
    poses.set(id, {
      id,
      base: base.pos.slice(),
      pos: base.pos.slice(),
      axis: base.axis.slice(),
      disp: [0, 0, 0],
      angle: 0,
      driver: null,
      motion: '',
    })
  }

  const conflicts = []
  const notes = []
  let moved = false

  for (const input of inputs) {
    const driver = byId.get(input.part)
    if (!driver) {
      notes.push({ code: 'input-missing-part', part: input.part, text: `输入作用在 ${input.part}，但板上没有这一件` })
      continue
    }
    const result = applyInput({ board, byId, poses, rest, rigid, input, driver, conflicts })
    if (result.applied > 0) moved = true
    for (const note of result.notes) notes.push(note)
  }

  // 没被任何输入带到、却坐在「转换件」上的零件：它们不会动。
  // 这不是错误，是事实——报出来让人知道为什么它是静止的。
  const converters = []
  for (const hostId of converterHosts) {
    const host = byId.get(hostId)
    const nuts = parts.filter((part) => part.mountedOn && part.mountedOn.host === hostId)
    converters.push({
      host: hostId,
      hostLabel: host ? labelOf(host) : hostId,
      nuts: nuts.map((part) => part.id),
      lead: leadOf(host),
    })
  }

  return { ok: true, rest, poses, byId, inputs, conflicts, notes, moved, converters }
}

/**
 * 收集输入。两个来源：
 *   design.requirements.inputs  —— 用户/模型声明的「输入是什么」（新的、有类型的）
 *   零件上的 spin               —— 上一版就有的写法（保留兼容，别让老板子失去意义）
 *
 * 声明过的优先。同一件既有 spin 又有一条 input 时不重复驱动（否则位移翻倍，
 * 而且「转两圈」这句会被算成「转四圈」——一个静默翻倍比报错难查得多）。
 */
function collectInputs(board, byId) {
  const out = []
  const seen = new Set()
  const design = isObj(board && board.design) ? board.design : {}
  const requirements = isObj(design.requirements) ? design.requirements : {}
  for (const item of Array.isArray(requirements.inputs) ? requirements.inputs : []) {
    if (!isObj(item) || !item.part) continue
    const kind = item.kind === 'linear' ? 'linear' : 'rotation'
    // 圈数从哪里来，三条路，按语义强弱排：
    //   1. `turns`  —— 「转几圈」，最直白、无歧义，优先。
    //   2. `value` + `unit` —— 老写法（value:2 unit:'rev'）。
    //   3. `spin`  —— **只有转速，没有时长**，算不出圈数：必须报 turns-unknown，
    //      绝不能拿 60 rpm 当「转 60 圈」。
    //
    // 第 3 条踩过：`{part:"motor", spin:60}` 曾经被写进 value、unit 留空，
    // `turnsOf` 见到空 unit 就把 60 当圈数，量出来差 6 倍，
    // 界面报的是「实测 0 mm，预期 10 mm」——**看起来是机械装错了**。
    const declared = finite(item.turns) ? item.turns : NaN
    const hasValue = finite(item.value)
    const spinOnly = !isFinite(declared) && !hasValue && finite(item.spin)
    const value = isFinite(declared)
      ? declared
      : hasValue
        ? item.value
        : NaN
    const unit = isFinite(declared) ? 'rev' : typeof item.unit === 'string' ? item.unit : ''
    // 只有转速的，交给 turnsOf 走 spin 那条分支（它按设计返回 NaN → turns-unknown）。
    if (spinOnly) {
      seen.add(`${item.part}:${kind}`)
      out.push({
        source: 'spin',
        id: item.id,
        part: item.part,
        kind: 'rotation',
        value: item.spin,
        unit: 'rpm',
      })
      continue
    }
    if (!isFinite(value) || value === 0) continue
    seen.add(`${item.part}:${kind}`)
    out.push({
      source: 'design',
      id: item.id,
      part: item.part,
      kind,
      // rotation：圈数（value 单元由 unit 说）；linear：毫米
      value,
      unit,
    })
  }
  for (const part of byId.values()) {
    if (!finite(part.spin) || part.spin === 0) continue
    if (seen.has(`${part.id}:rotation`)) continue
    out.push({ source: 'spin', id: `spin-${part.id}`, part: part.id, kind: 'rotation', value: part.spin, unit: 'rpm' })
  }
  return out
}

/** 把一个输入推进姿态表。返回这一路推动了多少件、以及过程中的说明。 */
function applyInput(context) {
  const { board, byId, poses, rest, rigid, input, driver, conflicts } = context
  const notes = []
  let applied = 0

  if (input.kind === 'linear') {
    // 直接给位移：沿这件自己的轴向（回转体）或它自己的长度方向。
    const axis = driver.shape === 'rack' ? rackTravelAxis(driver) : worldAxis(driver)
    const delta = scale(axis, input.value)
    applied += pushRigid({
      poses,
      rest,
      rigid,
      conflicts,
      seedId: driver.id,
      transform: (pose) => ({ pos: add(pose.pos, delta), disp: add(pose.disp, delta), angle: pose.angle, motion: 'translate' }),
      motion: 'translate',
      driverId: driver.id,
    })
    notes.push({ code: 'input-linear', part: driver.id, text: `${driver.id} 沿轴平移 ${round(input.value, 2)} mm` })
    return { applied, notes }
  }

  // ---- 转动输入 -----------------------------------------------------------
  //
  // value 的单位决定它是什么：rpm 是「转多快」，圈/r/rev 是「转多少」。
  // 量位移要的是**转过的总角度**，所以两者都能用，但要说清是怎么换算的。
  const turns = turnsOf(input, byId.get(input.part))

  // 「转多快」不等于「转了多少」——**没有时长就没有角度**。
  //
  // 这一条以前没写，症状是实测抓到的：一块只写了 `spin:300`（rpm）、
  // 没有 `design.requirements.inputs` 时长的板子，`turnsOf` 按设计返回 NaN
  // （它是对的：缺时长算不出圈数），可 `applyInput` 没检查，
  // `NaN * 2π = NaN` 就被当成转角推进了姿态表——
  // 于是**每一件姿态都成了 NaN**，量出来是「实测 NaN mm，预期 10 mm，差 NaN」。
  //
  // 三件坏事同时发生，而且一件都不报：
  //   1. `NaN > MOVE_TOL` 是 false，所以「动了的件」列表是空的——
  //      诊断段据此判定「一步都没动」，报出一条**板上并不存在**的断链；
  //   2. 摘要里直接印出 `NaN`，用户读到的是一句没法质疑的话；
  //   3. 后面所有按位移比的判据（基准有没有跟着动、量测是否吻合）
  //      全部静默走 false 分支——一个 NaN 把整条量测链变成了「全部看起来正常」。
  //
  // 所以这里必须**在推进姿态之前**停住，并把「缺什么」交回上层：
  // 这属于 `insufficient`（证据不足），不是 `failed`（量出来不对）。
  // 用户原话：「没有 spin 就什么都不算」；补上时长之前，它连算都不该算。
  if (!isFinite(turns)) {
    return {
      applied: 0,
      notes: [{
        code: 'turns-unknown',
        part: input.part,
        text: input.source === 'spin'
          ? `${input.part} 只写了转速 ${input.value} rpm，没有「转多久」——转多少圈算不出来，位移也就量不出来`
          : `${input.part} 的输入 ${input.value}${input.unit || ''} 换算不出圈数`,
        hint: input.source === 'spin'
          ? `要么在 design.requirements.inputs 里写 {kind:"rotation", part:"${input.part}", value:2, unit:"rev"}（转两圈），`
            + '要么给这件补 lead 并在观测里写 expect——转速只能算「转多快」，算不出「走了多远」'
          : '检查 unit：圈写 rev/r，角度写 deg，弧度写 rad',
      }],
    }
  }

  const angle = turns * Math.PI * 2
  const axis = worldAxis(driver)
  const center = rest.get(driver.id).pos

  // 1) 这件自己转（绕自己的轴心，位置不动）。
  applied += pushRigid({
    poses,
    rest,
    rigid,
    conflicts,
    seedId: driver.id,
    transform: (pose) => {
      const next = rotateAbout(pose.pos, center, axis, angle)
      return {
        pos: next,
        disp: sub(next, pose.base),
        angle: pose.angle + angle,
        motion: 'rotate',
      }
    },
    motion: 'rotate',
    driverId: driver.id,
  })

  // 2) 它是丝杠/蜗杆：套在上面的螺母沿轴向走 lead × 圈数。
  //
  //    这一条就是「丝杠转、螺母走」。要不要成立还差一个**止转**：
  //    螺母要是跟着转，它就不会走。止转不在这里判（这里只管姿态），
  //    由 firstBreak 里的 `no-anti-rotation` 报出来。
  if (driver.shape === 'screw' || driver.shape === 'worm') {
    const lead = leadOf(driver)
    if (!(lead.value > 0)) {
      notes.push({
        code: 'lead-missing',
        part: driver.id,
        text: `${driver.id} 没有导程（lead），转多少圈都算不出螺母走多远`,
      })
    } else {
      const distance = lead.value * turns
      const delta = scale(axis, Math.sign(distance) * Math.abs(distance))
      // 同轴但在同一根丝杠上的螺母：`mountedOn.host === driver.id`
      //
      // 排除两类**不是螺母**的件：
      //   有 spin 的（装在这根丝杠上的电机——它是源，不会被丝杠带着走）
      //   轴承/轴承座/套（它们跟着丝杠转，但不沿轴输出位移）
      //
      // 这个排除是有代价的实测换来的：真实台式铣床板上「Y 步进电机」写的是
      // mount:{on:"Y 丝杠"}，被当成螺母之后，量出来是「电机沿轴走了 150mm」，
      // 而真正的问题（鞍座和滑块没连上）一条都报不出来。
      const nuts = [...byId.values()].filter((part) => {
        if (!part.mountedOn || part.mountedOn.host !== driver.id || part.id === driver.id) return false
        if (finite(part.spin) && part.spin !== 0) return false
        return !['bearing', 'washer', 'sleeve'].includes(part.shape)
      })
      for (const nut of nuts) {
        // **先把螺母从它的宿主那里摘下来**（只在这份姿态推演里摘，不改板）。
        //
        // 为什么必须摘：螺母在板上的写法是 mount:{on:"丝杠"}，而 visits 里
        // 丝杠转动的 pushRigid 已经把「和丝杠刚接的东西」一起推过了——
        // 螺母顺着 mount 也在那一批里（它套在丝杠上）。于是：
        //   第 1 轮：丝杠转 → 螺母跟着转（作为套装件）
        //   第 2 轮：转换 → 螺母要沿轴走 10mm
        // 两轮的位移叠加/互斥，就报出「p22 被 p14 和 p22 同时带到两个不同位置」——
        // 那是**程序自己造的过约束**，板上没有任何对应的错误。
        //
        // 物理上也该摘：螺母套在丝杠上，但它**不跟丝杠一起转**（有止转）。
        // 它沿轴向走，不走圆周。所以它在姿态推演里和丝杠不是刚性的。
        if (rigid.has(driver.id)) rigid.get(driver.id).delete(nut.id)
        if (rigid.has(nut.id)) rigid.get(nut.id).delete(driver.id)
        // 清掉它在上一轮被当作套装件记下的驱动者，否则 pushRigid 会判成冲突。
        const nutPose = poses.get(nut.id)
        if (nutPose && nutPose.driver === driver.id) {
          nutPose.driver = null
          nutPose.pos = nutPose.base.slice()
          nutPose.disp = [0, 0, 0]
          nutPose.angle = 0
        }
        applied += pushRigid({
          poses,
          rest,
          rigid,
          conflicts,
          seedId: nut.id,
          transform: (pose) => ({ pos: add(pose.pos, delta), disp: add(pose.disp, delta), angle: pose.angle, motion: 'translate' }),
          motion: 'translate',
          driverId: nut.id,
        })
        notes.push({
          code: 'conversion',
          part: nut.id,
          text: `${driver.id} 转 ${round(turns, 3)} 圈 → 螺母 ${nut.id} 沿轴走 ${round(distance, 3)} mm（导程 ${lead.value}${lead.source === 'assumed' ? '，按直径估的，要写成 lead' : ''}）`,
          assumed: lead.source === 'assumed',
        })
      }
      if (!nuts.length) {
        notes.push({
          code: 'no-nut',
          part: driver.id,
          text: `${driver.id} 是丝杠，但板上没有套在它上面的螺母（mount:{on:"${driver.id}"}）——转动传不出去`,
        })
      }
    }
  }

  // 3) 齿条：沿自己长度方向走。core 的 simulate 已经算过速比，这里按同一套几何推。
  if (driver.shape === 'rack') {
    const mates = [...byId.values()].filter((part) => {
      const links = Array.isArray(board.links) ? board.links : []
      return links.some(
        (item) =>
          item &&
          ((item.a === driver.id && String(item.b).split('/')[0] === part.id) ||
            (item.b === driver.id && String(item.a).split('/')[0] === part.id)),
      )
    })
    for (const mate of mates) {
      const pitch = Array.isArray(mate.dims) ? mate.dims[0] : 0
      if (!(pitch > 0)) continue
      const teeth = finite(mate.teeth) && mate.teeth > 0 ? mate.teeth : 20
      const travel = turns * Math.PI * pitch
      const delta = scale(rackTravelAxis(driver), travel)
      applied += pushRigid({
        poses,
        rest,
        rigid,
        conflicts,
        seedId: driver.id,
        transform: (pose) => ({ pos: add(pose.pos, delta), disp: add(pose.disp, delta), angle: pose.angle, motion: 'translate' }),
        motion: 'translate',
        driverId: driver.id,
      })
      notes.push({
        code: 'rack-travel',
        part: driver.id,
        text: `齿条 ${driver.id} 走 ${round(travel, 3)} mm（配对 ${mate.id} ⌀${pitch}，${teeth} 齿）`,
      })
      break
    }
  }

  return { applied, notes }
}

/**
 * 输入的「圈数」。
 *
 * 这里是全篇最容易出错的一处换算，所以说明白：
 *   unit 写了 rev/r/圈/turn  → value 就是圈数
 *   unit 写了 rpm（或不写但来源是 spin）→ value 是**每分钟**转数，
 *     要配一个「转多久」才有圈数；没给时长就没法量，返回 NaN 让上层报证据不足。
 *   带 degree/deg 的 → value 是角度
 *
 * 不写 unit 的 rotation 输入按「圈」算——那是模型最自然的写法。
 */
function turnsOf(input, part) {
  const unit = String(input.unit || '').toLowerCase()
  const value = input.value
  if (unit === 'rev' || unit === 'r' || unit === '圈' || unit === 'turn' || unit === 'turns') return value
  if (unit === 'deg' || unit === 'degree' || unit === '°') return value / 360
  if (unit === 'rad') return value / (Math.PI * 2)
  if (unit === 'rpm' || unit === '') {
    // spin 的语义是转速；没有时长就量不了位移。
    if (input.source === 'spin') return NaN
    return value
  }
  return value
}

/** 齿条走的方向：它自己的长度方向（本地 +X），不是它的回转轴。 */
function rackTravelAxis(part) {
  const rot = Array.isArray(part.rot) ? part.rot : [0, 0, 0]
  const m = rotationOf(rot)
  return norm([m[0][0], m[1][0], m[2][0]])
}

function rotationOf(rot) {
  const rx = (rot[0] || 0) * DEG
  const ry = (rot[1] || 0) * DEG
  const rz = (rot[2] || 0) * DEG
  const cx = Math.cos(rx)
  const sx = Math.sin(rx)
  const cy = Math.cos(ry)
  const sy = Math.sin(ry)
  const cz = Math.cos(rz)
  const sz = Math.sin(rz)
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ]
}

/**
 * 从一件出发，沿刚性关系把同一个变换推给所有跟它一体的件。
 *
 * 冲突的处理是这里唯一需要小心的地方：一件被两个不同输入带到**不同的位置**，
 * 那是过约束（现实里根本装不起来），不能静默取一个。
 * 记进 `conflicts`，由 firstBreak 报成第一条断点。
 */
function pushRigid(context) {
  const { poses, rest, rigid, conflicts, seedId, transform, motion, driverId } = context
  const queue = [seedId]
  const visited = new Set([seedId])
  let count = 0
  while (queue.length) {
    const id = queue.shift()
    const pose = poses.get(id)
    const base = rest.get(id)
    if (!pose || !base) continue
    const next = transform(pose)
    // 已经有别的输入把它推到别处去了：这是过约束。
    if (pose.driver && pose.driver !== driverId) {
      const delta = length(sub(next.pos, pose.pos))
      if (delta > MOVE_TOL) {
        conflicts.push({
          part: id,
          from: pose.driver,
          to: driverId,
          delta: round(delta, 3),
          message: `${id} 被 ${pose.driver} 和 ${driverId} 同时带到两个不同位置，差 ${round(delta, 2)} mm——这是过约束`,
        })
      }
      continue
    }
    pose.pos = next.pos
    pose.disp = next.disp
    pose.angle = next.angle
    pose.motion = next.motion
    pose.driver = driverId
    count += 1
    for (const other of rigid.get(id) || []) {
      if (visited.has(other)) continue
      visited.add(other)
      queue.push(other)
    }
  }
  return count
}

// ---------------------------------------------------------------------------
// 量测
// ---------------------------------------------------------------------------

/**
 * 量「target 相对 frame 动了多少」。
 *
 * 这是整个模块对外最主要的一个数。两种解读都要给：
 *   relative  目标相对基准的位移向量与模长（相对运动）—— 这是「滑台走了多少」
 *   absolute  目标相对世界（这一版的板坐标系）的位移 —— 这是「它到底动没动」
 *
 * 两个都给，因为「相对走了 10mm、自己没动」和「自己也在走、相对没变」
 * 是两种完全不同的机器，只报一个数分不出来。
 */
export function measureRelative(poses, targetId, frameId) {
  const target = poses.get(targetId)
  if (!target) return { ok: false, why: `板上没有 ${targetId}` }
  const targetNow = target.pos
  const targetBase = target.base
  const result = {
    ok: true,
    target: targetId,
    frame: frameId || '',
    absolute: {
      vector: sub(targetNow, targetBase),
      distance: round(length(sub(targetNow, targetBase)), 3),
    },
    targetAngle: round(target.angle / DEG, 3),
    moved: length(sub(targetNow, targetBase)) > MOVE_TOL,
  }
  if (!frameId) {
    result.relative = { vector: sub(targetNow, targetBase), distance: result.absolute.distance, axis: '' }
    result.frameMoved = 0
    return result
  }
  const frame = poses.get(frameId)
  if (!frame) return { ok: false, why: `板上没有基准件 ${frameId}` }
  const frameDelta = sub(frame.pos, frame.base)
  const targetDelta = sub(targetNow, targetBase)
  const relative = sub(targetDelta, frameDelta)
  result.relative = { vector: relative, distance: round(length(relative), 3), axis: dominantAxis(relative) }
  result.frameMoved = round(length(frameDelta), 3)
  result.frameMovedVector = frameDelta
  return result
}

/** 位移主要沿哪个轴：给报告一句话用（「沿 X 走了 10 mm」）。 */
function dominantAxis(vector) {
  const absolute = vector.map((value) => Math.abs(value))
  const max = Math.max(...absolute)
  if (max <= MOVE_TOL) return ''
  const at = absolute.indexOf(max)
  return ['x', 'y', 'z'][at]
}

/**
 * 一次运动量测：给输入 → 推姿态 → 量执行件相对基准。
 *
 * 返回的东西就是模型每轮该收到的那几行：
 *   哪件事有了证据（measurable 的那个观测）
 *   实测 vs 预期、差多少、在不在容差内
 *   该固定的地方有没有跟着动
 *
 * 「预期」从哪来：优先用 `requirements.observables[].expect`；
 * 没写就**按输入和导程算出来**（`expectFromDrive`）—— 那是程序能确定的，不该让模型猜。
 */
export function probeMotion(board, options) {
  const opts = options || {}
  const design = isObj(board && board.design) ? board.design : {}
  const requirements = isObj(design.requirements) ? design.requirements : {}
  const observables = Array.isArray(requirements.observables) ? requirements.observables : []
  const solve = solveAssembly(board)

  // 一次量测只认一个观测。没写就退到「第一个位移观测」，
  // 再没有就退到「被驱动件里跑得最远的那个」——但那时明说这是推断的。
  let observable = null
  if (opts.observable) {
    observable = observables.find((item) => item.id === opts.observable || item.part === opts.observable) || null
    if (!observable) {
      return {
        ok: false,
        status: 'insufficient',
        why: `design.requirements.observables 里没有「${opts.observable}」这一条——要量的东西必须先登记`,
      }
    }
  } else {
    observable = observables.find((item) => item.quantity === 'displacement' || item.quantity === 'rotation') || null
  }

  const targetId = observable && observable.part ? observable.part : opts.target
  if (!targetId) {
    return {
      ok: false,
      status: 'insufficient',
      why: '没说要量哪一件。design.requirements.observables 里写 {part:"滑台", frame:"底座", quantity:"displacement"}',
      solve,
    }
  }
  const frameId = observable && observable.frame ? observable.frame : opts.frame
  const measured = measureRelative(solve.poses, targetId, frameId)
  if (!measured.ok) return { ok: false, status: 'insufficient', why: measured.why, solve }

  // ---- 该固定的地方有没有跟着动 -------------------------------------------
  //
  // 这一条比「动了多少」更容易被忽略，但它才是「整台机器立不立得住」。
  //
  // 两处都要看：
  //   frameMoved  量测的**基准件自己**动了 —— 「滑台相对底座走了 10mm」这句话
  //               在底座也走了 10mm 的时候是**真的但没用**：整台机器在平移。
  //   fixedMoves  别的落地件动了（不止基准那一件）。
  //
  // 以前没有任何地方查这件事，于是「底座跟着滑台一起走」永远不会被发现——
  // 而它比「滑台走了多少」更致命：那台机器是散架的。
  const frameMoved = frameId ? measured.frameMoved : 0
  const fixedMoves = []
  for (const part of board.parts || []) {
    if (part.id === targetId || part.id === frameId) continue
    const pose = solve.poses.get(part.id)
    if (!pose) continue
    if (!isGrounded(part)) continue
    const moved = length(sub(pose.pos, pose.base))
    if (moved > MOVE_TOL) {
      fixedMoves.push({ id: part.id, label: labelOf(part), moved: round(moved, 3) })
    }
  }

  // ---- 预期 ---------------------------------------------------------------
  const expected = expectedOf(board, observable, solve, targetId)
  const actual = observable && (observable.quantity === 'rotation' || observable.quantity === 'angle')
    ? measured.targetAngle
    : measured.relative.distance
  const tol = observable && finite(observable.tol) ? observable.tol : 0.5
  const unit = (observable && observable.unit) || (observable && (observable.quantity === 'rotation' || observable.quantity === 'angle') ? 'deg' : 'mm')

  // ---- 谁动了、谁没动 ------------------------------------------------------
  //
  // 这一段是**诊断**的依据，比「差多少」有用得多。
  // 一个「滑台走 0、预期 10」的结果可以来自至少三种完全不同的机器：
  //   · 螺母走了、滑台没连上     → 缺一条连接（最常见，上一版永远报不出来）
  //   · 螺母也没走（没止转）      → 自由度没锁，它在原地转
  //   · 什么都没动               → 输入没传到这儿
  // 只看「差 10」分不出这三种，所以要把动了的件列出来。
  const movedParts = []
  for (const part of board.parts || []) {
    const pose = solve.poses.get(part.id)
    if (!pose) continue
    const moved = length(sub(pose.pos, pose.base))
    const turned = Math.abs(pose.angle) > 1e-6
    if (moved > MOVE_TOL || turned) {
      movedParts.push({
        id: part.id,
        label: labelOf(part),
        moved: round(moved, 3),
        angle: round(pose.angle / DEG, 1),
        motion: pose.motion,
      })
    }
  }
  const targetPose = solve.poses.get(targetId)
  const targetMoved = targetPose ? length(sub(targetPose.pos, targetPose.base)) : 0
  const targetTurned = targetPose ? Math.abs(targetPose.angle) > 1e-6 : false

  let status = 'insufficient'
  let why = ''
  if (!isFinite(actual) || (expected.value !== null && !isFinite(expected.value))) {
    // **最后一道防线**：量出 NaN 时不许把它当成一个数往下走。
    //
    // 上面 `turns-unknown` 那一处已经挡住了「缺时长」这一条最常踩的路径，
    // 但「已解好的姿态里出现 NaN」是整条链的公共失效模式（改归一化、
    // 改旋转矩阵、加新的传动都可能在别处再引入一次）。NaN 最坏的地方不是错，
    // 是**看起来对**：`NaN > 容差` 是 false，`Math.abs(NaN - x) <= tol` 也是 false，
    // 于是它会走「没动」和「差了」两个互斥分支，说出自相矛盾的两句话。
    // 这里统一按证据不足处理，并且把「缺什么」交给上面的 notes。
    const note = (solve.notes || []).find((item) => item.code === 'turns-unknown')
    status = 'insufficient'
    why = note
      ? note.text
      : `这次量测算出了 undefined/NaN（${targetId} 相对 ${frameId || '世界'}）——姿态推演里有件没算出数，不能当成「没动」或「走了多少」`
  } else if (expected.value === null) {
    status = 'insufficient'
    why = expected.why
  } else if ((solve.notes || []).some((item) => item.code === 'turns-unknown')) {
    // 缺「转多久」时姿态根本没推进，所有件都是「没动」。
    // 这时 `actual === 0` 是个**假数**：它看起来像量到了（真的走了 0mm），
    // 实际是没量。按 failed 报会让模型去修一条并不存在的断链，
    // 所以归 evidence 不足，`actual` 也给 null 而不是 0。
    const note = solve.notes.find((item) => item.code === 'turns-unknown')
    status = 'insufficient'
    why = note.text
  } else if (Math.abs(actual - expected.value) <= tol) {
    status = 'passed'
    why = `实测 ${round(actual, 3)} ${unit}，预期 ${round(expected.value, 3)} ±${tol} ${unit}`
  } else {
    status = 'failed'
    why = `实测 ${round(actual, 3)} ${unit}，预期 ${round(expected.value, 3)} ±${tol} ${unit}，差 ${round(actual - expected.value, 3)}`
  }

  // 「一根转速源都没接到执行件」是证据不足里最该单说的一种：
  // 它不是量错了，是**根本没有输入**。用户原话：「没有 spin 就什么都不算」。
  if (status === 'insufficient' && !solve.inputs.length) {
    why = '板上没有任何输入（没有 spin、也没有 design.requirements.inputs）——没有输入就没有动作可量，不能凭空算一个'
  }

  return {
    ok: true,
    status,
    why,
    observable: observable ? observable.id : '',
    target: targetId,
    targetLabel: labelOf((board.parts || []).find((part) => part.id === targetId)),
    frame: frameId || '',
    quantity: observable ? observable.quantity : 'displacement',
    unit,
    expected: expected.value,
    expectedSource: expected.source,
    expectedWhy: expected.why,
    // 没量出来就报 null，不报 0。0 是一个**结论**（「它一步没走」），
    // 而这里连姿态都没推进过——报 0 等于替板上一个没量过的东西下结论。
    actual: status === 'insufficient' && (solve.notes || []).some((item) => item.code === 'turns-unknown')
      ? null
      : round(actual, 3),
    tol,
    delta: expected.value === null || !isFinite(actual) ? null : round(actual - expected.value, 3),
    relativeVector: measured.relative.vector.map((value) => round(value, 3)),
    frameMoved,
    fixedMoves,
    // 谁动了、谁没动：断点诊断靠这一段，不靠「差多少」。
    movedParts,
    targetMoved: round(targetMoved, 3),
    targetTurned,
    conflicts: solve.conflicts,
    notes: solve.notes,
    converters: solve.converters,
    keys: Object.fromEntries([...solve.poses].map(([id, pose]) => [id, { pos: pose.pos.map((v) => round(v, 3)), angle: round(pose.angle / DEG, 1), driver: pose.driver }])),
  }
}

/**
 * 预期值：从「输入 × 传动」算出来，而不是让模型自己写一个数。
 *
 * 三档，越靠前越可信，并且**都带 source 说出来**：
 *   declared  模型/用户在 observables[].expect 里写了 —— 那是验收条件
 *   derived   程序按 导程×圈数 / 半径×转角 算出来 —— 这是机械上确定的
 *   none      算不出来（缺导程、缺输入、缺转角）—— 只报证据不足，绝不补一个数
 */
function expectedOf(board, observable, solve, targetId) {
  if (observable && observable.expect !== undefined && observable.expect !== null) {
    if (finite(observable.expect)) {
      return { value: observable.expect, source: 'declared', why: 'design.requirements.observables 里写的预期' }
    }
    // 算式写法（"lead*2"）也认：把它当数字表达式交给 core 的算法太远了，
    // 这里只支持最常用的一种——纯数字字符串。
    const asNumber = Number(observable.expect)
    if (isFinite(asNumber)) {
      return { value: asNumber, source: 'declared', why: 'design.requirements.observables 里写的预期' }
    }
  }

  // 程序推导：量旋转就直接用姿态里的累计转角。
  if (observable && (observable.quantity === 'rotation' || observable.quantity === 'angle')) {
    const pose = solve.poses.get(targetId)
    if (pose && Math.abs(pose.angle) > 1e-9) {
      return { value: round(pose.angle / DEG, 3), source: 'derived', why: '从输入与传动比推出来的转角' }
    }
  }

  // 位移：只有「丝杠 + 导程 + 圈数」这一条路是机械上确定的。
  // 导程是 assumed 的时候要减一档可信度：那个数不是设计结论。
  const conversion = solve.notes.find((note) => note.code === 'conversion' && String(note.part) === String(targetId))
  if (conversion) {
    const match = /走 (-?[\d.]+) mm/.exec(conversion.text)
    if (match) {
      const value = Number(match[1])
      if (isFinite(value)) {
        return {
          value,
          source: conversion.assumed ? 'derived-assumed' : 'derived',
          why: conversion.assumed
            ? '丝杠没写导程，按直径估的——这个数只能当量级看，要在零件上补 lead'
            : '按导程 × 圈数算出来的',
        }
      }
    }
  }

  const numeric = solve.notes.find((note) => String(note.part) === String(targetId) && /(-?[\d.]+)\s*mm/.test(note.text))
  if (numeric) {
    const match = /(-?[\d.]+)\s*mm/.exec(numeric.text)
    if (match && isFinite(Number(match[1]))) {
      return { value: Number(match[1]), source: 'derived', why: numeric.text }
    }
  }

  if (!solve.inputs.length) {
    return { value: null, source: 'none', why: '没有输入，算不出预期' }
  }
  return {
    value: null,
    source: 'none',
    why: '这一路传动里没有能算出位移的关系（缺导程 / 缺止转 / 缺连接），只能报实测不报预期',
  }
}

/**
 * 这一件是不是「**落地件**」——不挂在任何别的东西上的那一件。
 *
 * 判据只有一条：**它没有宿主**。不 place 在别人身上、不 insert 进别人孔里、
 * 不 mount 在轴上、不是被啮合/齿条/蜗杆解出来的从动件。
 * 地基、机架、底板就是这一类。
 *
 * ⚠ 曾经这里还查了「有没有 links 连着别人」，想把「和机架焊在一起的件」也算成不落地。
 * 那是错的，而且错得很具体：一块**真的**是用螺栓把底座和滑台连起来的板子，
 * 底座因此不算落地件了，于是「整台机器跟着滑台一起平移」这个致命问题
 * 一条都报不出来——而它正是这个模块存在的理由。
 *
 * 判据要能回答「谁本来就不该动」，答案和「它连了谁」无关：
 * 底座连了滑台也是底座。连了说明**连接错了**，不说明它不是底座。
 */
function isGrounded(part) {
  if (!part) return false
  return !(part.place || part.insert || part.mountedOn || part.meshed || part.racked || part.wormed)
}

// ---------------------------------------------------------------------------
// 定位夹持：查定位与受力
// ---------------------------------------------------------------------------

/**
 * 定位/夹持任务的量测。**不查位移，查定位面与自由度**。
 *
 * 用户原话：「固定和夹持任务就查定位和受力」。
 *
 * 判三件事，每件都能落到一句可行动的话：
 *   1. 定位面够不够：3-2-1 定位需要至少 3 个不共线的支撑点（这里按「接触关系数」粗判）
 *   2. 自由度：声明锁住的 dof 之外还剩哪些——剩下的就是工件会跑的方向
 *   3. 受力路径：夹紧力从哪件来、经过哪些件、有没有一段是「悬空」的
 */
export function probeLocate(board, options) {
  const opts = options || {}
  const design = isObj(board && board.design) ? board.design : {}
  const requirements = isObj(design.requirements) ? design.requirements : {}
  const observables = Array.isArray(requirements.observables) ? requirements.observables : []
  const parts = Array.isArray(board && board.parts) ? board.parts : []
  const byId = new Map(parts.map((part) => [part.id, part]))

  const observable = observables.find((item) => item.quantity === 'clamp' || item.quantity === 'locate') || observables[0] || null
  const targetId = (opts.observable && (byId.has(opts.observable) ? opts.observable : '')) || (observable && observable.part) || opts.target || ''
  if (!targetId || !byId.has(targetId)) {
    return {
      ok: false,
      status: 'insufficient',
      why: '没说要查哪一件的定位。design.requirements.observables 里写 {part:"工件", quantity:"locate"}',
    }
  }
  const target = byId.get(targetId)

  // ---- 定位面：谁真贴着它 -------------------------------------------------
  const contacts = []
  for (const link of Array.isArray(board.links) ? board.links : []) {
    if (!link || typeof link !== 'object') continue
    const a = String(link.a || '').split('/')[0]
    const b = String(link.b || '').split('/')[0]
    if (a !== targetId && b !== targetId) continue
    const other = a === targetId ? byId.get(b) : byId.get(a)
    if (!other) continue
    contacts.push({ id: other.id, label: labelOf(other), kind: link.kind })
  }
  for (const part of parts) {
    if (part.id === targetId) continue
    if (part.place && part.place.hostId === targetId) contacts.push({ id: part.id, label: labelOf(part), kind: 'place' })
    if (part.insert && part.insert.host === targetId) contacts.push({ id: part.id, label: labelOf(part), kind: 'insert' })
  }

  // ---- 自由度：声明锁了哪些，剩哪些 ---------------------------------------
  //
  // 六个自由度里，只有**显式声明过**的才算锁住。
  // 「它在板上画着不动」不算锁住——那正是这个插件以前所有误报的来源。
  const locked = new Set()
  for (const relation of Array.isArray(design.relations) ? design.relations : []) {
    if (!relation) continue
    if (relation.a !== targetId && relation.b !== targetId) continue
    if (relation.kind !== 'dof' && relation.kind !== 'locate' && relation.kind !== 'support') continue
    for (const dof of Array.isArray(relation.dof) ? relation.dof : []) locked.add(String(dof).toLowerCase())
  }
  const all = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz']
  const free = all.filter((dof) => !locked.has(dof))

  // ---- 结论 ---------------------------------------------------------------
  let status = 'insufficient'
  let why = ''
  if (!contacts.length && !locked.size) {
    why = `${targetId} 周围没有任何接触关系，也没有声明锁住的自由度——它现在是凭空摆在那里的`
  } else if (free.length === 0) {
    status = 'passed'
    why = `6 个自由度全部锁住，${contacts.length} 处接触`
  } else if (locked.size >= 3 && contacts.length >= 3) {
    // 3-2-1 定位的最低要求：三个方向都有限制、有三处接触。
    status = 'passed'
    why = `锁住 ${locked.size} 个自由度、${contacts.length} 处接触；剩下 ${free.join('/')} 是有意保留的`
  } else {
    status = 'failed'
    why = `只锁住 ${[...locked].join('/') || '无'}，还自由 ${free.join('/')}；${
      contacts.length ? `${contacts.length} 处接触不够 3-2-1 定位` : '一处接触都没有'
    }`
  }

  // 只有「锁住了 tz 却没有支撑」这种组合才是真正的悬空：
  // 声明说它不会掉，可几何上没人托着——那是过度自信。
  const suspended = []
  if (locked.has('tz')) {
    const supported = contacts.some((item) => {
      const other = byId.get(item.id)
      return other && Array.isArray(other.at) && Array.isArray(target.at) && other.at[2] < target.at[2]
    })
    if (!supported) suspended.push(targetId)
  }

  return {
    ok: true,
    status,
    why,
    target: targetId,
    targetLabel: labelOf(target),
    contacts,
    locked: [...locked],
    free,
    suspended,
    quantity: 'locate',
    unit: '',
    expected: locked.size,
    actual: locked.size,
    tol: 0,
    delta: 0,
  }
}

// ---------------------------------------------------------------------------
// 受力路径
// ---------------------------------------------------------------------------

/**
 * 受力路径：载荷从哪件来、经哪些件、回到哪儿。
 *
 * 判据用**连接图**，不用应力：
 *   起点 = 观测件 / 载荷作用件
 *   终点 = 落地件（没有宿主的那些，见 isGrounded）
 *   边   = 声明过的刚性连接、支承、以及 place/mount/insert
 *
 * 报三件事：
 *   paths     有几条独立路径（≥2 才算有冗余，1 条也不一定是错，但要说）
 *   broken    走不通的连接（有「半条路」：一头接了一头悬着）
 *   floating  既不落地、也不连到落地的件
 *
 * 这一条回答的是用户那句「至少得有肋板或叉架拖着吧」。
 */
export function probeLoad(board, options) {
  const opts = options || {}
  const design = isObj(board && board.design) ? board.design : {}
  const parts = Array.isArray(board && board.parts) ? board.parts : []
  const byId = new Map(parts.map((part) => [part.id, part]))
  const links = Array.isArray(board.links) ? board.links : []

  const graph = new Map(parts.map((part) => [part.id, new Set()]))
  const edgeKind = new Map()
  const join = (a, b, kind) => {
    if (!a || !b || a === b) return
    if (!graph.has(a) || !graph.has(b)) return
    graph.get(a).add(b)
    graph.get(b).add(a)
    const key = a < b ? `${a}~${b}` : `${b}~${a}`
    if (!edgeKind.has(key)) edgeKind.set(key, new Set())
    edgeKind.get(key).add(kind)
  }

  for (const link of links) {
    if (!link || typeof link !== 'object') continue
    const a = String(link.a || '').split('/')[0]
    const b = String(link.b || '').split('/')[0]
    // 传动副不传力到机架：齿轮啮合的两件之间没有「支承」意义。
    // 但同轴件套在同一根轴上，是靠轴传力的——不过轴自己得落到轴承上。
    // 这里只收承载类的关系，避免把传动链当成受力路径。
    if (['bolt', 'press', 'pin', 'weld', 'slide', 'auto'].includes(link.kind)) join(a, b, link.kind)
    else if (link.kind === 'coaxial' || link.kind === 'idler') join(a, b, 'coaxial')
  }
  for (const part of parts) {
    if (part.place && part.place.hostId) join(part.id, part.place.hostId, 'place')
    if (part.insert && part.insert.host) join(part.id, part.insert.host, 'insert')
    if (part.mountedOn && part.mountedOn.host) join(part.id, part.mountedOn.host, 'mount')
  }
  for (const relation of Array.isArray(design.relations) ? design.relations : []) {
    if (!relation) continue
    if (relation.kind === 'rigid' || relation.kind === 'support' || relation.kind === 'contact') {
      join(relation.a, relation.b, relation.kind)
    }
  }

  const grounded = new Set(parts.filter((part) => isGrounded(part)).map((part) => part.id))

  // 从每个观测件/载荷件出发，BFS 找落地件。
  const sources = []
  const requirements = isObj(design.requirements) ? design.requirements : {}
  for (const item of Array.isArray(requirements.observables) ? requirements.observables : []) {
    if (item && item.part && byId.has(item.part)) sources.push(item.part)
  }
  if (opts.source && byId.has(opts.source)) sources.push(opts.source)
  if (!sources.length) {
    // 没写观测件时，从「没有被别人托着、但托着别人」的件的反方向找——
    // 也就是那些悬在中间的执行件。这是模型最常漏登记的一类。
    for (const part of parts) {
      if (grounded.has(part.id)) continue
      if ((graph.get(part.id) || new Set()).size > 0) sources.push(part.id)
    }
  }

  const routes = []
  const broken = []
  for (const source of [...new Set(sources)]) {
    const path = bfsToGround(graph, source, grounded)
    if (path) routes.push({ source, path })
    else {
      const component = bfsComponent(graph, source)
      const hitsGround = [...component].some((id) => grounded.has(id))
      if (hitsGround) continue
      // 断在哪儿：这条连通块里「有一个以上连接、但不是落地件」的件就是半条路的尽头。
      const dangling = [...component].filter((id) => {
        const part = byId.get(id)
        return part && !isGrounded(part) && (graph.get(id) || new Set()).size <= 1
      })
      broken.push({ source, component: [...component], dangling })
    }
  }

  // 完全不落地也不连任何东西的件：孤岛。
  const floating = parts
    .filter((part) => !grounded.has(part.id) && (graph.get(part.id) || new Set()).size === 0)
    .map((part) => part.id)

  let status = 'insufficient'
  let why = ''
  if (!grounded.size) {
    why = '板上没有落地件（没有一件是「没人托着」的基准）——受力路径无处可回，先定机架/底座'
  } else if (broken.length) {
    status = 'failed'
    why = `${broken.length} 处载荷路径走不到落地件：${broken.map((item) => `${item.source}→${item.dangling.join('/') || '断头'}`).join('，')}`
  } else if (floating.length) {
    status = 'failed'
    why = `${floating.length} 件既不落地也不连任何东西：${floating.slice(0, 8).join('、')}`
  } else if (routes.length) {
    status = 'passed'
    why = `${routes.length} 条路径通到落地件（${[...grounded].slice(0, 4).join('、')}）`
  }

  return {
    ok: true,
    status,
    why,
    quantity: 'load-path',
    unit: '',
    expected: 1,
    actual: routes.length,
    tol: 0,
    delta: 0,
    routes: routes.map((route) => ({ source: route.source, path: route.path })),
    broken,
    floating,
    grounded: [...grounded],
  }
}

function bfsToGround(graph, start, grounded) {
  const queue = [[start]]
  const seen = new Set([start])
  while (queue.length) {
    const path = queue.shift()
    const at = path[path.length - 1]
    if (path.length > 1 && grounded.has(at)) return path
    if (path.length === 1 && grounded.has(at) && graph.get(at) && graph.get(at).size > 0) return path
    for (const next of graph.get(at) || []) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push([...path, next])
    }
  }
  return null
}

function bfsComponent(graph, start) {
  const seen = new Set([start])
  const queue = [start]
  while (queue.length) {
    const at = queue.shift()
    for (const next of graph.get(at) || []) {
      if (seen.has(next)) continue
      seen.add(next)
      queue.push(next)
    }
  }
  return seen
}

// ---------------------------------------------------------------------------
// 第一条断点
// ---------------------------------------------------------------------------

/**
 * 「哪条关系最先断」——这是每轮要塞给模型的那一句。
 *
 * **顺序不是按数量排，是按因果排。**
 * 一条断链如果在上游，下游的每一条症状都是它的后果；先修下游等于白修。
 * 所以按传动链的**上行顺序**检查：
 *
 *   1. 没有输入            → 后面全都不用看（用户原话：没有 spin 就什么都不算）
 *   2. 输入作用在不存在/不转的件上
 *   3. 有输入但传不出去（丝杠没有螺母 / 啮合对不上 / 链条断开）
 *   4. 传到了但执行件没连上（螺母走了滑台不动 = 缺连接）
 *   5. 连上了但没止转（螺母跟着转，所以不走）
 *   6. 走了但不该动的也跟着动了（基准被破坏）
 *   7. 走对了但距离不对（导程/传动比 ≠ 预期）
 *
 * 只在**第一条**上停。列三条并列建议等于没建议——上一版 assess 的注释里
 * 自己就写着这句话，这里照办。
 */
export function firstBreak(board, probe) {
  if (!probe || !probe.ok) {
    return {
      code: 'no-probe',
      level: 'error',
      message: (probe && probe.why) || '没有可用的量测',
      hint: '先在 design.requirements.observables 里登记「量谁、相对谁、量什么」',
    }
  }

  // 1. 没有输入
  if (probe.why && probe.why.includes('没有任何输入')) {
    return {
      code: 'no-input',
      level: 'error',
      message: '板上没有任何输入：没写 spin，design.requirements.inputs 也是空的',
      hint: '给动力源写 spin:1440，或者写 design.requirements.inputs:[{kind:"rotation", part:"电机", value:2, unit:"rev"}]',
    }
  }

  // 2. 输入指向不存在的件 / 传不出去
  const missingPart = (probe.notes || []).find((note) => note.code === 'input-missing-part')
  if (missingPart) {
    return { code: 'input-missing-part', level: 'error', message: missingPart.text, hint: '把输入挂到一个真实存在的零件 id 上' }
  }
  const noNut = (probe.notes || []).find((note) => note.code === 'no-nut')
  if (noNut) {
    return {
      code: 'no-nut',
      level: 'error',
      message: noNut.text,
      hint: '给螺母写 mount:{on:"丝杠id"}，再把它和要走的件用 place 或 links bolt 连起来',
    }
  }
  const noLead = (probe.notes || []).find((note) => note.code === 'lead-missing')
  if (noLead) {
    return {
      code: 'lead-missing',
      level: 'error',
      message: noLead.text,
      hint: '给丝杠写 lead:5（毫米/转）。没有导程，转多少圈都算不出走多远',
    }
  }

  // 「转速有了、但不知道转多久」——这是**缺数据**，不是「执行件没动」。
  //
  // 顺序很关键：它必须排在「目标没动」前面。缺时长的时候姿态根本没推进，
  // 所有件都「没动」，于是后面的判据会说是「缺连接」——那是一条**板上并不存在**的
  // 断链，而且模型会照着它去加一条本来没问题的连接。
  // 用户要的是「缺输入保留未知」：缺数据时报缺数据，不要报成失败。
  const turnsUnknown = (probe.notes || []).find((note) => note.code === 'turns-unknown')
  if (turnsUnknown) {
    return {
      code: 'turns-unknown',
      level: 'error',
      message: turnsUnknown.text,
      hint: turnsUnknown.hint,
    }
  }

  // 3. 过约束
  if (probe.conflicts && probe.conflicts.length) {
    const first = probe.conflicts[0]
    return {
      code: 'over-constraint',
      level: 'error',
      message: first.message,
      hint: '两个输入以不同方式带动同一件，现实里装不起来。拆掉其中一条关系，或者让两个输入同相',
    }
  }

  // 4. 基准被带动了 —— **比「执行件没动」更根本，所以排在它前面**。
  //
  //    一台机器如果连底座都跟着走，那它已经不是「传力传不到」的问题，
  //    是**整个构型是散架的**。这时候去修下游的连接没有意义：
  //    修好了只会得到一台整体平移的机器，读数还是不可信。
  //
  //    判据放在这里而不是最后，是因为它的后果会污染后面每一条判断：
  //    基准一动，「相对基准走了多少」这个数本身就失去意义了。
  if (probe.fixedMoves && probe.fixedMoves.length) {
    const first = probe.fixedMoves[0]
    return {
      code: 'frame-moved',
      level: 'error',
      message: `说好不动的 ${first.id}（${first.label}）跟着走了 ${first.moved} mm——基准被带动，相对读数已经不可信`,
      hint:
        `把 ${first.id} 从传动链里摘出来：它不该 mount 在会动的件上，也不该被 links 连到执行件上。`
        + '它和运动件之间应该是滑动/导向关系，不是刚性连接',
    }
  }
  if (probe.frameMoved > 0.01) {
    return {
      code: 'frame-moved',
      level: 'error',
      message: `量测基准 ${probe.frame} 自己动了 ${probe.frameMoved} mm——「${probe.target} 相对它走了多少」这句话现在是空的`,
      hint: `换一个真正不动的基准件（没有宿主的机架/底座），或者先修好 ${probe.frame} 为什么会被带走`,
    }
  }

  // 5. 执行件没动，但上游有人动了 —— 找**最先断的那一环**。
  //
  //    这一段是全篇最有价值的一条诊断，因为上一版一个都报不出来：
  //    它只能看见「板上有什么」，看不见「该动的那件为什么不动」。
  //    判法：把「动了的件」和「目标件」摆在一起看，按三种机器分：
  //      a) 转换件（螺母）走了、目标没走  → 缺连接，最具体，先报这条
  //      b) 转换件只转不走               → 没止转，螺母跟着丝杠转
  //      c) 只有主动件转，别的都没动      → 传动/转换没接上
  if (probe.status === 'failed' && !probe.targetMoved) {
    const conversion = (probe.notes || []).find((note) => note.code === 'conversion')
    if (conversion) {
      const posedNut = (probe.movedParts || []).find(
        (item) => item.id === conversion.part && Math.abs(item.moved) > MOVE_TOL,
      )
      if (posedNut) {
        return {
          code: 'target-not-driven',
          level: 'error',
          message: `${conversion.part}（${posedNut.label}）沿轴走了 ${posedNut.moved} mm，但 ${probe.target}（${probe.targetLabel}）一步都没动——它和 ${conversion.part} 之间没有连接`,
          hint: `把 ${probe.target} 连到 ${conversion.part}：place:{on:"${conversion.part}/top"}，或者 links:[{a:"${conversion.part}", b:"${probe.target}", kind:"bolt"}]`,
        }
      }
      // 螺母在原地转：丝杠带着它转了，说明没有止转。这正是「丝杠转、螺母走」缺的那一半。
      const spinningNut = (probe.movedParts || []).find(
        (item) => item.id === conversion.part && Math.abs(item.angle) > 1e-6 && Math.abs(item.moved) <= MOVE_TOL,
      )
      if (spinningNut) {
        return {
          code: 'no-anti-rotation',
          level: 'error',
          message: `${conversion.part}（${spinningNut.label}）跟着 ${spinningNut.label} 原地转了 ${spinningNut.angle}° 却没沿轴走——它没有被止转，转动的结果是转而不是走`,
          hint:
            `给 ${conversion.part} 加止转：把它 place 到一个不转的件上（place:{on:"导轨/面"}），`
            + '或者写 design.relations 里 kind:"dof"，dof:["rx","ry","rz"] 声明这三个转动自由度被锁住',
        }
      }
    }
    return {
      code: 'target-not-driven',
      level: 'error',
      message: `${probe.target}（${probe.targetLabel}）一步都没动，而板上有输入`,
      hint: `查它和动力源之间哪一环没接：mount 到丝杠？links 里声明关系？place 到会动的件上？`,
    }
  }

  // 6. 量出来了但步长不符合预期（**动对了地方，走的距离不对**）——
  //    这一条排在「没动」后面，因为「没动」是更根本的断点，先修它。
  if (probe.status === 'failed') {
    return {
      code: 'measure-mismatch',
      level: 'error',
      message: probe.why,
      hint:
        probe.expectedSource === 'derived-assumed'
          ? '导程是按直径估的——先在丝杠上写 lead，再看这个差是不是真的'
          : '查传动比、导程、圈数三者哪一个和预期不一致',
    }
  }

  if (probe.status === 'insufficient') {
    return {
      code: 'measure-insufficient',
      level: 'warn',
      message: probe.why,
      hint: '补上缺的那一样（导程 / 输入 / 基准件 / 观测登记），不要用估计值顶替',
    }
  }

  return null
}

/**
 * 量测 → 一句话结论。摘要里「动作：」那一行就是它。
 *
 * 只给结论，不复述过程：模型每轮要的是「成了没有、差多少、下一步查哪」。
 */
export function measureText(probe) {
  if (!probe) return ''
  if (!probe.ok) return `动作：量不了 —— ${probe.why}`
  const unit = probe.unit || 'mm'
  const head = `动作：${probe.targetLabel || probe.target} 相对 ${probe.frame || '世界'} `
  let line = ''
  // 「没量出来」要印成「没量出来」，不能印 `null` 或 `NaN`。
  // 摘要里出现一个 `null mm` 时，模型会把它读成一个数去推理。
  const noNumber = probe.actual === null || probe.actual === undefined || !isFinite(probe.actual)
  if (noNumber) {
    line = `${head}没量出来（${probe.why || '缺数据'}）`
  } else if (probe.expected === null || probe.expected === undefined) {
    line = `${head}实测 ${probe.actual} ${unit}（没有可算的预期：${probe.expectedWhy || '缺依据'}）`
  } else {
    const mark = probe.status === 'passed' ? '✓' : probe.status === 'failed' ? '✗' : '?'
    line = `${head}${mark} 实测 ${probe.actual} ${unit} / 预期 ${probe.expected} ${unit}`
    if (probe.status === 'failed') line += `，差 ${probe.delta}`
  }
  if (probe.frameMoved > 0.01) line += `；基准 ${probe.frame} 自己动了 ${probe.frameMoved} mm`
  if (probe.fixedMoves && probe.fixedMoves.length) {
    line += `；不该动的 ${probe.fixedMoves.map((item) => `${item.id} 走了 ${item.moved}`).join('、')}`
  }
  if (probe.expectedSource === 'derived-assumed') line += '（导程是估的）'
  return line
}

export { MOVE_TOL }
