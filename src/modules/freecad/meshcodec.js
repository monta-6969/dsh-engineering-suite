// __MESH_CODEC_START__
/*
 * 网格编解码：STL / OBJ / GLB / glTF / 3MF / PLY 的读与写。
 *
 * 这份文件由 node src/bundle.mjs 从 meshio.js + glb.js 合并生成，不要手改。
 *
 * 为什么不拆成两个模块：client.js / worker.js 里的 core 是**同一作用域**的普通脚本，
 * 没有 import 可用（build.mjs 会把 ESM 语法剥掉再拼进去）。
 * 所以这几个纯函数模块必须在构建时先并成一份，再整体注入。
 *
 * 这里只允许纯 JS：不碰 node 内置、不碰 window/document、不用 Buffer。
 * 同一个文件要同时在 Host（node）、浏览器主线程、渲染 Worker 里跑。
 */

// ---------------------------------------------------------------------------
// 来自 meshio.js
// ---------------------------------------------------------------------------
/**
 * STL / OBJ 的读写与格式嗅探 —— 这个插件里唯一一处「网格文件」的出入口。
 *
 * 为什么单独一个文件、而且**一个 import 都没有**：
 *   同一份代码要在两边跑——host 侧（Node 24，读写磁盘）和浏览器侧（把拖进来的
 *   ArrayBuffer 直接解析）。只要掺进 node:fs / node:path / Buffer 里的任何一样，
 *   浏览器那边就整体打包不过；反过来只用 Uint8Array / DataView / TextEncoder /
 *   TextDecoder，两边都是标准件，一份源码两头跑。
 *   调用方从 Node 传进来的是 Buffer —— 它本来就是 Uint8Array 的子类，所以这里一律
 *   按 Uint8Array 收，不写类型分支。
 *
 * 关于法线：**不信文件里写的，一律用顶点叉积重算**。
 *   二进制 STL 的 12 字节法线字段被 0 填充是家常便饭（Rhino 和老版 SolidWorks 的
 *   导出器都这么干过），照抄的结果是渲染全黑、下游按退化面丢掉。真正可信的只有三个
 *   顶点本身，法线永远能由它推出来，那就推。
 *
 * 关于顶点焊接：**只认完全相等的坐标，不留容差**。
 *   二进制 STL 的顶点是同一个 float32 被复制了三遍（立方体的一个角在 6 个三角面里
 *   出现 6 次，字节一模一样），所以精确比较就够把角点合成一颗。反过来，一旦引入
 *   「1e-6 以内算同一点」，两个本来分开的薄壁面会被捏到一起，模型直接穿孔。
 */

/** 认得出的网格扩展名（小写）。step / stp 只做「认得出来」用——它们不是三角网格，本文件不处理。 */
const MESH_EXTENSIONS = ['.stl', '.obj', '.glb', '.gltf', '.ply', '.3mf', '.step', '.stp']

/** 草稿板里零件的默认灰蓝，和 core.js 里的缺省色一致，免得同一个零件在两处长得不一样。 */
const MESH_DEFAULT_COLOR = '#9aa7b4'

/** 嗅探时最多往后看这么多字节：够覆盖 STL/OBJ/glTF 的头部，也不会为一个大文件解出整份文本。 */
const SNIFF_WINDOW = 65536

/**
 * 编码器 / 解码器**懒建**，不在模块顶层 new。
 *
 * 这不是洁癖：这份代码会被 build.mjs 拼进渲染 Worker，而 Worker 的加载是**同步求值**
 * 整个脚本。TextEncoder 在某些运行环境里缺失或要等 polyfill（老 WebView、
 * 以及测试里那个只给了 self/setTimeout 的沙箱），模块顶层一 new 就当场 ReferenceError，
 * 于是「整个 Worker 起不来」——连一行渲染都跑不了，哪怕根本没人要读网格文件。
 * 放到第一次真正用的时候，代价是三个函数的 is-initialized 判断，收益是坏环境里还能画图。
 */
let encoderCache = null
let decoderCache = null

function encoder() {
  if (!encoderCache) encoderCache = new TextEncoder()
  return encoderCache
}

// 不带 fatal：真实文件里混进一个坏字节（比如 latin1 写的零件名）不该让整份模型读不出来。
// BOM 默认会被吃掉（ignoreBOM 为 false），所以下面不再手动处理开头的 U+FEFF。
function decoder() {
  if (!decoderCache) decoderCache = new TextDecoder('utf-8', { fatal: false })
  return decoderCache
}

// ---------------------------------------------------------------------------
// 字节 / 文本的底层小工具
// ---------------------------------------------------------------------------

/** 把调用方给的任意「字节状」输入收成 Uint8Array。 */
function toBytes(input) {
  if (input instanceof Uint8Array) return input // Buffer 走这条：子类实例，无需转换
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
  if (typeof input === 'string') return encoder().encode(input)
  return new Uint8Array(0)
}

/**
 * DataView 必须带上 byteOffset / byteLength。
 * Node 的 Buffer 是 8 KiB 池子里切出来的一段视图：直接 new DataView(buffer.buffer) 会从
 * 池子的第 0 字节开始读，读出来的是别人剩下的字节——而且「有时候还恰好是对的」，
 * 这种坑最难查。三参数版本两头都不会错。
 */
function meshioViewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** 取一段字节当 UTF-8 文本。截断处的半个字符会变成 U+FFFD，不影响后面的正则。 */
function decodeText(bytes, start, end) {
  const from = start === undefined ? 0 : Math.max(0, start)
  const to = end === undefined ? bytes.byteLength : Math.min(bytes.byteLength, end)
  return from >= to ? '' : decoder().decode(bytes.subarray(from, to))
}

function textBytes(text) {
  return encoder().encode(text)
}

/** 跳过开头的 UTF-8 BOM 和空白，返回第一个「内容字节」的下标。 */
function skipPreamble(bytes) {
  let at = 0
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) at = 3
  while (at < bytes.byteLength) {
    const code = bytes[at]
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0b && code !== 0x0c) break
    at += 1
  }
  return at
}

/**
 * 从头比对一段 ASCII，大小写不敏感（STL 的 `solid` / `SOLID` 都有人写）。
 * 两边都要降到小写：只降输入、不降模式串的话，`glTF` 这种本身带大写的魔数永远匹配不上
 * （对比时 'T' 已经变成 't'，而模式串里还是 'T'）——这个错静悄悄地只影响 GLB。
 */
function looksLike(bytes, at, text) {
  if (at + text.length > bytes.byteLength) return false
  for (let index = 0; index < text.length; index += 1) {
    let code = bytes[at + index]
    if (code >= 0x41 && code <= 0x5a) code += 0x20
    let want = text.charCodeAt(index)
    if (want >= 0x41 && want <= 0x5a) want += 0x20
    if (code !== want) return false
  }
  return true
}

/** 前多少字节里出现了 NUL。文本格式（ASCII STL / OBJ）永远不会有，用来兜底识别二进制。 */
function hasNulByte(bytes) {
  const limit = Math.min(bytes.byteLength, 1024)
  for (let index = 0; index < limit; index += 1) {
    if (bytes[index] === 0) return true
  }
  return false
}

/** 文件名 → 格式，只当兜底用（内容认不出来时才轮到它）。 */
function formatOfName(name) {
  if (typeof name !== 'string') return null
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  const ext = name.slice(dot).toLowerCase()
  if (ext === '.stl' || ext === '.obj' || ext === '.glb' || ext === '.gltf' || ext === '.ply' || ext === '.3mf') {
    return ext.slice(1)
  }
  return null
}

function numberOf(text) {
  const value = Number(text)
  return Number.isFinite(value) ? value : 0
}

/** 压掉控制字符（换行、制表），保证一个名字写进单行文件时不会把行结构撑破。 */
function oneLine(value, fallback) {
  const text = String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim()
  return text || fallback
}

// ---------------------------------------------------------------------------
// 几何小工具
// ---------------------------------------------------------------------------

/**
 * 三个顶点 → 单位法线。
 *
 * 退化三角面（面积 0）拿不到方向，退回文件里声明的法线（若有），再不行才给 +Z：
 * 与其给一个 NaN（下游一算光照就是黑的，而且会把 NaN 传染给整块法线缓冲），
 * 不如给一个「至少是个方向」的东西。
 */
function unitNormal(a, b, c, fallback) {
  const ux = b[0] - a[0]
  const uy = b[1] - a[1]
  const uz = b[2] - a[2]
  const vx = c[0] - a[0]
  const vy = c[1] - a[1]
  const vz = c[2] - a[2]
  const nx = uy * vz - uz * vy
  const ny = uz * vx - ux * vz
  const nz = ux * vy - uy * vx
  const length = Math.hypot(nx, ny, nz)
  if (length > 1e-12 && Number.isFinite(length)) return [nx / length, ny / length, nz / length]
  if (Array.isArray(fallback)) {
    const scale = Math.hypot(fallback[0], fallback[1], fallback[2])
    if (scale > 1e-12 && Number.isFinite(scale)) {
      return [fallback[0] / scale, fallback[1] / scale, fallback[2] / scale]
    }
  }
  return [0, 0, 1]
}

/** 顶点焊机：同坐标精确合并。 */
function welder() {
  const verts = []
  const lookup = new Map()
  return {
    verts,
    /**
     * 键用 '\u0000' 分隔：它不可能是数字的一部分，所以 (1, 23, 4) 和 (12, 3, 4)
     * 拼出来的键一定不同。不加分隔符直接用字符串拼，这两组会撞成同一个键。
     * -0 经模板字符串变成 "0"，跟 0 落在同一个键上——这正是我们要的（-0 === 0）。
     */
    add(point) {
      const key = `${point[0]}\u0000${point[1]}\u0000${point[2]}`
      const found = lookup.get(key)
      if (found !== undefined) return found
      const index = verts.length
      verts.push(point)
      lookup.set(key, index)
      return index
    },
  }
}

function boundsOf(parts) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const part of parts) {
    for (const point of part.verts) {
      for (let axis = 0; axis < 3; axis += 1) {
        if (point[axis] < min[axis]) min[axis] = point[axis]
        if (point[axis] > max[axis]) max[axis] = point[axis]
      }
    }
  }
  if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0] }
  return { min, max }
}

/** 把零件列表收成统一数据模型。三角面数 / 包围盒都由这里一处算，免得四个解码器各算一遍算出四种结果。 */
function finishModel(format, title, parts, notes) {
  let triangles = 0
  for (const part of parts) triangles += part.faces.length
  return {
    format,
    title: oneLine(title, 'model'),
    parts,
    notes: Array.isArray(notes) ? notes : [],
    triangles,
    bounds: boundsOf(parts),
  }
}

// ---------------------------------------------------------------------------
// 颜色
// ---------------------------------------------------------------------------

/** '#rrggbb' → 三个 0–1 的浮点。认不出来就给默认色，不让一个坏颜色字段炸掉整次导出。 */
function hexToUnit(hex) {
  const text = typeof hex === 'string' ? hex.trim() : ''
  const body = /^#?[0-9a-f]{6}$/i.test(text) ? text.replace('#', '') : MESH_DEFAULT_COLOR.slice(1)
  return [
    Number.parseInt(body.slice(0, 2), 16) / 255,
    Number.parseInt(body.slice(2, 4), 16) / 255,
    Number.parseInt(body.slice(4, 6), 16) / 255,
  ]
}

/** 三个 0–1 的浮点 → '#rrggbb'（顶点色用）。超界的先夹住，别让 round 出来三位数。 */
function hexOfUnit(r, g, b) {
  const channel = (value) => {
    const unit = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
    return Math.round(unit * 255).toString(16).padStart(2, '0')
  }
  return `#${channel(r)}${channel(g)}${channel(b)}`
}

// ---------------------------------------------------------------------------
// 格式嗅探
// ---------------------------------------------------------------------------

/**
 * 二进制 STL 的长度核对：80 字节头 + 4 字节计数 + 每三角 50 字节，分毫不差才算数。
 * 长度对上了就不可能是巧合（差 1 字节都不行），这条判据比看前 5 个字节可靠得多。
 * 返回 -1 表示「不是二进制 STL」。
 */
function binaryStlCount(bytes) {
  if (bytes.byteLength < 84) return -1
  const count = meshioViewOf(bytes).getUint32(80, true)
  return 84 + count * 50 === bytes.byteLength ? count : -1
}

/**
 * 按内容认格式，文件名只作兜底。
 *
 * 这里最要紧的一条：**`solid` 开头不能直接判成 STL**。
 *   二进制 STL 的 80 字节头是导出器随手填的字符串，以 `solid` 开头非常常见
 *   （很多程序直接把 ASCII STL 的写法搬过来当头部）。按文本解析它，得到的是 0 个
 *   三角面，然后报「文件里没有三角面」——文件其实一点毛病都没有。
 *   所以先做长度核对，长度对上了就是二进制；排除了二进制之后，`solid` 才敢当 ASCII STL。
 */
function sniffMeshFormat(input, name) {
  const bytes = toBytes(input)
  if (!bytes.byteLength) return formatOfName(name)
  const at = skipPreamble(bytes)

  // 二进制魔数，一律看文件最前面（容器格式没有前导空白这回事）。
  if (looksLike(bytes, 0, 'glTF')) return 'glb'
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04
  ) {
    return '3mf' // 3MF 就是个 ZIP
  }

  if (looksLike(bytes, at, 'ply')) return 'ply'

  if (bytes[at] === 0x7b) {
    // '{' 开头的只有 glTF 的 JSON 写法。查 "asset" 是为了排除普通 JSON——
    // 草稿板的 .json 板文件也长这样，认成 gltf 会让人莫名其妙。
    if (decodeText(bytes, at, at + SNIFF_WINDOW).includes('"asset"')) return 'gltf'
  }

  if (binaryStlCount(bytes) >= 0) return 'stl'

  // 走到这里二进制 STL 已经被排除干净了，`solid` 现在只可能是 ASCII STL。
  if (looksLike(bytes, at, 'solid')) return 'stl'

  // OBJ 没有魔数，只能看有没有顶点行。行首的 v 必须后面跟空白再跟数字：
  // STL 的 `vertex` 是 v+e，不会误中；`vn` / `vt` 也不会。
  if (/(?:^|\n)[ \t]*v[ \t]+[-+.\d]/.test(decodeText(bytes, at, at + SNIFF_WINDOW))) return 'obj'

  return formatOfName(name)
}

// ---------------------------------------------------------------------------
// STL 读
// ---------------------------------------------------------------------------

/** 80 字节头里的名字。STL 没有别的元数据字段，导出器只能把名字塞这儿。 */
function headerTitle(bytes) {
  const limit = Math.min(80, bytes.byteLength)
  let text = ''
  for (let at = 0; at < limit; at += 1) {
    const code = bytes[at]
    // 只收可打印 ASCII：头部里混进二进制垃圾的 STL 不少，硬解出来是一串乱码当标题，
    // 不如只留能读的前缀，读不到就给 model。
    if (code < 0x20 || code > 0x7e) break
    text += String.fromCharCode(code)
  }
  return oneLine(text, 'model')
}

/** ASCII STL 的 `solid NAME`（名字里允许空格，所以取整行剩余部分）。 */
function asciiTitle(source) {
  const match = /^[\s\uFEFF]*solid[ \t]+([^\r\n]*)/i.exec(source)
  return oneLine(match ? match[1] : '', 'model')
}

