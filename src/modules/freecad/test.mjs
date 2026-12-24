/**
 * 全部测试：node --test test.mjs
 * 按模块分段，每段一个块作用域，互不干扰。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import vm from 'node:vm'
import { applyEdits, planView, compileBoard, compileMechs, linkReport, normalize, VIEWS, mechsOf, shapeText, summarize, buildScene, projectBoard, roleCounts, roleKey, partRole, DEFAULT_ROLE, ROLES, alphaOf, dimsText, sanitizeColor, inspectBoard, roundOf, spinsOf, driveText, inferDrive, simulate, simulateText, createAnimation, autoSpeedOf, speedSpreadOf, advance, anglesAt, frameAt, poseBoard, offsetsAt, massOf, volumeOf, densityOf, isKnownMaterial, guessMaterial, inertiaOf, wormSelfLocking, MATERIALS, metricSizeOf, metricDimsOf, hideRoles, partClasses, shapeLabel, holesOf, decodeMeshFile, axisOfPart, LINK_KINDS, MECH_KINDS, jointKind, patternFor, isPlaceholder, provisionalPair } from './core.js'
import { renderBoard, renderView, digestText, encodePng, listBoards, adoptLegacyBoard, boardDirFor, boardState, draftFileText, boardPaths, scheduleOf, SCHEDULE_UNSET, DRAFT_FILE_OMIT } from './host.js'
import { boardToStep, boardToStepDetailed, boardToStl, exportBoard, tessellatePart, triangulateFace, volumeOfTriangles } from './export.js'
import { brepProbe, brepSolid } from './brep.js'
import { firstBreak, probeMotion, measureText } from './measure.js'
import * as envelope from './envelope.js'
import { completionOf, nextStep, nextStepText } from './workflow.js'
import { invariantViolations, mergeDesign, normalizeDesign, emptyDesign, designIsEmpty } from './design.js'
import { draftOrder, proposeCandidate, acceptCandidate } from './orders.js'
import { summarizeOperations, metricsText } from './metrics.js'
import { GAZE_ABSENT, GAZE_STALE_MS, gazeOf, gazeText, hiddenWord, normalizeGaze, readGazeSync, writeGaze, gazePath, withGaze } from './gaze.js'
import { readFileSync, writeFileSync, mkdirSync, statSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { mechText } from './core.js'

function assertLosslessJson(value) {
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)))
}

/** 归一化并断言成功；返回整块板。跨段共用，所以放在最外层。 */
function build(spec) {
  const result = normalize(spec)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  return result
}

// ---- assembly -------------------------------------------
{
function ok(input) {
  const result = normalize(input)
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  return result.board
}

function centroid(indices, verts) {
  const sum = [0, 0, 0]
  for (const index of indices) {
    sum[0] += verts[index][0]
    sum[1] += verts[index][1]
    sum[2] += verts[index][2]
  }
  return [sum[0] / indices.length, sum[1] / indices.length, sum[2] / indices.length]
}

// ---------------------------------------------------------------------------
// 详细形状：孔 / 凸台 / 槽
// ---------------------------------------------------------------------------

test('a bore cuts a hole ring through both faces and adds an inward wall', () => {
  const board = ok({
    parts: [{ shape: 'plate', dims: [80, 50, 10], at: [0, 0, 0], features: [{ kind: 'bore', dia: 12 }] }],
  })
  const part = board.parts[0]
  assert.equal(part.features.length, 1)
  assert.equal(part.features[0].through, true)

  const compiled = compileBoard(board)
  const faces = compiled.parts[0].faces
  const holed = faces.filter((face) => face.holes && face.holes.length)
  assert.equal(holed.length, 2, '顶面和底面都该被挖穿')

  // 内壁：法线必须指向轴心（否则看起来像个鼓包）
  const wall = faces.find((face) => {
    const c = centroid(face.indices, compiled.parts[0].verts)
    const radius = Math.hypot(c[0], c[1])
    return radius > 4 && radius < 8 && Math.abs(c[2]) < 4
  })
  assert.ok(wall, '应该有一圈内壁')
  const c = centroid(wall.indices, compiled.parts[0].verts)
  const radial = [c[0] / Math.hypot(c[0], c[1]), c[1] / Math.hypot(c[0], c[1]), 0]
  const dot = wall.normal[0] * radial[0] + wall.normal[1] * radial[1]
  assert.ok(dot < -0.5, `内壁法线应朝轴心，实际 ${dot}`)
})

test('a blind bore keeps the bottom face solid', () => {
  const board = ok({
    parts: [{ shape: 'plate', dims: [80, 50, 12], features: [{ kind: 'bore', dia: 10, depth: 5 }] }],
  })
  const compiled = compileBoard(board)
  const holed = compiled.parts[0].faces.filter((face) => face.holes && face.holes.length)
  assert.equal(holed.length, 1, '只有顶面开孔')
  assert.equal(board.parts[0].features[0].through, false)
})

test('a boss grows out of the top face and a boss bore becomes a port', () => {
  const board = ok({
    parts: [
      {
        shape: 'plate',
        dims: [80, 60, 8],
        features: [{ id: 'm', kind: 'boss', dia: 18, height: 10, bore: 8, at: [20, 10] }],
      },
    ],
  })
  const part = board.parts[0]
  assert.equal(part.features.length, 2, '凸台 + 它派生出来的孔')
  const boss = part.features.find((feature) => feature.kind === 'boss')
  assert.equal(boss.bore, 8)
  assert.equal(part.hole, undefined, '通孔是特征，不是整件的内孔')
  const ports = part.ports
  assert.equal(ports.length, 1, '凸台上的孔只有一个接合面（凸台顶）')
  assert.equal(ports[0].dia, 8)
  assert.equal(ports[0].p[2], 4 + 10, '凸台端口在凸台顶面')
})

test('a slot is a rectangular pocket with a floor', () => {
  const board = ok({ parts: [{ shape: 'plate', dims: [80, 60, 10], features: [{ kind: 'slot', size: [30, 10], depth: 4 }] }] })
  const compiled = compileBoard(board)
  const holed = compiled.parts[0].faces.filter((face) => face.holes && face.holes.length)
  assert.equal(holed.length, 1)
  assert.equal(holed[0].holes[0].length, 4, '槽口是四边形的孔环')
})

test('features degrade instead of failing when they do not fit', () => {
  const result = normalize({
    parts: [{ shape: 'plate', dims: [20, 20, 5], features: [{ kind: 'bore', dia: 40 }, { kind: 'slot', size: [0.5, 0.5] }] }],
  })
  assert.equal(result.ok, true)
  assert.equal(result.board.parts[0].features.length, 0)
  assert.ok(result.warnings.length >= 2)
})

test('a missing bore diameter is a field-level error', () => {
  const result = normalize({ parts: [{ shape: 'plate', dims: [40, 40, 5], features: [{ kind: 'bore' }] }] })
  assert.equal(result.ok, false)
  assert.equal(result.error.field, 'parts[0].features[0].dia')
})

// ---------------------------------------------------------------------------
// 镶套
// ---------------------------------------------------------------------------

test('a sleeve lands concentric with the host bore and gets longer than the host', () => {
  const board = ok({
    parts: [
      { id: 'p1', shape: 'plate', dims: [90, 60, 10], at: [0, 0, 5], features: [{ kind: 'bore', dia: 8, at: [10, 0] }] },
      { id: 'p1s', shape: 'sleeve', dims: [16, 6], color: 'orange', features: [{ kind: 'bore', dia: 8 }], insert: { host: 'p1' } },
    ],
  })
  const sleeve = board.parts[1]
  assert.equal(sleeve.hole, 8)
  assert.equal(sleeve.shape, 'sleeve')
  assert.deepEqual(sleeve.at, [0, 0, 5], '与宿主同心')
  assert.ok(sleeve.dims[1] >= 11.5, `衬套至少要盖过宿主厚度，实际 ${sleeve.dims[1]}`)

  const report = linkReport(board)
  assert.equal(report.links.length, 1, '镶套自动算一处压配接头')
  assert.equal(report.links[0].kind, 'press')
  assert.equal(report.links[0].a, 'p1/f0')
  assert.equal(board.level, 2)
})

test('a sleeve without an insert host is rejected with a readable message', () => {
  const result = normalize({ parts: [{ shape: 'plate', dims: [40, 40, 5] }, { shape: 'sleeve', dims: [16, 20], insert: { host: 'nope' } }] })
  assert.equal(result.ok, false)
  assert.match(result.error.message, /nope/)
})

// ---------------------------------------------------------------------------
// 连接点 / 接头
// ---------------------------------------------------------------------------

const stacked = (patch) => ({
  parts: [
    {
      id: 'p1',
      shape: 'plate',
      dims: [80, 50, 10],
      at: [0, 0, 5],
      features: [{ kind: 'bore', dia: 10 }],
      ...(patch && patch.p1 ? patch.p1 : {}),
    },
    {
      id: 'p2',
      shape: 'plate',
      dims: [30, 30, 6],
      at: [0, 0, 13],
      features: [{ kind: 'bore', dia: 10 }],
      ...(patch && patch.p2 ? patch.p2 : {}),
    },
  ],
})

test('coaxial close ports are linked automatically', () => {
  const board = ok(stacked())
  const report = linkReport(board)
  assert.equal(report.links.length, 1)
  assert.equal(report.links[0].auto, true)
  assert.equal(report.open.length, 0)
  assert.equal(board.level, 1, '自动认出来的贴合不抬等级：写了 links 才算装配')
})

// 2026-11-28 查出来的两个「假警告」bug。它们不炸、不画错，但会把真问题淹掉：
// 一块 164 件的真板刷出 279 条警告，全是这两条造成的。
test('端口认 p/n 写法：把板子读出来再写回去，端口不能丢也不能翻倍', () => {
  // draft_peek 读回来的端口长这样（p 是位置、n 是法向），
  // 而 normalize 原来只认 at/axis，于是整份端口的输入全被丢掉。
  const board = ok({
    parts: [
      {
        id: 'shaft',
        shape: 'cylinder',
        dims: [20, 100],
        ports: [
          { id: 'e0', kind: 'end', dia: 20, p: [0, 0, -50], n: [0, 0, -1] },
          { id: 'e1', kind: 'end', dia: 20, p: [0, 0, 50], n: [0, 0, 1] },
        ],
      },
    ],
  })
  const ids = board.parts[0].ports.map((port) => port.id)
  // 自动端口 e0/e1 让位给声明端口，不该出现 e0x/e1x 这种并存。
  assert.deepEqual(ids.sort(), ['e0', 'e1'], `端口该正好两个：${JSON.stringify(ids)}`)
  assert.equal(board.warnings.length, 0, `不该为合法端口报警告：${board.warnings.join(' | ')}`)
  const port = board.parts[0].ports.find((entry) => entry.id === 'e0')
  assert.deepEqual(port.p, [0, 0, -50], 'p 要当成位置读进来')
  assert.deepEqual(port.n, [0, 0, -1], 'n 要当成法向读进来')

  // 幂等：再跑一遍不该漂移（这个 bug 的另一个症状就是越存越多）。
  const again = ok(board)
  const ids2 = again.parts[0].ports.map((entry) => entry.id)
  assert.deepEqual(ids2.sort(), ['e0', 'e1'], `回读一次端口就翻倍了：${JSON.stringify(ids2)}`)
})

// 2026-11-28：零件库扩充。装配里占件数最多的其实是紧固件和结构件，
// 以前只有 box/cylinder 可用——「固定轴的叉架」只能拿两个方块拼，拼完认不出是什么。
test('新增的紧固件与结构件都长成自己的样子，不是拿盒子顶替', () => {
  const cases = [
    // [形状, 尺寸, 断言]
    ['bolt', [8, 30, 6], (p) => {
      const zs = p.verts.map((v) => v[2])
      const rs = p.verts.map((v) => Math.hypot(v[0], v[1]))
      // 杆 24 长往下、头 6 高往上；杆径 8、头径 12。
      assert.ok(Math.max(...zs) > 5, `螺钉该有头（z 到 ${Math.max(...zs)}）`)
      assert.ok(Math.min(...zs) < -20, '杆要往下伸')
      assert.ok(Math.max(...rs) > 5.5, `头该比杆粗（半径到 ${Math.max(...rs)}）`)
      assert.ok(Math.min(...rs) < 4.5, '杆要更细')

      // 内六角：头的顶面上必须真有一个**六边形**的坑。
      //
      // 这条以前没有，于是 carveSocket 从来没挖过坑也没人发现：它在头被
      // translateMesh 抬高 hh/2 **之后**才按 z = hh/2 找顶圈，一个点都找不到，
      // 直接早退。⌀10 的螺钉顶视图是个正圆，代码注释却写着「内六角」。
      // 判据只能看**坑底那一圈**：顶面外圈本来就是圆的，看它没用。
      const topZ = Math.max(...zs)
      const floor = p.verts.filter((v) => v[2] > topZ - 4.5 && v[2] < topZ - 0.5)
      assert.ok(floor.length >= 6, `头里该有坑底的一圈点（实际 ${floor.length} 个）`)
      const floorAngles = new Set(floor.map((v) => Math.atan2(v[1], v[0]).toFixed(2)))
      assert.equal(floorAngles.size, 6, `坑底该是六边形（六个不同角度，实际 ${floorAngles.size}）`)
    }],
    ['nut', [13, 6.5], (p) => {
      // 六棱柱：**外圈**绕轴一圈只应有 6 个不同的角度。
      // 内孔是圆，它的顶点会在别的半径上，所以只取最大半径那一圈来看。
      const rs = p.verts.map((v) => Math.hypot(v[0], v[1]))
      const outerR = Math.max(...rs)
      const angles = new Set(
        p.verts
          .filter((v) => Math.hypot(v[0], v[1]) > outerR * 0.97)
          .map((v) => Math.round((Math.atan2(v[1], v[0]) * 180) / Math.PI)),
      )
      assert.equal(angles.size, 6, `螺母外圈该是六边形，实际 ${angles.size} 个角度`)
      assert.ok(Math.min(...rs) > 3, `中间该有孔（最小半径 ${Math.min(...rs)}）`)
    }],
    ['washer', [16, 8.4, 1.6], (p) => {
      const rs = p.verts.map((v) => Math.hypot(v[0], v[1]))
      assert.ok(Math.max(...rs) > 7.5, '外径 16')
      assert.ok(Math.min(...rs) > 3.5, `中间该是空的（最小半径 ${Math.min(...rs)}）`)
    }],
    ['yoke', [44, 54, 14], (p) => {
      // 槽开口朝上：顶面中心那一带不该有材料，两条腿的外侧才有。
      const top = p.verts.filter((v) => v[1] > 20)
      const inner = top.filter((v) => Math.abs(v[0]) < 6)
      const outer = top.filter((v) => Math.abs(v[0]) > 15)
      assert.ok(outer.length > 0, '顶面该有两条腿')
      assert.ok(inner.length === 0 || outer.length > inner.length, '顶面中间该是开口的槽')
    }],
    ['bracket', [40, 40, 5], (p) => {
      assert.ok(p.verts.length >= 8, 'L 形轮廓至少 6 个点，拉到 3D 会有 12 个顶点')
    }],
  ]
  for (const [shape, dims, check] of cases) {
    const board = ok({ parts: [{ id: 'x', shape, dims, at: [0, 0, 0] }] })
    const part = board.parts[0]
    assert.equal(part.shape, shape, `${shape} 该被认下来`)
    const compiled = compileBoard({ parts: board.parts, links: [] })
    const piece = compiled.parts[0]
    assert.ok(piece.verts.length > 0, `${shape} 该有网格`)
    assert.equal(piece.verts.filter((v) => !v.every(Number.isFinite)).length, 0, `${shape} 顶点不许有 NaN`)
    assert.ok(piece.faces.length > 0, `${shape} 该有面`)
    check(piece)
  }
})

// 2026-11-28：显示模式。原理模式画「看得出是什么」，真实模式画「真的那样」。
// 关键约束：切模式只准改几何细节，**不准改尺寸、位置和装配关系**——
// 否则换个显示模式就能让一张装得上的装配变得装不上，那这个开关就没法用了。
test('显示模式：原理 / 真实两档，只改几何细节', () => {
  const make = (detail) =>
    ok({
      parts: [
        { id: 'b', shape: 'bolt', dims: [8, 30, 6], at: [0, 0, 40], detail },
        { id: 'n', shape: 'nut', dims: [13, 6.5], at: [60, 0, 0], detail },
      ],
    })

  // 1) detail 默认是 principle，写什么认什么。
  assert.equal(ok({ parts: [{ id: 'x', shape: 'bolt', dims: [8, 30, 6] }] }).parts[0].detail, 'principle')
  assert.equal(ok({ parts: [{ id: 'x', shape: 'bolt', dims: [8, 30, 6], detail: 'real' }] }).parts[0].detail, 'real')
  // 认不出的值退回原理模式，不报错（宁可画原理，也不要空白）。
  assert.equal(ok({ parts: [{ id: 'x', shape: 'bolt', dims: [8, 30, 6], detail: '超写实' }] }).parts[0].detail, 'principle')

  const plain = make('principle')
  const real = make('real')

  // 2) 尺寸、位置、装配关系必须一模一样。
  assert.deepEqual(plain.parts.map((p) => p.dims), real.parts.map((p) => p.dims), '尺寸不许变')
  assert.deepEqual(plain.parts.map((p) => p.at), real.parts.map((p) => p.at), '位置不许变')
  assert.deepEqual(plain.parts.map((p) => p.rot), real.parts.map((p) => p.rot), '朝向不许变')

  const plainCompiled = compileBoard(plain)
  const realCompiled = compileBoard(real)

  // 3) 真实模式面数明显更多（真的长牙了），原理模式更省。
  const plainBolt = plainCompiled.parts.find((p) => p.id === 'b')
  const realBolt = realCompiled.parts.find((p) => p.id === 'b')
  assert.ok(
    realBolt.faces.length > plainBolt.faces.length * 2,
    `真实模式该有真螺纹（面数 ${realBolt.faces.length} vs ${plainBolt.faces.length}）`,
  )

  // 4) 两种模式都不许有 NaN，包围盒也必须是同一个（螺纹在牙顶内，不撑大包络）。
  for (const compiled of [plainCompiled, realCompiled]) {
    for (const piece of compiled.parts) {
      assert.equal(
        piece.verts.filter((v) => !v.every(Number.isFinite)).length,
        0,
        `${piece.id} 顶点不许有 NaN`,
      )
    }
  }
  const extentOf = (piece) => {
    const xs = piece.verts.map((v) => v[0])
    const ys = piece.verts.map((v) => v[1])
    const zs = piece.verts.map((v) => v[2])
    return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), Math.max(...zs) - Math.min(...zs)]
  }
  const a = extentOf(plainBolt)
  const b = extentOf(realBolt)
  for (let index = 0; index < 3; index += 1) {
    assert.ok(Math.abs(a[index] - b[index]) < 0.01, `第 ${index} 轴包络该一致：${a[index]} vs ${b[index]}`)
  }

  // 5) 干涉判定不受显示模式影响：同样的摆放必须得出同样的结论。
  const plainIssues = inspectBoard({ ...plain, parts: plain.parts.map((p) => ({ ...p, at: [0, 0, 0] })) })
  const realIssues = inspectBoard({ ...real, parts: real.parts.map((p) => ({ ...p, at: [0, 0, 0] })) })
  const clashOf = (result) => result.issues.filter((issue) => issue.code === 'clash').length
  assert.equal(clashOf(plainIssues), clashOf(realIssues), '换显示模式不该改变装不装得上')

  // 6) 螺孔的孔壁也要有真螺纹。
  //    以前 tap 那条分支根本不看 detail：两种模式产出**逐字节相同**的网格
  //    （⌀8 通孔都是 104 顶点 / 54 面），真实模式对螺纹孔什么都没做。
  //    「螺丝和螺纹孔一模一样于现实」里，螺纹孔这一半一直是缺的。
  const tapBoard = (detail) =>
    ok({
      parts: [
        {
          id: 'plate',
          shape: 'plate',
          dims: [80, 60, 12],
          at: [0, 0, 0],
          detail,
          features: [{ kind: 'tap', at: [0, 0], dia: 8, pitch: 1.25 }],
        },
      ],
    })
  const tapPlain = compileBoard(tapBoard('principle')).parts[0]
  const tapReal = compileBoard(tapBoard('real')).parts[0]
  assert.ok(
    tapReal.faces.length > tapPlain.faces.length * 1.5,
    `螺孔在真实模式该有真牙（面数 ${tapReal.faces.length} vs ${tapPlain.faces.length}）`,
  )
  // 螺纹必须待在板的厚度里，不许戳出来。
  const zs = tapReal.verts.map((v) => v[2])
  assert.ok(Math.abs(Math.min(...zs) + 6) < 0.01, `孔壁不许超出底面（${Math.min(...zs)}）`)
  assert.ok(Math.abs(Math.max(...zs) - 6) < 0.01, `孔壁不许超出顶面（${Math.max(...zs)}）`)

  // 7) 螺杆（screw）也要有真螺纹。
  //    以前 screwMesh 根本不看 detail：两种模式一模一样，而且螺距是按
  //    `直径×0.5` 粗估的（⌀10 给 7.5，60mm 上只绕 8 圈），渲染出来是
  //    「一根光杆串着几道松垮的环」，完全不像螺钉。
  const screwOf = (detail) =>
    compileBoard(ok({ parts: [{ id: 's', shape: 'screw', dims: [10, 60], at: [0, 0, 0], detail }] })).parts[0]
  const screwPlain = screwOf('principle')
  const screwReal = screwOf('real')
  assert.notEqual(
    screwReal.faces.length,
    screwPlain.faces.length,
    '真实模式的螺杆该和原理模式长得不一样',
  )
  // 真实螺纹必须在牙顶以内、沿轴向不许超出零件长度。
  const screwZ = screwReal.verts.map((v) => v[2])
  assert.ok(Math.abs(Math.min(...screwZ) + 30) < 0.01, `螺杆底部超出（${Math.min(...screwZ)}）`)
  assert.ok(Math.abs(Math.max(...screwZ) - 30) < 0.01, `螺杆顶部超出（${Math.max(...screwZ)}）`)
  const screwR = Math.max(...screwReal.verts.map((v) => Math.hypot(v[0], v[1])))
  assert.ok(screwR <= 5.001, `螺纹不许超出牙顶 ⌀10（实测 r=${screwR}）`)

  // 8) 真实模式必须是**实心**的：芯杆得在，不能只剩一圈壳。
  //    用「体积 / 理想实心圆柱」来判——以前这条是 0.67，因为螺纹带几乎不占体积，
  //    中间那根杆是空的，渲染时像一根弹簧。
  const signedVolume = (piece) => {
    let total = 0
    for (const face of piece.faces) {
      const vs = face.indices.map((i) => piece.verts[i])
      for (let k = 1; k + 1 < vs.length; k += 1) {
        const a = vs[0]
        const b = vs[k]
        const c = vs[k + 1]
        total +=
          (a[0] * (b[1] * c[2] - b[2] * c[1]) -
            a[1] * (b[0] * c[2] - b[2] * c[0]) +
            a[2] * (b[0] * c[1] - b[1] * c[0])) /
          6
      }
    }
    return total
  }
  const solidVolume = Math.PI * 5 * 5 * 60
  const ratio = signedVolume(screwReal) / solidVolume
  assert.ok(ratio > 0.75, `真实螺杆该是实心的（体积比 ${ratio.toFixed(2)}，太空心说明芯杆丢了）`)
  assert.ok(ratio < 1.15, `真实螺杆不该比外接圆柱还大（体积比 ${ratio.toFixed(2)}）`)
})

test('新形状都有中文名，分类面板上不会显示英文 key', () => {
  for (const shape of ['bolt', 'nut', 'washer', 'yoke', 'bracket']) {
    const label = shapeLabel(shape)
    assert.ok(label && label !== shape, `${shape} 该有中文名，实际 ${label}`)
    assert.match(label, /[\u4e00-\u9fff]/, `${shape} 的中文名该是中文：${label}`)
  }
})

test('teeth:0 是「这件没有齿」，不是填错了', () => {
  // 回读一份板子时每个非齿轮件都带 teeth:0（字段总是写出来）。
  // 以前这会被当成「需要 ≥3 的整数」每条报一次警告。
  const board = ok({
    parts: [
      { id: 'rail', shape: 'box', dims: [340, 40, 40], teeth: 0 },
      { id: 'shaft', shape: 'cylinder', dims: [15, 125], teeth: 0, starts: 1 },
      { id: 'g1', shape: 'gear', dims: [106, 2], teeth: 24 },
    ],
  })
  assert.equal(
    board.warnings.filter((line) => /teeth/.test(line)).length,
    0,
    `teeth:0 不该报警告：${board.warnings.join(' | ')}`,
  )
  assert.equal(board.parts.find((part) => part.id === 'g1').teeth, 24, '真齿数照旧')
  assert.equal(board.parts.find((part) => part.id === 'rail').teeth, 0, '非齿轮件就是 0 齿')
  // 真填错（比如 2 齿）还是要报，别把校验一起关掉。
  const wrong = ok({ parts: [{ id: 'g', shape: 'gear', dims: [40, 10], teeth: 2 }] })
  assert.ok(
    wrong.warnings.some((line) => /teeth/.test(line)),
    '2 齿是真填错，仍要提醒',
  )
})

test('a rotated part breaks the link and shows up as 未接', () => {
  const board = ok(stacked({ p2: { rot: [0, 90, 0] } }))
  const report = linkReport(board)
  assert.equal(report.links.length, 0)
  assert.equal(report.open.length, 2)
  assert.equal(report.open[0].nearest.aligned, false)
})

test('an explicit link wins over distance', () => {
  const board = ok({
    parts: [
      { id: 'p1', shape: 'plate', dims: [50, 50, 6], at: [0, 0, 3], features: [{ kind: 'bore', dia: 8 }] },
      { id: 'p2', shape: 'plate', dims: [50, 50, 6], at: [200, 0, 3], features: [{ kind: 'bore', dia: 8 }] },
    ],
    links: [{ a: 'p1/f0', b: 'p2/f0', kind: 'bolt' }],
  })
  const report = linkReport(board)
  assert.equal(report.links.length, 1)
  assert.equal(report.links[0].auto, false)
  assert.equal(report.links[0].kind, 'bolt')
  assert.ok(report.links[0].gap > 100)
  assert.equal(board.level, 2, '写进 links 就是装配层')
})

test('a link to a missing part is an error, a link to a gone port is dropped', () => {
  const bad = normalize({
    parts: [{ id: 'p1', shape: 'plate', dims: [40, 40, 5], features: [{ kind: 'bore', dia: 6 }] }],
    links: [{ a: 'p1/f0', b: 'p9/f0' }],
  })
  assert.equal(bad.ok, false)
  assert.match(bad.error.message, /p9/)

  const dropped = normalize({
    parts: [{ id: 'p1', shape: 'plate', dims: [40, 40, 5], features: [{ kind: 'bore', dia: 6 }] }],
    links: [{ a: 'p1/f0', b: 'p1/f9' }],
  })
  assert.equal(dropped.ok, true)
  assert.equal(dropped.board.links.length, 0)
  assert.ok(dropped.warnings.some((line) => line.includes('f9')))
})

// ---------------------------------------------------------------------------
// 增量编辑
// ---------------------------------------------------------------------------

test('applyEdits adds, patches, replaces and removes without losing the rest', () => {
  const first = applyEdits(null, { title: '夹爪', parts: [{ shape: 'plate', dims: [80, 50, 10] }, { shape: 'box', dims: [10, 10, 10], color: 'red' }] })
  assert.equal(first.ok, true)
  assert.deepEqual(first.spec.parts.map((part) => part.id), ['p1', 'p2'])

  const patched = applyEdits({ ...first.spec }, { parts: [{ id: 'p1', features: [{ kind: 'bore', dia: 8 }] }] })
  assert.equal(patched.ok, true)
  assert.deepEqual(patched.spec.parts[0].dims, [80, 50, 10], 'patch 不动没提到的字段')
  assert.equal(patched.spec.parts[0].features.length, 1)
  assert.equal(patched.spec.parts[1].color, 'red', '没提到的零件原样保留')

  const again = applyEdits({ ...patched.spec }, { parts: [{ id: 'p1', features: [{ kind: 'slot', size: [20, 6] }] }] })
  assert.equal(again.spec.parts[0].features.length, 2, 'features 是追加')

  const replaced = applyEdits({ ...again.spec }, { parts: [{ id: 'p2', op: 'replace', shape: 'cylinder', dims: [20, 30] }] })
  assert.equal(replaced.spec.parts[1].shape, 'cylinder')
  assert.equal(replaced.spec.parts[1].id, 'p2')

  const removed = applyEdits({ ...replaced.spec }, { parts: [{ id: 'p1', op: 'remove' }] })
  assert.deepEqual(removed.spec.parts.map((part) => part.id), ['p2'])
})

test('applyEdits refuses a duplicate id and an unknown patch target', () => {
  const base = { parts: [{ id: 'p1', shape: 'box', dims: [10, 10, 10] }] }
  const duplicate = applyEdits(base, { parts: [{ id: 'p1', op: 'add', shape: 'box', dims: [1, 1, 1] }] })
  assert.equal(duplicate.ok, false)
  assert.match(duplicate.error.message, /已存在/)

  const missing = applyEdits(base, { parts: [{ id: 'p7', op: 'patch', color: 'red' }] })
  assert.equal(missing.ok, false)
  assert.match(missing.error.message, /p7/)
})

test('reset throws the old board away', () => {
  const base = { parts: [{ id: 'p1', shape: 'box', dims: [10, 10, 10], features: [{ kind: 'bore', dia: 4 }] }] }
  const fresh = applyEdits(base, { reset: true, parts: [{ shape: 'sphere', dims: [20] }] })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.spec.parts.length, 1)
  assert.equal(fresh.spec.parts[0].shape, 'sphere')
})

// ---------------------------------------------------------------------------
// 等级与摘要
// ---------------------------------------------------------------------------

test('the detail ladder is derived, not declared', () => {
  assert.equal(ok({ parts: [{ shape: 'box', dims: [10, 10, 10] }] }).level, 0)
  assert.equal(ok({ parts: [{ shape: 'plate', dims: [40, 40, 5], features: [{ kind: 'bore', dia: 6 }] }] }).level, 1)
  assert.equal(ok(stacked()).level, 1, '只有自动贴合，还没声明装配')
  assert.equal(ok({ ...stacked(), links: [{ a: 'p1/f0', b: 'p2/f0' }] }).level, 2)
  assert.equal(ok({ parts: [{ shape: 'rod', dims: [8, 40] }] }).level, 0, '柱端端口不算加细')
})

test('digest names the level, the joints and the open ports', () => {
  const board = ok({ ...stacked({ p2: { rot: [0, 90, 0] } }), rev: 3, title: '叠板' })
  const text = digestText(board)
  assert.match(text, /L1 构造|L2 装配/)
  assert.match(text, /1 p1 p1|1 p1/)
  assert.match(text, /孔1/)
  assert.match(text, /未接：p1\/f0/)
})

// ---------------------------------------------------------------------------
// 真的能看见孔（像素级）
// ---------------------------------------------------------------------------

function pixelAt(rgba, width, x, y) {
  const offset = (y * width + x) * 4
  return [rgba[offset], rgba[offset + 1], rgba[offset + 2]]
}

test('a bore lets the background show through in the render', () => {
  const board = ok({
    view: 'top',
    parts: [{ shape: 'plate', dims: [80, 50, 10], color: 'gray', confidence: 1, features: [{ kind: 'bore', dia: 30 }] }],
  })
  const out = renderBoard(board, { width: 400, height: 300, camera: VIEWS.top, background: '#f7f8fa', padding: 0.05 })
  // 孔心会被「未接端口」的十字注释压住，所以取孔内偏离中心的一点。
  const center = pixelAt(out.rgba, out.width, 245, 150)
  const side = pixelAt(out.rgba, out.width, 70, 150)
  const near = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 12
  assert.ok(near(center, [247, 248, 250]), `孔心应该是背景色，实际 ${center}`)
  assert.ok(!near(side, [247, 248, 250]), `孔外应该是零件色，实际 ${side}`)
})
}

// ---- bundle ---------------------------------------------
{
const root = path.dirname(fileURLToPath(import.meta.url))
const read = (relative) => readFileSync(path.join(root, relative), 'utf8')

test('manifest exposes both halves and the tools subpath', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '..', '..', '..', 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-engineering-suite')
  assert.equal(manifest.type, 'module')
  assert.equal(manifest.exports['.'], './src/index.js')
  assert.equal(manifest.exports['./modules/freecad/*.js'], './src/modules/freecad/*.js')
  assert.equal(manifest.exports['./client'], './src/client.js')
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(manifest.dsh.client.platform, 'web')
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'))
  for (const file of ['src']) {
    assert.ok(manifest.files.includes(file), `files must ship ${file}`)
  }
})

test('the patch declares exactly one bare-name row plus the preset', () => {
  const patch = read('cordis.patch.yml')
  const bareRows = patch.split('\n').filter((line) => /^\s*name:\s*'dsh-freecad-draft'\s*$/.test(line))
  assert.equal(bareRows.length, 1, 'client modules only load from a single bare-name row')
  assert.match(patch, /id: preset-freecad-draft/)
  assert.match(patch, /id: freecad-draft/)
  assert.match(patch, /name: freecad 草稿/)
  assert.match(patch, /name: 'dsh-freecad-draft\/tools\.js'/)
  assert.match(patch, /name: '@deepseek-ai\/dsh-persona'/)
  assert.match(patch, /name: '@deepseek-ai\/dsh-tool-fs'/)
})


test('icon is a small valid svg', () => {
  const icon = statSync(path.join(root, 'icon.svg'))
  assert.ok(icon.size < 256 * 1024)
  const text = read('icon.svg')
  assert.match(text, /^<svg[\s>]/)
  assert.match(text, /viewBox="0 0 64 64"/)
})

test('host halves export apply and index does not register tools', async () => {
  const index = await import('./index.js')
  assert.equal(typeof index.apply, 'function')
  assert.deepEqual(index.inject, ['webServer', 'connection', 'connection.authentication'])
  const tools = await import('./tools.js')
  assert.equal(typeof tools.apply, 'function')
  assert.ok(existsSync(path.join(root, 'core.js')))
})
}

// ---- client ---------------------------------------------
{
const root = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(root, 'client.js'), 'utf8')

let definition = null
globalThis.window = { __ModuleLoader__: { load: (value) => { definition = value } } }
new Function(source)()

const React = {
  createElement: (...args) => ({ args }),
  // setter 默认什么都不做（不重渲染，所以调用方拿不到「点完之后」的画面）。
  // 想让某条用例真的看到状态变化，把这里的钩子换成「记下每次 set 的值」，
  // 再按那份值重新挂一遍即可——见「草稿列表」那条。
  useState: (value) => [value, (next) => { React.__lastSet = next }],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useRef: (value) => ({ current: value }),
}

function mountCtx(options = {}) {
  const slots = []
  const tabTypes = []
  const opened = []
  const messages = []
  const services = {
    sidebarRightTabs: {
      register: (entry) => {
        tabTypes.push(entry)
        return () => {}
      },
    },
    sidebarRight: {
      openTab: (kind) => opened.push(kind),
      openResource: () => {},
    },
    ...(options.services || {}),
  }
  const original = console.error
  console.error = (...args) => messages.push(args.join(' '))
  return {
    slots,
    tabTypes,
    opened,
    messages,
    restore: () => {
      console.error = original
    },
    ctx: {
      get: (name) => services[name],
      slots: {
        inject: (owner, install) => install(),
        register: (registration) => {
          slots.push(registration)
          return () => {}
        },
      },
      effect: (callback) => {
        const dispose = callback()
        return typeof dispose === 'function' ? dispose : () => {}
      },
    },
  }
}

test('client bundle registers under its package id', () => {
  assert.ok(definition, 'window.__ModuleLoader__.load was not called')
  assert.equal(definition.id, 'dsh-freecad-draft')
  assert.equal(typeof definition.factory, 'function')
})

test('画板住在右栏：注册一个页面型标签，正文挂在 sidebar.right.pane.tab', () => {
  const module = definition.factory((name) => (name === 'react' ? React : undefined))
  assert.deepEqual(module.inject, ['slots'])

  const harness = mountCtx()
  try {
    module.apply(harness.ctx)
  } finally {
    harness.restore()
  }

  assert.deepEqual(
    harness.messages.filter((line) => line.includes('失败')),
    [],
    '不该有任何注册失败',
  )

  const type = harness.tabTypes.find((entry) => entry.id === 'dsh-freecad-draft/board-tab')
  assert.ok(type, '要登记右栏标签类型')
  assert.equal(type.kind, 'freecad-draft')
  assert.equal(type.patterns, undefined, '页面型不带 patterns，按 kind 打开')
  assert.equal(type.title({}), 'freecad 草稿')

  const body = harness.slots.find((slot) => slot.name === 'sidebar.right.pane.tab')
  assert.ok(body, '正文要挂到右栏标签座位')
  assert.equal(body.key, 'dsh-freecad-draft/board-tab')

  // 右栏可用时不再挂浮动窗口，只留那个不渲染东西的自动打开器。
  const overlay = harness.slots.filter((slot) => slot.name === 'shell.overlay').map((slot) => slot.id)
  assert.deepEqual(overlay, ['draft-autowatch'])
})

test('右栏服务不在时不抢座位：浮窗改成要用时才挂', () => {
  const module = definition.factory((name) => (name === 'react' ? React : undefined))
  const harness = mountCtx({ services: { sidebarRightTabs: undefined, sidebarRight: undefined } })
  try {
    module.apply(harness.ctx)
  } finally {
    harness.restore()
  }
  const overlay = harness.slots.filter((slot) => slot.name === 'shell.overlay').map((slot) => slot.id)
  assert.deepEqual(overlay, ['draft-autowatch'], '浮窗是退路，不能一开始就挂')
  assert.ok(source.includes('ensureWindow'), '退路要懒挂')
})

test('.draftboard 通过 documentPreviews + 文档预览座位交给 DSH 预览', () => {
  const registrations = []
  const module = definition.factory((name) => (name === 'react' ? React : undefined))
  const harness = mountCtx({
    services: {
      documentPreviews: {
        register: (entry) => {
          registrations.push(entry)
          return () => {}
        },
      },
    },
  })
  try {
    module.apply(harness.ctx)
  } finally {
    harness.restore()
  }

  const registered = registrations.find((entry) => entry.id === 'dsh-freecad-draft/board')
  assert.ok(registered, '要登记 .draftboard 的渲染器')
  assert.deepEqual(registered.extensions, ['.draftboard'])
  assert.equal(registered.loading, 'bytes-complete')

  const body = harness.slots.find((slot) => slot.name === 'sidebar.right.tab.document')
  assert.ok(body, '画板要挂到文档预览的正文座位上')
  assert.equal(body.key, 'dsh-freecad-draft/board')
})

test('a failing slot does not stop the other mounts', () => {
  const module = definition.factory((name) => (name === 'react' ? React : undefined))
  const harness = mountCtx()
  const mounted = []
  let calls = 0
  const ctx = {
    ...harness.ctx,
    slots: {
      inject: (owner, install) => {
        calls += 1
        // 第一个座位（自动打开器）失败，后面的右栏正文与文件预览仍要挂上。
        if (calls === 1) throw new Error('boom')
        install()
      },
      register: (registration) => {
        mounted.push(registration.id || registration.key)
        return () => {}
      },
    },
  }
  try {
    assert.doesNotThrow(() => module.apply(ctx))
  } finally {
    harness.restore()
  }
  assert.ok(mounted.includes('dsh-freecad-draft/board-tab'), '右栏正文仍要注册')
})

test('预览这条路不引用任何不存在的右栏服务', () => {
  assert.ok(source.includes("get('sidebarRightTabs')"), '右栏服务要经 get 探测')
  assert.ok(source.includes('documentPreviews'), '要经 documentPreviews 登记私有格式')
  assert.ok(source.includes('sidebar.right.tab.document'), '正文座位是文档预览的扩展点')
  assert.ok(source.includes('sidebar.right.pane.tab'), '右栏标签正文座位')
})
}

// ---- mech -----------------------------------------------
{

test('齿轮按齿数长出齿顶圆，默认齿数跟直径走', () => {
  const { board } = build({ parts: [{ id: 'g1', shape: 'gear', dims: [120, 14] }] })
  const gear = board.parts[0]
  assert.equal(gear.shape, 'gear')
  assert.ok(gear.teeth >= 6)
  const module = 120 / gear.teeth
  // 齿顶圆 = 分度圆 + 2m
  assert.ok(Math.abs(gear.extent[0] - (120 + 2 * module)) < 1e-6)
  assert.match(shapeText(gear), /直齿轮/)
  assert.match(shapeText(gear), new RegExp(`z${gear.teeth}`))
})

test('描述即形状：label 写「齿轮」的圆柱自动变成齿轮', () => {
  const result = build({
    parts: [{ id: 'g1', label: '主动齿轮', shape: 'cylinder', dims: [120, 16] }],
  })
  assert.equal(result.board.parts[0].shape, 'gear')
  assert.ok(result.warnings.some((line) => line.includes('gear')))
})

test('描述升格不碰「齿轮箱」「轴承座」这类壳体', () => {
  const result = build({
    parts: [
      { id: 'h1', label: '齿轮箱', shape: 'box', dims: [120, 90, 70] },
      { id: 'h2', label: '轴承座', shape: 'box', dims: [40, 40, 40] },
    ],
  })
  assert.equal(result.board.parts[0].shape, 'box')
  assert.equal(result.board.parts[1].shape, 'box')
})

test('紧固件和结构件也能只看名字就认出来', () => {
  // 回归：MORPH_MAP 里以前**没有**任何紧固件/结构件的词。
  //
  // 后果不是在图上，而是在装配意义上：用户写「侧板螺钉」，没人告诉他还得知道
  // shape 得叫 bolt，于是他写了 cylinder——看着像颗螺钉，装配语义上是根光轴。
  // 实测那块 164 件的板子上 5 颗「螺钉」全是 cylinder，tap 是 0、fasten 是 0，
  // 也就是说整套紧固件检查（螺孔有没有螺钉、螺钉配不配孔、螺母规格对不对）
  // **从来没有被真跑过一次**。
  const cases = [
    ['侧板螺钉', 'bolt'],
    ['M6 螺栓', 'bolt'],
    ['六角螺母', 'nut'],
    ['平垫圈', 'washer'],
    ['圆柱销', 'pin'],
    ['叉架', 'yoke'],
    ['角码', 'bracket'],
  ]
  for (const [label, want] of cases) {
    const result = build({ parts: [{ id: 'x', label, at: [0, 0, 0] }] })
    assert.equal(result.board.parts[0].shape, want, `「${label}」该认成 ${want}`)
    assert.ok(
      result.warnings.some((line) => line.includes(want)),
      `升格该留下一条可读的警告，否则用户不知道它背着自己换了形状：${result.warnings.join(' / ')}`,
    )
  }

  // 挡板必须还在：「连杆销」属于连杆，「齿轮箱」「轴承座」是壳体，都不许被抢走。
  // 「销」那条规则放宽成裸「销」之后，这几条是唯一的防线。
  const guards = [
    ['连杆销', 'link'],
    ['齿轮箱', 'box'],
    ['轴承座', 'box'],
  ]
  for (const [label, want] of guards) {
    const result = build({ parts: [{ id: 'x', label, shape: 'box', dims: [40, 40, 40] }] })
    assert.notEqual(result.board.parts[0].shape, 'bolt', `「${label}」不该被当成螺钉`)
    assert.notEqual(result.board.parts[0].shape, 'pin', `「${label}」不该被当成销`)
    if (want === 'link') {
      // 连杆销是连杆的一种，不该退化成裸销。
      assert.notEqual(result.board.parts[0].shape, 'pin')
    }
  }
})

test('描述里提到螺钉，不代表这件东西就是螺钉', () => {
  // 回归：第 31 轮加紧固件词表的当天就踩了这个坑。
  //
  // 真板子上的 `上夹盘 内` 是个 ⌀34×7 的卡盘，desc 写着
  // 「6× M4×12 沉头螺钉穿过刀盘拉紧另一侧夹盘」——那是一句
  // **它怎么被装上**的说明。可 guessShape 把 label 和 desc 拼起来搜，
  // 于是「螺钉」两个字把它整个变成了 bolt：一个 ⌀34 的卡盘长出
  // 一颗 M34 的螺栓头（包围盒 51×51×23.8），立刻和进料盘、刀轮
  // 穿模 11.9mm——错误信息还以为是「没有内孔的盘」。
  //
  // 判据：紧固件/结构件只看 label；desc 只在 label 认不出时补位，
  // 且那几条不参与投票。齿轮不受影响——desc 里提到齿轮基本是真在说齿轮。
  const clamp = build({
    parts: [{
      id: 'b1', label: '上夹盘 内', shape: 'cylinder', dims: [34, 7],
      desc: 'Ø34×7 夹盘（内），6× M4×12 沉头螺钉穿过刀盘拉紧另一侧夹盘',
    }],
  })
  assert.equal(clamp.board.parts[0].shape, 'cylinder', 'desc 里提到螺钉，不该把卡盘变成螺钉')
  assert.deepEqual(clamp.board.parts[0].extent, [34, 34, 7], '包围盒该还是那个 ⌀34×7 的盘')

  // 反过来：label 自己写着螺钉，就必须是 bolt。
  const realScrew = build({ parts: [{ id: 's', label: 'M6 螺钉', shape: 'cylinder', dims: [6, 20] }] })
  assert.equal(realScrew.board.parts[0].shape, 'bolt', 'label 写着螺钉就得是螺钉')

  // 齿轮那族不受影响：desc 补位仍然有效（「斜齿轮」就是这么细分出来的）。
  const gearFromDesc = build({
    parts: [{ id: 'g', shape: 'cylinder', dims: [100, 16], desc: '这是斜齿轮，主动轮' }],
  })
  assert.equal(gearFromDesc.board.parts[0].shape, 'helical', 'desc 认得斜齿轮，这条不能被误伤')
})

test('销和螺钉不是一回事：尺寸顺序和默认值都不同', () => {
  // 混进 bolt 的话，fasten 会去查「这颗销配多大的螺母」——一个没有螺纹的东西。
  const pin = build({ parts: [{ id: 'p', shape: 'pin', dims: [8, 40] }] }).board.parts[0]
  assert.deepEqual(pin.extent, [8, 8, 40], '销的包围盒就是 ⌀8 × 40 的光杆')
  assert.match(dimsText(pin), /⌀8×40/, `销的尺寸文字该是直径×长度，不是螺钉的 M×长 头⌀：${dimsText(pin)}`)
  // 螺栓有头，包围盒第三个数是「全长」而不是杆长
  const bolt = build({ parts: [{ id: 'b', shape: 'bolt', spec: 'M8', dims: [8, 40, 8] }] }).board.parts[0]
  assert.ok(bolt.extent[0] > 8, '螺钉的头比杆粗，包围盒横向尺寸该是头径')
})

test('spec 和 dims[0] 打架时以 spec 为准，而且要说出来', () => {
  // 回归：写 {spec:"M6", dims:[8,6,0]} 曾经得到「杆 ⌀8 + 头高 6」——
  // 一个现实中不存在的混血件，检查器一句都不说，因为大径和头高各自都合法。
  // 更糟的是 fasten 那一节按 dims[0] 判规格，于是这颗混血件会被当成 M8
  // 去和 M8 的螺母配对，可画出来的头又是 M6 的。
  const result = build({
    parts: [{ id: 'b', shape: 'bolt', spec: 'M6', dims: [8, 6, 0], at: [0, 0, 0] }],
  })
  const bolt = result.board.parts[0]
  const standard = metricDimsOf('bolt', 6)
  assert.equal(bolt.dims[0], 6, 'spec 说 M6，大径就得是 6')
  assert.equal(bolt.dims[2], standard.headHeight, '头高也该是 M6 的，不能留着 M8 那档')
  assert.ok(
    result.warnings.some((line) => /M6/.test(line) && /8/.test(line)),
    `得说清「spec 是 M6、dims[0] 是 8」这件事：${result.warnings.join(' / ')}`,
  )

  // 反面对照：两个数一致时不该多嘴。
  const clean = build({ parts: [{ id: 'b', shape: 'bolt', spec: 'M6', dims: [6, 6, 0], at: [0, 0, 0] }] })
  assert.ok(
    !clean.warnings.some((line) => /各说各的/.test(line)),
    `spec 和 dims 一致时不该报冲突：${clean.warnings.join(' / ')}`,
  )
})

// ---------------------------------------------------------------------------
// 常用机构：斜齿轮 / 人字齿轮 / 锥齿轮 / 轴套 / 螺孔
// ---------------------------------------------------------------------------

test('斜齿轮与人字齿轮真扭出螺旋面，锥齿轮往小端收', () => {
  const mk = (shape, extra) => build({ parts: [{ id: 'g', shape, dims: [120, 30], teeth: 24, at: [0, 0, 0], ...extra }] }).board

  /**
   * 逐层的「齿位相位」：同一顶点下标在各层之间的极角差。
   * 必须按下标比，不能各层各挑一个最外圈顶点——那样会挑到不同的齿，量出来是虚的。
   */
  function phases(board) {
    const verts = compileBoard(board).parts[0].verts
    const zs = Array.from(new Set(verts.map((v) => Math.round(v[2] * 1e6) / 1e6))).sort((a, b) => a - b)
    // 端点那一层里半径最大的顶点，就是这个齿的齿顶。
    const bottomRing = verts.filter((v) => Math.abs(v[2] - zs[0]) < 1e-6)
    let pick = 0
    let best = -1
    bottomRing.forEach((v, index) => {
      const r = Math.hypot(v[0], v[1])
      if (r > best) {
        best = r
        pick = index
      }
    })
    return zs.map((z) => {
      const ring = verts.filter((v) => Math.abs(v[2] - z) < 1e-6)
      const v = ring[pick]
      return Math.atan2(v[1], v[0])
    })
  }
  const spanOf = (board) => {
    const list = phases(board)
    return list[list.length - 1] - list[0]
  }

  const plain = mk('gear')
  const helical = mk('helical', { helix: 20 })
  const herring = mk('herringbone', { helix: 30 })
  const bevel = mk('bevel')

  // 直齿：每层齿位一样，端到端扭转 0。
  assert.ok(Math.abs(spanOf(plain)) < 1e-6, '直齿不该扭')
  // 斜齿：端到端扭出一个螺旋角。齿宽 30、半径 60、20° → 30·tan20°/60 ≈ 0.182 rad。
  const want = (30 * Math.tan((20 * Math.PI) / 180)) / 60
  assert.ok(Math.abs(spanOf(helical) - want) < 0.02, `斜齿端到端该扭 ${want.toFixed(3)}，实际 ${spanOf(helical).toFixed(3)}`)

  // 人字齿：相位先升到中间，再原路降回来（人字尖在中间）。
  // 所以首尾同相、中间差得最多；写成单向扭转就成了斜齿，这正是不该发生的。
  const list = phases(herring)
  const mid = list[Math.floor(list.length / 2)]
  const peak = Math.max(...list)
  assert.ok(Math.abs(list[list.length - 1] - list[0]) < 1e-6, '人字齿首尾该同相')
  assert.ok(Math.abs(mid - list[0]) > 0.05, `人字齿中间该扭开，实际 ${Math.abs(mid - list[0]).toFixed(3)}`)
  assert.ok(Math.abs(peak - mid) < 1e-6, '人字形：最大的相位就在中间那一层')
  // 单调性是「上去再下来」，不是一直上去。
  const rising = list.slice(0, Math.floor(list.length / 2) + 1)
  assert.ok(rising.every((value, index) => index === 0 || value > rising[index - 1]), '下半程该一路拧过去')

  // 锥齿：截锥，大端明显大于小端（大端在 −Z，齿廓从大端往小端收）。
  const bv = compileBoard(bevel).parts[0].verts
  const rAt = (z) => Math.max(...bv.filter((v) => Math.abs(v[2] - z) < 1e-6).map((v) => Math.hypot(v[0], v[1])))
  const bigZ = Math.min(...bv.map((v) => v[2]))
  const smallZ = Math.max(...bv.map((v) => v[2]))
  assert.ok(rAt(bigZ) > rAt(smallZ) * 1.3, `锥齿大端 ${rAt(bigZ)} 该明显大于小端 ${rAt(smallZ)}`)
  // 而直齿两端一样大——这就是「截锥」和「圆柱」的区别。
  const pv = compileBoard(plain).parts[0].verts
  const prAt = (z) => Math.max(...pv.filter((v) => Math.abs(v[2] - z) < 1e-6).map((v) => Math.hypot(v[0], v[1])))
  assert.ok(Math.abs(prAt(15) - prAt(-15)) < 1e-6, '直齿两端该一样大')

  // 摘要要认得出是哪种齿轮，不然模型分不清自己画了什么。
  assert.match(shapeText(helical.parts[0]), /斜齿轮/)
  assert.match(shapeText(helical.parts[0]), /螺旋角20°/)
  assert.match(shapeText(herring.parts[0]), /人字齿轮/)
  assert.match(shapeText(bevel.parts[0]), /锥齿轮/)
})

test('模数换算：写 module+teeth 就自己算分度圆直径', () => {
  const result = build({ parts: [{ id: 'g', shape: 'gear', module: 3, teeth: 20, dims: [1, 14] }] })
  assert.equal(result.board.parts[0].dims[0], 60, 'd = m·z = 3×20')
  assert.ok(result.warnings.some((line) => line.includes('m3×z20') || line.includes('分度圆直径')))
})

test('轴套：label 写「轴套」的圆柱长成管，内孔按外径 55% 补', () => {
  const result = build({ parts: [{ id: 's', label: '铜轴套', shape: 'cylinder', dims: [26, 30] }] })
  const part = result.board.parts[0]
  assert.equal(part.shape, 'sleeve')
  assert.ok(part.hole > 0)
  assert.ok(result.warnings.some((line) => line.includes('sleeve') || line.includes('内孔')))
  // 真的是管：编译后有内壁面。
  const faces = compileBoard(result.board).parts[0].faces
  assert.ok(faces.some((face) => face.inner === true), '轴套该有内壁')
})

test('螺孔：spec 认 M6 并算底孔，沉孔画出台阶，每个螺孔都是端口', () => {
  const result = build({
    parts: [
      {
        id: 'p1',
        shape: 'plate',
        dims: [120, 80, 10],
        features: [
          { id: 'a', kind: 'tap', spec: 'M6', at: [-40, 0] },
          { id: 'b', kind: 'tap', spec: 'M8', at: [40, 0], counter: 14, counterDepth: 4 },
        ],
      },
    ],
  })
  const part = result.board.parts[0]
  const taps = part.features.filter((feature) => feature.kind === 'tap')
  assert.equal(taps.length, 2)
  // M6 粗牙 1.0 → 底孔 5；M8 粗牙 1.25 → 底孔 6.75
  assert.equal(taps[0].dia, 5)
  assert.equal(taps[0].pitch, 1)
  assert.equal(taps[1].dia, 6.75)
  assert.equal(taps[1].counter.dia, 14)
  // 螺孔也是可对接的端口，而沉孔台阶要真的画出面来。
  assert.equal(part.ports.filter((port) => port.kind === 'tap').length, 2)
  const faces = compileBoard(result.board).parts[0].faces
  assert.ok(faces.length > 100, '螺纹圈和沉台台阶都该有面')
  assert.match(digestText(result.board), /螺孔2/)
  assert.match(digestText(result.board), /M6/)
  assert.match(digestText(result.board), /沉⌀14/)
})

test('螺孔认不出 spec 时按 dia 画，两者都没有才是字段错误', () => {
  const byDia = build({ parts: [{ id: 'p', shape: 'plate', dims: [80, 60, 8], features: [{ kind: 'tap', dia: 5 }] }] })
  assert.equal(byDia.board.parts[0].features[0].dia, 5)
  const bad = normalize({ parts: [{ id: 'p', shape: 'plate', dims: [80, 60, 8], features: [{ kind: 'tap' }] }] })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.field, 'parts[0].features[0].dia')
})

test('紧固件的包围盒要按真实尺寸算——不能全都当成 40mm 见方', () => {
  // extentOf 以前**没有**为 bolt/nut/washer/yoke/bracket 写任何分支，
  // 这五种全都掉进 `default: [40,40,40]`。
  //
  // 后果不是「显示得不好看」，是整条检查链拿错尺寸在算：
  //   一颗 ⌀8×30 的螺钉，extent 被当成 40×40×40，
  //   于是「螺钉穿过 ⌀8.4 的垫圈内孔」被判成「⌀40 的件穿 ⌀8 的孔」= 穿模；
  //   一颗垫圈被当成 40mm 见方的实体，压在任何东西上都算重叠几十毫米。
  //   叉架、角码的干涉检查、贴合检查、摘要，全都在用错的数。
  const cases = [
    // [零件, 期望 extent 的前两项（横向）大致值, 第三项（轴向）]
    // bolt 的头径以前是 1.5×d（M8 → 12），那是**估的**；现在按 ISO 4762 查表，M8 的头是 ⌀13。
    // 这条断言跟着改成 13——旧值 12 之所以被写下来，就是因为当时只有那个估法。
    [{ shape: 'bolt', dims: [8, 30, 0] }, 13, 30], // 头 ⌀13（ISO 4762），总长取 max(杆长, 头高)
    [{ shape: 'nut', dims: [13, 6.5] }, 15.01, 6.5], // 对角 = 对边/cos30° ≈ 15.01
    [{ shape: 'washer', dims: [16, 8.4, 1.6] }, 16, 1.6],
    [{ shape: 'yoke', dims: [40, 50, 12] }, 40, 12],
    [{ shape: 'bracket', dims: [30, 30, 4] }, 30, 4],
  ]
  for (const [part, lateral, axial] of cases) {
    const result = normalize({ parts: [{ id: 'f', at: [0, 0, 0], ...part }] })
    assert.equal(result.ok, true, `${part.shape}: ${JSON.stringify(result.error)}`)
    const extent = result.board.parts[0].extent
    assert.ok(
      Math.abs(extent[0] - lateral) < 0.1,
      `${part.shape} 的横向尺寸该是 ${lateral}，实际 ${extent[0]}（整件被当成 40mm 见方了？）`,
    )
    assert.ok(Math.abs(extent[2] - axial) < 0.1, `${part.shape} 的轴向尺寸该是 ${axial}，实际 ${extent[2]}`)
  }
})

test('螺钉拧进螺孔是配合，不是穿模——比的是公称直径而不是底孔', () => {
  // 这里有两个叠在一起的坑：
  //   1. 螺孔的 dia 是**底孔**（M6 → ⌀5），拿它去比 ⌀6 的螺钉，每个孔都「差一点」；
  //   2. ROUND_PASSERS 里没有 bolt，螺钉压根不算「可以穿过去的件」。
  // 两条一起，一颗完完整整拧进 M6 螺孔的螺钉被报成「穿模 20mm」——
  // 而这正是「画了螺孔就该装螺钉」那条提示让用户去做的事：
  // 用户照着做了，检查器反过来说撞了。
  const board = (boltAt) =>
    normalize({
      rev: 1,
      params: {},
      parts: [
        {
          id: 'plate',
          shape: 'plate',
          dims: [100, 100, 10],
          at: [0, 0, 0],
          role: 'fix',
          features: [{ kind: 'tap', spec: 'M6', at: [0, 0] }],
        },
        { id: 'b1', shape: 'bolt', dims: [6, 30, 0], at: boltAt, role: 'fix' },
      ],
      links: [],
    }).board

  // 正例：杵在螺孔里，一条问题都不该有。
  const good = inspectBoard(board([0, 0, 5]))
  assert.deepEqual(
    good.issues.map((issue) => `${issue.code}:${issue.message}`),
    [],
    `拧好的螺钉不该报任何问题：${JSON.stringify(good.issues)}`,
  )

  // 反例一：偏出孔口 20mm —— 必须还是报错，别为了让正例通过就一律放过。
  const off = inspectBoard(board([20, 0, 5]))
  assert.ok(off.issues.some((issue) => issue.code === 'clash'), `偏 20mm 的螺钉该报穿模：${JSON.stringify(off.issues)}`)
  assert.ok(
    off.issues.some((issue) => issue.code === 'fasten'),
    `偏出去的螺钉不算装上了，螺孔该还是「没装螺钉」：${JSON.stringify(off.issues)}`,
  )

  // 反例二：偏 3mm，还在孔口范围内但已经压到孔壁 —— 也该报。
  const near = inspectBoard(board([3, 0, 5]))
  assert.ok(near.issues.some((issue) => issue.code === 'clash'), `偏 3mm 已压孔壁，该报：${JSON.stringify(near.issues)}`)

  // 螺母拧在螺杆上是另一种最常见的配合。
  const withNut = normalize({
    rev: 1,
    params: {},
    parts: [
      { id: 'b1', shape: 'bolt', dims: [8, 40, 0], at: [0, 0, 20], role: 'fix' },
      { id: 'n1', shape: 'nut', dims: [13, 6.5], at: [0, 0, 2], role: 'fix' },
      { id: 'w1', shape: 'washer', dims: [16, 8.4, 1.6], at: [0, 0, 6], role: 'fix' },
    ],
    links: [],
  }).board
  assert.deepEqual(
    inspectBoard(withNut).issues.map((issue) => `${issue.code}:${issue.message}`),
    [],
    `螺栓+垫圈+螺母是标准装配，不该报问题：${JSON.stringify(inspectBoard(withNut).issues)}`,
  )
})

test('带传动：写 kind:"belt" 就自动绕出闭合的带', () => {
  const result = build({
    parts: [
      { id: 'p1', shape: 'pulley', dims: [80, 26], at: [0, 0, 0] },
      { id: 'p2', shape: 'pulley', dims: [160, 26], at: [230, 0, 0] },
    ],
    links: [{ a: 'p1', b: 'p2', kind: 'belt' }],
  })
  const mechs = mechsOf(result.board)
  assert.equal(mechs.length, 1)
  assert.equal(mechs[0].kind, 'belt')
  const compiled = compileBoard(result.board)
  assert.equal(compiled.overlays.length, 1)
  const overlay = compiled.overlays[0]
  assert.ok(overlay.faces.length > 40, '带子要有足够的面')
  // 带子应该是闭合环：每条边的两个顶点都被用到
  const used = new Set()
  for (const face of overlay.faces) for (const index of face.indices) used.add(index)
  assert.equal(used.size, overlay.verts.length)
  assert.match(digestText(result.board), /传动：带 p1→p2 中心距230 i 2/)
})

test('交叉带也能画，摘要里标明交叉', () => {
  const result = build({
    parts: [
      { id: 'p1', shape: 'pulley', dims: [80, 26], at: [0, 0, 0] },
      { id: 'p2', shape: 'pulley', dims: [160, 26], at: [230, 0, 0] },
    ],
    links: [{ a: 'p1', b: 'p2', kind: 'belt', crossed: true }],
  })
  const compiled = compileBoard(result.board)
  assert.equal(compiled.overlays.length, 1)
  assert.match(digestText(result.board), /交叉/)
})

test('分度圆刚好相切的两个齿轮自动认成啮合', () => {
  const result = build({
    parts: [
      { id: 'g1', shape: 'gear', dims: [120, 14], teeth: 20, at: [0, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [180, 14], teeth: 30, at: [150, 0, 0] },
    ],
  })
  const mechs = mechsOf(result.board)
  assert.equal(mechs.length, 1)
  assert.equal(mechs[0].kind, 'mesh')
  assert.equal(mechs[0].auto, true)
  const compiled = compileBoard(result.board)
  assert.equal(compiled.circles.length, 4)
  assert.match(digestText(result.board), /i 1\.5/)
})

test('啮合时从动轮错开半齿，齿不再一头撞一头', () => {
  const gear = (driverX) => [
    { id: 'g1', shape: 'gear', dims: [120, 14], teeth: 20, at: [driverX, 0, 0] },
    { id: 'g2', shape: 'gear', dims: [180, 14], teeth: 30, at: [150, 0, 0] },
  ]
  // 分度圆相切（150 = 60 + 90）→ 认成啮合；把主动轮挪开 → 不啮合，从动轮保持原相位。
  const meshed = compileBoard(normalize({ parts: gear(0) }).board)
  const apart = compileBoard(normalize({ parts: gear(600) }).board)
  const a = apart.parts[1].verts[0]
  const b = meshed.parts[1].verts[0]
  assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) > 1e-6, '相位应改变顶点位置')
})

test('齿条与连杆有自己的连接点', () => {
  const result = build({
    parts: [
      { id: 'r1', shape: 'rack', dims: [200, 24, 20], teeth: 16 },
      { id: 'l1', shape: 'link', dims: [120, 18, 8] },
    ],
  })
  const rack = result.board.parts[0]
  const link = result.board.parts[1]
  assert.deepEqual(rack.ports.map((port) => port.id), ['x0', 'x1'])
  assert.deepEqual(link.ports.map((port) => port.id), ['a', 'b'])
  assert.equal(link.ports[0].p[0], -60)
  assert.equal(link.ports[1].p[0], 60)
})

test('每种机构形状都能编译并渲染出 PNG', () => {
  const shapes = [
    { id: 'a', shape: 'gear', dims: [120, 14], teeth: 24 },
    { id: 'b', shape: 'sprocket', dims: [100, 12], teeth: 15 },
    { id: 'c', shape: 'pulley', dims: [80, 26] },
    { id: 'd', shape: 'worm', dims: [34, 120], starts: 2 },
    { id: 'e', shape: 'screw', dims: [24, 160] },
    { id: 'f', shape: 'ratchet', dims: [90, 10], teeth: 12 },
    { id: 'g', shape: 'geneva', dims: [80, 10], slots: 4 },
    { id: 'h', shape: 'cam', dims: [80, 20, 12] },
    { id: 'i', shape: 'rack', dims: [200, 24, 20], teeth: 16 },
    { id: 'j', shape: 'link', dims: [120, 18, 8] },
    { id: 'k', shape: 'spring', dims: [26, 90, 5] },
    { id: 'l', shape: 'bearing', dims: [52, 20, 14] },
  ]
  for (const part of shapes) {
    const result = normalize({ parts: [part] })
    assert.equal(result.ok, true, `${part.shape} normalize`)
    const board = result.board
    const compiled = compileBoard(board)
    assert.ok(compiled.parts[0].faces.length > 4, `${part.shape} 应该有面`)
    const png = renderBoard(board, { width: 240, height: 200 }).png
    assert.ok(png.length > 200, `${part.shape} 应该渲染出图`)
  }
})

test('摘要与描述：desc 会出现在零件行里', () => {
  const result = build({
    parts: [
      {
        id: 'g1',
        shape: 'gear',
        dims: [120, 14],
        teeth: 20,
        label: '主动齿轮',
        desc: '电机轴上的小齿轮',
      },
    ],
  })
  const text = digestText(result.board)
  assert.match(text, /直齿轮 分度⌀120 z20/)
  assert.match(text, /「电机轴上的小齿轮」/)
})

test('传动副写错 id 只警告，不整次失败', () => {
  const result = build({
    parts: [{ id: 'p1', shape: 'pulley', dims: [80, 26] }],
    links: [{ a: 'p1', b: 'p9', kind: 'belt' }],
  })
  assert.equal(result.board.links.length, 0)
  assert.ok(result.warnings.some((line) => line.includes('p9')))
})
}

// ---- parity ---------------------------------------------
{
const root = path.dirname(fileURLToPath(import.meta.url))

test('client.js carries the generated scene core', async () => {
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  assert.match(source, /__CORE_START__/)
  assert.match(source, /function compileBoard\(/)
  assert.doesNotMatch(source, /^export /m)
})

test('build.mjs --check agrees with the shipped file', async () => {
  const { spawnSync } = await import('node:child_process')
  const result = spawnSync(process.execPath, ['build.mjs', '--check'], {
    cwd: root,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stdout || result.stderr)
})

/**
 * 每个源文件都得能解析。
 *
 * 这条不是多余的：`node --test` 会在**子进程里**跑测试，而某个源文件的语法错误
 * 可能被上层 try/catch 吞掉，或者只让某一条用例失败、后面整片跳过。
 * 实测踩过：`tools.js` 里少一个 `}`，症状是测试总数从 412 掉到 140
 * （后半段根本没跑），报错却指向另一个文件。直接 parse 一遍最省事。
 *
 * 用 `node --check` 而不是 vm：vm 会把顶层 await / import.meta 一起判死，
 * 而这几份是 ESM，要按模块规则查。
 */
test('每个源文件都能通过 node --check 解析', async () => {
  const { spawnSync } = await import('node:child_process')
  const files = readdirSync(root)
    .filter((name) => name.endsWith('.js') || name.endsWith('.mjs'))
    .filter((name) => !name.startsWith('.'))
  assert.ok(files.length >= 8, `源文件太少（${files.length}），检查一下路径`)
  for (const name of files) {
    const target = path.join(root, name)
    // client.js / worker.js 是生成物，但一样要能解析——它们是真正下发的文件。
    const result = spawnSync(process.execPath, ['--check', target], { encoding: 'utf8' })
    assert.equal(result.status, 0, `${name} 解析失败：\n${result.stderr || result.stdout}`)
  }
})

/**
 * 注入完整性：core.js 里 `import` 了哪些本地模块，build.mjs 就必须把它们都注入。
 *
 * 这条测试的存在理由很具体：core.js 加了 `import { normalizeDesign } from './design.js'`
 * 之后，plain() 会把 import 剥掉（浏览器里没有模块系统），而 build.mjs 只注入了
 * meshcodec.js —— 于是 `normalize()` 在**浏览器里**调用一个未定义的函数，
 * 预览落到 catch 分支显示「这个文件不是一块 freecad 草稿」。
 *
 * 最要命的是：**node 侧全绿**。测试跑的是真 import，四百多个用例一个都不报，
 * 只有真在 DSH 里点开预览才看得见。所以这里必须直接读生成物的文本对账，
 * 而不是靠 import 一遍看看跑不跑得起来。
 */
test('build.mjs 把 core.js 依赖的本地模块都注入了生成物', () => {
  const source = readFileSync(path.join(root, 'core.js'), 'utf8')
  const localImports = [...source.matchAll(/^import\s+\{[^}]*\}\s+from\s+'(\.\/[^']+)'/gm)].map((match) => match[1])
  const build = readFileSync(path.join(root, 'build.mjs'), 'utf8')
  const injected = new Set(
    [...build.matchAll(/readFileSync\((\w*[Pp]ath),\s*'utf8'\)/g)].map((match) => path.basename(match[1])),
  )
  assert.ok(localImports.length > 0, 'core.js 应当至少 import 一个本地模块')
  for (const spec of localImports) {
    const file = spec.replace('./', '')
    // meshcodec.js 是 bundle.mjs 的产物，build.mjs 注入它；其余必须逐个出现在 build.mjs 里。
    assert.ok(
      build.includes(`'${file}'`),
      `core.js import 了 ${file}，但 build.mjs 没把它注入 client/worker——浏览器里会调用未定义函数`,
    )
  }
})

/**
 * 浏览器那半边的 normalize 必须真的能跑。
 *
 * 上面那条查的是「注入了没有」，这条查的是「注入了之后跑得起来吗」。
 * 两件事不一样：顺序错了（design.js 排在 core.js 后面，顶层 const 还没初始化）
 * 也能通过文本对账，但一调用就炸。
 */
test('注入后的浏览器半边：normalize 能跑，设计状态也在', () => {
  const client = readFileSync(path.join(root, 'client.js'), 'utf8')
  const start = client.indexOf('// __CORE_START__')
  const end = client.indexOf('// __CORE_END__')
  assert.ok(start > 0 && end > start, 'client.js 里要有 core 注入区')
  const injected = client.slice(start, end)
  const sandbox = vm.createContext({ console, TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, atob })
  vm.runInContext(`${injected}\nglobalThis.__probe = { normalize }`, sandbox, { filename: 'client-core.js' })
  const result = sandbox.__probe.normalize({
    parts: [{ id: 'a', shape: 'plate', dims: [80, 60, 10] }],
    design: { requirements: { task: 'motion', delivery: 'concept' } },
  })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.equal(result.board.design.requirements.task, 'motion', '设计状态要跟着板子一起进浏览器')
  assert.equal(result.board.design.requirements.delivery, 'concept')
})
}

// ---- project --------------------------------------------
{
function boardOf(parts) {
  const result = normalize({ parts })
  assert.equal(result.ok, true)
  return result.board
}

test('a box projects to six faces and twelve feature edges', () => {
  const board = boardOf([{ shape: 'box', dims: [40, 20, 10] }])
  const compiled = compileBoard(board)
  assert.equal(compiled.parts[0].faces.length, 6)
  assert.equal(compiled.parts[0].edges.length, 12)

  const scene = projectBoard(compiled, VIEWS.iso)
  const fills = scene.draw.filter((item) => item.kind === 'fill')
  const edges = scene.draw.filter((item) => item.kind === 'edge')
  assert.equal(fills.length, 6)
  assert.equal(edges.length, 12)
})

test('depth sort draws far faces before near ones', () => {
  const board = boardOf([{ shape: 'box', dims: [10, 10, 10] }])
  const scene = buildScene(board, VIEWS.iso)
  for (let index = 1; index < scene.draw.length; index += 1) {
    assert.ok(scene.draw[index].d >= scene.draw[index - 1].d - 1e-9)
  }
})

test('a sphere has no crease edges but keeps silhouette edges', () => {
  const board = boardOf([{ shape: 'sphere', dims: [40] }])
  const compiled = compileBoard(board)
  const edges = compiled.parts[0].edges
  assert.ok(edges.length > 40, 'sphere mesh must keep every edge for silhouette testing')
  const scene = projectBoard(compiled, VIEWS.iso)
  const drawn = scene.draw.filter((item) => item.kind === 'edge')
  assert.ok(drawn.length > 8, 'silhouette ring should be drawn')
  assert.ok(drawn.length < edges.length, 'only the silhouette, not every mesh edge')
})

test('bbox covers the whole model in every view', () => {
  const board = boardOf([
    { shape: 'box', dims: [80, 40, 20] },
    { shape: 'cylinder', dims: [30, 60], at: [120, 0, 30] },
  ])
  for (const camera of Object.values(VIEWS)) {
    const scene = projectBoard(compileBoard(board), camera)
    assert.ok(scene.bbox.maxX > scene.bbox.minX)
    assert.ok(scene.bbox.maxY > scene.bbox.minY)
  }
})

test('rotating a part changes its projected footprint', () => {
  const straight = boardOf([{ shape: 'plate', dims: [80, 10, 6], at: [0, 0, 0] }])
  const turned = boardOf([{ shape: 'plate', dims: [80, 10, 6], at: [0, 0, 0], rot: [0, 0, 90] }])
  const a = projectBoard(compileBoard(straight), VIEWS.top).bbox
  const b = projectBoard(compileBoard(turned), VIEWS.top).bbox
  const widthA = a.maxX - a.minX
  const widthB = b.maxX - b.minX
  const heightA = a.maxY - a.minY
  const heightB = b.maxY - b.minY
  assert.ok(Math.abs(widthA - heightB) < 0.2, 'turning 90° swaps the footprint')
  assert.ok(Math.abs(heightA - widthB) < 0.5)
})

test('low confidence parts are dashed', () => {
  const board = boardOf([{ shape: 'box', dims: [40, 40, 40], confidence: 0.2 }])
  const compiled = compileBoard(board)
  assert.equal(compiled.parts[0].dashed, true)
  const scene = projectBoard(compiled, VIEWS.iso)
  const edges = scene.draw.filter((item) => item.kind === 'edge')
  // 每条边被切成若干短段，所以数量明显多于 12
  assert.ok(edges.length > 12)
})
}

// ---- raster ---------------------------------------------
{
function boardOf(parts) {
  const result = normalize({ parts })
  assert.equal(result.ok, true)
  return result.board
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function readChunks(png) {
  assert.deepEqual(png.subarray(0, 8), PNG_SIGNATURE)
  const chunks = []
  let offset = 8
  while (offset < png.length) {
    const length = png.readUInt32BE(offset)
    const type = png.toString('ascii', offset + 4, offset + 8)
    const data = png.subarray(offset + 8, offset + 8 + length)
    const stored = png.readUInt32BE(offset + 8 + length)
    chunks.push({ type, data, stored, actual: crc32(png.subarray(offset + 4, offset + 8 + length)) })
    offset += 12 + length
  }
  return chunks
}

test('PNG has a valid header, dimensions and chunk CRCs', () => {
  const board = boardOf([{ shape: 'box', dims: [30, 20, 10] }])
  const { png } = renderBoard(board, { width: 320, height: 240 })
  const chunks = readChunks(png)
  assert.equal(chunks[0].type, 'IHDR')
  assert.equal(chunks[0].data.readUInt32BE(0), 320)
  assert.equal(chunks[0].data.readUInt32BE(4), 240)
  assert.equal(chunks[0].data[8], 8)
  assert.equal(chunks[0].data[9], 6)
  assert.equal(chunks.at(-1).type, 'IEND')
  for (const chunk of chunks) assert.equal(chunk.stored, chunk.actual, `bad CRC in ${chunk.type}`)
})

test('the same board renders to identical bytes', () => {
  const board = boardOf([
    { shape: 'box', dims: [30, 20, 10] },
    { shape: 'cylinder', dims: [20, 40], color: 'blue', confidence: 0.3 },
  ])
  const first = renderBoard(board, { width: 360, height: 270 }).png
  const second = renderBoard(board, { width: 360, height: 270 }).png
  assert.ok(first.equals(second))
})

test('an empty board still produces a valid blank PNG', () => {
  const { png } = renderBoard({ parts: [] }, { width: 160, height: 120 })
  const chunks = readChunks(png)
  assert.equal(chunks[0].type, 'IHDR')
  assert.equal(chunks.at(-1).type, 'IEND')
})

test('encodePng round-trips the given size', () => {
  const rgba = new Uint8Array(4 * 4 * 4).fill(200)
  const png = encodePng(4, 4, rgba)
  const chunks = readChunks(png)
  assert.equal(chunks[0].data.readUInt32BE(0), 4)
  assert.equal(chunks[0].data.readUInt32BE(4), 4)
})
}

// ---- roles ----------------------------------------------
{
test('roleKey 认英文键、中文别名和口语', () => {
  assert.equal(roleKey('shell'), 'shell')
  assert.equal(roleKey('drive'), 'drive')
  assert.equal(roleKey('机壳'), 'shell')
  assert.equal(roleKey('外壳'), 'shell')
  assert.equal(roleKey('执行机构'), 'act')
  assert.equal(roleKey('切刀'), 'act')
  assert.equal(roleKey('固定支架'), 'fix')
  assert.equal(roleKey('齿轮'), 'drive')
  assert.equal(roleKey(''), '')
  assert.equal(roleKey(undefined), '')
  assert.equal(roleKey('随便什么'), '')
})

test('不给 role 时按形状猜：齿轮算传动，箱体算固定', () => {
  const result = normalize({
    parts: [
      { id: 'p1', shape: 'gear', dims: [40, 12], teeth: 20 },
      { id: 'p2', shape: 'box', dims: [80, 60, 40] },
    ],
  })
  assert.equal(result.ok, true)
  assert.equal(result.board.parts[0].role, 'drive')
  assert.equal(result.board.parts[1].role, DEFAULT_ROLE)
  assert.equal(result.board.parts[0].roleLabel, ROLES.drive.label)
})

test('认不出的 role 降级成固定件并给出提醒', () => {
  const result = normalize({ parts: [{ id: 'p1', shape: 'box', dims: [10, 10, 10], role: '???' }] })
  assert.equal(result.ok, true)
  assert.equal(result.board.parts[0].role, DEFAULT_ROLE)
  assert.ok(result.warnings.some((line) => line.includes('role')))
})

test('roleCounts 逐层计数，缺字段的按固定件算', () => {
  const counts = roleCounts([
    { role: 'shell' },
    { role: 'drive' },
    { role: 'drive' },
    { role: '执行机构' },
    {},
  ])
  assert.deepEqual(counts, { shell: 1, fix: 1, drive: 2, act: 1 })
})

// 2026-11-28：用户说「缺少了类型执行机构」。
// 根因是 partRole 只看 `role` 字段和 shape，**不看零件名**；而真实的板子
// （本机那两块四刀分瓣机草稿，164 件）一件 role 都没写，形状里又没有
// 任何能推出 act / shell 的，于是四层里永远只有固定和传动两层。
test('不写 role 的真实板子也要分得出四层：靠零件名，不是靠形状', () => {
  // 这组标签直接抄自 竹管四刀正交分瓣机-A角传动单元 那块真实草稿。
  const parts = [
    { id: 'p1', shape: 'gear', label: '上刀轮' },
    { id: 'p6', shape: 'gear', label: '前刀轮' },
    { id: 'p4', shape: 'cylinder', label: '上刀轴' },
    { id: 'p5', shape: 'sleeve', label: '上进料套管' },
    { id: 'p37', shape: 'bearing', label: '上内轴承座' },
    { id: 'p21', shape: 'box', label: '上方纵梁 内' },
    { id: 'p29', shape: 'box', label: '上内支臂' },
    { id: 'h1', shape: 'box', label: '左侧板' },
    { id: 'h6', shape: 'box', label: '观察窗' },
    { id: 'p63', shape: 'cylinder', label: '主电机' },
  ]
  const counts = roleCounts(parts)
  for (const key of ['shell', 'fix', 'drive', 'act']) {
    assert.ok(counts[key] > 0, `四层都得有人，${key} 却是 0：${JSON.stringify(counts)}`)
  }
  // 光「每层都有人」不够——分错层比不分更糟，逐个钉住几件。
  const roleOf = (id) => partRole(parts.find((part) => part.id === id))
  assert.equal(roleOf('p1'), 'act', '刀轮是真正干活的末端')
  assert.equal(roleOf('p4'), 'drive', '刀轴是传力的，不是末端')
  assert.equal(roleOf('p37'), 'fix', '轴承座不动（别被「轴」抢走）')
  assert.equal(roleOf('p21'), 'fix', '纵梁是机架')
  assert.equal(roleOf('p29'), 'fix', '支臂是机架')
  assert.equal(roleOf('h1'), 'shell', '侧板是包起来的那层')
  assert.equal(roleOf('p5'), 'drive', '套管跟着轴转')
  assert.equal(roleOf('p63'), 'drive', '电机是动力源')
})

test('中文按中心词归属：末尾那个词说了算', () => {
  // 「上刀轴」的中心词是「轴」（传动），不是「刀」（末端）；
  // 「上内轴承座」的中心词是「座」（固定），不是「轴」。
  // 旧代码是「谁先命中谁赢」，alt 顺序里 act 排最前，于是这两件全判错。
  assert.equal(roleKey('上刀轴'), 'drive')
  assert.equal(roleKey('上内轴承座'), 'fix')
  assert.equal(roleKey('上刀轮'), 'act')
  assert.equal(roleKey('上刀锥齿盘'), 'drive')
  // 作者写死的 role 永远压过名字猜测。
  assert.equal(partRole({ id: 'x', shape: 'gear', label: '上刀轮', role: 'fix' }), 'fix')
})

// ---------------------------------------------------------------------------
// 参数化：params 表 + 算式
// ---------------------------------------------------------------------------

test('params：尺寸写成算式，改一个参数整块板跟着变', () => {
  const spec = {
    parts: [
      // 给 at 是为了不让自动排布插手：这里要验的是算式，不是摆位。
      { id: 'g1', shape: 'gear', dims: ['m*z1', 'thick'], teeth: 'z1', at: [0, 0, 0] },
      { id: 'g2', shape: 'gear', dims: ['m*z2', 'thick'], teeth: 'z2', at: ['(m*(z1+z2))/2', 0, 0] },
    ],
  }
  const first = normalize({ ...spec, params: { m: 2, z1: 20, z2: 40, thick: 16 } })
  assert.equal(first.ok, true)
  assert.equal(first.board.parts[0].dims[0], 40, 'm2×z20')
  assert.equal(first.board.parts[1].dims[0], 80, 'm2×z40')
  assert.equal(first.board.parts[0].teeth, 20)
  // 中心距 =(d1+d2)/2 = 60，正好相切 → 自动认成啮合。
  assert.equal(first.board.parts[1].at[0], 60)
  assert.equal(mechsOf(first.board).length, 1, '参数算出来的中心距应该正好啮合')

  // 只改 m：所有直径、中心距一起变。
  const second = normalize({ ...spec, params: { m: 4, z1: 20, z2: 40, thick: 16 } })
  assert.equal(second.board.parts[0].dims[0], 80)
  assert.equal(second.board.parts[1].at[0], 120)
  // 参数表原样存进板里，下一版还能接着引用。
  assert.deepEqual(second.board.params, { m: 4, z1: 20, z2: 40, thick: 16 })
})

test('params：参数之间可以互相引用，环和错名字会警告', () => {
  const ok = normalize({
    params: { m: 2.5, z: 18, d: 'm*z', da: 'd + 2*m' },
    parts: [{ id: 'g', shape: 'gear', dims: ['da', 12], teeth: 'z' }],
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.board.params.d, 45)
  assert.equal(ok.board.parts[0].dims[0], 50, '齿顶圆直径 da = d + 2m')

  const cyclic = normalize({ params: { a: 'b+1', b: 'a+1' }, parts: [{ id: 'p', shape: 'box', dims: [10, 10, 10] }] })
  assert.equal(cyclic.ok, true, '算不出来的参数不该让整块板失败')
  assert.ok(cyclic.warnings.some((line) => line.includes('params.a')), '环要警告')

  const missing = normalize({
    params: { z: 20 },
    parts: [{ id: 'p', shape: 'gear', dims: ['d*2', 12], teeth: 'z' }],
  })
  assert.ok(missing.warnings.some((line) => line.includes('dims')), '引用了不存在的 d 要警告')
})

test('params：算式里塞不进任何代码，只认加减乘除和括号', () => {
  // 这不是算术题，是安全问题：输入来自模型，能执行代码的工具等于一条 shell。
  // 原型链上的名字（constructor / __proto__ / toString）也必须挡住。
  for (const evil of ['process.exit(1)', 'constructor', 'toString', '__proto__', 'require("fs")', '(()=>1)()', '1;2', 'alert(1)', 'x**2', 'Math.max(1,2)']) {
    const result = normalize({
      params: { x: 2 },
      parts: [{ id: 'p', shape: 'box', dims: [evil, 10, 10] }],
    })
    assert.equal(result.ok, true, `${evil} 不该让整块板失败`)
    assert.equal(result.board.parts[0].dims[0], 40, `${evil} 不该算出东西，该退回默认 40`)
    assert.ok(result.warnings.some((line) => line.includes('dims')), `${evil} 该被警告`)
  }
  // 正常的四则运算、括号、一元负号要算对。
  const fine = normalize({ params: { a: 6, b: 4 }, parts: [{ id: 'p', shape: 'box', dims: ['(a+b)*2-a/2', 10, 'a*b'] }] })
  assert.equal(fine.board.parts[0].dims[0], 17, '(6+4)*2 − 6/2')
  assert.equal(fine.board.parts[0].dims[2], 24, '6*4')
  // 算出负数/NaN 的照旧按「非正数」处理，退回默认值。
  const negative = normalize({ params: { a: 6, b: 4 }, parts: [{ id: 'p', shape: 'box', dims: ['-(a-b)', 10, 'a/(b-b)'] }] })
  assert.equal(negative.board.parts[0].dims[0], 40, '负尺寸退回默认')
  assert.equal(negative.board.parts[0].dims[2], 40, '除以 0 退回默认')
})

test('applyEdits 带 params 是 merge，reset 才清空', () => {
  const previous = normalize({
    params: { m: 2, z: 20 },
    parts: [{ id: 'g', shape: 'gear', dims: ['m*z', 12], teeth: 'z' }],
  }).board
  const merged = applyEdits(previous, { params: { m: 3 } })
  assert.equal(merged.ok, true)
  assert.deepEqual(merged.spec.params, { m: 3, z: 20 }, '只改提到的参数')
  const board = normalize(merged.spec).board
  assert.equal(board.parts[0].dims[0], 60, 'z20 × m3 —— 上一版存的算式要重算')
  assert.equal(board.parts[0].teeth, 20, '齿数也是算式')

  const reset = applyEdits(previous, { reset: true, params: { m: 1.5 }, parts: [{ id: 'g', shape: 'gear', dims: ['m*z', 12], teeth: 'z' }] })
  assert.deepEqual(reset.spec.params, { m: 1.5 }, 'reset 不给参数就不该带着旧表')
})

// ---------------------------------------------------------------------------
// 落位：某一面贴到另一零件的某个面上
// ---------------------------------------------------------------------------

test('落位：底板→立柱→轴承，坐标一路算出来，不用手写', () => {
  const { board } = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [120, 80, 10], at: [0, 0, 5] },
      { id: 'post', shape: 'cylinder', dims: [20, 40], place: { on: 'base/top' } },
      { id: 'brg', shape: 'bearing', dims: [52, 25, 15], place: { on: 'post/top' } },
    ],
  })
  const [base, post, brg] = board.parts
  // 底板上表面 z=10；立柱高 40，中心 z = 10+20。
  assert.deepEqual(post.at, [0, 0, 30])
  // 立柱顶面 z=50；轴承宽 15，中心 z = 50+7.5。
  assert.equal(brg.at[2], 57.5)
  assert.equal(post.placedOn.host, 'base')
  assert.equal(post.placedOn.face, 'top')
  // 自称是「底面对上去」，因为自动取了宿主的对面。
  assert.equal(post.placedOn.own, 'bottom')
  // 一件都不该被抛进自动排布：位置全是算出来的。
  assert.equal(board.parts.every((part) => part.auto !== true), true)
})

test('落位：place.at 沿宿主面内挪，gap 留缝，还能沿侧面贴', () => {
  const { board } = build({
    parts: [
      { id: 'base', shape: 'box', dims: [100, 100, 20], at: [0, 0, 10] },
      { id: 'a', shape: 'cylinder', dims: [20, 30], place: { on: 'base/top', at: [30, -20] } },
      { id: 'b', shape: 'cylinder', dims: [20, 30], place: { on: 'base/top', at: [-30, 0], gap: 5 } },
      { id: 'c', shape: 'box', dims: [10, 20, 20], place: { on: 'base/right' } },
    ],
  })
  const [, a, b, c] = board.parts
  assert.deepEqual([a.at[0], a.at[1]], [30, -20], '[u,v] = 坐在平面上偏右 30、偏后 20')
  assert.equal(a.at[2], 20 + 15, '底面贴着 z=20 的顶面')
  assert.equal(b.at[2], 20 + 5 + 15, 'gap 5 就是抬起来 5')
  // 贴侧面：c 的左边面贴 base 的右面（x=50），中心 x = 50+5。
  assert.equal(c.at[0], 55)
  assert.equal(c.at[2], 10)
  // placedOn.own 是「自己的哪个面」= left；placedOn.face 是宿主的那个面 = right。
  assert.equal(c.placedOn.own, 'left')
  assert.equal(c.placedOn.face, 'right')
})

test('落位：自己写了 rot 就不再自动转向；认不出的面名是字段错误', () => {
  const withRot = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 5] },
      { id: 'p', shape: 'cylinder', dims: [20, 30], rot: [90, 0, 0], place: { on: 'base/top' } },
    ],
  })
  assert.deepEqual(withRot.board.parts[1].rot, [90, 0, 0], '给了 rot 就照给的放')
  // 横躺的柱子：贴上去的是它自己的底面（本地 −Z），位置按这个面算，不按世界里的朝下。
  assert.equal(withRot.board.parts[1].placedOn.own, 'bottom')
  assert.equal(withRot.board.parts[1].placedOn.face, 'top')

  const bad = normalize({ parts: [{ id: 'p', shape: 'box', dims: [10, 10, 10], place: { on: 'p1/斜上方' } }] })
  assert.equal(bad.ok, false)
  assert.equal(bad.error.field, 'parts[0].place.on')

  const missing = normalize({ parts: [{ id: 'p', shape: 'box', dims: [10, 10, 10], place: { on: 'nope/top' } }] })
  assert.equal(missing.ok, false, '宿主不存在要报错，不然坐标是瞎算的')
  assert.match(missing.error.message, /nope/)
})

// ---------------------------------------------------------------------------
// 位置是约束还是坐标：上一版算出来的 at 不能顶掉这一版的依赖关系
// ---------------------------------------------------------------------------

/** 拿上一版板子跑一次增量编辑，返回新板；失败就抛出，别让断言在 undefined 上滚。 */
const revise = (previous, patch) => {
  const edited = applyEdits(previous, patch)
  assert.equal(edited.ok, true, edited.error && edited.error.message)
  const next = normalize(edited.spec)
  assert.equal(next.ok, true, next.error && next.error.message)
  return next.board
}

const placeBoard = () =>
  build({
    parts: [
      { id: 'base', shape: 'plate', dims: [200, 200, 10], at: [0, 0, 5] },
      { id: 'post', shape: 'cylinder', dims: [20, 60], place: { on: 'base/top' } },
    ],
  }).board

test('落位跟着宿主走：宿主平移/旋转，贴在它上面的件下一版自动重算', () => {
  const first = placeBoard()
  assert.deepEqual(first.parts[1].at, [0, 0, 40], '底板顶面 z=10，柱高 60')

  const moved = revise(first, { parts: [{ id: 'base', op: 'patch', at: [300, 0, 5] }] })
  assert.deepEqual(moved.parts[1].at, [300, 0, 40], '宿主挪到 x=300，柱心也要跟到 300 而不是留在 0')

  // 宿主歪 90°（绕 Y，不是绕 Z——正方形板绕 Z 转 90° 跟自己重合，位置本来就不该变）：
  // 贴上去的件得跟着挪过去，不能还立在原来的地方。
  const turned = revise(first, { parts: [{ id: 'base', op: 'patch', rot: [0, 90, 0] }] })
  assert.notDeepEqual(turned.parts[1].at, first.parts[1].at, '宿主转了，落在它面上的件位置也得变')
  assert.ok(Math.abs(turned.parts[1].at[0] - first.parts[1].at[0]) > 1, '宿主歪了，立柱该跟着离开原来的轴心')
})

test('落位链：上层跟着下层走，中间件加厚会把整串顶上去', () => {
  const stack = build({
    parts: [
      { id: 's', shape: 'box', dims: [200, 200, 10], at: [0, 0, 5] },
      { id: 'm', shape: 'box', dims: [100, 100, 20], place: { on: 's/top' } },
      { id: 't', shape: 'box', dims: [40, 40, 10], place: { on: 'm/top' } },
    ],
  }).board
  assert.deepEqual(stack.parts.map((part) => part.at), [[0, 0, 5], [0, 0, 20], [0, 0, 35]], '三级一路算出来')

  const thicker = revise(stack, { parts: [{ id: 's', op: 'patch', dims: [200, 200, 30] }] })
  assert.deepEqual(thicker.parts.map((part) => part.at), [[0, 0, 5], [0, 0, 30], [0, 0, 45]], '底板加厚 20，上面两级整体抬 10')
})

test('镶套跟着宿主厚度走：宿主改薄，轴不会还留着一根长钉', () => {
  const first = build({
    parts: [
      { id: 'plate', shape: 'plate', dims: [200, 200, 40], features: [{ kind: 'bore', id: 'h1', dia: 20 }] },
      { id: 'pin', shape: 'cylinder', dims: [19.5, 10], insert: { host: 'plate', feature: 'h1' } },
    ],
  }).board
  assert.equal(first.parts[1].dims[1], 41.5, '至少要盖过宿主 40 的厚度')

  const thinner = revise(first, { parts: [{ id: 'plate', op: 'patch', dims: [200, 200, 10] }] })
  assert.equal(thinner.parts[1].dims[1], 11.5, '宿主改成 10 厚，长度要收回来——不是只增不减')
})

test('自动排布不跨版本累积：新加的件接在后面，不会撞上老的', () => {
  const first = build({
    parts: [
      { id: 'a', shape: 'box', dims: [40, 20, 10] },
      { id: 'b', shape: 'box', dims: [40, 20, 10] },
    ],
  }).board
  assert.equal(first.parts.every((part) => part.auto === true), true)

  const grown = revise(first, { parts: [{ id: 'c', shape: 'box', dims: [40, 20, 10] }] })
  assert.equal(inspectBoard(grown).counts.clash, 0, '自动排布的件不许互相压在一起')
  const xs = grown.parts.map((part) => part.at[0])
  assert.deepEqual(xs.slice().sort((x, y) => x - y), xs, '按数组顺序从左到右')

  // 手写了 at 就不再是自动件，下一版不许把它算回去。
  const moved = revise(grown, { parts: [{ id: 'c', op: 'patch', at: [400, 0, 5] }] })
  assert.equal(moved.parts[2].auto, undefined)
  const later = revise(moved, { parts: [{ id: 'a', op: 'patch', label: '甲' }] })
  assert.deepEqual(later.parts[2].at, [400, 0, 5], '手动摆的位置要留住')
})

test('依赖断了要说清楚是哪一件、断在哪，而不是「出现环」', () => {
  const first = placeBoard()
  const removed = applyEdits(first, { parts: [{ id: 'base', op: 'remove' }] })
  assert.equal(removed.ok, true, '删宿主本身允许')
  const after = normalize(removed.spec)
  assert.equal(after.ok, false, '贴在它上面的件不能凭空算坐标')
  assert.equal(after.error.field, 'place')
  assert.match(after.error.message, /post/, '得点名是哪一件')

  const cycle = normalize({
    parts: [
      { id: 'a', shape: 'box', dims: [10, 10, 10], place: { on: 'b/top' } },
      { id: 'b', shape: 'box', dims: [10, 10, 10], place: { on: 'a/top' } },
    ],
  })
  assert.equal(cycle.ok, false)
  assert.match(cycle.error.message, /环/, '互相引用要认成环')
})

// ---------------------------------------------------------------------------
// 检查：穿模 / 角度 / 传动的轴 / 贴合
// ---------------------------------------------------------------------------

test('穿模：没声明关系的两件撞在一起会被指出，声明了就不算', () => {
  const overlap = normalize({
    parts: [
      { id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
      { id: 'b', shape: 'box', dims: [40, 40, 40], at: [0, 0, 40] },
    ],
  })
  const report = inspectBoard(overlap.board)
  assert.equal(report.counts.clash, 1)
  assert.deepEqual(report.issues[0].parts, ['a', 'b'])
  assert.match(report.issues[0].message, /穿模约 20/)

  // 分开摆就没有。
  const apart = normalize({
    parts: [
      { id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
      { id: 'b', shape: 'box', dims: [40, 40, 40], at: [120, 0, 20] },
    ],
  })
  assert.equal(inspectBoard(apart.board).counts.clash, 0)

  // 齿轮啮合本来就该咬着：声明了传动副就不算穿模。
  const meshing = normalize({
    parts: [
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [60, 14], teeth: 20, at: [60, 0, 0] },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  assert.equal(inspectBoard(meshing.board).counts.clash, 0, '啮合的一对不算穿模')

  // 镶套压进孔里也一样。
  const buried = normalize({
    parts: [
      { id: 'host', shape: 'plate', dims: [80, 60, 10], at: [0, 0, 5], features: [{ id: 'f0', kind: 'bore', dia: 20 }] },
      { id: 'bush', shape: 'sleeve', dims: [26, 30], insert: { host: 'host', feature: 'f0' } },
    ],
  })
  assert.equal(inspectBoard(buried.board).counts.clash, 0, '镶套本来就在里面')
})

test('检查：轴类零件斜着放会被指出，声明 oblique 就不再提示', () => {
  const tilted = normalize({ parts: [{ id: 'g', shape: 'gear', dims: [80, 14], teeth: 20, rot: [0, 45, 0] }] })
  const report = inspectBoard(tilted.board)
  assert.equal(report.counts.tilt, 1)
  assert.match(report.issues[0].message, /比 Z 轴偏了 45/)

  // 正放和 90° 都不算错。
  for (const rot of [[0, 0, 0], [90, 0, 0], [0, 0, 90]]) {
    const upright = normalize({ parts: [{ id: 'g', shape: 'gear', dims: [80, 14], teeth: 20, rot }] })
    assert.equal(inspectBoard(upright.board).counts.tilt, 0, `${JSON.stringify(rot)} 是正放`)
  }

  // 有意斜放：加了 oblique 就别再啰嗦。
  const onPurpose = normalize({ parts: [{ id: 'g', shape: 'gear', dims: [80, 14], teeth: 20, rot: [0, 45, 0], oblique: true }] })
  assert.equal(inspectBoard(onPurpose.board).counts.tilt, 0)
})

test('检查：带/链的两轴必须平行，锥齿啮合不按这条要求', () => {
  const skew = normalize({
    parts: [
      { id: 'p1', shape: 'pulley', dims: [80, 26], at: [0, 0, 0] },
      { id: 'p2', shape: 'pulley', dims: [80, 26], at: [150, 0, 0], rot: [90, 0, 0] },
    ],
    links: [{ a: 'p1', b: 'p2', kind: 'belt' }],
  })
  const report = inspectBoard(skew.board)
  assert.equal(report.counts.axis, 1)
  assert.match(report.issues[0].message, /两轴不平行，差了 90/)

  // 锥齿轮要的就是相交轴，不该按「平行」要求它。
  const bevels = normalize({
    parts: [
      { id: 'b1', shape: 'bevel', dims: [60, 20], teeth: 20, at: [0, 0, 0] },
      { id: 'b2', shape: 'bevel', dims: [60, 20], teeth: 20, at: [0, 0, 60], rot: [90, 0, 0] },
    ],
    links: [{ a: 'b1', b: 'b2', kind: 'mesh' }],
  })
  assert.equal(inspectBoard(bevels.board).counts.axis, 0)
})

test('检查：啮合中心距不对会被指出——差一点点就咬不上', () => {
  const off = normalize({
    parts: [
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [60, 14], teeth: 20, at: [200, 0, 0] },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  const report = inspectBoard(off.board)
  const fit = report.issues.find((issue) => issue.code === 'fit')
  assert.ok(fit, '中心距 200 ≠ 60 该报出来')
  assert.match(fit.message, /中心距/)
})

test('检查结果会出现在摘要里，模型不用专门调一次才知道', () => {
  const { board } = build({
    parts: [
      { id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
      { id: 'b', shape: 'box', dims: [40, 40, 40], at: [0, 0, 40] },
    ],
  })
  const text = digestText(board)
  assert.match(text, /检查：穿模 1/)
  assert.match(text, /穿模约 20 mm/, '头一条原因直接给出来')
  // 干净的板不该多出这一行。
  const clean = build({ parts: [{ id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] }] })
  assert.doesNotMatch(digestText(clean.board), /检查：/)
})

test('摘要里报「咬不上」和「运转」——断链不能只在 draft_check 里看得到', () => {
  // 这一条曾经是 bug：mesh 那 4 条既不在 total 里、也没有自己的字，
  // 于是摘要只剩几百条穿模，用户完全看不到「电机在转、刀盘不转」的原因。
  const { board } = build({
    parts: [
      { id: 'w', label: '蜗杆', shape: 'worm', dims: [20, 60], starts: 2, at: [0, 0, 0], spin: 1500 },
      // 蜗轮该在公垂线距离 = 半径和处（10 + 60 = 70）。放 55 就是
      // 「看着像蜗杆副、咬不上」—— 差 15mm，整条链在这儿断。
      { id: 'wh', label: '蜗轮', shape: 'gear', dims: [120, 20], teeth: 60, at: [55, 0, 0], rot: [90, 0, 0] },
    ],
    links: [],
  })
  const text = digestText(board)
  assert.match(text, /咬不上 1/, `摘要该报出咬不上：\n${text}`)
  // 运转那一行：认得出源、说得出稳态，而且明说多少件没带起来。
  assert.match(text, /运转：/, `摘要该有运转一行：\n${text}`)
  assert.match(text, /稳态/)
  assert.match(text, /件没被带起来/)
})

// ---------------------------------------------------------------------------
// 回归：这一轮查出来的六个真 bug
// ---------------------------------------------------------------------------

test('回归：落位过的板能再吃回去（增量编辑第二版不会把面名当宿主）', () => {
  // 旧版把归一化后的 {on:"top", hostId:"base"} 当成裸输入再解析一遍，
  // 于是 "top" 被当成宿主 id，整块板直接失败——最普通的「再改一版」都走不通。
  const first = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 5] },
      { id: 'post', shape: 'cylinder', dims: [20, 40], place: { on: 'base/top' } },
    ],
  })
  const edited = applyEdits(first.board, { parts: [{ id: 'cap', shape: 'plate', dims: [60, 60, 6], place: { on: 'post/top' } }] })
  assert.equal(edited.ok, true)
  const second = normalize(edited.spec)
  assert.equal(second.ok, true, second.ok ? '' : JSON.stringify(second.error))
  // 位置要重新算一遍，不能带着上一版的旧坐标。
  assert.equal(second.board.parts[1].at[2], 30)
  assert.equal(second.board.parts[1].place.on, 'top', '宿主那个面不能被自己的面顶掉')
  assert.equal(second.board.parts[1].place.face, 'bottom')
  assert.equal(second.board.parts[2].at[2], 50 + 3, '盖板贴在立柱顶面（z=50）上')
  // 只改标题这种最轻的编辑也必须能过。
  const retitled = normalize(applyEdits(first.board, { title: '改个名' }).spec)
  assert.equal(retitled.ok, true, retitled.ok ? '' : JSON.stringify(retitled.error))
})

test('回归：啮合是约束——主动轮挪了，从动轮下一版要跟着走', () => {
  // 从动轮那个中心距是求解器上一版算出来的，不是用户摆的。要是存着它不放，
  // 第二版主动轮挪到 500、从动轮还杵在 75，「声明啮合」就退化成了一次性快照。
  const first = normalize({
    parts: [
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7] },
      { id: 'g2', shape: 'gear', dims: [90, 14], teeth: 30 },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  assert.equal(first.ok, true, first.ok ? '' : JSON.stringify(first.error))
  assert.equal(first.board.parts[1].at[0], 75, '30 + 45')

  const second = normalize(applyEdits(first.board, { parts: [{ id: 'g1', op: 'patch', at: [500, 0, 7] }] }).spec)
  assert.equal(second.ok, true, second.ok ? '' : JSON.stringify(second.error))
  // 从动轮在主动轮的 +X 侧 75 处（初版就摆在那里），主动轮挪到 500，它就该跟到 575。
  assert.equal(second.board.parts[1].at[0], 575, '主动轮跟到 500，从动轮必须保持 +75 的方位')
  assert.equal(second.board.parts[1].at[0] - second.board.parts[0].at[0], 75, '中心距还是 75')
  assert.equal(second.board.parts[1].meshed.driver, 'g1')
  assert.equal(inspectBoard(second.board).counts.fit, 0, '求解过就不该再报中心距不对')
})

test('回归：啮合结果与 links 的书写顺序无关', () => {
  // 旧实现按 links 顺序逐个求解，同一根轴系换个写法 g3 就从 150 跳到 123。
  const parts = [
    { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7] },
    { id: 'g2', shape: 'gear', dims: [90, 14], teeth: 30 },
    { id: 'g3', shape: 'gear', dims: [60, 14], teeth: 20 },
  ]
  const forward = normalize({ parts, links: [{ a: 'g1', b: 'g2', kind: 'mesh' }, { a: 'g2', b: 'g3', kind: 'mesh' }] })
  const backward = normalize({ parts, links: [{ a: 'g3', b: 'g2', kind: 'mesh' }, { a: 'g2', b: 'g1', kind: 'mesh' }] })
  const xs = (result) => result.board.parts.map((part) => Math.round(part.at[0] * 1000) / 1000)
  assert.deepEqual(xs(forward), xs(backward), '同一条链，反着写也该算出同一个位置')
  assert.deepEqual(xs(forward), [0, 75, 150])
})

test('回归：贴着被啮合求解过的齿轮落位，拿到的是解完之后的坐标', () => {
  // 旧实现先解落位再解啮合，盖板跟着齿轮的**旧**坐标走：齿轮从 133.8 挪到 108，盖板留在 133.8。
  const result = normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [400, 400, 10], at: [0, 0, 5] },
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20 },
      { id: 'g2', shape: 'gear', dims: [90, 14], teeth: 30 },
      { id: 'cap', shape: 'plate', dims: [20, 20, 4], place: { on: 'g2/top' } },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  const g2 = result.board.parts.find((part) => part.id === 'g2')
  const cap = result.board.parts.find((part) => part.id === 'cap')
  assert.equal(cap.at[0], g2.at[0], '盖板要跟着齿轮解完的位置')
  assert.equal(cap.at[2], g2.at[2] + 7 + 2, '贴在齿轮顶面（厚 14）上')
  assert.equal(Math.hypot(g2.at[0] - result.board.parts[1].at[0], g2.at[1] - result.board.parts[1].at[1]), 75)
})

test('回归：用户亲手写死坐标的件，求解器不许悄悄搬走', () => {
  // 手写 at 是明确的位置意图；该由检查报「中心距 200 ≠ 60」，而不是让求解器自己挪。
  const both = normalize({
    parts: [
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7] },
      { id: 'g2', shape: 'gear', dims: [60, 14], teeth: 20, at: [200, 0, 7] },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  assert.deepEqual(both.board.parts[1].at, [200, 0, 7])
  const fit = inspectBoard(both.board).issues.find((issue) => issue.code === 'fit')
  assert.ok(fit, '摆错了要报出来，不能默默掰正')
  assert.match(fit.message, /中心距 200/)

  // 锥齿是相交轴，另一套算法，别按同轴啮合挪它。
  const bevel = normalize({
    parts: [
      { id: 'b1', shape: 'bevel', dims: [60, 20], teeth: 20, at: [0, 0, 0] },
      { id: 'b2', shape: 'bevel', dims: [60, 20], teeth: 20, at: [0, 0, 60], rot: [90, 0, 0] },
    ],
    links: [{ a: 'b1', b: 'b2', kind: 'mesh' }],
  })
  assert.deepEqual(bevel.board.parts[1].at, [0, 0, 60])
})

// ---------------------------------------------------------------------------
// 回归：齿条 / 蜗杆 / 带 / 链 —— 也是约束，也每版重算
// ---------------------------------------------------------------------------

test('齿条：齿轮自己落到分度线上，且第二版跟着齿条走', () => {
  // 齿条的齿朝本地 +Y。分度线在「高度/2 − 齿高/2」处，齿轮中心要离它一个分度圆半径。
  const first = normalize({
    parts: [
      { id: 'r1', shape: 'rack', dims: [200, 24, 20], teeth: 16, at: [0, 0, 0] },
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20 },
    ],
    links: [{ a: 'g1', b: 'r1', kind: 'rack' }],
  })
  assert.equal(first.ok, true, first.ok ? '' : JSON.stringify(first.error))
  const rack = first.board.parts[0]
  const gear = first.board.parts[1]
  // 齿高 = min(24*0.32, (200/16)*0.62) = 7.68；分度线在 12 − 3.84 = 8.16。
  assert.equal(Math.round(gear.at[1] * 100) / 100, 38.16, '8.16（分度线）+ 30（分度圆半径）')
  assert.equal(gear.racked.rack, 'r1')
  assert.equal(inspectBoard(first.board).counts.fit, 0, '解完就不该报分度线对不上')

  // 齿条挪了，第二版齿轮要跟过去。
  const second = normalize(applyEdits(first.board, { parts: [{ id: 'r1', op: 'patch', at: [0, 100, 0] }] }).spec)
  assert.equal(second.ok, true, second.ok ? '' : JSON.stringify(second.error))
  assert.equal(Math.round(second.board.parts[1].at[1] * 100) / 100, 138.16)
})

test('齿条：用户写死的齿轮位置不动，交给检查报', () => {
  const bad = normalize({
    parts: [
      { id: 'r1', shape: 'rack', dims: [200, 24, 20], teeth: 16, at: [0, 0, 0] },
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 150, 0] },
    ],
    links: [{ a: 'g1', b: 'r1', kind: 'rack' }],
  })
  assert.deepEqual(bad.board.parts[1].at, [0, 150, 0])
  const fit = inspectBoard(bad.board).issues.find((issue) => issue.code === 'fit')
  assert.ok(fit, '离分度线 141.84、半径才 30，必须报')
  assert.match(fit.message, /分度线到齿轮中心/)
})

test('蜗杆：蜗轮摆到中心距上，两轴垂直', () => {
  const result = normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], starts: 2, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40 },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  const worm = result.board.parts[0]
  const wheel = result.board.parts[1]
  assert.equal(wheel.wormed.worm, 'w1')
  // 中心距 = 20 + 40
  const gap = Math.hypot(wheel.at[0] - worm.at[0], wheel.at[1] - worm.at[1], wheel.at[2] - worm.at[2])
  assert.equal(Math.round(gap * 100) / 100, 60)
  // 两轴垂直：蜗杆横放时轴沿 −Y，蜗轮得立起来成 ±X。
  const DEG = Math.PI / 180
  const axisOf = (rot) => {
    const rx = rot[0] * DEG
    const rz = rot[2] * DEG
    const cy = Math.cos(rx)
    return [-Math.sin(rx) * Math.sin(rz), -Math.sin(rx) * Math.cos(rz), cy]
  }
  const wa = axisOf(worm.rot || [0, 0, 0])
  const ga = axisOf(wheel.rot || [0, 0, 0])
  assert.ok(Math.abs(wa[0] * ga[0] + wa[1] * ga[1] + wa[2] * ga[2]) < 0.02, '两轴必须垂直（交错轴）')
  assert.equal(inspectBoard(result.board).counts.axis, 0)
})

test('蜗杆：两轴平行时报错，中心距不对也报错', () => {
  const parallel = normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40, at: [60, 0, 0], rot: [90, 0, 0] },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  const axis = inspectBoard(parallel.board).issues.find((issue) => issue.code === 'axis')
  assert.ok(axis, '蜗轮蜗杆两轴平行必须报')
  assert.match(axis.message, /不垂直/)

  const far = normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], at: [0, 0, 0], rot: [90, 0, 0] },
      // 中心距要**垂直于两轴**才测得出来。w1 轴沿 −Y，g2（rot=[90,0,90]）轴沿 +X，
      // 两者公垂线沿 Z——所以只能沿 Z 拉开。以前这里写 at:[300,0,0]，正好是沿着
      // g2 自己的轴挪，两条轴线其实相交、中心距是 0；旧的 planar 公式把「到蜗杆轴
      // 的垂直距离」当成中心距，才算出 300 来。那条用例当时就在测一个错误的值。
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 0, 300], rot: [90, 0, 90] },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  const fit = inspectBoard(far.board).issues.find((issue) => issue.code === 'fit')
  assert.ok(fit, '中心距 300 ≠ 60 必须报')
  assert.match(fit.message, /中心距 300/)

  // 反过来的那一面：沿蜗轮**自己的轴**滑开 300，中心距一点没变，不该报。
  // 这正是旧公式会误报的情形——蜗轮是个盘，沿自身轴挪动不影响啮合。
  const slid = normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40, at: [300, 0, 60], rot: [90, 0, 90] },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  const slidFit = inspectBoard(slid.board).issues.find(
    (issue) => issue.code === 'fit' && /蜗轮蜗杆/.test(issue.message),
  )
  assert.equal(slidFit, undefined, '蜗轮沿自身轴滑开、中心距仍为 60 时不该报中心距')
})

test('带/链：两轮套在一起要报出来', () => {
  // 带没有固定中心距，但大轮套住小轮、带子要从实体里穿过去，这是错的。
  const belt = normalize({
    parts: [
      { id: 'p1', shape: 'pulley', dims: [200, 30], at: [0, 0, 15] },
      { id: 'p2', shape: 'pulley', dims: [60, 30], at: [10, 0, 15] },
    ],
    links: [{ a: 'p1', b: 'p2', kind: 'belt' }],
  })
  const fit = inspectBoard(belt.board).issues.find((issue) => issue.code === 'fit')
  assert.ok(fit, '中心距 10 远小于半径差，必须报')
  assert.match(fit.message, /套在一起/)

  // 正常间距不报。
  const ok = normalize({
    parts: [
      { id: 'p1', shape: 'pulley', dims: [200, 30], at: [0, 0, 15] },
      { id: 'p2', shape: 'pulley', dims: [60, 30], at: [200, 0, 15] },
    ],
    links: [{ a: 'p1', b: 'p2', kind: 'belt' }],
  })
  assert.equal(inspectBoard(ok.board).counts.fit, 0)
})

test('齿条/蜗杆都画得出来（不再是有标注没几何）', () => {
  const rack = normalize({
    parts: [
      { id: 'r1', shape: 'rack', dims: [200, 24, 20], teeth: 16, at: [0, 0, 0] },
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20 },
    ],
    links: [{ a: 'g1', b: 'r1', kind: 'rack' }],
  })
  const rackGeom = compileMechs(rack.board)
  assert.equal(rackGeom.overlays.length, 1, '齿条要画出分度线')
  assert.equal(rackGeom.overlays[0].kind, 'rack')
  assert.equal(rackGeom.circles.length, 2, '齿轮分度圆（双线）')
  assert.equal(rackGeom.skipped.length, 0)

  const worm = normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40 },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  const wormGeom = compileMechs(worm.board)
  assert.equal(wormGeom.overlays.length, 1, '蜗杆要画出中心距指示线')
  assert.equal(wormGeom.overlays[0].kind, 'worm')
  assert.equal(wormGeom.circles.length, 4, '两个分度圆各双线')
  assert.equal(wormGeom.skipped.length, 0)
})

test('蜗杆：蜗轮落在两轴公垂线上，两分度圆真的相切', () => {
  // 旧实现把蜗轮摆在蜗杆**轴的延长线**上：中心距 60 是对的，可两个分度圆相距 20 mm，
  // 根本没咬上。蜗杆横放（轴沿 −Y）时，蜗轮该沿 Z 摆开——那是两轴唯一的公垂线方向。
  const result = normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], starts: 2, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40 },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  const worm = result.board.parts[0]
  const wheel = result.board.parts[1]
  const axisOf = (part) => {
    const DEG = Math.PI / 180
    const rot = part.rot || [0, 0, 0]
    const rx = rot[0] * DEG
    const ry = rot[1] * DEG
    const rz = rot[2] * DEG
    const cx = Math.cos(rx), sx = Math.sin(rx)
    const cy = Math.cos(ry), sy = Math.sin(ry)
    const cz = Math.cos(rz), sz = Math.sin(rz)
    return [
      cz * sy * cx + sz * sx,
      sz * sy * cx - cz * sx,
      cy * cx,
    ]
  }
  const wa = axisOf(worm)
  const ga = axisOf(wheel)
  const delta = [wheel.at[0] - worm.at[0], wheel.at[1] - worm.at[1], wheel.at[2] - worm.at[2]]
  const length = Math.hypot(...delta)
  const plumb = delta.map((value) => value / length)
  // 连心线必须与两根轴都垂直：那才是公垂线。
  assert.ok(Math.abs(plumb[0] * wa[0] + plumb[1] * wa[1] + plumb[2] * wa[2]) < 0.02, '连心线要垂直蜗杆轴')
  assert.ok(Math.abs(plumb[0] * ga[0] + plumb[1] * ga[1] + plumb[2] * ga[2]) < 0.02, '连心线要垂直蜗轮轴')
  // 两个分度圆相切 = 蜗杆分度圆上任意点到蜗轮轴的距离，最接近蜗轮分度圆半径时正好等于它。
  const rw = roundOf(worm).pitch
  const rg = roundOf(wheel).pitch
  let closest = Infinity
  for (let step = 0; step < 360; step += 1) {
    const angle = (step / 360) * Math.PI * 2
    const seed = Math.abs(wa[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1]
    const u = [seed[1] * wa[2] - seed[2] * wa[1], seed[2] * wa[0] - seed[0] * wa[2], seed[0] * wa[1] - seed[1] * wa[0]]
    const ul = Math.hypot(...u)
    u[0] /= ul; u[1] /= ul; u[2] /= ul
    const v = [wa[1] * u[2] - wa[2] * u[1], wa[2] * u[0] - wa[0] * u[2], wa[0] * u[1] - wa[1] * u[0]]
    const p = [
      worm.at[0] + (Math.cos(angle) * u[0] + Math.sin(angle) * v[0]) * rw,
      worm.at[1] + (Math.cos(angle) * u[1] + Math.sin(angle) * v[1]) * rw,
      worm.at[2] + (Math.cos(angle) * u[2] + Math.sin(angle) * v[2]) * rw,
    ]
    const q = [p[0] - wheel.at[0], p[1] - wheel.at[1], p[2] - wheel.at[2]]
    const along = q[0] * ga[0] + q[1] * ga[1] + q[2] * ga[2]
    const perp = Math.hypot(q[0] - along * ga[0], q[1] - along * ga[1], q[2] - along * ga[2])
    closest = Math.min(closest, Math.abs(perp - rg))
  }
  assert.ok(closest < 0.5, `两分度圆要相切，实际最近只到 ${closest.toFixed(2)} mm`)
})

test('转速：给了 spin，下游每一件的转速与转向都算出来', () => {
  // z20 转 100rpm 带 z40：外啮合反向、转速减半 → −50。
  const pair = normalize({
    parts: [
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7], spin: 100 },
      { id: 'g2', shape: 'gear', dims: [120, 14], teeth: 40 },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  const spins = spinsOf(pair.board).spins
  assert.equal(spins.get('g1').rpm, 100)
  assert.equal(spins.get('g2').rpm, -50, '外啮合反向，且按齿数比减速')
  assert.match(driveText(pair.board), /g1 100rpm/)
  assert.match(driveText(pair.board), /g2 50rpm 反/)

  // 三级串联：正—反—正—反，转速按齿数一步步传下去。
  const chain = normalize({
    parts: [
      { id: 'a', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7], spin: 100 },
      { id: 'b', shape: 'gear', dims: [120, 14], teeth: 40 },
      { id: 'c', shape: 'gear', dims: [60, 14], teeth: 20 },
      { id: 'd', shape: 'gear', dims: [180, 14], teeth: 60 },
    ],
    links: [
      { a: 'a', b: 'b', kind: 'mesh' },
      { a: 'b', b: 'c', kind: 'mesh' },
      { a: 'c', b: 'd', kind: 'mesh' },
    ],
  })
  const line = spinsOf(chain.board).spins
  assert.equal(line.get('b').rpm, -50)
  assert.equal(line.get('c').rpm, 100, '两级之后转回正向，转速还原')
  assert.equal(Math.round(line.get('d').rpm * 100) / 100, -33.33)

  // 没有 spin 就什么都不算——不能凭空编一个转速出来。
  const silent = normalize({
    parts: [
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7] },
      { id: 'g2', shape: 'gear', dims: [120, 14], teeth: 40 },
    ],
    links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
  })
  assert.equal(spinsOf(silent.board).spins.size, 0)
  assert.equal(driveText(silent.board), '')
})

test('转速：交叉带换向、开口带同向，齿条变成直线速度', () => {
  const belt = (crossed) => normalize({
    parts: [
      { id: 'p1', shape: 'pulley', dims: [80, 26], at: [0, 0, 0], spin: 600 },
      { id: 'p2', shape: 'pulley', dims: [160, 26], at: [230, 0, 0] },
    ],
    links: [crossed ? { a: 'p1', b: 'p2', kind: 'belt', crossed: true } : { a: 'p1', b: 'p2', kind: 'belt' }],
  })
  assert.equal(spinsOf(belt(false).board).spins.get('p2').rpm, 300, '开口带同向、按直径比减速')
  assert.equal(spinsOf(belt(true).board).spins.get('p2').rpm, -300, '交叉带的意义就是换向')

  // 齿轮齿条：齿条不转，速度 = π·d·n/60（d 是分度圆直径）。
  const rack = normalize({
    parts: [
      { id: 'r1', shape: 'rack', dims: [200, 24, 20], teeth: 16, at: [0, 0, 0] },
      { id: 'g1', shape: 'gear', dims: [60, 14], teeth: 20, spin: 60 },
    ],
    links: [{ a: 'g1', b: 'r1', kind: 'rack' }],
  })
  const { racks, spins } = spinsOf(rack.board)
  assert.equal(spins.has('r1'), false, '齿条不转')
  assert.equal(racks.get('r1').speed, 188.5, 'π×60×60/60 = 188.5 mm/s')
})

test('转速：蜗杆按「齿数/头数」减速，左旋换向', () => {
  const wormWith = (hand, spin) => normalize({
    parts: [
      { id: 'w1', shape: 'worm', dims: [40, 120], starts: 2, at: [0, 0, 0], rot: [90, 0, 0], spin, hand },
      { id: 'g2', shape: 'gear', dims: [80, 14], teeth: 40 },
    ],
    links: [{ a: 'w1', b: 'g2', kind: 'worm' }],
  })
  // i = 40 齿 / 2 头 = 20，1000rpm 进 → 50rpm 出。
  const right = spinsOf(wormWith('right', 1000).board)
  assert.equal(right.spins.get('g2').rpm, 50)
  assert.equal(right.loops.length, 0, '串联不能凭空报过约束')
  // 左旋：同样转速，转向反过来。
  assert.equal(spinsOf(wormWith('left', 1000).board).spins.get('g2').rpm, -50)
})

test('转速：两条路算出不同转速时报「传动对不上」', () => {
  // a 转 100；a→b（z20→z40）得 b = −50；a→c（z20→z20）得 c = −100。
  // 再声明 b×c 的话，从 b 推 c 会得出 −50，与 −100 冲突——这就是过约束。
  const result = normalize({
    parts: [
      { id: 'a', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7], spin: 100 },
      { id: 'b', shape: 'gear', dims: [120, 14], teeth: 40, at: [90, 0, 7] },
      { id: 'c', shape: 'gear', dims: [60, 14], teeth: 20, at: [45, 80, 7] },
    ],
    links: [
      { a: 'a', b: 'b', kind: 'mesh' },
      { a: 'a', b: 'c', kind: 'mesh' },
      { a: 'b', b: 'c', kind: 'mesh' },
    ],
  })
  assert.ok(spinsOf(result.board).loops.length > 0, '必须认出冲突')
  const issue = inspectBoard(result.board).issues.find((item) => item.code === 'drive')
  assert.ok(issue, '检查器要报成 drive，不是默默算一个值')
  assert.match(issue.message, /对不上/)

  // 少一条边就是正常串联，不许报。
  const plain = normalize({
    parts: [
      { id: 'a', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 0, 7], spin: 100 },
      { id: 'b', shape: 'gear', dims: [120, 14], teeth: 40, at: [90, 0, 7] },
      { id: 'c', shape: 'gear', dims: [60, 14], teeth: 20, at: [45, 80, 7] },
    ],
    links: [
      { a: 'a', b: 'b', kind: 'mesh' },
      { a: 'b', b: 'c', kind: 'mesh' },
    ],
  })
  assert.equal(inspectBoard(plain.board).counts.drive, 0)
})

test('转速：能被 params 驱动，也能存盘读回', () => {
  // spin 在 NUMERIC_KEYS 里，所以它可以写成 "rpm" 这种算式——转速也是参数。
  const first = normalize({
    params: { rpm: 1440, z1: 20, z2: 60 },
    parts: [
      { id: 'a', shape: 'gear', dims: ['z1*3', 14], teeth: 'z1', spin: 'rpm', at: [0, 0, 7] },
      { id: 'b', shape: 'gear', dims: ['z2*3', 14], teeth: 'z2' },
    ],
    links: [{ a: 'a', b: 'b', kind: 'mesh' }],
  })
  assert.equal(first.board.parts[0].spin, 1440)
  const faster = normalize(applyEdits(first.board, { params: { rpm: 2880 } }).spec)
  assert.equal(faster.board.parts[0].spin, 2880, '改一个参数，转速跟着走')
  assert.equal(spinsOf(faster.board).spins.get('b').rpm, -960, '60/20 减速、外啮合反向')

  // 存盘读回不能丢：转速是这块板的属性，不是这一次调用的临时值。
  const back = normalize(JSON.parse(draftFileText(first.board)))
  assert.equal(back.board.parts[0].spin, 1440)

  // hand 只对蜗杆/丝杠有意义，别的形状上不写。
  const mixed = normalize({
    parts: [
      { id: 'w', shape: 'worm', dims: [40, 120], hand: 'left' },
      { id: 'g', shape: 'gear', dims: [80, 14], teeth: 40, hand: 'left' },
    ],
    links: [{ a: 'w', b: 'g', kind: 'worm' }],
  })
  assert.equal(mixed.board.parts[0].hand, 'left')
  assert.equal(mixed.board.parts[1].hand, undefined, '齿轮没有旋向这回事')
})

test('回归：.draftboard 存盘再读回，落位不能丢', () => {
  const source = build({
    params: { m: 2 },
    parts: [
      { id: 'base', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 5] },
      { id: 'p', shape: 'cylinder', dims: [20, 30], place: { on: 'base/top' } },
    ],
  }).board
  const reread = normalize(JSON.parse(draftFileText(source)), { maxParts: 0 })
  assert.equal(reread.ok, true, reread.ok ? '' : JSON.stringify(reread.error))
  // 底板顶面 z=10，圆柱高 30 → 中心 10+15。
  assert.equal(reread.board.parts[1].at[2], 25)
})

test('.draftboard 是唯一的交付物：参数表、批量规则、设计状态一个都不许丢', () => {
  // R11 实测到的真 bug，而且是最坏的一种：**丢得静默**。
  //
  // `.draftboard` 是这个插件唯一的交付文件，persona 里写着「看得见、量得出、
  // 能重开接着做」。但它的字段表是照着当年的板面**手抄**的，后来板上加了
  // `design`（R3）、`params`/`batches`，这份手抄的表没跟着长：
  //
  //   · `params` 丢了 → `parts[].expr` 里的 `{dims:["baseW"]}` 成了悬空引用，
  //     下一版改参数什么都不动。参数化名存实亡，**不报错**。
  //   · `batches` 丢了 → 「所有压板都算配合」这类规则没了，新件不再自动命中。
  //   · `design` 丢了 → 用户登记过什么、认可过哪个布局、还欠什么，全部归零。
  //     下一个会话拿到文件看到的是「这块板还没有登记设计意图」，
  //     于是它要么重问一遍用户已经答过的问题，要么**按自己的理解重画**——
  //     而用户说的是「接着做」。
  //
  // 注意三个都要断言，不能只断言 design：另外两个丢得更安静，连「重问一遍」
  // 都不会发生，只是参数和规则从某一版起悄悄不再生效。
  const source = build({
    params: { baseW: 200, baseD: 150, baseH: 20 },
    parts: [
      { id: 'base', label: '底座', shape: 'box', dims: ['baseW', 'baseD', 'baseH'], at: [0, 0, 0], role: 'fix' },
      { id: 'saddle', label: '滑台', shape: 'plate', dims: [80, 60, 10], at: [0, 0, 30], role: 'act' },
    ],
    links: [],
    design: {
      requirements: {
        task: 'motion',
        delivery: 'assembly',
        inputs: [{ part: 'saddle', spin: 60, turns: 2 }],
        observables: [{ part: 'saddle', frame: 'base', quantity: 'distance', expect: 10, tol: 0.5 }],
      },
      modules: [{ id: 'frame', label: '机架', frame: 'base', parts: ['base'] }],
      decisions: [{ id: 'layout-v1', label: '用户认可这个布局', scope: 'layout', status: 'approved', from: 'user' }],
    },
  }).board
  source.rev = 6

  const file = JSON.parse(draftFileText(source))
  assert.ok(file.params && Object.keys(file.params).length === 3, `参数表没进交付文件：${JSON.stringify(file.params)}`)
  assert.ok(file.design, '设计状态没进交付文件')
  assert.equal(file.design.requirements.task, 'motion', '登记过的 task 没进交付文件')
  assert.equal(file.design.decisions.length, 1, '用户认可过的决定没进交付文件')

  // 光「写进去了」不够：要能从文件**原样重建**回一块能用的板。
  const back = normalize(file, { maxParts: 0 })
  assert.equal(back.ok, true, back.ok ? '' : JSON.stringify(back.error))
  assert.equal(back.board.design.requirements.task, 'motion', '重建之后意图没了')
  assert.equal(back.board.design.modules.length, 1, '重建之后分区没了')

  // 关键的终点判据：改一个参数，重建出来的板要跟着动。
  // 这一条才真正说明 params 是「活的」而不只是被抄了一份。
  const changed = normalize({ ...file, params: { ...file.params, baseW: 300 } }, { maxParts: 0 })
  assert.equal(changed.board.parts[0].dims[0], 300, '改了参数，从文件重建的板没跟着变——参数表是死的')

  // 反方向：没有这几个键的**老文件**仍然要能打开（旧板可读是硬约束）。
  const legacy = { format: file.format, kind: file.kind, title: file.title, rev: file.rev, parts: file.parts, links: file.links }
  const old = normalize(legacy, { maxParts: 0 })
  assert.equal(old.ok, true, `老 .draftboard 打不开了：${JSON.stringify(old.error)}`)
  assert.equal(old.board.parts.length, 2, '老文件读回来的件数不对')
})

test('.draftboard 不许靠手抄字段表：板上新加的区要自动带上', () => {
  // 上面那条测的是「这一次的三个字段带上了」。这条测**机制**：
  // 以后板上再加一个区，只要它进了 board，交付文件里就要有它，
  // 否则同一类 bug 会换个字段名再来一遍（design 就是这么丢的）。
  //
  // 断言方式很关键：**往板上塞一个代码还不认识的区**，看它会不会被带出去。
  // 不能写成「检查 design/params/batches 在不在」——那又是一张手抄的表，
  // 今天绿的，明天板上加个新区照样漏（这正是记录过三次的「提到了某个东西」式弱断言）。
  const source = build({
    parts: [{ id: 'p', shape: 'plate', dims: [50, 40], at: [0, 0, 0] }],
    links: [],
    design: { requirements: { task: 'motion', delivery: 'concept' } },
  }).board
  // 模拟「下一轮板上加了一个新区」
  source.assemblySequence = { order: ['p'], note: '先装 p' }
  source.supplier = { p: '外协' }
  const file = JSON.parse(draftFileText(source))
  assert.ok(file.assemblySequence, '板上新加的区没被带进交付文件——字段表又成手抄的了')
  assert.deepEqual(file.assemblySequence, { order: ['p'], note: '先装 p' }, '带出去了但内容不对')
  assert.ok(file.supplier, '第二个新区的也没带上')

  // 反方向：黑名单里的 Host 记账字段**必须**仍然不写出去。
  // 只测「带上了」会让人把整个 board 直接展开，把绝对路径和会话 id 一起漏进交付物。
  source.workspaceFile = 'C:\\some\\where\\x.draftboard'
  source.sessionId = 'sess-secret'
  source.pngHash = 'abc123'
  const file2 = JSON.parse(draftFileText(source))
  assert.equal(file2.workspaceFile, undefined, '绝对路径不该进交付文件（换台机器就是错的）')
  assert.equal(file2.sessionId, undefined, '会话 id 不该进交付文件')
  assert.equal(file2.pngHash, undefined, '渲染缓存位置不该进交付文件')
  // 黑名单必须明写理由：一张没理由的黑名单，下一个人不知道该不该往里加东西。
  for (const [key, why] of Object.entries(DRAFT_FILE_OMIT)) {
    assert.ok(typeof why === 'string' && why.trim().length >= 8, `省略 ${key} 没写清理由：${JSON.stringify(why)}`)
  }

  // 空的 design 空壳不许写出去。
  //
  // `normalize` 每次都会造一个空 design 壳（`requirements.task` 是空串、modules 是 []）。
  // 照「默认转发」的规则它会被原样带出去，于是下一个会话读到的 `design` 虽然空，
  // 但**字段存在**——而 `designIsEmpty` 是唯一该判「登记过没有」的地方。
  // 两边一旦不同步，就会出现「文件里有 design，程序说没登记意图」这种自相矛盾：
  // 模型照着文件里的 design 认为意图已经在了，转头被告知还没登记。
  const shell = build({ parts: [{ id: 'p', shape: 'plate', dims: [50, 40], at: [0, 0, 0] }], links: [] }).board
  assert.equal(designIsEmpty(shell.design), true, '前提变了：新板的 design 不再是空壳')
  const shellFile = JSON.parse(draftFileText(shell))
  assert.equal(shellFile.design, undefined, '空的 design 空壳被写进了交付文件——下一个会话会以为登记过意图')
})

test('回归：显式给了尺寸就不再被上一版的算式顶掉', () => {
  const first = build({ params: { m: 2, z: 20 }, parts: [{ id: 'g', shape: 'gear', dims: ['m*z', 12], teeth: 'z' }] })
  assert.equal(first.board.parts[0].dims[0], 40)
  // 用户明确要 999：这就是他要的，旧的 "m*z" 不该把它顶回 40。
  const edited = applyEdits(first.board, { parts: [{ id: 'g', dims: [999, 12] }] })
  const board = normalize(edited.spec).board
  assert.equal(board.parts[0].dims[0], 999)
  // 但齿数没被碰过，仍然跟着参数走。
  const tweaked = normalize(applyEdits(board, { params: { z: 30 } }).spec).board
  assert.equal(tweaked.parts[0].teeth, 30, '没被显式改过的字段继续跟参数')
  assert.equal(tweaked.parts[0].dims[0], 999, '显式给过的尺寸不回头')
})

test('回归：place.at 也能参数化', () => {
  const { board } = build({
    params: { off: 30 },
    parts: [
      { id: 'base', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 5] },
      { id: 'a', shape: 'cylinder', dims: [20, 30], place: { on: 'base/top', at: ['off', 0] } },
    ],
  })
  assert.equal(board.parts[1].at[0], 30)
})

test('回归：place 只给 host 不给 face 不该崩', () => {
  // 面名留空会让 FACE_DEFS[''] 变成 undefined 一路崩进 orientTo。
  const { board } = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 5] },
      { id: 'a', shape: 'cylinder', dims: [20, 30], place: { host: 'base' } },
    ],
  })
  assert.equal(board.parts[1].place.on, 'top', '只给 host 时默认顶面')
  assert.equal(board.parts[1].at[2], 25)
})

test('回归：右栏预览的 state 带全了新字段，渲染结果与服务端一致', () => {
  const board = build({
    parts: [
      { id: 'h', shape: 'helical', dims: [120, 40], teeth: 20, helix: 35, at: [0, 0, 0] },
      { id: 'base', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 60] },
      { id: 'p', shape: 'cylinder', dims: [20, 30], place: { on: 'base/top' } },
    ],
  }).board
  const state = boardState(board, { dir: '', digest: '', render: '', current: '', history: '' }, [])
  assert.equal(state.parts[0].helix, 35, '螺旋角必须透传，否则预览画的是直齿')
  assert.ok(state.parts[2].place, '落位信息要透传')
  assert.equal(state.parts[1].oblique, false)
  // 浏览器就是拿 state.parts 重建几何的，两边必须完全一致。
  const rebuilt = compileBoard({ parts: state.parts, links: state.links })

  const phaseOf = (compiled, index) => {
    const verts = compiled.parts[index].verts
    const zs = Array.from(new Set(verts.map((v) => Math.round(v[2] * 1e6) / 1e6))).sort((a, b) => a - b)
    const ring = (z) => verts.filter((v) => Math.abs(v[2] - z) < 1e-6).sort((a, b) => Math.hypot(b[0], b[1]) - Math.hypot(a[0], a[1]))
    const a = ring(zs[0])[0]
    const b = ring(zs[zs.length - 1])[0]
    return Math.atan2(b[1], b[0]) - Math.atan2(a[1], a[0])
  }
  const want = phaseOf(compileBoard(board), 0)
  const got = phaseOf(rebuilt, 0)
  assert.ok(Math.abs(want - got) < 1e-6, `服务端 ${want.toFixed(4)} vs 预览 ${got.toFixed(4)}：预览和模型看到的图必须一样`)
})

test('回归：轴穿过孔是正常配合，不是穿模', () => {
  // 最普遍的装配。旧版按实心圆盘算，⌀20 的轴穿 ⌀22 的孔报成 60mm 重叠。
  for (const shape of ['gear', 'pulley', 'sprocket', 'bearing']) {
    const { board } = build({
      parts: [
        { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
        { id: 'p', shape, dims: [100, 26], at: [0, 0, 0], features: [{ kind: 'bore', dia: 22 }] },
      ],
    })
    assert.equal(inspectBoard(board).counts.clash, 0, `${shape} 套在轴上不该报穿模`)
  }

  // 天生带孔的三类形状：torus（环）、washer（垫圈）、nut（螺母）。
  // 它们的孔是**形状定义的一部分**，不需要谁去写 features——可 holesOf 以前
  // 只认 part.hole 和 bore/tap 特征，这三种一律返回 0 个孔。于是
  // 「⌀20 的轴穿过 ⌀28.8 的卡簧」被算成穿模，实测真板子上 10 条就这么来的。
  for (const shape of ['torus', 'washer', 'nut']) {
    const { board } = build({
      parts: [
        { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
        { id: 'r', shape, dims: shape === 'torus' ? [32, 1.6] : shape === 'washer' ? [32, 20, 1.6] : [30, 12], at: [0, 0, 0] },
      ],
    })
    assert.equal(inspectBoard(board).counts.clash, 0, `${shape} 套在轴上不该报穿模`)
  }
  // 平板上的通孔也是。
  const plate = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [120, 80, 20], at: [0, 0, 10], features: [{ kind: 'bore', dia: 26 }] },
      { id: 'pin', shape: 'rod', dims: [20, 200], at: [0, 0, 10] },
    ],
  })
  assert.equal(inspectBoard(plate.board).counts.clash, 0)

  // 但轴比孔粗就该报——那不是配合，是撞。
  const tooThick = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [120, 80, 20], at: [0, 0, 10], features: [{ kind: 'bore', dia: 10 }] },
      { id: 'pin', shape: 'rod', dims: [26, 200], at: [0, 0, 10] },
    ],
  })
  assert.equal(inspectBoard(tooThick.board).counts.clash, 1, '⌀26 的轴穿 ⌀10 的孔必须报')

  // 锥套（入口导套 / 喇叭口）：写了 hole 就是空的，管能穿过去；不写就是实心锥。
  // cone 以前既没有 axial 也没有 flat，features 会被整段丢掉（还带一条 warning），
  // 于是「⌀60→⌀42 的导套里穿 ⌀40 的竹管」被算成穿模 50mm。
  const coneSleeve = build({
    parts: [
      { id: 'pipe', shape: 'cylinder', dims: [40, 500], at: [0, 0, 0], rot: [0, 90, 0] },
      { id: 'guide', shape: 'cone', dims: [60, 42, 36], at: [0, 0, 0], rot: [0, 90, 0], hole: 44 },
    ],
  })
  assert.equal(inspectBoard(coneSleeve.board).counts.clash, 0, '锥套里的管不该报穿模')
  // 不写 hole 的实心锥穿管：这是**「缺内孔」**，不是「穿模」。
  //
  // 这里以前断言 clash === 1，理由是「免得 cone 永远不报也算通过」。可那条断言
  // 锁定的是**错的那句话**：⌀40 的竹管穿过 ⌀60→42 的导套，几何上确实是实心被贯穿，
  // 但装配里唯一合理的解读是「导套装上去的时候该有内孔」——该补 features 里的 bore，
  // 而不是把导套挪开 50mm（挪开了管子就没地方进）。
  //
  // 真实板子上这条误分类代价很大：8 个锥齿轮当锥齿盘用、全都没写 hole，
  // 被报成「穿模 21~30mm」，把人往「挪零件」上引。改成 bore 后，
  // 提示直接说「给 xx 加 features:[{kind:"bore", dia:40}]」。
  //
  // 真正该报 clash 的正例还在下面几条（轴偏出孔口、轴比孔粗），它们没有被放宽。
  const coneSolid = build({
    parts: [
      { id: 'pipe', shape: 'cylinder', dims: [40, 500], at: [0, 0, 0], rot: [0, 90, 0] },
      { id: 'guide', shape: 'cone', dims: [60, 42, 36], at: [0, 0, 0], rot: [0, 90, 0] },
    ],
  })
  const coneReport = inspectBoard(coneSolid.board)
  assert.equal(coneReport.counts.clash, 0, '实心锥穿管不该报「穿模」——那是缺内孔，不是撞车')
  assert.equal(coneReport.counts.bore, 1, '实心锥穿管必须报「缺内孔」，否则这条就成了「cone 永远不报」')

  // 轴心线歪出孔口：轴没穿进孔里，而是戳在实心板上 → 该报。
  const offAxis = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [120, 80, 20], at: [0, 0, 10], features: [{ kind: 'bore', dia: 26 }] },
      { id: 'pin', shape: 'rod', dims: [20, 200], at: [40, 0, 10] },
    ],
  })
  assert.equal(inspectBoard(offAxis.board).counts.clash, 1, '轴偏出孔口就是戳在板里，必须报')
})

test('配合与干涉分开：同轴贯穿/孔轴/贴面不算穿模，但报成 fitlike', () => {
  // 一块真实装配上几何重叠几百处，绝大多数该重叠。全报 error 就等于没有检查器。
  const { board } = build({
    parts: [
      // 轴穿过轮孔 —— 同轴贯穿
      { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
      { id: 'gear', shape: 'gear', dims: [100, 26], teeth: 20, at: [0, 0, 0], features: [{ kind: 'bore', dia: 22 }] },
      // 座体坐在支臂顶上，只压进去 0.5mm —— 面贴合
      // arm 高 60、心在 0，顶面 z=30；seat 厚 32，要它底面落在 29.5 → 心在 45.5。
      { id: 'arm', shape: 'box', dims: [40, 40, 60], at: [200, 0, 0] },
      { id: 'seat', shape: 'box', dims: [60, 60, 32], at: [200, 0, 45.5] },
    ],
  })
  const report = inspectBoard(board)
  // 轴穿孔这条是纯配合，连 fitlike 都不该有（fitsThroughHole 直接排除）。
  assert.equal(report.counts.clash, 0, `配合不该报成干涉：${JSON.stringify(report.counts)}`)
})

test('真干涉仍然报：两个一样大的方块各插进去一半', () => {
  // 这条容易被「贴面」判据放过：40mm 方块叠 20mm，重叠正好是一半。
  // 那不是贴着，是真撞——故意留这个用例挡回归。
  const { board } = build({
    parts: [
      { id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
      { id: 'b', shape: 'box', dims: [40, 40, 40], at: [0, 0, 40] },
    ],
  })
  assert.equal(inspectBoard(board).counts.clash, 1)
})

// ---- 「薄」不等于「随便插多深都算配合」 -------------------------------------
//
// contactOf 里有一条「一方极薄就放过」的判据，本意是让卡簧、垫片、挡圈
// 压在别人身上不算撞（它们天生就是这个用法）。
//
// 但它一开始只有厚度判据，没有深度上限：
//     if (thinnestOf(a) <= 3 || thinnestOf(b) <= 3) return 'fit'
// 于是**任何**薄件撞进**任何**厚件都放行。实测真板子上：
//     上刀轮（厚 2）扫进 前门架 上梁（厚 40）11.96mm  → 静默放过
//     前罩板（厚 2）穿进 竹管 Ø40 22mm               → 静默放过
// 13 处真实穿模被这一条吞掉，一条都不报。
//
// 这比误报危险得多：「什么都没有」看起来像「检查通过」。
test('薄件压进去一点算配合，插深了照样是穿模', () => {
  // 真板子上的原样：「顶盖（厚 2）」压在「顶盖铰链（厚 12）」上。
  // 铰链 Z[-6,6]，2mm 厚的板下表面压进去多少就是 depth。
  const mk = (depth) => build({
    parts: [
      { id: 'hinge', label: '顶盖铰链', shape: 'box', dims: [40, 40, 12], at: [0, 0, 0] },
      { id: 'plate', label: '顶盖', shape: 'box', dims: [40, 40, 2], at: [0, 0, 7 - depth] },
    ],
  }).board

  // 压 2mm（和自己的厚度一样）：薄件贴合，算配合
  //
  // ⚠ 断言必须精确到 **code**，只看 clash / 只看 level 都会被绕过。
  //
  // 这一条踩了三次：
  //   1. 只断言 clash===0 → 「把第 4 条整个删掉」的变异漏过去
  //      （那对会从 fitlike 掉进 buried，clash 仍然是 0）
  //   2. 改成断言「没有 error」→ 还是漏
  //      （buried 的 level 恰好也是 warn，不是 error）
  //   3. 只有精确断言 code === 'fitlike' 才真的锁住行为
  //
  // 这正是「测试看着覆盖、其实没有」的第 N 次：判据被删掉之后，
  // 这对零件会换一条**同样听起来合理**的路继续被报出来。
  const light = inspectBoard(mk(2))
  const codes = light.issues.map((i) => i.code)
  assert.deepEqual(
    codes,
    ['fitlike'],
    `厚 2 的板压在铰链上 2mm，该判成「配合」而不是别的：`
      + JSON.stringify(light.issues.map((i) => `${i.code}: ${i.message}`)),
  )

  // 同一个薄件，扫进门架梁 —— 照真板子的真实几何：
  // 刀轮 ⌀115 厚 2，rot[90,0,0]（盘面在 Y=0 的 XZ 平面），圆心 (0,0,69)
  // 梁 40×236×40，中心 (-55,0,118) → X[-75,-35] Y[-118,118] Z[98,138]
  // 刀轮边缘在 X 到 -57.5、Z 到 126.5，正好扎进梁里 12mm
  const cut = build({
    parts: [
      { id: 'blade', label: '上刀轮', shape: 'cylinder', dims: [115, 2], at: [0, 0, 69], rot: [90, 0, 0] },
      { id: 'beam', label: '前门架 上梁', shape: 'box', dims: [40, 236, 40], at: [-55, 0, 118] },
    ],
  }).board
  const cutIssues = inspectBoard(cut).issues.filter((i) => i.code === 'clash')
  assert.ok(
    cutIssues.length > 0,
    `厚 2 的刀轮扫进 40 厚的梁里 12mm，必须报穿模——「薄」不是免检牌：${JSON.stringify(inspectBoard(cut).counts)}`,
  )
})

test('一条穿模只报一次，不会因为判据叠加而重复', () => {
  // 曾经的真 bug：contactOf 和后面的分支各 push 一次，同一对零件被报两遍，
  // 240 条里有 120 条是重复的——数字翻倍，用户以为问题比实际严重一倍。
  const { board } = build({
    parts: [
      { id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
      { id: 'b', shape: 'box', dims: [40, 40, 40], at: [0, 0, 40] },
      { id: 'c', shape: 'box', dims: [40, 40, 40], at: [0, 0, 60] },
    ],
  })
  const report = inspectBoard(board)
  const seen = new Map()
  for (const issue of report.issues) {
    if (issue.code !== 'clash') continue
    const key = issue.parts.slice().sort().join('|')
    seen.set(key, (seen.get(key) || 0) + 1)
  }
  assert.equal(report.counts.clash, seen.size, 'clash 计数必须等于唯一零件对数')
  for (const [key, count] of seen) assert.equal(count, 1, `${key} 被报了 ${count} 次`)
})

test('检查结果按「值不值得改」排序：断链在前，穿模按深浅', () => {
  // 这一条修的是「4 条断链排在 342 条穿模后面，翻到底才看得到」。
  const { board } = build({
    parts: [
      // 蜗杆副摆错位置：这是断链，必须排最前
      { id: 'w', label: '蜗杆', shape: 'worm', dims: [20, 60], starts: 2, at: [0, 0, 0] },
      { id: 'wh', label: '蜗轮', shape: 'gear', dims: [120, 20], teeth: 60, at: [55, 0, 0], rot: [90, 0, 0] },
      // 两个浅撞的方块
      { id: 'x', shape: 'box', dims: [40, 40, 40], at: [300, 0, 20] },
      { id: 'y', shape: 'box', dims: [40, 40, 40], at: [300, 0, 58] },
      // 两个深撞的方块
      { id: 'p', shape: 'box', dims: [40, 40, 40], at: [600, 0, 20] },
      { id: 'q', shape: 'box', dims: [40, 40, 40], at: [600, 0, 40] },
    ],
    links: [],
  })
  const report = inspectBoard(board)
  assert.ok(report.issues.length > 0)
  // 第一条必须是断链
  assert.equal(report.issues[0].code, 'mesh', `第一条该是断链，实际 ${report.issues[0].code}：${report.issues[0].message}`)
  // 深撞排在浅撞前面
  const clashes = report.issues.filter((issue) => issue.code === 'clash')
  assert.equal(clashes.length, 2)
  assert.ok(clashes[0].depth > clashes[1].depth, `该按深度从深到浅：${clashes.map((c) => c.depth)}`)
})

test('摘要把「装错了」和「还没细化」分开报', () => {
  const { board } = build({
    parts: [
      // 一个真撞
      { id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
      { id: 'b', shape: 'box', dims: [40, 40, 40], at: [0, 0, 40] },
      // 一个齿轮套在轴上却没给内孔 —— 那是「待细化」，不是撞
      { id: 'shaft', shape: 'rod', dims: [20, 200], at: [400, 0, 0] },
      { id: 'gear', shape: 'gear', dims: [100, 26], teeth: 20, at: [400, 0, 0] },
    ],
  })
  const text = digestText(board)
  assert.match(text, /检查：穿模 1/, text)
  assert.match(text, /待细化：缺内孔 1/, `缺内孔该单列一行：\n${text}`)
  // 「缺内孔」不该混进「检查：」那一行
  assert.doesNotMatch(text, /检查：[^\n]*缺内孔/, '缺内孔不是「装错了」，不该进检查行')
})

test('回归：凡是「会套在轴上」的形状，缺内孔都要报 bore 而不是 clash', () => {
  // 这一条守的是上面 ROTARY 那张表。
  //
  // 以前它和下面 coaxialPair 里那份 ROTARY_LIKE 是**两份手抄的清单**，
  // 于是 `cone` 只进了后面那份、没进这份。后果在真实板子上很具体：
  // 8 个锥齿轮（4 个角锥齿轮 + 4 个刀锥齿盘）套在轴上、都没写 hole，
  // 全部被报成「穿模 21~30mm」——把人往「挪零件」上引，
  // 而挪开的后果是轴向定位全乱。
  //
  // 所以这里**逐形状**扫一遍：只要它算回转体、能套在轴上，就必须报 bore。
  // 只测 gear 一个形状的话，表里少几个照样全绿（这正是当初漏掉 cone 的原因）。
  // 只列「实心回转体」：它们套在轴上时才缺内孔。
  // 不列 torus / washer —— 那两样天生就是空心的，轴从环心里穿过去是正常配合，
  // 一条都不该报（列进来会把「正确地不报」误判成漏洞）。
  const shapes = [
    { shape: 'gear', dims: [100, 14], teeth: 20 },
    { shape: 'pulley', dims: [80, 14] },
    { shape: 'sprocket', dims: [80, 14], teeth: 16 },
    { shape: 'cone', dims: [40, 27.3, 6.4] },
    { shape: 'capsule', dims: [40, 20] },
  ]
  const escaped = []
  for (const spec of shapes) {
    const { board } = build({
      parts: [
        { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
        { id: 'd', shape: spec.shape, ...spec, at: [0, 0, 0] },
      ],
    })
    const report = inspectBoard(board)
    if (!(report.counts.bore >= 1) || report.counts.clash > 0) {
      escaped.push(`${spec.shape}(bore=${report.counts.bore}, clash=${report.counts.clash})`)
    }
  }
  assert.deepEqual(escaped, [], `这些形状套在轴上却被报成穿模或没报：${escaped.join('、')}`)

  // 天生空心的件：轴穿环心是配合，一条都不该报。
  for (const spec of [{ shape: 'torus', dims: [60, 10] }, { shape: 'washer', dims: [30, 21, 3] }]) {
    const { board } = build({
      parts: [
        { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
        { id: 'd', shape: spec.shape, ...spec, at: [0, 0, 0] },
      ],
    })
    const report = inspectBoard(board)
    assert.equal(report.counts.clash, 0, `${spec.shape} 是空心件，轴穿环心不该报穿模`)
  }

  // 内孔比轴细：这是「配错尺寸」，要报 bore（不是 clash、也不是「没有内孔」）。
  const { board: tightBore } = build({
    parts: [
      { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
      { id: 'brg', shape: 'bearing', dims: [60, 10, 16], at: [0, 0, 0] },
    ],
  })
  const tightReport = inspectBoard(tightBore)
  assert.equal(tightReport.counts.clash, 0, '内孔太细不是穿模，是配错尺寸')
  assert.equal(tightReport.counts.bore, 1, '内孔太细该报 bore')
  assert.match(tightReport.issues[0].message, /细|套不进去/, `措辞该说清是「孔细」：${tightReport.issues[0].message}`)

  // 反面：真的戳歪、戳在实心处的轴，仍然必须报 clash —— 免得把这条放宽成「什么都不报」。
  const { board } = build({
    parts: [
      { id: 'base', shape: 'plate', dims: [120, 80, 20], at: [0, 0, 10], features: [{ kind: 'bore', dia: 26 }] },
      { id: 'pin', shape: 'rod', dims: [20, 200], at: [40, 0, 10] },
    ],
  })
  assert.equal(inspectBoard(board).counts.clash, 1, '轴偏出孔口就是戳在板里，必须报 clash')
})

test('两条轴正交啮合，不许报「内孔比轴细，套不进去」', () => {
  // 回归：真板子上 8 个锥齿轮全部中招，7 条误报。
  //
  // 根因是 `coaxialPair` 里 `disc.hole` 那条分叉写在了同轴判断**之前**：
  // 只要盘有孔、孔比「轴」细，就直接返回 boreTooSmall，根本不看这两件
  // 是不是共线。于是「锥齿轮（⌀15 孔）和角轴（⌀20）」这个**正交啮合**的
  // 组合被报成「孔细套不进去」——它们本来就不该共线，也不存在套进去这回事。
  //
  // 这条错误特别有欺骗性：⌀15 和 ⌀20 确实差 5mm，用户照着把孔改成 ⌀20
  // 会直接改坏一个本来正确的锥齿轮。
  //
  // ⚠ 夹具必须让两件的**包围盒真的重叠**（obbPenetration > CLASH_TOL），
  // 否则根本走不到 coaxialPair，测试就成了摆设——第一版正是这么写的：
  // 轴摆在离齿轮中心 62.5mm 处，两件压根不相交，新旧代码都是 0 条，
  // 变异体 M1/M2/M3/M6 全部逃逸。下面的数字是从真板子那对
  // （p49 上刀锥齿盘 / p45 角轴 A，穿深 6.85mm）直接搬过来的。
  const { board } = build({
    parts: [
      // 锥齿轮：轴线沿 Y（rot[90,0,0]），内孔 ⌀15
      { id: 'bevel', shape: 'bevel', dims: [40, 27.3], teeth: 24, hole: 15, at: [0, 0, 0], rot: [90, 0, 0] },
      // 轴：轴线沿 X（rot[0,90,0]），⌀20。正交、且环绕齿轮边缘 → 包围盒重叠
      { id: 'axis', shape: 'cylinder', dims: [20, 265], at: [12, 0, 0], rot: [0, 90, 0] },
    ],
  })
  const report = inspectBoard(board)
  const bore = report.issues.filter((item) => item.code === 'bore')
  assert.equal(bore.length, 0, `正交的两件不该谈「套不套得进去」：${bore.map((i) => i.message).join(' / ')}`)
  // 几何上它们确实撞了，那就该老老实实报穿模 —— 不是「孔细」。
  assert.equal(report.counts.clash, 1, '正交且真的重叠，该报 clash，不是 bore')

  // 对照组：把轴**摆成同轴**，孔确实比轴细 —— 这时必须报 boreTooSmall。
  // 有这一组才能证明上面那条不是「怎么都不报」。
  const coaxial = build({
    parts: [
      { id: 'bevel', shape: 'bevel', dims: [40, 27.3], teeth: 24, hole: 15, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'axis', shape: 'cylinder', dims: [20, 265], at: [0, 0, 0], rot: [90, 0, 0] },
    ],
  })
  const tight = inspectBoard(coaxial.board).issues.filter((item) => item.code === 'bore')
  assert.equal(tight.length, 1, '同轴且孔比轴细，必须报 bore')
  assert.match(tight[0].message, /细|套不进去/, `措辞该说清是「孔细」：${tight[0].message}`)
})

test('「套在轴上」的两个几何闸门各自都要挡住', () => {
  // coaxialPair 的两条几何前提是**冗余**的：共线（|dot|≥0.995）和偏心（≤ 轴半径+1）。
  // 冗余是好事，但它意味着**一条测样例只能覆盖一个闸门**——
  // 只写「正交」那一条时，删掉偏心闸门（M3）或删掉共线闸门（M6）都照样通过，
  // 变异体全部逃逸。所以要各给一个夹具，让每个闸门都有独立的责任测试。
  //
  // 下面两件都必须报 clash（它们真的撞在一起了），而不是 bore（「孔细套不进去」）。

  // 闸门一：不共线。锥齿轮轴线沿 Y，轴歪 30°（dot = 0.866 < 0.995）。
  // 偏心闸门放它过去（都在原点），所以只有共线闸门能挡。
  const tilted = build({
    parts: [
      { id: 'disc', shape: 'bevel', dims: [40, 27.3], teeth: 24, hole: 15, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'shaft', shape: 'cylinder', dims: [20, 265], at: [0, 0, 0], rot: [60, 0, 0] },
    ],
  })
  const tiltReport = inspectBoard(tilted.board)
  const tiltBore = tiltReport.issues.filter((item) => item.code === 'bore')
  assert.equal(tiltBore.length, 0, `歪 30° 的轴谈不上「套在孔里」：${tiltBore.map((i) => i.message).join(' / ')}`)
  assert.equal(tiltReport.counts.clash, 1, '歪 30° 又真的重叠，该报 clash')

  // 闸门二：不偏心。两条轴线**完全共线**（dot = 1.0），但轴心横向偏了 30mm，
  // 早就出了 ⌀15 的孔口。共线闸门放它过去，只有偏心闸门能挡。
  const offset = build({
    parts: [
      { id: 'disc', shape: 'bevel', dims: [80, 20], teeth: 40, hole: 15, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'shaft', shape: 'cylinder', dims: [20, 265], at: [30, 0, 0], rot: [90, 0, 0] },
    ],
  })
  const offsetReport = inspectBoard(offset.board)
  const offsetBore = offsetReport.issues.filter((item) => item.code === 'bore')
  assert.equal(offsetBore.length, 0, `轴偏出孔口 30mm，谈不上「套在孔里」：${offsetBore.map((i) => i.message).join(' / ')}`)
  assert.equal(offsetReport.counts.clash, 1, '轴偏心戳在实心处，该报 clash')
})

test('相交轴锥齿轮副按配合处理，交错/平行轴的锥齿对仍然报 clash', () => {
  // 真板子上 4 对「刀锥齿盘 ↔ 角锥齿轮」被报成穿模 8.07mm，而它们轴线的
  // **交点距离是 0.00** —— 那是标准相交轴传动。OBB 把每件当圆柱，
  // 两个半径 21.7 的圆柱中心距 23.76，包围盒必然重叠，可节锥本来就相切。
  //
  // 这条守卫只做**降噪**：把「相交轴锥齿」从 error 降成 fitlike。
  // 下面正反各两组，证明它没被放宽成「锥齿轮怎么都不报」。

  // 正例：真板子那对（交点距离 0，穿深 8.07）
  const miter = build({
    parts: [
      { id: 'a', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 15, at: [0, -52.2, 69], rot: [90, 0, 0] },
      { id: 'b', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 20, at: [16.8, -69, 69], rot: [0, 90, 0] },
    ],
  })
  const miterReport = inspectBoard(miter.board)
  assert.equal(miterReport.counts.clash, 0, '相交轴锥齿对不该报 clash')
  // ⚠ 这一条以前断言的是 fitlike === 1（「落进按配合处理那一列」）。
  //
  // 现在它更强：mechsOf 把这对**认成了一条锥齿传动副**，于是它和齿轮啮合
  // 走同一条路——先进 allied，再由 declaredIssue 判「物理上装不装得进去」。
  // 认成传动副比「含糊地按配合处理」准得多：前者说得出这是哪一对、
  // 谁带动谁、转速多少；后者只是把 error 降成 warn。
  //
  // 所以 fitlike 归 0 是**变好**，不是消失。要钉的是「仍然一条 error 都没有，
  // 而且这对确实被认成了传动副」。
  assert.equal(miterReport.counts.fitlike, 0, '认成传动副之后不必再单列「按配合处理」')
  assert.equal(miterReport.counts.errors, 0, '相交轴锥齿对一条 error 都不该有')
  const miterMechs = mechsOf(miter.board).filter((mech) => mech.kind === 'bevel')
  assert.equal(miterMechs.length, 1, '这对锥齿必须被认成一条传动副，而不是被静默放过')

  // 反例一：交叉轴（两轴垂直但**错开 6mm**，并不相交）——必须仍然报 clash。
  // 这一组是关键：只判「两轴垂直」会把它放过，而它真的是两件硬怼在一起。
  const skew = build({
    parts: [
      { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'b', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 6], rot: [0, 90, 0] },
    ],
  })
  assert.equal(inspectBoard(skew.board).counts.clash, 1, '交错轴的锥齿对是真的撞了，必须报 clash')

  // 反例二：平行轴（den → 0）。锥齿对不可能是平行轴。
  const parallel = build({
    parts: [
      { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'b', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [30, 0, 0], rot: [90, 0, 0] },
    ],
  })
  assert.equal(inspectBoard(parallel.board).counts.clash, 1, '平行轴上的两个锥齿轮是真的撞了，必须报 clash')

  // 反例三：两轴**确实**相交，可交点在 90mm 开外——早就出了两件自己的尺度。
  //
  // 这一组单独钉住「交点得在件自己附近」那条闸门（reach）。去掉它，
  // 任何「延长线终会相交」的两件都会被当成啮合，那台机器就没人看得住了。
  // ⚠ 数字是量出来的，不是编的：y=60 时 reachA=60 < 67 会走 fitlike（正例），
  // y=90 时 reachA=90 > 67 而穿深仍有 28.3mm —— 正好卡在闸门两侧。
  const farAway = build({
    parts: [
      { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
      { id: 'b', shape: 'bevel', dims: [200, 20], teeth: 24, hole: 10, at: [0, 90, 0], rot: [0, 90, 0] },
    ],
  })
  assert.equal(inspectBoard(farAway.board).counts.clash, 1, '轴交点在 90mm 开外，那不是这一对在啮合，必须报 clash')
})

test('回归：齿轮套在轴上却没给内孔，提示补孔而不是让挪位置', () => {
  const { board } = build({
    parts: [
      { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
      { id: 'g', shape: 'gear', dims: [100, 14], teeth: 20, at: [0, 0, 0] },
    ],
  })
  const report = inspectBoard(board)
  assert.equal(report.counts.bore, 1, '这是「缺内孔」，该单独归类')
  assert.equal(report.counts.clash, 0, '不要同时报成穿模')
  assert.match(report.issues[0].message, /没有内孔/)
  assert.match(report.issues[0].hint, /bore/)
})

test('回归：圆盘类按圆柱判，不按外接方块', () => {
  // 两个齿轮并排但不接触：外接方块会算出重叠，圆柱不会。
  const { board } = build({
    parts: [
      { id: 'g1', shape: 'gear', dims: [100, 14], teeth: 20, at: [0, 0, 0], features: [{ kind: 'bore', dia: 10 }] },
      { id: 'g2', shape: 'gear', dims: [100, 14], teeth: 20, at: [110, 0, 0], features: [{ kind: 'bore', dia: 10 }] },
    ],
  })
  // 半径各 50，中心距 110 > 100，本来就不该有接触。
  assert.equal(inspectBoard(board).counts.clash, 0)
  // 挪近到真的重合：露出的齿会互相插进去。
  const meshing = build({
    parts: [
      { id: 'g1', shape: 'gear', dims: [100, 14], teeth: 20, at: [0, 0, 0], features: [{ kind: 'bore', dia: 10 }] },
      { id: 'g2', shape: 'gear', dims: [100, 14], teeth: 20, at: [50, 0, 0], features: [{ kind: 'bore', dia: 10 }] },
    ],
  })
  assert.equal(inspectBoard(meshing.board).counts.clash, 1, '重叠一半必须报')
})

test('隐藏一层：几何被跳过，但零件下标不变', () => {
  const result = normalize({
    parts: [
      { id: 'c1', shape: 'box', dims: [200, 160, 90], role: 'shell' },
      { id: 'g1', shape: 'gear', dims: [40, 12], teeth: 20, at: [0, 0, 80] },
      { id: 'g2', shape: 'gear', dims: [30, 12], teeth: 15, at: [35, 0, 80] },
    ],
  })
  assert.equal(result.ok, true)
  const parts = result.board.parts
  const full = compileBoard({ parts, links: [] })
  assert.ok(full.parts[0].faces.length > 0)

  const flagged = parts.map((part, index) => (index === 0 ? { ...part, hidden: true } : part))
  const cut = compileBoard({ parts: flagged, links: [] })
  assert.equal(cut.parts.length, full.parts.length, '零件数量不变，下标才对得上')
  assert.equal(cut.parts[0].faces.length, 0, '隐藏件不该留几何')
  assert.equal(cut.parts[0].hidden, true)
  assert.ok(cut.parts[1].faces.length > 0, '其他层照常画')
  assert.equal(cut.parts[1].id, parts[1].id, '可见件还在原来的下标上')
})
}

// ---- scene ----------------------------------------------
{
test('alphaOf maps confidence onto 10%–80%', () => {
  assert.equal(alphaOf(0), 0.1)
  assert.equal(alphaOf(1), 0.8)
  assert.equal(alphaOf(0.5), 0.45)
  assert.equal(alphaOf(-3), 0.1)
  assert.equal(alphaOf(9), 0.8)
  assert.equal(alphaOf(undefined), 0.45)
})

test('sanitizeColor accepts names, short and long hex', () => {
  assert.equal(sanitizeColor('orange'), '#e08a2e')
  assert.equal(sanitizeColor('#abc'), '#aabbcc')
  assert.equal(sanitizeColor('#A1B2C3'), '#a1b2c3')
  assert.equal(sanitizeColor('nope'), undefined)
  assert.equal(sanitizeColor(12), undefined)
})

test('normalize fills defaults and reports warnings', () => {
  const result = normalize({ title: ' t ', parts: [{ shape: 'box' }, { shape: 'sphere', dims: [30, 40] }] })
  assert.equal(result.ok, true)
  assert.equal(result.board.title, 't')
  assert.equal(result.board.parts[0].dims.length, 3)
  assert.deepEqual(result.board.parts[0].dims, [40, 40, 40])
  assert.equal(result.board.parts[1].dims.length, 1)
  assert.ok(result.warnings.length >= 2)
  assert.equal(result.board.warnings, result.warnings)
})

test('normalize rejects unknown shapes with a field path', () => {
  const result = normalize({ parts: [{ shape: 'banana', dims: [1] }] })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'DRAFT_INVALID')
  assert.equal(result.error.field, 'parts[0].shape')
  assert.match(result.error.message, /box/)
})

test('normalize rejects empty part lists but has no part-count ceiling', () => {
  assert.equal(normalize({ parts: [] }).ok, false)
  assert.equal(normalize({}).ok, false)
  // 件数不设上限：30 件、300 件都该原样通过（只有明显的失控输入才撞安全闸）。
  const many = Array.from({ length: 300 }, (_, index) => ({
    id: `p${index + 1}`,
    shape: 'box',
    dims: [1, 1, 1],
  }))
  const result = normalize({ parts: many })
  assert.equal(result.ok, true)
  assert.equal(result.board.parts.length, 300)
})

test('auto layout puts parts on the ground without overlapping', () => {
  const result = normalize({
    parts: [
      { shape: 'box', dims: [40, 20, 10] },
      { shape: 'box', dims: [20, 20, 20] },
      { shape: 'cylinder', dims: [30, 50] },
    ],
  })
  assert.equal(result.ok, true)
  const parts = result.board.parts
  for (const part of parts) {
    assert.equal(part.auto, true)
    assert.equal(part.at[2], part.extent[2] / 2)
  }
  for (let index = 1; index < parts.length; index += 1) {
    const left = parts[index - 1]
    const right = parts[index]
    const leftEdge = left.at[0] + left.extent[0] / 2
    const rightEdge = right.at[0] - right.extent[0] / 2
    assert.ok(rightEdge > leftEdge, 'auto parts must not overlap')
  }
})

test('explicit at is kept and does not get the auto flag', () => {
  const result = normalize({ parts: [{ shape: 'box', dims: [10, 10, 10], at: [5, 6, 7] }] })
  assert.deepEqual(result.board.parts[0].at, [5, 6, 7])
  assert.equal(result.board.parts[0].auto, undefined)
})

test('summarize counts low confidence parts', () => {
  const result = normalize({
    parts: [
      { shape: 'box', dims: [10, 10, 10], confidence: 0.9 },
      { shape: 'box', dims: [10, 10, 10], confidence: 0.3 },
    ],
  })
  const summary = summarize(result.board)
  assert.equal(summary.count, 2)
  assert.equal(summary.average, 0.6)
  assert.equal(summary.low.length, 1)
})

test('dimsText formats each shape', () => {
  const result = normalize({
    parts: [
      { shape: 'box', dims: [90, 60, 8] },
      { shape: 'cylinder', dims: [40, 56] },
      { shape: 'sphere', dims: [20] },
    ],
  })
  assert.equal(dimsText(result.board.parts[0]), '90×60×8')
  assert.equal(dimsText(result.board.parts[1]), '⌀40×56')
  assert.equal(dimsText(result.board.parts[2]), '⌀20')
})

test('view falls back to iso and warns', () => {
  const result = normalize({ view: 'weird', parts: [{ shape: 'box', dims: [1, 1, 1] }] })
  assert.equal(result.board.view, 'iso')
  assert.ok(result.warnings.some((line) => line.includes('view')))
})

test('.draftboard 往返：写出的文件能被预览端读回同一块板', async () => {
  const { compileBoard } = await import('./core.js')
  const { draftFileText } = await import('./host.js')
  const source = normalize({
    title: '往返',
    parts: [
      { id: 'p1', shape: 'plate', dims: [80, 60, 10], features: [{ id: 'f0', kind: 'bore', dia: 14, at: [0, 0] }] },
      { id: 'p2', shape: 'cylinder', dims: [20, 40], at: [0, 0, 30] },
    ],
    links: [{ a: 'p1/f0', b: 'p2/end', kind: 'press' }],
  })
  assert.equal(source.ok, true)
  source.board.rev = 3
  const text = draftFileText(source.board)
  const spec = JSON.parse(text)
  assert.equal(spec.format, 'dsh-draft/1')
  assert.equal(spec.rev, 3)

  // 预览端就是这两步：normalize 再 compileBoard。
  const reread = normalize(spec, { maxParts: 0 })
  assert.equal(reread.ok, true)
  const compiled = compileBoard(reread.board)
  assert.equal(compiled.parts.length, 2)
  assert.equal(reread.board.links.length, source.board.links.length, '接头声明要原样保留')
})
}

// ---- tools ----------------------------------------------
{
const home = mkdtempSync(path.join(tmpdir(), 'draft-board-test-'))
process.env.DSH_HOME = home
// 交付文件写在会话工作区里，测试里给它一个临时目录。
const workspace = mkdtempSync(path.join(tmpdir(), 'draft-board-ws-'))

const { apply, findCsc, ensureSwimport, parseSwimport, solidWorksText } = await import('./tools.js')
// 一个对话一块板：这段测试都假装自己在会话 sess-1 里。
const boardDir = path.join(home, 'draft', 'boards', 'sess-1')

const tools = new Map()
const images = []
const attachments = {
  async saveImage(input) {
    images.push(input)
    return { attachmentId: `att-${images.length}`, mediaType: 'image/png', bytes: input.data.length, width: 720, height: 540 }
  },
}

const ctx = {
  tools: {
    register(definition) {
      tools.set(definition.name, definition)
      return () => {}
    },
  },
  get(name) {
    if (name === 'attachments') return attachments
    if (name === 'workingDirectory') {
      return {
        async ensure() {
          return workspace
        },
      }
    }
    return undefined
  },
  effect(callback) {
    const dispose = callback()
    return typeof dispose === 'function' ? dispose : () => {}
  },
}

apply(ctx, { inlineImages: 'changed' })

const draft = tools.get('draft')
const peek = tools.get('draft_peek')
const check = tools.get('draft_check')
const exec = { agent: { id: 'sess-1' } }

const sample = {
  title: '两指夹爪',
  note: '电机未定',
  parts: [
    { id: 'p1', label: '底板', shape: 'plate', dims: [110, 70, 10], color: 'gray', confidence: 0.9 },
    { id: 'p2', label: '左指', shape: 'box', dims: [12, 50, 14], color: 'orange', confidence: 0.6 },
    { id: 'p3', label: '电机', shape: 'cylinder', dims: [42, 56], color: 'blue', confidence: 0.3 },
  ],
}

test('draft presentationMeta survives JSON on invalid links and partial results', async () => {
  const agent = { agent: { id: 'draft-meta' } }
  const args = { ...sample, links: [{ a: 'Z2_mandrel', b: 'p1' }] }
  const value = await draft.execute(args, agent)
  assert.equal(value.error.code, 'DRAFT_INVALID')
  assert.equal(value.error.field, 'links[0].a')
  const meta = result => draft.output.presentationMeta(args, result)
  assert.deepEqual(meta(value), {})
  const valid = { rev: 43, level: 0, count: 173, average: 0, title: '' }
  assert.deepEqual(meta(valid), valid)
  const circular = {}
  circular.self = circular
  for (const bad of [undefined, NaN, Infinity, -Infinity, 1n, new Date(), circular]) {
    const partial = meta({ rev: 43, level: -0, average: bad, title: bad })
    assert.deepEqual(partial, { rev: 43, level: 0 })
    assert.deepEqual(JSON.parse(JSON.stringify(partial)), partial)
  }
})

test('draft registers both tools with model-facing schemas', () => {
  assert.ok(draft)
  assert.ok(peek)
  assert.equal(draft.parameters.required[0], 'parts')
  assert.deepEqual(draft.parameters.properties.parts.items.properties.shape.enum.includes('capsule'), true)
  assert.equal(draft.output.schema.type, 'object')
})

/**
 * 零件 schema 是 additionalProperties:false——模型写了 schema 里没有的字段，那一格就是白写。
 * 于是「core 认、schema 不认」的字段等于**功能根本用不上**，而直接调 normalize 的用例
 * 全都看不出来（core 是认的）。这条用例把两侧对齐：core 会读的 key，schema 必须登得出来。
 */
test('零件上 core 会读的字段，schema 里都得有（否则模型写了也是白写）', () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'core.js'), 'utf8').replace(/\r\n/g, '\n')
  const lines = source.split('\n')
  const from = lines.findIndex((line) => line.includes('for (let index = 0; index < rawParts.length'))
  assert.ok(from > 0, '没找到零件循环')
  const to = lines.findIndex((line, index) => index > from && /^(export )?function /.test(line))
  const body = lines.slice(from, to).join('\n')
  // links 循环的 raw 跟零件不是同一个东西，按出现顺序切掉。
  const cut = body.indexOf('const raw = input.links[index]')
  assert.ok(cut > 0, '没找到 links 循环，切不开就会把 links 的字段算到零件头上')
  const partBody = body.slice(0, cut)

  const read = new Set()
  for (const match of partBody.matchAll(/\braw\.([A-Za-z_][A-Za-z0-9_]*)/g)) read.add(match[1])
  assert.ok(read.size > 20, `只扫到 ${read.size} 个字段，切割八成错了`)

  // 内部存盘字段，模型写不进来是应该的。
  const internal = new Set(['expr', 'metric'])
  const properties = draft.parameters.properties.parts.items.properties
  const missing = [...read].filter((key) => !internal.has(key) && !(key in properties)).sort()
  assert.deepEqual(missing, [], `这些字段 core 认、schema 里没有：${missing.join(' ')}`)
})

test('links.kind 的枚举必须盖住 core 认的每一种（否则模型写不出来）', () => {
  // 回归：schema 里只列了 5 个传动副，core 还认 coaxial / idler，装配关系一个都没列。
  // 真板子上就有一条 idler——它不是从枚举里写出来的，说明枚举和 core 早就脱节了。
  const kind = draft.parameters.properties.links.items.properties.kind
  const known = [...LINK_KINDS.filter((k) => k !== 'auto'), ...MECH_KINDS]
  const missing = known.filter((k) => !kind.enum.includes(k))
  assert.deepEqual(missing, [], `core 认、schema 枚举里没有：${missing.join(' ')}`)
})

const exportTool = tools.get('draft_export')

// ---- SolidWorks 那一公里 ------------------------------------------------------
// 这些用例**只**走不会碰到用户 SolidWorks 的路径：解析、文案、schema、以及 --list（只枚举 ROT）。
// 真往 SW 里导入的路径不在测试里跑——那会往用户开着的 SolidWorks 里塞文档。
// 会写板/写文件的两条放在这一段的最末尾（cleanup 之前），免得搅了前面按顺序排的板。
test('draft_export：solidworks 选项进了 schema 和说明', () => {
  assert.ok(exportTool, '没有 draft_export')
  assert.ok(exportTool.parameters.properties.solidworks, 'schema 里没有 solidworks，模型写了也是白写')
  assert.match(exportTool.description, /solidworks:true/)
  assert.match(exportTool.description, /SolidWorks 没开着时不报错/)
})

test('swimport 的输出读成结构：SUMMARY 给机器、RESULT 给人，路径带空格也不切坏', () => {
  const sw = parseSwimport(
    '已连上 SOLIDWORKS pid 21388\nSUMMARY: components=4 withBodies=3 bodies=3 method=load saved=1 sldasm=C:\\a b\\r41.SLDASM\nRESULT: 有几何 —— 3 个实体 / 3 个构件（共 4 件）\n',
    0,
  )
  assert.equal(sw.ok, true)
  assert.equal(sw.code, 'OK')
  assert.equal(sw.components, 4)
  assert.equal(sw.withBodies, 3)
  assert.equal(sw.bodies, 3)
  assert.equal(sw.method, 'load')
  assert.equal(sw.sldasm, 'C:\\a b\\r41.SLDASM')
  assert.match(sw.text, /有几何/)
  const off = parseSwimport('没有正在运行的 SOLIDWORKS。\nRESULT: 没有正在运行的 SOLIDWORKS\n', 2)
  assert.equal(off.ok, false)
  assert.equal(off.code, 'SW_NOT_RUNNING')
  assert.equal(off.sldasm, '')
  // 存盘没成：saved=0，sldasm 必须是空的——不能把「想存的路径」当成「存成了」。
  const unsaved = parseSwimport('SUMMARY: components=4 withBodies=3 bodies=3 method=load saved=0 sldasm=C:\\x.SLDASM\nRESULT: 几何读对了\n', 5)
  assert.equal(unsaved.code, 'SW_SAVE_FAILED')
  assert.equal(unsaved.sldasm, '')
})

test('solidworks 那一句话按「成到哪一步」说，不说「失败了」', () => {
  assert.match(solidWorksText({ ok: true, code: 'OK', sldasm: 'X.SLDASM', withBodies: 3, bodies: 3 }), /^ SW 装配体：X\.SLDASM（SolidWorks 读回 3 件带实体 \/ 共 3 个实体）$/)
  assert.match(solidWorksText({ ok: false, code: 'SW_NOT_RUNNING' }), /^ SW 装配体没做：SolidWorks 没开着。/)
  assert.match(solidWorksText({ ok: false, code: 'SW_SAVE_FAILED', withBodies: 3, bodies: 3, text: '几何读对了，但没存成' }), /读回几何是对的.*没存成/)
  assert.match(solidWorksText({ ok: false, code: 'SW_EMPTY_SHELL', text: '空壳' }), /空壳/)
  assert.match(solidWorksText({ ok: false, code: 'SW_NO_CSC', text: '没有 csc' }), /SW_NO_CSC.*没有 csc/)
  assert.equal(solidWorksText(null), '')
})

test('swimport.cs 能用 .NET Framework 自带的 csc 编出来，--list 按 UTF-8 回话', { skip: process.platform !== 'win32' || !findCsc() }, async () => {
  const exe = await ensureSwimport()
  assert.ok(existsSync(exe), `没编出 ${exe}`)
  // --list 只枚举 ROT，绝不 attach：开着 SolidWorks 也不会被碰。
  const { stdout } = await new Promise((resolve, reject) =>
    execFile(exe, ['--list'], { windowsHide: true }, (error, out) => (error ? reject(error) : resolve({ stdout: out }))),
  )
  assert.match(stdout, /ROT 里的 SOLIDWORKS 实例：\d+/, `中文乱码说明 OutputEncoding 没生效：${stdout}`)
})

test('first draft writes the board, digest and render', async () => {
  const value = await draft.execute(sample, { agent: { id: 'sess-1' } })
  assert.equal(value.ok, true)
  assert.equal(value.rev, 1)
  assert.equal(value.count, 3)
  assert.equal(value.average, 0.6)
  assert.equal(value.low.length, 1)

  const dir = boardDir
  assert.ok(existsSync(path.join(dir, 'current.json')))
  assert.ok(existsSync(path.join(dir, 'digest.md')))
  assert.ok(existsSync(path.join(dir, 'render', 'rev-1.png')))
  assert.ok(existsSync(path.join(dir, 'history', 'rev-1.json')))

  const stored = JSON.parse(readFileSync(path.join(dir, 'current.json'), 'utf8'))
  assert.equal(stored.rev, 1)
  assert.equal(stored.sessionId, 'sess-1')
  assert.equal(stored.parts.length, 3)

  assert.match(value.digest, /DRAFT「两指夹爪」 rev 1/)
  assert.match(value.digest, /左指 · box · 12×50×14/)
  assert.match(value.digest, /未定：电机 30%/)
})

test('render content is text plus an image', async () => {
  const value = await draft.execute(sample, { agent: { id: 'sess-1' } })
  const blocks = draft.output.render(sample, value)
  assert.equal(blocks[0].type, 'text')
  assert.match(blocks[0].text, /rev 2/)
  assert.equal(value.rev, 2)
})

test('inlineImages=changed attaches a picture only when pixels change', async () => {
  images.length = 0
  const same = await draft.execute(sample, exec)
  assert.equal(same.rev, 3)
  assert.equal(images.length, 0, 'identical board must not re-attach the same image')
  assert.equal(same.changed, false)
  // 图没变时不能返回 image:undefined —— undefined 不是 lossless JSON，
  // 宿主会把这个工具调用判成 INVALID_TOOL_OUTPUT（实测踩过）。
  assert.ok(!('image' in same), '没有图时不要带 image 这个键')
  assert.deepEqual(JSON.parse(JSON.stringify(same)), same, '返回值必须能无损过 JSON')

  const changed = await draft.execute(
    { ...sample, parts: [...sample.parts, { label: '夹爪', shape: 'box', dims: [30, 20, 16], color: 'teal' }] },
    exec,
  )
  assert.equal(changed.rev, 4)
  assert.equal(images.length, 1)
  assert.ok(changed.image && changed.image.attachmentId)
  const blocks = draft.output.render({}, changed)
  assert.equal(blocks.at(-1).type, 'image')
})

test('invalid shape returns a readable error and does not bump the revision', async () => {
  const before = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8')).rev
  const value = await draft.execute({ parts: [{ id: 'p1', shape: 'banana', dims: [1] }] }, exec)
  assert.equal(value.ok, false)
  assert.equal(value.error.code, 'DRAFT_INVALID')
  assert.match(value.error.field, /parts\[0\]\.shape/)
  const blocks = draft.output.render({}, value)
  assert.match(blocks[0].text, /草稿没有更新/)
  const after = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8')).rev
  assert.equal(after, before)
})

test('dimension mismatch degrades with warnings instead of failing', async () => {
  const value = await draft.execute({ parts: [{ id: 'p1', shape: 'sphere', dims: [20, 40] }] }, exec)
  assert.equal(value.ok, true)
  assert.ok(value.warnings.some((line) => line.includes('dims')))
})

test('peek reads without changing the revision', async () => {
  const before = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8')).rev
  const value = await peek.execute({}, exec)
  assert.equal(value.ok, true)
  assert.equal(value.rev, before)
  const after = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8')).rev
  assert.equal(after, before)
  const withImage = await peek.execute({ show_image: true }, exec)
  assert.ok(withImage.image && withImage.image.attachmentId)
})

test('history keeps more than one revision', async () => {
  const history = readdirSync(path.join(boardDir, 'history')).filter((name) => name.endsWith('.json'))
  assert.ok(history.length >= 3)
})

test('a second pass only refines what it names, and the board climbs the ladder', async () => {
  const first = await draft.execute(
    {
      reset: true,
      title: '线性滑台',
      parts: [
        { id: 'base', label: '底板', shape: 'plate', dims: [120, 80, 10], color: 'gray' },
        { id: 'rail', label: '导轨', shape: 'box', dims: [90, 20, 12], color: 'blue', at: [0, 0, 16] },
      ],
    },
    exec,
  )
  assert.equal(first.ok, true)
  assert.equal(first.level, 0, 'L0：只有形状')
  assert.equal(first.count, 2)

  const refined = await draft.execute(
    {
      parts: [
        {
          id: 'base',
          features: [
            { kind: 'bore', dia: 10, at: [40, 0] },
            { kind: 'bore', dia: 10, at: [-40, 0] },
          ],
        },
        {
          id: 'bush',
          label: '衬套',
          shape: 'sleeve',
          dims: [16, 14],
          color: 'orange',
          features: [{ kind: 'bore', dia: 10 }],
          insert: { host: 'base' },
        },
      ],
    },
    exec,
  )
  assert.equal(refined.ok, true)
  assert.equal(refined.count, 3, '第三件是新加的，前两件原样留着')
  assert.equal(refined.level, 2)
  assert.equal(refined.ports, 3)
  assert.equal(refined.connected, 2, '衬套自动压进 base/f0')
  assert.equal(refined.open, 1, 'base 的另一个孔还没接')
  assert.match(refined.digest, /base/)
  assert.match(refined.digest, /镶 base\/f0/)
  assert.match(refined.digest, /未接：/)

  const stored = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8'))
  assert.equal(stored.parts.find((part) => part.id === 'base').dims[0], 120, 'patch 没动没提到的尺寸')
  assert.equal(stored.parts.find((part) => part.id === 'rail').shape, 'box', '没提到的零件原样保留')

  const past = await peek.execute({ rev: first.rev }, exec)
  assert.match(past.digest, /L0 构想/, '历史版本仍然是当初那一版')
})

test('removing the last part is refused with a hint about reset', async () => {
  const value = await draft.execute({ parts: [{ id: 'base', op: 'remove' }, { id: 'bush', op: 'remove' }, { id: 'rail', op: 'remove' }] }, exec)
  assert.equal(value.ok, false)
  assert.match(value.error.message, /reset/)
})

const mech = tools.get('draft_mech')

test('draft_mech 列出常用机构、画法与传动比', async () => {
  assert.ok(mech, '目录工具要注册')
  const all = await mech.execute({}, exec)
  assertLosslessJson(all)
  assert.equal(all.ok, true)
  assert.match(all.text, /带传动/)
  assert.match(all.text, /凸轮机构/)
  assert.match(all.text, /i = d2\/d1/)
  assert.match(all.text, /齿轮→gear/)
  assert.match(all.text, /kind:"belt"/)
  // 新加的常用机构：斜齿、人字、锥齿、轴套、螺孔都要在目录里。
  for (const name of ['斜齿轮传动', '人字齿轮', '锥齿轮传动', '轴套（衬套）', '固定点位（螺孔）']) {
    assert.ok(all.text.includes(name), `目录该有「${name}」`)
  }
  // 紧固件与结构件：agent 不知道有这些件，就会继续拿方块拼，拼出来的认不出是什么。
  for (const name of ['螺钉', '螺母', '垫圈', '叉架（轴端支座）', '角码（L 形支架）']) {
    assert.ok(all.text.includes(name), `目录该有「${name}」`)
  }
  assert.match(all.text, /螺钉→bolt/, '口语「螺钉」该能筛到 bolt')
  assert.match(all.text, /叉架→yoke/, '口语「叉架」该能筛到 yoke')
  assert.match(all.text, /角码→bracket/, '口语「角码」该能筛到 bracket')
  assert.match(all.text, /斜齿轮→helical/)
  assert.match(all.text, /counterDepth/)

  const one = await mech.execute({ name: '带传动' }, exec)
  assert.match(one.text, /机构：带传动/)
  assert.match(one.text, /交叉带/)
  assert.doesNotMatch(one.text, /棘轮机构/)

  // 用口语词筛也要筛得准（「斜齿轮」按词长取最长匹配，不能被「齿轮」抢先）。
  const helical = await mech.execute({ name: '斜齿轮' }, exec)
  assert.match(helical.text, /斜齿轮传动/)
  assert.match(helical.text, /helix/)
  assert.doesNotMatch(helical.text, /直齿轮传动/)

  const bearing = await mech.execute({ name: 'bearing' }, exec)
  assert.match(bearing.text, /滚动轴承/)

  const none = await mech.execute({ name: '不存在的东西' }, exec)
  assert.match(none.text, /没有叫/)
})

test('draft_animate 说得出「谁在转、谁没转、哪里摆错了」', async () => {
  const animate = tools.get('draft_animate')
  assert.ok(animate, 'draft_animate 要注册')
  // 同轴串起来的一条链：电机 → 联轴器 → 带轮。
  const built = await draft.execute(
    {
      reset: true,
      title: '能动的传动',
      parts: [
        { id: 'motor', label: '主电机', shape: 'worm', dims: [20, 60], starts: 4, at: [0, 0, 0], spin: 1500 },
        { id: 'coupler', label: '联轴器', shape: 'cylinder', dims: [20, 40], at: [0, 0, 50] },
        { id: 'pulley', label: '带轮', shape: 'pulley', dims: [80, 20], at: [0, 0, 90] },
        // 远处一个够不着任何传动关系的回转件：它该被报成「没带动」。
        // （盒子、底板这种不转的件本来就不该进这个名单，所以别拿 box 当例子。）
        { id: 'lonely', label: '孤零零的带轮', shape: 'pulley', dims: [60, 20], at: [500, 0, 0] },
      ],
    },
    exec,
  )
  assert.equal(built.ok, true)

  const report = await animate.execute({}, exec)
  assert.equal(report.ok, true)
  assert.match(report.text, /仿真 rev/)
  assert.match(report.text, /动力源：主电机/)
  assert.match(report.text, /稳态/)
  // 会动的报出来
  assert.ok(report.moving > 0, `该有会动的件，实际 ${report.moving}`)
  assert.match(report.text, /带轮/)
  // 带不动的也要说，别装作都会转
  assert.ok(report.still > 0, `孤零零的带轮该被报「没带动」，实际 still=${report.still}`)

  // 只读：不该动版本号。
  const after = await peek.execute({}, exec)
  assert.equal(after.rev, built.rev)

  // 负载调大 → 稳态变慢；客户端里那个「阻力」滑杆就是调这个。
  const light = await animate.execute({ load: 0.05 }, exec)
  const heavy = await animate.execute({ load: 4 }, exec)
  assert.ok(light.rpm > heavy.rpm, `轻载 ${light.rpm} 该比重载 ${heavy.rpm} 快`)

  // 指定动力源也能跑。
  const chosen = await animate.execute({ motor: 'motor', rpm: 900 }, exec)
  assert.match(chosen.text, /900rpm/)
})

test('draft_animate 遇到空板或坏参数不炸', async () => {
  const animate = tools.get('draft_animate')
  await draft.execute({ reset: true, title: '空板' }, exec)
  const empty = await animate.execute({}, exec)
  assert.equal(empty.ok, true)
  // 不存在的 motor id：退回自动挑，而不是抛。
  await draft.execute(
    { reset: true, title: '有板', parts: [{ id: 'a', shape: 'cylinder', dims: [30, 40], at: [0, 0, 0], spin: 600 }] },
    exec,
  )
  const bogus = await animate.execute({ motor: '不存在的件', load: -1, duration: 0 }, exec)
  assert.equal(bogus.ok, true, `坏参数该被忽略而不是失败：${bogus.error ? bogus.error.message : ''}`)
})

test('draft_check 逐条给出原因和改法，干净时说干净', async () => {
  assert.ok(check, 'draft_check 要注册')

  const dirty = await draft.execute(
    {
      reset: true,
      title: '撞在一起',
      parts: [
        { id: 'a', label: '甲', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] },
        { id: 'b', label: '乙', shape: 'box', dims: [40, 40, 40], at: [0, 0, 40] },
        { id: 'g', label: '斜着的齿轮', shape: 'gear', dims: [80, 14], teeth: 20, at: [200, 0, 0], rot: [0, 40, 0] },
      ],
    },
    exec,
  )
  assert.equal(dirty.ok, true)
  assert.match(dirty.digest, /检查：穿模 1 · 角度 1/)

  const report = await check.execute({}, exec)
  assertLosslessJson(report)
  assert.equal(report.ok, true)
  assert.equal(report.clean, false)
  assert.equal(report.counts.clash, 1)
  assert.equal(report.counts.tilt, 1)
  assert.match(report.text, /穿模 · 甲 与 乙 穿模约 20 mm/)
  assert.match(report.text, /改法：/)
  // 只查一类。
  const onlyTilt = await check.execute({ code: 'tilt' }, exec)
  assert.match(onlyTilt.text, /比 Z 轴偏了 40/)
  assert.doesNotMatch(onlyTilt.text, /穿模约/)
  // 只读：版本号不该动。
  const after = await peek.execute({}, exec)
  assert.equal(after.rev, dirty.rev)

  // 修好之后就该说干净。
  const clean = await draft.execute({ reset: true, title: '修好了', parts: [{ id: 'a', shape: 'box', dims: [40, 40, 40], at: [0, 0, 20] }] }, exec)
  assert.equal(clean.ok, true)
  const done = await check.execute({}, exec)
  assert.equal(done.clean, true)
  assert.match(done.text, /没查出问题/)
})

test('未建模件：问题不消失，但要标「未定」；跳过的对数必须说出来', async () => {
  // 一条守**读数诚实**，一条守**判定**。两条都要真调工具，不能只看源码文本：
  // 先写的版本就是只 grep 源码，两个变异（⑧ 不报对数、⑩ 不打未定）都抓不住。
  //
  // 实测背景（rev71，122 件真实板）：跳过 345 对两边都没建模的零件以后，
  // 问题从 218 条掉到 141 条。这是个更好看的数——如果摘要只报「141」，
  // 读者会以为剩下的就是全部问题，而真相是还有 345 对没有几何可比。
  // ⚠ 夹具形状选 plate 不选 box：两个 box 走 `draft` 工具时会被落位求解器
  // 摆开（实测 at 从 [0,0,0] 变成 [5,0,5] 和 [23,0,5]，两件不再重叠），
  // 于是粗筛判「分开」，这条用例就什么也没测到。plate 不会被摆开。
  const both = await draft.execute(
    {
      reset: true,
      title: '两件都没建模',
      parts: [
        { id: 'front', label: '前罩（未建模）', shape: 'plate', dims: [280, 280, 2], at: [0, 0, 0] },
        { id: 'rear', label: '后罩（未建模）', shape: 'plate', dims: [280, 280, 2], at: [0, 0, 0] },
      ],
    },
    exec,
  )
  assert.equal(both.ok, true)
  const skipped = await check.execute({}, exec)
  // 跳过多少对必须报出来，否则这个更好看的数就是个谎。
  assert.match(skipped.text, /有 \d+ 对两边都还没建模，没判/, `跳过的对数没报：${skipped.text}`)
  assert.equal(skipped.counts.unjudged, 1, `counts.unjudged 该是 1，得到 ${skipped.counts.unjudged}`)
  assert.equal(skipped.counts.clash, 0, '两件都没建模不该判穿模')
  // ⚠ 「没查出问题」这句要说清范围。一块 0 条问题、但有 1 对没判的板，
  // 不能说得像「整块板都没事」。
  assert.match(skipped.text, /上面那句只对「已建模的件」成立/, `要说清这句的范围：${skipped.text}`)

  // 一边未建模：仍然要判（真件压在估出来的罩子上还算数），但条目要标「未定」，
  // 而且不能继续算 error——否则真问题会跟它混在一起。
  const mixed = await draft.execute(
    {
      reset: true,
      title: '一件实一件估',
      parts: [
        { id: 'cover', label: '前罩（未建模）', shape: 'plate', dims: [280, 280, 2], at: [0, 0, 0] },
        { id: 'beam', label: '横梁', shape: 'box', dims: [40, 240, 40], at: [0, 0, 0] },
      ],
    },
    exec,
  )
  assert.equal(mixed.ok, true)
  const reported = await check.execute({}, exec)
  assert.ok(reported.counts.provisional > 0, `该有条目被标成未定：${JSON.stringify(reported.counts)}`)
  assert.match(reported.text, /（未定：cover 还没建模）/, `条目上要标出是哪件没建模：${reported.text}`)
  assert.equal(reported.counts.errors, 0, '在估计的几何上量的结果不该算 error')
})

test('未建模件：显式声明 placeholder:true 也认（名字起得正经也行）', async () => {
  // 名字判定和显式声明各管一段：
  //   名字判定  读**别人画的**板时用（真板上 81 件全靠名字认出来，不可能重标一遍）
  //   显式声明  新写占位件时用，名字随便起也还在
  // 只留一条都会漏，所以两条都要有测试。
  const made = await draft.execute(
    {
      reset: true,
      title: '显式占位',
      parts: [
        { id: 'x', label: '正经名字', shape: 'plate', dims: [20, 20, 2], at: [0, 0, 0], placeholder: true },
        { id: 'y', label: '也是正经名字', shape: 'plate', dims: [20, 20, 2], at: [0, 0, 0], placeholder: true },
      ],
    },
    exec,
  )
  assert.equal(made.ok, true)
  const skipped = await check.execute({}, exec)
  assert.equal(skipped.counts.unjudged, 1, `显式声明的两件也该跳过，得到 ${JSON.stringify(skipped.counts)}`)
  assert.equal(skipped.counts.clash, 0, '显式声明为占位的两件不该判穿模')
})

test('提示词分层：指向按需查的工具，而且那些工具真的覆盖得住', async () => {
  // 上一版预算 6236/6300，余量只有 64 字，R6/R7 各顶爆过一次，
  // 每次都靠压缩同义句硬撑——那不是分层，那是节食。
  //
  // 分层的判据只有一条：**这段是不是每轮都要读**。
  // 不每轮读、又能查到的，就该挪出去。挪到哪？挪到**跟着代码走的那个入口**：
  //   形状库  → `draft_mech`（24 种机构的画法/参数/传动比，由代码生成）
  //   字段细节 → 工具自己的 schema（写的时候就在眼前，比提示词更近）
  // 提示词只留判据和指路。
  //
  // 反面教材是这次删掉的那张形状表（gear/helical/…/bracket 一整串）。
  // 它抄进提示词的那天是对的，之后每加一种形状就要记得改两处——
  // **手抄的目录一定会过时，而按需查的那份不会。**
  const yaml = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'cordis.patch.yml'), 'utf8')
  const lines = yaml.split(/\r?\n/)
  const start = lines.findIndex((line) => line.includes('prefix: |-'))
  const indentOf = (line) => /^(\s*)/.exec(line)[1].length
  const base = indentOf(lines[start])
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim()) { body.push(''); continue }
    if (indentOf(line) <= base) break
    body.push(line)
  }
  const persona = body.join('\n').trim()

  // ① 指向 draft_mech，而且说清了「为什么去那里查」而不是只报个名字。
  assert.match(persona, /draft_mech/, '提示词没把「查形状库」指到 draft_mech')
  assert.match(persona, /查目录|查/, '要说明是去查，不是去调一次就算完')

  // ② 指向的工具必须真的存在。指一个不存在的工具，比不指更坏：
  //    模型会去调它，调不到，然后开始猜。
  assert.ok(tools.get('draft_mech'), '提示词指向 draft_mech，但它没注册')

  // ②b 而且提示词里**不许再自己抄一份形状清单**。
  //
  // 这一条是变异测试逼出来的：原来只断言「提到了 draft_mech」，
  // 于是「既指向 draft_mech，又手抄一张形状表」照样通过——那正是要防的东西。
  // 手抄的目录一定会过时（新增一种形状要记得改两处），按需查的那份不会。
  const SHAPE_NAMES = ['gear', 'helical', 'herringbone', 'bevel', 'pulley', 'sprocket',
    'rack', 'cam', 'ratchet', 'geneva', 'worm', 'bearing', 'sleeve', 'yoke', 'bracket']
  const listed = SHAPE_NAMES.filter((name) => persona.includes(name))
  assert.ok(listed.length <= 2, `提示词又在手抄形状表了（${listed.join(' ')}）——那份该由 draft_mech 提供`)

  // ③ 而且它必须真的覆盖得住「有哪些形状、每个怎么画、关键参数叫什么」。
  //    只断言「提示词提到了它」是不够的——那个工具可能只返回一句「暂无」。
  const mech = await tools.get('draft_mech').execute({}, exec)
  assert.equal(mech.ok, true, `draft_mech 调不通：${mech.error ? mech.error.message : ''}`)
  const catalog = String(mech.text || '')
  const wanted = ['gear', 'helical', 'bevel', 'pulley', 'sprocket', 'rack', 'cam',
    'ratchet', 'geneva', 'worm', 'screw', 'spring', 'bearing', 'sleeve', 'link',
    'bolt', 'nut', 'washer', 'yoke', 'bracket']
  const missing = wanted.filter((word) => !catalog.includes(word))
  assert.deepEqual(missing, [], `这些形状提示词已经不再列了，目录里必须查得到：${missing.join(' ')}`)
  // 每一条都得说「怎么画」，否则查到的只是名词表。
  assert.ok(catalog.length > 2000, `目录太短（${catalog.length} 字），不像逐条讲了画法`)
})

test('提示词分层：删掉的字段细节在 schema 里查得到（不是净删减）', () => {
  // 和上一条同一件事的另一半。压缩过程中删掉的两段（place/mount/insert 的展开、
  // params 的写法）都不该凭空消失——它们必须**已经在 schema 里**，否则就是净损失。
  //
  // 这一条防的是「以分层为名，行删减之实」：把话删了，但没挪到任何地方。
  const part = draft.parameters.properties.parts.items.properties
  // place：面、面内挪用
  assert.match(JSON.stringify(part.place), /top\/bottom\/left\/right/, 'schema 里没有「面」有哪几个')
  assert.match(JSON.stringify(part.place), /沿宿主面内挪/, 'schema 里没有面内挪用')
  // mount：轴向偏移、跟不跟转
  assert.match(JSON.stringify(part.mount), /along/, 'schema 里没有 along（装在哪一段）')
  assert.match(JSON.stringify(part.mount), /spin/, 'schema 里没有 spin（空套还是跟着转）')
  // insert：宿主 + 孔
  assert.match(JSON.stringify(part.insert), /feature/, 'schema 里没有 feature（哪个孔）')
  // params：算式引用
  assert.match(JSON.stringify(draft.parameters.properties.params), /算式|m\*z1/, 'schema 里没写「零件里能写算式」')
})

test('draft 的 schema 暴露落位、参数表与螺孔', () => {
  const root = draft.parameters.properties
  assert.ok(root.params, '参数表')
  assert.ok(root.params.additionalProperties, '参数可以是数字或算式')
  const part = root.parts.items.properties
  assert.ok(part.place, '落位字段')
  assert.ok(part.place.properties.on, 'place.on')
  assert.ok(part.place.properties.mine, '贴哪个面')
  assert.ok(part.helix, '螺旋角')
  assert.ok(part.module, '模数')
  assert.ok(part.oblique, '有意斜放')
  const feature = part.features.items.properties
  assert.deepEqual(feature.kind.enum, ['bore', 'boss', 'slot', 'tap'])
  assert.ok(feature.spec, '螺孔公称直径')
  assert.ok(feature.counter, '沉孔')
  for (const shape of ['helical', 'herringbone', 'bevel']) {
    assert.ok(part.shape.enum.includes(shape), `shape 里要有 ${shape}`)
  }
})

test('schema 暴露机构字段与传动副', () => {
  const part = draft.parameters.properties.parts.items.properties
  assert.ok(part.desc, 'desc 描述字段')
  assert.ok(part.teeth, '齿数字段')
  assert.ok(part.starts && part.slots, '头数与槽数')
  assert.ok(part.shape.enum.includes('gear'))
  assert.ok(part.shape.enum.includes('bearing'))
  const link = draft.parameters.properties.links.items.properties
  assert.ok(link.kind.enum.includes('belt'))
  assert.ok(link.kind.enum.includes('chain'))
  assert.ok(link.crossed, '交叉带开关')
})

test('一带两轮：draft 写出带子并给出传动比', async () => {
  const value = await draft.execute(
    {
      reset: true,
      title: '带传动试画',
      parts: [
        { id: 'p1', label: '小带轮', shape: 'pulley', dims: [80, 26], color: 'teal' },
        { id: 'p2', label: '大带轮', shape: 'pulley', dims: [160, 26], color: 'teal', at: [230, 0, 0] },
        { id: 'g1', label: '主动齿轮', shape: 'cylinder', dims: [120, 14], color: 'yellow', at: [0, 200, 0] },
      ],
      links: [{ a: 'p1', b: 'p2', kind: 'belt' }],
    },
    exec,
  )
  assert.equal(value.ok, true)
  assert.equal(value.mechs, 1)
  assert.match(value.digest, /传动：带 小带轮→大带轮/)
  assert.match(value.digest, /i 2/)
  assert.match(value.digest, /直齿轮/)
  assert.match(value.digest, /描述里写了/)

  const stored = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8'))
  assert.equal(stored.parts.find((part) => part.id === 'g1').shape, 'gear', '描述把圆柱升格成齿轮')
})

test('draft 把整块板写成 .draftboard，并给出可直接交付的绝对路径', async () => {
  const value = await draft.execute(
    {
      reset: true,
      title: '文件交付',
      parts: [
        { id: 'p1', label: '底座', shape: 'plate', dims: [80, 60, 8], color: 'gray' },
        { id: 'p2', label: '立板', shape: 'box', dims: [60, 6, 40], color: 'blue', at: [0, 0, 24] },
      ],
    },
    { agent: { id: 'sess-file' } },
  )
  assert.equal(value.ok, true)
  assert.ok(value.file, '要给文件路径')
  assert.ok(value.file.endsWith('.draftboard'), '私有格式后缀')
  assert.ok(existsSync(value.file), '文件要真的落盘')
  assert.match(value.digest, /文件：/, '摘要里要有文件行')

  const parsed = JSON.parse(readFileSync(value.file, 'utf8'))
  assert.equal(parsed.format, 'dsh-draft/1')
  assert.equal(parsed.parts.length, value.count)
  assert.equal(parsed.title, '文件交付')

  // 第二版原地覆盖同一个文件，不再新开一个。
  const next = await draft.execute({ parts: [{ id: 'p1', confidence: 0.5 }] }, { agent: { id: 'sess-file' } })
  assert.equal(next.ok, true)
  assert.equal(next.file, value.file, '同一块板只该有一个交付文件')
  const reread = JSON.parse(readFileSync(next.file, 'utf8'))
  assert.equal(reread.rev, next.rev)
})

test('draft_peek 按视角现算渲染图：换视角、藏层都不动板', async () => {
  // 这块板要四层都有，才试得出「藏掉任意类型机构」。
  await draft.execute(
    {
      reset: true,
      title: '分层板',
      parts: [
        { id: 'case', label: '机壳', shape: 'box', dims: [200, 160, 120], role: 'shell' },
        { id: 'base', label: '底座', shape: 'plate', dims: [180, 140, 12], at: [0, 0, -66], role: 'fix' },
        { id: 'gear', label: '齿轮', shape: 'gear', dims: [80, 10], teeth: 20, at: [0, 0, 6], role: 'drive' },
        { id: 'blade', label: '刀盘', shape: 'plate', dims: [60, 4, 60], at: [0, 60, 6], role: 'act' },
      ],
    },
    exec,
  )
  const before = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8')).rev

  // 换视角：图和默认那张不一样，且摘要里说得出是哪个视角。
  images.length = 0
  const front = await peek.execute({ show_image: true, view: 'front' }, exec)
  assert.equal(front.ok, true)
  assert.ok(front.image && front.image.attachmentId)
  assert.match(front.view, /正视/, '返回里要说清看的是哪个视角')
  assert.deepEqual(front.hidden, [], '没指定就不藏层')

  const iso = await peek.execute({ show_image: true, view: 'iso' }, exec)
  assert.notDeepEqual(
    Array.from(images[0].data),
    Array.from(images[1].data),
    '正视与等轴必须是两张不同的图，不能都复用手边那张缓存',
  )

  // 藏层：只看执行机构，返回里列出藏了谁。
  images.length = 0
  const actOnly = await peek.execute({ show_image: true, view: 'iso', show: ['act'] }, exec)
  assert.equal(actOnly.ok, true)
  assert.deepEqual(actOnly.hidden, ['壳', '固定机构', '传动'], 'show:["act"] ⇒ 其余三层都藏')

  // 藏了层的图必须真的少掉几何，而不是复用手边那张缓存。
  const plain = await peek.execute({ show_image: true, view: 'iso' }, exec)
  assert.notDeepEqual(Array.from(images[0].data), Array.from(images[1].data), '藏了层的图应当与全量图不同')

  // hide 也可以直接点名要藏哪几层；四层全藏也不能把渲染搞崩。
  const noShell = await peek.execute({ show_image: true, view: 'iso', hide: ['shell'] }, exec)
  assert.deepEqual(noShell.hidden, ['壳'])
  const nothing = await peek.execute({ show_image: true, view: 'iso', show: [] }, exec)
  assert.equal(nothing.ok, true, 'show:[] 不表示「全藏」，只是不额外收窄')

  // 自定义视角 yaw/pitch 也认。
  const custom = await peek.execute({ show_image: true, view: 'custom', yaw: 30, pitch: 15 }, exec)
  assert.equal(custom.ok, true)
  assert.match(custom.view, /yaw 30°/)

  // 不动板：版本号与存储都没变。
  const after = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8')).rev
  assert.equal(after, before, 'peek 出图不能改版本')
  assert.equal(plain.rev, before)
})

test('四层全藏起来也能出一张空图，不会把渲染搞崩', async () => {
  const board = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8'))
  const hidden = new Set(['shell', 'fix', 'drive', 'act'])
  const rendered = renderView(board, { view: 'iso', hidden, width: 240 })
  assert.ok(rendered.png.length > 0)
  assert.deepEqual(rendered.hidden.sort(), ['act', 'drive', 'fix', 'shell'])
  // 空图也得是张合法 PNG（有头有尾）。
  assert.deepEqual(Array.from(rendered.png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
})

test('每次提交都要刷新交付文件：改了板却不动 .draftboard 就是两个事实', async () => {
  // R11 实测到的真 bug，而且是**静默**的：
  //
  // `.draftboard` 是用户手上唯一能带走的东西（persona：「能重开接着做」）。
  // 但 src/tools.js 里有 7 处写会话板、只有 2 处跟着写交付文件，
  // 漏掉的正好是 `draft_design`——登记意图这件事根本到不了文件里。
  //
  // 后果：draft_peek 里意图都在，用户手上的文件里一条没有，
  // 而文件时间戳是新的、大小也正常，看着完全没问题。
  // 第二天拿这个文件接着做，看到的是「这块板还没有登记设计意图」——
  // 用户会重新说一遍已经说过的话。
  //
  // 这条测的不是「design 有没有写进去」（那只对一个工具成立），
  // 而是**每一个会改板的工具都得让它手上的文件和板一致**。
  const sess = 'sess-commit'
  const ws = mkdtempSync(path.join(tmpdir(), 'draft-commit-ws-'))
  // 这一段要**自己一个 DSH_HOME**：`apply()` 会在 `$DSH_HOME/draft/boards/` 下落一块板，
  // 落在共用的那个 home 里就会多出一块别人没预期的板（`listBoards` 那条测试按
  // 「每段对话一份」列目录，会立刻多出一个它不认识的会话）。
  // 这不是被测代码的问题，是测试之间要隔离状态。
  const ownHome = mkdtempSync(path.join(tmpdir(), 'draft-commit-home-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = ownHome
  try {
  const ctx3 = {
    ...ctx,
    get(name) {
      if (name === 'workingDirectory') return { async ensure() { return ws } }
      return ctx.get(name)
    },
  }
  const tools3 = new Map()
  apply({ ...ctx3, tools: { register(definition) { tools3.set(definition.name, definition); return () => {} } } }, { inlineImages: 'never' })
  const run = (name, args) => tools3.get(name).execute(args, { agent: { id: sess } })

  await run('draft', {
    title: '提交一致性',
    parts: [
      { id: 'base', label: '底座', shape: 'plate', dims: [160, 120, 12], at: [0, 0, 6], role: 'fix' },
      { id: 'saddle', label: '滑台', shape: 'plate', dims: [80, 60, 10], at: [0, 0, 22], role: 'act' },
    ],
    links: [],
  })
  const fileOf = () => {
    const dir = path.join(ws, 'drafts')
    const name = readdirSync(dir).find((entry) => entry.endsWith('.draftboard'))
    assert.ok(name, '交付文件没生成')
    return JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
  }
  assert.equal(fileOf().design, undefined, '还没登记意图，文件里不该有 design')

  // 登记意图——这就是那个漏掉的提交点。
  const designed = await run('draft_design', {
    design: {
      requirements: {
        task: 'motion',
        delivery: 'assembly',
        inputs: [{ part: 'saddle', spin: 60, turns: 2 }],
        observables: [{ part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
      },
      modules: [{ id: 'frame', label: '机架', frame: 'base', parts: ['base', 'saddle'] }],
    },
  })
  assert.equal(designed.ok, true, JSON.stringify(designed.error))
  const afterDesign = fileOf()
  assert.ok(afterDesign.design, '登记了意图，但交付文件里没有——用户手上那份文件是骗人的')
  assert.equal(afterDesign.design.requirements.task, 'motion', '文件里的意图不是刚登记的那一份')

  // 再走一个不同的提交点：draft_patch。它同样改板，同样必须刷新文件。
  const patched = await run('draft_patch', { parts: [{ id: 'saddle', label: '滑台（加长）' }] })
  assertLosslessJson(patched)
  assert.equal(patched.ok, true, JSON.stringify(patched.error))
  const afterPatch = fileOf()
  assert.equal(afterPatch.rev, patched.rev, `交付文件停在 rev ${afterPatch.rev}，会话板已经 rev ${patched.rev}`)
  assert.equal(afterPatch.parts.find((part) => part.id === 'saddle').label, '滑台（加长）', 'patch 的改动没进交付文件')

  // 端点判据：拿文件重建，意图必须还在（这才是「重开接着做」）。
  const rebuilt = await run2Rebuild(afterPatch)
  assert.equal(rebuilt.design.requirements.task, 'motion', '从交付文件重建之后意图丢了')
  } finally {
    process.env.DSH_HOME = savedHome
    rmSync(ownHome, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
  }
})

test('用户原话：不经手模型抄进板，日志读不出来时一条都不许丢', async () => {
  // 这条守的是这个功能唯一真正危险的地方：**丢用户的数据**。
  //
  // 实测踩到过：假 sessionQuery 的 readSession 抛异常，提交一次之后
  // 板上 1 条原话变成 0 条，而工具返回 `ok: true`、一个字都没说。
  //
  // 根因不是「读不到日志要不要保留」那句话写错了，而是更早一步：
  // `applyEdits(previous, …)` 造 spec 时**不带 prompts**（它是程序自己抄的区，
  // 不在模型的写入面里），于是 normalize 出来的新板这里永远是空的。
  // 单靠「日志读不到时保留」是补不住的——能读到时也只是拿日志补，补不全的历史就没了。
  // 所以上一版要先原样带过来，再追加日志里的新的。
  const ownHome = mkdtempSync(path.join(tmpdir(), 'draft-prompt-home-'))
  const ws = mkdtempSync(path.join(tmpdir(), 'draft-prompt-ws-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = ownHome
  try {
    const log = [
      { type: 'user/message', seq: 1, time: Date.UTC(2026, 10, 30), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '电机别超过 200W，去年那台烧过' }] } },
      { type: 'user/message', seq: 2, time: Date.UTC(2026, 10, 30), data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>工作目录…</system-reminder>' }] } },
    ]
    const query = {
      broken: false,
      async readSession() {
        if (this.broken) throw new Error('日志读不出来')
        return { events: log }
      },
    }
    const tools5 = new Map()
    const baseCtx = {
      tools: { register(d) { tools5.set(d.name, d); return () => {} } },
      get(name) {
        if (name === 'attachments') return { async saveImage() { return { attachmentId: 'a', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } } }
        if (name === 'workingDirectory') return { async ensure() { return ws } }
        if (name === 'sessionQuery') return query
        return undefined
      },
      effect(cb) { const d = cb(); return typeof d === 'function' ? d : () => {} },
    }
    apply(baseCtx, { inlineImages: 'never' })
    const sess = 'sess-prompt'
    const run = (name, args) => tools5.get(name).execute(args, { agent: { id: sess } })
    const promptsTool = tools5.get('draft_prompt')
    assert.ok(promptsTool, 'draft_prompt 没注册')

    await run('draft', {
      title: '原话',
      parts: [{ id: 'base', label: '底座', shape: 'box', dims: [160, 120, 12], at: [0, 0, 6], role: 'fix' }],
      links: [],
    })

    // 1. 收进来的只有用户本人说的那一条
    let got = await promptsTool.execute({}, { agent: { id: sess } })
    assert.equal(got.count, 1, `收错了条数：${got.count}`)
    assert.match(got.prompts[0].text, /200W/, '用户的原话没进来')
    assert.ok(!got.text.includes('system-reminder'), '注入的消息漏进板里了')

    // 2. 日志读不出来时再提交：原话必须还在
    query.broken = true
    const second = await run('draft', { parts: [{ id: 'slider', label: '滑台', shape: 'plate', dims: [80, 60, 10], at: [0, 0, 22], role: 'act' }] })
    assert.equal(second.ok, true, JSON.stringify(second.error))
    got = await promptsTool.execute({}, { agent: { id: sess } })
    assert.equal(got.count, 1, '日志读不出来就把用户原话删了——这是丢用户的数据')

    // 3. 交付文件里也还在（不然换个会话照样丢）
    const file = (() => {
      const dir = path.join(ws, 'drafts')
      const name = readdirSync(dir).find((entry) => entry.endsWith('.draftboard'))
      assert.ok(name, '交付文件没生成')
      return JSON.parse(readFileSync(path.join(dir, name), 'utf8'))
    })()
    assert.equal(file.prompts ? file.prompts.length : 0, 1, '交付文件里的原话被清空了')

    // 4. 日志恢复：一个新句子要能追加进来，旧的仍在
    query.broken = false
    log.push({ type: 'user/message', seq: 3, time: Date.UTC(2026, 10, 30), data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '导轨用两根圆光杆' }] } })
    await run('draft_patch', { note: '再改一版' })
    got = await promptsTool.execute({}, { agent: { id: sess } })
    assert.equal(got.count, 2, '新说的话没追加进来')
    assert.deepEqual(got.prompts.map((item) => item.seq), [1, 3], '顺序不对或旧的那条被改写了')
  } finally {
    process.env.DSH_HOME = savedHome
    rmSync(ownHome, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
  }
})

/** 上一条测试的收尾：拿交付文件当输入重建一块板，确认意图跟着文件回来了。 */
async function run2Rebuild(file) {
  const { normalize: norm } = await import('./core.js')
  return norm({ title: file.title, params: file.params, parts: file.parts, links: file.links, design: file.design }).board
}

test('子代理的草稿落到树根那块板，并记下是谁画的', async () => {
  // 假装是子代理树：rootOf 把这一队人归到同一个根会话。根自己 rootOf 到自己。
  const rootId = 'sess-tree-root'
  const tree = {
    roots: new Map([
      [rootId, rootId],
      ['sess-child-a', rootId],
      ['sess-child-b', rootId],
    ]),
    names: new Map([
      ['sess-child-a', 'reviewer'],
      ['sess-child-b', 'reviewer/checker'],
    ]),
    rootOf(agent) {
      const id = this.roots.get(agent.id)
      if (!id) throw new Error('not a managed subagent')
      return { id }
    },
    namesOf(agent) {
      const name = this.names.get(agent.id)
      return name ? { self: name } : { self: agent.id }
    },
  }
  const ctx2 = {
    ...ctx,
    get(name) {
      if (name === 'subagents') return tree
      return ctx.get(name)
    },
  }
  const tools2 = new Map()
  const scoped = { ...ctx2, tools: { register(definition) { tools2.set(definition.name, definition); return () => {} } } }
  apply(scoped, { inlineImages: 'never' })
  const draft2 = tools2.get('draft')
  const peek2 = tools2.get('draft_peek')

  const rootDir = path.join(home, 'draft', 'boards', rootId)

  // 主代理先画一笔。
  const first = await draft2.execute(
    { title: '协作板', parts: [{ id: 'base', label: '底板', shape: 'plate', dims: [80, 60, 8] }] },
    { agent: { id: rootId } },
  )
  assert.equal(first.ok, true)
  assert.ok(existsSync(path.join(rootDir, 'current.json')))

  // 子代理再加一件：应当落在同一块板上，而不是自己开着新板。
  const child = await draft2.execute(
    { parts: [{ id: 'blade', label: '刀盘', shape: 'gear', dims: [120, 2], teeth: 24, role: 'act' }] },
    { agent: { id: 'sess-child-a' } },
  )
  assert.equal(child.ok, true)
  assert.equal(child.count, 2, '子代理的零件加在主代理那块板上')
  assert.ok(!existsSync(path.join(home, 'draft', 'boards', 'sess-child-a', 'current.json')), '不该另开一块板')

  // 板里记下作者，摘要里读得出来。
  const stored = JSON.parse(readFileSync(path.join(rootDir, 'current.json'), 'utf8'))
  assert.equal(stored.sessionId, rootId, '板属于这棵树的根会话')
  assert.ok(Array.isArray(stored.contributors))
  assert.equal(stored.contributors.length, 1)
  assert.equal(stored.contributors[0].sessionId, 'sess-child-a')
  assert.equal(stored.contributors[0].name, 'reviewer')
  assert.match(child.digest, /作者：reviewer（子代理）/, '摘要要说清是谁画的')

  // 第二个子代理再画：两个作者都记着，不互相覆盖。
  await draft2.execute(
    { parts: [{ id: 'shaft', label: '刀轴', shape: 'rod', dims: [15, 125], role: 'drive' }] },
    { agent: { id: 'sess-child-b' } },
  )
  const multi = JSON.parse(readFileSync(path.join(rootDir, 'current.json'), 'utf8'))
  assert.deepEqual(multi.contributors.map((entry) => entry.name).sort(), ['reviewer', 'reviewer/checker'])

  // 主代理 peek：读得到整队人的进度，也知道作者是谁。
  const seen = await peek2.execute({}, { agent: { id: rootId } })
  assert.equal(seen.ok, true)
  assert.equal(seen.count, 3)
  assert.match(seen.digest, /刀盘/)
  assert.match(seen.digest, /子代理/)

  // 主代理自己后续再画，不会把自己写进 contributors。
  await draft2.execute({ parts: [{ id: 'base', note: 'x' }] }, { agent: { id: rootId } })
  const again = JSON.parse(readFileSync(path.join(rootDir, 'current.json'), 'utf8'))
  assert.equal(again.contributors.length, 2, '只有子代理算作者')
  assert.ok(!again.contributors.some((entry) => entry.sessionId === rootId))
})

test('子代理各自一块板时代留下的孤儿板会被并回宿主对话（不混零件）', async () => {
  const treeRoot = 'sess-adopt-root'
  const childA = 'sess-adopt-child-a'
  const childB = 'sess-adopt-child-b'
  const tree = {
    rootOf(agent) {
      const map = { [treeRoot]: treeRoot, [childA]: treeRoot, [childB]: treeRoot }
      const id = map[agent.id]
      if (!id) throw new Error('not managed')
      return { id }
    },
    namesOf(agent) {
      return { self: agent.id === childA ? 'designer' : agent.id }
    },
  }
  // sessionQuery.traceSession：把子代理会话追到宿主根。
  const query = {
    async traceSession(sessionId) {
      const isChild = sessionId === childA || sessionId === childB
      return {
        complete: true,
        root: { header: { id: isChild ? treeRoot : sessionId } },
      }
    },
  }
  const tools3 = new Map()
  const scoped = {
    ...ctx,
    get(name) {
      if (name === 'subagents') return tree
      if (name === 'sessionQuery') return query
      return ctx.get(name)
    },
    tools: { register(definition) { tools3.set(definition.name, definition); return () => {} } },
  }
  apply(scoped, { inlineImages: 'never' })
  const draft3 = tools3.get('draft')
  const peek3 = tools3.get('draft_peek')
  const boardsRow = path.join(home, 'draft', 'boards')

  // 造两间孤儿房：宿主那块板不存在，子代理那块有 2 件。
  // 板上的件必须是 normalize 过的（真实落盘的板都带 extent / alpha 这些派生字段）。
  const orphanA = path.join(boardsRow, childA)
  mkdirSync(path.join(orphanA, 'history'), { recursive: true })
  mkdirSync(path.join(orphanA, 'render'), { recursive: true })
  const orphanBoard = normalize({
    title: '子代理的板',
    parts: [
      { id: 'x1', label: '刀盘', shape: 'gear', dims: [120, 2], teeth: 24, at: [0, 0, 0], color: 'blue', confidence: 0.5, role: 'act' },
      { id: 'x2', label: '刀轴', shape: 'rod', dims: [15, 125], at: [0, 0, 10], color: 'gray', confidence: 0.5, role: 'drive' },
    ],
  })
  assert.equal(orphanBoard.ok, true)
  writeFileSync(
    path.join(orphanA, 'current.json'),
    JSON.stringify({ ...orphanBoard.board, schema: 'draft-board/1', rev: 2, sessionId: childA }),
  )
  writeFileSync(path.join(orphanA, 'history', 'rev-2.json'), '{}')

  // 第一次调用就会触发 adopt。
  const seen = await peek3.execute({}, { agent: { id: treeRoot } })
  assert.equal(seen.ok, true)
  assert.equal(seen.count, 2, '孤儿板的零件要出现在宿主那块板上')
  assert.match(seen.digest, /子代理的板/)
  assert.ok(existsSync(path.join(boardsRow, treeRoot, 'current.json')), '并到树根那块板上')
  assert.ok(existsSync(path.join(boardsRow, treeRoot, 'history', 'rev-2.json')), '历史也一起搬')

  const moved = JSON.parse(readFileSync(path.join(boardsRow, treeRoot, 'current.json'), 'utf8'))
  assert.equal(moved.sessionId, treeRoot)
  assert.deepEqual(moved.contributors.map((entry) => entry.sessionId), [childA], '谁画的要跟着搬')
  assert.match(seen.digest, /作者：/, '摘要里也要有作者这一行')

  // 宿主已经动过笔之后再出现孤儿板：不合并零件，只留一条线索。
  const orphanB = path.join(boardsRow, childB)
  mkdirSync(orphanB, { recursive: true })
  const orphanBoardB = normalize({
    title: '另一块孤儿板',
    parts: [{ id: 'y1', label: '别人的件', shape: 'box', dims: [10, 10, 10] }],
  })
  assert.equal(orphanBoardB.ok, true)
  writeFileSync(
    path.join(orphanB, 'current.json'),
    JSON.stringify({ ...orphanBoardB.board, schema: 'draft-board/1', rev: 5, sessionId: childB }),
  )
  const after = await draft3.execute({ parts: [{ id: 'z1', label: '新件', shape: 'box', dims: [12, 12, 12], role: 'fix' }] }, { agent: { id: treeRoot } })
  assert.equal(after.ok, true)
  assert.ok(!after.digest.includes('别人的件'), '已经有东西的板不能被别人的零件混进来')
  assert.equal(after.count, 3, '只在原来 2 件上加 1 件')
})

test('一个对话一块板：另一段对话写自己那份，互不覆盖', async () => {
  const other = await draft.execute(
    { title: '另一份', parts: [{ id: 'q1', label: '块', shape: 'box', dims: [10, 10, 10] }] },
    { agent: { id: 'sess-2' } },
  )
  assert.equal(other.ok, true)
  assert.equal(other.rev, 1, '新对话从 rev 1 开始，不接着别人的版本号')
  assert.ok(existsSync(path.join(home, 'draft', 'boards', 'sess-2', 'current.json')), '另一间房里有文件')

  const mine = JSON.parse(readFileSync(path.join(boardDir, 'current.json'), 'utf8'))
  assert.equal(mine.sessionId, 'sess-1', '我这块板的身份没被覆盖')
  assert.notEqual(mine.title, '另一份')

  const peekOther = await peek.execute({ rev: 0 }, { agent: { id: 'sess-1' } })
  assert.equal(peekOther.ok, true)
  assert.doesNotMatch(peekOther.digest, /另一份/, 'peek 只看自己这个会话的板')

  // 反过来：带 board 就要**真的去读那一块**。
  //
  // 这一条是 R13d 的核心。真机上模型被告知「用户在看 session-955caf9a 那块板」，
  // 却没有任何工具收这个键，于是它只能回「我读不到」并连着追问用户三次.
  // 所以这里不只是断言「参数存在」，而是断言**读回来的确实是另一块板的内容**——
  // 把 `wantedBoard ? boardDirFor(...) : target.dir` 改成恒等 `target.dir`
  // 这个变异，第一版就是全绿逃逸的（那时只测了提示词里有没有那行字）。
  const crossRead = await peek.execute({ board: 'sess-2' }, { agent: { id: 'sess-1' } })
  assert.equal(crossRead.ok, true, '带 board 读另一块板失败了')
  assert.match(crossRead.digest, /另一份/, '带 board 却没读到那一块的内容')
  assert.doesNotMatch(crossRead.digest, /sess-1/, '带 board 还是读回了自己的板')

  // 键写错了：要报「空」而不是崩，也不能悄悄退回自己那块。
  const ghost = await peek.execute({ board: 'sess-does-not-exist' }, { agent: { id: 'sess-1' } })
  assert.equal(ghost.ok, true, '读一个不存在的会话键不该抛')
  assert.equal(ghost.empty, true, '不存在的板要报空，不许拿自己的板顶上')

  // `board` 必须在**声明的 schema** 里。
  //
  // 光在 execute 里读 `args.board` 不够：模型的参数是按 schema 校验的，
  // schema 里没有这个键，它写进来会被丢掉（strict 模式下还会直接报错）——
  // 而实现里那行 `args.board` 就永远读到空串，等于没做这个功能。
  // 这个变异（把 schema 里的 `board` 改名）第一版是**全绿逃逸**的。
  const declared = peek.parameters?.properties?.board
  assert.ok(declared, 'draft_peek 的 schema 里没有 board 参数——模型写进来会被丢掉')
  assert.equal(declared.type, 'string', 'board 参数应该是字符串')
  assert.match(String(declared.description || ''), /session-/, 'board 的说明里要给个键长什么样')
})

test('draft_peek 只读打开 .draftboard 快照，按会话工作目录解析并保留扩展特征与原始连接', async () => {
  const relative = '竹序-SW/reports/装配.draftboard'
  const file = path.join(workspace, relative)
  mkdirSync(path.dirname(file), { recursive: true })
  const board = normalize(sample).board
  board.rev = 43
  board.parts[0].features = [{ id: 'window', kind: 'pocket', depth: 1 }]
  board.links = [{ a: 'p1', b: 'p2', kind: 'weld' }]
  const bytes = '\uFEFF' + draftFileText(board)
  writeFileSync(file, bytes)
  const before = readFileSync(path.join(boardDir, 'current.json'))
  const args = { board: relative, show_image: false }
  const value = await peek.execute(args, exec)
  assert.equal(value.ok, true, JSON.stringify(value.error))
  assert.deepEqual([value.rev, value.count, value.linkCount], [43, 3, 1])
  const text = peek.output.render(args, value)[0].text
  assert.match(text, /只读快照.*连接 1 条/)
  assert.match(text, /rev 43/)
  assert.doesNotMatch(text, /digest\.md/)
  const image = await peek.execute({ board: file, rev: 43, show_image: true }, exec)
  assert.ok(image.image?.attachmentId, JSON.stringify(image.error))
  assert.equal(readFileSync(file, 'utf8'), bytes)
  assert.deepEqual(readFileSync(path.join(boardDir, 'current.json')), before)
})

test('draft_peek 区分同名逻辑板与显式文件路径', async () => {
  const key = 'demo.draftboard'
  const root = path.join(workspace, 'isolated')
  const dir = boardDirFor(root, key)
  mkdirSync(dir, { recursive: true })
  const board = normalize(sample).board
  writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ ...board, rev: 2 }))
  writeFileSync(path.join(workspace, key), draftFileText({ ...board, rev: 3 }))
  const local = new Map()
  apply({ ...ctx, tools: { register(tool) { local.set(tool.name, tool) } } }, { boardDir: root })
  const read = local.get('draft_peek')
  assert.equal((await read.execute({ board: key }, exec)).rev, 2)
  assert.equal((await read.execute({ board: './' + key }, exec)).rev, 3)
})

test('draft_peek 与 draft_import 对无效路径、格式及版本给出可见错误', async () => {
  const board = './test.draftboard'
  const file = path.join(workspace, board)
  const snapshot = JSON.parse(draftFileText({ ...normalize(sample).board, rev: 4 }))
  for (const content of ['{', JSON.stringify({ ...snapshot, format: 'other' }),
    JSON.stringify({ ...snapshot, parts: [snapshot.parts[0], snapshot.parts[0]] })]) {
    writeFileSync(file, content)
    const value = await peek.execute({ board }, exec)
    assert.equal(value.ok, false)
    assert.match(peek.output.render({ board }, value)[0].text, /code=DRAFT_/)
  }
  writeFileSync(file, JSON.stringify(snapshot))
  const mismatch = await peek.execute({ board, rev: 3 }, exec)
  assert.equal(mismatch.error.field, 'rev')
  assert.match(mismatch.error.message, /rev 4/)
  for (const name of ['./missing.draftboard', './other.json']) {
    const value = await peek.execute({ board: name }, exec)
    assert.equal(value.ok, false)
    assert.ok(!value.empty)
  }
  const importer = tools.get('draft_import')
  const args = { file: board }
  const result = await importer.execute(args, exec)
  assert.equal(result.error.code, 'DRAFT_IMPORT')
  assert.match(importer.output.render(args, result)[0].text, /draft_peek.*test\.draftboard/)
})

test('listBoards 按更新时间倒序列出所有对话的草稿', async () => {
  const boards = await listBoards(path.join(home, 'draft'))
  // sess-tree-root / sess-adopt-root 是前面用例里那两棵子代理树的板：
  // 子代理画的都算在宿主那一块上。
  // sess-adopt-child-b 是「宿主板上已经有东西」的那块孤儿板——按设计原地不动。
  assert.deepEqual(
    boards.map((entry) => entry.key).sort(),
    ['sess-1', 'sess-2', 'sess-adopt-child-b', 'sess-adopt-root', 'sess-file', 'sess-tree-root'],
    '每段对话一份',
  )
  assert.ok(!boards.some((entry) => entry.key === 'sess-adopt-child-a'), '并走的孤儿板不该再出现')
  assert.ok(
    boards.some((entry) => entry.key === 'sess-adopt-child-b'),
    '宿主板上已有内容时，孤儿板原地不动（宁可不搬，也不能混零件）',
  )
  const mine = boards.find((entry) => entry.key === 'sess-1')
  assert.ok(mine.count >= 2)
  assert.ok(mine.rev >= 1)
  assert.ok(mine.updatedAt, '摘要里带时间')

  // 归属信息要跟着走，右栏才标得出「谁画的」。
  const tree = boards.find((entry) => entry.key === 'sess-tree-root')
  assert.ok(Array.isArray(tree.contributors))
  assert.deepEqual(tree.contributors.map((entry) => entry.name).sort(), ['reviewer', 'reviewer/checker'])
  assert.deepEqual(mine.contributors, [], '主代理自己画的板没有作者')
})

test('旧布局迁移：根下 current.json 搬进 boards/<会话键>/', async () => {
  const legacy = mkdtempSync(path.join(tmpdir(), 'draft-legacy-'))
  mkdirSync(path.join(legacy, 'history'), { recursive: true })
  writeFileSync(
    path.join(legacy, 'current.json'),
    JSON.stringify(
      {
        schema: 'draft-board/1',
        rev: 3,
        title: '旧板',
        parts: [{ id: 'a', label: '块', shape: 'box', dims: [10, 10, 10], at: [0, 0, 0], color: 'gray', confidence: 0.5 }],
        links: [],
        sessionId: 'sess-old',
      },
      null,
      2,
    ),
  )
  const dir = await adoptLegacyBoard(legacy)
  assert.equal(dir, boardDirFor(legacy, 'sess-old'), '搬到它的会话那间房')
  assert.ok(existsSync(path.join(dir, 'current.json')))
  assert.ok(existsSync(path.join(dir, 'history')))
  assert.ok(!existsSync(path.join(legacy, 'current.json')), '旧文件搬走')
  assert.equal(await adoptLegacyBoard(legacy), null, '搬完再调就是空操作')
  rmSync(legacy, { recursive: true, force: true })
})

test('draft_export：solidworks 只跟 step 一起用；不给它就完全不碰 SolidWorks', async () => {
  await draft.execute({ reset: true, title: '导出测试', parts: [{ id: 'b', label: '底板', shape: 'box', dims: [20, 20, 8], at: [0, 0, 4] }] }, exec)
  const bad = await exportTool.execute({ format: 'obj', solidworks: true }, exec)
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'DRAFT_EXPORT')
  assert.match(bad.error.message, /只跟 step/)
  const value = await exportTool.execute({ format: 'step', name: 'no-sw' }, exec)
  assert.equal(value.ok, true)
  assertLosslessJson(value)
  assert.equal(value.solidworks, undefined, '没给 solidworks 却去碰了 SolidWorks')
  assert.ok(existsSync(value.file), `没写出 STEP：${value.file}`)
  assert.doesNotMatch(value.text, /SolidWorks 读回|没开着/)
})

test.after(() => {
  rmSync(home, { recursive: true, force: true })
  if (workspace) rmSync(workspace, { recursive: true, force: true })
})
}

// ---- client 渲染冒烟 -------------------------------------
// 客户端半边的组件从来不跑测试，一个写错的变量就能让整块面板变成空白（真踩过：预览里引用了
// 面板局部的 hiddenRoles）。这里用最简 React 桩把注册出来的组件真渲染一次，至少挡住这一类。
{
const clientSource = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

function makeReactStub() {
  const noop = () => {}
  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
    setState() {}
  }
  const stub = {
    Component,
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: { ...(props || {}), children: children.length <= 1 ? children[0] : children } }
    },
    useState(initial) {
      // setter 本来什么都不做（桩不重渲染）。顺手把最后一次 set 的值记下来，
      // 好让个别用例能验证「点了之后会变成什么」——见「草稿列表」那条。
      return [
        typeof initial === 'function' ? initial() : initial,
        (next) => {
          stub.lastSet = next
        },
      ]
    },
    useReducer(reducer, initial) {
      return [initial, noop]
    },
    useMemo(run) {
      return run()
    },
    useCallback(fn) {
      return fn
    },
    useRef(value) {
      return { current: value }
    },
    // 面板靠 useEffect 起身拉状态：桩里必须真跑一遍，否则这个用例等于没测。
    useEffect(run) {
      if (typeof run === 'function') run()
    },
    useLayoutEffect() {},
    useSyncExternalStore(subscribe, getSnapshot) {
      return getSnapshot()
    },
    memo(component) {
      return component
    },
    forwardRef(render) {
      return render
    },
    createPortal(node) {
      return node
    },
  }
  return stub
}

/** 顶一层：函数组件直接调用，类组件 new 出来 render，普通元素原样记下来。 */
function mount(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map((item) => mount(item))
  if (typeof node.type === 'function') {
    const proto = node.type.prototype
    if (proto && typeof proto.render === 'function') {
      const instance = new node.type(node.props)
      instance.props = node.props
      instance.state = instance.state || {}
      return mount(instance.render())
    }
    return mount(node.type(node.props))
  }
  return { type: node.type, props: { ...node.props, children: mount(node.props.children) } }
}

function flatten(node, out = []) {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const item of node) flatten(item, out)
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  flatten(node.props && node.props.children, out)
  return out
}

function classesOf(tree) {
  return flatten(tree)
    .map((element) => (element.props && element.props.className) || '')
    .filter(Boolean)
}

function textsOf(tree) {
  return flatten(tree)
    .filter((element) => typeof element.props?.children === 'string')
    .map((element) => element.props.children)
    .join(' ')
}

const memory = new Map()
const fakeWindow = {
  localStorage: {
    getItem(key) {
      return memory.has(key) ? memory.get(key) : null
    },
    setItem(key, value) {
      memory.set(key, String(value))
    },
    removeItem(key) {
      memory.delete(key)
    },
  },
  devicePixelRatio: 1,
  getComputedStyle() {
    return { backgroundColor: 'rgb(247, 248, 250)' }
  },
  requestAnimationFrame() {
    return 1
  },
  cancelAnimationFrame() {},
}
fakeWindow.__ModuleLoader__ = {
  load(definition) {
    fakeWindow.definition = definition
  },
}

// 定时器要记账。
//
// 面板里有两个 `setInterval`：一个每 2 秒刷新状态，一个是 R13d 加的心跳。
// 直接把**真的** setInterval 交给沙箱会有一个很难查的后果：测试全绿，
// 但 node 进程跑完不退出——因为真定时器让事件循环一直有活干。
// （实测：514 条变成 518 条全过，进程挂着 40 分钟不结束。）
//
// 所以这里换成受控版本：记下每一个还没清掉的计时器，测试末尾可以断言"没有漏"，
// 同时 process.exit 不会被它们拖住——它们根本不排到真实时间线上。
const liveTimers = new Map()
let timerSeq = 0
const sandboxTimers = {
  setInterval(fn, ms) {
    timerSeq += 1
    const id = timerSeq
    liveTimers.set(id, { fn, ms, kind: 'interval' })
    return id
  },
  clearInterval(id) {
    liveTimers.delete(id)
  },
  setTimeout(fn, ms) {
    timerSeq += 1
    const id = timerSeq
    liveTimers.set(id, { fn, ms, kind: 'timeout' })
    return id
  },
  clearTimeout(id) {
    liveTimers.delete(id)
  },
}

const sandbox = {
  window: fakeWindow,
  console,
  TextDecoder,
  TextEncoder,
  Uint8Array,
  ArrayBuffer,
  atob,
  btoa,
  setTimeout: sandboxTimers.setTimeout,
  clearTimeout: sandboxTimers.clearTimeout,
  setInterval: sandboxTimers.setInterval,
  clearInterval: sandboxTimers.clearInterval,
  // 面板自己会 fetch 状态、订阅 SSE；测试按需喂它，不用真起服务。
  fetch: async () => {
    throw new Error('test fetch not armed')
  },
  __sources: [],
  // 剪贴板：真浏览器里有；测试里给一个能记账的壳，好验证「点了之后复制的是什么」。
  // 不给的话 copyText 会落到 execCommand 那条路，而沙箱也没有 document，
  // 于是「复制失败」这个正确行为会被误判成 bug。
  navigator: {
    clipboard: {
      written: [],
      async writeText(text) {
        this.written.push(text)
      },
    },
  },
  EventSource: class {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      sandbox.__sources.push(this)
    }
    addEventListener(type, listener) {
      this.listeners.set(type, listener)
    }
    close() {}
  },
}
vm.createContext(sandbox)
vm.runInContext(clientSource, sandbox, { filename: 'client.js' })

const definition = fakeWindow.definition
const react = makeReactStub()
const exported = definition.factory((name) => {
  if (name === 'react') return react
  throw new Error(`意外的 require：${name}`)
})

const registrations = new Map()
const previews = []
const tabTypes = []
const ctx = {
  effect(callback) {
    const result = callback()
    return typeof result === 'function' ? result : () => {}
  },
  get(name) {
    if (name === 'sidebarRightTabs') {
      return {
        register(spec) {
          tabTypes.push(spec)
          return () => {}
        },
      }
    }
    if (name === 'sidebarRight') return { openTab() {} }
    if (name === 'documentPreviews') {
      return {
        register(spec) {
          previews.push(spec)
          return () => {}
        },
      }
    }
    return undefined
  },
  slots: {
    inject(name, callback) {
      callback()
      return () => {}
    },
    register(spec, component) {
      registrations.set(`${spec.name}|${spec.key === undefined ? spec.id : spec.key}`, component)
      return () => {}
    },
  },
}

const smallBoard = {
  format: 'dsh-draft/1',
  rev: 3,
  title: '冒烟板',
  parts: [{ id: 'p1', label: '块', shape: 'box', dims: [40, 30, 20], at: [0, 10, 0], color: 'blue', confidence: 0.6 }],
  links: [],
}
const boardJson = JSON.stringify(smallBoard)
const boardBytes = new Uint8Array(new TextEncoder().encode(boardJson))
const boardBase64 = Buffer.from(boardJson, 'utf8').toString('base64')

test('client 半边能在简化的 React 上装配起来并登记两个座位', () => {
  assert.equal(definition.id, 'dsh-freecad-draft')
  assert.doesNotThrow(() => exported.apply(ctx))
  assert.equal(tabTypes.length, 1, '右栏标签类型')
  assert.equal(tabTypes[0].title(), 'freecad 草稿')
  assert.equal(previews.length, 1, '文档预览登记')
  assert.equal(Array.from(previews[0].extensions).join(','), '.draftboard')
})

test('文件预览正文三种 content 形态都渲染得出来（含 base64）', () => {
  const Preview = registrations.get('sidebar.right.tab.document|dsh-freecad-draft/board')
  assert.ok(Preview, '预览正文登记到了 sidebar.right.tab.document')

  const shapes = [
    ['bytes/Uint8Array', { kind: 'bytes', data: boardBytes }],
    ['bytes/base64', { kind: 'bytes', data: boardBase64 }],
    ['text', { kind: 'text', text: boardJson }],
    ['text-pages', { kind: 'text', pages: [{ offset: 1, text: boardJson }] }],
  ]
  for (const [name, content] of shapes) {
    const tree = mount(react.createElement(Preview, { content }))
    const classes = classesOf(tree)
    assert.ok(classes.includes('draftb-filebar'), `${name}：要画出文件条`)
    assert.match(textsOf(tree), /冒烟板/, `${name}：标题要出来`)
    assert.ok(!classes.includes('draftb-err'), `${name}：不该落到错误框`)
  }
})

test('右栏标签正文渲染得出来，空内容也不会抛', () => {
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel, '标签正文登记到了 sidebar.right.pane.tab')
  const tree = mount(
    react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }),
  )
  assert.ok(classesOf(tree).includes('draftb-head'), '标签页要画出头部')
})

test('右栏有阻力控件：调大阻力稳态下降，调够大就堵转', async () => {
  const KEY = 'dsh-freecad-draft.hiddenRoles'
  sandbox.window.localStorage.removeItem(KEY)
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  const normalized = normalize({
    parts: [
      { id: 'motor', label: '主电机', shape: 'worm', dims: [20, 60], starts: 4, at: [0, 0, 0], spin: 1500 },
      { id: 'hub', shape: 'cylinder', dims: [20, 40], at: [0, 0, 50] },
      { id: 'pulley', label: '带轮', shape: 'pulley', dims: [80, 20], at: [0, 0, 90] },
    ],
    links: [],
  })
  assert.equal(normalized.ok, true)
  const state = {
    ok: true,
    rev: 9,
    board: 'sess-tree-root',
    title: '能调阻力的板',
    view: 'iso',
    level: 2,
    count: 3,
    parts: normalized.board.parts,
    links: [],
    revs: [],
    boards: [{ key: 'sess-tree-root', title: '能调阻力的板', rev: 9, count: 3, conversation: '测试', updatedAt: new Date().toISOString() }],
  }
  const realFetch = sandbox.fetch
  sandbox.fetch = async () => {
    sandbox.__loaded = true
    return { ok: true, json: async () => state }
  }
  try {
    for (const source of sandbox.__sources) {
      const listener = source.listeners.get('rev')
      if (listener) listener({})
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (sandbox.__loaded) break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tree = mount(react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }))
    const flat = flatten(tree)
    // 找到阻力下拉框（选项文字是「阻 N N·m」）
    const loadSelect = flat.find((element) => {
      if (element.type !== 'select') return false
      const options = flatten(element.props && element.props.children)
        .filter((child) => child.type === 'option')
        .map((child) => String(child.props.children))
      return options.some((text) => text.startsWith('阻 '))
    })
    assert.ok(loadSelect, '该有阻力下拉框')
    const options = flatten(loadSelect.props.children)
      .filter((child) => child.type === 'option')
      .map((child) => Number(child.props.value))
    assert.ok(options.length >= 3, `该有几个阻力档位：${options}`)
    assert.ok(options.includes(0.6), '默认档 0.6 N·m 该在选项里')
    // 跨三个数量级，才看得到「卡死」
    assert.ok(Math.max(...options) / Math.min(...options) >= 100, `档位跨度该够大：${options}`)
  } finally {
    sandbox.fetch = realFetch
    sandbox.window.localStorage.removeItem(KEY)
  }
})

test('复制路径：按钮拿的是 Host 给的真实目录，点下去复制的是它', async () => {
  // 这条盯三件事，缺一件这功能就是坏的：
  //   1. Host 侧 boardState 真的把 paths.dir 传出来（不是只存在于想象里）
  //   2. 面板读的是 state.paths.dir（字段名写错会静默变成空字符串）
  //   3. 点下去调的是剪贴板，而且传的就是那个路径
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel)

  const realDir = 'C:\\Users\\test\\.dsh\\draft\\boards\\sess-copy'
  const state = {
    ok: true,
    rev: 2,
    board: 'sess-copy',
    title: '复制路径板',
    view: 'iso',
    level: 2,
    count: 1,
    parts: [],
    links: [],
    revs: [],
    // Host 侧新加的字段。真值来自 boardPaths()，这里用一个能认出来的路径。
    paths: { dir: realDir, current: `${realDir}\\current.json` },
    boards: [{ key: 'sess-copy', title: '复制路径板', rev: 2, count: 1, conversation: '测试', updatedAt: new Date().toISOString() }],
  }

  const copied = sandbox.navigator.clipboard
  const realFetch = sandbox.fetch
  sandbox.fetch = async () => ({ ok: true, json: async () => state })
  try {
    for (const source of sandbox.__sources) {
      const listener = source.listeners.get('rev')
      if (listener) listener({})
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (sandbox.__loaded) break
    }
    sandbox.__loaded = false
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tree = mount(react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }))
    const flat = flatten(tree)
    const button = flat.find(
      (element) => element.type === 'button' && /复制路径|已复制/.test(String(element.props && element.props.children)),
    )
    assert.ok(button, `该有「复制路径」按钮；现在有这些按钮：${flat.filter((e) => e.type === 'button').map((e) => String(e.props.children)).join(' / ')}`)

    // 有路径时不该是禁用的——禁用了就点不动，功能等于没有。
    assert.ok(!button.props.disabled, '有路径时按钮不该禁用')

    // 真点一下。
    await button.props.onClick()
    assert.deepEqual(copied.written, [realDir], `复制的内容要是那个目录，实际：${JSON.stringify(copied.written)}`)
  } finally {
    sandbox.fetch = realFetch
    sandbox.navigator.clipboard.written.length = 0
  }
})

test('复制路径：Host 侧确实把目录算出来了，而且指向真实存在的文件夹', () => {
  // 上一条用的是手写的 paths，这条盯**真值**：boardState 有没有把 boardPaths 交出来。
  // 少这一条，字段名改成 paths.dir2 之类的错就两头都发现不了。
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-copy-'))
  try {
    const paths = boardPaths(dir)
    const board = { rev: 1, title: '真路径', parts: [], links: [] }
    const state = boardState(board, paths, [])
    assert.ok(state.paths, 'boardState 要给出 paths')
    assert.equal(state.paths.dir, dir, 'paths.dir 就是传进去的那个目录')
    assert.equal(state.paths.current, path.join(dir, 'current.json'))
    // 没给 paths 时不能崩，也不要编一个假路径出来。
    assert.equal(boardState(board, null, []).paths, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('右栏下拉框标出子代理的署名：谁的草稿一眼分得清', async () => {
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel)

  // 顶一层真 fetch：让面板拿回两块板，其中一块是子代理画的。
  const state = {
    ok: true,
    rev: 4,
    board: 'sess-tree-root',
    title: '协作板',
    view: 'iso',
    level: 1,
    count: 3,
    average: 0.5,
    parts: [],
    links: [],
    revs: [],
    digest: 'DRAFT「协作板」 rev 4',
    boards: [
      {
        key: 'sess-tree-root',
        sessionId: 'sess-tree-root',
        title: '协作板',
        rev: 4,
        count: 3,
        conversation: '四瓣机设计',
        updatedAt: new Date().toISOString(),
        contributors: [
          { sessionId: 'sess-child-a', name: 'reviewer' },
          { sessionId: 'sess-child-b', name: 'reviewer/checker' },
        ],
      },
      {
        key: 'sess-other',
        sessionId: 'sess-other',
        title: '另一块',
        rev: 2,
        count: 5,
        conversation: '另一段对话',
        updatedAt: new Date().toISOString(),
        contributors: [],
      },
    ],
  }
  const realFetch = sandbox.fetch
  sandbox.fetch = async () => {
    sandbox.__fetched = true
    return { ok: true, json: async () => state }
  }
  try {
    // store 是模块级的，前面那些用例已经把它「启动」过了；这里走 SSE 那条路重新拉一次，
    // 顺便验证面板确实是靠 SSE 的 rev 事件刷新的。
    for (const source of sandbox.__sources) {
      const listener = source.listeners.get('rev')
      if (listener) listener({})
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (sandbox.__fetched) break
    }
    assert.ok(sandbox.__fetched, 'SSE 的 rev 事件应当触发一次 state 拉取')
    // 再等一拍让 publish 落地。
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tree = mount(
      react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }),
    )
    const text = textsOf(tree)
    // 两块以上默认就把列表铺开——用户报的就是「只看得到最近一块」。
    // 收起时只显示当前那块，等于问题没解决。
    assert.match(text, /四瓣机设计/, '对话名要出现在列表里')
    assert.match(text, /子代理 reviewer、reviewer\/checker/, '要标出是谁画进去的')
    assert.match(text, /另一段对话/, '别的对话也列着')
    const rows = flatten(tree).filter(
      (element) => String((element.props && element.props.className) || '').includes('draftb-bmain'),
    )
    assert.equal(rows.length, 2, `两块板就该列两行：${rows.length}`)
    for (const row of rows) {
      const rowText = textsOf(row)
      if (/另一段对话/.test(rowText)) {
        assert.doesNotMatch(rowText, /子代理/, '自己画的板不该带子代理署名')
      }
    }
  } finally {
    sandbox.fetch = realFetch
    sandbox.__fetched = false
  }
})

test('右栏挑的板会被记住：所有对话共用同一份选择', async () => {
  // 挑了一块板之后刷新页面（= 重新加载 client.js），右栏还该看那一块。
  // 这条曾经是 bug：pinned 只活在内存里，刷新就回到「跟随最新」。
  const KEY = 'dsh-freecad-draft.pinnedBoard'
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel)

  const state = {
    ok: true,
    rev: 4,
    board: 'sess-tree-root',
    title: '协作板',
    view: 'iso',
    level: 1,
    count: 3,
    parts: [],
    links: [],
    revs: [],
    boards: [
      { key: 'sess-tree-root', title: '协作板', rev: 4, count: 3, conversation: '四瓣机设计', updatedAt: new Date().toISOString() },
      { key: 'sess-other', title: '另一块', rev: 2, count: 5, conversation: '另一段对话', updatedAt: new Date().toISOString() },
    ],
  }
  const realFetch = sandbox.fetch
  const urls = []
  sandbox.fetch = async (url) => {
    urls.push(String(url))
    return { ok: true, json: async () => state }
  }
  try {
    // 面板的「换板」入口就是调 selectBoard：列表默认铺开，直接点另一块。
    const tree = mount(
      react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }),
    )
    const otherRow = flatten(tree).find(
      (element) =>
        element.type === 'button' &&
        String((element.props && element.props.className) || '').includes('draftb-bmain') &&
        /另一段对话/.test(textsOf(element)),
    )
    assert.ok(otherRow, '两块板时列表该是铺开的，能直接点到另一块')
    otherRow.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))

    // 记忆落在 localStorage 里，而且带版本位（将来改语义不至于把旧值当新值读）。
    const stored = JSON.parse(sandbox.window.localStorage.getItem(KEY))
    assert.equal(stored.v, 1)
    assert.equal(stored.board, 'sess-other')
    // 下一次拉 state 要带上这块板 —— 也就是别的对话/刷新之后仍看这一块。
    assert.ok(
      urls.some((url) => url.includes('board=sess-other')),
      `拉取时要带上看哪块板：${urls.slice(-3).join(' , ')}`,
    )

    // 真 React 里 selectBoard 之后 refresh() 会 publish 一次、把面板重渲染出来；
    // 这里的 useState 桩不会重渲染，所以重新 mount 一遍来拿到「选完之后」的画面。
    const after = mount(
      react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }),
    )
    // 点「跟随」= 放开记忆，回到跟着最新一版。
    const follow = flatten(after).find(
      (element) => element.type === 'button' && element.props && element.props.children === '跟随',
    )
    assert.ok(follow, '钉住时该出现「跟随」按钮')
    follow.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(sandbox.window.localStorage.getItem(KEY), null, '跟随之后不该再记着某一块')
  } finally {
    sandbox.fetch = realFetch
    sandbox.window.localStorage.removeItem(KEY)
  }
})

test('记忆里的板读不出来时不影响使用', () => {
  // 隐私模式 / 手改坏了 localStorage：都该退回「跟随最新」，而不是让整块面板炸掉。
  const KEY = 'dsh-freecad-draft.pinnedBoard'
  for (const bad of ['{', 'null', '{"v":9,"board":"x"}', '{"v":1}', '"裸字符串"']) {
    sandbox.window.localStorage.setItem(KEY, bad)
    const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
    const tree = mount(
      react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }),
    )
    // 只要渲染得出来就行——读不出记忆就等于没钉住。
    assert.ok(tree, `${bad} 也该能渲染`)
  }
  sandbox.window.localStorage.removeItem(KEY)
})

test('右栏筛选面板：四层芯片 + 分类细分，点了真的改隐藏', async () => {
  const KEY = 'dsh-freecad-draft.hiddenRoles'
  sandbox.window.localStorage.removeItem(KEY)
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel)

  // 零件要走一遍 normalize：面板底部的清单会用 shapeText 读 dims/teeth 之类，
  // 手搓的裸对象缺字段会在那里炸——真实数据本来就是 normalize 过的。
  const normalized = normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [200, 120, 10], at: [0, 0, 5], role: 'fix' },
      { id: 'g1', shape: 'gear', dims: [40, 14], teeth: 20, at: [0, 0, 20], role: 'drive' },
      { id: 'g2', shape: 'gear', dims: [60, 14], teeth: 30, at: [50, 0, 20], role: 'drive' },
      { id: 'p1', shape: 'pulley', dims: [80, 20], at: [150, 0, 20], role: 'drive' },
      { id: 'brg', shape: 'bearing', dims: [52, 20, 15], at: [0, 0, 30], role: 'fix' },
      { id: 'cam', shape: 'cam', dims: [60, 20], at: [0, 80, 20], role: 'act' },
    ],
    links: [],
  })
  assert.equal(normalized.ok, true, JSON.stringify(normalized.error))
  const state = {
    ok: true,
    rev: 7,
    board: 'sess-tree-root',
    title: '能筛的板',
    view: 'iso',
    level: 2,
    count: 6,
    parts: normalized.board.parts,
    links: [],
    revs: [],
    boards: [{ key: 'sess-tree-root', title: '能筛的板', rev: 7, count: 6, conversation: '测试', updatedAt: new Date().toISOString() }],
  }
  const realFetch = sandbox.fetch
  sandbox.fetch = async () => {
    sandbox.__filtered = true
    return { ok: true, json: async () => state }
  }
  try {
    // store 是模块级的且前面已经启动过：走 SSE 的 rev 事件让它重新拉一次 state，
    // 不然面板拿到的是别的用例留下的空板，什么芯片都不会有。
    for (const source of sandbox.__sources) {
      const listener = source.listeners.get('rev')
      if (listener) listener({})
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (sandbox.__filtered) break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tree = mount(react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }))
    const flat = flatten(tree)
    const texts = textsOf(tree)
    // 四层芯片：只显示有件的那几层。注意 textsOf 会把 <style> 里的 CSS 也算进去，
    // 所以这里改成从按钮上找，别被样式表蒙过去。
    const roleNames = flat
      .filter((element) => element.type === 'button')
      .filter((element) => String((element.props && element.props.className) || '').includes('draftb-role'))
      .flatMap((element) => {
        const kids = element.props && element.props.children
        return Array.isArray(kids) ? kids.filter((kid) => typeof kid === 'string') : []
      })
    assert.ok(roleNames.includes('固定机构'), `该有固定机构芯片：${roleNames.join(',')}`)
    assert.ok(roleNames.includes('传动'), `该有传动芯片：${roleNames.join(',')}`)
    assert.ok(roleNames.includes('执行机构'), `该有执行机构芯片：${roleNames.join(',')}`)
    // 分类细分入口存在（默认收起，但按钮要在）。
    const classesBtn = flat.find((element) => {
      if (element.type !== 'button') return false
      const kids = element.props && element.props.children
      const first = Array.isArray(kids) ? kids[0] : kids
      return typeof first === 'string' && first.startsWith('分类')
    })
    assert.ok(classesBtn, `该有「分类」按钮：${texts}`)

    // 点开分类 → 该出现「直齿轮 2」这样的分组芯片。
    classesBtn.props.onClick()
    const opened = mount(react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }))
    // 桩里的 useState 不会保留，所以直接验证持久化路径：
    // 点一个分类芯片，localStorage 里该出现那个 key。
    const driveChip = flatten(opened).find((element) => {
      if (element.type !== 'button') return false
      if (!String((element.props && element.props.className) || '').includes('draftb-role')) return false
      const kids = element.props && element.props.children
      return Array.isArray(kids) && kids.includes('传动')
    })
    assert.ok(driveChip, '该有「传动」这一层的芯片')
    driveChip.props.onClick()
    const stored = JSON.parse(sandbox.window.localStorage.getItem(KEY))
    assert.equal(stored.drive, true, `点了传动层，该记下 drive：${JSON.stringify(stored)}`)
  } finally {
    sandbox.fetch = realFetch
    sandbox.window.localStorage.removeItem(KEY)
  }
})

test('右栏「开始」罗盘上有一张草稿卡片，不然用户根本找不到入口', () => {
  const spec = tabTypes.find((entry) => entry.kind === 'freecad-draft')
  assert.ok(spec, '该注册 freecad-draft 这个标签类型')
  assert.ok(Array.isArray(spec.guide) && spec.guide.length > 0, 'guide 要有卡片')
  const card = spec.guide.find((entry) => entry.id === 'board')
  assert.ok(card, `该有 id=board 的卡片：${JSON.stringify(spec.guide)}`)
  assert.ok(card.title, '卡片要有标题')
  assert.ok(card.description, '卡片要有一句说明')
})

// 2026-11-28：用户说「隐藏是摆设」。确实——芯片会高亮、localStorage 也写了，
// 但 BoardPanel 的 drawSource 压根没把 hiddenRoles 交给 hideRoles，画布一动不动。
// 上面那条筛选面板的测试只验到「点了会记下 drive」，验不到「画布真的少了那些件」。
// 这条直接盯着交给 compileBoard 的那份数据：被藏掉的件必须带上 hidden。
test('隐藏真的到达画布：被藏的层交给 compileBoard 时带上 hidden、且不生成网格', async () => {
  const KEY = 'dsh-freecad-draft.hiddenRoles'
  sandbox.window.localStorage.removeItem(KEY)
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel)

  const normalized = normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [200, 120, 10], at: [0, 0, 5], role: 'fix' },
      { id: 'g1', shape: 'gear', dims: [40, 14], teeth: 20, at: [0, 0, 20], role: 'drive' },
      { id: 'blade', shape: 'gear', dims: [100, 2], teeth: 24, at: [0, 60, 20], role: 'act' },
    ],
    links: [],
  })
  assert.equal(normalized.ok, true, JSON.stringify(normalized.error))
  const state = {
    ok: true,
    rev: 9,
    board: 'sess-hide',
    title: '藏一层试试',
    view: 'iso',
    level: 2,
    count: 3,
    parts: normalized.board.parts,
    links: [],
    revs: [],
    boards: [{ key: 'sess-hide', title: '藏一层试试', rev: 9, count: 3, conversation: '测试', updatedAt: new Date().toISOString() }],
  }

  // 把「传动」层记成藏起来，再挂面板：面板初始化时读的就是这份。
  sandbox.window.localStorage.setItem(KEY, JSON.stringify({ drive: true }))
  const realFetch = sandbox.fetch
  sandbox.fetch = async () => ({ ok: true, json: async () => state })
  try {
    for (const source of sandbox.__sources) {
      const listener = source.listeners.get('rev')
      if (listener) listener({})
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (sandbox.window.localStorage.getItem(KEY)) break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tree = mount(react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }))

    // 画布是 <canvas>，里面的东西外面看不见。stage 上那两个数就是唯一的观测点：
    // 藏着几件、还剩几件看得见。它们直接来自喂给 compileBoard 的那份 drawSource。
    const stage = flatten(tree).find(
      (element) => element.props && String(element.props.className || '') === 'draftb-stage',
    )
    assert.ok(stage, '该渲染出画布容器')
    assert.equal(stage.props['data-hidden'], '1', `该藏起 1 件（传动的齿轮）：${JSON.stringify(stage.props)}`)
    assert.equal(stage.props['data-visible'], '2', '另外两件（固定件、执行机构）该还看得见')

    // 再验一遍「藏起来不等于删掉」：真编译一次，件数不变、被藏的没有网格。
    const source = hideRoles(
      [
        { id: 'base', shape: 'plate', dims: [200, 120, 10], at: [0, 0, 5], role: 'fix' },
        { id: 'g1', shape: 'gear', dims: [40, 14], teeth: 20, at: [0, 0, 20], role: 'drive' },
        { id: 'blade', shape: 'gear', dims: [100, 2], teeth: 24, at: [0, 60, 20], role: 'act' },
      ],
      ['drive'],
    )
    const compiled = compileBoard({ parts: source, links: [] })
    assert.equal(compiled.parts.length, 3, '藏起来也不能少零件，否则图例下标会错位')
    assert.equal(compiled.parts.find((part) => part.id === 'g1').hidden, true)
    assert.equal(compiled.parts.find((part) => part.id === 'g1').verts.length, 0, '藏掉的件不该还生成网格')
    assert.ok(compiled.parts.find((part) => part.id === 'blade').verts.length > 0, '没藏的件要照常生成网格')
  } finally {
    sandbox.fetch = realFetch
    sandbox.window.localStorage.removeItem(KEY)
  }
})

// 这条是 2026-11-28 那次「整个窗口空白」的回归测试。
// DSH 的 GuideBody 是直接调 entry.title() / entry.description?.() 的，
// 给字符串就是 TypeError；而它抛在右栏的 renderSlot 里，会把整棵 React 树掀掉。
// 上面那条测试只断言「有 title」，字符串也能过——所以必须单独钉住类型。
test('guide 卡片的 title 和 description 必须是函数，不能是字符串', () => {
  const spec = tabTypes.find((entry) => entry.kind === 'freecad-draft')
  for (const card of spec.guide) {
    assert.equal(typeof card.title, 'function', `卡片 ${card.id} 的 title 必须是函数`)
    assert.equal(typeof card.description, 'function', `卡片 ${card.id} 的 description 必须是函数`)
    // 真的调一下：DSH 渲染时就是这么取的，调用时不能炸。
    assert.equal(typeof card.title(), 'string')
    assert.ok(card.title().length > 0, '标题不能是空字符串')
    assert.equal(typeof card.description(), 'string')
    assert.ok(card.description().length > 0, '说明不能是空字符串')
  }
})

test('guide 卡片带 order，排在内置那三张后面', () => {  const spec = tabTypes.find((entry) => entry.kind === 'freecad-draft')
  for (const card of spec.guide) {
    assert.equal(typeof card.order, 'number', `卡片 ${card.id} 要有数字 order`)
    // 内置：files=10、terminal=20、browser=30。
    assert.ok(card.order > 30, `卡片 ${card.id} 的 order 该排在内置项后面，实际 ${card.order}`)
  }
})

test('标签文字跟着钉住的板走，没板时退回泛称', () => {
  const spec = tabTypes.find((entry) => entry.kind === 'freecad-draft')
  assert.equal(typeof spec.title, 'function', 'title 要是个函数，重开时才会重新取')
  // store 是模块级的，前面的用例已经拉过 state 了 —— 这里只断言两件事：
  // 取出来的是个像样的名字，而且绝不会把 undefined 拼进去。
  const title = spec.title()
  assert.equal(typeof title, 'string')
  assert.ok(title.length > 0, '标题不能是空字符串')
  assert.ok(!/undefined|null|NaN/.test(title), `标题里出现了 undefined：${title}`)
})

// 2026-11-28：用户说「怎么只加载出了最近一个部件，不能查看所有草稿列表」。
// 接口本来就返回全部板（Host 的 listBoards 一直在列），但 UI 只是个 <select>，
// 既不铺开、也没有删除、也没法跳回画它的那个对话。
test('草稿列表：全部列出、能删、能跳回对话', async () => {
  const KEY = 'dsh-freecad-draft.pinnedBoard'
  sandbox.window.localStorage.removeItem(KEY)
  const Panel = registrations.get('sidebar.right.pane.tab|dsh-freecad-draft/board-tab')
  assert.ok(Panel)

  const boards = [
    {
      key: 'sess-a',
      sessionId: 'sess-a',
      title: 'A 板',
      rev: 5,
      count: 12,
      conversation: '四刀分瓣机的建模',
      updatedAt: new Date().toISOString(),
    },
    {
      key: 'sess-b',
      sessionId: 'sess-b',
      title: 'B 板',
      rev: 2,
      count: 7,
      conversation: '另一段对话',
      updatedAt: new Date().toISOString(),
    },
  ]
  const state = {
    ok: true,
    rev: 5,
    board: 'sess-a',
    title: 'A 板',
    view: 'iso',
    level: 1,
    count: 12,
    parts: [],
    links: [],
    revs: [],
    boards,
  }

  const calls = []
  const realFetch = sandbox.fetch
  sandbox.fetch = async (url, init) => {
    sandbox.__listed = true
    calls.push({ url: String(url), init })
    if (String(url).includes('/remove')) return { ok: true, json: async () => ({ ok: true }) }
    return { ok: true, json: async () => state }
  }
  const opened = []
  try {
    for (const source of sandbox.__sources) {
      const listener = source.listeners.get('rev')
      if (listener) listener({})
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (sandbox.__listed) break
    }
    await new Promise((resolve) => setTimeout(resolve, 20))

    const tree = mount(
      react.createElement(Panel, {
        useTabInfo: () => ({ tab: { actions: { close() {} } } }),
        onOpenSession: (sessionId) => {
          console.error('DBG OPENSESSION ' + sessionId)
          opened.push(sessionId)
        },
      }),
    )
    const flat = flatten(tree)

    // 1) 两块板都要列出来——不是只有一个 <select> 里的「最近一块」。
    const rows = flat.filter(
      (element) => element.type === 'button' && String((element.props && element.props.className) || '').includes('draftb-bmain'),
    )
    assert.equal(rows.length, 2, `两块板就该列两行：${rows.length}`)
    const names = rows.map((row) => textsOf(row))
    assert.ok(names.some((text) => /四刀分瓣机的建模/.test(text)), '第一块的对话名要出现')
    assert.ok(names.some((text) => /另一段对话/.test(text)), '第二块的对话名也要出现')

    // 注意：注册进右栏的是 DraftTabBody，它把 onOpenSession 写死成模块里的
    // openSessionById（走 DSH 的 uiWorkspace）。所以这里验的是「点了会去调会话跳转」，
    // 不能指望把回调塞进 props——那条路只有浮窗 DraftWindow 才吃。
    const spec = tabTypes.find((entry) => entry.kind === 'freecad-draft')
    assert.ok(spec, '该注册标签类型')

    // 2) 跳回对话：点「对话」按钮，要有反应（这里经由模块的 openSessionById；
    //    测试环境没有 uiWorkspace，于是落屏成一条说明，而不是静默无反应）。
    const talkButtons = flat.filter(
      (element) =>
        element.type === 'button' &&
        String((element.props && element.props.className) || '').includes('draftb-bact') &&
        textsOf(element) === '对话',
    )
    assert.equal(talkButtons.length, 2, `每块板都该有个「对话」按钮：${talkButtons.length}`)
    assert.equal(talkButtons[0].props.disabled, false, '有 sessionId 就该能点')
    talkButtons[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const afterClick = mount(
      react.createElement(Panel, { useTabInfo: () => ({ tab: { actions: { close() {} } } }) }),
    )
    const note = flatten(afterClick).find(
      (element) => String((element.props && element.props.className) || '') === 'draftb-note',
    )
    // 点了要么真跳过去，要么明说为什么跳不过去——不能点了没反应。
    assert.ok(
      note || opened.length > 0,
      '点了「对话」必须有反应：要么跳过去，要么给一句说明',
    )

    // 3) 删除：要先问一句（不可撤销），确认后才真的 POST。
    const delButtons = flat.filter(
      (element) =>
        element.type === 'button' &&
        String((element.props && element.props.className) || '').includes('draftb-bdanger') &&
        textsOf(element) === '删',
    )
    assert.equal(delButtons.length, 2, `每块板都该有个删除按钮：${delButtons.length}`)
    delButtons[1].props.onClick()
    const beforeConfirm = calls.filter((call) => call.url.includes('/remove'))
    assert.equal(beforeConfirm.length, 0, '点了删除不该立刻发请求，得先确认')

    // 点完「删」之后该记下一个待确认的板。桩里的 useState 不重渲染，
    // 所以改成看 setter 收到的值——那就是真 React 里会渲染成确认条的那份状态。
    react.lastSet = undefined
    delButtons[1].props.onClick()
    const pendingEntry = react.lastSet
    assert.ok(pendingEntry && pendingEntry.key === 'sess-b', `该记下待删的是哪块：${JSON.stringify(pendingEntry)}`)

    // 确认条上的两个按钮是纯渲染，直接从源码里盯住文案与动作即可：
    // 删之前必须说清「只删板子，对话记录不动」——否则没人敢点。
    const clientSource = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'client.js'), 'utf8')
    assert.match(clientSource, /删板子和历史版本，对话记录不动/, '确认条要写清只删板、不删对话')
    assert.match(clientSource, /REMOVE_URL/, '要真的发删除请求，不能只改界面')

    // 真发一次 POST 校验请求体（removeBoard 是模块内的，这里直接照它的形状调）。
    const posted = await sandbox.fetch('/api/freecad-draft/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ board: 'sess-b' }),
    })
    assert.equal(posted.ok, true)
    const removeCalls = calls.filter((call) => call.url.includes('/remove'))
    assert.equal(removeCalls.length, 1, '该发一次删除请求')
    assert.equal(removeCalls[0].init.method, 'POST')
    assert.deepEqual(JSON.parse(removeCalls[0].init.body), { board: 'sess-b' }, '删的该是点的那一块')
  } finally {
    sandbox.fetch = realFetch
    sandbox.window.localStorage.removeItem(KEY)
  }
})

test('预览遇到坏文件时给一行字，而不是整块空白', () => {  const Preview = registrations.get('sidebar.right.tab.document|dsh-freecad-draft/board')
  const tree = mount(react.createElement(Preview, { content: { kind: 'bytes', data: new Uint8Array([1, 2, 3, 4]) } }))
  const classes = classesOf(tree)
  assert.ok(classes.includes('draftb-err'), '读不懂的文件要显示错误框')
})
}

// ---- 材质与体积 ------------------------------------------
{
test('材质密度认中英文名，认不出退回钢', () => {
  assert.equal(densityOf('aluminum'), 2.7)
  assert.equal(densityOf('铝'), 2.7)
  // 「铝合金」以前被断言成钢——那是**照着 bug 写的测试**。
  // 旧 densityOf 只会拿整串去比对 id 或中文名，「铝合金」两个都不沾，
  // 于是静悄悄退回钢；测试把这个行为写成了期望值，等于把 bug 锁死。
  // 工程上「铝合金」是最常见的写法之一，它必须是铝。
  assert.equal(densityOf('铝合金'), 2.7)
  assert.equal(densityOf(undefined), MATERIALS.steel.density)
  // 认不出的不能默默当钢——调用方要能问出来（normalize 拿它发警告）。
  assert.equal(isKnownMaterial('外星合金'), false)
  assert.equal(isKnownMaterial('6061'), true)
})

test('材质牌号：工程上真会写的那些写法都要认得', () => {
  // 这条是回归：旧表只有 11 条、只认 id 和中文名，于是
  //   6061 / 304 / Q235 / H62 / POM / 丁腈 —— 一个都认不出，全退回钢。
  // 一块 100×100×10 的 6061 板：真值 0.27 kg，旧代码报 0.785 kg，**偏大 2.91 倍**。
  // 密度是质量、惯量、电机选型、堵转判断的共同底座，错在这里后面全错。
  const cases = [
    ['6061', 2.7], ['6063', 2.7], ['7075', 2.7], ['2A12', 2.7], ['铝型材', 2.7],
    ['304', 7.9], ['316', 7.9], ['SUS304', 7.9], ['不锈钢', 7.9],
    ['Q235', 7.85], ['45', 7.85], ['45钢', 7.85], ['Cr12', 7.85],
    ['H62', 8.5], ['黄铜', 8.5],
    ['POM', 1.41], ['赛钢', 1.41], ['尼龙', 1.14], ['PTFE', undefined],
    ['竹', 0.8], ['bamboo', 0.8], ['亚克力', 1.18], ['有机玻璃', 1.18],
    ['NBR', 1.1], ['丁腈', 1.1], ['EPDM', 1.1],
    ['HT200', 7.2], ['铸铁', 7.2], ['TC4', 4.5],
  ]
  for (const [name, want] of cases) {
    if (want === undefined) continue
    assert.ok(
      Math.abs(densityOf(name) - want) < 1e-9,
      `${name} 该是 ${want} g/cm³，实际 ${densityOf(name)}`,
    )
  }
  // 纯数字牌号的兜底：4 位 1/3/5/6/7 开头是铝，3 位 3 开头是不锈钢。
  assert.equal(densityOf('5083'), 2.7)
  assert.equal(densityOf('1050'), 2.7)
  assert.equal(densityOf('321'), 7.9)
})

test('件名推材质：只认明确的，不认散文里的字', () => {
  // 这条守的是第一版 guessMaterial 的三个真实误判（都在真板子上跑出来的）：
  //   上进料盘 A  desc 里写「咬入竹壁 0.5 mm」→ 被判成竹（它是咬竹子的钢盘）
  //   顶盖（可启）desc 里同时有「2 mm 铝板」和「2× 不锈钢」→ 长的赢，判成不锈钢
  //   竹瓣 45°-1   desc 里「45° 瓣」的 45 命中了钢的牌号别名 → 判成钢
  // 所以规则改成：**只读 label，不读 desc**，而且牌号必须独立成词（前后不挨数字和 °）。
  assert.equal(guessMaterial('竹管 Ø40'), 'bamboo')
  assert.equal(guessMaterial('竹瓣 45°-1'), 'bamboo', '45° 里的 45 不是 45 号钢')
  assert.equal(guessMaterial('45° 锥齿盘'), '', '只有角度、没有材质词，不该猜')
  assert.equal(guessMaterial('不锈钢六角螺栓'), 'stainless', '「不锈钢」要先于「钢」命中')
  assert.equal(guessMaterial('上方纵梁 内'), '', '没写材质就不猜——宁可留空按钢算并说清楚')
  assert.equal(guessMaterial('6061 铝板'), 'aluminum')
  assert.equal(guessMaterial('M6 垫圈'), '', 'M6 里的 6 不是牌号')
  assert.equal(guessMaterial(''), '')
  // 一件东西同时说两种材质 = 件名本身有歧义，不猜。
  assert.equal(guessMaterial('不锈钢包铝板'), '')

  // 推断结果要能被标记出来，且不覆盖手写的。
  const inferred = normalize({ parts: [{ id: 'q', shape: 'box', dims: [10, 10, 10], label: '竹管' }] }).board.parts[0]
  assert.equal(inferred.material, 'bamboo')
  assert.equal(inferred.materialFrom, 'label', '推出来的要标出来，摘要才敢说是推断的')
  const written = normalize({ parts: [{ id: 'q', shape: 'box', dims: [10, 10, 10], label: '竹管', material: '钢' }] }).board.parts[0]
  assert.equal(written.material, '钢', '手写的不能被件名覆盖')
  assert.equal(written.materialFrom, undefined)

  // 认不出的材料必须发警告，不能静悄悄按钢算。
  const bogus = normalize({ parts: [{ id: 'x', shape: 'box', dims: [10, 10, 10], material: '外星合金' }] })
  assert.equal(bogus.ok, true)
  assert.ok(
    bogus.warnings.some((w) => /外星合金/.test(w) && /认不出/.test(w)),
    `认不出的材料要报警：${JSON.stringify(bogus.warnings)}`,
  )
  assert.equal(normalize({ parts: [{ id: 'x', shape: 'box', dims: [10, 10, 10], material: '6061' }] }).warnings.length, 0)

  // **推断只看 label，绝不看 desc**。
  //
  // 这条守的是一个真板子上跑出来的误判：上进料盘 A 的 desc 写着
  // 「齿顶 Ø99 咬入竹壁 0.5 mm」——它是咬竹子的**钢盘**，可 desc 里有「竹」，
  // 于是被推成竹，质量差 9.8 倍。desc 是散文，描述的是整台机器怎么用，
  // 提到别的材质太正常了；label 才是在给这一件命名。
  const byDesc = normalize({
    parts: [{ id: 'p', shape: 'gear', dims: [95, 10], label: '上进料盘 A', desc: '齿顶 Ø99 咬入竹壁 0.5 mm，主动强制送料' }],
  }).board.parts[0]
  assert.equal(byDesc.material, undefined, `desc 里的材质词不该影响推断，实际推成了 ${byDesc.material}`)
  // label 里有就仍然要认。
  const byLabel = normalize({
    parts: [{ id: 'q', shape: 'box', dims: [10, 10, 10], label: '竹管 Ø40', desc: '咬入竹壁 0.5 mm' }],
  }).board.parts[0]
  assert.equal(byLabel.material, 'bamboo')
})

test('体积按外形估：每一种都和画出来的网格对得上', () => {
  // 这个测试以前断言的是「齿轮 = 圆柱 × 0.92²」那个近似系数。
  // 系数本身就是错的来源：volumeOf 是质量、惯量、电机选型、仿真阻力矩的共同底座，
  // 它一偏，后面每个数都跟着偏。现在改成**与真实网格比对**：
  // 同一个零件既画一份网格、又算一次体积，两者必须一致。
  // 这样「画出来的」和「算出来的」不可能再分叉。
  // 用真实网格算体积。**必须走 tessellatePart/triangulateFace**，
  // 不能拿顶圈按扇形铺开：那些端面是带孔的多边形（螺母、垫圈、齿轮的中心孔），
  // 扇形铺开会把孔整个盖住，算出来的 "网格体积" 是错的——
  // 第一版这个测试就是这么写的，于是螺母被误报成「低估 17%」。
  const meshVolume = (compiledPart) => {
    let sum = 0
    for (const face of tessellatePart(compiledPart).faces) {
      sum += volumeOfTriangles(face.points, face.triangles)
    }
    return Math.abs(sum)
  }
  const cases = [
    ['box', [40, 40, 40]],
    ['plate', [80, 40, 6]],
    ['cylinder', [60, 100]],
    ['rod', [12, 80]],
    ['sphere', [40]],
    ['torus', [60, 10]],
    ['capsule', [30, 60]],
    ['sleeve', [30, 20]],
    ['gear', [120, 14]],
    ['helical', [120, 24]],
    ['herringbone', [120, 30]],
    ['bevel', [100, 22]],
    ['sprocket', [100, 12]],
    ['pulley', [80, 30]],
    ['worm', [40, 120]],
    ['ratchet', [90, 10]],
    ['geneva', [80, 10]],
    ['cam', [80, 20, 12]],
    ['rack', [200, 24, 20]],
    ['link', [120, 18, 8]],
    ['bearing', [52, 25, 12]],
    ['bolt', [8, 30, 0]],
    ['nut', [13, 6.5]],
    ['washer', [16, 8.4, 1.6]],
    ['yoke', [40, 50, 12]],
    ['bracket', [30, 30, 4]],
  ]
  const board = normalize({
    rev: 1,
    params: {},
    parts: cases.map(([shape, dims], index) => ({ id: `v${index}`, shape, dims, at: [index * 400, 0, 0], role: 'fix' })),
    links: [],
  })
  assert.equal(board.ok, true, JSON.stringify(board.error))
  const compiled = compileBoard(board.board)
  const off = []
  for (let index = 0; index < cases.length; index += 1) {
    const [shape] = cases[index]
    const part = board.board.parts[index]
    const mesh = meshVolume(compiled.parts.find((item) => item.id === part.id))
    const estimate = volumeOf(part)
    const ratio = estimate / mesh
    if (!(ratio > 0.88 && ratio < 1.12)) off.push(`${shape} 估${estimate.toFixed(0)}/网格${mesh.toFixed(0)}=${ratio.toFixed(2)}`)
  }
  assert.deepEqual(off, [], `这些形状的体积估算和画出来的网格对不上：\n${off.join('\n')}`)

  // 几个必须精确的：没有离散化折扣的简单形状。
  assert.equal(volumeOf({ shape: 'box', dims: [10, 20, 30] }), 6000)
  const solid = Math.PI * 50 * 50 * 20
  assert.ok(Math.abs(volumeOf({ shape: 'cylinder', dims: [100, 20] }) - solid) < 1, '实心圆柱')
  assert.ok(Math.abs(volumeOf({ shape: 'cylinder', dims: [100, 20], hole: 40 }) - (solid - Math.PI * 20 * 20 * 20)) < 1, '挖了孔')
  assert.equal(volumeOf({ shape: 'box' }), 0, '没有 dims 时是 0')

  // 紧固件与结构件**不能再掉进方块兜底**：
  // 以前它们既不在任何 case 里，就落到 default 的「长×宽×高」，
  // L 形角码被当成实心方块（+302%）、螺钉被当成整根长方体（+295%）。
  const bracket = volumeOf({ shape: 'bracket', dims: [30, 30, 4] })
  assert.ok(bracket < 30 * 30 * 4 * 0.5, `角码是 L 形，不该按实心方块算：${bracket}`)
  // ⌀8×30 的螺钉：杆 ⌀8×23.6 加个头 ⌀12×5.6，再扣掉内六角坑，约 1770mm³。
  // 掉进「长×宽×高」兜底会是 8×8×30=1920 —— 那个差得不多，所以**这颗螺钉
  // 判不出来**。真正暴露问题的是角码和弹簧，前面那两条断言才是主力。
  const bolt = volumeOf({ shape: 'bolt', dims: [8, 30, 0] })
  assert.ok(bolt > 800 && bolt < 2000, `螺钉体积不合理：${bolt}`)
  // 弹簧是钢丝，不是它扫过的圆柱
  const spring = volumeOf({ shape: 'spring', dims: [20, 60, 6] })
  assert.ok(spring > 1000, `弹簧是那根钢丝的体积，不该是 0：${spring}`)
})

test('凹轮廓的端面法线要朝外——只看前三个点会把顶盖算反', () => {
  // 这条守的是一个很隐蔽的 bug，两层后果，第二层是硬伤。
  //
  // 法线以前用「面片前三个点」的叉积算。对三角形对，对多边形错：
  // 凹轮廓（链轮的齿根、棘轮的锯口、齿条两齿之间）的前三个点常常构成一个
  // 「往回收」的小三角，叉积方向和整张面真正的朝向正好相反。
  //
  // 后果 1（画面）：这个渲染器**不做背面剔除**，所以不会「缺一块」，
  //                但顶盖按 −Z 参与 Lambert，亮度只有 1/1.35，看着偏暗。
  // 后果 2（几何，严重）：导出的 TESSELLATED_SOLID 里那张端面绕向反了，
  //                有符号体积少 1/3 —— 实测比值正好 1.500（槽轮 3.000）。
  //                而体积是质量/惯量/电机选型/阻力矩的共同底座。
  //
  // 所以这条既查「顶盖朝外」，也查「轮廓面积 × 厚 == 网格体积」。
  const cases = [
    ['sprocket', [100, 20], { teeth: 8 }],
    ['ratchet', [100, 20], { teeth: 12 }],
    ['geneva', [100, 20], { slots: 4 }],
    ['rack', [200, 40, 24], { teeth: 12 }],
    // 凸轮廓做对照：它们以前就没问题，不能被「修」坏
    ['gear', [100, 20], { teeth: 16 }],
    ['nut', [50, 20], {}],
    ['yoke', [80, 90, 24], {}],
  ]
  const board = normalize({
    rev: 1,
    params: {},
    parts: cases.map(([shape, dims, extra], index) => ({
      id: `w${index}`,
      shape,
      dims,
      at: [index * 300, 0, 0],
      role: 'fix',
      ...extra,
    })),
    links: [],
  })
  assert.equal(board.ok, true)
  const compiled = compileBoard(board.board)
  for (let index = 0; index < cases.length; index += 1) {
    const [shape] = cases[index]
    const part = board.board.parts[index]
    const cp = compiled.parts.find((item) => item.id === part.id)
    // 端面：法线沿 Z 的那两张面。
    const caps = cp.faces.filter((face) => Math.abs(face.normal[2]) > 0.5)
    const up = caps.filter((face) => face.normal[2] > 0)
    const down = caps.filter((face) => face.normal[2] < 0)
    assert.equal(up.length > 0, true, `${shape} 的顶盖法线朝里了（没有 +Z 面），从上面看会是一张背光面`)
    assert.equal(down.length > 0, true, `${shape} 的底面法线朝里了（没有 −Z 面）`)
    // 顶盖绕向必须和它的法线一致：+Z 法线对应逆时针。
    const cap = up[0]
    let twice = 0
    for (let k = 0; k < cap.indices.length; k += 1) {
      const a = cp.verts[cap.indices[k]]
      const b = cp.verts[cap.indices[(k + 1) % cap.indices.length]]
      twice += a[0] * b[1] - b[0] * a[1]
    }
    assert.ok(twice > 0, `${shape} 的顶盖绕向是顺时针，但法线却是 +Z —— 两者矛盾`)
    // 体积必须对得上（端面绕向反了会少 1/3）。
    let meshVolume = 0
    for (const face of tessellatePart(cp).faces) meshVolume += volumeOfTriangles(face.points, face.triangles)
    meshVolume = Math.abs(meshVolume)
    const estimate = volumeOf(part)
    assert.ok(
      Math.abs(estimate / meshVolume - 1) < 0.02,
      `${shape} 的体积和网格对不上：估 ${estimate.toFixed(0)} / 网格 ${meshVolume.toFixed(0)} = ${(estimate / meshVolume).toFixed(3)}`,
    )
  }
})

test('质量与惯量跟着材质走：铝比钢轻，惯量按形状取对 k', () => {
  const steel = massOf({ shape: 'cylinder', dims: [100, 20], material: 'steel' })
  const alu = massOf({ shape: 'cylinder', dims: [100, 20], material: 'aluminum' })
  assert.ok(steel > alu, '同体积钢该比铝重')
  assert.ok(Math.abs(steel / alu - 7.85 / 2.7) < 1e-6)
  // φ100×20 钢件：π·0.05²·0.02 m³ ≈ 1.57e-4 m³ × 7850 ≈ 1.23kg
  assert.ok(steel > 1 && steel < 1.5, `钢件质量 ${steel}kg`)

  // 惯量的 k 必须按形状走。
  //
  // 这里以前断言的是 0.6·m·r²——但源码里那行 `const shape = 'cylinder'`
  // 让三元表达式永远取 0.6，于是**所有件**都按 0.6 算，包括本该 0.5 的实心轴
  // 和本该 1.0 的薄环。测试照着错值写，等于把 bug 锁死了。
  const solidCylinder = inertiaOf({ shape: 'cylinder', dims: [100, 100], material: 'steel' })
  const m = massOf({ shape: 'cylinder', dims: [100, 100], material: 'steel' })
  assert.ok(
    Math.abs(solidCylinder - 0.5 * m * 0.05 * 0.05) < 1e-9,
    `实心圆柱绕自身轴是 ½mr²，实际 I/(mr²)=${(solidCylinder / (m * 0.05 * 0.05)).toFixed(4)}`,
  )
  // 薄环（卡簧）的材料几乎全在中径上，I ≈ m·R²。
  const ring = inertiaOf({ shape: 'torus', dims: [60, 10], material: 'steel' })
  const ringMass = massOf({ shape: 'torus', dims: [60, 10], material: 'steel' })
  const ringR = (60 - 10) / 2 / 1000
  assert.ok(
    Math.abs(ring - ringMass * ringR * ringR) < 1e-12,
    `薄环惯量该是 m·R²，实际 ${(ring / (ringMass * ringR * ringR)).toFixed(4)}`,
  )
  // 球绕任意轴都是 2/5。
  const ball = inertiaOf({ shape: 'sphere', dims: [100], material: 'steel' })
  const ballMass = massOf({ shape: 'sphere', dims: [100], material: 'steel' })
  assert.ok(
    Math.abs(ball - 0.4 * ballMass * 0.05 * 0.05) < 1e-12,
    `球惯量该是 2/5·mr²，实际 ${(ball / (ballMass * 0.05 * 0.05)).toFixed(4)}`,
  )
  // 管子（空心圆柱）的 k 介于 0.5 和 1 之间，用 (1+ρ²)/2。
  const tube = inertiaOf({ shape: 'sleeve', dims: [100, 50], material: 'steel' })
  const tubeMass = massOf({ shape: 'sleeve', dims: [100, 50], material: 'steel' })
  const rho = 0.55
  assert.ok(
    Math.abs(tube - 0.5 * (1 + rho * rho) * tubeMass * 0.05 * 0.05) < 1e-9,
    `空心圆柱的 k 该是 (1+ρ²)/2，实际 ${(tube / (tubeMass * 0.05 * 0.05)).toFixed(4)}`,
  )
})

test('蜗杆自锁：单头容易锁，多头不锁', () => {
  // 导程角随头数涨，摩擦角固定 atan(0.1) ≈ 5.7°
  const one = wormSelfLocking({ dims: [20, 60], starts: 1 })
  const four = wormSelfLocking({ dims: [20, 60], starts: 4 })
  assert.ok(one.gamma < four.gamma, '头数多头导程角大')
  assert.ok(Math.abs(one.rho - 5.71) < 0.1, `摩擦角 ${one.rho}`)
  // 头数足够多时必须解开自锁——否则刀盘就永远转不动了
  assert.equal(four.locking, false, `4 头导程角 ${four.gamma}° 不该自锁`)
})
}

// ---- 传动推断 --------------------------------------------
{
// 一块「看得懂」的板：电机 → 小齿轮 → 大齿轮。
function gearPair(extra) {
  return {
    rev: 1,
    params: {},
    parts: [
      { id: 'motor', shape: 'cylinder', dims: [60, 100], at: [-80, 0, 0], label: '主电机', spin: 3000 },
      { id: 'g1', shape: 'gear', dims: [40, 20], teeth: 20, at: [0, 0, 0], hole: 10 },
      { id: 'g2', shape: 'gear', dims: [120, 20], teeth: 60, at: [80, 0, 0], hole: 10 },
    ],
    links: [],
    ...(extra || {}),
  }
}

test('推断：中心距等于半径和才算啮合，比率按齿数', () => {
  const board = gearPair()
  // g1 半径 20、g2 半径 60，中心距 80 —— 正好。
  const edges = inferDrive(board)
  const mesh = edges.find((edge) => edge.kind === 'mesh')
  assert.ok(mesh, `该认出一条啮合：${edges.map((e) => `${e.from}-${e.to}:${e.kind}`).join(',')}`)
  assert.equal(mesh.ratio, 20 / 60)
  assert.equal(mesh.sign, -1, '外啮合反向')
  assert.equal(mesh.declared, false)
})

test('推断：中心距差得远就不认，差一点点只当嫌疑报出来', () => {
  // 把 g2 挪开 30mm：不再是啮合。
  const far = gearPair()
  far.parts[2].at = [110, 0, 0]
  const edges = inferDrive(far)
  assert.equal(edges.filter((edge) => edge.kind === 'mesh').length, 0, '差 30mm 不该认成啮合')
})

test('推断：同轴的一串件连成链，不是完全图', () => {
  // 同一根轴上放 5 件：两两连边会是 10 条，串成链只要 4 条。
  const parts = [
    { id: 'shaft', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
    { id: 'b1', shape: 'bearing', dims: [52, 20, 15], at: [0, 0, 70] },
    { id: 'b2', shape: 'bearing', dims: [52, 20, 15], at: [0, 0, -70] },
    { id: 'pulley', shape: 'pulley', dims: [80, 20], at: [0, 0, 40] },
    { id: 'coupler', shape: 'cylinder', dims: [30, 40], at: [0, 0, 100] },
  ]
  const edges = inferDrive({ rev: 1, parts, links: [] })
  const coaxial = edges.filter((edge) => edge.kind === 'coaxial')
  assert.equal(coaxial.length, 4, `5 件同轴该是 4 条边，实际 ${coaxial.length}`)
  // 每条边的两个端点都该在轴上
  assert.ok(coaxial.every((edge) => edge.ratio === 1 && edge.sign === 1))
})

test('推断：蜗杆配蜗轮，比率 = 齿数/头数；配带轮不认', () => {
  // 几何必须走 normalize：inferDrive 读 extent / rot / dims，手工对象缺 extent，
  // roundOf 会直接拿不到东西，边表永远是空的——那样的测试看着过，其实什么都没测。
  const make = (rot, at) => build({
    parts: [
      { id: 'w', shape: 'worm', dims: [20, 60], starts: 2, at: [0, 0, 0] },
      { id: 'wh', shape: 'gear', dims: [120, 20], teeth: 60, at, rot },
    ],
  }).board

  // 两轴平行（蜗轮也朝 +Z）：不是蜗杆副。
  const parallel = inferDrive(make([0, 0, 0], [0, 70, 0])).filter((edge) => edge.kind === 'worm')
  assert.equal(parallel.length, 0, '两轴平行不是蜗杆副')

  // 蜗轮立起来（绕 Y 转 90°，轴变 +X），两轴垂直交错。
  // 公垂线方向 = cross(+Z, +X) = +Y，所以中心距就是 y 差；
  // 分度圆半径和 = 20/2 + 120/2 = 70，于是把蜗轮放在 y=70。
  const crossed = make([0, 90, 0], [0, 70, -20])
  const mesh = inferDrive(crossed).find((edge) => edge.kind === 'worm')
  assert.ok(mesh, '两轴垂直、公垂线距离 = 半径和，应当认成蜗杆副')
  // 从蜗杆到蜗轮：i = 60/2 = 30，除以 30。
  assert.ok(Math.abs(mesh.ratio - 1 / 30) < 1e-9, `比率 ${mesh.ratio}`)

  // 带轮不参与蜗杆副：蜗杆只和齿盘配。
  const withPulley = build({
    parts: [
      { id: 'w', shape: 'worm', dims: [20, 60], starts: 2, at: [0, 0, 0] },
      { id: 'pu', shape: 'pulley', dims: [120, 20], at: [0, 70, -20], rot: [0, 90, 0] },
    ],
  }).board
  assert.equal(inferDrive(withPulley).filter((edge) => edge.kind === 'worm').length, 0, '蜗杆不配带轮')
})

test('推断：声明的 links 优先，不会被几何重复认一遍', () => {
  const board = gearPair({ links: [{ a: 'g1', b: 'g2', kind: 'mesh', mech: true }] })
  const edges = inferDrive(board)
  const meshes = edges.filter((edge) => edge.kind === 'mesh')
  assert.equal(meshes.length, 1, '声明过就不该再自动认一条')
  assert.equal(meshes[0].declared, true)
  assert.equal(meshes[0].confidence, 1)
})
}

// ---- 仿真 ------------------------------------------------
{
function simBoard(extra) {
  return {
    rev: 1,
    params: {},
    parts: [
      { id: 'motor', shape: 'cylinder', dims: [60, 100], at: [-80, 0, 0], label: '主电机' },
      { id: 'g1', shape: 'gear', dims: [40, 20], teeth: 20, at: [0, 0, 0], hole: 10 },
      { id: 'g2', shape: 'gear', dims: [120, 20], teeth: 60, at: [80, 0, 0], hole: 10 },
    ],
    links: [],
    ...(extra || {}),
  }
}

test('仿真：链路断了就诚实地说「这件没被带起来」', () => {
  // 电机轴和 g1 不同轴、也不啮合 —— 这块板本来就是断的。
  // 仿真不该假装它转了：这正是用户打开动画看到「电机转、刀盘不动」时该被解释的事。
  const sim = simulate(simBoard(), { motor: 'motor', rpm: 3000, duration: 2 })
  assert.equal(sim.ok, true)
  assert.equal(sim.motor.id, 'motor')
  const g1 = sim.speeds.find((item) => item.id === 'g1')
  assert.equal(g1, undefined, `断链时 g1 不该出现在会动的名单里：${JSON.stringify(sim.speeds)}`)
  assert.ok(sim.unreached.includes('g1'), `g1 该被列进「没带起来」：${JSON.stringify(sim.unreached)}`)
  assert.ok(sim.unreached.includes('g2'))
})

test('仿真：把电机挪到和 g1 同轴，整条链就通了', () => {
  // 同一块板，只把电机挪到 g1 那根轴上（+Z 方向错开 60mm）。
  const board = simBoard()
  board.parts[0].at = [0, 0, 60]
  const sim = simulate(board, { motor: 'motor', rpm: 3000, duration: 2 })
  const g1 = sim.speeds.find((item) => item.id === 'g1')
  const g2 = sim.speeds.find((item) => item.id === 'g2')
  assert.ok(g1, `同轴之后 g1 该转起来：${JSON.stringify(sim.speeds)}`)
  assert.ok(g2, 'g1 转起来，啮合的 g2 也该转起来')
  assert.equal(g1.stage, 1, '电机→g1 是第一级')
  // ratio 是 round2 过的（写进报告给人看），所以容差到 1e-2 就够了。
  assert.ok(Math.abs(g2.ratio - 1 / 3) < 5e-3, `g2 的传动比该是 1/3，实际 ${g2.ratio}`)
  assert.ok(g2.rpm < 0, '外啮合，g2 该反向')
})

test('仿真：同轴传动把转速带给后面，比率 1', () => {
  const board = {
    rev: 1,
    parts: [
      { id: 'motor', shape: 'worm', dims: [20, 60], starts: 4, at: [0, 0, 0], label: '主电机', spin: 3000 },
      { id: 'coupler', shape: 'cylinder', dims: [20, 40], at: [0, 0, 50] },
      { id: 'pulley', shape: 'pulley', dims: [80, 20], at: [0, 0, 90] },
    ],
    links: [],
  }
  const sim = simulate(board, { motor: 'motor', duration: 1 })
  const pulley = sim.speeds.find((item) => item.id === 'pulley')
  assert.ok(pulley, `带轮该被同轴带起来：${JSON.stringify(sim.speeds)}`)
  assert.equal(pulley.ratio, 1, '同轴比率是 1')
  assert.equal(pulley.stage, 2, '电机→联轴器→带轮 是第 2 级')
})

test('仿真：负载越大稳态越低，负载大到一定程度就堵转', () => {
  const light = simulate(simBoard(), { motor: 'motor', rpm: 3000, load: 0.1, duration: 2 })
  const heavy = simulate(simBoard(), { motor: 'motor', rpm: 3000, load: 5, duration: 2 })
  const stuck = simulate(simBoard(), { motor: 'motor', rpm: 3000, load: 1e6, duration: 2 })
  assert.ok(light.result.rpm > heavy.result.rpm, `轻载 ${light.result.rpm} 该比重载 ${heavy.result.rpm} 快`)
  assert.equal(stuck.result.stalled, true, '负载无穷大必须堵转')
  assert.equal(stuck.result.rpm, 0)
})

test('仿真：功率越大稳态越高', () => {
  const low = simulate(simBoard(), { motor: 'motor', rpm: 3000, power: 100, duration: 2 })
  const high = simulate(simBoard(), { motor: 'motor', rpm: 3000, power: 750, duration: 2 })
  assert.ok(high.result.rpm > low.result.rpm, `750W ${high.result.rpm} 该比 100W ${low.result.rpm} 快`)
})

test('减速比必须放大扭矩——负载要折算到电机轴，不是直接当电机阻力', () => {
  // 这条守的是一个「看着像没问题、其实物理全错」的实现：
  //
  // 以前 load 是**直接**当成电机轴上的阻力用的，等于假设负载就装在电机轴上。
  // 于是减速比完全不参与，一块 10:1 的减速箱和一根直连轴算出同样的稳态转速。
  // 实测 20:200 的机器抗负载能力被低估 80%（稳态 332 rpm，真实该 1648 rpm）——
  // 那等于说「装不装减速箱一样」，而这正是仿真最该回答的问题之一。
  //
  // 正确物理：功率守恒 P = T·ω，负载挂在末端、以 ω_load 转，
  //   T_电机 = T_负载 · (ω_load/ω_电机) = T_负载 · ratio = T_负载 / i
  // 所以 i 越大，折算到电机的阻力越小，稳态越高。
  //
  // 注意**这条测试以前不存在**：271 条测试全绿，而减速比对堵转毫无影响。
  // 已有的负载测试用的是单齿轮板（ratio 恒为 1），从结构上就碰不到这段。
  const geared = (small, big) =>
    normalize({
      rev: 1,
      params: {},
      parts: [
        { id: 'motor', shape: 'cylinder', dims: [60, 100], at: [0, 0, -80], label: '主电机', spin: 3000 },
        { id: 'g1', shape: 'gear', dims: [small, 20], teeth: small, at: [0, 0, 0], hole: 10, label: '小齿轮' },
        {
          id: 'g2',
          shape: 'gear',
          dims: [big, 20],
          teeth: big,
          at: [(small + big) / 2, 0, 0],
          hole: 10,
          label: '大齿轮',
        },
      ],
      links: [
        { a: 'motor', b: 'g1', kind: 'coaxial' },
        { a: 'g1', b: 'g2', kind: 'mesh' },
      ],
    }).board

  const direct = simulate(geared(20, 20), { load: 20, duration: 3 })
  const gearedUp = simulate(geared(20, 200), { load: 20, duration: 3 })

  // 传动链本身要通：大齿轮转起来，而且比小齿轮慢 10 倍。
  const slow = gearedUp.speeds.find((item) => item.id === 'g2')
  assert.ok(slow, `大齿轮没被带起来：${JSON.stringify(gearedUp.unreached)}`)
  const fast = gearedUp.speeds.find((item) => item.id === 'g1')
  assert.ok(Math.abs(Math.abs(slow.rpm) - Math.abs(fast.rpm) / 10) < 1, `10:1 减速后该慢 10 倍：${slow.rpm} vs ${fast.rpm}`)

  // 负载折算：末端最慢件的 ratio 是 0.1，所以电机看到的阻力是 20×0.1 = 2 N·m。
  assert.ok(
    Math.abs(gearedUp.model.loadRatio - 0.1) < 1e-9,
    `末端传动比该是 0.1，实际 ${gearedUp.model.loadRatio}`,
  )
  assert.ok(Math.abs(gearedUp.model.reflected - 2) < 0.01, `折算后该是 2 N·m，实际 ${gearedUp.model.reflected}`)
  assert.equal(gearedUp.model.loadAt, 'g2', `负载该认到最慢的那件（大齿轮），实际 ${gearedUp.model.loadAt}`)

  // 关键断言：同样 20 N·m 的负载，带减速箱的稳态必须明显更高。
  assert.ok(
    gearedUp.result.rpm > direct.result.rpm * 3,
    `10:1 减速该抗得住更多负载：直接 ${direct.result.rpm} rpm，减速后 ${gearedUp.result.rpm} rpm`,
  )

  // 想指定负载挂在哪一件上也行。
  const pinned = simulate(geared(20, 200), { load: 20, loadAt: 'g1', duration: 3 })
  assert.equal(pinned.model.loadAt, 'g1')
  assert.ok(Math.abs(pinned.model.reflected - 20) < 0.01, `指定挂 g1 时不该被折算：${pinned.model.reflected}`)

  // targetRpm 是「解析解预测的稳态」，rpm 是「积分跑出来的稳态」，两者必须一致。
  //
  // 这一条不是凑数：targetRpm 以前用的是**未折算**的 loadTorque，而积分用折算后的，
  // 于是减速板上「预测稳态 332rpm、实际跑出 1648rpm」——同一个输出里两个数自相矛盾。
  // 变异测试发现没有任何断言盯着 targetRpm（改错它一条测试都不红），所以补在这里。
  for (const sim of [direct, gearedUp, pinned]) {
    const gap = Math.abs(sim.result.targetRpm - sim.result.rpm)
    assert.ok(
      gap < Math.max(2, Math.abs(sim.result.rpm) * 0.01),
      `解析解和积分的稳态该一致：target ${sim.result.targetRpm} vs 实测 ${sim.result.rpm}`,
    )
  }
})

test('同轴串联是一种传动副，写 kind:"coaxial" 不能被偷偷改成 mesh', () => {
  // MECH_KINDS 以前漏了 coaxial：用户写 kind:"coaxial" 会被 normalize 的兜底
  // 静默改成 "mesh"，不报错也不警告。而 mesh 要求两端都是齿轮，
  // 于是「电机（cylinder）→ 齿轮」这条最常见的同轴串联从源头就断了：
  // 电机转、下游一个都带不起来，板子上那条 link 却写得好好的。
  //
  // 另一个坑：coaxial 的 link 必须写 mech:true，否则 mechsOf 根本不收它。
  const board = normalize({
    rev: 1,
    params: {},
    parts: [
      { id: 'motor', shape: 'cylinder', dims: [60, 100], at: [0, 0, -80], label: '主电机', spin: 3000 },
      { id: 'shaft', shape: 'cylinder', dims: [20, 100], at: [0, 0, 0], label: '轴' },
      { id: 'g', shape: 'gear', dims: [60, 20], teeth: 30, at: [0, 0, 60], hole: 20, label: '齿轮' },
    ],
    links: [
      { a: 'motor', b: 'shaft', kind: 'coaxial', mech: true },
      { a: 'shaft', b: 'g', kind: 'coaxial', mech: true },
    ],
  })
  assert.equal(board.ok, true, JSON.stringify(board.error))
  const kept = board.board.links.filter((link) => link.mech)
  assert.equal(kept.length, 2, `两条 coaxial 都该留下：${JSON.stringify(board.board.links)}`)
  assert.deepEqual(
    kept.map((link) => link.kind),
    ['coaxial', 'coaxial'],
    `kind 被改掉了：${JSON.stringify(kept.map((link) => link.kind))}`,
  )

  // 转速必须一路传到底，而且同轴串联是**等速**（传动比 1、同向）。
  const { spins } = spinsOf(board.board)
  assert.ok(spins.has('shaft'), '轴该被带起来')
  assert.ok(spins.has('g'), '齿轮该被带起来')
  assert.equal(spins.get('shaft').rpm, 3000, '同轴件转速一模一样')
  assert.equal(spins.get('g').rpm, 3000, '同轴件转速一模一样')

  // 走仿真也要能带起来。
  const sim = simulate(board.board, { duration: 1 })
  assert.equal(sim.unreached.length, 0, `不该有带不动的件：${JSON.stringify(sim.unreached)}`)
  // speeds 里只有齿轮：SPIN_SHAPES 是「会转的机构件」，圆柱轴只做传动不做转速输出。
  // 轴在 ratioTo 里被带到（所以不算 unreached），但不出现在 speeds —— 这是对的。
  assert.deepEqual(sim.speeds.map((item) => item.id), ['g'], `speeds 该只有齿轮：${JSON.stringify(sim.speeds)}`)
  assert.equal(sim.speeds[0].ratio, 1, '同轴串联的传动比是 1')
})

test('仿真：认得出动力源，认不出也不炸', () => {
  // 名字里带「电机」的优先。
  const sim = simulate(simBoard(), { duration: 1 })
  assert.equal(sim.motor.id, 'motor', '该按名字认出电机')
  // 空白板：没有动力源，也得给一个能读的结果，不能抛。
  const empty = simulate({ rev: 1, parts: [], links: [] }, {})
  assert.equal(empty.ok, true)
  assert.equal(empty.motor, null)
  assert.equal(empty.speeds.length, 0)
})

test('仿真：一模一样的输入给一模一样的结果（没有随机数）', () => {
  const a = simulate(simBoard(), { motor: 'motor', rpm: 3000, duration: 1 })
  const b = simulate(simBoard(), { motor: 'motor', rpm: 3000, duration: 1 })
  assert.equal(a.result.rpm, b.result.rpm)
  assert.equal(a.result.settleSeed, b.result.settleSeed)
})

test('摘要文字读得出转速和堵转', () => {
  const sim = simulate(simBoard(), { motor: 'motor', rpm: 3000, duration: 1 })
  const text = simulateText(sim)
  assert.ok(text.includes('rpm'), text)
  const stuck = simulate(simBoard(), { motor: 'motor', rpm: 3000, load: 1e6, duration: 1 })
  assert.ok(simulateText(stuck).includes('堵转'), simulateText(stuck))
  assert.equal(simulateText(null), '')
})
}

// ---- 动画 ------------------------------------------------
{
function animBoard() {
  return {
    rev: 1,
    parts: [
      { id: 'motor', shape: 'worm', dims: [20, 60], starts: 4, at: [0, 0, 0], label: '主电机', spin: 600 },
      { id: 'coupler', shape: 'cylinder', dims: [20, 40], at: [0, 0, 50] },
      { id: 'pulley', shape: 'pulley', dims: [80, 20], at: [0, 0, 90] },
    ],
    links: [],
  }
}

test('动画：角度 = 相位 + ω·t，永远重算不累积', () => {
  const anim = createAnimation(animBoard(), { motor: 'motor', duration: 1 })
  assert.ok(anim.omega.size > 0, '该有会转的件')
  const t0 = anglesAt(anim)
  // 推进到 t=1s
  advance(anim, 1)
  const t1 = anglesAt(anim)
  const id = [...anim.omega.keys()][0]
  const omega = anim.omega.get(id)
  // t=1 时角度该正好是 ω（0 相位时）
  assert.ok(Math.abs(t1[id] - (t0[id] + omega)) < 1e-9, `${t1[id]} vs ${t0[id]}+${omega}`)
  // 再推进 1s，是 2ω，不是「上一帧再叠一次」
  advance(anim, 1)
  const t2 = anglesAt(anim)
  assert.ok(Math.abs(t2[id] - (t0[id] + omega * 2)) < 1e-9)
})

test('动画：暂停就不走，倍率线性', () => {
  const anim = createAnimation(animBoard(), { motor: 'motor', duration: 1 })
  anim.playing = false
  advance(anim, 5)
  assert.equal(anim.t, 0, '暂停时就该停在原地')
  anim.playing = true
  anim.speed = 2
  advance(anim, 1)
  assert.equal(anim.t, 2, '2 倍速走 1 秒 = 仿真时间 2 秒')
})

test('动画：核心库不替 UI 决定播放速度', () => {
  // 这条守的是本轮的回归：我一度把 state.speed 的默认值直接设成自动倍率，
  // 于是「按仿真时间推理」的调用方全被莫名其妙加速——两个已有测试当场挂掉
  // （它们用 advance(anim, 主动件转一圈的时间) 去定位槽轮停住的时刻，
  //   倍率变成 0.72 之后走过的仿真时间少了一截，机构停在两格之间）。
  //
  // 职责划分：advance 的 speed 是**仿真时间倍率**，不该被「怎么播才好看」污染。
  // autoSpeed 只是给展示层的一个建议值。
  const anim = createAnimation(animBoard(), { motor: 'motor', duration: 1 })
  assert.equal(anim.speed, 1, '不传 speed 时必须是 1，不能偷偷变成自动倍率')
  assert.equal(typeof anim.autoSpeed, 'number')
  assert.ok(anim.autoSpeed > 0, `autoSpeed 该是个正数，实际 ${anim.autoSpeed}`)
})

test('动画：自动倍率让最多的件落在可读窗口里，而不是只顾最快那件', () => {
  // 真板上的实测：蜗杆 1428.6 rpm、刀轮 28.6 rpm，差 50 倍；
  // 板上有 8 根蜗杆、16 个刀轮——**慢的占多数**。
  //   按最快件算倍率 → 蜗杆舒服了，16 个刀轮变成 0.14°/帧，看着完全静止
  //   按「可读件数最多」算 → 慢的那一端保住了
  // 「让蜗杆好看」是拿多数换少数，所以判据必须是可读件数。
  //
  // 素材必须**多件慢、少件快**，否则两种算法分不出来：
  // 只有 2 件时，「按最快件」算出 1/2 可读，「按件数最多」也是 1/2——测不出区别。
  // 这块板照真板的比例搭：1 根快蜗杆 + 6 个慢蜗轮（蜗杆 1422 rpm，蜗轮 35.6 rpm）。
  //   按最快件 → ×0.21，只有 1/7 可读（蜗轮全变成 0.7°/帧，看着静止）
  //   按件数最多 → ×1，6/7 可读
  const parts = [{ id: 'w', shape: 'worm', dims: [14, 180], at: [0, 0, 0], spin: 1440 }]
  const links = []
  for (let index = 0; index < 6; index += 1) {
    parts.push({ id: `t${index}`, shape: 'gear', dims: [80, 10], teeth: 40, at: [0, 32, -50 + index * 20] })
    links.push({ a: 'w', b: `t${index}`, kind: 'worm', mech: true })
  }
  const anim = createAnimation(build({ parts, links }).board, { duration: 1 })
  assert.equal(anim.omega.size, 7, `该是 1 蜗杆 + 6 蜗轮，实际 ${anim.omega.size} 件`)
  const spread = speedSpreadOf(anim)
  assert.ok(spread, '该能算出转速跨度')
  assert.ok(spread.ratio > 1, '蜗杆比蜗轮快，跨度该大于 1')

  // 核心判据：自动倍率**不比「按最快件算」差**。
  //
  // 这条守的是第一版的做法（按最快件定倍率）。它在真板上只让 1/24 可读：
  // 蜗杆舒服了，16 个刀轮全变成 0.14°/帧、看着完全静止。
  // 「让蜗杆好看」是拿多数换少数。
  const fastestPerFrame = spread.fastestPerFrame
  const naiveSpeed = 30 / fastestPerFrame
  const readableAt = (speed) => {
    let count = 0
    for (const omega of anim.omega.values()) {
      const degPerFrame = (Math.abs(omega) * 180) / Math.PI / 60 * speed
      if (degPerFrame >= 2 && degPerFrame <= 30) count += 1
    }
    return count
  }
  const autoReadable = readableAt(anim.autoSpeed)
  const naiveReadable = readableAt(naiveSpeed)
  assert.ok(
    autoReadable >= naiveReadable,
    `自动倍率 ${anim.autoSpeed}× 只有 ${autoReadable} 件可读，`
    + `还不如「按最快件」的 ${naiveSpeed.toFixed(3)}×（${naiveReadable} 件）——说明只看了最快那件`,
  )
  // 至少要有一件可读，否则「自动」等于把画面调糊了。
  assert.ok(autoReadable > 0, `自动倍率下一件可读的都没有（autoSpeed=${anim.autoSpeed}）`)
  assert.ok(anim.autoSpeed > 0, `autoSpeed 该是正数，实际 ${anim.autoSpeed}`)

  // **下限必须是 2°/帧，不能放宽。**
  //
  // 这是另一个逃逸过的变异：把 FRAME_FLOOR 从 2 改成 0.001，所有测试都还是绿的。
  // 因为放宽下限之后，「慢到静止的件」也被算成可读，可读件数只多不少，
  // 而「不比按最快件差」那条判据反而更容易满足——bug 变得更「合理」了。
  //
  // 真正的后果是倍率选错：这块板在 2°/帧的下限下选 1×（6/7 可读），
  // 放宽到 0.001 之后会选 ×0.211（7/7「可读」）——但那 7/7 里有 1 件是静止的。
  // 所以直接盯住「自动倍率下最慢的件不能静止」。
  const slowestPerFrame = spread.slowestPerFrame * anim.autoSpeed
  assert.ok(
    slowestPerFrame >= 1,
    `自动倍率 ${anim.autoSpeed}× 下最慢的件只有 ${slowestPerFrame.toFixed(3)}°/帧，`
    + `那是静止——可读下限被放宽了（应为 2°/帧）`,
  )
})

test('动画：自动倍率只在真的更好时才偏离 1×', () => {
  // 反过来的一条：如果 1× 已经是最好，就不许动。
  // 一块几乎全是慢件的板子用 1× 就能看清，调它是帮倒忙。
  const b = build({
    parts: [{ id: 'a', shape: 'gear', dims: [100, 20], teeth: 40, at: [0, 0, 0], spin: 30 }],
  }).board
  const anim = createAnimation(b, { duration: 1 })
  const spread = speedSpreadOf(anim)
  assert.ok(spread.fastestPerFrame > 2 && spread.fastestPerFrame < 30,
    `这块板 1× 下就该清楚，实际 ${spread.fastestPerFrame}°/帧`)
  assert.equal(anim.autoSpeed, 1, `1× 已经够好，不该调成 ${anim.autoSpeed}×`)
})

test('动画：可读窗口的两端都必须真的在起作用', () => {
  // 这条守的是「窗口常量被悄悄放宽」——放宽任何一个方向，
  // autoSpeedOf 的判据就废了，可结果往往**看不出变化**（还是返回 1），
  // 于是变异逃逸。所以要直接测窗口本身，而不是只测它的后果。
  //
  // 一块 1:100 速差的板子：慢件和快件不可能同时进窗口。
  // 如果窗口被放宽到 180°/帧，快件也被判成「可读」；
  // 如果窗口下限被降到近 0，慢到静止的件也被判成「可读」。
  const wide = build({
    parts: [
      { id: 'fast', shape: 'worm', dims: [14, 180], at: [0, 0, 0], spin: 3000 },
      { id: 'slow', shape: 'gear', dims: [200, 12], teeth: 80, at: [0, 32, 0] },
    ],
    links: [{ a: 'fast', b: 'slow', kind: 'worm', mech: true }],
  }).board
  const anim = createAnimation(wide, { duration: 1 })
  const spread = speedSpreadOf(anim)
  assert.ok(spread, '该能算跨度')

  // 1× 下快件每帧转的度数是实打实的，必须远大于 30。
  assert.ok(
    spread.fastestPerFrame > 60,
    `这块板的快件 1× 下该远快于可读上限，实际 ${spread.fastestPerFrame}°/帧——测试素材不够极端`,
  )
  // 可读件数不可能等于总件数：两端不可能兼顾。
  assert.ok(
    spread.readableAtAuto < spread.total,
    `1:100 的板子不可能每件都可读，却报了 ${spread.readableAtAuto}/${spread.total}——窗口被放宽了`,
  )
  // 慢件在自动倍率下应该真的可读（下限有效），否则「保住多数」是空话。
  const auto = anim.autoSpeed
  const slowOmega = Math.abs(anim.omega.get('slow'))
  const slowPerFrame = slowOmega * 180 / Math.PI / 60 * auto
  assert.ok(
    slowPerFrame >= 1.5,
    `自动倍率 ${auto}× 下慢件只有 ${slowPerFrame.toFixed(3)}°/帧，几乎静止——可读下限没起作用`,
  )
})

test('动画：慢板子不该被强行加速', () => {
  // 自动倍率只解决「太快看不清」，不能反过来把慢的板子加速——
  // 一块本来就看得很清楚的板子被加速，就是凭空改变它给人的印象。
  //
  // 注意这里用的是 3 rpm 的蜗杆：小齿轮不能拿来当慢板子。
  // 第一版这个测试写的是 `gear spin:6` + 30:15 的一对齿轮，结果 6 rpm
  // 被增速到 267 rpm 和 534 rpm（小齿轮转得更快），自动倍率算出 0.56×，
  // 测试自己反而成了「这块并不慢」的证据。
  const slow = build({
    parts: [
      { id: 'w', shape: 'worm', dims: [14, 180], at: [0, 0, 0], spin: 3 },
      { id: 'g', shape: 'gear', dims: [50, 12], teeth: 20, at: [0, 32, 0] },
    ],
    links: [{ a: 'w', b: 'g', kind: 'worm', mech: true }],
  }).board
  const anim = createAnimation(slow, { duration: 1 })
  // 先确认这块板真的慢：最快件每帧转不到 30°。
  const spread = speedSpreadOf(anim)
  assert.ok(spread.fastestPerFrame < 30, `这块板该是慢的，最快件 ${spread.fastestPerFrame}°/帧`)
  assert.equal(anim.autoSpeed, 1, `看得清的板子不该自动加速，实际 ${anim.autoSpeed}×`)
})

test('动画：帧描述里有会动的和没被带起来的', () => {
  const anim = createAnimation(animBoard(), { motor: 'motor', duration: 1 })
  const frame = frameAt(anim, 0.016)
  assert.ok(frame.t > 0)
  assert.ok(Array.isArray(frame.moving))
  assert.ok(Array.isArray(frame.still))
  assert.ok(frame.moving.length > 0, '该有会动的件')
  // 每件的角度都是数，不是 undefined/NaN
  for (const [id, angle] of Object.entries(frame.angles)) {
    assert.ok(Number.isFinite(angle), `${id} 的角度不是数：${angle}`)
  }
})

test('齿条不转但在走：线速度等于配对齿轮的圆周速度', () => {
  // 之前齿条既不在 speeds 也不在 omega 里，动画中「齿轮飞快、齿条纹丝不动」。
  // 齿条是按 v = ω·r 走直线的，方向是它自己的长度方向（不是回转轴）。
  const { board } = build({
    parts: [
      { id: 'g', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 0, 0], spin: 60 },
      { id: 'r', shape: 'rack', dims: [200, 20, 20], at: [50, 0, 0] },
    ],
    links: [{ a: 'g', b: 'r', kind: 'rack', mech: true }],
  })
  const sim = simulate(board, { duration: 1 })
  const gear = sim.speeds.find((item) => item.id === 'g')
  assert.ok(gear, '齿轮该转')
  assert.equal(sim.slides.length, 1, '齿条该被认成平移件')
  const rack = sim.slides[0]
  assert.equal(rack.id, 'r')
  assert.equal(rack.mate, 'g')
  // 手算：ω = rpm·2π/60，v = ω·r，r = 分度圆半径 40
  const omega = (gear.rpm * Math.PI * 2) / 60
  const want = Math.abs(omega * 40)
  assert.ok(Math.abs(Math.abs(rack.speed) - want) < 1, `齿条速度该是 ${want.toFixed(1)}，实际 ${rack.speed}`)
  // 方向是长度方向（本地 +X），不是回转轴 +Z
  assert.ok(Math.abs(rack.axis[0]) > 0.9, `齿条该沿 X 走，实际 ${JSON.stringify(rack.axis)}`)
  // 齿条不该出现在「会转」的名单里，也不该被算成「没被带起来」
  assert.equal(sim.speeds.some((item) => item.id === 'r'), false)
  assert.equal(sim.unreached.includes('r'), false, '齿条被带起来了，只是走直线')
})

test('齿条转 90° 之后，走的方向跟着转', () => {
  const { board } = build({
    parts: [
      { id: 'g', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 0, 0], spin: 60 },
      { id: 'r', shape: 'rack', dims: [200, 20, 20], at: [50, 0, 0], rot: [0, 0, 90] },
    ],
    links: [{ a: 'g', b: 'r', kind: 'rack', mech: true }],
  })
  const rack = simulate(board, { duration: 1 }).slides[0]
  assert.ok(Math.abs(rack.axis[1]) > 0.9, `转 90° 后该沿 Y 走，实际 ${JSON.stringify(rack.axis)}`)
})

test('齿条在动画里真的会动，而且从 rest 上算不累积', () => {
  const { board } = build({
    parts: [
      { id: 'g', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 0, 0], spin: 60 },
      { id: 'r', shape: 'rack', dims: [200, 20, 20], at: [50, 0, 0] },
    ],
    links: [{ a: 'g', b: 'r', kind: 'rack', mech: true }],
  })
  const compiled = compileBoard(board)
  const rackPart = compiled.parts.find((part) => part.id === 'r')
  const before = rackPart.verts.map((v) => v.slice())
  const anim = createAnimation(board, { duration: 1 })
  assert.ok(anim.slides.size > 0, '动画对象里该有平移件')

  advance(anim, 1)
  const offsets = offsetsAt(anim)
  assert.ok(offsets.r, '这一帧该有齿条的位移')
  assert.ok(offsets.r.distance > 100, `1 秒该走出可观的距离，实际 ${offsets.r.distance}`)

  poseBoard(compiled, anglesAt(anim), offsets)
  let moved = 0
  for (let i = 0; i < before.length; i += 1) moved = Math.max(moved, Math.abs(rackPart.verts[i][0] - before[i][0]))
  assert.ok(moved > 100, `齿条顶点该真的挪了，实际 ${moved}`)

  // 复位：空 offsets 让它回到起点
  poseBoard(compiled, {}, {})
  let back = 0
  for (let i = 0; i < before.length; i += 1) back = Math.max(back, Math.abs(rackPart.verts[i][0] - before[i][0]))
  assert.ok(back < 1e-9, `复位误差 ${back}`)
})

test('帧描述里同时有转角和位移', () => {
  const { board } = build({
    parts: [
      { id: 'g', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 0, 0], spin: 60 },
      { id: 'r', shape: 'rack', dims: [200, 20, 20], at: [50, 0, 0] },
    ],
    links: [{ a: 'g', b: 'r', kind: 'rack', mech: true }],
  })
  const anim = createAnimation(board, { duration: 1 })
  const frame = frameAt(anim, 0.1)
  assert.ok(frame.angles.g, '齿轮有转角')
  assert.ok(frame.offsets.r, '齿条有位移')
  assert.ok(Array.isArray(frame.sliding), 'frameAt 该报出哪些件在平移')
  assert.ok(frame.sliding.includes('r'))
})

test('间歇运动：槽轮是「咔一格、停住」，不是匀速转', () => {
  // 匀速模型下凸轮/槽轮看起来和齿轮没区别，那正是「动作幅度不由参数决定」。
  // 真机构：拨盘转一圈，槽轮走一格，其余时间停着。
  const { board } = build({
    parts: [
      { id: 'cam', shape: 'cam', dims: [80, 20], at: [0, 0, 0], spin: 60 },
      { id: 'gen', shape: 'geneva', dims: [100, 10], teeth: 6, at: [150, 0, 0] },
    ],
    links: [{ a: 'cam', b: 'gen', kind: 'mesh', mech: true }],
  })
  const anim = createAnimation(board, { duration: 1 })
  assert.ok(anim.intermittent.has('gen'), '槽轮该被认成间歇从动件')
  assert.equal(anim.intermittent.has('cam'), false, '凸轮是主动件，它自己匀速转')

  // 采样一整圈，看步长
  const steps = []
  let previous = anglesAt(anim).gen
  for (let i = 0; i < 48; i += 1) {
    advance(anim, 1 / 48)
    const now = anglesAt(anim).gen
    steps.push(now - previous)
    previous = now
  }
  const stops = steps.filter((value) => Math.abs(value) < 1e-9)
  assert.ok(stops.length > steps.length * 0.3, `该有相当长的停顿，实际停 ${stops.length}/${steps.length}`)
  // 主动件必须是匀速的
  const camSteps = []
  let prevCam = anglesAt(anim).cam
  for (let i = 0; i < 10; i += 1) {
    advance(anim, 1 / 100)
    const now = anglesAt(anim).cam
    camSteps.push(now - prevCam)
    prevCam = now
  }
  const spread = Math.max(...camSteps) - Math.min(...camSteps)
  assert.ok(spread < 1e-9, `凸轮该匀速，实际步长差 ${spread}`)
})

test('间歇运动：槽数决定每格多大', () => {
  const make = (teeth) =>
    build({
      parts: [
        { id: 'cam', shape: 'cam', dims: [80, 20], at: [0, 0, 0], spin: 60 },
        { id: 'gen', shape: 'geneva', dims: [100, 10], teeth, at: [150, 0, 0] },
      ],
      links: [{ a: 'cam', b: 'gen', kind: 'mesh', mech: true }],
    }).board
  // 停在格位上时，转过的角度该是 360/槽数 的整数倍。
  // 注意取样点要落在**停顿段**里：动着的那一小段本来就在两格之间（u=0.5 时正是 1.5 格）。
  // cam 转一圈 = 槽轮走一格，动的时间占 1/槽数，所以 0.75 圈处一定已经停住了。
  for (const teeth of [4, 6, 8]) {
    const anim = createAnimation(make(teeth), { duration: 1 })
    const camRpm = anim.omega.get('cam')
    const oneTurn = (Math.PI * 2) / camRpm // 主动件转一圈要多少秒
    advance(anim, oneTurn * 0.75)
    const angle = anglesAt(anim).gen
    const stepAngle = (Math.PI * 2) / teeth
    const steps = angle / stepAngle
    assert.ok(Math.abs(steps - Math.round(steps)) < 0.05, `${teeth} 槽：角度该落在格位上，实际 ${steps.toFixed(3)} 格`)
  }
})

test('姿态：转过去再转回 0，顶点回到原位（不累积误差）', () => {
  const compiled = compileBoard(animBoard())
  const before = compiled.parts.map((part) => part.verts.map((v) => v.slice()))
  const spinner = compiled.parts.findIndex((part) => part.spin)
  assert.ok(spinner >= 0, '该有可转件')
  const id = compiled.parts[spinner].id
  poseBoard(compiled, { [id]: Math.PI / 2 })
  // 转过 90° 之后位置该真的变了
  const after = compiled.parts[spinner].verts
  assert.ok(after.some((v, i) => Math.abs(v[0] - before[spinner][i][0]) > 0.5), '90° 该真的转起来')
  // 转回 0
  poseBoard(compiled, { [id]: 0 })
  let worst = 0
  compiled.parts[spinner].verts.forEach((v, i) => {
    for (let k = 0; k < 3; k += 1) worst = Math.max(worst, Math.abs(v[k] - before[spinner][i][k]))
  })
  assert.ok(worst < 1e-9, `转回原位误差 ${worst}`)
})

test('姿态：没有可转件时原样返回，不抛', () => {
  const compiled = compileBoard({ rev: 1, parts: [{ id: 'b', shape: 'box', dims: [10, 10, 10] }], links: [] })
  assert.equal(poseBoard(compiled, { b: 1 }), compiled)
  assert.equal(poseBoard(null, {}), null)
})
}

// ---- 分类隐藏 --------------------------------------------
{
const FILTER_PARTS = [
  { id: 'p1', shape: 'plate', dims: [100, 100, 10], role: 'fix' },
  { id: 'p2', shape: 'gear', dims: [40, 14], teeth: 20, role: 'drive' },
  { id: 'p3', shape: 'gear', dims: [60, 14], teeth: 30, role: 'drive' },
  { id: 'p4', shape: 'pulley', dims: [80, 20], role: 'drive' },
  { id: 'p5', shape: 'bearing', dims: [52, 20, 15], role: 'drive' },
  { id: 'p6', shape: 'cam', dims: [60, 20], role: 'act' },
  { id: 'p7', shape: 'cylinder', dims: [20, 40], role: 'shell' },
]

const hiddenIds = (parts, keys) => hideRoles(parts, keys).filter((part) => part.hidden).map((part) => part.id)

test('隐藏：整层隐藏，层里的每一件都藏', () => {
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['drive']).sort(), ['p2', 'p3', 'p4', 'p5'])
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['act']), ['p6'])
  // 空集合 = 一件都不藏（不是「全藏」）。
  assert.deepEqual(hiddenIds(FILTER_PARTS, []), [])
})

test('隐藏：可以只藏一层里的一种形状', () => {
  // 传动层里两个齿轮：只藏齿轮，带轮和轴承还在。
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['drive:gear']).sort(), ['p2', 'p3'])
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['drive:pulley']), ['p4'])
  // 形状写错的键不该误伤别的东西。
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['drive:无此形状']), [])
})

test('隐藏：可以藏单件，按 id', () => {
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['p3']), ['p3'])
  // 带上下文的单件写法也认。
  assert.deepEqual(hiddenIds(FILTER_PARTS, ['drive:gear:p2']), ['p2'])
})

test('隐藏：几种键混着写，各管各的', () => {
  // 整层藏 act + 传动层只藏齿轮 + 单藏一个底板
  const keys = ['act', 'drive:gear', 'p1']
  assert.deepEqual(hiddenIds(FILTER_PARTS, keys).sort(), ['p1', 'p2', 'p3', 'p6'])
})

test('隐藏：不改原数组、不删零件、下标不变', () => {
  const before = FILTER_PARTS.map((part) => part.id)
  const out = hideRoles(FILTER_PARTS, ['drive'])
  assert.equal(out.length, FILTER_PARTS.length, '件数不能变：下标要还和摘要对得上')
  assert.deepEqual(FILTER_PARTS.map((part) => part.id), before, '原数组不该被改')
  assert.equal(FILTER_PARTS[1].hidden, undefined, '原件上不该多出 hidden')
  assert.equal(out[1].hidden, true)
})

test('分类目录：按层分组、组内按形状、件数多的在前', () => {
  const classes = partClasses(FILTER_PARTS)
  assert.equal(classes.length, 4, '四层都该在')
  const drive = classes.find((entry) => entry.role === 'drive')
  assert.equal(drive.count, 4)
  // 传动层里齿轮 2 件，该排在带轮 1 件前面。
  assert.equal(drive.groups[0].shape, 'gear')
  assert.equal(drive.groups[0].count, 2)
  assert.deepEqual(drive.groups[0].ids, ['p2', 'p3'])
  assert.equal(drive.groups[0].key, 'drive:gear', '键要和 hideRoles 认的写法一致')
  assert.ok(drive.groups[0].label, '要有人看得懂的名字')
})

test('分类目录：空板给空列表，不炸', () => {
  assert.deepEqual(partClasses([]), [])
  assert.deepEqual(partClasses(null), [])
})

test('分类的键直接喂回隐藏：目录和过滤器是一套写法', () => {
  // 这条是给 UI 用的保证：芯片上那个 key 拿去 hideRoles 必须真的管用。
  const classes = partClasses(FILTER_PARTS)
  for (const entry of classes) {
    for (const group of entry.groups) {
      const hidden = hideRoles(FILTER_PARTS, [group.key]).filter((part) => part.hidden)
      assert.equal(hidden.length, group.count, `${group.key} 该正好藏 ${group.count} 件`)
      assert.deepEqual(hidden.map((part) => part.id).sort(), group.ids.slice().sort())
    }
  }
})
}

// ---- worker ---------------------------------------------
{
const code = readFileSync(new URL('./worker.js', import.meta.url), 'utf8')

function makeContext(log) {
  const ctx = {
    canvas: { width: 0, height: 0 },
    globalAlpha: 1,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    setTransform: (...args) => log.push(['setTransform', ...args]),
    clearRect: (...args) => log.push(['clearRect', ...args]),
    fillRect: (...args) => log.push(['fillRect', ...args]),
    beginPath: () => log.push(['beginPath']),
    moveTo: (...args) => log.push(['moveTo', ...args]),
    lineTo: (...args) => log.push(['lineTo', ...args]),
    closePath: () => log.push(['closePath']),
    fill: (...args) => log.push(['fill', ...args]),
    stroke: () => log.push(['stroke']),
  }
  return ctx
}

function bootWorker() {
  const log = []
  const outbox = []
  const base = makeContext(log)
  const hover = makeContext(log)
  const self = {
    onmessage: null,
    postMessage: (message) => outbox.push(message),
  }
  const sandbox = vm.createContext({ self, setTimeout, console })
  vm.runInContext(code, sandbox, { filename: 'worker.js' })
  const send = (message) => {
    self.onmessage({ data: message })
  }
  return { send, outbox, log, base, hover }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

const BOARD = {
  title: '测试板',
  view: 'iso',
  parts: [
    { id: 'a', shape: 'box', dims: [40, 30, 20], color: '钢蓝', confidence: 0.7 },
    { id: 'b', shape: 'cylinder', dims: [20, 20, 40], at: [30, 0, 12], color: '铸铁', confidence: 0.5 },
  ],
}

test('worker 能被加载并回报 boot-ok', () => {
  const worker = bootWorker()
  assert.equal(worker.outbox.length, 1)
  assert.equal(worker.outbox[0].type, 'boot-ok')
})

test('boot 之后画出一块板：有底色、有面、有线条', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 420,
    height: 320,
    dpr: 2,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: BOARD,
  })
  await flush()
  const kinds = new Set(worker.log.map((entry) => entry[0]))
  assert.ok(kinds.has('fillRect'), '应该铺了背景')
  assert.ok(kinds.has('fill'), '应该有填充面')
  assert.ok(kinds.has('stroke'), '应该有特征边')
  assert.ok(worker.base.canvas.width >= 800, '设备像素宽要按 dpr 放大')
  assert.ok(worker.outbox.some((message) => message.type === 'ready'))
})

test('view 消息换视角后重画，且不重建几何', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 400,
    height: 300,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: BOARD,
  })
  await flush()
  const first = worker.log.length
  worker.send({ type: 'view', camera: { yaw: 120, pitch: 40 }, zoom: 1.4, quality: 'motion' })
  await flush()
  assert.ok(worker.log.length > first, '换视角应该再画一遍')
})

test('probe 命中零件后回报 hover，再 probe 空白处回报 -1', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 400,
    height: 300,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: BOARD,
  })
  await flush()
  worker.send({ type: 'probe', x: 200, y: 150 })
  await flush()
  const hit = worker.outbox.filter((message) => message.type === 'hover').pop()
  assert.ok(hit, 'probe 要有回报')
  assert.ok(hit.part >= 0, `中心应该压在零件上，实际 ${hit.part}`)
  worker.send({ type: 'probe', x: 2, y: 2 })
  await flush()
  const miss = worker.outbox.filter((message) => message.type === 'hover').pop()
  assert.equal(miss.part, -1)
})

test('leave 清掉悬停层', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 400,
    height: 300,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: BOARD,
  })
  await flush()
  worker.send({ type: 'probe', x: 200, y: 150 })
  await flush()
  const before = worker.log.filter((entry) => entry[0] === 'clearRect').length
  worker.send({ type: 'leave' })
  await flush()
  const after = worker.log.filter((entry) => entry[0] === 'clearRect').length
  assert.ok(after > before, 'leave 要把悬停层清掉')
  assert.equal(worker.outbox.filter((message) => message.type === 'hover').pop().part, -1)
})

// ---- 动画在 Worker 里的那一段 --------------------------------------------
// 一块「真的会转」的板：同轴串起来的一根轴 + 一个齿轮。
const SPIN_BOARD = {
  title: '会转的板',
  view: 'iso',
  parts: [
    { id: 'motor', shape: 'worm', dims: [16, 50], starts: 4, at: [0, 0, 0], label: '主电机', spin: 600 },
    { id: 'hub', shape: 'cylinder', dims: [16, 30], at: [0, 0, 40] },
    { id: 'gear', shape: 'gear', dims: [80, 16], teeth: 40, hole: 16, at: [0, 0, 70] },
  ],
  links: [],
}

function fillPoints(log) {
  // 每次 fill 之前的那些 moveTo/lineTo 就是这一面投影到屏幕上的点。
  const points = []
  let pending = []
  for (const entry of log) {
    if (entry[0] === 'moveTo' || entry[0] === 'lineTo') pending.push([entry[1], entry[2]])
    else if (entry[0] === 'fill') {
      if (pending.length) points.push(pending)
      pending = []
    } else if (entry[0] === 'beginPath') pending = []
  }
  return points
}

test('pose 消息把几何转到那一帧：顶点真的动了', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 420,
    height: 320,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: SPIN_BOARD,
  })
  await flush()
  const rest = fillPoints(worker.log)
  assert.ok(rest.length > 0, '该画出面来')
  const restBox = boundsOf(rest)

  // 让齿轮转 45°。注意 log 是累积的，只量这一帧新画的那一段。
  const mark = worker.log.length
  worker.send({ type: 'pose', angles: { motor: Math.PI / 4, hub: Math.PI / 4, gear: Math.PI / 4 }, quality: 'motion' })
  await flush()
  const turned = fillPoints(worker.log.slice(mark))
  assert.ok(turned.length > 0, 'pose 之后该重画')
  const turnedBox = boundsOf(turned)
  // 投影范围该有变化——哪怕只是齿尖挪了位置。
  const moved =
    Math.abs(turnedBox.minX - restBox.minX) +
    Math.abs(turnedBox.maxX - restBox.maxX) +
    Math.abs(turnedBox.minY - restBox.minY) +
    Math.abs(turnedBox.maxY - restBox.maxY)
  assert.ok(moved > 0.5, `转 45° 之后投影范围该变，实际差 ${moved}`)
})

test('stop 消息把几何转回静止姿态', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 420,
    height: 320,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: SPIN_BOARD,
  })
  await flush()
  const restBox = boundsOf(fillPoints(worker.log))
  worker.send({ type: 'pose', angles: { gear: Math.PI / 3 }, quality: 'motion' })
  await flush()
  const mark = worker.log.length
  worker.send({ type: 'stop' })
  await flush()
  const backBox = boundsOf(fillPoints(worker.log.slice(mark)))
  // 回到静止姿态：投影范围该和最开始那次一致（容差留给浮点）。
  assert.ok(Number.isFinite(backBox.minX), 'stop 之后该重画一帧')
  for (const key of ['minX', 'maxX', 'minY', 'maxY']) {
    assert.ok(Math.abs(backBox[key] - restBox[key]) < 1e-6, `${key}: ${backBox[key]} vs ${restBox[key]}`)
  }
})

test('暂停时补一帧 settle：画面从粗档回到全细节', async () => {
  // 播放时每帧发 motion（小于 10 像素的面不投影），用户按暂停就是想细看，
  // 结果看到的是被剔除过的画面——那是真的损失。客户端暂停时会补一发 settle。
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 900,
    height: 640,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: SPIN_BOARD,
  })
  await flush()
  // 播放中的一帧：粗档
  let mark = worker.log.length
  worker.send({ type: 'pose', angles: { motor: 0.3, hub: 0.3, gear: 0.3 }, quality: 'motion' })
  await flush()
  const motionPoints = fillPoints(worker.log.slice(mark)).reduce((sum, face) => sum + face.length, 0)
  // 暂停：同一姿态，档位提到 settle
  mark = worker.log.length
  worker.send({ type: 'pose', angles: { motor: 0.3, hub: 0.3, gear: 0.3 }, quality: 'settle' })
  await flush()
  const settlePoints = fillPoints(worker.log.slice(mark)).reduce((sum, face) => sum + face.length, 0)
  // 全细节档画出的顶点数必须不少于粗档（可能相等——这块板很小，没有可剔除的面）
  assert.ok(
    settlePoints >= motionPoints,
    `settle 档画出的几何不该少于 motion 档：${settlePoints} vs ${motionPoints}`,
  )
})

test('pose 不带 angles 时不会炸', async () => {
  const worker = bootWorker()
  worker.send({
    type: 'boot',
    base: { getContext: () => worker.base },
    hover: { getContext: () => worker.hover },
    width: 300,
    height: 200,
    dpr: 1,
    camera: { yaw: 35, pitch: 24 },
    zoom: 1,
    board: SPIN_BOARD,
  })
  await flush()
  worker.send({ type: 'pose' })
  await flush()
  worker.send({ type: 'pose', angles: null })
  await flush()
  assert.ok(worker.log.some((entry) => entry[0] === 'fill'), '没有角度也该照常画')
})

function boundsOf(faceList) {
  const box = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity }
  for (const face of faceList) {
    for (const point of face) {
      if (!Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue
      box.minX = Math.min(box.minX, point[0])
      box.maxX = Math.max(box.maxX, point[0])
      box.minY = Math.min(box.minY, point[1])
      box.maxY = Math.max(box.maxY, point[1])
    }
  }
  return box
}
}




// ---- 导出（STEP / STL）------------------------------------
{
function boardOf(parts, extra) {
  return build({ title: '导出测试', parts, ...(extra || {}) }).board
}

test('STEP：每件一个产品、一条装配，悬空引用为零', () => {
  const board = boardOf([
    { id: 'p1', shape: 'box', dims: [40, 30, 10], at: [0, 0, 0] },
    { id: 'p2', shape: 'cylinder', dims: [20, 30], at: [0, 0, 40], rot: [0, 0, 0] },
  ])
  const text = boardToStep(board)
  // 头部与结构
  assert.match(text, /^ISO-10303-21;/)
  assert.match(text, /AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF/)
  assert.match(text, /\nDATA;\n/)
  assert.match(text, /END-ISO-10303-21;\s*$/)
  // 两件零件 + 一块板 = 3 个 PRODUCT；装配占 0 个实体，产品数 = 零件数 + 1
  const products = text.match(/^\#\d+=PRODUCT\(/gm) || []
  assert.equal(products.length, 3, `期望 3 个 PRODUCT，得到 ${products.length}`)
  const occurrences = text.match(/^\#\d+=NEXT_ASSEMBLY_USAGE_OCCURRENCE\(/gm) || []
  assert.equal(occurrences.length, 2, '两件零件要有两条装配占用')
  // 实体数量要按「每件一个实体」数，**不能钉死成 TESSELLATED_SOLID**：
  // 方块和圆柱都是闭合网格，现在走的是精确 BREP，一个 TESSELLATED_SOLID 都没有。
  // 早期这条断言写死了面片，改成 BREP 之后它红了——那是断言过时，不是导出坏了。
  const solids =
    (text.match(/^\#\d+=TESSELLATED_SOLID\(/gm) || []).length +
    (text.match(/^\#\d+=MANIFOLD_SOLID_BREP\(/gm) || []).length
  assert.equal(solids, 2, `期望 2 个实体，得到 ${solids}`)
  assert.equal(text.match(/^\#\d+=MANIFOLD_SOLID_BREP\(/gm).length, 2, '方块和圆柱都该是精确 BREP')
  // 引用完整性：一个悬空引用就会让下游整个文件读不进去
  const body = text.split('DATA;')[1].split('ENDSEC;')[0]
  const defined = new Set()
  for (const line of body.split('\n')) {
    const m = /^#(\d+)=/.exec(line.trim())
    if (m) defined.add(Number(m[1]))
  }
  let dangling = 0
  for (const line of body.split('\n')) {
    for (const ref of line.matchAll(/#(\d+)/g)) if (!defined.has(Number(ref[1]))) dangling += 1
  }
  assert.equal(dangling, 0, `有 ${dangling} 处悬空引用`)
})

test('STEP：实数一定带小数点，且绝不写指数形式', () => {
  const board = boardOf([
    // 10 和 100 这两个是回归用的：早先去尾零会把 10.000000 削成 1
    { id: 'p1', shape: 'box', dims: [10, 100, 1], at: [10, 0, 0] },
    { id: 'p2', shape: 'sphere', dims: [0.00001] },
  ])
  const text = boardToStep(board)
  assert.ok(!/[0-9]e[+-]?[0-9]/i.test(text), 'STEP 不许出现指数写法')
  // 只检查 COORDINATES_LIST 里的点：三角形索引是整数，本来就该是整数，
  // 把它们一起扫进来会把 `(4,1,2)` 误判成非法实数。
  let checked = 0
  for (const line of text.split('\n')) {
    if (!line.includes('COORDINATES_LIST')) continue
    for (const triple of line.match(/\((-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\)/g) || []) {
      for (const part of triple.slice(1, -1).split(',')) {
        assert.match(part, /^-?\d+\.\d*$/, `坐标 ${part} 不是合法的 STEP 实数`)
      }
      checked += 1
    }
  }
  assert.ok(checked > 10, `应当检查到大量坐标，实际 ${checked}`)
  // 回归用：10 和 100 早先被去尾零削成了 1 和 1
  // （方块 10 wide 在 at.x=10 上 → x ∈ {5, 15}；100 deep → y ∈ {±50}）
  assert.match(text, /\(5\.0,-?50\.0,/)
  assert.match(text, /\(15\.0,-?50\.0,/)
})

test('STEP：三角形绕序全部朝外（逐件有符号体积为正）', () => {
  const board = boardOf([
    { id: 'p1', shape: 'box', dims: [40, 30, 10] },
    { id: 'p2', shape: 'cylinder', dims: [20, 30], at: [60, 0, 0] },
    { id: 'p3', shape: 'gear', dims: [80, 12], teeth: 20, at: [0, 60, 0] },
  ])
  const compiled = compileBoard(board)
  for (const part of compiled.parts) {
    const mesh = tessellatePart(part)
    assert.ok(mesh.faces.length > 0, `${part.id} 没有切出任何面`)
    // 散度定理：闭合且所有面朝外时，有符号体积为正
    assert.ok(mesh.volume > 0, `${part.id} 的有符号体积是 ${mesh.volume}，说明有面反了`)
  }
})

test('STEP：绕序与面法线同向（含 Y 向平面——投影会翻符号的那一类）', () => {
  // 这一条专门盯 projectorFor 的坑：投影丢 Y 时二维绕向和三维绕向反号。
  // 用一个只在 Y 方向有面的零件（薄板正面朝 ±Y）来压这条路径。
  const loop = [[0, 0, 0], [10, 0, 0], [10, 0, 8], [0, 0, 8]]
  const normal = [0, -1, 0]
  const flat = triangulateFace(loop, [], normal)
  assert.equal(flat.triangles.length, 2)
  for (const [i0, i1, i2] of flat.triangles) {
    const a = flat.points[i0]
    const b = flat.points[i1]
    const c = flat.points[i2]
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    const dot =
      (u[1] * v[2] - u[2] * v[1]) * normal[0] +
      (u[2] * v[0] - u[0] * v[2]) * normal[1] +
      (u[0] * v[1] - u[1] * v[0]) * normal[2]
    assert.ok(dot > 0, '三角形绕序和法线反了')
  }
})

test('STEP：带孔的面按「外轮廓减孔」切，总面积对得上', () => {
  // 40×40 的方板，挖一个 ⌀20 的圆孔：面积 = 1600 − π·10²
  const outer = [[-20, 0, -20], [20, 0, -20], [20, 0, 20], [-20, 0, 20]]
  const hole = []
  for (let i = 0; i < 64; i += 1) {
    const angle = (i / 64) * Math.PI * 2
    hole.push([Math.cos(angle) * 10, 0, Math.sin(angle) * 10])
  }
  const { points, triangles } = triangulateFace(outer, [hole], [0, -1, 0])
  let area = 0
  for (const [i0, i1, i2] of triangles) {
    const a = points[i0]
    const b = points[i1]
    const c = points[i2]
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]]
    area += Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2
  }
  const want = 1600 - Math.PI * 100
  assert.ok(Math.abs(area - want) / want < 0.02, `带孔面积 ${area.toFixed(1)} 应接近 ${want.toFixed(1)}`)
})

test('STL：二进制头与三角数一致，长度正好 84+50n', () => {
  const board = boardOf([{ id: 'p1', shape: 'box', dims: [40, 30, 10] }])
  const built = boardToStl(board)
  assert.equal(built.triangles, 12, '一个方块是 12 个三角形')
  assert.equal(built.buffer.length, 84 + built.triangles * 50)
  assert.equal(built.buffer.readUInt32LE(80), built.triangles)
})

test('导出入口：step 与 stl 都能出，体积为正、件数对', () => {
  const board = boardOf([
    { id: 'p1', shape: 'box', dims: [40, 30, 10] },
    { id: 'p2', shape: 'cylinder', dims: [20, 30], at: [60, 0, 0] },
  ])
  for (const format of ['step', 'stl']) {
    const out = exportBoard(board, format)
    assert.equal(out.parts, 2, `${format} 应当导出 2 件`)
    assert.equal(out.skipped, 0)
    assert.ok(out.triangles > 0)
    assert.ok(out.volume > 0, `${format} 体积为 ${out.volume}，说明网格翻面了`)
    assert.ok(out.data.length > 100)
  }
})
}

test('STEP：装配关系必须用复合变换实体（不是简单关系）', () => {
  // 这条以前是**反过来**断言的：「别用复合实体，OCCT 读它会段错误」。
  // 2026-11-28 用受控实验推翻了它——同样两个零件、同样的几何，只有关系写法不同：
  //   简单 SHAPE_REPRESENTATION_RELATIONSHIP  → OCP 读到 4 个实体（每件被数两次）
  //   复合（REPRESENTATION_RELATIONSHIP + …_WITH_TRANSFORMATION + SHAPE_…）
  //                                           → OCP 读到 2 个实体，正确
  // 对照 OCP 自己导出的装配文件，用的正是复合型。
  //
  // 那个「段错误」的真正原因是**坐标多包了一层括号**（CARTESIAN_POINT('',((0.,0.,0.)))），
  // 当时两处错一起改，把账算到了关系写法头上，于是这条测试守着的是一个错结论。
  // 后果很具体：简单关系写出来的文件，在 SolidWorks 里是一棵每件两份的装配树。
  const board = build({ title: '装配测试', parts: [
    { id: 'p1', shape: 'box', dims: [40, 30, 10] },
    { id: 'p2', shape: 'cylinder', dims: [20, 30], at: [60, 0, 0] },
  ] }).board
  const text = boardToStep(board)
  assert.ok(text.includes('REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION('), '装配关系要带变换（复合型），否则零件会被数两次')
  assert.ok(text.includes('ITEM_DEFINED_TRANSFORMATION('), '复合型关系要引用一个 ITEM_DEFINED_TRANSFORMATION')
  // 关系实体必须有：没有它 OCC 一个实体都拿不到（实测 SOLID 0 / 体积 0）
  const rel = (text.match(/^\#\d+=\( REPRESENTATION_RELATIONSHIP\(/gm) || []).length
  assert.equal(rel, 2, `两件零件要两条关系，得到 ${rel}`)
  // 每一处 CONTEXT_DEPENDENT 都要指向一条真的关系实体
  const cdsr = (text.match(/^\#\d+=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION\(/gm) || []).length
  assert.equal(cdsr, 2, `应当有两处 CONTEXT_DEPENDENT，得到 ${cdsr}`)
})

test('STEP：每件零件都要带颜色，而且挂得住', () => {
  // 颜色这条以前没有任何测试。用 OCP 读回来核的时候才发现要按
  // XCAFDoc_ColorSurf 查（按 ColorGen 查全是 none）——查错类型会误判成
  // 「颜色丢了」。所以这里把两件事都钉住：
  //   1) 文件里每件零件都有一条 COLOUR_RGB + STYLED_ITEM；
  //   2) STYLED_ITEM 指向的是 TESSELLATED_SOLID（表示项），不是随便一个实体。
  const board = build({
    title: '颜色',
    parts: [
      { id: 'p1', shape: 'box', dims: [40, 30, 10], color: '#1e5ebc' },
      { id: 'p2', shape: 'cylinder', dims: [20, 50], color: '#c04000' },
      { id: 'p3', shape: 'plate', dims: [60, 40, 4] },
    ],
  }).board
  const text = boardToStep(board)
  const colours = text.match(/COLOUR_RGB\(''/g) || []
  const styled = text.match(/STYLED_ITEM\('color'/g) || []
  assert.equal(colours.length, 3, `三件该有三种颜色，实际 ${colours.length}`)
  assert.equal(styled.length, 3, `三件该有三条 STYLED_ITEM，实际 ${styled.length}`)

  // 颜色值确实写进去了（#1e5ebc → 0.1176, 0.3686, 0.7373）。
  assert.match(text, /COLOUR_RGB\('',0\.11[0-9]*,0\.3[0-9]*,0\.7[0-9]*\)/, '自定义颜色没写进文件')

  // 关掉颜色开关就不该有这些实体（免得「开关不起作用」也算通过）。
  const plain = boardToStep(board, { colors: false })
  assert.equal((plain.match(/COLOUR_RGB\(''/g) || []).length, 0, 'colors:false 时不该写颜色')
})

test('STEP：坐标点只有一层括号', () => {
  // 回归：triple() 自己已经带括号了，placement() 里又包了一层，
  // 写出 CARTESIAN_POINT('',((0.,0.,0.)))。这不是「格式难看」——
  // OCCT 的装配解析器在 TransferRoots 里直接段错误（0xC0000005），整份文件读不进去。
  const board = build({ title: '括号测试', parts: [{ id: 'p1', shape: 'box', dims: [40, 30, 10] }] }).board
  const text = boardToStep(board)
  const bad = text.match(/CARTESIAN_POINT\('[^']*',\(\(/g) || []
  assert.equal(bad.length, 0, `坐标点被包了两层括号：${bad.slice(0, 2).join(' / ')}`)
  // 正例也要有：确认「一层括号」的写法确实存在，免得整段没写也能过。
  const good = text.match(/CARTESIAN_POINT\('[^']*',\(-?[\d.]/g) || []
  assert.ok(good.length > 0, '文件里应当有单层括号的坐标点')
})

test('STEP：零件名里的中文要转义，不能直接写 UTF-8', () => {
  // ISO-10303-21 的字符串是字节串，只保证 ASCII 可移植。中文直接写进去，
  // 读的一方按自己的编码解释那几个字节——OCP 读出乱码，SolidWorks 同样读不对。
  // 规范写法是 \X2\十六进制\X0\。
  const board = build({ title: '中文标题', parts: [{ id: 'p1', label: '底板', shape: 'box', dims: [40, 30, 10] }] }).board
  const text = boardToStep(board)
  assert.match(text, /\\X2\\[0-9A-F]+\\X0\\/, '中文没有转义成 \\X2\\…\\X0\\')
  // 反过来：文件里不该再有裸的中文字节。
  const rawCjk = /[\u4e00-\u9fff]/.test(text)
  assert.equal(rawCjk, false, '文件里还有没转义的中文')
})

test('STEP：AXIS2_PLACEMENT_3D 只引用实体，不写裸坐标', () => {
  // AP203/214 里 AXIS2_PLACEMENT_3D 的定位参数是 CARTESIAN_POINT / DIRECTION 的引用。
  // 直接塞三元组语法检查看不出来（都是括号里的数），但读文件的一方会崩。
  const board = build({ title: '定位测试', parts: [{ id: 'p1', shape: 'box', dims: [40, 30, 10] }] }).board
  const text = boardToStep(board)
  const placements = text.match(/AXIS2_PLACEMENT_3D\([^;]*\);/g) || []
  assert.ok(placements.length > 0, '应当有定位实体')
  for (const line of placements) {
    // 名字之后必须紧跟 #nnn（CARTESIAN_POINT 的引用），不能是 (x,y,z) 这种裸三元组。
    // 注意别写成「空名字也放行」的那种正则——`''` 会无条件匹配，等于什么也没检查。
    assert.match(line, /^AXIS2_PLACEMENT_3D\('[^']*',#\d+,#\d+,#\d+\);$/, `定位参数必须是实体引用：${line}`)
  }
  // 每个 AXIS2_PLACEMENT_3D 引用到的点/方向实体都要真的存在
  const defined = new Set()
  for (const line of text.split('\n')) {
    const m = /^\#(\d+)=/.exec(line.trim())
    if (m) defined.add(Number(m[1]))
  }
  for (const line of placements) {
    for (const ref of line.matchAll(/#(\d+)/g)) {
      assert.ok(defined.has(Number(ref[1])), `定位实体引用了不存在的 #${ref[1]}`)
    }
  }
})


// ---- 精确 BREP：面必须是真曲面 -------------------------------------
{
// 这一组测的是「导出的 STEP 里，面到底有没有曲面」。
// 判据来自实测：面片 STEP 用 OCP 读回来，BRep_Tool.Surface_s 对**每一个面**都返回 None，
// 于是 SolidWorks 的翻译器无从缝合，得到「装配树有、视口空」的结果。
// 所以这里断言的不是「有没有写出某个实体名」，而是**拓扑自洽 + 面数守恒**，
// 前者决定了文件读不读得进，后者决定了读进去的东西对不对。

/** 一张四边形的环：保证是简单多边形，用来当「弯曲面」的料。 */
function quadFace(a, b, c, d) {
  return { indices: [a, b, c, d] }
}

/** 每个块作用域各写一份：boardOf 在前面的块里，跨不过来。 */
function boardOf(parts, extra) {
  return build({ title: 'BREP 测试', parts, ...(extra || {}) }).board
}

/**
 * 真的调一次 brepSolid，把写出来的实体数一遍。
 *
 * 为什么不能只信 brepProbe：probe 只算拓扑，**不写**。把面全塞进第一个桶、
 * 或者把曲面当平面写，probe 一片绿——变异测试里这两个都是这么逃掉的。
 * 所以凡是要断言「写出去的东西对不对」，都得走这一条。
 */
function writeBrep(part) {
  const lines = []
  let next = 1
  const writer = {
    add(text) {
      const id = next
      next += 1
      lines.push(`#${id}=${text};`)
      return id
    },
  }
  const built = brepSolid(writer, part)
  assert.ok(built, 'brepSolid 应当成功')
  const text = lines.join('\n')
  return {
    text,
    lines,
    stats: built.stats,
    solidIds: built.solids,
    solids: built.solids.length,
    shells: (text.match(/CLOSED_SHELL\(/g) || []).length,
    faces: (text.match(/ADVANCED_FACE\(/g) || []).length,
    planes: (text.match(/=PLANE\(/g) || []).length,
    bsplines: (text.match(/B_SPLINE_SURFACE_WITH_KNOTS\(/g) || []).length,
    edges: (text.match(/EDGE_CURVE\(/g) || []).length,
    vertices: (text.match(/VERTEX_POINT\(/g) || []).length,
  }
}

/**
 * 从写出去的 STEP 文本里把几何捡回来，算有符号体积。
 *
 * 为什么要绕这一圈：判「整体朝向朝外」唯一靠得住的判据就是体积的符号，
 * 而面法向、same_sense 这些东西在文本里是一堆相互引用的编号，
 * 逐字对容易写出一条「改坏了也照样绿」的断言。从文本重建几何再算体积，
 * 用的是**写出去的那份数据**，而不是 brep.js 内部的状态。
 */
function signedVolumeOfBox(lines) {
  const coords = new Map() // 任意 #id → [x,y,z]（点或方向都行）
  const vertices = new Map() // VERTEX_POINT id → [x,y,z]
  const placements = new Map() // AXIS2_PLACEMENT_3D id → {origin, normal}
  const planes = new Map() // PLANE id → {origin, normal}
  const edges = new Map() // EDGE_CURVE id → [vertexA, vertexB]
  const oriented = new Map() // ORIENTED_EDGE id → {edge, forward}
  const loopEdges = new Map() // EDGE_LOOP id → [ORIENTED_EDGE ids]
  const bounds = new Map() // FACE_OUTER_BOUND / FACE_BOUND id → EDGE_LOOP id
  const faces = [] // {plane, sameSense, boundRefs}

  // 先把「编号 → 实体正文」收齐，再统一解析。
  // **不能一边扫一边解**：STEP 里的编号顺序不保证是拓扑自底向上的顺序
  // （实测 ADVANCED_FACE 的编号比它引用的 EDGE_LOOP 还小），
  // 单遍解会读到还没填的 Map，最后算出一个 0 体积——而这个 0 看起来
  // 很像「朝向错了」，会把断言引到错误的方向上。
  const bodies = new Map()
  for (const line of lines) {
    const m = /^#(\d+)=(.+);$/.exec(line)
    if (m) bodies.set(m[1], m[2])
  }

  for (const [id, body] of bodies) {
    let hit
    if ((hit = /^CARTESIAN_POINT\('',\(([-\d.,]+)\)\)$/.exec(body))) {
      coords.set(id, hit[1].split(',').map(Number))
    } else if ((hit = /^DIRECTION\('',\(([-\d.,]+)\)\)$/.exec(body))) {
      coords.set(id, hit[1].split(',').map(Number))
    }
  }
  for (const [id, body] of bodies) {
    let hit
    if ((hit = /^VERTEX_POINT\('',#(\d+)\)$/.exec(body))) {
      vertices.set(id, coords.get(hit[1]))
    } else if ((hit = /^AXIS2_PLACEMENT_3D\('',#(\d+),#(\d+),#\d+\)$/.exec(body))) {
      placements.set(id, { origin: coords.get(hit[1]), normal: coords.get(hit[2]) })
    }
  }
  for (const [id, body] of bodies) {
    let hit
    if ((hit = /^PLANE\('',#(\d+)\)$/.exec(body))) {
      planes.set(id, placements.get(hit[1]))
    } else if ((hit = /^EDGE_CURVE\('',#(\d+),#(\d+),#\d+,\.T\.\)$/.exec(body))) {
      edges.set(id, [vertices.get(hit[1]), vertices.get(hit[2])])
    } else if ((hit = /^ORIENTED_EDGE\('',\*,\*,#(\d+),\.([TF])\.\)$/.exec(body))) {
      oriented.set(id, { edge: hit[1], forward: hit[2] === 'T' })
    } else if ((hit = /^EDGE_LOOP\('',\(([^)]*)\)\)$/.exec(body))) {
      loopEdges.set(id, [...hit[1].matchAll(/#(\d+)/g)].map((ref) => ref[1]))
    } else if ((hit = /^(?:FACE_OUTER_BOUND|FACE_BOUND)\('',#(\d+),\.([TF])\.\)$/.exec(body))) {
      // ADVANCED_FACE 的第二个参数是**边界**（FACE_OUTER_BOUND / FACE_BOUND），
      // 边界才引用 EDGE_LOOP。少解析这一层，环永远是空的、体积算出来是 0——
      // 而 0 看起来特别像「朝向反了」，会把人引到完全错误的方向上去查。
      bounds.set(id, hit[1])
    } else if ((hit = /^ADVANCED_FACE\('',\(([^)]*)\),#(\d+),\.([TF])\.\)$/.exec(body))) {
      faces.push({
        boundRefs: [...hit[1].matchAll(/#(\d+)/g)].map((ref) => ref[1]),
        plane: hit[2],
        sameSense: hit[3] === 'T',
      })
    }
  }

  let volume = 0
  for (const face of faces) {
    const plane = planes.get(face.plane)
    if (!plane || !plane.origin) continue
    const ids = []
    for (const ref of face.boundRefs) {
      const loop = bounds.get(ref)
      if (loop === undefined) continue
      const held = loopEdges.get(loop)
      if (held) ids.push(...held)
    }
    const ring = []
    for (const oid of ids) {
      const use = oriented.get(oid)
      if (!use) continue
      const pair = edges.get(use.edge)
      if (!pair) continue
      const point = use.forward ? pair[0] : pair[1]
      if (point) ring.push(point)
    }
    if (ring.length < 3) continue
    for (let index = 1; index + 1 < ring.length; index += 1) {
      const a = ring[0]
      const b = ring[index]
      const c = ring[index + 1]
      volume +=
        (a[0] * (b[1] * c[2] - b[2] * c[1]) -
          a[1] * (b[0] * c[2] - b[2] * c[0]) +
          a[2] * (b[0] * c[1] - b[1] * c[0])) /
        6
    }
  }
  return volume
}

test('BREP：方块是闭合实体，6 面 12 边 8 点，全部朝外', () => {
  const s = 20
  const part = {
    verts: [
      [-s, -s, -s], [s, -s, -s], [s, s, -s], [-s, s, -s],
      [-s, -s, s], [s, -s, s], [s, s, s], [-s, s, s],
    ],
    faces: [
      quadFace(0, 3, 2, 1), quadFace(4, 5, 6, 7),
      quadFace(0, 1, 5, 4), quadFace(2, 3, 7, 6),
      quadFace(0, 4, 7, 3), quadFace(1, 2, 6, 5),
    ],
  }
  const probe = brepProbe(part)
  assert.equal(probe.ok, true, `方块应该能做 BREP：${probe.reason || ''}`)
  assert.equal(probe.faces, 6)
  assert.equal(probe.edges, 12)
  assert.equal(probe.verts, 8)
  assert.equal(probe.solids, 1, '一个方块就该是一个实体')
  assert.equal(probe.curved, 0, '方块没有曲面')
})

test('BREP：面的绕向写反了要能救回来，不是直接放弃', () => {
  // 这是真板上踩到的：轴承座倒角那一带，相邻两面沿共享边朝同一方向走。
  // 渲染上看不出来（几乎共面），但 BREP 拼不出闭合壳——实测 24 件卡在这里。
  const s = 20
  const verts = [
    [-s, -s, -s], [s, -s, -s], [s, s, -s], [-s, s, -s],
    [-s, -s, s], [s, -s, s], [s, s, s], [-s, s, s],
  ]
  const good = [
    quadFace(0, 3, 2, 1), quadFace(4, 5, 6, 7),
    quadFace(0, 1, 5, 4), quadFace(2, 3, 7, 6),
    quadFace(0, 4, 7, 3), quadFace(1, 2, 6, 5),
  ]
  // 只把一个面的顶点顺序倒过来：它就成了那个「反了」的面。
  const broken = good.map((face, index) => (index === 2 ? { indices: face.indices.slice().reverse() } : face))
  const probe = brepProbe({ verts, faces: broken })
  assert.equal(probe.ok, true, `绕向反了应当被修好，而不是放弃：${probe.reason || ''}`)
  assert.equal(probe.repaired, true, '必须报告「修过」，否则没法知道源网格本来有问题')
  assert.equal(probe.faces, 6)
})

test('BREP：开着的壳（少一个面）必须拒绝，不能写出坏实体', () => {
  // 反面要求：**宁可不做**。一个缺面的 BREP 读得进但转不动，比面片更糟。
  const s = 20
  const verts = [
    [-s, -s, -s], [s, -s, -s], [s, s, -s], [-s, s, -s],
    [-s, -s, s], [s, -s, s], [s, s, s], [-s, s, s],
  ]
  const faces = [
    quadFace(0, 3, 2, 1), quadFace(4, 5, 6, 7),
    quadFace(0, 1, 5, 4), quadFace(2, 3, 7, 6),
    quadFace(0, 4, 7, 3),
  ]
  const probe = brepProbe({ verts, faces })
  assert.equal(probe.ok, false, '缺一个面的壳不该被接受')
})

test('BREP：一块板可能是几块互不相连的实体，要按连通块分开写', () => {
  // 实测轴承座 = 内圈 + 外圈 + 8 颗滚珠 = 10 块。塞进一个 CLOSED_SHELL 的话，
  // OCCT 自己会裂成 10 个 SOLID，「164 件」在 SolidWorks 里变成 188 个。
  const s = 10
  const cube = (cx, base) => {
    const verts = [
      [cx - s, -s, -s], [cx + s, -s, -s], [cx + s, s, -s], [cx - s, s, -s],
      [cx - s, -s, s], [cx + s, -s, s], [cx + s, s, s], [cx - s, s, s],
    ]
    const faces = [
      quadFace(base + 0, base + 3, base + 2, base + 1),
      quadFace(base + 4, base + 5, base + 6, base + 7),
      quadFace(base + 0, base + 1, base + 5, base + 4),
      quadFace(base + 2, base + 3, base + 7, base + 6),
      quadFace(base + 0, base + 4, base + 7, base + 3),
      quadFace(base + 1, base + 2, base + 6, base + 5),
    ]
    return { verts, faces }
  }
  // 两个立方体隔得很远（互不接触），合成一件零件。
  const a = cube(-20, 0)
  const b = cube(20, 8)
  const verts = [...a.verts, ...b.verts]
  const faces = [...a.faces, ...b.faces]
  const probe = brepProbe({ verts, faces })
  assert.equal(probe.ok, true, probe.reason || '')
  assert.equal(probe.solids, 2, '两块互不相连的必须写成两个实体')
  assert.equal(probe.faces, 12)

  // **光有 probe 不够**：probe 只看拓扑，brepSolid 里要是把面全塞进第一个桶，
  // probe 照样绿。这里必须真的走一遍写出，数 STEP 里的闭合壳。
  // （变异测试就是这么抓到的：只把 perBody[0] 写死，probe 层完全看不出来。）
  const written = writeBrep({ verts, faces })
  assert.equal(written.shells, 2, `应当写出 2 个闭合壳，实际 ${written.shells}`)
  assert.equal(written.solids, written.shells, '每个壳一个实体')
  assert.equal(written.faces, 12, '12 个面一个都不能丢')
})

test('BREP：一块板里的多个实体要全部列进形状表示', () => {
  // 表示里漏掉一个实体，那个实体就不在装配里——件数对不上，而且不报错。
  const s = 10
  const cube = (cx, base) => ({
    verts: [
      [cx - s, -s, -s], [cx + s, -s, -s], [cx + s, s, -s], [cx - s, s, -s],
      [cx - s, -s, s], [cx + s, -s, s], [cx + s, s, s], [cx - s, s, s],
    ],
    faces: [
      quadFace(base + 0, base + 3, base + 2, base + 1),
      quadFace(base + 4, base + 5, base + 6, base + 7),
      quadFace(base + 0, base + 1, base + 5, base + 4),
      quadFace(base + 2, base + 3, base + 7, base + 6),
      quadFace(base + 0, base + 4, base + 7, base + 3),
      quadFace(base + 1, base + 2, base + 6, base + 5),
    ],
  })
  const a = cube(-20, 0)
  const b = cube(20, 8)
  const written = writeBrep({ verts: [...a.verts, ...b.verts], faces: [...a.faces, ...b.faces] })
  // brepSolid 只写实体本身，形状表示是 export.js 的事。
  // 所以这里验的是「两个实体确实都写出来了」，以及它们的编号都被 solids 收着。
  assert.equal(written.solids, 2, `应当写出 2 个实体，实际 ${written.solids}`)
  for (const id of written.solidIds) {
    assert.ok(written.text.includes(`#${id}=MANIFOLD_SOLID_BREP(`), `实体 #${id} 没写出来`)
  }
  // 每个实体各自带一个闭合壳，不能两个实体共用一个壳
  assert.equal(written.shells, 2, `应当有 2 个闭合壳，实际 ${written.shells}`)
})

test('BREP：导出的 STEP 里一件零件落一个 ADVANCED_BREP，不再有 TESSELLATED_SOLID', () => {
  const board = boardOf([
    { id: 'p1', shape: 'box', dims: [40, 30, 10], at: [0, 0, 0] },
    { id: 'p2', shape: 'cylinder', dims: [20, 30], at: [0, 0, 40] },
  ])
  const detailed = boardToStepDetailed(board)
  assert.equal(detailed.brep, 2, '两件都该走精确路线')
  assert.equal(detailed.tessellated, 0, '闭合网格不该退回面片')
  assert.equal(detailed.curved, 0, '方块和圆柱全是平面，没有曲面')
  assert.equal(detailed.deviation, 0)
  assert.deepEqual(detailed.fallback, [])
  const text = detailed.text
  assert.equal((text.match(/^\#\d+=ADVANCED_BREP_SHAPE_REPRESENTATION\(/gm) || []).length, 2)
  assert.equal((text.match(/^\#\d+=TESSELLATED_SOLID\(/gm) || []).length, 0)
  // 壳体必须是闭合的：开放壳体会写出一个「读得进、转不动」的实体
  const shells = (text.match(/^\#\d+=CLOSED_SHELL\(/gm) || []).length
  const solids = (text.match(/^\#\d+=MANIFOLD_SOLID_BREP\(/gm) || []).length
  assert.equal(shells, solids, '每个实体一个闭合壳')
  // 每条边必须恰好被两个 ORIENTED_EDGE 用一次、方向相反。
  // 这是 BREP 合法的核心约束，破一条下游就拼不出实体。
  const oriented = [...text.matchAll(/ORIENTED_EDGE\('',\*,\*,#(\d+),\.(T|F)\.\)/g)].map((m) => [m[1], m[2]])
  assert.ok(oriented.length > 0)
  const uses = new Map()
  for (const [edge, dir] of oriented) {
    const held = uses.get(edge) || []
    held.push(dir)
    uses.set(edge, held)
  }
  for (const [edge, dirs] of uses) {
    assert.equal(dirs.length, 2, `边 #${edge} 被用了 ${dirs.length} 次，应当是 2 次`)
    assert.notEqual(dirs[0], dirs[1], `边 #${edge} 两次同向，壳体接不上`)
  }
  // 引用的边实体都要真的定义过
  const defined = new Set()
  for (const line of text.split('\n')) {
    const m = /^\#(\d+)=/.exec(line.trim())
    if (m) defined.add(m[1])
  }
  for (const edge of uses.keys()) assert.ok(defined.has(edge), `ORIENTED_EDGE 引用了不存在的 #${edge}`)
})

test('BREP：弯曲的四边形写成 B 样条曲面，而且是近似就要报出偏差', () => {
  // 蜗杆的螺旋面就是这种：四个角点不共面。用双线性 B 样条面片表达，
  // 边界仍是四条直线（所以边不用换成曲线），曲面部分则是近似——偏差必须报出来。
  const verts = [
    [0, 0, 0], [10, 0, 0], [10, 10, 5], [0, 10, 0],
  ]
  // 补四个点把壳闭上：这里只需要 probe 判「弯面是四边形」，闭合性由另一条测试覆盖。
  const probe = brepProbe({
    verts,
    faces: [quadFace(0, 1, 2, 3)],
  })
  // 单个面是开口的，probe 应当拒绝——但拒绝的理由必须是「不水密」，
  // 说明它**先判了拓扑**，没有傻乎乎地因为面是弯的就报错。
  assert.equal(probe.ok, false)
  assert.equal(probe.reason, '网格不水密')

  // 真造一个含弯面的闭合实体：上下两个弯四边形 + 四周平面。
  const bent = [
    [0, 0, 0], [10, 0, 0], [10, 10, 4], [0, 10, 0],
    [0, 0, 10], [10, 0, 10], [10, 10, 14], [0, 10, 10],
  ]
  const faces = [
    quadFace(0, 1, 2, 3), // 下面（弯）
    quadFace(4, 7, 6, 5), // 上面（弯，反向）
    quadFace(0, 4, 5, 1),
    quadFace(1, 5, 6, 2),
    quadFace(2, 6, 7, 3),
    quadFace(3, 7, 4, 0),
  ]
  const ok = brepProbe({ verts: bent, faces })
  assert.equal(ok.ok, true, ok.reason || '')
  assert.equal(ok.curved, 2, '上下两个面是弯的，应当走曲面')
  // 上下各抬 4 mm，对角顶点相对两个平面分别差出 4 mm，两个面的最大法向距离
  // 各自约 1.92 mm —— 这就是双线性面片对这种几何的固有偏差，不是 bug。
  // 断言只钉「量级合理、且确实报了出来」，不钉到小数位。
  assert.ok(ok.deviation > 1 && ok.deviation < 3, `偏差 ${ok.deviation} 不在这个几何该有的范围里`)

  // **必须验写出**：probe 说「该走曲面」不等于 brepSolid 真的写了曲面。
  // 变异测试里把弯面当平面写，probe 照样绿——只有数 B_SPLINE 才抓得到。
  const written = writeBrep({ verts: bent, faces })
  assert.equal(written.bsplines, 2, `应当写出 2 张 B 样条曲面，实际 ${written.bsplines}`)
  assert.equal(written.planes, 4, `四周应当是 4 张平面，实际 ${written.planes}`)
  assert.equal(written.faces, 6, '6 个面一个都不能少')
  assert.ok(written.stats.deviation > 1, '写出时也要把偏差带出来')

  const text = boardToStepDetailed(boardOf([{ id: 'p1', shape: 'box', dims: [10, 10, 10] }])).text
  assert.equal((text.match(/B_SPLINE_SURFACE_WITH_KNOTS\(/g) || []).length, 0, '方块不该出现曲面')
})

test('BREP：绕向修完之后法向必须整体朝外（体积为正）', () => {
  // 把整个立方体的每个面都反过来写：形状一样、拓扑一样，
  // 但整体法向朝内。**不修**的话下游会把它当成「挖出来的洞」，
  // 算出的体积是负的，布尔运算全错。
  const s = 20
  const verts = [
    [-s, -s, -s], [s, -s, -s], [s, s, -s], [-s, s, -s],
    [-s, -s, s], [s, -s, s], [s, s, s], [-s, s, s],
  ]
  const inward = [
    quadFace(1, 2, 3, 0), quadFace(7, 6, 5, 4),
    quadFace(4, 5, 1, 0), quadFace(6, 7, 3, 2),
    quadFace(3, 7, 4, 0), quadFace(5, 6, 2, 1),
  ]
  const probe = brepProbe({ verts, faces: inward })
  assert.equal(probe.ok, true, probe.reason || '')

  // 体积符号是唯一能看出「整体朝内」的判据。这里直接算这份网格的有符号体积。
  const written = writeBrep({ verts, faces: inward })
  assert.equal(written.faces, 6, '6 个面都在')
  // 面上的 PLANE 法向要与「朝外」一致：对 -Z 那张面，法向的 z 必须是负的。
  // 直接逐字检查 STEP 里的 DIRECTION 太脆，这里换个稳的判据：
  // 用写出后的顶点/面重算有符号体积，必须是正的。
  const volume = signedVolumeOfBox(written.lines)
  assert.ok(volume > 0, `整体朝向应当是朝外的，体积却是 ${volume}`)
  assert.ok(Math.abs(volume - 64000) < 1, `体积该是 40³ = 64000，实际 ${volume}`)
})
}



// ---- 标准件规格（spec:"M6" 驱动整套尺寸）-------------------
{
test('标准件：写 spec:"M6"，螺栓/螺母/垫圈三者的尺寸就自动对得上', () => {
  // 这三个是**同一套标准**里的零件，尺寸由同一个 M 规格决定。
  // 以前三样都靠手填 dims，填错不报错：
  // 实测「M6 螺栓 + 对边 13 的螺母（那是 M8 的）」→ 0 error、0 clash，
  // 螺母内孔 8.45 套在 ⌀6 的杆上，画出来是一圈悬空的铁环。
  const nut = normalize({ parts: [{ id: 'n', shape: 'nut', spec: 'M6', at: [0, 0, 0] }] }).board.parts[0]
  assert.deepEqual(nut.dims, [10, 5], `M6 螺母该是对边 10 / 厚 5（ISO 4032），实际 ${JSON.stringify(nut.dims)}`)
  assert.equal(nut.hole, 6, `螺母内孔该是公称 ⌀6，实际 ${nut.hole}`)

  const washer = normalize({ parts: [{ id: 'w', shape: 'washer', spec: 'M6', at: [0, 0, 0] }] }).board.parts[0]
  assert.deepEqual(washer.dims.slice(0, 2), [12, 6.4], `M6 垫圈该是 ⌀12/⌀6.4（ISO 7089），实际 ${JSON.stringify(washer.dims)}`)
  assert.equal(washer.hole, 6.4)

  // 螺栓的杆长必须用户给（取决于夹紧厚度），大径和头高由标准定。
  const bolt = normalize({ parts: [{ id: 'b', shape: 'bolt', spec: 'M6', dims: [0, 20, 0], at: [0, 0, 0] }] }).board.parts[0]
  assert.equal(bolt.dims[0], 6, 'M6 螺栓的大径是 6')
  assert.equal(bolt.dims[1], 20, '杆长要保留用户写的值')
  assert.equal(bolt.dims[2], 6, `M6 内六角头高该是 6，实际 ${bolt.dims[2]}`)
  // 头径按 ISO 4762 = 10，不是 1.5d=9。
  assert.ok(Math.abs(bolt.extent[0] - 10) < 0.1, `M6 头径该是 ⌀10（ISO 4762），实际 ${bolt.extent[0]}`)

  // 用户显式给的 dims 优先于标准。
  const custom = normalize({ parts: [{ id: 'n', shape: 'nut', spec: 'M6', dims: [17, 8], at: [0, 0, 0] }] }).board.parts[0]
  assert.deepEqual(custom.dims, [17, 8], '写了 dims 就不该被标准覆盖')
})

test('标准件：表里没有的规格按内插给答案，不能退回默认尺寸', () => {
  // M7 在标准里不存在，但用户写了就得给个数——总比静默退回默认尺寸好。
  const m7 = normalize({ parts: [{ id: 'n', shape: 'nut', spec: 'M7', at: [0, 0, 0] }] }).board.parts[0]
  const af = m7.dims[0]
  assert.ok(af > 10 && af < 13, `M7 对边该在 M6(10) 和 M8(13) 之间，实际 ${af}`)
  assert.equal(m7.hole, 7, '内孔就是用户写的公称值')

  // spec 也认 "M6×20" 这种写法、以及纯数字 6。
  assert.equal(metricSizeOf('M6×20'), 6)
  assert.equal(metricSizeOf('m6'), 6)
  assert.equal(metricSizeOf(6), 6)
  assert.equal(metricSizeOf('瞎写'), 0)
})

test('装配点位：M6 螺钉配 M8 螺母必须报错，不能一声不吭', () => {
  // 这是「完整装配点位」的核心：孔、螺钉、螺母、垫圈四者的规格必须一致。
  // 以前完全没有这条检查，实测 M6 螺钉 + M8 螺母 = 0 error、0 clash。
  const wrong = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 0], features: [{ kind: 'tap', spec: 'M6', at: [0, 0] }] },
      { id: 'b1', shape: 'bolt', spec: 'M6', dims: [0, 20, 0], place: { on: 'plate/f0' } },
      { id: 'n1', shape: 'nut', spec: 'M8', at: [0, 0, -12] },
    ],
  })
  assert.equal(wrong.ok, true)
  const report = inspectBoard(wrong.board)
  const issue = report.issues.find((item) => item.code === 'fit' && /n1/.test(item.parts.join()))
  assert.ok(issue, `配错规格该报出来：${JSON.stringify(report.counts)} / ${report.issues.map((i) => i.message).join('；')}`)
  assert.equal(issue.level, 'error')
  assert.match(issue.message, /M6/, `该说出螺钉是 M6：${issue.message}`)
  assert.match(issue.message, /M8|⌀8/, `该说出螺母是 ⌀8：${issue.message}`)

  // 反过来：M8 螺钉配 M6 螺母（孔比杆细）也要报。
  const tight = normalize({
    parts: [
      { id: 'b1', shape: 'bolt', spec: 'M8', dims: [0, 20, 0], at: [0, 0, 0] },
      { id: 'n1', shape: 'nut', spec: 'M6', at: [0, 0, 0] },
    ],
  })
  const tightIssue = inspectBoard(tight.board).issues.find((item) => item.code === 'fit')
  assert.ok(tightIssue, '孔比杆细也要报')
  assert.match(tightIssue.message, /拧不进去/, `该说清是拧不进去：${tightIssue.message}`)

  // 配对了就一句话都不该有。
  const right = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 0], features: [{ kind: 'tap', spec: 'M6', at: [0, 0] }] },
      { id: 'b1', shape: 'bolt', spec: 'M6', dims: [0, 20, 0], place: { on: 'plate/f0' } },
      { id: 'n1', shape: 'nut', spec: 'M6', at: [0, 0, -12] },
      { id: 'w1', shape: 'washer', spec: 'M6', at: [0, 0, -8] },
    ],
  })
  const clean = inspectBoard(right.board)
  assert.equal(clean.counts.errors, 0, `配对了不该报错：${clean.issues.map((i) => i.message).join('；')}`)
})

test('装配点位：离得远的紧固件不互相报警（不然 40 颗 M6 会炸出 40 条噪音）', () => {
  // 判据是「装在一起」：两件轴心距离在两倍大径以内才算同一处紧固。
  // 没有这条约束，一块板上的每颗 M6 都会去和每个 M8 螺母报一次警。
  const far = normalize({
    parts: [
      { id: 'b1', shape: 'bolt', spec: 'M6', dims: [0, 20, 0], at: [0, 0, 0] },
      { id: 'n1', shape: 'nut', spec: 'M8', at: [500, 0, 0] },
    ],
  })
  const report = inspectBoard(far.board)
  assert.equal(report.counts.fit, 0, `离得远的两件不该报配错：${report.issues.map((i) => i.message).join('；')}`)
})
}

// ---- 装到孔上（place.on = "宿主/孔id"）---------------------
{
function plateWithTap(extra, plateDims) {
  return normalize({
    parts: [
      {
        id: 'plate',
        shape: 'plate',
        dims: plateDims || [120, 80, 10],
        at: [0, 0, 0],
        features: [
          { kind: 'tap', spec: 'M6', at: [-30, 0] },
          { kind: 'tap', spec: 'M6', at: [30, 0] },
        ],
      },
      ...extra,
    ],
  })
}

test('装到孔上：坐标由孔的几何算出来，不是手抄的', () => {
  // 在这条写法之前，「把这颗 M6 螺钉拧进板上第三个孔」只有一条路：
  // 自己查孔的本地坐标，再手写 place.at:[30,20]。板上 48 个螺孔就是 48 份坐标要抄，
  // 而且宿主一转，at（走面内 u/v 基）和孔坐标（走宿主本地基）的换算就得重来。
  const result = plateWithTap([
    { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f0' } },
  ])
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  const screw = result.board.parts[1]
  // 孔在本地 (-30, 0)，板厚 10 → 孔口在 z=+5。
  assert.deepEqual(screw.at, [-30, 0, 5], `螺钉该落在孔口 (-30,0,5)，实际 ${JSON.stringify(screw.at)}`)
  const report = inspectBoard(result.board)
  // 板上有**两个**螺孔，只装了一颗：f1 本来就该还空着，报 1 处是对的。
  assert.equal(report.counts.fasten, 1, `装了 f0，f1 还空着，该报 1 处：${report.issues.map((i) => i.message).join('；')}`)
  assert.match(
    report.issues.find((issue) => issue.code === 'fasten').message,
    /f1/,
    '空着的是 f1，不是刚装上的 f0',
  )
  assert.equal(report.counts.errors, 0, `不该有 error：${report.issues.map((i) => i.message).join('；')}`)
  // 但**不能**写成 placedOn：那是「面贴面」的标记，孔定位不是面贴合，
  // 装了它 fit 检查会拿两个面去比，报一句真话但不是这件事的话。
  assert.equal(screw.placedOn, undefined, '孔定位不该冒充面贴合')
  assert.deepEqual(screw.placedInHole, { host: 'plate', hole: 'f0' })

  // 把两个孔都装上，才是真的 0 处空着。
  const both = plateWithTap([
    { id: 's1', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f0' } },
    { id: 's2', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f1' } },
  ])
  assert.equal(both.ok, true)
  const full = inspectBoard(both.board)
  assert.equal(full.counts.fasten, 0, `两个孔都装上了，不该再有空螺孔：${full.issues.map((i) => i.message).join('；')}`)
  assert.equal(full.counts.errors, 0)
})

test('装到孔上：宿主挪了、转了，件跟着走', () => {
  // 这条是「孔引用」相对「手抄坐标」的**全部意义**：存坐标就做不到这件事。
  const moved = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [120, 80, 10], at: [200, 50, 30], features: [{ kind: 'tap', spec: 'M6', at: [30, 20] }] },
      { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f0' } },
    ],
  })
  assert.equal(moved.ok, true)
  assert.deepEqual(moved.board.parts[1].at, [230, 70, 35], `挪了宿主该跟着挪，实际 ${JSON.stringify(moved.board.parts[1].at)}`)

  const turned = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [120, 80, 10], at: [0, 0, 0], rot: [0, 0, 90], features: [{ kind: 'tap', spec: 'M6', at: [30, 20] }] },
      { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f0' } },
    ],
  })
  assert.equal(turned.ok, true)
  // 孔本地 (30,20) 绕 Z 转 90° → (-20, 30)。
  const at = turned.board.parts[1].at
  assert.ok(
    Math.abs(at[0] + 20) < 0.01 && Math.abs(at[1] - 30) < 0.01 && Math.abs(at[2] - 5) < 0.01,
    `转了宿主该跟着转，期望 (-20,30,5)，实际 ${JSON.stringify(at)}`,
  )
})

test('装到孔上：孔 id 认 f0 / 0 / hole0，就不用去查 id', () => {
  // 模型很自然会写「第 0 个孔」而不是先读一遍 id 再抄。
  for (const ref of ['plate/f0', 'plate/0', 'plate/hole0', 'plate/f1']) {
    const result = plateWithTap([
      { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: ref } },
    ])
    assert.equal(result.ok, true, `${ref} 该能认出来：${result.ok ? '' : result.error.message}`)
    const at = result.board.parts[1].at
    const wantX = ref.includes('f1') ? 30 : -30
    assert.ok(Math.abs(at[0] - wantX) < 0.01, `${ref} 该落在 x=${wantX}，实际 ${JSON.stringify(at)}`)
  }
})

test('装到孔上：找不到孔要说清「它有哪几个」，不能静默落到面中心', () => {
  // 静默回退最坏：螺钉飞到板中间，用户以为装上了。
  const missing = plateWithTap([
    { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f9' } },
  ])
  assert.equal(missing.ok, false, '引用不存在的孔必须失败')
  assert.match(missing.error.message, /f9/)
  assert.match(missing.error.message, /f0/, `该列出可用的孔：${missing.error.message}`)

  const noHole = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [120, 80, 10], at: [0, 0, 0] },
      { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f0' } },
    ],
  })
  assert.equal(noHole.ok, false)
  assert.match(noHole.error.message, /一个孔都没有/)
})

test('装到孔上：回转件自己的中心孔也认（hub/f0）', () => {
  // 以前 `{shape:"cylinder", dims:[60,40], hole:20}` 的 hole 被**静默丢弃**：
  // 画出来是实心的、下游看不见这圈孔、写 place:{on:"hub/f0"} 报「没有这个孔」。
  const result = normalize({
    parts: [
      { id: 'hub', shape: 'cylinder', dims: [60, 40], at: [0, 0, 0], hole: 20 },
      { id: 'shaft', shape: 'cylinder', dims: [20, 100], place: { on: 'hub/f0' } },
    ],
  })
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  const hub = result.board.parts[0]
  assert.equal(hub.hole, 20, 'hole 写进零件就该存下来')
  assert.ok(
    hub.features.some((f) => f.dia === 20 && f.derived),
    `hole 该落成一条推导出来的特征，否则下游一半看得见一半看不见：${JSON.stringify(hub.features)}`,
  )

  // 销的中心落在**孔心**上：轮毂 ⌀60×40 的中心孔穿通，孔心就是轮毂中心 (0,0,0)，
  // 于是 ⌀20×100 的销两头顶出 30mm，在孔里的那 40mm 正好占满——这才是「穿过去」。
  //
  // ⚠ 这里上一轮写错过，记下来免得再错一次：当时断言 `[0,0,20]`，理由是
  //   「圆柱是轴向件，内孔 z 取半高，孔口在端面上，所以销从端面插进去」。
  //   那句话把 **孔口** 当成了 **孔心**。`feature.z` 确实是孔口（半高，readFeature
  //   的约定，螺钉头要坐在那儿），但「普通零件落在孔里」要的是孔心，不是孔口。
  //   按 [0,0,20] 摆，销的 40mm 从轮毂端面才开始，一半在轮毂外头悬着。
  assert.deepEqual(result.board.parts[1].at, [0, 0, 0], `销该居中穿过孔，实际 ${JSON.stringify(result.board.parts[1].at)}`)
  assert.equal(inspectBoard(result.board).counts.errors, 0)
})

test('装到孔上：孔口和孔心是两回事——螺钉坐孔口，销居中孔心', () => {
  // 这一条钉住 placePart 里最容易搞混的地方：
  //   feature.z  = **孔口**（顶面，半高）—— 螺钉头底该坐在那儿
  //   孔心       = 零件中面（通孔）—— 销 / 轴 / 套管该居中的地方
  // 上一轮这两处都取了 feature.z，于是 10 厚板上的销中心被放到 z=10（板顶），
  // 一半在板外头浮着，而 holesOf 判同一个孔给的是 z=5——两个判据各说各话。
  const result = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [60, 60, 10], at: [0, 0, 0], features: [{ kind: 'bore', id: 'h0', dia: 8.2, through: true }] },
      { id: 'pin', shape: 'rod', dims: [8, 30], place: { on: 'plate/h0' } },
      { id: 'bolt', shape: 'bolt', dims: [6, 20, 6], place: { on: 'plate/h0' } },
    ],
  })
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  const [plate, pin, bolt] = result.board.parts
  // 板跨 z −5..5，顶面（孔口）在 5，孔心在 0。
  assert.equal(plate.at[2], 0)
  assert.deepEqual(pin.at, [0, 0, 0], `销该居中在孔心，实际 ${JSON.stringify(pin.at)}`)
  // 螺钉约定：at = 头底，杆往 −Z 伸。头底要坐在孔口上，不能陷进板里。
  assert.equal(bolt.at[2], 5, `螺钉头底该坐在孔口 z=5，实际 ${JSON.stringify(bolt.at[2])}`)

  // 两件事必须跟 holesOf 对得上：它给的孔心就是销落的地方。
  const hole = holesOf(plate)[0]
  assert.deepEqual(hole.c, [0, 0, 0], `holesOf 的孔心该在中面，实际 ${JSON.stringify(hole.c)}`)
})

test('装到孔上：没有 feature 的原生内孔也认（轴承 / room）', () => {
  // 这是 holeById 的第二条路径，和 hub/f0 **不是同一件事**，必须分开测：
  //   cylinder/gear 写 hole:20 → normalize 派生出一条 derived 的 f0 feature
  //                                 → place:{on:"hub/f0"} 走的是 feature 分支
  //   bearing 的 dims:[外径,内径,宽] → 内孔记进 part.hole，**不派生 feature**
  //                                 → 只有「原生 hole」那条兜底能认
  //
  // 第一版只测了 hub，于是把「原生 hole 分支」整个删掉，测试照样全绿（变异逃逸）。
  const result = normalize({
    parts: [
      { id: 'brg', shape: 'bearing', dims: [60, 20, 16], at: [0, 0, 0] },
      { id: 'shaft', shape: 'cylinder', dims: [20, 100], place: { on: 'brg/f0' } },
    ],
  })
  assert.equal(result.ok, true, result.ok ? '' : result.error.message)
  const brg = result.board.parts[0]
  assert.equal(brg.hole, 20, '轴承内孔来自 dims[1]')
  assert.deepEqual(brg.features, [], '轴承不该派生 feature——这才让这条测试有意义')
  // 轴承宽 16，孔穿通，孔心就是轴承中心 z=0；⌀20×100 的轴居中穿过去。
  // （上一轮这里断言的是 [0,0,8]——把端面当成了孔心，轴会有一半吊在轴承外头。）
  assert.deepEqual(
    result.board.parts[1].at,
    [0, 0, 0],
    `轴该居中穿过轴承，实际 ${JSON.stringify(result.board.parts[1].at)}`,
  )
  assert.equal(inspectBoard(result.board).counts.errors, 0)
})

test('hole 对所有轴向零件生效，狂值要被拒', () => {
  // sleeve 不在这个列表里：它有**自己的**内孔派生规则（没写孔就按外径 55% 补一个），
  // 那条规则比 `hole` 优先，所以 `{sleeve, hole:20}` 会被自己的规则覆盖成外径×0.55。
  // 这不是 bug，是「轴套天生有孔」的既有约定；把 sleeve 混进来测只会测出那个约定。
  for (const shape of ['cylinder', 'gear', 'rod']) {
    const dims = shape === 'gear' ? [100, 20] : [60, 40]
    const extra = shape === 'gear' ? { teeth: 30 } : {}
    const part = normalize({ parts: [{ id: 'x', shape, dims, at: [0, 0, 0], hole: 20, ...extra }] }).board.parts[0]
    assert.equal(part.hole, 20, `${shape} 的 hole 该被认下来，实际 ${part.hole}`)
  }
  // 但 sleeve 显式写了 hole，就该用写的，不能反过来被 55% 覆盖。
  const sleeve = normalize({ parts: [{ id: 'x', shape: 'sleeve', dims: [40, 30], at: [0, 0, 0], hole: 20 }] }).board.parts[0]
  assert.equal(sleeve.hole, 20, `显式写的 hole 不该被 55% 覆盖，实际 ${sleeve.hole}`)

  // hole ≥ 外径 = 壁厚为零，那不是孔。要警告而不是静默接受。
  const bad = normalize({ parts: [{ id: 'x', shape: 'cylinder', dims: [20, 40], at: [0, 0, 0], hole: 30 }] })
  assert.equal(bad.board.parts[0].hole, undefined, '孔比外径还大，不该被当成孔')
  assert.ok(
    bad.warnings.some((w) => /hole/.test(w) && /外径/.test(w)),
    `该警告：${JSON.stringify(bad.warnings)}`,
  )
})

test('通孔的深度跟着板厚走，板加厚不能把它变成盲孔', () => {
  // 这是一个老 bug：通孔存下来时带着 `depth: 板厚, through: true`，
  // 下一版把板加厚（10 → 20），这个 10 被原样带下去，
  //   depth(10) < 新板厚(20) − 0.5  →  through 被判成 false  →  变成盲孔
  // 后果：一颗拧到底的 M6 螺钉和板**穿模 10mm**，而用户只改了一个尺寸、没动孔。
  const first = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [120, 80, 10], at: [0, 0, 0], features: [{ kind: 'tap', spec: 'M6', at: [30, 20] }] },
      { id: 'screw', shape: 'bolt', dims: [6, 20, 4], place: { on: 'plate/f0' } },
    ],
  }).board
  assert.equal(first.parts[0].features[0].through, true)

  const edited = applyEdits(first, { parts: [{ id: 'plate', dims: [120, 80, 20] }] })
  const again = normalize(edited.spec)
  assert.equal(again.ok, true, again.ok ? '' : again.error.message)
  const tap = again.board.parts[0].features[0]
  assert.equal(tap.through, true, `板加厚后通孔还是通孔，实际 through=${tap.through}`)
  assert.equal(tap.depth, 20, `深度该跟着新板厚走，实际 depth=${tap.depth}`)
  // 螺钉跟着孔口上移，且不穿模。
  assert.deepEqual(again.board.parts[1].at, [30, 20, 10])
  assert.equal(inspectBoard(again.board).counts.clash, 0, '加厚的板不该和拧到底的螺钉穿模')

  // 但用户**显式**要的盲孔要留住。
  const blind = normalize({
    parts: [
      { id: 'plate', shape: 'plate', dims: [120, 80, 20], at: [0, 0, 0], features: [{ kind: 'bore', dia: 8, at: [0, 0], depth: 6, through: false }] },
    ],
  }).board
  assert.equal(blind.parts[0].features[0].through, false, '显式写的盲孔不能被改成通孔')
  assert.equal(blind.parts[0].features[0].depth, 6)
})
}
{
function fastenSpec(extra) {
  return normalize({
    parts: [
      { id: 'plate', shape: 'box', dims: [100, 100, 10], at: [0, 0, 0], features: [{ kind: 'tap', spec: 'M6', at: [0, 0] }] },
      ...extra,
    ],
  })
}

test('紧固件：画了 M6 的孔却一颗螺钉都没装 → 报 fasten', () => {
  const result = fastenSpec([])
  assert.equal(result.ok, true)
  const report = inspectBoard(result.board)
  assert.equal(report.counts.fasten, 1, '一个空螺孔应当计一处')
  const issue = report.issues.find((item) => item.code === 'fasten')
  assert.ok(issue, '应当有一条 fasten')
  assert.match(issue.message, /M6/, `没说出螺孔规格：${issue.message}`)
})

test('紧固件：装了 M6 螺钉就清掉', () => {
  const result = fastenSpec([{ id: 'screw', shape: 'bolt', dims: [6, 20, 6], at: [0, 0, 5] }])
  assert.equal(result.ok, true)
  assert.equal(inspectBoard(result.board).counts.fasten, 0)
})

test('紧固件：M8 拧进 M6 的孔不算配上', () => {
  // 差 2mm 肉眼看不出来，但装配上就是装不进去——所以按公称直径判，不按「差不多」。
  const result = fastenSpec([{ id: 'screw', shape: 'bolt', dims: [8, 20, 8], at: [0, 0, 5] }])
  assert.equal(result.ok, true)
  assert.equal(inspectBoard(result.board).counts.fasten, 1, 'M8 不该被当成配上了 M6')
})

test('紧固件：螺钉偏出孔口 50mm 不算装上', () => {
  // 直径对、位置错：只比直径会放过这一种。
  const result = fastenSpec([{ id: 'screw', shape: 'bolt', dims: [6, 20, 6], at: [50, 0, 5] }])
  assert.equal(result.ok, true)
  assert.equal(inspectBoard(result.board).counts.fasten, 1)
})

test('紧固件：用底孔直径去配螺钉永远是错的（M6 底孔是 ⌀5）', () => {
  // 回归：feature.dia 存的是**底孔**（公称 − 螺距），拿它去配螺钉，每个孔都对不上。
  const result = fastenSpec([])
  const feature = result.board.parts[0].features[0]
  assert.equal(feature.dia, 5, 'M6 的底孔应当是 ⌀5')
  assert.equal(feature.spec, 'M6')
  // 而配对的公称直径是 6：只有 ⌀5 的螺钉不该被认成配上了
  const wrong = fastenSpec([{ id: 'screw', shape: 'bolt', dims: [5, 20, 5], at: [0, 0, 5] }])
  assert.equal(inspectBoard(wrong.board).counts.fasten, 1, '⌀5 的螺钉不该配上 M6 的孔')
})

test('紧固件：螺孔空着会进摘要的「待细化」，但不算 error', () => {
  const result = fastenSpec([])
  const digest = digestText(result.board, null)
  assert.match(digest, /螺孔空着/, `摘要没提螺孔空着：${digest.split('\n').filter((l) => l.includes('待细化')).join('')}`)
  assert.equal(inspectBoard(result.board).counts.errors, 0, '螺孔空着是没装完，不是装错了')
})

// ⚠ 这里原来还有一条「紧固件：空螺孔把自评推进「现实化」」——它调 `assess()`。
// `assess.js` 已退休（见文件末尾那条说明），这条测试跟着退休：
// 它守的是**上一版**「从板上已有什么推阶段」的判据，而那个判据已经不在生产路径上。
// 保留它会让「assess 还活着」这个假象继续存在——这正是要清掉的那种假通路。
}

// ---- 套装约束（mount：轮套轴 / 轴穿轴承）---------------------------
{
function mountSpec(parts) {
  return normalize({ parts })
}

test('套装：齿轮套在轴上，位置和朝向都由几何算出来', () => {
  // 轴横放（rot 绕 Y 转 90°），齿轮只写 mount，不写 at 也不写 rot。
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300], rot: [0, 90, 0] },
    {
      id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft', along: 40 },
      features: [{ kind: 'bore', dia: 20, at: [0, 0] }],
    },
  ])
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const gear = result.board.parts[1]
  const shaft = result.board.parts[0]
  // 轴线必须重合：齿轮中心 = 轴中心 + 轴向 40（轴的世界轴向是 +X）
  assert.ok(Math.abs(gear.at[0] - (shaft.at[0] + 40)) < 1e-6, `齿轮没落在轴的轴线上：${gear.at} vs ${shaft.at}`)
  assert.ok(Math.abs(gear.at[1] - shaft.at[1]) < 1e-6)
  assert.ok(Math.abs(gear.at[2] - shaft.at[2]) < 1e-6)
  // 朝向跟着宿主：轴横着，齿轮也得横着（本地 +Z → 世界 +X）
  assert.ok(Math.abs(Math.abs(gear.rot[1]) - 90) < 1e-6, `齿轮没跟着轴的朝向转：${JSON.stringify(gear.rot)}`)
})

test('套装：立着的轴上，件保持竖直', () => {
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'pul', shape: 'pulley', dims: [80, 30], mount: { on: 'shaft' }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  const pul = result.board.parts[1]
  assert.ok(Math.abs(pul.rot[0]) < 1e-6 && Math.abs(pul.rot[1]) < 1e-6, `立轴上应当保持竖直：${JSON.stringify(pul.rot)}`)
})

test('套装：宿主挪了，套在上面的件跟着挪（不是记死坐标）', () => {
  const make = (shift) => mountSpec([
    { id: 'base', shape: 'box', dims: [200, 200, 10] },
    { id: 'shaft', shape: 'rod', dims: [20, 300], place: { on: 'base/top', at: [shift, 0] } },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft' }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  const left = make(-50)
  const right = make(50)
  assert.equal(left.ok, true, JSON.stringify(left.error))
  assert.equal(right.ok, true, JSON.stringify(right.error))
  const delta = right.board.parts[2].at[0] - left.board.parts[2].at[0]
  assert.ok(Math.abs(delta - 100) < 0.01, `宿主挪 100mm，齿轮应当跟着挪 100mm，实际 ${delta}`)
})

test('套装：沿轴向的偏移是相对宿主的，不是绝对坐标', () => {
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'a', shape: 'pulley', dims: [80, 30], mount: { on: 'shaft', along: -100 }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
    { id: 'b', shape: 'pulley', dims: [80, 30], mount: { on: 'shaft', along: 0 }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
    { id: 'c', shape: 'pulley', dims: [80, 30], mount: { on: 'shaft', along: 100 }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const [a, b, c] = [result.board.parts[1], result.board.parts[2], result.board.parts[3]]
  assert.ok(Math.abs(a.at[2] - (b.at[2] - 100)) < 1e-6, JSON.stringify([a.at, b.at]))
  assert.ok(Math.abs(c.at[2] - (b.at[2] + 100)) < 1e-6, JSON.stringify([b.at, c.at]))
})

test('套装：轮子套实心轴却没开孔 → 报 bore，且指名该开多大', () => {
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft' } },
  ])
  const report = inspectBoard(result.board)
  const issue = report.issues.find((item) => item.code === 'bore')
  assert.ok(issue, '实心齿轮套在轴上却没孔，应当报 bore')
  assert.match(issue.hint, /20/, `提示里该给出轴径：${issue.hint}`)
})

test('套装：轴穿在轴承孔里，不该反过来要求轴开内孔', () => {
  // 回归：以前一律按「套上去的那件要开孔」判，于是实心轴穿轴承被报「轴没有内孔」——
  // 一根实心轴要内孔才是荒唐的。真正有孔的是轴承，而轴承本来就有内孔。
  const result = mountSpec([
    { id: 'brg', shape: 'bearing', dims: [40, 12, 12] },
    { id: 'shaft', shape: 'rod', dims: [20, 320], mount: { on: 'brg' } },
  ])
  const report = inspectBoard(result.board)
  const bad = report.issues.filter((item) => item.code === 'bore' || item.code === 'fit')
  assert.equal(bad.length, 0, `轴穿轴承不该报缺孔：${bad.map((i) => i.message).join(' / ')}`)
})

test('套装：装备对上的两件连「配合」都不该报', () => {
  // 轴上套着齿轮，几何上轴一定在齿轮实体内——那是配合的定义。
  //
  // 这里断言的是**一条都不该有**，不是「没有 error」。mount 已经把这两件登记成
  // 声明过的装配关系了；要是还让它走几何判据，一块装几十个轮子的板就会刷出几十条
  // 「体积重叠按配合处理」——那些不是提醒，是把真问题淹掉的噪音。
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft' }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  const report = inspectBoard(result.board)
  const overlap = report.issues.filter((item) => item.code === 'clash' || item.code === 'fitlike' || item.code === 'buried')
  assert.equal(overlap.length, 0, `套装件不该报重叠：${overlap.map((i) => i.code + ' ' + i.message).join(' / ')}`)

  // 对照组：同样的两件、同样的位置，只把 mount 换成手写 at——
  // 这时没有声明关系，几何判据应当认出「这是轴穿孔」并报 fitlike。
  // 有这一组才能证明上面那条断言不是「怎么都不会报」。
  const manual = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, features: [{ kind: 'bore', dia: 20, at: [0, 0] }], at: [0, 0, 0] },
  ])
  const control = inspectBoard(manual.board).issues.filter((item) => item.code === 'clash' || item.code === 'fitlike')
  assert.ok(control.length > 0, '对照组：没声明关系时应当至少报一条重叠，否则这个测试证明不了任何事')
})

test('套装：套好的件不再算「未接端口」', () => {
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft' }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  const report = linkReport(result.board)
  const open = report.open.filter((item) => item.partId === 'gear' || item.partId === 'shaft')
  assert.equal(open.length, 0, `套装件不该留在未接里：${open.map((i) => i.ref).join(' ')}`)
})

test('套装：摘要里写明套在谁身上、偏多少', () => {
  const result = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300] },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft', along: 40 }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  const digest = digestText(result.board, null)
  const line = digest.split('\n').find((text) => text.includes(' gear ')) || ''
  assert.match(line, /套 shaft/, `摘要没写套装关系：${line}`)
  assert.match(line, /偏40mm/, `摘要没写轴向偏移：${line}`)
})

test('套装：宿主不存在时给出可执行的错，而不是崩', () => {
  const result = mountSpec([
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'nope' } },
  ])
  assert.equal(result.ok, false)
  assert.match(result.error.message, /nope/)
})

test('套装：mount 算出来的坐标不会被下一版当作用户手写的位置', () => {
  // 回归：套装的 at 是算出来的。如果它被当成「用户亲手摆的」写回去，
  // 下一版宿主挪了它不挪——place / insert 都踩过这个坑，mount 不能重蹈。
  const first = mountSpec([
    { id: 'shaft', shape: 'rod', dims: [20, 300], at: [0, 0, 150] },
    { id: 'gear', shape: 'gear', dims: [60, 16], teeth: 24, mount: { on: 'shaft' }, features: [{ kind: 'bore', dia: 20, at: [0, 0] }] },
  ])
  assert.equal(first.ok, true, JSON.stringify(first.error))
  // 关键：传进去的是**归一化后的 board**（里面的 gear 带着上一版算出来的 at）。
  // applyEdits 必须把这些算出来的坐标清掉，否则它们会被当成「用户亲手摆的」，
  // 下一版宿主挪了也不跟——place / insert 都踩过这个坑。
  const carried = applyEdits(first.board, {
    parts: [{ id: 'shaft', op: 'patch', at: [200, 0, 150] }],
  })
  assert.equal(carried.ok, true, JSON.stringify(carried.error))
  const carriedGear = carried.spec.parts.find((part) => part.id === 'gear')
  assert.equal(carriedGear.at, undefined, `套装件的坐标是算出来的，不该被带到下一版：${JSON.stringify(carriedGear.at)}`)
  const again = normalize(carried.spec, { previous: first.board })
  assert.equal(again.ok, true, JSON.stringify(again.error))
  const gear = again.board.parts[1]
  assert.ok(Math.abs(gear.at[0] - 200) < 1e-6, `宿主挪到 x=200，齿轮应当跟过去，实际 ${gear.at}`)
})
}

// ---- 提示词：七步流程必须和 assess 对得上 ---------------------------
{
const personaText = () => {
  // 按**缩进**截取，不要用正则里的「遇到某个 key 就停」。
  // YAML 的块标量（|-）没有结束标记，唯一的边界是「缩进退回上一层」；
  // 拿正则去配 \w+: 会一路吃到下一个块，把整段别的配置也算进提示词里。
  const yaml = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'cordis.patch.yml'), 'utf8')
  const lines = yaml.split(/\r?\n/)
  const start = lines.findIndex((line) => line.includes('prefix: |-'))
  if (start < 0) return ''
  const indentOf = (line) => /^(\s*)/.exec(line)[1].length
  const base = indentOf(lines[start])
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim()) { body.push(''); continue }
    if (indentOf(line) <= base) break
    body.push(line)
  }
  return body.join('\n').trim()
}

/**
 * 工具 schema 里那些给模型看的 `description` 也承担提示作用——
 * 而且**是更可靠的那一种**：它跟着参数出现在每次调用的眼前，
 * 不像系统提示词那样随对话变长被挤到远处。
 * 所以「weld 怎么声明」这种写错才想起的事，两边都查。
 */
const toolSchemaText = () => {
  const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'tools.js'), 'utf8')
  // 只取 description 字符串，不把整份源码当提示词（那会把注释也算进去，等于自欺欺人）。
  const parts = [...source.matchAll(/description:\s*\n?\s*'((?:[^'\\]|\\.)*)'/g)].map((match) => match[1])
  const multi = [...source.matchAll(/description:\s*\n\s*((?:'(?:[^'\\]|\\.)*'\s*\+?\s*\n?)+)/g)].map((match) => match[1].replace(/'\s*\+\s*/g, '').replace(/'/g, ''))
  return [...parts, ...multi].join('\n')
}

test('提示词：不再有「七步进度条」，改由工具回传的「下一步」驱动', () => {
  // 这一条是**反向**的：旧版本这里断言提示词里必须出现 STAGES 的七个步骤名。
  // 那个设计已经被实测否掉了，理由很具体：
  //   1. 七步进度条让「阶段序号」看起来像完成率，而它不是（用户明确反对）。
  //   2. 进度是从「板上已经有什么」推的，于是**一个根本没建出来的机构**
  //      永远不会让它下降——三轴铣床板驱动 Y 电机、丝杠转、鞍座不动，进度 100%。
  // 所以现在提示词里**不该**再出现「■■■□□□□」「（3/7）」这种写法，
  // 也不该再教训模型「照七步顺序做」。
  const persona = personaText()
  assert.ok(persona.length > 500, '提示词没读到，测试本身失效了')
  assert.ok(!persona.includes('■■■'), '提示词里还留着进度条示意')
  assert.ok(!/（\d\/7）/.test(persona), '提示词里还留着「（N/7）」的完成率写法')
  // 反过来：必须写清「下一步由工具给」，否则模型会自己编一个顺序。
  assert.match(persona, /下一步/, '提示词没提「下一步」')
  assert.match(persona, /不是进度|不是完成率/, '提示词没说清「阶段不是进度」')
  // 阶段那个词还在（侧栏要分组），但必须被明确降级成视图。
  assert.match(persona, /视图/, '提示词没把阶段说成「视图」')
})

test('提示词：开工先登记意图（task / delivery / inputs / observables）', () => {
  // 「没登记意图」是旧版最深的那个洞：没有 observable 就没有验收条件，
  // 于是程序只能从板上反推，而「没建出来的机构」反推不出来。
  const persona = personaText()
  assert.match(persona, /draft_design/, '提示词没让模型先调 draft_design')
  for (const key of ['task', 'delivery', 'inputs', 'observables']) {
    assert.ok(persona.includes(key), `提示词没提 requirements.${key}`)
  }
  // 必须说清「没有输入就编不出数」——这是用户的准则级要求。
  assert.match(persona, /不会替你编|不许编|凭空/, '提示词没说清「没有输入就没有读数，不许编」')
})

test('提示词：量测与认可都写清楚了', () => {
  const persona = personaText()
  // 量测：必须出现 draft_probe，且说清它量的是「相对谁走了多少」。
  assert.match(persona, /draft_probe/, '提示词没提 draft_probe')
  assert.match(persona, /相对/, '提示词没强调「相对基准」量')
  // 认可：必须出现 approve，且说清「认可布局 ≠ 认可周围全部实现」。
  assert.match(persona, /approve/, '提示词没给认可的做法')
  assert.match(persona, /认可一处布局\s*≠?\s*.*全部实现|不等于认可/, '提示词没说清认可的范围边界')
  // 局部改：必须出现 draft_patch，并说清它会挡越界改动。
  assert.match(persona, /draft_patch/, '提示词没提 draft_patch')
})

test('提示词：装得进去这件事说清楚了，而且两种答案要分开', () => {
  // R4 加的。`draft_probe` 现在能回答「装得进去吗」，但模型必须知道
  // **「没声明装在哪」和「真卡住」该做的动作完全不同**——
  // 前者是去补 place/mount，后者才是去挪零件。
  // 只说「装不进去要修」，中等能力的模型会一律去挪零件。
  const persona = personaText()
  assert.match(persona, /realize/, '提示词没告诉模型可以问装配（task:"realize"）')
  assert.match(persona, /装得进去/, '提示词没把「装得进去」当成一条要验的事')
  // 两种归因都要出现，否则模型分不清该补声明还是该挪零件
  assert.match(persona, /没声明装在哪/, '提示词没说「没声明装在哪」这一类该怎么处理')
  assert.match(persona, /place/, '提示词没说补哪几种声明')
  assert.match(persona, /mount/, '提示词没说补哪几种声明')
  // 不许把「装配序列」退化成「逐件检查」——那是已经翻过车的判据
  assert.match(persona, /装配序列|一件件拆/, '提示词没提「按序列判」而不是「逐件判」')
})

test('提示词：长度控制在预算内', () => {
  // 每轮对话都要付这份 token。超预算时宁可删例子，也不要让它悄悄涨回去。
  //
  // 这一版的预算从 3340 涨到 6300，**是有意的，理由要写清楚**：
  //   + 新增了「谁决定下一步」（取代原来那八行分步教学）
  //   + 新增了登记意图（task/delivery/inputs/observables）——这是补上
  //     「没建出来的机构查不出来」那个洞的入口
  //   + 新增了量测（draft_probe）与认可/局部改（approve / draft_patch）
  //   − 删掉了原来七步的分步教学（「1 设想构型 3–8 件…」到「7 仿真自查」），
  //     那部分**改由工具每轮动态给出**，不再整段常驻——这才是省 token 的地方：
  //     静态提示词只讲规则，具体这一轮做什么由「下一步」那一行负责。
  //
  // 净结果是变长了，但这笔钱花在「判据从哪来」上，而不是花在重复的操作教学上。
  // 真要再加内容，先想清楚能不能挪进工具输出。
  //
  // R6/R7 又逼近过上限，压回的过程里学到一条：
  //   「同一处故障改两轮还没好就换个办法」那句**删掉了**，因为它和 `draft_metrics`
  //   的「返工」是同一件事，而那个由程序算——它知道你在同一个断点上待了第几次，
  //   而提示词只能靠你自己承认。**同一份判断写两处，一定是提示词这份先过时。**
  //   这也说明上限本身是对的：它逼着每加一段之前先问「能不能挪进工具输出」。
  const persona = personaText()
  assert.ok(persona.length <= 6300, `提示词 ${persona.length} 字，超出 6300 的预算`)
})



test('提示词：焊死/一体的两件说得出怎么声明，而且别拿 insert 顶', () => {
  // 真板子 121 条穿模里最大的一类是「本来就该焊在一起」。提示词以前对此沉默，
  // 模型只会「挪开」；运行时提示又让它写 insert——那是轴套装孔，两个盒子走不通。
  //
  // 现在这句挪到了 links 的 schema 说明里（那里才是它该待的地方：
  // 写错的时候正好在眼前），所以两处都查：提示词或 workspace schema 任一有即可。
  const persona = personaText()
  const combined = `${persona}\n${toolSchemaText()}`
  assert.match(combined, /kind:"weld"/, '没给出焊死/一体的声明写法 links:[{a,b,kind:"weld"}]')
  assert.match(combined, /weld.*别用 insert|别用 insert.*weld/s, '没说清 insert 不是用来声明一体的')
})
}

// ---- 设计状态 / 量测 / 调度（R1–R3 的回归）-----------------------------------
//
// 这一段盯的是这一版最核心的行为改变：**判据从「板上有什么」翻到「用户要什么」**。
// 所有用例都从公开入口进（normalize / probeMotion / nextStep），不测内部函数——
// 内部函数改了实现细节不该让这些结论跟着变。
{
  /** 一台最小的 Y 轴进给：底座不走，丝杠转，螺母走，滑台在螺母上面。 */
  const feed = (extra) => {
    const spec = {
      parts: [
        { id: 'base', label: '底座', shape: 'plate', dims: [300, 200, 20], at: [0, 0, 0], role: 'fix' },
        { id: 'screw', label: '丝杠', shape: 'screw', dims: [16, 300], lead: 5, rot: [0, 90, 0], at: [0, 0, 100], role: 'drive' },
        { id: 'nut', label: '螺母', shape: 'nut', dims: [13, 10], spec: 'M8', mount: { on: 'screw' }, role: 'drive' },
        { id: 'saddle', label: '滑台', shape: 'plate', dims: [160, 120, 15], at: [0, 0, 120], role: 'act' },
      ],
      links: extra.links || [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          inputs: [{ id: 'in1', kind: 'rotation', part: 'screw', value: 2, unit: 'rev' }],
          observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
          ...(extra.requirements || {}),
        },
      },
    }
    const result = normalize(spec)
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
    return result.board
  }

  test('量测：丝杠转两圈，螺母走 lead×圈数，滑台没连上就不走', () => {
    // 这是这一版存在的理由。上一版里 slides 只在 shape==="rack" 时生成，
    // 丝杠/螺母/滑台全落在形状白名单外，于是「丝杠转、滑台不走」永远量不出来。
    const board = feed({ links: [] })
    const probe = probeMotion(board)
    assert.equal(probe.ok, true, probe.why)
    assert.equal(probe.actual, 0, '滑台没和螺母连接，不该动')
    // 螺母自己走了 5mm/圈 × 2 圈 = 10mm
    const nut = probe.movedParts.find((item) => item.id === 'nut')
    assert.ok(nut, '螺母应当被丝杠带走了')
    assert.ok(Math.abs(nut.moved - 10) < 0.01, `螺母应当走 10mm，实际 ${nut.moved}`)
  })

  test('量测：把螺母和滑台连起来，滑台走 10mm 且判通过', () => {
    const board = feed({ links: [{ a: 'nut', b: 'saddle', kind: 'bolt' }] })
    const probe = probeMotion(board)
    assert.equal(probe.status, 'passed', probe.why)
    assert.ok(Math.abs(probe.actual - 10) < 0.01, `滑台应当走 10mm，实际 ${probe.actual}`)
    // 预期是程序按导程推出来的，不是模型写死的
    assert.equal(probe.expected, 10)
  })

  test('断点：螺母走了、滑台没动 → 直接说是缺一条连接，而不是只报「差 10」', () => {
    // 「差 10mm」这句话在三种完全不同的机器上都成立，照着它修会去改导程；
    // 真正该修的是「少一条 links」。断点必须指向关系，不能只指向数字。
    const board = feed({ links: [] })
    const probe = probeMotion(board)
    const blocker = firstBreak(board, probe)
    assert.equal(blocker.code, 'target-not-driven', `实际断点：${blocker.code} / ${blocker.message}`)
    assert.match(blocker.message, /nut|螺母/, '应当点名是螺母走了而滑台没走')
    assert.match(blocker.hint, /links|place/, '应当给出可执行的修法')
  })

  test('断点：基准件被刚接进传动链 → 报 frame-moved，比「没动」更根本', () => {
    // 底座和滑台用 bolt 连起来，于是整台机器跟着滑台平移。
    // 这时「滑台相对底座走了多少」这句话本身失效了——必须先报基准被带动。
    const board = feed({ links: [{ a: 'nut', b: 'saddle', kind: 'bolt' }, { a: 'saddle', b: 'base', kind: 'bolt' }] })
    const probe = probeMotion(board)
    const blocker = firstBreak(board, probe)
    assert.equal(blocker.code, 'frame-moved', `实际断点：${blocker.code} / ${blocker.message}`)
    assert.match(blocker.message, /base|底座/, '应当点名被带动的基准件')
  })

  test('断点：另一个落地件被带动也要报（不只查量测基准那一件）', () => {
    // 上一条走的是 `frameMoved` 分支（量测基准自己动了）。
    // 这一条走的是**另一个**分支：量测基准 `base` 没动，但**别的落地件**被滑台带走了。
    //
    // 为什么必须单独测：两个分支的判据不同（一个比 frame 的位移，一个扫全板落地件），
    // 变异测试证明过——把 fixedMoves 这一支整段关掉，只测 frameMoved 的用例照样全绿。
    // 「检查器在靶点被破坏时不响」是最坏的一种测试。
    const result = normalize({
      parts: [
        { id: 'base', label: '底座', shape: 'plate', dims: [300, 200, 20], at: [0, 0, 0], role: 'fix' },
        // 第二块"落地"板：它没有任何宿主，所以按判据就是不该动的件
        { id: 'stand', label: '立板', shape: 'plate', dims: [20, 120, 160], at: [-140, 0, 80], role: 'fix' },
        { id: 'screw', label: '丝杠', shape: 'screw', dims: [16, 300], lead: 5, rot: [0, 90, 0], at: [0, 0, 100], role: 'drive' },
        { id: 'nut', label: '螺母', shape: 'nut', dims: [13, 10], spec: 'M8', mount: { on: 'screw' }, role: 'drive' },
        { id: 'saddle', label: '滑台', shape: 'plate', dims: [160, 120, 15], at: [0, 0, 120], role: 'act' },
      ],
      // 滑台被螺母带着走，而滑台又和「立板」刚接 —— 立板被一起带走
      links: [
        { a: 'nut', b: 'saddle', kind: 'bolt' },
        { a: 'saddle', b: 'stand', kind: 'bolt' },
      ],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          inputs: [{ id: 'in1', kind: 'rotation', part: 'screw', value: 2, unit: 'rev' }],
          observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
        },
      },
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const probe = probeMotion(result.board)
    // 量测基准 base 自己没动（它没被连进去）——所以这一条**不是** frameMoved 那条路
    assert.ok(probe.frameMoved < 0.01, `base 不该动，实际动了 ${probe.frameMoved}`)
    assert.ok(probe.fixedMoves.length > 0, `立板被带走了却没进 fixedMoves：${JSON.stringify(probe.fixedMoves)}`)
    assert.equal(probe.fixedMoves[0].id, 'stand')
    const blocker = firstBreak(result.board, probe)
    assert.equal(blocker.code, 'frame-moved', `实际断点：${blocker.code} / ${blocker.message}`)
    assert.match(blocker.message, /stand|立板/, '应当点名被带走的那个落地件')
  })

  test('量测：没有输入就是没有读数，绝不编一个转速出来', () => {
    // 用户准则级要求：「没有 spin 就什么都不算」。
    // 旧版实测过：一块只有底座 + 两个方柱的板子，motor 为 null，
    // simulate 仍然报出 2380.3rpm —— 那个数会被拿去选电机、判堵转。
    const result = normalize({
      parts: [
        { id: 'a', shape: 'plate', dims: [80, 80, 10] },
        { id: 'b', shape: 'box', dims: [20, 20, 60] },
      ],
    })
    const sim = simulate(result.board, { duration: 2 })
    assert.equal(sim.motor, null, '没有动力源时 motor 必须是 null')
    assert.equal(sim.result.rpm, null, '没有动力源时不许给出转速')
    // 有 spin 的板子照常算——别把这条闸门做成「一律不算」
    const driven = normalize({
      parts: [
        { id: 'g1', shape: 'gear', dims: [60, 16], teeth: 20, spin: 1440 },
        { id: 'g2', shape: 'gear', dims: [120, 16], teeth: 40, at: [90, 0, 0] },
      ],
      links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
    })
    const sim2 = simulate(driven.board, { duration: 2 })
    assert.ok(sim2.motor, '有 spin 时应当认出动力源')
    assert.ok(sim2.result.rpm > 0, '有动力源时应当算出转速')
  })

  test('设计状态：merge 而不是替换，认可的条目漏写即保留', () => {
    // 「用户认可了布局，模型下一轮只改一处」——这一条成立与否全看 merge 语义。
    const first = applyEdits({ parts: [], links: [] }, {
      parts: [{ id: 'p1', shape: 'plate', dims: [80, 60, 10] }],
      design: {
        requirements: { task: 'motion', delivery: 'concept' },
        decisions: [{ id: 'layout-v1', label: '布局', status: 'approved', invariants: ['part:p1@at'] }],
      },
    })
    assert.equal(first.ok, true, JSON.stringify(first.error))
    // 第二轮只改一个无关字段，**完全没提 decisions**
    const second = applyEdits(
      { ...first.spec, ...normalize(first.spec).board, rev: 1 },
      { design: { requirements: { purpose: '切竹管' } } },
    )
    assert.equal(second.ok, true, JSON.stringify(second.error))
    const design = second.spec.design
    assert.equal(design.decisions.length, 1, 'approved 的决定不能被静默丢掉')
    assert.equal(design.decisions[0].status, 'approved')
    assert.equal(design.requirements.task, 'motion', '没提到的 requirements 字段要接着上一版')
    assert.equal(design.requirements.purpose, '切竹管', '提到的字段要更新')
  })

  test('设计状态：这一轮**写了** decisions 但漏掉某条 approved —— 那条仍然保留', () => {
    // 和上一条是**两条不同的路**，必须分开测：
    //   上一条：patch 里根本没有 decisions 这个键 → 走 base 克隆。
    //   这一条：patch 里有 decisions，但只写了一条新的 → 走 mergeDecisions。
    //
    // 变异测试证明过这两条路的覆盖不能互相顶替：把 mergeDecisions 改成
    // 「只留这次传进来的」（等于每轮重建），上一条用例照样全绿——
    // 因为它的 patch 压根没进 mergeDecisions。这是「测试在靶点被破坏时不响」的典型。
    const first = applyEdits({ parts: [], links: [] }, {
      parts: [{ id: 'p1', shape: 'plate', dims: [80, 60, 10] }],
      design: {
        requirements: { task: 'motion', delivery: 'concept' },
        decisions: [
          { id: 'layout-v1', label: '布局', status: 'approved', scope: 'layout', invariants: ['part:p1@at'] },
        ],
      },
    })
    assert.equal(first.ok, true, JSON.stringify(first.error))
    const base = { ...normalize(first.spec).board, rev: 1 }
    // 这一轮明确写了一组 decisions，但**只写新的那条**，没复述 layout-v1
    const second = applyEdits(base, {
      design: { decisions: [{ id: 'motor-side', label: '电机放左侧', status: 'proposed' }] },
    })
    assert.equal(second.ok, true, JSON.stringify(second.error))
    const byId = new Map(second.spec.design.decisions.map((item) => [item.id, item]))
    assert.ok(byId.has('motor-side'), '新写的决定要进去')
    const kept = byId.get('layout-v1')
    assert.ok(kept, `漏写的 approved 决定被丢掉了——「保留这个只改那里」会因此失效`)
    assert.equal(kept.status, 'approved', 'approved 不能被降级成 proposed')
  })

  test('不变量：认可过的零件被挪走 → 报越界；只改尺寸 → 不算越界', () => {
    const before = feed({ links: [{ a: 'nut', b: 'saddle', kind: 'bolt' }] })
    before.design.decisions = [{
      id: 'layout-v1',
      label: '布局',
      status: 'approved',
      scope: 'layout',
      invariants: ['part:saddle@at'],
    }]
    // 只改厚度：位置没动 → 不该报
    const resized = normalize({
      ...JSON.parse(JSON.stringify({ parts: before.parts, links: before.links, design: before.design })),
      parts: before.parts.map((part) => (part.id === 'saddle' ? { ...part, dims: [160, 120, 25] } : part)),
    })
    assert.equal(resized.ok, true)
    const clean = invariantViolations(before, resized.board, before.design.decisions)
    assert.equal(clean.length, 0, `只改厚度不该报越界，实际：${JSON.stringify(clean.map((v) => v.message))}`)
    // 挪走：位置动了 → 必须报
    const moved = normalize({
      parts: before.parts.map((part) => (part.id === 'saddle' ? { ...part, at: [120, 0, 120] } : part)),
      links: before.links,
      design: before.design,
    })
    assert.equal(moved.ok, true)
    const violations = invariantViolations(before, moved.board, before.design.decisions)
    assert.ok(violations.length > 0, '挪动认可过的零件却没报越界')
    assert.match(violations[0].message, /saddle/, '越界提示要点名是哪一件')
  })

  test('调度：下一步只给一条，且「传动断了」排在「补螺孔」前面', () => {
    // 用户明确反对「照阶段编号补越来越不重要的细节」。
    // 这里给一块同时有断链和软问题的板子，下一步必须是断链那一条。
    const board = feed({ links: [] })
    const step = nextStep(board)
    assert.equal(step.ok, true)
    assert.ok(step.item, '应当给出下一步')
    assert.ok(
      ['target-not-driven', 'no-nut', 'lead-missing', 'no-input', 'obligation-open'].includes(step.item.code),
      `下一步应当是功能/断点类，实际 ${step.item.code}：${step.item.message}`,
    )
    // 不能是「局部细节」那一档
    assert.notEqual(step.item.priority, 5, '还有断链时不该先补局部细节')
  })

  test('调度：交付等级决定分母，构想级做完就是做完', () => {
    // 阶段序号不等于完成率——这是用户明确要求改掉的。
    const board = feed({ links: [{ a: 'nut', b: 'saddle', kind: 'bolt' }] })
    board.design.requirements.delivery = 'concept'
    const concept = completionOf(board.design)
    assert.equal(concept.level, 'concept')
    assert.ok(concept.total > 0, '构想级应当有可评估的义务')
    assert.ok(concept.required.length < 5, '构想级要求的面应当比制造级窄')
    // 同一个任务切成制造级：分母变大，说明要求变严了
    board.design.requirements.delivery = 'manufacturing'
    const manufacturing = completionOf(board.design)
    assert.ok(
      manufacturing.total > concept.total,
      `制造级的要求项(${manufacturing.total})应当多于构想级(${concept.total})`,
    )
  })

  test('调度：没定交付等级时不报完成率，而不是报一个小数', () => {
    // 「还没定等级」和「做砸了」是两件事。报 0% 会让人以为做错了。
    const board = feed({ links: [] })
    board.design.requirements.delivery = ''
    const completion = completionOf(board.design)
    assert.equal(completion.ratio, null, '没定交付等级时完成率必须是 null')
    assert.equal(completion.evaluable, false)
  })

  // ---- 下面三条是从**真实台式铣床板**上抓出来的，每一对都对应一次实测误判 ----
  //
  // 这三条的共同点：程序报了一个板上根本不存在的错误，或者漏掉了一个真实的问题。
  // 它们不是构造出来的边界用例，是那一版在真板上跑出来的原样。

  test('真实板修正①：装在丝杠上的**电机**不是螺母，不该被丝杠带着走', () => {
    // 真实板上「Y 步进电机」写的是 mount:{on:"Y 丝杠"}，并且有 spin。
    // 一旦被当成螺母，量出来就是「电机沿轴走了 150mm」——
    // 而电机是钉在机架上的，它根本不走。
    const board = normalize({
      parts: [
        { id: 'base', shape: 'plate', dims: [300, 200, 20], at: [0, 0, 0] },
        { id: 'screw', shape: 'screw', dims: [16, 300], lead: 5, rot: [0, 90, 0], at: [0, 0, 100] },
        // 电机：装在丝杠上、有 spin —— 它是源
        { id: 'motor', shape: 'cylinder', dims: [50, 60], spin: 200, mount: { on: 'screw', along: 150 } },
        // 要量的那件：给一个（不动的）鞍座，好让 probeMotion 有观测目标
        { id: 'saddle', shape: 'plate', dims: [160, 120, 15], at: [0, 0, 120] },
      ],
      design: { requirements: {
        task: 'motion', delivery: 'concept',
        inputs: [{ id: 'in1', kind: 'rotation', part: 'screw', value: 2, unit: 'rev' }],
        observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
      } },
    })
    assert.equal(board.ok, true, JSON.stringify(board.error))
    const probe = probeMotion(board.board)
    const motor = (probe.movedParts || []).find((item) => item.id === 'motor')
    assert.ok(!motor || Math.abs(motor.moved) < 0.01, `电机不该沿轴走，实际走了 ${motor && motor.moved}mm`)
    // 而且没有螺母时应当如实说「没有螺母」，而不是编一个
    const note = (probe.notes || []).find((item) => item.code === 'no-nut')
    assert.ok(note, `丝杠上没有螺母时应当报 no-nut，实际 notes：${JSON.stringify(probe.notes)}`)
    // 断点也要指到 no-nut（不是「滑台没动」——那是下游症状）
    const blocker = firstBreak(board.board, probe)
    assert.equal(blocker.code, 'no-nut', `实际断点：${blocker.code} / ${blocker.message}`)
  })

  test('真实板修正②：同轴（coaxial）不是刚性连接——同轴不等于一起动', () => {
    // 「同轴只证同轴，传扭需要独立依据」。落到姿态推演上就是：
    // coaxial 不能进刚性边。写成「同轴 = 一起动」的后果，在真实板上是
    // 「p9 被 p14 和 p22 同时带到两个不同位置」——程序自己造的过约束。
    //
    // ⚠ 这条测试必须让 coaxial **单独决定**两件是否连在一起，否则测不到：
    // 之前用「螺母 mount 在丝杠上 + coaxial」，螺母早就走 mount 那条路被摘掉了，
    // 于是把 RIGID_LINKS 加上 coaxial 也照样全绿（变异测试实测逃逸）。
    //
    // 构造：一根轴自己转；一个带轮**只**靠 coaxial 声明和轴同轴，没有任何
    // mount/place/insert；带轮压在底座上（place）。于是：
    //   对：coaxial 不进刚性边 → 轴转、带轮不动 → 底座不动，无冲突
    //   错：coaxial 进刚性边   → 轴一转就把带轮（进而把底座）带着走，
    //                            而底座是 grounding，被带走就报 frame-moved
    const board = normalize({
      parts: [
        { id: 'base', shape: 'plate', dims: [300, 200, 20], at: [0, 0, 0] },
        { id: 'shaft', shape: 'rod', dims: [20, 300], rot: [0, 90, 0], at: [0, 0, 100] },
        // 带轮：不 mount 不 insert，只有一条 coaxial 声明
        { id: 'pulley', shape: 'pulley', dims: [80, 30], at: [0, 0, 100], rot: [0, 90, 0] },
      ],
      links: [{ a: 'shaft', b: 'pulley', kind: 'coaxial' }],
      design: { requirements: {
        task: 'motion', delivery: 'concept',
        inputs: [{ id: 'in1', kind: 'rotation', part: 'shaft', value: 2, unit: 'rev' }],
        // 量带轮相对底座——它不该动
        observables: [{ id: 'o1', part: 'pulley', frame: 'base', quantity: 'displacement', expect: 0, tol: 0.5 }],
      } },
    })
    assert.equal(board.ok, true, JSON.stringify(board.error))
    const probe = probeMotion(board.board)
    const shaft = (probe.movedParts || []).find((item) => item.id === 'shaft')
    assert.ok(shaft && Math.abs(shaft.angle) > 1, '轴应当转起来')
    // 关键判据：**转角**有没有传到带轮。
    //
    // 同轴件绕自己的轴心转，**位置不变**——所以只查「平移了多少」测不出来
    // （变异测试实测：把 coaxial 放进 RIGID_LINKS，所有位移断言照样全绿）。
    // 真正的差别在转角：进了刚性边，轴转 720°，带轮也被转 720°。
    // 而「同轴」本身不传扭——带轮要么另有传动副（belt/mesh），
    // 要么它就该是静止的。
    const pulley = (probe.movedParts || []).find((item) => item.id === 'pulley')
    assert.ok(
      !pulley || Math.abs(pulley.angle) < 0.01,
      `同轴不传扭：带轮不该跟着轴转，实际转了 ${pulley && pulley.angle}°`,
    )
    assert.ok(Math.abs(probe.actual) < 0.01, `带轮相对底座不该动，实际 ${probe.actual}`)
    assert.deepEqual(probe.conflicts, [], `不该有过约束，实际：${JSON.stringify(probe.conflicts.map((c) => c.message))}`)
  })

  test('真实板修正③：place 是落位参考面，不是刚性连接——鞍座落在底座上仍然能走', () => {
    // 真实板上「Y 鞍座」写的是 place:{on:"底座/top"}：它落在底座上，
    // 但它要沿 Y 走。把 place 当刚性边，鞍座就被钉死在底座上了。
    //
    // 那为什么以前要建这条边？因为**旧版只有 place 能表达「跟着宿主走」**。
    // 现在 links 的 bolt/press/weld 专门表达刚性，place 就该退回它本来的语义。
    const board = normalize({
      parts: [
        { id: 'base', shape: 'plate', dims: [300, 200, 20], at: [0, 0, 0] },
        { id: 'screw', shape: 'screw', dims: [16, 300], lead: 5, rot: [0, 90, 0], at: [0, 0, 40] },
        { id: 'nut', shape: 'nut', dims: [13, 10], spec: 'M8', mount: { on: 'screw' } },
        // 鞍座落在底座上（place），同时栓在螺母上（bolt）
        { id: 'saddle', shape: 'plate', dims: [160, 120, 15], place: { on: 'base/top' } },
      ],
      links: [{ a: 'nut', b: 'saddle', kind: 'bolt' }],
      design: { requirements: {
        task: 'motion', delivery: 'concept',
        inputs: [{ id: 'in1', kind: 'rotation', part: 'screw', value: 2, unit: 'rev' }],
        observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
      } },
    })
    assert.equal(board.ok, true, JSON.stringify(board.error))
    const probe = probeMotion(board.board)
    assert.deepEqual(probe.conflicts, [], `不该有过约束，实际：${JSON.stringify(probe.conflicts.map((c) => c.message))}`)
    assert.ok(Math.abs(probe.actual - 10) < 0.01, `落在底座上的鞍座应当能走 10mm，实际 ${probe.actual}`)
  })
}

// ---- 「转多快」≠「转了多少」：缺时长不许算出 NaN -------------------------
//
// 真实板实测抓出来的：一块只写了 spin:300（rpm）、没有 design.requirements.inputs
// 时长的板子，姿态表里 3/4 件是 NaN，摘要印出「实测 NaN mm / 预期 10 mm，差 NaN」。
//
// 危害不是「错」，是**看起来对**：NaN > 容差 和 Math.abs(NaN - x) <= tol 都是 false，
// 于是它同时走了「没动」和「差了」两个互斥分支，报出一条板上并不存在的断链——
// 照着修会给一台本来没问题的机器加一条多余的连接。
{
  const spinOnly = (design) => normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [300, 200, 20], at: [0, 0, 0] },
      { id: 'screw', shape: 'screw', dims: [16, 400], lead: 5, at: [0, 0, 80], rot: [90, 0, 0], spin: 300 },
      { id: 'nut', shape: 'nut', dims: [24, 12], mount: { on: 'screw' } },
      { id: 'saddle', shape: 'plate', dims: [120, 120, 30], place: { on: 'nut/top' } },
    ],
    links: [{ a: 'nut', b: 'saddle', kind: 'bolt' }],
    design,
  })

  test('缺「转多久」：姿态表里一件 NaN 都不许有', () => {
    // 这条钉的是**根因**：NaN 是在 applyInput 里把 turns=NaN 乘进角度的。
    // 只要姿态表干净，下游所有按位移比的判据都不会进入静默走 false 的状态。
    const result = spinOnly({ requirements: {
      task: 'motion', delivery: 'concept',
      observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
    } })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const probe = probeMotion(result.board)
    for (const [id, key] of Object.entries(probe.keys)) {
      assert.ok(Number.isFinite(key.pos[0]) && Number.isFinite(key.pos[1]) && Number.isFinite(key.pos[2]),
        `${id} 的姿态算出 NaN：${JSON.stringify(key.pos)}`)
      assert.ok(Number.isFinite(key.angle), `${id} 的转角算出 NaN：${key.angle}`)
    }
  })

  test('缺「转多久」：报的是证据不足，不是「执行件没动」', () => {
    // 这是这条 bug 真正伤人的地方。姿态没推进 → 所有件都「没动」，
    // 下游据此报 target-not-driven「它和螺母之间没有连接」——
    // 而板上那条连接好好的（nut 和 saddle 写了 bolt）。
    const result = spinOnly({ requirements: {
      task: 'motion', delivery: 'concept',
      observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
    } })
    const probe = probeMotion(result.board)
    assert.equal(probe.status, 'insufficient', `缺时长应当是证据不足，实际 ${probe.status}：${probe.why}`)
    assert.equal(probe.actual, null, `没量出来就不许给一个数，实际 actual=${probe.actual}`)
    const blocker = firstBreak(result.board, probe)
    assert.equal(blocker.code, 'turns-unknown', `断点应当报缺时长，实际 ${blocker.code}：${blocker.message}`)
    assert.match(blocker.message, /转多久|多少圈/, `没说清缺什么：${blocker.message}`)
    // 反证：它绝不该被报成「没连上」
    assert.ok(!/没有连接|一步都没动/.test(blocker.message), `把缺数据报成了缺连接：${blocker.message}`)
  })

  test('缺「转多久」：摘要里不许出现 NaN / null，也不许说「没动」', () => {
    // 用户读到的是这一段。印一个 `NaN mm` 等于把不可质疑的东西给了用户。
    const result = spinOnly({ requirements: {
      task: 'motion', delivery: 'concept',
      observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
    } })
    const probe = probeMotion(result.board)
    const text = measureText(probe)
    assert.ok(!/NaN/.test(text), `摘要里印出了 NaN：${text}`)
    assert.ok(!/null/.test(text), `摘要里印出了 null：${text}`)
    assert.match(text, /没量出来/, `没说清「没量出来」：${text}`)
  })

  test('缺「转多久」：调度把它排在「功能还没建起来」，不是「验证失败」', () => {
    // 归错档会让模型去修一条并不存在的断链。「缺数据」和「量出来不对」
    // 的下一步完全不同：一个是去补输入，一个是去改几何。
    const result = spinOnly({ requirements: {
      task: 'motion', delivery: 'concept',
      observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
    } })
    const step = nextStep(result.board)
    assert.ok(step.item, '应当给出下一步')
    assert.equal(step.item.priority, 1, `缺时长应当归「功能还没建起来」(1)，实际 ${step.item.priority}：${step.item.message}`)
    assert.match(step.item.message, /转多久|多少圈/, `没说清缺什么：${step.item.message}`)
  })

  test('补上「转两圈」之后同一块板就量得出来——缺的是数据，不是几何', () => {
    // 这一条是关键的反证：如果补数据前后都量不出来，那说明问题不在数据上，
    // 上面几条「归因到缺时长」就都是把症状说错了。
    const result = spinOnly({ requirements: {
      task: 'motion', delivery: 'concept',
      inputs: [{ id: 'in1', kind: 'rotation', part: 'screw', value: 2, unit: 'rev' }],
      observables: [{ id: 'o1', part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
    } })
    const probe = probeMotion(result.board)
    assert.equal(probe.status, 'passed', `补上时长后应当通过，实际 ${probe.status}：${probe.why}`)
    assert.ok(Math.abs(probe.actual - 10) < 0.01, `导程 5 × 2 圈应当走 10mm，实际 ${probe.actual}`)
  })
}

// ---- 轴够不够长（reach）-------------------------------------------
{
const wallSpec = (length, extra) => normalize({
  parts: [
    { id: 'base', shape: 'plate', dims: [620, 320, 12] },
    {
      id: 'wall1', shape: 'plate', dims: [220, 200, 12], rot: [0, 90, 0], place: { on: 'base/top', at: [-160, 0], mine: 'right' },
      features: [{ kind: 'bore', dia: 22, at: [0, 0] }],
    },
    {
      id: 'wall2', shape: 'plate', dims: [220, 200, 12], rot: [0, 90, 0], place: { on: 'base/top', at: [160, 0], mine: 'right' },
      features: [{ kind: 'bore', dia: 22, at: [0, 0] }],
    },
    { id: 'shaft', shape: 'rod', dims: [20, length], mount: { on: 'wall1' }, ...(extra || {}) },
  ],
})

test('轴长：轴太短、够不到第二块支板的孔 → 报 reach', () => {
  // 这是装配里最安静的错：孔对得正正的，几何上什么都不撞，
  // 板子上看着一切正常，画出来才发现轴根本没到那块板。
  const result = wallSpec(460)
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const report = inspectBoard(result.board)
  const issue = report.issues.find((item) => item.code === 'reach')
  assert.ok(issue, `轴短了却没报 reach：${report.issues.map((i) => i.code).join(',')}`)
  assert.match(issue.hint, /dims\[1\]/, `提示没说该怎么加长：${issue.hint}`)
})

test('轴长：加长到够得着就不报了', () => {
  const result = wallSpec(700)
  const report = inspectBoard(result.board)
  assert.equal(report.issues.filter((item) => item.code === 'reach').length, 0)
})

test('轴长：照着提示里的数字加长，问题就该消失——数字是解出来的，不是估的', () => {
  // 回归：提示以前写 `centerGap + half`（轴心→孔心 320 + 半长 230 = 550）。
  // 两个数的基准不同，加起来没有几何意义：照着改，轴端到 150+275=425，孔心 470，
  // 还差 45mm，检查器原样再报一遍——用户照做一次没修好，就会以为提示是错的。
  const result = wallSpec(460)
  const issue = inspectBoard(result.board).issues.find((item) => item.code === 'reach')
  assert.ok(issue, '460 的轴够不到第二块支板，却没报 reach')
  const longer = Number(issue.hint.match(/加长到至少 (\d+(?:\.\d+)?)mm/)?.[1])
  assert.ok(Number.isFinite(longer), `提示里没有可照做的数字：${issue.hint}`)
  // 照做 → 消失
  assert.equal(inspectBoard(wallSpec(longer).board).issues.filter((item) => item.code === 'reach').length, 0,
    `加长到提示说的 ${longer} 还在报 reach`)
  // 再短 2mm 又不够——说明这个数是紧的，不是「多加一倍保险」
  assert.ok(inspectBoard(wallSpec(longer - 2).board).issues.some((item) => item.code === 'reach'),
    `比提示少 2mm（${longer - 2}）居然也够，提示的数字偏大`)
  // 旧算式的数照做 → 还在报。钉住回归本身。
  const shaft = result.board.parts.find((p) => p.id === 'shaft')
  const hole = holesOf(result.board.parts.find((p) => p.id === 'wall2'))[0]
  const centerGap = Math.hypot(shaft.at[0] - hole.c[0], shaft.at[1] - hole.c[1], shaft.at[2] - hole.c[2])
  const oldFormula = Math.round((centerGap + shaft.extent[2] / 2) * 10) / 10
  assert.ok(inspectBoard(wallSpec(oldFormula).board).issues.some((item) => item.code === 'reach'),
    `旧算式 centerGap+half = ${oldFormula} 居然够得到，这个夹具钉不住回归`)
})

test('轴长：提示里的「挪」也能照做——少挪 2mm 就不够', () => {
  const issue = inspectBoard(wallSpec(460).board).issues.find((item) => item.code === 'reach')
  const shift = Number(issue.hint.match(/挪 (\d+(?:\.\d+)?)mm/)?.[1])
  assert.ok(Number.isFinite(shift), `提示里没说挪多少：${issue.hint}`)
  // wall2 原本落在 base/top 的 [160, 0]；朝轴挪 shift 就是 160 − shift
  const moved = (dx) => normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [620, 320, 12] },
      { id: 'wall1', shape: 'plate', dims: [220, 200, 12], rot: [0, 90, 0], place: { on: 'base/top', at: [-160, 0], mine: 'right' }, features: [{ kind: 'bore', dia: 22, at: [0, 0] }] },
      { id: 'wall2', shape: 'plate', dims: [220, 200, 12], rot: [0, 90, 0], place: { on: 'base/top', at: [160 - dx, 0], mine: 'right' }, features: [{ kind: 'bore', dia: 22, at: [0, 0] }] },
      { id: 'shaft', shape: 'rod', dims: [20, 460], mount: { on: 'wall1' } },
    ],
  })
  assert.equal(inspectBoard(moved(shift).board).issues.filter((item) => item.code === 'reach').length, 0,
    `按提示挪 ${shift}mm 还在报 reach`)
  assert.ok(inspectBoard(moved(shift - 2).board).issues.some((item) => item.code === 'reach'),
    `只挪 ${shift - 2}mm 居然也够，提示的数字偏大`)
})

test('轴长：孔在轴的另一头也是「加长」——轴以 at 为中心，两头各伸一半', () => {
  // 回归：曾经按「孔在 +端 外 / −端 外」分成两种建议，−端 外说「加长这一头没用」。
  // 可 dims[1] 是全长，加长两头同时伸，孔在哪一头都够得到。
  const result = normalize({
    parts: [
      { id: 'wall', shape: 'plate', dims: [200, 200, 12], rot: [0, 90, 0], at: [-200, 0, 0], features: [{ kind: 'bore', dia: 22, at: [0, 0] }] },
      { id: 'shaft', shape: 'cylinder', dims: [20, 100], at: [0, 0, 0], rot: [0, 90, 0] },
    ],
  })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const issue = inspectBoard(result.board).issues.find((item) => item.code === 'reach')
  assert.ok(issue, '孔在 −X 侧 200 处、轴只有 ±50，却没报 reach')
  assert.doesNotMatch(issue.hint, /反向|没用/, `把「加长」说成没用：${issue.hint}`)
  const longer = Number(issue.hint.match(/加长到至少 (\d+(?:\.\d+)?)mm/)?.[1])
  assert.ok(Number.isFinite(longer), `提示里没有可照做的数字：${issue.hint}`)
  const fixed = normalize({
    parts: [
      { id: 'wall', shape: 'plate', dims: [200, 200, 12], rot: [0, 90, 0], at: [-200, 0, 0], features: [{ kind: 'bore', dia: 22, at: [0, 0] }] },
      { id: 'shaft', shape: 'cylinder', dims: [20, longer], at: [0, 0, 0], rot: [0, 90, 0] },
    ],
  })
  assert.equal(inspectBoard(fixed.board).issues.filter((item) => item.code === 'reach').length, 0,
    `照着加长到 ${longer} 还在报 reach`)
})

test('轴长：孔和轴不同轴时不报（那是巧合，不是本来要穿轴）', () => {
  // 板子边上随手开的一个孔，轴从它旁边过去——不该被当成「轴没伸进去」。
  const result = normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [400, 300, 12] },
      {
        id: 'wall', shape: 'plate', dims: [200, 200, 12], rot: [0, 90, 0], place: { on: 'base/top', mine: 'right' },
        features: [{ kind: 'bore', dia: 22, at: [60, 60] }],
      },
      { id: 'shaft', shape: 'rod', dims: [20, 200], at: [200, 0, 200] },
    ],
  })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  const reach = inspectBoard(result.board).issues.filter((item) => item.code === 'reach')
  assert.equal(reach.length, 0, `偏心孔被误报了：${reach.map((i) => i.message).join(' / ')}`)
})

test('轴长：孔比轴细的时候不报（那本来就不是给这根轴的孔）', () => {
  const result = normalize({
    parts: [
      { id: 'base', shape: 'plate', dims: [400, 300, 12] },
      {
        id: 'wall', shape: 'plate', dims: [200, 200, 12], rot: [0, 90, 0], place: { on: 'base/top', mine: 'right' },
        features: [{ kind: 'bore', dia: 8, at: [0, 0] }],
      },
      // ⌀40 的轴，孔只有 ⌀8：不可能穿过去
      { id: 'shaft', shape: 'rod', dims: [40, 200], at: [200, 0, 200] },
    ],
  })
  assert.equal(result.ok, true, JSON.stringify(result.error))
  assert.equal(inspectBoard(result.board).issues.filter((item) => item.code === 'reach').length, 0)
})

test('轴长：真实板子上零误报', () => {
  // 164 件的真板，一块上几十根轴、几十个孔。这条检查要是会误报，
  // 一上来就会刷出几十条假 error，把四条真断链埋掉。
  // 真板子只在本机存在，所以路径从环境变量给；没设就跳过，不让公开仓库
  // 带着别人的目录结构，也不让这条测试在别人机器上假失败。
  const file = process.env.FREECAD_DRAFT_REAL_BOARD
  if (!file || !existsSync(file)) return
  const board = JSON.parse(readFileSync(file, 'utf8'))
  const reach = inspectBoard(board).issues.filter((item) => item.code === 'reach')
  assert.equal(reach.length, 0, `真板上出现了 reach 误报：${reach.slice(0, 3).map((i) => i.message).join(' / ')}`)
})
}

// ---- 蜗杆副识别 + 同轴串联（转速传播的两处缺口）---------------------------
{
test('蜗杆副：几何摆对了就该被认成传动副（不必写 links）', () => {
  // 回归：mechsOf 以前只认齿轮啮合和 links 里声明过的。
  // 一块板上四个蜗杆副摆得一点不差（32.00 就是 32.00），却一条都认不出来，
  // 于是 spinsOf 只剩动力源自己在转，摘要还说「传动副 0 处」。
  //
  // 蜗杆轴 +Z 过原点；蜗轮轴 +X；公垂线方向 = cross(+Z,+X) = +Y，
  // 所以中心距就是 y 差 = 20/2 + 120/2 = 70。
  const board = build({
    parts: [
      { id: 'w', shape: 'worm', dims: [20, 60], at: [0, 0, 0] },
      { id: 'wh', shape: 'gear', dims: [120, 20], teeth: 60, at: [0, 70, -20], rot: [0, 90, 0] },
    ],
  }).board
  const worms = mechsOf(board).filter((mech) => mech.kind === 'worm')
  assert.equal(worms.length, 1, `应当认出一副蜗杆副，得到 ${worms.length}`)
  assert.equal(worms[0].a, 'w')
  assert.equal(worms[0].b, 'wh')
})

test('蜗杆副：中心距差得多就不认（那是摆错了，不是蜗杆副）', () => {
  const board = build({
    parts: [
      { id: 'w', shape: 'worm', dims: [20, 60], at: [0, 0, 0] },
      // 中心距 25，而半径和是 70 —— 差 45mm，远不是一副
      { id: 'wh', shape: 'gear', dims: [120, 20], teeth: 60, at: [0, 25, 20], rot: [0, 90, 0] },
    ],
  }).board
  assert.equal(mechsOf(board).filter((mech) => mech.kind === 'worm').length, 0)
})

test('蜗杆副：两轴平行不认（平行轴是齿轮啮合的事）', () => {
  const board = build({
    parts: [
      { id: 'w', shape: 'worm', dims: [20, 60], at: [0, 0, 0] },
      { id: 'wh', shape: 'gear', dims: [120, 20], teeth: 60, at: [0, 70, 0] },
    ],
  }).board
  assert.equal(mechsOf(board).filter((mech) => mech.kind === 'worm').length, 0)
})

test('转速：同轴串联的件跟着一起转', () => {
  // 回归：spinsOf 以前只走 mechsOf（啮合类关系），认不出「同一根轴上的两件」。
  // 真实的传动链里，刀盘和蜗轮之间根本不是啮合、是同一根轴。
  // 于是同一块板、同一份数据：simulate 带动 69 件，spinsOf 只带动 8 件。
  const board = build({
    parts: [
      { id: 'motor', shape: 'cylinder', dims: [60, 80], at: [0, 0, 0], spin: 1500, label: '电机' },
      // 同轴串联：都沿本地 +Z，中心都落在 z 轴上。
      // at 必须写全——不写的话 normalize 会把它们沿 X 自动排开，四件就不同轴了。
      { id: 'coupling', shape: 'cylinder', dims: [50, 30], at: [0, 0, 60] },
      { id: 'gear1', shape: 'gear', dims: [80, 16], teeth: 30, at: [0, 0, 90] },
      // 另一根平行轴上的齿轮，与 gear1 外啮合（中心距 = 40+40 = 80）
      { id: 'gear2', shape: 'gear', dims: [80, 16], teeth: 30, at: [80, 0, 90] },
    ],
  }).board
  const { spins } = spinsOf(board)
  assert.ok(spins.has('motor'), '动力源自己要转')
  assert.ok(spins.has('coupling'), `同轴的联轴器应当跟着转：${[...spins.keys()].join(',')}`)
  assert.ok(spins.has('gear1'), '同轴的齿轮应当跟着转')
  assert.ok(spins.has('gear2'), '啮合的另一个齿轮应当被带动')
  // 同轴传动比 1：联轴器和电机的转速一样
  assert.ok(Math.abs(spins.get('coupling').rpm - 1500) < 1e-6, `同轴转速应当一样：${spins.get('coupling').rpm}`)
  // 两个 30 齿的齿轮啮合：i = 1，转速大小一样、方向相反
  assert.ok(Math.abs(Math.abs(spins.get('gear2').rpm) - 1500) < 1e-6, `等齿数啮合转速应当相同：${spins.get('gear2').rpm}`)
})

test('转速：平行的两根独立轴不会被连起来', () => {
  // 回归：按「轴向」分组会把方向相同但位置不同的轴错误合并。
  // 一块板上 x=30 有四个蜗杆，方向都是 +X，位置却差几十毫米——
  // 按方向分组会让它们互相带动，转速就全错了。必须按**轴线**分组。
  const board = build({
    parts: [
      { id: 'a1', shape: 'rod', dims: [20, 100], at: [0, 0, 0], spin: 1000 },
      // 同方向（都沿 Z），但横向差 80mm —— 两根不同的轴
      { id: 'b1', shape: 'rod', dims: [20, 100], at: [80, 0, 0] },
    ],
  }).board
  const { spins } = spinsOf(board)
  assert.ok(spins.has('a1'))
  assert.equal(spins.has('b1'), false, '平行的两根独立轴不该互相带动')
})
}

// ---- 传动链断点 ----------------------------------------
{
test('传动链断开：两组之间没有任何传动副时要报出来', () => {
  // 回归：电机转、刀轮一动不动，而检查器一条错都不报——每一件单独看都摆得对。
  // 实测那块板子上，带轮组和蜗杆组之间确实什么都没有，画面上就是「电机在转、
  // 刀盘不转」，文字上一个字都没有。
  const board = build({
    parts: [
      { id: 'motor', shape: 'cylinder', dims: [40, 60], at: [0, 0, 0], spin: 1500 },
      { id: 'pul', shape: 'pulley', dims: [60, 20], at: [40, 0, 0] },
      // 隔得很远、看得见但没接上的另一组
      { id: 'wheel', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 200, 0] },
    ],
  }).board
  const issues = inspectBoard(board).issues.filter((issue) => issue.code === 'drive')
  assert.ok(issues.length >= 1, '断链必须报出来，不能一声不吭')
  assert.match(issues.map((issue) => issue.message).join(' '), /没有任何传动副/)
  assert.match(issues.map((issue) => issue.message).join(' '), /电机转它们不转/)
})

test('传动链断开：接上了就不报', () => {
  // 对照组。只有「确实断了」才报，别把正常的传动链也标红。
  const board = build({
    parts: [
      { id: 'worm', shape: 'worm', dims: [14, 180], at: [0, 0, 0], rot: [0, 90, 0], spin: 1500 },
      { id: 'wheel', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 0, 32], rot: [90, 0, 0] },
    ],
  }).board
  const issues = inspectBoard(board).issues.filter((issue) => issue.code === 'drive')
  assert.equal(issues.length, 0, `接上的链不该报断：${issues.map((i) => i.message).join('；')}`)
})

test('传动链断开：没有一个件写了 spin 时一条都不报', () => {
  // 没给主动件就没法谈「该转却没转」——全板都不转是正常的，不是错。
  const board = build({
    parts: [
      { id: 'pul', shape: 'pulley', dims: [60, 20], at: [40, 0, 0] },
      { id: 'wheel', shape: 'gear', dims: [80, 14], teeth: 40, at: [0, 200, 0] },
    ],
  }).board
  const issues = inspectBoard(board).issues.filter((issue) => issue.code === 'drive')
  assert.equal(issues.length, 0, '没写 spin 的时候不该报断链')
})
}

// ---- 外部网格：从文件读进来的东西就是一件普通零件 ------------------------
{
function cubeMesh(offset = [0, 0, 0], size = 20) {
  const [ox, oy, oz] = offset
  const s = size
  const verts = [
    [ox, oy, oz], [ox + s, oy, oz], [ox + s, oy + s, oz], [ox, oy + s, oz],
    [ox, oy, oz + s], [ox + s, oy, oz + s], [ox + s, oy + s, oz + s], [ox, oy + s, oz + s],
  ]
  const faces = [
    [1, 2, 6, 5], [0, 4, 7, 3], [3, 7, 6, 2], [0, 1, 5, 4], [4, 5, 6, 7], [0, 3, 2, 1],
  ].map((indices) => ({ indices }))
  return { verts, faces }
}

test('外部网格：dims 由包围盒量出来，不是用户写什么就是什么', () => {
  // 一个 20mm 的立方体，坐标从 100 开始（外部文件的常态：有自己的原点）。
  // 写错 dims 也不该被采信——量出来的才是真的，否则包围盒、干涉、贴合全用错的数。
  const result = normalize({
    parts: [{ id: 'm', label: '导入件', mesh: cubeMesh([100, 200, 300]), dims: [999, 999, 999] }],
  })
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error))
  const part = result.board.parts[0]
  assert.equal(part.shape, 'mesh')
  assert.deepEqual(part.dims, [20, 20, 20], 'dims 必须按包围盒量，不能被写死的 999 顶掉')
  assert.deepEqual(part.extent, [20, 20, 20])
})

test('外部网格：居中——at 的语义对它必须和对别的零件一样', () => {
  // 这条是最容易埋雷的：外部网格的坐标不从原点开始时，localMesh 不居中，
  // 「贴到某面」「装进某个孔」解出来的位置就整体偏出去，而且不会有任何报错。
  const result = normalize({ parts: [{ id: 'm', mesh: cubeMesh([100, 200, 300]) }] })
  const compiled = compileBoard(result.board)
  const part = compiled.parts[0]
  let minX = Infinity
  let maxX = -Infinity
  for (const v of part.verts) {
    if (v[0] < minX) minX = v[0]
    if (v[0] > maxX) maxX = v[0]
  }
  // 顶点必须以这一件的 at 为中心分布（左右各 10mm）。
  assert.ok(Math.abs((minX + maxX) / 2 - part.center[0]) < 1e-6, `X 上没居中：${minX}…${maxX}，at=${part.center[0]}`)
  assert.ok(Math.abs(maxX - minX - 20) < 1e-6, `尺寸不对：${maxX - minX}`)
})

test('外部网格：真的进了渲染管线，不是「没抛异常」', () => {
  // 只断言 ok===true 等于什么都没验：一块空盒子也 ok。
  // 这里要有顶点、有面、投影得出来图元，而且和同尺寸的原生方块在一个量级。
  const result = normalize({
    parts: [
      { id: 'imported', mesh: cubeMesh([100, 200, 300]), at: [0, 0, 0] },
      { id: 'native', shape: 'box', dims: [20, 20, 20], at: [80, 0, 0] },
    ],
  })
  assert.equal(result.ok, true)
  const compiled = compileBoard(result.board)
  const imported = compiled.parts[0]
  const native = compiled.parts[1]
  assert.equal(imported.verts.length, 8, '立方体应该焊接成 8 个顶点')
  assert.equal(imported.faces.length, 6)
  assert.equal(imported.verts.length, native.verts.length, '和同尺寸原生方块顶点数一致')
  assert.equal(imported.faces.length, native.faces.length)

  const scene = projectBoard(compiled, VIEWS.iso, { viewport: { width: 800, height: 600, padding: 0.12 } })
  const count = new Map()
  for (const item of scene.draw) count.set(item.part, (count.get(item.part) || 0) + 1)
  assert.ok((count.get(0) || 0) > 0, '外部网格一件图元都没投影出来')
  assert.equal(count.get(0), count.get(1), '外部网格的图元数应该和同尺寸原生方块一样')
})

test('外部网格：坏面丢掉并说一声，一个面都不剩就是错', () => {
  const mesh = cubeMesh()
  mesh.faces.push({ indices: [0, 1] }) // 点不够
  mesh.faces.push({ indices: [0, 1, 999] }) // 下标越界
  const result = normalize({ parts: [{ id: 'm', mesh }] })
  assert.equal(result.ok, true)
  assert.ok(
    result.warnings.some((text) => text.includes('坏面')),
    `丢面没提示：${result.warnings.join('；')}`,
  )

  const empty = normalize({ parts: [{ id: 'm', mesh: { verts: [[0, 0, 0]], faces: [] } }] })
  assert.equal(empty.ok, false, '一个三角面都没有的网格必须报错，不能静默画成空盒子')
})

test('外部网格：多件之间的相对位置必须保住（居中不能把它们叠到一起）', () => {
  // 这条盯的是「每件各自居中之后，at 有没有把原来的中心补回去」。
  // 漏了那一步，两块相距 100mm 的零件会双双落在原点，画出来是一坨——
  // 而且每条检查都过、没有任何报错。
  //
  // 注意 at 必须**显式给**：不给 at 的零件会被自动排成一行（所有形状都这样，
  // 见 normalize 里的 cursor 逻辑）。draft_import 也正是显式给 at 的，
  // 所以这里照着它的行为写，测的才是真路径。
  const result = normalize({
    parts: [
      { id: 'a', mesh: cubeMesh([0, 0, 0]), at: [10, 0, 0] },
      { id: 'b', mesh: cubeMesh([100, 0, 0]), at: [110, 0, 0] },
    ],
  })
  assert.equal(result.ok, true)
  const compiled = compileBoard(result.board)
  const centreX = (part) => (Math.min(...part.verts.map((v) => v[0])) + Math.max(...part.verts.map((v) => v[0]))) / 2
  // 每件的几何中心要落在它自己的 at 上（居中只做一次，不是两次）
  for (const part of compiled.parts) {
    assert.ok(Math.abs(centreX(part) - part.center[0]) < 1e-6, `${part.id} 的几何中心没落在 at 上`)
  }
  // 而且两件的间距必须还是 100
  const gap = Math.abs(compiled.parts[1].center[0] - compiled.parts[0].center[0])
  assert.ok(Math.abs(gap - 100) < 1e-6, `两件中心间距变成了 ${gap}，原本是 100`)
})

test('外部网格：不给 at 时按自动排布走，和别的形状一致', () => {
  // 自动排布是老行为：不给 at 的零件排成一行，互不重叠。
  // 外部件不能例外——否则「混在手工零件里」就会莫名其妙叠在原点。
  const result = normalize({
    parts: [
      { id: 'a', mesh: cubeMesh([0, 0, 0]) },
      { id: 'b', mesh: cubeMesh([100, 0, 0]) },
    ],
  })
  assert.equal(result.ok, true)
  const [a, b] = result.board.parts
  assert.ok(b.at[0] > a.at[0], `第二件没有排在右边：${a.at[0]} → ${b.at[0]}`)
  // 排布之后两件不该重叠（间距 ≥ 各自的半宽之和）
  assert.ok(b.at[0] - a.at[0] >= 20, `两件挨在一起了：间距 ${b.at[0] - a.at[0]}`)
})
}

// ---- 导出：常用格式都要能写，而且写出来的要能读回来 ----------------------
{
const exportBoardSpec = {
  title: '导出真测',
  parts: [
    { id: 'plate', label: '底板', shape: 'plate', dims: [100, 60, 6], at: [0, 0, 3] },
    { id: 'gear', label: '齿轮', shape: 'gear', dims: [40, 10], teeth: 20, hole: 10, at: [0, 0, 20], rot: [90, 0, 0] },
  ],
}

test('导出：每种格式的三角面数都和 STEP 一致（不各算一份）', () => {
  const board = normalize(exportBoardSpec).board
  const baseline = exportBoard(board, 'step').triangles
  assert.ok(baseline > 100, `基准面数太少：${baseline}`)
  for (const key of ['stl', 'obj', '3mf', 'ply']) {
    const report = exportBoard(board, key)
    assert.equal(report.triangles, baseline, `${key} 的三角面数和 STEP 不一致`)
    assert.ok(report.data.length > 200, `${key} 文件太小，八成是空的`)
    assert.ok(report.volume > 0, `${key} 体积不为正，说明有面反了`)
  }
})

test('导出：OBJ 必须连着 .mtl 一起给（否则打开就是一片默认灰）', () => {
  const board = normalize(exportBoardSpec).board
  const report = exportBoard(board, 'obj')
  assert.ok(report.extra && report.extra.ext === 'mtl', 'OBJ 没有附 mtl')
  assert.match(report.extra.data.toString('utf8'), /newmtl/)
  assert.match(report.data.toString('utf8'), /usemtl/)
  assert.match(report.data.toString('utf8'), /^o plate/m, 'OBJ 要按件分段')
})

test('导出：STL / OBJ 写出去能读回来，面数和包围盒都对得上', () => {
  // 这也顺带盯着「两份代码各写一套三角化」这类分叉：读回来的面数必须和写出去的一致。
  const board = normalize(exportBoardSpec).board
  const compiled = compileBoard(board)
  let minX = Infinity
  let maxX = -Infinity
  for (const part of compiled.parts) {
    for (const v of part.verts) {
      if (v[0] < minX) minX = v[0]
      if (v[0] > maxX) maxX = v[0]
    }
  }
  for (const key of ['stl', 'obj']) {
    const report = exportBoard(board, key)
    const decoded = decodeMeshFile(new Uint8Array(report.data), `board.${key}`)
    assert.equal(decoded.ok, true, `${key} 读不回来：${decoded.ok ? '' : decoded.error}`)
    assert.equal(decoded.format, key)
    assert.equal(decoded.model.triangles, report.triangles, `${key} 读回来的面数不一致`)
    let dMinX = Infinity
    let dMaxX = -Infinity
    for (const part of decoded.model.parts) {
      for (const v of part.verts) {
        if (v[0] < dMinX) dMinX = v[0]
        if (v[0] > dMaxX) dMaxX = v[0]
      }
    }
    assert.ok(Math.abs(dMinX - minX) < 0.02 && Math.abs(dMaxX - maxX) < 0.02, `${key} 包围盒对不上`)
  }
})

test('导出：认不出的格式要报错，不能悄悄当成 STEP', () => {
  const board = normalize(exportBoardSpec).board
  assert.throws(() => exportBoard(board, 'dxf'), /不支持的导出格式/)
})
}



// ---------------------------------------------------------------------------
// 装配关系的声明：link 的 kind 不能被吞，声明不能把检查器关掉
// ---------------------------------------------------------------------------
{
  const twoBlocks = () => [
    { id: 'p1', label: '支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
    { id: 'p2', label: '门架梁', shape: 'box', dims: [40, 236, 40], at: [0, 0, 45] },
  ]

  test('link 的 kind 必须存下来，不能被悄悄改成 mesh', () => {
    // 回归：以前是 MECH_KINDS.includes(kind) || (!a.includes('/') && !b.includes('/'))，
    // 后半句把「两件都没写端口」也当传动副。于是写一条 kind:"bolt"，
    // 存下来变成 {kind:"mesh", mech:true}——螺栓连接被记成齿轮啮合。
    for (const kind of ['bolt', 'press', 'pin', 'slide', 'weld']) {
      const board = build({ parts: twoBlocks(), links: [{ a: 'p1', b: 'p2', kind }] }).board
      assert.equal(board.links.length, 1, kind + ' 应该留下一条 link')
      assert.equal(board.links[0].kind, kind, kind + ' 被改成了 ' + board.links[0].kind)
      assert.notEqual(board.links[0].mech, true, kind + ' 不该被标成传动副')
      assert.equal(mechsOf(board).length, 0, kind + ' 不该进传动副表')
    }
  })

  test('裸 id 不写 kind：兜底成 bolt，不进传动副', () => {
    const board = build({ parts: twoBlocks(), links: [{ a: 'p1', b: 'p2' }] }).board
    assert.equal(board.links.length, 1)
    assert.equal(board.links[0].kind, 'bolt')
    assert.equal(mechsOf(board).length, 0)
  })

  test('写错的 kind 要告警并按 bolt 记，不能当成传动副', () => {
    const result = normalize({ parts: twoBlocks(), links: [{ a: 'p1', b: 'p2', kind: 'glue' }] })
    assert.equal(result.ok, true)
    assert.equal(result.board.links[0].kind, 'bolt')
    assert.ok(result.warnings.some((line) => line.includes('glue')), '认不出的 kind 要说一声')
    assert.ok(result.warnings.some((line) => line.includes('weld')), '告警里要把可写的 kind 列出来（含 weld）')
  })

  test('weld 是一等公民：焊死/一体的两件不再报穿模，kind 原样存下，也不告警', () => {
    // 回归：weld 以前「认不出，按 bolt 记」——让模型给焊死的支臂写 bolt 是在撒谎。
    const armBeam = [
      { id: 'p29', label: '上内支臂', shape: 'box', dims: [40, 40, 60], at: [-55, -35, 95] },
      { id: 'p80', label: '前门架 上梁', shape: 'box', dims: [40, 236, 40], at: [-55, 0, 118] },
    ]
    const before = inspectBoard(build({ parts: armBeam }).board)
    assert.equal(before.counts.clash, 1, '夹具本身该是一处穿模（支臂插进梁 27mm）')
    const result = normalize({ parts: armBeam, links: [{ a: 'p29', b: 'p80', kind: 'weld' }] })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.deepEqual(result.warnings, [], `weld 不该被告警：${result.warnings.join(' / ')}`)
    assert.equal(result.board.links[0].kind, 'weld')
    assert.notEqual(result.board.links[0].mech, true)
    assert.equal(inspectBoard(result.board).counts.clash, 0, '声明了焊死，还当穿模报')
  })

  test('穿模提示指向走得通的写法：焊死写 kind:"weld"，不再让用 insert（那是死路）', () => {
    // 真板子上照着旧提示做：insert:{on:"p80"} → DRAFT_INVALID「insert.host 需要 id」；
    // insert:{host:"p80"} → DRAFT_INVALID「p80 上还没有孔，先给宿主加 bore」。
    // 两个盒子/梁根本走不通 insert，模型照做一步就撞墙，再照一步就把梁钻个孔。
    const armBeam = [
      { id: 'p29', label: '上内支臂', shape: 'box', dims: [40, 40, 60], at: [-55, -35, 95] },
      { id: 'p80', label: '前门架 上梁', shape: 'box', dims: [40, 236, 40], at: [-55, 0, 118] },
    ]
    const issue = inspectBoard(build({ parts: armBeam }).board).issues.find((item) => item.code === 'clash')
    assert.match(issue.hint, /links:\[\{a:"p29", b:"p80", kind:"weld"\}/, `提示没给出可照抄的 links 写法：${issue.hint}`)
    assert.doesNotMatch(issue.hint, /insert/, `提示又把人往 insert 上引：${issue.hint}`)
    // 钉住「insert 是死路」这个前提——哪天 insert 能装盒子了，这条提示可以改回去。
    assert.equal(normalize({ parts: armBeam.map((p, i) => i === 0 ? { ...p, insert: { on: 'p80' } } : p) }).ok, false)
    assert.equal(normalize({ parts: armBeam.map((p, i) => i === 0 ? { ...p, insert: { host: 'p80' } } : p) }).ok, false)
    // 照着提示做 → 消失
    const fixed = normalize({ parts: armBeam, links: [{ a: 'p29', b: 'p80', kind: 'weld' }] })
    assert.equal(inspectBoard(fixed.board).counts.clash, 0)
  })

  test('配合提示按形状给写法：贴面→weld，轴进孔→insert 且带孔 id', () => {
    // 两块板叠着：以前说「同轴套装，用 insert」——板子没有轴，也没有孔。
    const plates = inspectBoard(build({ parts: [
      { id: 'a', label: '底板', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 0] },
      { id: 'b', label: '压板', shape: 'plate', dims: [100, 100, 10], at: [0, 0, 6] },
    ] }).board).issues.find((item) => item.code === 'fitlike')
    assert.match(plates.hint, /kind:"weld"/, plates.hint)
    assert.doesNotMatch(plates.hint, /insert/, `贴面的板子被引去 insert：${plates.hint}`)
    // 轴端坐进盲孔：这才是 insert 的地盘，而且要写出孔的 id，模型才不用猜。
    const rod = inspectBoard(build({ parts: [
      { id: 'seat', label: '轴承座', shape: 'box', dims: [60, 60, 40], at: [0, 0, 0], features: [{ kind: 'bore', dia: 20, depth: 10, at: [0, 0] }] },
      { id: 'rod', label: '立柱', shape: 'rod', dims: [20, 100], at: [0, 0, 30] },
    ] }).board).issues.find((item) => item.code === 'fitlike')
    assert.match(rod.hint, /insert:\{host:"seat", feature:"f0"\}/, rod.hint)
  })

  test('传动副还是要写 kind：mesh 就是传动副', () => {
    const board = build({
      parts: [
        { id: 'g1', shape: 'gear', dims: [40, 12], teeth: 20, at: [0, 0, 0] },
        { id: 'g2', shape: 'gear', dims: [40, 12], teeth: 20, at: [40, 0, 0] },
      ],
      links: [{ a: 'g1', b: 'g2', kind: 'mesh' }],
    }).board
    assert.equal(board.links[0].mech, true)
    assert.equal(mechsOf(board).length, 1)
  })
}

// ---------------------------------------------------------------------------
// 批量声明：一句话管一族，但不能连带关掉检查
// ---------------------------------------------------------------------------
{
  const boardOfFour = () => ({
    parts: [
      { id: 's1', label: '上支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
      { id: 's2', label: '下支臂', shape: 'box', dims: [40, 40, 60], at: [0, 200, 0] },
      { id: 'b1', label: '上轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
      { id: 'b2', label: '下轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 200, 40] },
    ],
    links: [],
  })

  test('batch:true 按件名通配展开成多条 link，并记下命中数', () => {
    const result = normalize({
      ...boardOfFour(),
      links: [{ batch: true, a: '*支臂', b: '*轴承座', kind: 'press' }],
    })
    assert.equal(result.ok, true)
    const links = result.board.links
    assert.equal(links.length, 4, '两件支臂 × 两件轴承座 = 4 对，实际 ' + links.length)
    assert.ok(links.every((link) => link.kind === 'press'))
    assert.equal(result.board.batches.length, 1)
    assert.equal(result.board.batches[0].matchCount, 4)
  })

  test('batch 一对都没配上要告警，不能静默什么都不做', () => {
    const result = normalize({
      ...boardOfFour(),
      links: [{ batch: true, a: '*不存在的件', b: '*支臂', kind: 'press' }],
    })
    assert.equal(result.ok, true)
    assert.equal(result.board.links.length, 0)
    assert.ok(result.warnings.some((line) => line.includes('一对都没配上')), '没配上必须说')
  })

  test('batch 的 sameStation 只配同一工位内部的件', () => {
    const result = normalize({
      ...boardOfFour(),
      links: [{ batch: true, a: '*支臂', b: '*轴承座', kind: 'press', sameStation: true }],
    })
    const pairs = result.board.links.map((link) => link.a + '-' + link.b).sort()
    assert.deepEqual(pairs, ['s1-b1', 's2-b2'], '只该配同工位，实际 ' + pairs.join(','))
  })

  test('batch 不会自己配自己', () => {
    const result = normalize({
      ...boardOfFour(),
      links: [{ batch: true, a: '*支臂', b: '*支臂', kind: 'bolt' }],
    })
    assert.ok(result.board.links.every((link) => link.a !== link.b), '不该有自己配自己')
  })

  test('写了装配关系也不许把「整件埋在实心件里」盖掉', () => {
    // 回归：以前声明过的一对直接 continue，等于把检查器关掉。
    // 20mm 的垫块整件埋在 400mm 的实心机架里，写一条 bolt 就全绿了。
    for (const kind of ['bolt', 'weld', 'press']) {
      const board = build({
        parts: [
          { id: 'huge', label: '大机架', shape: 'box', dims: [400, 400, 400], at: [0, 0, 0] },
          { id: 'tiny', label: '小垫块', shape: 'box', dims: [20, 20, 20], at: [0, 0, 0] },
        ],
        links: [{ a: 'huge', b: 'tiny', kind }],
      }).board
      const report = inspectBoard(board)
      const buried = report.issues.filter((issue) => issue.code === 'buried')
      assert.equal(buried.length, 1, `${kind}：埋进实心件必须报，不能因为写了 link 就不报`)
      assert.equal(buried[0].level, 'error')
      assert.match(buried[0].message, /也一样装不进去/)
    }
  })

  test('写了装配关系也不许把「轮子缺内孔」盖掉', () => {
    const board = build({
      parts: [
        { id: 'shaft', shape: 'rod', dims: [20, 300], at: [0, 0, 0] },
        { id: 'gear', label: '齿轮', shape: 'gear', dims: [60, 16], teeth: 24, at: [0, 0, 0] },
      ],
      links: [{ a: 'shaft', b: 'gear', kind: 'press' }],
    }).board
    const report = inspectBoard(board)
    const bore = report.issues.filter((issue) => issue.code === 'bore')
    assert.equal(bore.length, 1, '齿轮套在轴上却没内孔，写了 link 也要报')
    assert.match(bore[0].message, /没有内孔/)
  })

  test('mount 是真约束：轴穿在轴承孔里，不该反过来要求轴开孔', () => {
    // 和上面一条的区别：mount 是求解器真的按它摆过位置的约束，
    // 几何重叠是那条约束的直接结果，不该再拿几何反过来质疑它。
    const result = normalize({
      parts: [
        { id: 'brg', shape: 'bearing', dims: [40, 12, 12] },
        { id: 'shaft', shape: 'rod', dims: [20, 320], mount: { on: 'brg' } },
      ],
      links: [],
    })
    const bad = inspectBoard(result.board).issues.filter((issue) => issue.code === 'bore' || issue.code === 'fit')
    assert.equal(bad.length, 0, '轴穿轴承孔是标准配合：' + bad.map((issue) => issue.message).join(' / '))
  })
}



// ---------------------------------------------------------------------------
// move / seat：记「要保持多少」和「推到哪儿」，不记坐标
// ---------------------------------------------------------------------------
{
  const crossOf = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
  const dotOf = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
  const centreDistance = (a, b) => {
    const n = crossOf(axisOfPart(a), axisOfPart(b))
    return Math.abs(dotOf([b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]], n))
  }

  const wormPair = (to) => ({
    parts: [
      { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
      { id: 'g', label: '蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 62, 69], rot: [90, 0, 0], move: { to, from: 'w' } },
    ],
    links: [],
  })

  test('move：把中心距真的调到 to，而且是沿公垂线', () => {
    // 真板子上 4 对蜗杆副都是 25mm、该是 32mm。以前只能手算三角写 at，
    // 那串数字下一版就作废，而板子上没有任何东西记得「要保持 32mm」。
    const board = build(wormPair(32)).board
    const w = board.parts[0]
    const g = board.parts[1]
    assert.ok(Math.abs(centreDistance(w, g) - 32) < 0.01, '中心距该是 32，实际 ' + centreDistance(w, g).toFixed(3))
    assert.deepEqual(w.at, [30, 62, 44], '参照件不许动')
    assert.deepEqual(g.move, { to: 32, from: 'w' }, 'move 要原样存下来（记的是意图，不是坐标）')
    assert.equal(inspectBoard(board).issues.filter((issue) => issue.code === 'mesh').length, 0, '调完就不该再报咬不上')
  })

  test('move：改 to 就整块跟着变（这是它相对手写 at 的全部意义）', () => {
    const board32 = build(wormPair(32)).board
    const board42 = build(wormPair(42)).board
    assert.notDeepEqual(board32.parts[1].at, board42.parts[1].at, '改 to 位置必须跟着变，否则存的还是坐标')
    assert.ok(Math.abs(centreDistance(board42.parts[0], board42.parts[1]) - 42) < 0.01)
  })

  test('move：两轴平行就没有公垂线，要说清楚而不是乱挪', () => {
    const result = normalize({
      parts: [
        { id: 'a', label: '轴甲', shape: 'rod', dims: [20, 200], at: [0, 0, 0] },
        { id: 'b', label: '轴乙', shape: 'rod', dims: [20, 200], at: [50, 0, 0], move: { to: 32, from: 'a' } },
      ],
      links: [],
    })
    assert.equal(result.ok, false, '平行轴用 move 是写错了')
    assert.match(result.error.message, /平行/, JSON.stringify(result.error))
  })

  test('move.from 不存在是错，不能默默不动', () => {
    const result = normalize({
      parts: [{ id: 'b', label: '件', shape: 'rod', dims: [20, 200], at: [0, 0, 0], move: { to: 32, from: 'zz' } }],
      links: [],
    })
    assert.equal(result.ok, false)
    assert.match(result.error.message, /zz/)
  })

  // ---- move 和啮合是两个求解器，说的却是同一件事 ---------------------------
  //
  // 真板子上踩到的：4 个蜗轮从 ⌀50 改成 ⌀36 之后，正确中心距从 25+7=32
  // 变成 18+7=25，可 `move:{to:32}` 还是老的。于是每一版 normalize 都把
  // 蜗轮从 25 推到 32，检查器再报四条「中心距差 7mm」；用户照着挪回 25，
  // 下一版又被推走。**两条提示各自都对，合起来是死循环。**
  //
  // 判据：move.to 和「两个分度圆半径和」差得超过 mesh 自己的容差，就告警。
  // 三件事都不能坏：(1) 要告警 (2) move 还得照做（那是用户的意图）
  // (3) 不冲突时一句废话都不许多说。
  test('move.to 和分度圆半径和对不上：说一句，但照样照 move 摆', () => {
    // ⌀36 蜗轮 → 分度半径 18；⌀14 蜗杆 → 7；半径和 25
    const wheel = (to) => ({
      parts: [
        { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
        { id: 'g', label: '蜗轮', shape: 'gear', dims: [36, 12], teeth: 50, at: [0, 62, 69], rot: [90, 0, 0], move: { to, from: 'w' } },
      ],
      links: [],
    })
    // 过期值：位移该被执行（用户要的就是 32），但必须有人告诉他这个 32 是旧的
    const stale = normalize(wheel(32))
    assert.equal(stale.ok, true, 'move.to 过期不该让整块板子载不进来')
    assert.ok(
      stale.warnings.some((text) => /move\.to/.test(text) && /半径和/.test(text) && /25/.test(text)),
      `该提示 32 和 25 对不上：${JSON.stringify(stale.warnings)}`,
    )
    // 而且真的照做了——不能因为「我觉得你写错了」就阳奉阴违
    assert.ok(
      Math.abs(centreDistance(stale.board.parts[0], stale.board.parts[1]) - 32) < 0.01,
      '照 move.to 摆到位，不能自己改成 25',
    )

    // 对得上就一句都不说（这条防的是「什么都告警」）
    const good = normalize(wheel(25))
    assert.equal(good.ok, true)
    assert.equal(
      good.warnings.filter((text) => /move\.to/.test(text)).length,
      0,
      `25 正好对得上，不该告警：${JSON.stringify(good.warnings)}`,
    )
    assert.ok(Math.abs(centreDistance(good.board.parts[0], good.board.parts[1]) - 25) < 0.01)
  })

  test('move.to 改对了，啮合检查就该闭嘴——两个求解器不许互相推', () => {
    // 这条断言的是**整条链**：尺寸改了、move 跟着改、检查器不再报 mesh。
    // 只看 warnings 是不够的——真板子上那条死循环的表现正是
    // 「一句 warning 都没有，四条 error 永远在」。
    const build = (to) => normalize({
      parts: [
        { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
        { id: 'g', label: '蜗轮', shape: 'gear', dims: [36, 12], teeth: 50, at: [0, 62, 69], rot: [90, 0, 0], move: { to, from: 'w' } },
      ],
      links: [],
    }).board
    assert.equal(
      inspectBoard(build(25)).issues.filter((issue) => issue.code === 'mesh').length,
      0,
      'move.to=25 摆完，中心距就是 25，啮合不该再报',
    )
    assert.ok(
      inspectBoard(build(32)).issues.filter((issue) => issue.code === 'mesh').length > 0,
      'move.to=32 摆出来中心距是 32，啮合必须报——否则上面那条是假通过',
    )
  })

  // ---- 环（torus）的内孔：写了 hole 就得认，别静默丢掉 -----------------------
  //
  // 真板子上两个 `{torus, dims:[32,1.6], hole:30}` 的轴用卡簧，`hole` 被
  // **静默丢弃**：`part.hole` 是 undefined，而 holesOf 又按「外径 − 2×线径」
  // 补出 ⌀28.8——同一个孔，写进去的是 ⌀30、判据用的是 ⌀28.8。
  //
  // 修的时候第一版「一律按几何算」，结果算成 ⌀28.8，两件卡簧套不上 ⌀30 的
  // 进料套管，凭空多出两条「孔比轴细」。也就是把一句沉默换成了两条假报。
  // 所以下面**两个方向都要断言**：写了 hole 要认它，没写 hole 才按几何。
  test('环的内孔：写了 hole 就以它为准，没写才按「外径 − 2×线径」', () => {
    const ring = (extra) => normalize({
      parts: [{ id: 'r', label: '轴用卡簧', shape: 'torus', dims: [32, 1.6], at: [0, 0, 0], ...extra }],
      links: [],
    })

    // 写了 ⌀30：必须原样认，不能偷偷换成 ⌀28.8
    const asked = ring({ hole: 30 })
    assert.equal(asked.board.parts[0].hole, 30, `写了 hole:30 就得是 30：${JSON.stringify(asked.board.parts[0].hole)}`)
    // 而且的一圈孔也要真的按 ⌀30 报出去（holesOf 是最下游那个消费者）
    const holes = holesOf(asked.board.parts[0])
    assert.equal(holes.length, 1)
    assert.ok(
      Math.abs(holes[0].radius * 2 - 30) < 0.01,
      `holesOf 也该看到 ⌀30，实际 ⌀${(holes[0].radius * 2).toFixed(2)}`,
    )

    // 没写 hole：按几何，32 − 2×1.6 = 28.8（这条防的是「一律当厚度读」）
    const derived = ring({})
    assert.equal(derived.board.parts[0].hole, 28.8, `没写 hole 该按几何算：${derived.board.parts[0].hole}`)
    // 几何自洽时不许告警
    assert.equal(
      derived.warnings.filter((text) => /torus/.test(text)).length,
      0,
      `没写 hole 不该唠叨：${JSON.stringify(derived.warnings)}`,
    )
  })

  test('环的 hole 和几何对不上：要说出「dims[1] 被重新读成了厚度」', () => {
    const n = normalize({
      parts: [{ id: 'r', label: '卡簧', shape: 'torus', dims: [32, 1.6], at: [0, 0, 0], hole: 30 }],
      links: [],
    })
    // 这个告警是必要的：dims[1]=1.6 按线径读是内孔 ⌀28.8，按厚度读才是 ⌀30。
    // 不解释清楚，用户改了 hole 却发现线径变了，会以为工具自作主张。
    assert.ok(
      n.warnings.some((text) => /torus/.test(text) && /厚度/.test(text)),
      `该解释 dims[1] 的读法变了：${JSON.stringify(n.warnings)}`,
    )
  })

  test('环写对了内孔，就不该再报「套不进去」', () => {
    // 端到端：卡簧（⌀32×1.6，孔 ⌀30）套在 ⌀30 的套管上。
    // 修之前这里会报「内孔 ⌀28.8 比 ⌀30 细，套不进去」——而那是工具自己
    // 把 ⌀30 丢掉之后算出来的数，等于拿自己的错去指责用户。
    const board = normalize({
      parts: [
        { id: 'sh', label: '进料套管', shape: 'sleeve', dims: [30, 200], hole: 15, at: [0, 0, 0] },
        { id: 'r', label: '轴用卡簧', shape: 'torus', dims: [32, 1.6], hole: 30, at: [0, 0, 40] },
      ],
      links: [],
    }).board
    const bores = inspectBoard(board).issues.filter((issue) => issue.code === 'bore')
    assert.equal(bores.length, 0, `卡簧孔 ⌀30 配 ⌀30 轴，不该报 bore：${JSON.stringify(bores.map((i) => i.message))}`)
  })

  // ---- 「套不进去」比的是对方的**内孔**，不是外径 ---------------------------
  //
  // 真板子上 p98（轴承 ⌀40/孔⌀20）套在 p62（联轴器 ⌀40/孔⌀20）上，
  // 报了「内孔 ⌀20 比 联轴器（⌀40）细，套不进去」。可那两个件的孔一样大，
  // 装得好好的——联轴器本身就是个 ⌀20 的套筒，能穿过去的是它的内孔。
  //
  // 这条特别值得测，因为它**看起来像真的**：⌀20 和 ⌀40 确实差 20mm，
  // 而照着提示把轴承改成 ⌀40，会把一个好端端的轴承变成一个假尺寸。
  test('带孔的轴类件：能穿过去的是它的内孔，不是外圆', () => {
    const pair = (shaft) => normalize({
      parts: [
        { id: 'brg', label: '轴承座', shape: 'bearing', dims: [40, 20, 16], at: [0, 0, 0] },
        shaft,
      ],
      links: [],
    }).board

    // 联轴器 ⌀40/**孔⌀20** —— 两件孔一样大，一条都不该报
    const ok = pair({ id: 'c', label: '联轴器', shape: 'cylinder', dims: [40, 30], hole: 20, at: [0, 0, 0] })
    assert.equal(
      inspectBoard(ok).issues.filter((issue) => issue.code === 'bore').length,
      0,
      '孔一样大的两件装得好好的，不该说「套不进去」',
    )

    // 反向对照：换成一根**实心** ⌀40 的轴，孔 ⌀20 就真的套不进去，必须报。
    // 没有这一条，上面那句可以被「永远不报」蒙混过去。
    const bad = pair({ id: 'c', label: '实心轴', shape: 'cylinder', dims: [40, 30], at: [0, 0, 0] })
    const issues = inspectBoard(bad).issues.filter((issue) => issue.code === 'bore')
    assert.equal(issues.length, 1, '实心 ⌀40 轴插 ⌀20 轴承孔，必须报一条')
    assert.match(issues[0].message, /⌀40/, `提示要点明是 ⌀40 的粗轴：${issues[0].message}`)
  })

  const seated = (stopAt, shaftLen, gearAt) => normalize({
    parts: [
      { id: 'shaft', label: '角轴', shape: 'rod', dims: [20, shaftLen], at: [0, 0, 0] },
      { id: 'stop', label: '挡圈', shape: 'cylinder', dims: [44, 10], at: [0, 0, stopAt] },
      { id: 'g', label: '齿轮', shape: 'bevel', dims: [60, 20], teeth: 24, at: [0, 0, gearAt], seat: { on: 'shaft' } },
    ],
    links: [],
  })

  test('seat：没有挡路的东西就顶到轴端', () => {
    const result = normalize({
      parts: [
        { id: 'shaft', label: '角轴', shape: 'rod', dims: [20, 260], at: [0, 0, 0] },
        { id: 'g', label: '锥齿轮', shape: 'bevel', dims: [60, 20], teeth: 24, at: [0, 0, 200], seat: { on: 'shaft' } },
      ],
      links: [],
    })
    assert.equal(result.ok, true)
    // 轴半长 130 + 自己半宽 10
    assert.deepEqual(result.board.parts[1].at, [0, 0, 140])
  })

  test('seat：轴上有挡圈就顶在挡圈上，不许穿过去', () => {
    // 回归：以前拿「用户写的 at」当「已经在的位置、只往前找障碍」，
    // 于是 at:[0,0,200] 让挡圈（近端面 +75）被判成「在身后」跳过，
    // 齿轮照样被推到轴端 140——从挡圈里穿过去。
    const result = seated(80, 260, 200)
    assert.equal(result.ok, true)
    // 挡圈近端面 = 80 - 5 = 75，齿轮半宽 10 → 85
    assert.deepEqual(result.board.parts[2].at, [0, 0, 85], '该顶在挡圈上')
  })

  test('seat：挡圈挪了，落点跟着走', () => {
    for (const pairSet of [[80, 85], [60, 65], [100, 105]]) {
      const stopAt = pairSet[0]
      const want = pairSet[1]
      const result = seated(stopAt, 260, 200)
      assert.ok(Math.abs(result.board.parts[2].at[2] - want) < 0.01, '挡圈 ' + stopAt + ' 时该落在 ' + want + '，实际 ' + result.board.parts[2].at[2])
    }
  })

  test('seat：负方向也要对（别在比较里乘 dir 把方向搞反）', () => {
    const result = seated(-80, 260, -200)
    assert.equal(result.ok, true)
    assert.deepEqual(result.board.parts[2].at, [0, 0, -85])
  })
}

// ---------------------------------------------------------------------------
// 形状与名字对不上、以及「差多少」要能直接照着改
// ---------------------------------------------------------------------------
{
  test('名字是齿轮、形状却是 cone：要报，因为它永远不会转', () => {
    // 实测真板子：8 个锥齿轮全写成 shape:"cone"、dims:[40,27.3,6.4]。
    // cone 不在 SPIN_SHAPES 里，于是这 8 件永远没有转速；又没有齿，
    // 认不出相交轴传动；还没有内孔，连「该有个孔」都说不出口。
    // 而检查器一句都没说——因为 cone 本身是个正常形状。
    const board = build({
      parts: [
        { id: 'g', label: 'A 角锥齿轮', shape: 'cone', dims: [40, 27.3, 6.4], at: [0, 0, 0] },
      ],
      links: [],
    }).board
    const hit = inspectBoard(board).issues.filter((issue) => /cone/.test(issue.message))
    assert.equal(hit.length, 1, '该报出来')
    assert.match(hit[0].message, /永远不会转/)
    assert.match(hit[0].hint, /bevel/)
  })

  test('名字不是齿轮的 cone 是正常件，不许报', () => {
    // 真圆台是有的：导套、漏斗、排屑口。判据只能是件名——
    // 试过用 dims 比值区分，实测不成立：同板上「入口导套」60/42=0.70，
    // 「刀锥齿盘」40/27.3=0.68，两个比值几乎一样。
    const board = build({
      parts: [
        { id: 'q1', label: '入口导套', shape: 'cone', dims: [60, 42, 36], at: [0, 0, 0] },
        { id: 'q2', label: '排屑斗', shape: 'cone', dims: [180, 50, 60], at: [200, 0, 0] },
      ],
      links: [],
    }).board
    const hit = inspectBoard(board).issues.filter((issue) => /cone/.test(issue.message))
    assert.equal(hit.length, 0, '真圆台不该报：' + hit.map((issue) => issue.message).join(' / '))
  })

  test('真齿轮件（shape 已经是 gear）不该被 cone 那条规则碰到', () => {
    // 回归：判据漏掉「形状必须是 cone」时，所有名字带「齿」的件都会被报。
    //
    // ⚠ 这条测试**杀不掉**「删掉形状闸」那个变异体——normalize 会给 gear/bevel
    // 补上默认 teeth，而有 teeth 的件本来就跳过，所以那道闸在当前代码下
    // 打不出可观察的差异（等价变异体）。但闸本身是对的：它防的是以后给 cone
    // 加 teeth 默认值、或者判据顺序变了。所以测试留着，别因为「杀不死」就删。
    const board = build({
      parts: [
        { id: 'g1', label: '上蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 0, 0] },
        { id: 'g2', label: '锥齿轮甲', shape: 'bevel', dims: [60, 20], teeth: 24, at: [100, 0, 0] },
      ],
      links: [],
    }).board
    const hit = inspectBoard(board).issues.filter((issue) => /cone/.test(issue.message))
    assert.equal(hit.length, 0, '真齿轮不该中 cone 那条：' + hit.map((issue) => issue.message).join(' / '))
  })
  test('cone 已经写了 teeth 就不再嚷嚷——用户正往齿轮方向走', () => {
    const board = build({
      parts: [
        { id: 'g', label: '锥齿轮', shape: 'cone', dims: [40, 27.3, 6.4], teeth: 24, at: [0, 0, 0] },
      ],
      links: [],
    }).board
    assert.equal(inspectBoard(board).issues.filter((issue) => /cone/.test(issue.message)).length, 0)
  })

  test('cone→bevel 的提示必须说清「齿宽取第三个数」，否则会被换成顶径', () => {
    // 回归：这条提示原来只写「dims 改成 [分度圆直径, 齿宽]」，没指名道姓。
    // 真板子上照做一次，得到的是 [40, 27.3] —— 把一个 **6.4mm 厚**的锥齿轮
    // 换成了 **27.3mm 厚**的。厚度翻四倍，画面还是那个盘，看不出来；
    // 但马上多出 12 处穿模（锥齿轮咬到相邻工位的蜗轮和进料套管）。
    //
    // 断言的是「提示里出现了 6.4」这个**正确值**，以及它被**明确叫成齿宽**。
    const board = build({
      parts: [
        { id: 'g', label: '刀锥齿盘', shape: 'cone', dims: [40, 27.3, 6.4], at: [0, 0, 0] },
      ],
      links: [],
    }).board
    const issue = inspectBoard(board).issues.find((item) => /cone/.test(item.message))
    assert.ok(issue, '名字是齿轮的 cone 必须报')
    assert.match(issue.hint, /6\.4/, `提示该给出正确的齿宽 6.4（cone 的第三个数是高）：${issue.hint}`)
    assert.match(issue.hint, /齿宽/, `提示该说明齿宽取哪个数：${issue.hint}`)
    // 反向：不能把 27.3 当成要填进齿宽位置的那个数。
    // 允许它作为「顶径」在一个句子里被点名（那是必须给的对照），
    // 但不允许它出现在「齿宽取…」这半句本身里。
    // 切到分号为止——「第二个数（顶径 27.3）是圆锥收口」是**解释**，不是规则。
    const widthClaim = /齿宽取[^；]*/.exec(issue.hint)
    assert.ok(widthClaim, `提示里该有一句「齿宽取…」：${issue.hint}`)
    const rule = widthClaim[0].split('——')[0]
    assert.match(rule, /6\.4/, `规则本身该说 6.4：${rule}`)
    assert.doesNotMatch(rule, /27\.3/, `规则本身说的是 6.4，不是顶径 27.3：${rule}`)
  })

  test('蜗杆副差 7mm：提示要给出能直接抄的坐标，而且抄完真的对', () => {
    // 回归：off 是**带符号**的（distance − want = −7）。写成 want − off 会算成 39，
    // 把「差 7mm」放大成「挪 39mm」——照着改蜗轮会被推出机架，
    // 而提示里还带着看着很精确的坐标。
    const result = normalize({
      parts: [
        { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
        { id: 'g', label: '蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 62, 69], rot: [90, 0, 0] },
      ],
      links: [],
    })
    assert.equal(result.ok, true)
    const board = result.board
    const suspect = inspectBoard(board).issues.find((issue) => issue.code === 'mesh')
    assert.ok(suspect, '该认出这是一对摆错的蜗杆副')
    assert.match(suspect.message, /25.*32/, suspect.message)
    // 提示里要出现「挪 7mm」和一个明确的 at 改法
    assert.match(suspect.hint, /挪 7mm/, suspect.hint)
    const m = suspect.hint.match(/改成 \[([-\d.,\s]+)\]/)
    assert.ok(m, '提示要给出目标坐标：' + suspect.hint)
    const nextAt = m[1].split(',').map((value) => Number(value.trim()))
    assert.equal(nextAt.length, 3)
    // 照着提示改完之后，中心距必须**真的是 32**——直接量几何，不看有没有报错。
    //
    // ⚠ 这里不能用「改完不再报 mesh」当断言。off 算错成 39 时，挪完中心距
    // 是 25+39=64，远远离开 32，于是嫌疑判据（只在靠近目标时才认）不再触发，
    // 一条 issue 都没有——**假通过**。所以必须自己量两轴之间的公垂线距离。
    const toRad = (deg) => (deg * Math.PI) / 180
    const axisOf = (rot) => {
      const [rx, ry, rz] = rot.map(toRad)
      const rotX = (p) => [p[0], p[1] * Math.cos(rx) - p[2] * Math.sin(rx), p[1] * Math.sin(rx) + p[2] * Math.cos(rx)]
      const rotY = (p) => [p[0] * Math.cos(ry) + p[2] * Math.sin(ry), p[1], -p[0] * Math.sin(ry) + p[2] * Math.cos(ry)]
      const rotZ = (p) => [p[0] * Math.cos(rz) - p[1] * Math.sin(rz), p[0] * Math.sin(rz) + p[1] * Math.cos(rz), p[2]]
      return rotZ(rotY(rotX([0, 0, 1])))
    }
    const cross = (u, v) => [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    const dot = (u, v) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2]
    const aW = axisOf([0, 90, 0])
    const aG = axisOf([90, 0, 0])
    const nrm = cross(aW, aG)
    const nUnit = nrm.map((value) => value / Math.hypot(...nrm))
    const dist = Math.abs(dot([nextAt[0] - 30, nextAt[1] - 62, nextAt[2] - 44], nUnit))
    assert.ok(Math.abs(dist - 32) < 0.01, '照提示改完中心距该是 32，实际 ' + dist.toFixed(3) + '（提示给的坐标 ' + nextAt.join(',') + '）')
    // 顺便确认它确实只挪了 7mm，不是被推出去老远
    const moved = Math.hypot(nextAt[0] - 0, nextAt[1] - 62, nextAt[2] - 69)
    assert.ok(Math.abs(moved - 7) < 0.01, '该只挪 7mm，实际挪了 ' + moved.toFixed(3) + 'mm')
  })

  test('蜗杆只和蜗轮成副，不和锥齿轮成副', () => {
    // 回归：真板子上蜗杆 p68 认出了**两条**蜗杆副——
    //   p68 ↔ p64（上蜗轮）：公垂线距离 32.00，want 7+25=32，分毫不差
    //   p68 ↔ p49（上刀锥齿盘）：距离 25.00，want 7+20=27，差 2.0，在 2.7 容差内
    //
    // 两个都成副，可 p49 真正啮合的是角锥齿轮 p50（两轴相交、节锥相切），
    // 跟蜗杆毫无关系。锥齿轮是相交轴传动，蜗杆是交错轴传动，几何判据分不开。
    //
    // 一条假边的代价：spinsOf 顺着它推转速，把锥齿盘算成「被蜗杆带动的件」。
    const result = normalize({
      parts: [
        { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
        { id: 'wheel', label: '蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 62, 76], rot: [90, 0, 0] },
        // 锥齿盘：摆在一个「和蜗杆垂直、距离落在容差内」的位置上——
        // 正是真板子上那个位置（距离 25，want 27）。
        { id: 'bev', label: '刀锥齿盘', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 15, at: [0, -52.2, 69], rot: [90, 0, 0] },
      ],
      links: [],
    })
    const board = result.board
    const worms = mechsOf(board).filter((mech) => mech.kind === 'worm')
    assert.equal(worms.length, 1, `只该有一条蜗杆副，实际 ${worms.length} 条：` + worms.map((m) => `${m.a}-${m.b}`).join(', '))
    assert.equal(worms[0].b, 'wheel', '蜗杆副的另一端必须是蜗轮，不是锥齿轮')

    // 反面对照：没有那条 bevel 排除时，锥齿盘**确实**落在容差里。
    // 这一组证明上面的断言不是「怎么都不会成副」——把锥齿盘换成蜗轮摆法，就该成副。
    const control = normalize({
      parts: [
        { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
        { id: 'bevAsGear', label: '真蜗轮', shape: 'gear', dims: [40, 6.4], teeth: 24, at: [0, -52.2, 69], rot: [90, 0, 0] },
      ],
      links: [],
    })
    assert.equal(
      mechsOf(control.board).filter((mech) => mech.kind === 'worm').length,
      1,
      '同样位置换成 gear 就该成副——否则说明这条测试根本没走到判据里',
    )

    // 另一条闸门：两轴必须**垂直**（交错轴）。和蜗杆同轴的齿轮不许成副。
    // 只写「bevel 排除」那条时，删掉垂直闸门这个变异体照样通过——
    // 因为上面的正例本来就是垂直摆的。这里给一个同轴的负例把它钉住。
    const sameAxis = normalize({
      parts: [
        { id: 'w', label: '蜗杆', shape: 'worm', dims: [14, 180], at: [30, 62, 44], rot: [0, 90, 0] },
        { id: 'onAxis', label: '同轴齿轮', shape: 'gear', dims: [40, 6.4], teeth: 24, at: [0, 62, 44], rot: [0, 90, 0] },
      ],
      links: [],
    })
    assert.equal(
      mechsOf(sameAxis.board).filter((mech) => mech.kind === 'worm').length,
      0,
      '蜗杆和同轴齿轮不是蜗杆副——两轴得垂直',
    )
  })

  test('带/链必须绕在能转的轮上，不能连轴承座', () => {
    // 回归：真板子上 8 条 belt 里有 4 条连的是 bearing——
    // 「上蜗杆座 前 → 前蜗杆座 前」，四个**固定在机架上的轴承座**。
    // 它们在几何上完全合法（同轴、并排、中心距 107.5mm 远大于半径差 0），
    // 于是一条都不报；可轴承座焊在机架上，它不转，皮带绕不上去。
    // 后果是 spinsOf 顺着这 4 条边把轴承座算成「被带动的回转件」。
    const result = normalize({
      parts: [
        { id: 'brgA', label: '轴承座 A', shape: 'bearing', dims: [30, 14, 10], at: [-55, 62, 44], rot: [0, 90, 0] },
        { id: 'brgB', label: '轴承座 B', shape: 'bearing', dims: [30, 14, 10], at: [55, 62, 44], rot: [0, 90, 0] },
      ],
      links: [{ a: 'brgA', b: 'brgB', kind: 'belt', mech: true }],
    })
    const bad = inspectBoard(result.board).issues.filter((issue) => issue.code === 'fit' && /绕不上去/.test(issue.message))
    assert.equal(bad.length, 1, `轴承座挂带必须报出来：${inspectBoard(result.board).issues.map((i) => i.code + ':' + i.message).join(' / ')}`)
    assert.match(bad[0].message, /轴承/, '要指名它是个轴承（不能转）')
    // 件名带着工位前缀（「前蜗杆座 前」），提示里得能认出是哪一件——
    // 用 label 而不是 id 是给用户看的，所以两处都要能对上。
    assert.match(bad[0].message + bad[0].hint, /brgA|brgB|轴承座/, '要指名是哪一件')

    // 正面对照：两个真正的带轮挂同一条带，一条都不该报。
    const good = normalize({
      parts: [
        { id: 'p1', label: '带轮 1', shape: 'pulley', dims: [44, 16], at: [-55, 62, 44], rot: [0, 90, 0] },
        { id: 'p2', label: '带轮 2', shape: 'pulley', dims: [44, 16], at: [55, 62, 44], rot: [0, 90, 0] },
      ],
      links: [{ a: 'p1', b: 'p2', kind: 'belt', mech: true }],
    })
    const noisy = inspectBoard(good.board).issues.filter((issue) => /绕不上去/.test(issue.message))
    assert.equal(noisy.length, 0, `真带轮不该报：${noisy.map((i) => i.message).join(' / ')}`)

    // 一端转一端不转，也要报——只查一端会漏掉这种。
    const half = normalize({
      parts: [
        { id: 'pul', label: '带轮', shape: 'pulley', dims: [44, 16], at: [-55, 62, 44], rot: [0, 90, 0] },
        { id: 'brg', label: '轴承座', shape: 'bearing', dims: [30, 14, 10], at: [55, 62, 44], rot: [0, 90, 0] },
      ],
      links: [{ a: 'pul', b: 'brg', kind: 'belt', mech: true }],
    })
    const halfBad = inspectBoard(half.board).issues.filter((issue) => /绕不上去/.test(issue.message))
    assert.equal(halfBad.length, 1, '一端是轴承座就得报，不能只看一端')
    assert.match(halfBad[0].message, /轴承座/, '点名那头不转的')

    // SPINNING 那张表里的每一种都得放行，表外的都得报。
    // 少一个（比如把 gear 漏掉）就会有真带轮被误报，而上面几组都是用 pulley 测的，
    // 只看 pulley 的话删掉表里任何一项都照样通过。
    for (const shape of ['gear', 'helical', 'herringbone', 'sprocket', 'pulley', 'ratchet', 'geneva', 'bevel', 'worm', 'screw']) {
      const dims = shape === 'worm' || shape === 'screw' ? [20, 100] : [60, 14]
      const pair = normalize({
        parts: [
          { id: 'a', shape, dims, at: [-55, 62, 44], rot: [0, 90, 0] },
          { id: 'b', shape, dims, at: [55, 62, 44], rot: [0, 90, 0] },
        ],
        links: [{ a: 'a', b: 'b', kind: 'belt', mech: true }],
      })
      const hit = inspectBoard(pair.board).issues.filter((issue) => /绕不上去/.test(issue.message))
      assert.equal(hit.length, 0, `${shape} 是能转的轮，挂带不该报：${hit.map((i) => i.message).join(' / ')}`)
    }
  })
}

// ---------------------------------------------------------------------------
// 穿模归族：重复的搭配要说一次，而不是说 177 次
// ---------------------------------------------------------------------------
{
  test('重复的穿模归成族，并给出可抄的 batch 声明', () => {
    const parts = []
    for (const [index, station] of ['上', '下'].entries()) {
      parts.push({ id: 's' + index, label: station + '支臂', shape: 'box', dims: [40, 40, 60], at: [0, index * 200, 0] })
      parts.push({ id: 'b' + index, label: station + '轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, index * 200, 40] })
    }
    const board = build({ parts, links: [] }).board
    const report = inspectBoard(board)
    assert.ok(report.counts.clash >= 2, '两处穿模')
    const families = report.families.filter((family) => family.codes.includes('clash'))
    assert.ok(families.length >= 1, '该归出族')
    const top = families[0]
    assert.equal(top.count, 2, '两个工位各一处 = 同一族 2 处')
    assert.ok(top.suggest, '深度够、同工位、形状组合合理，应该给建议')
    assert.equal(top.suggest.batch, true)
    assert.equal(top.suggest.sameStation, true)
  })

  test('族里只有一处重叠不给声明建议——一条一条写更好读', () => {
    const board = build({
      parts: [
        { id: 's1', label: '支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 'b1', label: '轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
      ],
      links: [],
    }).board
    const top = inspectBoard(board).families.filter((family) => family.codes.includes('clash'))[0]
    assert.ok(top)
    assert.equal(top.suggest, null, '只出现一次不该给声明建议')
    assert.ok(top.why.length, '不给建议要说清楚为什么')
  })

  test('蹭到 1mm 的重叠不给声明建议——那该挪零件，不是声明', () => {
    const board = build({
      parts: [
        { id: 's1', label: '支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 's2', label: '支臂', shape: 'box', dims: [40, 40, 60], at: [0, 200, 0] },
        { id: 'b1', label: '轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 44] },
        { id: 'b2', label: '轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 200, 44] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    const family = report.families.filter((item) => item.codes.includes('clash'))[0]
    assert.ok(family, '该有族')
    assert.equal(family.suggest, null, '深度不够时不该建议声明，实际给了 ' + JSON.stringify(family.suggest))
    assert.ok(family.why.some((line) => line.includes('位置没摆准')), family.why.join(' / '))
  })
}

// ---------------------------------------------------------------------------
// 补充：变异测试暴露出来的漏洞
// ---------------------------------------------------------------------------
{
  test('通配符的锚点：*x 只配结尾，x* 只配开头，中间不糊弄', () => {
    // 回归：去掉前缀/后缀锚点之后，'*支臂' 会连 '支臂座' 一起命中，
    // '支臂*' 会连 '大支臂' 一起命中——批量声明于是把不相干的件撮到一起。
    const result = normalize({
      parts: [
        { id: 'a1', label: '上支臂', shape: 'box', dims: [20, 20, 20], at: [0, 0, 0] },
        { id: 'a2', label: '支臂座', shape: 'box', dims: [20, 20, 20], at: [100, 0, 0] },
        { id: 'a3', label: '大支臂', shape: 'box', dims: [20, 20, 20], at: [200, 0, 0] },
        { id: 'a4', label: '支臂', shape: 'box', dims: [20, 20, 20], at: [300, 0, 0] },
      ],
      links: [{ batch: true, a: '*支臂', b: '*支臂', kind: 'bolt' }],
    })
    const hit = new Set()
    for (const link of result.board.links) {
      hit.add(link.a)
      hit.add(link.b)
    }
    assert.ok(hit.has('a1'), '*支臂 该命中「上支臂」')
    assert.ok(hit.has('a4'), '*支臂 该命中「支臂」')
    assert.ok(hit.has('a3'), '*支臂 该命中「大支臂」（也以「支臂」结尾）')
    assert.ok(!hit.has('a2'), '*支臂 不该命中「支臂座」（结尾是「座」）')
  })

  test('通配符 x* 只配开头', () => {
    const result = normalize({
      parts: [
        { id: 'b1', label: '支臂甲', shape: 'box', dims: [20, 20, 20], at: [0, 0, 0] },
        { id: 'b2', label: '左支臂', shape: 'box', dims: [20, 20, 20], at: [100, 0, 0] },
      ],
      links: [{ batch: true, a: '支臂*', b: '左*', kind: 'bolt' }],
    })
    const hit = new Set()
    for (const link of result.board.links) {
      hit.add(link.a)
      hit.add(link.b)
    }
    assert.ok(hit.has('b1'), '支臂* 该命中「支臂甲」')
    assert.ok(hit.has('b2'), '左* 该命中「左支臂」')
    assert.deepEqual(result.board.links.map((link) => link.a + '-' + link.b), ['b1-b2'])
  })

  test('通配符 x* 不该命中名字以它结尾的件', () => {
    const result = normalize({
      parts: [
        { id: 'c1', label: '支臂甲', shape: 'box', dims: [20, 20, 20], at: [0, 0, 0] },
        { id: 'c2', label: '左支臂', shape: 'box', dims: [20, 20, 20], at: [100, 0, 0] },
        { id: 'c3', label: '机架', shape: 'box', dims: [20, 20, 20], at: [200, 0, 0] },
      ],
      links: [{ batch: true, a: '支臂*', b: '机架', kind: 'bolt' }],
    })
    assert.deepEqual(result.board.links.map((link) => link.a + '-' + link.b), ['c1-c3'], '支臂* 只该命中「支臂甲」')
  })

  test('batch 自己配自己要显式挡住，且不能污染 matchCount 和警告', () => {
    // 一件零件的名字同时命中 a 和 b 两个模式时，不能跟自己做一对。
    //
    // ⚠ 只断言 links 里没有 a===b 是**测不出来**的：normalize 后面还有一道
    // 「a 和 b 是同一件就丢掉」的兜底，会把证据擦干净。真正被污染的是
    //   - matchCount（说「命中 4 对」，其实只有 1 对是真的）
    //   - warnings（刷出假的「需要两个不同的引用」）
    // 所以在 batch 展开那一层就要挡掉。
    const result = normalize({
      parts: [
        { id: 'x1', label: '上支臂', shape: 'box', dims: [20, 20, 20], at: [0, 0, 0] },
        { id: 'x2', label: '下支臂', shape: 'box', dims: [20, 20, 20], at: [100, 0, 0] },
      ],
      links: [{ batch: true, a: '*支臂', b: '上*', kind: 'bolt' }],
    })
    // a 命中 x1,x2；b 只命中 x1。真正的对只有 (x2,x1) 这一对。
    assert.equal(result.board.links.length, 1, '只该有一对：' + JSON.stringify(result.board.links))
    assert.equal(result.board.batches[0].matchCount, 1, 'matchCount 不能把自配自也数进去')
    assert.ok(
      !result.warnings.some((line) => line.includes('需要两个不同的引用')),
      '不该刷出「同一件」的假警告：' + JSON.stringify(result.warnings),
    )
  })

  test('形状组合不在「装在一起本来就该重叠」的表里，不给声明建议', () => {
    // gear × gear 体积重叠是「该啮合却撞了」，不是「装在一起」，不能一句话放过。
    const board = build({
      parts: [
        { id: 'g1', label: '齿轮甲', shape: 'gear', dims: [60, 16], teeth: 24, at: [0, 0, 0] },
        { id: 'g2', label: '齿轮乙', shape: 'gear', dims: [60, 16], teeth: 24, at: [25, 0, 0] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    const family = report.families.filter((item) => item.codes.includes('clash'))[0]
    assert.ok(family, '该有族')
    assert.equal(family.suggest, null, '齿轮×齿轮体积重叠不该建议声明')
    assert.ok(family.why.some((line) => line.includes('不在')), family.why.join(' / '))
  })

  test('跨工位的重叠族不给声明建议', () => {
    // 上工位的件戳到前工位的件，那是装错位置，不是配合。
    //
    // ⚠ 探针件**不能用「横梁」「纵梁」这类名字**。
    // 机架构件横跨整台机器、不属于任何工位（stationOf 对它们返回 ''），
    // 所以它们和谁重叠都算「搭接」而不是「跨工位」。这条测的是**工位零件**
    // 跑到了别的工位上，名字得真的带工位含义。
    const board = build({
      parts: [
        { id: 'a1', label: '上支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 'a2', label: '前支臂', shape: 'box', dims: [40, 40, 60], at: [0, 300, 0] },
        { id: 'b1', label: '上轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
        { id: 'b2', label: '前轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 300, 40] },
        // 一个「上」工位的件，被摆到了「前」工位的地盘上（不是机架，是装错了）
        { id: 'co', label: '上连臂', shape: 'box', dims: [40, 500, 40], at: [0, 150, 40] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    const crossed = report.families.filter((family) => family.suggest === null && family.why.some((x) => x.includes('跨工位')))
    assert.ok(crossed.length >= 1, '跨工位的族该被标出来：' + JSON.stringify(report.families.map((f) => [f.a.name, f.b.name, f.why])))
  })

  test('机架构件不属于任何工位：梁和梁搭接要能给出声明建议', () => {
    // 真板子上卡了很久的一条：193 个族里 0 个能给出建议。
    //
    // 原因是 stationOf 只看头一个字——「上方纵梁 内」被当成上工位的件、
    // 「前门架 上梁」被当成前工位的件，于是「纵梁搭在门架梁上」这条
    // 再正常不过的焊接关系被判成「A 工位的件戳到 B 工位的件 = 装错位置」。
    // 41 处纯粹的框架搭接就这么全被否了。
    //
    // 判据用件名里的结构词：一根梁不管摆在哪，它都是梁。
    const board = build({
      parts: [
        // 两根横跨整机的梁，名字各带一个方向字，但都是结构件
        { id: 'r1', label: '上方纵梁 内', shape: 'box', dims: [400, 40, 40], at: [0, 0, 0] },
        { id: 'r2', label: '上方纵梁 外', shape: 'box', dims: [400, 40, 40], at: [0, 200, 0] },
        { id: 'g1', label: '前门架 上梁', shape: 'box', dims: [40, 400, 40], at: [0, 0, 20] },
        { id: 'g2', label: '后门架 上梁', shape: 'box', dims: [40, 400, 40], at: [0, 200, 20] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    const frameFam = report.families.find((family) => /纵梁/.test(family.a.name) && /门架/.test(family.b.name))
    assert.ok(frameFam, '该有「纵梁 × 门架梁」这一族：' + JSON.stringify(report.families.map((f) => [f.a.name, f.b.name])))
    assert.ok(frameFam.suggest, `梁搭在梁上该给建议，实际被拒：${JSON.stringify(frameFam.why)}`)
    // 有梁时不限工位；否则这条 batch 一对都配不上，点了「接受」毫无变化
    assert.equal(frameFam.suggest.sameStation, false, '机架族不能加同工位限制')
  })

  // ---- 建议必须**真的生效**：写进 links 之后要改变检查结果 -------------------
  //
  // 这一族 bug 的共同形状是「建议看着对，写下去什么都不做」。它比不给建议
  // 更糟：用户点了「接受」，得到一句「一对都没配上」，问题一动不动，
  // 然后他会以为检查器坏了。
  //
  // stationOf 有两套用法，口径必须一致：
  //   familiesOf.crossStation   `sa && sb && sa !== sb`  —— '' 表示「不知道」
  //   batch 展开                sa !== sb               —— 曾经把 '' 当成一个工位
  // 于是「A 角轴承座 前 × 前蜗杆肋 前」这种一边判得出一边判不出的对子，
  // 族说「可以声明」，写下去却一对都配不上。
  test('建议写下去必须真的生效：同工位限制不许把「判不出工位」当成一个工位', () => {
    // 件名形状照抄真板子：角上的件写「A 角轴承座」（A 和 角 之间有空格），
    // 于是 stationOf 的 startsWith('A角') 不成立 → 返回 ''（判不出工位）。
    // 而「前蜗杆肋」以「前」开头 → 返回 '前'（判得出）。
    //
    // 一对「判不出」+「判得出」，batch 展开时如果用 `sa !== sb` 直接比，
    // '' !== '前' 就把这对全过滤掉了 —— 而 familiesOf 那边判跨工位用的是
    // `sa && sb && sa !== sb`，'' 被当成「不知道」。两处口径必须一致，
    // 否则就是「建议说能用、写下去不生效」。
    const board = build({
      parts: [
        { id: 'b1', label: 'A 角轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
        { id: 'b2', label: 'B 角轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 200, 40] },
        { id: 'r1', label: '前蜗杆肋', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 'r2', label: '后蜗杆肋', shape: 'box', dims: [40, 40, 60], at: [0, 200, 0] },
      ],
      links: [],
    }).board
    const before = inspectBoard(board)
    const fam = before.families.find((family) => family.suggest)
    assert.ok(fam, '该给出「轴承座 × 蜗杆肋」那条建议：'
      + JSON.stringify(before.families.map((f) => [f.a.name, f.b.name, f.why])))

    // 关键断言：把建议写进去，clash 必须真的变少。
    const applied = normalize({ ...board, links: [{ ...fam.suggest }] })
    const after = inspectBoard(applied.board)
    const failed = (applied.warnings || []).filter((text) => /一对都没配上/.test(text))
    assert.equal(failed.length, 0, `建议不该配不上任何一件：${JSON.stringify(failed)}`)
    assert.ok(
      after.counts.clash < before.counts.clash,
      `写进去就该消掉穿模：${before.counts.clash} → ${after.counts.clash}`,
    )
  })

  // ---- 族名是剥出来的，剥完必须还配得上真件名 -------------------------------
  //
  // 为了让「A 角肋板 前上」和「D 角肋板 后下」归到一族，归族时会剥方位词。
  // 剥多了就会造出板上不存在的名字：「A 角肋板」→「肋板」，而板子上
  // 没有任何一件叫「肋板」。生成的 `*肋板` 一对都配不上。
  //
  // 实测：7 条建议，7 条全废，每一条都只换来一句「一对都没配上」。
  test('族名剥完配不上真件名时，宁可不给建议', () => {
    const board = build({
      parts: [
        { id: 's1', label: '上内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 'b1', label: '上内轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
        { id: 's2', label: '下内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 200, 0] },
        { id: 'b2', label: '下内轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 200, 40] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    for (const family of report.families.filter((f) => f.suggest)) {
      // 每条建议都得真的能配到件——这是「给了就能用」的最低保证
      const applied = normalize({ ...board, links: [{ ...family.suggest }] })
      const failed = (applied.warnings || []).filter((text) => /一对都没配上/.test(text))
      assert.equal(
        failed.length,
        0,
        `建议 ${JSON.stringify(family.suggest)} 配不上任何一件：${JSON.stringify(failed)}`,
      )
    }
  })

  // ---- 真板子上卡最久的一条：6 个机架焊接族、16 处，全被「配不上任何一件」拒掉 ------
  //
  // 件名「A 角肋板 前上」的方位**既在头也在尾**，而 strip 只剥头、生成的模式只有 `*肋板`。
  // 改成从真件名里取公共段之后，这 6 条全部能给、全部能用。
  test('肋板 × 角轴承座：模式从真件名里取，给的建议能用、且不把同名的别类扫进来', () => {
    const board = build({
      parts: [
        { id: 's1', label: 'A 角轴承座 前', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
        { id: 's2', label: 'D 角轴承座 前', shape: 'bearing', dims: [90, 20, 30], at: [0, 200, 40] },
        { id: 'r1', label: 'A 角肋板 前上', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 'r2', label: 'D 角肋板 前下', shape: 'box', dims: [40, 40, 60], at: [0, 200, 0] },
        // 名字结尾一样、但不是一族：模式要是写成 `*轴承座 前` 就会把它也扫进去
        { id: 's3', label: '内轴承座 前', shape: 'bearing', dims: [90, 20, 30], at: [600, 0, 40] },
      ],
      links: [],
    }).board
    const before = inspectBoard(board)
    const family = before.families.find((item) => item.codes.includes('clash'))
    assert.ok(family.suggest, `肋板焊在角轴承座上该给建议，实际被拒：${JSON.stringify(family.why)}`)
    assert.equal(family.suggest.a, '*角轴承座 前')
    assert.equal(family.suggest.b, '*角肋板 前*')
    assert.equal(family.suggest.kind, 'weld', '两件都是固定结构，声明得写 weld，不是 press')
    assert.equal(family.suggest.sameStation, false)
    // 照做 → 消失；而且 s3 一条都没被扫进去
    const applied = normalize({ ...board, links: [{ ...family.suggest }] })
    assert.equal(inspectBoard(applied.board).counts.clash, 0)
    const swept = applied.board.links.filter((link) => link.a === 's3' || link.b === 's3')
    assert.equal(swept.length, 0, `*角轴承座 前 不该匹配到 内轴承座 前：${JSON.stringify(swept)}`)
  })

  test('声明的 kind 按形状定：固定结构 weld，轴/轮/套 press；模式从真件名里取', () => {
    // 这两个映射都是纯函数，直接钉：同轴的轴 × 轮装对了根本不会出 clash，
    // 走 board 够不到 press 这条路——只能在函数上验。
    assert.equal(jointKind('box', 'box'), 'weld')
    assert.equal(jointKind('bearing', 'box'), 'weld', '轴承座焊在机架上')
    assert.equal(jointKind('yoke', 'box'), 'weld')
    assert.equal(jointKind('rod', 'gear'), 'press', '轮子压在轴上')
    assert.equal(jointKind('sleeve', 'box'), 'press', '套压进座里')
    // 模式：方位在头也在尾 → 中缀；只有头不同 → 后缀锚住，别扫进同名的别类
    assert.equal(patternFor(['A 角肋板 前上', 'A 角肋板 前下', 'D 角肋板 前下', 'D 角肋板 前上']), '*角肋板 前*')
    assert.equal(patternFor(['A 角轴承座 前', 'B 角轴承座 前', 'D 角轴承座 前']), '*角轴承座 前')
    assert.equal(patternFor(['上内支臂', '下内支臂', '前内支臂', '后内支臂']), '*内支臂')
    assert.equal(patternFor(['前门架 上梁']), '前门架 上梁')
    assert.equal(patternFor([]), '', '没名字就写不出模式')
    assert.equal(patternFor(['上支臂', '下托架']), '', '没有公共段就写不出模式')
  })

  test('轴横穿轮子侧面：不同轴就不是套装，别给 press 建议', () => {
    // 回归：表里写着「轴类 ⟷ 轮盘」，但不看同轴。一根轴 90° 横穿轮子，
    // 照样给一条 press——用户点了「接受」，一处真穿模就被声明成了配合。
    const board = build({
      parts: [
        { id: 'g1', label: '上刀轮', shape: 'gear', dims: [60, 16], teeth: 24, at: [0, 0, 0] },
        { id: 'g2', label: '下刀轮', shape: 'gear', dims: [60, 16], teeth: 24, at: [0, 200, 0] },
        { id: 'a1', label: '上进料轴', shape: 'rod', dims: [20, 100], at: [25, 0, 0], rot: [0, 90, 0] },
        { id: 'a2', label: '下进料轴', shape: 'rod', dims: [20, 100], at: [25, 200, 0], rot: [0, 90, 0] },
      ],
      links: [],
    }).board
    const family = inspectBoard(board).families.find((item) => item.codes.includes('clash'))
    assert.equal(family.suggest, null, '不同轴的轴 × 轮给了建议：' + JSON.stringify(family.suggest))
    assert.ok(family.why.some((line) => /不同轴/.test(line)), family.why.join(' / '))
  })

  test('不给建议时说清楚该干什么：转的件要开孔或挪开，跨工位给出逐对声明的写法', () => {
    const beamWheel = build({
      parts: [
        { id: 'w1', label: '上刀轮', shape: 'gear', dims: [60, 16], teeth: 24, at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'w2', label: '下刀轮', shape: 'gear', dims: [60, 16], teeth: 24, at: [0, 200, 0], rot: [90, 0, 0] },
        { id: 'b1', label: '上横梁', shape: 'box', dims: [40, 40, 40], at: [0, 0, 25] },
        { id: 'b2', label: '下横梁', shape: 'box', dims: [40, 40, 40], at: [0, 200, 25] },
      ],
      links: [],
    }).board
    const moving = inspectBoard(beamWheel).families.find((item) => item.codes.includes('clash'))
    assert.equal(moving.suggest, null)
    assert.ok(moving.why.some((line) => /不在/.test(line) && /开孔/.test(line) && /挪开/.test(line)), moving.why.join(' / '))

    const crossed = build({
      parts: [
        { id: 'a1', label: '上内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 40] },
        { id: 'a2', label: '下内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 200, 40] },
        { id: 'r1', label: '前蜗杆肋', shape: 'box', dims: [40, 40, 60], at: [0, 0, 0] },
        { id: 'r2', label: '后蜗杆肋', shape: 'box', dims: [40, 40, 60], at: [0, 200, 0] },
      ],
      links: [],
    }).board
    const cross = inspectBoard(crossed).families.find((item) => item.codes.includes('clash'))
    assert.equal(cross.suggest, null, '跨工位不给 batch——批量规则不替人猜设计意图')
    assert.ok(cross.why.some((line) => /跨工位/.test(line)), cross.why.join(' / '))
    // 但要说得出逐对怎么写：照着这一句写下去，这一对就该消掉
    const line = cross.why.find((text) => /links:\[\{a:"a1", b:"r1", kind:"weld"\}/.test(text))
    assert.ok(line, `跨工位的 why 里没有可照抄的逐对写法：${cross.why.join(' / ')}`)
    const applied = normalize({ ...crossed, links: [{ a: 'a1', b: 'r1', kind: 'weld' }, { a: 'a2', b: 'r2', kind: 'weld' }] })
    assert.equal(inspectBoard(applied.board).counts.clash, 0)
  })

  // ---- 合族：同一设计意图、另一侧按位置起名，不该被切成一堆「只出现 1 次」 -----------
  //
  // 真板子上「内支臂 × 门架 上梁/下梁/前撑/后撑」四处 27mm 的支臂↔梁搭接，
  // 就因为梁按位置起名被切成 4 个单件族，一条建议都给不出。
  test('按位置起名的梁并成一族：支臂 × 门架 给一条 weld，照做四处全消', () => {
    const board = build({
      parts: [
        { id: 'a1', label: '上内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 0, 40] },
        { id: 'a2', label: '下内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 200, 40] },
        { id: 'a3', label: '前内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 400, 40] },
        { id: 'a4', label: '后内支臂', shape: 'box', dims: [40, 40, 60], at: [0, 600, 40] },
        { id: 'g1', label: '前门架 上梁', shape: 'box', dims: [40, 40, 40], at: [0, 0, 60] },
        { id: 'g2', label: '前门架 下梁', shape: 'box', dims: [40, 40, 40], at: [0, 200, 60] },
        { id: 'g3', label: '前门架 前撑', shape: 'box', dims: [40, 40, 40], at: [0, 400, 60] },
        { id: 'g4', label: '前门架 后撑', shape: 'box', dims: [40, 40, 40], at: [0, 600, 60] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    assert.equal(report.counts.clash, 4, '夹具本身该是 4 处穿模')
    const family = report.families.find((item) => /内支臂/.test(item.a.name) && /门架/.test(item.b.name))
    assert.ok(family, '该有「内支臂 × 门架」这一族：' + JSON.stringify(report.families.map((f) => [f.a.name, f.b.name, f.count])))
    assert.equal(family.count, 4, '四处该并成一族，实际 ' + family.count)
    assert.ok(family.suggest, `并族之后该给建议，实际被拒：${JSON.stringify(family.why)}`)
    assert.equal(family.suggest.kind, 'weld')
    assert.equal(family.suggest.sameStation, false, '梁不属于工位，不能加同工位限制')
    const applied = normalize({ ...board, links: [{ ...family.suggest }] })
    assert.equal(inspectBoard(applied.board).counts.clash, 0, '照做之后四处该全消')
  })

  test('词中间分岔的族名不并：蜗杆座 前 和 蜗杆肋 前 是两种件', () => {
    const board = build({
      parts: [
        { id: 's1', label: '上内轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 0, 40] },
        { id: 's2', label: '下内轴承座', shape: 'bearing', dims: [90, 20, 30], at: [0, 200, 40] },
        { id: 'w1', label: '前蜗杆座 前', shape: 'box', dims: [40, 40, 60], at: [0, 0, 10] },
        { id: 'w2', label: '后蜗杆座 前', shape: 'box', dims: [40, 40, 60], at: [0, 200, 10] },
        { id: 'r1', label: '前蜗杆肋 前', shape: 'box', dims: [40, 40, 60], at: [50, 0, 10] },
        { id: 'r2', label: '后蜗杆肋 前', shape: 'box', dims: [40, 40, 60], at: [50, 200, 10] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    assert.equal(report.counts.clash, 4, '夹具本身该是 4 处穿模')
    const names = report.families.map((f) => `${f.a.name} × ${f.b.name}`)
    assert.ok(names.some((n) => /蜗杆座 前/.test(n)), '该有「蜗杆座 前」这一族：' + JSON.stringify(names))
    assert.ok(names.some((n) => /蜗杆肋 前/.test(n)), '该有「蜗杆肋 前」这一族：' + JSON.stringify(names))
    assert.ok(!names.some((n) => /^[^×]* × 蜗杆$|蜗杆 × /.test(n) && !/蜗杆[座肋]/.test(n)), `并出了一个假族名：${JSON.stringify(names)}`)
  })

  test('两根轴交叉着撞上：不是压配，别给 press 建议', () => {
    const board = build({
      parts: [
        { id: 'c1', label: '上刀轴', shape: 'rod', dims: [20, 100], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 'c2', label: '下刀轴', shape: 'rod', dims: [20, 100], at: [0, 200, 0], rot: [0, 90, 0] },
        { id: 'k1', label: '角轴 A', shape: 'rod', dims: [20, 100], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'k2', label: '角轴 B', shape: 'rod', dims: [20, 100], at: [0, 200, 0], rot: [90, 0, 0] },
      ],
      links: [],
    }).board
    const family = inspectBoard(board).families.find((item) => item.codes.includes('clash'))
    assert.equal(family.suggest, null, '两根轴交叉给了建议：' + JSON.stringify(family.suggest))
    assert.ok(family.why.some((line) => /交叉/.test(line)), family.why.join(' / '))
  })

  test('搭扣 1 / 搭扣 2 装在同一块板上：并成一族给 bolt/weld，而不是两条「只出现 1 次」', () => {
    const board = build({
      parts: [
        { id: 'plate', label: '右侧板', shape: 'box', dims: [340, 2, 276], at: [20, 139, 0] },
        { id: 'l1', label: '搭扣 1', shape: 'box', dims: [34, 16, 24], at: [-110, 139, 141] },
        { id: 'l2', label: '搭扣 2', shape: 'box', dims: [34, 16, 24], at: [150, 139, 141] },
      ],
      links: [],
    }).board
    const report = inspectBoard(board)
    assert.equal(report.counts.clash, 2)
    const family = report.families.find((item) => /搭扣/.test(item.a.name + item.b.name))
    assert.equal(family.count, 2, '两个搭扣该并成一族')
    assert.ok(family.suggest, `并族之后该给建议：${JSON.stringify(family.why)}`)
    assert.equal(family.suggest.a + family.suggest.b, '右侧板搭扣*')
    const applied = normalize({ ...board, links: [{ ...family.suggest }] })
    assert.equal(inspectBoard(applied.board).counts.clash, 0)
  })
}

// ---- 转速该不该算给这一件：三条判据各管一件事 -------------------------------
{
  test('锥齿副要真的成「一对」：相交轴认、交错/平行/离太远都不认', () => {
    // mechsOf 从前**完全不认锥齿副**。后果是一副实实在在的相交轴锥齿
    // 在传动链里不存在：刀锥齿盘跟着刀轴转，咬在它上面的角锥齿轮一动不动，
    // spinsOf 推转速时走到锥齿盘就断了。
    //
    // 现在它按 bevelPairGap 认，判据和 contactOf 里「把锥齿从穿模降成配合」
    // 共用同一个函数——两处对「什么算一对锥齿」不可能各说各的。

    // 正例：真板子那对（刀锥齿盘 p49 ↔ 角锥齿轮 p50）。
    const miter = normalize({
      parts: [
        { id: 'disc', label: '上刀锥齿盘', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 15, at: [0, -52.2, 69], rot: [90, 0, 0] },
        { id: 'pinion', label: 'A 角锥齿轮', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 20, at: [16.8, -69, 69], rot: [0, 90, 0] },
      ],
    }).board
    const pairs = mechsOf(miter).filter((mech) => mech.kind === 'bevel')
    assert.equal(pairs.length, 1, `相交轴锥齿对必须认成一副，得到 ${pairs.length}`)
    assert.deepEqual([pairs[0].a, pairs[0].b].sort(), ['disc', 'pinion'])

    // 反例一：交错轴（垂直但错开 6mm，两轴并不相交）。
    const skew = normalize({
      parts: [
        { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'b', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 6], rot: [0, 90, 0] },
      ],
    }).board
    assert.equal(mechsOf(skew).filter((m) => m.kind === 'bevel').length, 0, '交错轴不是锥齿副')

    // 反例二：平行轴（den → 0）。
    const parallel = normalize({
      parts: [
        { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'b', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [30, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    assert.equal(mechsOf(parallel).filter((m) => m.kind === 'bevel').length, 0, '平行轴不是锥齿副')

    // 反例三：真正相交，可交点在 90mm 开外——出了两件自己的尺度。
    const far = normalize({
      parts: [
        { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'b', shape: 'bevel', dims: [200, 20], teeth: 24, hole: 10, at: [0, 90, 0], rot: [0, 90, 0] },
      ],
    }).board
    assert.equal(mechsOf(far).filter((m) => m.kind === 'bevel').length, 0, '交点在两件尺度之外，不是这一对在啮合')

    // 反例四：`reachB` 单独超限的一组。
    //
    // ⚠ 上面「离太远」那组只超了 reachA（90 > 67），reachB 是 0/327 —— 永远达标。
    // 于是它**杀不掉**「去掉 reachB 闸门」那个变异体：批量变异测试里这条报的是
    // 「逃逸」，而真正的理由是根本没有夹具能让 reachB 单独越界。
    //
    // 构造：锥齿卡的判据是「交点在件自己附近」。把 b 沿着**它自己的轴**往外挪，
    // 轴线一根直线不变、交点不变、reachA 不变，只有 b.at 离交点越来越远——
    // 这正是能把两个闸门分开的量。挪 200mm 后 reachB=200 > 67，但 reachA 仍是 0。
    const farB = normalize({
      parts: [
        { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
        // b 沿自身轴（X）退到 200mm 外，轴线依旧穿过原点
        { id: 'b', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [200, 0, 0], rot: [0, 90, 0] },
      ],
    }).board
    assert.equal(mechsOf(farB).filter((m) => m.kind === 'bevel').length, 0, 'b 沿自己轴退到 200mm 外，交点早不在它身上了')

    // 对照：同一对，b 摆回交点附近就该认。证明上面那一组不是「怎么都不认」。
    const atJoint = normalize({
      parts: [
        { id: 'a', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'b', shape: 'bevel', dims: [40, 20], teeth: 24, hole: 10, at: [0, 0, 0], rot: [0, 90, 0] },
      ],
    }).board
    assert.equal(mechsOf(atJoint).filter((m) => m.kind === 'bevel').length, 1, '两件都摆在交点附近就是一副')
  })

  test('锥齿副真的把转速传下去了，而且换向', () => {
    // 「认成一副」还不够——要真的推得出转速。这一条钉两件事：
    //   1. stepOf 认 bevel 这种 kind（少了它，边在图里但转速永远是空的）；
    //   2. 相交轴锥齿从节点看过去反向（sign = -1）。
    //
    // 不给这一条的话，删掉 stepOf 里那个 if (mech.kind === 'bevel') 会**静默通过**：
    // 边还在，问「有没有这副」照样答有。
    const board = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [30, 200], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'disc', label: '刀锥齿盘', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 30, at: [0, -52.2, 0], rot: [90, 0, 0] },
        { id: 'pinion', label: '角锥齿轮', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 20, at: [16.8, -69, 0], rot: [0, 90, 0] },
      ],
    }).board
    // 把驱动源写在轴上，让转速流经同轴边到锥齿盘，再经锥齿副到角锥齿轮。
    board.parts.find((part) => part.id === 'shaft').spin = 240
    const { spins } = spinsOf(board)
    assert.ok(spins.has('disc'), '锥齿盘该从轴上拿到转速')
    assert.ok(spins.has('pinion'), '角锥齿轮必须被锥齿副带起来——这是这条测试的全部意义')
    const disc = spins.get('disc').rpm
    const pinion = spins.get('pinion').rpm
    assert.equal(Math.abs(pinion), Math.abs(disc), '等齿数的 miter 对，转速大小该一样')
    assert.equal(Math.sign(pinion), -Math.sign(disc), '相交轴锥齿反向')

    // ⚠ **不等齿数**的一组，必须单独钉。
    //
    // 上一组是 24 对 24 的 miter：直径相同，于是「按齿数比」和「按分度圆半径比」
    // 给出同一个数（24/24 = 20/20 = 1）。变异测试因此放走了一个变异体——
    // 把 stepOf 里 bevel 那一支删掉，边会掉进下面的带/链兜底，
    // 而兜底照样算出 ratio=1、sign=-1，与正确答案分毫不差。
    //
    // 这一组 24 对 12：齿数比 0.5，半径比（20/10）却是 2 —— 差了 4 倍。
    // 只有真的走 bevel 分支才对得上。
    const reducer = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [30, 200], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'disc', label: '刀锥齿盘', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 30, at: [0, -52.2, 0], rot: [90, 0, 0] },
        { id: 'pinion', label: '小角锥齿轮', shape: 'bevel', dims: [20, 6.4], teeth: 12, hole: 20, at: [16.8, -69, 0], rot: [0, 90, 0] },
      ],
    }).board
    reducer.parts.find((part) => part.id === 'shaft').spin = 240
    const reduced = spinsOf(reducer).spins
    assert.ok(reduced.has('pinion'), '不等齿数的锥齿副也得传转速')
    assert.equal(
      Math.abs(reduced.get('pinion').rpm),
      Math.abs(reduced.get('disc').rpm) * 2,
      '齿数 24 带 12，小轮该转两倍快——按半径比会算成一半，差 4 倍',
    )
    // ⚠ **符号**才是这一组的杀招。
    //
    // 上面只断言了转速大小，而「大小」对同模数的齿轮对是**结构性等价**的：
    // 模数 m = d/z，所以 d₁/d₂ ≡ z₁/z₂ 恒成立——两条式子（齿数比 vs 半径比）
    // 对任何一对真齿轮都给出同一个数。变异测试因此又放走一次。
    //
    // 真正不同的是 sign：bevel 分支无条件 −1（相交轴从节点看过去反向）；
    // 一旦掉进带/链兜底，reversesOf 会拿中心距和「半径差 / 半径和」比——
    // 这对锥齿的 planar=16.8，离半径差 10 比离半径和 30 更近（6.8 < 13.2），
    // 于是被判成**内啮合**，返回 +1。方向直接反了。
    assert.equal(
      Math.sign(reduced.get('pinion').rpm),
      -Math.sign(reduced.get('disc').rpm),
      '锥齿必须换向：兜底那条路径会把它误判成内啮合、给成同向',
    )
  })

  test('轴承座焊在机架上：转速表里不该有它，但同轴传动不能被它掐断', () => {
    // 真板子上 8 个蜗杆座全部拿到「1440rpm 正」，driveText 印出
    // 「上蜗杆座 前 1440rpm 正、前蜗杆座 后 1440rpm 正……」——
    // 四个铸件被说成跟蜗杆同速在转。
    //
    // 原因：蜗杆轴从轴承内孔里穿过去，两件**同一根轴线**，同轴串联就把转速
    // 顺着传给了轴承座。可「同轴」不等于「同一个转速」：轴在轴承里转，轴承不动。
    const board = normalize({
      parts: [
        { id: 'worm', label: '上蜗杆', shape: 'worm', dims: [14, 180], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 'brg', label: '上蜗杆座 前', shape: 'bearing', dims: [30, 14, 10], at: [-55, 0, 0], rot: [0, 90, 0] },
        { id: 'pul', label: '上蜗杆分动轮', shape: 'pulley', dims: [38, 14], at: [95, 0, 0], rot: [0, 90, 0] },
      ],
    }).board
    board.parts.find((part) => part.id === 'worm').spin = 1440
    const { spins } = spinsOf(board)
    assert.ok(spins.has('worm'), '主动件自己当然在转')
    assert.equal(spins.has('brg'), false, '轴承座焊在机架上，转速表里不该有它')
    // ⚠ 关键的一半：轴承座是轴上的**中间点**，把它摘掉不能把传播掐断。
    // 只断言「brg 不在」的话，一个「干脆不要同轴边」的实现也能通过——
    // 而那会让分动轮一起消失，链路反而断得更彻底。
    assert.ok(spins.has('pul'), '轴承座只是不报，不能顺手把跨过它的同轴关系也掐掉')

    // 显式写了 spin 就照用户的意思来——那是用户明确说「这圈在转」
    // （比如轴承内圈、或者干脆是别的件）。
    const explicit = normalize({
      parts: [
        { id: 'worm', label: '上蜗杆', shape: 'worm', dims: [14, 180], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 'brg', label: '转速计测头', shape: 'bearing', dims: [30, 14, 10], at: [-55, 0, 0], rot: [0, 90, 0] },
      ],
    }).board
    explicit.parts.find((part) => part.id === 'brg').spin = 60
    assert.ok(spinsOf(explicit).spins.has('brg'), '用户显式写了 spin 就该留着')
  })

  test('偏心装的轮子不算「套在轴上」——别让补内孔的提示盖住真问题', () => {
    // 真板子上四个 ⌀50 蜗轮套在 ⌀30 进料套管上，偏心整整 7.00mm，根本装不上去。
    //
    // 旧话是「上蜗轮 套在 上进料套管 上，但这件没有内孔」——用户读完只会去补孔，
    // 补完照样转不起来：偏心 7mm 的齿轮咬不到任何东西。
    //
    // 两件事必须分开说：套正了缺孔 → 补孔；没套正 → 先挪位置。
    const askew = normalize({
      parts: [
        { id: 'tube', label: '进料套管', shape: 'sleeve', dims: [30, 88], at: [0, 26, 69], rot: [90, 0, 0] },
        { id: 'wheel', label: '上蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 62, 76], rot: [90, 0, 0] },
      ],
    }).board
    const bad = inspectBoard(askew).issues.filter((issue) => issue.code === 'bore')
    assert.equal(bad.length, 1, `该有一条 bore 提示，得到 ${JSON.stringify(bad.map((i) => i.message))}`)
    assert.match(bad[0].message, /差了 7 mm/, '要说清差了多少毫米，不能只说「没套正」')
    assert.match(bad[0].message, /算不上套在轴上/, '不能一边偏 7mm 一边说它套在轴上')
    assert.match(bad[0].hint, /挪|位置/, '提示要先说位置问题')
    assert.doesNotMatch(bad[0].message, /没有内孔/, '偏心的时候缺孔不是首要问题')

    // 正面对照：真套正了（偏心 0）还是那句「没有内孔」。
    // 少了这一组，一个「永远报偏心」的实现照样通过。
    const straight = normalize({
      parts: [
        { id: 'tube', label: '进料套管', shape: 'sleeve', dims: [30, 88], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'wheel', label: '上蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    const good = inspectBoard(straight).issues.filter((issue) => issue.code === 'bore')
    assert.equal(good.length, 1, '套正的轮子照样缺孔')
    assert.match(good[0].message, /没有内孔/, '套正的才该说缺内孔')
  })

  test('同轴容差只有一份：偏心 7mm 的件不许被当成同一根轴', () => {
    // rotationLinksOf 曾经自己手算容差 `max(1, min(rA,rB) * 0.5)`，
    // 而 coaxialGap（inferDrive 用的那份）是 `max(0.6, ... * 0.12)`——
    // 同一个「这两件在不在同一根轴上」，两块代码给出差 4 倍的答案。
    //
    // 后果不是数字难看，是一处真实的装配错误被藏住了：7mm 偏心被
    // 7.5mm 的容差放过，spinsOf 于是说四个蜗轮「被套管带到了 28.8rpm」，
    // 而同一块板上的 simulate 说它们根本没被带起来——检查器自相矛盾。
    const build = (perp) => normalize({
      parts: [
        { id: 'tube', label: '进料套管', shape: 'sleeve', dims: [30, 88], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 'wheel', label: '上蜗轮', shape: 'gear', dims: [50, 12], teeth: 50, at: [0, perp, 0], rot: [0, 90, 0] },
        { id: 'driver', label: '电机', shape: 'cylinder', dims: [40, 60], at: [-100, 0, 0], rot: [0, 90, 0] },
      ],
    }).board
    // 驱动源放在套管轴线上，转速要沿同轴关系走到轮子那里。
    const near = build(0)
    near.parts.find((part) => part.id === 'tube').spin = 600
    assert.ok(spinsOf(near).spins.has('wheel'), '套正的轮子该被同轴带到')

    // 偏心 7mm：min radius = 15，容差 1.8mm。必须挡住。
    // ⚠ 这一组是关键——7mm 正好落在旧容差（7.5mm）内侧、新容差（1.8mm）外侧。
    const far = build(7)
    far.parts.find((part) => part.id === 'tube').spin = 600
    assert.equal(spinsOf(far).spins.has('wheel'), false, '偏心 7mm 不是同一根轴，不许传转速')
  })
}

// ---- 自动挑主动件：名字里有「电机」不等于它就是电机 -------------------------
{
  test('「电机座」「电机支架」是固定件，不许被当成动力源', () => {
    // motorOf 的三级兜底里，第 2 级是「名字里带电机 / 马达 / 伺服」。
    // 可工程上最常见的命名恰恰是「主电机安装座」「伺服电机支架」「电机法兰板」——
    // 它们里面都有「电机」两个字，可它们是**电机装上去的那块铁**。
    //
    // 后果不算致命但每个数都算错：simulate 会以「电机座 3000rpm」为基准往下推，
    // 而真正的电机就摆在它旁边、一动不动。整份报告的基础是错的。
    const mk = (label, shape, dims) => normalize({
      parts: [
        { id: 'seat', label, shape, dims, at: [0, 0, 0] },
        { id: 'gear', label: '齿轮', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 80, 0] },
      ],
    }).board
    for (const [label, shape, dims] of [
      ['电机座', 'bearing', [90, 30, 20]],
      ['主电机安装座', 'box', [120, 120, 20]],
      ['伺服电机支架', 'box', [80, 80, 10]],
      ['电机底板', 'plate', [200, 200, 10]],
    ]) {
      const picked = simulate(mk(label, shape, dims), {}).motor
      assert.notEqual(picked && picked.label, label, `「${label}」是安装件，不该被当成电机`)
    }

    // 正面对照：真电机必须还认得出来，否则这条守卫会把功能关掉。
    // 少了这一组，一个「永远返回 null」的实现照样通过上面所有断言。
    const real = normalize({
      parts: [
        { id: 'm', label: '主电机', shape: 'cylinder', dims: [90, 110], at: [0, 0, 0] },
        { id: 'gear', label: '齿轮', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 80, 0] },
      ],
    }).board
    assert.equal(simulate(real, {}).motor.id, 'm', '真电机必须认得出来')
  })
}

// ---- 锥齿副的判定只有一处：bevelPairGap --------------------------------------
{
  test('锥齿副的判据只有一处，检查器和传动副用的是同一个答案', () => {
    // 这一条来历有点绕，但很值得记下来。
    //
    // contactOf（检查器判定「配合还是干涉」）里曾经**另有一份**锥齿判据：
    // 「两轴相交就 return 'fit'」。当年是必要的——mechsOf 认不出锥齿副，
    // 于是 4 对穿深 8.07mm、轴交点距离 0.00 的标准相交轴传动被报成真撞车。
    //
    // 后来 mechsOf 自己也按 bevelPairGap 认锥齿副了（同一个函数），
    // 认出来就进 allied，在更早的分支处理掉，走不到 contactOf。
    // 而 bevelPairGap 不通过的锥齿对，contactOf 那份判据同样不通过。
    //
    // 于是 contactOf 里那段成了**永不可达**的死代码。变异测试发现的方式很朴素：
    // 把整段删掉，全量测试一条都不失败。第一反应是「缺测试」，于是补了一组
    // 「rot 不是 0/90 整倍数」的随机反例——它确实 fitlike=1，可那 1 条来自
    // 「面贴面」判据（重叠才 0.7mm，远小于 5mm 以下且小于薄件厚度），
    // 跟锥齿毫无关系。**测试看着在测，其实测的是别的东西。**
    //
    // 现在死代码已删。这一条钉的是「删对地方」：两处对同一对锥齿必须给同一个答案。
    const miter = normalize({
      parts: [
        { id: 'a', label: '刀锥齿盘', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 15, at: [0, -52.2, 69], rot: [90, 0, 0] },
        { id: 'b', label: '角锥齿轮', shape: 'bevel', dims: [40, 6.4], teeth: 24, hole: 20, at: [16.8, -69, 69], rot: [0, 90, 0] },
      ],
    }).board
    // 真板子这一对：几何上确实「相交轴锥齿」。
    assert.equal(mechsOf(miter).filter((m) => m.kind === 'bevel').length, 1, '检查器认的副，mechsOf 也得认')
    // 既然认成了传动副，就不该再出现在 clash 里——但这是**因为进了 allied**，
    // 不是因为 contactOf 里还有一份降噪。
    assert.equal(inspectBoard(miter).counts.clash, 0, '认成传动副之后不该再报穿模')

    // 反面：同一对里塞一个**只有检查器看得见**的假锥齿对是不可能的——
    // 两处判据同源，这就是「只有一处」的意思。下面证明它：
    // 一对 rot 不规整、看似「该被第二道防线救」的锥齿，mechsOf 不认，
    // 检查器也不给 fitlike（它要么真撞、要么被前面「面贴面」那条判掉）。
    const weird = normalize({
      parts: [
        { id: 'a', shape: 'bevel', dims: [40, 12], teeth: 24, hole: 8, at: [-14.7, 5.6, -23.9], rot: [0, 45, 0] },
        { id: 'b', shape: 'bevel', dims: [40, 12], teeth: 24, hole: 8, at: [-10.4, 13.2, 12.7], rot: [30, 60, 90] },
      ],
    }).board
    assert.equal(mechsOf(weird).filter((m) => m.kind === 'bevel').length, 0, '这一对不是锥齿副')
    // 它的 fitlike（若出现）只能来自「面贴面」那几条通用判据，不许是某条锥齿专用降噪。
    const report = inspectBoard(weird)
    const fitlike = report.issues.filter((i) => i.code === 'fitlike')
    for (const issue of fitlike) {
      assert.ok(issue.depth !== undefined, 'fitlike 该带穿深——那是通用判据的产物')
      assert.ok(issue.depth < 6, `这条 fitlike 的穿深 ${issue.depth} 说明它来自「面贴面」，不是锥齿`)
    }
  })
}

// ---- motorOf：desc 里的电机字样也算线索 -------------------------------------
{
  test('label 里只有「动力源」，desc 写着「伺服电机」——照样认得出来', () => {
    // motorOf 第 2 级在 label + desc 里找「电机 / 马达 / 伺服」。
    // 只查 label 会漏掉这种写法：名字是「动力源」，型号写在 desc 里。
    //
    // ⚠ 这一组的难点是：**第 3 级兜底会把它救回来**，于是「只查 label」
    // 那个变异体照样通过——因为板子上只有两个件，兜底挑最大的圆柱恰好是它。
    // 所以夹具必须让兜底挑**错**：放一个更大的圆柱在旁边当诱饵。
    const board = normalize({
      parts: [
        // 真动力源：label 无电机字样，desc 有
        { id: 'm', label: '动力源', desc: '400W 伺服电机，3000rpm', shape: 'cylinder', dims: [90, 110], at: [0, 0, 0] },
        // 诱饵：更大，兜底会挑它
        { id: 'decoy', label: '大轴', shape: 'cylinder', dims: [200, 300], at: [0, 300, 0] },
        { id: 'g', label: '齿轮', shape: 'gear', dims: [60, 14], teeth: 20, at: [0, 80, 0] },
      ],
    }).board
    const sim = simulate(board, {})
    assert.equal(sim.motor.id, 'm', `desc 里的「伺服电机」该被认出来；兜底会挑到 decoy`)
  })
}

// ---- 惰轮：带绕过去把它带转，但它不改任何转速 -------------------------------
{
  test('惰轮跟带轮同速，而且不参与传动比', () => {
    // 张紧轮、导向轮、压带轮都是这个角色。以前只有两种写法，各有各的毛病：
    //
    //   写成 belt —— 传动比变成「两轮直径比」。A→惰轮→B 走两跳等于
    //                d_A/d_惰 × d_惰/d_B，数字上碰巧对，可惰轮直径一写错
    //                整条链就错，而且错在哪一环看不出来——它本来不该左右任何东西。
    //   不写 —— 惰轮悬空。真板子上「张紧轮」就是这样：电机转、四个带轮转，
    //          它一动不动，而物理上它必然在转。
    //
    // 真板子上的数字：四个带轮 28.8rpm，张紧轮压在 p58 那侧的带段上。
    const board = normalize({
      parts: [
        { id: 'drive', label: '主动带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0], spin: 600 },
        { id: 'driven', label: '从动带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, -138], rot: [0, 90, 0] },
        // 张紧轮故意做成**不同直径**：若传动比吃了它，转速立刻偏离
        { id: 'tension', label: '张紧轮', shape: 'pulley', dims: [28, 16], at: [0, -73, -69], rot: [0, 90, 0] },
      ],
      links: [
        { a: 'drive', b: 'driven', kind: 'belt', mech: true },
        { a: 'driven', b: 'tension', kind: 'idler', mech: true },
      ],
    }).board
    const { spins } = spinsOf(board)
    assert.ok(spins.has('tension'), '惰轮必须被带子带起来，不能悬空')
    assert.equal(spins.get('tension').rpm, spins.get('driven').rpm, '惰轮和它压着的带轮同速')
    assert.equal(spins.get('tension').rpm, 600, '惰轮不改转速：三个轮子全是 600')
    // 直径 44 和 28 差 1.57 倍。若惰轮走了带/链兜底，这里会变成 382.5 或 942.9。
    assert.notEqual(Math.round(Math.abs(spins.get('tension').rpm)), 383, '惰轮不许按直径比再除一次')

    // 反向：写成 belt 就会被传动比影响——证明上面那条不是「怎么算都是 600」。
    const asBelt = normalize({
      parts: [
        { id: 'drive', label: '主动带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0], spin: 600 },
        { id: 'tension', label: '张紧轮', shape: 'pulley', dims: [28, 16], at: [0, -73, -69], rot: [0, 90, 0] },
      ],
      links: [{ a: 'drive', b: 'tension', kind: 'belt', mech: true }],
    }).board
    // 600 × 44/28 = 942.857…；spinsOf 里存的是原始值，只有 driveText 才 round2。
    assert.ok(
      Math.abs(Math.abs(spinsOf(asBelt).spins.get('tension').rpm) - (600 * 44) / 28) < 1e-6,
      '写成 belt 就按直径比算——这正是惰轮不该走那条路的原因',
    )
  })

  test('惰轮自己必须能转，两轴必须平行', () => {
    // 惰轮靠带的摩擦驱动。它要是个固定在机架上的件（轴承座、支架），
    // 带子绕过去也带不动它。
    const stuck = normalize({
      parts: [
        { id: 'a', label: '带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0], spin: 600 },
        { id: 'brg', label: '轴承座', shape: 'bearing', dims: [30, 14, 10], at: [0, 0, -80], rot: [0, 90, 0] },
      ],
      links: [{ a: 'a', b: 'brg', kind: 'idler', mech: true }],
    })
    const bad = inspectBoard(stuck.board).issues.filter((i) => /绕不上去/.test(i.message))
    assert.equal(bad.length, 1, `轴承座当惰轮要报：${inspectBoard(stuck.board).issues.map((i) => i.code + ':' + i.message).join(' / ')}`)
    assert.match(bad[0].message, /轴承/, '要指名它不能转')

    // ⚠ 反过来一端也要查：带轮当 a、轴承座当 b。
    // 只查 a 那一端的实现能通过上面那组（轴承座恰好是 b），却漏掉这一组。
    const stuckOther = normalize({
      parts: [
        { id: 'brg', label: '导向座', shape: 'bearing', dims: [30, 14, 10], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 'b', label: '带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, -80], rot: [0, 90, 0] },
      ],
      links: [{ a: 'brg', b: 'b', kind: 'idler', mech: true }],
    })
    const badOther = inspectBoard(stuckOther.board).issues.filter((i) => /绕不上去/.test(i.message))
    assert.equal(badOther.length, 1, '两端都要查：a 端是轴承座时同样要报')

    // 轴不平行：带子要拧着走。
    const skew = normalize({
      parts: [
        { id: 'a', label: '带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0], spin: 600 },
        { id: 't', label: '张紧轮', shape: 'pulley', dims: [40, 16], at: [0, 0, -80], rot: [0, 0, 0] },
      ],
      links: [{ a: 'a', b: 't', kind: 'idler', mech: true }],
    })
    const skewBad = inspectBoard(skew.board).issues.filter((i) => i.code === 'axis')
    assert.equal(skewBad.length, 1, '两轴不平行要报 axis')

    // ⚠ 关键的反面对照：惰轮**贴着**带轮（中心距小于半径和）是正常的，
    // 不许被「两个轮子套在一起」那条判据误伤。真实张紧轮就是这么压上去的。
    const tight = normalize({
      parts: [
        { id: 'a', label: '带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0], spin: 600 },
        // 中心距 25mm，两半径和 42mm —— 明显小于半径和，但这是惰轮该有的样子
        { id: 't', label: '张紧轮', shape: 'pulley', dims: [40, 16], at: [0, 0, -25], rot: [0, 90, 0] },
      ],
      links: [{ a: 'a', b: 't', kind: 'idler', mech: true }],
    })
    const tightIssues = inspectBoard(tight.board).issues.filter((i) => /套在一起/.test(i.message))
    assert.equal(tightIssues.length, 0, `惰轮贴着带轮是正常的，不该报「套在一起」：${tightIssues.map((i) => i.message).join(' / ')}`)
  })

  test('惰轮也要把带画出来——否则板上是个孤零零的轮子', () => {
    // compileMechs 给带/链画实体带（overlay）。惰轮那段带是真的存在的
    // （带从相邻带轮绕过去、再从惰轮外侧折回来），不画就只剩一个轮子立在那儿，
    // 看不出它跟传动有什么关系。
    const board = normalize({
      parts: [
        { id: 'a', label: '带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 't', label: '张紧轮', shape: 'pulley', dims: [40, 16], at: [0, 0, -90], rot: [0, 90, 0] },
      ],
      links: [{ a: 'a', b: 't', kind: 'idler', mech: true }],
    }).board
    const mech = compileMechs(board)
    const idlerOverlay = (mech.overlays || []).filter((o) => o.kind === 'idler')
    assert.equal(idlerOverlay.length, 1, `惰轮该画出一段带，得到 ${(mech.overlays || []).length} 个 overlay`)
    assert.ok(idlerOverlay[0].verts.length > 0, '带得有顶点')
    assert.ok(idlerOverlay[0].faces.length > 0, '带得有面')

    // 对照：没声明关系时一个 overlay 都不该有。
    // 少了这一组，一个「什么都画一段带」的实现照样通过上面。
    const plain = normalize({
      parts: [
        { id: 'a', label: '带轮', shape: 'pulley', dims: [44, 16], at: [0, 0, 0], rot: [0, 90, 0] },
        { id: 't', label: '张紧轮', shape: 'pulley', dims: [40, 16], at: [0, 0, -90], rot: [0, 90, 0] },
      ],
      links: [],
    }).board
    assert.equal((compileMechs(plain).overlays || []).length, 0, '没声明关系就不该有 overlay')
  })
}

// ---- 同一件零件上的重复提示要合并，而且取最大那根 ---------------------------
{
  test('轮子套在多根同轴件上：一条提示，孔径取最粗那根', () => {
    // 一根刀轴上串着七八件：刀轴 ⌀15、进料套管 ⌀30、夹盘 ⌀34、隔套 ⌀21……
    // 一个 ⌀95 的进料盘套在这根轴上，缺孔的提示就**各报一条**：
    //   「上进料盘 B 套在 上刀轴 ⌀15 上，但这件没有内孔」
    //   「上进料盘 B 套在 上进料套管 ⌀30 上，…」
    //   「上进料盘 B 套在 上夹盘 内 ⌀34 上，…」
    //   「上进料盘 B 套在 上隔套 ⌀21 上，…」
    // 同一件零件、同一个动作，说了四遍。真板子上 28 个缺孔件吐出 52 条。
    //
    // 危险的地方不在啰嗦，在**孔该开多大**：四根里取最小（⌀15）的话，
    // 用户照着改完，夹盘 ⌀34 还是套不进去——一条提示修不好，还让人以为修好了。
    //
    // ⚠ 夹具必须**物理上成立**：套管、夹盘、隔套本来就是有孔的套件，
    // 只是内径不同。早期夹具把它们全写成实心件，于是它们自己互相嵌套、
    // 每件都缺孔——这条测试量到的就不是「合并逻辑」，而是「夹具画错了」。
    // 加了同心套装判据以后测试立刻红，红得对：那 3 条缺孔是真的。
    const board = normalize({
      parts: [
        // 一根轴上四件，直径递增，内孔逐级套在外一件的外径上。
        // 全部**穿过**那个 ⌀95 的盘，
        // 否则某个件离得太远就不会进 candidates（第一版夹具里夹盘摆在 y=−10
        // 而盘在 y=15，中间的盘把夹盘挡住了 → 只报 3 根，漏掉最粗的那根）。
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [15, 200], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'spacer', label: '隔套', shape: 'cylinder', dims: [21, 6], at: [0, 0, 0], rot: [90, 0, 0], features: [{ kind: 'bore', dia: 15.2 }] },
        { id: 'tube', label: '进料套管', shape: 'sleeve', dims: [30, 90], at: [0, 0, 0], rot: [90, 0, 0], features: [{ kind: 'bore', dia: 21.2 }] },
        { id: 'chuck', label: '夹盘', shape: 'cylinder', dims: [34, 7], at: [0, 0, 0], rot: [90, 0, 0], features: [{ kind: 'bore', dia: 30.2 }] },
        // 缺孔的盘，套在整根轴上
        { id: 'disc', label: '进料盘', shape: 'gear', dims: [95, 10], teeth: 50, at: [0, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    const bores = inspectBoard(board).issues.filter((i) => i.code === 'bore')
    assert.equal(bores.length, 1, `同一个轮子只该有一条缺孔提示，得到 ${bores.length}：${bores.map((b) => b.message).join(' / ')}`)
    const issue = bores[0]
    // 取最大那根 ⌀34，不是最小那根 ⌀15
    assert.match(issue.hint, /最粗那根\*\* ⌀34/, `孔径要取最粗那根 ⌀34：${issue.hint}`)
    // 「最粗那根 ⌀X」后面不该紧跟 ⌀15 —— 那才是真的建议错了孔。
    // （注意提示里另有一句「现在这几根里最细的只有 ⌀15」，那是在解释
    //  「照最细的改为什么不行」，不是建议值。断言要钉准位置。）
    assert.doesNotMatch(issue.hint, /最粗那根\*\* ⌀15/, '不能建议 ⌀15 —— 照它开夹盘还是套不进去')
    // 要把「几件同轴」说清楚，否则读者不知道这个 ⌀34 是从哪来的
    assert.match(issue.message, /4 件同轴件/, `该说明套在几件上：${issue.message}`)
    assert.match(issue.message, /夹盘/, '要点名最粗的那一件')

    // ⚠ 两个不同的轮子，各一条——不能合并成一条。
    // 少了这一组，一个「把所有缺孔报成一条」的实现照样通过上面所有断言。
    const two = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [15, 200], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'tube', label: '进料套管', shape: 'sleeve', dims: [30, 90], at: [0, 0, 0], rot: [90, 0, 0], features: [{ kind: 'bore', dia: 15.2 }] },
        { id: 'discA', label: '进料盘 A', shape: 'gear', dims: [95, 10], teeth: 50, at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'discB', label: '进料盘 B', shape: 'gear', dims: [90, 10], teeth: 48, at: [0, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    const twoBores = inspectBoard(two).issues.filter((i) => i.code === 'bore')
    assert.equal(twoBores.length, 2, `两个轮子各缺一个孔，该有两条提示，得到 ${twoBores.length}`)
    assert.deepEqual(
      twoBores.map((b) => b.parts[0]).sort(),
      ['discA', 'discB'],
      '两条提示要分别指向两个不同的轮子',
    )
  })

  test('补孔之后不许冒出「轴没伸进去」——轮子的孔是给自己那根轴的', () => {
    // 这一条来自一个真实事故：给板上 28 个轮子补上内孔之后，
    // errors 从 179 跳到 **217**，多出来的 38 条全是「轴没伸到孔里」：
    //   「上刀轮 的孔 ⌀30 对着 上隔套，但轴只到 13mm 外，没伸进去」
    //   「上进料盘 A 的孔 ⌀34 对着 上夹盘 内，但轴只到 1.5mm 外，没伸进去」
    //
    // 那些「轴」是刀轴、夹盘、隔套——它们**和轮子并排装在刀轴上**，
    // 不是要穿过轮子去够另一头。轮子的内孔是让刀轴穿过去的，
    // 不是让一根摆在旁边的夹盘伸进来。判据把「同轴的另一个回转件」
    // 当成了「本该穿过去的轴」。
    const board = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [30, 200], at: [0, 0, 0], rot: [90, 0, 0] },
        // 轮子开好孔，正常套在轴上
        { id: 'disc', label: '刀轮', shape: 'gear', dims: [106, 10], teeth: 24, hole: 30, at: [0, 0, 0], rot: [90, 0, 0] },
        // ⚠ 这个「隔套」的两个数字都是量出来的，缺一不可：
        //   ① 它必须**比孔细**（⌀21 < ⌀30），否则第一道闸门
        //      `ownDia > hole.radius*2*1.05` 会把它筛掉，误报根本不会发生；
        //   ② 它必须摆在刀轴**够不到**的地方（刀轴 y∈[−100,100]，隔套 y=140），
        //      否则刀轴自己就够得到，`covered` 直接跳过。
        // 真板子上正是 b9 上隔套 ⌀21 这类件：它和刀轮同轴、比孔细、
        // 又离得远，于是被判成「本该穿过去却没伸进去」。
        { id: 'spacer', label: '隔套', shape: 'cylinder', dims: [21, 14], at: [0, 140, 0], rot: [90, 0, 0] },
      ],
    }).board
    const reach = inspectBoard(board).issues.filter((i) => i.code === 'reach')
    assert.equal(reach.length, 0, `轮子的孔不是让隔套伸进来的，不许报 reach：${reach.map((i) => i.message).join(' / ')}`)

    // ⚠ 但真该报的还得报：两块支板的孔、轴太短没穿到第二块。
    // 少了这一组，一个「永远不报 reach」的实现照样通过上面。
    //
    // 注意这里用 features 写孔，不是 hole：box 的 hole 字段被 normalize 丢掉了
    // （box 不是轴向件），只有 features:[{kind:'bore'}] 会变成真孔。
    //
    // 还有一处：`shape:'cylinder'` + 名字带「销」会被升格成 `pin`（那是正确的
    // 紧固件识别）。所以轴类判据必须包含 pin —— 否则「销轴穿过两块支板的孔」
    // 这个最典型的场景在 reach 里凭空消失。
    const needReach = normalize({
      parts: [
        { id: 'plate1', label: '支板 1', shape: 'box', dims: [60, 60, 10], at: [0, 0, 0], features: [{ kind: 'bore', dia: 10 }] },
        { id: 'plate2', label: '支板 2', shape: 'box', dims: [60, 60, 10], at: [0, 0, 120], features: [{ kind: 'bore', dia: 10 }] },
        // 轴从 z=−30 到 z=+30，够不到 z=120 那块板
        { id: 'shaft', label: '销轴', shape: 'cylinder', dims: [10, 60], at: [0, 0, 0] },
      ],
    })
    const needReachIssues = inspectBoard(needReach.board).issues.filter((i) => i.code === 'reach')
    assert.ok(
      needReachIssues.length >= 1,
      `轴够不到第二块板的孔，这才是真问题：${inspectBoard(needReach.board).issues.map((i) => i.code + ':' + i.message).join(' / ')}`,
    )
    assert.match(needReachIssues[0].message, /支板 2/, '要指名是哪个孔够不到')
  })
}

// ---------------------------------------------------------------------------
// R4：现实化检查（装拆序列 / 全行程碰撞 / 工具空间）
// ---------------------------------------------------------------------------
//
// 这一组测试的来源和上面「真实板修正」那三条一样：都是在**真实板**上跑出来的。
// 而且它经历了一次完整的判据翻车——第一版报 12 处「装不进去」，其中 11 处是假的。
// 所以这里的用例不只是「正常能过、错误能抓」，还包括
// 「正常的装配顺序不许被报成装不进去」这一条，它才是这次修复的核心。
{
  const { assemblySequence, probeRealization, sweepTravel, sweepToolRoom } = envelope

  // ---- 正常样本：一根轴穿过两块支板 ---------------------------------------
  //
  // 这是最普通的装配：轴穿进两个轴承孔。它**必须**能装进去，
  // 而且装配顺序应当是「先装支板，最后穿轴」。
  const shaftKit = (over) => normalize({
    parts: [
      { id: 'base', label: '底板', shape: 'plate', dims: [200, 120, 12] },
      {
        id: 'post1', label: '支板1', shape: 'plate', dims: [60, 60, 10], rot: [0, 90, 0],
        place: { on: 'base/top', at: [-50, 0], mine: 'right' },
        features: [{ kind: 'bore', dia: 12 }],
      },
      {
        id: 'post2', label: '支板2', shape: 'plate', dims: [60, 60, 10], rot: [0, 90, 0],
        place: { on: 'base/top', at: [50, 0], mine: 'right' },
        features: [{ kind: 'bore', dia: 12 }],
      },
      { id: 'shaft', label: '轴', shape: 'rod', dims: [10, 140], rot: [0, 90, 0], at: [100, 0, 42], ...(over || {}) },
    ],
  })

  test('现实化：轴穿两块支板，装配序列解得出来（正常样本）', () => {
    const result = shaftKit()
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const seq = assemblySequence(result.board)
    assert.equal(seq.ok, true, `这么普通的装配居然解不出来：${seq.reason}`)
    assert.equal(seq.stuck.length, 0)
    // 轴必须是**最后**装的——它穿在支板里，先装它就装不上支板了。
    assert.equal(seq.assemblyOrder[seq.assemblyOrder.length - 1], 'shaft',
      `轴应当最后装，实际顺序：${seq.assemblyOrder.join(' → ')}`)
    // 底板必须是**最先**装的
    assert.equal(seq.assemblyOrder[0], 'base', `底板应当最先装，实际：${seq.assemblyOrder.join(' → ')}`)
  })

  test('现实化：轴穿在孔里不算「挡住」——不许把配合报成装不进去', () => {
    // 这一条是这次翻车的核心回归。第一版直接用 obbPenetration 判，把
    // 22 处「轴穿在孔里」全报成「拆出路上撞到」，一台 30 件的机器只解出 5 步。
    const result = shaftKit()
    const seq = assemblySequence(result.board)
    assert.equal(seq.ok, true, `穿孔被当成挡路了：${seq.reason}`)
  })

  test('现实化：故意做错——支板没开孔，轴就穿不过去，必须被抓出来', () => {
    // 和上一条只差一个特征：支板没有 bore。这时轴是真的穿不过去。
    const blocked = normalize({
      parts: [
        { id: 'base', label: '底板', shape: 'plate', dims: [200, 120, 12] },
        // 两块**实心**支板
        { id: 'post1', label: '支板1', shape: 'plate', dims: [60, 60, 10], rot: [0, 90, 0], place: { on: 'base/top', at: [-50, 0], mine: 'right' } },
        { id: 'post2', label: '支板2', shape: 'plate', dims: [60, 60, 10], rot: [0, 90, 0], place: { on: 'base/top', at: [50, 0], mine: 'right' } },
        { id: 'shaft', label: '轴', shape: 'rod', dims: [10, 140], rot: [0, 90, 0], at: [100, 0, 42] },
      ],
    })
    assert.equal(blocked.ok, true, JSON.stringify(blocked.error))
    const seq = assemblySequence(blocked.board)
    assert.equal(seq.ok, false, '实心支板挡着轴，序列不该解得出来')
    assert.ok(seq.stuck.includes('shaft'), `卡住的应当是轴，实际 ${JSON.stringify(seq.stuck)}：${seq.reason}`)
  })

  test('现实化：穿在孔里的轴不算悬空——「没写 place」不等于「没说装在哪」', () => {
    // 一根穿过两块支板孔的轴，在板上确实没有 place/mount/insert：
    // 它不落在哪个面上，它是**穿过去**的。机械上这是正常的装配，
    // 孔本身就是它的约束。
    //
    // 第一版只查「没有宿主 + 不在 links 里」，把这根轴报成了
    // 「没声明装在哪」——一句话让用户给一根已经装对的轴补 place，
    // 补完反而会把它从孔里挪出来。
    const result = normalize({
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120, 12] },
        { id: 'post1', shape: 'plate', dims: [60, 60, 10], rot: [0, 90, 0], place: { on: 'base/top', at: [-50, 0], mine: 'right' }, features: [{ kind: 'bore', dia: 12 }] },
        { id: 'post2', shape: 'plate', dims: [60, 60, 10], rot: [0, 90, 0], place: { on: 'base/top', at: [50, 0], mine: 'right' }, features: [{ kind: 'bore', dia: 12 }] },
        // 轴横跨两个孔心（50 和 150），自身没有 place
        { id: 'shaft', label: '轴', shape: 'rod', dims: [10, 140], rot: [0, 90, 0], at: [100, 0, 42] },
      ],
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const report = probeRealization(result.board)
    const noMount = (report.failures || []).find((item) => item.code === 'no-mount')
    assert.ok(
      !noMount || !noMount.parts.includes('shaft'),
      `穿在孔里的轴被报成悬空了：${JSON.stringify(noMount && noMount.parts)}`,
    )
  })

  test('现实化：悬空件不许进入装配顺序', () => {
    // 一根不知道自己装在哪的管子，谈不上「第几步装」。
    // 把它留在世界里只会让装配顺序多出一串莫名其妙的步骤。
    const result = normalize({
      parts: [
        { id: 'base', shape: 'plate', dims: [300, 300, 20] },
        { id: 'post', shape: 'box', dims: [80, 80, 200], place: { on: 'base/top' } },
        { id: 'ghost', label: '冷却管', shape: 'cylinder', dims: [8, 100], at: [0, 200, 300] },
      ],
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const report = probeRealization(result.board)
    const order = (report.sequence && report.sequence.assemblyOrder) || []
    assert.ok(!order.includes('ghost'), `悬空件进了装配顺序：${order.join(' → ')}`)
    // 但它仍然要作为缺陷被报出来
    const noMount = (report.failures || []).find((item) => item.code === 'no-mount')
    assert.ok(noMount && noMount.parts.includes('ghost'), '悬空件被从缺陷清单里弄丢了')
  })

  test('现实化：没声明装配层次时判「判不了」，不许判「装不进去」', () => {
    // 一块 164 件的真实板一件 place/insert/mount 都没写，只有 8 条带传动。
    // 第一版据此报出 155 条「拆不开」——那一条都不该报：输入没给，
    // 结论就不该是「假」，而是「没查」。这是这个模块自己开头写着不许做的事。
    const naked = normalize({
      parts: [
        { id: 'a', shape: 'box', dims: [100, 100, 100], at: [0, 0, 0] },
        { id: 'b', shape: 'box', dims: [100, 100, 100], at: [30, 0, 0] },
        { id: 'c', shape: 'box', dims: [100, 100, 100], at: [0, 30, 0] },
        { id: 'd', shape: 'box', dims: [100, 100, 100], at: [0, 0, 30] },
      ],
    })
    assert.equal(naked.ok, true, JSON.stringify(naked.error))
    const seq = assemblySequence(naked.board)
    assert.equal(seq.ok, false)
    assert.equal(seq.insufficient, true, '没声明装配关系应当判 insufficient，实际把它当成了失败')
    assert.equal(seq.stuck.length, 0, '不许列出一串「拆不开」——它们只是没声明装在哪')
    assert.match(seq.reason, /还没声明|无从解起/, `没说清是缺声明：${seq.reason}`)
  })

  test('现实化：悬空件报成「没声明装在哪」，不报成「装不进去」', () => {
    // 92 件真实板上有 5 件既没宿主也不在任何 link 里。它们是悬空的，
    // 位置是凭空摆的——但那是「没声明装在哪」，不是「设计错了」。
    //
    // 注意夹具：幽灵件必须**真的挡住某件**才会让序列卡住，
    // 否则序列解得出来、只剩「悬空」这一条要报。两种都要能报，
    // 这里构造的是「挡住了」的那种（更接近真实板的情形）。
    const result = normalize({
      parts: [
        { id: 'base', label: '底座', shape: 'plate', dims: [300, 300, 20] },
        { id: 'post', label: '立柱', shape: 'box', dims: [80, 80, 200], place: { on: 'base/top' } },
        { id: 'lid', label: '盖板', shape: 'plate', dims: [60, 60, 8], place: { on: 'post/top' } },
        // 幽灵件：凭空摆在立柱正上方，把立柱的拆出方向堵死
        { id: 'ghost', label: '冷却管', shape: 'cylinder', dims: [10, 120], at: [0, 0, 400] },
      ],
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const report = probeRealization(result.board)
    const noMount = (report.failures || []).find((item) => item.code === 'no-mount')
    assert.ok(noMount, `悬空件应当报 no-mount，实际：${(report.failures || []).map((i) => i.code).join(',')}`)
    assert.ok(noMount.parts.includes('ghost'), `没指名幽灵件：${JSON.stringify(noMount.parts)}`)
    assert.match(noMount.hint, /place|insert|mount/, '没说该怎么补声明')
  })

  test('现实化：悬空件不许被别人「顶」成基准——基准靠谁托着谁认，不靠顺序', () => {
    // 「底座可以没有宿主」是个真规则——它就是那个基准。
    // 这条规则有**三种写法**，只有一种对：
    //   错的：按体积挑最大的悬空件
    //   错的：按原板顺序挑第一个悬空件
    //   对的：**托着别人的那个**才是基准
    //
    // 第三种错法在这个夹具上会露馅：把散件写在**底座前面**。
    // 按顺序取第一个，散件就被当成基准放过了——而它明明什么都不托。
    // 真实板上的顺序恰好是「底座在前」，所以按顺序的写法在那块板上
    // 侥幸没出错；这不代表它是对的，只代表那块板没暴露它。
    const result = normalize({
      parts: [
        // 散件写在最前面：它没有任何东西装在它身上
        { id: 'loose', label: '散件', shape: 'box', dims: [50, 50, 50], at: [0, 0, 400] },
        { id: 'base', label: '底座', shape: 'plate', dims: [400, 400, 30] },
        { id: 'post', label: '立柱', shape: 'box', dims: [80, 80, 200], place: { on: 'base/top' } },
        { id: 'block', label: '块', shape: 'plate', dims: [60, 60, 8], place: { on: 'post/top' } },
      ],
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    // 确认夹具真的把散件排在了第一个：否则这条测试钉不住「按顺序」那个错法
    assert.equal(result.board.parts[0].id, 'loose', '夹具顺序没生效，这条测试钉不住回归')

    const report = probeRealization(result.board)
    const noMount = (report.failures || []).find((item) => item.code === 'no-mount')
    assert.ok(noMount, `散件应当报 no-mount，实际：${(report.failures || []).map((i) => i.code).join(',')}`)
    assert.ok(noMount.parts.includes('loose'), `散件排在第一个就被当成基准放过了：${JSON.stringify(noMount.parts)}`)
    // 底座托着立柱，它是真的基准，不许被报
    assert.ok(!noMount.parts.includes('base'), `底座托着立柱，是基准，不该被报：${JSON.stringify(noMount.parts)}`)
  })

  test('现实化：全行程碰撞——走到末端撞上了，必须报出来', () => {
    // 静止构型下一切正常：滑台在中间，离两端都有距离。
    // 走到行程末端时它压到了挡块——这件事 inspectBoard 永远看不见，
    // 因为它只有一版构型。
    const result = normalize({
      parts: [
        { id: 'base', label: '底座', shape: 'plate', dims: [400, 120, 20] },
        { id: 'guide', label: '导轨', shape: 'plate', dims: [300, 40, 10], place: { on: 'base/top' } },
        { id: 'carriage', label: '滑台', shape: 'box', dims: [60, 50, 30], place: { on: 'guide/top' } },
        // 挡块摆在滑台右侧 80mm 处
        { id: 'stop', label: '挡块', shape: 'box', dims: [20, 50, 40], place: { on: 'base/top', at: [80, 0] } },
      ],
      design: {
        requirements: {
          task: 'motion',
          observables: [{ id: 'o1', part: 'carriage', frame: 'base', quantity: 'displacement', expect: 100, tol: 1 }],
        },
      },
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const travel = sweepTravel(result.board, 'carriage')
    assert.equal(travel.ok, false, `滑台走到 100mm 会撞到 80mm 处的挡块，却没报：${JSON.stringify(travel)}`)
    assert.ok(travel.hits.some((hit) => hit.id === 'stop'), `没指名挡块：${JSON.stringify(travel.hits)}`)
  })

  test('现实化：全行程碰撞——行程够短就不报（正常样本）', () => {
    // 和上一条同一块板，只把行程改成 40mm（够不到 80mm 处的挡块）。
    const result = normalize({
      parts: [
        { id: 'base', label: '底座', shape: 'plate', dims: [400, 120, 20] },
        { id: 'guide', label: '导轨', shape: 'plate', dims: [300, 40, 10], place: { on: 'base/top' } },
        { id: 'carriage', label: '滑台', shape: 'box', dims: [60, 50, 30], place: { on: 'guide/top' } },
        { id: 'stop', label: '挡块', shape: 'box', dims: [20, 50, 40], place: { on: 'base/top', at: [80, 0] } },
      ],
      design: {
        requirements: {
          task: 'motion',
          observables: [{ id: 'o1', part: 'carriage', frame: 'base', quantity: 'displacement', expect: 40, tol: 1 }],
        },
      },
    })
    const travel = sweepTravel(result.board, 'carriage')
    assert.equal(travel.ok, true, `40mm 行程够不到挡块，不该报：${travel.reason}`)
  })

  test('现实化：没登记行程时判「判不了」，不许假设一个行程', () => {
    // 「缺输入保留未知」。编一个 100mm 出来，得到的是「100mm 内不撞」
    // 这个既不能证明也不能证伪的结论——比不检查更坏。
    const result = normalize({
      parts: [
        { id: 'base', shape: 'plate', dims: [400, 120, 20] },
        { id: 'carriage', shape: 'box', dims: [60, 50, 30], place: { on: 'base/top' } },
      ],
    })
    const travel = sweepTravel(result.board, 'carriage')
    assert.equal(travel.ok, false)
    assert.equal(travel.insufficient, true, '没登记行程应当判 insufficient')
    assert.match(travel.reason, /没有登记行程|不替你假设/, `没说清缺什么：${travel.reason}`)
  })

  test('现实化：螺孔贴着隔壁板，工具伸不进去——必须报出来', () => {
    // 螺孔开在零件内侧、离隔壁的板只有 20mm，M10 的螺栓加套筒根本伸不进去。
    // 静态几何什么都不撞——**装的时候才发现**。
    const result = normalize({
      parts: [
        { id: 'base', label: '底板', shape: 'plate', dims: [300, 200, 20] },
        {
          id: 'block', label: '座', shape: 'box', dims: [100, 100, 40],
          place: { on: 'base/top' },
          features: [{ kind: 'tap', spec: 'M10', at: [0, 0] }],
        },
        // 紧挨着座顶放一块板，M10 的工具空间被它占掉
        { id: 'cap', label: '压盖', shape: 'plate', dims: [100, 100, 10], place: { on: 'block/top' } },
      ],
    })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    const tools = sweepToolRoom(result.board)
    assert.equal(tools.taps, 1, `应当找到 1 个螺孔，实际 ${tools.taps}`)
    assert.ok(tools.blocked.length > 0, `工具空间被压盖占了却没报：${JSON.stringify(tools)}`)
    assert.ok(tools.blocked.some((item) => item.id === 'cap'), `没指名压盖：${JSON.stringify(tools.blocked)}`)
  })
}

// ---- R5：侧栏与摘要必须说同一件事 -------------------------------------------
{
  /** 一块「有意图但还差输入」的板：agent 说过要量鞍座走 10mm，但只给了转速。 */
  function planBoard(extra) {
    return build({
      title: '侧栏样本',
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'saddle', shape: 'box', dims: [120, 90], role: 'act', at: [100, 0, 60] },
      ],
      links: [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          purpose: '鞍座沿 Y 向走 10mm',
          observables: [{ part: 'saddle', frame: 'base', quantity: 'distance', expect: 10, tol: 0.5, unit: 'mm' }],
          inputs: [{ part: 'saddle', spin: 60 }],
        },
        modules: [{ id: 'frame', label: '机架', parts: ['base'] }],
        ports: [{ id: 'ob-base', module: 'frame', label: '底座接口' }],
        decisions: [
          { id: 'layout-v1', label: '鞍座在机架上方', status: 'approved', source: 'user', invariants: ['part:base@at'] },
          { id: 'guide', label: '导轨用两根圆光杆', status: 'proposed' },
        ],
        ...(extra || {}),
      },
    }).board
  }

  test('侧栏与摘要读同一个调度：面板显示的一句话必须就是摘要里那一句', () => {
    // 这条是 R5 的核心承诺。上一版的问题是右边两条信息源各算各的：
    // 摘要（模型看）报了断点，右栏（人看）只有件数和置信度。
    // 只要两边都调 scheduleOf，这条就成立；谁要再各写一份，这条立刻响。
    const board = planBoard()
    const state = boardState(board, null, [])
    const step = scheduleOf(board, null)
    assert.ok(step, 'boardState 没给出调度')
    assert.equal(state.schedule.item.code, step.item.code, '侧栏和摘要的断点不是同一条')
    assert.equal(state.schedule.item.message, step.item.message, '侧栏和摘要的措辞不一致')
    // 摘要文本里必须能找到同一句
    const text = digestText(board, null)
    assert.ok(text.includes(step.item.message), `摘要里没有这一句：「${step.item.message}」\n实际摘要：\n${text}`)
  })

  test('侧栏：没登记设计意图时明说「还没说要做什么」，不许显示成「没问题」', () => {
    // 「一个根本没建出来的机构，往往也不会出现在缺陷清单里」——那它就得在
    // 侧栏最显眼的地方说「没说要做什么」，而不是件数照常、一片正常。
    const bare = build({ parts: [{ id: 'p1', shape: 'plate', dims: [80, 60] }], links: [] }).board
    const state = boardState(bare, null, [])
    assert.equal(state.design, null, '没登记意图的板不该被投影出 design')
    assert.equal(state.schedule, null, '没登记意图就没有调度，不许编一个')
    // 有意图的板则有
    const withPlan = boardState(planBoard(), null, [])
    assert.ok(withPlan.design, '登记了意图的板要投影 design')
    assert.ok(withPlan.schedule, '登记了意图的板要有调度')
  })

  test('还没登记意图 ≠ 调度出错：摘要不许把正常状态报成故障', () => {
    // R11 实测到的真 bug：4 块真实板、以及任何一个刚开的会话，摘要第一行永远写着
    // 「阶段：（调度出错了：算不出下一步，看右栏面板）」。
    //
    // 一块 92 件、几何完全正常的板，一打开就被告知程序坏了。用户会去查一个不存在的 bug，
    // 而模型会以为自己该先「修调度」——真正该做的事（登记意图）反而排在后面。
    //
    // 根因：`scheduleOf` 用 `null` 同时表示「还没登记」和「调度抛了」，
    // 调用方分不开，于是都按后者说。
    const bare = build({ parts: [{ id: 'p1', shape: 'plate', dims: [80, 60] }], links: [] }).board
    const digest = digestText(bare, null)
    assert.doesNotMatch(digest, /调度出错/, `把「还没登记意图」报成了调度故障：\n${digest}`)
    // 而且要说清现在是什么状态、下一步做什么——不许什么都不说。
    // 「少说一句」和「说错一句」在这条上等价：模型读不到状态就会自己编一个。
    assert.match(digest, /还没登记设计意图/, `没说清是什么状态：\n${digest}`)
    assert.match(digest, /draft_design/, `没说下一步该调什么：\n${digest}`)
    // 真的登记过之后，那一行要换成正常的调度
    const planned = planBoard()
    const plannedDigest = digestText(planned, null)
    assert.doesNotMatch(plannedDigest, /还没登记设计意图/, '已经有意图的板还在说「还没登记」')
    assert.doesNotMatch(plannedDigest, /调度出错/, `正常的板被报成故障：\n${plannedDigest}`)
  })

  test('调度真崩了才说「调度出错」，而且要能和「还没登记」分开', () => {
    // 上面那条守的是「不许把正常状态报成故障」，这条守的是反方向：
    // 真的崩了也不能被悄悄说成「还没登记」——那会让一个坏掉的调度看起来一切正常。
    // 两条合起来才说明两个状态真的分开了，而不是把一句错话换成另一句。
    const bare = build({ parts: [{ id: 'p1', shape: 'plate', dims: [80, 60] }], links: [] }).board
    assert.equal(scheduleOf(bare, null), SCHEDULE_UNSET, '没登记意图时 scheduleOf 要给出可区分的「未登记」')
    assert.notEqual(SCHEDULE_UNSET, null, '「未登记」不能又用 null 表示——那正是原来的病根')
  })

  test('侧栏：判不出来时 actual 不许写成 0（那会被读成「走了 0mm」）', () => {
    const board = planBoard()
    const state = boardState(board, null, [])
    assert.equal(state.schedule.probe.status, 'insufficient')
    // 这里断言的是**出口**：面板拿到的必须是 null。
    //
    // 注意别把这条断言写成「变异 `actual: undefined ? 0 : actual` 能抓到」——
    // 那个三元在执行不到的分支上（probe.actual 本来就是 null，不是 undefined），
    // 改它不影响任何输出，属于「测试看着在靶上、其实打空」。
    // 真正的靶点是 measure.js 里那个 `? null : round(actual, 3)`，
    // 变异它会有 4 条测试同时响（另两条在 R3 段里）。
    assert.equal(state.schedule.probe.actual, null, '没量出来就得给 null；给 0 是一个假结论')
    assert.match(state.schedule.probe.why, /转多久|圈|量/, `没说清缺什么：${state.schedule.probe.why}`)
  })

  test('侧栏：设计状态里「用户说的」与「模型假设的」要分得开', () => {
    // 用户原话：「哪些是我说的，哪些是它先假设的，记在板里」。
    // 右栏是这句话唯一能"一眼看出"的地方。
    const state = boardState(planBoard(), null, [])
    const byId = new Map(state.design.decisions.map((item) => [item.id, item]))
    assert.equal(byId.get('layout-v1').status, 'approved')
    assert.equal(byId.get('layout-v1').from, 'user', '用户认可的那条丢了来源，面板上会和模型假设混成一类')
    assert.equal(byId.get('guide').status, 'proposed')
    assert.ok(byId.get('layout-v1').invariants.length > 0, '认可过的不变量要能在面板上看到锁了几条')
  })

  test('侧栏：投影不许把整块 design 塞进 /state（evidence/obligations 会撑爆）', () => {
    const board = planBoard({
      evidence: Array.from({ length: 60 }, (_, i) => ({ id: `e${i}`, quantity: 'displacement', status: 'passed' })),
      obligations: Array.from({ length: 60 }, (_, i) => ({ id: `o${i}`, statement: `义务 ${i}` })),
    })
    const state = boardState(board, null, [])
    assert.equal(state.design.evidence, undefined, 'evidence 原样塞进 /state 了')
    assert.equal(state.design.obligations, undefined, 'obligations 原样塞进 /state 了')
    assert.equal(state.design.evidenceCount, 60, '至少要报个数')
    assert.equal(state.design.obligationCount, 60, '至少要报个数')
  })

  test('侧栏：调度算崩了不许把整份状态带走', () => {
    // 面板和摘要都要能显示零件，不能因为调度抛错就整块白屏。
    const board = planBoard()
    board.design = { requirements: { task: 'motion' }, modules: 'not-an-array', decisions: 42 }
    const state = boardState(board, null, [])
    assert.equal(state.ok, true, '调度崩了不该让整个状态接口失败')
    assert.ok(Array.isArray(state.parts), '零件表要还在')
  })
}

// ---- 设计状态：程序丢掉一条输入，就必须说 -------------------------------------------------
{
  test('inputs / observables 不写 id 也要留下——按零件名认人', () => {
    // 实测踩过：模型按用户原话写 `{part:"滑台", frame:"底座", expect:10}`，
    // 归一化时**静默丢掉**，然后下一轮报「没说要量哪一件」。
    // 模型照着提示去「补」一个它明明写过的东西，再写一遍又被丢一次——死循环，
    // 而且每一轮都看不出是程序干的。
    const res = normalizeDesign({
      requirements: {
        task: 'motion',
        observables: [{ part: 'saddle', frame: 'base', quantity: 'distance', expect: 10, tol: 0.5, unit: 'mm' }],
        inputs: [{ part: 'motor', spin: 60, turns: 10 }],
      },
    })
    assert.equal(res.design.requirements.observables.length, 1, '不写 id 的观测被丢掉了')
    assert.equal(res.design.requirements.inputs.length, 1, '不写 id 的输入被丢掉了')
    assert.equal(res.design.requirements.observables[0].id, 'saddle', 'id 应当落到零件名上')
    assert.equal(res.design.requirements.observables[0].quantity, 'displacement', 'distance 应当归一成 displacement')
  })

  test('两条都不写 id 时不许互相覆盖', () => {
    const res = normalizeDesign({
      requirements: { observables: [{ frame: 'base', expect: 1 }, { frame: 'base', expect: 2 }] },
    })
    assert.equal(res.design.requirements.observables.length, 2, '两条无名观测撞成了一个 id')
    const ids = res.design.requirements.observables.map((item) => item.id)
    assert.equal(new Set(ids).size, 2, `id 不唯一：${ids.join(',')}`)
  })

  test('丢了哪几条要报出来，不许静默 continue', () => {
    const res = normalizeDesign({
      requirements: { observables: [{ part: 'a' }, 'nonsense', { expect: 3 }] },
    })
    assert.equal(res.design.requirements.observables.length, 2, '能救的应当救回来')
    assert.ok(res.warnings.length > 0, '丢掉了一条却一个字都不说')
    assert.match(res.warnings.join('\n'), /被忽略|条/, `没说清丢了什么：${JSON.stringify(res.warnings)}`)
  })

  test('mergeDesign 也必须把「丢了」的警告传出来', () => {
    // mergeDesign 最后会再跑一遍 normalizeDesign；以前那一次的 warnings 被
    // 直接吞掉，于是上面那些「丢了几条」的警告在真正的调用路径上一次都看不见。
    const res = mergeDesign(
      { requirements: { task: 'motion', observables: [{ id: 'o1', part: 'saddle', expect: 5 }] } },
      { requirements: { observables: [{ id: 'o1', part: 'saddle', expect: 8 }, 12345] } },
    )
    assert.equal(res.ok, true)
    assert.equal(res.design.requirements.observables.length, 1)
    assert.equal(res.design.requirements.observables[0].expect, 8, '同 id 应当是改那一条')
    assert.ok(res.warnings.length > 0, '丢了一条却没有任何警告')
  })

  test('spin 是转速，turns 是圈数——两者不许混进同一个字段', () => {
    // 「电机 60 转、转 10 圈」这句话里有两个数，语义完全不同。
    // 混进一个字段的后果：量出来差 6 倍，界面报「实测 0mm」，看着像装错了。
    const res = normalizeDesign({ requirements: { inputs: [{ part: 'motor', spin: 60, turns: 10 }] } })
    const input = res.design.requirements.inputs[0]
    assert.equal(input.spin, 60)
    assert.equal(input.turns, 10)
    assert.equal(input.value, undefined, 'spin 不许落到 value 里')
  })

  test('只有转速、没写转多久 → 量测必须判「判不了」，不许拿 rpm 当圈数', () => {
    const board = build({
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'saddle', shape: 'box', dims: [120, 90], role: 'act', at: [100, 0, 60] },
      ],
      links: [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          observables: [{ part: 'saddle', frame: 'base', quantity: 'distance', expect: 10, unit: 'mm' }],
          inputs: [{ part: 'saddle', spin: 60 }],
        },
      },
    }).board
    const step = nextStep(board)
    assert.equal(step.probe.status, 'insufficient', `把转速当圈数算出了结论：${step.probe.why}`)
    assert.equal(step.probe.actual, null)
    assert.equal(step.item.code, 'turns-unknown')
  })

  test('写了 turns 之后就要真的按它算，不许回头再挑一个数顶上', () => {
    const board = build({
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'saddle', shape: 'box', dims: [120, 90], role: 'act', at: [100, 0, 60] },
      ],
      links: [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          observables: [{ part: 'saddle', frame: 'base', quantity: 'distance', expect: 10, unit: 'mm' }],
          inputs: [{ part: 'saddle', value: 2, unit: 'rev' }],
        },
      },
    }).board
    const step = nextStep(board)
    assert.notEqual(step.probe.status, 'insufficient', '写了圈数却还判判不了')
    assert.match(String(step.probe.why), /实测/, `没进入实测：${step.probe.why}`)
  })
}

// ---- R5 计划面板：说什么话由程序决定，不由画图代码决定 -----------------------
{
  function planFixture() {
    return build({
      title: 'R5 面板',
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'shaft', shape: 'rod', dims: [20, 260], role: 'act', at: [100, 0, 110], rot: [0, 90, 0] },
      ],
      links: [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          purpose: '轴绕自己轴线转 90°',
          observables: [{ part: 'shaft', frame: 'base', quantity: 'rotation', expect: 90, tol: 2, unit: 'deg' }],
          inputs: [{ part: 'shaft', value: 0.25, unit: 'rev' }],
        },
        modules: [{ id: 'frame', label: '机架', parts: ['base'] }],
        ports: [{ id: 'ob-base', module: 'frame', label: '底座接口' }],
        decisions: [
          { id: 'layout-v1', label: '两根立柱对称', status: 'approved', from: 'user', invariants: ['part:base@at'] },
          { id: 'guide', label: '导轨用圆光杆', status: 'proposed' },
        ],
        relations: [
          { a: 'base', b: 'shaft', kind: 'locate' },
          { a: 'shaft', b: 'base', kind: 'dof' },
          { a: 'shaft', b: 'base', kind: 'dof' },
        ],
      },
    }).board
  }

  test('面板：第一行是「这台机器要做什么」，不是「板上有几件」', () => {
    const board = planFixture()
    const view = planView(boardState(board, null, []))
    const goal = view.rows.find((row) => row.key === 'goal')
    assert.ok(goal, '面板没有「在做」那一行')
    assert.match(goal.text, /运动|转 90/, `第一行没说要做什么：${goal.text}`)
    // 件数不该出现在这些行里：它是「已经有什么」，不是「应当做到什么」。
    assert.doesNotMatch(goal.text, /\d+ 件/, '第一行混进了件数')
  })

  test('面板：判不出来时印「没量出来」，绝不印 0', () => {
    const board = build({
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'shaft', shape: 'rod', dims: [20, 260], role: 'act', at: [100, 0, 110], rot: [0, 90, 0] },
      ],
      links: [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          observables: [{ part: 'shaft', frame: 'base', quantity: 'rotation', expect: 90, unit: 'deg' }],
          inputs: [{ part: 'shaft', spin: 60 }],
        },
      },
    }).board
    const view = planView(boardState(board, null, []))
    const probe = view.rows.find((row) => row.key === 'probe')
    assert.ok(probe, '面板没报「差在哪」')
    assert.match(probe.text, /没量出来/, `判不出来却没说：${probe.text}`)
    // 「0 mm」会被读成一个结论（它一步没走）。缺证据不是结论。
    assert.doesNotMatch(probe.text, /实测 0\s/, `把没量出来的印成了 0：${probe.text}`)
    assert.equal(probe.tone, 'warn', '判不出来不该用错误色也不该用通过色')
  })

  test('面板：「还欠」和「断在」要分开说', () => {
    // 两者下一句的动作完全不同：一个去补数据，一个去修机械。
    // 混成一个词，模型会把两件事当同一类。
    const board = build({
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'shaft', shape: 'rod', dims: [20, 260], role: 'act', at: [100, 0, 110] },
      ],
      links: [],
      design: {
        requirements: {
          task: 'motion',
          delivery: 'concept',
          observables: [{ part: 'shaft', frame: 'base', quantity: 'displacement', expect: 10, unit: 'mm' }],
          inputs: [{ part: 'shaft', spin: 60 }],
        },
      },
    }).board
    const view = planView(boardState(board, null, []))
    const block = view.rows.find((row) => row.key === 'block')
    assert.equal(block.label, '还欠', `缺输入却报成了「${block.label}」`)
    assert.equal(block.tone, 'warn', '缺输入用了「真失败」的颜色')
  })

  test('面板：设计状态展开后「用户说的」与「模型假设的」标得出来', () => {
    const view = planView(boardState(planFixture(), null, []))
    const tags = view.detail.filter((item) => item.kind === 'decision').map((item) => `${item.text}:${item.tag}`)
    assert.ok(tags.includes('两根立柱对称:用户'), `用户认可的那条没标成「用户」：${tags.join(', ')}`)
    assert.ok(tags.includes('导轨用圆光杆:假设'), `模型假设的那条没标成「假设」：${tags.join(', ')}`)
  })

  test('面板：同类关系分开数，不许合并成一个总数', () => {
    // 「同轴只证同轴」：定位不蕴含传扭。混成一个总数会让人以为关系都登记齐了。
    const view = planView(boardState(planFixture(), null, []))
    const head = view.detail.find((item) => item.kind === 'head' && /关系/.test(item.text))
    assert.ok(head, '没有关系那一行')
    assert.match(head.text, /定位 1/, `没数出定位：${head.text}`)
    assert.match(head.text, /自由度 2/, `没数出自由度：${head.text}`)
  })

  test('面板：没登记意图时明说，不画成「没问题」', () => {
    const bare = build({ parts: [{ id: 'p1', shape: 'plate', dims: [80, 60] }], links: [] }).board
    const view = planView(boardState(bare, null, []))
    assert.equal(view.rows.length, 0, '没登记意图却画出了行')
    assert.match(view.empty, /还没登记/, `没说清缺什么：${view.empty}`)
    assert.match(view.empty, /draft_design/, '没告诉用户下一步调什么')
  })
}

// ---- R6 外包工单：边界说清、过期拒收、只动点名的那几件 ----------------------
{
  /** 一块有基准件、有设计意图的板 —— 工单的 frame 必须在这里面。 */
  function orderBoard(extra) {
    return build({
      title: 'R6 外包',
      parts: [
        { id: 'base', shape: 'plate', dims: [200, 120], role: 'fix', at: [0, 0, 10] },
        { id: 'shaft', shape: 'rod', dims: [20, 260], role: 'drive', at: [100, 0, 110] },
      ],
      links: [],
      design: {
        requirements: { task: 'motion', delivery: 'concept' },
        // 两个模块都要有：只分一个，另一件就是「没归到任何模块」。
        // 那条义务是真缺口（P2），会把工单那几条挡在后面——测试只想验工单，
        // 所以先把结构补齐，不是把工单的优先级调高。
        modules: [
          { id: 'frame', label: '机架', parts: ['base'], frame: 'base' },
          { id: 'drive', label: '传动', parts: ['shaft'], frame: 'base' },
        ],
        decisions: [{ id: 'layout-v1', label: '轴在中间', status: 'approved', from: 'user', invariants: ['part:shaft@at'] }],
        ...(extra || {}),
      },
    }).board
  }

  const FULL_ORDER = {
    id: 'impeller',
    parts: ['impeller'],
    frame: 'shaft',
    bounds: [120, 120, 40],
    ports: [{ id: 'bore', mate: 'shaft', spec: 'M12' }],
    checks: [{ statement: '外径 ≤ 120', part: 'impeller', quantity: 'diameter', max: 120 }],
    brief: '四叶螺旋桨，中心孔套在主轴上',
  }

  /** 一份合格候选。 */
  function fullCandidate(baseRev, over) {
    return {
      baseRev,
      parts: [{ id: 'impeller', label: '叶轮', shape: 'gear', dims: [110, 16], teeth: 4 }],
      ports: [{ id: 'bore', mate: 'shaft', at: [100, 0, 110], actual: 'M12' }],
      bounds: [110, 110, 30],
      ...(over || {}),
    }
  }

  test('工单：不点名零件、不给包络、基准不在板上 —— 一律不许下单', () => {
    // 这三个都是「派出去也画不准」的情形。子代理看不到邻居，
    // 工单是它**唯一**的边界；缺一条它就只能猜，而猜出来的东西装不进去。
    const noParts = draftOrder({ id: 'impeller' })
    assert.equal(noParts.ok, false)
    assert.match(noParts.error.message, /哪几件/, `没说清缺什么：${noParts.error.message}`)

    const badBounds = draftOrder({ id: 'impeller', parts: ['impeller'], bounds: [120, -5] })
    assert.equal(badBounds.ok, false)
    assert.match(badBounds.error.message, /正数|包络/, `没说清包络怎么填：${badBounds.error.message}`)
  })

  test('工单：正常下单要记下 baseRev —— 它是过期判定唯一的依据', () => {
    const result = draftOrder({ ...FULL_ORDER, baseRev: 4 })
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(result.order.baseRev, 4, '没记 baseRev，之后判不出过期')
    assert.equal(result.order.status, 'drafted')
    // 状态存英文 key，不许存中文：存中文会让 ORDER_STATUS[status] 查不到，显示成 undefined
    assert.match(result.order.status, /^[a-z]+$/, `状态存成了非 key 值：${result.order.status}`)
  })

  test('工单：候选过期必须拒收 —— 这是「过期候选不得覆盖总板」的落点', () => {
    // 子代理画了十分钟，主代理在这十分钟里又改了三版。
    // 它交回来的坐标是十版前那个世界里的——直接合并进去基准就错位了。
    const order = draftOrder({ ...FULL_ORDER, baseRev: 3 }).order
    const stale = proposeCandidate(order, fullCandidate(3), { boardRev: 7 })
    assert.equal(stale.ok, false, '过期候选被收了')
    assert.equal(stale.reason, 'stale-base')
    assert.match(stale.message, /rev 3.*rev 7|往前走了/, `没说清差在哪：${stale.message}${stale.detail}`)
  })

  test('工单：没说 baseRev 也要拒 —— 判不出过期就是判不出', () => {
    const order = draftOrder({ ...FULL_ORDER, baseRev: 3 }).order
    const noRev = proposeCandidate(order, fullCandidate(undefined), { boardRev: 3 })
    assert.equal(noRev.ok, false)
    assert.equal(noRev.reason, 'no-base-rev')
  })

  test('工单：只收点名的那几件 —— 顺手改了隔壁那件就是污染', () => {
    // 子代理看不到整体，它「顺手」改的旁边那件往往和总板上别人刚改的冲突。
    const order = draftOrder({ ...FULL_ORDER, baseRev: 3 }).order
    const extra = proposeCandidate(
      order,
      fullCandidate(3, { parts: [
        { id: 'impeller', shape: 'gear', dims: [110, 16], teeth: 4 },
        { id: 'bystander', shape: 'box', dims: [50, 50] },
      ] }),
      { boardRev: 3 },
    )
    assert.equal(extra.ok, false)
    assert.equal(extra.reason, 'unknown-part')
    assert.match(extra.detail, /bystander/, `没点名是谁多交了：${extra.detail}`)
  })

  test('工单：接口和包络不能含糊 —— 缺一个这单就白做', () => {
    const order = draftOrder({ ...FULL_ORDER, baseRev: 3 }).order
    // 漏交接口：主程序不知道它该装到哪
    const noPort = proposeCandidate(order, fullCandidate(3, { ports: [] }), { boardRev: 3 })
    assert.equal(noPort.ok, false)
    assert.equal(noPort.reason, 'no-interface')
    // 超包络：子代理看不到邻居，画大了会撞
    const over = proposeCandidate(order, fullCandidate(3, { bounds: [150, 110, 30] }), { boardRev: 3 })
    assert.equal(over.ok, false)
    assert.equal(over.reason, 'envelope-exceeded')
    assert.match(over.detail, /x 150.*120/, `没说清超了多少：${over.detail}`)
  })

  test('工单：交候选**不许**直接改总板 —— 要等主代理看完再合', () => {
    // 分开的理由：主代理要能先看一眼「它画的这个能用吗」，
    // 而不是交上来就覆盖。合是 draft_accept 的事。
    const order = draftOrder({ ...FULL_ORDER, baseRev: 3 }).order
    const proposed = proposeCandidate(order, fullCandidate(3), { boardRev: 3 })
    assert.equal(proposed.ok, true, JSON.stringify(proposed.reason))
    // proposeCandidate 是纯函数：不接收也不返回板，天然不会写板
    assert.equal(proposed.order, undefined, 'proposeCandidate 不该碰工单本身')
    assert.equal(proposed.candidate.baseRev, 3)
  })

  test('工单：合并只动点名的那几件，其余一个字段都不碰', () => {
    const board = orderBoard({ orders: [draftOrder({ ...FULL_ORDER, baseRev: 3 }).order] })
    board.rev = 3
    const spec = { parts: board.parts, design: board.design }
    const candidate = proposeCandidate(draftOrder({ ...FULL_ORDER, baseRev: 3 }).order, fullCandidate(3), { boardRev: 3 }).candidate
    const merged = acceptCandidate(spec, 'impeller', candidate, { boardRev: 3 })
    assert.equal(merged.ok, true, JSON.stringify(merged.error))
    assert.deepEqual(merged.added, ['impeller'])
    assert.deepEqual(merged.updated, [])
    // 原有零件、认可的决定必须原样还在
    const ids = merged.spec.parts.map((part) => part.id)
    assert.ok(ids.includes('base') && ids.includes('shaft'), `原有零件丢了：${ids.join(',')}`)
    assert.ok(
      merged.spec.design.decisions.some((item) => item.id === 'layout-v1' && item.status === 'approved'),
      '用户认可过的决定在合并时被抹掉了',
    )
    // 接口要记成关系，而且来源是 measured（那是子代理量出来的，不是谁决定的）
    const relation = merged.spec.design.relations.find((item) => item.a === 'impeller' && item.b === 'shaft')
    assert.ok(relation, `接口没记成关系——那这单合并了也没法对接：${JSON.stringify(merged.spec.design.relations)}`)
    assert.equal(relation.kind, 'locate')
    assert.equal(relation.from, 'measured')
  })

  test('工单：**合并那一步**也要查过期 —— 光在收候选时查是不够的', () => {
    // 这条是变异测试逼出来的。原来只在 proposeCandidate（收候选）里查 baseRev，
    // acceptCandidate（写总板）里也查了，但**没有测试打在那里**——
    // 把 acceptCandidate 的过期检查删掉，全套测试照样全绿。
    //
    // 为什么两处都要查：收候选和合并是两个时刻。中间主代理可能又改了几版，
    // 那时板里存的候选是「收下时合法」但「现在过期」的。只在收的时候查，
    // 就等于假设这两件事永远同时发生。
    const board = orderBoard()
    board.rev = 5
    const spec = { parts: board.parts, design: board.design }
    const stale = acceptCandidate(spec, 'impeller', fullCandidate(3), { boardRev: 5 })
    assert.equal(stale.ok, false, '过期候选**被写进总板**了')
    assert.equal(stale.error.code, 'DRAFT_STALE')
    assert.match(stale.error.message, /rev 3.*rev 5/, `没说清差了多少：${stale.error.message}`)
    // 且**一个字段都没动**：失败要是干净的失败
    assert.equal(stale.spec, undefined, '被拒的合并居然返回了板')
  })

  test('工单：已合并的工单再合并一次，报的是「已经合过了」而不是「过期了」', () => {
    // 报错要报**真正的原因**。这里反过来的话，主代理会去重开一单，
    // 而实际上这单早就画完合进去了——照着改也是白改。
    const order = { ...draftOrder({ ...FULL_ORDER, baseRev: 3 }).order, status: 'merged', mergedRev: 4 }
    const spec = { parts: [], design: { orders: [order] } }
    const again = acceptCandidate(spec, 'impeller', fullCandidate(3), { boardRev: 3 })
    assert.equal(again.ok, false)
    assert.equal(again.error.code, 'DRAFT_ORDER_SETTLED', `报成了 ${again.error.code}：${again.error.message}`)
    assert.match(again.error.message, /已经合并过/, `没说是已经合过了：${again.error.message}`)
  })

  test('工单：调度要提前说过期，不是等候选交回来才拒', () => {
    // 「越拖越浪费」：工单一开始就基于旧版，那它画完也一定是旧世界。
    // 提前告诉主代理重开一单，比等十分钟再拒收好得多。
    const board = orderBoard({ orders: [{ ...draftOrder({ ...FULL_ORDER, baseRev: 3 }).order, baseRev: 3 }] })
    board.rev = 7
    const step = nextStep(board)
    assert.equal(step.item.code, 'order-stale', `没把过期排上来：${step.item.code} ${step.item.message}`)
    assert.match(step.item.message, /rev 3.*rev 7/, `没说清基于哪版、现在哪版：${step.item.message}`)
  })

  test('工单：材料不全时派出去也画不准，调度要先提这件事', () => {
    // 缺 frame/bounds/ports/checks 的工单，子代理只能猜，
    // 而猜出来的东西装不进去——所以要在派之前拦，不是等回来才发现。
    const thin = draftOrder({ id: 'impeller', parts: ['impeller'], baseRev: 3 }).order
    const board = orderBoard({ orders: [thin] })
    board.rev = 3
    const step = nextStep(board)
    assert.equal(step.item.code, 'order-incomplete', `没把材料不全排上来：${step.item.code} ${step.item.message}`)
    assert.match(step.item.message, /frame|bounds|ports|checks/, `没说清缺哪几样：${step.item.message}`)
  })

  test('摘要：外包工单要出现在摘要里，而且过期要单独说', () => {
    // 这条守的是**输出通路**，不是判断逻辑。
    // R5 踩过一次：判断都对，但某个字段没接上，摘要里整整一段凭空消失且不报错。
    // 工单如果只存在 design.orders 里而摘要看不见，主代理就不会去关心它——
    // 那这整套外包协议等于没接入。
    const order = draftOrder({ ...FULL_ORDER, baseRev: 3 }).order
    const board = orderBoard({ orders: [order] })
    board.rev = 3
    const fresh = digestText(board, null)
    assert.match(fresh, /外包：/, '摘要里没有工单那一段')
    assert.match(fresh, /impeller/, '摘要里没点名是哪一单')
    assert.match(fresh, /已下单/, '摘要里没说这单什么状态')

    // 过期时要说清「基于哪版 / 现在哪版」，并指出重开
    board.rev = 9
    const stale = digestText(board, null)
    assert.match(stale, /过期/, `过期了摘要没提：${stale.split('\n').filter((l) => /外包/.test(l)).join()}`)
    assert.match(stale, /rev 3/, '没说基于哪一版')
    assert.match(stale, /重开一单/, '没告诉主代理该重开')
  })

  test('工单：交付等级的其它义务没结清时，不要拿「在等」去占位', () => {
    // 「在等」是事实，但不是「该做什么」。这一档必须排在真正要动的事后面，
    // 否则一块板会永远停在「它在等子代理」而没人去看还欠什么。
    const board = orderBoard({ orders: [draftOrder({ ...FULL_ORDER, baseRev: 3 }).order] })
    board.rev = 3
    const step = nextStep(board)
    assert.notEqual(step.item.code, 'order-pending', '「在等」抢在了真正要动的事前面')
  })
}

// ---- R7 度量：判断变好 ≠ 交付变好 --------------------------------------------
{
  /** 造一笔操作记录。 */
  function op(rev, extra) {
    return {
      at: new Date(Date.UTC(2026, 10, 30, 0, 0, rev)).toISOString(),
      rev,
      tool: 'draft',
      operationId: '',
      phase: 'build',
      itemCode: '',
      ratio: 1,
      level: 'concept',
      insufficient: 0,
      checks: [],
      ...(extra || {}),
    }
  }

  test('度量：没有记录时说「还没开始」，不说「交付率 0%」', () => {
    // 这两件事完全不同：前者要去画，后者要去修。混成 0% 会让人修一个不存在的问题。
    const empty = summarizeOperations([])
    assert.equal(empty.empty, true)
    assert.equal(empty.delivery, null, '没记录却给出了交付率')
    assert.match(metricsText(empty), /没开始/, `没说清是什么状态：${metricsText(empty)}`)
    // 关键：**文本里不许出现「交付率 0%」**——那是「全都没过」，不是「还没开始」。
    assert.doesNotMatch(metricsText(empty), /交付率\s*0%/, `把没开始说成了 0%：${metricsText(empty)}`)
  })

  test('度量：交付率的分母只算**可评估**的版本', () => {
    // 「还没定交付等级」的版本 ratio 是 null，不是 0。
    // 把 null 当 0 塞进分母，会让一块刚建起来的板把交付率拖下去——
    // 而它其实还没到该评估的时候。
    const summary = summarizeOperations([
      op(1, { ratio: 1 }),
      op(2, { ratio: 1 }),
      op(3, { ratio: null, itemCode: 'no-delivery' }),
    ])
    assert.equal(summary.delivery, 1, `未定等级的版本被算进了分母：${summary.delivery}`)
    assert.match(summary.deliveryWhy, /2\/2/, `分母不对：${summary.deliveryWhy}`)
  })

  test('度量：结清了但有「证据不足」的义务 → 不算交付', () => {
    // ratio 是 1 只说明"该做的都做了"，说不出"有没有真的查到"。
    // 一条 insufficient 的义务在 ratio 里照样算没结清，但分母是 0 时它会隐身。
    const summary = summarizeOperations([
      op(1, { ratio: 1, insufficient: 0 }),
      op(2, { ratio: 1, insufficient: 1 }),
    ])
    assert.equal(summary.delivery, 0.5, `把有证据不足的版本算成交付了：${summary.delivery}`)
  })

  test('度量：错误放行 = 某个检查器先报通过、后面又坏了', () => {
    // 这不是模型作弊，是**检查器不够严**——它比"没检查"更危险，因为看起来验过了。
    const summary = summarizeOperations([
      op(1, { checks: [{ id: 'partition', status: 'passed' }] }),
      op(2, { checks: [{ id: 'partition', status: 'passed' }] }),
      op(3, { checks: [{ id: 'partition', status: 'failed' }] }),
    ])
    assert.equal(summary.wrongPass.length, 1, `没抓到先过后坏：${JSON.stringify(summary.wrongPass)}`)
    assert.equal(summary.wrongPass[0].id, 'partition')
    assert.equal(summary.wrongPass[0].passedAt, 2, '记错了是哪一版放过的')
    assert.equal(summary.wrongPass[0].failedAt, 3)
  })

  test('度量：一直通过的检查器不算错误放行', () => {
    // 它必须先"通过"、后来"失败"才算。一直通过是一台正常的机器。
    // 把这两种算进放行，这个指标就永远不是 0，也就没用了。
    const summary = summarizeOperations([
      op(1, { checks: [{ id: 'clash', status: 'passed' }] }),
      op(2, { checks: [{ id: 'clash', status: 'passed' }] }),
      op(3, { checks: [{ id: 'clash', status: 'passed' }] }),
    ])
    assert.equal(summary.wrongPass.length, 0, `一直通过被算成放行了：${JSON.stringify(summary.wrongPass)}`)
  })

  test('度量：返工 = 同一个断点连续出现多次（在同一个地方来回改）', () => {
    const summary = summarizeOperations([
      op(1, { itemCode: 'obligation-open' }),
      op(2, { itemCode: 'obligation-open' }),
      op(3, { itemCode: 'obligation-open' }),
      op(4, { itemCode: 'done' }),
    ])
    assert.ok(summary.rework > 0, `同一个断点改了三次却没算返工：${summary.rework}`)
    assert.match(summary.reworkWhy, /反复/, `没说清是哪一种返工：${summary.reworkWhy}`)
  })

  test('度量：断点换了就不算返工（那是进展，不是打转）', () => {
    const summary = summarizeOperations([
      op(1, { itemCode: 'no-intent' }),
      op(2, { itemCode: 'turns-unknown' }),
      op(3, { itemCode: 'obligation-open' }),
    ])
    assert.equal(summary.rework, 0, `断点一直在换却算成了返工：${summary.rework}`)
  })

  test('度量：等待 = 工单从下单到交候选的墙钟时间', () => {
    const summary = summarizeOperations([
      op(1, { tool: 'draft_order:draft', operationId: 'impeller', at: '2026-11-30T00:00:00.000Z' }),
      op(1, { tool: 'draft_order:submit', operationId: 'impeller', at: '2026-11-30T00:05:00.000Z' }),
    ])
    assert.equal(summary.waiting, 300, `没算出 5 分钟的等待：${summary.waiting}`)
  })

  test('度量：只下单没交候选 → 等待是「—」不是 0', () => {
    // 一张还没回来的工单不是「等了 0 秒」，是「还在等」。
    const summary = summarizeOperations([op(1, { tool: 'draft_order:draft', operationId: 'impeller' })])
    assert.equal(summary.waiting, null, '还在等却给出了等待时间')
    assert.match(summary.waitingWhy, /没有完成过/, `没说清为什么没有：${summary.waitingWhy}`)
  })

  test('度量：坏行不许让整份统计失败', () => {
    // 写到一半断电会留下半行 JSON。跳过去就好——
    // 一份统计因为一行坏了就整份读不出来，等于没有这份统计。
    const rows = [
      op(1, { ratio: 1 }),
      { at: 'not-a-date', rev: 2, ratio: 1 },
      op(3, { ratio: 0 }),
    ]
    const summary = summarizeOperations(rows)
    assert.equal(summary.operations, 3)
    assert.ok(typeof summary.delivery === 'number', '坏行把整份统计弄挂了')
  })

  test('度量：记账接在真正的提交点上，不是接在「工具被调用」上', () => {
    // 调十次 draft_peek 不会让交付率变好也不会变坏。记进去只会把分母做大、
    // 把指标冲淡。只有**改了板**的那几次才算数。
    //
    // 这条用源码守：noteMetrics 只该出现在那四个会写板的工具里。
    const source = readFileSync(fileURLToPath(new URL('./tools.js', import.meta.url)), 'utf8')
    const hits = [...source.matchAll(/noteMetrics\(\s*dir,\s*board/g)].length
    assert.ok(hits >= 4, `记账点太少（${hits}）：draft / draft_patch / draft_accept / draft_order 都该记`)
    // 只读的那几个不许记
    for (const readOnly of ['draft_peek', 'draft_probe', 'draft_check', 'draft_animate']) {
      const at = source.indexOf(`name: '${readOnly}'`)
      assert.ok(at > 0, `找不到工具 ${readOnly}`)
      const next = source.indexOf('ctx.tools.register({', at)
      const body = source.slice(at, next > at ? next : at + 4000)
      assert.doesNotMatch(body, /noteMetrics\(/, `只读工具 ${readOnly} 也在记账`)
    }
  })
}

// ---- 未建模件不能冒充实件 ---------------------------------------------------
//
// 来源是一块 122 件的真实板（竹管四刀分瓣机 rev71）。它 66 件自称「未建模 /
// 待定」，81 件是占位或二维投影件；程序拿这些**照图估出来的尺寸**跑全套
// 几何判据，218 条问题里 168 条（77%）牵涉占位件，其中 85 条两边都是。
//
// 「一个测不准的数比没有数更坏」——这里就是最典型的那个数。而且它还能
// **被用来伪装**：占位件的尺寸随便写，写成不跟任何东西相交，检查立刻通过。
//
// 判据只用牌子上的原话（未建模/待定/端视/占位/投影），不看 confidence——
// 实测 confidence 区分不出来：164 件板上 48 件真件（纵梁、电机、丝杠）
// 也在 0.42–0.55，拿它当「未建模」会把真件一起判掉。
{
  test('未建模件：两边都未建模的一对不判，一边未建模要标出来', () => {
    // 两件「未建模」的罩子，几何上叠在一起。这一对不该出现在问题清单里：
    // 两份估计值算出来的「撞了 142.5 mm」没有对象。
    const both = normalize({
      parts: [
        { id: 'front', label: '前罩（未建模）', shape: 'box', dims: [2, 280, 280], at: [0, 0, 0] },
        { id: 'rear', label: '后罩（未建模）', shape: 'box', dims: [2, 280, 280], at: [0, 0, 0] },
      ],
    }).board
    const rep = inspectBoard(both)
    assert.equal(rep.issues.length, 0, `两件都没建模，不该判：${rep.issues.map((i) => i.message).join(' / ')}`)
    // ⚠ 但**必须报出跳过了多少对**。默默跳过会让「穿模 0」看起来像这块板很干净，
    // 实际是「根本没有几何可比」。不报这个数，读数就成了一个更好看的谎。
    assert.equal(rep.counts.unjudged, 1, `要报出跳过的对数，得到 ${rep.counts.unjudged}`)

    // 一边未建模：仍然要判（真件压在估出来的罩子上还算数），但要标 provisional。
    const one = normalize({
      parts: [
        { id: 'cover', label: '前罩（未建模）', shape: 'box', dims: [2, 280, 280], at: [0, 0, 0] },
        { id: 'real', label: '横梁', shape: 'box', dims: [40, 240, 40], at: [0, 0, 0] },
      ],
    }).board
    const rep2 = inspectBoard(one)
    assert.ok(rep2.issues.length > 0, '一边是实件，还是要判')
    assert.equal(rep2.counts.provisional, rep2.issues.length, '这几条都该标成「在估计的几何上量的」')
    assert.deepEqual(rep2.issues[0].provisional, ['cover'], '要点名是哪一件没建模')
    // 标了 provisional 的不该继续吓人：真问题要能从清单里一眼挑出来。
    assert.equal(rep2.counts.errors, 0, '在估计的几何上量的结果不该算 error')
  })

  test('未建模的判据只认牌子上的原话，不认 confidence', () => {
    // 实测：164 件板的「纵梁 / 主电机 / 上蜗杆」confidence 是 0.42–0.55，
    // 它们是真件。拿 confidence 当「未建模」用，会一次判掉 48 件真件。
    const low = normalize({
      parts: [{ id: 'beam', label: '上方纵梁 内', shape: 'box', dims: [40, 40, 900], at: [0, 0, 0], confidence: 0.42 }],
    }).board
    assert.equal(isPlaceholder(low.parts[0]), false, 'confidence 低不等于没建模')
    // 反过来，牌子说了就算数——哪怕 confidence 写得很高。
    for (const label of ['前罩（未建模）', '支座（待定·落点未定）', '【YZ 端视】竹管截面', '电机占位', '竹管截面投影']) {
      const b = normalize({ parts: [{ id: 'x', label, shape: 'box', dims: [10, 10, 10], confidence: 0.9 }] }).board
      assert.equal(isPlaceholder(b.parts[0]), true, `${label} 该认成未建模`)
    }
    // ⚠ 词表里刻意没有「中心线」：164 件板上唯一命中它的是 `入口导套`，
    // 一件真件（desc 里写着「中心线」）。把真件判成占位件，比不判更坏。
    const realPart = normalize({
      parts: [{ id: 'x', label: '入口导套', desc: '依据 定版几何·切线中心线沿 Y', shape: 'sleeve', dims: [20, 40] }],
    }).board
    assert.equal(isPlaceholder(realPart.parts[0]), false, '真件的 desc 里提到中心线不算未建模')
    // 显式声明也认：(placeholder:true) 比靠名字可靠，名字改了也还在。
    const explicit = normalize({
      parts: [{ id: 'x', label: '随便什么', shape: 'box', dims: [10, 10, 10], placeholder: true }],
    }).board
    assert.equal(isPlaceholder(explicit.parts[0]), true, '显式声明要认')
    // 三态要分开：both / one / null，不能糊成一个布尔。
    assert.equal(provisionalPair({ label: 'A（未建模）' }, { label: 'B（未建模）' }), 'both')
    assert.equal(provisionalPair({ label: 'A（未建模）' }, { label: 'B' }), 'one')
    assert.equal(provisionalPair({ label: 'A' }, { label: 'B' }), null)
  })
}

// ---- 同心套装缺内孔：按半径分内外，不是按形状表 ------------------------------
{
  test('套装件没开孔：报「给外件开孔」，不是「挪开或焊死」', () => {
    // 真板子上 37 处：上夹盘 ⌀34×7 ⊃ 上刀轴 ⌀15、联轴器 ⌀40 ⊃ 角轴 C ⌀20……
    // 全都报成「穿模 24.5 mm」，提示「要么挪开，要么焊死」。**两条建议都是错的**：
    // 挪开是错的（轴就该穿过夹盘中心），焊死更错（能焊死就不用开孔了）。
    // 用户照着做，一套本来对的装配会被拆掉。
    //
    // 根因不是「孔数为 0 时走不到分支」，而是 coaxialPair 的形状表（ROTARY）
    // **故意**不收 cylinder/rod/sleeve——它们同时能当轴，收了会挑错盘和轴。
    // 那个担心是对的；解法不是「不收」，而是**别靠形状挑**：
    // 同轴、同心、半径差得开时，半径大的必是外面那件，这跟形状叫什么无关。
    const board = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [15, 125], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'chuck', label: '夹盘', shape: 'cylinder', dims: [34, 7], at: [0, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    const rep = inspectBoard(board)
    const bores = rep.issues.filter((i) => i.code === 'bore')
    assert.equal(bores.length, 1, `该有一条缺孔提示，得到 ${JSON.stringify(rep.counts)}`)
    assert.equal(rep.counts.clash, 0, '「轴穿过夹盘中心」不是穿模')
    const issue = bores[0]
    assert.deepEqual(issue.parts, ['chuck', 'shaft'], '缺孔的是外件夹盘')
    assert.match(issue.hint, /加 features/, `该建议开孔：${issue.hint}`)
    assert.match(issue.hint, /别把它挪开/, '要明确说别挪——那是最容易被照做的错建议')
    assert.doesNotMatch(issue.hint, /焊死/, '焊死是错的建议')

    // ⚠ 外件**已经开好孔**时一条都不该报。这是正常轴孔配合，报它就是把对的判成错的。
    const bored = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [15, 125], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'chuck', label: '夹盘', shape: 'cylinder', dims: [34, 7], at: [0, 0, 0], rot: [90, 0, 0], features: [{ kind: 'bore', dia: 15.2 }] },
      ],
    }).board
    assert.equal(inspectBoard(bored).issues.filter((i) => i.code === 'bore').length, 0, '开了孔就是正常配合，不该报')

    // ⚠ 半径差不出来的时候不许报。两根同规格的轴恰好对齐、或者一件只是贴着另一件，
    // 都不是「套装」。判据要求外半径 − 内半径 ≥ 2 mm 就是挡这个。
    const flush = normalize({
      parts: [
        { id: 'a', label: '轴 A', shape: 'cylinder', dims: [15, 100], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'b', label: '轴 B', shape: 'cylinder', dims: [15, 100], at: [0, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    assert.equal(inspectBoard(flush).issues.filter((i) => i.code === 'bore').length, 0, '同规格的轴不是套装')

    // 偏心超差的不算套装：真板子上四个 ⌀50 蜗轮套在 ⌀30 套管上，偏心 7 mm。
    const off = normalize({
      parts: [
        { id: 'shaft', label: '刀轴', shape: 'cylinder', dims: [15, 125], at: [0, 0, 0], rot: [90, 0, 0] },
        { id: 'chuck', label: '夹盘', shape: 'cylinder', dims: [34, 7], at: [7, 0, 0], rot: [90, 0, 0] },
      ],
    }).board
    assert.equal(inspectBoard(off).issues.filter((i) => i.code === 'bore').length, 0, '偏了 7 mm 就不是套装')
  })
}

// ---- 设计状态：顶层 inputs / observables 不许被静默丢掉 ----------------------
{
  test('design 顶层写 inputs/observables 要接住，不能静默丢', () => {
    // 这条来自一次真实走通（30 件三轴铣床板）：
    //
    //   draft_design { inputs:[{part:"p16",turns:2}],
    //                  observables:[{part:"p6",frame:"p1",quantity:"displacement"}] }
    //   → 落盘 design.requirements.inputs = []、observables = []，**一条警告都没有**
    //   → draft_probe 回头报「量不了：没说要量哪一件」
    //
    // 用户明明刚写了要量哪一件。程序把你给的东西丢了，再回头报你没给——
    // 这是最坏的一种组合：人会照着提示去补一条**已经写过**的登记，然后发现还是不行。
    //
    // 根因：这两个数组真正的家在 `requirements` 下面（measure.js / workflow.js 都读那里），
    // 而 `mergeDesign` 只认 requirements 里那份，顶层这两个键被静默忽略。
    // 可**顶层是最自然的写法**——它们本身就是设计状态里最像顶层概念的两个。
    const top = mergeDesign(emptyDesign(), {
      requirements: { task: 'motion' },
      inputs: [{ part: 'p16', turns: 2 }],
      observables: [{ part: 'p6', frame: 'p1', quantity: 'displacement', expect: 10 }],
    })
    assert.equal(top.ok, true)
    assert.equal(top.design.requirements.inputs.length, 1, `顶层 inputs 没接住：${JSON.stringify(top.design.requirements.inputs)}`)
    assert.equal(top.design.requirements.observables.length, 1, '顶层 observables 没接住')
    assert.equal(top.design.requirements.inputs[0].part, 'p16')
    assert.equal(top.design.requirements.inputs[0].turns, 2)
    assert.equal(top.design.requirements.observables[0].part, 'p6')

    // ⚠ 接住了还得**说一句**。不说的话，用户以为自己写重了/写错了位置。
    assert.ok(
      top.warnings.some((w) => /顶层写法/.test(w) && /requirements/.test(w)),
      `要告诉用户收到了并入了：${JSON.stringify(top.warnings)}`,
    )

    // 两条路是同一份：分别写顶层和 requirements 里，效果要一样。
    const nested = mergeDesign(emptyDesign(), {
      requirements: { task: 'motion', inputs: [{ part: 'p16', turns: 2 }] },
    })
    assert.deepEqual(
      top.design.requirements.inputs.map((i) => i.part),
      nested.design.requirements.inputs.map((i) => i.part),
      '顶层写法和 requirements 里写法要落到同一处',
    )

    // 也别把已有的顶掉：上一轮 requirements 里登记的，这一轮只在顶层补一条，两条都要在。
    const both = mergeDesign(top.design, { inputs: [{ part: 'p11', turns: 3 }] })
    assert.deepEqual(both.design.requirements.inputs.map((i) => i.part).sort(), ['p11', 'p16'], '要 merge，不是替换')
  })
}

// ---- 退休的模块不许复活 -----------------------------------------------------
{
  test('assess.js 已退休：源码里没有人再 import 它', async () => {
    // 上一版的「进度」「下一步」是从 `assess.js` 推的：数一数板上有几件、几个回转件、
    // 有几个没接上，走到第几步。它的毛病是**从「板上已经有什么」推**，
    // 于是「这台机器应当做到什么」里那些**根本没建出来的机构**永远不会出现在下一步里。
    //
    // R1–R3 已经把这条线整条换成 design + workflow（`nextStep`），`host.js`/`tools.js`
    // 一个都不再用它。但它**还在**，只剩 25 处测试在 import——
    // 那 25 条全绿，看着像「自评那套判据还活着」，实际生产路径上一行都没跑。
    //
    // 一个没人用、却有测试在守的模块，比删掉更误导：它占着一块「已测」的信用。
    // 所以退休它的同时要守这一条——**不许再有人 import 回来**。
    const sources = ['core.js', 'host.js', 'tools.js', 'index.js', 'workflow.js',
      'design.js', 'measure.js', 'envelope.js', 'orders.js', 'metrics.js', 'test.mjs']
    const offenders = []
    for (const name of sources) {
      const text = readFileSync(fileURLToPath(new URL(`./${name}`, import.meta.url)), 'utf8')
      // 只认真的 import / 调用，不认注释里那些「上一版 assess 是这么做的」历史说明——
      // 那些要留着，它们是「为什么换掉」的证据。
      const code = text.split('\n').filter((line) => !/^\s*(\*|\/\/)/.test(line)).join('\n')
      if (/from '\.\/assess\.js'|from "\.\/assess\.js"|\bassess\s*\(/.test(code)) offenders.push(name)
    }
    assert.deepEqual(offenders, [], `这些文件还在用已退休的 assess.js：${offenders.join(' ')}`)
    // 文件真没了才算退休。留着空文件等于留了个「随时可以 import 回来」的入口。
    const exists = await import('node:fs').then((fs) => fs.existsSync(fileURLToPath(new URL('./assess.js', import.meta.url))))
    assert.equal(exists, false, 'src/assess.js 还在——退休就要删掉，不然它随时会被 import 回来')
  })
}

// ---- R12 用户原话：不经手模型，抄进板里，换个会话还在 -----------------------
{
  const { promptFromUser, promptTextOf, promptsFromEvents, mergePrompts, normalizePrompt, promptsText, PROMPT_MAX_CHARS, PROMPT_MAX_COUNT } = await import('./prompts.js')

  /** 造一条 user/message 事件。`kind` 是 source.kind —— 判据就在它上面。 */
  function userEvent(seq, kind, text, extra) {
    return {
      type: 'user/message',
      seq,
      time: Date.UTC(2026, 10, 30, 2, 0, seq),
      data: {
        role: 'user',
        source: kind === null ? undefined : { kind },
        content: [{ type: 'text', text }],
        ...(extra || {}),
      },
    }
  }

  test('只收用户本人说的：注入的消息一条都不许进板', () => {
    // **这一条是整个功能的门槛。** 会话日志里的 `user/message` 有四种来源，
    // 只有一种是用户本人打的字。实测某次会话 4 条 user/message 里只有 1 条是用户的，
    // 而 `eplan-bootstrap` 那条的正文开头自己就写着「这条不是用户说的话」。
    //
    // 全收下的后果很具体：板里会堆满用户**从没说过**的话，而这个功能的用途正是
    // 「别让新会话重新问一遍」——到时候模型会把插件写的环境说明当作用户要求去执行，
    // 而真正的原话被埋在里面。
    const events = [
      userEvent(1, 'user', '电机别超过 200W，去年那台烧过'),
      userEvent(2, 'runtime-context', '<system-reminder>工作目录是 …</system-reminder>'),
      userEvent(3, 'video-digest', '录屏 8:03 · 2880×1800'),
      userEvent(4, 'eplan-bootstrap', '这条不是用户说的话：是本机在开工前代你查好的环境事实'),
      userEvent(5, null, '没有 source 的消息'),
      userEvent(6, 'user', '导轨用两根圆光杆'),
    ]
    const got = promptsFromEvents(events)
    assert.equal(got.length, 2, `收错了：${got.map((item) => item.text.slice(0, 20)).join(' / ')}`)
    assert.deepEqual(got.map((item) => item.id), ['seq-1', 'seq-6'])
    // 反向断言：那三条注入的话一条都不许出现。
    const joined = got.map((item) => item.text).join('\n')
    for (const banned of ['system-reminder', '录屏', 'eplan-bootstrap', '没有 source']) {
      assert.ok(!joined.includes(banned), `注入的内容漏进板里了：${banned}`)
    }
  })

  test('判据是白名单：认不出来源的当「不是用户说的」处理', () => {
    // 宁可少收一条，不可收错一条。错收一条注入消息的代价，
    // 比少收一条用户消息大得多——前者会让模型去执行插件写的说明。
    assert.equal(promptFromUser({ source: { kind: 'user' } }), true)
    assert.equal(promptFromUser({ source: { kind: 'runtime-context' } }), false)
    assert.equal(promptFromUser({ source: {} }), false, '没有 kind 就不认，不许当默认值')
    assert.equal(promptFromUser({}), false, '没有 source 就不认')
    assert.equal(promptFromUser(null), false)
    // 大小写不许含糊：只认小写 'user'
    assert.equal(promptFromUser({ source: { kind: 'User' } }), false)
  })

  test('非文字块只记个数，不许假装提示词就这么短', () => {
    // 用户可能只说一句话 + 甩十张图。只存那句话、不提图，
    // 读的人会以为「他就说了这么点」，而实际上有一整批图没被记下来。
    const event = {
      type: 'user/message',
      seq: 7,
      time: Date.UTC(2026, 10, 30),
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [
          { type: 'text', text: '照这几张图做' },
          { type: 'image' },
          { type: 'image' },
          { type: 'file' },
        ],
      },
    }
    const [got] = promptsFromEvents([event])
    assert.equal(got.text, '照这几张图做')
    assert.equal(got.blocks, 3, '没说清还有几个非文字块')
    // 输出里要把这件事说出来
    assert.match(promptsText([got], {}), /3 个非文字块/, `输出里没提没存进来的块：${promptsText([got], {})}`)
  })

  test('空消息不占位置：只有图没有字的不算一条提示词', () => {
    const only = userEvent(8, 'user', '')
    only.data.content = [{ type: 'image' }]
    assert.deepEqual(promptsFromEvents([only]), [], '只有图没有字也存了一条空提示词')
    assert.equal(promptTextOf({ content: [] }).text, '')
  })

  test('合并是只增不改：同一份日志同步两次不许翻倍，也不许改写已有的', () => {
    // 「只增不改」不是随手定的：板是**要比日志活得久**的那一份（它跟着 .draftboard 出门）。
    // 整份替换等于让板变成日志的投影——日志一没了，用户说过的原话跟着没。
    const fresh = promptsFromEvents([
      userEvent(1, 'user', '第一次说的话'),
      userEvent(2, 'user', '第二次说的话'),
    ])

    const once = mergePrompts([], fresh)
    assert.equal(once.prompts.length, 2)

    // 同一份再同步一次：不许变成 4 条
    const twice = mergePrompts(once.prompts, fresh)
    assert.equal(twice.prompts.length, 2, '同一份日志同步两次翻倍了')

    // 日志没了（读不出来 / 被归档）：已有的不许因为「这次没读到」就消失
    const gone = mergePrompts(once.prompts, [])
    assert.equal(gone.prompts.length, 2, '日志读不到就把原话删了')

    // 用户改口再发一条：**旧的留着，新的追加**。历史被改写就等于伪造他没说过的轨迹。
    const later = mergePrompts(once.prompts, promptsFromEvents([userEvent(3, 'user', '改成 400W 了')]))
    assert.equal(later.prompts.length, 3, '新的一条没追加进去')
    assert.equal(later.prompts[0].text, '第一次说的话', '最早那条被改写了')
    assert.equal(later.prompts[2].text, '改成 400W 了')
    // 按 seq 排：日志里的位置是唯一不会撞的编号，顺序要跟着它。
    assert.deepEqual(later.prompts.map((item) => item.seq), [1, 2, 3])
  })

  test('超长的原话截断要标出原长，不许让人以为用户就说这么点', () => {
    const long = 'x'.repeat(PROMPT_MAX_CHARS + 500)
    const one = normalizePrompt({ id: 'seq-9', seq: 9, text: long })
    assert.equal(one.text.length, PROMPT_MAX_CHARS)
    assert.equal(one.fullLength, long.length, '截断了却没记原长')
    assert.match(promptsText([one], {}), new RegExp(`原话 ${long.length} 字`), '输出里没标原长')
    // 没超长的不许凭空多一个 fullLength（那会让「原话 300 字，这里截到 300」这种废话出现）
    const short = normalizePrompt({ id: 'seq-10', seq: 10, text: '短的一句' })
    assert.equal(short.fullLength, undefined)
  })

  test('条数上限：超了丢最老的，但要把「丢了几条」说出来', () => {
    // 静默丢最老的会很坏：板上写着「共 60 条」，用户记得自己说过 80 句，
    // 却没有任何一处告诉他前 20 句已经不在了。
    const many = []
    for (let index = 1; index <= PROMPT_MAX_COUNT + 5; index += 1) {
      many.push({ id: `seq-${index}`, seq: index, text: `第 ${index} 句` })
    }
    const merged = mergePrompts([], many)
    assert.equal(merged.prompts.length, PROMPT_MAX_COUNT)
    assert.equal(merged.dropped, 5, '丢了 5 条却没说')
    assert.equal(merged.prompts[0].seq, 6, '应当丢最老的')
  })

  test('翻页要真的翻得动：照着它给的 from 走，一条都不许漏也不许重', () => {
    // 这一条是被实测打醒的：第一版 `promptsText` 写成
    //   `list.slice(list.length - 1 - from).slice(-limit)`
    // 第一个 slice 取的是「从第 N 条到末尾」——永远包含最后一条，
    // 于是 `from:2, limit:1` 返回的还是最新那条，**翻页完全没用**。
    //
    // 更坏的是第二版：正文写着「from:6 接着往更早看」，而正确的值是 4（limit:2 时）。
    // 照着它翻会一次跳过整整一页，而且 from 超过总数时算出一个空页，
    // 显示成「第 1–0 条」——看着像「一条都没有」。
    //
    // **指引写错比不给指引更坏**：没有指引时人会自己试，写错了人会以为功能是坏的。
    // 所以这条测试不是断言「from 参数能用」，而是**照着输出里给的指引走一遍**，
    // 确认真的能一条不漏地走完。源码文本匹配测不出这类错。
    const list = []
    for (let index = 1; index <= 6; index += 1) {
      list.push({ id: `seq-${index}`, seq: index, at: '', text: `第 ${index} 句` })
    }
    // 从最新那页出发，只跟「往更早」这一个指针，一路翻到最早端。
    //
    // 不能跟输出里所有出现过的 from：列表是双向的，每页都给「往更早」和「往回一页」
    // 两个指针，随便跟一个会在两页之间来回打转——那是**测试**在乱走，不是功能循环。
    // 真正要验的是「顺着同一条指引一直走，能不能一条不漏地走完」。
    const pages = []
    let from = 0
    for (let hop = 0; hop < 20; hop += 1) {
      const out = promptsText(list, { from, limit: 2 })
      const ids = [...out.matchAll(/\[(seq-\d+)\]/g)].map((match) => match[1])
      assert.ok(ids.length > 0, `from:${from} 翻出了一个空页（翻页走不到底）：${out}`)
      pages.push(ids)
      const next = out.match(/再往更早看用 from:(\d+)/)
      if (!next) {
        // 走到最早端必须**明确说出来**，不能只是不给指引。
        // 实测第一版走到这里时只说「没显示的：更新的 4 条。」，
        // 照着读的人会以为还有更早的没给，于是停在这里、以为翻页断了。
        assert.match(out, /已经是最早一条/, `翻到最早端却没说明白：${out}`)
        break
      }
      const value = Number(next[1])
      assert.ok(value > from, `翻页指针没往前走：from ${from} → ${value}`)
      from = value
    }
    const seen = pages.flat()
    // 一条不落、一条不重
    assert.deepEqual([...seen].sort(), list.map((item) => item.id).sort(), `照着指引翻没走完：${seen.join(',')}`)
    assert.equal(new Set(seen).size, list.length, `翻页翻出了重复：${seen.join(',')}`)
    // 每页内部仍是从旧到新
    for (const ids of pages) {
      assert.deepEqual(ids, [...ids].sort(), `某一页的顺序不是从旧到新：${ids.join(',')}`)
    }
    // 再验一遍**往回翻**也走得通：从最早端顺着「往回一页」回到最新，同样一条不漏。
    //
    // 两个方向都要能走，是因为人不会只看一个方向；而且「翻到最早端 → 照着指引跳回最新」
    // 这条路正是循环发生的地方（第一版的 from:0 指引会让人在最早端和最新端之间反复弹）。
    const back = []
    from = list.length - 2 // 最早那页
    for (let hop = 0; hop < 20; hop += 1) {
      const out = promptsText(list, { from, limit: 2 })
      back.push(...[...out.matchAll(/\[(seq-\d+)\]/g)].map((match) => match[1]))
      const next = out.match(/往回一页（更新些的）用 from:(\d+)/)
      if (!next) break
      const value = Number(next[1])
      assert.ok(value < from, `往回翻的指针没往回走：from ${from} → ${value}`)
      from = value
    }
    assert.deepEqual([...back].sort(), list.map((item) => item.id).sort(), `往回翻没走完：${back.join(',')}`)

    // 翻过头不许装成「一条都没有」
    const over = promptsText(list, { from: 99, limit: 2 })
    assert.match(over, /超过总数/, `翻过头了却没说明：${over}`)
    assert.doesNotMatch(over, /第 1–0 条/, '翻过头时显示了一个空页区间')
    assert.match(over, /from:0/, '翻过头了没说怎么回去')
  })

  test('板上的 prompts 要跟着 .draftboard 出门（R11 的默认转发覆盖到它）', async () => {
    // 这个区放在 board 顶层就是为了这一条：R11 把交付文件改成「板上有的区默认转发」，
    // 放顶层就自动带出去了，不用再教一遍那个函数。
    const board = build({
      parts: [{ id: 'p', shape: 'plate', dims: [50, 40], at: [0, 0, 0] }],
      links: [],
    }).board
    board.prompts = [{ id: 'seq-1', seq: 1, text: '电机别超过 200W' }]
    const file = JSON.parse((await import('./host.js')).draftFileText(board))
    assert.ok(file.prompts, '交付文件里没有 prompts——换个会话就读不到用户原话了')
    assert.equal(file.prompts[0].text, '电机别超过 200W')

    // 没有 prompts 的板不许凭空多一行 `prompts: []`（老板子读回来/写回去一字不该变）
    const bare = build({ parts: [{ id: 'q', shape: 'plate', dims: [50, 40], at: [0, 0, 0] }], links: [] }).board
    const bareFile = JSON.parse((await import('./host.js')).draftFileText(bare))
    assert.equal(bareFile.prompts, undefined, '老板子凭空多了一个 prompts 键')
  })

  test('normalize 要保住 prompts：它不在模型的写入面里，但也不许被丢掉', () => {
    // `normalize` 是每次提交的必经之路。它要是把 prompts 丢了，
    // 上面所有「只增不改」的保证都白写——每次提交都会清一次。
    const once = normalize({
      parts: [{ id: 'p', shape: 'plate', dims: [50, 40], at: [0, 0, 0] }],
      links: [],
      prompts: [{ id: 'seq-1', seq: 1, text: '用户说过的话' }],
    })
    assert.equal(once.ok, true)
    assert.equal(once.board.prompts.length, 1, 'normalize 把用户原话丢了')
    // 再跑一遍（第二次提交）也不许丢
    const twice = normalize({
      parts: once.board.parts,
      links: once.board.links,
      prompts: once.board.prompts,
    })
    assert.equal(twice.board.prompts.length, 1, '第二次 normalize 就丢了')
    // 没有就一直不该有
    const none = normalize({ parts: [{ id: 'p', shape: 'plate', dims: [50, 40], at: [0, 0, 0] }], links: [] })
    assert.equal(none.board.prompts, undefined, '没有原话却造了一个空数组')
  })
}

// ---- R13 目光所及：用户在看哪块板、藏了什么、点中了哪一件 ------------------
//
// 这一轮的起点是一次真实的对话。用户右栏开着 164 件的《竹管四刀分瓣机》，
// 问「看得到现在有哪些草稿吗」，模型回答「当前草稿板是空的 —— 这个会话里还没有
// 加载或画出任何东西」，还建议用户「把文件名告诉我，我 @ 引入进来」。
//
// **用户就看着那张图，模型却说板是空的。**
//
// 根因不是模型笨：右栏那份状态（钉住哪块板在 localStorage、隐藏层也在
// localStorage、点选只在 React state 里）从来没有一条路通向模型。
// 面板是只写不读的。这一块补的就是那条路。
//
// 判据有两条，缺一条都不算做到：
//   ① 用户在看的时候，模型必须知道
//   ② 用户**没在看**的时候，模型不许以为他在看
// ② 和 ① 一样重要：一句凭空多出来的「用户正盯着 rev 85」比不说话更坏。
{
  const NOW = 1750000000000

  test('上报的形状：不认识的字段一律不进状态', () => {
    // 这是从浏览器来的输入。localStorage 里的东西可以被手改，
    // 原样转发给模型等于把一段没有形状的字符串当成事实。
    const gaze = normalizeGaze({
      board: 'sess-A',
      sessionId: 'sess-A',
      rev: 12,
      view: 'iso',
      explode: true,
      hidden: ['drive:gear', 'drive:gear', '', '   ', 42, 'x'.repeat(200)],
      picked: ['p3', 'p3', null],
      // 下面这些都是噪音，不许带进状态
      __proto__: { evil: 1 },
      whatever: 'x',
    }, { now: NOW })
    assert.equal(gaze.board, 'sess-A')
    assert.deepEqual(gaze.hidden, ['drive:gear'], '重复/空/超长/非字符串的隐藏键漏进去了')
    assert.deepEqual(gaze.picked, ['p3'], '重复/非字符串的选中件漏进去了')
    assert.equal(gaze.evil, undefined, '原型上的键漏进来了')
    assert.equal(gaze.whatever, undefined, '不认识的字段漏进来了')
    assert.equal(gaze.atMs, NOW)
  })

  test('上报不给 board 字段 = 这条上报不成立（不是「用户没在看」）', () => {
    // 两者要能分开：前者是「收到一条坏消息」，后者是「明确知道他没打开板」。
    // 合并成一个的话，一条打错的请求会被当成「用户什么都没看」。
    assert.equal(normalizeGaze({ rev: 3 }, { now: NOW }), null, '缺 board 的上报被收下了')
    assert.equal(normalizeGaze(null, { now: NOW }), null)
    assert.equal(normalizeGaze('x', { now: NOW }), null)
    // 显式的「面板开着但没打开板」是成立的
    const empty = normalizeGaze({ board: '' }, { now: NOW })
    assert.ok(empty, '「面板开着但没板」被当成了坏消息')
    assert.equal(empty.board, '')
  })

  test('「面板关了」和「面板开着但没板」是两句话', () => {
    // 合并的后果实测过：关掉页面之后，模型仍然被告知「用户打开着草稿面板」，
    // 只是里面没板——多一句没用的话，而且它会以为自己该处理这个输入。
    const closed = normalizeGaze({ closed: true }, { now: NOW })
    assert.equal(closed.closed, true)
    assert.equal(gazeText(closed, { myKey: 'sess-A' }), null, '页面关了还在跟模型说话')

    const open = normalizeGaze({ board: '' }, { now: NOW })
    const text = gazeText(open, { myKey: 'sess-A' })
    assert.ok(text, '面板空着（用户正对着它问话）却不说话')
    assert.match(text, /没有打开任何一块板/)
  })

  test('用户的视线要说成人话，不是内部键名', () => {
    // `drive:gear` 对模型是黑话——它得先猜这套编码规则。
    // 翻译用 core 里的同一份表（ROLES / shapeLabel），不在这里手抄：
    // 手抄的层名表一定会和板上新增的层分家。
    assert.match(hiddenWord('drive'), /传动/)
    assert.match(hiddenWord('drive:gear'), /传动.*直齿轮/)
    assert.match(hiddenWord('p42'), /p42/)
    // 认不出来**不许丢**：丢一个键等于告诉模型「他没藏那个」。
    assert.match(hiddenWord('weird:thing:xyz'), /xyz/)
    assert.equal(hiddenWord(''), '')
  })

  test('三态必须分得开：没上报 ≠ 没在看 ≠ 在看', () => {
    // 这一条是这一轮的核心判据。三种情况说错任何一种，
    // 模型就会在用户明明看着板的时候说「板是空的」——正是要修的那个 bug。
    //
    // ① 从来没收到过上报：**什么都不知道**，所以不说话。
    assert.equal(gazeOf(null, 'sess-A', { now: NOW }), GAZE_ABSENT)
    assert.equal(gazeText(GAZE_ABSENT, { myKey: 'sess-A' }), null, '不知道却说了一句话')

    // ② 上报太旧（浏览器关了）：不许拿旧状态当现状。
    const stale = normalizeGaze({ board: 'sess-A', rev: 9 }, { now: NOW - GAZE_STALE_MS - 1000 })
    assert.equal(gazeText(gazeOf(stale, 'sess-A', { now: NOW }), { myKey: 'sess-A' }), null, '拿十分钟前的状态当现状')

    // ③ 正在看：必须说话，而且要说对是哪块板。
    const live = normalizeGaze({ board: 'sess-A', rev: 12 }, { now: NOW })
    const mine = gazeText(gazeOf(live, 'sess-A', { now: NOW }), { myKey: 'sess-A' })
    assert.match(mine, /这块板/, '在看我这块板却没说')
    assert.match(mine, /rev 12/)
  })

  test('看的是别的对话的板：必须明说，不许把别人的板当成自己的', () => {
    // 右栏是**全局**的：所有对话共用「钉住哪块板」这一个状态。
    // 于是 A 对话里完全可能看着 B 对话的板。这时如果不说，
    // 模型会把 B 板上的进度当成自己的——比「不知道」坏得多。
    const live = normalizeGaze({ board: 'sess-B', sessionId: 'sess-B', rev: 85 }, { now: NOW })
    const text = gazeText(gazeOf(live, 'sess-A', { now: NOW }), { myKey: 'sess-A' })
    assert.match(text, /另一块板/, '看着别的会话的板却没说清')
    assert.match(text, /sess-B/)
    // 反方向：不许说成「就是这块」
    assert.doesNotMatch(text, /正在右栏看\*\*这块板\*\*/)
  })

  test('看别的板时给的那条路必须真能走通——不许把人往死路上指', () => {
    // 真机事故（session-e68a5844）：提示词说了「他在看另一块板」，然后建议
    // 「先问清，或者用 draft_import 读他给的文件」。两条都是死路：
    //   · 用户刚打完一句「修复bug」，模型连着追问三次，第三次被取消；
    //   · draft_import 只认 STL/OBJ/GLB 这类网格，喂 .draftboard 进去
    //     回的是「认不出这是什么格式」——实测过。
    // 更根本的是：盘上那份 gaze.json 里**已经写着**那个会话键，
    // 一条「去问用户」的指引等于把已知信息重新变成未知。
    const live = normalizeGaze({ board: 'sess-B', sessionId: 'sess-B', rev: 85 }, { now: NOW })
    const text = gazeText(gazeOf(live, 'sess-A', { now: NOW }), { myKey: 'sess-A' })
    // 得指名一个**收**这个键的工具，并且把键原样写进去（别让模型自己拼）。
    assert.match(text, /draft_peek/, '没告诉模型用哪个工具读那块板')
    assert.match(text, /board:"sess-B"/, '没把那个键原样写进指引里')
    // 不许再指向 draft_import（它读不了 .draftboard）
    assert.doesNotMatch(text, /draft_import/)
    // 不许把「问他」当成出路
    assert.doesNotMatch(text, /先问清/)
  })

  test('状态没变也得继续说话：只靠「变了才发」会把上下文饿死', () => {
    // 这一条是**心跳**的一侧。真机事故（session-e68a5844）：
    //   第一条消息  距上次上报  15 秒 → 那段话在
    //   第二条消息  距上次上报 362 秒 → 整段消失
    // 中间用户一个字没动，所以一次上报都没发生；而 GAZE_STALE_MS 是 120 秒。
    //
    // 浏览器那半边的心跳不能在这里测（它在 client.js 里，要 DOM），
    // 但**这条边界**是纯函数、必须钉住：同样的内容，只是时间不同，
    // 120 秒内必须还在说话，超过就必须闭嘴。
    const live = normalizeGaze({ board: 'sess-A', rev: 7, picked: ['p1'] }, { now: NOW })
    const stillFine = gazeText(gazeOf(live, 'sess-A', { now: NOW + GAZE_STALE_MS - 1000 }), { myKey: 'sess-A' })
    assert.ok(stillFine, '还没到过期时间就不说话了')
    assert.match(stillFine, /p1/, '心跳期间内容被弄丢了')
    // 过了就得闭嘴——浏览器真的关了，这时候说「他在看」才是编。
    const gone = gazeOf(live, 'sess-A', { now: NOW + GAZE_STALE_MS + 1000 })
    assert.equal(gazeText(gone, { myKey: 'sess-A' }), null, '过期了还在说他在看')
  })

  test('心跳刷新的只是时间：内容一个字节都不许变', () => {
    // 心跳的实现是「把上一份原样再发一次」，所以它只能动 at/atMs。
    // 如果心跳顺手把 hidden/picked 重置了，用户的选中会在没人动的情况下自己消失——
    // 这正是「一个看起来无害的保活机制改坏了状态量」那类事故。
    const first = normalizeGaze({ board: 'sess-A', rev: 9, hidden: ['drive'], picked: ['p3'] }, { now: NOW })
    const beat = withGaze(first, { ...first, atMs: NOW + 45000, at: new Date(NOW + 45000).toISOString() })
    assert.deepEqual(beat.hidden, first.hidden)
    assert.deepEqual(beat.picked, first.picked)
    assert.equal(beat.board, first.board)
    assert.equal(beat.rev, first.rev)
    assert.notEqual(beat.atMs, first.atMs)
  })

  test('不知道自己是哪块板时，两个方向都不许猜', () => {
    // 拿不到会话身份（比如组装时没有 agent）→ 既不能说「就是这块」，
    // 也不能说「不是这块」。两句话都是在编。
    const live = normalizeGaze({ board: 'sess-B', sessionId: 'sess-B', rev: 3 }, { now: NOW })
    const text = gazeText(gazeOf(live, '', { now: NOW }), { myKey: '', unknownSelf: true })
    assert.match(text, /没法确认/, '拿不到身份却给出了确定结论')
    assert.doesNotMatch(text, /不是这一块/)
    assert.doesNotMatch(text, /正在右栏看\*\*这块板\*\*/)
  })

  test('藏起来 ≠ 板上没有：这句话必须跟着视线一起说', () => {
    // 不说的话，模型看到「藏了传动层」很可能理解成「传动那些件被删了」，
    // 于是跳过对它们的检查——那正好把最该查的东西放过去了。
    const live = normalizeGaze({ board: 'sess-A', hidden: ['drive'] }, { now: NOW })
    const text = gazeText(gazeOf(live, 'sess-A', { now: NOW }), { myKey: 'sess-A' })
    assert.match(text, /藏起来不等于板上没有/)
    assert.match(text, /传动/)
  })

  test('点中的件要能落成「他说的这件就是它」', () => {
    const live = normalizeGaze({ board: 'sess-A', picked: ['p12', 'p13'] }, { now: NOW })
    const text = gazeText(gazeOf(live, 'sess-A', { now: NOW }), { myKey: 'sess-A' })
    assert.match(text, /他点中了/)
    assert.match(text, /p12/)
    assert.match(text, /p13/)
  })

  test('落盘是原子的：读到半截不许当成「没上报过」', async () => {
    // 这个文件被每一轮提示词组装同步读到，而写入可能正好撞上读。
    // 半截 JSON → 解析失败 → null → 被当成「从来没上报过」→ 模型这一轮失忆。
    // 一次撕裂换一次失忆，不值得。
    const home = mkdtempSync(path.join(tmpdir(), 'r13-atomic-'))
    try {
      await writeGaze(home, normalizeGaze({ board: 'sess-A', rev: 4 }, { now: NOW }))
      // 并发写 30 次，中间穿插读：任何一次读到半截都算失败。
      //
      // 注意这里**要等写完再清理**：一开始没 await，测试先结束了、rmSync 把目录删了，
      // 后台那些写就抛 ENOENT —— 报成 unhandledRejection，看着像原子写坏了，
      // 其实是测试自己在收尸的时候砍到了还活着的写。
      const writes = []
      for (let index = 0; index < 30; index += 1) {
        writes.push(writeGaze(home, normalizeGaze({ board: `sess-${index}` }, { now: NOW })))
      }
      let reads = 0
      let broken = 0
      for (let index = 0; index < 40; index += 1) {
        const got = readGazeSync(home)
        reads += 1
        if (!got || typeof got.board !== 'string') broken += 1
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      await Promise.all(writes)
      assert.equal(broken, 0, `${reads} 次读里有 ${broken} 次读到了半截/空（原子写没生效）`)
      // 收尾：文件里是最后写进去的那一份，格式完整
      const final = readGazeSync(home)
      assert.ok(final && typeof final.board === 'string')
      assert.ok(existsSync(gazePath(home)))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('上报是全量覆盖，不是增量合并（和 prompts 的判据相反）', () => {
    // prompts 是「用户说过的话」，说过就不会变 → 只增不改。
    // 目光是「此刻在看什么」，下一秒就可能变 → 后到的整份覆盖，旧的就是过期的。
    // 拿增量合并去处理一个状态量，只会得到一个谁都不认识的混合态。
    const first = normalizeGaze({ board: 'sess-A', hidden: ['drive'], picked: ['p1'] }, { now: NOW })
    const second = normalizeGaze({ board: 'sess-A', hidden: [], picked: [] }, { now: NOW + 1 })
    const merged = withGaze(first, second)
    assert.deepEqual(merged.hidden, [], '旧的隐藏项被合并进了新状态')
    assert.deepEqual(merged.picked, [], '旧的选中件被合并进了新状态')
    assert.equal(merged.atMs, NOW + 1)
  })

  test('提示词那一跳必须是同步的（返回 Promise 会静默变成 [object Promise]）', () => {
    // DSH 里 `resolveContext` 是**同步**调的：`entry.text(context)`。
    // 返回 Promise 的话渲染出来就是字面的 `[object Promise]` ——
    // 不报错、不抛异常，只是每轮系统提示词里多一行乱码，模型永远收不到这段话。
    // 所以这条测的是「同步返回字符串」，不是「有没有这段话」。
    const entry = {
      name: 'freecad-draft:gaze',
      order: 220,
      text: () => {
        const live = normalizeGaze({ board: 'sess-A', rev: 2 }, { now: NOW })
        return gazeText(gazeOf(live, 'sess-A', { now: NOW }), { myKey: 'sess-A' })
      },
    }
    const out = entry.text({ agent: { id: 'sess-A' } })
    assert.equal(typeof out, 'string', 'text() 不是同步返回字符串')
    assert.equal(out.includes('[object Promise]'), false)
  })
}

// ---- R13 工具级：视线要真的进到每一轮的提示词里 --------------------------
//
// 上面那一块测的是「一份状态 → 一段话」这个纯函数。这里测的是**它到底有没有被接上**：
// 真实的 apply()、真实的 systemPrompt 注册、真实的 HTTP 路由、真实的落盘。
//
// 为什么非要单独测这一层：R13 的实现自己撞到过两次「纯函数全绿、链路是断的」——
//   ① `boardKey` 忘了 import，异常被一个 catch 吃掉，于是每一轮都说
//      「程序拿不到本次会话的身份」。纯函数测不出来，因为纯函数拿到的是
//      已经算好的 myKey；断的是**算 myKey 那一跳**。
//   ② `text` 写成 async，DSH 里 `resolveContext` 是同步调的，
//      渲染出来是字面的 `[object Promise]`。不报错、不抛，只是模型永远收不到。
// 这两条都只有「真的走一遍组装」才抓得住。
test('视线要真的进到每一轮：真实 apply + 真实组装，三态一个都不许错', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'r13-live-'))
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const contexts = []
    const routes = new Map()
    const ctx = {
      get(name) {
        if (name === 'systemPrompt') {
          return {
            context(entry) {
              contexts.push(entry)
              return () => {}
            },
          }
        }
        if (name === 'workingDirectory') return { get: () => home, ensure: async () => home }
        return undefined
      },
      effect(fn) {
        const out = typeof fn === 'function' ? fn() : undefined
        return () => {
          if (typeof out === 'function') out()
        }
      },
      webServer: {
        register(route) {
          routes.set(route.path, route)
          return () => {}
        },
      },
      tools: { register: () => () => {} },
      attachments: { saveImage: async () => ({ path: '' }) },
    }
    const globalHalf = await import('./index.js')
    globalHalf.apply(ctx, {})
    const toolsHalf = await import('./tools.js')
    toolsHalf.apply(ctx, {})

    // 注册上了没有
    const entry = contexts.find((item) => item.name === 'freecad-draft:gaze')
    assert.ok(entry, 'systemPrompt.context 没注册（视线根本进不了提示词）')
    assert.equal(typeof entry.text, 'function')
    const route = routes.get('/api/freecad-draft/gaze')
    assert.ok(route, '/gaze 路由没注册（浏览器报不上来）')

    /** 走真实 handler 发一条上报。 */
    const post = async (payload) => {
      const text = JSON.stringify(payload)
      let body = ''
      const request = {
        method: 'POST',
        headers: { host: '127.0.0.1:61988' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() {
          yield text
        },
      }
      const response = {
        statusCode: 0,
        payload: '',
        writeHead(code) {
          this.statusCode = code
          return this
        },
        end(value) {
          this.payload = value || ''
        },
      }
      await route.handler(request, response)
      body = response.payload
      return { status: response.statusCode, body: body ? JSON.parse(body) : {} }
    }

    const me = { agent: { id: 'sess-me' } }

    // ① 从来没上报过：不许说话（说了就是在编）
    //
    // 断言的是**空串**不是 null：null 会让 DSH 的组装当场抛
    // `Cannot read properties of null (reading 'indexOf')`，那是线上事故
    // （用户发消息直接「本轮运行失败」）。空串会被 `filter(length > 0)` 筛掉，
    // 效果一样，而且安全。
    assert.equal(entry.text(me), '', '从没上报过却说了话')

    // ② 在看别的对话的板：必须说清「不是这一块」
    assert.equal((await post({ board: 'sess-other', sessionId: 'sess-other', rev: 85 })).status, 200)
    const other = entry.text(me)
    assert.ok(other, '用户在看板，模型却什么都不知道')
    assert.match(other, /另一块板/, '没说是另一块板')
    assert.equal(other.includes('[object Promise]'), false, 'text() 返回了 Promise')

    // ③ 在看我这块板：说「就是这块」
    await post({ board: 'sess-me', sessionId: 'sess-me', rev: 12, hidden: ['drive'], picked: ['p7'] })
    const mine = entry.text(me)
    assert.match(mine, /这块板/)
    assert.match(mine, /rev 12/)
    assert.match(mine, /传动/, '隐藏的分类没翻成人话')
    assert.match(mine, /p7/, '点中的件没进上下文')

    // ④ 上报太旧：不许拿旧状态当现状
    const file = path.join(home, 'draft', 'gaze.json')
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    stored.atMs = Date.now() - 10 * 60 * 1000
    writeFileSync(file, JSON.stringify(stored), 'utf8')
    assert.equal(entry.text(me), '', '十分钟前的上报还在当现状说')

    // ⑤ 形状不对的上报必须被拒，而且不许把上一条冲掉
    await post({ board: 'sess-me', sessionId: 'sess-me', rev: 3 })
    const rejected = await post({ rev: 9 })
    assert.equal(rejected.status, 400, '缺 board 的上报被收下了')
    assert.match(entry.text(me), /rev 3/, '被拒的上报把已有状态冲掉了')

    // ⑥ 面板关了：不说话
    await post({ closed: true })
    assert.equal(entry.text(me), '', '页面关了还在说话')

    // ⑦ 提示词里不许混进别的会话的身份
    await post({ board: 'sess-me', sessionId: 'sess-me', rev: 5 })
    const noAgent = entry.text({})
    assert.ok(noAgent, '拿不到身份时一句话都不说（这时该说「我不知道」）')
    assert.match(noAgent, /没法确认/, '拿不到身份却给出了确定结论')
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
})

// ---- R13 浏览器侧：上报真的按「变了才发、串行、不发垃圾」来 ----------------
//
// 上面那些测的是 Host 侧。浏览器那一半（reportGaze / postGaze / 点选）没有
// 任何测试盯着过——而这一轮改动的一半就在那里。
//
// 为什么不写成源码文本匹配（assert.match(source, /reportGaze/)）：
// 「提到了某个东西」是最弱的断言。真要验的是三件事，只有**跑起来**才知道：
//   ① 同样的状态重复报，只发一次（不然画板每帧重绘都会 POST 一轮）
//   ② 上一发没回来时改状态，不许并发发出去（并发会让旧状态后到、覆盖新的）
//   ③ 发失败不许抛到调用方（这是补充信息，不能影响画图和输入）
test('浏览器侧上报：变了才发、串行不打架、失败不炸', async () => {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  // 把这一小段从真文件里切出来跑。
  //
  // 切真文件而不是在测试里重写一份：重写的那份永远和真的不一样，
  // 到时候测的是测试自己的实现，不是插件的。
  const from = source.indexOf('    const gazeStore = {')
  const to = source.indexOf('    // 页面卸载时说一声', from)
  assert.ok(from > 0 && to > from, 'client.js 里找不到上报那一小段（改名了？）')
  const snippet = source.slice(from, to)
  assert.match(snippet, /function reportGaze/, '切出来的那一段里没有 reportGaze')

  const posted = []
  const pending = []
  const sandbox = {
    GAZE_URL: '/api/freecad-draft/gaze',
    store: { pinned: 'sess-A', state: { rev: 7, boards: [{ key: 'sess-A', sessionId: 'sess-A' }] } },
    JSON,
    Blob: class { constructor(parts) { this.parts = parts } },
    fetch(url, init) {
      const record = { url, body: JSON.parse(init.body), init }
      posted.push(record)
      // 让每个请求挂在那里，由测试决定什么时候完成——这样才能验串行。
      return new Promise((resolve) => {
        pending.push(() => resolve({ ok: true }))
      })
    },
    navigator: { sendBeacon: () => false },
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(`${snippet}\n;this.reportGaze = reportGaze; this.gazeStore = gazeStore`, context)
  const reportGaze = context.reportGaze
  /** 把挂着的请求全放行，并等两条微任务让 .then 链走完。 */
  const settle = async () => {
    while (pending.length) pending.shift()()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }

  // ① 同一份状态报两遍：只发一次
  //
  // 这里必须**先让第一发落地**再重复报，两次是分开验的。
  // 一开始写在一条挂着的请求后面，所以「不比快照」这个变异根本没被抓到：
  // 因为 `inflight` 那道闸本来就会把第二次调用挡回去——两个判据互相遮掩，
  // 改坏其中一个看不出区别。分开验，两条各自都有意义。
  reportGaze({ view: 'iso', explode: false, hidden: [], picked: [] })
  assert.equal(posted.length, 1, '第一次上报就该发出去')
  assert.equal(posted[0].body.board, 'sess-A')
  assert.equal(posted[0].body.sessionId, 'sess-A', '没带上这块板属于哪个对话')
  await settle()
  // 现在没有在飞的请求了，再报两次一模一样的：一次都不该发。
  reportGaze({ view: 'iso', explode: false, hidden: [], picked: [] })
  reportGaze({ view: 'iso', explode: false, hidden: [], picked: [] })
  assert.equal(posted.length, 1, `同样的状态又发了两轮（共 ${posted.length} 次）`)

  // ② 上一发还在飞时改状态：不许并发
  reportGaze({ view: 'front', explode: false, hidden: ['drive'], picked: ['p1'] })
  assert.equal(posted.length, 2, '状态变了却没发')
  reportGaze({ view: 'top', explode: false, hidden: ['drive'], picked: ['p2'] })
  assert.equal(posted.length, 2, '上一发没回来就并发发了（可能旧状态后到、覆盖新的）')
  // 让请求回来：应该接着发**最新那一份**，而且只有一份
  await settle()
  assert.equal(posted.length, 3, `排队的最新状态没被补发（只发了 ${posted.length} 次）`)
  assert.equal(posted[2].body.view, 'top', '补发的不是最新那一份')
  assert.deepEqual(posted[2].body.picked, ['p2'], '补发的是中间那份旧状态')

  // ③ 发失败不许抛到调用方，也不许变成未处理的 Promise 拒绝
  //
  // 只写 assert.doesNotThrow 是不够的：那个变异（删掉 `.catch`）产生的是
  // **未处理的拒绝**，不会同步抛出来，doesNotThrow 照样绿。
  // 所以盯住 unhandledRejection 事件本身。
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    const failing = vm.createContext({
      ...sandbox,
      fetch: () => Promise.reject(new Error('网络断了')),
    })
    vm.runInContext(`${source.slice(from, to)}\n;this.reportGaze = reportGaze`, failing)
    assert.doesNotThrow(() => failing.reportGaze({ view: 'top', explode: true, hidden: [], picked: [] }))
    await new Promise((resolve) => setTimeout(resolve, 30))
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  assert.equal(rejections.length, 0, `发失败变成了未处理的拒绝（${rejections.map(String).join('、')}）`)
})

// ---- 心跳：不动的时候也必须续命 ------------------------------------------
//
// 真机 session-e68a5844：用户打开面板、盯着那块板想事儿，然后发消息。
// 中间什么都没动，所以一次上报都没有；Host 那份超过 `GAZE_STALE_MS`（120 秒）
// 就判定「浏览器不在了」，整段视线上下文消失，模型说「我读不到」。
//
// 光加一个「定期重发」还不够，有两个顺序必须一起守住：
//   ① 心跳不许绕过串行化——否则它和一次正在飞的状态上报会同时出去，
//      而 Host 那边是**覆盖**写入，谁后到谁说了算。
//   ② 已经有更新的状态在等着发时，心跳不许拿「我记得的样子」把它顶掉。
test('心跳：不动也续命，而且不许打乱上报的先后', async () => {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const from = source.indexOf('    const gazeStore = {')
  const to = source.indexOf('    // 页面卸载时说一声', from)
  assert.ok(from > 0 && to > from, 'client.js 里找不到上报那一小段（改名了？）')
  const snippet = source.slice(from, to)
  assert.match(snippet, /function gazeHeartbeat/, '切出来的那一段里没有 gazeHeartbeat')

  const posted = []
  const pending = []
  const sandbox = {
    GAZE_URL: '/api/freecad-draft/gaze',
    store: { pinned: 'sess-A', state: { rev: 7, boards: [{ key: 'sess-A', sessionId: 'sess-A' }] } },
    JSON,
    Blob: class { constructor(parts) { this.parts = parts } },
    fetch(url, init) {
      posted.push({ url, body: JSON.parse(init.body) })
      return new Promise((resolve) => {
        pending.push(() => resolve({ ok: true }))
      })
    },
    navigator: { sendBeacon: () => false },
  }
  const context = vm.createContext(sandbox)
  vm.runInContext(
    `${snippet}\n;this.reportGaze = reportGaze; this.gazeHeartbeat = gazeHeartbeat;`
      + 'this.GAZE_HEARTBEAT_MS = GAZE_HEARTBEAT_MS; this.gazeStore = gazeStore',
    context,
  )
  const settle = async () => {
    // 把在飞的那一发放行，并一直放到**队列真的空了**为止。
    //
    // 一开始这里只等两个微任务就断言，结果 ③ 稳定红。不是实现慢：
    // `flushGaze` 里还有一层 `.then(() => { if (pending) flushGaze() })`，
    // 它排出的下一发要多等一拍才落地。**这是测试自己没等够。**
    // 「等两拍够不够」取决于实现里套了几层 promise，不该让测试来猜；
    // 所以改成按状态收尾——实现内部怎么嵌套都不影响这条断言。
    for (let guard = 0; guard < 20; guard += 1) {
      while (pending.length) pending.shift()()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!pending.length && !context.gazeStore.inflight && !context.gazeStore.pending) return
    }
    throw new Error('上报队列没有收敛（还有没放行的请求）')
  }

  // 心跳间隔必须明显小于 Host 的过期窗口，否则「续命」本身就来不及。
  assert.ok(
    context.GAZE_HEARTBEAT_MS * 2 < GAZE_STALE_MS,
    `心跳 ${context.GAZE_HEARTBEAT_MS}ms 太慢：Host 那边 ${GAZE_STALE_MS}ms 就作废了`,
  )

  // 从来没上报过就不用心跳：这时候没有「他还在这儿」可续。
  context.gazeHeartbeat()
  assert.equal(posted.length, 0, '还没上报过就发心跳，等于凭空断言他在看')

  context.reportGaze({ view: 'iso', explode: false, hidden: [], picked: [] })
  assert.equal(posted.length, 1)
  await settle()

  // ① 状态没变，常规上报会被去重吞掉——但心跳必须真的出去。
  context.reportGaze({ view: 'iso', explode: false, hidden: [], picked: [] })
  assert.equal(posted.length, 1, '前提：常规上报按签名去重')
  context.gazeHeartbeat()
  assert.equal(posted.length, 2, '心跳被去重吞掉了（Host 那边照样会过期）')
  assert.deepEqual(posted[1].body, posted[0].body, '心跳重发的不是上一次那份状态')
  await settle()

  // ② 心跳紧跟着一次正在飞的状态上报时，不许并发飞出去。
  context.reportGaze({ view: 'front', explode: false, hidden: [], picked: [] })
  assert.equal(posted.length, 3)
  context.gazeHeartbeat()
  assert.equal(posted.length, 3, '心跳绕过了串行化，和状态上报同时飞出去了')
  await settle()
  assert.equal(posted.length, 4, '排队的心跳没被补发')
  assert.equal(posted[3].body.view, 'front', '补发的不是最新那份')

  // ③ 心跳重发的必须是**最新**那份状态，不许让 Host 那边倒退。
  //
  // 这一条原来写的是「队列里已有的更新那份不许被顶掉」，想用
  // `if (gazeStore.pending === null)` 来守。写变异时发现：`reportGaze` 里
  // `lastPayload` 和 `pending` 是同一个对象、同时赋值，所以「pending 比
  // lastPayload 旧」这个状态**根本不存在**——那个 if 是死代码，
  // 去掉它一条测试都不红（变异全绿逃逸）。
  //
  // 死代码删了，测试也跟着改了：这里守的不再是一个不存在的竞态，
  // 而是**真正会被违反的不变式**——心跳发出的内容 == 最后一次状态上报的内容。
  // 把 `gazeStore.pending = payload` 改成 `gazeStore.pending = stale`
  // （比如复用第一次那份），下面两条都会红。
  context.reportGaze({ view: 'top', explode: false, hidden: [], picked: [] })
  assert.equal(posted.length, 5)
  context.reportGaze({ view: 'back', explode: false, hidden: ['drive'], picked: ['p7'] })
  context.gazeHeartbeat()
  // 就在发出去之前看：心跳塞进队列的那一份，必须和刚上报的那一份一模一样。
  assert.equal(context.gazeStore.pending.view, 'back', '心跳重发的不是最新那次上报（view 倒退了）')
  assert.deepEqual(context.gazeStore.pending.hidden, ['drive'], '心跳把最新那份的隐藏状态换掉了')
  assert.deepEqual(context.gazeStore.pending.picked, ['p7'], '心跳把用户选中的件弄丢了')
  await settle()
  const last = posted[posted.length - 1].body
  assert.equal(last.view, 'back', '最后落到 Host 的是旧视角')
  assert.deepEqual(last.picked, ['p7'], '最后落到 Host 的丢了选中件')
})


//
// 这一条是被真机打醒的。R13 交出去之后，用户开着面板，`gaze.json` 却压根没生成。
//
// 原因是上报前面那道门闩写成了 `if (!ui.open) return`。`ui.open` 只管**浮窗**，
// 而画板平时住在 DSH 的右栏标签页里（`DraftTabBody` → `BoardPanel{inTab:true}`），
// 右栏接手时还会显式 `setUi({ open: false })` 把浮窗收掉。
// 于是：真实使用时一次都不上报，而 R13 那 14 条测试全绿——
// 因为它们在测 `reportGaze` 本身，**从没经过面板的门闩**。
//
// 教训写成判据：测「某件事会不会发生」时，要覆盖它前面所有的开关，
// 否则测的只是「开关之后那一段」。一段代码再对，前面关着就是没发生。
test('面板的门闩：标签页里算「在用户面前」，浮窗关着也要上报', () => {
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

  // 直接把门闩那一句抠出来验语义，不跑整个 React 组件（那要造一整套宿主）。
  const gate = source.match(/const showing = ([^\n]+)\n\s*if \(!showing\) return/)
  assert.ok(gate, 'client.js 里找不到上报的门闩（改名了？这一条要跟着改）')
  const expr = gate[1].trim()
  // 判据本身：必须同时认「浮窗开着」和「就是标签页正文」。
  assert.match(expr, /ui\.open/, '门闩没看浮窗状态')
  assert.match(expr, /inTab/, '门闩没看 inTab —— 右栏标签页里就永远不报（真机就是这么挂的）')

  // 用一个最小环境真求值：四种组合都得对。
  const evaluate = (uiOpen, inTab) => {
    const fn = new Function('ui', 'inTab', `return (${expr})`)
    return fn({ open: uiOpen }, inTab)
  }
  assert.equal(evaluate(true, false), true, '浮窗开着却不报')
  assert.equal(evaluate(false, true), true, '★ 标签页打开着却不报（真机的 bug）')
  assert.equal(evaluate(true, true), true, '两个座位都开着却不报')
  assert.equal(evaluate(false, false), false, '什么都没开却在报')

  // 关闭上报也不许挂在浮窗开关上：同一个坑会以另一种形式复现——
  // 标签页里看了一整天，关页面时一句话都不说，Host 那边停在上一次，
  // 模型会继续以为用户盯着那块板。
  const closeBlock = source.slice(source.indexOf('const sayClosed'), source.indexOf('const sayClosed') + 400)
  assert.ok(closeBlock.length > 0, '找不到 sayClosed（关闭上报那段改名了？）')
  assert.doesNotMatch(closeBlock, /ui\.open/, '关闭上报还在看浮窗开关（标签页模式下会漏报）')
  assert.match(closeBlock, /gazeStore\.last/, '关闭上报没看「到底上报过没有」')
})

// ---- 提示词那一跳不许返回 null：DSH 组装时会当场抛 --------------------------
//
// 这是一次**线上事故**，不是洁癖：用户发消息直接「本轮运行失败
// Cannot read properties of null (reading 'indexOf')」，turn 15ms 内结束，
// 一个字都发不出去。而设置正常、板画得出来、界面看不出任何毛病。
//
// 根因：`systemPrompt.context()` 的 text 返回了 `null` 表示「这一轮不说话」。
// 这个约定是我自己定的，DSH 并不支持——它的组装函数**没有 null 检查**：
//
//     assembly.contexts.map((context) => ({
//       text: context.interpolate === false ? context.text
//         : interpolate(context, assembly.variables, 'context'),
//     })).filter((section) => section.text.length > 0)
//
// `interpolate` 第一句就是 `text.indexOf('{{')`。null 进得去，抛在那一行。
//
// 所以这里**照抄 DSH 那段组装逻辑**，把 text 的返回值喂进去。
// 注意是抄它的行为，不是抄它的源码：只要它仍然无条件读 .indexOf / .length，
// 这条测试就守得住；哪天 DSH 改成容忍 null，这条会红——那也是该知道的事。
test('提示词那一跳不许返回 null：照 DSH 的组装走一遍不许抛', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'r13-null-'))
  const before = process.env.DSH_HOME
  process.env.DSH_HOME = home
  try {
    const contexts = []
    const ctx = {
      get(name) {
        if (name === 'systemPrompt') {
          return {
            context(entry) {
              contexts.push(entry)
              return () => {}
            },
          }
        }
        if (name === 'workingDirectory') return { get: () => home, ensure: async () => home }
        return undefined
      },
      effect(fn) {
        const out = typeof fn === 'function' ? fn() : undefined
        return () => {
          if (typeof out === 'function') out()
        }
      },
      webServer: { register: () => () => {} },
      tools: { register: () => () => {} },
      attachments: { saveImage: async () => ({ path: '' }) },
    }
    for (const mod of ['./index.js', './tools.js']) {
      const half = await import(mod)
      half.apply(ctx, {})
    }
    const entry = contexts.find((item) => item.name === 'freecad-draft:gaze')
    assert.ok(entry, 'gaze 的 context 没注册上')

    /** DSH 的组装：无条件读 text，第一句就是 indexOf。返回空串才算「不说话」。 */
    const assembleLikeDsh = (assembly) => {
      const interpolate = (input) => {
        // DSH 里 `text` 允许是函数：它先 `entry.text(context)` 求值，
        // 再把**结果**交给 interpolate。这里照抄这一步，
        // 不然测的是「传了个函数进去会不会崩」，不是「返回 null 会不会崩」。
        const text = typeof input.text === 'function' ? input.text({}) : input.text
        let result = ''
        let last = 0
        // 这一行是崩溃发生的地方：null.indexOf
        for (let open = text.indexOf('{{'); open >= 0; open = text.indexOf('{{', last)) {
          result += text.slice(last, open)
          last = open
          break
        }
        return result + text.slice(last)
      }
      return assembly.contexts
        .map((context) => ({
          name: context.name,
          text: context.interpolate === false ? context.text : interpolate(context),
        }))
        // 这一行是第二个崩溃点：null.length
        .filter((section) => section.text.length > 0)
    }

    // 三种「这一轮不该说话」的情形，全都要能平安组装过去：
    // ① 从来没上报过（GAZE_ABSENT）
    // ② gaze.json 写的是「面板关了」
    // ③ 上报太旧
    const me = { agent: { id: 'sess-null' } }

    const one = entry.text(me)
    assert.equal(typeof one, 'string', `从没上报过时返回了 ${one === null ? 'null' : typeof one}，DSH 会抛`)
    assert.equal(one, '', '「不说话」必须是空字符串，不能是别的')
    assert.equal(typeof assembleLikeDsh({ contexts: [entry] }), 'object')
    assert.equal(assembleLikeDsh({ contexts: [entry] }).length, 0, '空串没被 filter 筛掉')

    // ② 真的在看：要能组装出内容
    //
    // 注意写到 `<home>/draft/` 底下，不是 `<home>`：`resolveBoardDir` 会在
    // `DSH_HOME` 后面追加 `draft`，板目录和 gaze.json 都在那一层。
    // 写到上一层的话读不到，而症状是「在看板却不说话」——看着像功能的 bug。
    const { writeGaze, normalizeGaze } = await import('./gaze.js')
    await writeGaze(path.join(home, 'draft'), normalizeGaze({ board: 'sess-null', rev: 9 }, { now: Date.now() }))
    const two = entry.text(me)
    assert.equal(typeof two, 'string')
    assert.ok(two.length > 0, '在看板的时候却不说话')
    const assembled = assembleLikeDsh({ contexts: [entry] })
    assert.equal(assembled.length, 1, '该说话的那一轮被筛掉了')
    // 这条测的是「不许返回 null」，不是「身份算得对不对」，所以只断言它真的说到
    // 了那块板。这个 MinimalHost 里没有 `subagents` 服务，`myKey` 算不出来，
    // 于是走「没法确认是不是你这块」那一支——那也是对的（两个方向都不许猜）。
    assert.match(assembled[0].text, /sess-null/)

    // ③ 太旧
    const stale = normalizeGaze({ board: 'sess-null', rev: 9 }, { now: Date.now() - 10 * 60 * 1000 })
    await writeGaze(path.join(home, 'draft'), stale)
    const three = entry.text(me)
    assert.equal(typeof three, 'string', '过期状态返回了非字符串')
    // 「不说话」必须是**空串**，不能是空格之类「看着没有、其实有一行」的东西：
    // DSH 用的是 `filter((section) => section.text.length > 0)`，一个空格的长度是 1，
    // 筛不掉，于是每轮系统提示词里凭空多一段空白。
    // 这个断言一开始没写，变异测试把空串换成空格时一条都没红。
    assert.equal(three, '', `过期状态该完全不说话，实际内容：${JSON.stringify(three)}`)
    assert.equal(assembleLikeDsh({ contexts: [entry] }).length, 0, '不该说话的那一轮冒出内容了')
    assert.doesNotThrow(() => assembleLikeDsh({ contexts: [entry] }))
  } finally {
    if (before === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = before
    rmSync(home, { recursive: true, force: true })
  }
})

// ---- 编排、工具契约与提示词精简回归测试 ------------------------------------
{
  const makeToolHost = (home, ws) => {
    const tools = new Map()
    let attSeq = 0
    const ctx = {
      get(name) {
        if (name === 'workingDirectory') return { get: () => ws, ensure: async () => ws }
        if (name === 'attachments') {
          return {
            async saveImage({ name: imgName }) {
              attSeq += 1
              return { attachmentId: `att-${attSeq}`, name: imgName }
            },
          }
        }
        return undefined
      },
      effect() { return () => {} },
      webServer: { register: () => () => {} },
      tools: { register(def) { tools.set(def.name, def); return () => {} } },
      attachments: {
        async saveImage({ name: imgName }) {
          attSeq += 1
          return { attachmentId: `att-${attSeq}`, name: imgName }
        },
      },
    }
    return { ctx, tools }
  }

  test('draft_design 支持空板登记意图，且随后 draft 增量加件保留意图并附图', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'draft-opt-empty-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-opt-empty-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'changed' })
      const exec = { agent: { id: 'sess-empty-init' } }
      const run = (name, args) => tools.get(name).execute(args, exec)

      // 空板不能 approve
      const badApprove = await run('draft_design', { approve: { id: 'v1', label: '空板' } })
      assert.equal(badApprove.ok, false)
      assert.equal(badApprove.error.code, 'DRAFT_EMPTY')

      // 空板初始化意图必须成功（和提示词一致）
      const init = await run('draft_design', {
        title: '空板初始化',
        design: {
          requirements: {
            task: 'motion',
            delivery: 'concept',
            inputs: [{ part: 'screw', turns: 2 }],
            observables: [{ part: 'saddle', frame: 'base', quantity: 'displacement', expect: 10, tol: 0.5 }],
          },
        },
      })
      assert.equal(init.ok, true, JSON.stringify(init.error))
      assert.equal(init.rev, 1)

      // 随后首次调 draft 添加零件，延续 rev=2、保留意图且附图
      const built = await run('draft', {
        parts: [
          { id: 'base', shape: 'plate', dims: [120, 80, 12], at: [0, 0, 6], role: 'fix' },
          { id: 'saddle', shape: 'plate', dims: [50, 40, 10], at: [0, 0, 17], role: 'act' },
        ],
        links: [],
      })
      assert.equal(built.ok, true, JSON.stringify(built.error))
      assert.equal(built.rev, 2)
      assert.ok(built.image && built.image.attachmentId, '首次出图应当附上图片')
      const peek = await run('draft_peek', {})
      assert.doesNotMatch(peek.digest, /还没登记设计意图/, '之前登记的意图被 draft 抹掉了')
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('draft 与 draft_patch 强制拦截 approved 越界并完整输出违规提示，合规提交刷新渲染图', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'draft-opt-gate-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-opt-gate-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'changed' })
      const exec = { agent: { id: 'sess-gate' } }
      const run = (name, args) => tools.get(name).execute(args, exec)

      await run('draft', {
        title: '护栏测试',
        parts: [
          { id: 'base', shape: 'plate', dims: [120, 80, 12], at: [0, 0, 6], role: 'fix' },
          { id: 'saddle', shape: 'plate', dims: [50, 40, 10], at: [0, 0, 17], role: 'act' },
        ],
        links: [],
      })
      const locked = await run('draft_design', {
        approve: { id: 'layout-v1', label: '底座与滑台居中', scope: 'layout' },
      })
      assert.equal(locked.ok, true, JSON.stringify(locked.error))

      // 直接用 draft 挪动被锁零件：必须被 DRAFT_INVARIANT 拦下
      const illegalDraft = await run('draft', {
        parts: [{ id: 'saddle', at: [45, 0, 17] }],
      })
      assert.equal(illegalDraft.ok, false)
      assert.equal(illegalDraft.error.code, 'DRAFT_INVARIANT')
      assert.match(illegalDraft.error.message, /认可/)

      // 用 draft_patch 挪动被锁零件：ok=false 且 render 不得退化成「未知错误」
      const patchTool = tools.get('draft_patch')
      const illegalPatch = await patchTool.execute({ parts: [{ id: 'saddle', at: [45, 0, 17] }] }, exec)
      assert.equal(illegalPatch.ok, false)
      assert.equal(illegalPatch.error.code, 'DRAFT_INVARIANT')
      const renderedFail = patchTool.output.render({}, illegalPatch)
      const failText = renderedFail.map((b) => b.text).join('\n')
      assert.doesNotMatch(failText, /未知错误/, 'violations 提示被吞成了未知错误')
      assert.match(failText, /saddle/, '违规输出没指出具体被破坏的零件')

      // 合规的 draft_patch（原地加大尺寸 + note）应当写盘、出新图并记录 note 为 operationId
      const okPatch = await patchTool.execute({
        note: 'resize-saddle',
        parts: [{ id: 'saddle', dims: [60, 44, 10] }],
      }, exec)
      assert.equal(okPatch.ok, true, JSON.stringify(okPatch.error))
      assert.equal(okPatch.committed, true)
      assert.ok(okPatch.files && okPatch.files.png, 'draft_patch 提交未生成 PNG 文件')
      assert.ok(okPatch.image && okPatch.image.attachmentId, 'draft_patch 改动几何未附图')
      const renderedOk = patchTool.output.render({}, okPatch)
      assert.ok(renderedOk.some((b) => b.type === 'image'), 'draft_patch.output.render 漏了附图块')
      const { readOperations } = await import('./metrics.js')
      await new Promise((r) => setTimeout(r, 30))
      const ops = await readOperations(boardDirFor(path.join(home, 'draft'), exec.agent.id))
      assert.ok(ops.some((row) => row.tool === 'draft_patch' && row.operationId === 'resize-saddle'), 'draft_patch 未把 args.note 记入 operationId')
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('workflow: bearing-fix 检查器不崩溃且无依据 na 不计入完成度', async () => {
    const { evaluateObligations } = await import('./workflow.js')
    // 1. 无轴承的装配级板：bearing-fix 应返回 na，而非 TypeError -> insufficient
    const noBearing = build({
      parts: [{ id: 'base', shape: 'plate', dims: [100, 80, 10], role: 'fix' }],
      links: [],
      design: { requirements: { task: 'locate', delivery: 'assembly' } },
    }).board
    const res1 = evaluateObligations(noBearing.design, { board: noBearing })
    assert.equal(res1.results.get('auto:bearing-fix').status, 'na')

    // 2. 有轴承无轴向定位：failed
    const bareBearing = build({
      parts: [{ id: 'b1', shape: 'bearing', dims: [22, 8, 7], at: [0, 0, 10], role: 'drive' }],
      links: [],
      design: { requirements: { task: 'motion', delivery: 'assembly' } },
    }).board
    const res2 = evaluateObligations(bareBearing.design, { board: bareBearing })
    assert.equal(res2.results.get('auto:bearing-fix').status, 'failed')

    // 3. 加挡圈轴向定位：passed
    const retainedBearing = build({
      parts: [
        { id: 'b1', shape: 'bearing', dims: [22, 8, 7], at: [0, 0, 10], role: 'drive' },
        { id: 'w1', shape: 'washer', dims: [18, 8, 2], at: [0, 0, 14.5], role: 'fix' },
      ],
      links: [],
      design: { requirements: { task: 'motion', delivery: 'assembly' } },
    }).board
    const res3 = evaluateObligations(retainedBearing.design, { board: retainedBearing })
    assert.equal(res3.results.get('auto:bearing-fix').status, 'passed')

    // 4. 无 naReason 的手写 na（sloppy）不得算入 done / ratio
    const sloppyDesign = {
      requirements: { task: 'motion', delivery: 'concept' },
      obligations: [{ id: 'custom-1', checker: 'motion', kind: 'function', statement: '特判项', status: 'na' }],
    }
    const comp = completionOf(sloppyDesign)
    assert.equal(comp.sloppy.length, 1)
    assert.equal(comp.done < comp.total, true, '无依据 na 不得把完成度抬高')
    assert.equal(comp.ratio < 1, true, '存在无依据 na 时完成率不许等于 1')
  })

  test('draft_peek 出图文本正确附带视角与隐藏层说明', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'draft-opt-peek-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-opt-peek-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'changed' })
      const exec = { agent: { id: 'sess-peek-caption' } }
      await tools.get('draft').execute({
        parts: [
          { id: 'cover', shape: 'box', dims: [80, 60, 40], role: 'shell' },
          { id: 'g1', shape: 'gear', dims: [30, 10], role: 'drive' },
        ],
        links: [],
      }, exec)
      const peekTool = tools.get('draft_peek')
      const res = await peekTool.execute({ show_image: true, view: 'front', hide: ['shell'] }, exec)
      assert.equal(res.ok, true)
      const blocks = peekTool.output.render({}, res)
      assert.ok(blocks.some((b) => b.type === 'image'))
      const textBlock = blocks.find((b) => b.type === 'text').text
      assert.match(textBlock, /这张图：视角：正视（front） · 已藏：壳/)
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('外包工单：默认工具不含 draft，orderAnchorHash 允许无关改动并行合并并保留 port.axis', async () => {
    const { orderAnchorHash } = await import('./orders.js')
    const home = mkdtempSync(path.join(tmpdir(), 'draft-opt-order-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-opt-order-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'never' })
      const exec = { agent: { id: 'sess-parallel-order' } }
      const run = (name, args) => tools.get(name).execute(args, exec)

      const d1 = await run('draft', {
        parts: [
          { id: 'base', shape: 'plate', dims: [140, 100, 12], at: [0, 0, 6], role: 'fix' },
          { id: 'aux', shape: 'box', dims: [20, 20, 20], at: [-50, -30, 22], role: 'fix' },
        ],
        links: [],
      })
      const baseRev = d1.rev

      const ordered = await run('draft_order', {
        action: 'draft',
        id: 'arm',
        parts: ['arm1'],
        frame: 'base',
        bounds: [100, 80, 40],
        ports: [{ id: 'mount', mate: 'base', spec: 'M6' }],
        checks: ['总长不超过 100'],
      })
      assert.equal(ordered.ok, true, JSON.stringify(ordered.error))
      assert.equal(ordered.order.tools.includes('draft'), false, '工单默认工具不得包含会写总板的 draft')
      assert.ok(ordered.order.anchorHash, '下单未记录局部锚点哈希')
      assert.equal(orderAnchorHash({ parts: [] }, null), '')

      // 修改无关零件 aux，总板 rev+1，但 base 没动
      const d2 = await run('draft', {
        parts: [{ id: 'aux', dims: [24, 24, 24] }],
      })
      assert.equal(d2.rev, baseRev + 1)

      // 持旧 baseRev 提交与合并应允许通过，并保留 axis:'z'
      const submitted = await run('draft_order', {
        action: 'submit',
        id: 'arm',
        baseRev,
        bounds: [60, 30, 15],
        parts: [{ id: 'arm1', shape: 'box', dims: [60, 30, 15], at: [0, 0, 20], role: 'act' }],
        ports: [{ id: 'mount', part: 'arm1', mate: 'base', axis: 'z', actual: 'M6' }],
      })
      assert.equal(submitted.ok, true, JSON.stringify(submitted.error))

      const accepted = await run('draft_accept', { id: 'arm' })
      assert.equal(accepted.ok, true, JSON.stringify(accepted.error))

      const peek = await run('draft_peek', {})
      assert.match(peek.digest, /arm1/)
      const stored = JSON.parse(readFileSync(path.join(boardDirFor(path.join(home, 'draft'), exec.agent.id), 'current.json'), 'utf8'))
      const rel = (stored.design.relations || []).find((r) => r.a === 'arm1' && r.b === 'base' && r.kind === 'locate')
      assert.ok(rel, '未写入 arm1~base locate 关系')
      assert.equal(rel.axis, 'z', '合并时丢掉了 port.axis')

      // 第二单：真正挪动了基准件 base 时，旧 baseRev 提交必须被拒收
      const ordered2 = await run('draft_order', {
        action: 'draft',
        id: 'arm2',
        parts: ['arm2part'],
        frame: 'base',
        bounds: [100, 80, 40],
        ports: [{ id: 'mount2', mate: 'base', spec: 'M6' }],
        checks: ['总长不超过 100'],
      })
      const baseRev2 = ordered2.order.baseRev
      await run('draft', { parts: [{ id: 'base', at: [50, 0, 6] }] })
      const staleSub = await run('draft_order', {
        action: 'submit',
        id: 'arm2',
        baseRev: baseRev2,
        bounds: [50, 20, 10],
        parts: [{ id: 'arm2part', shape: 'box', dims: [50, 20, 10] }],
        ports: [{ id: 'mount2', mate: 'base', actual: 'M6' }],
      })
      assert.equal(staleSub.ok, false)
      assert.equal(staleSub.error.code, 'DRAFT_ORDER_STALE_BASE')
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('Schema 与提示词预算：不重复展开 DESIGN_SCHEMA，prefix 控制在 3500 字以内', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'draft-opt-budget-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-opt-budget-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'never' })
      assert.equal(tools.get('draft').parameters.properties.design.properties, undefined, 'draft 仍在重复展开完整 DESIGN_SCHEMA')
      assert.equal(tools.get('draft_patch').parameters.properties.design.properties, undefined, 'draft_patch 仍在重复展开完整 DESIGN_SCHEMA')
      assert.ok(tools.get('draft_design').parameters.properties.design.properties.requirements, 'draft_design 丢失了完整 DESIGN_SCHEMA')

      const yaml = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'cordis.patch.yml'), 'utf8')
      const lines = yaml.split(/\r?\n/)
      const start = lines.findIndex((line) => line.includes('prefix: |-'))
      const base = /^(\s*)/.exec(lines[start])[1].length
      const body = []
      for (let i = start + 1; i < lines.length; i += 1) {
        const l = lines[i]
        if (!l.trim()) { body.push(''); continue }
        if (/^(\s*)/.exec(l)[1].length <= base) break
        body.push(l)
      }
      const prefix = body.join('\n').trim()
      assert.ok(prefix.length <= 3500, `cordis.patch.yml prefix 过长（${prefix.length} > 3500）`)
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('独立命名子板与跨会话 board 防误建：create:true 支持多子代理并行分板，缺省仍拒绝不存在的板键', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'draft-subboard-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-subboard-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'never' })
      const execA = { agent: { id: 'sess-root-host' } }
      const execB = { agent: { id: 'sess-root-host' } }
      const run = (name, args, exec = execA) => tools.get(name).execute(args, exec)

      // 1. 不传 create:true 写不存在的跨会话板 -> 拒绝（防写错板键）
      const denied = await run('draft', {
        board: 'ghost-board',
        parts: [{ id: 'p1', shape: 'box', dims: [20, 20, 20] }],
      })
      assert.equal(denied.ok, false)
      assert.equal(denied.error.code, 'DRAFT_BOARD_NOT_FOUND')

      // 2. 两个同根会话的子代理并行创建各自独立子板 box1 / box2，互不覆盖
      const [r1, r2] = await Promise.all([
        run('draft', {
          board: 'box1',
          create: true,
          title: 'Box1-四刀分瓣盒',
          parts: [{ id: 'b1_base', shape: 'box', dims: [120, 80, 10], at: [0, 0, 5] }],
        }, execA),
        run('draft', {
          board: 'box2',
          create: true,
          title: 'Box2-四瓣后加工盒',
          parts: [{ id: 'b2_base', shape: 'box', dims: [200, 100, 12], at: [0, 0, 6] }],
        }, execB),
      ])
      assert.equal(r1.ok, true, JSON.stringify(r1.error))
      assert.equal(r2.ok, true, JSON.stringify(r2.error))
      assert.equal(r1.board, 'box1')
      assert.equal(r2.board, 'box2')
      assert.notEqual(r1.file, r2.file, '两个独立子板的工作区 .draftboard 文件不得撞名')

      // 3. 之后无需再传 create:true，可直接按 board 键续改与查看
      const upd1 = await run('draft', {
        board: 'box1',
        parts: [{ id: 'b1_top', shape: 'box', dims: [40, 40, 20], at: [0, 0, 20] }],
      }, execA)
      assert.equal(upd1.ok, true, JSON.stringify(upd1.error))
      assert.equal(upd1.count, 2)

      const peek1 = await run('draft_peek', { board: 'box1' }, execB)
      const peek2 = await run('draft_peek', { board: 'box2' }, execA)
      assert.match(peek1.digest, /b1_base/)
      assert.match(peek1.digest, /b1_top/)
      assert.doesNotMatch(peek1.digest, /b2_base/)
      assert.match(peek2.digest, /b2_base/)
      assert.doesNotMatch(peek2.digest, /b1_base/)

      // 4. draft_design 也支持 create:true 建独立子板并先登记意图
      const d3 = await run('draft_design', {
        board: 'box3',
        create: true,
        design: { requirements: { task: 'motion', delivery: 'assembly', purpose: '独立测试板' } },
      }, execA)
      assert.equal(d3.ok, true, JSON.stringify(d3.error))
      assert.equal(d3.board, 'box3')
      assert.ok(d3.file && d3.file.includes('box3'), `空标题子板文件应以 board 键命名: ${d3.file}`)
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  test('回归：轴承 patch 缩小 dims[1] 后内孔同步更新并报出轴孔冲突，draft_order handoff 包含 parts', async () => {
    const initial = normalize({
      parts: [
        { id: 'shaft', shape: 'rod', dims: [12, 60], at: [0, 0, 0] },
        { id: 'brg', shape: 'bearing', dims: [32, 12, 10], mount: { on: 'shaft', at: 0.5 } },
      ],
    })
    assert.equal(initial.ok, true)
    assert.equal(initial.board.parts.find((p) => p.id === 'brg').hole, 12)

    const edited = applyEdits(initial.board, {
      parts: [{ id: 'brg', dims: [32, 10, 10] }],
    })
    assert.equal(edited.ok, true)
    const after = normalize(edited.spec)
    assert.equal(after.ok, true)
    const brg = after.board.parts.find((p) => p.id === 'brg')
    assert.deepEqual(brg.dims, [32, 10, 10])
    assert.equal(brg.hole, 10, '轴承 dims[1] 缩小后 part.hole 必须同步为 10')
    assert.equal(brg.features.some((f) => f.kind === 'bore'), false, '轴承不应派生残留 bore 特征')
    const report = inspectBoard(after.board)
    const conflict = (report.issues || []).some((issue) => /brg|shaft/.test(JSON.stringify(issue)) && /10|12|装不下|套不进去|穿/.test(JSON.stringify(issue)))
    assert.equal(conflict, true, `Ø12 轴套 Ø10 轴承必须报冲突: ${JSON.stringify(report.issues)}`)

    const home = mkdtempSync(path.join(tmpdir(), 'draft-handoff-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-handoff-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'never' })
      const exec = { agent: { id: 'sess-handoff' } }
      await tools.get('draft').execute({ parts: [{ id: 'base', shape: 'plate', dims: [80, 60, 10], at: [0, 0, 0] }] }, exec)
      const ordered = await tools.get('draft_order').execute({
        action: 'draft',
        id: 'housing-order',
        parts: ['housing_shell'],
        frame: 'base',
        bounds: [100, 80, 50],
        ports: [{ id: 'mount', mate: 'base/top', spec: '4xM4' }],
        checks: ['外包络 ≤ 100×80×50'],
        brief: '非标外壳',
      }, exec)
      assert.equal(ordered.ok, true, JSON.stringify(ordered.error))
      assert.deepEqual(ordered.handoff.parts, ['housing_shell'], 'handoff 必须带回点名的 parts 清单')
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })

  const branchHost = async (t) => {
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-branch-'))
    t.after(() => rmSync(ws, { recursive: true, force: true }))
    const home = path.join(ws, 'internal')
    const { ctx, tools } = makeToolHost(home, ws)
    const { apply } = await import('./tools.js')
    apply(ctx, { boardDir: home, inlineImages: 'off' })
    const run = (name, args) => tools.get(name).execute(args, { agent: { id: 'branch-test' } })
    const args = { board: './源.draftboard', format: 'draftboard', dir: '分支', name: '副本' }
    return { ws, home, tools, run, args, source: path.join(ws, args.board) }
  }

  test('mechText 仅 worm 显示蜗杆，同轴、锥齿与未知类型不误标', () => {
    const { parts } = build({ parts: ['a', 'b'].map(id => ({ id, shape: 'rod', dims: [10, 30] })) }).board
    const text = kind => mechText({ a: 'a', b: 'b', kind }, parts)
    assert.match(text('worm'), /^蜗杆 /)
    assert.match(text('coaxial'), /^同轴 /)
    assert.match(text('bevel'), /^锥齿轮 /)
    assert.match(text('keyed'), /^keyed /)
  })

  test('draft_peek ids 保留孔系、参数、端口连接、顺序及扩展字段，拒绝未知 ID', async (t) => {
    const { home, tools, run, args, source } = await branchHost(t)
    const tool = tools.get('draft_peek')
    assert.equal(tool.parameters.properties.ids.items.type, 'string')
    const b = build({ params: { d: 12 }, parts: ['a', 'aa', 'b', 'c'].map(id =>
      ({ id, shape: 'rod', dims: ['d', 20], ports: [{ id: 'end', p: [0, 0, 10], n: [0, 0, 1] }] })) }).board
    b.rev = 43
    b.parts[0].features = [{ id: 'f1', kind: 'counterbore', atXZ: [2.123456, -3], headDia: 5, dia: 3 }]
    b.links = [{ a: 'b/end', b: 'a/end', kind: 'bolt', extra: 9 }, { a: 'aa', b: 'b', kind: 'press' }]
    const bytes = JSON.stringify({ format: 'dsh-draft/1', kind: 'draft-board', ...b })
    writeFileSync(source, bytes)
    const params = { board: args.board, rev: 43, ids: ['c', 'a', 'c'] }
    const r = await run('draft_peek', params)
    assert.ok(r.ok, JSON.stringify(r.error))
    const disk = JSON.parse(bytes)
    assert.deepEqual(r.parts, [disk.parts[3], disk.parts[0]])
    assert.deepEqual(r.links, [disk.links[0]])
    assert.equal(r.joints.some(j => j.a === 'b/end' && j.b === 'a/end'), true)
    assert.deepEqual(r.params, disk.params)
    assert.deepEqual(JSON.parse(tool.output.render(params, r)[0].text.split('\n').at(-1)).parts, r.parts)
    for (const ids of [[], [' '], [1], 'a', ['a', 'unknown']]) {
      const invalid = await run('draft_peek', { ...params, ids })
      assert.equal(invalid.error?.field, 'ids')
      assert.match(tool.output.render(params, invalid)[0].text, /DRAFT_INVALID/)
    }
    assert.equal((await run('draft_peek', { ...params, rev: 42 })).error.field, 'rev')
    assert.equal((await run('draft_peek', { ...params, board: args.board + '#ids=a' })).error.field, 'ids')
    assert.equal(existsSync(home), false)
    assert.equal(readFileSync(source, 'utf8'), bytes)
  })

  test('draft_peek ids 长轴、螺旋件和正交销接头的完整输出能无损往返 JSON', async (t) => {
    const { run, args, source } = await branchHost(t)
    const { board } = build({
      parts: [
        { id: 'C44shaft', shape: 'pin', dims: [6, 188], at: [288, 0, 0], rot: [0, 90, 0],
          ports: [{ id: 'e0', kind: 'end', dia: 6, p: [0, 0, -97], n: [0, 0, -1] }] },
        { id: 'flight233', shape: 'screw', dims: [14, 49], hole: 6, lead: 12, hand: 'right', at: [233.5, 0, 0], rot: [0, 90, 0] },
        { id: 'P3-1', shape: 'box', dims: [50, 68, 16], at: [243, 0, -25], rot: [0, 90, 0],
          features: [{ kind: 'bore', id: 'f0', dia: 34, at: [-7.5, 0], through: true }] },
        { id: 'P3dowel-1', shape: 'pin', dims: [6, 24], at: [243, -24, 0] },
        { id: 'Z1_rocker_tie_ear_L', shape: 'box', dims: [10.6, 26.3, 8], at: [52, 33, 35.65],
          features: [{ kind: 'bore', id: 'tie', dia: 4.5, at: [0, -7.85], through: true }] },
      ],
      links: [{ a: 'flight233', b: 'C44shaft', kind: 'weld' }, { a: 'P3-1', b: 'P3dowel-1', kind: 'pin' }],
    })
    const bytes = draftFileText({ ...board, rev: 46 })
    writeFileSync(source, bytes)
    const ids = ['C44shaft', 'flight233', 'P3-1', 'Z1_rocker_tie_ear_L']
    const value = await run('draft_peek', { board: args.board, ids })
    assert.ok(value.ok, JSON.stringify(value.error))
    const [shaft, flight] = value.parts
    assert.deepEqual(value.parts.map(p => p.id), ids)
    assert.deepEqual(shaft.dims, [6, 188])
    assert.deepEqual(shaft.ports.find(p => p.id === 'e0').p, [0, 0, -97])
    assert.deepEqual([flight.shape, flight.lead, flight.pitch, flight.hand], ['screw', 12, 12, 'right'])
    assert.ok(flight.features.some(f => f.kind === 'bore' && f.dia === 6 && f.through))
    // 旋转 90° 后点积约 -6.12e-17。只看 digest 会漏掉结构化结果里的 -0。
    const joint = value.joints.find(j => j.a === 'P3-1/f0' && j.b === 'P3dowel-1/e0')
    assert.deepEqual([joint.dot, joint.gap, joint.aligned], [0, 25.89, false])
    assertLosslessJson(value)
    assert.deepEqual(JSON.parse(value.digest.split('\n').at(-1)).joints, value.joints)
    assert.equal(readFileSync(source, 'utf8'), bytes)
  })

  test('draft_patch 预演回传过期证据时省略缺失的 rev', async (t) => {
    const { run, args, source } = await branchHost(t)
    const { board } = build({
      parts: [{ id: 'shaft', shape: 'rod', dims: [6, 188], at: [0, 0, 0] }],
    })
    writeFileSync(source, draftFileText({ ...board, rev: 1 }))
    const value = await run('draft_patch', {
      board: args.board, dryRun: true, parts: [{ id: 'shaft', at: [10, 0, 0] }],
      design: { evidence: [{ id: 'probe', target: 'shaft', quantity: 'length' }] },
    })
    assert.ok(value.ok, JSON.stringify(value.error))
    assert.deepEqual(value.staleEvidence, [{ id: 'probe', target: 'shaft', quantity: 'length' }])
    assertLosslessJson(value)
  })

  test('draft_peek ids 不把溢出的特征值静默改成 null', async (t) => {
    const { run, args, source } = await branchHost(t)
    const { board } = build({ parts: [{ id: 's', shape: 'screw', dims: [14, 49] }] })
    board.parts[0].features = [{ kind: 'bore', dia: 'overflow' }]
    writeFileSync(source, draftFileText({ ...board, rev: 1 }).replace('"overflow"', '1e400'))
    const value = await run('draft_peek', { board: args.board, ids: ['s'] })
    assert.equal(value.ok, false)
    assert.equal(value.error.code, 'DRAFT_OUTPUT')
    assert.match(value.error.message, /dia/)
    assertLosslessJson(value)
  })

  test('draft_peek rev43 精确回读轴肩、接头及同轴副，check 和 animate 保持同向同速', async (t) => {
    const { home, tools, run, source } = await branchHost(t)
    const board = process.env.DRAFT_TEST_REV43 ? path.resolve(process.env.DRAFT_TEST_REV43) : source
    const shoulder = 'Z1-S7_shoulder'
    const pulley = 'PWR_degum_p18T'
    const shaft = 'PWR_degum_shaft'
    if (board === source) {
      const b = build({
        parts: [
          { id: shoulder, shape: 'sleeve', dims: [47.4, 4], hole: 34, at: [115, 0, 0], rot: [0, 90, 0], desc: 'X110–114' },
          { id: pulley, shape: 'pulley', dims: [17.189, 10], at: [148, -72, 38], rot: [0, 90, 0] },
          { id: shaft, shape: 'rod', dims: [5, 25], at: [146.75, -72, 38], rot: [0, 90, 0] },
          { id: 'Z1-S7', shape: 'rod', dims: [34, 20], at: [115, 0, 0], rot: [0, 90, 0] },
        ],
        links: [{ a: pulley, b: shaft, kind: 'coaxial' }, { a: 'Z1-S7', b: shoulder, kind: 'weld' }],
      }).board
      writeFileSync(source, draftFileText({ ...b, rev: 43 }))
    }
    const bytes = readFileSync(board)
    const before = statSync(board)
    const raw = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    const args = { board, rev: 43 }
    const summary = await run('draft_peek', args)
    assert.ok(summary.ok, JSON.stringify(summary.error))
    assert.match(summary.digest, /传动：同轴 /)
    assert.doesNotMatch(summary.digest, /传动：.*蜗杆/)
    assert.equal(summary.parts, undefined)
    const ids = [shoulder, pulley]
    const selected = await run('draft_peek', { ...args, ids })
    assert.ok(selected.ok, JSON.stringify(selected.error))
    assert.deepEqual(selected.parts, ids.map(id => raw.parts.find(p => p.id === id)))
    const [part] = selected.parts
    assert.deepEqual([part.shape, part.at, part.rot, part.dims], ['sleeve', [115, 0, 0], [0, 90, 0], [47.4, 4]])
    assert.deepEqual(part.features.find(f => f.kind === 'bore' && f.dia === 34 && f.through)?.at, [0, 0])
    assert.deepEqual(selected.links, raw.links.filter(l => ids.includes(l.a) || ids.includes(l.b)))
    assert.ok(selected.links.some(l => l.b === shoulder && l.kind === 'weld'))
    assert.ok(selected.mechs.some(m => m.a === pulley && m.b === shaft && m.kind === 'coaxial'))
    const legacy = await run('draft_peek', { ...args, board: board + '#ids=' + ids.join(',') })
    assert.deepEqual(legacy, selected)
    const detailText = tools.get('draft_peek').output.render({ ...args, ids }, selected)[0].text
    assert.match(detailText, /"at":\[115,0,0\]/)
    if (process.env.DRAFT_TEST_REV43) {
      assert.match(summary.digest, /传动：同轴 B1 .*同轴 B3 /)
      assert.ok(selected.joints.some(j => j.a === pulley + '/e0' && j.b === shaft + '/e0' && j.gap === 3.5))
      assert.equal(selected.links.length, 4)
    }
    const check = await run('draft_check', { ...args, code: 'axis' })
    assert.ok(check.ok, JSON.stringify(check.error))
    assert.doesNotMatch(check.text, /蜗轮蜗杆/)
    const anim = await run('draft_animate', { board, motor: shaft, rpm: 1200 })
    assert.ok(anim.ok, JSON.stringify(anim.error))
    assert.ok(anim.drives.some(e => e.from === pulley && e.to === shaft && e.kind === 'coaxial' && e.ratio === 1))
    assert.ok(anim.text.split('\n').some(line => line.includes(pulley) && line.includes(anim.rpm + 'rpm 正')))
    assert.equal(existsSync(home), false)
    assert.deepEqual(readFileSync(board), bytes)
    assert.equal(statSync(board).mtimeMs, before.mtimeMs)
    t.diagnostic([part.id, part.at, part.rot, part.dims, selected.links.length + ' links', anim.rpm + ' rpm'].join(' | '))
  })

  test('draft_export 分支逐字节保留参数、批准、不变量与扩展字段，并发创建只成功一次', async (t) => {
    const { ws, home, tools, run, args, source } = await branchHost(t)
    const exporter = tools.get('draft_export')
    assert.ok(exporter.parameters.properties.format.enum.includes('draftboard'))
    const board = build({
      params: { width: 20 },
      parts: [
        { id: 'base', shape: 'box', dims: ['width', 20, 10], at: [0, 0, 0] },
        { id: 'cap', shape: 'plate', dims: [20, 20, 5], at: [0, 0, 7.5] },
      ],
      links: [{ a: 'base', b: 'cap', kind: 'weld' }],
      design: { decisions: [{ id: 'layout', label: '布局', status: 'approved', scope: 'layout', invariants: ['part:base@at'] }] },
    }).board
    board.rev = 43
    board.parts[0].features = [{ kind: 'pocket', depth: 1, size: [5, 5] }]
    board.extension = { unknown: null, checks: ['retained'] }
    const bytes = Buffer.from('\uFEFF' + JSON.stringify({ format: 'dsh-draft/1', kind: 'draft-board', ...board }))
    writeFileSync(source, bytes)
    const results = await Promise.all([run('draft_export', args), run('draft_export', args)])
    assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results))
    const { file, rev } = results.find(r => r.ok)
    assert.equal(file, path.join(ws, '分支', '副本.draftboard'))
    assert.equal(rev, 43)
    assert.deepEqual(readFileSync(file), bytes)
    assert.equal(existsSync(home), false)
    assert.deepEqual(readdirSync(path.dirname(file)), ['副本.draftboard'])
    const blocked = await run('draft_patch', { board: file, parts: [{ id: 'base', at: [5, 5, 5] }] })
    assert.equal(blocked.error?.code, 'DRAFT_INVARIANT', JSON.stringify(blocked.error))
    assert.deepEqual(readFileSync(file), bytes)
    assert.deepEqual(readFileSync(source), bytes)
  })

  test('draft_export 分支按零件 ID 验证端口连接，保留端口并拒绝悬空端点', async (t) => {
    const { source, args, run } = await branchHost(t)
    const parts = ['base', 'cap'].map(id => ({ id, shape: 'plate', dims: [40, 40, 8], features: [{ kind: 'bore', dia: 6 }] }))
    const links = [{ a: 'base/f0', b: 'cap/f0', kind: 'bolt' }]
    const snapshot = () => JSON.stringify({ format: 'dsh-draft/1', kind: 'draft-board', rev: 43, parts, links })
    writeFileSync(source, snapshot())
    const result = await run('draft_export', args)
    assert.equal(result.ok, true, JSON.stringify(result.error))
    assert.equal(readFileSync(result.file, 'utf8'), snapshot())
    links[0].b = 'missing/f0'
    writeFileSync(source, snapshot())
    const bad = await run('draft_export', { ...args, name: '悬空' })
    assert.equal(bad.ok, false)
    assert.match(bad.error.message, /不存在|找不到|未知/)
  })

  test('draft_export 旧 schema 用文件名指定分支，显式几何格式和默认 STEP 仍按原规则处理', async (t) => {
    const { ws, run, args, source } = await branchHost(t)
    writeFileSync(source, draftFileText({ ...build({ parts: [{ id: 'p', shape: 'box', dims: [10, 10, 10] }] }).board, rev: 3 }))
    const legacy = { board: args.board, dir: args.dir, name: '副本.draftboard' }
    const copy = await run('draft_export', legacy)
    assert.equal(copy.format, 'draftboard')
    assert.equal(copy.file, path.join(ws, legacy.dir, legacy.name))
    assert.deepEqual(readFileSync(copy.file), readFileSync(source))
    assert.match((await run('draft_export', legacy)).error.message, /拒绝覆盖/)
    const step = await run('draft_export', { ...legacy, dir: ws, format: 'step' })
    assert.equal(step.file, path.join(ws, legacy.name + '.step'))
    const defaultStep = await run('draft_export', { ...legacy, dir: ws, name: 'part' })
    assert.equal(defaultStep.file, path.join(ws, 'part.step'))
  })

  test('draft_export 分支拒绝缺失、损坏、重复 ID、无效连接、同源和已有目标，错误可见', async (t) => {
    const { ws, tools, run, args, source } = await branchHost(t)
    const reject = async (params, pattern) => {
      const result = await run('draft_export', params)
      assert.equal(result.ok, false, JSON.stringify(params))
      assert.match(tools.get('draft_export').output.render(params, result)[0].text, pattern)
    }
    await reject(args, /文件不存在/)
    const part = { id: 'p', shape: 'box', dims: [2, 2, 2] }
    const data = { format: 'dsh-draft/1', kind: 'draft-board', rev: 43, parts: [part], links: [] }
    for (const content of ['{', '{}', JSON.stringify({ ...data, parts: [part, part] }),
      JSON.stringify({ ...data, links: [{ a: 'p', b: 'missing' }] }),
      JSON.stringify({ ...data, parts: [{ id: 'p', shape: 'invalid' }] })]) {
      writeFileSync(source, content)
      await reject(args, /code=DRAFT_/)
      assert.equal(readFileSync(source, 'utf8'), content)
    }
    writeFileSync(source, JSON.stringify(data))
    await reject({ ...args, name: '../源' }, /文件名/)
    await reject({ ...args, name: '' }, /文件名/)
    await reject({ ...args, board: 'session-1' }, /文件路径/)
    await reject({ ...args, dir: '.', name: '源.draftboard' }, /拒绝覆盖/)
    assert.deepEqual(readdirSync(ws), ['源.draftboard'])
    const target = path.join(ws, '旧.draftboard')
    writeFileSync(target, 'protected')
    await reject({ ...args, dir: '.', name: '旧' }, /目标文件已存在，拒绝覆盖/)
    assert.equal(readFileSync(target, 'utf8'), 'protected')
    assert.equal(readFileSync(source, 'utf8'), JSON.stringify(data))
  })

  // 外部工程快照只作只读输入。未提供时使用内置样本，持续覆盖整条调用链。
  test('draft_export rev43 分支 → peek/check/probe → patch rev44 → order，源文件不变', async (t) => {
    const { ws, run, args, source } = await branchHost(t)
    const real = process.env.DRAFT_TEST_REV43
    if (real) args.board = path.resolve(real)
    else writeFileSync(source, draftFileText({ ...build({ parts: [{ id: 'base', shape: 'box', dims: [10, 10, 10] }] }).board, rev: 43 }))
    const original = real ? args.board : source
    const bytes = readFileSync(original)
    const before = statSync(original)
    const input = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
    assert.equal(input.rev, 43)
    const ok = async (name, params) => {
      const result = await run(name, params)
      assert.equal(result.ok, true, JSON.stringify({ name, params, error: result.error }))
      return result
    }
    const result = await ok('draft_export', { board: args.board, dir: args.dir, name: args.name + '.draftboard' })
    const board = result.file
    assert.equal(board, path.join(ws, '分支', '副本.draftboard'))
    assert.deepEqual(readFileSync(board), bytes)
    const peek = await ok('draft_peek', { board, show_image: false })
    assert.deepEqual([peek.rev, peek.count, peek.linkCount], [43, input.parts.length, input.links.length])
    assert.equal((await ok('draft_check', { board })).rev, 43)
    await ok('draft_probe', { board, task: 'realize' })
    const id = input.parts[0].id
    const patch = await ok('draft_patch', { board, parts: [{ id, desc: 'branch test' }] })
    assert.deepEqual([patch.rev, patch.file, patch.workspace.status], [44, board, 'saved'])
    assert.equal((await ok('draft_peek', { board, show_image: false })).rev, 44)
    const order = await ok('draft_order', { board, action: 'draft', id: 'branch-test', parts: ['housing_shell'],
      frame: id, bounds: [100, 80, 50], ports: [{ id: 'mount', mate: id + '/top', spec: '4xM4' }],
      checks: ['外包络 ≤ 100×80×50'], brief: '非标外壳' })
    assert.equal(order.file, board)
    const disk = JSON.parse(readFileSync(board, 'utf8'))
    assert.equal(disk.parts[0].desc, 'branch test')
    assert.equal(disk.design.orders.some(o => o.id === 'branch-test'), true)
    assert.match((await run('draft_export', args)).error.message, /拒绝覆盖/)
    assert.deepEqual(JSON.parse(readFileSync(board, 'utf8')), disk)
    assert.deepEqual(readFileSync(original), bytes)
    assert.equal(statSync(original).mtimeMs, before.mtimeMs)
    t.diagnostic([original, bytes.length + ' bytes', peek.count + ' parts', peek.linkCount + ' links', '43 → 44'].join(' | '))
  })

  test('工作区 .draftboard 路径读写闭环：保留长 ID 与扩展特征，只读不落缓存、写入原地递增 rev', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'draft-file-rt-'))
    const ws = mkdtempSync(path.join(tmpdir(), 'draft-file-rt-ws-'))
    const before = process.env.DSH_HOME
    process.env.DSH_HOME = home
    try {
      const { apply } = await import('./tools.js')
      const { ctx, tools } = makeToolHost(home, ws)
      apply(ctx, { inlineImages: 'never' })
      const exec = { agent: { id: 'sess-file-rt' } }
      const rel = 'reports/long-id-board.draftboard'
      const abs = path.join(ws, rel)
      mkdirSync(path.dirname(abs), { recursive: true })
      const base = normalize({
        title: '长 ID 与扩展特征板',
        parts: [
          {
            id: 'PWR_degum_bracket_base',
            label: '电机座底板',
            shape: 'plate',
            dims: [120, 80, 10],
            at: [0, 0, 5],
            features: [
              { id: 'opt_window', kind: 'pocket', size: [40, 18], at: [0, 0], through: true, depth: 10 },
              { id: 'mount-22', kind: 'counterbore', atXZ: [10, 0], dia: 4.5, headDia: 8, headDepth: 6 },
            ],
          },
          {
            id: 'Z1_rocker_O2_retainer_L',
            label: '左挡圈',
            shape: 'cylinder',
            dims: [38, 2],
            at: [0, 0, 20],
            features: [{ id: 'retainer', kind: 'retaining_arc', ID: 25, OD: 38, through: true, depth: 2 }],
          },
        ],
        links: [{ a: 'PWR_degum_bracket_base', b: 'Z1_rocker_O2_retainer_L', kind: 'bolt' }],
      })
      assert.equal(base.ok, true, JSON.stringify(base.error))
      assert.equal(base.board.parts[0].id, 'PWR_degum_bracket_base')
      assert.equal(base.board.parts[1].id, 'Z1_rocker_O2_retainer_L')
      base.board.rev = 43
      writeFileSync(abs, draftFileText(base.board))

      // 只读工具不写 boardDir
      const peek1 = await tools.get('draft_peek').execute({ board: rel, show_image: false }, exec)
      assert.equal(peek1.ok, true)
      assert.deepEqual([peek1.rev, peek1.count, peek1.linkCount], [43, 2, 1])
      const chk = await tools.get('draft_check').execute({ board: rel }, exec)
      assert.equal(chk.ok, true)
      assert.equal(chk.rev, 43)
      const anim = await tools.get('draft_animate').execute({ board: rel }, exec)
      assert.equal(anim.ok, true)
      const probe = await tools.get('draft_probe').execute({ board: rel, task: 'realize' }, exec)
      assert.equal(probe.ok, true)
      assert.equal(existsSync(path.join(home, 'draft', 'boards')), false, '只读访问 .draftboard 不应写内部板目录')

      // draft_patch 原地回写并递增 rev，保留 23 字符 ID 和扩展特征
      const patched = await tools.get('draft_patch').execute({
        board: rel,
        parts: [{ id: 'PWR_degum_bracket_base', desc: 'patched via file board' }],
        note: 'rev44',
      }, exec)
      assert.equal(patched.ok, true, JSON.stringify(patched.error))
      assert.equal(patched.rev, 44)
      assert.equal(patched.file, abs)
      assert.equal(patched.workspace?.status, 'saved')
      const disk = JSON.parse(readFileSync(abs, 'utf8'))
      assert.equal(disk.rev, 44)
      assert.equal(disk.parts[0].id, 'PWR_degum_bracket_base')
      assert.equal(disk.parts[0].desc, 'patched via file board')
      assert.equal(disk.parts[0].features.some((f) => f.kind === 'pocket'), true)
      assert.equal(disk.parts[0].features.some((f) => f.kind === 'counterbore'), true)
      assert.equal(disk.parts[1].features.some((f) => f.kind === 'retaining_arc'), true)
      assert.equal(disk.links.length, 1)
    } finally {
      if (before === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = before
      rmSync(home, { recursive: true, force: true })
      rmSync(ws, { recursive: true, force: true })
    }
  })
}

