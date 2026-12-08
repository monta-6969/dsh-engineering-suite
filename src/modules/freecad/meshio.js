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
export const MESH_EXTENSIONS = ['.stl', '.obj', '.glb', '.gltf', '.ply', '.3mf', '.step', '.stp']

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
export function sniffMeshFormat(input, name) {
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
export function decodeStl(input) {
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
export function decodeObj(text) {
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
export function encodeObj(parts, options) {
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
export function encodeAsciiStl(parts, options) {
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