/**
 * ASCII STL 的取词正则，一趟扫完。
 *
 * 一个正则同时抓 `facet normal` 和 `vertex`，而不是先按 facet 切块：
 * 大小写混杂、`facet` 和 `normal` 之间一堆空格、`\r\n` 换行、缺 `endfacet` 的文件
 * 都真实存在，按块切会在这些地方整段丢掉三角面；一趟扫只需要关心「顶点三个一组」。
 */
const STL_TOKENS = /facet\s+normal\s+(\S+)\s+(\S+)\s+(\S+)|vertex\s+(\S+)\s+(\S+)\s+(\S+)/gi

function readAsciiStl(source) {
  const title = asciiTitle(source)
  const weld = welder()
  const faces = []
  let declared = null
  let corners = []
  // matchAll 内部会复制正则，模块级的 g 正则被共用也不会互相污染 lastIndex。
  for (const match of source.matchAll(STL_TOKENS)) {
    if (match[1] !== undefined) {
      declared = [numberOf(match[1]), numberOf(match[2]), numberOf(match[3])]
      corners = []
      continue
    }
    corners.push([numberOf(match[4]), numberOf(match[5]), numberOf(match[6])])
    if (corners.length < 3) continue
    const [a, b, c] = corners
    faces.push({ indices: [weld.add(a), weld.add(b), weld.add(c)], normal: unitNormal(a, b, c, declared) })
    corners = []
  }
  return {
    title,
    part: { id: 'p1', label: title, color: MESH_DEFAULT_COLOR, verts: weld.verts, faces },
  }
}

function readBinaryStl(bytes, count) {
  const view = meshioViewOf(bytes)
  const title = headerTitle(bytes)
  const weld = welder()
  const faces = []
  for (let index = 0; index < count; index += 1) {
    const base = 84 + index * 50
    // 跳过 base..base+12 的「法线」字段：见文件头的说明，那块不可信。
    const a = [view.getFloat32(base + 12, true), view.getFloat32(base + 16, true), view.getFloat32(base + 20, true)]
    const b = [view.getFloat32(base + 24, true), view.getFloat32(base + 28, true), view.getFloat32(base + 32, true)]
    const c = [view.getFloat32(base + 36, true), view.getFloat32(base + 40, true), view.getFloat32(base + 44, true)]
    faces.push({ indices: [weld.add(a), weld.add(b), weld.add(c)], normal: unitNormal(a, b, c) })
  }
  return {
    title,
    part: { id: 'p1', label: title, color: MESH_DEFAULT_COLOR, verts: weld.verts, faces },
  }
}

/**
 * STL → 统一数据模型。二进制 / ASCII 自动区分。
 *
 * 判定顺序与 sniffMeshFormat 一致：先长度核对，再用 `solid` / NUL 兜底。
 * 这里的容错比嗅探松一点（嗅探错了还能改回来，读取错了整个文件就废了）：
 * 长度对不上但满是 NUL 的，按二进制硬读，能读多少读多少。
 */
function decodeStl(input) {
  const bytes = toBytes(input)
  const exact = binaryStlCount(bytes)
  let read
  if (exact >= 0) {
    read = readBinaryStl(bytes, exact)
  } else if (bytes.byteLength >= 84 && hasNulByte(bytes)) {
    // 头部被追加了日志、或者文件被截断了，长度对不上，但 NUL 说明它确实是二进制。
    const declared = meshioViewOf(bytes).getUint32(80, true)
    read = readBinaryStl(bytes, Math.min(declared, Math.floor((bytes.byteLength - 84) / 50)))
  } else {
    read = readAsciiStl(decodeText(bytes))
  }
  if (!read.part.faces.length) throw new Error('这份 STL 里没有三角面')
  return finishModel('stl', read.title, [read.part], [])
}

// ---------------------------------------------------------------------------
// OBJ 读
// ---------------------------------------------------------------------------

/**
 * OBJ 的一个分段（`o` / `g` 之间）。
 *
 * lookup 是「全局顶点下标 → 本零件下标」的映射：OBJ 的 `f` 引用的是全文件的顶点编号，
 * 而我们模型里每一件的 verts 是**独立编号**的（渲染、导出、包围盒都按零件来）。
 * 只把这段真正用到的顶点收进来，没被任何面引用的散点不带进零件。
 */
function newBucket(name) {
  const text = oneLine(name, '')
  const split = text.search(/\s/)
  return {
    // `o Cube` / `o p1 Cube`：第一个词当 id，剩下的当 label。
    // encodeObj 写的正是 `o <id> <label>`，所以自己写出去的文件能原样读回来。
    id: split < 0 ? text : text.slice(0, split),
    label: split < 0 ? text : text.slice(split + 1).trim() || text.slice(0, split),
    color: MESH_DEFAULT_COLOR,
    tinted: false,
    material: '',
    verts: [],
    faces: [],
    // 「全局顶点下标 → 本零件下标」，收尾时按全局下标升序一次性填（见下面 collect()）。
    lookup: new Map(),
    // 本段用到的全局顶点，去重后按升序排：**顶点顺序跟着文件走，不跟着引用顺序走**。
  }
}

/**
 * OBJ → 统一数据模型。
 *
 * 不解析 .mtl：调用方只递给我们**一个**文件，材质库是另一个文件，读不到。
 * 于是 usemtl 的名字记进 notes，颜色只能靠非标准的顶点色（Blender / MeshLab 会写）。
 */
function decodeObj(text) {
  const source = typeof text === 'string' ? text : decodeText(toBytes(text))
  const positions = [] // 全局顶点表：[x, y, z] 或 [x, y, z, '#rrggbb']
  const buckets = []
  const materials = []
  const notes = []
  let bucket = null
  let library = ''
  let polygons = 0

  const local = (into, global) => {
    const found = into.lookup.get(global)
    if (found !== undefined) return found
    // 先占位、收尾时再统一按全局下标升序填内容（见 collect）。
    // 占位号在用的当下就定死，面的下标不用等。
    const index = into.lookup.size
    into.lookup.set(global, index)
    return index
  }

  const openPart = (name) => {
    // `o Cube` 后面紧跟 `g Cube_Cube_Mesh` 是 Blender 的标准写法：同一个东西两个标签。
    // 上一段还没有面，就说明它是空壳，直接沿用、别为它开一个空零件（否则下游会多出
    // 一堆没有几何的零件条目）。名字取先出现的那个，也就是 `o` 的。
    if (bucket && !bucket.faces.length) {
      if (!bucket.label && !bucket.id) {
        const replacement = newBucket(name)
        bucket.id = replacement.id
        bucket.label = replacement.label
      }
      return
    }
    bucket = newBucket(name)
    buckets.push(bucket)
  }

  for (const raw of source.split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (!line) continue
    const hash = line.indexOf('#')
    const body = (hash < 0 ? line : line.slice(0, hash)).trim()
    if (!body) continue
    const space = body.search(/\s/)
    const head = (space < 0 ? body : body.slice(0, space)).toLowerCase()
    const tail = space < 0 ? '' : body.slice(space + 1).trim()

    if (head === 'v') {
      const fields = tail.split(/\s+/)
      const point = [numberOf(fields[0]), numberOf(fields[1]), numberOf(fields[2])]
      // 非标准的 `v x y z r g b`（0–1 浮点），Blender / MeshLab 都这么写。
      // 只认 6/7 个字段：**4 个字段是标准的 `x y z w`**，w 是齐次权重不是灰度，
      // 把它当颜色会把一大票正常 OBJ 整体染灰。
      if (fields.length === 6 || fields.length === 7) {
        point[3] = hexOfUnit(numberOf(fields[3]), numberOf(fields[4]), numberOf(fields[5]))
      }
      positions.push(point)
      continue
    }

    if (head === 'f') {
      if (!bucket) openPart('')
      const loop = []
      for (const token of tail.split(/\s+/)) {
        if (!token) continue
        const slash = token.indexOf('/')
        const value = Number.parseInt(slash < 0 ? token : token.slice(0, slash), 10)
        if (!Number.isFinite(value) || value === 0) continue
        // 负索引是**相对当前顶点数**的：-1 就是此刻最后一个顶点，必须在逐行解析的
        // 当场定死。等整份文件读完再算，那时的「最后一个」早就换人了（哪怕文件里
        // 后面只有 vn/vt 行，或者别的分段加了顶点，结果都会错）。
        const index = value < 0 ? positions.length + value : value - 1
        if (index < 0 || index >= positions.length) continue // 坏行跳过，别让一行毁掉整份文件
        loop.push(index)
      }
      if (loop.length < 3) continue
      if (loop.length > 3) polygons += 1
      // 扇形三角化（0,i,i+1）。凹多边形这样切会切到外面去——不加容差、不猜，
      // 只在 notes 里说清楚，因为凭一份只有顶点的 OBJ 判断凹性并不总是可靠。
      for (let index = 1; index + 1 < loop.length; index += 1) {
        const [ia, ib, ic] = [loop[0], loop[index], loop[index + 1]]
        bucket.faces.push({
          indices: [local(bucket, ia), local(bucket, ib), local(bucket, ic)],
          normal: unitNormal(positions[ia], positions[ib], positions[ic]),
        })
      }
      continue
    }

    if (head === 'o' || head === 'g') {
      openPart(tail)
      continue
    }

    if (head === 'usemtl') {
      const name = oneLine(tail, '')
      if (name && !materials.includes(name)) materials.push(name)
      if (bucket) bucket.material = name
      continue
    }

    if (head === 'mtllib') {
      library = oneLine(tail, '')
      continue
    }

    // vn / vt / s / l / p / vp：法线一律重算，贴图坐标本渲染器用不上，线和点不是面。
    // 认得出、直接跳过，比在 switch 里逐个列出来更经得起将来加字段。
  }

  const used = new Set()
  const parts = []
  for (const item of buckets) {
    if (!item.faces.length) continue // 只有 o 没有面的空段

    /**
     * 收尾时才落顶点表：把这一件用到的全局下标**排序**后再编号。
     *
     * 为什么不按「先被哪个面引用」的顺序收：
     *   那样一来，同一份文件读两遍、或者 encodeObj → decodeObj 转一圈，顶点顺序就会
     *   跟着面的排列漂移。挪一个面，整份模型的顶点顺序全变——下游按顶点做哈希、
     *   做缓存、跟原始网格逐点比对的时候，全都对不上。
     *   按全局下标升序，是「原样保留文件里的顶点顺序」，也是唯一稳定的选法。
     */
    const globals = [...item.lookup.keys()].sort((a, b) => a - b)
    // face.indices 里存的已经是**占位用的本件下标**（local() 当时就定死了），
    // 所以这里要的是「占位下标 → 排序后下标」的换位表，不是「全局下标 → 新下标」。
    // 混了这一步的后果很隐蔽：面还是三角形、下标也都在界内，但整个网格拧成了乱序，
    // 只有拿它和原图叠在一起才看得出来。
    const remap = new Array(globals.length)
    for (let index = 0; index < globals.length; index += 1) remap[item.lookup.get(globals[index])] = index
    item.verts = globals.map((global) => {
      const point = positions[global]
      // 只拷 x/y/z：颜色已经落在零件上了，不必每个顶点再存一遍。
      if (!item.tinted && point[3]) {
        item.color = point[3]
        item.tinted = true
      }
      return [point[0], point[1], point[2]]
    })
    for (const face of item.faces) {
      face.indices = face.indices.map((index) => remap[index])
    }

    let id = item.id || `p${parts.length + 1}`
    if (used.has(id)) {
      let suffix = 2
      while (used.has(`${id}-${suffix}`)) suffix += 1
      id = `${id}-${suffix}` // id 是板的键，撞名比丢名字更糟
    }
    used.add(id)
    parts.push({
      id,
      label: item.label || item.material || id,
      color: item.color,
      verts: item.verts,
      faces: item.faces,
    })
  }

  if (!parts.length) {
    // 一个面都没有（点云 / 线框 OBJ）：保留一份顶点，至少包围盒和预览是对的。
    const verts = positions.map((point) => [point[0], point[1], point[2]])
    parts.push({ id: 'p1', label: 'model', color: MESH_DEFAULT_COLOR, verts, faces: [] })
    notes.push('这个 OBJ 里没有三角面')
  }

  if (polygons) notes.push('多边形面按扇形三角化，凹面可能不正确')
  if (materials.length) {
    // 材质名放 notes 而不是 label：label 要留着写 `o <id> <label>`，掺进材质名会越滚越长。
    notes.push(`用了材质 ${materials.join('、')}，但没有解析（.mtl 没随文件提供）`)
  } else if (library) {
    notes.push(`引用了材质库 ${library}，但没有解析（.mtl 没随文件提供）`)
  }

  return finishModel('obj', 'model', parts, notes)
}

// ---------------------------------------------------------------------------
// 数字 → 文本
// ---------------------------------------------------------------------------

/**
 * 去尾零，**只在小数部分去**。
 *
 * 这个仓库被这个 bug 咬过一次：坐标 10 全变成 1，语法检查全过，模型整体缩了一圈。
 * 原因就是「去掉末尾的零」对整数同样生效——`10` 的零和 `10.000000` 的零长得一模一样。
 * 两道保险：没有小数点就一个字符都不动；先 toFixed 保证一定有小数点。
 */
function trimZeros(text) {
  if (!text.includes('.')) return text
  let out = text.replace(/0+$/, '')
  if (out.endsWith('.')) out = out.slice(0, -1)
  if (out === '' || out === '-' || out === '-0') return '0'
  return out
}

/** 坐标统一 6 位小数。stdout 之外没人会读 17 位二进制浮点尾巴。 */
function coord(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '0'
  return trimZeros(number.toFixed(6))
}

/** 颜色分量固定 4 位小数：mtl 的 Kd 是给人调色的，留着尾零反而好对比。 */
function fixed4(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toFixed(4) : '0.0000'
}

/** 编码器的入参既可以是零件数组，也可以是带 title 的整份模型。 */
function partsOf(input) {
  if (Array.isArray(input)) return { list: input, title: '' }
  if (input && typeof input === 'object') {
    return {
      list: Array.isArray(input.parts) ? input.parts : [],
      title: typeof input.title === 'string' ? input.title : '',
    }
  }
  return { list: [], title: '' }
}

/** 展开成三角面下标。模型里的面本来就是三角形，这里顺手容一下多边形。 */
function meshioTrianglesOf(face, total) {
  const indices = face && Array.isArray(face.indices) ? face.indices : []
  const out = []
  if (indices.length < 3) return out
  for (let index = 1; index + 1 < indices.length; index += 1) {
    const triangle = [indices[0], indices[index], indices[index + 1]]
    // 越界的面不写出去：写一个引用不存在顶点的 f 行，读的人会整份文件报错。
    if (!triangle.every((value) => Number.isInteger(value) && value >= 0 && value < total)) continue
    out.push(triangle)
  }
  return out
}

// ---------------------------------------------------------------------------
// OBJ 写
// ---------------------------------------------------------------------------

/**
 * 零件列表 → OBJ 文本（+ 可选的 .mtl 文本）。
 *
 * 返回 `{ data, bytes, triangles, parts, mtl }`：
 *   data 是字符串（调用方写文件时不用再编码一次），bytes 是它的 UTF-8 字节。
 *   mtl 只在我们**确实写了 usemtl** 时非空；要不要落成 .mtl 文件是调用方的事——
 *   这里不替它决定，因为有人只是想把 OBJ 贴进聊天。
 *
 * 不写 `vn`：法线由三个顶点完全决定，写出来纯属冗余，还多一份「文件和几何对不上」
 * 的可能。解码端也是按顶点重算的（见文件头）。
 * 也不写 `mtllib`：mtl 存不存在由调用方决定，先写一行指向可能不存在的文件更糟。
 */
