/**
 * 预设「freecad 草稿」里的两个工具：draft / draft_peek。
 *
 * 这一半只在预设作用域里挂载（见 cordis.patch.yml 的 draft-tools 行），所以其它预设的
 * 工具表不会多出任何东西。它只做三件事：合并改动 → 归一化 → 落盘 + 摘要（必要时附图）。
 *
 * draft 是**增量**的：给已有 id 的零件默认走 patch，于是同一块板可以被同一个会话（或后续
 * 会话）一版一版加细，而不用每次重述全部零件。
 */
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { commitFile } from '../../shared/workflow/file-commit.mjs'
import {
  adoptChildBoards,
  adoptLegacyBoard,
  authorshipText,
  boardDirFor,
  boardKey,
  cameraOf,
  describeView,
  digestText,
  DRAFT_FILE_FORMAT,
  draftSlug,
  ensureDirs,
  boardPaths,
  readBoard,
  readRevision,
  renderPng,
  renderView,
  resolveBoardDir,
  withBoardLock,
  writeBoard,
  writeDigest,
  saveWorkspaceDraft,
  writeRender,
} from './host.js'
import { GAZE_ABSENT, GAZE_SILENT, gazeOf, gazeText, readGazeSync } from './gaze.js'
import {
  applyEdits,
  decodeMeshFile,
  inspectBoard,
  LEVEL_LABEL,
  linkReport,
  mechsOf,
  normalize,
  roleFilterOf,
  ROLE_KEYS,
  ROLES,
  SHAPE_HINT,
  SHAPE_NAMES,
  simulate,
  summarize,
} from './core.js'
import { exportBoard, EXPORT_KEYS, EXPORT_FORMATS } from './export.js'
import { DELIVERY_KEYS, DELIVERY_LEVELS, TASK_KEYS, TASK_KINDS, RELATION_KEY_LIST, invariantsFor, invariantViolations } from './design.js'
import { measureText, probeLoad, probeLocate, probeMotion } from './measure.js'
import { probeRealization } from './envelope.js'
import { nextStep, nextStepText, completionOf } from './workflow.js'
import { mergeOrder, orderAnchorHash, ordersText, orderProgressOf, proposeCandidate, acceptCandidate } from './orders.js'
import { recordOperation, readOperations, summarizeOperations, metricsText } from './metrics.js'
import { mergePrompts, promptsFromEvents, promptsText, PROMPT_MAX_CHARS } from './prompts.js'

export const name = 'draft-tools'
// 只硬依赖 tools。subagents 用 ctx.get 按需取：没有它照样画草稿，只是没法把子代理
// 归到树根那块板上（退回「一个会话一块板」的老行为）。
export const inject = ['tools']

const DEFAULTS = {
  // 0 = 不设件数上限：一块板能细到什么程度由用的人决定，不由工具决定。
  maxParts: 0,
  inlineImages: 'changed',
  imageWidth: 720,
  boardDir: '',
}

const SHAPE_ENUM = SHAPE_NAMES

/**
 * 常用机构目录：draft 里怎么写、画出来是什么、传动比怎么算。
 * 这份内容同时是 draft_mech 的返回值——模型不必凭记忆猜机构参数。
 */
const MECH_CATALOG = [
  {
    name: '直齿轮传动',
    shape: 'gear',
    desc: '两根平行轴靠轮齿啮合传力，传动比精确、效率高，是最常用的定比传动。',
    how: '{shape:"gear", dims:[分度圆直径, 齿厚], teeth:齿数}',
    note: '两轮中心距 = (d1+d2)/2；分度圆相切时画板自动认成啮合、自动画分度圆并错开半齿。也可以只写 {shape:"gear", module:2, teeth:20} 让直径自己算。',
    ratio: 'i = z2/z1 = d2/d1',
  },
  {
    name: '斜齿轮传动',
    shape: 'helical',
    desc: '齿沿轴向扭成螺旋，啮合是渐进的，比直齿平稳、噪音小、能承受更大载荷。',
    how: '{shape:"helical", dims:[分度圆直径, 齿宽], teeth:齿数, helix:螺旋角}',
    note: 'helix 是螺旋角（度），常用 8–20°，不给按 20°。画出来齿面沿轴向明显斜过去——和直齿一眼能分开。',
    ratio: 'i = z2/z1（与直齿同）',
  },
  {
    name: '人字齿轮',
    shape: 'herringbone',
    desc: '两半斜齿反向拼成一个「人」字，轴向力自己抵消，重载、低速、大功率常用。',
    how: '{shape:"herringbone", dims:[分度圆直径, 齿宽], teeth:齿数, helix:螺旋角}',
    note: '中间那道尖就是人字尖；helix 不给按 30°。齿宽要比斜齿轮大，不然看不出人字。',
    ratio: 'i = z2/z1',
  },
  {
    name: '锥齿轮传动',
    shape: 'bevel',
    desc: '两轴垂直（或成一定角度）相交时的传动，伞形，常见于差速器、手电钻转向。',
    how: '{shape:"bevel", dims:[大端分度圆直径, 齿宽], teeth:齿数} + rot 让两轴成 90°',
    note: '画出来是个截锥：齿顶从大端往小端收。两轴相交，不是平行——用 mesh 也不报「轴不平行」。',
    ratio: 'i = z2/z1（按大端分度圆）',
  },
  {
    name: '带传动',
    shape: 'pulley',
    desc: '靠带与带轮之间的摩擦（或同步带的齿）传力，能缓冲、能远距离、过载会打滑。',
    how: '{shape:"pulley", dims:[外径, 厚]} + links:[{a:"p1", b:"p2", kind:"belt"}]',
    note: '声明 kind:"belt" 后画板自动补出绕在两个轮缘上的带；crossed:true 画成交叉带（换向）。',
    ratio: 'i = d2/d1（开口带同向，交叉带反向）',
  },
  {
    name: '链传动',
    shape: 'sprocket',
    desc: '靠链条与链轮啮合传力，不滑动、中心距可以很大，适合低速重载。',
    how: '{shape:"sprocket", dims:[分度圆直径, 厚], teeth:齿数} + links:[{…, kind:"chain"}]',
    note: '和带一样自动补链条；链轮齿比带轮齿更「吃链」，画出来是矮而圆的齿。',
    ratio: 'i = z2/z1',
  },
  {
    name: '齿轮齿条',
    shape: 'rack',
    desc: '把旋转变成直线移动（或反过来），行程可以很长，常见于升降、转向、桁架推进。',
    how: '{shape:"rack", dims:[长, 宽, 高], teeth:齿数} 与 gear 啮合',
    note: '齿条齿朝 +Y 边；写完用 kind:"rack" 声明这层关系，摘要会记「齿条 …×…」。',
    ratio: 'v = π·d·n（每转一圈走的距离 = 分度圆周长）',
  },
  {
    name: '蜗轮蜗杆',
    shape: 'worm',
    desc: '两轴垂直交错，一级就能做到很大的减速比，还能自锁（蜗杆带动蜗轮，反向带不动）。',
    how: '{shape:"worm", dims:[分度圆直径, 长], starts:头数} 与 gear（当蜗轮）垂直放置',
    note: '蜗杆要 rot:[90,0,0] 或 [0,90,0] 让它横过来，与蜗轮轴成 90°；kind:"worm" 记录这层关系，蜗轮会自动摆到两轴公垂线上（两个分度圆正好相切）。在蜗杆上写 spin 再配 hand:"left"/"right" 就定下传出去的转速与转向。',
    ratio: 'i = z2/z1（z1 = 蜗杆头数，通常 1–4）',
  },
  {
    name: '凸轮机构',
    shape: 'cam',
    desc: '把匀速转动变成从动件指定的往复运动规律，结构简单，适合行程不大的场合。',
    how: '{shape:"cam", dims:[基圆直径, 升程, 厚]} + 从动件用 rod 或 link 贴住轮廓',
    note: '画出来是偏心蛋形：转一圈顶起一次，升程就是图上那个「鼓包」的高度。',
    ratio: '从动件行程 = 升程 rise',
  },
  {
    name: '曲柄滑块',
    shape: 'link',
    desc: '把转动变成直线往复（内燃机、冲床、压缩机），或反过来。',
    how: 'link(曲柄, 短) + link(连杆, 长) + box(滑块)，用 pin 接头串起来',
    note: '曲柄中心到滑块导路的距离 = 偏置 e；e=0 就是对心曲柄滑块。',
    ratio: '滑块行程 ≈ 2 × 曲柄长',
  },
  {
    name: '四连杆（铰链四杆）',
    shape: 'link',
    desc: '四根杆用铰链连成闭环，能实现复杂的摆动与急回特性，是最基础的连杆机构。',
    how: '4 个 link（机架/曲柄/连杆/摇杆），links:[{a:"p1/b", b:"p2/a", kind:"pin"}] 逐个接',
    note: '最短杆 + 最长杆 ≤ 其余两杆之和时才存在整周回转（格拉肖夫条件）。',
    ratio: '速比随位置变化（急回特性）',
  },
  {
    name: '棘轮机构',
    shape: 'ratchet',
    desc: '单向间歇进给：棘爪推一下转一齿，反向被齿背挡住，常用于千斤顶、扳手、送料。',
    how: '{shape:"ratchet", dims:[外径, 厚], teeth:齿数} + 棘爪用 link',
    note: '齿是「缓坡 + 直落」的锯齿轮廓，画出来方向一眼可辨。',
    ratio: '每次进给 = 360°/z',
  },
  {
    name: '槽轮机构（马氏盘）',
    shape: 'geneva',
    desc: '把连续转动变成间歇分度转动，比棘轮平稳，常见于转塔、电影放映机、装配分度盘。',
    how: '{shape:"geneva", dims:[外径, 厚], slots:槽数} + 拨盘（link 或 gear）',
    note: '槽数是工位数：4 槽 = 每转 90° 停一次。',
    ratio: '每次分度 = 360°/槽数',
  },
  {
    name: '螺旋传动',
    shape: 'screw',
    desc: '把转动变成直线运动，能自锁、能微调，丝杠螺母、螺旋千斤顶都是它。',
    how: '{shape:"screw", dims:[直径, 长]} + 螺母用 sleeve/cylinder 套上去',
    note: '画出来是带螺旋升角的螺杆；导程决定「转一圈走多远」。',
    ratio: 'v = 导程 × n',
  },
  {
    name: '弹簧',
    shape: 'spring',
    desc: '储能与复位：压簧、拉簧、扭簧，用来预紧、缓冲、回位。',
    how: '{shape:"spring", dims:[中径, 自由长度, 线径]}',
    note: '画出来是真的螺旋线；刚度 ≈ G·d⁴/(8·D³·n)。',
    ratio: '刚度 k = G·d⁴/(8·D³·n)',
  },
  {
    name: '滚动轴承',
    shape: 'bearing',
    desc: '把滑动摩擦换成滚动摩擦，支撑转轴、承受径向（和部分轴向）载荷。',
    how: '{shape:"bearing", dims:[外径, 内径, 宽]}',
    note: '画出来是外圈 + 内圈 + 一圈滚珠；配轴时把内径对准轴的直径。轴承要「装进」轴承座用 insert，要「放在」某个面上用 place。',
    ratio: '—',
  },
  {
    name: '轴套（衬套）',
    shape: 'sleeve',
    desc: '套在轴上的一圈耐磨衬里：磨损了换套不换轴，也用来定心、减摩、调间隙。',
    how: '{shape:"sleeve", dims:[外径, 长度], features:[{kind:"bore", dia:轴径}]}',
    note: '内孔不给会按外径 55% 补一个。压进机架的孔里用 insert:{host:"基座", feature:"那个孔的id"}，位置和轴心自动对齐。',
    ratio: '配合：内孔 = 轴径，外径 = 座孔',
  },
  {
    name: '固定点位（螺孔）',
    shape: 'plate',
    desc: '机架、底板上的安装点：一个 M6 / M8 的螺丝孔，带动沉孔台阶，用来「示意这里是固定点」。',
    how: '{shape:"plate", features:[{kind:"tap", spec:"M6", at:[x,y]}]}',
    note: 'spec 认 M3–M24，底孔 = 公称 − 粗牙螺距，自动算；也可以直接给 dia。沉孔写 counter:14（埋头孔直径）、counterDepth:4。每个螺孔都会变成可对接的端口。',
    ratio: '底孔 ≈ 公称直径 − 螺距',
  },
  {
    name: '螺钉',
    shape: 'bolt',
    desc: '把两件拧在一起的那颗钉。原理模式下画成「杆 + 头 + 内六角」，该认的都认得出。',
    how: '{shape:"bolt", dims:[螺纹大径, 杆长, 头高]}  // 如 M8×30：{dims:[8,30,6]}',
    note: 'at 落在**头底面**上，所以拧到底时 at 正好是被连接件的表面位置，不用自己加头高。头高省略按 0.7×大径。杆朝 −Z 伸、头在 +Z。',
    ratio: 'M 系列：M3/4/5/6/8/10/12 的头径分别是 5.5/7/8.5/10/13/16/18',
  },
  {
    name: '螺母',
    shape: 'nut',
    desc: '和螺钉配的六角螺母。',
    how: '{shape:"nut", dims:[对边宽, 厚]}  // M8：{dims:[13, 6.5]}',
    note: '对边宽是扳手尺寸（不是对角）。中孔按 0.65×对边宽自动开；要指定就加 features:[{kind:"bore",dia:8.4}]。',
    ratio: '对边宽 ≈ 1.6×螺纹公称',
  },
  {
    name: '垫圈',
    shape: 'washer',
    desc: '压在螺钉头/螺母下面的扁环：分散压力、防松、保护软材料表面。',
    how: '{shape:"washer", dims:[外径, 内径, 厚]}  // M8：{dims:[16, 8.4, 1.6]}',
    note: '内径默认按外径的 52% 开；和螺钉同心摆放即可，不用特意对齐。',
    ratio: '外径 ≈ 2×螺纹公称',
  },
  {
    name: '叉架（轴端支座）',
    shape: 'yoke',
    desc: 'U 形叉口：托住轴端、卡住销子的那种支座。装配里专门解决「轴的一端怎么固定」。',
    how: '{shape:"yoke", dims:[宽, 高, 厚]}  // 槽口朝 +Y',
    note: '槽宽缺省 0.5×宽，要卡具体轴径就写 features:[{kind:"bore",dia:轴径}] 或 dims 里第三个数以后再说。端口两个：seat（槽里托的轴，朝 +Y）、base（底面装机架，朝 −Y）。',
    ratio: '槽宽 ≈ 轴径 + 0.2（间隙配合）',
  },
  {
    name: '角码（L 形支架）',
    shape: 'bracket',
    desc: '两块板成直角的连接件。最便宜的固定方式，也最容易看清「这两件是怎么连上的」。',
    how: '{shape:"bracket", dims:[长, 宽, 板厚]}',
    note: '轮廓是 L：立面朝 −X、底面朝 −Y，两个端口 faceX / faceY 各贴一个互相垂直的件。板厚超过短边三分之一会自动夹住，别写太厚。',
    ratio: '板厚 2–5 mm 覆盖大多数钣金/型材',
  },
  {
    name: '圆柱销（定位销）',
    shape: 'pin',
    desc: '一根光杆：没有头、没有螺纹，靠过盈或间隙把两件**定位**在一起。铰链、对中、防转都用它。',
    how: '{shape:"pin", dims:[直径, 长度]}  // ⌀8×40：{dims:[8, 40]}',
    note: '和螺钉别混：pin 的 dims 只有两个数（直径、长度），而且不进 fasten 那套检查——'
      + '销没有螺纹，不该去配螺母垫圈。定位配合写 insert，铰接写 place。',
    ratio: '直径 ≈ 0.6–0.8×被连接件的厚度，长度跨过两件再加 2–4 mm',
  },
]

const DESC_WORDS = [
  ['齿轮', 'gear'], ['斜齿轮', 'helical'], ['人字齿轮', 'herringbone'], ['锥齿轮', 'bevel'],
  ['齿条', 'rack'], ['带轮', 'pulley'], ['链轮', 'sprocket'],
  ['凸轮', 'cam'], ['棘轮', 'ratchet'], ['槽轮', 'geneva'], ['蜗杆', 'worm'],
  ['丝杠', 'screw'], ['弹簧', 'spring'], ['轴承', 'bearing'], ['轴套', 'sleeve'], ['连杆', 'link'],
  ['螺钉', 'bolt'], ['螺栓', 'bolt'], ['螺母', 'nut'], ['垫圈', 'washer'], ['叉架', 'yoke'], ['角码', 'bracket'],
]

function catalogText(only) {
  const wanted = typeof only === 'string' ? only.trim() : ''
  const key = wanted.toLowerCase()
  // 「斜齿轮」「人字齿轮」里都含「齿轮」：按词长取最长匹配，否则永远筛到直齿。
  const word = wanted
    ? DESC_WORDS.filter(([text]) => wanted.includes(text)).sort((a, b) => b[0].length - a[0].length)[0]
    : null
  const items = wanted
    ? MECH_CATALOG.filter(
        (item) =>
          item.name.includes(wanted) ||
          item.shape === key ||
          (word && item.shape === word[1]) ||
          item.desc.includes(wanted),
      )
    : MECH_CATALOG
  if (!items.length) {
    return `没有叫「${wanted}」的机构。现有：${MECH_CATALOG.map((item) => item.name).join(' / ')}`
  }
  const lines = [
    wanted
      ? items.length === 1
        ? `机构：${items[0].name}`
        : `查到 ${items.length} 种：${items.map((item) => item.name).join(' / ')}`
      : `常用机构 ${MECH_CATALOG.length} 种（写 shape 就长出外形，写 desc/label 也会自动认）`,
    '',
  ]
  items.forEach((item, index) => {
    lines.push(`${wanted ? (items.length === 1 ? '' : `${index + 1}. `) : `${index + 1}. `}${item.name} · shape:"${item.shape}"`)
    lines.push(`   描述：${item.desc}`)
    lines.push(`   画法：${item.how}`)
    lines.push(`   要点：${item.note}`)
    lines.push(`   关系：${item.ratio}`)
    lines.push('')
  })
  if (!wanted) {
    lines.push('传动副写在 links 里，a/b 直接给零件 id（不带 /端口）：')
    lines.push('  {a:"p1", b:"p2", kind:"belt"}   带（crossed:true = 交叉带）')
    lines.push('  {a:"p1", b:"p2", kind:"chain"}  链')
    lines.push('  {a:"p1", b:"p2", kind:"mesh"}   齿轮啮合（分度圆相切时也会自动认）')
    lines.push('  {a:"p1", b:"p2", kind:"rack"}   齿轮齿条；kind:"worm" 蜗轮蜗杆')
    lines.push('')
    lines.push('描述即形状：label/desc 里写下面这些词，通用形状会自己变成机构形状——')
    lines.push(`  ${DESC_WORDS.map(([word, shape]) => `${word}→${shape}`).join('，')}`)
  }
  return lines.join('\n')
}

function optionsOf(raw) {
  const config = raw && typeof raw === 'object' ? raw : {}
  return {
    maxParts: Number.isInteger(config.maxParts) && config.maxParts > 0 ? config.maxParts : 0,
    inlineImages: ['changed', 'always', 'off'].includes(config.inlineImages) ? config.inlineImages : DEFAULTS.inlineImages,
    imageWidth: Number.isFinite(config.imageWidth) && config.imageWidth >= 160 ? Math.floor(config.imageWidth) : DEFAULTS.imageWidth,
    boardDir: typeof config.boardDir === 'string' ? config.boardDir : DEFAULTS.boardDir,
  }
}