function encodeObj(parts, options) {
  const source = partsOf(parts)
  const opts = options && typeof options === 'object' ? options : {}
  const wantsMaterials = opts.materials !== false
  const title = oneLine(opts.title, oneLine(source.title, 'model'))

  const lines = [`# dsh-freecad-draft ${title}`]
  const mtlLines = []
  let base = 1 // OBJ 的顶点编号从 1 开始，且**全局连续**
  let triangles = 0
  let written = 0
  let material = 0

  for (const part of source.list) {
    if (!part || typeof part !== 'object') continue
    const verts = Array.isArray(part.verts) ? part.verts : []
    if (!verts.length) continue
    const id = oneLine(part.id, `p${written + 1}`)
    const label = oneLine(part.label, '')

    lines.push(`o ${id}${label ? ` ${label}` : ''}`)

    if (wantsMaterials) {
      material += 1
      const name = `m${material}`
      lines.push(`usemtl ${name}`)
      const [r, g, b] = hexToUnit(part.color)
      mtlLines.push(`newmtl ${name}`, `Kd ${fixed4(r)} ${fixed4(g)} ${fixed4(b)}`)
    }

    for (const point of verts) {
      lines.push(`v ${coord(point[0])} ${coord(point[1])} ${coord(point[2])}`)
    }
    for (const face of Array.isArray(part.faces) ? part.faces : []) {
      for (const triangle of meshioTrianglesOf(face, verts.length)) {
        lines.push(`f ${triangle[0] + base} ${triangle[1] + base} ${triangle[2] + base}`)
        triangles += 1
      }
    }

    base += verts.length
    written += 1
  }

  const data = `${lines.join('\n')}\n`
  return {
    data,
    bytes: textBytes(data),
    triangles,
    parts: written,
    mtl: mtlLines.length ? `${mtlLines.join('\n')}\n` : '',
  }
}

// ---------------------------------------------------------------------------
// ASCII STL 写
// ---------------------------------------------------------------------------

/**
 * 零件列表 → ASCII STL。
 *
 * STL 天生**没有装配**：所有零件融成一份三角汤，名字只能出现在 `solid <title>` 里，
 * 颜色一律丢失。所以它是兜底格式——要按零件分开、要带颜色，用 OBJ 或 STEP。
 */
function encodeAsciiStl(parts, options) {
  const source = partsOf(parts)
  const opts = options && typeof options === 'object' ? options : {}
  const title = oneLine(opts.title, oneLine(source.title, 'model'))

  const lines = [`solid ${title}`]
  let triangles = 0

  for (const part of source.list) {
    if (!part || typeof part !== 'object') continue
    const verts = Array.isArray(part.verts) ? part.verts : []
    if (!verts.length) continue
    for (const face of Array.isArray(part.faces) ? part.faces : []) {
      for (const triangle of meshioTrianglesOf(face, verts.length)) {
        const [a, b, c] = [verts[triangle[0]], verts[triangle[1]], verts[triangle[2]]]
        const [nx, ny, nz] = unitNormal(a, b, c, face.normal)
        lines.push(`facet normal ${coord(nx)} ${coord(ny)} ${coord(nz)}`)
        lines.push('  outer loop')
        for (const point of [a, b, c]) {
          lines.push(`    vertex ${coord(point[0])} ${coord(point[1])} ${coord(point[2])}`)
        }
        lines.push('  endloop')
        lines.push('  endfacet')
        triangles += 1
      }
    }
  }

  lines.push(`endsolid ${title}`)
  const data = `${lines.join('\n')}\n`
  return { data, bytes: textBytes(data), triangles }
}

// ---------------------------------------------------------------------------
// 来自 glb.js
// ---------------------------------------------------------------------------
/**
 * GLB / glTF 2.0 解码 + 3MF / PLY 编码。
 *
 * 这一块**不认识草稿板的数据结构**，只认 README 里那份统一模型：
 *   { title, parts: [{ id, label, color, verts, faces }] }
 * 进出的边界就在这三个函数上，格式差异全部融化在文件内部。
 *
 * 三条硬约束，写在这里免得以后有人「顺手」加一行：
 *   1. 没有 import，不引第三方库。ZIP、CRC32、base64 之外的活全部自己写；
 *      3MF 就是一个 ZIP，引一个 zip 库等于给这个插件拴上一整棵依赖树。
 *   2. 不碰 Buffer / fs / path / require。同一份源码要同时在 Host（Node 24）和
 *      浏览器里跑，而这两边的「字节」是两种东西——Node 给 Buffer、浏览器给 Uint8Array。
 *      这里统一只认 Uint8Array：Buffer 是它的子类，天然兼容，
 *      而 `.buffer` / `.byteOffset` / `.byteLength` 三件套对两者语义一致。
 *   3. 不写 console.log。降级信息走返回值的 notes，让调用方决定怎么说。
 *
 * 一条贯穿全文件的约定：**所有的读都经 DataView**，不用 Float32Array 之类的
 * 类型化数组视图去直接套字节。原因是 glTF 的 accessor 起点是
 * `accessor.byteOffset + bufferView.byteOffset`，这个和几乎必然不是 4 的倍数，
 * 而 Float32Array 在非对齐 byteOffset 上会直接抛 RangeError；
 * 更别说交错存储（byteStride）根本没法用类型化视图表达。
 * DataView 慢一点，但它对对齐、大小端、步长全都无所谓——这是这里最省事的一条路。
 */

/** 没有颜色时统一给这个灰蓝：机械图上的「无材质」就该是这个颜色。 */
const GLB_DEFAULT_COLOR = '#9aa7b4'

/** glTF 的 magic 是 ASCII `glTF`，按小端读就是 0x46546C67。 */
const GLB_MAGIC = 0x46546c67
/** chunk 类型：`JSON` 与 `BIN\0`。 */
const CHUNK_JSON = 0x4e4f534a
const CHUNK_BIN = 0x004e4942

/** componentType → 每分量字节数、DataView 取法、归一化除数。 */
const COMPONENT_LAYOUT = {
  5120: { size: 1, read: 'getInt8', max: 127 }, // BYTE
  5121: { size: 1, read: 'getUint8', max: 255 }, // UNSIGNED_BYTE
  5122: { size: 2, read: 'getInt16', max: 32767 }, // SHORT
  5123: { size: 2, read: 'getUint16', max: 65535 }, // UNSIGNED_SHORT
  5125: { size: 4, read: 'getUint32', max: 4294967295 }, // UNSIGNED_INT
  5126: { size: 4, read: 'getFloat32', max: 1 }, // FLOAT
}

/** accessor.type → 分量个数。MAT2/3/4 这里用不上，但认出来才能给出像样的错误信息。 */
const TYPE_WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }

/**
 * 认得的扩展。
 *
 * extensionsRequired 里只要出现表外的名字就必须抛错——这不是洁癖：
 * KHR_draco_mesh_compression 一类的扩展会把 POSITION 换成压缩后的私有数据，
 * 「读不出来」和「读出来是空的」在下游看起来一模一样，静默降级比直接报错危险得多。
 */
const KNOWN_EXTENSIONS = {
  KHR_materials_unlit: '忽略（只影响着色，不影响几何）',
  KHR_texture_transform: '忽略（贴图坐标变换，我们不画贴图）',
  KHR_mesh_quantization: '支持（归一化整数坐标照常读）',
}

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

/**
 * 入参 → Uint8Array。
 *
 * 用 `instanceof Uint8Array` 而不是 `Array.isArray` / 构造名判断：
 * Buffer、Uint8ClampedArray 的父类判断各不相同，但 Buffer 确实是 Uint8Array 的子类，
 * 所以这一条同时接住了 Node 和浏览器，而且**不复制**。
 */
function asBytes(input, who) {
  if (input instanceof Uint8Array) return input
  if (input instanceof ArrayBuffer) return new Uint8Array(input)
  if (input && input.buffer instanceof ArrayBuffer && Number.isInteger(input.byteLength)) {
    return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength)
  }
  throw new TypeError(`${who || 'decodeGlb'} 需要 Uint8Array（或 ArrayBuffer）`)
}

/** notes 去重 + 封顶：同一句降级说明刷二十遍就没人是看了。 */
function note(notes, text) {
  if (!text || notes.indexOf(text) >= 0) return
  if (notes.length >= 24) {
    const tail = '降级信息太多，后面的没再列'
    if (notes.indexOf(tail) < 0) notes.push(tail)
    return
  }
  notes.push(text)
}

/** 给人看的短字符串：去掉控制字符、压掉首尾空白。 */
function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
}

function glbCross3(ax, ay, az, bx, by, bz) {
  return [ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx]
}

/**
 * 归一化；长度为 0（或含 NaN）时退化成 +Z。
 *
 * 退化法线不能留成 [0,0,0]：下游按法线判朝向、算光照，
 * 零向量会让「面朝哪边」变成随机数。+Z 是约定，不是计算结果。
 *
 * ⚠ 名字必须避开 `normalize3`：core.js 里也有一个同名函数，而 build.mjs
 * 把 meshcodec 和 core 拼进**同一个作用域**（worker.js / client.js 都是普通脚本，
 * 中间没有模块边界）。两个同名函数声明并存**不会报错**，后一个静默覆盖前一个——
 * 于是网格法线归一化和几何向量归一化互相顶掉，症状是「法线偶发错误，
 * 只在某些形状上看得出」，这种 bug 极难定位。
 *
 * 这是合并遗留：node 侧一个走 meshcodec、一个走 core，各在自己的模块里，本来合法。
 * 加前缀，和 meshioViewOf / glbViewOf 同一套约定。
 */
function glbNormalize3(x, y, z) {
  const length = Math.hypot(x, y, z)
  if (!(length > 0) || !Number.isFinite(length)) return [0, 0, 1]
  return [x / length, y / length, z / length]
}

/** 颜色 → [r, g, b]；认不出的十六进制退回默认灰蓝，绝不留 undefined。 */
function rgbOf(hex) {
  const text = typeof hex === 'string' && /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : GLB_DEFAULT_COLOR
  return [parseInt(text.slice(1, 3), 16), parseInt(text.slice(3, 5), 16), parseInt(text.slice(5, 7), 16)]
}

function hex2(value) {
  return value.toString(16).padStart(2, '0')
}

/**
 * 坐标 → 十进制文本：定点小数，砍掉尾零，**整数位一个都不动**。
 *
 * 这个仓库被「10.0000 变成 1」咬过一次，坑的形状是这样的：
 * 先 `replace(/0+$/, '')` 把尾零削掉，`10.0000` 变成 `10.`，
 * 如果接下来削的是「末尾那个 0」而不是「末尾那个小数点」，`10.` 就变成 `1.`。
 * 所以这里的顺序是死的：**先只削小数点之后的部分**，小数点确实孤零零留在末尾了，
 * 才把小数点本身去掉。整数位的零和它无关，因为正则锚在 `$` 且中间隔着小数点。
 *
 * 另外两条：`toFixed` 在 |value| ≥ 1e21 时会改用指数写法（不是合法十进制数），
 * 那时退回 `String(value)`；NaN / Infinity 一律写 0——XML 和 PLY 都不接受它们。
 */
function coordinate(value, decimals) {
  const number = Number(value)
  if (!Number.isFinite(number)) return '0'
  const fixed = number.toFixed(decimals)
  if (fixed.indexOf('e') >= 0 || fixed.indexOf('E') >= 0) return String(number)
  let text = fixed
  if (text.indexOf('.') >= 0) {
    text = text.replace(/0+$/, '')
    text = text.replace(/\.$/, '')
  }
  // -0 写成 "0"：负零在很多解析器里会变成 "-0"，难看而且没有意义。
  return text === '-0' ? '0' : text
}

// ---------------------------------------------------------------------------
// GLB 容器
// ---------------------------------------------------------------------------

/**
 * 拆 GLB 容器：12 字节头 + 一串 chunk。
 *
 * 声明的 length 只当参考，实际按**手里真有的字节**走：
 * 截断的文件（下载中断、被 git 的 text 模式改过行尾）在真实世界里很常见，
 * 按声明长度读会直接越界抛错，而前面几个 chunk 往往已经够把零件画出来了。
 */
function unwrapGlb(bytes, notes) {
  if (bytes.byteLength < 12) {
    throw new Error(`GLB 太短：只有 ${bytes.byteLength} 字节，连 12 字节头都不够`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== GLB_MAGIC) {
    throw new Error('不是 GLB：开头四个字节不是 glTF 魔数')
  }
  const version = view.getUint32(4, true)
  if (version !== 2) {
    throw new Error(`GLB 版本 ${version} 不支持，这里只认 glTF 2.0（版本号 2）`)
  }
  const declared = view.getUint32(8, true)
  let limit = bytes.byteLength
  if (declared !== bytes.byteLength) {
    if (declared < bytes.byteLength) {
      limit = Math.min(declared, bytes.byteLength)
      note(notes, `GLB 头里写的长度 ${declared} 比实际字节数 ${bytes.byteLength} 小，按头里的长度读`)
    } else {
      note(notes, `GLB 被截断了：头里写 ${declared} 字节，实际只有 ${bytes.byteLength} 字节，能读多少读多少`)
    }
  }

  let json = null
  let bin = null
  let at = 12
  while (at + 8 <= limit) {
    const length = view.getUint32(at, true)
    const type = view.getUint32(at + 4, true)
    const start = at + 8
    const end = start + length
    if (end > limit) {
      note(notes, `GLB 的 chunk 越过了文件末尾（chunk 长度 ${length}），跳过`)
      break
    }
    if (type === CHUNK_JSON) json = bytes.subarray(start, end)
    else if (type === CHUNK_BIN) bin = bytes.subarray(start, end)
    else note(notes, `跳过不认识的 GLB chunk 类型 0x${type.toString(16)}`)
    // chunk 必须 4 字节对齐；长度本身不规整的文件也照样往下走一位。
    at = start + length + ((4 - (length % 4)) % 4)
  }

  if (!json) throw new Error('GLB 里没有 JSON chunk，这份文件没有可读的 glTF 结构')
  const decoder = new TextDecoder('utf-8')
  let text = decoder.decode(json)
  // JSON chunk 的填充是空格，但有些导出器填的是 \0；不削掉 JSON.parse 会当场炸。
  text = text.replace(/[\u0000\s]+$/, '')
  let gltf
  try {
    gltf = JSON.parse(text)
  } catch (error) {
    throw new Error(`GLB 的 JSON chunk 解析失败：${error && error.message ? error.message : error}`)
  }
  if (!gltf || typeof gltf !== 'object') throw new Error('GLB 的 JSON chunk 不是对象')
  return { gltf, bin }
}

// ---------------------------------------------------------------------------
// buffer / bufferView / accessor
// ---------------------------------------------------------------------------

/**
 * buffer 下标 → DataView。
 *
 * GLB 里唯一可能有的 buffer 是 0 号（BIN chunk，uri 省略）。
 * 其余都是外部文件或 data: URI——真去读就得引 fs 或者手搓 base64，
 * 而且浏览器里也不可能读到同目录的文件，所以直接标 missing 让上层降级。
 */
function bufferOf(gltf, bin, index, notes, cache) {
  if (cache[index] !== undefined) return cache[index]
  const buffers = Array.isArray(gltf.buffers) ? gltf.buffers : []
  const buffer = buffers[index]
  let result = null
  if (buffer && index === 0 && bin) {
    result = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  } else if (!buffer && index === 0 && bin) {
    // buffers 数组缺了（严格说这种文件不合法，但导出器偶尔真的这么写）。
    // 硬要求 buffers[0] 的代价是**整个模型静默变成一堆 (0,0,0)** ——
    // 「导入成功但模型是个点」比「读得宽松一点」危险得多，所以这里直接用 BIN chunk。
    note(notes, 'glTF 没声明 buffers，直接把 BIN chunk 当 0 号 buffer 用')
    result = new DataView(bin.buffer, bin.byteOffset, bin.byteLength)
  } else if (!buffer) {
    note(notes, `buffer ${index} 不存在`)
  } else if (typeof buffer.uri === 'string') {
    note(notes, `buffer ${index} 是外部/内嵌 uri，没读（这里只解 GLB 的 BIN chunk）`)
  } else {
    note(notes, `buffer ${index} 拿不到字节`)
  }
  cache[index] = result
  return result
}

/** bufferView → { view, start, stride }。stride 为 0 表示紧密排列。 */
function glbViewOf(gltf, bin, index, notes, cache) {
  const views = Array.isArray(gltf.bufferViews) ? gltf.bufferViews : []
  const bufferView = views[index]
  if (!bufferView) {
    note(notes, `bufferView ${index} 不存在`)
    return null
  }
  const view = bufferOf(gltf, bin, bufferView.buffer || 0, notes, cache)
  if (!view) return null
  const start = Number.isInteger(bufferView.byteOffset) ? bufferView.byteOffset : 0
  const stride = Number.isInteger(bufferView.byteStride) && bufferView.byteStride > 0 ? bufferView.byteStride : 0
  if (start > view.byteLength) {
    note(notes, `bufferView ${index} 的 byteOffset 超出了 buffer 长度`)
    return null
  }
  return { view, start, stride }
}

/**
 * accessor → 扁平的 Float64Array（count × 分量数），整数分量也读成浮点。
 *
 * 为什么全读成 Float64 而不是按原类型保留：交错、归一化、稀疏、越界这四件事
 * 都要逐元素判断，把它们塞进一段直白的读取循环里，比按类型分四条分支可靠得多。
 * Float64 装得下 UNSIGNED_INT（2^32 < 2^53），也精确装得下 FLOAT32 的每一个值，
 * 所以「读出来和写进去逐位相等」这件事仍然成立。
 */
function readAccessor(gltf, bin, index, notes, cache) {
  const accessors = Array.isArray(gltf.accessors) ? gltf.accessors : []
  const accessor = accessors[index]
  if (!accessor) {
    note(notes, `accessor ${index} 不存在`)
    return null
  }
  const layout = COMPONENT_LAYOUT[accessor.componentType]
  const width = TYPE_WIDTH[accessor.type]
  if (!layout || !width) {
    note(notes, `accessor ${index} 的类型不认识（componentType ${accessor.componentType} / type ${accessor.type}）`)
    return null
  }
  const count = Number.isInteger(accessor.count) && accessor.count > 0 ? accessor.count : 0
  if (!count) {
    note(notes, `accessor ${index} 的 count 是 0`)
    return null
  }

  const out = new Float64Array(count * width)
  // normalized 只对整数分量有意义：它把 [min, max] 线性映射到 [0,1]（或 [-1,1]）。
  // KHR_mesh_quantization 的模型全靠这一条才能读对坐标。
  const normalized = accessor.normalized === true && accessor.componentType !== 5126
  const divisor = normalized ? layout.max : 1

  if (accessor.bufferView !== undefined) {
    const source = glbViewOf(gltf, bin, accessor.bufferView, notes, cache)
    if (source) {
      const elementSize = width * layout.size
      // **交错存储**：byteStride 缺省时才是紧密排列。POSITION 和 NORMAL
      // 挤在同一个 bufferView 里的时候，缺了这一条读出来的全是垃圾。
      const stride = source.stride || elementSize
      const base = source.start + (Number.isInteger(accessor.byteOffset) ? accessor.byteOffset : 0)
      const read = layout.read
      for (let i = 0; i < count; i += 1) {
        const at = base + i * stride
        if (at + elementSize > source.view.byteLength) {
          note(notes, `accessor ${index} 读越界了，后面的元素按 0 处理`)
          break
        }
        for (let k = 0; k < width; k += 1) {
          const value = source.view[read](at + k * layout.size, true)
          out[i * width + k] = divisor === 1 ? value : value / divisor
        }
      }
    }
  } else if (!accessor.sparse) {
    // 没有 bufferView 也没有稀疏体 = 全 0。glTF 允许这么写，语义就是零值数组。
    note(notes, `accessor ${index} 没有 bufferView，按全 0 读`)
  }

  if (accessor.sparse) applySparse(gltf, bin, accessor, out, width, notes, cache)
  return { values: out, count, width }
}

/** 稀疏 accessor：先读基数，再用 indices/values 覆盖个别元素。 */
function applySparse(gltf, bin, accessor, out, width, notes, cache) {
  const sparse = accessor.sparse
  const count = Number.isInteger(sparse.count) && sparse.count > 0 ? sparse.count : 0
  if (!count) return
  const indicesInfo = sparse.indices || {}
  const valuesInfo = sparse.values || {}
  const indexLayout = COMPONENT_LAYOUT[indicesInfo.componentType]
  const indexView = indexLayout ? glbViewOf(gltf, bin, indicesInfo.bufferView, notes, cache) : null
  const valueView = glbViewOf(gltf, bin, valuesInfo.bufferView, notes, cache)
  if (!indexLayout || !indexView || !valueView) {
    note(notes, '稀疏 accessor 的下标或数值读不到，忽略覆盖值')
    return
  }
  const indexBase = indexView.start + (Number.isInteger(indicesInfo.byteOffset) ? indicesInfo.byteOffset : 0)
  const indexStride = indexView.stride || indexLayout.size
  const valueBase = valueView.start + (Number.isInteger(valuesInfo.byteOffset) ? valuesInfo.byteOffset : 0)
  const valueStride = valueView.stride || width * COMPONENT_LAYOUT[accessor.componentType].size
  for (let i = 0; i < count; i += 1) {
    const slot = indexView.view[indexLayout.read](indexBase + i * indexStride, true)
    if (!Number.isInteger(slot) || slot < 0 || slot >= accessor.count) continue
    const at = valueBase + i * valueStride
    for (let k = 0; k < width; k += 1) {
      out[slot * width + k] = valueView.view[COMPONENT_LAYOUT[accessor.componentType].read](at + k * 4, true)
    }
  }
}

// ---------------------------------------------------------------------------
// 节点变换
// ---------------------------------------------------------------------------

/**
 * 4×4 一律按**列主序**存（和 glTF 的 matrix 定义一致），16 个数一组。
 * 这样 node.matrix 可以原样塞进来，不用先转置——少一次转置就少一个把旋转写反的机会。
 */
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

/** 列主序乘法：out[col*4+row] = Σ a[row][k] · b[k][col]。 */
function multiplyMatrix(a, b) {
  const out = new Array(16)
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k]
      out[col * 4 + row] = sum
    }
  }
  return out
}

function transformPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ]
}

/** 是否镜像（3×3 行列式为负）。镜像会把绕向整体翻过来，值得提醒一句。 */
function determinant3(m) {
  const a = m[0]
  const b = m[4]
  const c = m[8]
  const d = m[1]
  const e = m[5]
  const f = m[9]
  const g = m[2]
  const h = m[6]
  const i = m[10]
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
}

/**
 * 法线矩阵 = 上 3×3 的逆转置 = 余子式矩阵 / det。
 * 之后马上就要归一化，所以除以 det 这步可以省掉，直接乘余子式矩阵即可。
 *
 * 为什么不能拿节点矩阵直接乘法线：非等比缩放（很常见，`scale:[1,1,3]` 拉高）
 * 会让法线不再垂直于表面，法线会歪向被拉伸的那根轴，视觉上是整片面的光照错位。
 */
function cofactor3(m) {
  const a = m[0]
  const b = m[4]
  const c = m[8]
  const d = m[1]
  const e = m[5]
  const f = m[9]
  const g = m[2]
  const h = m[6]
  const i = m[10]
  // 行主序的余子式矩阵：C[r][c]
  return [
    e * i - f * h, c * h - b * i, b * f - c * e,
    f * g - d * i, a * i - c * g, c * d - a * f,
    d * h - e * g, b * g - a * h, a * e - b * d,
  ]
}

function transformNormal(cofactor, x, y, z) {
  return glbNormalize3(
    cofactor[0] * x + cofactor[1] * y + cofactor[2] * z,
    cofactor[3] * x + cofactor[4] * y + cofactor[5] * z,
    cofactor[6] * x + cofactor[7] * y + cofactor[8] * z,
  )
}

/**
 * 节点局部矩阵：给了 matrix 就用 matrix，否则按 T·R·S 拼。
 *
 * 四元数是 xyzw 顺序（glTF 的规定，注意和 three.js 的默认构造函数参数顺序一致、
 * 但和「先 w」的数学教材相反）。非单位四元数在导出器里很常见，
 * 所以先归一化再算矩阵——直接拿 |q|≠1 的四个数代进公式，等于顺手加了一个缩放。
 */
function nodeMatrix(node, notes) {
  const matrix = node && node.matrix
  if (Array.isArray(matrix) && matrix.length === 16 && matrix.every((value) => Number.isFinite(value))) {
    return matrix.slice()
  }
  const translation = Array.isArray(node.translation) ? node.translation : [0, 0, 0]
  const rotation = Array.isArray(node.rotation) ? node.rotation : [0, 0, 0, 1]
  const scale = Array.isArray(node.scale) ? node.scale : [1, 1, 1]
  const tx = Number(translation[0]) || 0
  const ty = Number(translation[1]) || 0
  const tz = Number(translation[2]) || 0
  // Number(undefined) 是 NaN（不是 undefined），所以「省了 scale」要用 isFinite 判，
  // 否则一份只写了 translation 的节点会被缩到 0，整个零件塌成一个点。
  const sx = Number.isFinite(Number(scale[0])) ? Number(scale[0]) : 1
  const sy = Number.isFinite(Number(scale[1])) ? Number(scale[1]) : 1
  const sz = Number.isFinite(Number(scale[2])) ? Number(scale[2]) : 1

  let qx = Number(rotation[0]) || 0
  let qy = Number(rotation[1]) || 0
  let qz = Number(rotation[2]) || 0
  let qw = Number(rotation[3])
  if (!Number.isFinite(qw)) qw = 1
  const length = Math.hypot(qx, qy, qz, qw)
  if (length > 0 && Math.abs(length - 1) > 1e-9) {
    qx /= length
    qy /= length
    qz /= length
    qw /= length
    note(notes, '节点四元数不是单位长度，按归一化处理')
  }

  const xx = qx * qx
  const yy = qy * qy
  const zz = qz * qz
  const xy = qx * qy
  const xz = qx * qz
  const yz = qy * qz
  const wx = qw * qx
  const wy = qw * qy
  const wz = qw * qz
  const r00 = 1 - 2 * (yy + zz)
  const r01 = 2 * (xy - wz)
  const r02 = 2 * (xz + wy)
  const r10 = 2 * (xy + wz)
  const r11 = 1 - 2 * (xx + zz)
  const r12 = 2 * (yz - wx)
  const r20 = 2 * (xz - wy)
  const r21 = 2 * (yz + wx)
  const r22 = 1 - 2 * (xx + yy)
  return [
    r00 * sx, r10 * sx, r20 * sx, 0,
    r01 * sy, r11 * sy, r21 * sy, 0,
    r02 * sz, r12 * sz, r22 * sz, 0,
    tx, ty, tz, 1,
  ]
}

// ---------------------------------------------------------------------------
// 图元 → 三角面
// ---------------------------------------------------------------------------

/** glTF 的 primitive.mode → 需要的三角形个数与取法。 */
const MODE_TRIANGLES = 4
const MODE_TRIANGLE_STRIP = 5
const MODE_TRIANGLE_FAN = 6

/**
 * 下标流 → 三角形三元组。
 *
 * STRIP 的绕向**每隔一个就要换一次**，这是最容易写错的地方：
 * 顶点序列 v0,v1,v2,v3… 里每个三角形的第三点是新来的，但前两点在奇偶位要交换，
 * 否则相邻两个面的法线一个朝上一个朝下，整条带子看起来像被撕裂的。
 * FAN 不用换：所有三角形共享 v0，绕向天然一致。
 *
 * 返回值里带 `dropped`：重复下标（退化三角形）在 glTF 里是合法但无意义的，
 * 到 3MF 里甚至是**违规**的（规范要求三个下标互不相同），所以这里就清掉。
 */
function glbTrianglesOf(indices, mode) {
  const out = []
  let dropped = 0
  const push = (i0, i1, i2) => {
    if (i0 === i1 || i1 === i2 || i0 === i2) {
      dropped += 1
      return
    }
    out.push([i0, i1, i2])
  }
  if (mode === MODE_TRIANGLES) {
    for (let i = 0; i + 2 < indices.length; i += 3) push(indices[i], indices[i + 1], indices[i + 2])
  } else if (mode === MODE_TRIANGLE_STRIP) {
    for (let i = 0; i + 2 < indices.length; i += 1) {
      if (i % 2 === 0) push(indices[i], indices[i + 1], indices[i + 2])
      else push(indices[i + 1], indices[i], indices[i + 2])
    }
  } else if (mode === MODE_TRIANGLE_FAN) {
    for (let i = 1; i + 1 < indices.length; i += 1) push(indices[0], indices[i], indices[i + 1])
  }
  return { triangles: out, dropped }
}

/**
 * 面法线：有顶点法线就用顶点法线的和，没有就用世界坐标下的叉积。
 *
 * 「有顶点法线就用」这条不是偷懒——glTF 里 NORMAL 就是这一面的权威着色方向，
 * 尤其在平滑组/球面上，几何法线会让每个小三角各朝一边。
 * 但顶点法线也可能是三个零（导出器的脏数据），那时**必须**退回几何法线，
 * 否则这一面就成了「朝 +Z」的假面。所以两个都算，只是有先后。
 */
function faceNormalAt(verts, i0, i1, i2, normals) {
  if (normals) {
    const n0 = normals[i0]
    const n1 = normals[i1]
    const n2 = normals[i2]
    // 三个顶点里只要缺一个顶点法线，整面就退回几何法线：
    // 半个面用作者给的方向、半个面用叉积，接缝处会有一道明显的光照台阶。
    if (Array.isArray(n0) && Array.isArray(n1) && Array.isArray(n2)) {
      const sx = n0[0] + n1[0] + n2[0]
      const sy = n0[1] + n1[1] + n2[1]
      const sz = n0[2] + n1[2] + n2[2]
      if (Math.hypot(sx, sy, sz) > 1e-12) return glbNormalize3(sx, sy, sz)
    }
  }
  const a = verts[i0]
  const b = verts[i1]
  const c = verts[i2]
  const normal = glbCross3(b[0] - a[0], b[1] - a[1], b[2] - a[2], c[0] - a[0], c[1] - a[1], c[2] - a[2])
  return glbNormalize3(normal[0], normal[1], normal[2])
}