function hashOf(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * 两版板子的差异：哪些件动了、改了尺寸、加进来、删掉了。
 *
 * 为什么这件事必须由程序做：用户说「保留这个，只改这里」之后，
 * 他要看的是**实际改了什么**，不是模型复述它改了什么。
 * 两边的说法不一致时，以这里为准。
 */
function diffBoards(before, after) {
  const beforeParts = new Map((Array.isArray(before && before.parts) ? before.parts : []).map((part) => [part.id, part]))
  const afterParts = new Map((Array.isArray(after && after.parts) ? after.parts : []).map((part) => [part.id, part]))
  const out = []
  const round = (value) => Math.round(value * 100) / 100
  const vecText = (at) => `(${(Array.isArray(at) ? at : [0, 0, 0]).map((v) => round(v)).join(',')})`

  for (const [id, part] of afterParts) {
    const was = beforeParts.get(id)
    if (!was) {
      out.push({ id, kind: 'added', text: `新增 ${id}${part.label ? `（${part.label}）` : ''}` })
      continue
    }
    const moved = Math.hypot(
      (part.at?.[0] || 0) - (was.at?.[0] || 0),
      (part.at?.[1] || 0) - (was.at?.[1] || 0),
      (part.at?.[2] || 0) - (was.at?.[2] || 0),
    )
    if (moved > 0.01) {
      out.push({
        id,
        kind: 'moved',
        distance: round(moved),
        from: was.at,
        to: part.at,
        text: `${id}${part.label ? `（${part.label}）` : ''} 挪了 ${round(moved)} mm：${vecText(was.at)} → ${vecText(part.at)}`,
      })
    }
    const wasDims = JSON.stringify(was.dims || [])
    const nowDims = JSON.stringify(part.dims || [])
    if (wasDims !== nowDims) {
      out.push({
        id,
        kind: 'resized',
        text: `${id}${part.label ? `（${part.label}）` : ''} 尺寸 ${JSON.stringify(was.dims)} → ${JSON.stringify(part.dims)}`,
      })
    }
    if (was.shape !== part.shape) {
      out.push({ id, kind: 'reshaped', text: `${id} 形状 ${was.shape} → ${part.shape}` })
    }
  }
  for (const [id, part] of beforeParts) {
    if (afterParts.has(id)) continue
    out.push({ id, kind: 'removed', text: `删掉 ${id}${part.label ? `（${part.label}）` : ''}` })
  }
  // 关系的变化也要报：拆掉一条 links 和删掉一件一样，会让下游证据失效。
  const linkKey = (link) => `${link.a}|${link.b}|${link.kind || ''}`
  const beforeLinks = new Set((Array.isArray(before && before.links) ? before.links : []).map(linkKey))
  const afterLinks = new Set((Array.isArray(after && after.links) ? after.links : []).map(linkKey))
  for (const key of afterLinks) {
    if (!beforeLinks.has(key)) out.push({ id: key, kind: 'link-added', text: `加关系 ${key.replace(/\|/g, ' ')}` })
  }
  for (const key of beforeLinks) {
    if (!afterLinks.has(key)) out.push({ id: key, kind: 'link-removed', text: `拆关系 ${key.replace(/\|/g, ' ')}` })
  }
  return out
}

function countPartDiff(previous, current) {
  if (!previous || !Array.isArray(previous.parts)) {
    return { added: Array.isArray(current && current.parts) ? current.parts.length : 0, updated: 0, removed: 0 }
  }
  const beforeMap = new Map(previous.parts.map((part) => [part.id, JSON.stringify(part)]))
  const afterList = Array.isArray(current && current.parts) ? current.parts : []
  const afterIds = new Set()
  let added = 0
  let updated = 0
  let removed = 0
  for (const part of afterList) {
    afterIds.add(part.id)
    const prevJson = beforeMap.get(part.id)
    if (prevJson === undefined) added += 1
    else if (prevJson !== JSON.stringify(part)) updated += 1
  }
  for (const id of beforeMap.keys()) {
    if (!afterIds.has(id)) removed += 1
  }
  return { added, updated, removed }
}


function errorValue(error) {
  return { ok: false, error }
}

// DSH 在 render 前校验完整返回值。只转换输出副本，将嵌套的 -0 变为 0，省略 undefined 可选项。
function withJsonOutput(execute) {
  return async (args, exec) => {
    const value = await execute(args, exec)
    try {
      return JSON.parse(JSON.stringify(value, (key, item) => {
        // 非有限数不能静默变成 null 冒充几何数据。
        if (typeof item === 'number' && !Number.isFinite(item)) {
          throw new TypeError(`字段 ${key} 为非有限数 ${item}`)
        }
        return item
      }))
    } catch (error) {
      return errorValue({ code: 'DRAFT_OUTPUT', message: `输出无法表示为 JSON：${error.message}` })
    }
  }
}

function textValue(value) {
  if (!value || value.ok !== false) return []
  const error = value.error || {}
  const lines = [error.code === 'DRAFT_WORKSPACE' ? error.message : '草稿没有更新：' + (error.message || '未知错误')]
  if (error.code) lines.push(`code=${error.code}${error.field ? ` field=${error.field}` : ''}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

// ---- SolidWorks 那一公里 ------------------------------------------------------
//
// STEP 导出去只是「交给 CAD」；用户要的是「导出成 SW 装配体」。这一步必须由 SolidWorks
// 自己做（.sldasm 是它的私有格式），所以这里是：编一个小 C# 工具（tools/swimport.cs，
// 纯 IDispatch，连正在运行的 SW），让它导入 STEP、读回构件数/实体数、存成 .sldasm。
//
// 几条硬规矩，都是实测撞出来的：
//   - 不启动、不关闭 SolidWorks：它没开着就如实回「没开着」，STEP 照样导出。
//   - 编译一次按源码哈希缓存；csc.exe 是 .NET Framework 4 自带的，没有就报清楚。
//   - 判据是 SolidWorks 读回的 GetBodies2 实体数，不是「文件写出去了」。
const runFile = promisify(execFile)
const SWIMPORT_LOCAL = fileURLToPath(new URL('./tools/swimport.cs', import.meta.url))
const SWIMPORT_SOURCE = existsSync(SWIMPORT_LOCAL)
  ? SWIMPORT_LOCAL
  : fileURLToPath(new URL('../tools/swimport.cs', import.meta.url))
const SW_EXIT_CODES = { 2: 'SW_NOT_RUNNING', 3: 'SW_OPEN_FAILED', 4: 'SW_EMPTY_SHELL', 5: 'SW_SAVE_FAILED' }

/** csc.exe 在哪：.NET Framework 4 自带，64 位优先。找不到就是没有，别猜路径。 */
export function findCsc(env = process.env) {
  const windir = env.WINDIR || env.SystemRoot || 'C:\\Windows'
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ]
  return candidates.find((file) => existsSync(file)) || ''
}

/** 编一次，按源码内容哈希缓存：源码改了自然重编，没改就不重复花那一两秒。 */
export async function ensureSwimport(source = SWIMPORT_SOURCE) {
  const csc = findCsc()
  if (!csc) throw new Error('没有 csc.exe（.NET Framework 4）：编译不了 SolidWorks 导入工具')
  const text = await fs.readFile(source)
  const hash = createHash('sha1').update(text).digest('hex').slice(0, 12)
  const exe = path.join(os.tmpdir(), 'dsh-freecad-swimport', hash, 'swimport.exe')
  await fs.mkdir(path.dirname(exe), { recursive: true })
  if (!existsSync(exe)) {
    await runFile(csc, ['/nologo', '/target:exe', `/out:${exe}`, source], { windowsHide: true, timeout: 60000 })
  }
  return exe
}

/** 把 swimport 的输出读成结构：SUMMARY 行是给机器的，RESULT 行是给人看的。 */
export function parseSwimport(stdout, exitCode = 0) {
  const summary = {}
  const m = /SUMMARY: (.*)/.exec(stdout || '')
  if (m) {
    const rest = /\bsldasm=(.*)$/.exec(m[1])
    for (const pair of (rest ? m[1].slice(0, rest.index) : m[1]).trim().split(/\s+/)) {
      const i = pair.indexOf('=')
      if (i > 0) summary[pair.slice(0, i)] = pair.slice(i + 1)
    }
    if (rest) summary.sldasm = rest[1].trim()
  }
  const result = /RESULT: (.*)/.exec(stdout || '')
  const saved = summary.saved === '1'
  return {
    ok: exitCode === 0,
    code: exitCode === 0 ? 'OK' : SW_EXIT_CODES[exitCode] || `SW_EXIT_${exitCode}`,
    components: Number(summary.components) || 0,
    withBodies: Number(summary.withBodies) || 0,
    bodies: Number(summary.bodies) || 0,
    method: summary.method || '',
    sldasm: saved ? summary.sldasm || '' : '',
    text: result ? result[1].trim() : '',
  }
}

/**
 * 导入正在运行的 SolidWorks，读回，存成 .sldasm（零件落在同目录）。
 * 任何失败都是「一句话说清楚是哪一步」，不抛——STEP 已经导好了，这一步只是加码。
 */
export async function importToSolidWorks(stepFile, saveDir) {
  try {
    const exe = await ensureSwimport()
    // 164 件的真板子实测 160 s（导入 75 s + 存盘 90 s）；工具超时 300 s，这里留够余量。
    const { stdout } = await runFile(exe, [stepFile, '--saveas', saveDir], {
      windowsHide: true,
      timeout: 270000,
      maxBuffer: 4 << 20,
    })
    return parseSwimport(stdout, 0)
  } catch (error) {
    // execFile 把非零退出码当异常抛；stdout 里仍然有 SUMMARY / RESULT 行。
    const stdout = error && typeof error.stdout === 'string' ? error.stdout : ''
    if (/SUMMARY:|RESULT:/.test(stdout)) return parseSwimport(stdout, Number(error.code) || 0)
    const code = typeof error?.code === 'string' ? error.code : ''
    // 工具自己退出（文件不在、用法错）：它的第一行就是原因，别拿「Command failed」糊上去。
    const first = stdout.split(/\r?\n/).find((line) => line.trim()) || ''
    return {
      ok: false,
      code: code === 'ENOENT' ? 'SW_NO_CSC' : 'SW_TOOL',
      components: 0,
      withBodies: 0,
      bodies: 0,
      method: '',
      sldasm: '',
      text: first || (error instanceof Error ? error.message : String(error)),
    }
  }
}

/** 一句话：这一步成没成、成到哪。 */
export function solidWorksText(sw) {
  if (!sw) return ''
  if (sw.ok && sw.sldasm) {
    return ` SW 装配体：${sw.sldasm}（SolidWorks 读回 ${sw.withBodies} 件带实体 / 共 ${sw.bodies} 个实体）`
  }
  if (sw.code === 'SW_NOT_RUNNING') {
    return ' SW 装配体没做：SolidWorks 没开着。开着后重调一次（或手动「打开」这份 STEP）。'
  }
  if (sw.code === 'SW_EMPTY_SHELL') return ` SW 导进去是空壳（装配树在、几何没有）：${sw.text}`
  if (sw.code === 'SW_SAVE_FAILED') {
    return ` SW 读回几何是对的（${sw.withBodies} 件 / ${sw.bodies} 个实体），但没存成 .sldasm：${sw.text}`
  }
  return ` SW 导入没成：${sw.code}${sw.text ? ` ${sw.text}` : ''}`
}

const DRAFT_DESCRIPTION = [
  '在草稿板上增量画或改机械装配：带 id 默认 patch，不带 id 新增；换方案必须 reset:true。',
  '**位置由约束算**：facing 贴面用 place、套轴用 mount、孔轴压配用 insert，落位件自动跟随宿主挪动。',
  '**描述即形状**：写 shape 机构名或在 label/desc 写机构词即生成真几何；不确定参数先查 draft_mech。',
  '**参数与规范**：params 参数化尺寸，features tap/spec:"M6" 自动开底孔，紧固件写 spec 自动按 ISO 推尺寸，spin 沿传动链自动推转速。',
  '改完自动写 `.draftboard` 并在画面变化时附图（右栏实时更新）；若已存在 approved 构型，越界改动会被拦截并提示改法。',
  '跨会话改右栏正在看的板时传 `board`（不传只操作本会话自己的板；新建独立并行子板传 `board` + `create:true`）；子代理不传 `board` 时归到根板（authors 标作者）；独立外包非标件请走 draft_order。',
].join('')

const EXPORT_DESCRIPTION = [
  '要分支草稿，用 format:"draftboard"，board 给源 .draftboard 路径，dir 给目标目录，name 给新板文件名。省略 format 时也可用 .draftboard 后缀指定分支。完整保留原版本与全部状态，只创建新文件。后续用返回的 file 作 board。',
  '把这块草稿导出成别的软件能打开的文件。**格式按用途选**：',
  'step（默认）= 装配树 + 逐件产品 + 逐件颜色 + AP242 精确 BREP 实体，SolidWorks / NX / Creo 当实体直接读；',
  'obj = 按件分段 + 材质色（会同时写一个 .mtl，少了它打开就是一片默认灰），网格编辑器和大多数 DCC 都认；',
  '3mf = 打印主流格式，一件一个 object（**不支持颜色**，这是 3MF 核心规范的限制）；',
  'ply = 带顶点色，点云/扫描/研究工具通用；',
  'stl = 三角汤，只有三角面，没有装配没有颜色。',
  '**这是草稿的最后一站**：画到「检查干净了」再导，不要拿它当看图的替代。',
  '**导出的是什么，说清楚**：STEP 写的是精确 BREP（平面分毫不差，蜗杆螺旋面是双线性近似，偏差会报给你），SolidWorks 当真实体读，',
  '但导入后**没有特征树**（没有「拉伸1」「倒角1」）。要改尺寸回草稿改：草稿才是源，导出的文件是快照。',
  '**要 SW 装配体就加 solidworks:true**：STEP 导完后顺手导进正在运行的 SolidWorks，读回构件数/实体数，存成原生 .sldasm（零件落在同目录）。',
  'SolidWorks 没开着时不报错，只回一句「没开着」——它不会替你启动 SolidWorks。',
  '**几何格式共用同一份三角化**：同一次导出，STEP 和 OBJ 的三角面数是一样的，不会各算一套。',
  '位置已经烘进顶点（草稿坐标就是装配坐标），零件之间不会互相错位。',
  '导出是只读的，不改板、不加版本。落地在 drafts/exports/，路径会回在摘要里。',
].join('')

const IMPORT_DESCRIPTION = [
  '把一个 3D 文件读成草稿零件：STL / OBJ / GLB / glTF / 3MF / PLY 都认。读取 .draftboard 快照请用 draft_peek。',
  '**读进来的东西就是一件普通零件**（shape:"mesh"）：能摆、能贴、能进干涉检查、能再导出。',
  'dim_src 不给时按文件自己的单位当毫米；给了 scale 就整体缩放（比如 inch 的模型给 25.4）。',
  '**一件文件可以有很多件**（OBJ 的 o 段、GLB 的节点），每件各占一个零件位。',
  '读进来是一条**只读检查**：返回零件的摘要和包围盒，不会自动写进板里——',
  '要写进去，把 parts 交给 draft 的 parts 字段（或者用 draft 的 append）。',
  '用法：先 import 看一眼（件数、尺寸、包围盒对不对），对了再拼进板子。',
  '读错了直接报错，不会静默给一个空盒子——空盒子比报错难查得多。',
].join('')

const PEEK_DESCRIPTION = [
  '读回草稿板的摘要（默认最新一版；给 rev 看历史版本）。不改变板。',
  '传 ids 精确回读指定件的已解算几何、孔系、端口、原始连接、接头与传动副。旧工具模式也可在文件路径末尾加 #ids=零件1,零件2。',
  'show_image=true 附一张渲染图；用 view 换个视角（iso/front/side/top，或 custom + yaw/pitch），',
  '用 hide/show 指定这一张图上要藏起哪些分层（shell 壳 / fix 固定 / drive 传动 / act 执行）——',
  '适合核查「传动链是不是真的接上了」「只看执行机构长什么样」。',
].join('')

// 保留快照中已解算的全部原值，不从描述反推，也不重新归一化。接头及自动识别的传动副单列。
function peekDetails(board, ids) {
  const invalid = message => errorValue({ code: 'DRAFT_INVALID', field: 'ids', message })
  if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
    return invalid('ids 需要至少一个非空零件 ID。')
  }
  const selected = new Set(ids.map(id => id.trim()))
  const byId = new Map(board.parts.map(part => [part.id, part]))
  const missing = [...selected].filter(id => !byId.has(id))
  if (missing.length) return invalid('该版本找不到零件 ' + missing.join('、'))
  const matches = ref => typeof ref === 'string' && selected.has(ref.split('/', 1)[0])
  const incident = link => matches(link.a) || matches(link.b)
  return {
    parts: [...selected].map(id => byId.get(id)),
    links: (board.links || []).filter(incident),
    joints: linkReport(board).links.filter(incident),
    mechs: mechsOf(board).filter(incident),
    ...(board.params ? { params: board.params } : {}),
  }
}

const FEATURE_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '特征标识（如 f0），patch 时按它对上号。不给自动编号。' },
    kind: { type: 'string', enum: ['bore', 'boss', 'slot', 'tap'], description: '孔 / 凸台 / 槽 / 螺孔。' },
    dia: { type: 'number', description: '孔、凸台或螺孔的底孔直径（毫米）。bore 必填；tap 可以改用 spec。' },
    spec: { type: 'string', description: '螺孔公称直径，如 "M6"、"M8"：底孔按「公称−螺距」自动算。' },
    pitch: { type: 'number', description: '螺距（毫米），只对 tap 有意义；不给按粗牙表。' },
    counter: { type: 'number', description: '沉孔直径（毫米）：给了就画一圈埋头台阶。' },
    counterDepth: { type: 'number', description: '沉孔深度（毫米）。' },
    at: { type: 'array', items: { type: 'number' }, description: '特征在零件顶面上的位置 [x,y]（零件本地坐标，中心为 0）。' },
    depth: { type: 'number', description: '深度；孔小于板厚就是盲孔，槽默认半个板厚。' },
    through: {
      type: 'boolean',
      description:
        'true = 通孔（深度永远跟着板厚走，板加厚它也跟着穿）；false = 盲孔（深度就按 depth 定住）。'
        + '不给时按 depth 和板厚猜——板改厚了那猜出来的结论会跟着变，所以通孔最好明写 true。',
    },
    bore: { type: 'number', description: '凸台中心的孔直径（可选）。' },
    size: { type: 'array', items: { type: 'number' }, description: '槽的长宽 [长,宽]。' },
    height: { type: 'number', description: '凸台高度，默认 6。' },
  },
}

const MOUNT_SCHEMA = {
  type: 'object',
  description:
    '套装：把这一件套到另一根轴（或另一个回转体）的轴线上，两轴自动重合、朝向自动对齐。'
    + '齿轮、带轮、链轮、轴承、挡圈装在轴上都用它——写 on 就行，不用算坐标。'
    + '注意它和 place 的分工：place 是面贴面（装盖板、装轴承座），mount 是轴对轴（装轮子）。',
  properties: {
    on: { type: 'string', description: '宿主零件 id（那根轴），如 "shaft"。' },
    along: {
      type: 'number',
      description: '沿轴向偏移多少毫米，默认 0（宿主正中间）。正数朝宿主本地 +Z 那头。可以写算式引用 params。',
    },
    spin: { type: 'boolean', description: '默认 true（跟着宿主一起转）。false = 空套在轴上自由转，比如张紧轮。' },
  },
  required: ['on'],
}

const PLACE_SCHEMA = {
  type: 'object',
  description: '落位：把这一件的某个面贴到宿主某一面的中心（坐标由几何算出来，不用自己算）。',
  properties: {
    on: {
      type: 'string',
      description: '宿主的面，写成 "宿主id/面"，面是 top/bottom/left/right/front/back，如 "p1/top"。只写 "p1" 就是顶面。',
    },
    host: { type: 'string', description: '宿主的 id（不想写 "p1/top" 时用它配 face）。' },
    face: { type: 'string', description: '宿主的面（配合 host）。' },
    mine: { type: 'string', description: '自己的哪个面去贴，默认取宿主那面的对面（顶贴底、右贴左）。' },
    at: {
      type: 'array',
      items: { type: 'number' },
      description: '沿宿主面内挪 [u,v] 毫米（默认居中 0,0）。比如装在底板偏右 40 就写 [40,0]。',
    },
    gap: { type: 'number', description: '留缝（毫米）：贴合面之间留一点间隙，默认 0。' },
    turn: { type: 'boolean', description: '默认 true：自动把自己转成两个面互相贴住。自己写了 rot 就不转。' },
  },
}

const MOVE_SCHEMA = {
  type: 'object',
  description:
    '挪位：把这一件挪到「和 from 那件保持指定中心距」的位置上，坐标由几何算（沿两轴公垂线走）。'
    + '蜗杆副中心距不对、要保住的配合距离变了，都用它——不要手算 at：'
    + '手算的那串数字下一版就作废了，而 move 记的是「要保持 32mm」这条意图，每版重算。',
  properties: {
    to: {
      type: ['number', 'string'],
      description: '目标中心距（毫米），可以写算式引用 params。如 32，或 "r1+r2"。',
    },
    from: { type: 'string', description: '参照零件 id（那件不动，这一件让开），如 "p68"。' },
  },
  required: ['to', 'from'],
}

const SEAT_SCHEMA = {
  type: 'object',
  description:
    '推到位：沿 on 的轴向推进这一件，直到顶到该顶的那一面（轴肩 / 端面 / 相邻件）。'
    + '锥齿轮、卡簧、垫圈装到轴上用它——位置由「顶到哪儿」决定，不用手写 along 算轴长。',
  properties: {
    on: { type: 'string', description: '宿主零件 id（那根轴），如 "p4"。' },
    until: { type: 'number', description: '留多少间隙（毫米），默认 0（顶紧）。' },
  },
  required: ['on'],
}

/**
 * 设计状态的 schema。
 *
 * 这一份是**公开接口**：模型照着它写，程序照着它验。六个区各自回答一个问题——
 *
 *   requirements  要做什么（作用对象、输入、观测体、工况、交付等级、来源）
 *   modules/ports 分了几块、接口在哪、谁来对接
 *   relations     机械关系的语义（几何定位 ≠ 自由度 ≠ 运动转换 ≠ 刚性 ≠ 支承）
 *   decisions     认可了什么、锁住什么
 *   obligations   当前交付等级还欠什么
 *   evidence      凭什么说它做到了
 *
 * 为什么不塞进 prompt：这些东西要**跨轮累积、跨会话恢复**。写进提示词的部分
 * 会随对话变长而被挤掉、换模型就丢、断点续作要重讲一遍——那正是上一版最大的问题。
 */
const DESIGN_SCHEMA = {
  type: 'object',
  description:
    '设计状态：用户要什么、已认可什么、还欠什么、有什么证据。'
    + '**跨版本累积**（漏写的字段接着上一版），所以每轮只写这一轮变了的那几条。'
    + '它不存坐标——坐标由约束算。',
  properties: {
    requirements: {
      type: 'object',
      description: '要做什么。这几条是「下一步」的判据来源：没登记意图，程序只能从板上反推，就会漏掉「根本没建出来的机构」。',
      properties: {
        task: { type: 'string', enum: TASK_KEYS, description: '任务类型：motion 运动 / locate 定位夹持 / manual 手动 / structure 承载。它决定验什么。' },
        delivery: { type: 'string', enum: DELIVERY_KEYS, description: '交付等级：concept 原理通即可 / assembly 要能装 / manufacturing 要能造。它决定哪些义务必须结清——**不是进度，是验收面**。' },
        purpose: { type: 'string', description: '一句话说这台机器干什么（如「把竹管切成四瓣」）。' },
        workpieces: {
          type: 'array',
          description: '被加工/被夹持的对象。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              spec: { type: 'string', description: '尺寸/材质，如「⌀40 竹管」' },
            },
          },
        },
        inputs: {
          type: 'array',
          description: '输入是什么、作用在哪一件。**没有输入就没有动作可量**——程序不会替你编一个。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              kind: { type: 'string', enum: ['rotation', 'linear', 'force', 'manual'], description: '转动 / 直线 / 力 / 人手。' },
              part: { type: 'string', description: '输入作用在哪一件上（零件 id）。' },
              value: { type: 'number', description: '数值：rotation 写圈数（unit:"rev"）或转速（unit:"rpm"）；linear 写毫米。' },
              unit: { type: 'string', description: 'rev 圈 / rpm 转每分 / deg 度 / mm 毫米。写 rev 才能直接量位移。' },
            },
            required: ['part', 'value'],
          },
        },
        observables: {
          type: 'array',
          description: '要量什么。**这一条是验收条件**：没登记的观测，程序不会去量。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              part: { type: 'string', description: '量哪一件（执行件）。' },
              frame: { type: 'string', description: '相对哪一件量（基准件，通常是底座/机架）。**必须给，否则「走了多少」没有意义**。' },
              quantity: { type: 'string', enum: ['displacement', 'rotation', 'angle', 'clamp', 'load-path'], description: '位移 / 转圈 / 转角 / 夹紧 / 受力路径。' },
              expect: { type: ['number', 'string'], description: '预期值。**不写就由程序按导程×圈数推**；写不出依据时它只报实测、不编预期。' },
              tol: { type: 'number', description: '容差，默认 0.5。' },
              unit: { type: 'string', description: 'mm / deg。' },
            },
            required: ['part'],
          },
        },
        constraints: { type: 'array', description: '外部约束（空间、材料、成本）。', items: { type: 'object' } },
        source: {
          type: 'object',
          description: '**哪些是用户说的、哪些是模型先假设的**。用户会看这个：他要在「假设」变成承诺之前看到它。',
          properties: {
            user: { type: 'array', items: { type: 'string' }, description: '用户明确说过的要求（原话要点）。' },
            assumed: { type: 'array', items: { type: 'string' }, description: '模型暂定的假设（用户没否，但还没认可）。' },
          },
        },
      },
    },
    modules: {
      type: 'array',
      description: '分区/子装配：哪一块负责什么、以谁为基准。',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string' },
          role: { type: 'string', enum: ['shell', 'fix', 'drive', 'act'] },
          parts: { type: 'array', items: { type: 'string' }, description: '这一块包含哪些零件 id。' },
          frame: { type: 'string', description: '局部基准：这一块靠谁定位。空 = 它自己就是基准（机架/底座）。' },
          note: { type: 'string' },
        },
        required: ['id'],
      },
    },
    relations: {
      type: 'array',
      description:
        '机械关系的**语义**。注意：同轴只证同轴，传扭要独立依据——所以定位、自由度、运动转换、刚性、支承是分开的几类，不许互相冒充。',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          a: { type: 'string' },
          b: { type: 'string' },
          kind: { type: 'string', enum: RELATION_KEY_LIST, description: 'locate 定位 / dof 自由度 / motion 运动转换 / rigid 刚性 / support 支承 / contact 允许接触' },
          axis: { type: 'string', enum: ['x', 'y', 'z'], description: '方向（运动转换必给，否则量不了）' },
          dof: {
            type: 'array',
            items: { type: 'string', enum: ['tx', 'ty', 'tz', 'rx', 'ry', 'rz'] },
            description: '涉及/锁住的自由度。止转就是在这里写 rx/ry/rz——**没写就是把它们放过**。',
          },
          duty: { type: 'array', items: { type: 'string' }, description: '这个接口承担什么：定位 / 传扭 / 支承 / 导向。' },
          note: { type: 'string' },
        },
        required: ['a', 'b', 'kind'],
      },
    },
    obligations: {
      type: 'array',
      description: '当前交付等级还欠什么。状态只能是 待建/证据不足/失败/通过/不适用——**不适用必须写 naReason**。',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          statement: { type: 'string', description: '一句话说还欠什么（给人看的，别写编号）。' },
          kind: { type: 'string', enum: ['function', 'interface', 'realization', 'delivery'] },
          module: { type: 'string' },
          port: { type: 'string' },
          dependsOn: { type: 'array', items: { type: 'string' }, description: '前置义务 id。没结清之前这条不算通过。' },
          checker: { type: 'string', description: '用哪个检查器验。**空 = 没有验证方法**，那它永远只能是「待建」。' },
          status: { type: 'string', enum: ['pending', 'insufficient', 'failed', 'passed', 'na'] },
          naReason: { type: 'string', description: '为什么这个任务不需要它。空的「不适用」等于没查。' },
          failsWhen: { type: 'string', description: '什么改动会让这条证据失效。' },
        },
        required: ['id'],
      },
    },
    evidence: {
      type: 'array',
      description: '证据：预期、实测、容差、覆盖区间、方法。**由程序量出来的优先**，模型不要自己填实测值。',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          obligation: { type: 'string' },
          rev: { type: 'number', description: '这条证据属于哪一版。' },
          probe: { type: 'string' },
          target: { type: 'string' },
          frame: { type: 'string' },
          quantity: { type: 'string' },
          expected: { type: ['number', 'object'] },
          measured: { type: ['number', 'object'] },
          tol: { type: 'number' },
          unit: { type: 'string' },
          cover: { type: 'object', description: '覆盖区间：只测了一个点时要说清测的是哪一点。' },
          method: { type: 'string' },
          status: { type: 'string', enum: ['pending', 'insufficient', 'failed', 'passed', 'na'] },
          record: { type: 'string', description: '原始记录引用（哪一版、哪个文件、哪次运行）。' },
        },
        required: ['id'],
      },
    },
    decisions: {
      type: 'array',
      description:
        '决定：认可了什么、锁住什么。**approved 的条目只能显式撤销**（status:"superseded"），'
        + '漏写等于保留——这样「用户认可了布局，模型下一轮只改一处」不会把认可弄丢。',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          label: { type: 'string', description: '一句话说清认可的是什么。' },
          from: { type: 'string', enum: ['user', 'model'], description: '谁说的。**用户认可的才是 user**，模型不能自己批自己。' },
          status: { type: 'string', enum: ['proposed', 'approved', 'rejected', 'superseded'] },
          scope: { type: 'string', enum: ['layout', 'module', 'interface', 'detail'], description: '认可的范围。**认可一处布局不等于认可周围全部实现**。' },
          invariants: {
            type: 'array',
            items: { type: 'string' },
            description: '认可之后不许动的东西：part:p12@at（只锁位置）/ part:p12（全锁）/ link:p1~p2 / module:upper / count:act>=1。不给就检测不出被改坏。',
          },
          note: { type: 'string' },
        },
        required: ['id'],
      },
    },
    focus: { type: 'object', description: '工作流书签：上一轮说到哪、下一项待解问题。关闭重开后靠它接着做。' },
  },
}

/** `draft` / `draft_patch` 共用的精简 design schema，避免每轮重复展开 8KB 子定义。 */
const DESIGN_INLINE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description:
    '设计状态增量写入（累积合并，完整字段定义见 draft_design）：requirements / modules / relations / obligations / evidence / decisions / focus。建议优先用 draft_design 登记意图与认可。',
}

const PORT_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    kind: { type: 'string', description: 'bore / end / face / press …，只是标签。' },
    dia: { type: 'number' },
    at: { type: 'array', items: { type: 'number' }, description: '零件本地坐标 [x,y,z]。' },
    axis: { type: 'array', items: { type: 'number' }, description: '轴向单位向量，默认 [0,0,1]。' },
  },
  required: ['at'],
}

const BOARD_PARAM_SCHEMA = {
  type: 'string',
  description:
    '要操作的草稿板会话键（形如 session-955caf9a-… 或自定义子板键 box1），或工作区 .draftboard 文件路径（相对或绝对，如 竹序-SW/reports/v2-z1.draftboard）；不给就是本对话自己的板。'
    + '用户右栏看的是另一块板时，系统提示词「用户正在右栏看…」会给出这个键，直接传进来即可跨会话读/改那块板；'
    + '多子代理并行画不同模块草稿时，各传独立 board 键并带 create:true 即可互不覆盖。',
}

const CREATE_BOARD_PARAM_SCHEMA = {
  type: 'boolean',
  description:
    'true = 配合 board 显式新建独立命名草稿板（多子代理并行画不同模块草稿时各占一板、互不覆盖）；'
    + '默认 false（传不存在的 board 会报 DRAFT_BOARD_NOT_FOUND 以防写错板键）。',
}

export function apply(ctx, rawConfig) {
  const options = optionsOf(rawConfig)
  const root = resolveBoardDir(options)

  const subagents = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 这块板属于谁：**子代理树的根**，不是调用者自己。
   *
   * 一个会话可能派出一堆子代理并行画图。以前 `exec.agent.id` 直接用调用者的会话号做板名，
   * 于是子代理画的板落进自己的文件夹里——主代理的 `draft_peek` 读不到，用户在右栏也
   * 等不来那条 SSE。现在统一落到树根那块板上，子代理的每一笔都算进同一个对话，谁画的
   * 记在 contributors 里。
   *
   * 取不到树根（没装 subagents、调用者不是活代理、普通 fork 出来的独立树）就退回调用者自己，
   * 行为和以前一样。
   */
  const ownerOf = (exec) => {
    const agent = exec && exec.agent
    const selfId = agent && agent.id ? String(agent.id) : ''
    const service = subagents()
    if (service && agent && typeof service.rootOf === 'function') {
      try {
        const treeRoot = service.rootOf(agent)
        const rootId = treeRoot && treeRoot.id ? String(treeRoot.id) : ''
        if (rootId) return { sessionId: rootId, selfId, isRoot: rootId === selfId, agent, service }
      } catch {
        /* 不是被管理的子代理树（或已不在世）：退回调用者自己 */
      }
    }
    return { sessionId: selfId, selfId, isRoot: true, agent, service: undefined }
  }

  /** 子代理的模型名（如 reviewer/checker）；取不到就退回会话号。 */
  const nameOf = (owner) => {
    if (!owner || !owner.agent || owner.isRoot) return ''
    const service = owner.service
    if (service && typeof service.namesOf === 'function') {
      try {
        const names = service.namesOf(owner.agent)
        if (names && typeof names.self === 'string' && names.self.trim()) return names.self.trim()
      } catch {
        /* 名字只是锦上添花，拿不到就算了 */
      }
    }
    return ''
  }

  /**
   * 一个对话一块板：不传 board 时操作自己这棵会话树的文件夹；
   * 传了 board 时指向指定的板（用于读写右栏正在看的另一块板）。
   * 没有会话身份（比如测试或脚本直接调）就落到 local 那间房。
   */
  const boardOf = async (exec, rawBoard) => {
    const owner = ownerOf(exec)
    const selfId = owner.sessionId || ''
    const selfKey = boardKey(selfId)
    const raw = typeof rawBoard === 'string' ? rawBoard.trim() : ''
    // 工作区 .draftboard 文件路径：带目录分隔符，或同名逻辑板不存在时，直接绑定到该磁盘文件。
    // 裸文件名若与既有逻辑板重名，仍优先逻辑板；加 ./ 前缀可强制指向文件。
    const isFile = /\.draftboard$/i.test(raw)
      && (/[\\/]/.test(raw) || !existsSync(boardPaths(boardDirFor(root, raw)).current))
    if (isFile) {
      const workdir = !path.isAbsolute(raw) && exec?.agent && ctx.get?.('workingDirectory')
      const cwd = workdir?.ensure ? await workdir.ensure(exec.agent) : process.cwd()
      const sourceFile = path.resolve(cwd, raw)
      const fileHash = createHash('sha256').update(sourceFile.toLowerCase()).digest('hex').slice(0, 10)
      const baseSlug = draftSlug(path.basename(sourceFile, path.extname(sourceFile))) || 'file'
      const fileKey = boardKey(`file-${baseSlug}-${fileHash}`)
      return {
        dir: boardDirFor(root, fileKey),
        key: fileKey,
        boardSessionId: selfId || fileKey,
        raw,
        isCross: false,
        isFile: true,
        sourceFile,
        invalid: false,
        owner,
      }
    }
    await adoptLegacyBoard(root)
    await adoptOrphans()
    if (!raw) {
      return {
        dir: boardDirFor(root, selfId),
        key: selfKey,
        boardSessionId: selfId,
        raw: '',
        isCross: false,
        isFile: false,
        sourceFile: null,
        invalid: false,
        owner,
      }
    }
    const targetKey = boardKey(raw)
    // 含路径分隔符、`..` 或完全没有字母数字的输入会经 boardKey() 折叠成 'local' 或别的目录名，
    // 绝不能让错误输入悄悄落到别人的板或 boards/local 上。
    const invalid =
      raw.includes('/')
      || raw.includes('\\')
      || raw.includes('..')
      || !/[0-9A-Za-z_]/.test(raw)
      || (targetKey === 'local' && raw !== 'local')
    const isCross = targetKey !== selfKey
    return {
      dir: boardDirFor(root, raw),
      key: targetKey,
      boardSessionId: isCross ? raw : selfId,
      raw,
      isCross,
      isFile: false,
      sourceFile: null,
      invalid,
      owner,
    }
  }

  /**
   * 统一读取逻辑板或工作区 .draftboard 文件。
   * - 只读场景（forWrite=false）：不往 boardDir 写任何影子文件；
   * - 写入场景（forWrite=true）：为 .draftboard 挂上 workspaceFile + workspaceBinding，
   *   让 commitBoard 原地原子回写（带 SHA-256 并发冲突保护）。
   */
  const loadTargetBoard = async (target, { wantedRev = 0, forWrite = false, snapshot = false } = {}) => {
    if (target.invalid) {
      return { ok: false, error: { code: 'DRAFT_INVALID', field: 'board', message: '请传有效的草稿板键或 .draftboard 文件路径。' } }
    }
    if (target.isFile) {
      let bytes
      try {
        bytes = await fs.readFile(target.sourceFile)
      } catch (err) {
        if (err && err.code === 'ENOENT' && forWrite) {
          return { ok: true, board: null, sourceFile: target.sourceFile }
        }
        return {
          ok: false,
          error: {
            code: 'DRAFT_IO',
            field: 'board',
            message: `读不到 ${target.sourceFile}：${err && err.code === 'ENOENT' ? '文件不存在' : err instanceof Error ? err.message : String(err)}`,
          },
        }
      }
      let board
      try {
        board = JSON.parse(new TextDecoder('utf-8', { fatal: snapshot }).decode(bytes))
      } catch (err) {
        return {
          ok: false,
          error: { code: 'DRAFT_INVALID', field: 'board', message: `${target.sourceFile} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}` },
        }
      }
      if (board?.format !== DRAFT_FILE_FORMAT || board.kind !== 'draft-board'
        || !Number.isInteger(board.rev) || !Array.isArray(board.parts) || !Array.isArray(board.links)) {
        return {
          ok: false,
          error: { code: 'DRAFT_INVALID', field: 'board', message: `${target.sourceFile} 不是有效的 ${DRAFT_FILE_FORMAT} 草稿快照（需 rev、parts 和 links）。` },
        }
      }
      const ids = new Set(board.parts.map((part) => part?.id))
      if (ids.size !== board.parts.length || [...ids].some((id) => typeof id !== 'string' || !id.trim())) {
        return {
          ok: false,
          error: { code: 'DRAFT_INVALID', field: 'parts', message: `${target.sourceFile} 的零件 ID 缺失或重复。` },
        }
      }
      if (wantedRev && wantedRev !== board.rev) {
        return {
          ok: false,
          error: { code: 'DRAFT_INVALID', field: 'rev', message: `文件快照只有 rev ${board.rev}，无法回看 rev ${wantedRev}。` },
        }
      }
      if (forWrite) {
        const owner = createHash('sha256').update(path.resolve(target.dir)).digest('hex')
        const digest = createHash('sha256').update(bytes).digest('hex')
        board.workspaceFile = target.sourceFile
        board.workspaceBinding = { owner, file: target.sourceFile, digest, rev: board.rev }
      }
      return { ok: true, board, sourceFile: target.sourceFile, bytes: snapshot ? bytes : undefined }
    }
    const board = wantedRev ? await readRevision(target.dir, wantedRev) : await readBoard(target.dir)
    return { ok: true, board, sourceFile: null }
  }

  /** 目标板的归属会话：跨会话写入时必须守住原板主，绝不能被调用方覆盖。 */
  const boardOwnerId = (previous, target) => {
    if (previous && typeof previous.sessionId === 'string' && previous.sessionId.trim()) {
      return previous.sessionId.trim()
    }
    return (target && target.boardSessionId) || undefined
  }

  /** 本会话板为空且右栏正在看另一块板时，给出可直接照抄的 board 键提示。 */
  const gazeHint = (target) => {
    if (!target || target.isCross) return ''
    const state = gazeOf(readGazeSync(root), target.key)
    if (!state || state === GAZE_ABSENT || state.closed || !state.board || state.board === target.key) return ''
    return `（当前右栏正在看另一块板 board:"${state.board}"${state.rev ? `，rev ${state.rev}` : ''}；如要操作右栏那块板，请传入 board:"${state.board}"。）`
  }

  const emptyBoardText = (target, baseMessage) => `${baseMessage}${gazeHint(target)}`

  const missingBoardError = (target) => {
    const state = gazeOf(readGazeSync(root), target.key)
    const tip = state && state !== GAZE_ABSENT && !state.closed && state.board && state.board !== target.key
      ? ` 当前右栏正在看的是 board:"${state.board}"。`
      : ''
    return errorValue({
      code: 'DRAFT_BOARD_NOT_FOUND',
      field: 'board',
      message: `找不到指定的草稿板「${target.raw || target.key}」。跨会话写入默认只能修改已存在的板，避免写错板键；如确需新建独立命名子板，请显式传入 create:true。${tip}`,
    })
  }

  // ---- 「用户在右栏看什么」进每一轮的运行时上下文 -------------------------
  //
  // 用户的原话：「当我这样打开草稿板同时和 ta 说话时，它的上下文要感知到
  // 我在看的项目」「我隐藏和展示的部件分类」「我点中的部件」。
  //
  // 用 `systemPrompt.context()` 而不是塞进 persona：persona 是**静态**的
  // （每加一句都吃预算，而且所有人共用一份），而这是**每轮都在变**的运行时事实。
  // context 每次组装重新求值，正好是它的用途。
  //
  // 三条必须守住的：
  //
  // ① 注册在**预设作用域**（这个 apply 就是预设行），不是全局行。
  //    否则所有会话的提示词里都会多一段「用户在看什么草稿」——包括从没打开过面板的人。
  //
  // ② `text` 必须**同步**返回字符串。DSH 里 `resolveContext` 是同步调的，
  //    返回 Promise 会被渲染成字面的 `[object Promise]`：不报错、不抛，
  //    只是每轮系统提示词里多一行乱码，模型永远收不到这段话。所以读盘用
  //    `readGazeSync`（文件只有几 KB，就在本机）。
  //
  // ③ 返回 `null` = 这一轮不说话。从来没收到过上报、上报太旧（浏览器关了），
  //    都属于「不知道」。**不许把「不知道」说成「没有」**——那正是这一轮要修的
  //    那个 bug 的镜像：模型说「板是空的」，而用户正看着一块 164 件的板。
  //
  // 会话身份从 `context.agent` 来（DSH 的 assembleContextFor 会带上它）。
  // 拿不到就当「不知道是哪块板」——这时绝不能说「这块板就是你看的那块」。
  ctx.effect(() => {
    const service = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined
    if (!service || typeof service.context !== 'function') return () => {}
    return service.context({
      name: 'freecad-draft:gaze',
      // 排在 WEB_SURFACE（210）之后：同属「当前这些路径/界面是什么样」这一类事实，
      // 而且它是插件自己的补充，不该挡在 DSH 自家的运行事实前面。
      order: 220,
      text: (context) => {
        // `readGazeSync` 自己吞掉所有异常（文件不在、半截 JSON、权限），
        // 所以这里**不需要** try/catch。
        //
        // 一开始这里写了一个 `catch { return null }`：它永远走不到（变异测试
        // 把 return 改回 null 时一条都没红，就是这么发现的），而且它让这段代码
        // 看着「已经防住了 null」——真正的风险在下面那两处，不在这一处。
        // 不可达的防御会误导人，删掉。
        const record = readGazeSync(root)
        let myKey = ''
        try {
          const agent = context && context.agent
          const selfId = agent && agent.id ? String(agent.id) : ''
          if (selfId) {
            // 和 ownerOf 同一套判据：子代理和它的树根共用一块板，
            // 所以这里也要落到树根，否则子代理会被告知「你看的是另一块板」。
            const service2 = subagents()
            let rootId = ''
            if (service2 && agent && typeof service2.rootOf === 'function') {
              try {
                const treeRoot = service2.rootOf(agent)
                rootId = treeRoot && treeRoot.id ? String(treeRoot.id) : ''
              } catch {
                rootId = ''
              }
            }
            myKey = boardKey(rootId || selfId)
          }
        } catch {
          // 算不出自己是哪块板 → `myKey` 留空，下面走「不知道是哪块」那一支。
          //
          // 这里**不许**把异常咽掉然后假装算出来了：一开始 `boardKey` 忘了 import，
          // 这个 catch 把 ReferenceError 吃了，于是每一轮都说「程序拿不到本次会话的身份」——
          // 一句话都不错，但每一轮都说错，而且没有任何一处报错。
          // 现在的写法保证「留空」只发生在真的算不出来的时候。
          myKey = ''
        }
        // 拿不到会话身份时 myKey 是空串，gazeText 会走「另一块板」那一支——
        // 但那时它说的是「不是这一块」，而其实**我们不知道**是哪一块。
        const state = gazeOf(record, myKey)
        if (state === GAZE_ABSENT) return GAZE_SILENT
        // `gazeText` 对「这一轮不必说话」也返回 null，同样要换成空串——
        // 它是纯函数、又要给别处用，返回值用 null 表达「没有」是最自然的；
        // 但**这一跳**必须吐字符串，转换放在这里，一处。
        const said = gazeText(state, { myKey, unknownSelf: !myKey })
        return said === null || said === undefined ? GAZE_SILENT : String(said)
      },
    })
  }, 'freecad-draft: gaze context')


  /**
   * 把用户说过的话**从会话日志抄进板里**（不经手模型）。
   *
   * 每次提交前调一次：日志里新出现几条 `source.kind === 'user'` 的消息，就追加几条。
   * 见 prompts.js 顶上那段——只认 `kind === 'user'`，
   * 因为日志里的 `user/message` 有四种来源，只有一种是用户本人打的字。
   *
   * 为什么挂在提交点上而不是让模型调一个工具来记：
   * 「不经手模型」如果只对**内容**成立、对**时机**不成立，就不算成立——
   * 模型完全可能整轮都不调那个工具，于是用户说的话一条都没留下来，
   * 而下一轮它还以为「没人说过」。挂在提交点上，模型做什么都会带上。
   *
   * 读不到就**什么都不做**，不抛、不清空：
   *   · 没装 sessionQuery（比如单测环境、别的宿主）→ 静静跳过
   *   · 日志读失败 → 静静跳过，板上已有的原话原样留着
   * 「取不到」绝不能被当成「没有原话」而把已有的删掉——那是丢用户的数据。
   *
   * ## 为什么要 `previous` 这一份
   *
   * 这个函数拿到的 `board` 是**刚 normalize 出来的新板**，而 `applyEdits(previous, …)`
   * 造 spec 时不带 `prompts`（那是程序自己抄的区，不在模型的写入面里）。
   * 于是新板上的 `prompts` 永远是空的——单靠「日志读不到时保留」这句话是不够的，
   * 因为**能读到日志的时候**它也只是拿日志去补，补不全的历史就没了。
   *
   * 实测踩过：日志读不出来时提交一次，板上 1 条原话变成 0 条，而且 `ok: true`。
   * 用户的东西被悄悄删了，还没有一处报错。所以上一版的 `prompts` 要**先带过来**，
   * 再往上追加日志里的新的；日志读不到就只是「没有新的」，不是「一条都没有」。
   */
  const syncPrompts = async (board, owner, previous) => {
    // 先把上一版的原话原样带过来。这是「只增不减」的底：
    // 后面无论日志读得到读不到，这一份都不会丢。
    const carried = previous && Array.isArray(previous.prompts) ? previous.prompts : []
    if (carried.length) {
      const merged = mergePrompts(carried, Array.isArray(board.prompts) ? board.prompts : [])
      board.prompts = merged.prompts
    }
    const sessionId = owner && owner.sessionId ? String(owner.sessionId) : ''
    if (!sessionId) return { added: 0, total: Array.isArray(board.prompts) ? board.prompts.length : 0 }
    const service = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
    if (!service || typeof service.readSession !== 'function') {
      return { added: 0, total: Array.isArray(board.prompts) ? board.prompts.length : 0 }
    }
    let events
    try {
      const snapshot = await service.readSession(sessionId)
      events = snapshot && Array.isArray(snapshot.events) ? snapshot.events : []
    } catch {
      // 读不到日志不是「用户没说话」。已有的原话保持原样。
      return { added: 0, total: Array.isArray(board.prompts) ? board.prompts.length : 0, unreadable: true }
    }
    const before = Array.isArray(board.prompts) ? board.prompts.length : 0
    const merged = mergePrompts(board.prompts, promptsFromEvents(events))
    board.prompts = merged.prompts
    // 空列表不落键：老板读回来/写回去不该凭空多一行 `prompts: []`。
    if (!merged.prompts.length) delete board.prompts
    return { added: merged.prompts.length - before, total: merged.prompts.length, dropped: merged.dropped }
  }

  // 保存会话板与工作区交付文件。失败时不再把上一次的路径当成本次结果。
  const commitBoard = async (dir, board, exec, previous, target) => {
    const ownerSessionId = boardOwnerId(previous, target)
    await syncPrompts(board, ownerSessionId ? { sessionId: ownerSessionId } : ownerOf(exec), previous)
    const workdir = ctx.get('workingDirectory')
    const slug = draftSlug(board.title && board.title !== '未命名草稿'
      ? board.title : (target?.isCross && target.key) || board.title)
    delete board.workspaceFile
    delete board.workspaceBinding
    delete board.workspaceSave
    try {
      const cwd = workdir?.ensure && exec?.agent ? await workdir.ensure(exec.agent) : ''
      const targetFile = target?.isFile ? target.sourceFile : undefined
      board.workspaceSave = saveWorkspaceDraft({ board, previous, dir, cwd, slug, targetFile })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      board.workspaceSave = { status: 'failed', reason }
      if (previous?.workspaceBinding) board.workspaceBinding = previous.workspaceBinding
    }
    const save = board.workspaceSave
    try {
      await writeBoard(dir, board)
    } catch (err) {
      throw new Error((save.file ? '工作区已写入 ' + save.file : '工作区未写入') + '，会话板保存异常 ' + err.message)
    }
    const workspace = { status: save.status, rev: board.rev, internalSaved: true, workspaceSaved: !!save.file }
    if (save.status === 'failed') {
      await writeDigest(dir, digestText(board, boardPaths(dir), { previous }))
      return { ...errorValue({ code: 'DRAFT_WORKSPACE',
        message: '会话板已保存 rev ' + board.rev + '，工作区未同步。请先回读当前版本。' + save.reason }),
        rev: board.rev, workspace }
    }
    return save.file ? { file: save.file, workspace: { ...workspace, sha256: save.digest } } : { workspace }
  }

  /**
   * 把「子代理各自一块板」时代留下的孤儿板并回宿主对话（只搬一次，见 host.adoptChildBoards）。
   * 拿不到 sessionQuery / subagents 就什么都不做——宁可不搬，也不能瞎搬。
   */
  const adoptOrphans = async () => {
    const service = subagents()
    if (!service || typeof service.rootOf !== 'function') return []
    try {
      return await adoptChildBoards(root, async (sessionId) => {
        const query = typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined
        if (!query || typeof query.traceSession !== 'function' || !sessionId) return ''
        const trace = await query.traceSession(sessionId)
        const rootRecord = trace && trace.complete && trace.root ? trace.root : null
        const rootId = rootRecord && rootRecord.header ? String(rootRecord.header.id) : ''
        return rootId
      })
    } catch {
      return []
    }
  }

  /**
   * 把这一笔记进 contributors：同一个子代理只留一条，名字/会话号都写上。
   * 主代理自己画的不记——否则每块板都会多一行「作者：lead」，白占摘要。
   *
   * 名单要接着**上一版**往下记：normalize() 每次给的都是干净的新板，不从 previous 抄一遍
   * 就会把先前那些子代理的署名全丢掉。
   */
  const preserveContributors = (board, previous) => {
    const before = previous && Array.isArray(previous.contributors) ? previous.contributors : []
    const existing = before.filter((item) => item && typeof item === 'object')
    board.contributors = existing
    if (previous && previous.author && typeof previous.author === 'object') board.author = previous.author
    else delete board.author
    return board
  }

  const noteContributor = (board, owner, previous, target) => {
    const before = previous && Array.isArray(previous.contributors) ? previous.contributors : []
    const existing = before.filter((item) => item && typeof item === 'object')
    const selfId = owner && owner.selfId ? owner.selfId : ''
    const isRoot = !owner || owner.isRoot
    if (isRoot || !selfId) {
      if (target && target.isCross) return preserveContributors(board, previous)
      board.contributors = existing
      delete board.author
      return board
    }
    const name = nameOf(owner)
    const entry = { sessionId: selfId, name: name || selfId }
    const kept = existing.filter((item) => item.sessionId !== selfId)
    kept.push(entry)
    board.contributors = kept
    board.author = entry
    return board
  }

  /**
   * 记一笔度量。**只在几何真的变了**的地方调。
   *
   * 为什么不记在「工具被调用」上：调十次 `draft_peek` 不会让交付率变好也不会变坏，
   * 记进去只会把分母做大、把指标冲淡。只有**改了板**的那几次才算数。
   *
   * 失败不抛：度量坏了不该让画图失败（见 metrics.js 的注释）。
   * 而且这里**不 await**——一次 fs.appendFile 不该让画图慢几毫秒。
   */
  const computeStepAndReport = (board, previous) => {
    const report = board && Array.isArray(board.parts) && board.parts.length
      ? inspectBoard(board)
      : { issues: [], counts: { clash: 0, tilt: 0, axis: 0, fit: 0, drive: 0, mesh: 0, bore: 0, buried: 0, fasten: 0, fitlike: 0 } }
    let step = null
    try {
      step = nextStep(board, { previous, report })
    } catch {
      step = null
    }
    return { report, step }
  }

  const noteMetrics = (dir, board, extra) => {
    try {
      const opts2 = extra && typeof extra === 'object' ? extra : {}
      let ratio = null
      let level = ''
      let itemCode = ''
      let phase = ''
      let insufficient = 0
      const checks = []
      try {
        const report = opts2.report || (board && Array.isArray(board.parts) && board.parts.length ? inspectBoard(board) : { issues: [], counts: {} })
        const step = opts2.step || nextStep(board, { previous: opts2.previous, report })
        ratio = step.completion && typeof step.completion.ratio === 'number' ? step.completion.ratio : null
        level = (step.completion && step.completion.level) || ''
        itemCode = (step.item && step.item.code) || ''
        phase = step.phase || ''
        insufficient = (step.completion && Array.isArray(step.completion.openList)
          ? step.completion.openList.filter((item) => item && item.status === 'insufficient').length
          : 0)
        // 检查器快照：错误放行靠跨版本比对（一个检查器先过后坏）。
        for (const issue of Array.isArray(report.issues) ? report.issues : []) {
          if (!issue || !issue.code) continue
          if (checks.some((item) => item.id === issue.code)) continue
          checks.push({ id: issue.code, status: issue.level === 'error' ? 'failed' : 'passed' })
        }
      } catch {
        /* 调度/检查挂了也要把这一笔记下去：它本身就是个信号 */
      }
      void recordOperation(dir, {
        rev: board.rev,
        tool: opts2.tool || '',
        operationId: opts2.operationId || '',
        added: opts2.added === undefined ? null : opts2.added,
        updated: opts2.updated === undefined ? null : opts2.updated,
        removed: opts2.removed === undefined ? null : opts2.removed,
        phase,
        itemCode,
        ratio,
        level,
        insufficient,
        durationMs: opts2.durationMs === undefined ? null : opts2.durationMs,
        checks,
      })
    } catch {
      /* 记账是附带的 */
    }
  }

  const draftOutput = {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        board: { type: 'string' },
        rev: { type: 'number' },
        title: { type: 'string' },
        level: { type: 'number' },
        count: { type: 'number' },
        average: { type: 'number' },
        ports: { type: 'number' },
        connected: { type: 'number' },
        open: { type: 'number' },
        mechs: { type: 'number' },
        digest: { type: 'string' },
        workspace: { type: 'object' },
        files: { type: 'object' },
        file: { type: 'string' },
        error: { type: 'object' },
      },
    },
    render(args, value) {
      if (!value || value.ok === false) return textValue(value)
      const blocks = [{ type: 'text', text: String(value.digest || '') }]
      if (value.image && value.image.attachmentId) blocks.push({ type: 'image', attachment: value.image })
      else if (value.changed === false && value.rev > 0) {
        blocks[0].text += '\n（这一版画面上没有变化，所以没有附新图）'
      }
      return blocks
    },
    presentationMeta(args, value) {
      // Error and partial results omit summary fields. Keep only schema-valid JSON scalars.
      const meta = {}
      for (const key of ['rev', 'level', 'count', 'average']) {
        const number = value?.[key]
        if (Number.isFinite(number)) meta[key] = number === 0 ? 0 : number
      }
      if (typeof value?.title === 'string') meta.title = value.title
      return meta
    },
  }

  ctx.tools.register({
    name: 'draft',
    description: DRAFT_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['parts'],
      properties: {
        board: BOARD_PARAM_SCHEMA,
        create: CREATE_BOARD_PARAM_SCHEMA,
        title: { type: 'string', description: '板标题，一行。' },
        note: { type: 'string', description: '一行备注：假设、待定项。' },
        view: { type: 'string', enum: ['iso', 'front', 'side', 'top'], description: '初始视角，默认 iso。' },
        reset: { type: 'boolean', description: 'true = 清空重画（换方案时用），默认在上一版上增量编辑。换方案会连设计状态一起清掉。' },
        design: DESIGN_INLINE_SCHEMA,
        params: {
          type: 'object',
          description:
            '参数表：给尺寸起名字，零件里就能写算式。如 {m:2.5, z1:20, d1:"m*z1"}，零件写 dims:["d1",16] / teeth:"z1"。改一个 m 整块板跟着变。增量编辑时是 merge，只改提到的参数。',
          additionalProperties: { type: ['number', 'string'] },
        },
        parts: {
          type: 'array',
          description: `零件列表，件数不限——想细到哪一层就写到哪一层。新增时至少给 shape 和 dims。尺寸：${SHAPE_HINT}。`,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: '稳定标识（如 p1）。已存在的 id 默认按 patch 处理；不给就自动编号。' },
              op: {
                type: 'string',
                enum: ['add', 'patch', 'replace', 'remove'],
                description: '默认：id 已存在→patch，否则→add。remove 只按 id 删；replace 整件换掉但保留 id。',
              },
              label: { type: 'string', description: '列表里显示的名字。' },
              desc: { type: 'string', description: '一句话说它是什么（如「电机轴上的小齿轮」）。写「齿轮」「带轮」这类词时，通用形状会自动变成机构外形。' },
              mesh: {
                type: 'object',
                description:
                  '外部网格（shape 会自动变成 "mesh"）：从 STL/OBJ/GLB/3MF 读进来的一件东西。'
                  + '写 {verts:[[x,y,z],…], faces:[{indices:[i,j,k]},…]}；dims 不用给，会按包围盒量出来。'
                  + '一般不用手写——用 draft_import 读文件，它会把整块板（含 mesh）交回来。',
                properties: {
                  verts: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
                  faces: { type: 'array', items: { type: 'object' } },
                },
                required: ['verts', 'faces'],
                additionalProperties: false,
              },
              shape: { type: 'string', enum: SHAPE_ENUM, description: '形状。机构形态：gear 直齿轮 / helical 斜齿轮 / herringbone 人字齿轮 / bevel 锥齿轮 / sprocket 链轮 / pulley 带轮 / worm 蜗杆 / screw 丝杠 / ratchet 棘轮 / geneva 槽轮 / cam 凸轮 / rack 齿条 / link 连杆 / spring 弹簧 / bearing 轴承 / sleeve 轴套。' },
              teeth: { type: 'number', description: '齿数（gear/helical/herringbone/bevel/sprocket/rack/ratchet）；不给按直径估一个。可以写算式引用 params。' },
              module: { type: 'number', description: '模数（齿轮）：给了它和 teeth 就按 d=m·z 算分度圆直径，dims[0] 可以省。' },
              helix: { type: 'number', description: '螺旋角（度），只对 helical/herringbone 有意义：常用 8–20°，不给按 20°/30°。' },
              starts: { type: 'number', description: '头数（worm/screw），默认 1。丝杠上写它会让导程 = 螺距 × 头数。' },
              lead: {
                type: 'number',
                description:
                  '导程（毫米/转）：丝杠转一圈，螺母沿轴走多远。**量「电机转两圈滑台走多远」全靠它**；'
                  + '不写就没法把转速换算成位移，draft_probe 会报「缺导程」而不是编一个数。'
                  + '写了它就够，不用再写 pitch。',
              },
              pitch: {
                type: 'number',
                description: '螺距（毫米）：相邻两牙的距离。多头丝杠的导程 = 螺距 × starts；给了 lead 就不必写它。',
              },
              hand: { type: 'string', enum: ['right', 'left'], description: '螺旋方向（worm/screw），默认 right。左旋的蜗杆传出去转向相反——这是蜗杆唯一能改转向的地方。' },
              spin: { type: 'number', description: '转速 rpm（绕自身轴，右手定则，负数=反转）。给主动件写一个，下游每一件的转速与转向都由齿数/直径比算出来，摘要里有一行「转速：」。' },
              slots: { type: 'number', description: '槽数（geneva），默认 4。' },
              oblique: { type: 'boolean', description: 'true = 这一件是有意斜放的，角度检查不再提示它。' },
              placeholder: {
                type: 'boolean',
                description:
                  'true = **这件还没建模**：位置/尺寸只是照着图估的占位。'
                  + '标了以后，它和另一件占位件之间的碰撞、孔位一律不判（两份估计算出来的数没有意义），'
                  + '和实件之间的照判但摘要里标成「未定」。'
                  + '件名里写了「未建模 / 待定 / 端视 / 占位 / 投影」的会被自动认出来，不用再写这个字段。',
              },
              spec: {
                type: 'string',
                description:
                  '标准件规格，如 "M6"（bolt / nut / washer 用）：尺寸按 ISO 4762/4032/7089 自动推，'
                  + '不用再手填 dims。nut 得对边 10/厚 5/内孔 6，washer 得 ⌀12/⌀6.4，bolt 得头 ⌀10/头高 6。'
                  + '写了 dims 就以 dims 为准。同一处紧固件的规格必须一致（M6 螺钉配 M8 螺母会报 error）。',
              },
              material: {
                type: 'string',
                description:
                  '材料。写中文名（钢/铝/铜/黄铜/不锈钢/尼龙/赛钢/竹/木/亚克力/橡胶）'
                  + '或常见牌号（6061/7075/304/316/Q235/45/H62/POM/HT200）都认，'
                  + '质量和转动惯量按它的密度算。'
                  + '**不写就按钢算**——竹、木、铝件会重 3–10 倍，所以只要知道材质就写上；'
                  + '件名里带了材质词（如「竹管 Ö40」）会被自动认出来，并在摘要里标明「按件名推断」。',
              },
              detail: {
                type: 'string',
                enum: ['principle', 'real'],
                description:
                  '显示模式，默认 principle。principle 画原理（螺钉是杆+头+内六角，快、面少）；real 画真的（螺钉杆上真的旋出螺纹、螺母孔里真有内螺纹）。'
                  + '两档只改几何细节，**不改尺寸、位置、装配关系和干涉判定**——装得上就一直装得上。'
                  + '件数多的时候别整板开 real：真螺纹的面数是原理模式的 3–4 倍。',
              },
              dims: {
                type: 'array',
                items: { type: 'number' },
                description: `毫米：${SHAPE_HINT}。`,
              },
              color: { type: 'string', description: '十六进制色，或 gray/blue/orange/teal/red/green/purple/yellow。' },
              confidence: { type: 'number', description: '0–1；显示为不透明度 10–80%。不给按 0.5。' },
              role: {
                type: 'string',
                enum: ['shell', 'fix', 'drive', 'act'],
                description:
                  '分层：shell 壳 / fix 固定机构 / drive 传动 / act 执行机构。也能写中文（"机壳""支架""齿轮""刀"）。不给时按形状猜（齿轮带轮算传动，其余算固定）。画板按层显示隐藏。',
              },
              at: { type: 'array', items: { type: 'number' }, description: '中心点 [x,y,z] 毫米；不给的件沿 X 自动排开。写了 place / mount 时不要写 at，会被顶掉。' },
              rot: { type: 'array', items: { type: 'number' }, description: '旋转 [rx,ry,rz] 度。写了 mount 时不用写它——朝向由宿主轴向算出来。' },
              place: PLACE_SCHEMA,
              mount: MOUNT_SCHEMA,
            move: MOVE_SCHEMA,
            seat: SEAT_SCHEMA,
              features: {
                type: 'array',
                description: '详细形状：孔 / 凸台 / 槽，画在零件顶面。patch 时追加，同 id 覆盖。',
                items: FEATURE_SCHEMA,
              },
              hole: {
                type: 'number',
                description:
                  '轴向中心通孔直径（毫米）—— 一件就是一个孔的偷懒写法，等价于 features:[{kind:"bore",dia:…,through:true,id:"f0"}]。'
                  + 'cylinder / gear / sleeve / pulley / bearing / cone / rod 这些回转体都认。'
                  + '轴要穿过它就用这个，别自己拿 features 摆：自动推出来的孔 id 是 f0，别的零件可以 place:{on:"它/f0"}。',
              },
              ports: {
                type: 'array',
                description: '额外连接点。孔和柱端会自动生成端口，通常不用手写。',
                items: PORT_SCHEMA,
              },
              insert: {
                type: 'object',
                additionalProperties: false,
                description: '镶套：把这一件（sleeve）压进宿主件的某个孔，同心同轴落位。',
                properties: {
                  host: { type: 'string', description: '宿主零件 id，如 "p1"。' },
                  feature: { type: 'string', description: '宿主上那个孔的 id，默认 f0。' },
                },
                required: ['host'],
              },
            },
          },
        },
        links: {
          type: 'array',
          description:
            '接头或传动副。接头直接写两件 id + kind；传动副也直接写零件 id + kind:"belt"/"chain"/"mesh"/"rack"/"worm"，几何自动补出来。',
          items: {
            type: 'object',
            properties: {
              a: { type: 'string', description: '零件 id（传动副 / 装配关系）或 端口引用 p1/f0（接头）。' },
              b: { type: 'string', description: '另一个零件 id 或端口。' },
              kind: {
                type: 'string',
                enum: ['bolt', 'press', 'slide', 'pin', 'weld', 'belt', 'chain', 'mesh', 'rack', 'worm', 'coaxial', 'idler'],
                description:
                  '装配关系：栓接 bolt / 压配 press / 滑动 slide / 销 pin / 焊死或一体 weld——'
                  + '写了两件之间的重叠就不再报穿模（整件埋进实心除外）。'
                  + '**本来就该在一起的两件（支臂焊进门架梁、肋板和梁是一体）写 links:[{a:"p1",b:"p2",kind:"weld"}]，'
                  + '别用 insert**——insert 是「轴套装进宿主的孔」，宿主没孔就是 DRAFT_INVALID。'
                  + '传动副：带 belt / 链 chain / 啮合 mesh / 齿条 rack / 蜗杆 worm / 同轴 coaxial / 惰轮 idler。',
              },
              crossed: { type: 'boolean', description: 'true = 交叉带（换向），只对 belt 有意义。' },
              remove: { type: 'boolean', description: 'true = 拆掉这处接头/传动副。' },
            },
            required: ['a', 'b'],
          },
        },
      },
    },
    output: draftOutput,
    isConcurrencySafe: () => false,
    timeoutMs: 20000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec, args && args.board)
        if (target.invalid) return missingBoardError(target)
        const dir = target.dir
        const startedAt = Date.now()
        // 同一块板可能被主代理和几个子代理同时改：读—算—写整段串起来，别互相抹掉。
        return await withBoardLock(dir, async () => {
        const loaded = await loadTargetBoard(target, { forWrite: true })
        if (!loaded.ok) return errorValue(loaded.error)
        const previous = loaded.board
        if ((target.isCross || target.isFile) && !previous && !(args && args.create === true)) return missingBoardError(target)
        const edited = applyEdits(previous, args)
        if (!edited.ok) return errorValue(edited.error)
        if (edited.spec.parts.length === 0) {
          return errorValue({
            code: 'DRAFT_INVALID',
            field: 'parts',
            message: '删完就没有零件了；想换方案请用 reset:true 并直接给新的 parts',
          })
        }

        const normalized = normalize(edited.spec, { maxParts: options.maxParts })
        if (!normalized.ok) return errorValue(normalized.error)

        if (previous && args && args.reset !== true) {
          const approved = (previous.design && Array.isArray(previous.design.decisions) ? previous.design.decisions : []).filter(
            (item) => item && item.status === 'approved',
          )
          if (approved.length) {
            const violations = invariantViolations(previous, normalized.board, approved, {})
            if (violations.length) {
              return errorValue({
                code: 'DRAFT_INVARIANT',
                field: 'parts',
                message: [
                  '这一改会动到已认可的构型，没有写盘：',
                  ...violations.map((item) => ` · ${item.message}（改法：${item.hint}）`),
                  '要么保留原构型 / 改用 draft_patch，要么在用户同意后用 draft_design({ revoke }) 撤销该认可。',
                ].join('\n'),
              })
            }
          }
        }

        const paths = await ensureDirs(dir)
        const board = normalized.board
        board.rev = (previous && Number.isInteger(previous.rev) ? previous.rev : 0) + 1
        board.updatedAt = new Date().toISOString()
        // 板属于原板主（跨会话写时绝不抢夺归属；同会话子树下属于根对话）。
        board.sessionId = boardOwnerId(previous, target)
        noteContributor(board, target.owner, previous, target)
        board.warnings = edited.warnings.concat(normalized.warnings)

        // 私有格式文件（.draftboard）：写进用户工作区的 drafts/，之后每一版原地覆盖。
        // 文件名记在板里，标题改了也不改名，免得同一块板散成一堆文件。
        // 和会话板一起提交——见 commitBoard 上面那段（漏写这个文件是 R11 的 bug）。
        const png = renderPng(board, { width: options.imageWidth, height: Math.round(options.imageWidth * 0.75) })
        const hash = hashOf(png)
        board.pngHash = hash

        const saved = await commitBoard(dir, board, exec, previous, target)
        if (saved.ok === false) return saved
        const pngPath = await writeRender(dir, board.rev, png)
        const { report, step } = computeStepAndReport(board, previous)
        // 摘要要把 `previous` 带进去：不变量检查要靠它回答
        // 「用户认可过的构型这一轮有没有被改坏」。不带就永远报不出来。
        const digest = digestText(board, paths, { previous, report, step })
        await writeDigest(dir, digest)

        const attachments = ctx.get('attachments')
        const wantImage =
          options.inlineImages === 'always' ||
          (options.inlineImages === 'changed' && (!previous || previous.pngHash !== hash))
        let image
        if (wantImage && attachments) {
          try {
            image = await attachments.saveImage({ data: png, mediaType: 'image/png', name: `draft-rev-${board.rev}.png` })
          } catch {
            image = undefined
          }
        }

        const summary = summarize(board)
        const value = {
          ok: true,
          board: target.key,
          rev: board.rev,
          title: board.title,
          level: summary.level,
          levelLabel: LEVEL_LABEL[summary.level] || LEVEL_LABEL[0],
          count: summary.count,
          average: summary.average,
          ports: summary.ports,
          connected: summary.connected,
          open: summary.open,
          low: summary.low,
          mechs: summary.mechs,
          warnings: board.warnings,
          changed: !previous || previous.pngHash !== hash,
          digest,
          files: { json: paths.current, md: paths.digest, png: pngPath },
        }
        // 只在整个值里出现「有东西」的时候才放可选字段：undefined 不是 lossless JSON，
        // 会让工具调用被判成无效输出（图没变的那几次就踩过这个坑）。
        if (image) value.image = image
        Object.assign(value, saved)
        // 调度摘要单独给一份结构化字段：模型不必去 digest 那一大段文字里捞。
        // 这是「谁决定下一步」的落点——由程序算，不由模型照阶段编号猜。
        if (step && step.ok) {
          value.phase = step.phase
          value.completion = step.completion.ratio
          value.done = step.done
          if (step.item) {
            value.next = { code: step.item.code, message: step.item.message, hint: step.item.hint }
            value.queued = step.queued
          }
          if (step.probe && step.probe.ok) {
            value.motion = {
              status: step.probe.status,
              target: step.probe.target,
              frame: step.probe.frame,
              expected: step.probe.expected,
              actual: step.probe.actual,
              unit: step.probe.unit,
            }
          }
        }
        const counts = countPartDiff(previous, board)
        // 度量：**这一版真的改了板**才记。
        noteMetrics(dir, board, {
          tool: 'draft',
          previous,
          report,
          step,
          added: counts.added,
          updated: counts.updated,
          removed: counts.removed,
          durationMs: Date.now() - startedAt,
        })
        return value
        })
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  ctx.tools.register({
    name: 'draft_peek',
    description: PEEK_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        rev: { type: 'number', description: '要回看的版本号；不给就是最新一版。文件快照只有自身这一版。' },
        ids: {
          type: 'array', minItems: 1, items: { type: 'string', minLength: 1 },
          description: '精确零件 ID 列表。按输入顺序回读完整零件字段和相关连接，替代整板文字摘要。只影响文字，图片仍按 view/hide/show 出图。',
        },
        board: {
          ...BOARD_PARAM_SCHEMA,
          description: BOARD_PARAM_SCHEMA.description
            + '本工具还可只读打开 .draftboard 快照（绝对路径或相对会话工作目录，如 ./drafts/a.draftboard）。不会载入或切换会话板。',
        },
        show_image: { type: 'boolean', description: '同时给一张渲染图（按下面 view/hide 的条件现算）。' },
        view: {
          type: 'string',
          enum: ['iso', 'front', 'side', 'top', 'custom'],
          description: '要看的视角：iso 等轴 / front 正视 / side 侧视 / top 俯视；custom 配 yaw+pitch。默认板自己存的视角。',
        },
        yaw: { type: 'number', description: 'view:"custom" 时的偏航角（度），0 = 正对 +X。' },
        pitch: { type: 'number', description: 'view:"custom" 时的俯仰角（度），+90 = 自顶向下。' },
        hide: {
          type: 'array',
          items: { type: 'string', enum: ROLE_KEYS },
          description: '出图时藏起这几层（shell/fix/drive/act），看剩下的。只影响这张图，不改板。',
        },
        show: {
          type: 'array',
          items: { type: 'string', enum: ROLE_KEYS },
          description: '反过来：只画这几层。和 hide 一起给时先 hide 再按 show 收窄。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          rev: { type: 'number' },
          level: { type: 'number' },
          count: { type: 'number' },
          linkCount: { type: 'number', description: '原始 links 数量，独立于端口接头统计。' },
          parts: { type: 'array', items: { type: 'object' } },
          links: { type: 'array', items: { type: 'object' } },
          joints: { type: 'array', items: { type: 'object' } },
          mechs: { type: 'array', items: { type: 'object' } },
          params: { type: 'object' },
          digest: { type: 'string' },
          view: { type: 'string' },
          hidden: { type: 'array', items: { type: 'string' } },
          author: { type: 'string' },
          empty: { type: 'boolean' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (!value || value.ok === false) return textValue(value)
        const text = String(value.digest || (value.empty ? '草稿板还是空的。' : ''))
        const lines = [text]
        // 说清「这张图是哪来的」：不看这些字，模型会以为自己看到的是整块板。
        if (value.image && value.image.attachmentId) {
          const bits = [`视角：${value.view}`]
          bits.push(value.hidden && value.hidden.length ? `已藏：${value.hidden.join('、')}` : '全部层可见')
          lines.push(`（这张图：${bits.join(' · ')}）`)
        }
        const blocks = [{ type: 'text', text: lines.join('\n') }]
        if (value.image && value.image.attachmentId) blocks.push({ type: 'image', attachment: value.image })
        return blocks
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15000,
    execute: withJsonOutput(async (args, exec) => {
      try {
        const wanted = Number.isInteger(args?.rev) && args.rev > 0 ? args.rev : 0
        // 冷恢复的旧线程可能只有 board 字段。只在 peek 中解析文件选择器，绝不传给写工具。
        const selector = typeof args?.board === 'string' && /^(.*\.draftboard)#ids=([^#]*)$/i.exec(args.board)
        if (selector && args.ids !== undefined) {
          return errorValue({ code: 'DRAFT_INVALID', field: 'ids', message: 'ids 和路径中的 #ids= 只用一种。' })
        }
        const ids = selector ? selector[2].split(',') : args?.ids
        const target = await boardOf(exec, selector ? selector[1] : args?.board)
        const loaded = await loadTargetBoard(target, { wantedRev: wanted })
        if (!loaded.ok) return errorValue(loaded.error)
        const board = loaded.board
        if (!board) {
          return {
            ok: true,
            empty: true,
            digest: wanted ? `还没有 rev ${wanted} 这一版。` : emptyBoardText(target, '草稿板还是空的。'),
          }
        }
        const source = loaded.sourceFile
        const paths = target.isFile ? undefined : boardPaths(target.dir)
        const linkCount = Array.isArray(board.links) ? board.links.length : 0
        const details = ids === undefined ? undefined : peekDetails(board, ids)
        if (details?.ok === false) return details
        const header = source ? `只读快照 ${source} · 连接 ${linkCount} 条（links）\n` : ''
        const digest = header + (details
          ? 'rev ' + board.rev + ' · 几何以已解算字段为准，desc 仅为备注。links 为原始连接，joints 为端口配对，mechs 为传动副。\n' + JSON.stringify(details)
          : digestText(board, paths))
        const summary = summarize(board)
        const hidden = roleFilterOf({ hide: args && args.hide, show: args && args.show })
        const camera = cameraOf({ view: args && args.view, yaw: args && args.yaw, pitch: args && args.pitch })
        let image
        const storedCamera = board.view ? cameraOf({ view: board.view }) : undefined
        let viewLabel = describeView(camera || storedCamera)
        if (args && args.show_image) {
          const attachments = ctx.get('attachments')
          if (attachments) {
            // 只有「默认视角 + 不藏层」才配复用磁盘上那张现成的 rev 图；
            // 只要动过视角或分层，就必须按条件现算——缓存里那张是另一回事。
            const canReuse = paths && !camera && hidden.size === 0
            let png
            if (canReuse) {
              try {
                png = await fs.readFile(`${paths.render}/rev-${board.rev}.png`)
              } catch {
                png = undefined
              }
            }
            if (!png) {
              const rendered = renderView(board, {
                view: args && args.view,
                yaw: args && args.yaw,
                pitch: args && args.pitch,
                hidden,
                width: options.imageWidth,
              })
              png = rendered.png
              viewLabel = describeView(rendered.camera || storedCamera)
            }
            try {
              image = await attachments.saveImage({ data: png, mediaType: 'image/png', name: `draft-peek-${board.rev}.png` })
            } catch {
              image = undefined
            }
          }
        }
        const value = { ok: true, rev: board.rev, level: summary.level, count: board.parts.length, linkCount, digest, ...details }
        if (image) {
          value.image = image
          value.view = viewLabel
          value.hidden = [...hidden].map((key) => (ROLES[key] ? ROLES[key].label : key))
        }
        const author = authorshipText(board)
        if (author) value.author = author
        return value
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    }),
  })

  // ---- draft_design：把「要做什么」登记下来 ----------------------------------
  //
  // 这是整条改造的入口。没有它，程序只能从「板上已经有什么」反推意图，
  // 于是**一个根本没建出来的机构永远不会出现在缺陷清单里**——
  // 实测三轴铣床板驱动 Y 电机，丝杠转、鞍座不动，进度照样 100%。
  //
  // 它**不画零件**，只把话说清楚；画还是 draft 的事。这样职责干净：
  // 想清楚 ≠ 画出来，两件事分开才好各自验收。
  ctx.tools.register({
    name: 'draft_design',
    description: [
      '登记/修改这块草稿的设计状态：要做什么、分几块、接口在哪、认可了什么、还欠什么。**不画零件，不改几何**。',
      '这是「下一步该做什么」的判据来源——没登记意图时，程序只能从板上已有的件反推，',
      '于是一个根本没建出来的机构不会被发现（实测：丝杠在转、滑台不走，却报「可导出」）。',
      '',
      '开工第一件事就该调它，一次说清四样：task（motion/locate/manual/structure）、',
      'delivery（concept/assembly/manufacturing）、inputs（谁被驱动、转几圈）、',
      'observables（量谁、相对谁、量什么、预期多少）。',
      '',
      '用户说「这个布局可以」时，用 approve 把那一版锁成不变量；',
      '之后谁改坏了，下一轮摘要会直接把「你认可的构型被改动」排到最前面。',
      '语义是**累积**：漏写的字段接着上一版，approved 的决定只能显式撤销。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        create: CREATE_BOARD_PARAM_SCHEMA,
        design: DESIGN_SCHEMA,
        title: { type: 'string', description: '板标题，一行。' },
        approve: {
          type: 'object',
          description:
            '把当前这一版认可下来（用户说「可以」「就这样」「接着细化」时用）。'
            + '会把**当前位置**记成不变量，之后任何改动弄丢它都会被立刻报出来。',
          properties: {
            id: { type: 'string', description: '这条决定的 id，如 "layout-v1"。' },
            label: { type: 'string', description: '一句话说清认可的是什么（会显示给用户）。' },
            scope: {
              type: 'string',
              enum: ['layout', 'module', 'interface', 'detail'],
              description: '认可范围。layout = 锁这一版所有零件的当前位置（最常用）。',
            },
            module: { type: 'string', description: 'scope:"module" 时锁哪个模块。' },
            part: { type: 'string', description: 'scope:"interface"/"detail" 时锁哪一件。' },
            from: { type: 'string', enum: ['user', 'model'], description: '默认 user。**模型不能自己给自己批**。' },
          },
          required: ['id', 'label'],
        },
        revoke: {
          type: 'string',
          description: '撤销一条已认可的决定（id）。只该在用户明确说「这里可以改了」时用。',
        },
        reset: { type: 'boolean', description: 'true = 设计状态整体清空（换方案时用）。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          board: { type: 'string' },
          rev: { type: 'number' },
          workspace: { type: 'object' },
          file: { type: 'string' },
          text: { type: 'string' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (value && value.ok === false) return textValue(value)
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => false,
    timeoutMs: 20000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec, args && args.board)
        if (target.invalid) return missingBoardError(target)
        const dir = target.dir
        const startedAt = Date.now()
        return await withBoardLock(dir, async () => {
          const loaded = await loadTargetBoard(target, { forWrite: true })
          if (!loaded.ok) return errorValue(loaded.error)
          const previous = loaded.board
          if ((target.isCross || target.isFile) && !previous && !(args && args.create === true)) return missingBoardError(target)
          const hasParts = previous && Array.isArray(previous.parts) && previous.parts.length > 0
          if (!hasParts && args && (args.approve || args.revoke)) {
            return errorValue({
              code: 'DRAFT_EMPTY',
              message: emptyBoardText(target, '这块板还没有零件，无法认可或撤销布局；先用 draft 画出零件再来 approve。'),
            })
          }
          const request = { design: args && args.design }
          if (args && args.title !== undefined) request.title = args.title
          if (!previous) request.parts = []
          const edited = applyEdits(previous, request, { allowEmpty: true })
          if (!edited.ok) return errorValue(edited.error)

          // ---- 认可：把「当前位置」记成不变量 ------------------------------
          //
          // 这一步是「我说这个布局可以、下轮就要知道我认可了什么」的落点。
          // invariants 由**程序从板上现算**，不让模型手写——它要是漏写一条，
          // 那条认可就等于没发生，而用户会以为它已经锁住了。
          if (args && args.approve && typeof args.approve === 'object') {
            const choice = args.approve
            const id = typeof choice.id === 'string' && choice.id.trim() ? choice.id.trim() : 'layout'
            // 用**已经合并好的 spec** 来算不变量：它反映这一版真实构型。
            const current = normalize(edited.spec, { maxParts: options.maxParts })
            if (!current.ok) return errorValue(current.error)
            const invariants = invariantsFor(
              choice.scope === 'module' || choice.scope === 'interface' || choice.scope === 'detail'
                ? choice.scope
                : 'layout',
              current.board,
              { module: choice.module, part: choice.part },
            )
            if (!invariants.length) {
              return errorValue({
                code: 'DRAFT_DESIGN',
                message: `scope:"${choice.scope || 'layout'}" 算不出任何不变量（板上没有可锁的东西）`,
              })
            }
            edited.spec.design = edited.spec.design || {}
            const decisions = Array.isArray(edited.spec.design.decisions) ? edited.spec.design.decisions : []
            edited.spec.design.decisions = decisions
            const existing = decisions.find((item) => item && item.id === id)
            const entry = {
              id,
              label: choice.label,
              from: choice.from === 'model' ? 'model' : 'user',
              status: 'approved',
              scope: choice.scope || 'layout',
              approvedAt: previous.rev,
              invariants,
            }
            if (existing) Object.assign(existing, entry)
            else decisions.push(entry)
          }

          if (args && typeof args.revoke === 'string' && args.revoke.trim()) {
            const id = args.revoke.trim()
            edited.spec.design = edited.spec.design || {}
            const decisions = Array.isArray(edited.spec.design.decisions) ? edited.spec.design.decisions : []
            edited.spec.design.decisions = decisions
            const at = decisions.findIndex((item) => item && item.id === id)
            if (at < 0) {
              return errorValue({ code: 'DRAFT_DESIGN', message: `没有 id="${id}" 这条决定` })
            }
            decisions[at] = { ...decisions[at], status: 'superseded' }
          }

          if (args && args.reset === true) edited.spec.design = { reset: true }

          const normalized = normalize(edited.spec, { maxParts: options.maxParts, allowEmpty: true })
          if (!normalized.ok) return errorValue(normalized.error)

          const paths = await ensureDirs(dir)
          const board = normalized.board
          board.rev = (previous && Number.isInteger(previous.rev) ? previous.rev : 0) + 1
          board.updatedAt = new Date().toISOString()
          board.sessionId = boardOwnerId(previous, target)
          noteContributor(board, target.owner, previous, target)
          board.warnings = edited.warnings.concat(normalized.warnings)
          board.pngHash = previous && typeof previous.pngHash === 'string' ? previous.pngHash : ''

          // 交付文件必须跟着刷新——这里以前只写会话板，于是用户手里那个
          // `.draftboard` 停在了登记意图**之前**：draft_peek 里意图都在，
          // 文件里一条都没有，而文件的时间戳是新的、看着一切正常。
          // 详见 commitBoard 上面那段。
          const saved = await commitBoard(dir, board, exec, previous, target)
          if (saved.ok === false) return saved
          const { report, step } = computeStepAndReport(board, previous)
          const digest = digestText(board, paths, { previous, report, step })
          await writeDigest(dir, digest)

          // 度量：**它不改几何，但它改分母。**
          //
          // 交付等级直接决定「该验什么」，也决定 `completion.ratio` 的分母。
          // 不记它，「可用交付率」就不知道每个版本当时是按哪一档在评估——
          // 构想级的 100% 和制造级的 100% 不是一回事。
          noteMetrics(dir, board, {
            tool: 'draft_design',
            previous,
            report,
            step,
            operationId: (args && args.approve && args.approve.id) || '',
            added: 0,
            updated: 0,
            removed: 0,
            durationMs: Date.now() - startedAt,
          })
          const res = {
            ok: true,
            board: target.key,
            rev: board.rev,
            phase: step ? step.phase : 'frame',
            completion: step && step.completion ? step.completion.ratio : null,
            // **只回调度那几行**，不回整份摘要：draft_design 不动几何，
            // 把零件表再印一遍既没用又占上下文。调 draft_peek 才有图有全表。
            text: step ? nextStepText(step) : '阶段：定构型 · 已登记设计状态',
          }
          Object.assign(res, saved)
          if (saved.workspace.status === 'candidate') res.text += '\n原稿未动，另存候选 ' + saved.file
          return res
        })
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  // ---- draft_order：把非标零件外包给干净子代理 --------------------------------
  //
  // 一块真板上总有几件不属于这套形状库：螺旋叶片、异形机架、铸造件。
  // 用 box/cylinder 硬凑的是**假几何**——看着像，尺寸是编的，
  // 下游所有量测、装配序列、穿模检查都建在那个编出来的数上。
  //
  // 这一层做的不是「派个活」，而是**把边界说清楚**：
  // 只给这件零件要什么、局部基准是谁、和谁对接、包络多大、怎么验收。
  // 整块 164 件的板不给它——给了它就会按自己的理解重画整体。
  //
  // 两个动作合一（action: draft / submit）：
  //   主代理用 draft 下单，子代理用 submit 交候选。
  // 分两个工具会把「同一份协议」拆两处，改一处忘一处。
  ctx.tools.register({
    name: 'draft_order',
    description: [
      '把这块板上不属于形状库的零件**外包**给一个干净的子代理去画，或者（子代理侧）把画好的候选交回来。',
      '',
      '为什么要有它：螺旋叶轮、异形机架这类东西用 box/cylinder 硬凑出来的是假几何，',
      '下游量测、装配序列、穿模检查全建在那个编出来的尺寸上。',
      '',
      'action:"draft"（主代理）—— 下单。会写进 design.orders 并**记下 baseRev**。',
      '  必须点名 parts、frame（局部基准）、bounds（包络）、ports（和谁对接）、checks（验收项）。',
      '  缺这些这一单派出去也画不准：子代理看不到邻居，画多大都没人拦。',
      '  下单后把返回的 handoff 原样给子代理（别给整块板）。',
      '',
      'action:"submit"（子代理）—— 交候选。**不会直接改总板**，只做校验。',
      '  必须带 baseRev 且等于当前 rev，否则拒收：你画了十分钟，总板可能已经往前走了三版，',
      '  按旧版坐标合进去就错位了。这是「过期候选不得覆盖总板」的字面意思。',
      '  只收工单点名的那几件；接口必须交回；包络超了拒收。',
      '',
      '收下之后主代理用 draft_accept 合并。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        action: { type: 'string', enum: ['draft', 'submit'], description: 'draft = 下单（主代理）；submit = 交候选（子代理）。' },
        id: { type: 'string', description: '工单 id，如 "impeller"、"frame-casting"。' },
        parts: {
          type: 'array',
          description: 'action:"draft"：这一单负责**哪几件**（零件 id 字符串）。必须点名——不点名就不知道回来的是哪一件。'
            + ' action:"submit"：交回来的零件（每件照常写 shape/dims/at/…）。',
          items: {},
        },
        frame: { type: 'string', description: 'action:"draft"：局部基准——这件靠总板上哪一件定位。子代理只在这个坐标系里画。' },
        bounds: {
          type: 'array',
          description: 'action:"draft"：包络 [x,y,z]（mm）。子代理看不到邻居，这是**唯一**的边界，超了会被拒收。',
          items: { type: 'number' },
        },
        ports: {
          type: 'array',
          description: 'action:"draft"：和谁对接 [{id,mate,spec,at}]；action:"submit"：实测接口 [{id,mate,at,actual}]。'
            + ' 只给零件不给接口，主程序不知道它该装到哪——这单就白做了。',
          items: { type: 'object' },
        },
        checks: {
          type: 'array',
          description: 'action:"draft"：验收项 [{statement,part,quantity,max,min}]。**好听的话不算验收项**，能机检的数值才算。',
          items: { type: 'object' },
        },
        brief: { type: 'string', description: 'action:"draft"：给子代理的说明，一句话说清这件是干什么的。' },
        tools: {
          type: 'array',
          description: 'action:"draft"：允许子代理用的工具名。默认只给画图那几件，别让它把时间花在导出/动画上。',
          items: { type: 'string' },
        },
        baseRev: { type: 'number', description: 'action:"draft"：基于哪一版开单，默认当前 rev。action:"submit"：**必填**，你基于哪一版画的。' },
        operationId: { type: 'string', description: '同一个 id 的候选再交一次算「改那一单」，不算又一件。' },
        notes: { type: 'array', description: 'action:"submit"：你是怎么保证尺寸的（主代理回读时要能看懂，而不是照单全收）。', items: { type: 'string' } },
        warnings: { type: 'array', description: 'action:"submit"：画的时候有哪些地方是估的、没把握的。', items: { type: 'string' } },
      },
      required: ['action', 'id'],
    },
    output: draftOutput,
    isConcurrencySafe: () => false,
    timeoutMs: 20000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec, args && args.board)
        if (target.invalid) return missingBoardError(target)
        const dir = target.dir
        const startedAt = Date.now()
        return await withBoardLock(dir, async () => {
          const loaded = await loadTargetBoard(target, { forWrite: true })
          if (!loaded.ok) return errorValue(loaded.error)
          const previous = loaded.board
          if ((target.isCross || target.isFile) && !previous) return missingBoardError(target)
          if (!previous || !Array.isArray(previous.parts) || !previous.parts.length) {
            return errorValue({
              code: 'DRAFT_EMPTY',
              message: emptyBoardText(target, '这块板还是空的：先 draft 画出基准和执行件，再来给非标零件下单。'),
            })
          }
          const orderId = String((args && args.id) || '').trim()
          const existing = Array.isArray(previous.design && previous.design.orders) ? previous.design.orders : []
          const order = existing.find((item) => item && item.id === orderId)

          // ---- 下单 ----------------------------------------------------------
          if (!args || args.action !== 'submit') {
            const framed = args && typeof args.frame === 'string' ? args.frame.trim() : ''
            if (framed && !previous.parts.some((part) => part.id === framed)) {
              return errorValue({
                code: 'DRAFT_INVALID',
                field: 'frame',
                message: `局部基准「${framed}」不在板上。子代理要靠它对位——基准件不存在，它画出来的坐标就没有参照。`,
              })
            }
            const baseRev = Number.isInteger(args && args.baseRev) ? args.baseRev : previous.rev
            const anchorHash = orderAnchorHash(previous, args)
            const request = {
              ...args,
              baseRev,
              anchorHash,
              // 默认工具集：只给看板、导网格与交单；不给 draft，防止子代理直接写根板把 rev 推高导致自拒。
              tools: Array.isArray(args && args.tools) && args.tools.length
                ? args.tools
                : ['draft_peek', 'draft_import', 'draft_order'],
            }
            const merged = mergeOrder(existing, request)
            if (!merged.ok) return errorValue(merged.error)
            const edited = applyEdits(previous, { design: { orders: merged.orders } })
            if (!edited.ok) return errorValue(edited.error)
            const normalized = normalize(edited.spec, { maxParts: options.maxParts })
            if (!normalized.ok) return errorValue(normalized.error)
            const board = normalized.board
            board.rev = previous.rev
            board.updatedAt = new Date().toISOString()
            board.sessionId = boardOwnerId(previous, target)
            preserveContributors(board, previous)
            board.workspaceFile = previous.workspaceFile
            board.pngHash = previous.pngHash
            board.warnings = normalized.warnings
            const paths = await ensureDirs(dir)
            const saved = await commitBoard(dir, board, exec, previous, target)
            if (saved.ok === false) return saved
            const { report, step } = computeStepAndReport(board, previous)
            const digest = digestText(board, paths, { previous, report, step })
            await writeDigest(dir, digest)
            const state = ordersText(merged.orders, previous.rev, board)
            noteMetrics(dir, board, {
              tool: 'draft_order:draft',
              previous,
              report,
              step,
              operationId: merged.order.id,
              added: 0,
              updated: 0,
              removed: 0,
              durationMs: Date.now() - startedAt,
            })
            return {
              ok: true,
              rev: board.rev,
              ...saved,
              order: merged.order,
              orders: merged.orders.map((item) => ({ id: item.id, status: item.status, parts: item.parts, baseRev: item.baseRev })),
              // 这一段是**给主代理转述给子代理**的：只含它需要的，不含整块板。
              handoff: {
                id: merged.order.id,
                parts: merged.order.parts,
                ...(target.isCross ? { board: target.key } : {}),
                brief: merged.order.brief,
                frame: merged.order.frame,
                bounds: merged.order.bounds,
                ports: merged.order.ports,
                checks: merged.order.checks,
                tools: merged.order.tools,
                baseRev: merged.order.baseRev,
                note: target.isCross
                  ? `把这一段原样交给子代理（不要给整块板）；子代理调用 draft_peek / draft_order 时都带上 board:"${target.key}"，完成后只能用 draft_order action:"submit" 交候选，不得直接调 draft 改总板。`
                  : '把这一段原样交给子代理（不要给整块板）；子代理完成后只能用 draft_order action:"submit" 交候选，不得直接调 draft 改总板。',
              },
              text: `工单「${merged.order.id}」已下单（baseRev ${merged.order.baseRev}）\n`
                + `  点名：${merged.order.parts.join('、')} · 基准：${merged.order.frame || '（没写，它自己定绝对位置——通常不对）'}`
                + ` · 包络：${(merged.order.bounds || []).join('×') || '（没写，画多大都没人拦）'}\n`
                + (state ? `${state}\n` : ''),
            }
          }

          // ---- 交候选 --------------------------------------------------------
          if (!order) {
            return errorValue({
              code: 'DRAFT_INVALID',
              field: 'id',
              message: `没有「${orderId}」这张工单。先让主代理 draft_order action:"draft" 下单，你才有 parts/frame/bounds/ports 可依。`,
            })
          }
          const proposed = proposeCandidate(order, args, {
            boardRev: previous.rev,
            anchorHash: orderAnchorHash(previous, order),
          })
          if (!proposed.ok) {
            return errorValue({
              code: `DRAFT_ORDER_${proposed.reason.toUpperCase().replace(/-/g, '_')}`,
              field: 'orders[].candidate',
              message: `${proposed.message}${proposed.detail ? `：${proposed.detail}` : ''}`
                + (proposed.reason === 'stale-base'
                  ? `。本单现在是 baseRev ${previous.rev}，按这一版重画（或让主代理重开一单）再交。`
                  : ''),
            })
          }
          // 收进板里，但状态还是「已交候选」——**等主代理 draft_accept 才算合并**。
          const orders = existing.map((item) => {
            if (!item || item.id !== orderId) return item
            return { ...item, status: 'submitted', candidate: proposed.candidate }
          })
          const edited = applyEdits(previous, { design: { orders } })
          if (!edited.ok) return errorValue(edited.error)
          const normalized = normalize(edited.spec, { maxParts: options.maxParts })
          if (!normalized.ok) return errorValue(normalized.error)
          const board = normalized.board
          board.rev = previous.rev
          board.updatedAt = new Date().toISOString()
          board.sessionId = boardOwnerId(previous, target)
          preserveContributors(board, previous)
          board.workspaceFile = previous.workspaceFile
          board.pngHash = previous.pngHash
          board.warnings = normalized.warnings
          const paths = await ensureDirs(dir)
          const saved = await commitBoard(dir, board, exec, previous, target)
          if (saved.ok === false) return saved
          const digest = digestText(board, paths, { previous })
          await writeDigest(dir, digest)
          // 度量：交候选**没改几何**，但它是「等待」这个指标的结束点——
          // 不记它，工单的平均等待就算不出来。
          noteMetrics(dir, board, {
            tool: 'draft_order:submit',
            previous,
            operationId: orderId,
            added: 0,
            updated: 0,
            removed: 0,
            durationMs: Date.now() - startedAt,
          })
          return {
            ok: true,
            rev: board.rev,
            ...saved,
            order: { id: orderId, status: 'submitted', baseRev: proposed.candidate.baseRev },
            candidate: proposed.candidate,
            text: `候选已收（工单「${orderId}」，baseRev ${proposed.candidate.baseRev}）——**还没进总板**。\n`
              + `  交回：${proposed.candidate.parts.map((item) => item.id).join('、')}`
              + ` · 接口 ${proposed.candidate.ports.length} 个\n`
              + '  等主代理 draft_accept 合并。',
          }
        })
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  // ---- draft_accept：把候选并回总板 ------------------------------------------
  //
  // 全流程里**唯一**会改总板的那一步。所以它才值得单独一个工具：
  // 交候选（draft_order action:"submit"）只校验、不写板，
  // 主代理要能先看一眼「它画的这个能用吗」，再决定合不合。
  ctx.tools.register({
    name: 'draft_accept',
    description: [
      '把子代理交回的候选**合并进总板**。这是外包流程里唯一会改总板的一步。',
      '',
      '只做三件事：工单点名的那几件写进 parts、接口记成关系（from:"measured"）、工单标已合并。',
      '**其余一律不碰**——总板上别的零件、别的决定、别的义务，一个字段都不动。',
      '',
      '会先查过期：候选的 baseRev 必须等于当前 rev。对不上就拒收并说清差了多少，',
      '因为那份坐标是按旧世界画的，合进去基准就错位了。重开一单再画。',
      '',
      '候选原文留在 design.orders[].candidate 里，回读时能看到它到底交了什么。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        id: { type: 'string', description: '工单 id。' },
        reject: { type: 'string', description: '不收这一单，并记下原因。' },
      },
      required: ['id'],
    },
    output: draftOutput,
    isConcurrencySafe: () => false,
    timeoutMs: 20000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec, args && args.board)
        if (target.invalid) return missingBoardError(target)
        const dir = target.dir
        const startedAt = Date.now()
        return await withBoardLock(dir, async () => {
          const loaded = await loadTargetBoard(target, { forWrite: true })
          if (!loaded.ok) return errorValue(loaded.error)
          const previous = loaded.board
          if ((target.isCross || target.isFile) && !previous) return missingBoardError(target)
          if (!previous) return errorValue({ code: 'DRAFT_EMPTY', message: emptyBoardText(target, '这块板还是空的：没有可合并的对象。') })
          const orderId = String((args && args.id) || '').trim()
          const orders = Array.isArray(previous.design && previous.design.orders) ? previous.design.orders : []
          const order = orders.find((item) => item && item.id === orderId)
          if (!order) {
            return errorValue({ code: 'DRAFT_INVALID', field: 'id', message: `没有「${orderId}」这张工单。` })
          }
          const anchorHash = orderAnchorHash(previous, order)
          const detail = orderProgressOf(order, previous.rev, { anchorHash })

          // ---- 拒收 ----------------------------------------------------------
          if (args && typeof args.reject === 'string' && args.reject.trim()) {
            const rejected = orders.map((item) => (item && item.id === orderId ? { ...item, status: 'rejected', rejectReason: String(args.reject).trim() } : item))
            const edited = applyEdits(previous, { design: { orders: rejected } })
            if (!edited.ok) return errorValue(edited.error)
            const normalized = normalize(edited.spec, { maxParts: options.maxParts })
            if (!normalized.ok) return errorValue(normalized.error)
            const board = normalized.board
            board.rev = previous.rev
            board.updatedAt = new Date().toISOString()
            board.sessionId = boardOwnerId(previous, target)
            preserveContributors(board, previous)
            board.workspaceFile = previous.workspaceFile
            board.pngHash = previous.pngHash
            board.warnings = normalized.warnings
            const paths = await ensureDirs(dir)
            const saved = await commitBoard(dir, board, exec, previous, target)
            if (saved.ok === false) return saved
            await writeDigest(dir, digestText(board, paths, { previous }))
            return { ok: true, ...saved, rev: board.rev, order: { id: orderId, status: 'rejected' }, text: `工单「${orderId}」已拒收：${args.reject}` }
          }

          if (!order.candidate) {
            return errorValue({
              code: 'DRAFT_INVALID',
              field: 'orders[].candidate',
              message: `工单「${orderId}」还没有候选可合并（状态：${detail ? detail.statusLabel : '未知'}）。先让子代理 draft_order action:"submit" 交回来。`,
            })
          }

          // ---- 合并 ----------------------------------------------------------
          //
          // `previous` 是**当前**总板，`previous.rev` 是当前版。
          // 候选的 baseRev 对不上就拒——这是协议的核心，不是可选项。
          const merged = acceptCandidate(
            { parts: previous.parts, design: previous.design },
            orderId,
            order.candidate,
            { boardRev: previous.rev, anchorHash },
          )
          if (!merged.ok) return errorValue(merged.error)
          const patchDesign = {}
          if (merged.spec.design && merged.spec.design.relations) patchDesign.relations = merged.spec.design.relations
          if (merged.spec.design && merged.spec.design.orders) patchDesign.orders = merged.spec.design.orders
          const edited = applyEdits(previous, { parts: merged.spec.parts, design: patchDesign })
          if (!edited.ok) return errorValue(edited.error)
          const normalized = normalize(edited.spec, { maxParts: options.maxParts })
          if (!normalized.ok) return errorValue(normalized.error)
          const board = normalized.board
          // **递增 rev**：合并是这一版真正变了，摘要、渲染、右栏都该跟着走。
          board.rev = previous.rev + 1
          board.updatedAt = new Date().toISOString()
          board.sessionId = boardOwnerId(previous, target)
          noteContributor(board, target.owner, previous, target)
          board.warnings = (edited.warnings || []).concat(normalized.warnings || [])
          // 工单状态从「已交候选」翻成「已合并」，附上这一版是第几版合进去的。
          board.design = {
            ...board.design,
            orders: (Array.isArray(board.design.orders) ? board.design.orders : []).map((item) =>
              item && item.id === orderId ? { ...item, status: 'merged', mergedRev: board.rev } : item,
            ),
          }

          const png = renderPng(board, { width: options.imageWidth, height: Math.round(options.imageWidth * 0.75) })
          board.pngHash = hashOf(png)
          const paths = await ensureDirs(dir)
          // 交付文件由 commitBoard 一并写（以前这里自己抄了一遍写文件的代码，
          // 拆成两处之后必然有一处先漏——见 commitBoard 上面那段）。
          const saved = await commitBoard(dir, board, exec, previous, target)
          if (saved.ok === false) return saved
          const pngPath = await writeRender(dir, board.rev, png)
          const { report, step } = computeStepAndReport(board, previous)
          const digest = digestText(board, paths, { previous, report, step })
          await writeDigest(dir, digest)
          const summary = summarize(board)
          // 度量：外包回来的东西合进总板，也是一次真正的改动。
          // `operationId` 用工单 id —— 同一张工单反复合并就是返工。
          noteMetrics(dir, board, {
            tool: 'draft_accept',
            previous,
            report,
            step,
            operationId: orderId,
            added: merged.added.length,
            updated: merged.updated.length,
            removed: 0,
            durationMs: Date.now() - startedAt,
          })
          const value = {
            ok: true,
            rev: board.rev,
            title: board.title,
            level: summary.level,
            count: summary.count,
            added: merged.added,
            updated: merged.updated,
            phase: step ? step.phase : 'frame',
            phaseLabel: step ? step.phaseLabel : '定构型',
            warnings: board.warnings,
            digest,
            // 合并完就该看见这块板自己怎么说下一步——外包回来的东西是**真几何**了，
            // 那些量测、装配序列、穿模检查现在可以跑在它上面。
            text: `工单「${orderId}」已合并进 rev ${board.rev}\n`
              + `  新增：${merged.added.join('、') || '（无）'} · 更新：${merged.updated.join('、') || '（无）'}\n`
              + (step ? nextStepText(step) : ''),
            files: { json: paths.current, md: paths.digest, png: pngPath },
          }
          Object.assign(value, saved)
          return value
        })
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })


  // ---- draft_probe：独立量测 -------------------------------------------------
  //
  // 这是「一次机械动作」的验收手段：给一个输入，量该动的相对谁动了多少、
  // 该固定的地方有没有跟着动，然后报出**第一条**断点。
  //
  // 独立的意思是：它不读模型的说法，也不读渲染结果，只从几何和声明重新推一遍姿态。
  // 上一版没有这个入口，于是「丝杠在转」就能被当成「机构能动」。
  ctx.tools.register({
    name: 'draft_probe',
    description: [
      '量一次机械动作：按登记的输入推一遍姿态，量执行件相对基准走了多少，',
      '再查该固定的地方有没有跟着动，并报出**第一条**断掉的关系。只读，不改板。',
      '',
      '这是「这台机器到底动不动」的唯一依据。它和 draft_animate 不同：',
      'animate 报的是转速（按传动比该转多快），probe 报的是**位移**（该走的那件走了多少、',
      '相对谁、和预期差多少）。丝杠在转但滑台不走，animate 看得出「丝杠转了」，',
      '只有 probe 会直接说「nut 走了 10mm，saddle 一步没动，它们之间没有连接」。',
      '',
      '量不出来就说量不出来：缺导程、缺输入、缺基准件都返回证据不足并说清缺什么，',
      '**不会替你编一个数**。',
      '',
      'task:"realize" 换一种问法：**装得进去吗、动得开吗、拧得上吗**。',
      '它会解一条装配序列（把零件一件件拆下来，解得出来就说明装得回去）、',
      '按登记的行程扫一遍全行程碰撞、再查每个螺孔外有没有扳手的位置。',
      '报的是「哪一件装不进去、卡在哪」，不是「走了多少 mm」。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        observable: { type: 'string', description: '量哪一条观测（design.requirements.observables 里的 id 或零件 id）；不给就取第一条位移观测。' },
        target: { type: 'string', description: '直接指定量哪一件（覆盖 observable）。' },
        frame: { type: 'string', description: '相对哪一件量；不给就用观测里登记的 frame。' },
        task: { type: 'string', enum: [...TASK_KEYS, 'realize'], description: '强制按哪一类验：motion 动作 / locate 定位 / structure 受力 / realize 装拆；不给就用 design.requirements.task。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          status: { type: 'string' },
          text: { type: 'string' },
          expected: { type: 'number' },
          actual: { type: 'number' },
          breakpoint: { type: 'object' },
          empty: { type: 'boolean' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (value && value.ok === false) return textValue(value)
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 20000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec, args && args.board)
        const loaded = await loadTargetBoard(target)
        if (!loaded.ok) return errorValue(loaded.error)
        const board = loaded.board
        if (!board) return { ok: true, empty: true, text: emptyBoardText(target, '草稿板还是空的，没有可量的东西。') }
        const design = board.design || {}
        const task = (args && args.task) || (design.requirements && design.requirements.task) || ''
        const opts = { observable: args && args.observable, target: args && args.target, frame: args && args.frame }

        let probe
        if (task === 'locate') probe = probeLocate(board, opts)
        else if (task === 'structure') probe = probeLoad(board, opts)
        else if (task === 'realize') probe = probeRealization(board, opts)
        else probe = probeMotion(board, opts)

        const blocker = probe && probe.ok && task !== 'realize'
          ? (await import('./measure.js')).firstBreak(board, probe)
          : null

        const lines = []
        lines.push(`量测 rev ${board.rev}${task ? ` · ${TASK_KINDS[task] ? TASK_KINDS[task].label : task}` : ''}`)
        if (task === 'realize') {
          // 现实化：装得进去、动得开、拧得上。
          // 这一段单独走，因为它的返回结构和运动量测完全不同
          // （它报的是「哪一件装不进去」，而不是「走了多少 mm」）。
          lines.push(`现实化：${probe.why}`)
          for (const item of (probe.failures || []).slice(0, 8)) {
            lines.push(` · [${item.code === 'no-mount' ? '没声明装在哪' : item.code === 'assembly-blocked' ? '拆不开' : item.code === 'travel-collision' ? '行程撞了' : '工具伸不进'}] ${item.message}`)
            if (item.hint) lines.push(`   改法：${item.hint}`)
          }
          if (probe.sequence && probe.sequence.assemblyOrder && probe.sequence.assemblyOrder.length) {
            const order = probe.sequence.assemblyOrder
            const head = order.slice(0, 6).join(' → ')
            lines.push(` 装配顺序：${head}${order.length > 6 ? ` → …（共 ${order.length} 步）` : ''}`)
          }
        } else if (!probe || !probe.ok) {
          lines.push(`量不了：${(probe && probe.why) || '没有可量的观测'}`)
        } else {
          const text = measureText(probe) || ''
          if (text) lines.push(text)
          if (probe.quantity === 'locate') {
            lines.push(`定位：${probe.why}`)
            lines.push(` 锁住 ${(probe.locked || []).join('/') || '无'}；还自由 ${(probe.free || []).join('/') || '无'}`)
          } else if (probe.quantity === 'load-path') {
            lines.push(`受力：${probe.why}`)
            for (const route of (probe.routes || []).slice(0, 3)) lines.push(` ${route.source} → ${route.path.join(' → ')}`)
            for (const item of (probe.broken || []).slice(0, 3)) lines.push(` 断：${item.source} 走到 ${item.dangling.join('/') || '断头'} 就没了`)
          } else {
            if (probe.expectedSource === 'derived' || probe.expectedSource === 'derived-assumed') {
              lines.push(` 预期是怎么来的：${probe.expectedWhy}`)
            }
            if (probe.movedParts && probe.movedParts.length) {
              const bits = probe.movedParts.slice(0, 6).map(
                (item) => `${item.id}${item.moved ? ` 走${item.moved}mm` : ''}${item.angle ? ` 转${item.angle}°` : ''}`,
              )
              lines.push(` 动了的：${bits.join('、')}`)
            } else {
              lines.push(' 动了的：没有一件动')
            }
          }
          if (blocker) {
            lines.push(`第一条断的：${blocker.message}`)
            if (blocker.hint) lines.push(` 怎么试：${blocker.hint}`)
          }
        }
        const value = {
          ok: true,
          status: probe && probe.ok ? probe.status : 'insufficient',
          text: lines.join('\n'),
        }
        if (probe && probe.ok) {
          if (probe.expected !== null && probe.expected !== undefined) value.expected = probe.expected
          if (probe.actual !== undefined) value.actual = probe.actual
        }
        if (blocker) value.breakpoint = { code: blocker.code, message: blocker.message, hint: blocker.hint }
        return value
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  // ---- draft_patch：范围化的局部修改 -----------------------------------------
  //
  // 用户说「保留这个，只改这里」时用它。它和 draft 的区别不是「能不能改」，
  // 而是**说了必须保留什么**：
  //   · 提交前先跑一遍不变量比对，改动越界就**在写盘之前**挡下来
  //   · 返回改动前后的差异（哪些件动了、动了多少）
  //   · 合法但没做完的草稿照样能提交，并把未决状态带出来
  //
  // 为什么不直接用 draft：draft 是「随便改」，而这一句用户指令的语义是
  // 「**只**改这里」。用一个显式的入口，模型才不用自己记得去比对。
  ctx.tools.register({
    name: 'draft_patch',
    description: [
      '范围化的局部修改：用户说「保留这个，只改这里」时用。',
      '和 draft 的区别是它会**先比对已认可的不变量**：改动越界就在写盘之前挡下来，',
      '并告诉你哪条认可被碰到了；合法则提交并返回改动前后的差异。',
      '',
      '带 keep（必须保留的决定 id）与 parts（要改的零件）。',
      '如果这一改会让某个证据失效，返回里会列出来——受影响的那几条要重验，其余不用。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['parts'],
      properties: {
        board: BOARD_PARAM_SCHEMA,
        keep: {
          type: 'array',
          items: { type: 'string' },
          description: '必须保留的决定 id。不给就比对**全部** approved 的决定——默认更严格。',
        },
        parts: {
          type: 'array',
          description: '要改的零件（同 draft 的 parts，带 id 就是 patch）。',
          items: { type: 'object', additionalProperties: true },
        },
        links: { type: 'array', description: '要改的关系（同 draft 的 links）。', items: { type: 'object', additionalProperties: true } },
        params: { type: 'object', additionalProperties: { type: ['number', 'string'] }, description: '要改的参数（merge）。' },
        design: DESIGN_INLINE_SCHEMA,
        note: { type: 'string', description: '这一改是为了什么。' },
        dryRun: { type: 'boolean', description: 'true = 只预演不写盘，返回会改什么、会不会破坏不变量。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          rev: { type: 'number' },
          file: { type: 'string' },
          workspace: { type: 'object' },
          committed: { type: 'boolean' },
          diff: { type: 'array' },
          violations: { type: 'array' },
          staleEvidence: { type: 'array' },
          text: { type: 'string' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (!value || value.ok === false) {
          if (value && value.text) return [{ type: 'text', text: String(value.text) }]
          return textValue(value)
        }
        const blocks = [{ type: 'text', text: String(value.text || '') }]
        if (value.image && value.image.attachmentId) blocks.push({ type: 'image', attachment: value.image })
        return blocks
      },
    },
    isConcurrencySafe: () => false,
    timeoutMs: 20000,
    execute: withJsonOutput(async (args, exec) => {
      try {
        const target = await boardOf(exec, args && args.board)
        if (target.invalid) return missingBoardError(target)
        const dir = target.dir
        const startedAt = Date.now()
        return await withBoardLock(dir, async () => {
          const loaded = await loadTargetBoard(target, { forWrite: true })
          if (!loaded.ok) return errorValue(loaded.error)
          const previous = loaded.board
          if ((target.isCross || target.isFile) && !previous) return missingBoardError(target)
          if (!previous) return errorValue({ code: 'DRAFT_EMPTY', message: '这块板还是空的，先用 draft 画出第一版。' })
          const request = { parts: args.parts, links: args.links, params: args.params, design: args.design }
          if (args.note !== undefined) request.note = args.note
          const edited = applyEdits(previous, request)
          if (!edited.ok) return errorValue(edited.error)
          const normalized = normalize(edited.spec, { maxParts: options.maxParts })
          if (!normalized.ok) return errorValue(normalized.error)
          const candidate = normalized.board

          // ---- 越界检查 ---------------------------------------------------
          const keep = Array.isArray(args.keep) && args.keep.length
            ? args.keep.filter((id) => typeof id === 'string')
            : null
          const decisions = (candidate.design && Array.isArray(candidate.design.decisions)
            ? candidate.design.decisions
            : []
          ).filter((item) => item && item.status === 'approved' && (!keep || keep.includes(item.id)))
          const violations = invariantViolations(previous, candidate, decisions, {})

          // 合法但没做完的草稿**可以提交**（显示未决状态），
          // 但**碰了认可过的构型不许提交**——那是用户说了「保留」的东西。
          if (violations.length) {
            const violationText = [
              '这一改会动到已认可的构型，**没有写盘**：',
              ...violations.map((item) => ` · ${item.message}\n   改法：${item.hint}`),
              '',
              '要么改回去，要么在 draft_design 里 revoke 那条认可（只在用户明确说「这里可以改」时做）。',
            ].join('\n')
            return {
              ok: false,
              committed: false,
              violations,
              error: { code: 'DRAFT_INVARIANT', field: 'parts', message: violationText },
              text: violationText,
            }
          }

          const diff = diffBoards(previous, candidate)
          // 哪些证据因为这一改失效了：动过的件在那个目标上、或者关系被拆掉的。
          const touched = new Set(diff.map((item) => item.id))
          const staleEvidence = (candidate.design && Array.isArray(candidate.design.evidence) ? candidate.design.evidence : [])
            .filter((item) => item && touched.has(item.target))
            .map((item) => ({ id: item.id, target: item.target, rev: item.rev, quantity: item.quantity }))

          if (args.dryRun === true) {
            return {
              ok: true,
              committed: false,
              diff,
              staleEvidence,
              text: [
                `预演（没有写盘）：会改 ${diff.length} 件`,
                ...diff.slice(0, 12).map((item) => ` · ${item.text}`),
                staleEvidence.length ? `会让 ${staleEvidence.length} 条证据失效，要重验` : '不影响已有证据',
              ].join('\n'),
            }
          }

          const paths = await ensureDirs(dir)
          const board = candidate
          board.rev = (previous.rev || 0) + 1
          board.updatedAt = new Date().toISOString()
          board.sessionId = target.owner.sessionId || undefined
          noteContributor(board, target.owner, previous)
          board.warnings = edited.warnings.concat(normalized.warnings)
          let pngPath
          let image
          if (board.parts.length) {
            const png = renderPng(board, { width: options.imageWidth, height: Math.round(options.imageWidth * 0.75) })
            const hash = hashOf(png)
            const changed = !previous || previous.pngHash !== hash
            board.pngHash = hash
            pngPath = await writeRender(dir, board.rev, png)
            const attachments = ctx.get('attachments')
            const wantImage = options.inlineImages === 'always' || (options.inlineImages === 'changed' && changed)
            if (wantImage && attachments) {
              try {
                image = await attachments.saveImage({ data: png, mediaType: 'image/png', name: `draft-rev-${board.rev}.png` })
              } catch {
                image = undefined
              }
            }
          } else {
            board.pngHash = previous.pngHash
          }

          // 局部改也是改板：交付文件不跟着刷新，用户手里的文件和会话里就是两回事。
          const saved = await commitBoard(dir, board, exec, previous)
          if (saved.ok === false) return saved
          const { report, step } = computeStepAndReport(board, previous)
          const digest = digestText(board, paths, { previous, report, step })
          await writeDigest(dir, digest)
          const counts = countPartDiff(previous, board)
          // 度量：局部改也是改了板，同样要记。
          // `operationId` 用 patch 自己带的那句话——「保留这个只改这里」的
          // 同一处被反复改，就是返工。
          noteMetrics(dir, board, {
            tool: 'draft_patch',
            previous,
            report,
            step,
            operationId: (args && typeof args.note === 'string' ? args.note.slice(0, 64) : ''),
            added: counts.added,
            updated: counts.updated,
            removed: counts.removed,
            durationMs: Date.now() - startedAt,
          })

          const result = {
            ok: true,
            rev: board.rev,
            committed: true,
            ...saved,
            diff,
            staleEvidence,
            text: [
              `局部修改已提交 rev ${board.rev}（${diff.length} 处变动，认可过的构型都还在）`,
              ...diff.slice(0, 12).map((item) => ` · ${item.text}`),
              staleEvidence.length ? `⚠ ${staleEvidence.length} 条证据失效了，要重验：${staleEvidence.map((item) => item.id).join('、')}` : '',
              '',
              step ? nextStepText(step) : '',
            ]
              .filter(Boolean)
              .join('\n'),
          }
          if (saved.workspace.status === 'candidate') result.text += '\n原稿未动，另存候选 ' + saved.file
          if (image) result.image = image
          if (pngPath) result.files = { json: paths.current, md: paths.digest, png: pngPath }
          return result
        })
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    }),
  })

  // ---- draft_prompt：用户原话（不是要点）-------------------------------
  //
  // 板里 `design.requirements.source.user` 记的是**模型转述的要点**，每条截到 200 字。
  // 那和原话是两回事：转述会漏掉理由（「别超过 200W，去年那台烧过」只剩「200W」），
  // 而且换个会话之后，新任看到的是上一任模型的摘要——同一句话越传越少。
  //
  // 这个工具读的是 `board.prompts`：那一份由**程序自己**从会话日志抄进来
  // （见 prompts.js / syncPrompts），模型碰不到写入面。
  //
  // 只读。它不改板——原话是用户说的，不该由模型编、改、删。
  ctx.tools.register({
    name: 'draft_prompt',
    description: [
      '看用户在这块板上**原话怎么说的**（不是要点、不是摘要）。',
      '',
      '为什么要看原话：`design.requirements.source.user` 里是转述过的要点，',
      '丢掉的往往正是理由——「电机别超过 200W，去年那台烧过」，要点里只剩「200W」。',
      '而理由是后面所有取舍的依据。',
      '',
      '这份东西是**程序从会话日志抄的，不经手模型**：每次调工具时自动追加，',
      '只收用户本人打的字（插件塞进来的环境说明、录屏转写一律不收）。',
      '所以它是能信的——也是「换个会话说接着做」时唯一不会走样的那一份。',
      '',
      '拿不准用户当初到底要什么、或者一条要求找不到依据时，先看这里再动手。',
      // 把上限说出来，模型才知道「一条只有这么多字」是存的限制还是用户就说这么点。
      `超长的一条会截到 ${PROMPT_MAX_CHARS} 字，但会标出原话多长。`,
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: { type: 'number', description: '从最近往前跳过几条（翻页用），默认 0。' },
        limit: { type: 'number', description: '看几条，默认 10。' },
        id: { type: 'string', description: '只看某一条（比如 "seq-42"）。给了它就忽略 from/limit。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'number' },
          prompts: { type: 'array', items: { type: 'object' } },
          text: { type: 'string' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec)
        const board = await readBoard(target.dir)
        if (!board) {
          return {
            ok: true,
            count: 0,
            prompts: [],
            text: '这块板还是空的。用户说过的话会在第一次调 draft 之后开始记。',
          }
        }
        const list = Array.isArray(board.prompts) ? board.prompts : []
        const wanted = args && typeof args.id === 'string' ? args.id.trim() : ''
        if (wanted) {
          const one = list.find((item) => item && item.id === wanted)
          if (!one) {
            return {
              ok: false,
              count: list.length,
              prompts: [],
              error: { code: 'DRAFT_PROMPT', message: `没有 id="${wanted}" 这一条。现有：${list.slice(-8).map((item) => item.id).join('、') || '（一条都没有）'}` },
              text: `没有 id="${wanted}" 这一条。现有 ${list.length} 条。`,
            }
          }
          return { ok: true, count: 1, prompts: [one], text: promptsText([one], {}) }
        }
        const text = promptsText(list, { from: args && args.from, limit: args && args.limit })
        return {
          ok: true,
          count: list.length,
          prompts: list,
          text,
        }
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  // ---- draft_metrics：这套机制到底有没有让模型把机器做出来 --------------------
  //
  // R7 的正题。前六轮都在加「更好的判断」，但判断变好和**交付变好**是两件事：
  // 一个判据可以更严谨，同时让模型多绕三圈。没有度量，优化就没有靶子。
  //
  // 只读：它不改板，也不改记录。记什么由各工具写（见 tools.js 的 noteMetrics）。
  ctx.tools.register({
    name: 'draft_metrics',
    description: [
      '看这套插件到底有没有**帮模型把机器做出来**：可用交付率、错误放行、返工、等待。',
      '',
      '为什么需要它：前几轮一直在加「更好的判断」，但判断更严和交付更好是两件事——',
      '一个判据可以更严谨，同时让模型多绕三圈。没有数就没有靶子，每一版都能说服自己「更对了」。',
      '',
      '四个数都**由程序从操作记录里算**，不靠谁的说法：',
      '- 可用交付率：结清率 1 且没有「证据不足」义务的版本占可评估版本的比例',
      '- 错误放行：某个检查器在 rev N 报通过、之后 rev M 又坏了（那次「通过」放过了真问题）',
      '- 返工：同一个断点连续出现多次（在同一个地方来回改，没真正解决）',
      '- 等待：工单从下单到交回候选的平均墙钟秒数',
      '',
      '没有依据时给「—」并说明为什么，**不给 0**：',
      '「还没定交付等级」和「全都没通过」是两件事，混成 0% 会让人去修一个不存在的问题。',
    ].join('\n'),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        limit: { type: 'number', description: '只看最近多少笔记录，默认全部。' },
      },
    },
    output: draftOutput,
    isConcurrencySafe: () => true,
    timeoutMs: 15000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec)
        const dir = target.dir
        const all = await readOperations(dir)
        const limit = args && Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 0
        const rows = limit ? all.slice(-limit) : all
        const summary = summarizeOperations(rows)
        return {
          ok: true,
          text: metricsText(summary),
          metrics: summary,
          record: { file: path.join(dir, 'metrics.jsonl'), operations: all.length },
        }
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  // ---- draft_animate：让板子动起来，并顺便把「动不起来」的原因报出来 --------------
  ctx.tools.register({
    name: 'draft_animate',
    description:
      '让这块草稿板按传动关系动起来：从动力源（电机/有 spin 的件）沿同轴、啮合、蜗杆副、带链把转速推下去，算出每一件转多快、转向如何、多久到稳态、会不会堵转。同时报告「谁没被带起来」——那通常就是链路断开的地方（关系没声明、中心距差一点、装配摆错）。只读，不改板。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        motor: { type: 'string', description: '动力源零件 id；不给就自动挑（名字里有「电机/马达/伺服」的 > 写了 spin 的 > 最大的圆柱件）。' },
        rpm: { type: 'number', description: '电机空载转速 rpm；不给用主动件上的 spin，再不给 3000。' },
        power: { type: 'number', description: '电机功率 W，用来估堵转转矩（默认 400）。给了 torque 就不看它。' },
        torque: { type: 'number', description: '堵转转矩 N·m，直接指定，覆盖功率估算。' },
        load: { type: 'number', description: '执行机构阻力矩 N·m（默认 0.6，切竹子的量级）。调大看会不会堵转。会按传动比折算到电机轴——减速比越大越抗负载。' },
        loadAt: { type: 'string', description: '负载挂在哪个零件上；不给就取被带动的回转件里最慢的那一个（执行机构）。' },
        friction: { type: 'number', description: '常数摩擦 N·m，影响起步与自锁判断；不给按轴承数量估。' },
        duration: { type: 'number', description: '仿真时长 s，默认 3。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          rpm: { type: 'number' },
          moving: { type: 'number' },
          still: { type: 'number' },
          drives: { type: 'array', items: { type: 'object' } },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15000,
    async execute(args, exec) {
      try {
        const target = await boardOf(exec, args && args.board)
        const loaded = await loadTargetBoard(target)
        if (!loaded.ok) return errorValue(loaded.error)
        const board = loaded.board
        if (!board) return { ok: true, text: '草稿板还是空的，没什么可动的。' }
        const report = inspectBoard(board)
        const sim = simulate(board, {
          motor: args && args.motor,
          rpm: args && args.rpm,
          power: args && args.power,
          torque: args && args.torque,
          load: args && args.load,
          loadAt: args && args.loadAt,
          friction: args && args.friction,
          duration: args && args.duration,
        })
        const byId = new Map((board.parts || []).map((part) => [part.id, part]))
        const name = (id) => {
          const part = byId.get(id)
          return part ? part.label || part.id : id
        }
        const lines = []
        lines.push(`仿真 rev ${board.rev}`)
        if (!sim.motor) {
          lines.push('没认出动力源：给主动件写 spin，或者调 draft 把它标成电机（label 里写「电机/马达/伺服」）。')
        } else {
          lines.push(`动力源：${sim.motor.label}（${sim.motor.id}）${sim.motor.rpm}rpm，堵转 ${sim.model.stallTorque} N·m`)
          lines.push(
            `稳态 ${sim.result.rpm}rpm${
              sim.result.settleSeed !== null ? `，${sim.result.settleSeed}s 到位` : ''
            }（负载 ${sim.model.load} N·m，等效惯量 ${sim.model.inertia} kg·m²）`,
          )
          if (sim.result.stalled) {
            lines.push('⚠ 堵转：电机给的力矩顶不动这份负载。加大功率，或者把 load 调小。')
          }
        }

        // 会动的：按级排列，一眼看出减了几级。
        const moving = sim.speeds.filter((item) => Math.abs(item.rpm) > 1e-6)
        if (moving.length) {
          lines.push(`会动的 ${moving.length} 件：`)
          for (const item of moving.slice(0, 24)) {
            lines.push(` ${item.id} ${item.label} ${Math.abs(item.rpm)}rpm ${item.rpm >= 0 ? '正' : '反'}（i=${item.ratio}，第${item.stage}级）`)
          }
          if (moving.length > 24) lines.push(` …另有 ${moving.length - 24} 件`)
        } else {
          lines.push('没有一件转得起来：传动链在动力源这里就断了。')
        }

        // 没动的：这不是「安静」，是断链的证据。
        if (sim.unreached.length) {
          const names = sim.unreached.slice(0, 12).map((id) => `${id} ${name(id)}`)
          lines.push(
            `没被带动的 ${sim.unreached.length} 件：${names.join('、')}${sim.unreached.length > 12 ? ' …' : ''}`,
          )
          lines.push(' 这些件和动力源之间没有认得出的传动关系——要么没写 links，要么摆得差了那么一点。')
        }

        // 认出来却对不上的：这是「摆错了」，比「没认出来」有价值得多。
        if (sim.suspects.length) {
          lines.push(`看着是传动副、却咬不上 ${sim.suspects.length} 处：`)
          for (const suspect of sim.suspects) lines.push(` ${suspect.message}`)
        }

        // 传动边：说清楚每条边是「声明的」还是「从几何认出来的」，别让人以为都是真的。
        const guessed = sim.edges.filter((edge) => !edge.declared)
        if (guessed.length) {
          lines.push(
            `传动关系 ${sim.edges.length} 条（其中 ${guessed.length} 条是从几何认出来的，没写 links）：`,
          )
          for (const edge of guessed.slice(0, 10)) {
            lines.push(` ${edge.from}→${edge.to} [${edge.kind}] ×${edge.ratio} — ${edge.why}`)
          }
          if (guessed.length > 10) lines.push(` …另有 ${guessed.length - 10} 条`)
          lines.push(' 要让它成为明确的设计意图，在 links 里补上这些关系。')
        }

        const locked = sim.lockers.filter((item) => item.locking)
        if (locked.length) {
          lines.push(
            `自锁：${locked.map((item) => `${item.label}（导程角 ${Math.round(item.gamma)}° < 摩擦角 ${Math.round(item.rho)}°）`).join('、')}`,
          )
        }

        const broken = report.counts.mesh || 0
        if (broken) lines.push(`检查另报 ${broken} 处「看着是传动副却咬不上」，调 draft_check 看逐条改法。`)

        return {
          ok: true,
          rpm: sim.result.rpm,
          moving: moving.length,
          still: sim.unreached.length,
          drives: sim.edges.slice(0, 40),
          text: lines.join('\n'),
        }
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })

  ctx.tools.register({
    name: 'draft_mech',
    description:
      '常用机构目录：每种机构的一句话描述、在 draft 里的画法、关键参数与传动比。不确定某个机构怎么画就先调它；给 name 只返回那一种。不改变草稿板。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', description: '机构名或 shape，如「带传动」「齿轮传动」「gear」；不给就列全部。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
      render(args, value) {
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 8000,
    execute: withJsonOutput(async (args) => {
      return { ok: true, text: catalogText(args && args.name) }
    }),
  })

  ctx.tools.register({
    name: 'draft_check',
    description: [
      '检查这块板装得对不对，只读不改板：穿模（两件没声明关系的零件撞在一起）、',
      '缺内孔（齿轮/轴承套在轴上却没给中心孔）、摆放角度（轴类零件的轴偏了）、',
      '传动的两根轴不平行（带/链要求平行）、该贴的没贴住。',
      '轴穿过孔、镶套压配、齿轮啮合这些正常配合不会被报成穿模。摘要里那一行「检查：」是简版。',
    ].join(''),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        rev: { type: 'number', description: '检查哪一版；不给就是最新一版。' },
        code: {
          type: 'string',
          enum: ['all', 'clash', 'bore', 'buried', 'fitlike', 'tilt', 'axis', 'fit', 'drive', 'mesh'],
          description:
            '只看某一类：穿模 / 缺内孔 / 埋进实体 / 配合 / 角度 / 轴 / 贴合 / 传动 / 咬不上。默认全看。',
        },
        limit: { type: 'number', description: '每段最多列几条（默认 20，最多 200）。多了会折叠成「另有 N 处」。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          rev: { type: 'number' },
          clean: { type: 'boolean' },
          counts: { type: 'object' },
          text: { type: 'string' },
          empty: { type: 'boolean' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (value && value.ok === false) return textValue(value)
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 15000,
    execute: withJsonOutput(async (args, exec) => {
      try {
        const target = await boardOf(exec, args && args.board)
        const wanted = args && Number.isInteger(args.rev) && args.rev > 0 ? args.rev : 0
        const loaded = await loadTargetBoard(target, { wantedRev: wanted })
        if (!loaded.ok) return errorValue(loaded.error)
        const board = loaded.board
        if (!board) return { ok: true, empty: true, text: '草稿板还是空的，没什么可查的。' }
        const report = inspectBoard(board)
        const only = args && typeof args.code === 'string' ? args.code : 'all'
        const issues = only === 'all' ? report.issues : report.issues.filter((issue) => issue.code === only)
        const limit = args && Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 20
        const lines = []
        // 「有多少对数根本没判」——这一句必须说，而且要在最前面。
        //
        // 实测 rev71 那块板：跳过 345 对两边都没建模的零件以后，问题从 218 条
        // 掉到 141 条，看着进步很大。可如果不报这个数，读者只会以为
        // 「剩下的就是全部问题」，而真正的情况是**还有 345 对没有几何可比**。
        // 一个更好看的数如果没解释它是怎么来的，它就比原来的数更误导。
        const unjudged = report.counts.unjudged || 0
        if (unjudged > 0) {
          lines.push(`未建模件：有 ${unjudged} 对两边都还没建模，没判——它们的尺寸是估的，比较没有意义。`)
        }
        if (!report.issues.length) {
          lines.push(`没查出问题：${report.counts.parts} 件，没穿模、角度都正、传动的轴都对得上、该贴的都贴住了。`)
          if (unjudged > 0) lines.push('（上面那句只对「已建模的件」成立。）')
        } else if (!issues.length) {
          lines.push(`这一类没查出问题（这块板另有 ${report.issues.length} 条别的检查项）。`)
        } else {
          // 分两段说：先「要动手改的」，再「还没细化的」。
          // 混在一起列的时候，一条断链会排在两百条穿模下面，等于白查。
          const errors = issues.filter((issue) => issue.level === 'error')
          const soft = issues.filter((issue) => issue.level !== 'error')
          const tagOf = (issue) =>
            ({
              clash: '穿模',
              bore: '缺内孔',
              buried: '埋进实体',
              fitlike: '配合',
              tilt: '角度',
              axis: '轴',
              fit: '贴合',
              drive: '传动',
              mesh: '咬不上',
              // `reach` 以前没有映射，于是这几条在中文摘要里直接显示英文「reach」。
              // 实测 92 件 / 30 件两块板的全部问题恰好都是这一类。
              reach: '够不着',
            })[issue.code] || issue.code
          const dump = (list, title) => {
            if (!list.length) return
            lines.push(`${title} ${list.length} 处：`)
            for (const issue of list.slice(0, limit)) {
              // 「未定」= 这一条是在**还没建模**的件上量的。仍然要说，
              // 但必须一眼看得出来它跟「实件之间量出来的」不是一回事。
              const provisional = Array.isArray(issue.provisional) && issue.provisional.length
                ? `（未定：${issue.provisional.join('、')} 还没建模）`
                : ''
              lines.push(` ${tagOf(issue)} · ${issue.message}${provisional}`)
              if (issue.hint) lines.push(`   改法：${issue.hint}`)
            }
            if (list.length > limit) lines.push(` …另有 ${list.length - limit} 处，调 limit 参数看更多`)
          }
          dump(errors, '要改的')
          dump(soft, '待细化的')
          // ---- 重复的穿模：归族 -------------------------------
          //
          // 一块 164 件的四重对称机器有 177 处穿模，但只来自几十类重复搭配。
          // 一条一条报，用户看到的是 177 件事；按族报，看到的是可数的几十件，
          // 其中一部分还能一句话声明掉。这不是「少报」，是把同一件事说一次。
          //
          // 只在穿模多到读不动时才追加（>= 12 处），否则正常列表就够了。
          const families = Array.isArray(report.families) ? report.families : []
          const clashFamilies = families.filter((family) => family.codes.includes('clash'))
          if (only === 'all' && report.counts.clash >= 12 && clashFamilies.length) {
            const covered = clashFamilies.reduce((sum, family) => sum + family.count, 0)
            lines.push('')
            lines.push(`穿模归族：${report.counts.clash} 处来自 ${clashFamilies.length} 类重复搭配（覆盖 ${covered} 处）——按族看，别按条看`)
            const shown = clashFamilies.slice(0, Math.min(limit, 12))
            for (const family of shown) {
              const head = `${family.a.name}（${family.a.shape}）× ${family.b.name}（${family.b.shape}）`
              lines.push(` ${family.count} 处 · ${head} · 深 ${family.minDepth}~${family.maxDepth}mm · 工位 ${family.stations.join('/') || '—'}`)
              if (family.suggest) {
                lines.push(`   一句话声明：links 里加 ${JSON.stringify(family.suggest)}`)
              } else if (family.why && family.why.length) {
                lines.push(`   不建议声明：${family.why[0]}`)
              }
            }
            if (clashFamilies.length > shown.length) lines.push(` …另有 ${clashFamilies.length - shown.length} 类，调 limit 参数看更多`)
            const decl = clashFamilies.filter((family) => family.suggest).length
            if (decl) lines.push(`其中 ${decl} 类可以一句话声明掉（batch），其余 ${clashFamilies.length - decl} 类要挪零件或补特征。`)
          }
        }
        const counts = { ...report.counts }
        return {
          ok: true,
          rev: board.rev,
          clean: report.issues.length === 0,
          counts,
          text: [`检查 rev ${board.rev}`].concat(lines).join('\n'),
        }
      } catch (error) {
        return errorValue({ code: 'DRAFT_IO', message: error instanceof Error ? error.message : String(error) })
      }
    }),
  })

  // 与几何导出分开。校验和落盘使用同一次读取，不重建快照，也不继承源板的写入绑定。
  const branchSnapshot = async (args, exec) => {
    const fail = (field, message) => errorValue({ code: 'DRAFT_EXPORT', field, message })
    if (typeof args.board !== 'string' || !/\.draftboard$/i.test(args.board.trim())) {
      return fail('board', '分支需要已有的 .draftboard 文件路径。')
    }
    const source = await boardOf(exec, args.board)
    if (!source.isFile) return fail('board', '与逻辑板同名，请用 ./ 前缀明确指定源文件。')
    if (args.solidworks) return fail('solidworks', 'solidworks:true 只跟 step 一起用。')
    const name = typeof args.name === 'string' ? args.name.trim().replace(/\.draftboard$/i, '') : ''
    if (!name || /[\\/:]|[. ]$/.test(name)) return fail('name', '请给新板文件名，目录另填 dir。')
    const dir = (typeof args.dir === 'string' && args.dir.trim()) || 'drafts/exports'
    const workdir = !path.isAbsolute(dir) && exec?.agent && ctx.get?.('workingDirectory')
    const cwd = workdir?.ensure ? await workdir.ensure(exec.agent) : process.cwd()
    const file = path.resolve(cwd, dir, name + '.draftboard')
    if (file === source.sourceFile) return fail('name', '目标与源文件相同，拒绝覆盖 ' + file)

    const loaded = await loadTargetBoard(source, { snapshot: true })
    if (!loaded.ok) return errorValue(loaded.error)
    const { board, bytes } = loaded
    if (!Number.isSafeInteger(board.rev) || board.rev < 0) return fail('board', '源板版本号无效。')
    const validated = normalize(board, { allowEmpty: true })
    if (!validated.ok) return errorValue(validated.error)
    const ids = new Set(board.parts.map(part => part.id))
    const hasPart = endpoint => ids.has(String(endpoint ?? '').split('/')[0])
    if (board.links.some(link => !hasPart(link?.a) || !hasPart(link?.b))) {
      return fail('board', '源板连接引用了不存在的零件。')
    }

    const conflict = () => fail('name', '目标文件已存在，拒绝覆盖 ' + file)
    if (existsSync(file)) return conflict()
    try {
      // previous=null 用独占硬链接发布临时文件，即使并发创建也不会替换已有目标。
      commitFile(file, null, bytes)
    } catch (err) {
      if (err.code === 'EEXIST' || existsSync(file)) return conflict()
      throw err
    }
    return {
      ok: true, format: 'draftboard', file, rev: board.rev, parts: board.parts.length, bytes: bytes.length,
      text: '已分支 rev ' + board.rev + '（' + board.parts.length + ' 件）。后续请指定 board=' + JSON.stringify(file),
    }
  }

  /**
   * 导出：草稿 → 能给 CAD 用的文件。
   *
   * 落盘策略和 .draftboard 一样：写进用户工作区的 `drafts/exports/`，
   * 文件名跟板标题走。导出是**只读**操作——不改板、不加版本号。
   */
  ctx.tools.register({
    name: 'draft_export',
    description: EXPORT_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        board: BOARD_PARAM_SCHEMA,
        format: {
          type: 'string',
          enum: [...EXPORT_KEYS, 'draftboard'],
          description:
            'step（默认，装配+颜色，SolidWorks/NX/Creo 读）、obj（按件分段+材质色，附 .mtl）、'
            + '3mf（打印用，一件一个 object，无颜色）、ply（带顶点色）、stl（三角汤，只有形状）、draftboard（完整分支，需源文件和新 name，拒绝覆盖）。',
        },
        dir: { type: 'string', description: '导出目录，draftboard 相对会话工作目录解析。默认工作区 drafts/exports/。' },
        name: { type: 'string', description: '文件名。分支必填，省略 format 时用 .draftboard 后缀指定分支。几何格式不带扩展名，默认按板标题起。' },
        colors: { type: 'boolean', description: 'step 是否带零件颜色，默认 true。' },
        solidworks: {
          type: 'boolean',
          description:
            '只跟 step 一起用。true = 导完后把这份 STEP 导进正在运行的 SolidWorks，读回构件数/实体数，'
            + '存成原生 .sldasm（零件落在同目录）。SolidWorks 没开着时不报错，只回一句「没开着」。',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          format: { type: 'string' },
          file: { type: 'string' },
          bytes: { type: 'number' },
          parts: { type: 'number' },
          rev: { type: 'number' },
          skipped: { type: 'number' },
          triangles: { type: 'number' },
          volume: { type: 'number' },
          solidworks: { type: 'object' },
          text: { type: 'string' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (value?.ok === false) return textValue(value)
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => false,
    // 导进 SolidWorks 要看它吃多大文件（164 件约 60 MB），给足时间；纯导出用不了这么多。
    timeoutMs: 300000,
    execute: withJsonOutput(async (args, exec) => {
      try {
        // 冷恢复的旧线程可能保留原 format 枚举。仅在调用者省略格式且明确给出快照后缀时推断。
        const requested = typeof args?.format === 'string' ? args.format.trim().toLowerCase() : ''
        const byExtension = args?.format === undefined
          && typeof args?.board === 'string' && /\.draftboard$/i.test(args.board.trim())
          && typeof args?.name === 'string' && /\.draftboard$/i.test(args.name.trim())
        if (requested === 'draftboard' || byExtension) return await branchSnapshot(args, exec)
        const format = requested || 'step'
        const target = await boardOf(exec, args && args.board)
        const loaded = await loadTargetBoard(target)
        if (!loaded.ok) return errorValue(loaded.error)
        const board = loaded.board
        if (!board) return errorValue({ code: 'DRAFT_EMPTY', message: '这块板还是空的，没东西可导出。' })
        const spec = EXPORT_FORMATS.find((entry) => entry.key === format)
        if (!spec) {
          return errorValue({
            code: 'DRAFT_EXPORT',
            message: `不支持的格式「${format}」。可选：${EXPORT_FORMATS.map((entry) => `${entry.key}（${entry.label}）`).join('、')}`,
          })
        }

        let outDir = typeof args.dir === 'string' && args.dir.trim() ? path.resolve(args.dir.trim()) : ''
        if (!outDir) {
          const workdir = ctx.get('workingDirectory')
          const cwd =
            workdir && typeof workdir.ensure === 'function' && exec && exec.agent
              ? await workdir.ensure(exec.agent).catch(() => '')
              : ''
          outDir = path.join(cwd || target.dir, 'drafts', 'exports')
        }
        await fs.mkdir(outDir, { recursive: true })
        const base = (typeof args.name === 'string' && args.name.trim() ? args.name.trim() : draftSlug(board.title)) || 'draft'
        const file = path.join(outDir, `${base}.${spec.ext}`)

        const report = exportBoard(board, format, { colors: !(args && args.colors === false) })
        await fs.writeFile(file, report.data)
        // OBJ 必须连着 .mtl：只写 .obj 不写 .mtl，打开就是一片默认灰，而且多数软件不报错。
        let extraFile = ''
        if (report.extra) {
          extraFile = path.join(outDir, `${base}.${report.extra.ext}`)
          await fs.writeFile(extraFile, report.extra.data)
        }
        const bytes = report.data.length || report.data.byteLength || 0
        // SW 装配体是加码：成了多一个 .sldasm，不成也只是少一步——STEP 已经在盘上了。
        let sw = null
        if (args && args.solidworks) {
          if (format !== 'step') {
            return errorValue({ code: 'DRAFT_EXPORT', message: 'solidworks:true 只跟 step 一起用：SolidWorks 导的是 STEP。' })
          }
          sw = await importToSolidWorks(file, outDir)
        }
        return {
          ok: true,
          format,
          file,
          ...(extraFile ? { extra: extraFile } : {}),
          bytes,
          parts: report.parts,
          skipped: report.skipped,
          triangles: report.triangles,
          volume: report.volume,
          ...(sw ? { solidworks: sw } : {}),
          text: [
            `导出 rev ${board.rev} → ${spec.label}（.${spec.ext}）`,
            ` 文件：${file}（${(bytes / 1024).toFixed(0)} KB）`,
            extraFile ? ` 配套：${extraFile}（材质色，缺了它打开是一片默认灰）` : '',
            ` 零件：${report.parts} 件${report.skipped ? `（跳过 ${report.skipped} 件空几何）` : ''} · 三角面 ${report.triangles}`,
            report.volume ? ` 实体体积合计 ${(report.volume / 1000).toFixed(1)} cm³（为正说明面都朝外，是能当实体用的网格）` : '',
            // 精确 BREP 那本账。**必须报出来**：双线性面片在曲面上是近似，
            // 用户有权知道哪几件不是精确的、偏差多少。
            report.brep
              ? report.brep.tessellated === 0
                ? ` 几何：${report.brep.precise} 件全部是**精确 BREP 实体**（真曲面，SolidWorks 当实体读）` +
                  `，共 ${report.brep.solids} 个实体` +
                  (report.brep.curved
                    ? `；其中 ${report.brep.curved} 个曲面用双线性面片，最大偏差 ${report.brep.deviation.toFixed(3)} mm`
                    : '，无近似')
                : ` 几何：${report.brep.precise} 件精确 BREP，${report.brep.tessellated} 件退回面片（网格不闭合，写 BREP 会得到坏实体）`
              : '',
            ` ${spec.note}。`,
            spec.colored ? '' : ' 这个格式**没有颜色**：颜色只存在草稿里，导出后统一成默认色——要带颜色用 step / obj / ply。',
            format === 'step'
              ? ' 读法：SolidWorks「打开」直接选 .step，或加 solidworks:true 让我导进去并存成 .sldasm；导入后是**实体**，但没有特征树——要改尺寸回草稿改。'
              : '',
            solidWorksText(sw),
          ]
            .filter(Boolean)
            .join('\n'),
        }
      } catch (error) {
        return errorValue({ code: 'DRAFT_EXPORT', message: error instanceof Error ? error.message : String(error) })
      }
    }),
  })

  /**
   * 导入：一个 3D 文件 → 草稿零件。
   *
   * 只读：**不写板**。返回零件和它们的包围盒，让模型先看一眼
   * （件数对不对、尺寸是不是毫米、朝向是不是躺着），确认了再拼进 board.parts。
   * 直接写板的风险很具体：一个 inch 的模型按毫米读进来会大 25.4 倍，
   * 如果它已经进了板，你得回滚一整版才能改对。
   */
  ctx.tools.register({
    name: 'draft_import',
    description: IMPORT_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string', description: '3D 文件路径（.stl / .obj / .glb / .gltf / .3mf / .ply）。' },
        scale: {
          type: 'number',
          description:
            '整体缩放系数，默认 1。文件单位不是毫米时用它：inch → 25.4，cm → 10，m → 1000。'
            + '拿不准就先按 1 读一遍看包围盒。',
        },
        at: { type: 'array', items: { type: 'number' }, description: '摆到哪（三坐标）；不给就按包围盒居中到原点。' },
        color: { type: 'string', description: '统一上色（如 "#4aa3df"）；不给就保留文件里的颜色，没有就用默认灰。' },
        role: { type: 'string', enum: ROLE_KEYS, description: '归到哪一层（shell/fix/drive/act）；不给按形状猜。' },
        limit: { type: 'number', description: '最多读回多少件（多的丢掉并说明），默认 200。' },
      },
      required: ['file'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          format: { type: 'string' },
          file: { type: 'string' },
          parts: { type: 'array' },
          count: { type: 'number' },
          triangles: { type: 'number' },
          bounds: { type: 'object' },
          notes: { type: 'array', items: { type: 'string' } },
          text: { type: 'string' },
          error: { type: 'object' },
        },
      },
      render(args, value) {
        if (value?.ok === false) return textValue(value)
        return [{ type: 'text', text: String((value && value.text) || '') }]
      },
    },
    isConcurrencySafe: () => true,
    timeoutMs: 60000,
    async execute(args) {
      try {
        const file = typeof args.file === 'string' ? args.file.trim() : ''
        if (!file) return errorValue({ code: 'DRAFT_IMPORT', message: '要给一个 file 路径。' })
        if (/\.draftboard$/i.test(file)) {
          return errorValue({ code: 'DRAFT_IMPORT', field: 'file', message: `草稿快照请用 draft_peek(${JSON.stringify({ board: file, show_image: false })}) 只读打开。draft_import 仅解码网格。` })
        }
        const resolved = path.resolve(file)
        let bytes
        try {
          bytes = await fs.readFile(resolved)
        } catch (error) {
          return errorValue({
            code: 'DRAFT_IMPORT',
            message: `读不到 ${resolved}：${error && error.code === 'ENOENT' ? '文件不存在' : error && error.message ? error.message : String(error)}`,
          })
        }

        const decoded = await decodeMeshFile(new Uint8Array(bytes), path.basename(resolved))
        if (!decoded.ok) return errorValue({ code: 'DRAFT_IMPORT', message: decoded.error })

        const scale = Number.isFinite(args.scale) && args.scale > 0 ? args.scale : 1
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? args.limit : 200
        const list = decoded.model.parts.slice(0, limit)
        const dropped = decoded.model.parts.length - list.length

        // 量总包围盒：模型得知道这东西有多大、是不是毫米。这个数比「读成功了」有用得多。
        let minX = Infinity, minY = Infinity, minZ = Infinity
        let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity
        for (const part of list) {
          for (const v of part.verts) {
            const x = v[0] * scale
            const y = v[1] * scale
            const z = v[2] * scale
            if (x < minX) minX = x; if (x > maxX) maxX = x
            if (y < minY) minY = y; if (y > maxY) maxY = y
            if (z < minZ) minZ = z; if (z > maxZ) maxZ = z
          }
        }
        const size = [maxX - minX, maxY - minY, maxZ - minZ]

        const parts = list.map((part, index) => {
          // 每件重新居中：外部文件常有自己的一套原点，直接拿它的坐标当 at 会整体偏出去。
          // 这里把坐标平移到以自身包围盒中心为原点，at 再补回那个中心 —— 和草稿里
          // 所有别的零件语义一致（at = 中心），摆放/贴合/干涉才都成立。
          let pMinX = Infinity, pMinY = Infinity, pMinZ = Infinity
          let pMaxX = -Infinity, pMaxY = -Infinity, pMaxZ = -Infinity
          for (const v of part.verts) {
            if (v[0] < pMinX) pMinX = v[0]; if (v[0] > pMaxX) pMaxX = v[0]
            if (v[1] < pMinY) pMinY = v[1]; if (v[1] > pMaxY) pMaxY = v[1]
            if (v[2] < pMinZ) pMinZ = v[2]; if (v[2] > pMaxZ) pMaxZ = v[2]
          }
          const cx = (pMinX + pMaxX) / 2
          const cy = (pMinY + pMaxY) / 2
          const cz = (pMinZ + pMaxZ) / 2
          const near = (value) => Math.round(value * 1000) / 1000
          return {
            id: `imported${index + 1}`,
            label: String(part.label || part.id || `导入件 ${index + 1}`).slice(0, 40),
            shape: 'mesh',
            mesh: {
              verts: part.verts.map((v) => [near((v[0] - cx) * scale), near((v[1] - cy) * scale), near((v[2] - cz) * scale)]),
              faces: part.faces.map((face) => ({ indices: face.indices })),
            },
            // at 就是这一件在板上的位置 = 它自己的中心。
            //   - 用户给了 at 就用用户的（这时是「把文件整体摆到这里」）
            //   - 没给就保持文件里原来的位置（缩放过），这样多件文件的相对关系不变。
            //     注意**不能**用 cx*scale 当 at：mesh 已经平移到以 0 为原点了，
            //     再给 cx*scale 就等于把中心算了两次，整件会偏出去一倍距离。
            at: Array.isArray(args.at) && args.at.length >= 3
              ? [args.at[0], args.at[1], args.at[2]]
              : [near(cx * scale), near(cy * scale), near(cz * scale)],
            color: typeof args.color === 'string' && args.color.trim() ? args.color.trim() : part.color,
            role: args.role,
          }
        })

        return {
          ok: true,
          format: decoded.format,
          file: resolved,
          parts,
          count: parts.length,
          triangles: decoded.model.triangles,
          bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], size },
          notes: decoded.model.notes || [],
          text: [
            `读了 ${path.basename(resolved)}（${decoded.format.toUpperCase()}）→ ${parts.length} 件${dropped ? `（超过 ${limit} 件，丢了 ${dropped} 件）` : ''}`,
            ` 三角面 ${decoded.model.triangles} · 包围盒 ${size.map((v) => Math.round(v)).join(' × ')} mm`,
            ` 已平移到以各自中心为原点，at 就是各自的中心（和草稿里别的零件一致）`,
            scale !== 1 ? ` 缩放 ×${scale}` : '',
            decoded.model.notes && decoded.model.notes.length ? ` 读取时的说明：${decoded.model.notes.join('；')}` : '',
            ` 尺寸看着不对就用 scale 重读（inch → 25.4，cm → 10）。`,
            ' 确认后把这些 parts 拼进 draft 的 parts（或 append），它们就是普通零件，能摆能查能导出。',
          ]
            .filter(Boolean)
            .join('\n'),
        }
      } catch (error) {
        return errorValue({ code: 'DRAFT_IMPORT', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