// ---------------------------------------------------------------------------
// 入口：decodeGlb
// ---------------------------------------------------------------------------

/**
 * GLB → 统一模型。
 *
 * 一个 mesh 的多个 primitive 合成一个 part：草稿板/下游 CAD 关心的是「零件」，
 * primitive 只是导出器切材质切出来的碎片。反过来一个 mesh 被多个节点引用时，
 * **每个节点各出一份 part**——顶点里烘的是世界坐标，实例化了两次的两件东西
 * 在世界里就是两个位置，合起来才是错的。
 */
function decodeGlb(input) {
  const bytes = asBytes(input)
  const notes = []
  const { gltf, bin } = unwrapGlb(bytes, notes)
  const cache = {}

  // ---- 扩展 ------------------------------------------------------------
  for (const name of Array.isArray(gltf.extensionsRequired) ? gltf.extensionsRequired : []) {
    if (KNOWN_EXTENSIONS[name]) continue
    if (name === 'KHR_draco_mesh_compression') {
      throw new Error(
        'GLB 用了 KHR_draco_mesh_compression（几何压缩）：没有 Draco 解压器就取不到 POSITION，' +
          '几何整份都读不出来。要么用「保存时不压缩」重新导出，要么先解压成普通 glTF。',
      )
    }
    throw new Error(`GLB 的 extensionsRequired 里有不支持的扩展 ${name}，缺它这份文件读不全，不敢猜着解`)
  }
  for (const name of Array.isArray(gltf.extensionsUsed) ? gltf.extensionsUsed : []) {
    if (!KNOWN_EXTENSIONS[name]) note(notes, `忽略了不认识的扩展 ${name}（它只出现在 extensionsUsed 里）`)
  }

  const materials = Array.isArray(gltf.materials) ? gltf.materials : []
  const meshes = Array.isArray(gltf.meshes) ? gltf.meshes : []
  const nodes = Array.isArray(gltf.nodes) ? gltf.nodes : []

  /** 材质下标 → 十六进制颜色。贴图不画，但要说明白。 */
  const colorOfMaterial = (index) => {
    const material = materials[index]
    if (!material) return GLB_DEFAULT_COLOR
    if (material.extensions && material.extensions.KHR_materials_unlit) {
      note(notes, 'KHR_materials_unlit 只影响着色，忽略')
    }
    const pbr = material.pbrMetallicRoughness || {}
    if (pbr.baseColorTexture) note(notes, '贴图没画，用了基础色')
    const factor = pbr.baseColorFactor
    if (!Array.isArray(factor) || factor.length < 3) return GLB_DEFAULT_COLOR
    // glTF 的 factor 名义上是线性值，但导出器普遍把 sRGB 色值原样写进去。
    // 机械图上颜色只是「区分零件」用的，这里按作者填的值线性搬到 0-255，
    // 不做 linear→sRGB 转换——否则同一个颜色在读回来和写出去之后会变一脸。
    const channel = (value) => {
      const number = Number(value)
      if (!Number.isFinite(number)) return 0
      return Math.max(0, Math.min(255, Math.round((number <= 0 ? 0 : number >= 1 ? 1 : number) * 255)))
    }
    return `#${hex2(channel(factor[0]))}${hex2(channel(factor[1]))}${hex2(channel(factor[2]))}`
  }

  const parts = []

  /** 一个节点 + 一个世界矩阵 → 一个 part（可能因为全是空图元而返回 null）。 */
  const buildPart = (node, nodeIndex, world) => {
    const meshIndex = node.mesh
    if (!Number.isInteger(meshIndex) || meshIndex < 0 || meshIndex >= meshes.length) {
      note(notes, `节点 ${nodeIndex} 引用的 mesh ${meshIndex} 不存在`)
      return null
    }
    const mesh = meshes[meshIndex]
    const primitives = Array.isArray(mesh.primitives) ? mesh.primitives : []
    const cofactor = cofactor3(world)
    const verts = []
    // **顶点法线池按整个 part 建**，而不是每个图元各存一份。
    // faces[].indices 是零件内的全局下标，所以法线也必须落在同一套下标上，
    // 否则第二个图元的面会把第一个图元的法线借过来——颜色对了、光照全错。
    const normals = []
    const faces = []
    const faceStart = []
    const faceEnd = []
    const faceLocal = []

    for (let p = 0; p < primitives.length; p += 1) {
      const primitive = primitives[p] || {}
      const mode = Number.isInteger(primitive.mode) ? primitive.mode : MODE_TRIANGLES
      if (mode !== MODE_TRIANGLES && mode !== MODE_TRIANGLE_STRIP && mode !== MODE_TRIANGLE_FAN) {
        note(notes, `跳过了 mode=${mode} 的图元（只画三角面）`)
        continue
      }
      const attributes = primitive.attributes || {}
      const positionIndex = attributes.POSITION
      if (!Number.isInteger(positionIndex)) {
        note(notes, '有个图元没有 POSITION，跳过')
        continue
      }
      const position = readAccessor(gltf, bin, positionIndex, notes, cache)
      if (!position || position.width !== 3) {
        note(notes, 'POSITION 读不出来或不是 VEC3，跳过这个图元')
        continue
      }
      const vertexCount = position.count
      const normalAccessor = attributes.NORMAL
      let normalValues = null
      if (Number.isInteger(normalAccessor)) {
        const normal = readAccessor(gltf, bin, normalAccessor, notes, cache)
        if (normal && normal.width === 3 && normal.count === vertexCount) normalValues = normal.values
        else if (normal) note(notes, 'NORMAL 的点数和 POSITION 对不上，这一片改用几何法线')
      }

      // 下标：省略时按「顶点顺序就是三角形顺序」处理，这是规范允许的写法。
      let indices
      if (Number.isInteger(primitive.indices)) {
        const index = readAccessor(gltf, bin, primitive.indices, notes, cache)
        if (!index || index.width !== 1) {
          note(notes, '索引 accessor 读不出来，跳过这个图元')
          continue
        }
        indices = new Array(index.count)
        for (let i = 0; i < index.count; i += 1) indices[i] = Math.round(index.values[i])
      } else {
        indices = new Array(vertexCount)
        for (let i = 0; i < vertexCount; i += 1) indices[i] = i
      }

      const { triangles, dropped } = glbTrianglesOf(indices, mode)
      if (dropped > 0) note(notes, `跳过了 ${dropped} 个退化三角形（下标重复）`)
      if (!triangles.length) continue

      // 顶点：世界坐标直接烘进去。之后没有任何「零件内局部坐标」的概念。
      const base = verts.length
      for (let i = 0; i < vertexCount; i += 1) {
        verts.push(
          transformPoint(world, position.values[i * 3], position.values[i * 3 + 1], position.values[i * 3 + 2]),
        )
        // 用 null 占位而不是不 push：下标必须和 verts 严格对齐。
        if (normalValues) {
          normals.push(
            transformNormal(cofactor, normalValues[i * 3], normalValues[i * 3 + 1], normalValues[i * 3 + 2]),
          )
        } else {
          normals.push(null)
        }
      }

      const first = faces.length
      let outOfRange = 0
      for (const [i0, i1, i2] of triangles) {
        if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) {
          outOfRange += 1
          continue
        }
        faces.push({ indices: [base + i0, base + i1, base + i2], normal: null })
      }
      if (outOfRange) note(notes, `跳过了 ${outOfRange} 个下标越界的三角形`)
      // 法线统一在顶点全部进池之后再算，这样同一次弹栈里不会出现「前半截有法线、后半截没有」。
      faceStart.push(first)
      faceEnd.push(faces.length)
      faceLocal.push(normalValues !== null)
    }

    if (!faces.length) {
      note(notes, `节点 ${nodeIndex} 上没有可画的三角面`)
      return null
    }
    // 逐个图元决定用顶点法线还是几何法线：一个图元有 NORMAL 不代表同 mesh 的
    // 下一个图元也有，混着用只会让一部分面发光、一部分面死黑。
    for (let p = 0; p < faceStart.length; p += 1) {
      const pool = faceLocal[p] ? normals : null
      for (let f = faceStart[p]; f < faceEnd[p]; f += 1) {
        const face = faces[f]
        face.normal = faceNormalAt(verts, face.indices[0], face.indices[1], face.indices[2], pool)
      }
    }
    const label = cleanText(mesh.name) || cleanText(node.name) || `part ${parts.length + 1}`
    // 颜色取第一个 primitive 的材质：多 primitive 的 mesh 本来就是按材质切的，
    // 合回一个 part 之后只能挑一个，取首图元至少和「这一件长什么样」一致。
    const materialIndex = primitives.length && Number.isInteger(primitives[0].material) ? primitives[0].material : -1
    return {
      id: `p${parts.length + 1}`,
      label,
      color: materialIndex >= 0 ? colorOfMaterial(materialIndex) : GLB_DEFAULT_COLOR,
      verts,
      faces,
    }
  }

  // ---- 遍历场景 ---------------------------------------------------------
  const scenes = Array.isArray(gltf.scenes) ? gltf.scenes : []
  const sceneIndex = Number.isInteger(gltf.scene) ? gltf.scene : 0
  let scene = scenes[sceneIndex] || scenes[0]
  let roots = scene && Array.isArray(scene.nodes) ? scene.nodes.slice() : []
  if (!roots.length && nodes.length) {
    // 没有场景（或者场景是空的）：把没被任何节点当孩子的节点当根。
    // 严格说这样的文件「什么都不该显示」，但一份零件齐备、只是没挂场景的文件
    // 直接报个空模型，对着屏幕的人完全无从下手——所以照画，并且说明。
    const children = new Set()
    for (const node of nodes) {
      if (node && Array.isArray(node.children)) for (const child of node.children) children.add(child)
    }
    roots = nodes.map((_, index) => index).filter((index) => !children.has(index))
    scene = null
    note(notes, '文件里没有可用的 scenes，按「所有没被引用的节点」当根来画')
  }
  if (!roots.length) {
    // 连节点都没有、只有 meshes 的裸文件：直接按 meshes 的顺序出一个单位矩阵的 part。
    for (let index = 0; index < meshes.length; index += 1) {
      const part = buildPart({ mesh: index }, index, IDENTITY)
      if (part) parts.push(part)
    }
    if (!parts.length) note(notes, '这份 GLB 里没有任何网格')
  } else {
    const visited = new Set()
    const walk = (nodeIndex, parent, depth) => {
      if (depth > 64) {
        note(notes, '节点层级超过 64 层，停止往下钻')
        return
      }
      if (visited.has(nodeIndex)) {
        note(notes, `节点 ${nodeIndex} 在树里出现了两次，第二处跳过`)
        return
      }
      const node = nodes[nodeIndex]
      if (!node) {
        note(notes, `节点 ${nodeIndex} 不存在`)
        return
      }
      visited.add(nodeIndex)
      const world = multiplyMatrix(parent, nodeMatrix(node, notes))
      if (determinant3(world) < 0) {
        note(notes, '节点矩阵里有镜像（行列式为负），面的绕向按文件原样保留，可能需要翻面')
      }
      if (node.mesh !== undefined) {
        const part = buildPart(node, nodeIndex, world)
        if (part) parts.push(part)
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child, world, depth + 1)
      }
    }
    for (const root of roots) walk(root, IDENTITY, 0)
  }

  // ---- 汇总 -------------------------------------------------------------
  let triangles = 0
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (const part of parts) {
    triangles += part.faces.length
    for (const vertex of part.verts) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = vertex[axis]
        if (!Number.isFinite(value)) continue
        if (value < min[axis]) min[axis] = value
        if (value > max[axis]) max[axis] = value
      }
    }
  }
  if (!Number.isFinite(min[0])) {
    min[0] = 0
    min[1] = 0
    min[2] = 0
    max[0] = 0
    max[1] = 0
    max[2] = 0
  }

  // 标题的优先级：显式写进 extras.title 的 > 场景名 > 'model'。
  // 反过来（先取场景名）会让大量导出器默认的 "Scene" 顶掉作者真正起的名字。
  const title =
    cleanText(gltf.asset && gltf.asset.extras && gltf.asset.extras.title) ||
    cleanText(scene && scene.name) ||
    'model'
  if (!bin) note(notes, '这份 GLB 没有 BIN chunk，几何只能从别的 buffer 来')

  return { format: 'glb', title, parts, notes, triangles, bounds: { min, max } }
}

// ---------------------------------------------------------------------------
// ZIP 写出（3MF 的壳）
// ---------------------------------------------------------------------------

/** CRC32 的查表；第一次用到才建，不用 3MF 的调用方不该为它付这点开销。 */
let crcTable = null

function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let value = n
      for (let bit = 0; bit < 8; bit += 1) {
        value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      }
      crcTable[n] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) {
    crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * 文件名 → ASCII 字节。
 *
 * ZIP 里非 ASCII 的名字要靠通用标志位 11（UTF-8）来表达，而老解压器（比如
 * SolidWorks / Windows 资源管理器的某些路径）是按本地代码页读的。
 * 3MF 规定的这三个文件名本来就是全 ASCII，所以这里**拒绝**任何非 ASCII——
 * 与其写出一份「某些机器上解不开」的包，不如当场炸掉。
 */
function asciiBytes(text) {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code > 0x7f) throw new Error(`ZIP 内的文件名必须是 ASCII：${text}`)
    out[i] = code
  }
  return out
}

/**
 * 一份「只存不压」的 ZIP。
 *
 * 为什么不用压缩：3MF 的核心几何是重复度极高的十进制文本，deflate 确实能压掉一半，
 * 但手写 deflate 是另一个量级的代码和风险；而 ZIP 规范的 store 方法（method 0）
 * 是每个解压器都必须支持的最小子集，SolidWorks / PrusaSlicer / Windows 自带解压
 * 都认。体积换正确性，这里选后者。
 *
 * 结构必须三段齐全：local header（每个文件）→ central directory（再列一遍）
 * → EOCD。缺了 central directory，解压工具会说「压缩包已损坏」，
 * 哪怕每个字节的数据其实都在。
 */
function zipStore(files) {
  const entries = []
  let localSize = 0
  let centralSize = 22 // EOCD 固定 22 字节
  for (const file of files) {
    const name = asciiBytes(file.name)
    const data = file.data
    const crc = crc32(data)
    entries.push({ name, data, crc })
    localSize += 30 + name.length + data.length
    centralSize += 46 + name.length
  }

  const out = new Uint8Array(localSize + centralSize)
  const view = new DataView(out.buffer)
  let at = 0
  // 固定的时间戳（2024-01-01 00:00）。用 new Date() 会让同一份模型每次导出
  // 都得到不同的字节，哈希比对、增量同步、测试对拍全部失效。
  const dosTime = 0
  const dosDate = ((2024 - 1980) << 9) | (1 << 5) | 1
  const offsets = []

  for (const entry of entries) {
    offsets.push(at)
    view.setUint32(at, 0x04034b50, true) // local file header
    view.setUint16(at + 4, 20, true) // 需要 2.0 版本
    view.setUint16(at + 6, 0, true) // 通用标志位：没有加密、没有 data descriptor
    view.setUint16(at + 8, 0, true) // 压缩方法 0 = store
    view.setUint16(at + 10, dosTime, true)
    view.setUint16(at + 12, dosDate, true)
    view.setUint32(at + 14, entry.crc, true)
    view.setUint32(at + 18, entry.data.length, true) // 压缩后大小
    view.setUint32(at + 22, entry.data.length, true) // 原始大小
    view.setUint16(at + 26, entry.name.length, true)
    view.setUint16(at + 28, 0, true) // extra 长度
    out.set(entry.name, at + 30)
    out.set(entry.data, at + 30 + entry.name.length)
    at += 30 + entry.name.length + entry.data.length
  }

  const centralStart = at
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]
    view.setUint32(at, 0x02014b50, true) // central directory header
    view.setUint16(at + 4, 20, true) // 生成版本
    view.setUint16(at + 6, 20, true) // 需要版本
    view.setUint16(at + 8, 0, true)
    view.setUint16(at + 10, 0, true) // store
    view.setUint16(at + 12, dosTime, true)
    view.setUint16(at + 14, dosDate, true)
    view.setUint32(at + 16, entry.crc, true)
    view.setUint32(at + 20, entry.data.length, true)
    view.setUint32(at + 24, entry.data.length, true)
    view.setUint16(at + 28, entry.name.length, true)
    view.setUint16(at + 30, 0, true) // extra
    view.setUint16(at + 32, 0, true) // comment
    view.setUint16(at + 34, 0, true) // 起始磁盘号
    view.setUint16(at + 36, 0, true) // 内部属性
    view.setUint32(at + 38, 0, true) // 外部属性
    view.setUint32(at + 42, offsets[i], true)
    out.set(entry.name, at + 46)
    at += 46 + entry.name.length
  }

  view.setUint32(at, 0x06054b50, true) // EOCD
  view.setUint16(at + 4, 0, true)
  view.setUint16(at + 6, 0, true)
  view.setUint16(at + 8, entries.length, true)
  view.setUint16(at + 10, entries.length, true)
  view.setUint32(at + 12, at - centralStart, true) // central directory 大小
  view.setUint32(at + 16, centralStart, true) // central directory 偏移
  view.setUint16(at + 20, 0, true) // 注释长度
  return out
}

// ---------------------------------------------------------------------------
// 3MF 编码
// ---------------------------------------------------------------------------

/** XML 属性值转义。名字里带 & 或引号会把整份文件变成不合法的 XML。 */
function xmlText(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const THREE_MF_UNITS = ['micron', 'millimeter', 'centimeter', 'inch', 'foot', 'meter']

/**
 * 统一模型的 parts → 3MF（一个 store 方式打包的 ZIP）。
 *
 * **不写颜色**，这是刻意的：3MF 核心规范里没有颜色，要做只能挂材质扩展
 * （`3D/_rels/3dmodel.model.rels` 指向 materials 扩展的模型）。
 * 那条路要额外写两三个 part、还要让 SolidWorks 认——实测里最容易产出的
 * 是「几何全对、但打开报错」的文件。所以这里老老实实只有几何，
 * 返回值里给 `colored: false`，由调用方去跟用户说明「这份没有颜色」。
 *
 * 坐标不挪：3MF 打印通常要求模型在正象限，但那属于切片器的摆放偏好，
 * 文件里偷偷平移一下，回头和草稿板上的坐标就对不上了。谁的坐标谁负责。
 *
 * 这份包的两个脾性，读回来之前得知道：
 *   1. ZIP 用 **store（不压缩）**，不是 deflate。谁都能解开，但体积没优化；
 *   2. 只有核心几何，**没有材质扩展**——所以 `decode3mf` 读回来的 part
 *      颜色一律是默认灰，不是丢数据，是本来就没写进去。要颜色用 PLY。
 */
function encode3mf(parts, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const list = Array.isArray(parts) ? parts : []
  const unit = THREE_MF_UNITS.indexOf(opts.unit) >= 0 ? opts.unit : 'millimeter'
  const decimals = Number.isInteger(opts.decimals) ? Math.max(0, Math.min(9, opts.decimals)) : 4

  const objects = []
  let triangles = 0
  for (const part of list) {
    const verts = part && Array.isArray(part.verts) ? part.verts : []
    const faces = part && Array.isArray(part.faces) ? part.faces : []
    if (verts.length < 3) continue
    const tris = []
    for (const face of faces) {
      const indices = face && face.indices
      if (!Array.isArray(indices) || indices.length !== 3) continue
      const [i0, i1, i2] = indices
      if (!Number.isInteger(i0) || !Number.isInteger(i1) || !Number.isInteger(i2)) continue
      // 3MF 核心规范要求三角形的三个下标互不相同；零面积/重复点的三角必须剔掉，
      // 否则严格校验器会整份拒收。
      if (i0 === i1 || i1 === i2 || i0 === i2) continue
      if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= verts.length || i1 >= verts.length || i2 >= verts.length) continue
      tris.push([i0, i1, i2])
    }
    if (!tris.length) continue
    objects.push({
      id: objects.length + 1, // 规范：object id 从 1 开始，且必须唯一
      name: cleanText(part.label) || cleanText(part.id) || `part ${objects.length + 1}`,
      number: cleanText(part.id) || `p${objects.length + 1}`,
      verts,
      tris,
    })
    triangles += tris.length
  }

  const lines = []
  lines.push('<?xml version="1.0" encoding="UTF-8"?>')
  lines.push(
    `<model unit="${unit}" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">`,
  )
  lines.push(' <resources>')
  for (const object of objects) {
    lines.push(
      `  <object id="${object.id}" type="model" name="${xmlText(object.name)}" partnumber="${xmlText(object.number)}">`,
    )
    lines.push('   <mesh>')
    const vertexText = object.verts
      .map((vertex) => {
        const x = coordinate(vertex && vertex[0], decimals)
        const y = coordinate(vertex && vertex[1], decimals)
        const z = coordinate(vertex && vertex[2], decimals)
        return `<vertex x="${x}" y="${y}" z="${z}"/>`
      })
      .join('')
    lines.push(`    <vertices>${vertexText}</vertices>`)
    const triangleText = object.tris
      .map(([i0, i1, i2]) => `<triangle v1="${i0}" v2="${i1}" v3="${i2}"/>`)
      .join('')
    lines.push(`    <triangles>${triangleText}</triangles>`)
    lines.push('   </mesh>')
    lines.push('  </object>')
  }
  lines.push(' </resources>')
  lines.push(' <build>')
  for (const object of objects) lines.push(`  <item objectid="${object.id}"/>`)
  lines.push(' </build>')
  lines.push('</model>')
  const model = `${lines.join('\n')}\n`

  const contentTypes = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    ' <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    ' <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>',
    '</Types>',
    '',
  ].join('\n')

  const relationships = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ' <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>',
    '</Relationships>',
    '',
  ].join('\n')

  const encoder = new TextEncoder()
  // [Content_Types].xml 必须是包里的第一个 part：OPC 规定内容类型流要先被看到，
  // 有的解析器根本不往后找。
  const data = zipStore([
    { name: '[Content_Types].xml', data: encoder.encode(contentTypes) },
    { name: '_rels/.rels', data: encoder.encode(relationships) },
    { name: '3D/3dmodel.model', data: encoder.encode(model) },
  ])

  return { data, bytes: data.byteLength, triangles, parts: objects.length, colored: false }
}

// ---------------------------------------------------------------------------
// PLY 编码
// ---------------------------------------------------------------------------

/**
 * 统一模型 → ASCII PLY（带顶点颜色）。
 *
 * PLY 没有装配概念，所有 part 融成一份顶点表，面的下标整体加偏移。
 * 换来的是兼容性：MeshLab / CloudCompare / 大部分切片和测量工具都直接吃。
 *
 * 头部注释**只写 ASCII**。PLY 的注释是裸字节，没有编码声明，
 * 中文零件名写进去，读的一方按自己的代码页解释，屏幕上就是乱码——
 * 与其写进去让人误以为文件坏了，不如把非 ASCII 剔掉（名字另有导出格式承载）。
 */
function encodePly(parts) {
  const list = Array.isArray(parts) ? parts : []
  // **两张表要分开攒**：PLY 的 ASCII 体是「先把所有顶点写完，再把所有面写完」，
  // 边角上看着像可以边遍历边 push 进同一个数组，但那样会变成
  // 顶点、面、顶点、面交错的顺序——头里写的是 vertex N / face M，
  // 读的人按顺序取前 N 行当顶点，后面全错位。这个 bug 只有真去读回来才看得见。
  const vertexLines = []
  const faceLines = []
  const header = ['ply', 'format ascii 1.0', 'comment dsh-freecad-draft geometric export', 'comment units millimeter']
  let vertexCount = 0
  let faceCount = 0
  let skippedFaces = 0

  const asciiOnly = (text) =>
    cleanText(text)
      .replace(/[^\u0020-\u007e]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120)

  for (const part of list) {
    const verts = part && Array.isArray(part.verts) ? part.verts : []
    const faces = part && Array.isArray(part.faces) ? part.faces : []
    if (!verts.length) continue
    const [r, g, b] = rgbOf(part && part.color)
    const label = asciiOnly(part && (part.label || part.id))
    if (label) header.push(`comment part ${vertexCount} ${label}`)
    const offset = vertexCount
    for (const vertex of verts) {
      vertexLines.push(
        `${coordinate(vertex && vertex[0], 4)} ${coordinate(vertex && vertex[1], 4)} ${coordinate(
          vertex && vertex[2],
          4,
        )} ${r} ${g} ${b}`,
      )
      vertexCount += 1
    }
    for (const face of faces) {
      const indices = face && face.indices
      if (!Array.isArray(indices) || indices.length !== 3) continue
      const [i0, i1, i2] = indices
      if (!Number.isInteger(i0) || !Number.isInteger(i1) || !Number.isInteger(i2)) continue
      if (i0 === i1 || i1 === i2 || i0 === i2) {
        skippedFaces += 1
        continue
      }
      if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= verts.length || i1 >= verts.length || i2 >= verts.length) {
        skippedFaces += 1
        continue
      }
      faceLines.push(`3 ${i0 + offset} ${i1 + offset} ${i2 + offset}`)
      faceCount += 1
    }
  }
  if (skippedFaces) header.push(`comment dropped ${skippedFaces} degenerate-triangles`)

  header.push(`element vertex ${vertexCount}`)
  header.push('property float x')
  header.push('property float y')
  header.push('property float z')
  header.push('property uchar red')
  header.push('property uchar green')
  header.push('property uchar blue')
  header.push(`element face ${faceCount}`)
  header.push('property list uchar int vertex_indices')
  header.push('end_header')

  const body = vertexLines.concat(faceLines)
  const text = `${header.join('\n')}\n${body.join('\n')}${body.length ? '\n' : ''}`
  const data = new TextEncoder().encode(text)
  return { data, bytes: data.byteLength, triangles: faceCount }
}

// ---------------------------------------------------------------------------
// XML 扫描（3MF 用）
// ---------------------------------------------------------------------------

/**
 * 数字实体 → 字符串。
 *
 * 3MF 里 `&#160;`（不换行空格）几乎必然出现在零件名里，只处理命名实体的话，
 * 名字会原样显示成 "&#160;" 这一串，看着像文件坏了。
 */
function xmlCodePoint(code) {
  if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return ''
  try {
    return String.fromCodePoint(code)
  } catch (error) {
    return ''
  }
}

/** XML 里能出现的命名实体；数字实体另走正则。 */
const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }

/**
 * 反转义。
 *
 * 关键在于**一遍从左到右扫完、替换结果不再回锅**：所以 `&amp;lt;` 会正确地
 * 变回 `&lt;` 而不是 `<`。分成几次连续 replace 也能写对，但那时 `&amp;`
 * 必须排在最后，顺序写反一次就会把用户名字里的 `<` 变成真的尖括号——
 * 这种 bug 在 XML 里表现为「文件突然解析不了」，极难往回追。
 */
function xmlUnescape(text) {
  return String(text).replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]*));/g, (whole, hex, dec, name) => {
    if (hex !== undefined) return xmlCodePoint(parseInt(hex, 16))
    if (dec !== undefined) return xmlCodePoint(parseInt(dec, 10))
    return XML_ENTITIES[name] !== undefined ? XML_ENTITIES[name] : whole
  })
}

/**
 * 标签 → 属性表。
 *
 * 自己写而不用 DOMParser / 第三方 XML 库，理由有两条：
 *   1. 这份代码要在渲染 Worker 里跑，Worker 里**没有 DOMParser**；
 *   2. 为了解一个 3MF 引一整棵 XML 库，和「零依赖」这条底线直接冲突。
 * 3MF 的标签形态规整（属性值必带引号、没有 CDATA、命名空间只用默认的），
 * **只读不改**的前提下正则扫是够用的。
 */
function xmlAttributes(text) {
  const out = {}
  const pattern = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    out[match[1]] = xmlUnescape(match[2] !== undefined ? match[2] : match[3])
  }
  return out
}

/** 标签名允许带命名空间前缀（`<m:model>`）；这里统一按「可选前缀」建正则。 */
function xmlTagPattern(name, flags) {
  return new RegExp(`<(?:[\\w.-]+:)?${name}(?=[\\s/>])`, flags || 'g')
}

/**
 * 一个标签的整体（到 `>` 为止），**属性值里的 `>` 不算**。
 * XML 允许属性值里出现没转义的 `>`，直接找第一个 `>` 会在 `name="a>b"` 上切歪。
 */
function xmlTagEnd(source, from) {
  let quote = ''
  for (let index = from + 1; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (char === '>') {
      return index
    }
  }
  return -1
}

/**
 * 从 `start` 处的开标签开始，找到**配对**的结束标签。
 *
 * 为什么要配平：`<object>` 里可以套 `<components>`，元数据里甚至能放任意 XML。
 * 只找第一个 `</object>` 会在嵌套时切歪，于是解析出来的部件少一半而没有任何报错。
 */
function scanXml(source, start, name) {
  const head = xmlTagEnd(source, start)
  if (head < 0) return null
  const attrs = xmlAttributes(source.slice(start, head + 1))
  const bodyStart = head + 1
  if (source[head - 1] === '/') return { attrs, inner: '', start: bodyStart, end: bodyStart, selfClosed: true }

  const pattern = new RegExp(`<(/)?(?:[\\w.-]+:)?${name}(?=[\\s/>])`, 'g')
  pattern.lastIndex = bodyStart
  let depth = 1
  let match
  while ((match = pattern.exec(source)) !== null) {
    const closing = match[1] === '/'
    const end = xmlTagEnd(source, match.index)
    if (end < 0) break
    if (closing) {
      depth -= 1
      if (depth === 0) {
        return { attrs, inner: source.slice(bodyStart, match.index), start: bodyStart, end: end + 1, selfClosed: false }
      }
    } else if (source[end - 1] !== '/') {
      depth += 1
    }
    pattern.lastIndex = end + 1
  }
  // 没配平：把剩下的全给它。半份几何也比「整份丢掉」有用。
  return { attrs, inner: source.slice(bodyStart), start: bodyStart, end: source.length, selfClosed: false }
}

/** 扫出一段 XML 里所有同名元素（按配平往后跳，不会互相吞掉）。 */
function xmlElements(source, name) {
  const out = []
  const pattern = xmlTagPattern(name)
  let match
  while ((match = pattern.exec(source)) !== null) {
    const element = scanXml(source, match.index, name)
    if (!element) break
    out.push(element)
    pattern.lastIndex = Math.max(element.end, match.index + 1)
  }
  return out
}

/** 收集某种自闭合标签的全部属性（vertex / triangle / component / item 都是这种）。 */
function xmlLeafTags(source, name) {
  const out = []
  const pattern = new RegExp(`<(?:[\\w.-]+:)?${name}\\b(?:"[^"]*"|'[^']*'|[^>"'])*>`, 'gi')
  let match
  while ((match = pattern.exec(source)) !== null) out.push(xmlAttributes(match[0]))
  return out
}

// ---------------------------------------------------------------------------
// ZIP 读取（3MF 的壳）
// ---------------------------------------------------------------------------

/** 文件名解码：3MF 里的名字都是 ASCII，UTF-8 解出来和 CP437 一模一样。 */
function zipNameDecoder() {
  if (!zipDecoderCache) zipDecoderCache = new TextDecoder('utf-8', { fatal: false })
  return zipDecoderCache
}

let zipDecoderCache = null

/**
 * 读 ZIP 的中央目录。
 *
 * 为什么不从第一个本地文件头顺着往后走：本地头里的 `compressed size` /
 * `uncompressed size` 在「边写边算」的包里可以是 0（真长度放在 data descriptor 里），
 * 而**中央目录一定是最终值**。ZIP 规范也写了以中央目录为准。
 * 所以这里从文件末尾的 EOCD 往回找，再从中央目录逐条读。
 */
function zipEntriesOf(bytes, notes) {
  const length = bytes.byteLength
  if (length < 22) throw new Error(`不是 ZIP：只有 ${length} 字节，连 22 字节的 EOCD 都放不下`)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  // EOCD 固定在末尾，后面最多跟 65535 字节的注释，所以从后往前扫这一段就够。
  let eocd = -1
  for (let at = length - 22; at >= Math.max(0, length - 22 - 0xffff); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      eocd = at
      break
    }
  }
  if (eocd < 0) throw new Error('不是 ZIP：末尾找不到 EOCD 结束记录')

  const total = view.getUint16(eocd + 10, true)
  const directorySize = view.getUint32(eocd + 12, true)
  const directoryAt = view.getUint32(eocd + 16, true)

  const entries = []
  let at = directoryAt
  for (let index = 0; index < total; index += 1) {
    if (at + 46 > length || view.getUint32(at, true) !== 0x02014b50) {
      note(notes, `ZIP 中央目录读到第 ${index} 项就对不上了，后面的条目忽略`)
      break
    }
    const flags = view.getUint16(at + 8, true)
    const nameLength = view.getUint16(at + 28, true)
    const extraLength = view.getUint16(at + 30, true)
    const commentLength = view.getUint16(at + 32, true)
    entries.push({
      name: zipNameDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: view.getUint16(at + 10, true),
      encrypted: (flags & 0x1) !== 0,
      compressedSize: view.getUint32(at + 20, true),
      uncompressedSize: view.getUint32(at + 24, true),
      localAt: view.getUint32(at + 42, true),
    })
    at += 46 + nameLength + extraLength + commentLength
  }
  void directorySize
  if (!entries.length) note(notes, 'ZIP 里一个文件都没有')
  return entries
}

/**
 * raw deflate 解压。
 *
 * **不自己写 inflate**：一个正确的 inflate 要处理动态/静态 Huffman、9 种块、
 * 窗口回填，几百行代码，错一个 bit 整份数据就烂掉。而自 Node 18 起、以及所有
 * 现代浏览器，都内置了 DecompressionStream——这正是该用标准库的地方。
 *
 * `'deflate-raw'` 是关键：ZIP 里的 deflate 是**裸流**，没有 zlib 头（0x78 那种）。
 * 用 `'deflate'` 会直接报 "incorrect header check"，这一点坑过一次的人不会再忘。
 */
async function inflateRaw(slice) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('这个环境的 DecompressionStream 不可用，读不了压缩的 3MF（store 存的那部分仍可读）')
  }
  const stream = new Blob([slice]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** 中央目录条目 → 真实字节。压缩方法不认识的直接报名字，别让人对着空模型猜。 */
async function zipEntryBytes(bytes, entry) {
  if (entry.encrypted) throw new Error(`ZIP 条目 ${entry.name} 是加密的，读不了`)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const localAt = entry.localAt
  if (localAt + 30 > bytes.byteLength || view.getUint32(localAt, true) !== 0x04034b50) {
    throw new Error(`ZIP 条目 ${entry.name} 的本地文件头找不到（偏移 ${localAt}）`)
  }
  // 本地头的名字/扩展区长度**未必**等于中央目录里的（有些写包器会不一样），
  // 所以这里必须重新读本地头自己的那两份长度，不能复用中央目录的。
  const nameLength = view.getUint16(localAt + 26, true)
  const extraLength = view.getUint16(localAt + 28, true)
  const start = localAt + 30 + nameLength + extraLength
  const end = start + entry.compressedSize
  if (end > bytes.byteLength) {
    throw new Error(`ZIP 条目 ${entry.name} 的数据越过文件末尾（要 ${entry.compressedSize} 字节）`)
  }
  const raw = bytes.subarray(start, end)
  if (entry.method === 0) return raw
  if (entry.method === 8) return inflateRaw(raw)
  throw new Error(`ZIP 条目 ${entry.name} 用了不支持的压缩方法 ${entry.method}（只认 0 存储 / 8 deflate）`)
}

// ---------------------------------------------------------------------------
// 3MF 解码
// ---------------------------------------------------------------------------

/** 3MF 的 unit → 换算到毫米的系数。 */
const UNIT_TO_MM = {
  micron: 0.001,
  millimeter: 1,
  centimeter: 10,
  inch: 25.4,
  foot: 304.8,
  meter: 1000,
}

/**
 * 3MF 的 transform（12 个数）→ 4×4（列主序，和这份文件其它地方一致）。
 *
 * 规范里这 12 个数是**行主序的 3×4，最后一行是平移**，点按**行向量**右乘：
 *   x' = x·m00 + y·m10 + z·m20 + m30
 * 而列主序 + 列向量那一套里，平移恰恰在第四列。两边的数值排布**只差插进去的
 * 那个 0/1 列**，所以转换就是原样搬 9 个数 + 平移放最后，不需要转置——
 * 这一点想想反了的话，旋转会变成转置（转 30° 变成转 -30°），肉眼很难发现。
 */
function matrixOf3mf(text) {
  if (typeof text !== 'string') return IDENTITY
  const parts = text.trim().split(/\s+/)
  if (parts.length !== 12) return IDENTITY
  const values = parts.map(Number)
  if (!values.every((value) => Number.isFinite(value))) return IDENTITY
  const out = new Array(16)
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 3; row += 1) out[column * 4 + row] = values[column * 3 + row]
    out[column * 4 + 3] = column === 3 ? 1 : 0
  }
  return out
}

/** `#RRGGBB` / `#RRGGBBAA` → `#rrggbb`；透明通道丢掉（预览不做透明）。 */
function hexOfDisplayColor(text) {
  if (typeof text !== 'string') return ''
  const match = /^#([0-9a-fA-F]{6})/.exec(text.trim())
  return match ? `#${match[1].toLowerCase()}` : ''
}

/** 统一模型的收尾：三角面计数 + 包围盒。边界为空的模型给全 0，不留 Infinity。 */
function glbSummaryOf(parts, triangles) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  let count = Number.isFinite(triangles) ? triangles : 0
  if (!Number.isFinite(triangles)) count = 0
  for (const part of parts) {
    for (const vertex of part.verts) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = vertex[axis]
        if (!Number.isFinite(value)) continue
        if (value < min[axis]) min[axis] = value
        if (value > max[axis]) max[axis] = value
      }
    }
  }
  if (!Number.isFinite(min[0])) {
    min[0] = 0
    min[1] = 0
    min[2] = 0
    max[0] = 0
    max[1] = 0
    max[2] = 0
  }
  return { triangles: count, bounds: { min, max } }
}

/**
 * 3MF → 统一模型。
 *
 * 是 async 的，唯一原因是 deflate：3MF 允许把 XML 压进 ZIP，而解压走的是
 * 标准库的 DecompressionStream（流式 API，天生异步）。store 方式的包其实
 * 一路同步就能解完，但签名统一成 async，调用方不用去分支。
 *
 * 一个 `<item>` 出一个 part。3MF 的装配信息真正藏在 build 的 item 和
 * object 的 components 里，**必须逐级把变换乘进顶点**——否则两个镜像位置的
 * 零件会叠在原点，看起来像是「少了一半」。
 */
async function decode3mf(input) {
  const bytes = asBytes(input, 'decode3mf')
  const notes = []
  const entries = zipEntriesOf(bytes, notes)

  const wanted = '3d/3dmodel.model'
  let entry = entries.find((item) => item.name.toLowerCase() === wanted)
  if (!entry) {
    // 有的导出器写成 3D/3dModel.model，还有的干脆换个目录名。退到「唯一一个 .model」。
    const candidates = entries.filter((item) => /\.model$/i.test(item.name))
    if (candidates.length) {
      entry = candidates.find((item) => /^3d\//i.test(item.name)) || candidates[0]
      note(notes, `没找到标准的 3D/3dmodel.model，用了 ${entry.name}`)
    }
  }
  if (!entry) {
    throw new Error(
      `3MF 里找不到 3D 模型文件（3D/3dmodel.model）。包里有：${entries.map((item) => item.name).join('、') || '（空）'}`,
    )
  }

  const raw = await zipEntryBytes(bytes, entry)
  if (entry.method !== 0) note(notes, `模型是 ${entry.method === 8 ? 'deflate 压缩' : '未知压缩'}的，已解压`)
  let xml = new TextDecoder('utf-8', { fatal: false }).decode(raw)
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1)

  // ---- unit ----
  const modelMatch = xmlTagPattern('model').exec(xml)
  if (!modelMatch) throw new Error('3dmodel.model 里没有 <model> 根元素，这不像是一份 3MF')
  const modelAttrs = xmlAttributes(xml.slice(modelMatch.index, xmlTagEnd(xml, modelMatch.index) + 1))
  const unitName = String(modelAttrs.unit || 'millimeter').toLowerCase()
  let scale = UNIT_TO_MM[unitName]
  if (scale === undefined) {
    note(notes, `不认识的 3MF 单位 ${unitName}，按毫米处理`)
    scale = 1
  } else if (scale !== 1) {
    note(notes, `单位是 ${unitName}，已经换算成毫米（×${scale}）`)
  }

  // 3MF 的 <metadata name="Title"> 是可选的，而且很多导出器根本不写。
  // 标题在这个插件里只用于展示，取不到就用 'model'——不值得为它多写一层猜测。
  const metaTitle = xmlElements(xml, 'metadata')
    .map((item) => item.attrs)
    .find((attrs) => /^title$/i.test(attrs.name || ''))
  const title = cleanText(metaTitle && xmlUnescape(metaTitle.inner)) || 'model'

  // ---- basematerials：3MF 核心没有颜色，颜色只在这个扩展里 ----
  const resourcesMatch = xmlTagPattern('resources').exec(xml)
  const resourcesInner = resourcesMatch ? scanXml(xml, resourcesMatch.index, 'resources').inner : xml

  const palettes = new Map()
  for (const element of xmlElements(resourcesInner, 'basematerials')) {
    const id = Number(element.attrs.id)
    const colors = xmlLeafTags(element.inner, 'base').map((attrs) => hexOfDisplayColor(attrs.displaycolor))
    if (Number.isInteger(id)) palettes.set(id, colors)
  }

  const objects = new Map()
  const objectElements = xmlElements(resourcesInner, 'object')
  for (const element of objectElements) {
    const id = Number(element.attrs.id)
    if (Number.isInteger(id)) objects.set(id, element)
  }
  if (!objects.size) note(notes, '3MF 里一个 <object> 都没有')

  const colorOfObject = (attrs) => {
    const pid = Number(attrs.pid)
    const pindex = Number(attrs.pindex)
    if (!Number.isInteger(pid) || !Number.isInteger(pindex)) return ''
    const palette = palettes.get(pid)
    if (!palette) return ''
    return palette[pindex] || ''
  }

  /**
   * 递归展开一个 object：它自己的 mesh + 所有 component 的（各自带变换的）内容。
   * depth 上限 16 —— 3MF 允许 object 互相引用，写错一个环就能把栈打爆，
   * 而栈溢出在浏览器里表现为「整个标签页卡死」，比报个错难查得多。
   */
  const collect = (objectId, world, depth, sink, seen) => {
    if (depth > 16) {
      note(notes, 'object 的 components 嵌套超过 16 层，停止展开（很可能是循环引用）')
      return
    }
    if (seen.indexOf(objectId) >= 0) {
      note(notes, 'object 的 components 出现循环引用，已截断')
      return
    }
    const element = objects.get(objectId)
    if (!element) {
      note(notes, `引用的 object ${objectId} 不存在`)
      return
    }
    const meshMatch = xmlTagPattern('mesh').exec(element.inner)
    if (meshMatch) {
      const mesh = scanXml(element.inner, meshMatch.index, 'mesh')
      const base = sink.verts.length
      for (const attrs of xmlLeafTags(mesh.inner, 'vertex')) {
        const point = transformPoint(world, Number(attrs.x) || 0, Number(attrs.y) || 0, Number(attrs.z) || 0)
        sink.verts.push([point[0] * scale, point[1] * scale, point[2] * scale])
      }
      let bad = 0
      for (const attrs of xmlLeafTags(mesh.inner, 'triangle')) {
        const i0 = Number(attrs.v1)
        const i1 = Number(attrs.v2)
        const i2 = Number(attrs.v3)
        if (!Number.isInteger(i0) || !Number.isInteger(i1) || !Number.isInteger(i2)) {
          bad += 1
          continue
        }
        if (i0 === i1 || i1 === i2 || i0 === i2) {
          bad += 1
          continue
        }
        if (i0 < 0 || i1 < 0 || i2 < 0) {
          bad += 1
          continue
        }
        const localCount = sink.verts.length - base
        if (i0 >= localCount || i1 >= localCount || i2 >= localCount) {
          bad += 1
          continue
        }
        sink.faces.push({ indices: [base + i0, base + i1, base + i2], normal: null })
      }
      if (bad) note(notes, `跳过了 ${bad} 个下标不合法或退化的三角形`)
      if (!sink.color) sink.color = colorOfObject(element.attrs)
    }

    const componentsMatch = xmlTagPattern('components').exec(element.inner)
    if (componentsMatch) {
      const components = scanXml(element.inner, componentsMatch.index, 'components')
      const nextSeen = seen.concat([objectId])
      for (const attrs of xmlLeafTags(components.inner, 'component')) {
        const childId = Number(attrs.objectid)
        if (!Number.isInteger(childId)) continue
        const childWorld = multiplyMatrix(world, matrixOf3mf(attrs.transform))
        if (!sink.color) sink.color = colorOfObject(attrs)
        collect(childId, childWorld, depth + 1, sink, nextSeen)
      }
    }
  }

  const parts = []
  const makePart = (objectId, world, label) => {
    const sink = { verts: [], faces: [], color: '' }
    collect(objectId, world, 0, sink, [])
    if (!sink.faces.length) return null
    const element = objects.get(objectId)
    const name =
      cleanText(label) ||
      cleanText(element && element.attrs.name) ||
      cleanText(element && element.attrs.partnumber) ||
      `part ${parts.length + 1}`
    return {
      id: `p${parts.length + 1}`,
      label: name,
      color: sink.color || GLB_DEFAULT_COLOR,
      verts: sink.verts,
      faces: sink.faces,
    }
  }

  // ---- build：真正的顶层摆放 ----
  const buildMatch = xmlTagPattern('build').exec(xml)
  const items = buildMatch ? xmlLeafTags(scanXml(xml, buildMatch.index, 'build').inner, 'item') : []
  for (const attrs of items) {
    const objectId = Number(attrs.objectid)
    if (!Number.isInteger(objectId)) continue
    const part = makePart(objectId, matrixOf3mf(attrs.transform), '')
    if (part) parts.push(part)
  }

  if (!parts.length) {
    // 没有 build（或者 build 是空的）：把没被任何 component 引用的 object 当顶层。
    // 严格说这种文件「什么都不该显示」，但把零件齐备的文件直接解成空模型，
    // 对着屏幕的人完全无从下手——所以照画，并且记一句。
    const referenced = new Set()
    for (const element of objectElements) {
      const componentsMatch = xmlTagPattern('components').exec(element.inner)
      if (!componentsMatch) continue
      for (const attrs of xmlLeafTags(scanXml(element.inner, componentsMatch.index, 'components').inner, 'component')) {
        referenced.add(Number(attrs.objectid))
      }
    }
    for (const [id] of objects) {
      if (referenced.has(id)) continue
      const part = makePart(id, IDENTITY, '')
      if (part) parts.push(part)
    }
    if (parts.length) note(notes, '文件里没有可用的 <build>，按「没被引用的 object」当顶层来画')
  }
  if (!parts.length) note(notes, '这份 3MF 里没有任何可画的三角面')

  // ---- 法线 ----
  for (const part of parts) {
    for (const face of part.faces) {
      face.normal = faceNormalAt(part.verts, face.indices[0], face.indices[1], face.indices[2], null)
    }
  }

  const summary = glbSummaryOf(parts, parts.reduce((sum, part) => sum + part.faces.length, 0))
  return { format: '3mf', title: 'model', parts, notes, triangles: summary.triangles, bounds: summary.bounds }
}

// ---------------------------------------------------------------------------
// PLY 解码
// ---------------------------------------------------------------------------

/** PLY 的属性类型 → [字节数, DataView 取法]。 */
const PLY_TYPE_LAYOUT = {
  char: [1, 'getInt8'],
  int8: [1, 'getInt8'],
  uchar: [1, 'getUint8'],
  uint8: [1, 'getUint8'],
  short: [2, 'getInt16'],
  int16: [2, 'getInt16'],
  ushort: [2, 'getUint16'],
  uint16: [2, 'getUint16'],
  int: [4, 'getInt32'],
  int32: [4, 'getInt32'],
  uint: [4, 'getUint32'],
  uint32: [4, 'getUint32'],
  float: [4, 'getFloat32'],
  float32: [4, 'getFloat32'],
  double: [8, 'getFloat64'],
  float64: [8, 'getFloat64'],
}

/**
 * 按字节切出来的 latin1 字符串。
 *
 * 这里**故意不用 TextDecoder('latin1')**：按 WHATWG 的编码标准，`latin1`
 * 其实是 windows-1252 的别名，0x80-0x9F 那几个码位会被映射成别的字符。
 * 虽然字节偏移仍然一一对应，但头部里万一有那种字节，拼出来的行就变了样。
 * 手写循环是 1 字节 = 1 码位，绝对可控——头部要靠它算 body 的字节偏移，不能含糊。
 */
function latin1Text(bytes, start, end) {
  let out = ''
  const stop = Math.min(end, bytes.length)
  for (let at = start; at < stop; at += 4096) {
    out += String.fromCharCode.apply(null, bytes.subarray(at, Math.min(at + 4096, stop)))
  }
  return out
}

/**
 * 解析 PLY 头部。
 *
 * 头是纯 ASCII，`end_header` 后面跟一个换行，之后的字节就是 body。
 * 返回里带 bodyStart，是因为**body 可能是二进制**——不能整份当文本解码，
 * 只能靠头部算出来的这个字节偏移切。
 */
function plyHeaderOf(bytes, notes) {
  // 正常头几百字节，但要素多、带一堆 property 的头也见过几 KB。给 256KB 上限，
  // 超过就只能认为这不是 PLY（免得在几十 MB 的二进制上跑一次全文搜索）。
  const limit = Math.min(bytes.length, 262144)
  const head = latin1Text(bytes, 0, limit)
  const marker = head.indexOf('end_header')
  if (!head.startsWith('ply') || marker < 0) throw new Error('不是 PLY：开头不是 ply，或者找不到 end_header')
  const newline = head.indexOf('\n', marker)
  const bodyStart = newline < 0 ? marker + 'end_header'.length : newline + 1

  const lines = head.slice(0, marker).split(/\r?\n/)
  let format = ''
  const elements = []
  let current = null
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    const tokens = line.split(/\s+/)
    if (tokens[0] === 'format') {
      format = tokens[1] || ''
      continue
    }
    if (tokens[0] === 'comment' || tokens[0] === 'obj_info') continue
    if (tokens[0] === 'element') {
      // PLY 的元素是**顺序**的：vertex 一定排在 face 前面，body 就按这个顺序落。
      current = { name: tokens[1] || '', count: Number(tokens[2]) || 0, properties: [] }
      elements.push(current)
      continue
    }
    if (tokens[0] === 'property' && current) {
      if (tokens[1] === 'list') {
        current.properties.push({ name: tokens[4] || '', isList: true, countType: tokens[2] || 'uchar', itemType: tokens[3] || 'int' })
      } else {
        current.properties.push({ name: tokens[2] || '', isList: false, type: tokens[1] || 'float' })
      }
    }
  }
  if (!elements.length) note(notes, 'PLY 头部没有 element 声明')
  return { format, elements, bodyStart }
}

/** 属性名归一：`vertex_indices` / `vertex_index` / `VertexIndices` 都是同一个东西。 */
function plyKey(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** 顶点色通道：`red` / `r` / `diffuse_red` 都认，返回该属性在记录里的名字。 */
function plyChannel(properties, candidates) {
  for (const property of properties) {
    if (property.isList) continue
    const key = plyKey(property.name)
    if (candidates.indexOf(key) >= 0) return property
  }
  return null
}

/** 颜色分量 → 0-255。float 是 0-1；signed char 的负值是「溢出」而不是真的负数。 */
function plyChannelValue(value, property) {
  const number = Number(value)
  if (!Number.isFinite(number)) return 0
  const type = String(property.type || '').toLowerCase()
  if (type === 'float' || type === 'float32' || type === 'double' || type === 'float64') {
    return Math.max(0, Math.min(255, Math.round((number <= 1 ? number : number / 255) * 255)))
  }
  // `property char red` 是很常见的写法，而 200 会被读成 -56。按有符号类型补回 256。
  if (number < 0) return Math.max(0, Math.min(255, number + 256))
  return Math.max(0, Math.min(255, Math.round(number)))
}

/**
 * PLY → 统一模型。
 *
 * 一个 PLY 就是一个 part：这种格式本身没有装配概念，硬造分组只会骗人。
 *
 * 头部里**属性顺序不能假定**（这是 PLY 最容易踩的一条）：
 * `x y z` 未必是前三个，中间常常夹着 `nx ny nz` 或 `red green blue alpha`，
 * 二进制模式下这些还直接决定每个顶点的字节宽度。所以这里严格按 property
 * 列表逐项读，最后再按**名字**去取 x/y/z/颜色。
 */
function decodePly(input) {
  const bytes = asBytes(input, 'decodePly')
  const notes = []
  const header = plyHeaderOf(bytes, notes)

  const format = header.format.toLowerCase()
  const isBinary = format.indexOf('binary') === 0
  const bigEndian = format.indexOf('big_endian') >= 0
  if (!isBinary && format !== 'ascii') {
    throw new Error(`不认识的 PLY 格式 ${header.format || '（没写）'}，只认 ascii / binary_little_endian / binary_big_endian`)
  }

  const records = new Map()
  if (isBinary) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let at = header.bodyStart
    for (const element of header.elements) {
      const list = []
      for (let index = 0; index < element.count; index += 1) {
        const record = {}
        for (const property of element.properties) {
          if (property.isList) {
            const countSpec = PLY_TYPE_LAYOUT[String(property.countType).toLowerCase()]
            const itemSpec = PLY_TYPE_LAYOUT[String(property.itemType).toLowerCase()]
            if (!countSpec || !itemSpec) throw new Error(`PLY 里出现了不认识的属性类型 ${property.countType} / ${property.itemType}`)
            if (at + countSpec[0] > bytes.length) throw new Error('PLY 的二进制数据在读到面之前就结束了')
            const count = view[countSpec[1]](at, !bigEndian)
            at += countSpec[0]
            const values = new Array(Math.max(0, count))
            for (let k = 0; k < count; k += 1) {
              if (at + itemSpec[0] > bytes.length) throw new Error('PLY 的二进制数据在列表中途结束了')
              values[k] = view[itemSpec[1]](at, !bigEndian)
              at += itemSpec[0]
            }
            record[property.name] = values
          } else {
            const spec = PLY_TYPE_LAYOUT[String(property.type).toLowerCase()]
            if (!spec) throw new Error(`PLY 里出现了不认识的属性类型 ${property.type}`)
            if (at + spec[0] > bytes.length) throw new Error('PLY 的二进制数据提前结束了')
            record[property.name] = view[spec[1]](at, !bigEndian)
            at += spec[0]
          }
        }
        list.push(record)
      }
      records.set(element.name.toLowerCase(), list)
    }
  } else {
    // ASCII：整份尾部当文本切词。切词而不是逐行 split，是因为有的导出器会把
    // 一条记录折成多行，而 PLY 的白名单里空白本来就是分隔符。
    const text = latin1Text(bytes, header.bodyStart, bytes.length)
    const tokens = text.split(/\s+/)
    let cursor = 0
    for (const element of header.elements) {
      const list = []
      for (let index = 0; index < element.count; index += 1) {
        const record = {}
        for (const property of element.properties) {
          if (property.isList) {
            const count = Number(tokens[cursor++])
            if (!Number.isFinite(count) || count < 0) throw new Error('PLY 的 ASCII 数据里列表长度不合法，文件可能截断了')
            const values = new Array(count)
            for (let k = 0; k < count; k += 1) values[k] = Number(tokens[cursor++])
            record[property.name] = values
          } else {
            const value = Number(tokens[cursor++])
            if (!Number.isFinite(value)) throw new Error(`PLY 的 ASCII 数据提前结束了（element ${element.name}）`)
            record[property.name] = value
          }
        }
        list.push(record)
      }
      records.set(element.name.toLowerCase(), list)
    }
  }

  const vertexElement = header.elements.find((element) => element.name.toLowerCase() === 'vertex')
  const faceElement = header.elements.find((element) => element.name.toLowerCase() === 'face')
  const vertexRecords = vertexElement ? records.get('vertex') || [] : []
  const faceRecords = faceElement ? records.get('face') || [] : []
  if (!vertexElement) note(notes, 'PLY 里没有 vertex 元素')

  const vertexProperties = vertexElement ? vertexElement.properties : []
  const keyOf = (candidates) => {
    for (const candidate of candidates) {
      const found = vertexProperties.find((property) => !property.isList && plyKey(property.name) === candidate)
      if (found) return found.name
    }
    return null
  }
  const xKey = keyOf(['x'])
  const yKey = keyOf(['y'])
  const zKey = keyOf(['z'])
  if (xKey === null || yKey === null || zKey === null) throw new Error('PLY 的 vertex 里找不到 x / y / z 三个坐标属性')

  const redProperty = plyChannel(vertexProperties, ['red', 'r', 'diffusered'])
  const greenProperty = plyChannel(vertexProperties, ['green', 'g', 'diffusegreen'])
  const blueProperty = plyChannel(vertexProperties, ['blue', 'b', 'diffuseblue'])

  const verts = []
  const colorCount = new Map()
  let firstColor = ''
  for (const record of vertexRecords) {
    verts.push([Number(record[xKey]), Number(record[yKey]), Number(record[zKey])])
    if (redProperty && greenProperty && blueProperty) {
      const r = plyChannelValue(record[redProperty.name], redProperty)
      const g = plyChannelValue(record[greenProperty.name], greenProperty)
      const b = plyChannelValue(record[blueProperty.name], blueProperty)
      const hex = `#${hex2(r)}${hex2(g)}${hex2(b)}`
      colorCount.set(hex, (colorCount.get(hex) || 0) + 1)
    }
  }
  if (redProperty && greenProperty && blueProperty && colorCount.size) {
    // PLY 的颜色是**逐顶点**的，而统一模型只给每个 part 一个颜色。
    // 取出现次数最多的那个顶点色：单色零件（常见情形）能原样还原，
    // 七彩的点云至少能给出一个「主色」，不会变成一块随机色。
    let best = -1
    for (const [hex, count] of colorCount) {
      if (count > best) {
        best = count
        firstColor = hex
      }
    }
    if (colorCount.size > 1) note(notes, `顶点色有 ${colorCount.size} 种，取了出现最多的 ${firstColor}`)
  } else if (vertexProperties.some((property) => /color/i.test(property.name))) {
    note(notes, '这份 PLY 的颜色不是 red/green/blue 三通道，没认出来，用了默认色')
  }

  // ---- 面：多边形一律扇形三角化 ----
  const listProperty = faceElement
    ? faceElement.properties.find(
        (property) =>
          property.isList && ['vertexindices', 'vertexindex'].indexOf(plyKey(property.name)) >= 0,
      ) || faceElement.properties.find((property) => property.isList)
    : null
  if (faceElement && !listProperty) note(notes, 'PLY 的 face 里没有列表属性，面全部忽略')

  const faces = []
  let degenerate = 0
  if (listProperty) {
    for (const record of faceRecords) {
      const ring = record[listProperty.name]
      if (!Array.isArray(ring)) continue
      for (let index = 1; index + 1 < ring.length; index += 1) {
        const i0 = Math.round(Number(ring[0]))
        const i1 = Math.round(Number(ring[index]))
        const i2 = Math.round(Number(ring[index + 1]))
        if (!Number.isInteger(i0) || !Number.isInteger(i1) || !Number.isInteger(i2)) {
          degenerate += 1
          continue
        }
        if (i0 === i1 || i1 === i2 || i0 === i2) {
          degenerate += 1
          continue
        }
        if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= verts.length || i1 >= verts.length || i2 >= verts.length) {
          degenerate += 1
          continue
        }
        faces.push({ indices: [i0, i1, i2], normal: null })
      }
    }
  }
  if (degenerate) note(notes, `跳过了 ${degenerate} 个下标不合法或退化的三角形`)

  const parts = []
  if (verts.length && faces.length) {
    const part = { id: 'p1', label: 'part 1', color: firstColor || GLB_DEFAULT_COLOR, verts, faces }
    for (const face of part.faces) {
      face.normal = faceNormalAt(verts, face.indices[0], face.indices[1], face.indices[2], null)
    }
    parts.push(part)
  }
  if (!verts.length) note(notes, '这份 PLY 里没有顶点')

  const summary = glbSummaryOf(parts, faces.length)
  return { format: 'ply', title: 'model', parts, notes, triangles: summary.triangles, bounds: summary.bounds }
}


export { MESH_EXTENSIONS, decode3mf, decodeGlb, decodeObj, decodePly, decodeStl, encode3mf, encodeAsciiStl, encodeObj, encodePly, sniffMeshFormat }

// __MESH_CODEC_END__
