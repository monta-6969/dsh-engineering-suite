/**
 * freecad 草稿 —— 浏览器半边。
 *
 * 两个座位：
 *   1. 右栏标签页 `sidebar.right.pane.tab`（key = 本插件 id），实时画板；
 *   2. `shell.overlay` 里一个不渲染东西的 Watcher，只负责第一次收到草稿时把标签页打开。
 *
 * 对话里不接管工具行：默认工具行已经会渲染摘要文本与图片，接管反而可能把它们藏起来。
 *
 * 数据来自 Host 半边的 `/api/freecad-draft/state` 与 SSE `/api/freecad-draft/events`。
 * 几何与渲染内核由 build.mjs 从 core.js 原样注入，两边保证一致。
 */
window.__ModuleLoader__.load({
  id: 'dsh-freecad-draft',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement

    // __CORE_START__ 以下整段由 node build.mjs 从 core.js 生成，不要手改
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

    // __MESH_CODEC_END__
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

    const DESIGN_SCHEMA = 'draft-design/1'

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
    const DELIVERY_LEVELS = {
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

    const DELIVERY_KEYS = Object.keys(DELIVERY_LEVELS)

    /**
     * 任务类型。它决定**哪一类验证有意义**，而不是决定画什么。
     *
     * 同一个「滑台」，写 motion 要量它走多少；写 locate 要查它夹住没有；
     * 写 structure 要查受力路径。三种问法用同一个入口，这是「同一套机制跨类型」的落点。
     */
    const TASK_KINDS = {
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

    const TASK_KEYS = Object.keys(TASK_KINDS)

    /** 关系语义。**同轴只证同轴，传扭需要独立依据**——这几类是分开的，不许互相冒充。 */
    const RELATION_KINDS = {
      locate: { key: 'locate', label: '几何定位', note: '面贴面 / 孔配孔：只说明位置对得上' },
      dof: { key: 'dof', label: '自由度', note: '明确保留或限制的自由度；止转、导向写这个' },
      motion: { key: 'motion', label: '运动转换', note: '转动↔移动（丝杠、齿条、凸轮）' },
      rigid: { key: 'rigid', label: '刚性连接', note: '焊/栓/压/销：两件一起动' },
      support: { key: 'support', label: '支承', note: '轴承受力、机架顶住' },
      contact: { key: 'contact', label: '允许接触', note: '有意贴着，不算穿模' },
    }

    const RELATION_KEY_LIST = Object.keys(RELATION_KINDS)

    /** 证据状态。`不适用` 必须有任务依据——否则它就是「没查」的遮羞布。 */
    const EVIDENCE_STATUS = {
      pending: '待建',
      insufficient: '证据不足',
      failed: '失败',
      passed: '通过',
      na: '不适用',
    }

    const OBLIGATION_STATUS = Object.keys(EVIDENCE_STATUS)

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
    const FROM = { user: 'user', model: 'model', measured: 'measured' }

    /**
     * 「量什么」的合法取值。
     *
     * `distance` 和 `displacement` 是同一件事：用户说的是「走了多少毫米」，
     * 提示词里的示例写的是 `displacement`。只认一个就会让另一个静默降级成默认值，
     * 而默认值恰好也是位移 —— 于是**看起来没坏，其实「量什么」被换掉了**
     * （比如写了 `rotation` 打成 `rot`，就变成量位移了）。所以两个都收，统一成 displacement。
     */
    const OBSERVABLE_QUANTITIES = ['displacement', 'distance', 'rotation', 'angle', 'clamp', 'load-path']

    /** 归一化的量名：distance → displacement，其余原样。 */
    function observableQuantityOf(value) {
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
    function mergeDesign(previous, patch) {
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
    function normalizeDesign(input, options) {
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

    function emptyDesign(requirements) {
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
    function designIsEmpty(design) {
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
    function invariantViolations(previous, next, decisions, options) {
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
    function invariantsFor(scope, board, hint) {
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
    /**
     * 用户提示词原件：**把用户说过的话原样存进板里，不经手模型**。
     *
     * 为什么要有这个模块。
     *
     * 现在板里记着 `design.requirements.source.user`，但那是**模型转述的要点**，
     * 每条还被截到 200 字。两份东西差得很远：
     *
     *   · 模型转述会漏。用户说「电机别超过 200W，去年那台烧过」，
     *     要点里可能只剩「功率 200W」——后半句是**理由**，而理由是后面所有取舍的依据。
     *   · 换个会话、换个模型，`source.user` 就是上一任模型的摘要。
     *     新任看不到原话，只能看到摘要，于是**同一句话会被越传越少**。
     *   · 「无准备交接」要的正是**原话**：新会话不该重新问一遍用户已经说过的要求，
     *     也不该拿一份别人嚼过的要点当事实。
     *
     * 所以这里绕开模型：直接从**会话日志**里读 `user/message` 事件，
     * 把用户本人的原话抄进 `board.prompts`。模型碰不到这条链路——
     * 它既不需要记得写，也没法改写。
     *
     * ## 只收 `source.kind === 'user'`
     *
     * 这一条是实测出来的，不是想象的。会话日志里的 `user/message` 事件**不都是用户说的话**：
     *
     *   | `source.kind`      | 是什么                                            |
     *   |--------------------|---------------------------------------------------|
     *   | `user`             | 用户本人打的字                                    |
     *   | `runtime-context`  | 运行时塞进来的 `<system-reminder>`（工作目录、技能表） |
     *   | `video-digest`     | 插件把录屏转成文字后投进来的                      |
     *   | `eplan-bootstrap`  | 插件开工前代查的环境事实                          |
     *
     * 实测某次会话：4 条 `user/message` 里只有 **1 条**是用户本人说的，
     * 而 `eplan-bootstrap` 那条的正文开头自己就写着「这条不是用户说的话」。
     *
     * 全部收下的后果很具体：板里会堆满用户**从没说过**的话，而这个功能的用途正是
     * 「别让新会话重新问一遍」——到时候模型会把插件写的环境说明当成用户的要求去执行，
     * 而真正的原话被埋在里面。
     *
     * 所以：**白名单，不是黑名单**。只认 `kind === 'user'`，其余一律不收；
     * 认不出来源（没有 `source`）也不收——宁可少收一条，不可收错一条。
     */

    /** 一条提示词最长存多少字。超了截断并**留下原文长度**，别让人以为原话就这么长。 */
    const PROMPT_MAX_CHARS = 4000

    /** 板上最多留多少条。超出丢最老的。 */
    const PROMPT_MAX_COUNT = 60

    /**
     * 这条消息是**用户本人**说的吗。
     *
     * 只认 `source.kind === 'user'`。没有 source 的不认——认不出来源就当不是用户说的，
     * 因为错收一条注入消息的代价，比少收一条用户消息大得多：
     * 前者会让模型把插件的说明当作用户要求去执行。
     */
    function promptFromUser(message) {
      const source = message && typeof message === 'object' ? message.source : null
      return !!source && typeof source === 'object' && source.kind === 'user'
    }

    /** 把一条 user/message 的 content 摊平成正文。图片等非文本块只记个数。 */
    function promptTextOf(message) {
      const blocks = Array.isArray(message && message.content) ? message.content : []
      const texts = []
      let other = 0
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
        else other += 1
      }
      return { text: texts.join('\n').trim(), other }
    }

    /**
     * 一部会话日志 → 用户提示词列表（按 seq 升序）。
     *
     * 只做「挑出来」和「定形」，不做去重和截断——那是 `mergePrompts` 的事。
     * 分开是因为「日志里有什么」和「板上留什么」是两个判断，混在一起以后
     * 改一个必然动到另一个。
     */
    function promptsFromEvents(events) {
      const out = []
      for (const event of Array.isArray(events) ? events : []) {
        if (!event || event.type !== 'user/message') continue
        const message = event.data
        if (!promptFromUser(message)) continue
        const { text, other } = promptTextOf(message)
        // 空消息（只发了个图、或撤回了）不占位置——它没有可交接的内容。
        if (!text) continue
        out.push({
          // 用 seq 当 id：日志里的位置是**唯一**不会撞的编号。
          // 不用时间戳：同一毫秒内发两条就撞了，而撞了会静默合并成一条。
          id: `seq-${event.seq}`,
          seq: Number(event.seq) || 0,
          at: typeof event.time === 'number' ? new Date(event.time).toISOString() : '',
          text,
          // 非文本块（图、文件）的个数：让人知道「这条还有东西没记」，
          // 而不是以为提示词就这么短。
          blocks: other,
        })
      }
      return out
    }

    /**
     * 合并进板上已存的提示词：**按 seq 增量追加，已有的原样留着**。
     *
     * 为什么不整份替换成日志里的最新结果：
     * 日志会被压缩、会被归档、`DSH_HOME` 也可能换。板是**要比日志活得久**的那一份
     * （它跟着 `.draftboard` 出门）。整份替换等于让板变成日志的投影——
     * 日志一没了，用户说过的原话跟着没。
     *
     * 所以是「只增不改」：已有的不覆盖（用户说过的话不该被后来的版本改写），
     * 新的按 seq 排序插进去。
     */
    function mergePrompts(existing, incoming) {
      const have = new Map()
      const out = []
      for (const item of Array.isArray(existing) ? existing : []) {
        const one = normalizePrompt(item)
        if (!one || have.has(one.id)) continue
        have.set(one.id, true)
        out.push(one)
      }
      for (const item of Array.isArray(incoming) ? incoming : []) {
        const one = normalizePrompt(item)
        if (!one || have.has(one.id)) continue
        have.set(one.id, true)
        out.push(one)
      }
      out.sort((a, b) => a.seq - b.seq)
      // 超出上限丢最老的，并且**记下丢了几条**——不然「一共 3 条」会是一个谎。
      const dropped = Math.max(0, out.length - PROMPT_MAX_COUNT)
      return { prompts: dropped ? out.slice(dropped) : out, dropped }
    }

    /** 归一化一条：不认识的形状返回 null（宁可丢，不可塞半条进去）。 */
    function normalizePrompt(raw) {
      if (!raw || typeof raw !== 'object') return null
      const seq = Number(raw.seq)
      const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : Number.isFinite(seq) ? `seq-${seq}` : ''
      if (!id) return null
      const text = typeof raw.text === 'string' ? raw.text.trim() : ''
      if (!text) return null
      // 截断要**说出来**：存进去的是截断后的文本，但原文多长得留着，
      // 否则读的人会以为用户就说了这么点。
      const truncated = text.length > PROMPT_MAX_CHARS
      return {
        id,
        seq: Number.isFinite(seq) ? seq : 0,
        at: typeof raw.at === 'string' ? raw.at : '',
        text: truncated ? text.slice(0, PROMPT_MAX_CHARS) : text,
        ...(truncated ? { fullLength: text.length } : {}),
        ...(Number(raw.blocks) > 0 ? { blocks: Number(raw.blocks) } : {}),
      }
    }

    /**
     * 提示词列表 → 一段可读原文。
     *
     * 给工具输出用。**不做摘要**——这个功能的全部意义就是给原话；
     * 在这里再总结一遍就等于又经过一次转述。
     */
    function promptsText(prompts, options) {
      const opts = options || {}
      const list = Array.isArray(prompts) ? prompts : []
      if (!list.length) {
        return '这块板里还没有存过用户的原话。\n'
          + '（每次调工具时会自动从会话日志同步。如果用户确实还没说过话，这里就是空的。）'
      }
      const from = Number.isInteger(opts.from) && opts.from >= 0 ? opts.from : 0
      const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 10
      // 取「从最近往前数第 from 条」起、往前 limit 条。
      //
      // 这一段原来写成了 `list.slice(list.length - 1 - from).slice(-limit)`：
      // 第一个 slice 取的是「从第 N 条一直到末尾」——那永远包含最后一条，
      // 而 `from` 的本意是**跳过最近的几条**去看更早的。于是 `from:2, limit:1`
      // 返回的还是最新那条，翻页完全没用（实测撞到的）。
      //
      // 正确的窗口：end = 末尾 - from，begin = max(0, end - limit)。
      // 顺序保持**从旧到新**（人要按时间读），所以直接取 [begin, end) 这一段。
      const end = Math.max(0, list.length - from)
      const begin = Math.max(0, end - limit)
      const slice = list.slice(begin, end)
      // from 超过总数 = 翻过头了。不许显示成「第 1–0 条」那种空页——
      // 那看着像「一条都没有」，而实际上只是走过头了。要说清并把他送回去。
      if (!slice.length) {
        return `用户原话 · 共 ${list.length} 条\n\n`
          + `from:${from} 已经超过总数了（一共 ${list.length} 条），这里是空的。\n`
          + '看最近的用 from:0。'
      }
      const head = `用户原话 · 共 ${list.length} 条${list.length > slice.length ? `，这里显示第 ${begin + 1}–${end} 条` : ''}`
      const lines = [head]
      for (const item of slice) {
        const when = item.at ? item.at.replace('T', ' ').slice(0, 16) : ''
        const cut = item.fullLength ? `（原话 ${item.fullLength} 字，这里截到 ${item.text.length}）` : ''
        const extra = item.blocks ? `（另有 ${item.blocks} 个非文字块，没有存进来）` : ''
        lines.push('')
        lines.push(`[${item.id}]${when ? ` ${when}` : ''}${cut}${extra}`)
        lines.push(item.text)
      }
      if (list.length > slice.length) {
        lines.push('')
        // 说清**两头**各还有多少：只说「还有 N 条」的话，翻到中间时分不清哪边还有。
        //
        // 「下一页的 from」必须**按实际算出来的位置**给，不能凭印象写。
        // 这里踩过一次：正文说「from:1 接着往更早看」，而正确的值是 2——
        // 照着它翻，第二次看到的还是已经看过的那批，人会觉得翻页功能是坏的。
        // 指引写错比不给指引更坏：至少没有指引时，人会自己试。
        const newer = list.length - end
        const older = begin
        const bits = []
        if (newer > 0) bits.push(`更新的 ${newer} 条`)
        if (older > 0) bits.push(`更早的 ${older} 条`)
        const tips = []
        if (older > 0) {
          // 下一页的 from 是 `from + limit`，**两个都不是凭直觉能猜对的写法**。
          //
          // 这里连着踩过两次，都表现为「指引写着，但照着走会漏」：
          //   · 写成 `end`（= length - from）：`limit:2` 看到第 5–6 条时给出 from:6，
          //     而 from:6 已经是空页，等于说「往后再没有了」，其实还有 4 条。
          //   · 写成 `begin`（= end - limit）：给出 from:4，算出来是第 1–2 条，
          //     把第 3、4 条整页跳过去了——实测照着翻，6 条只看到 4 条。
          //
          // 正确关系：窗口是 [end-limit, end)，end = length - from。
          // 再往前一页要让新的 end 落在这一页的 begin 上，即 length - from' = end - limit，
          // 解出来 **from' = from + limit**。
          //
          // 用 older（begin > 0）当条件也是对的：begin 一旦夹到 0 就没有更早的了，
          // 而 begin = end - limit > 0 时 from' = from + limit 必然 ≤ length - 1，算出来不会是空页。
          tips.push(`再往更早看用 from:${from + limit}`)
        } else {
          // 走到最早端要**明确说出来**。
          // 不说的话，「没显示的：更新的 4 条。」这句读起来像是还有更早的没给，
          // 而照着读的人会停在这里，以为翻页断了（实测走到这里就停了）。
          tips.push('已经是最早一条，不用再往前翻了')
        }
        // 往回走给**最近的那一页**（from - limit），不给 from:0。
        // 给 from:0 会从第 1–2 条直接弹到最新，中间那几页想看还得重新猜；
        // from - limit 是往前一页，两步之间的 from 差正好是一个 limit，读的人能自己接着走。
        if (newer > 0) tips.push(`往回一页（更新些的）用 from:${Math.max(0, from - limit)}`)
        lines.push(`没显示的：${bits.join('、')}。${tips.join('；')}。`)
      }
      return lines.join('\n')
    }
    /**
     * 内核：几何（形状 / 投影 / 装配）+ 渲染（投影到画布）。
     *
     * 这一份文件是唯一真源，三处共用：
     *   1. Host（tools.js / index.js）：算出形状、写摘要
     *   2. 浏览器主线程：build.mjs 注入 client.js，Worker 起不来时兜底
     *   3. 渲染 Worker：build.mjs 拼进 worker.js
     * 所以这里不能出现 node: 内置模块，也不能碰 window / document。
     *
     * 网格编解码（STL / OBJ / GLB / glTF / 3MF / PLY）走的是下面这条 import。
     * 它和「三处共用」并不矛盾：meshcodec.js 是 meshio.js + glb.js 的合并产物，
     * build.mjs 注入 client/worker 时**把它也一起注入**（同一份代码、同一个作用域），
     * 而这里的 import 只是让 node 侧（测试、export.js）能把它当 ESM 用。
     * 换句话说：这份 import 在浏览器里会被 build.mjs 剥掉，靠注入的那份顶上。
     */

    /**
     * 草稿板的几何内核：归一化 → 网格 → 特征边 → 正交投影 → 可绘制列表。
     *
     * 这一份源码同时被两个运行时使用：
     *   - Host 半边（index.js / tools.js / host.js）直接 import；
     *   - 浏览器半边（client.js）与渲染 Worker（worker.js）由 build.mjs 注入。
     * 所以这里**不能有任何 import、不能碰 Node 或 DOM**，只用纯函数 + 常量。
     *
     * 三级详细度（板上自动判定，不由模型声明）：
     *   L0 构想  只有原语：形状 + 尺寸 + 颜色 + 确信度
     *   L1 构造  零件有了特征（孔 / 凸台 / 槽）或端口
     *   L2 装配  出现了接头（显式或自动）或镶套
     *
     * 画法：每个零件先编译成「世界空间顶点 + 面（可带孔环）+ 特征边」，之后每换一个相机只重新投影。
     * 特征边 = 只画折痕边（两面夹角 > 32°）、边界边和轮廓边，光滑面因此不会出现「分面线」。
     *
     * 单位：毫米；坐标：Z 轴朝上；角度：度（对外）/ 弧度（内部）。
     */

    const SHAPES = {
      box: { dims: 3, defaults: [40, 40, 40], flat: true },
      plate: { dims: 3, defaults: [80, 40, 6], flat: true },
      cylinder: { dims: 2, defaults: [40, 40], axial: true },
      rod: { dims: 2, defaults: [12, 80], axial: true },
      sphere: { dims: 1, defaults: [40] },
      cone: { dims: 3, defaults: [40, 0, 40], axial: true },
      torus: { dims: 2, defaults: [60, 10] },
      capsule: { dims: 2, defaults: [30, 60] },
      sleeve: { dims: 2, defaults: [16, 20], axial: true, tube: true },
      // ---- 机构形态：写 shape 就长成那个零件，不是圆柱加说明文字 -------------
      gear: { dims: 2, defaults: [120, 14], axial: true, mech: '直齿轮' },
      helical: { dims: 2, defaults: [120, 24], axial: true, mech: '斜齿轮' },
      herringbone: { dims: 2, defaults: [120, 30], axial: true, mech: '人字齿轮' },
      bevel: { dims: 2, defaults: [100, 22], axial: true, mech: '锥齿轮' },
      sprocket: { dims: 2, defaults: [100, 12], axial: true, mech: '链轮' },
      pulley: { dims: 2, defaults: [80, 30], axial: true, mech: '带轮' },
      worm: { dims: 2, defaults: [40, 120], axial: true, mech: '蜗杆' },
      screw: { dims: 2, defaults: [24, 200], axial: true, mech: '丝杠' },
      ratchet: { dims: 2, defaults: [90, 10], axial: true, mech: '棘轮' },
      geneva: { dims: 2, defaults: [80, 10], axial: true, mech: '槽轮' },
      cam: { dims: 3, defaults: [80, 20, 12], mech: '凸轮' },
      rack: { dims: 3, defaults: [200, 24, 20], flat: true, mech: '齿条' },
      link: { dims: 3, defaults: [120, 18, 8], flat: true, mech: '连杆' },
      spring: { dims: 3, defaults: [20, 60, 6], axial: true, mech: '弹簧' },
      bearing: { dims: 3, defaults: [52, 25, 12], axial: true, mech: '轴承' },
      // ---- 紧固件与结构件：装配里真正占件数的往往是这些 ----------------
      // 螺钉按「原理」画：杆 + 头（内六角是一个凹六边形）。真实螺纹是几千个三角面，
      // 一块板装两百颗螺钉就到千万级了，画板上看不出差别——见「显示模式」。
      bolt: { dims: 3, defaults: [8, 30, 0], axial: true, mech: '螺钉' },
      nut: { dims: 2, defaults: [13, 6.5], axial: true, mech: '螺母' },
      washer: { dims: 3, defaults: [16, 8.4, 1.6], axial: true, mech: '垫圈' },
      // 叉架：U 形，托住轴端的那种（叉口朝 +Y，槽宽 dims[2]）。
      yoke: { dims: 3, defaults: [40, 50, 12], mech: '叉架' },
      // 角码 / L 形支架：两个板面互成直角，装配里最常见的那种连接件。
      bracket: { dims: 3, defaults: [30, 30, 4], mech: '角码' },
      // 圆柱销 / 定位销：光杆，没有头也没有螺纹，直径就是公称。
      //
      // 为什么它不能并进 bolt：bolt 的 dims 是 [大径, 杆长, 头高]，销只有 [直径, 长度]，
      // 而且 fasten 那一整套检查（螺纹配孔、配螺母垫圈）对销完全不适用——
      // 把销塞进 bolt 会让检查器去查一颗没有螺纹的东西拧不拧得住。
      pin: { dims: 2, defaults: [8, 40], axial: true, mech: '圆柱销' },
      // 外部网格：从 STL / OBJ / GLB / 3MF 读进来的东西。
      //
      // 它和别的形状不是一类：别的形状由 dims 决定外形，这一件的外形在 `mesh` 里，
      // dims 只当**包围盒**用（也必须有默认值，否则 extent 一算就崩）。
      // 这样做的好处是加载进来的模型不用另开一条渲染路径——compileBoard 照常拿到
      // 顶点和面，投影、上色、遮挡、导出全都照旧，外部模型在板子上就是一件普通零件。
      mesh: { dims: 3, defaults: [40, 40, 40], external: true },
    }

    const SHAPE_NAMES = Object.keys(SHAPES)

    /**
     * 形状的中文名，筛选面板上给人看。
     *
     * SHAPES[shape].mech 只有机构件才有（齿轮、带轮……），原语（盒子、圆柱、圆锥）
     * 以前是没名字的，面板上就只能显示英文 key。这份表把原语补齐，
     * 一张真实装配里通常一半以上是原语，不补等于一半分类没名字。
     */
    const SHAPE_LABELS = {
      box: '方块',
      plate: '板',
      cylinder: '圆柱',
      rod: '轴',
      sphere: '球',
      cone: '圆锥',
      torus: '环',
      capsule: '胶囊',
      sleeve: '轴套',
      link: '连杆',
      spring: '弹簧',
      gear: '直齿轮',
      helical: '斜齿轮',
      herringbone: '人字齿轮',
      bevel: '锥齿轮',
      sprocket: '链轮',
      pulley: '带轮',
      worm: '蜗杆',
      screw: '丝杠',
      ratchet: '棘轮',
      geneva: '槽轮',
      cam: '凸轮',
      rack: '齿条',
      bearing: '轴承',
      bolt: '螺钉',
      nut: '螺母',
      washer: '垫圈',
      yoke: '叉架',
      bracket: '角码',
      mesh: '外部网格',
    }

    /** 取一个形状的中文名；认不出就退回 key（宁可显示英文，也不要空白）。 */
    function shapeLabel(shape) {
      return SHAPE_LABELS[shape] || (SHAPES[shape] && SHAPES[shape].mech) || shape || ''
    }

    /** 机构形态（会真的改外形的那一组），供工具 schema / 摘要共用。 */
    const MECH_SHAPES = SHAPE_NAMES.filter((name) => SHAPES[name].mech)

    const SHAPE_HINT =
      'box/plate [宽,深,高]；cylinder/sleeve [外径,长]；rod [直径,长]；sphere [直径]；cone [底径,顶径,高]；torus [外径,管径]；capsule [直径,长]；gear/helical/herringbone/bevel [分度圆直径,厚]（也可以只给 module+teeth 让它算）；sprocket [分度圆直径,厚]；pulley [外径,厚]；worm/screw [直径,长]；ratchet/geneva [外径,厚]；cam [基圆直径,升程,厚]；rack [长,宽,高]；link [中心距,宽,厚]；spring [中径,自由长度,线径]；bearing [外径,内径,宽]；'
      // 紧固件与结构件：装配里占件数最多的就是这些，写清尺寸顺序能省掉反复试错。
      + 'bolt [螺纹大径,杆长,头高]（头高可省，按 0.7×大径）；nut [对边宽,厚]；washer [外径,内径,厚]；'
      + 'pin [直径,长度]（光杆，没有头也没有螺纹——别用 bolt 代替）；'
      + 'yoke [宽,高,厚]（槽口朝 +Y，槽宽缺省 0.5×宽）；bracket [长,宽,板厚]（L 形，两安装面朝 −X / −Y）；'
      + 'mesh [包围盒宽,深,高]（外部导入的网格，外形在 mesh 里，dims 只当包围盒）'

    /** 四个齿轮外形共用齿形轮廓与模数换算，别处按「是不是齿轮」分支时用它。 */
    const GEAR_SHAPES = ['gear', 'helical', 'herringbone', 'bevel']

    /**
     * 靠 M 规格定尺寸的紧固件。
     *
     * 这三个是**同一套标准**里的零件：写 spec:"M6"，螺栓头 ⌀10、螺母对边 10、
     * 垫圈 ⌀12/⌀6.4 就都定死了，互相之间自然对得上。
     * 靠手填 dims 的话，填错不报错——「M6 螺栓 + 对边 13 的螺母」得到 0 error，
     * 而那是 M8 的螺母套在 M6 的杆上。
     */
    const FASTENER_SHAPES = ['bolt', 'nut', 'washer']

    const PALETTE = {
      gray: '#8a8f98',
      blue: '#4aa3df',
      orange: '#e08a2e',
      teal: '#2fa79b',
      red: '#e0564f',
      green: '#5aa469',
      purple: '#8a6fd1',
      yellow: '#d8b52a',
    }

    const VIEWS = {
      iso: { yaw: -35, pitch: 32 },
      front: { yaw: 0, pitch: 0 },
      side: { yaw: 90, pitch: 0 },
      top: { yaw: 0, pitch: 89 },
    }

    const LOW_CONFIDENCE = 0.4

    /**
     * 「这件还没建模」——牌子自己写下的那句话，程序照读，不猜。
     *
     * 为什么这必须是一个显式的判定：一块 122 件的真实板上，**66 件**的件名里
     * 带着「（未建模）」「（待定·落点未定）」「【YZ 端视】」，81 件是占位件或
     * 二维投影件。它们的 `dims` 是**照着图估出来填的**，不是设计出来的尺寸。
     *
     * 而检查器照样拿它们跑全套几何判据，于是：
     *   218 条问题里 **168 条（77%）** 牵涉占位件，其中 85 条两边都是占位件。
     *   摘要里「穿模 170」这个数，剥掉占位件以后只剩几十条。
     * 「一个测不准的数比没有数更坏」——这里就是最典型的那个数。
     *
     * 更坏的是它**能被用来伪装**：占位件的尺寸本来就能随便写，
     * 写成一个不跟任何东西相交的数，检查器立刻通过，而机构根本没建出来。
     *
     * 判据只用**牌子上的原话**，不看 `confidence`：
     * 实测 `confidence` 区分不出来——真件也有 0.42 / 0.5（纵梁、电机、丝杠），
     * 拿它当「未建模」用，会把 48 件真件一起判掉（164 件板上）。信度说的是
     * 「这个数有多准」，不是「这件建没建」。
     *
     * 词表是拿四块真板逐个词量出来的，不是凑的：
     *
     *   未建模 23 · 待定 29 · 未定 11 · 端视 34 · 占位 15 · 投影 1   → rev71 共 81/122 件
     *   92 件板与 30 件板：六个词**全部 0 命中**，零误判。
     *
     * ⚠ 刻意**没有**收「中心线」：164 件板上唯一命中的是 `入口导套`（它的 desc 里
     * 写着「中心线」），是件真件。一个会把真件判成占位件的词，比不收更坏——
     * 它让人以为那件没建，于是不去查它。
     */
    const PLACEHOLDER_MARK = /未建模|待定|未定|端视|占位|投影/
    function isPlaceholder(part) {
      if (!part) return false
      if (part.placeholder === true) return true
      return PLACEHOLDER_MARK.test(`${part.label || ''} ${part.desc || ''}`)
    }
    /**
     * 两边都是未建模件的一对，连比较的意义都没有——它们的坐标本来就是估的。
     * 一边是未建模件时仍然要比（真件压在一个估计出来的罩子上还算数），
     * 但结果要标 `provisional`，让摘要能说清「这些数里有多少是在估的东西上量的」。
     */
    function provisionalPair(a, b) {
      const pa = isPlaceholder(a)
      const pb = isPlaceholder(b)
      if (pa && pb) return 'both'
      if (pa || pb) return 'one'
      return null
    }

    /** 等级标签：板上自动算，模型不需要声明。 */
    const LEVEL_LABEL = ['L0 构想', 'L1 构造', 'L2 装配']

    /**
     * 零件分层：一台机器就拆成这四层，画板按层显示/隐藏，便于「只看传动」「只看机壳」。
     * 写 role 时认英文键，也认中文/口语（"机壳"、"支架"、"齿轮"、"刀"），认不出就当固定件。
     */
    const ROLES = {
      shell: { label: '壳', hint: '机壳、机罩、底座外壳——把东西包起来的那层' },
      fix: { label: '固定机构', hint: '机架、立柱、支架、轴承座——不动的那层' },
      drive: { label: '传动', hint: '轴、齿轮、带、链、凸轮——把力送出去的那层' },
      act: { label: '执行机构', hint: '刀、锯、夹爪、推杆、喷嘴——真正干活的末端' },
    }
    const ROLE_KEYS = ['shell', 'fix', 'drive', 'act']
    const DEFAULT_ROLE = 'fix'

    const ROLE_ALIASES = {
      shell: ['壳', '机壳', '外壳', '壳体', '机罩', '护罩', '罩', '机架外壳', 'case', 'housing', 'cover', 'shell',
        // 包起来的那层板子：罩、盖、窗。这些以前全落进固定件，四层里就永远只有两层有人。
        '侧板', '顶盖', '底板', '盖板', '罩板', '观察窗', '窗体', '铰链', '搭扣', '面板', '包边'],
      fix: ['固定', '固定机构', '机架', '框架', '立柱', '支架', '支座', '底座', '轴承座', '床身', 'frame', 'mount', 'bracket', 'fixture',
        // 不动的那层：梁、臂、座、挡圈。位置判定见下面 roleKey——「轴承座」必须压过「轴」。
        '纵梁', '横梁', '门架', '端框', '支臂', '肋板', '隔套', '卡簧', '平键', '安装座'],
      drive: ['传动', '传动机构', '驱动', '动力', '齿轮', '带', '链', '轴', '凸轮', '曲柄', '连杆', '电机', '马达', 'gear', 'belt', 'chain', 'shaft', 'cam', 'motor', 'drive',
        // 把力送出去的那层：蜗轮蜗杆、分动轮、联轴器、套管。
        '蜗轮', '蜗杆', '齿盘', '带轮', '链轮', '分动轮', '进料盘', '减速箱', '联轴器', '套管', '套筒', '丝杠'],
      // 真正干活的末端。'刀' 太宽（刀轴、刀锥齿盘都不是末端），所以更具体的整词必须一起给。
      act: ['执行', '执行机构', '末端', '末端执行器', '刀', '刀具', '锯', '钻头', '夹爪', '爪', '推杆', '喷嘴', '吸盘', '抓手', 'blade', 'cutter', 'gripper', 'tool', 'actuator', 'nozzle',
        '刀轮', '刀盘', '刀片', '刀刃', '铣刀', '切刀', '锯片', '切削'],
    }

    /**
     * 把用户写的 role 归一到四个键之一；认不出返回空串（由调用方决定怎么兜底）。
     *
     * 同一个函数也拿来从**零件名**猜层，所以这里的中文判定要按构词来：
     * 中文是「修饰语 + 中心词」，中心词在末尾。「上刀轴」的中心词是「轴」（传动件），
     * 「上内轴承座」的中心词是「座」（固定件）——只按「谁先命中谁赢」会让「刀」「轴」
     * 抢在「轴承座」前面，把轴判成刀子、把轴承座判成轴。
     * 所以取**结束位置最靠后**的那个词：越靠末尾越接近中心词。
     */
    function roleKey(value) {
      if (typeof value !== 'string') return ''
      const text = value.trim().toLowerCase()
      if (!text) return ''
      if (ROLE_KEYS.includes(text)) return text
      for (const key of ROLE_KEYS) if (ROLE_ALIASES[key].includes(text)) return key
      let picked = ''
      let pickedEnd = -1
      let pickedLen = 0
      for (const key of ['act', 'drive', 'shell', 'fix']) {
        for (const word of ROLE_ALIASES[key]) {
          // 单个汉字也算（「切刀」里的「刀」）——英文单词太短容易误伤，只认长度 ≥2 的。
          if (word.length < 2 && !/[\u4e00-\u9fff]/.test(word)) continue
          const at = text.lastIndexOf(word)
          if (at < 0) continue
          const end = at + word.length
          // 结束更靠后的赢；同一位置取更长（更具体）的；再同就按 act > drive > shell > fix。
          if (end > pickedEnd || (end === pickedEnd && word.length > pickedLen)) {
            picked = key
            pickedEnd = end
            pickedLen = word.length
          }
        }
      }
      return picked
    }

    /** 按形状猜一个默认层：转的、传力的当传动件，其余算固定件。 */
    function guessRole(shape) {
      return ['gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'worm', 'ratchet', 'screw', 'rack', 'geneva'].includes(shape)
        ? 'drive'
        : DEFAULT_ROLE
    }

    /**
     * 取一件的分层，三档从硬到软：
     *   1. 板子里写死的 `role`  —— 这是作者说的，最算数（认中文/口语，认不出往下走）；
     *   2. 零件名里认出来的      —— 「上刀轮」是刀、「上方纵梁」是架、「左侧板」是壳；
     *   3. 按形状猜              —— 齿轮带轮当传动，其余固定。
     *
     * 第 2 档是后加的，之前只有 1 和 3。绝大多数板子（包括本机那两块真实的
     * 四刀分瓣机草稿）根本不写 `role`，于是「执行机构」永远是 0 件、芯片列表里
     * 那一格永远不出现，用户说「缺少了类型执行机构」说的就是这个。
     *
     * 名字只用来**补**没写 role 的件：作者写了就以作者为准，不让猜测覆盖事实。
     */
    function partRole(part) {
      const authored = roleKey(part && part.role)
      if (authored) return authored
      // 名字 + 描述都看一眼：「上刀轮」的名字够用，但「p63 主电机」这种只写在 desc 里的也有。
      const fromName = roleKey(part && part.label) || roleKey(part && part.name)
      if (fromName) return fromName
      return guessRole(part && part.shape)
    }

    /** 数一数每层有几件——摘要和 UI 都用它。 */
    function roleCounts(parts) {
      const counts = { shell: 0, fix: 0, drive: 0, act: 0 }
      for (const part of parts || []) counts[partRole(part)] += 1
      return counts
    }

    /**
     * 按「层 + 形状」给零件分类，给画板上的筛选面板用。
     *
     * 只按层分不够用：一层里可能同时有齿轮、带轮、轴承，想单看啮合就得把整层里
     * 不相干的也一起看。这里返回每一层下面的形状分组，各自带件数和一个稳定的键
     * （`层:形状`），和 hideRoles 认的写法是同一套。
     */
    function partClasses(parts) {
      const out = []
      const list = parts || []
      for (const role of ROLE_KEYS) {
        const members = list.filter((part) => partRole(part) === role)
        if (!members.length) continue
        const byShape = new Map()
        for (const part of members) {
          const shape = part.shape || 'box'
          if (!byShape.has(shape)) byShape.set(shape, [])
          byShape.get(shape).push(part)
        }
        const groups = [...byShape.entries()]
          .map(([shape, group]) => ({
            key: `${role}:${shape}`,
            shape,
            label: shapeLabel(shape),
            count: group.length,
            ids: group.map((part) => part.id),
          }))
          // 件数多的排前面：一眼看到的是这一层里占大头的东西。
          .sort((a, b) => b.count - a.count || a.shape.localeCompare(b.shape))
        out.push({ role, label: ROLES[role].label, count: members.length, groups })
      }
      return out
    }

    /**
     * 「只看这几层」：把不要的层打上 hidden，不删零件——下标不变，摘要和图例仍然对得上。
     * 服务端渲染（出图给模型看）和画板（人在右栏看）用的是同一套几何代码，所以隐藏语义也只有一份。
     *
     * 键可以是四种写法，越往后越细：
     *   'drive'         —— 整层
     *   'drive:gear'    —— 这一层里的这一种形状
     *   'p42'           —— 单件（按 id）
     *   'drive:gear:p42'—— 单件（带上下文，写错了也不会误伤别层的同名件）
     * 只认不出错的键；认不出就当没写，宁可多显示也不少显示。
     */
    function hideRoles(parts, hidden) {
      const set = hidden instanceof Set ? hidden : new Set(Array.isArray(hidden) ? hidden : [])
      const list = parts || []
      if (set.size === 0) return list
      // 先摊成三类选择器，逐件比对时就不用反复拆字符串。
      const roles = new Set()
      const roleShapes = new Set()
      const ids = new Set()
      for (const raw of set) {
        const key = typeof raw === 'string' ? raw.trim() : ''
        if (!key) continue
        const pieces = key.split(':')
        if (pieces.length === 1) {
          const role = roleKey(pieces[0])
          if (role) roles.add(role)
          else ids.add(pieces[0])
        } else if (pieces.length === 2) {
          const role = roleKey(pieces[0])
          if (role) roleShapes.add(`${role}:${pieces[1]}`)
          else ids.add(pieces[0])
        } else {
          ids.add(pieces[2])
        }
      }
      return list.map((part) => {
        const role = partRole(part)
        const shape = part.shape || ''
        const hiddenPart =
          roles.has(role) || roleShapes.has(`${role}:${shape}`) || ids.has(part.id)
        return hiddenPart ? { ...part, hidden: true } : part
      })
    }

    /** 把 hide/show 两种写法并成一份「藏起来」的层集合：hide 里有的藏，show 只留下那几层。 */
    function roleFilterOf(spec) {
      const raw = spec && typeof spec === 'object' ? spec : {}
      const hide = new Set()
      const wanted = Array.isArray(raw.hide) ? raw.hide : []
      for (const value of wanted) {
        const key = roleKey(value)
        if (key) hide.add(key)
      }
      const show = Array.isArray(raw.show) ? raw.show : []
      if (show.length) {
        const keep = new Set()
        for (const value of show) {
          const key = roleKey(value)
          if (key) keep.add(key)
        }
        if (keep.size) for (const key of ROLE_KEYS) if (!keep.has(key)) hide.add(key)
      }
      return hide
    }

    /** 几何注释色（接头 / 端口），刻意不用材料色，免得和零件混淆。 */
    const ANNOTATION = { color: '#475569', light: '#a3b1c2' }
    const OPEN_PORT = { color: '#b45309', light: '#f0a94a' }

    const DEG = Math.PI / 180
    const DEFAULT_COLOR = PALETTE.gray
    /**
     * 件数不设上限：想画多少件就画多少件，细化没有尽头。
     * 只有这一层「硬闸」用来挡住明显的失控输入（例如把整个点云当零件传进来），
     * 它不是设计约束——真到这一条，说明调用方传错了东西，而不是「画得太细」。
     */
    const HARD_PART_LIMIT = 5000
    const MAX_FEATURES = 256
    const MAX_PORTS = 256
    const SEGMENTS = 28
    const HOLE_SEGMENTS = 24
    const SPHERE_LAT = 10
    const SPHERE_LON = 16
    const TORUS_MAJOR = 18
    const TORUS_MINOR = 14
    const CREASE_DOT = Math.cos((32 * Math.PI) / 180)
    const EDGE_WIDTH = 1.15
    const ALIGN_DOT = 0.9
    const FEATURE_KINDS = ['bore', 'boss', 'slot', 'tap']
    const EXTENDED_FEATURE_KINDS = [
      'pocket',
      'flange_pocket',
      'counterbore',
      'dowel',
      'retaining_arc',
      'chamfer',
      'fillet',
      'keyway',
      'groove',
    ]
    // `links[].kind` 的装配接头（非传动副）。weld = 焊在一起 / 铸造一体 / 不可拆的固定连接：
    // 它和 bolt/press/slide/pin 的区别只是「可不可拆」，对检查器的作用相同——
    // 告诉 inspectBoard「这一对不是撞上了」。专门给它一个词，是因为真板子上最大的
    // 一类重叠（支臂压进轴承座、蜗杆肋顶进门架梁）恰恰是焊死的，让模型写 bolt 是在撒谎，
    // 而以前的提示让它写 insert——那是「轴套装进孔」，两个盒子里根本走不通（实测 DRAFT_INVALID）。
    const LINK_KINDS = ['bolt', 'press', 'slide', 'pin', 'weld', 'auto']

    /**
     * 传动副：a/b 直接写零件 id（不带 /端口）。画板会自动补出带、链、分度圆。
     *
     * `coaxial` 必须在这张表里。它以前不在，于是用户写 `kind:"coaxial"`
     * 会被下面 normalize 的兜底静默改成 `"mesh"` ——不报错、不警告，
     * 只是把一个「同轴串联、转速一模一样」的关系当成了「两轮外啮合」。
     * 后果很具体：电机（cylinder）与它带动的齿轮写 coaxial，被当成 mesh，
     * 而 mesh 要求两个都是齿轮，stepOf 直接返回 null，整条链从源头就断了：
     * 电机转、下游一个都带不起来，而板子上那条 link 明明写得好好的。
     */
    const MECH_KINDS = ['belt', 'chain', 'mesh', 'rack', 'worm', 'coaxial', 'idler']

    /**
     * 惰轮：带/链绕过去把转速带给它，但**它不参与传动比**。
     *
     * 张紧轮、导向轮、压带轮都是这个角色。它们的存在有两种写法，各有各的问题：
     *
     *   写成 belt —— 传动比会变成「两轮直径比」。可惰轮改不了传动比，
     *                A→惰轮→B 走两跳等于 d_A/d_惰 × d_惰/d_B = d_A/d_B，
     *                数字上碰巧对，但只要惰轮直径写错，整条链的转速就错，
     *                而且错了也看不出是哪一环——惰轮本来不该左右任何东西。
     *
     *   不写 —— 惰轮就悬空。真板子上「张紧轮」正是这样：它压在带的下边段上，
     *          电机转、四个带轮转，它一动不动，而物理上它必然在转。
     *
     * 所以单独一个 kind：**转速照传（比 1），传动比不吃它**。
     */
    const IDLER_KINDS = ['idler']

    /**
     * 描述 → 形态：只从「通用形状」升格（cylinder→gear 这种），已经写明机构形状的不动。
     * 所以「这是齿轮」既可以直接写 shape:"gear"，也可以只写 label:"齿轮" 让它自己长出来。
     */
    const MORPH_ROUND = ['gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'ratchet', 'geneva', 'worm', 'screw']
    const MORPH_FLAT = ['rack', 'link']
    /** 管类（轴套/衬套）：圆柱给个内孔就成管。 */
    const MORPH_TUBE = ['sleeve']
    /** 紧固件与结构件：从「方料/圆柱」升格，且默认尺寸来自标准而非 dims。 */
    const MORPH_PART = ['bolt', 'nut', 'washer', 'yoke', 'bracket', 'pin']
    const MORPH_MAP = [
      ['齿轮箱|齿轮座|齿轮盖|减速箱|轴承座|轴承盖|轴承架|弹簧座|凸轮轴|蜗杆轴|丝杠螺母|连杆销|齿条座', ''],
      ['人字齿轮|人字齿|herringbone', 'herringbone'],
      ['斜齿轮|螺旋齿轮|helical', 'helical'],
      ['锥齿轮|伞齿轮|bevel|角齿', 'bevel'],
      ['齿轮', 'gear'],
      ['齿条', 'rack'],
      ['链轮', 'sprocket'],
      ['带轮|皮带轮|同步带轮', 'pulley'],
      ['凸轮', 'cam'],
      ['棘轮', 'ratchet'],
      ['槽轮', 'geneva'],
      ['蜗杆', 'worm'],
      ['丝杠|螺杆', 'screw'],
      ['弹簧', 'spring'],
      ['轴承', 'bearing'],
      ['轴套|衬套|套筒|铜套|导向套|bushing|sleeve', 'sleeve'],
      ['连杆|摆杆|摇杆', 'link'],
      // ---- 紧固件与结构件 -----------------------------------------------------
      //
      // 这一段以前是**没有的**，而它正是「完整装配点位」那条目标最容易卡住的地方：
      // 用户写「侧板螺钉」，没人告诉他还得知道 shape 得叫 `bolt`，于是他写了
      // `cylinder`——几何上看着像颗螺钉，装配意义上却是根光轴。后果是
      // 整套紧固件检查（fasten / 螺钉配孔 / 螺母规格）**从来没被真跑过**：
      // 实测那块 164 件的板子上，5 颗「螺钉」全是 cylinder，tap 是 0，fasten 是 0。
      //
      // ⚠ 顺序要紧：这些词必须排在「轴承」「轴套」之后，否则「轴承座螺钉」会先
      // 命中「轴承」变成 bearing。同时上面那条空规则（齿轮箱/轴承座…）必须仍在最前，
      // 它是用来**挡住**这些壳体不被误当成机构件的。
      //
      // ⚠ 「销」单独一条而不是并到螺钉里：销没有头、没有螺纹，标准尺寸也不一样
      // （直径就是公称，长度是用户给的）。混进 bolt 会让 fasten 去查一颗没有螺纹的销。
      ['垫圈|平垫|弹垫|弹簧垫圈|washer', 'washer'],
      ['螺母|螺帽|nut', 'nut'],
      ['螺柱|螺栓|螺钉|螺丝|bolt|screw', 'bolt'],
      // 销：光杆，没有头也没有螺纹。复合词「连杆销」「销轴」都算，靠上面那条
      // 空规则挡住「连杆销」这种其实属于连杆的写法。
      ['销|pin', 'pin'],
      ['叉架|叉座|轴承叉|拨叉|yoke', 'yoke'],
      ['角码|角件|角铁|L形支架|支架|bracket', 'bracket'],
    ]

    /**
     * 从 label / desc 里读出「这是什么东西」。读不出返回 ''。
     *
     * ⚠ 紧固件与结构件（MORPH_PART 那一族）**只看 label，不看 desc**。
     *
     * 这条区分是被真板子逼出来的：`上夹盘 内` 是个 ⌀34×7 的卡盘，
     * 它的 desc 写着「6× M4×12 沉头螺钉穿过刀盘拉紧另一侧夹盘」——
     * 那是一句**它怎么被装上**的说明，不是它是什么。可 guessShape 会把
     * label 和 desc 拼起来搜，于是「螺钉」两个字把它整个变成了 `bolt`：
     * 一个 ⌀34 的卡盘长出一颗 M34 的螺栓头（包围盒 51×51×23.8），
     * 于是它立刻和进料盘、刀轮穿模 11.9mm —— 而上一条错误信息还以为
     * 这是块「没有内孔的盘」。
     *
     * 齿轮那一族没有这个风险：desc 里提到齿轮通常是真的在说「这是个齿轮」，
     * 而且它们本来就靠 desc 里的「斜齿/人字齿」来细分。紧固件不一样——
     * 「用 M6 螺钉固定」几乎出现在每一份标准 desc 里，那是最常被提到的零件。
     *
     * 判据：只要 label 自己就写明了是什么，就用 label；只有 label 认不出来时，
     * 才允许 desc 补位，而且补位时**紧固件那几条不参与**。
     */
    function guessShape(raw) {
      if (!raw || typeof raw !== 'object') return ''
      const label = [raw.label, raw.name].filter((value) => typeof value === 'string').join(' ')
      const desc = typeof raw.desc === 'string' ? raw.desc : ''
      if (label.trim()) {
        for (const [pattern, shape] of MORPH_MAP) {
          if (new RegExp(pattern).test(label)) return shape
        }
      }
      if (!desc.trim()) return ''
      // 描述只在 label 认不出时补位，且紧固件/结构件那几条不参与投票——
      // 「用 M6 螺钉固定」是装配说明，不是这件东西的名字。
      for (const [pattern, shape] of MORPH_MAP) {
        if (MORPH_PART.includes(shape)) continue
        if (new RegExp(pattern).test(desc)) return shape
      }
      return ''
    }

    /** 形状能不能承接这次「描述升格」：只换外形兼容的，别把 block 硬当齿轮。 */
    function canMorph(from, to) {
      if (to === '') return false
      if (MORPH_ROUND.includes(to)) return ['cylinder', 'rod', 'capsule', 'sleeve', ''].includes(from)
      if (MORPH_FLAT.includes(to)) return ['box', 'plate', ''].includes(from)
      if (MORPH_TUBE.includes(to)) return ['cylinder', 'rod', 'capsule', ''].includes(from)
      // 紧固件与结构件：来料只有「方料」和「圆柱」两种，销只从圆柱来。
      if (MORPH_PART.includes(to)) {
        if (to === 'pin') return ['cylinder', 'rod', 'capsule', ''].includes(from)
        return ['box', 'plate', 'cylinder', 'rod', 'capsule', 'sleeve', ''].includes(from)
      }
      return false
    }

    function clamp(value, low, high) {
      return value < low ? low : value > high ? high : value
    }

    function alphaOf(confidence) {
      const c = clamp(typeof confidence === 'number' && isFinite(confidence) ? confidence : 0.5, 0, 1)
      return Math.round((0.1 + 0.7 * c) * 100) / 100
    }

    function sanitizeColor(value) {
      if (typeof value !== 'string') return undefined
      const text = value.trim().toLowerCase()
      if (Object.prototype.hasOwnProperty.call(PALETTE, text)) return PALETTE[text]
      const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(text)
      if (short) return '#' + short[1] + short[1] + short[2] + short[2] + short[3] + short[3]
      const long = /^#([0-9a-f]{6})$/.exec(text)
      if (long) return '#' + long[1]
      return undefined
    }

    /** 零件 / 特征的稳定标识：字母数字和 - _，最多 64 字；大小写照原样保留，引用时按原样匹配。 */
    function sanitizeId(value) {
      if (typeof value !== 'string') return ''
      const text = value.trim()
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(text)) return ''
      return text
    }

    const HEX_BYTE = Array.from({ length: 256 }, (_, i) => (i < 16 ? '0' : '') + i.toString(16))

    function hexToRgb(hex) {
      const text = typeof hex === 'string' ? hex : DEFAULT_COLOR
      return [parseInt(text.slice(1, 3), 16), parseInt(text.slice(3, 5), 16), parseInt(text.slice(5, 7), 16)]
    }

    function rgbScaledHex(r, g, b, factor) {
      const cr = Math.round(clamp(r * factor, 0, 255))
      const cg = Math.round(clamp(g * factor, 0, 255))
      const cb = Math.round(clamp(b * factor, 0, 255))
      return '#' + HEX_BYTE[cr] + HEX_BYTE[cg] + HEX_BYTE[cb]
    }

    function rgbToHex(rgb) {
      return rgbScaledHex(rgb[0], rgb[1], rgb[2], 1)
    }

    function scaleColor(hex, factor) {
      const text = typeof hex === 'string' ? hex : DEFAULT_COLOR
      const r = parseInt(text.slice(1, 3), 16)
      const g = parseInt(text.slice(3, 5), 16)
      const b = parseInt(text.slice(5, 7), 16)
      return rgbScaledHex(r, g, b, factor)
    }

    /** 没给齿数时按尺寸猜一个好看的：齿太密在草稿里会糊成一条边。 */
    function defaultTeeth(shape, dims) {
      const span = dims[0]
      const raw = shape === 'ratchet' ? span / 14 : shape === 'sprocket' || shape === 'rack' ? span / 12 : span / 6
      return clamp(Math.round(raw), 6, shape === 'gear' ? 72 : 48)
    }

    /** 外轮廓尺寸 [X, Y, Z]：机构形态按各自的真实外径算（齿顶圆、凸轮最大半径…）。 */
    function extentOf(shape, dims, extra) {
      const e = extra || {}
      switch (shape) {
        case 'box':
        case 'plate':
          return [dims[0], dims[1], dims[2]]
        case 'cylinder':
        case 'rod':
        case 'sleeve':
          return [dims[0], dims[0], dims[1]]
        case 'sphere':
          return [dims[0], dims[0], dims[0]]
        case 'cone': {
          const wide = Math.max(dims[0], dims[1])
          return [wide, wide, dims[2]]
        }
        case 'torus':
          return [dims[0], dims[0], dims[1]]
        case 'capsule':
          return [dims[0], dims[0], dims[1] + dims[0]]
        case 'gear':
        case 'helical':
        case 'herringbone':
        case 'bevel': {
          const pitch = dims[0]
          const teeth = Math.max(6, Math.round(e.teeth || defaultTeeth('gear', dims)))
          // 锥齿轮的齿顶往小端收，外径按大端算；斜齿/人字齿与直齿同齿顶圆。
          const tip = pitch + 2 * (pitch / teeth)
          return [tip, tip, dims[1]]
        }
        case 'sprocket': {
          const pitch = dims[0]
          const teeth = Math.max(6, Math.round(e.teeth || defaultTeeth('sprocket', dims)))
          const tip = pitch * (1 + 1.1 / teeth)
          return [tip, tip, dims[1]]
        }
        case 'pulley':
        case 'ratchet':
        case 'geneva':
        case 'worm':
        case 'screw':
          return [dims[0], dims[0], dims[1]]
        case 'cam':
          return [dims[0] + dims[1], dims[0] + dims[1], dims[2]]
        case 'rack':
          return [dims[0], dims[1], dims[2]]
        case 'link':
          return [dims[0] + dims[1], dims[1], dims[2]]
        case 'spring':
          return [dims[0] + dims[2], dims[0] + dims[2], dims[1]]
        case 'bearing':
          return [dims[0], dims[0], dims[2]]
        // ---- 紧固件与结构件 --------------------------------------------------
        //
        // 这一组以前**一个都没有分支**，全部掉进 `default: [40,40,40]`。
        // 后果不是「显示得不好看」，是整条检查链拿错尺寸在算：
        //   一颗 ⌀8×30 的螺钉，extent 被当成 40×40×40 —— 于是
        //   「螺钉穿过 ⌀8 的垫圈内孔」判定为「⌀40 的件穿 ⌀8 的孔」= 穿模；
        //   一颗垫圈被当成 40mm 见方的实体，压在任何东西上都算重叠几十毫米；
        //   叉架、角码的包围盒同理，干涉检查、贴合检查、摘要全都在用错的数。
        //
        // extent 的语义是「轴对齐包围盒的三边」：[横向X, 横向Y, 轴向Z]。
        // 下面每个都按对应的 *Mesh 实际画出来的尺寸给，不是照 dims 硬套。
        case 'bolt': {
          // 杆 d[0]、长 d[1]、头高 d[2]（缺省 0.7d）；头比杆粗。
          const head = dims[2] > 0 ? dims[2] : dims[0] * 0.7
          const headDia = boltHeadDia(dims[0])
          return [headDia, headDia, Math.max(dims[1], head)]
        }
        case 'nut': {
          // 六角：对边宽 d[0]，对角 = 对边 / cos30°。
          const across = dims[0] / Math.cos(Math.PI / 6)
          return [across, across, dims[1]]
        }
        case 'washer':
          return [dims[0], dims[0], dims[2] > 0 ? dims[2] : dims[0] * 0.1]
        case 'yoke':
          // U 形：宽 d[0]、高 d[1]、厚 d[2]（沿 Z 挤出）。
          return [dims[0], dims[1], dims[2]]
        case 'bracket':
          // L 形：长 d[0]、宽 d[1]、板厚 d[2] 挤出，所以厚度方向是 d[2]。
          return [dims[0], dims[1], dims[2]]
        case 'pin':
          // 光杆：直径 d[0]、长 d[1]。没有头，所以包围盒就是个圆柱。
          return [dims[0], dims[0], dims[1]]
        case 'mesh':
          // 包围盒由 normalize 从网格本身量出来；这里只兜住「还没量过」的场合。
          return [dims[0], dims[1], dims[2]]
        default:
          return [40, 40, 40]
      }
    }

    /** 零件沿自身 Z 轴的厚度：镶套要按这个长度穿过宿主。extent[2] 对所有形状都成立。 */
    function axisSizeOf(part) {
      return part.extent[2]
    }

    function finiteNumber(value) {
      return typeof value === 'number' && isFinite(value)
    }

    function readTriple(value) {
      if (!Array.isArray(value) || value.length < 3) return null
      if (!finiteNumber(value[0]) || !finiteNumber(value[1]) || !finiteNumber(value[2])) return null
      return [value[0], value[1], value[2]]
    }

    function readPair(value) {
      if (!Array.isArray(value) || value.length < 2) return null
      if (!finiteNumber(value[0]) || !finiteNumber(value[1])) return null
      return [value[0], value[1]]
    }

    // ---------------------------------------------------------------------------
    // 参数化：params 表 + 安全的算术表达式
    // ---------------------------------------------------------------------------

    /**
     * 一块板可以带一张参数表，尺寸/角度/齿数写成算式引用它：
     *
     *   params: { m: 2.5, z1: 20, d1: 'm*z1' }
     *   parts:  [{ shape: 'gear', teeth: 'z1', dims: ['d1', 16] }]
     *
     * 改 m 或 z1，整块板跟着变——这才是「参数化」：不是把数字写死，而是把关系写下来。
     *
     * 表达式只认数字、参数名、+ - * / ( )，用递归下降解析，**不用 eval**：
     * 一块板的输入来自模型，能执行任意代码就等于把工具变成了 shell。
     */
    const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

    /** 递归下降求值；任何看不懂的东西返回 NaN，由调用方决定是警告还是忽略。 */
    function evalExpr(source, scope) {
      const text = String(source)
      let at = 0
      const skip = () => {
        while (at < text.length && /\s/.test(text[at])) at += 1
      }
      const fail = () => {
        throw new Error('bad expression')
      }
      const parseNumber = () => {
        skip()
        const rest = text.slice(at)
        const match = /^\d+(?:\.\d+)?|^\.\d+/.exec(rest)
        if (!match) return null
        at += match[0].length
        return Number(match[0])
      }
      const parseName = () => {
        skip()
        const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(at))
        if (!match) return null
        at += match[0].length
        return match[0]
      }
      const parsePrimary = () => {
        skip()
        if (text[at] === '(') {
          at += 1
          const value = parseSum()
          skip()
          if (text[at] !== ')') fail()
          at += 1
          return value
        }
        if (text[at] === '-') {
          at += 1
          return -parsePrimary()
        }
        if (text[at] === '+') {
          at += 1
          return parsePrimary()
        }
        const number = parseNumber()
        if (number !== null) return number
        const name = parseName()
        if (!name) fail()
        // 只认参数表里自己的键：`scope.constructor` 会从原型链上摸到函数，
        // 那等于给了一条绕过算术的旁路。
        if (!Object.prototype.hasOwnProperty.call(scope, name)) fail()
        const value = scope[name]
        if (typeof value !== 'number' || !isFinite(value)) fail()
        return value
      }
      const parseProduct = () => {
        let value = parsePrimary()
        for (;;) {
          skip()
          const op = text[at]
          if (op !== '*' && op !== '/') return value
          at += 1
          const right = parsePrimary()
          value = op === '*' ? value * right : right === 0 ? NaN : value / right
          if (!isFinite(value)) fail()
        }
      }
      const parseSum = () => {
        let value = parseProduct()
        for (;;) {
          skip()
          const op = text[at]
          if (op !== '+' && op !== '-') return value
          at += 1
          const right = parseProduct()
          value = op === '+' ? value + right : value - right
          if (!isFinite(value)) fail()
        }
      }
      try {
        const value = parseSum()
        skip()
        if (at !== text.length) return NaN
        return isFinite(value) ? value : NaN
      } catch {
        return NaN
      }
    }

    /**
     * 把 params 表算成一份「名字 → 数字」。参数之间可以互相引用，所以按依赖轮着算：
     * 每一轮把还能算出来的补上，八轮还剩下的就是真的有环或真的写错了。
     */
    function resolveParams(raw, warnings) {
      const out = {}
      if (raw === undefined || raw === null) return out
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        warnings.push('params 必须是一张表，如 { m: 2, z1: 20 }，已忽略')
        return out
      }
      const pending = []
      for (const [key, value] of Object.entries(raw)) {
        if (!PARAM_NAME.test(key)) {
          warnings.push(`params.${key} 不是合法参数名（字母/数字/下划线），已忽略`)
          continue
        }
        if (finiteNumber(value)) {
          out[key] = value
          continue
        }
        if (typeof value !== 'string') {
          warnings.push(`params.${key} 只能是数字或算式字符串，已忽略`)
          continue
        }
        pending.push([key, value])
      }
      for (let pass = 0; pass < 8 && pending.length; pass += 1) {
        for (let index = pending.length - 1; index >= 0; index -= 1) {
          const [key, text] = pending[index]
          const value = evalExpr(text, out)
          if (isFinite(value)) {
            out[key] = value
            pending.splice(index, 1)
          }
        }
      }
      for (const [key, text] of pending) warnings.push(`params.${key} 算不出来（"${text}"）：引用了不存在的参数，或者是环`)
      return out
    }

    /** 这些字段允许写成算式字符串。 */
    const NUMERIC_KEYS = new Set([
      'dims',
      'at',
      'rot',
      'teeth',
      'starts',
      'slots',
      'helix',
      'module',
      'confidence',
      'dia',
      'bore',
      'height',
      'size',
      'depth',
      'tap',
      'offset',
      'spin',
    ])

    /**
     * 把零件 spec 里「本该是数字」的字段按参数表算成数字。
     * 只下潜一层到 features（零件字段 + 特征字段），不认识的东西原样留着，
     * 让后面的校验按自己那套规矩报错——这里只负责把算式变成数。
     *
     * 顺手把「原来写的是算式」这件事记进 `expr`：一块板存盘时存的是算完的数字，
     * 不记着算式，下一版改 params 就再也影响不到它了——那就不是参数化。
     */
    function resolveNumbers(raw, scope, field, warnings) {
      if (!scope || Object.keys(scope).length === 0) {
        // 没有参数表时也要处理：写了算式却没给 params，说明是忘了。
        if (raw && typeof raw === 'object') {
          for (const key of NUMERIC_KEYS) {
            const value = raw[key]
            const bad = Array.isArray(value) ? value.some((item) => typeof item === 'string') : typeof value === 'string'
            if (bad) warnings.push(`${field}.${key} 写了算式但板上没有 params 表，已忽略`)
          }
        }
        return raw
      }
      const seen = {}
      const convert = (value, where) => {
        if (typeof value !== 'string') return value
        const number = evalExpr(value, scope)
        if (isFinite(number)) return number
        warnings.push(`${where} 算不出来（"${value}"）：引用了不存在的参数`)
        // 回落成 0 而不是 undefined：dims 是按位置取的，留个 undefined 会让后面的尺寸整体错位。
        return 0
      }
      const walk = (source, into) => {
        const copy = { ...source }
        for (const key of NUMERIC_KEYS) {
          if (!(key in copy)) continue
          const value = copy[key]
          if (Array.isArray(value)) {
            const next = value.map((item, index) => {
              if (typeof item !== 'string') return item
              seen[key] = seen[key] || []
              seen[key][index] = item
              return convert(item, `${into}.${key}`)
            })
            copy[key] = next
          } else if (typeof value === 'string') {
            seen[key] = value
            copy[key] = convert(value, `${into}.${key}`)
          }
        }
        return copy
      }
      let part = walk(raw, field)
      const expr = Object.keys(seen).length ? seen : undefined
      if (Array.isArray(raw.features)) {
        part.features = raw.features.map((feature, index) =>
          feature && typeof feature === 'object' && !Array.isArray(feature)
            ? walk(feature, `${field}.features[${index}]`)
            : feature,
        )
      }
      if (expr) part.expr = expr
      return part
    }

    function invalid(field, message) {
      return { ok: false, error: { code: 'DRAFT_INVALID', field, message } }
    }

    function round2(value) {
      return Math.round(value * 100) / 100
    }

    /**
     * 三位小数。导程 / 螺距用得上：常见值是 5、4、2.5，但也有 1.25、0.8 这种，
     * 两位小数会把 1.25 留成 1.25（没问题），却把 0.755 抹成 0.76——
     * 而丝杠上 0.005mm 的差别在「转 200 圈走多远」里就是 1mm。
     */
    function round3(value) {
      return Math.round(value * 1000) / 1000
    }

    /** 连杆两端销孔直径：给了 bore 特征就用它，否则按杆宽估。 */
    function linkPin(dims, features) {
      const bore = (features || []).find((feature) => feature.kind === 'bore')
      return bore ? bore.dia : round2(dims[1] * 0.34)
    }

    function readFeature(raw, field, shape, extent, warnings) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
        return invalid(field, '特征必须是对象，如 { kind:"bore", dia:8 }')
      }
      const kind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
      if (EXTENDED_FEATURE_KINDS.includes(kind)) {
        // 扩展加工特征元数据（如 pocket / flange_pocket / counterbore / dowel / retaining_arc）：
        // 原样保留字段，确保 .draftboard 往返读写不丢工程语义。
        return { ...raw, kind }
      }
      if (!FEATURE_KINDS.includes(kind)) {
        return invalid(`${field}.kind`, `特征 kind 只能是 ${FEATURE_KINDS.join(' / ')}（或扩展 ${EXTENDED_FEATURE_KINDS.join(' / ')}），收到 ${JSON.stringify(raw.kind)}`)
      }
      const halfW = extent[0] / 2
      const halfD = extent[1] / 2
      const halfH = extent[2] / 2
      const at = readPair(raw.at) || [0, 0]

      if (kind === 'bore') {
        if (!finiteNumber(raw.dia) || raw.dia <= 0) {
          return invalid(`${field}.dia`, '孔需要一个正数直径 dia（毫米）')
        }
        const dia = raw.dia
        const radius = dia / 2
        if (radius * 2 >= Math.min(extent[0], extent[1]) - 1) {
          warnings.push(`${field} ⌀${round2(dia)} 太大，宿主放不下，已忽略这个孔`)
          return null
        }
        const limitX = Math.max(0, halfW - radius - 0.5)
        const limitY = Math.max(0, halfD - radius - 0.5)
        const cx = clamp(at[0], -limitX, limitX)
        const cy = clamp(at[1], -limitY, limitY)
        if (Math.abs(cx - at[0]) > 0.01 || Math.abs(cy - at[1]) > 0.01) {
          warnings.push(`${field} 位置超出零件，已挪到 (${round2(cx)}, ${round2(cy)})`)
        }
        let depth = extent[2]
        let through = true
        // 和 tap 分支同一个详细说明：通孔的 depth 不能固化成「当时的板厚」。
        // 板加厚后，旧的 depth < 新板厚 − 0.5 会把通孔误判成盲孔，
        // 于是穿过去的轴/螺钉和板穿模。显式 through 优先。
        if (raw.through === false) {
          through = false
          const asked = finiteNumber(raw.depth) && raw.depth > 0 ? raw.depth : extent[2]
          depth = Math.min(asked, extent[2])
        } else if (raw.through === true) {
          through = true
          depth = extent[2]
        } else if (finiteNumber(raw.depth) && raw.depth > 0 && raw.depth < extent[2] - 0.5) {
          depth = raw.depth
          through = false
        } else if (raw.depth !== undefined && finiteNumber(raw.depth) && raw.depth < extent[2] - 0.5) {
          warnings.push(`${field}.depth 无效，按通孔画`)
        }
        return { kind: 'bore', dia, at: [cx, cy], depth, through, z: halfH }
      }

      if (kind === 'boss') {
        const dia = finiteNumber(raw.dia) && raw.dia > 0 ? raw.dia : Math.max(4, Math.min(extent[0], extent[1]) * 0.3)
        const height = finiteNumber(raw.height) && raw.height > 0 ? raw.height : 6
        if (dia / 2 >= Math.min(extent[0], extent[1]) / 2 - 1) {
          warnings.push(`${field} 凸台 ⌀${round2(dia)} 太大，已忽略`)
          return null
        }
        const cx = clamp(at[0], -(halfW - dia / 2), halfW - dia / 2)
        const cy = clamp(at[1], -(halfD - dia / 2), halfD - dia / 2)
        const bore = finiteNumber(raw.bore) && raw.bore > 0 && raw.bore < dia ? raw.bore : undefined
        if (raw.bore !== undefined && !bore) warnings.push(`${field}.bore 必须小于凸台直径，已忽略`)
        return { kind: 'boss', dia, height, at: [cx, cy], bore, z: halfH }
      }

      /**
       * 螺孔（tap）：一个孔 + 一圈示意螺纹。固定点位优先用它——「螺丝孔的示意」要的是
       * 「这里有个 M6」而不是「这里有个洞」，所以螺纹圈、沉孔台阶、螺距都画出来。
       */
      if (kind === 'tap') {
        // 认 M3…M24 这类公称直径：写了 spec 就用它的标准底孔，没写就看 dia。
        const spec = typeof raw.spec === 'string' ? raw.spec.trim().toLowerCase() : ''
        const metric = /^m(\d+(?:\.\d+)?)$/.exec(spec)
        let dia = 0
        let pitch = 0
        if (metric) {
          const nominal = Number(metric[1])
          // 粗牙螺距表（常用档），底孔 = 公称 − 螺距。
          const COARSE = { 3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 14: 2, 16: 2, 20: 2.5, 24: 3 }
          pitch = finiteNumber(raw.pitch) && raw.pitch > 0 ? raw.pitch : COARSE[nominal] || Math.max(0.5, nominal * 0.15)
          dia = finiteNumber(raw.dia) && raw.dia > 0 ? raw.dia : round2(nominal - pitch)
          if (raw.dia !== undefined && Math.abs(raw.dia - (nominal - pitch)) > 0.05) {
            warnings.push(`${field}.dia 与 ${spec} 的标准底孔 ⌀${round2(nominal - pitch)} 不一致，按你给的 ⌀${round2(raw.dia)} 画`)
          }
        } else {
          if (spec) warnings.push(`${field}.spec 认不出「${raw.spec}」，按 dia 画`)
          if (!finiteNumber(raw.dia) || raw.dia <= 0) {
            return invalid(`${field}.dia`, '螺孔需要公称直径 spec（如 "M6"）或正数底孔 dia（毫米）')
          }
          dia = raw.dia
          pitch = finiteNumber(raw.pitch) && raw.pitch > 0 ? raw.pitch : Math.max(0.5, dia * 0.2)
        }
        const radius = dia / 2
        if (radius * 2 >= Math.min(extent[0], extent[1]) - 1) {
          warnings.push(`${field} 螺孔 ⌀${round2(dia)} 太大，宿主放不下，已忽略`)
          return null
        }
        const limitX = Math.max(0, halfW - radius - 0.5)
        const limitY = Math.max(0, halfD - radius - 0.5)
        const cx = clamp(at[0], -limitX, limitX)
        const cy = clamp(at[1], -limitY, limitY)
        if (Math.abs(cx - at[0]) > 0.01 || Math.abs(cy - at[1]) > 0.01) {
          warnings.push(`${field} 位置超出零件，已挪到 (${round2(cx)}, ${round2(cy)})`)
        }
        let depth = extent[2]
        let through = true
        // 通孔的 depth 不能固化成「当时的板厚」。
        //
        // 这是本轮查出来的一个老 bug：通孔存下来时带着 `depth: 板厚, through: true`，
        // 下一版把板加厚（10 → 20），这个 10 被原样带下去，于是
        //   depth(10) < 新板厚(20) − 0.5  →  through 被判成 false  →  变成盲孔
        // 后果很具体：一颗拧到底的 M6 螺钉和板**穿模 10mm**，
        // 而用户只改了一个尺寸、什么都没动孔。
        //
        // 判据要区分「用户显式要盲孔」和「系统记下来的旧板厚」：
        //   raw.through === false  → 用户明说要盲孔，尊重它
        //   raw.through === true   → 用户明说是通孔，depth 跟着新板厚走
        //   没写 through，只有 depth → 老数据/手写深度，按盲孔处理
        if (raw.through === false) {
          through = false
          const asked = finiteNumber(raw.depth) && raw.depth > 0 ? raw.depth : extent[2]
          depth = Math.min(asked, extent[2])
        } else if (raw.through === true) {
          // 显式通孔：深度永远等于当前板厚，不继承旧值。
          through = true
          depth = extent[2]
        } else if (finiteNumber(raw.depth) && raw.depth > 0 && raw.depth < extent[2] - 0.5) {
          depth = raw.depth
          through = false
        }
        // 沉孔（counterbore）：staggered 台阶，画成一个大一点的浅孔套小孔。
        const counter = finiteNumber(raw.counter) && raw.counter > dia && raw.counter < Math.min(extent[0], extent[1]) - 1
          ? { dia: raw.counter, depth: finiteNumber(raw.counterDepth) && raw.counterDepth > 0 ? Math.min(raw.counterDepth, depth * 0.8) : Math.min(2.5, depth * 0.4) }
          : undefined
        return {
          kind: 'tap',
          spec: metric ? spec.toUpperCase() : '',
          dia,
          pitch,
          at: [cx, cy],
          depth,
          through,
          counter,
          z: halfH,
        }
      }

      const size = readPair(raw.size) || [Math.max(4, extent[0] * 0.3), Math.max(3, extent[1] * 0.2)]
      const length = Math.min(size[0], extent[0] - 2)
      const width = Math.min(size[1], extent[1] - 2)
      if (length < 1 || width < 1) {
        warnings.push(`${field} 槽尺寸太小，已忽略`)
        return null
      }
      const depth = finiteNumber(raw.depth) && raw.depth > 0 ? Math.min(raw.depth, extent[2] * 0.95) : extent[2] * 0.5
      const cx = clamp(at[0], -(halfW - length / 2), halfW - length / 2)
      const cy = clamp(at[1], -(halfD - width / 2), halfD - width / 2)
      return { kind: 'slot', at: [cx, cy], size: [length, width], depth, z: halfH }
    }

    /**
     * 原始输入 → 板。只有「无法理解」才返回 ok:false；其余降级并写 warnings。
     */
    function normalize(input, options) {
      const opts = options || {}
      // 0 / 负数 / 不给 = 不限件数；只有显式给了上限才用。
      const maxParts = finiteNumber(opts.maxParts) && opts.maxParts > 0 ? Math.floor(opts.maxParts) : HARD_PART_LIMIT
      const warnings = []

      if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        return invalid('$', '需要一个对象：{ title?, note?, view?, parts:[…], links?:[…] }')
      }

      const rawParts = input.parts
      if (!Array.isArray(rawParts) || (rawParts.length === 0 && opts.allowEmpty !== true)) {
        return invalid('parts', 'parts 必须是非空数组，每件至少给 shape 和 dims')
      }
      if (rawParts.length > maxParts) {
        return invalid(
          'parts',
          `一次收到 ${rawParts.length} 件，超过 ${maxParts} 件的安全闸——件数本身不限，这多半是传错了内容（比如把整份表格当成零件列表）`,
        )
      }

      const parts = []
      const usedIds = new Set()
      // 参数表先算出来：零件里的 dims/teeth/at 都可以写成引用它的算式。
      const params = resolveParams(input.params, warnings)

      /**
       * 上一版存下来的算式：存盘的是数字，但 expr 记着它原本是「m*z」这种写法。
       * 只重算**这一版没有亲手指定的**字段——用户明确写了 dims:[999,12]，那就是他要 999，
       * 让旧算式把它顶回去等于「改不动」。
       */
      const reapply = (raw) => {
        const expr = raw && typeof raw === 'object' && raw.expr && typeof raw.expr === 'object' ? raw.expr : null
        if (!expr || Object.keys(params).length === 0) return raw
        const copy = { ...raw }
        for (const [key, value] of Object.entries(expr)) {
          if (!(key in copy)) continue
          if (Array.isArray(value)) {
            const list = Array.isArray(copy[key]) ? copy[key].slice() : []
            value.forEach((text, index) => {
              if (typeof text !== 'string') return
              const number = evalExpr(text, params)
              if (isFinite(number)) list[index] = number
            })
            copy[key] = list
          } else if (typeof value === 'string') {
            const number = evalExpr(value, params)
            if (isFinite(number)) copy[key] = number
          }
        }
        return copy
      }

      for (let index = 0; index < rawParts.length; index += 1) {
        // 算式 → 数字。先用上一版记下的算式重算（改 params 就整块跟着变），再看这次新写的算式。
        // 没有 params 时这一步只负责提醒「你写了算式却没给参数表」。
        const raw = resolveNumbers(reapply(rawParts[index]), params, `parts[${index}]`, warnings)
        const field = `parts[${index}]`
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return invalid(field, '每个零件必须是对象')
        }
        let shape = typeof raw.shape === 'string' ? raw.shape.trim().toLowerCase() : ''
        if (shape && !Object.prototype.hasOwnProperty.call(SHAPES, shape)) {
          return invalid(
            `${field}.shape`,
            `shape 必须是 ${SHAPE_NAMES.join(' / ')} 之一，收到 ${JSON.stringify(raw.shape)}`,
          )
        }
        // ---- 外部网格：给了 mesh 就是 shape:"mesh" ---------------------------
        //
        // 从文件读进来的一件东西，外形在 mesh 里。这里把它量出来（包围盒 → dims 与
        // meshOffset），后面所有环节就都不用知道它是「外部来的」：
        // extent 有了、at 有了、localMesh 有分支、导出照旧走编译后的顶点。
        //
        // 不认 mesh 里的东西就直接判错：静默画成 40×40×40 的空盒子比报错糟糕得多——
        // 用户会以为文件读进来了。
        let external = null
        if (raw.mesh !== undefined && raw.mesh !== null) {
          external = readExternalMesh(raw.mesh, field, warnings)
          if (!external) return invalid(`${field}.mesh`, 'mesh 需要 {verts:[[x,y,z],…], faces:[{indices:[i,j,k]},…]}，且至少有一个三角形')
          shape = 'mesh'
        }
        // 描述即形状：label/desc 里写了「齿轮」，圆柱就长成齿轮。已经写明机构形状的不动。
        const guessed = guessShape(raw)
        if (!shape || !Object.prototype.hasOwnProperty.call(SHAPES, shape)) {
          if (!shape && canMorph('', guessed)) {
            shape = guessed
            warnings.push(`${field} 没给 shape，按描述画成 ${guessed}（${SHAPES[guessed].mech}）`)
          } else if (!shape) {
            return invalid(
              `${field}.shape`,
              `shape 必须是 ${SHAPE_NAMES.join(' / ')} 之一；也可以只在 label/desc 里写「齿轮」「带轮」等描述，让它自己挑形状`,
            )
          }
        } else if (guessed && guessed !== shape && canMorph(shape, guessed)) {
          warnings.push(`${field}：描述里写了「${SHAPES[guessed].mech}」，shape 由 ${shape} 改成 ${guessed}`)
          shape = guessed
        }
        const spec = SHAPES[shape]
        // 外部网格的 dims 是量出来的，不是写出来的：用户写什么都不该覆盖它。
        if (external) raw.dims = external.dims.map((value) => Math.max(0.01, value))
        // ---- 标准件：写 spec:"M6" 就够了，其余尺寸由标准推 ------------------
        //
        // 螺栓/螺母/垫圈是**同一套标准**里的三个零件，尺寸由同一个 M 规格决定。
        // 以前三样都靠手填 dims，填错不报错——实测「M6 螺栓 + 对边 13 的螺母
        // （那是 M8 的）」得到 0 error、0 clash，螺母内孔 8.45 套在 ⌀6 的杆上，
        // 画出来是一圈悬空的铁环。
        //
        // 现在写 {shape:"nut", spec:"M6"} 就得到对边 10 / 厚 5 / 内孔 6；
        // 写 {shape:"washer", spec:"M6"} 得到 ⌀12/⌀6.4/1.6。用户显式给的 dims 优先。
        const fastener = FASTENER_SHAPES.includes(shape) ? metricDimsOf(shape, raw.spec === undefined ? raw.metric : raw.spec) : null
        if (fastener && shape === 'bolt') {
          // 螺栓的杆长必须用户给（它取决于夹紧厚度），所以只补「大径」和「头高」。
          const filled = Array.isArray(raw.dims) ? raw.dims.slice() : []
          // ⚠ spec 和 dims[0] 打架时，**spec 说了算**，而且要报出来。
          //
          // 这里踩过一个坑：写 {spec:"M6", dims:[8,6,0]} 得到的是
          // 杆 ⌀8（M8）+ 头高 6（M6 的值）——一个现实中不存在的混血件，
          // 而检查器一句都不说，因为「大径」和「头高」各自都是合法数字。
          // 后果比报错严重：fasten 那一整节按 dims[0] 判规格，于是这颗
          // 「M8 的杆 + M6 的头」会被当成 M8 去和 M8 的螺母配对，
          // 可它画出来的头又是 M6 的，两种判断各自自洽、互相打脸。
          const mentioned = raw.spec === undefined ? raw.metric : raw.spec
          const explicitSize = finiteNumber(filled[0]) && filled[0] > 0 ? filled[0] : 0
          if (explicitSize > 0 && Math.abs(explicitSize - fastener.dia) > 0.01) {
            warnings.push(
              `${field}：spec 写的是 ${mentioned}（大径 ⌀${round2(fastener.dia)}），`
              + `dims[0] 却是 ⌀${round2(explicitSize)}——按 spec 为准改成 ⌀${round2(fastener.dia)}。`
              + `要 M${round2(explicitSize)} 就写 spec:"M${round2(explicitSize)}"，别让两个数各说各的`,
            )
            filled[0] = fastener.dia
          }
          if (!finiteNumber(filled[0]) || filled[0] <= 0) filled[0] = fastener.dia
          if (!finiteNumber(filled[2]) || filled[2] <= 0) filled[2] = fastener.headHeight
          if (finiteNumber(filled[0]) && finiteNumber(filled[2])) {
            warnings.push(`${field}：按 ${raw.spec || raw.metric} 补成 M${round2(filled[0])}，头⌀${boltHeadDia(filled[0])}×${round2(filled[2])}（头径由 ISO 4762 定，不再按 1.5d 估）`)
          }
          raw.dims = filled
        } else if (fastener && Array.isArray(fastener.dims)) {
          // 螺母/垫圈：整套尺寸都由标准定，没写的才补。
          const filled = Array.isArray(raw.dims) ? raw.dims.slice() : []
          const sent = []
          fastener.dims.forEach((value, index) => {
            if (!finiteNumber(filled[index]) || filled[index] <= 0) {
              filled[index] = value
              sent.push(`dims[${index}]=${value}`)
            }
          })
          if (sent.length && raw.dims === undefined) {
            warnings.push(`${field}：按 ${raw.spec || raw.metric} 补 ${sent.join('、')}（ISO 4032/7089）`)
          }
          raw.dims = filled
        }
        const inputDims = Array.isArray(raw.dims) ? raw.dims.filter(finiteNumber) : []
        if (!Array.isArray(raw.dims)) {
          warnings.push(`${field}.dims 缺失，已按 ${shape} 默认尺寸补齐`)
        } else if (raw.dims.length !== spec.dims) {
          warnings.push(
            `${field}.dims 应为 ${spec.dims} 个数，收到 ${raw.dims.length} 个，已${raw.dims.length > spec.dims ? '截断' : '补齐'}`,
          )
        }
        const dims = []
        for (let position = 0; position < spec.dims; position += 1) {
          const value = inputDims[position]
          if (finiteNumber(value) && value > 0) {
            dims.push(value)
          } else {
            if (inputDims.length > position) warnings.push(`${field}.dims[${position}] 非正数，改用默认 ${spec.defaults[position]} mm`)
            dims.push(spec.defaults[position])
          }
        }

        let color = sanitizeColor(raw.color)
        if (!color) {
          if (raw.color !== undefined) warnings.push(`${field}.color 无法识别，已用灰色`)
          color = DEFAULT_COLOR
        }

        let confidence = 0.5
        if (finiteNumber(raw.confidence)) {
          confidence = clamp(raw.confidence, 0, 1)
          if (raw.confidence < 0 || raw.confidence > 1) warnings.push(`${field}.confidence 超出 0–1，已夹住`)
        }

        let id = sanitizeId(raw.id)
        if (raw.id !== undefined && !id) warnings.push(`${field}.id 只接受小写字母数字和 - _，已自动编号`)
        if (id && usedIds.has(id)) {
          warnings.push(`${field}.id「${id}」重复，已重新编号`)
          id = ''
        }
        if (!id) id = `p${parts.length + 1}`
        while (usedIds.has(id)) id = `p${parts.length + 1}${usedIds.size}`
        usedIds.add(id)

        // 机构参数：齿数 / 头数 / 槽数。都是可选，缺了按尺寸猜。
        //
        // `teeth: 0` 是**合法输入**，意思是「这件没有齿」——回读一份板子时，
        // 每个非齿轮零件都带着 teeth:0（字段总是存在），以前这会被当成
        // 「需要 ≥3 的整数」报一条警告：一块 164 件的真板刷出 111 条假警告，
        // 全是轴、套管、纵梁在喊「我的齿数不对」。警告一多，真问题就淹了。
        let teeth = 0
        if (raw.teeth !== undefined && raw.teeth !== null && raw.teeth !== 0) {
          if (!finiteNumber(raw.teeth) || raw.teeth < 3) {
            warnings.push(`${field}.teeth 需要 ≥3 的整数（0 表示没有齿），已按尺寸猜`)
          } else {
            teeth = Math.round(raw.teeth)
            if (teeth > 200) {
              warnings.push(`${field}.teeth 超过 200，已夹到 200`)
              teeth = 200
            }
          }
        }
        if (!teeth && SHAPES[shape].mech) teeth = defaultTeeth(shape, dims)
        let starts = 1
        if (finiteNumber(raw.starts) && raw.starts >= 1) starts = clamp(Math.round(raw.starts), 1, 8)
        let slots = 4
        if (finiteNumber(raw.slots) && raw.slots >= 3) slots = clamp(Math.round(raw.slots), 3, 12)

        // ---- 导程与螺距（丝杠 / 蜗杆）--------------------------------------------
        //
        // 为什么这一条必须有：量测要回答「电机转两圈、滑台走多远」，那个换算的
        // 唯一依据就是导程。上一版板上**根本没有这个字段**，于是这类问题永远
        // 只能是「丝杠在转」——量不出位移，只好让模型自己编一个数。
        //
        // 两种合法写法：
        //   lead    导程（毫米/转），最直接，优先
        //   pitch   螺距 × starts（多头丝杠就是「螺距 × 头数」），也算得出来
        // 只给 pitch 时按 starts 换算成 lead；两者都没给时**不补默认值**
        // （补一个假导程会把量测结论带偏，宁可在量测时说「缺导程」）。
        let pitch = 0
        if (finiteNumber(raw.pitch) && raw.pitch > 0) pitch = round3(raw.pitch)
        else if (finiteNumber(raw.lead) && raw.lead > 0 && starts > 0) pitch = round3(raw.lead / starts)
        let lead = 0
        if (finiteNumber(raw.lead) && raw.lead > 0) lead = round3(raw.lead)
        else if (pitch > 0) lead = round3(pitch * starts)

        // 螺旋角（斜齿/人字齿）：0 < 角 < 45°，缺省按形状给一个好看的。
        let helix = 0
        if (shape === 'helical' || shape === 'herringbone') {
          const fallback = shape === 'herringbone' ? 30 : 20
          if (finiteNumber(raw.helix) && raw.helix > 0 && raw.helix < 45) {
            helix = raw.helix
          } else {
            helix = fallback
            if (raw.helix !== undefined) warnings.push(`${field}.helix 需要 0–45 之间的角度，已用 ${fallback}°`)
          }
        }

        // 模数换算：写 module + teeth 就能算出分度圆直径（d = m·z），比直接报直径好核对。
        // 只对齿轮（直齿/斜齿/人字/锥齿）生效，且要两者都给了才替换 dims[0]。
        if (GEAR_SHAPES.includes(shape) && finiteNumber(raw.module) && raw.module > 0 && raw.teeth !== undefined) {
          const byModule = round2(raw.module * Math.round(raw.teeth))
          if (byModule > 0 && Math.abs(byModule - dims[0]) > 0.01) {
            warnings.push(`${field}：按 m${raw.module}×z${Math.round(raw.teeth)} 把分度圆直径从 ${round2(dims[0])} 改成 ${byModule}`)
            dims[0] = byModule
          }
        }

        const extent = extentOf(shape, dims, { teeth })
        const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 24) : ''
        const desc = typeof raw.desc === 'string' && raw.desc.trim() ? raw.desc.trim().slice(0, 60) : ''

        // ---- 特征 -------------------------------------------------------------
        const features = []
        const featureIds = new Set()
        if (raw.features !== undefined) {
          if (!Array.isArray(raw.features)) {
            warnings.push(`${field}.features 应为数组，已忽略`)
          } else {
            if (raw.features.length > MAX_FEATURES) {
              warnings.push(`${field}.features 超过 ${MAX_FEATURES} 条，只取前 ${MAX_FEATURES} 条`)
            }
            for (let fi = 0; fi < Math.min(raw.features.length, MAX_FEATURES); fi += 1) {
              const parsed = readFeature(raw.features[fi], `${field}.features[${fi}]`, shape, extent, warnings)
              if (parsed && parsed.ok === false) return parsed
              if (!parsed) continue
              const isExtended = EXTENDED_FEATURE_KINDS.includes(parsed.kind)
              // 螺孔在盒体/板上和普通孔一样挖穿，只是多画一圈螺纹；扩展加工元数据原样保留。
              if (!isExtended && spec.axial) {
                if (parsed.kind !== 'bore') {
                  warnings.push(`${field}.features[${fi}]：${shape} 只支持过轴线的孔，其它特征已忽略`)
                  continue
                }
                if (Math.hypot(parsed.at[0], parsed.at[1]) > 0.5) {
                  warnings.push(`${field}.features[${fi}]：${shape} 的孔必须过轴线，已挪到中心`)
                }
                parsed.at = [0, 0]
                parsed.through = true
                parsed.depth = dims[1]
              } else if (!isExtended && !spec.flat) {
                warnings.push(`${field}.features[${fi}]：${shape} 不支持特征，已忽略（换 box/plate/cylinder 才画得出细节）`)
                continue
              } else if (!isExtended && (shape === 'rack' || shape === 'link') && parsed.kind !== 'bore' && parsed.kind !== 'tap') {
                warnings.push(`${field}.features[${fi}]：${shape} 只画得出通孔，${parsed.kind} 已忽略`)
                continue
              }
              let fid = sanitizeId(raw.features[fi] && raw.features[fi].id) || `f${features.length}`
              while (featureIds.has(fid)) fid = `${fid}x`
              featureIds.add(fid)
              parsed.id = fid
              features.push(parsed)
              // 带孔的凸台 = 凸台 + 一个同心的通孔，渲染时不需要特例。
              if (parsed.kind === 'boss' && parsed.bore) {
                features.push({
                  kind: 'bore',
                  id: `${fid}b`,
                  dia: parsed.bore,
                  at: [parsed.at[0], parsed.at[1]],
                  depth: extent[2],
                  through: true,
                  z: extent[2] / 2,
                  derived: true,
                })
              }
            }
          }
        }

        // 镶套/衬套必须有内孔；没有就按「没给」补一个，免得渲染出实心柱。
        let hole
        if (shape === 'sleeve') {
          const inner = features.find((feature) => feature.kind === 'bore')
          if (inner) {
            hole = inner.dia
          } else if (finiteNumber(raw.hole) && raw.hole > 0 && raw.hole < dims[0]) {
            // **显式写的 hole 要先于 55% 派生规则。**
            // 以前这里不读 raw.hole，于是 `{sleeve, dims:[40,30], hole:20}`
            // 被静默改成 ⌀22（40×0.55）——用户写了一个数，系统换成了另一个数，
            // 还发一条「已按外径的 55% 补 ⌀22」的提示，等于说「我改了你写的值」。
            // 轴套本来就是「外径 + 内孔」两个数，内孔是最该被尊重的那个。
            hole = round2(raw.hole)
            features.push({ kind: 'bore', id: 'f0', dia: hole, at: [0, 0], depth: dims[1], through: true, z: dims[1] / 2 })
          } else {
            hole = round2(dims[0] * 0.55)
            warnings.push(`${field}：sleeve 需要一个内孔，已按外径的 55% 补 ⌀${hole}`)
            features.push({ kind: 'bore', id: 'f0', dia: hole, at: [0, 0], depth: dims[1], through: true, z: dims[1] / 2 })
          }
          if (hole >= dims[0] - 0.5) {
            const fixed = round2(hole + 3)
            warnings.push(`${field}：衬套外径 ⌀${dims[0]} 不大于内孔 ⌀${hole}，已改 ⌀${fixed}`)
            dims[0] = fixed
          }
        } else if (spec.axial) {
          const inner = features.find((feature) => feature.kind === 'bore')
          if (inner) hole = inner.dia
        }
        // 回转件的 `hole: 20` 写法：**任何轴向零件都该认**，不只是 cone。
        //
        // 这里以前只有 cone 分支读 raw.hole。于是 `{shape:"cylinder", dims:[60,40], hole:20}`
        // ——中空轴、轴套、法兰盘最常见的写法——`hole` 被**静默丢弃**：
        //   画出来是实心的、下游「能不能穿过去」看不见这圈孔、
        //   `place:{on:"hub/f0"}` 报「那个件上没有这个孔」（它明明写了）。
        // 更糟的是没有任何 warning，写的人以为自己写对了。
        //
        // 通用化之后统一补一条 derived 的 bore 特征：localMesh 和 holesOf 都靠 features
        // 认孔，只挂一个 hole 字段而不落成特征，下游会一半看得见一半看不见。
        if (
          hole === undefined
          && finiteNumber(raw.hole)
          && raw.hole > 0
          && spec.axial
          && shape !== 'bearing'
          && shape !== 'washer'
          && shape !== 'nut'
          && shape !== 'torus'
        ) {
          const asked = round2(raw.hole)
          if (asked < dims[0]) {
            hole = asked
            features.push({
              kind: 'bore',
              id: features.some((feature) => feature.id === 'f0') ? `h${features.length}` : 'f0',
              dia: hole,
              at: [0, 0],
              depth: dims[1],
              through: true,
              z: dims[1] / 2,
              derived: true,
            })
          } else {
            warnings.push(`${field}.hole ⌀${asked} 不小于外径 ⌀${dims[0]}，已忽略（那不是孔，是壁厚为零）`)
          }
        }
        // 环（卡簧 / 挡圈 / O 圈）的内孔**不是自由参数**：torus 是个圆环，
        // 内孔 = 外径 − 2×线径，由几何唯一决定。
        //
        // 以前这里对 torus 什么都不做，`raw.hole` 就被静默丢掉了：
        // 真板子上两个 `{torus, dims:[32,1.6], hole:30}` 的轴用卡簧，
        // `part.hole` 是 undefined，而 holesOf 又按几何补出 ⌀28.8——
        // **同一个孔，写进去的是 ⌀30、判据用的是 ⌀28.8**，两套数各说各话。
        //
        // 光「按几何算」是不够的：那会算出 ⌀28.8，于是两件卡簧套不上
        // ⌀30 的进料套管，凭空多出两条「孔比轴细」。也就是把一句沉默
        // 换成了两条假报——更糟。
        //
        // 真正的问题是 **torus 的 dims[1] 有两种读法**：
        //   当**线径**读 → 内孔 = 外径 − 2×线径（圆环本来就是这么长出来的）
        //   当**厚度**读 → 内孔由 hole 定，线径 = (外径 − 内孔) / 2
        // 卡簧、挡圈这类薄片件，用户写 dims:[32,1.6] 指的是**厚度 1.6**，
        // 再写 `hole:30` 说清内孔——两个数各有各的用，并不矛盾。
        //
        // 所以：**写了 hole 就以 hole 为准**（那是装配上真正要紧的数），
        // 线径按它反推回去。反推出来的线径和原来写的差得多时说出来，
        // 让人知道 dims[1] 被重新解释过了——但结论照 hole 走，不制造假报。
        if (shape === 'torus') {
          const outer = dims[0]
          const asWire = Math.min(dims[1], outer * 0.95)
          const innerFromWire = round2(Math.max(0, outer - 2 * asWire))
          if (finiteNumber(raw.hole) && raw.hole > 0 && raw.hole < outer) {
            const asked = round2(raw.hole)
            const wire = round2((outer - asked) / 2)
            if (Math.abs(asked - innerFromWire) > 0.5) {
              warnings.push(
                `${field}：torus 的 dims[1] 平时按**线径**读（${outer} − 2×${asWire} → 内孔 ⌀${innerFromWire}），`
                + `但你写了 hole:${asked}，所以改按**厚度**读：内孔 ⌀${asked}、线径 ⌀${wire}。`
                + `不想这样的话，删掉 hole 让内孔由 dims 决定`,
              )
            }
            hole = asked
            dims[1] = wire
          } else if (innerFromWire > 0) {
            hole = innerFromWire
          }
        }
        // 轴承的内孔是它**尺寸的一部分**（dims: [外径, 内径, 宽]），不是可选的 features。
        // 不把 dims[1] 记进 hole，下游所有「能不能穿过去」的判断都看不见这圈孔：
        // 轴穿轴承会被判成穿实体、衬套装进轴承会被判成装不进——可轴承天生就该有内孔。
        // 无论通过 patch 改 dims 还是改 params 驱动 dims[1]，hole 都必须随 dims[1] 同步重算，
        // 不能沿用上一版残留的旧 hole 值。
        if (shape === 'bearing' && finiteNumber(dims[1]) && dims[1] > 0) {
          hole = round2(Math.min(dims[1], dims[0] * 0.85))
        }
        // 螺母和垫圈的天生内孔同理，只是它们一直没被记进 hole。
        //
        // 后果很具体：`holesOf` 里另有一套「按 dims 推内孔」的算式（nut 用 0.65×对边、
        // washer 用 dims[1]），可 `part.hole` 是空的。于是**同一圈孔，一半的检查看得见、
        // 一半看不见**：fitsThroughHole 走 hole 字段会说「这螺母没有孔」，
        // 而 holesOf 又说有——两套判据各说各话。
        //
        // 现在统一到 hole 字段（和 bearing 的做法一致），并让 holesOf 优先用它。
        if (shape === 'nut' && hole === undefined) {
          // 螺母的内孔就是它配的螺纹公称直径。写 spec:"M6" 时由标准定，
          // 只写 dims:[对边,厚] 时退回「对边 × 0.65」的粗估（M6 对边 10 → ⌀6.5）。
          const fromSpec = metricSizeOf(raw.spec === undefined ? raw.metric : raw.spec)
          hole = round2(fromSpec > 0 ? fromSpec : nutBoreFor(Math.max(2, dims[0])))
        }
        if (shape === 'washer' && hole === undefined) {
          const outer = Math.max(1, dims[0])
          const inner = finiteNumber(dims[1]) && dims[1] > 0 && dims[1] < outer ? dims[1] : outer * 0.52
          hole = round2(inner)
        }
        // 圆锥本身不是 axial（它是个锥体，不是「Φ×长」的管），所以上面那条 axial 分支
        // 管不到它。可「入口导套 / 喇叭口 / 锥套」天生是空的，得让它也能有中心孔——
        // 写法统一成 `hole: 40`（和 bearing 一样直接给直径），或 features 里一个 bore。
        if (shape === 'cone' && hole === undefined) {
          const inner = features.find((feature) => feature.kind === 'bore')
          if (inner) hole = inner.dia
          else if (finiteNumber(raw.hole) && raw.hole > 0) {
            hole = round2(raw.hole)
            // 和 sleeve 一样补一条推导出来的 bore：localMesh 和 holesOf 都靠 features
            // 认这个孔，只写个 hole 字段而不落成特征，下游一半看得见一半看不见。
            features.push({
              kind: 'bore',
              id: 'f0',
              dia: hole,
              at: [0, 0],
              depth: dims[2],
              through: true,
              z: dims[2] / 2,
              derived: true,
            })
          }
        }

        // ---- 端口 -------------------------------------------------------------
        const ports = []
        if (spec.flat) {
          for (const feature of features) {
            if (feature.derived) continue
            if (feature.kind === 'bore' || feature.kind === 'tap') {
              ports.push({
                id: feature.id,
                kind: feature.kind === 'tap' ? 'tap' : 'bore',
                dia: feature.dia,
                p: [feature.at[0], feature.at[1], extent[2] / 2],
                n: [0, 0, 1],
              })
            } else if (feature.kind === 'boss' && feature.bore) {
              ports.push({
                id: feature.id,
                kind: 'boss',
                dia: feature.bore,
                p: [feature.at[0], feature.at[1], extent[2] / 2 + feature.height],
                n: [0, 0, 1],
              })
            } else if (feature.kind === 'slot') {
              // 槽也是连接点：销在槽里滑动、滑块沿槽走，都靠它对接。
              ports.push({
                id: feature.id,
                kind: 'slot',
                dia: 0,
                p: [feature.at[0], feature.at[1], extent[2] / 2],
                n: [0, 0, 1],
              })
            }
          }
        } else if (shape === 'sleeve') {
          ports.push({ id: 's', kind: 'press', dia: hole || dims[0] * 0.55, p: [0, 0, 0], n: [0, 0, 1] })
        } else if (spec.axial) {
          const half = extent[2] / 2
          const dia = hole || dims[0]
          ports.push({ id: 'e0', kind: hole ? 'bore' : 'end', dia, p: [0, 0, -half], n: [0, 0, -1] })
          ports.push({ id: 'e1', kind: hole ? 'bore' : 'end', dia, p: [0, 0, half], n: [0, 0, 1] })
        }

        // 连杆两端是销孔，齿条两端是安装面：这两类要各有一个能对上的端口。
        if (shape === 'link') {
          const pin = linkPin(dims, features)
          ports.push({ id: 'a', kind: 'bore', dia: pin, p: [-dims[0] / 2, 0, 0], n: [0, 0, 1] })
          ports.push({ id: 'b', kind: 'bore', dia: pin, p: [dims[0] / 2, 0, 0], n: [0, 0, 1] })
        } else if (shape === 'rack') {
          ports.push({ id: 'x0', kind: 'face', dia: 0, p: [-dims[0] / 2, 0, 0], n: [-1, 0, 0] })
          ports.push({ id: 'x1', kind: 'face', dia: 0, p: [dims[0] / 2, 0, 0], n: [1, 0, 0] })
        } else if (shape === 'yoke') {
          // 叉架三个口：槽里托住的轴（朝 +Y），以及底面装到机架上（朝 −Y）。
          const slotW = dims[2] > 0 && dims[2] < dims[0] * 0.9 ? dims[2] : dims[0] * 0.5
          const bore = hole || slotW
          ports.push({ id: 'seat', kind: 'bore', dia: bore, p: [0, dims[1] * 0.29, 0], n: [0, 1, 0] })
          ports.push({ id: 'base', kind: 'face', dia: 0, p: [0, -dims[1] / 2, 0], n: [0, -1, 0] })
        } else if (shape === 'bracket') {
          // 角码两个安装面：立面朝 −X、底面朝 −Y（各贴一个互相垂直的件）。
          // 板厚就是 dims[2]，两面各让半个板厚，贴上去才不互相穿。
          const t = Math.max(0.3, Math.min(dims[2] > 0 ? dims[2] : 4, Math.min(dims[0], dims[1]) / 3)) / 2
          ports.push({ id: 'faceX', kind: 'face', dia: 0, p: [-t, dims[1] / 2 - t, 0], n: [-1, 0, 0] })
          ports.push({ id: 'faceY', kind: 'face', dia: 0, p: [dims[0] / 2 - t, -t, 0], n: [0, -1, 0] })
        }

        let declaredPorts = false
        if (raw.ports !== undefined) {
          if (!Array.isArray(raw.ports)) {
            warnings.push(`${field}.ports 应为数组，已忽略`)
          } else if (raw.ports.length > MAX_PORTS) {
            warnings.push(`${field}.ports 超过 ${MAX_PORTS} 个，只取前 ${MAX_PORTS} 个`)
          }
          const list = Array.isArray(raw.ports) ? raw.ports.slice(0, MAX_PORTS) : []
          for (let pi = 0; pi < list.length; pi += 1) {
            const rawPort = list[pi]
            // 三种写法都认：`at`+`axis` 是文档里的写法，`p`+`n` 是**输出**格式的写法
            // （draft_peek 读回来的端口就长这样），`at`+`n` 是两者混写。
            // 只认 at 的话，把一份板子读出来再写回去——端口全被丢掉，还刷一屏
            // 「需要 [x,y,z]，已忽略」的假警告。2026-11-28 实测：一块 164 件的真板
            // 279 个端口全丢，warnings 里 279 条全是这个。
            const at = readTriple(rawPort && (rawPort.at || rawPort.p))
            if (!at) {
              warnings.push(`${field}.ports[${pi}] 缺位置：需要 at:[x,y,z]（或 p:[x,y,z]），已忽略`)
              continue
            }
            let pid = sanitizeId(rawPort.id) || `x${ports.length}`
            // 同名的自动端口让位给声明端口——声明是更准确的那份。
            // 以前是一律加后缀（e0 → e0x），于是把一块板读出来再写回去，端口就翻倍了：
            // 自动的 e0/e1 和声明的 e0/e1 并存，位置还一样。
            const clash = ports.findIndex((port) => port.id === pid)
            if (clash >= 0) ports.splice(clash, 1)
            while (ports.some((port) => port.id === pid)) pid = `${pid}x`
            const axis = readTriple(rawPort.axis || rawPort.n) || [0, 0, 1]
            const length = Math.hypot(axis[0], axis[1], axis[2]) || 1
            ports.push({
              id: pid,
              kind: typeof rawPort.kind === 'string' ? rawPort.kind.trim().slice(0, 10) : 'face',
              dia: finiteNumber(rawPort.dia) && rawPort.dia > 0 ? rawPort.dia : 0,
              p: at,
              n: [axis[0] / length, axis[1] / length, axis[2] / length],
            })
            declaredPorts = true
          }
        }

        // ---- 镶套引用 ---------------------------------------------------------
        let insert = null
        if (raw.insert !== undefined && raw.insert !== null) {
          if (typeof raw.insert !== 'object' || Array.isArray(raw.insert)) {
            return invalid(`${field}.insert`, 'insert 需要 { host:"p1", feature:"f0" }')
          }
          const host = sanitizeId(raw.insert.host)
          if (!host) return invalid(`${field}.insert.host`, 'insert.host 需要宿主零件的 id，如 "p1"')
          const feature = sanitizeId(raw.insert.feature) || 'f0'
          insert = { host, feature, note: typeof raw.insert.note === 'string' ? raw.insert.note.slice(0, 40) : '' }
          // 上一版存下来的「用户原本要的长度」：镶套长度每版按宿主厚度重算，但重算的
          // 下界是用户的意图，丢了这个数就会一路被撑长。
          if (finiteNumber(raw.insert.wantLength)) insert.wantLength = raw.insert.wantLength
        }

        // ---- 套装：把这一件套到宿主件的轴线上 --------------------------------
        //
        // 这是装配里出现频率最高、而以前**根本写不出来**的一条约束。
        //
        // 「把齿轮装到轴上」用 place 不行——那是面贴面，齿轮会贴在轴的端面上；
        // 用 insert 也不行——insert 要宿主上有个孔特征，可**轴是实心件，没有孔**。
        // 于是唯一的写法是手算 at:[x,y,z]，而这正是「不用算坐标」想消灭的东西。
        // 实测一块 164 件的真板子：place 0 处、insert 0 处、全部 164 件手写 at。
        //
        // mount 写的是意图本身：套在哪根轴上、沿轴向偏多少、要不要跟着它转。
        // 坐标（含轴向的 rot）全部由几何算出来。
        let mountSpec = null
        if (raw.mount !== undefined && raw.mount !== null) {
          if (typeof raw.mount !== 'object' || Array.isArray(raw.mount)) {
            return invalid(`${field}.mount`, 'mount 需要 { on:"p1" }（on 是轴的 id；可加 along 轴向偏移）')
          }
          // 上一版存下来的是归一化后的 { hostId, along, spin }，要能原样吃回去。
          const hostId = sanitizeId(raw.mount.hostId) || sanitizeId(raw.mount.on) || sanitizeId(raw.mount.host)
          if (!hostId) return invalid(`${field}.mount.on`, 'mount.on 需要宿主零件 id，如 "shaft"')
          // along：沿宿主轴向的偏移（毫米，正 = 朝宿主本地 +Z 那头）。
          // 「装在轴中间」就写 along:0，不用知道轴有多长、摆在哪。
          let along = 0
          const rawAlong = raw.mount.along
          if (rawAlong !== undefined && rawAlong !== null) {
            if (typeof rawAlong === 'string') {
              const value = evalExpr(rawAlong, params)
              if (isFinite(value)) along = value
              else warnings.push(`${field}.mount.along 算不出来（"${rawAlong}"）：引用了不存在的参数，按 0`)
            } else if (finiteNumber(rawAlong)) {
              along = rawAlong
            } else {
              warnings.push(`${field}.mount.along 需要毫米数，已按 0`)
            }
          }
          mountSpec = {
            on: hostId,
            hostId,
            along: Math.round(along * 1000) / 1000,
            // spin:false = 不跟着宿主转（松套在轴上，比如空转的带轮）。
            spin: raw.mount.spin !== false,
          }
        }

        // ---- 位移与落座：不为「把一件挪到该在的位置」写坐标 -----------------------
        //
        // 真板子上有两处机械错误，都不是「写错尺寸」，而是「位置差一点」：
        //
        //   1. 4 对蜗杆副的中心距是 25mm，应该是 32mm（分度圆半径和）——差 7mm
        //   2. 8 个锥齿轮套在角轴上，该沿轴推到位
        //
        // 以前这种修正只有一条路：自己算三角、把结果写成一串 at 数字。
        // 可那两个 `at` 本来是由**别的约束**决定的位置——这次算对了，
        // 下次谁改了蜗杆的分度圆、或者挪了电机，这串数字就全错了，
        // 而板子上没有任何东西记得「它和蜗杆要保持 32mm」。
        //
        // 所以这里记的是**意图**，不是坐标：
        //
        //   move: { to:"32"|32, from:"p68" }    和 from 这件保持指定的中心距，
        //                                       方向沿两轴的公垂线（右旋为正）
        //   seat: { on:"p4", until:0 }         沿 on 的轴向推进到「顶到某个平面」为止
        //
        // 具体坐标在求解时按**当前的几何**算，每一版重算。
        let moveSpec = null
        if (raw.move !== undefined && raw.move !== null) {
          if (typeof raw.move !== 'object' || Array.isArray(raw.move)) {
            return invalid(`${field}.move`, 'move 需要 { to:32, from:"p68" }（to = 目标中心距，from = 参照件的 id）')
          }
          const fromId = sanitizeId(raw.move.from) || sanitizeId(raw.move.against)
          if (!fromId) return invalid(`${field}.move.from`, 'move.from 需要参照零件的 id，如 "p68"')
          let to = NaN
          const rawTo = raw.move.to
          if (typeof rawTo === 'string') {
            const value = evalExpr(rawTo, params)
            if (isFinite(value)) to = value
            else warnings.push(`${field}.move.to 算不出来（"${rawTo}"）：引用了不存在的参数`)
          } else if (finiteNumber(rawTo)) {
            to = rawTo
          }
          if (!isFinite(to) || to <= 0) {
            return invalid(`${field}.move.to`, 'move.to 需要一个正的毫米数（要保住的中心距）')
          }
          moveSpec = { to: round2(to), from: fromId }
        }

        let seatSpec = null
        if (raw.seat !== undefined && raw.seat !== null) {
          if (typeof raw.seat !== 'object' || Array.isArray(raw.seat)) {
            return invalid(`${field}.seat`, 'seat 需要 { on:"p4" }（on = 它套着的那根轴/那个件）')
          }
          const onId = sanitizeId(raw.seat.on) || sanitizeId(raw.seat.host)
          if (!onId) return invalid(`${field}.seat.on`, 'seat.on 需要宿主零件 id，如 "p4"')
          let until = 0
          if (finiteNumber(raw.seat.until)) until = raw.seat.until
          else if (raw.seat.until !== undefined && raw.seat.until !== null) {
            warnings.push(`${field}.seat.until 需要毫米数，已按 0（顶到对端）`)
          }
          seatSpec = { on: onId, until: round2(until) }
        }

        // ---- 落位引用：让这一件的某个面贴到宿主某一面的中心 -------------------
        let placeSpec = null
        if (raw.place !== undefined && raw.place !== null) {
          if (typeof raw.place !== 'object' || Array.isArray(raw.place)) {
            return invalid(`${field}.place`, 'place 需要 { on:"p1/top" }（也可以写 on:"p1", face:"top"）')
          }
          // 上一版存下来的是**归一化后的** place（{on:"top", face:"bottom", hostId:"p1"}），
          // 这一版要能原样吃回去——否则增量编辑第二次就会把 "top" 当成宿主 id，整块板直接失败。
          // 注意：state 里 on 是宿主的那个面、face 是自己的那个面，两个都不能丢。
          const storedOn = typeof raw.place.on === 'string' ? faceKey(raw.place.on) : ''
          const fromState =
            typeof raw.place.hostId === 'string' && raw.place.hostId && storedOn ? { host: raw.place.hostId, onFace: storedOn } : null
          // 目标面可以写成 "p1/top"、"p1@top"，也可以拆成 on + face 两个字段。
          let host = ''
          let onFace = ''
          // 装到孔上：孔 id（如 "f0"）。空表示「贴到面上」。
          let placeHole = typeof raw.place.hole === 'string' ? raw.place.hole.trim() : ''
          if (fromState) {
            host = fromState.host
            onFace = fromState.onFace
          } else if (typeof raw.place.on === 'string') {
            const ref = readPlaceRef(raw.place.on)
            if (!ref) {
              return invalid(
                `${field}.place.on`,
                `认不出「${raw.place.on}」；写成 "宿主id/面" 或 "宿主id/孔id"，面是 ${Object.keys(FACE_DEFS).join(' / ')}`,
              )
            }
            host = ref.host
            onFace = ref.face
            if (ref.hole) placeHole = ref.hole
          } else if (typeof raw.place.host === 'string') {
            host = sanitizeId(raw.place.host)
            // 只给 host 不给面：默认顶面。留空会让 FACE_DEFS[''] 变成 undefined 一路崩到 orientTo。
            onFace = 'top'
          }
          if (!host) return invalid(`${field}.place.host`, 'place 需要宿主零件 id，如 "p1"')
          // 裸输入里 face 是「宿主的面」（配 host 用）；归一化后的 state 里 face 是「自己的面」，
          // 两种语义同名不同义——只有 not fromState 时才拿它当宿主面。
          if (!fromState && typeof raw.place.face === 'string' && raw.place.face.trim()) {
            const explicit = faceKey(raw.place.face)
            if (!explicit) {
              return invalid(`${field}.place.face`, `面只能是 ${Object.keys(FACE_DEFS).join(' / ')}，收到 ${JSON.stringify(raw.place.face)}`)
            }
            onFace = explicit
          }
          // 自己贴哪一面：没写就用宿主那面的对面（两个面互相贴住）。
          const ownRaw = typeof raw.place.mine === 'string' ? raw.place.mine : raw.place.side
          let ownFace = typeof ownRaw === 'string' && ownRaw.trim() ? faceKey(ownRaw) : ''
          if (typeof ownRaw === 'string' && ownRaw.trim() && !ownFace) {
            return invalid(`${field}.place.mine`, `面只能是 ${Object.keys(FACE_DEFS).join(' / ')}，收到 ${JSON.stringify(ownRaw)}`)
          }
          if (!ownFace) {
            // 归一化后的 state 里 face 已经是键名，能直接认；裸输入才退到「宿主对面」。
            const stored = faceKey(raw.place.face)
            ownFace = stored || OPPOSITE_FACE[onFace] || 'bottom'
          }
          // 偏移也可以参数化：place.at:["off",0]。
          const rawOffset = raw.place.at
          const offset = Array.isArray(rawOffset)
            ? rawOffset.slice(0, 2).map((item) => {
                if (typeof item !== 'string') return finiteNumber(item) ? item : 0
                const value = evalExpr(item, params)
                if (isFinite(value)) return value
                warnings.push(`${field}.place.at 算不出来（"${item}"）：引用了不存在的参数`)
                return 0
              })
            : [0, 0]
          while (offset.length < 2) offset.push(0)
          placeSpec = {
            on: onFace,
            face: ownFace,
            hostId: host,
            // 装到孔上：存孔 id，坐标留给求解时按**宿主当前的几何**算。
            // 存坐标就错了——宿主挪了、转了、孔被改到别处，存下来的坐标全是死的。
            hole: placeHole || undefined,
            at: offset,
            gap: finiteNumber(raw.place.gap) ? raw.place.gap : 0,
            turn: raw.place.turn !== false,
          }
        }

        const at = readTriple(raw.at)
        // 分层：写什么认什么，没写就按形状猜（转的算传动，其余算固定）。
        const rawRole = raw.role === undefined || raw.role === null ? '' : raw.role
        let role = roleKey(rawRole)
        if (!role) {
          role = guessRole(shape)
          if (typeof rawRole === 'string' && rawRole.trim()) {
            warnings.push(`${field}.role 认不出 ${JSON.stringify(rawRole)}，按「${ROLES[role].label}」处理`)
          }
        }
        // ---- 材料 ------------------------------------------------------------
        // 优先用写明的；没写就按件名推一步（只推**明确**的，见 guessMaterial）。
        //
        // 为什么认不出要报警而不是默默按钢：一块竹木机架上写 "6061"，
        // 密度差 2.91 倍，估重就从 38kg 变成 110kg。那个数字会被拿去选电机、
        // 算惯量、判堵转——**一个错到底的数字比一个空值危险得多**。
        const rawMaterial = typeof raw.material === 'string' && raw.material.trim() ? raw.material.trim().slice(0, 20) : ''
        let materialGuess = ''
        if (!rawMaterial) {
          materialGuess = guessMaterial(label)
        } else if (!isKnownMaterial(rawMaterial)) {
          warnings.push(
            `${field}.material「${rawMaterial}」认不出，已按钢（${MATERIALS.steel.density}）算——写中文名或常见牌号都能认：`
            + `6061/7075（铝）、304/316（不锈钢）、Q235/45（钢）、H62（黄铜）、POM（赛钢）、尼龙、竹`,
          )
        }
        const material = rawMaterial || materialGuess || undefined

        parts.push({
          id,
          label,
          desc,
          role,
          roleLabel: ROLES[role].label,
          shape,
          dims,
          extent,
          hole,
          teeth,
          starts,
          slots,
          // 导程 / 螺距：只有丝杠和蜗杆才有意义，其它形状存 0 就当作没有。
          // 量测（measure.js）靠它把「转多少圈」换算成「走多远」。
          lead: shape === 'screw' || shape === 'worm' ? lead : undefined,
          pitch: (shape === 'screw' || shape === 'worm') && pitch > 0 ? pitch : undefined,
          helix,
          at,
          rot: readTriple(raw.rot) || [0, 0, 0],
          color,
          confidence,
          alpha: alphaOf(confidence),
          // 「这件还没建模」的**显式**声明。
          //
          // 这条路和名字判定并存，因为两者各有各的用：
          //   显式声明  模型主动标一件占位件时用。名字随便写，改图不改名也还在。
          //   名字判定  读**别人画的**板时用（真板子上 81 件全靠名字里的
          //             「未建模 / 待定 / 端视」认出来，那批板不可能重标一遍）。
          // 只留显式声明，读旧板时 81 件占位件一件都认不出；只留名字判定，
          // 新写的占位件一旦把名字起成正经名字就漏了。两条都要。
          placeholder: raw.placeholder === true || undefined,
          features,
          ports,
          declaredPorts,
          insert,
          mount: mountSpec,
          move: moveSpec,
          seat: seatSpec,
          place: placeSpec,
          oblique: raw.oblique === true,
          // 转速（rpm）：正数 = 绕自身轴按右手定则正转。写了它就是这一路传动的「源」，
          // 下游每一件的转速、转向都由齿数/直径比算出来，不是一行文字。
          spin: finiteNumber(raw.spin) && raw.spin !== 0 ? round2(raw.spin) : undefined,
          // 螺旋方向：只影响蜗杆传出去的正反转，不改外形（渲染那圈旋向是示意）。
          hand: shape === 'worm' || shape === 'screw' ? (raw.hand === 'left' ? 'left' : 'right') : undefined,
          rotGiven: raw.rot !== undefined,
          // 显示模式：'principle'（默认，画原理）| 'real'（画真东西，比如真螺纹）。
          // 只影响几何细节，不改尺寸、不改位置、不改干涉判定——所以切换它永远不会
          // 让一张本来装得上的装配变得装不上。
          detail: raw.detail === 'real' ? 'real' : 'principle',
          // 材料：质量和转动惯量全靠它。早先 massOf/volumeOf 会读 part.material，
          // 但 normalize 从来没把它存下来——于是不管写没写材料，一律按默认密度算。
          // 一百多件报出来的「估重」差了十几倍，而且没有任何地方会提示这件事。
          material,
          // 材料不是自己写的、是按件名推出来的：标出来，摘要里才敢说「这是推断的」。
          materialFrom: materialGuess ? 'label' : undefined,
          // 这一件的尺寸原本是算式：存着它，下一版改 params 才能整块跟着变。
          expr: raw.expr && typeof raw.expr === 'object' && Object.keys(raw.expr).length ? raw.expr : undefined,
          // 外部网格：顶点、面，以及「把网格挪到以自身中心为原点」的平移量。
          // 只有 shape:"mesh" 才有这两样。
          mesh: external ? external.mesh : undefined,
          meshOffset: external ? external.offset : undefined,
        })
      }

      const byId = new Map(parts.map((part) => [part.id, part]))

      // ---- 接头 ---------------------------------------------------------------
      const links = []
      // 每条 batch 命中了多少对：落盘时写回 board 里，下一版（以及 draft_peek）
      // 能直接看到「这条规则现在管着几对」，而不是只有 N 行展开后的 link。
      const batchHits = new Map()
      if (input.links !== undefined) {
        if (!Array.isArray(input.links)) {
          warnings.push('links 应为数组，已忽略')
        } else {
          // ---- 批量声明：一次说清一整族 -------------------------------------------
          //
          // 实测这块 164 件的板子：177 处穿模，但只来自几十类重复的搭配。
          // 四刀分瓣机是四重对称的（上/前/下/后 各一份），所以「内支臂压进内轴承座」
          // 这一种设计意图，几何上表现为 4 处、8 处、甚至 16 处重叠。
          // 一条一条写 → 用户要写 177 条；而且下一版挪动一个件，那 177 条还得重写。
          //
          // 于是这里给一条**按规则的声明**：写「哪些件和哪些件是怎么装的」，
          // 让机器自己去板子上找符合的那些对。
          //
          //   links: [
          //     { batch: true, a: "*内支臂", b: "*内轴承座", kind: "press", sameStation: true },
          //   ]
          //
          // 语法是字符串通配（只认 *，见 matchesPattern），不是正则——
          // 写这块板子的是模型，它不该需要知道正则的转义。
          // 一条 batch 一对都没配上时**明确告警**，绝不静默什么都不做。
          const expanded = []
          for (let index = 0; index < input.links.length; index += 1) {
            const raw = input.links[index]
            if (!raw || typeof raw !== 'object' || raw.batch !== true) {
              expanded.push({ raw, index })
              continue
            }
            const field = `links[${index}]`
            const patternA = typeof raw.a === 'string' ? raw.a.trim() : ''
            const patternB = typeof raw.b === 'string' ? raw.b.trim() : ''
            if (!patternA || !patternB) {
              warnings.push(`${field}：batch 需要 a 和 b 两个件名模式（如 a:"*/内支臂", b:"*/内轴承座"），已忽略`)
              continue
            }
            const kindRaw = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
            const pickA = parts.filter((part) => matchesPattern(part, patternA))
            const pickB = parts.filter((part) => matchesPattern(part, patternB))
            const pairs = []
            for (const pa of pickA) {
              for (const pb of pickB) {
                // 自己配自己要在**这里**挡掉。不能指望后面的「a===b 就丢掉」——
                // 那会让 matchCount 数错，还会刷出一条「需要两个不同的引用」的假警告。
                if (pa.id === pb.id) continue
                // 「同一工位」只在**两边都判得出工位**时才约束。
                //
                // stationOf 对判不出的件名返回 ''（机架梁、以及「A 角轴承座 前」
                // 这种方位写在名字中间的件）。如果拿 '' 直接去比，它和**任何**
                // 工位都不相等，于是一边判得出、一边判不出的对子会被全部丢掉：
                // 一条 batch 明明展开了 4 对，却一对都不生效，只留一句
                // 「一对都没配上」——而调用方（familiesOf 的 crossStation）
                // 用的是 `sa && sb && sa !== sb`，同样把 '' 当「不知道」。
                //
                // 两处口径必须一致，否则就是「建议说能用、写下去不生效」。
                if (raw.sameStation === true) {
                  const sa = stationOf(pa.label)
                  const sb = stationOf(pb.label)
                  if (sa && sb && sa !== sb) continue
                }
                pairs.push([pa.id, pb.id])
              }
            }
            if (!pairs.length) {
              warnings.push(
                `${field}：a:"${patternA}" 挑出 ${pickA.length} 件、b:"${patternB}" 挑出 ${pickB.length} 件，一对都没配上，这条没生效`
                + `——件名要写全，通配符只认开头/结尾/中间的 *`,
              )
              continue
            }
            // 一条 batch 展开成多条普通 link，后面的校验、去重、落盘全都走同一条路。
            for (const [a, b] of pairs) {
              expanded.push({ raw: { a, b, kind: kindRaw || raw.kind }, index, batch: index })
            }
            batchHits.set(index, { patternA, patternB, count: pairs.length, kind: kindRaw || 'bolt', sameStation: raw.sameStation === true })
          }
          for (let slot = 0; slot < expanded.length; slot += 1) {
            const item = expanded[slot]
            const raw = item.raw
            const index = item.index
            const field = item.batch === undefined ? `links[${index}]` : `links[${index}]→${slot}`
            if (!raw || typeof raw !== 'object') {
              warnings.push(`${field} 不是对象，已忽略`)
              continue
            }
            const a = typeof raw.a === 'string' ? raw.a.trim() : ''
            const b = typeof raw.b === 'string' ? raw.b.trim() : ''
            if (!a || !b || a === b) {
              warnings.push(`${field} 需要两个不同的引用，如 {a:"p1/f0", b:"p2/e0"} 或 {a:"p1", b:"p2", kind:"belt"}`)
              continue
            }
            const kindRaw = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : ''
            // ---- 传动副：必须写 kind ----------------------------------------------
            //
            // 只有**明确写了** kind 且落在 MECH_KINDS 里才是传动副。
            //
            // 以前这里是 `MECH_KINDS.includes(kindRaw) || (!a.includes('/') && !b.includes('/'))`——
            // 后半句把「两件都没写端口」也当成传动副。后果不是少一条提示，是**静默改写**：
            //   links:[{a:"p1", b:"p2", kind:"bolt"}]
            //   →   [{a:"p1", b:"p2", kind:"mesh", mech:true}]
            // 一块板子上写「这两件是螺栓连接」，存下来变成「这两个齿轮啮合」。
            // 三处后果，每一处都能把设计带偏：
            //   1. kind 字段被吞，(p1,p2) 被塞进 allied，那处螺栓连接
            //      会被当成「声明过的关系」不再报——**穿模提醒器被静默关掉了**
            //   2. mechsOf 把它当啮合对，stepOf 要求两边都是齿轮，不是齿轮就返回 null，
            //      于是整条传动链从源头断掉，而板子上那条 link 看着写得好好的
            //   3. 检查按「分度圆半径和」去量中心距，两根支臂被报「中心距 45 ≠ 40」
            const isMech = MECH_KINDS.includes(kindRaw)
            if (isMech) {
              const pa = parts.find((part) => part.id === a)
              const pb = parts.find((part) => part.id === b)
              if (!pa || !pb) {
                warnings.push(`${field}：传动副要写零件 id（不带 /端口），「${!pa ? a : b}」不在板上，已忽略`)
                continue
              }
              const kind = kindRaw
              if (links.some((link) => link.mech && link.kind === kind && ((link.a === a && link.b === b) || (link.a === b && link.b === a)))) continue
              links.push({ a, b, kind, mech: true, crossed: raw.crossed === true })
              continue
            }
            // ---- 端口引用的校验 ---------------------------------------------------
            //
            // 带 `/` 的写法只用来指「这个零件上的这个孔/面」。校验端口真的存在，
            // 因为那是用户明确点名的东西，写错名字应当立刻说。
            // 但**校验失败不再丢掉整条声明**——件名仍然是对的，关系仍然成立。
            if (a.includes('/') || b.includes('/')) {
              const bareA = a.split('/')[0]
              const bareB = b.split('/')[0]
              if (!parts.some((part) => part.id === bareA)) {
                return invalid(`${field}.a`, `零件「${bareA}」不存在；引用形状是 零件id 或 零件id/端口id`)
              }
              if (!parts.some((part) => part.id === bareB)) {
                return invalid(`${field}.b`, `零件「${bareB}」不存在；引用形状是 零件id 或 零件id/端口id`)
              }
              if (!portOwner(parts, a)) {
                warnings.push(`${field}.a 端口「${a}」不存在（件的端口会随特征变），只按件 ${bareA} 记装配关系`)
              }
              if (!portOwner(parts, b)) {
                warnings.push(`${field}.b 端口「${b}」不存在（件的端口会随特征变），只按件 ${bareB} 记装配关系`)
              }
            }
            // ---- 装配关系：两件之间「就是这么装在一起的」 --------------------------
            //
            // 这是**件与件的声明**，和传动副是两码事：不写端口、不推导几何、不进 mechsOf，
            // 只做一件事——告诉 inspectBoard「这一对不是撞上了」。
            //
            // 它填的正是真板子上最大的那个洞：164 件全是自由件（无 place/mount/insert），
            // 于是 177 处几何重叠只能按「没声明关系的穿模」报。而这些重叠里绝大多数
            // 是支臂压进轴承座、蜗杆肋焊在门架梁上——**设计上本来就该重叠**。
            //
            // 以前这块是**空的**：LINK_KINDS 里写着 bolt/press/slide/pin，
            // 但只有带端口的写法走得通；而盒/轴/轴承这些形状的端口是自动生成的
            // （轴向件只有 e0/e1 两个端面，box 一个都没有），
            // 所以 {a:"p1/e0", b:"p2/e0"} 稳定报「端口已经不存在」被整条丢掉——
            // 也就是说，**在真板子上，装配关系根本写不出来**。
            if (kindRaw && !MECH_KINDS.includes(kindRaw) && !LINK_KINDS.includes(kindRaw)) {
              warnings.push(`${field}.kind「${kindRaw}」认不出（可写 ${LINK_KINDS.filter((k) => k !== 'auto').join(' / ')}，传动另写 ${MECH_KINDS.join(' / ')}），已按 bolt 记`)
            }
            {
              const bareA = a.split('/')[0]
              const bareB = b.split('/')[0]
              if (!parts.some((part) => part.id === bareA)) {
                return invalid(`${field}.a`, `零件「${bareA}」不存在；引用形状是 零件id 或 零件id/端口id`)
              }
              if (!parts.some((part) => part.id === bareB)) {
                return invalid(`${field}.b`, `零件「${bareB}」不存在；引用形状是 零件id 或 零件id/端口id`)
              }
              if (bareA === bareB) {
                warnings.push(`${field}：a 和 b 指向同一件「${bareA}」，已忽略`)
                continue
              }
              const kind = LINK_KINDS.includes(kindRaw) && kindRaw !== 'auto' ? kindRaw : 'bolt'
              // 同一对只留一条。传动副优先：已经声明了 belt 的一对，不该被一条 bolt 再叠一层。
              const dup = links.find(
                (link) => (link.a === bareA && link.b === bareB) || (link.a === bareB && link.b === bareA),
              )
              if (dup) continue
              const entry = { a: bareA, b: bareB, kind }
              // 端口写法（p1/f0）保留下来当**证据**：它说明是哪个孔、哪个面。
              if (a.includes('/')) entry.aPort = a.slice(a.indexOf('/') + 1)
              if (b.includes('/')) entry.bPort = b.slice(b.indexOf('/') + 1)
              // 这一条是哪条 batch 展开出来的：存下来，下一版才知道「这一对是规则管的」。
              if (item.batch !== undefined) entry.rule = item.batch
              links.push(entry)
            }
          }
        }
      }

      // ---- 位置约束的求解 -----------------------------------------------------
      //
      // 落位、镶套、啮合、自动排布都是**约束**，不是坐标：每版的坐标由几何算出来，只写约束不写数。
      // 所以进求解前先清掉上一版算出来的位置（否则「从动轮有 at」会被当成用户亲手摆的，
      // 下一版宿主挪了它不挪——这正是上一版落位刚踩过的坑，啮合又踩了一遍）。
      //
      // 清空之后「这件有没有 at」等价于「解出来了没有」，于是顺序问题自然消失：
      // 每轮只解依赖已就位的那些，解不动留到下一轮。落位件贴着被啮合求解过的齿轮时，
      // 拿到的就是齿轮解完之后的坐标，而不是半路上的旧值。
      // 谁的位置是「用户手写的」：在外面记一遍再进求解。
      // 后面的自动排布会给没坐标的件塞临时 at，那之后再问「有没有 at」就分不清了。
      const givenAt = new Set(parts.filter((part) => Array.isArray(part.at)).map((part) => part.id))

      const autoLane = parts.filter((part) => !part.at && !part.insert && !part.place)
      const autoIndex = new Map(autoLane.map((part) => [part.id, part]))
      for (const part of autoLane) delete part.auto

      // 先跑一遍自动排布：给「还没落地、也没有任何约束」的件一个临时坐标。
      // 它只用来定「从动轮该在主动轮的哪一侧」，不是最终位置——下面还要清掉重解。
      {
        let cursor = 0
        for (const part of autoLane) {
          const halfX = part.extent[0] / 2
          part.at = [cursor + halfX, 0, part.extent[2] / 2]
          cursor = part.at[0] + halfX + Math.max(8, part.extent[0] * 0.3)
        }
      }

      // 啮合要保留「用户把从动轮摆在哪一侧」——清空 at 之前先把方位记下来，
      // 否则每版都会按默认的垂直方向重新摆，用户挪到下面去的从动轮会跳回右边。
      // 只要驱动件的位置可信就够了：从动轮的位置本来就是上一版算出来的，
      // 正因为它要重算，才需要先记下「它上版在哪一侧」。
      const facing = meshesToSolve(links, byId, warnings, parts)
      for (const mesh of facing) {
        const driven = mesh.driven
        if (!givenAt.has(mesh.driver.id) || !Array.isArray(driven.at)) continue
        // 方位只从两个来源取：
        //   meshed —— 上一版解出来的「在这件哪一侧」，是意图；
        //   givenAt —— 用户亲手摆了从动轮，位置就是意图。
        // 自动排布塞的临时坐标两个都不是，跳过，让它按默认方向首摆。
        if (!driven.meshed && !givenAt.has(driven.id)) continue
        const axis = applyMatrix(
          rotationMatrix(driven.rotGiven === true ? driven.rot || [0, 0, 0] : mesh.driver.rot || [0, 0, 0]),
          [0, 0, 1],
        )
        const delta = [driven.at[0] - mesh.driver.at[0], driven.at[1] - mesh.driver.at[1], driven.at[2] - mesh.driver.at[2]]
        const along = dot3(delta, axis)
        const flat = [delta[0] - along * axis[0], delta[1] - along * axis[1], delta[2] - along * axis[2]]
        const length = Math.hypot(flat[0], flat[1], flat[2])
        // 轴向错开多少也记着：新款第一次摆时两轮该平齐还是错开，由它决定。
        mesh.along = along
        // 两心恰好重合时没有「哪一侧」，就用默认的垂直方向。
        if (length > 1e-6) mesh.side = [flat[0] / length, flat[1] / length, flat[2] / length]
      }

      const meshes = facing

      // 齿条与蜗杆：同样是约束，同样每版重算。和啮合分开解，因为几何关系不一样——
      // 齿条是「分度线相切」，蜗杆是「两轴垂直交错、蜗杆分度圆与蜗轮分度圆相切」。
      const racks = racksToSolve(links, byId, parts)
      const worms = wormsToSolve(links, byId, parts)

      // 蜗杆：保留「用户把蜗轮摆在哪一侧」，否则每版都按默认方向重摆。
      // 同样只认上一版真解过的位置，自动排布的临时坐标不算。
      for (const pair of worms) {
        if (!givenAt.has(pair.driver.id) || !Array.isArray(pair.driven.at)) continue
        if (!pair.driven.wormed && !givenAt.has(pair.driven.id)) continue
        const delta = [
          pair.driven.at[0] - pair.driver.at[0],
          pair.driven.at[1] - pair.driver.at[1],
          pair.driven.at[2] - pair.driver.at[2],
        ]
        const length = Math.hypot(delta[0], delta[1], delta[2])
        if (length > 1e-6) pair.side = [delta[0] / length, delta[1] / length, delta[2] / length]
      }

      // 齿条同理：记下齿轮在齿条哪一侧、沿线摆在哪一段。
      // 只有「上一版真的解过这一次」才记——自动排布塞的临时坐标不算意图，
      // 否则首版齿轮会被记在齿条下方，然后一直待在下面。
      for (const pair of racks) {
        if (!givenAt.has(pair.driver.id) || !Array.isArray(pair.driven.at)) continue
        if (!pair.driven.racked && !givenAt.has(pair.driven.id)) continue
        const line = rackPitchLine(pair.driver)
        const delta = [
          pair.driven.at[0] - line.point[0],
          pair.driven.at[1] - line.point[1],
          pair.driven.at[2] - line.point[2],
        ]
        pair.along = dot3(delta, line.tangent)
        pair.side = dot3(delta, line.normal)
      }

      // 谁进求解队列：靠约束定位的件。手写 at 的件不在其中——那是明确的位置意图，
      // 该由检查去报「中心距 200 ≠ 60」，而不是让求解器悄悄挪走。
      const solvedIds = (list) => list.filter((item) => !givenAt.has(item.driven.id)).map((item) => item.driven.id)
      const meshIds = new Set(solvedIds(meshes))
      const rackIds = new Set(solvedIds(racks))
      const wormIds = new Set(solvedIds(worms))

      const pending = parts.filter(
        (part) =>
          part.insert ||
          part.mount ||
          part.move ||
          part.seat ||
          part.place ||
          autoIndex.has(part.id) ||
          meshIds.has(part.id) ||
          rackIds.has(part.id) ||
          wormIds.has(part.id),
      )
      for (const part of pending) {
        // ⚠ move / seat 的件要**留着**用户写的 at 当起点。
        //
        // 别的约束件（place/insert/mount）的 at 是上一版算出来的，必须清掉重算；
        // 但 move/seat 改的是「这一件相对那一件差多少」，要有个出发点才能算差值。
        // 全清掉的话每一版都从「没有坐标」开始，第一条 move 永远解不出来
        // ——实测报的是「两件都要靠对方定位，谁都没有起点」，而用户明明写了 at。
        if (!part.move && !part.seat) delete part.at
        delete part.buriedIn
        delete part.placedOn
        delete part.mountedOn
        // meshed / racked / wormed 不删：它们是「这件由谁带出来」的意图记录，
        // 不是坐标。上面已经用它们读过方位快照，求解完会重新写回。
        delete part.axisSolved
        delete part.phaseSolved
        if (part.rotGiven !== true) delete part.rot
      }

      /** 自动排布：按数组顺序沿 +X 把还没落地的件依次摆开。 */
      const autoPlace = (part) => {
        let cursor = 0
        for (const other of autoLane) {
          const halfX = other.extent[0] / 2
          cursor += halfX
          if (other === part) {
            other.at = [cursor, 0, other.extent[2] / 2]
            other.auto = true
            return true
          }
          cursor += halfX + Math.max(8, other.extent[0] * 0.3)
        }
        return false
      }

      /**
       * 这条 move 要的中心距，和「两个分度圆半径和」会不会打架？
       *
       * move.to 是**人写死的数**，分度圆半径和是**按当前尺寸算出来的**。
       * 一旦两者不一样，就必有一方是过期的——而它们分属两个求解器
       * （move 在摆放阶段挪坐标，mesh 在传动阶段按半径和判啮合），
       * 谁也不知道对方存在。
       *
       * 实测就是这么来的：4 个蜗轮从 ⌀50 改成 ⌀36 之后，正确中心距从
       * 25+7=32 变成 18+7=25，可 `move:{to:32}` 还是老的。于是每一版
       * normalize 都忠实地把蜗轮从 25 推到 32，检查器再报四条「差 7mm」，
       * 用户照着挪回 25，下一版又被推走。**两条提示各自都对，合起来是死循环。**
       *
       * 所以这里不猜谁对，只把矛盾说出来，并指出该改哪一边。
       * 容差和 mesh 用同一个式子（max(1, want*0.08)），不另立一套。
       */
      const moveConflict = (part, host) => {
        const A = roundOf(part)
        const B = roundOf(host)
        if (!A || !B) return null
        const want = A.pitch + B.pitch
        if (!(want > 0)) return null
        const tol = Math.max(1, want * 0.08)
        if (Math.abs(part.move.to - want) <= tol) return null
        return { want: round2(want), written: round2(part.move.to) }
      }

      /**
       * move：和 from 这件保持指定的中心距。
       *
       * 位移方向是两轴的**公垂线**——那是唯一能改变「两轴最近距离」的方向。
       * 沿轴向推、或者绕远路挪，中心距都不变，等于没改。
       *
       * 方向取「从 from 指向这一件」的那一侧，所以写正数永远是「往外让开」。
       */
      const solveMove = (part) => {
        const host = byId.get(part.move.from)
        if (!host) {
          return {
            field: `parts[${parts.indexOf(part)}].move.from`,
            message: `${labelOf(part)} 要和 ${part.move.from} 保持中心距 ${part.move.to}mm，但 ${part.move.from} 不在这块板上`,
          }
        }
        // from 还没就位就等下一轮；两面都没坐标就是循环依赖，报出来。
        if (!host.at) return false
        if (!Array.isArray(part.at)) {
          return {
            field: `parts[${parts.indexOf(part)}].move`,
            message: `${labelOf(part)} 和 ${labelOf(host)} 都要靠对方定位，谁都没有起点——给其中一件手写 at`,
          }
        }
        const axisA = axisOfPart(host)
        const axisB = axisOfPart(part)
        const n = crossNorm(axisA, axisB)
        if (!n) {
          return {
            field: `parts[${parts.indexOf(part)}].move`,
            message: `${labelOf(part)} 和 ${labelOf(host)} 的两根轴是平行的，没有公垂线——平行轴之间该用啮合（kind:"mesh"），不是 move`,
          }
        }
        const current = commonPerpendicular(host, part, axisA, axisB)
        if (current === null) return false
        // 往「从宿主指向这一件」的一侧为正。这样正数永远是往外让开，写起来不会反。
        const delta = [part.at[0] - host.at[0], part.at[1] - host.at[1], part.at[2] - host.at[2]]
        const sign = dot3(delta, n) >= 0 ? 1 : -1
        // ⚠ 要挪的是**差值**，不是目标值本身。
        // 写成 target 会让「已经对了」的件也被推走一个中心距。
        const step = (part.move.to - current) * sign
        // move 照做——它是**人写的意图**，求解器没有资格怀疑。
        // 但如果它和「两个分度圆半径和」对不上，那说一句：这句话过期的可能性
        // 比尺寸错的更大，而下一个看到「中心距差 7mm」的人需要知道
        // 那个 7mm 是从哪来的，否则会照着 mesh 的提示挪零件，下一版又被 move 推回去。
        // 放在挪之后：先照做，再解释，绝不因为一句提醒就改掉用户要的几何。
        const conflict = moveConflict(part, host)
        if (conflict) {
          warnings.push(
            `${labelOf(part)}（${part.id}）的 move.to 写的是 ${conflict.written}mm，`
            + `可按现在的尺寸这两个分度圆半径和是 ${conflict.want}mm（差 ${round2(Math.abs(conflict.written - conflict.want))}mm）。`
            + `move 和啮合说的是同一件事的两个数，得对上一个：`
            + `尺寸改过就把 move.to 改成 ${conflict.want}，或者把 dims 改回让半径和等于 ${conflict.written}`,
          )
        }
        if (Math.abs(step) < 1e-6) return true
        part.at = [part.at[0] + n[0] * step, part.at[1] + n[1] * step, part.at[2] + n[2] * step]
        return true
      }
      /**
       * seat：沿宿主的轴向推进，直到顶到「该顶的那一面」。
       *
       * 为什么需要它：锥齿轮、卡簧、垫圈装到轴上，位置由一个具体的物理事实决定
       * ——**顶到轴肩/端面/相邻件为止**。手写 along 要人先知道轴有多长、
       * 轴肩在哪，而那个数是会变的（轴改长 20mm，位置就该跟着变）。
       *
       * 算的是「沿宿主轴走到撞上为止」：宿主的实体、以及所有套在同一根轴上
       * 且已经在位的件，都是障碍。取离自己最近的那个面。
       */
      const solveSeat = (part) => {
        const host = byId.get(part.seat.on)
        if (!host) {
          return {
            field: `parts[${parts.indexOf(part)}].seat.on`,
            message: `${labelOf(part)} 要沿 ${part.seat.on} 推到位，但 ${part.seat.on} 不在这块板上`,
          }
        }
        if (!host.at) return false
        const axis = axisOfPart(host)
        // 所有位置都用「沿宿主轴走了多远」表达，原点在宿主中心。
        const project = (point) =>
          (point[0] - host.at[0]) * axis[0] + (point[1] - host.at[1]) * axis[1] + (point[2] - host.at[2]) * axis[2]
        const selfHalf = projectRadius(obbOf(part), axis)
        const ownOffset = project(part.at)
        // 推进方向：朝自己现在**所在的那一侧**走。坐在 +Z 侧就朝 +Z 推。
        //
        // ⚠ 只借 at 的**方向**，不借它的大小。
        // 「推到位」的意思就是「别管我写在哪儿，推到该停的地方」——
        // 拿 ownOffset 当「已经在的位置、只往前找障碍」会立刻出错：
        // 用户随手写 at:[0,0,200] 表示「装在轴的正向那头上」，
        // 而轴上 +80 处明明坐着一个挡圈（近端面 +75），75 <= 200 被判成
        // 「在身后」跳过，齿轮照样被推到轴端。实测就是这个。
        const dir = ownOffset >= 0 ? 1 : -1

        /**
         * 找「挡路的最近一面」。
         *
         * 全程用**带符号的沿轴坐标**算，比较时统一换算成「往前走了多远」。
         * 别在比较里再乘 dir —— dir = -1 时那个比较会整个反过来。
         *
         * 候选只看「往前方向上的最近面」：
         *   - 宿主自己的端面是兜底答案
         *   - 任何套在同一根轴上、已经就位的件都是障碍，取最近的那个近端面
         * 「最近」是按**距离**排的，不是按坐标大小——负方向的轴上坐标越大反而越近。
         */
        let bestForward = host.extent[2] / 2
        let againstHost = true
        for (const other of parts) {
          if (other === part || other === host || other.hidden) continue
          if (!Array.isArray(other.at)) continue
          const otherAxis = axisOfPart(other)
          if (Math.abs(dot3(otherAxis, axis)) < 0.995) continue
          const offset = project(other.at)
          const halfOther = projectRadius(obbOf(other), axis)
          // 邻居的**近端面**（朝我这一侧的那个面），换算成「往前走了多远」。
          const nearForward = (offset - halfOther * dir) * dir
          // 必须真的在往前那一侧（正数），否则它在宿主中心另一边，跟我抢不到同一段轴。
          if (!(nearForward > 0)) continue
          if (nearForward < bestForward) {
            bestForward = nearForward
            againstHost = false
          }
        }
        // 落点 = 自己的近端面贴住那个面 → 中心在「往前 bestForward + selfHalf」处。
        const target = (bestForward + selfHalf) * dir
        part.at = [
          host.at[0] + axis[0] * target,
          host.at[1] + axis[1] * target,
          host.at[2] + axis[2] * target,
        ]
        // 留一份诊断：模型和用户都想知道「它到底是顶着谁停下来的」。
        part.seatOn = againstHost ? host.id : undefined
        return true
      }

      /** 解一条约束。解出来返回 true；宿主还没就位返回 false；确实解不动返回 {field,message}。 */
      const solveOne = (part) => {
        // move / seat 排在最前：它们只改这一件自己的 at，不解别的特征。
        // 放后面会让「先 mount 再 move」的件白白多跑一轮。
        if (part.move) {
          const result = solveMove(part)
          if (result !== true) return result
          return true
        }
        if (part.seat) {
          const result = solveSeat(part)
          if (result !== true) return result
          return true
        }
        if (part.insert) {
          const host = byId.get(part.insert.host)
          if (!host) {
            return {
              field: `parts[${parts.indexOf(part)}].insert.host`,
              message: `${labelOf(part)} 要镶进 ${part.insert.host}，但这块板上没有它；删宿主时把镶在它里面的件一起删掉，或者先改掉 insert`,
            }
          }
          if (!host.at) return false
          const bore = (host.features || []).find((feature) => feature.id === part.insert.feature)
          if (!bore || bore.kind !== 'bore') {
            const known = host.features.filter((feature) => feature.kind === 'bore').map((feature) => feature.id)
            return {
              field: `parts[${parts.indexOf(part)}].insert.feature`,
              message: known.length
                ? `${host.id} 上没有 id=${part.insert.feature} 的孔；现有：${known.join(' / ')}`
                : `${host.id} 上还没有孔，先给宿主加 features:[{kind:"bore", dia:…}]`,
            }
          }
          part.insert.feature = bore.id
          part.insert.hostPart = host.id
          part.at = host.at.slice()
          part.rot = (host.rot || [0, 0, 0]).slice()
          // 记下用户要的长度（只记第一次），长度本身每版按宿主厚度重算——
          // 只增不减地 max 下去，宿主改薄了它还是一根长钉。
          if (!finiteNumber(part.insert.wantLength)) part.insert.wantLength = part.dims[1]
          part.dims[1] = Math.max(part.insert.wantLength, axisSizeOf(host) + 1.5)
          part.extent = extentOf(part.shape, part.dims, { teeth: part.teeth })
          part.buriedIn = host.id
          return true
        }
        if (part.mount) {
          const host = byId.get(part.mount.hostId)
          if (!host) {
            return {
              field: 'mount',
              message: `${labelOf(part)} 要套在 ${part.mount.hostId || '?'} 上，但这块板上没有它；删宿主时把套在它上面的件一起删掉，或者先改掉 mount`,
            }
          }
          // 宿主自己还要靠别人定位、且这一轮还没解出来：留到下一轮，别拿半路的坐标套上去。
          if (!host.at) return false
          if (!mountPart(part, host, part.mount)) return false
          part.extent = extentOf(part.shape, part.dims, { teeth: part.teeth })
          return true
        }
        if (part.place) {
          const host = byId.get(part.place.hostId)
          if (!host) {
            return {
              field: 'place',
              message: `${labelOf(part)} 要落在 ${part.place.hostId || '?'} 上，但这块板上没有它；删宿主时把贴在它上面的件一起删掉，或者先改掉 place`,
            }
          }
          if (!host.at) return false
          // 装到孔上：朝向由「孔轴」定，不能走面贴面的 orientTo。
          //
          // 两条分支的朝向语义是反的：orientTo 要把这件的一个面转成**朝宿主面**（反平行），
          // 孔定位要的是把本地 +Z 转成**顺着孔轴**。先跑 orientTo 再跑孔定位，
          // 位置虽然被孔定位覆盖了，朝向却被上一句改坏了——螺钉会拧成躺着。
          if (part.place.hole) {
            const hole = holeById(host, part.place.hole)
            if (!hole) {
              const available = (host.features || [])
                .filter((feature) => feature.kind === 'bore' || feature.kind === 'tap')
                .map((feature) => feature.id)
                .filter(Boolean)
              return {
                field: 'place',
                message: `${labelOf(part)} 要拧进 ${host.id} 的孔「${part.place.hole}」，但那个件上没有这个孔`
                  + (available.length ? `；它有：${available.slice(0, 6).join('、')}${available.length > 6 ? ' …' : ''}` : '；它一个孔都没有'),
              }
            }
          } else if (part.place.turn !== false && part.rotGiven !== true) {
            orientTo(part, host, part.place)
          }
          if (!placePart(part, host, part.place)) return false
          part.extent = extentOf(part.shape, part.dims, { teeth: part.teeth })
          return true
        }
        const mesh = meshes.find((item) => item.driven.id === part.id)
        if (mesh) return solveMesh(mesh, byId) === true
        const rackPair = racks.find((item) => item.driven.id === part.id)
        if (rackPair) return solveRack(rackPair, byId) === true
        const wormPair = worms.find((item) => item.driven.id === part.id)
        if (wormPair) return solveWorm(wormPair, byId) === true
        return autoPlace(part)
      }

      for (let pass = 0; pass < parts.length + 4 && pending.length; pass += 1) {
        let done = 0
        for (let index = pending.length - 1; index >= 0; index -= 1) {
          const part = pending[index]
          const result = solveOne(part)
          if (result === true) {
            pending.splice(index, 1)
            done += 1
          } else if (result) {
            return invalid(result.field, result.message)
          }
        }
        if (!done) break
      }
      if (pending.length) {
        const stuck = pending.find((part) => !autoIndex.has(part.id)) || pending[0]
        return invalid(
          stuck.insert ? 'insert' : stuck.place ? 'place' : 'mesh',
          `${labelOf(stuck)} 的依赖解不出来：要挂靠的那件既没有位置，也等着别人给它位置——多半是互相引用成了环，拆掉一环`,
        )
      }

      const level = levelOf(parts, links)
      // ---- 设计状态 -------------------------------------------------------------
      //
      // `normalize` 拿到的是**已经合并好的 spec**（applyEdits 那边把 design 按 id
      // merge 过了），所以这里只做定稿归一化，不再 merge。
      //
      // 为什么放在 normalize 里而不是工具层：worker/client 那条链路（以及测试）
      // 也走 normalize，设计状态要是只在工具层拼，从 client 回读的板就会缺一块，
      // 而「重开还能继续」正是靠它。
      const designResult = normalizeDesign(input.design !== undefined ? input.design : {})
      // 批量声明原样留着（连同这一版命中了多少对）。
      //
      // 为什么必须留：展开出来的 link 已经落进 board.links，但**规则本身**才是
      // 用户写的那句话。留一份原文，下一版改一块板的结构（加一个「左内支臂」）
      // 时这条规则还会重新展开、自动覆盖新件；只存展开结果的话，新件就漏了。
      // matchCount 是用来诊断「规则现在管着几对」的——它从 4 掉到 3，
      // 说明有一件改名/删掉了，这比对着 177 行展开结果找不同快得多。
      const batches = []
      for (const [index, hit] of batchHits) {
        batches.push({ index, a: hit.patternA, b: hit.patternB, kind: hit.kind, sameStation: hit.sameStation === true, matchCount: hit.count })
      }
      const board = {
        schema: 'draft-board/1',
        rev: 0,
        title: typeof input.title === 'string' ? input.title.trim().slice(0, 40) : '',
        note: typeof input.note === 'string' ? input.note.trim().slice(0, 160) : '',
        view: 'iso',
        level,
        // 参数表原样存着：它是这块板的「尺寸关系」，下一版改 m 或 z 就整块跟着变。
        params: Object.keys(params).length ? params : {},
        parts,
        links,
        // 没有批量规则就不写这个字段：老板子读回来/写回去不该凭空多一行。
        batches: batches.length ? batches : undefined,
        // 设计状态：用户要什么、已认可什么、还欠什么、有什么证据。
        //
        // 存在 `design` 这个**可选**区里（见 design.js）：老 .draftboard 没有它也照样打开，
        // parts / links / params 和原来的编辑、导入、导出入口一个字都不变。
        // 这里不收 normalize 的 warnings——design 的告警在工具层单列，
        // 混进纯几何告警里会让人以为「形状算错了」。
        design: designResult.design,
        // 用户原话：**从会话日志抄进来的，不经手模型**（见 prompts.js）。
        //
        // 放在板顶层而不是 design 里面，有两个具体理由：
        //   1. 它要跟着 `.draftboard` 出门，而交付文件的投影是「板上有的区默认转发」
        //      （R11 改的）。放顶层就自动带出去了，不用再教一遍那个函数。
        //   2. 它不是模型能编的东西。放进 design 就等于放进了模型的写入面，
        //      而这一份的全部意义是「模型没碰过」。
        //
        // 老板没有这个区：`mergePrompts` 收到空就是空，不凭空造一行。
        ...(() => {
          const merged = mergePrompts(input.prompts, [])
          return merged.prompts.length ? { prompts: merged.prompts } : {}
        })(),
        warnings,
      }

      if (designResult.warnings.length) board.designWarnings = designResult.warnings

      const view = typeof input.view === 'string' && Object.prototype.hasOwnProperty.call(VIEWS, input.view) ? input.view : 'iso'
      if (input.view !== undefined && view !== input.view) warnings.push(`view 只能是 ${Object.keys(VIEWS).join('/')}，已用 iso`)
      board.view = view
      // 等级只认「人/模型明确声明过的东西」：写了 links 或用了 insert 才算 L2。
      // 自动认出来的贴合接头照样画、照样报，但不会自己把板抬到 L2。
      board.level = levelOf(parts, board.links)

      return { ok: true, warnings, board }
    }

    /**
     * 件名模式 → 是否命中。**只认三种通配写法**，不做正则、不做模糊匹配。
     *
     *   "上内支臂"     完全相等（也认 id：写 "p29" 一样命中）
     *   "*内支臂"      以「内支臂」结尾
     *   "上*"          以「上」开头
     *   "*支臂*"       包含「支臂」
     *
     * 为什么不做模糊/相似度匹配：这块板子上的名字是「上内支臂」「上外支臂」
     * 「上内轴承座」「上内蜗杆座」——差一个字就是完全不同的零件。
     * 相似度会把「内轴承座」和「内蜗杆座」撮到一起，然后一条 press 声明
     * 就把两处该报的穿模一起放过了。**声明是要关掉一条检查的，宁可漏配不可错配。**
     */
    function matchesPattern(part, pattern) {
      const name = typeof part.label === 'string' ? part.label : ''
      const id = typeof part.id === 'string' ? part.id : ''
      if (!pattern.includes('*')) return name === pattern || id === pattern
      const stars = pattern.split('*').filter((chunk) => chunk.length > 0)
      if (stars.length === 0) return true // 全是星：匹配一切
      // 必须按顺序出现，且首尾的锚点由「开头/结尾是不是星」决定。
      let cursor = 0
      for (let i = 0; i < stars.length; i += 1) {
        const chunk = stars[i]
        const at = name.indexOf(chunk, cursor)
        if (at < 0) return false
        if (i === 0 && !pattern.startsWith('*') && at !== 0) return false
        cursor = at + chunk.length
      }
      if (!pattern.endsWith('*') && cursor !== name.length) return false
      return true
    }

    /**
     * 件名开头的那一段工位：上/前/下/后、A角/B角/C角/D角，其余算「没工位」。
     *
     * 这台四刀分瓣机是四重对称的：同一个结构在上/前/下/后各有一份，
     * 件名就是「上内支臂」「前内支臂」这样加前缀。批量声明里
     * sameStation:true 靠它把「同一工位内部」和「跨工位」分开——
     * 「蜗杆肋焊在门架梁上」这种跨工位的关系不该用同工位的规则去套。
     *
     * ⚠ 但**机架构件不属于任何工位**，哪怕名字以「上/前/下/后」开头。
     *
     * 这是个很贵的教训。机架的料是按**位置**起名的——「上方纵梁」「前门架 上梁」
     * 说的是「这根梁在上方 / 在前端」，不是「它属于上工位」。可这台函数只看
     * 头一个字，于是：
     *
     *   上方纵梁 内   X[-150,190]   ← 横跨整台机器的一根梁
     *   前门架 上梁   Y[-118,118]   ← 横跨整个宽度的一根梁
     *
     * 两根都判成「上」和「前」，于是「纵梁搭在门架梁上」这条再正常不过的
     * **焊接关系**，被当成「A 工位的件戳到 B 工位的件」，推导出「装错位置」。
     * 实测的后果：193 个族里 **0 个**能给出建议，而其中 41 处只是梁和梁的搭接
     * ——本该一句话说清的结构关系，被一句误判全否了。
     *
     * 判据用「件名里的结构词」，不用几何：stationOf 只拿到一个字符串，
     * 而几何在这个调用点根本不在手上（它还被 matchesPattern 之类的纯名字
     * 逻辑用着）。结构词是可靠的那一半信息：一根梁不管摆在哪，它都是梁。
     */
    const FRAME_WORDS = /纵梁|横梁|门架|端框|肋板|机架|机座|底架|立柱|角铁|方管|搭扣|护罩|顶盖|侧板/

    function stationOf(label) {
      const text = typeof label === 'string' ? label : ''
      // 机架构件横跨多个工位，它跟谁重叠都是「搭接」，不是「同工位内部」。
      if (FRAME_WORDS.test(text)) return ''
      for (const prefix of ['上', '前', '下', '后']) {
        if (text.startsWith(prefix)) return prefix
      }
      for (const prefix of ['A角', 'B角', 'C角', 'D角']) {
        if (text.startsWith(prefix)) return prefix
      }
      return ''
    }

    function levelOf(parts, links) {
      let base = 0
      for (const part of parts) {
        // 柱端、孔口这些自动端口不算「加细」；只有真的画了特征或手写端口才升到 L1。
        if ((part.features || []).length > 0 || part.declaredPorts === true) base = Math.max(base, 1)
        if (part.insert) base = Math.max(base, 2)
      }
      if (links.length > 0) base = Math.max(base, 2)
      return base
    }

    function portOwner(parts, ref) {
      const slash = ref.indexOf('/')
      if (slash <= 0) return null
      const partId = ref.slice(0, slash)
      const portId = ref.slice(slash + 1)
      const part = parts.find((item) => item.id === partId)
      if (!part) return null
      const port = part.ports.find((item) => item.id === portId)
      return port ? { part, port } : null
    }

    // ---------------------------------------------------------------------------
    // 增量编辑：上一版 + 这一版的改动 → 完整 spec
    // ---------------------------------------------------------------------------

    function cloneJson(value) {
      return JSON.parse(JSON.stringify(value))
    }

    /**
     * 把「上一版板子」和「这一次要改的东西」合并成一份完整 spec，交给 normalize 再校验一遍。
     *
     * op 语义：
     *   add      新加一件（给了已存在的 id 就报错）
     *   patch    只改提到的字段（features / ports 追加，同 id 覆盖）—— 逐步加细节就用它
     *   replace  整件替换（id 保留）
     *   remove   删掉这一件
     * 不带 op 时：id 已存在 → patch，否则 → add。
     */
    function applyEdits(previous, request, options) {
      const opts = options || {}
      const input = request && typeof request === 'object' ? request : {}
      const reset = input.reset === true
      const warnings = []
      const base = {
        title: '',
        note: '',
        view: 'iso',
        params: {},
        parts: [],
        links: [],
        // 设计状态：**跨版本累积**，不是每版重述。
        design: emptyDesign(),
      }
      if (!reset && previous && Array.isArray(previous.parts)) {
        base.title = typeof previous.title === 'string' ? previous.title : ''
        base.note = typeof previous.note === 'string' ? previous.note : ''
        base.view = typeof previous.view === 'string' ? previous.view : 'iso'
        base.params = previous.params && typeof previous.params === 'object' ? cloneJson(previous.params) : {}
        base.parts = cloneJson(previous.parts).map((part, index) => {
          if (!sanitizeId(part.id)) part.id = `p${index + 1}`
          // 落位/镶套件存下来的是**算出来的**坐标。原样喂回下一版，就等于让上一版的空间位置
          // 顶掉这一版的逻辑约束：宿主挪了它不挪、转了它不转、改薄了它还那么长。
          // 所以约束件的 at 一律清掉，交给这一轮重算（place 会自己写回来）。
          if (part.place || part.insert || part.mount || part.move || part.seat) {
            delete part.at
            delete part.mountedOn
            if (part.rotGiven !== true) delete part.rot
          }
          // 啮合/齿条/蜗杆同理：从动件那个坐标是上一版解出来的，不是用户摆的。
          // 留着它，第二版主动件挪到哪它都不跟——和落位踩过的坑一模一样。
          //
          // 但标记要留着：它记的是「这件是被谁带出来的」，是**意图**不是坐标。
          // 下一版靠它决定「沿用上一版摆在哪一侧」，也靠它区分用户手写与求解结果。
          if (part.meshed || part.racked || part.wormed) {
            delete part.at
            delete part.axisSolved
            delete part.phaseSolved
            if (part.rotGiven !== true) delete part.rot
          }
          // 自动排布也是算出来的：留着它，这一版新加的件又从 x=0 起排，直接撞上老的那几个。
          // 清掉让它们按数组顺序重新排——老件本来就在前面，位置不变，新件接在后面。
          if (part.auto === true) {
            delete part.at
            delete part.auto
          }
          return part
        })
        base.links = Array.isArray(previous.links) ? cloneJson(previous.links) : []
        // 设计状态跟着板子走。**不在这里清坐标**——它本来就不存坐标（见 design.js）。
        base.design = previous.design && typeof previous.design === 'object' ? cloneJson(previous.design) : emptyDesign()
      }

      if (typeof input.title === 'string') base.title = input.title
      if (typeof input.note === 'string') base.note = input.note
      // 参数表是 merge 语义：只改提到的参数，没提到的接着上一版。
      if (input.params !== undefined && input.params !== null) {
        if (typeof input.params !== 'object' || Array.isArray(input.params)) {
          return invalid('params', 'params 必须是一张表，如 { m: 2, z1: 20 }')
        }
        base.params = { ...base.params, ...input.params }
      }
      if (typeof input.view === 'string') base.view = input.view

      const rawParts = input.parts
      if (rawParts !== undefined && !Array.isArray(rawParts)) {
        return invalid('parts', 'parts 必须是数组')
      }
      const list = Array.isArray(rawParts) ? rawParts : []
      if (!reset && base.parts.length === 0 && list.length === 0 && input.links === undefined && opts.allowEmpty !== true) {
        return invalid('parts', '板上还没有东西，第一版要给 parts')
      }

      const indexOf = (id) => base.parts.findIndex((part) => part.id === id)
      let nextNumber = base.parts.reduce((max, part) => {
        const match = /^p(\d+)$/.exec(part.id)
        return match ? Math.max(max, Number(match[1])) : max
      }, 0)

      for (let index = 0; index < list.length; index += 1) {
        const field = `parts[${index}]`
        const raw = list[index]
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return invalid(field, '每个零件必须是对象')
        }
        const id = sanitizeId(raw.id)
        const op =
          typeof raw.op === 'string' && ['add', 'patch', 'replace', 'remove'].includes(raw.op)
            ? raw.op
            : id && indexOf(id) >= 0
              ? 'patch'
              : 'add'
        const body = cloneJson(raw)
        delete body.op

        if (op === 'remove') {
          const at = id ? indexOf(id) : -1
          if (at < 0) {
            warnings.push(`${field}.id=${id || '(空)'} 不在板上，删除已跳过`)
            continue
          }
          const [removed] = base.parts.splice(at, 1)
          base.links = base.links.filter((link) => !String(link.a).startsWith(`${removed.id}/`) && !String(link.b).startsWith(`${removed.id}/`))
          continue
        }

        if (op === 'add' || op === 'replace') {
          if (id && indexOf(id) >= 0) {
            if (op === 'add') {
              return invalid(`${field}.id`, `id=${id} 已存在；想改它用 op:"patch"，想整件换掉用 op:"replace"`)
            }
            body.id = id
            // 整件换掉：上一版的算式不再适用（新写法里没算式就该没有）。
            delete body.expr
            base.parts[indexOf(id)] = body
            continue
          }
          if (!id) {
            nextNumber += 1
            body.id = `p${nextNumber}`
          } else {
            body.id = id
          }
          base.parts.push(body)
          continue
        }

        // patch
        const at = id ? indexOf(id) : -1
        if (at < 0) {
          return invalid(`${field}.id`, `板上没有 id=${id || '(空)'}；新加一件不要带 op:"patch"`)
        }
        const target = base.parts[at]
        for (const key of Object.keys(body)) {
          const value = body[key]
          if (value === undefined) continue
          if (key === 'features' || key === 'ports') {
            if (!Array.isArray(value)) continue
            const kept = Array.isArray(target[key]) ? target[key] : []
            for (const item of value) {
              const itemId = item && sanitizeId(item.id)
              const position = itemId ? kept.findIndex((entry) => entry && entry.id === itemId) : -1
              if (position >= 0) kept[position] = item
              else kept.push(item)
            }
            target[key] = kept
            continue
          }
          if (key === 'insert') {
            target.insert = value
            continue
          }
          // patch 到了曾经参数化的字段：用户这次给了数字，就不该再被上一版的算式顶回去。
          // 只清掉这一个键的算式，其它字段继续跟着 params 走。
          if (target.expr && typeof target.expr === 'object' && key in target.expr) {
            const expr = { ...target.expr }
            delete expr[key]
            if (Object.keys(expr).length) target.expr = expr
            else delete target.expr
          }
          // 手写了 at 就不再是「自动排布」的件了：不清这个标记，下一版会把它算回原位。
          if (key === 'at') delete target.auto
          target[key] = value
        }
        // 轴承 / 垫圈 / 螺母 / 圆环的内孔由 dims（或 nut 的 spec/metric）派生；
        // 局部 patch 改了尺寸但没显式传 hole 时清掉旧派生 hole，让 normalize 按新尺寸重算。
        const effectiveShape = typeof body.shape === 'string' ? body.shape : target.shape
        if (!('hole' in body)) {
          if (
            ('dims' in body && (effectiveShape === 'bearing' || effectiveShape === 'washer' || effectiveShape === 'nut' || effectiveShape === 'torus'))
            || (('spec' in body || 'metric' in body) && effectiveShape === 'nut')
          ) {
            delete target.hole
          }
        }
        // 整件替换：新写的 expr 由 normalize 那边补，旧的不要留。
        target.id = id
      }

      if (Array.isArray(input.links)) {
        for (const raw of input.links) {
          if (!raw || typeof raw !== 'object') continue
          if (raw.remove === true) {
            base.links = base.links.filter((link) => !(link.a === raw.a && link.b === raw.b))
            continue
          }
          const a = typeof raw.a === 'string' ? raw.a.trim() : ''
          const b = typeof raw.b === 'string' ? raw.b.trim() : ''
          if (!a || !b) continue
          if (base.links.some((link) => (link.a === a && link.b === b) || (link.a === b && link.b === a))) continue
          const entry = { a, b, kind: typeof raw.kind === 'string' ? raw.kind : 'bolt' }
          if (raw.crossed === true) entry.crossed = true
          base.links.push(entry)
        }
      }

      if (reset) base.links = Array.isArray(input.links) ? base.links : []

      // ---- 设计状态：merge，不是替换 -------------------------------------------
      //
      // 这一条决定「关闭重开还能继续」能不能成立。语义和 params 一样：
      //   · 只改提到的字段，没提到的接着上一版
      //   · decisions 里 approved 的条目**只能显式撤销**（漏写 = 保留）
      //   · obligations / evidence 靠 id 累积，不会因为这一轮没提就丢
      //
      // 反过来做的代价很具体：用户说「这个布局可以」之后，模型下一轮只 patch 了一个
      // 零件尺寸、没复述 design，整份认可就被清空了——那正是「保留这个，只改这里」失效的地方。
      if (input.design !== undefined && input.design !== null) {
        const merged = mergeDesign(base.design, input.design)
        if (!merged.ok) return merged
        base.design = merged.design
        for (const warning of merged.warnings) warnings.push(warning)
      }
      // reset:true 是**换方案**，设计状态跟着重来；但要留一条醒目的告警。
      if (reset && input.design === undefined) {
        warnings.push('reset:true 换方案，上一版的设计状态（含已认可的决定）已清空')
        base.design = emptyDesign()
      }

      return { ok: true, spec: base, warnings }
    }

    // ---------------------------------------------------------------------------
    // 端口坐标
    // ---------------------------------------------------------------------------

    /**
     * 欧拉角（度，XYZ 内旋）→ 3×3 旋转矩阵。
     *
     * 导出给 measure.js 用：量测要在「已经解好的构型」上推姿态，
     * 而推姿态必须和 normalize 用**同一个**旋转约定。另写一份就迟早两边不一样。
     */
    function rotationMatrix(rot) {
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

    function applyMatrix(m, v) {
      return [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
      ]
    }

    /** 端口的世界坐标与轴向。镶套 / 接头 / 未接提示都用它。 */
    function portWorld(part, port) {
      const rotation = rotationMatrix(part.rot || [0, 0, 0])
      const local = applyMatrix(rotation, port.p)
      const at = part.at || [0, 0, 0]
      return {
        p: [local[0] + at[0], local[1] + at[1], local[2] + at[2]],
        n: applyMatrix(rotation, port.n),
      }
    }

    function distance(a, b) {
      return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
    }

    // ---------------------------------------------------------------------------
    // 面与落位：让某一面贴到另一个零件的某一面上
    // ---------------------------------------------------------------------------

    /**
     * 六个面在零件本地坐标里的定义（extent 为本地包围盒）。
     * u / v 是该面内的两个正交方向，用来解释用户给的 [u,v] 偏移。
     */
    const FACE_DEFS = {
      top: { n: [0, 0, 1], c: (e) => [0, 0, e[2] / 2], u: [1, 0, 0], v: [0, 1, 0] },
      bottom: { n: [0, 0, -1], c: (e) => [0, 0, -e[2] / 2], u: [1, 0, 0], v: [0, -1, 0] },
      right: { n: [1, 0, 0], c: (e) => [e[0] / 2, 0, 0], u: [0, 1, 0], v: [0, 0, 1] },
      left: { n: [-1, 0, 0], c: (e) => [-e[0] / 2, 0, 0], u: [0, -1, 0], v: [0, 0, 1] },
      back: { n: [0, 1, 0], c: (e) => [0, e[1] / 2, 0], u: [-1, 0, 0], v: [0, 0, 1] },
      front: { n: [0, -1, 0], c: (e) => [0, -e[1] / 2, 0], u: [1, 0, 0], v: [0, 0, 1] },
    }

    /** 对面的那张面：零件「贴」上去时默认用它。 */
    const OPPOSITE_FACE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left', front: 'back', back: 'front' }

    const FACE_ALIASES = {
      top: 'top', up: 'top', '+z': 'top', z: 'top', 上: 'top', 顶: 'top', 顶面: 'top', 上面的: 'top', 上面: 'top',
      bottom: 'bottom', down: 'bottom', '-z': 'bottom', 下: 'bottom', 底: 'bottom', 底面: 'bottom', 下面: 'bottom',
      right: 'right', '+x': 'right', x: 'right', 右: 'right', 右面: 'right', 右侧: 'right',
      left: 'left', '-x': 'left', 左: 'left', 左面: 'left', 左侧: 'left',
      back: 'back', '+y': 'back', y: 'back', 后: 'back', 后面: 'back', 后侧: 'back',
      front: 'front', '-y': 'front', 前: 'front', 前面: 'front', 前侧: 'front',
    }

    /** 面名归一：认英文键、±x 写法和中文。认不出返回 ''。 */
    function faceKey(value) {
      if (typeof value !== 'string') return ''
      return FACE_ALIASES[value.trim().toLowerCase()] || ''
    }

    /** 世界坐标下的一个面：中心点、法线、面内两个方向。 */
    function faceWorld(part, key) {
      const def = FACE_DEFS[key]
      if (!def) return null
      const rotation = rotationMatrix(part.rot || [0, 0, 0])
      const center = applyMatrix(rotation, def.c(part.extent))
      const at = part.at || [0, 0, 0]
      return {
        c: [center[0] + at[0], center[1] + at[1], center[2] + at[2]],
        n: applyMatrix(rotation, def.n),
        u: applyMatrix(rotation, def.u),
        v: applyMatrix(rotation, def.v),
      }
    }

    function dot3(a, b) {
      return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    }

    function crossNorm(a, b) {
      const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
      const length = Math.hypot(c[0], c[1], c[2])
      return length < 1e-9 ? null : [c[0] / length, c[1] / length, c[2] / length]
    }

    /** Rodrigues：把向量 from 转到 to 的最短旋转（3×3，行主序 m[i][j]）。 */
    function rotationBetween(from, to) {
      const a = [from[0], from[1], from[2]]
      const b = [to[0], to[1], to[2]]
      const la = Math.hypot(a[0], a[1], a[2]) || 1
      const lb = Math.hypot(b[0], b[1], b[2]) || 1
      const x = [a[0] / la, a[1] / la, a[2] / la]
      const y = [b[0] / lb, b[1] / lb, b[2] / lb]
      const cos = clamp(dot3(x, y), -1, 1)
      const axis = crossNorm(x, y)
      if (!axis) {
        // 平行或反平行：反平行时随便找个垂直轴转 180°。
        if (cos > 0) return [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
        const seed = Math.abs(x[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
        const perp = crossNorm(x, seed) || [0, 1, 0]
        return rotationAxisAngle(perp, Math.PI)
      }
      return rotationAxisAngle(axis, Math.acos(cos))
    }

    function rotationAxisAngle(axis, angle) {
      const cos = Math.cos(angle)
      const sin = Math.sin(angle)
      const t = 1 - cos
      const [x, y, z] = axis
      return [
        [t * x * x + cos, t * x * y - sin * z, t * x * z + sin * y],
        [t * x * y + sin * z, t * y * y + cos, t * y * z - sin * x],
        [t * x * z - sin * y, t * y * z + sin * x, t * z * z + cos],
      ]
    }

    /** 矩阵 → [rx,ry,rz] 度；与 rotationMatrix 的 Rz·Ry·Rx 次序配套。 */
    function eulerOf(m) {
      const ry = Math.asin(clamp(-m[2][0], -1, 1))
      const cy = Math.cos(ry)
      let rx
      let rz
      if (Math.abs(cy) > 1e-6) {
        rx = Math.atan2(m[2][1], m[2][2])
        rz = Math.atan2(m[1][0], m[0][0])
      } else {
        rx = 0
        rz = Math.atan2(-m[0][1], m[1][1])
      }
      const deg = 180 / Math.PI
      // `+ 0` 把 -0 归一成 0：Math.round(-0.0001 * 1000) / 1000 是 -0，
      // 而 -0 会被 JSON.stringify 写成 0 但被 Object.is 判成不等于 0——
      // 于是「同一个 rot 写两遍值不一样」，摘要里还会印出 `-0`。
      return [rx * deg, ry * deg, rz * deg].map((value) => Math.round(value * 1000) / 1000 + 0)
    }

    /**
     * `place.on` 的写法：`"p1/top"`、`"p1@top"`、`"p1"`（默认取朝上的面），
     * 以及 **`"p1/f0"`：直接装到宿主那个孔上**。
     *
     * 孔引用是这一轮补的。在此之前，「把这颗 M6 螺钉拧进板上第三个孔」只有一条路：
     * 自己查孔的本地坐标，再手写 `place.at:[30,20]`。板上 48 个螺孔就是 48 份坐标要抄，
     * 而且板一转，坐标和 at 的换算关系就变了——用户得先理解宿主面的 u/v 基才写对。
     * 现在写 `place:{on:"plate/f0"}`，孔在哪、朝向哪、该用多大直径，都由几何算。
     *
     * 判据：第二段**能对上宿主的某个孔 id 就是孔引用**，对不上才当面名解析。
     * 先认孔再认面——面名是有限的六个词（top/bottom/…），孔 id 是 f0/f1…，
     * 两者不会撞车；而「认孔失败就退回面名」会让 `f0` 这种错字被当成面名静默吞掉。
     */
    function readPlaceRef(text) {
      const raw = typeof text === 'string' ? text.trim() : ''
      if (!raw) return null
      const match = /^([A-Za-z0-9_-]+)\s*[/@:]\s*(.+)$/.exec(raw)
      if (match) {
        const tail = match[2].trim()
        const face = faceKey(tail)
        if (face) return { host: match[1], face, hole: '' }
        // 不是面名：当孔引用看。
        //   认 f0 / hole0 / tap2 这类带前缀的，也认**纯数字**（"plate/0" = 第一个孔）——
        //   模型很自然会写「第 0 个孔」而不是去查 id。
        if (/^[a-z][a-z0-9_-]*$/i.test(tail) || /^\d+$/.test(tail)) {
          return { host: match[1], face: 'top', hole: tail }
        }
        return null
      }
      if (sanitizeId(raw)) return { host: raw, face: 'top', hole: '' }
      return null
    }

    /**
     * 落位：把这件的 `face` 贴到宿主的 `on` 面上，两面的中心对齐。
     *
     * 这是「让零件的某一面贴在另一零件某个面的中心」的直接实现——不是让模型自己算坐标，
     * 而是把这条约束写下来，坐标由几何算出来。给了 at 偏移就沿宿主面内的 u/v 挪；
     * 没写 rot 时还会自动把这个面转成朝宿主（两个面互相贴住）。
     */
    /**
     * 按 id 找宿主身上的一个孔。孔来自两处：
     *   1. `features` 里的 bore / tap（板上的螺孔、过孔，带 id）
     *   2. 回转件自己的 `hole`（轴套内孔、齿轮中心孔）——**轴线上那一个**，没有 id
     *
     * 第 2 条是补上的：`cylinder` 带 `hole:20` 是很常见的写法（中空轴、轴套），
     * 可它以前既不在 features 里、也没有 id，于是 `place:{on:"hub/f0"}` 报
     * 「那个件上没有这个孔」——用户明明画了孔，却被说有没孔。这跟第七轮
     * 「tap 孔拿底孔去比」是同一类错：**画得出来的东西，检查器得看得见**。
     *
     * 找不到返回 null——调用方要把它变成一条**能照着改**的错，
     * 而不是静默落回「贴到面中心」，那样螺钉会飞到板中间而用户以为装上了。
     */
    function holeById(host, id) {
      const wanted = String(id || '').trim()
      if (!wanted) return null
      const features = Array.isArray(host.features) ? host.features : []
      const list = features.filter((feature) => feature.kind === 'bore' || feature.kind === 'tap')
      for (const feature of list) {
        if (feature.id === wanted) return feature
      }
      // 序号写法：f0 / hole0 / tap2 / 纯数字 0，都按「第 n 个孔」再试一次。
      const index = /^(?:f|hole|tap)?(\d+)$/i.exec(wanted)
      if (index) {
        const hit = list[Number(index[1])]
        if (hit) return hit
      }
      // 回转件自己的内孔：特征表里没有，但几何上确实有个孔。
      // 认 f0 / hole / 0 这几种写法，都指向「那个中心孔」。
      if (finiteNumber(host.hole) && host.hole > 0) {
        const alias = /^(?:f|hole|tap|bore)?0?$/i.test(wanted) || wanted === 'hole' || wanted === 'center'
        if (alias) {
          // 形状上等价于一个过轴线的通孔：轴向 z 取半高（孔口在端面）。
          return {
            kind: 'bore',
            id: wanted,
            dia: host.hole,
            at: [0, 0],
            depth: host.dims ? host.dims[1] : 0,
            through: true,
            z: host.extent ? (host.extent[2] || 0) / 2 : 0,
            derived: true,
          }
        }
      }
      return null
    }

    function placePart(part, host, spec) {
      // ---- 装到孔上 ----------------------------------------------------------
      //
      // `place:{on:"plate/f0"}`：把这件对到宿主那个孔的**轴心**上。
      //
      // 为什么值得单独一条分支：螺钉拧进孔里，约束的既不是「面贴面」，也不是
      // 「整根轴和一根轴重合」（那是 mount 的事），而是「这根杆穿过那个孔」。
      // 以前只有一条路：自己查孔的本地坐标，再手写 `place.at:[30,20]`。
      // 板上 48 个螺孔就是 48 份坐标要抄，而且宿主一转，at（走面内 u/v 基）
      // 和孔坐标（走宿主本地基）的换算就得重来——用户得先理解 u/v 基才写得对。
      //
      // 孔的位置用**宿主当前的几何现算**，所以宿主挪了、转了、孔被改到别处，
      // 螺钉都跟着走。存坐标做不到这件事。
      if (spec.hole) {
        const hole = holeById(host, spec.hole)
        if (!hole) return false
        const hostRot = rotationMatrix(host.rot || [0, 0, 0])
        // 孔是沿零件本地 Z 挖的（readFeature 的约定），所以孔轴 = 宿主本地 Z。
        const axis = applyMatrix(hostRot, [0, 0, 1])
        //
        // **孔口和孔心不是一个位置**，这里以前把两者当成同一个（都取 hole.z），
        // 于是 ⌀8×30 的销插进 10 厚板上 ⌀8.2 的孔，中心落在 z=10——
        // 可板只占 0..10，销有一半在板外面浮着。而 holesOf 判同一个孔时给的
        // 孔心是 z=5。同一份几何，两个判据各说各话，谁都不算错，就是不能用。
        //
        // readFeature 里 z 一律取**顶面**（半高，穿通孔盲孔都一样），所以：
        //   mouthZ  = 孔口（顶面）—— 螺钉头该坐的地方
        //   centerZ = 孔心 —— 销、轴、套管该居中的地方
        //             通孔取正中间（和 holesOf 保持一致），盲孔取「孔口往下半个深度」
        const halfH = host.extent ? (host.extent[2] || 0) / 2 : 0
        const mouthZ = finiteNumber(hole.z) ? hole.z : halfH
        const holeDepth = finiteNumber(hole.depth) ? Math.abs(hole.depth) : 0
        const blindHole = hole.through === false && holeDepth > 0
        const centerZ = blindHole ? mouthZ - holeDepth / 2 : 0

        const local = applyMatrix(hostRot, [hole.at[0], hole.at[1], centerZ])
        const holeCenter = [host.at[0] + local[0], host.at[1] + local[1], host.at[2] + local[2]]

        // 朝向：这件的本地 +Z 顺着孔轴。用户写了 rot 就不动。
        if (spec.turn !== false && part.rotGiven !== true) {
          part.rot = eulerOf(rotationBetween([0, 0, 1], axis))
        }

        // **杆向 −Z 长、头底在原点是螺钉的约定**（见 boltMesh）。
        // 所以「拧到底」＝ 让头底落在宿主**朝外的那个表面**上，也就是孔口。
        // 第一版我另外拿 host.extent[2]/2 又加了一次，结果螺钉浮在板面上 5mm——
        // 孔口算了两遍。孔口就是 mouthZ（上面算好了）。
        const gap = finiteNumber(spec.gap) ? spec.gap : 0
        const seatLocal = applyMatrix(hostRot, [hole.at[0], hole.at[1], mouthZ])
        const seat = [
          host.at[0] + seatLocal[0] + axis[0] * gap,
          host.at[1] + seatLocal[1] + axis[1] * gap,
          host.at[2] + seatLocal[2] + axis[2] * gap,
        ]
        const isBolt = part.shape === 'bolt'
        if (isBolt) {
          // 头底就在孔口：杆从孔口往 −Z 伸进宿主里。
          part.at = [seat[0], seat[1], seat[2]]
        } else {
          // 其它形状的原点在**几何中心**，不是「一端」。
          //
          // 这里第一版写错了：把中心放到孔口、再沿轴推进半个身高，
          // 结果是整根销被推到了孔外面——⌀8×20 的销塞进 10 厚的板，
          // 中心被推到 z=15（板顶才 z=5），离孔心 10mm，检查器报
          // 「孔⌀8 对着 pin，但轴只到 5mm 外，没伸进去」。
          //
          // 正确做法：让中心落在**孔心**上，杆自然从孔里穿过去（通孔）
          // 或者顶到孔底（盲孔）。gap 仍然沿轴生效。
          part.at = [
            holeCenter[0] + axis[0] * gap,
            holeCenter[1] + axis[1] * gap,
            holeCenter[2] + axis[2] * gap,
          ]
        }
        // 注意**不写 placedOn**：那是「面贴面」的标记，装了它 fit 检查会拿两个面去比，
        // 报「screw 的 bottom 面没落在 plate 的 top 面上，差了 36.4 mm」——
        // 可孔定位压根不是面贴合，那句是真话但不是这件事。
        part.placedInHole = { host: host.id, hole: spec.hole }
        return true
      }
      const hostFace = faceWorld(host, spec.on)
      const ownFace = faceWorld(part, spec.face)
      if (!hostFace || !ownFace) return false
      // 上一版存下来的是「算完的」state（on/face 已是键名），这一版重新解析时可能只拿到
      // 归一化前的字段。对不上就直接按位置算，别拿 NaN 去污染 at。
      const offset = Array.isArray(spec.at) ? spec.at : [0, 0]
      const gap = finiteNumber(spec.gap) ? spec.gap : 0
      const target = [
        hostFace.c[0] + hostFace.u[0] * offset[0] + hostFace.v[0] * offset[1] + hostFace.n[0] * gap,
        hostFace.c[1] + hostFace.u[1] * offset[0] + hostFace.v[1] * offset[1] + hostFace.n[1] * gap,
        hostFace.c[2] + hostFace.u[2] * offset[0] + hostFace.v[2] * offset[1] + hostFace.n[2] * gap,
      ]
      const rotation = rotationMatrix(part.rot || [0, 0, 0])
      const center = applyMatrix(rotation, FACE_DEFS[spec.face].c(part.extent))
      part.at = [target[0] - center[0], target[1] - center[1], target[2] - center[2]]
      part.placedOn = { host: host.id, face: spec.on, own: spec.face }
      return true
    }

    /** 落位需要的旋转：让这件的 face 法线朝宿主的面（反平行），绕面内法向不转。 */
    function orientTo(part, host, spec) {
      const hostFace = faceWorld(host, spec.on)
      const ownDef = FACE_DEFS[spec.face]
      if (!hostFace || !ownDef) return part.rot || [0, 0, 0]
      const want = [-hostFace.n[0], -hostFace.n[1], -hostFace.n[2]]
      const matrix = rotationBetween(ownDef.n, want)
      part.rot = eulerOf(matrix)
      return part.rot
    }

    /**
     * 套装：把这件套到宿主的轴线上。
     *
     * 和 place 的区别是**约束的是轴、不是面**：
     *   place  两个面贴合，中心对中心          —— 装轴承座、装盖板
     *   mount  两件轴线重合，沿轴挪 along      —— 装齿轮、装带轮、装轴承、装挡圈
     *
     * 机械上这就是「一个回转体装在另一根轴/另一个回转体的孔上」。以前它没有对应的写法：
     * 手写 at 要自己算轴心坐标（还得知道轴的 rot 反解出世界坐标），而 insert 要求宿主
     * 带一个孔特征——可轴是实心件，压根没有孔。
     *
     * 这里的 rot 是**解出来的**：这件的本地 +Z 转到宿主的轴向。所以写 mount 的件不用写 rot，
     * 宿主竖着它就竖着、宿主横着它就横着——宿主改了方向，跟着走。
     */
    function mountPart(part, host, spec) {
      if (!Array.isArray(host.at) || !Array.isArray(host.extent)) return false
      const axis = axisOfPart(host)
      // 轴向位置：宿主中心 + 沿轴偏移 along。
      const along = finiteNumber(spec.along) ? spec.along : 0
      part.at = [host.at[0] + axis[0] * along, host.at[1] + axis[1] * along, host.at[2] + axis[2] * along]
      // 朝向：除非用户自己写了 rot，否则把本地 +Z 摆成宿主轴向。
      if (part.rotGiven !== true) part.rot = eulerOf(rotationBetween([0, 0, 1], axis))
      part.mountedOn = { host: host.id, along: round2(along) }
      return true
    }

    // ---------------------------------------------------------------------------
    // 检查：穿模 / 摆放角度 / 传动的轴不平行 / 该贴的没贴住
    // ---------------------------------------------------------------------------

    /** 有轴向的形状：它们的「轴」必须摆正才谈得上装配。 */
    const AXIAL_SHAPES = ['cylinder', 'rod', 'sleeve', 'gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'worm', 'screw', 'ratchet', 'geneva', 'bearing', 'spring', 'cone', 'capsule']

    /** 零件的轴向包围盒（OBB）：中心 + 三条本地轴 + 三个半尺寸。 */
    function obbOf(part) {
      const rotation = rotationMatrix(part.rot || [0, 0, 0])
      return {
        c: part.at || [0, 0, 0],
        h: [part.extent[0] / 2, part.extent[1] / 2, part.extent[2] / 2],
        a: [
          [rotation[0][0], rotation[1][0], rotation[2][0]],
          [rotation[0][1], rotation[1][1], rotation[2][1]],
          [rotation[0][2], rotation[1][2], rotation[2][2]],
        ],
      }
    }

    function projectRadius(box, axis) {
      return (
        box.h[0] * Math.abs(dot3(axis, box.a[0])) +
        box.h[1] * Math.abs(dot3(axis, box.a[1])) +
        box.h[2] * Math.abs(dot3(axis, box.a[2]))
      )
    }

    /**
     * 两个 OBB 的穿透深度：分离轴定理（15 根轴）。
     * 返回 null 表示分开；否则返回最小重叠量（越小越是「刚好贴上」）。
     * 比纯 AABB 强得多——转 45° 的零件不会因为包围盒变化就误报。
     */
    function obbBoxPenetration(A, B) {
      const axes = []
      for (const axis of A.a) axes.push(axis)
      for (const axis of B.a) axes.push(axis)
      for (const u of A.a) {
        for (const v of B.a) {
          const c = crossNorm(u, v)
          if (c) axes.push(c)
        }
      }
      const d = [B.c[0] - A.c[0], B.c[1] - A.c[1], B.c[2] - A.c[2]]
      let best = Infinity
      for (const axis of axes) {
        const overlap = projectRadius(A, axis) + projectRadius(B, axis) - Math.abs(dot3(axis, d))
        if (overlap <= 1e-6) return null
        if (overlap < best) best = overlap
      }
      return best
    }

    const TILT_TOL = 1.5
    const CLASH_TOL = 0.6
    const MESH_GAP_TOL = 0.12

    /**
     * 圆盘类零件的「圆柱」真身：轴心、轴向、半径、半长。
     * 齿轮、带轮、链轮、轴承这些其实是圆的，用外接方块去判穿模会把「轴穿过盘心」
     * 这类正常配合报成几十毫米深的重叠——所以圆柱要按圆柱算。
     */
    const DISC_SHAPES = ['gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'ratchet', 'geneva', 'bearing', 'cylinder', 'rod', 'sleeve', 'cam', 'cone', 'capsule', 'spring', 'worm', 'screw']

    /** 零件的轴：本地 +Z 旋转到世界，归一化。 */
    function axisOfPart(part) {
      return applyMatrix(rotationMatrix(part.rot || [0, 0, 0]), [0, 0, 1])
    }

    /**
     * 这件零件上「能穿过东西的孔」：世界坐标下的轴心线 + 半径。
     *
     * 轴穿孔是机械里最普遍的配合，而 OBB / 圆柱判定都把零件当实心的，于是
     * 「⌀20 的轴穿过 ⌀22 的孔」会被算成 60 mm 的重叠。有了这份孔表，检查器
     * 就能认出「这根轴是从孔里穿过去的」，而不是报一场不存在的穿模。
     *
     * 只收**通孔**（through）与轴向零件的中心孔（part.hole）。
     *
     * 还有一类孔是**形状天生就有的**，不需要谁去写 hole：
     *   torus  —— 环面，中间那个洞就是它的定义，孔径 = 外径 − 2×管径；
     *   washer —— 垫圈，washerMesh 一定挖中心孔（inner 缺省按 0.52×外径）；
     *   nut    —— 螺母，nutMesh 一定挖（缺省 0.65×对边宽）。
     * 这三种以前在 holesOf 里全是 0 个孔，于是「⌀20 的轴穿过 ⌀16 的卡簧」
     * 被算成穿模——实测真板子上 10 条 torus 的 clash 全是这么来的。
     */
    /**
     * 一个螺孔的**公称直径**（也就是该配多大的螺钉）。
     *
     * 注意它不等于 `feature.dia`：那个是**底孔**直径 = 公称 − 螺距。
     * M6 的底孔是 ⌀5，可拧上去的是 M6 的螺钉（⌀6）。拿底孔去配螺钉，
     * 每个孔都会对不上——差的那 1mm 正是螺距。
     *
     * 这个区分有两个用处，以前只有前一个：
     *   1. 报「这个螺孔该配 M6」时用公称（`fasten` 检查）；
     *   2. 判断「拧进去的螺钉算不算穿过去了」也得用公称。
     * 第 2 条以前漏了，于是 holeDia 量到的是底孔 ⌀5，一颗 ⌀6 的螺栓被判成
     * 「比孔粗、穿不过去」，报成「穿模 20mm」——用户照着「画了螺孔要装螺钉」
     * 的提示装了一颗，检查器反过来告诉他撞了。
     */
    function tapNominalOf(feature) {
      if (!feature) return 0
      const spec = typeof feature.spec === 'string' ? /^m(\d+(?:\.\d+)?)$/i.exec(feature.spec.trim()) : null
      if (spec) return Number(spec[1])
      return (feature.dia || 0) + (feature.pitch || 0)
    }

    function holesOf(part, options) {
      const opts = options || {}
      const out = []
      if (!part || !Array.isArray(part.extent)) return out
      const rotation = rotationMatrix(part.rot || [0, 0, 0])
      const at = part.at || [0, 0, 0]
      const axis = applyMatrix(rotation, [0, 0, 1])
      // 轴向零件（齿轮/带轮/轴承/衬套…）：part.hole 就是那圈中心孔。
      if (part.hole && part.hole > 0) {
        out.push({ c: at.slice(), axis, radius: part.hole / 2 })
      } else if (Array.isArray(part.dims)) {
        // 形状天生带孔、又没写 hole 的：按建模时用的同一个算式补上。
        // 必须和 *Mesh 里那几行保持一字不差，否则「判据里的孔」和「画出来的孔」对不上。
        const dims = part.dims
        let native = 0
        if (part.shape === 'torus') {
          // torusMesh: major = (outer - tube)/2，所以洞的直径 = outer - 2*tube。
          native = Math.max(0, dims[0] - 2 * Math.min(dims[1], dims[0] * 0.95))
        } else if (part.shape === 'washer') {
          const o = Math.max(1, dims[0])
          native = dims[1] > 0 && dims[1] < o ? dims[1] : o * 0.52
        } else if (part.shape === 'nut') {
          // **优先用 part.hole**：那是 normalize 按 spec 定的数（M6 → ⌀6）。
          // 只在没有 hole 时才退回「对边 × 0.65」的粗估——
          // 那个粗估对 M6 给出 ⌀6.5，和真正的 ⌀6 差 0.5，看着无所谓，
          // 但「⌀6 的螺钉能不能穿过」这种判断会被它判成「穿不过」。
          native = finiteNumber(part.hole) && part.hole > 0 ? part.hole : Math.max(2, dims[0]) * 0.65
        }
        if (native > 0) {
          // ring: 环状件（卡簧、挡圈）——它的「孔」是环心那个洞，件本身套在轴上，
          // 不是「轴要穿过去的通道」。reach 检查（轴够不够长）对它没有意义：
          // 卡簧往里挪会直接改成轴向位置，那才是该做的事，而它已经贴着该贴的面。
          out.push({ c: at.slice(), axis, radius: native / 2, ring: part.shape === 'torus' })
        }
      }
      // 平板类：顶面上每个通孔都是一条沿本地 +Z 的通道。
      for (const feature of part.features || []) {
        if (feature.derived) continue
        if (feature.kind !== 'bore' && feature.kind !== 'tap') continue
        // 盲孔也算孔——只是它不「穿通」。
        // 以前这里直接 `continue` 掉，于是「⌀6 的销正好坐在 4 深的盲孔里」被报成
        // 「整件埋在 plate 实体里（外件没有孔）」——孔明明就在那儿，只是不深。
        const blind = feature.through === false
        if (blind && !opts.blind) continue
        // 轴向零件的「中心孔」已经在上面记过了（sleeve 会补一条 bore 特征），别记两次。
        if (part.hole && Math.abs((feature.dia || 0) - part.hole) < 1e-6 && Math.hypot(feature.at[0], feature.at[1]) < 1e-6) continue
        // 盲孔的轴心线**不在零件中面上**：口在顶面（z = 半高），往下一路到 depth。
        // 所以它的孔心要往下挪半个深度——否则「销坐进去了没有」会拿板中面去比。
        const halfZ = Array.isArray(part.extent) ? (part.extent[2] || 0) / 2 : 0
        const depth = finiteNumber(feature.depth) ? Math.abs(feature.depth) : 0
        const z = blind && depth > 0 ? halfZ - depth / 2 : 0
        const offset = applyMatrix(rotation, [feature.at[0], feature.at[1], z])
        // 螺孔要同时带上两个直径，别只给底孔。
        //
        // `dia` 是**底孔**（画图用，M6 的底孔是 ⌀5）；
        // `nominal` 是**公称直径**（配螺钉用，M6 就是 ⌀6）。
        // 以前这里只给 dia，于是配合判据拿底孔去比螺钉：⌀6 的螺栓对着 ⌀5 的底孔，
        // 判定「螺钉比孔粗，穿不过去」，一颗完完整整拧进 M6 螺纹孔的螺钉被报成
        // 「穿模 20mm」——而这正是「画了螺孔就该装螺钉」那条提示要用户去做的事。
        // 用户照着提示做了，检查器反过来说撞了。
        const nominal = feature.kind === 'tap' ? tapNominalOf(feature) : feature.dia
        out.push({
          c: [at[0] + offset[0], at[1] + offset[1], at[2] + offset[2]],
          axis,
          radius: feature.dia / 2,
          // 配对螺钉时用的半径（公称），没写就用底孔。
          mate: (nominal > 0 ? nominal : feature.dia) / 2,
          tap: feature.kind === 'tap',
        })
      }
      return out
    }

    /** 这件零件像不像「一根轴」：能穿进孔里的那种细长件。 */
    const SHAFT_SHAPES = ['cylinder', 'rod', 'screw', 'worm']

    /**
     * Q 是不是从 P 的某个孔里穿过去的？
     * 要求：两轴平行、Q 的轴心线落在孔口以内、Q 比孔细。
     *
     * 导出给 envelope.js 用：全行程扫掠和装拆序列都要判「这两件是撞了还是穿过去了」，
     * 而 `inspectBoard` 已经在 `fitsThroughHole` 里把这件事判对过（它专门处理了
     * 「⌀20 的轴穿过 ⌀22 的孔不该报碰撞」「M6 螺钉对 M6 螺孔要按公称直径比」）。
     * 另写一份的后果是实测过的：envelope 的第一版直接用 `obbPenetration`，
     * 在真实台式铣床板上把 22 处「轴穿在孔里」全报成了「装拆路上撞到」——
     * 一整台机器的装配序列因此解得只剩 5 件。
     */
    function fitsThroughHole(Q, P) {
      // 「穿过去」的件不只有轴：管、套管、卡簧、垫圈这些**环状件**也常常套在
      // 另一根管上（实测真板子上「上进料套管 ⌀30」与「上轴卡簧 ⌀32」同轴套着，
      // 卡簧比套管大一点点、正正好卡在它外面，却因为套管不是 SHAFT_SHAPES
      // 被判成穿模 31mm）。
      // 判据不变，只是把「可以穿过去的件」从「细长轴」放宽到「也是回转体」。
      //
      // `bolt` / `nut` 必须在内：螺钉拧进螺孔、螺母拧在螺杆上，都是装配里最普通的
      // 「一件穿进另一件」。以前它们不在表里，一颗拧好的 M6 螺钉被判成穿模 20mm。
      const ROUND_PASSERS = ['cylinder', 'rod', 'screw', 'worm', 'sleeve', 'torus', 'washer', 'bearing', 'bolt', 'nut']
      if (!ROUND_PASSERS.includes(Q.shape)) return null
      const qAxis = axisOfPart(Q)
      const qRadius = Q.extent[0] / 2
      // 螺钉的杆比头细，判「穿不穿得过去」要看**杆**：拿头顶的直径去比，
      // 每颗沉头螺钉都会被判成「比孔粗」。
      const pitchRadius = Q.shape === 'bolt' ? (Q.dims[0] / 2) * 1.03 : qRadius
      for (const hole of holesOf(P)) {
        const dot = Math.abs(dot3(qAxis, hole.axis))
        if (dot < 0.995) continue
        // Q 的轴心线到孔轴心线的垂直距离
        const d = [Q.at[0] - hole.c[0], Q.at[1] - hole.c[1], Q.at[2] - hole.c[2]]
        const along = dot3(d, hole.axis)
        const perp = [d[0] - along * hole.axis[0], d[1] - along * hole.axis[1], d[2] - along * hole.axis[2]]
        const off = Math.hypot(perp[0], perp[1], perp[2])
        // 螺钉对螺孔：比的是**公称**直径，不是底孔。M6 的底孔是 ⌀5，
        // 拿它去比 ⌀6 的螺钉，每个孔都会「差一点」，全报成穿模。
        // 其它件对孔仍按实际孔径比（那是真的通孔）。
        const bore = Q.shape === 'bolt' || Q.shape === 'nut' ? hole.mate || hole.radius : hole.radius
        // 轴要真的穿过去：偏移 + 自身半径不能顶到孔壁。
        if (off + pitchRadius > bore + 0.5) continue
        return { hole, radius: bore }
      }
      return null
    }

    function discOf(part) {
      if (!DISC_SHAPES.includes(part.shape)) return null
      const axis = axisOfPart(part)
      // 半径取包围盒在轴向上的两个分量（轴向 = extent[2]）。
      const radius = Math.max(part.extent[0], part.extent[1]) / 2
      return { c: part.at || [0, 0, 0], axis, radius, half: part.extent[2] / 2 }
    }

    /**
     * 圆柱 vs OBB 的穿透深度。
     *
     * 思路：把 OBB 投影到「垂直于轴」的平面上看成一个凸多边形，圆柱在那个平面上是个圆。
     * 圆和凸多边形分离 ⟺ 圆心到某条边的距离 > 半径，或者圆心在某条边的外侧投影之外。
     * 轴向则单独比一次区间。两者都不分离才算相交，深度取两个方向里较小的那个。
     */
    function cylinderObbPenetration(cyl, box) {
      const axis = cyl.axis
      // 建一组垂直于轴的正交基 (u, v)
      const seed = Math.abs(axis[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1]
      const u = normalize3(cross3(axis, seed))
      const v = cross3(axis, u)
      const flat = (point) => [dot3(point, u), dot3(point, v)]
      const c2 = flat(cyl.c)
      const b2 = flat(box.c)

      // OBB 在 (u,v) 平面上的四个角（取三条盒子轴在平面上的投影长度）
      const halfU = box.h[0] * Math.abs(dot3(u, box.a[0])) + box.h[1] * Math.abs(dot3(u, box.a[1])) + box.h[2] * Math.abs(dot3(u, box.a[2]))
      const halfV = box.h[0] * Math.abs(dot3(v, box.a[0])) + box.h[1] * Math.abs(dot3(v, box.a[1])) + box.h[2] * Math.abs(dot3(v, box.a[2]))
      const corners = [
        [b2[0] - halfU, b2[1] - halfV],
        [b2[0] + halfU, b2[1] - halfV],
        [b2[0] + halfU, b2[1] + halfV],
        [b2[0] - halfU, b2[1] + halfV],
      ]
      // 平面内：点到多边形的最近距离（不分离则返回「穿进去多深」）
      let planar = Infinity
      const inside = (point) => {
        for (let index = 0; index < 4; index += 1) {
          const a = corners[index]
          const b = corners[(index + 1) % 4]
          // 逆时针的边，左侧为内
          if ((b[0] - a[0]) * (point[1] - a[1]) - (b[1] - a[1]) * (point[0] - a[0]) < 0) return false
        }
        return true
      }
      if (inside(c2)) {
        // 圆心在多边形里：深度 = 圆到最近边的距离 + 半径
        for (let index = 0; index < 4; index += 1) {
          const a = corners[index]
          const b = corners[(index + 1) % 4]
          const ex = b[0] - a[0]
          const ey = b[1] - a[1]
          const length = Math.hypot(ex, ey) || 1
          const distance = Math.abs(ex * (c2[1] - a[1]) - ey * (c2[0] - a[0])) / length
          planar = Math.min(planar, distance + cyl.radius)
        }
      } else {
        // 圆心在外面：最近边距离 vs 半径
        let nearest = Infinity
        for (let index = 0; index < 4; index += 1) {
          const a = corners[index]
          const b = corners[(index + 1) % 4]
          const ex = b[0] - a[0]
          const ey = b[1] - a[1]
          const lengthSq = ex * ex + ey * ey || 1
          let t = ((c2[0] - a[0]) * ex + (c2[1] - a[1]) * ey) / lengthSq
          t = t < 0 ? 0 : t > 1 ? 1 : t
          nearest = Math.min(nearest, Math.hypot(c2[0] - (a[0] + t * ex), c2[1] - (a[1] + t * ey)))
        }
        planar = cyl.radius - nearest
        if (planar <= 0) return null
      }

      // 轴向：圆柱区间与盒子在该轴上的投影区间
      const alongCyl = dot3(box.c, axis) - dot3(cyl.c, axis)
      const alongBox = projectRadius(box, axis)
      const axial = cyl.half + alongBox - Math.abs(alongCyl)
      if (axial <= 0) return null
      return Math.min(planar, axial)
    }

    /**
     * 两件之间的穿透深度。圆盘按圆柱算，其它按 OBB。
     * 返回 null 表示分开；否则返回最小重叠量（越小越是「刚好贴上」）。
     * 比纯 AABB 强得多——转 45° 的零件不会因为包围盒变化就误报。
     */
    function obbPenetration(A, B) {
      // A/B 可能是 obbOf() 的结果，也可能是零件本身（带 shape）。调用方传零件更自然。
      const discA = A && A.shape ? discOf(A) : null
      const discB = B && B.shape ? discOf(B) : null
      const boxA = A && A.shape ? obbOf(A) : A
      const boxB = B && B.shape ? obbOf(B) : B
      if (discA && discB) {
        // 两个圆盘：按两段圆柱算（轴平行时区间法，不平行就用包围球兜底）
        const dot = Math.abs(dot3(discA.axis, discB.axis))
        if (dot > 0.999) {
          const d = [discB.c[0] - discA.c[0], discB.c[1] - discA.c[1], discB.c[2] - discA.c[2]]
          const along = dot3(d, discA.axis)
          const perp = [d[0] - along * discA.axis[0], d[1] - along * discA.axis[1], d[2] - along * discA.axis[2]]
          const gap = Math.hypot(perp[0], perp[1], perp[2])
          const radial = discA.radius + discB.radius - gap
          const axial = discA.half + discB.half - Math.abs(along)
          if (radial <= 0 || axial <= 0) return null
          return Math.min(radial, axial)
        }
        return obbBoxPenetration(boxA, boxB)
      }
      if (discA) return cylinderObbPenetration(discA, boxB)
      if (discB) return cylinderObbPenetration(discB, boxA)
      return obbBoxPenetration(boxA, boxB)
    }

    /**
     * 检查一块板。只读，不改板。
     *
     * 四类问题：
     *   clash   两个**没有声明关系**的零件包围盒穿在一起（真的撞了）
     *   tilt    轴类零件的角度不是 0/90° 的整倍数（多数是手写 89.7 这类笔误）
     *   axis    声明了传动副，可两轴根本不平行（带/链/啮合都要求平行）
     *   fit     声明了落位/镶套，几何上却没贴住
     *
     * 已经声明了关系的零件不算穿模：齿轮啮合、衬套压进孔里，本来就该「穿」在一起。
     */
    function inspectBoard(board, options) {
      const opts = options || {}
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const links = Array.isArray(board && board.links) ? board.links : []
      const mechs = mechsOf(board)
      const tiltTol = finiteNumber(opts.tiltTol) && opts.tiltTol > 0 ? opts.tiltTol : TILT_TOL
      const clashTol = finiteNumber(opts.clashTol) && opts.clashTol >= 0 ? opts.clashTol : CLASH_TOL
      const issues = []

      // 「本来就是配合关系」的零件对：镶套、套装、传动副、显式接头。这些不算穿模。
      const allied = new Set()
      /**
       * 只是「声明了一句」，而**不会因此改变任何位置**的那些对。
       *
       * 这个区分是必须的，因为两类「声明过的关系」的证据强度完全不同：
       *
       *   mount / insert / place / 传动副
       *       是**约束**，求解器真的按它摆位置（套在哪根轴上、压进哪个孔）。
       *       几何重叠是这条约束的直接结果，本来就不该再按穿模看。
       *
       *   一条裸 link（bolt/press/pin…）
       *       只是**一句话**，位置一个毫米都没动。它说「这两件是装在一起的」，
       *       但没有任何东西保证这句话是对的——而且写它的正是模型自己。
       *       对这类只认「物理上装不进去」的硬证据（实心件里埋着东西、轮盘没开孔），
       *       其余噪音（贴面、穿一半）才放行。
       *
       * 实测把两者混为一谈的后果：写一条 {a,b,kind:"bolt"} 就能让
       * 一个 20mm 垫块整件埋在 400mm 的机架实体里通过检查——检查器被一句话关掉了。
       */
      const claimOnly = new Set()
      const pairKey = (a, b) => [a, b].sort().join('|')
      for (const part of parts) {
        if (part.insert && part.insert.host) allied.add(pairKey(part.id, part.insert.host))
        // **mount 也是声明过的装配关系**：`mount:{on:"轴"}` 就是说「我套在这根轴上」。
        // 以前这里漏了它，于是装上去的轮子仍要走几何判据——一件套在轴上的实心轮
        // 几何上必然「被轴贯穿」，于是要么报穿模，要么报「缺内孔」，
        // 而用户明明已经用 mount 说明了关系。声明优先于几何推断。
        if (part.mountedOn && part.mountedOn.host) allied.add(pairKey(part.id, part.mountedOn.host))
        if (part.mount && part.mount.hostId) allied.add(pairKey(part.id, part.mount.hostId))
      }
      for (const mech of mechs) allied.add(pairKey(mech.a, mech.b))
      for (const link of links) {
        if (!link || link.mech === true) continue
        const a = String(link.a || '').split('/')[0]
        const b = String(link.b || '').split('/')[0]
        if (!a || !b) continue
        allied.add(pairKey(a, b))
        claimOnly.add(pairKey(a, b))
      }
      // 有真约束的那一对，就算同时写了一条 link，也按真约束算。
      for (const part of parts) {
        if (part.insert && part.insert.host) claimOnly.delete(pairKey(part.id, part.insert.host))
        if (part.mountedOn && part.mountedOn.host) claimOnly.delete(pairKey(part.id, part.mountedOn.host))
        if (part.mount && part.mount.hostId) claimOnly.delete(pairKey(part.id, part.mount.hostId))
      }
      for (const mech of mechs) claimOnly.delete(pairKey(mech.a, mech.b))

      /**
       * 回转件套在轴上：齿轮 / 带轮 / 轴承没写内孔时，几何上确实是「实心盘被轴贯穿」，
       * 但那句台词在装配里几乎必然是「这轮子该有个孔」。所以这种情况不报穿模，
       * 改报一条更具体、更可改的提示——让模型补 features 而不是挪位置。
       */
      // ⚠ 这份表和 `coaxialPair` 下面那份 `ROTARY_LIKE` 曾经是分开写的两份，
      // 于是 `cone` 只进了后面那份、没进这份——**锥齿轮套在角轴上，被报成穿模 30mm**，
      // 而不是「这个锥齿轮缺内孔」。真实板子上 8 个锥齿轮全部中招（4 个角锥齿轮
      // + 4 个刀锥齿盘），一共 61 处误报被归到「穿模」里去，把人往「挪零件」上引。
      //
      // 现在只有一份。**加形状时只改这里**，别再在旁边手抄一份。
      //
      // 这里**不能**放 cylinder / rod / sleeve：它们同时是「轴」，而 coaxialPair 要
      // 从两边里挑出「盘」和「轴」——两类里都有的形状会让它挑错，反过来把
      // gear 套轴判成 cylinder 套轴。轴由 isShaftLike 单独判。
      const ROTARY = ['gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'ratchet', 'geneva', 'bearing',
        // 下面这些同样会「套在轴上」，只是不常带齿：
        'cone', 'capsule', 'torus']
      /**
       * 两边都是回转体、但不是「盘套轴」——谁套谁要按**半径**分，不能按形状表分。
       *
       * 这是上表那条约束（不能放 cylinder/rod/sleeve）留下的洞，实测有多大：
       * 两块真实板上 **37 处**同心套装全部漏判，报成 `穿模 24.5 mm`，
       * 提示是「要么挪开，要么焊死」——两条建议**都是错的**，真事是给外件开孔。
       *
       *   上夹盘 ⌀34×7   ⊃ 上刀轴 ⌀15×125      （刀轴要穿过夹盘中心）
       *   联轴器 ⌀40×30  ⊃ 角轴 C ⌀20×265
       *   刀盘夹盘 Ø70×8 ⊃ 刀轴 Ø15×125
       *
       * 为什么当初不敢收：形状表里两类都有的形状会让 `coaxialPair` 挑错盘和轴。
       * 那个担心是对的，解法不是「不收」，而是**不靠形状挑**——
       * 同轴且半径差得开时，半径大的必是外面那件，这跟形状叫什么无关。
       *
       * 判据刻意收紧（三条同时成立），因为误报的代价是把一个**装得对的**配合说成错：
       *   1. 两轴共线（|dot| ≥ 0.995）
       *   2. 同心：偏心 ≤ max(1, 外半径 6%)——套装件的偏差是配合间隙，不是布局错误
       *   3. 径向明显嵌套：外半径 − 内半径 ≥ 2 mm
       * 第 3 条同时挡住了「两根同规格的轴刚好对在一起」（半径相等，不是套装）。
       */
      function concentricNesting(a, b) {
        const aRound = DISC_SHAPES.includes(a.shape)
        const bRound = DISC_SHAPES.includes(b.shape)
        if (!aRound || !bRound) return null
        const A = axisOfPart(a)
        const B = axisOfPart(b)
        if (Math.abs(dot3(A, B)) < 0.995) return null
        const rA = Math.max(a.extent[0], a.extent[1]) / 2
        const rB = Math.max(b.extent[0], b.extent[1]) / 2
        const rOuter = Math.max(rA, rB)
        const rInner = Math.min(rA, rB)
        if (rOuter - rInner < 2) return null
        const d = [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
        const along = dot3(d, A)
        const off = Math.hypot(d[0] - A[0] * along, d[1] - A[1] * along, d[2] - A[2] * along)
        if (off > Math.max(1, rOuter * 0.06)) return null
        const outer = rA >= rB ? a : b
        const inner = outer === a ? b : a
        return { outer, inner, rOuter, rInner, off }
      }
      // 「轴类」不只是 cylinder/rod：套管、丝杠、蜗杆同样是贯穿件。
      // 漏掉 sleeve 的后果很具体——φ30 的进料套管穿过 φ106 的刀轮，
      // 本该报「刀轮缺中心孔」，却被报成「穿模 35mm」，于是真问题被引到「挪零件」上去。
      const isShaftLike = (part) =>
        part.shape === 'cylinder' ||
        part.shape === 'rod' ||
        part.shape === 'screw' ||
        part.shape === 'worm' ||
        part.shape === 'sleeve'
      function coaxialPair(a, b) {
        const disc = ROTARY.includes(a.shape) ? a : ROTARY.includes(b.shape) ? b : null
        const shaft = disc === a ? b : a
        if (!disc || !isShaftLike(shaft)) return null
        // ⚠ 「同轴 + 套在轴上」这两条几何前提必须**先**判，任何按 disc.hole 分叉的分支
        // 都得排在它们后面。
        //
        // 这里踩过一个很贵的坑：`disc.hole` 那条提前分叉一度写在同轴判断**之前**，
        // 于是「孔太小」这一支从来不检查几何——只要两件的包围盒碰上，就报
        // 「内孔 ⌀15 比 角轴（⌀20）细，套不进去」。
        //
        // 真板子上 8 个锥齿轮全部中招，7 条误报：锥齿轮和角轴是**正交啮合**的
        // 一对（|dot| = 0.0000，主轴中心距 62.5mm），它们本来就该互相垂直、
        // 本来就不共线，根本不存在「套不套得进去」这个问题。
        // 那条错误还特别有欺骗性：⌀15 和 ⌀20 确实差 5mm，用户照着改成 ⌀20
        // 反而会把一个本来对的锥齿轮改坏。
        //
        // 判据是完整的：共线（|dot| ≥ 0.995）+ 轴心线落在轴的半径圈内。
        // 两条缺一不可——只判共线会放过「偏心 40mm 戳在实心处」。
        const A = axisOfPart(disc)
        const B = axisOfPart(shaft)
        const dot = Math.abs(dot3(A, B))
        if (dot < 0.995) return null
        const d = [shaft.at[0] - disc.at[0], shaft.at[1] - disc.at[1], shaft.at[2] - disc.at[2]]
        const along = dot3(d, A)
        const perp = [d[0] - along * A[0], d[1] - along * A[1], d[2] - along * A[2]]
        // 轴的半径范围内就算「套在轴上」。
        if (Math.hypot(perp[0], perp[1], perp[2]) > shaft.extent[0] / 2 + 1) return null
        // 已经有内孔的盘要**单独判**：孔够大就是正常配合，孔太小才是「轴比孔粗」。
        //
        // 以前这里一句 `if (disc.hole) return null` 把它整个放过去了，于是
        // ⌀20 的轴插进内孔 ⌀10 的轴承，报的是「穿模约 40mm」——
        // 40mm 是包围盒穿深，跟真正的原因（孔小了 10mm）没有关系，
        // 照着这句话改会去挪轴承，而轴承本来就应该套在那根轴上。
        //
        // 但「孔够大」那种**必须原样返回 null**：那是标准配合，一条都不该报。
        // 一度把它也塞进返回值里，结果装得好好的齿轮反而开始报警。
        //
        // ⚠ 比的是**对方那根轴有多粗**，不是对方的外径。
        //
        // 以前这里一律用 `shaft.extent[0]`（外径），于是「轴承 ⌀40/孔⌀20 套在
        // 联轴器 ⌀40/孔⌀20 上」被判成「孔 ⌀20 比 ⌀40 细，套不进去」——
        // 可那根联轴器本身就是个 ⌀20 的套筒，两件孔一样大，装得好好的。
        // 真板子上 p98×p62 就是这么一条：两个件的 hole 都是 20，
        // 提示却说「⌀20 比 ⌀40 细」，照它改会把轴承改成 ⌀40 的假尺寸。
        //
        // 有内孔的轴类件，能穿进去的是它的**内孔**，不是它的外圆。
        // 两边都有孔时取小的那个（谁更细谁决定过盈）。
        if (disc.hole) {
          const shaftBore = finiteNumber(shaft.hole) && shaft.hole > 0 ? shaft.hole : null
          const through = shaftBore === null ? shaft.extent[0] : Math.min(shaft.extent[0], shaftBore)
          return disc.hole < through - 0.05 ? { disc, shaft, boreTooSmall: true } : null
        }
        return { disc, shaft }
      }

      /**
       * 一件是不是整件埋在另一件里面。
       *
       * 为什么单靠「穿深」判断不行：一根轴穿过一个轮子，穿深可以报 30mm；
       * 但机械上这根本不是撞——那是「轴在轮孔里」。反过来，两个 box 只叠了 0.8mm，
       * 穿深很小，可那才是真的撞了。**穿深不是严重性**。
       *
       * 判据用分离轴定理的直接推论：逐根轴看两个投影区间的关系。
       * 如果存在一根轴，让两个区间是「交叠」而不是「吞没」，那两件就是真的犬牙交错。
       * 如果每根轴上都是「一个完全在另一个里面」，那这件就是整件埋在另一件里——
       * 这种情形在装配里 99% 是套装（轴穿孔、轴承座装进支臂），不是干涉。
       */
      function nestingOf(a, b) {
        const A = obbOf(a)
        const B = obbOf(b)
        const axes = [...A.a, ...B.a]
        for (const u of A.a) {
          for (const v of B.a) {
            const c = crossNorm(u, v)
            if (c) axes.push(c)
          }
        }
        const d = [B.c[0] - A.c[0], B.c[1] - A.c[1], B.c[2] - A.c[2]]
        let aInB = true
        let bInA = true
        for (const axis of axes) {
          const ra = projectRadius(A, axis)
          const rb = projectRadius(B, axis)
          const dist = Math.abs(dot3(axis, d))
          // 1e-6 的松弛：共面贴合的件在数值上会差最后几位，不该因此变成「交叠」。
          if (!(ra + dist <= rb + 1e-6)) aInB = false
          if (!(rb + dist <= ra + 1e-6)) bInA = false
          if (!aInB && !bInA) return null
        }
        if (!aInB && !bInA) return null
        return aInB ? { outer: b, inner: a } : { outer: a, inner: b }
      }

      /** 一件身上最大的那个通孔直径；没有孔就是 0。判断「装不装得下」用。 */
      function holeDiaOf(part) {
        // 盲孔也算：判断的是「外件身上有没有能让内件落座的空腔」，
        // 盲孔的腔体是真的空腔，只是不穿透。
        const holes = holesOf(part, { blind: true })
        let best = 0
        for (const hole of holes) best = Math.max(best, hole.radius * 2)
        return best
      }

      /** 一件的「薄」方向最小尺寸：判断是不是贴面接触用。 */
      function thinnestOf(part) {
        return Math.min(...part.extent)
      }

      /**
       * inner 是不是真的穿过 outer 那个指定的孔。
       *
       * 两个条件缺一不可：
       *   1. 尺寸装得下（inner 的横向尺寸 <= 孔径）
       *   2. 真的对上了：inner 的轴心线到 outer 孔心的距离 < 孔径半径
       * 只判 1 会放过「偏着戳在实心处」的情形——形状对，位置错。
       */
      function fitsInHole(inner, outer, bore) {
        if (!(bore > 0)) return false
        const innerDia = Math.min(inner.extent[0], inner.extent[1])
        if (innerDia > bore * 1.02) return false
        // 找 outer 上那个最大的通孔，量 inner 的轴心线离它多远。
        const holes = holesOf(outer)
        let best = null
        for (const hole of holes) {
          if (!best || hole.radius * 2 > best.radius * 2) best = hole
        }
        if (!best) return false
        const d = [inner.at[0] - best.c[0], inner.at[1] - best.c[1], inner.at[2] - best.c[2]]
        const along = dot3(d, best.axis)
        const perp = Math.hypot(
          d[0] - best.axis[0] * along,
          d[1] - best.axis[1] * along,
          d[2] - best.axis[2] * along,
        )
        return perp <= best.radius + 1
      }

      /**
       * 两件体积重叠时，判断这更像「配合」还是「干涉」。
       *
       * 真实装配上几何重叠几百处，其中绝大多数是该重叠的。全报成 error，
       * 摘要就变成「穿模 320」——用户看完只会觉得检查器在胡说，而那 4 条真断链被埋掉。
       *
       * 判为配合（fitlike）的四种情形，任一成立即可：
       *   1. 同轴贯穿：两件轴共线，且至少一件又长又细（轴/套管穿轮孔）
       *   2. 件套在孔里：一件的最大孔装得下另一件的横向尺寸
       *   3. 面贴面：重叠深度远小于两件的厚度（焊在一起、压在一起）
       *   4. 一方极薄：卡簧、垫片、挡圈这类，天生就是压在别人身上的
       *   5. 相交轴锥齿轮副：两轴相交且分度圆相切（节锥相切 = 啮合）
       *
       * 判据刻意保守：**拿不准就当配合**。漏报一处配合只是多看一眼，
       * 漏报一处干涉是装不进去才发现；但把配合报成干涉的代价是几百条噪音埋掉真问题。
       */
      function contactOf(a, b, depth) {
        const A = axisOfPart(a)
        const B = axisOfPart(b)
        const parallel = Math.abs(dot3(A, B))
        const d = [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
        const along = dot3(d, A)
        const perp = Math.hypot(d[0] - A[0] * along, d[1] - A[1] * along, d[2] - A[2] * along)
        const extentA = Math.hypot(a.extent[0], a.extent[1]) / 2
        const extentB = Math.hypot(b.extent[0], b.extent[1]) / 2

        // 1. 同轴贯穿：共线、至少一件是回转体、**而且真的穿在对方的孔里**。
        //
        // 最后那半句是关键，不能省。只判「同轴」会把两种真错判成配合：
        //   ⌀26 的轴穿 ⌀10 的孔 —— 同轴，可它根本穿不过去，是硬挤
        //   ⌀20 的轴偏心 40mm 戳在实心板上 —— 轴心线还平行，但早就偏出孔口了
        // 所以这里要求：较小那件的直径 <= 较大那件孔口直径，并且偏心量小于孔径半径。
        // 「孔口直径」取 holesOf 里最大的那个通孔；没有孔就是 0，自然不成立。
        // 这里以前是 `[...ROTARY, 'cylinder', 'rod', 'sleeve', 'worm', 'screw', 'cone', 'capsule', 'torus']`，
        // 手抄的一份副本，和上面 ROTARY 各写各的——`cone` 只补在这边，于是锥齿轮被漏判。
        // ROTARY 现在已含 cone/capsule/torus，这里再补上轴类即可，别再复制一份。
        const ROTARY_LIKE = [...ROTARY, 'cylinder', 'rod', 'sleeve', 'worm', 'screw']
        const turning = ROTARY_LIKE.includes(a.shape) || ROTARY_LIKE.includes(b.shape)
        if (turning && parallel > 0.995 && perp < Math.min(extentA, extentB) * 0.35) {
          // 谁是「穿进去的那个」：横向尺寸小的那件。
          const diamA = Math.min(a.extent[0], a.extent[1])
          const diamB = Math.min(b.extent[0], b.extent[1])
          const thinOne = diamA <= diamB ? a : b
          const thickOne = thinOne === a ? b : a
          const thinDia = Math.min(thinOne.extent[0], thinOne.extent[1])
          const bore = holeDiaOf(thickOne)
          // 有孔、孔够大、轴线没偏出孔口 —— 三条都成立才算「轴在孔里」。
          if (bore > 0 && thinDia <= bore * 1.02 && perp <= bore / 2) return 'fit'
          // 外件的孔本来就装得下内件（也不是「没孔」）时同理。
          const boreOther = holeDiaOf(thinOne)
          const thickDia = Math.min(thickOne.extent[0], thickOne.extent[1])
          if (boreOther > 0 && thickDia <= boreOther * 1.02 && perp <= boreOther / 2) return 'fit'
          // 没有孔却整根穿过去 —— 那正是「缺内孔」，交给 coaxialPair/buried 去报。
          // 返回 null 表示「这条判据没有结论」，让后面的嵌套检查继续走，
          // 不要用 'clash' 提前下定论——那会跳过 buried，把「缺孔」报成「撞了」。
          return null
        }

        // 2. 件套在孔里：任一件的孔装得下另一件的横向尺寸。
        //
        // 这条只在「另一件真的穿过这个孔」时成立。光比直径不够：
        // ⌀20 的轴偏心 40mm 戳在开着 ⌀26 孔的板上——直径明明装得下，
        // 可它根本没从孔里过。所以再加一条「轴心线落在孔口内」。
        const holeA = holeDiaOf(a)
        const holeB = holeDiaOf(b)
        if (holeA > 0 && fitsInHole(b, a, holeA)) return 'fit'
        if (holeB > 0 && fitsInHole(a, b, holeB)) return 'fit'

        // 3. 面贴面：重叠深度远小于较薄那件的厚度——两件是贴着而不是插进去。
        //
        // 这条阈值要小心：两个一样大的 40mm 方块叠了 20mm，那是**真的各插进去一半**，
        // 不是「贴着」。所以不能拿「最薄件的尺寸」当基准（那等于把 20/40 判成贴着），
        // 而要拿「其中较小那件的**沿重叠方向的厚度**」来比，且要求真的只是一层皮。
        const thin = Math.min(thinnestOf(a), thinnestOf(b))
        if (thin > 0 && depth < Math.min(thin, 8) * 0.55) return 'fit'

        // 4. 一方极薄：卡簧、垫片、挡圈天生压在别人身上。
        //
        // ⚠ 但「薄」不等于「随便插多深都算配合」。
        //
        // 这条一开始写的是 `if (thinnestOf(a) <= 3 || thinnestOf(b) <= 3) return 'fit'`
        // —— 一支厚度判据，没有深度上限。于是**任何**薄件撞进**任何**厚件都放行：
        //
        //   上刀轮（厚 2）扫进 前门架 上梁（厚 40）11.96mm   → 静默放过
        //   前罩板（厚 2）穿进 竹管 Ø40 22mm                → 静默放过
        //
        // 刀轮是 ⌀115 的实心盘片，它扫过门架梁 12mm 是**切进去**，不是压在梁上。
        // 实测真板子上 13 处真实穿模被这一条吞掉，全都不报——比误报危险得多，
        // 因为「什么都没有」看起来像「检查通过」。
        //
        // 判据补上深度：薄件最多可以「压」进去自己厚度的量（卡簧卡进槽里就是
        // 这个量级），再多就不是贴着了。
        const thinA = thinnestOf(a)
        const thinB = thinnestOf(b)
        const thinOne = Math.min(thinA, thinB)
        if (thinOne <= 3 && depth <= Math.max(thinOne * 1.5, 3)) return 'fit'

        // 5. 相交轴锥齿轮副 —— 这一支**已经不需要**了，原因要写清楚，免得下次有人又加回来。
        //
        // 以前锥齿副只在 links 里声明过的才算传动副，mechsOf 一条都认不出来。
        // 于是 4 对「刀锥齿盘 ↔ 角锥齿轮」（轴线交点距离 0.00、OBB 穿深 8.07mm）
        // 被当成了真撞车。当年在这里补了一判据：两轴相交就返回 'fit'。
        //
        // 现在 mechsOf 自己就按 bevelPairGap 认锥齿副（和这里**同一个函数**），
        // 认出来就进 allied，在 inspectBoard 更早的分支里处理掉——根本走不到 contactOf。
        // 而 bevelPairGap 不通过的锥齿对，这里的判据同样不通过。两头都堵死，
        // 这一支成了真正的死代码。
        //
        // 变异测试证明了这一点：把整段删掉，全量测试一条都不失败；
        // 原因不是缺测试，是**这段永远不会执行**。留着一段跑不到的判据比删掉更糟：
        // 读代码的人会以为「锥齿的降噪在这里做」，而实际做降噪的是 mechsOf。
        //
        // 所以删掉。要改锥齿的判定，只有 bevelPairGap 一处。

        return 'clash'
      }

      /**
       * 重叠的**形状**：判断这两件是「贴在一起」还是「插进去了」。
       *
       * 只看深度是不够的：一根 20×20×500 的梁和一块 300×300×10 的板贴在一起，
       * 深度能算到 10mm，但那显然不是「插进去 10mm」。
       * 所以这里比的是**重叠体积占较小那件体积的比例**，再补一条「有没有被贯穿」。
       *
       * ⚠ 坐标系：obbOf() 返回的 h 是**局部**半长（来自 extent），
       * 而 c 是**世界**中心。两者不在同一个系里，直接按世界轴相减是错的。
       * 实测真板子上这件错得非常具体：轴承座 rot:[90,0,0]、extent:[60,60,32]，
       * 它的世界 Y 跨度是 **32**，拿 extent[1]=60 去算差了近一倍。
       * 164 件里 79 件带旋转，187 处判据里 121 处牵涉旋转件——
       * 所以这里先把两件都投影到世界轴上（用 projectRadius），再比。
       *
       * 世界轴的半长 = 三个局部半长在目标轴上的投影和（这正是 OBB 的性质）。
       * 于是每件变成一个「世界轴对齐的包围盒」，相减才有意义。
       *
       *   contact  比例 < 15% 且没有贯穿 → 角部/端面相交，贴装、焊接、榫接都是这个形状
       *   through  某个轴上重叠 ≥ 较薄件在该轴尺寸的 95% → 一件捅穿了另一件
       *   pierce   其余（真的互相插进去一块）
       */
      function overlapShape(boxA, boxB, depth) {
        if (!boxA || !boxB || !boxA.h || !boxB.h) return { kind: 'pierce', ratio: 1 }

        // 世界轴对齐的半长。projectRadius(box, e_k) 就是这盒在第 k 根世界轴上的半宽。
        const worldAxis = [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ]
        const halfA = worldAxis.map((axis) => projectRadius(boxA, axis))
        const halfB = worldAxis.map((axis) => projectRadius(boxB, axis))
        const sizeA = halfA.map((h) => h * 2)
        const sizeB = halfB.map((h) => h * 2)
        const volA = sizeA[0] * sizeA[1] * sizeA[2]
        const volB = sizeB[0] * sizeB[1] * sizeB[2]
        if (!(volA > 0) || !(volB > 0)) return { kind: 'pierce', ratio: 1 }

        // 用「较薄那件」做基准：重叠体积占它多少。
        const thinIsA = volA <= volB
        const thinHalf = thinIsA ? halfA : halfB
        const thickHalf = thinIsA ? halfB : halfA
        const thinSize = thinIsA ? sizeA : sizeB
        const thinCenter = thinIsA ? boxA.c : boxB.c
        const thickCenter = thinIsA ? boxB.c : boxA.c
        const small = Math.min(volA, volB)

        // 世界轴对齐下逐轴算重叠长度。
        // 注意这不是 15 轴 SAT 的结果，只是「轴对齐近似」——
        // 旋转件用轴对齐盒会略大，但**两侧都按同一口径放大**，
        // 比例仍然可用；真要精确得做凸多面体裁剪，为一条提示不值得。
        const overlap = [0, 1, 2].map((axis) => {
          const lo = Math.max(thinCenter[axis] - thinHalf[axis], thickCenter[axis] - thickHalf[axis])
          const hi = Math.min(thinCenter[axis] + thinHalf[axis], thickCenter[axis] + thickHalf[axis])
          return Math.max(0, hi - lo)
        })
        const overlapVolume = overlap[0] * overlap[1] * overlap[2]
        const ratio = Math.min(1, overlapVolume / small)

        const sorted = thinSize.slice().sort((x, y) => x - y)

        // 贯穿：某一世上重叠吃掉了较薄件在该轴的全部 → 一件捅穿了另一件。
        // **这条要先判**：贯穿的件比例也可能很小（细长轴穿薄板），
        // 但那是真问题，不能被「比例小」降级成贴合。
        const through = sorted[0] > 0 && overlap.some((span, axis) => span >= thinSize[axis] * 0.95 - 1e-9)
        if (through) return { kind: 'through', ratio }
        if (ratio < 0.15) return { kind: 'contact', ratio }

        // ---- 端部插入：重叠只发生在较薄件的**一端**，不是从中间捅出来 ----------
        //
        // 实测真板子：没被判成贴合的 clash 里，大部分重叠区间都贴着较薄件的一端。
        // 这是「一件插进另一件的端头」的形状——轴承座压进支臂端面、
        // 蜗杆轴头塞进座孔，全是标准装配。
        //
        // 但**端部插入本身不能当证据**：一根轴插进实心板的端头也是这个形状，
        // 那是真错。所以这条只把「贴着哪一端」带出去，
        // 由调用方结合「宿主身上有没有孔」再下结论。
        let endAxis = -1
        let endFraction = 0
        for (let axis = 0; axis < 3; axis += 1) {
          if (!(thinSize[axis] > 0)) continue
          const span = overlap[axis]
          if (!(span > 0)) continue
          const fraction = span / thinSize[axis]
          if (fraction <= endFraction) continue
          const half = thinHalf[axis]
          const low = Math.max(thinCenter[axis] - half, thickCenter[axis] - thickHalf[axis])
          const high = Math.min(thinCenter[axis] + half, thickCenter[axis] + thickHalf[axis])
          const touchLow = Math.abs(low - (thinCenter[axis] - half)) < thinSize[axis] * 0.03
          const touchHigh = Math.abs(high - (thinCenter[axis] + half)) < thinSize[axis] * 0.03
          if (!touchLow && !touchHigh) continue
          endAxis = axis
          endFraction = fraction
        }
        return { kind: 'pierce', ratio, endAxis, endFraction }
      }

      /** 判为配合时给一句「它俩是怎么装在一起的」，帮用户把这层关系写进 board。 */
      function whatFitsHint(a, b) {
        // ⚠ 提示里的每个写法都必须真的走得通。这两条以前都让「用 insert」：
        // insert 是「轴套装进宿主的孔」，宿主得先有 bore。真板子上照着给两个盒子写——
        //   insert:{on:"p80"} → DRAFT_INVALID「insert.host 需要宿主零件的 id」
        //   insert:{host:"p80"} → DRAFT_INVALID「p80 上还没有孔，先给宿主加 bore」
        // 模型照做一步就撞墙，再照下一步就把本该焊在一起的梁钻个孔。
        const pair = coaxialPair(a, b)
        if (pair && pair.disc && pair.shaft) {
          return `${labelOf(pair.disc)} 套在 ${labelOf(pair.shaft)} 上；要让它从「几何上撞着」变成「声明过的配合」，给 ${pair.disc.id} 写 mount:{on:"${pair.shaft.id}"}`
        }
        // 装进孔里：一件是轴/套/回转件，另一件身上有个孔，孔轴和它的轴对得上、它就在孔口上。
        // 孔轴是宿主的本地 +Z（holesOf 同款算式），不是宿主自己的「零件轴」——轴承座是盒子，
        // 盒子的零件轴是 Z，孔却可能在顶面，拿零件轴去比会把「铜套装进座孔」说成「焊在一起」。
        for (const [host, inner] of [[a, b], [b, a]]) {
          if (!(isShaftLike(inner) || inner.shape === 'sleeve' || ROTARY.includes(inner.shape))) continue
          const axis = axisOfPart(inner)
          const rotation = rotationMatrix(host.rot || [0, 0, 0])
          const worldAxis = applyMatrix(rotation, [0, 0, 1])
          if (Math.abs(dot3(worldAxis, axis)) < 0.995) continue
          const bore = (host.features || []).find((feature) => {
            if (feature.derived || (feature.kind !== 'bore' && feature.kind !== 'tap')) return false
            const offset = applyMatrix(rotation, [feature.at[0], feature.at[1], 0])
            const c = [host.at[0] + offset[0], host.at[1] + offset[1], host.at[2] + offset[2]]
            return distance(c, inner.at) <= inner.extent[2] / 2 + host.extent[2] / 2 + 1
          })
          if (bore) {
            return `${labelOf(inner)} 装在 ${labelOf(host)} 的孔 ${bore.id} 里；要让它从「几何上撞着」变成「声明过的配合」，给 ${inner.id} 写 insert:{host:"${host.id}", feature:"${bore.id}"}`
          }
        }
        return `${labelOf(a)} 与 ${labelOf(b)} 贴在一起；如果它们本来就是一体或焊在一起，写 links:[{a:"${a.id}", b:"${b.id}", kind:"weld"}]（栓接 bolt / 压配 press 同理），以后不再当穿模报`
      }

      const boxes = parts.map((part) => ({ part, box: obbOf(part) })).filter((entry) => !entry.part.hidden)

      // ---- 穿模 ---------------------------------------------------------------
      const missingBore = []
      const buried = []
      const fits = []
      /**
       * 有多少对零件**两边都还没建模**，因此被跳过没判。
       *
       * 这个数要报出来，不能默默跳过：跳过 85 对以后，摘要里「穿模 50」看着像
       * 这块板很干净，实际是「50 条在实件之间量出来的，另外 85 对根本没有几何可比」。
       * 不报出来，读数就成了一个**看起来更好看**的谎。
       */
      let provisionalPairs = 0
      /**
       * 「整件埋在另一件里」的硬证据：内件整个在外件内部，而外件身上
       * 又没有装得下它的孔。这不是「零件撞了」，是「这块材料里不该有东西」——
       * 螺栓拧进实心铁里、齿轮嵌进没有孔的座里，全是这个形状。
       */
      function buriedProof(a, b) {
        const nesting = nestingOf(a, b)
        if (!nesting) return null
        const hole = holeDiaOf(nesting.outer)
        const innerDia = Math.min(nesting.inner.extent[0], nesting.inner.extent[1]) || 0
        if (hole >= innerDia * 0.9) return null // 外件有孔装得下：正常轴孔配合
        return { inner: nesting.inner, outer: nesting.outer, hole, innerDia }
      }
      /**
       * 声明过关系的一对：**不算穿模，但仍然要过一条铁律**。
       *
       * 最初这里是一句 `if (allied.has(...)) continue`——声明等于整对跳过。
       * 那等于把检查器关掉：实测两块 20×20×20 的小块**完全重合**、
       * 一块 20mm 的垫块**整件埋在 400mm 的机架实体里**，只要给它们写一条
       * {a,b,kind:"bolt"}，七项检查全部归零，一句提示都没有。
       *
       * 这个洞很危险，因为声明是**模型/用户自己写**的，写错的概率不低：
       * 批量声明的通配符一拍，就能顺手把「本该报出来的穿模」一起放过——
       * 于是「177 → 121」这个数字看着很漂亮，其中一部分是**用错声明换来的**。
       *
       * 所以声明**只关掉「一处 vs 处处」的重复噪音**，不关掉**物理上装不进去**：
       *
       *   埋进实体     内件整件在外件里面，外件身上又没有装得下它的孔
       *   缺内孔       轮盘套在轴上却没给孔（只对裸 link 查，见 claimOnly）
       *
       * 其余（贴面、穿一半、端部插入）声明一写就不报——那正是声明的用途。
       */
      function declaredIssue(a, b, depth, claimOnlyPair) {
        // 「缺内孔」不能因为声明就被盖掉。
        //
        // 一件实心盘套在轴上，几何上必然「被轴贯穿」，只是**没写内孔**这一个特征。
        // 声明「这轮子装在这根轴上」是对的，但工程上下一步必然发生：这个轮子要有一个孔。
        // 用声明把它盖掉，等于让一块永远加工不出来的板子通过。
        //
        // ⚠ 只对**裸 link** 查这条。mount/insert/传动副 是求解器真的按它摆过位置的
        // 约束，几何重叠是那条约束的直接结果；拿几何反过来质疑它，就会把
        // 「轴穿在轴承孔里」（轴承本来就有孔）报成「轴缺内孔」。
        if (claimOnlyPair) {
          const coaxial = coaxialPair(a, b)
          if (coaxial && coaxial.disc && coaxial.shaft) {
            const disc = coaxial.disc
            const shaft = coaxial.shaft
            const needBore = !(disc.hole > 0 && disc.hole >= shaft.extent[0] * 0.98)
            if (needBore && coaxial.boreTooSmall) {
              return {
                code: 'bore',
                level: 'warn',
                parts: [disc.id, shaft.id],
                message: `${labelOf(disc)} 的内孔 ⌀${round2(disc.hole)} 比 ${labelOf(shaft)}（⌀${round2(shaft.extent[0])}）细，套不进去——写了装配关系也一样套不进`,
                hint: `把 ${disc.id} 的内孔放到至少 ⌀${round2(shaft.extent[0] + 0.2)}`
                  + `（${disc.shape === 'bearing' ? `bearing 的 dims[1] 就是内孔，现在是 ${round2(disc.hole)}` : '改 hole 或 features 里的 bore'}），`
                  + `或者把轴改细到 ⌀${round2(disc.hole)}`,
              }
            }
            if (needBore) {
              return {
                code: 'bore',
                level: 'warn',
                parts: [disc.id, shaft.id],
                message: `${labelOf(disc)} 套在 ${labelOf(shaft)} 上，但这件没有内孔——写了装配关系也一样装不上去`,
                hint: `给 ${disc.id} 加 features:[{kind:"bore", dia:轴径}]（建议 ⌀${Math.round(shaft.extent[0])}）。`
                  + `「它套在这根轴上」程序已经认了；这一条说的是**它还缺那个孔**`,
              }
            }
          }
        }
        const proof = buriedProof(a, b)
        if (!proof) return null
        return {
          code: 'buried',
          level: 'error',
          parts: [proof.inner.id, proof.outer.id],
          depth: round2(depth),
          message: proof.hole
            ? `${labelOf(proof.inner)} 整件埋在 ${labelOf(proof.outer)} 里，而外件的孔 ⌀${Math.round(proof.hole)} 装不下 ⌀${Math.round(proof.innerDia)}——写了装配关系也一样装不进去`
            : `${labelOf(proof.inner)} 整件埋在 ${labelOf(proof.outer)} 实体里（外件没有孔）——写了装配关系也一样装不进去`,
          hint: proof.hole
            ? `把 ${proof.outer.id} 的孔放大到至少 ⌀${Math.round(proof.innerDia)}，或者把 ${proof.inner.id} 挪到外面。`
              + `「它俩是配合」这件事程序已经认了；这一条说的是**孔太小，塞不进**`
            : `给 ${proof.outer.id} 加 features:[{kind:"bore", dia:${Math.round(proof.innerDia)}}]（外件是实心的）,`
              + `或者把 ${proof.inner.id} 挪到外面。「它俩是配合」程序已经认了；这一条说的是**实心件里开不出空间**`,
        }
      }
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const a = boxes[i]
          const b = boxes[j]
          // 先粗筛：中心距大于两个外接球半径之和就一定分开。
          const reach = Math.hypot(...a.box.h) + Math.hypot(...b.box.h)
          if (distance(a.box.c, b.box.c) > reach) continue
          // 两件都还没建模：这一对**不判**。
          //
          // 它们的 dims 是照着图估出来填的。拿两份估计去算「撞了多少毫米」，
          // 算出来的数是准的（算术没错），但它回答的问题没有对象。
          // 实测 rev71 那块 122 件的板上，218 条问题里 **85 条**两边都是占位件——
          // 这些条目不但没用，还会把真问题挤到看不见的地方。
          //
          // 放在这里（粗筛之后、`obbPenetration` 之前）顺带省掉这笔计算。
          if (provisionalPair(a.part, b.part) === 'both') {
            provisionalPairs += 1
            continue
          }
          // 传零件（不是盒子）：圆盘类要按圆柱判，否则「轴穿过齿轮中心」会报成几十毫米的重叠。
          const depth = obbPenetration(a.part, b.part)
          if (depth === null || depth <= clashTol) continue
          if (allied.has(pairKey(a.part.id, b.part.id))) {
            // 声明过的：不再纠缠「是不是撞了」，但「装不进去」得说。
            const issue = declaredIssue(a.part, b.part, depth, claimOnly.has(pairKey(a.part.id, b.part.id)))
            if (issue) {
              if (issue.code === 'bore') missingBore.push(issue)
              else issues.push(issue)
            }
            continue
          }

          // 轴穿孔：这是机械里最普遍的配合，不是穿模。两个方向都试（谁穿谁都可能）。
          if (fitsThroughHole(a.part, b.part) || fitsThroughHole(b.part, a.part)) continue
          const pair = coaxialPair(a.part, b.part)
          if (pair) {
            // 盘本来就有内孔、只是比轴细 —— 这是「配错了尺寸」，不是「漏了特征」。
            // 两句话让模型做的事完全不同：一个改 dims，一个加 features。别混。
            if (pair.boreTooSmall) {
              missingBore.push({
                code: 'bore',
                level: 'warn',
                parts: [pair.disc.id, pair.shaft.id],
                message: `${labelOf(pair.disc)} 的内孔 ⌀${round2(pair.disc.hole)} 比 ${labelOf(pair.shaft)}（⌀${round2(pair.shaft.extent[0])}）细，套不进去`,
                hint: `把 ${pair.disc.id} 的内孔放到至少 ⌀${round2(pair.shaft.extent[0] + 0.2)}`
                  + `（${pair.disc.shape === 'bearing' ? `bearing 的 dims[1] 就是内孔，现在是 ${round2(pair.disc.hole)}` : '改 hole 或 features 里的 bore'}），`
                  + `或者把轴改细到 ⌀${round2(pair.disc.hole)}`,
              })
              continue
            }
            // 机械上它就是「轮子套在轴上」，缺的是那圈内孔。这比「挪开」更接近真问题。
            //
            // ⚠ 但**只在它真的套正了的时候**这么说。
            //
            // 这条判据（coaxialPair）宽松到「轴心线落在轴的半径圈内 + 1mm」，为的是
            // 容忍真实的配合间隙——⌀30 的轴、⌀30 的孔，摆的时候差个零点几毫米不算错。
            // 可这份宽松**不能**借给「所以它们是同一根轴」那个判断：真板子上四个
            // ⌀50 蜗轮套在 ⌀30 进料套管上，偏心整整 7.00mm。coaxialPair 说「套在轴上」，
            // inferDrive/coaxialGap 说「不在同一根轴」——两句都对，只是问题不同：
            // 前者是「这两件有轴孔关系」，后者是「转速通不通」。
            //
            // 用户读到的是前者，会以为这句提示只差「补个孔」。可补完孔之后它照样
            // 转不起来——偏心 7mm 的齿轮咬不到任何东西。所以偏心超差时，提示要改成
            // 先说**位置**，再说孔。
            const axisA = axisOfPart(pair.disc)
            const axisB = axisOfPart(pair.shaft)
            const delta = [
              pair.shaft.at[0] - pair.disc.at[0],
              pair.shaft.at[1] - pair.disc.at[1],
              pair.shaft.at[2] - pair.disc.at[2],
            ]
            const along = dot3(delta, axisA)
            const offAxis = Math.hypot(
              delta[0] - axisA[0] * along,
              delta[1] - axisA[1] * along,
              delta[2] - axisA[2] * along,
            )
            // 和 coaxialGap 同一档容差：横向偏差超过 min(半径)*12% 就不算套正。
            const R = Math.min(roundOf(pair.disc) ? roundOf(pair.disc).radius : 0, roundOf(pair.shaft) ? roundOf(pair.shaft).radius : 0)
            const slack = Math.max(0.6, R * 0.12)
            const askew = offAxis > slack
            missingBore.push({
              code: 'bore',
              level: 'warn',
              parts: [pair.disc.id, pair.shaft.id],
              message: askew
                ? `${labelOf(pair.disc)} 和 ${labelOf(pair.shaft)} 轴心差了 ${round2(offAxis)} mm，算不上套在轴上`
                : `${labelOf(pair.disc)} 套在 ${labelOf(pair.shaft)} 上，但这件没有内孔`,
              hint: askew
                ? `先把 ${pair.disc.id} 挪到轴上（横向差 ${round2(offAxis)} mm，容差 ${round2(slack)} mm）——`
                  + `光补内孔它还是转不起来，因为偏心这么大咬不到任何东西。挪正之后再看孔`
                : `给 ${pair.disc.id} 加 features:[{kind:"bore", dia:轴径}]（建议 ⌀${Math.round(pair.shaft.extent[0])}）；写了装配关系也消不掉这条——孔是必须加工出来的`,
            })
            continue
          }

          // ---- 两个回转体同心套装：按半径分内外，缺的是外面那件的内孔 --------------
          //
          // 这一段补的是 `coaxialPair` 够不到的那类：盘本身也是 cylinder / rod。
          // 上表（ROTARY）故意不收这些形状，因为它们同时能当轴；可真实板子上
          // 「夹盘 / 联轴器 / 套筒」全是用 cylinder 画的，于是它们套在轴上时
          // 一件都认不出来，37 处全落到下面那条 generic clash 上。
          //
          // 那条 generic 提示是「挪开或焊死」。挪开是错的（轴就该穿过它），
          // 焊死更错（能焊死就不用开孔了）。用户照着做，一套本来对的装配会被拆掉。
          const nest = concentricNesting(a.part, b.part)
          if (nest) {
            const {
              outer, inner, rOuter, rInner,
            } = nest
            const innerDia = rInner * 2
            const existing = holeDiaOf(outer)
            // 外件已经有装得下的孔 = 正常轴孔配合，一条都不报。
            if (existing >= innerDia * 0.9) continue
            const boreAt = round2(innerDia + 0.2)
            missingBore.push({
              code: 'bore',
              level: 'warn',
              parts: [outer.id, inner.id],
              depth: round2(depth),
              message: existing
                ? `${labelOf(outer)} 套在 ${labelOf(inner)} 外面，但它的孔 ⌀${round2(existing)} 装不下 ⌀${round2(innerDia)}——套不进去`
                : `${labelOf(outer)}（⌀${round2(rOuter * 2)}）套在 ${labelOf(inner)}（⌀${round2(innerDia)}）外面，但这件没有内孔`,
              hint: existing
                ? `把 ${outer.id} 的孔放大到至少 ⌀${boreAt}（现在是 ⌀${round2(existing)}）`
                : `给 ${outer.id} 加 features:[{kind:"bore", dia:${boreAt}}]（内孔要 ≥ ⌀${boreAt} 才套得进去）。`
                  + `**别把它挪开**——两件同轴是对的，缺的是外面这件身上的孔`,
            })
            continue
          }

          // ---- 端部插入 + 宿主身上有孔 → 这是「装进去」，不是「撞上了」 ----------
          //
          // 实测真板子最能说明问题的一对：上内支臂（box 40×40×60）与上内轴承座
          // （bearing ⌀60×32），重叠 34mm。参进支臂/轴承座合一的传动单元制造里，
          // 这就是「轴承座压进支臂端头」——但板子没写 insert，几何上只能报穿模。
          //
          // 判据刻意收紧：必须同时满足
          //   1. 重叠贴着较薄件的一端（端部插入，不是从中间捅出来）
          //   2. 较**厚**那件（宿主）身上真的有孔，且孔径装得下插入件的横向尺寸
          // 第二条是关键。只看端部插入会把「轴插进实心板端头」也放过去，
          // 而那是真错——那正是这条检查存在的理由。
          const shape = overlapShape(a.box, b.box, depth)
          if (shape.endAxis !== undefined) {
            const volumeOf = (part) => part.extent[0] * part.extent[1] * part.extent[2]
            // 宿主 = 体积大的那件（被插进去的）；插入件 = 体积小的那件。
            const hostFirst = volumeOf(a.part) >= volumeOf(b.part)
            const host = hostFirst ? a.part : b.part
            const inserted = hostFirst ? b.part : a.part
            const socket = holeDiaOf(host)
            const width = Math.min(inserted.extent[0], inserted.extent[1])
            if (socket > 0 && width <= socket * 1.05) {
              fits.push({
                code: 'fitlike',
                level: 'warn',
                parts: [a.part.id, b.part.id],
                depth: round2(depth),
                message: `${labelOf(inserted)} 插进 ${labelOf(host)} 的 ⌀${round2(socket)} 孔 ${round2(depth)} mm`,
                hint: `几何上是「装进去」。要让它从「待改」里消失，给 ${inserted.id} 写 insert:{host:"${host.id}"}，或者给 ${host.id} 补一个对应的 bore`,
              })
              continue
            }
          }

          // ---- 分区：是「配合」还是「干涉」 -------------------------------------
          //
          // 一块真实装配上几何重叠有三百多处，而其中绝大多数是**该重叠的**：
          // 轴穿过轮孔、销钉穿过销孔、卡簧卡进槽里、座体嵌在支臂里、两件贴面焊在一起。
          // 全按 error 报，摘要就是「穿模 320」——用户看完只会觉得检查器在胡说。
          //
          // 所以按「有没有可能是配合」分为两类：
          //   fitlike  同轴贯穿 / 一件的孔包住另一件 / 贴面接触 —— 报成 warn，且摘要里单列
          //   clash    体积互相侵入且没有可解释的配合 —— 这才是 error
          //
          // 判据刻意保守：**拿不准就报 fitlike**。漏报一处配合的代价是「多看一眼」，
          // 漏报一处干涉的代价是「装不进去才发现」，后者严重得多；反过来把配合报成干涉，
          // 代价是几百条噪音把四条断链埋掉——这一轮修的就是这件事。
          const relation = contactOf(a.part, b.part, depth)
          if (relation === 'fit') {        fits.push({
              code: 'fitlike',
              level: 'warn',
              parts: [a.part.id, b.part.id],
              depth: round2(depth),
              message: `${labelOf(a.part)} 与 ${labelOf(b.part)} 体积重叠 ${round2(depth)} mm`,
              hint: whatFitsHint(a.part, b.part),
            })
            continue
          }

          // ---- 整件埋在另一件里：外件有孔就是配合，没孔才是缺特征 -----------------
          //
          // 这一条针对「刀轮和进料套管同轴、套管整根埋在刀轮里」「轴承座装进支臂」这类：
          // 包围盒上重叠几十毫米，机械上却是配合。真按穿模去挪零件，板子会越改越错。
          const nesting = nestingOf(a.part, b.part)
          if (nesting) {
            const hole = holeDiaOf(nesting.outer)
            const innerDia = Math.min(nesting.inner.extent[0], nesting.inner.extent[1]) || 0
            // 外件的孔装得下内件 = 正常的轴孔配合，一条都不报。
            if (hole >= innerDia * 0.9) continue
            buried.push({
              code: 'buried',
              level: 'warn',
              parts: [nesting.inner.id, nesting.outer.id],
              depth: round2(depth),
              message: hole
                ? `${labelOf(nesting.inner)} 整件埋在 ${labelOf(nesting.outer)} 里，但外件的孔 ⌀${Math.round(hole)} 装不下 ⌀${Math.round(innerDia)}`
                : `${labelOf(nesting.inner)} 整件埋在 ${labelOf(nesting.outer)} 实体里（外件没有孔）`,
              hint: hole
                ? `把 ${nesting.outer.id} 的孔放大到至少 ⌀${Math.round(innerDia)}；写了 press/weld 声明也消不掉这条——孔太小就是塞不进`
                : `给 ${nesting.outer.id} 加 features:[{kind:"bore", dia:${Math.round(innerDia)}}]（实心件里开不出空间；写 weld/press 声明也消不掉这条）`,
            })
            continue
          }

          const overlap = overlapShape(a.box, b.box, depth)
          issues.push({
            code: 'clash',
            level: 'error',
            parts: [a.part.id, b.part.id],
            depth: round2(depth),
            pattern: overlap.kind,
            message: `${labelOf(a.part)} 与 ${labelOf(b.part)} 穿模约 ${round2(depth)} mm`,
            hint: `要么挪开（改 at / place），要么它们本来就该在一起——焊死/一体写 links:[{a:"${a.part.id}", b:"${b.part.id}", kind:"weld"}]，栓接写 kind:"bolt"，压配写 kind:"press"`,
          })
        }
      }

      // ---- 「锥齿轮」写成了 cone -----------------------------------------------
      //
      // 实测这块 164 件的板子：8 个锥齿轮全是 shape:"cone"、dims:[40,27.3,6.4]——
      // 那是一个**实心圆台**，不是齿轮：没有齿、没有内孔、也没有分度圆。
      // 于是三件事同时失效，而检查器一句都没说：
      //
      //   1. cone 不在 SPIN_SHAPES 里  → 这 8 件**永远没有转速**，动画里一动不动
      //   2. 没有齿 → 认不出相交轴传动，4 条锥齿轮传动链在图上就是断的
      //   3. 没有内孔 → 它们套在角轴上，本该报「缺内孔」，可 cone 是「实心圆台」，
      //      连「该有个孔」这句话都说不出口
      //
      // 为什么以前不报：cone 是个**正常形状**（真正的圆台零件是有的，
      // 导套、漏斗、排屑口都用它），所以不能一律把 cone 当错。
      //
      // ⚠ 判据只能是**件名**，不能看几何。
      // 我先试过「dims 前两个数接近就是假圆台」，实测不成立：
      // 同板上的「入口导套」是 60/42 = 0.70，「刀锥齿盘」是 40/27.3 = 0.68——
      // 两个比值几乎一样，分不开真假圆台。几何上看它们都是同一个形状，
      // 唯一的差别是**用户说它是齿轮**。
      //
      // 所以这条检查只说一件事：你写了「齿轮」，几何却是圆台。
      // 名字里带齿、形状是 cone、又**没有 teeth**——三条同时成立才报。
      // 有 teeth 说明用户已经在往齿轮方向走了，那就不该再嚷嚷。
      const GEAR_WORD = /齿轮|锥齿|伞齿|角齿|齿盘|齿圈|bevel|gear/i
      for (const part of parts) {
        if (part.hidden || part.shape !== 'cone') continue
        if (!GEAR_WORD.test(part.label || '')) continue
        if (part.teeth > 0) continue
        const dims = Array.isArray(part.dims) ? part.dims : []
        issues.push({
          code: 'fit',
          level: 'warn',
          parts: [part.id],
          message: `${labelOf(part)} 名字是齿轮，形状却是 cone（实心圆台 ${dims.map(round2).join('×')}）——没有齿、没有内孔，也永远不会转`,
          // ⚠ 这里必须**指名道姓**说清楚三个数各是哪个，否则会被换错。
          //
          // 那条泛指的说法（「dims 改成 [分度圆直径, 齿宽]」）真的把人坑过：
          // 一件 cone 是 dims:[40, 27.3, 6.4] = [底径 40, 顶径 27.3, 高 6.4]，
          // 照着「改成 bevel 写法」把前两个数留下来，得到 [40, 27.3]——
          // 也就是一个 **27.3mm 厚**的锥齿轮，可它原本只有 6.4mm 厚。
          // 厚度翻了四倍，画面看不出来（还是那个盘），检查器却立刻多出 12 处穿模：
          // 锥齿轮咬到了相邻工位的蜗轮和进料套管。第 29 轮在真板子上正是这么错的。
          //
          // 齿宽 = cone 的**第三个**数（高），不是第二个（顶径）。
          hint: `改成 shape:"bevel" 并给 teeth 和 hole（cone 是给真正的圆台件的：导套、漏斗、排屑口）。`
            + `dims 要改成 [分度圆直径, 齿宽]：分度圆直径取 ${dims.length >= 1 ? round2(dims[0]) : '底径'}，`
            + `**齿宽取第三个数是高${dims.length >= 3 ? ` ${round2(dims[2])}` : ''}**——`
            + `现在这三个数是 cone 的 [底径, 顶径, 高]，第二个数（顶径${dims.length >= 2 ? ` ${round2(dims[1])}` : ''}）是圆锥收口，不是厚度`,
        })
      }

      // ---- 角度 ---------------------------------------------------------------
      for (const part of parts) {
        if (part.hidden || part.oblique === true) continue
        if (!AXIAL_SHAPES.includes(part.shape)) continue
        // 轴类零件的轴该落在 X/Y/Z 某一根上。「差一点」和「斜着放」都算错位：
        //   89.7 这种是笔误（本想要 90），20° 这种多半是想让轮子平躺却忘了写 rot:[90,0,0]。
        const axis = axisOfPart(part)
        let best = 0
        let bestIndex = 0
        for (const [index, dir] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]].entries()) {
          const value = Math.abs(dot3(axis, dir))
          if (value > best) {
            best = value
            bestIndex = index
          }
        }
        const off = Math.acos(clamp(best, -1, 1)) * (180 / Math.PI)
        if (off > tiltTol) {
          issues.push({
            code: 'tilt',
            level: off > 15 ? 'warn' : 'warn',
            parts: [part.id],
            // 说清楚「离哪根轴差多少」，模型照着改就有明确目标。
            message: `${labelOf(part)} 的轴比 ${['X', 'Y', 'Z'][bestIndex]} 轴偏了 ${round2(off)}°`,
            hint: `轴类零件通常要正放（0 / 90 的整倍数）；有意斜放就给这件加 oblique:true，检查就不再提它`,
          })
        }
      }

      // ---- 传动副的轴必须平行 ------------------------------------------------
      for (const mech of mechs) {
        const a = parts.find((part) => part.id === mech.a)
        const b = parts.find((part) => part.id === mech.b)
        if (!a || !b) continue
        // 齿条不是圆盘，roundOf 对它返回 null，所以下面按 kind 分开处理时不能一刀切 continue。
        const A = roundOf(a)
        const B = roundOf(b)
        if (!A || !B) {
          // 齿轮齿条这条只需要齿轮的分度圆，齿条那边用分度线，别处照旧跳过。
          if (mech.kind === 'rack') checkRackGap(a, b, issues, roundOf)
          continue
        }
        const dot = Math.abs(dot3(A.axis, B.axis))
        // 蜗杆/锥齿本来就是交错的，不按平行要求。
        // 惰轮同理：张紧轮压在带的**边上**，它的轴和带轮的轴平行，但它和带轮
        // 之间不是「端面对端面」，下面那些按中心距算的判据都不适用。
        const parallelRequired = mech.kind === 'belt' || mech.kind === 'chain' || mech.kind === 'mesh'
        if (parallelRequired && dot < 0.995 && mech.kind !== 'mesh') {
          const off = Math.acos(clamp(dot, -1, 1)) * (180 / Math.PI)
          issues.push({
            code: 'axis',
            level: 'error',
            parts: [mech.a, mech.b],
            message: `${{ belt: '带', chain: '链', mesh: '啮合' }[mech.kind]} ${
              labelOf(a)
            }→${labelOf(b)} 的两轴不平行，差了 ${round2(off)}°`,
            hint: '带/链/啮合都要求两轴平行；两轴相交的是锥齿（bevel）或蜗杆（worm），用对了 kind 就不会报',
          })
        }
        // 惰轮：只查两件事——「它得是个能转的轮」和「两轴得平行」。
        //
        // 为什么不套用下面 belt 那一整段：那段要求「中心距 > 两半径之差」（两轮不能
        // 互相插进去），可惰轮的定义就是**压在带的外侧**，它和相邻带轮的中心距
        // 常常小于半径和，这是正常的。照抄那段会把每一个张紧轮都报成
        // 「两个轮子套在一起」。
        if (mech.kind === 'idler') {
          const SPINNING_IDLER = ['pulley', 'sprocket', 'gear', 'helical', 'herringbone', 'bevel', 'worm', 'ratchet', 'geneva', 'screw']
          const idle = []
          if (!SPINNING_IDLER.includes(a.shape)) idle.push(a)
          if (!SPINNING_IDLER.includes(b.shape)) idle.push(b)
          if (idle.length) {
            issues.push({
              code: 'fit',
              level: 'error',
              parts: [mech.a, mech.b],
              message: `${idle.map((part) => `${labelOf(part)}（${shapeLabel(part.shape)}）`).join('、')} 不是能转的轮，带绕不上去`,
              hint: '惰轮/张紧轮本身必须是带轮、链轮或齿轮；它靠带的摩擦驱动，得能转',
            })
          }
          // 轴要平行：惰轮和被它压着的轮子必须平行，否则带子要拧着走。
          if (dot < 0.995) {
            const off = Math.acos(clamp(dot, -1, 1)) * (180 / Math.PI)
            issues.push({
              code: 'axis',
              level: 'error',
              parts: [mech.a, mech.b],
              message: `惰轮 ${labelOf(a)}→${labelOf(b)} 的两轴不平行，差了 ${round2(off)}°`,
              hint: '惰轮压在带的外侧，它的轴必须和相邻带轮的轴平行，否则带子要拧着走',
            })
          }
        }
        if (mech.kind === 'belt' || mech.kind === 'chain') {
          // 带/链没有固定中心距（想放多远放多远），但两轮**不能互相插进去**：
          // 中心距必须大于两半径之差，否则一盘嵌进另一盘，带子要从实体里穿过去。
          const gap = centerGap(a, b, A.axis)
          const clear = Math.abs(A.radius - B.radius)
          if (gap.planar < clear - 0.5) {
            issues.push({
              code: 'fit',
              level: 'error',
              parts: [mech.a, mech.b],
              message: `${{ belt: '带', chain: '链' }[mech.kind]} ${labelOf(a)}→${labelOf(b)} 的中心距 ${round2(
                gap.planar,
              )} 小于两轮半径差 ${round2(clear)}，两个轮子套在一起了`,
              hint: '带/链的两轮要分开：中心距至少大于两半径之差（大轮在外、小轮在内那样同心是不成立的）',
            })
          }
          // 带/链必须绕在**能转的轮**上。这一条以前没有，而它漏掉的正是最根本的一种错：
          //
          // 实测真板子上 8 条 belt 里有 4 条连的是 `bearing`——「上蜗杆座 前 →
          // 前蜗杆座 前」，那是四个**固定的轴承座**。它们在几何上完全合法
          // （同轴、并排、中心距 107.5mm 远大于半径差 0），于是一条都不报；
          // 可轴承座是焊在机架上的，它不转，皮带绕不上去。
          //
          // 后果比报错严重：spinsOf 顺着这 4 条边推转速，把四个轴承座算成
          // 「被带动的回转件」，`传动副 16 处` 里有 4 处是假的。
          //
          // 判据用形状而不是「有没有 spin」：spin 只有主动件才写，从动轮本来就没有。
          const SPINNING = ['pulley', 'sprocket', 'gear', 'helical', 'herringbone', 'bevel', 'worm', 'ratchet', 'geneva', 'screw']
          const spinning = (part) => SPINNING.includes(part.shape)
          const stuck = []
          if (!spinning(a)) stuck.push(a)
          if (!spinning(b)) stuck.push(b)
          if (stuck.length) {
            issues.push({
              code: 'fit',
              level: 'error',
              parts: [mech.a, mech.b],
              message: `${{ belt: '带', chain: '链' }[mech.kind]} ${labelOf(a)}→${labelOf(b)}：`
                + `${stuck.map((part) => `${labelOf(part)}（${shapeLabel(part.shape)}）`).join('、')}`
                + ' 不是能转的轮，带/链绕不上去',
              hint: `带/链两端都得是带轮/链轮/齿轮这类会转的件。`
                + `${stuck.map((part) => part.id).join('、')} 是固定在机架上的，`
                + `要么把这两条 links 指向真正的轮子（比如同一根轴上的分动轮），要么它们本来就不该用带连——`
                + `如果是「同一个轴上的两个件」，用 kind:"coaxial"`,
            })
          }
        }
        if (mech.kind === 'mesh') {
          const gap = centerGap(a, b, A.axis)
          const want = A.pitch + B.pitch
          const off = Math.abs(gap.planar - want)
          if (off > Math.max(2, want * MESH_GAP_TOL)) {
            issues.push({
              code: 'fit',
              level: 'warn',
              parts: [mech.a, mech.b],
              message: `啮合 ${labelOf(a)}×${labelOf(b)} 的中心距 ${round2(gap.planar)} ≠ 分度圆半径和 ${round2(want)}`,
              hint: '齿轮要真的咬上，中心距必须等于两分度圆半径之和；差得远就会一个咬不进去、一个悬空',
            })
          }
        }
        if (mech.kind === 'rack') {
          checkRackGap(a, b, issues, roundOf)
        }
        if (mech.kind === 'worm') {
          // 蜗轮蜗杆：两轴必须垂直，中心距等于两分度圆半径之和。
          const worm = a.shape === 'worm' ? a : b.shape === 'worm' ? b : null
          if (!worm) continue
          const wheel = worm === a ? b : a
          const WA = roundOf(worm)
          const WB = roundOf(wheel)
          if (!WA || !WB) continue
          const parallel = Math.abs(dot3(WA.axis, WB.axis))
          if (parallel > 0.05) {
            const off = Math.acos(Math.min(1, parallel)) * (180 / Math.PI)
            issues.push({
              code: 'axis',
              level: 'error',
              parts: [mech.a, mech.b],
              message: `蜗轮蜗杆 ${labelOf(worm)}×${labelOf(wheel)} 的两轴不垂直，差了 ${round2(90 - off)}°`,
              hint: '蜗杆和蜗轮是交错轴传动，两轴必须成 90°；把它俩摆成垂直的那一版才是蜗轮蜗杆',
            })
          }
          if (Array.isArray(worm.at) && Array.isArray(wheel.at)) {
            const want = WA.pitch + WB.pitch
            // 中心距 = **两条轴之间**的公垂线距离，不是「到蜗杆轴的垂直距离」。
            //
            // 这里以前写的是 centerGap(worm, wheel, WA.axis).planar，也就是只把 delta
            // 投到垂直于蜗杆轴的方向上，等于假设蜗轮的轴心就落在那个垂足上。可蜗轮是
            // **沿自己的轴**摆开的，它偏出去的那一段被一起算进了距离：实测蜗轮沿自己
            // 的轴各偏 20mm、公垂线距离正好是 32 的时候，planar 给出 37.74，于是报
            // 「37.74 ≠ 32」——一对摆得完全正确的蜗杆副被报成错的。
            //
            // 这和 inferDrive 里那段是同一个量、同一种错。那边上一轮已经改成公垂线，
            // 这里漏了——两个地方算同一个东西，就该只有一个实现。
            const off = commonPerpendicular(worm, wheel, WA.axis, WB.axis)
            if (off !== null && Math.abs(off - want) > Math.max(2, want * MESH_GAP_TOL)) {
              // 「差 7mm」还不够——用户要的是**往哪儿挪多少**。
              //
              // 中心距就是两轴之间那根公垂线的长度，所以要调的位移也在那根线上：
              // 把蜗轮沿公垂线往外挪 |want − off|，中心距就正好等于分度圆半径和。
              //
              // 光说「差 -7」很容易被理解成「蜗杆往外挪 7」——那会把蜗杆从
              // 轴承座和蜗杆肋里拔出来（真板子上那两处是装好的）。
              // 挪**蜗轮**才是对的那一头：它套在刀轴上，沿公垂线平移 7mm 只是
              // 在轴上换个位置，不动任何配合。所以提示里连方向一起给出来。
              const deltaW = want - off
              const nW = crossNorm(WA.axis, WB.axis)
              let directionW = ''
              if (nW && Math.abs(deltaW) > 1e-9) {
                const dW = [wheel.at[0] - worm.at[0], wheel.at[1] - worm.at[1], wheel.at[2] - worm.at[2]]
                const signW = dot3(dW, nW) >= 0 ? 1 : -1
                const stepW = [0, 1, 2].map((axis) => round2(nW[axis] * signW * deltaW))
                directionW = `，把 ${wheel.id} 沿公垂线挪 [${stepW.join(',')}]（中心距 ${round2(off)} → ${round2(want)}）`
              }
              issues.push({
                code: 'fit',
                level: 'warn',
                parts: [mech.a, mech.b],
                message: `蜗轮蜗杆 ${labelOf(worm)}×${labelOf(wheel)} 的中心距 ${round2(off)} ≠ 分度圆半径和 ${round2(want)}（差 ${round2(deltaW)}）`,
                hint: `中心距要等于蜗杆和蜗轮的分度圆半径之和，否则一个悬空一个插进去${directionW}`,
              })
            }
          }
        }
      }

      // ---- 套装的规格对不对得上 ----------------------------------------------
      //
      // mount 已经保证了两轴重合（坐标是算出来的，写错也错不到这来），所以这里要查的是
      // **尺寸**：这件的内孔配不配得上宿主的轴径。查不出来才是真问题——
      // 「⌀20 的齿轮装了根 ⌀35 的轴」这种，几何上看是好的，装起来才知道装不进。
      for (const part of parts) {
        if (!part.mountedOn || part.hidden) continue
        const host = parts.find((item) => item.id === part.mountedOn.host)
        if (!host) {
          issues.push({
            code: 'fit',
            level: 'error',
            parts: [part.id, part.mountedOn.host],
            message: `${labelOf(part)} 声明套在 ${part.mountedOn.host} 上，可宿主不在这块板上`,
            hint: '删宿主时把套在它上面的件一起删掉，或者先改掉 mount',
          })
          continue
        }
        // 谁是「轴」、谁是「轮」——不能假设「套上去的那件」一定带孔。
        //
        // 两种情况都合法，而且很常见：
        //   轮套轴   ⌀60 齿轮的 ⌀20 孔套在 ⌀20 的轴上   → 这件的孔要配宿主的轴径
        //   轴穿孔   ⌀20 的轴穿在轴承/板的内孔里          → 宿主有孔，这根轴是实心的
        // 只看前者会对着后一种报「轴没有内孔」——一根实心轴要内孔才是荒唐的。
        //
        // 判据只看**这一件**：比宿主细就是穿进去的轴，比宿主粗才是套上去的轮。
        // （早先还加了一条「宿主有孔且装得下就跳过」，实测是死代码——比宿主细的那一
        //  件本来就落不到下面两个分支里，那条判断从来没改变过结果，已删。）
        const ownDia = Math.min(part.extent[0], part.extent[1])
        const bore = part.hole || 0
        const shaftDia = Math.min(host.extent[0], host.extent[1])

        if (bore > 0 && bore < shaftDia - 0.05) {
          issues.push({
            code: 'fit',
            level: 'error',
            parts: [part.id, host.id],
            message: `${labelOf(part)} 的内孔 ⌀${round2(bore)} 套不进 ${labelOf(host)} 的轴 ⌀${round2(shaftDia)}`,
            hint: `把 ${part.id} 的孔开到至少 ⌀${Math.round(shaftDia + 0.2)}，或者把 ${host.id} 做细一点`,
          })
        } else if (bore === 0 && ownDia > shaftDia * 1.02) {
          // 比宿主粗却不开孔 = 实心盘硬套在轴上，装不进去。
          // 反过来（比宿主细）是轴穿轮，本来就不需要这一件开孔。
          issues.push({
            code: 'bore',
            level: 'warn',
            parts: [part.id, host.id],
            message: `${labelOf(part)} 套在 ${labelOf(host)} 上，但这件没有内孔`,
            hint: `给 ${part.id} 加 features:[{kind:"bore", dia:${Math.round(shaftDia)}}]（轴是 ⌀${round2(shaftDia)}）`,
          })
        }
      }

      // ---- 轴没有伸到孔里 ----------------------------------------------------
      //
      // 「一根轴穿过两块支板的孔」是装配里最常见的结构，而它错起来最安静：
      // 轴太短、孔对得正正的、几何上什么都不撞——板子上看上去一切正常，
      // 只有画出来才发现轴根本没有到第二块板，那边的孔是空的。
      //
      // 判据：某个带孔的件，孔心线**与一根轴共线**、孔径也够，可轴的实体够不到那个孔。
      // 三条同时成立才报，避免把「随手开的一个孔」也当成「本来要穿轴的」。
      //
      // ⚠ 「带孔的件」必须**只算需要被轴穿过去的**，不能见到孔就查。
      //
      // 这里踩过一个很贵的坑：给板上 28 个轮子补上内孔之后，errors 从 179 跳到 217,
      // 多出来 38 条全是这条判据报的：
      //   「上刀轮 的孔 ⌀30 对着 上隔套，但轴只到 13mm 外，没伸进去」
      //   「上进料盘 A 的孔 ⌀34 对着 上夹盘 内，但轴只到 1.5mm 外，没伸进去」
      //
      // 这些「轴」是刀轴、夹盘、隔套——它们**和轮子并排装在刀轴上**，不是要穿过
      // 轮子去够另一头。轮子的内孔是让**刀轴**穿过去的，不是让一根摆在旁边的
      // 夹盘伸进去。判据把「同轴的另一个回转件」当成了「本该穿过去的轴」。
      //
      // 修法不是放宽容差，是分清两类孔：
      //   · 被轴穿过去的（支板、轴承座、法兰）—— 孔的两头是**空的**，轴要贯通；
      //   · 套在轴上的（齿轮、带轮、蜗轮、卡簧）—— 孔是自己的轴线，轴从里面过去，
      //     但有效长度由轮子外径定，不指望谁「伸进来」。
      // 判据用形状：盘状回转件（齿轮/带轮/链轮/蜗轮/卡簧/轴承）的孔属于第二类。
      const MOUNTED_ON_SHAFT = ['gear', 'helical', 'herringbone', 'bevel', 'sprocket', 'pulley', 'ratchet', 'geneva', 'cam', 'torus', 'bearing']
      for (const part of parts) {
        if (part.hidden) continue
        // 只有「轴类」才谈得上伸不伸得到：盘状的、块状的没有这个长度问题。
        //
        // `pin` 也在这里。它以前漏了，而漏得很具体：写 `shape:"cylinder"` +
        // 名字里带「销」的件，normalize 会把它升格成 `pin`（紧固件词表里的
        // 该有的行为），于是「销轴穿过两块支板的孔」这个最典型的场景
        // 在 reach 判据里凭空消失——轴太短、够不到第二个孔，一条都不报。
        const shaftLike = part.shape === 'cylinder' || part.shape === 'rod' || part.shape === 'screw'
          || part.shape === 'worm' || part.shape === 'pin'
        if (!shaftLike) continue
        const axis = axisOfPart(part)
        const half = part.extent[2] / 2
        const ends = [
          [part.at[0] - axis[0] * half, part.at[1] - axis[1] * half, part.at[2] - axis[2] * half],
          [part.at[0] + axis[0] * half, part.at[1] + axis[1] * half, part.at[2] + axis[2] * half],
        ]
        const ownDia = Math.min(part.extent[0], part.extent[1])
        for (const other of parts) {
          if (other === part || other.hidden) continue
          // 盘状回转件的内孔是「套在轴上」，不是等着谁穿进来。
          if (MOUNTED_ON_SHAFT.includes(other.shape)) continue
          // 已经声明过套在它上面的件不算——那是套装关系，长度由它自己的 dims 定。
          if (other.mount && other.mount.hostId === part.id) continue
          for (const hole of holesOf(other)) {
            // 孔径要装得下这根轴，否则本来就不是给它的孔。
            if (ownDia > hole.radius * 2 * 1.05) continue
            const delta = [part.at[0] - hole.c[0], part.at[1] - hole.c[1], part.at[2] - hole.c[2]]
            const along = dot3(delta, hole.axis)
            const perp = Math.hypot(
              delta[0] - hole.axis[0] * along,
              delta[1] - hole.axis[1] * along,
              delta[2] - hole.axis[2] * along,
            )
            // 必须真的同轴：偏心超过孔半径就说明这个孔不是给这根轴的。
            if (perp > hole.radius) continue
            // 轴的轴向要和孔的轴向平行，否则「同轴」是巧合。
            const parallel = dot3(axis, hole.axis)
            if (Math.abs(parallel) < 0.995) continue
            // 环状件（卡簧/挡圈）的孔是环心，不是通道——见 holesOf 里的 ring 标记。
            if (hole.ring) continue
            // `reach` = 最近的轴端到孔心的三维距离，只给**消息**用。能走到这里说明
            // 偏心 ≤ 孔半径，所以它基本就是「沿轴还差多少」（真板子：23mm）。
            const reach = ends.reduce((best, end) => Math.min(best, distance(end, hole.c)), Infinity)
            const centerGap = distance(part.at, hole.c)
            // 轴心已经越过孔 = 够得到；否则看最近的轴端离孔心还有多远。
            const spanEnds = ends.map((end) => dot3([end[0] - hole.c[0], end[1] - hole.c[1], end[2] - hole.c[2]], hole.axis))
            const covered = Math.min(...spanEnds) <= 0 && Math.max(...spanEnds) >= 0
            if (covered) continue
            // 孔在轴的延长线上，但轴够不到它。
            if (centerGap <= half) continue // 孔心在轴身范围内，那是够的
            // ---- 建议的长度：把 `covered` 这个不等式反过来解 -------------------------
            //
            // `spanEnds` 两项是 `A ∓ half·parallel`（A = 轴心→孔心 在孔轴上的投影），
            // 所以 `covered` ⇔ |A| ≤ half·|parallel|。半长的下限就是 `need`，
            // 换到 dims[1] 是 `2 × need`，留 1mm 余量别正好卡在孔口。
            //
            // 以前写的是 `centerGap + half`：中心距（轴心→孔心，155.5）加半长（132.5）= 288。
            // 两者的基准一个是「轴心到孔心」、一个是「轴心到轴端」，加起来没有几何意义。
            // 真板子上照着改：轴端到 62.5+144=206.5，孔心 218，还差 11.5mm，检查器原样再报一遍。
            //
            // 轴以 `at` 为中心，加长是**两头各伸一半**：孔在 +端 外还是 −端 外，加长都够得到，
            // 不按正反两侧给不同建议。只想伸一头的话，用 `move` 把 `at` 朝孔挪。
            const need = Math.abs(dot3([part.at[0] - hole.c[0], part.at[1] - hole.c[1], part.at[2] - hole.c[2]], hole.axis)) / Math.abs(parallel)
            const longer = Math.ceil(2 * need + 1)
            // 挪多少：任一方沿轴向朝对方挪 `shift`，孔心就落进轴端 1mm。
            const shift = Math.ceil(need - half + 1)
            issues.push({
              code: 'reach',
              level: 'error',
              parts: [part.id, other.id],
              message: `${labelOf(other)} 的孔 ⌀${round2(hole.radius * 2)} 对着 ${labelOf(part)}，但轴端离孔心还有 ${round2(reach)}mm，没伸进去`,
              hint: `把 ${part.id} 的 dims[1] 加长到至少 ${longer}mm（现在是 ${round2(part.dims[1])}），或者把 ${other.id} 沿轴向朝 ${part.id} 挪 ${shift}mm`
                + `——轴以 at 为中心，加长是两头各伸一半；只想伸一头就改 ${part.id} 的 at`,
            })
          }
        }
      }

      // ---- 该贴的贴住了没有 --------------------------------------------------
      for (const part of parts) {
        if (!part.placedOn) continue
        const host = parts.find((item) => item.id === part.placedOn.host)
        if (!host) {
          issues.push({
            code: 'fit',
            level: 'error',
            parts: [part.id, part.placedOn.host],
            message: `${labelOf(part)} 声明贴在 ${part.placedOn.host} 上，可宿主不在这块板上`,
          })
          continue
        }
        const own = faceWorld(part, faceKey(part.placedOn.own) || '')
        const target = faceWorld(host, faceKey(part.placedOn.face) || '')
        if (!own || !target) continue
        // 落位是算出来的，所以「面中心对不对」几乎必然成立——真正会错的是有人在上一版
        // 之后手改了 at。偏移是有意给的（at 沿宿主面内挪），所以要减掉它再比。
        const offset = Array.isArray(part.place.at) ? part.place.at : [0, 0]
        const gapSpec = finiteNumber(part.place.gap) ? part.place.gap : 0
        const want = [
          target.c[0] + target.u[0] * offset[0] + target.v[0] * offset[1] + target.n[0] * gapSpec,
          target.c[1] + target.u[1] * offset[0] + target.v[1] * offset[1] + target.n[1] * gapSpec,
          target.c[2] + target.u[2] * offset[0] + target.v[2] * offset[1] + target.n[2] * gapSpec,
        ]
        const gap = distance(own.c, want)
        if (gap > 1) {
          issues.push({
            code: 'fit',
            level: 'error',
            parts: [part.id, host.id],
            message: `${labelOf(part)} 的${part.placedOn.own}面没落在 ${labelOf(host)} 的${part.placedOn.face}面上，差了 ${round2(gap)} mm`,
            hint: '落位是算出来的：别同时写死 at，at 会把它顶掉；确实要挪就写在 place.at 里',
          })
        }
        const dot = dot3(own.n, target.n)
        if (dot > -0.995) {
          const off = Math.acos(clamp(-dot, -1, 1)) * (180 / Math.PI)
          // 「转不过去」这件事，模型最常见的错法是去改 rot——可这一件已经按用户给的
          // rot 摆好了，问题是**用哪个面去贴**。所以这里要把「该写 mine:"哪个面"」算出来：
          // 在零件的六个面里挑一个法线与宿主面最反平行的，那就是该写的那一个。
          let bestFace = ''
          let bestDot = -2
          for (const key of Object.keys(FACE_DEFS)) {
            const face = faceWorld(part, key)
            if (!face) continue
            const value = -dot3(face.n, target.n) // 越接近 +1 越是「正好朝住」
            if (value > bestDot) {
              bestDot = value
              bestFace = key
            }
          }
          issues.push({
            code: 'fit',
            level: 'warn',
            parts: [part.id, host.id],
            message: `${labelOf(part)} 与 ${labelOf(host)} 的两个面不平行，夹角 ${round2(off)}°`,
            hint: bestFace && bestDot > 0.995
              ? `这一件转了 ${JSON.stringify(part.rot || [0, 0, 0])} 之后，贴 ${host.id} 的面已经不是${part.placedOn.own}了——写 place:{on:"${host.id}/${part.placedOn.face}", mine:"${bestFace}"}，或者干脆不写 mine 让它自己转`
              : '贴面要求两面互相朝住；零件已经转了的时候，用 place.mine 指定拿哪个面去贴',
          })
        }
      }

      // ---- 传动链的转速与转向 ------------------------------------------------
      // 传动比不是一句「i 1.5」的注释：给了 spin 之后每一件的转速、转向都由它算出来。
      // 一个件被两条路带动、算出来不同的转速 = 过约束（多半是齿数配错或链路重复声明）。
      const drive = spinsOf(board)
      for (const loop of drive.loops) {
        issues.push({
          code: 'drive',
          level: 'error',
          parts: loop.parts,
          message: loop.message,
          hint: '同一条传动链从两头算过来必须一致；齿数/直径比配错，或者同一对零件被声明了两次不同关系的传动副',
        })
      }

      // ---- 传动盘认出来了却咬不上 ---------------------------------------------
      // 「看着是蜗杆副、中心距却不对」比「什么都不是」严重：它一定是个摆错的零件，
      // 而且因为摆错，整条链在这一点断开——电机转，后面全不动。
      for (const suspect of inferDrive(board).suspects || []) {
        // 「沿公垂线挪 7mm」听着像指令，其实还差最关键的一半：**往哪边**。
        // 公垂线是一条直线，两个方向都能让中心距变大 7mm，挪反了就是把两个轮子
        // 从「咬不上」变成「撞进去」。真板子上 4 对蜗杆副全部差 -7mm，
        // 而四对的方向各不相同（看上/前/下/后怎么摆）——只说「挪 7mm」
        // 等于让模型自己再做一遍向量运算，那正是这个插件要消灭的事。
        //
        // 所以这里直接把**位移向量**算出来。公垂线方向取「蜗杆指向蜗轮」的那一侧，
        // 这样向量本身带着符号，模型照着加到 at 上就是对的。
        // 挪谁也有讲究：挪从动轮（第 2 件）——它通常套在轴上，沿公垂线平移不破坏配合；
        // 挪主动件（蜗杆）会把它从轴承座和肋板里拔出来。
        const target = parts.find((part) => part.id === suspect.parts[1])
        let move = null
        if (target && Array.isArray(target.at) && suspect.axisA && suspect.axisB) {
          const n = crossNorm(suspect.axisA, suspect.axisB)
          const from = parts.find((part) => part.id === suspect.parts[0])
          if (n && from && Array.isArray(from.at)) {
            const delta = [
              target.at[0] - from.at[0],
              target.at[1] - from.at[1],
              target.at[2] - from.at[2],
            ]
            const sign = dot3(delta, n) >= 0 ? 1 : -1
            // ⚠ `off` 是**带符号**的（distance − want），不是「差多少」的绝对值。
            // 所以沿公垂线要走的是 `-off`，不是 `want - off`。
            // 这里写成 want - off 的后果很具体：真板子上 off = −7、want = 32，
            // want − off 算成 39——把「差 7mm」放大成「挪 39mm」，
            // 照着改的话蜗轮会被推到机架外面去，而提示看上去还带着精确的坐标。
            //
            // 更糟的是**测试也可能抓不到**：挪 39mm 会把中心距推到 32mm 以外，
            // 于是嫌疑判据（只在靠近 32 时才认）失效、这条错**根本不再被报出来**，
            // 一个「没有 issue」的假通过。所以断言必须验证**真实几何**，
            // 不能只断言「没有 issue」。
            const step = -suspect.off * sign
            move = [0, 1, 2].map((axis) => round2(n[axis] * step))
          }
        }
        issues.push({
          code: 'mesh',
          level: 'error',
          parts: suspect.parts,
          message: suspect.message,
          hint: move
            ? `把 ${suspect.parts[1]} 沿两轴公垂线挪 ${round2(Math.abs(suspect.off))}mm：`
              + `at 从 ${JSON.stringify(target.at.map(round2))} 改成 `
              + `${JSON.stringify(target.at.map((value, axis) => round2(value + move[axis])))}（中心距就到 ${round2(suspect.want)}mm）`
              + `。挪从动轮不破坏它和轴的配合；挪主动件会把它从轴承座里拔出来`
            : `把 ${suspect.parts[1]} 沿两轴公垂线挪 ${round2(Math.abs(suspect.off))}mm，写到中心距 ${suspect.want}mm；差这一点点，链就是断的`,
        })
      }

      // ---- 传动链断在这儿 -----------------------------------------------------
      //
      // 上面那条只看「认出来了但摆错了」。还有一种更安静的断：**什么都没认出来**。
      // 电机转、四个刀轮一动不动，而检查器一条错都不报——因为每一件单独看都摆得
      // 规规矩矩。实测那块板子正是如此：四条带把动力送到电机那一边，四个分动轮
      // 套在四根蜗杆上，可**这两组之间没有任何一件东西接起来**。
      // 画面上的表现是「电机在转、刀盘不转」，文字上一个字都没有。
      //
      // 按**连通块**报，不按「离谁最近」：最近邻会给出一对几何上毫无关系的零件
      // （实测把 ⌀44 的带轮和 55mm 外的分动轮配成一对），照着提示补一条带只会更乱。
      // 一块板上有几组就该报几条，不是每个件报一条。
      const driveSeeds = new Set(drive.seeds || [])
      if (driveSeeds.size) {
        // 主动件的名字：seeds 里第一个写了 spin 的那件。驱动链从它长出去。
        const seedPart = parts.find((part) => driveSeeds.has(part.id))
        const seedName = seedPart ? labelOf(seedPart) : '主动件'
        const spinEdges = rotationLinksOf(board)
        const parentOf = new Map()
        const findRoot = (id) => {
          let root = id
          while (parentOf.has(root) && parentOf.get(root) !== root) root = parentOf.get(root)
          return root
        }
        const join = (x, y) => {
          if (!parentOf.has(x)) parentOf.set(x, x)
          if (!parentOf.has(y)) parentOf.set(y, y)
          const a = findRoot(x)
          const b = findRoot(y)
          if (a !== b) parentOf.set(a, b)
        }
        for (const part of parts) if (!parentOf.has(part.id)) parentOf.set(part.id, part.id)
        for (const edge of spinEdges) join(edge.a, edge.b)

        const rootOfSeed = new Set([...driveSeeds].map((id) => findRoot(id)))
        const groups = new Map()
        for (const part of parts) {
          if (part.hidden) continue
          if (!SPIN_SHAPES.includes(part.shape)) continue
          const root = findRoot(part.id)
          if (rootOfSeed.has(root)) continue
          if (!groups.has(root)) groups.set(root, [])
          groups.get(root).push(part)
        }
        for (const members of groups.values()) {
          // 只有「真该转的」才值得报：单独一颗垫圈没接上不是设计问题。
          const named = members.filter((part) => Array.isArray(part.at) && roundOf(part))
          if (!named.length) continue
          const names = named.slice(0, 4).map((part) => labelOf(part)).join('、')
          const more = named.length > 4 ? ` 等 ${named.length} 件` : ''
          issues.push({
            code: 'drive',
            level: 'warn',
            parts: named.map((part) => part.id),
            message: `${names}${more} 这一组跟主动件（${seedName}）之间没有任何传动副，电机转它们不转`,
            hint: '两组之间缺一条带/链或一根同轴的轴：links 里补一条，或者把某个带轮和某个分动轮摆到同轴/同一中心距上',
          })
        }
      }

      // ---- 紧固件对位：螺丝孔有没有对应的螺丝 --------------------------------
      //
      // 「完整的装配点位」不只是把螺孔画出来。画了 M6 的孔却一颗 M6 都没拧上去，
      // 那张图在装配意义上还是空的——而这恰恰是最容易被略过的一步：
      // 螺孔是 features（一行代码），螺丝是一个新零件（要尺寸、要位置、要朝向）。
      //
      // 判据用**公称直径对得上 + 同轴 + 端面在某一边**，缺一不可：
      //   只比直径会把「M8 拧进 M6 的孔」当成配上了（差 2mm，肉眼看不出来）；
      //   只比位置会放过「直径对、方向反着插」的那一种。
      const fasteners = parts.filter((part) => part.shape === 'bolt' || part.shape === 'nut' || part.shape === 'washer')
      const tapped = []
      for (const part of parts) {
        if (part.hidden) continue
        for (const feature of part.features || []) {
          if (feature.kind !== 'tap') continue
          tapped.push({ part, feature, nominal: tapNominalOf(feature) })
        }
      }
      if (tapped.length) {
        const used = new Set()
        const unfilled = []
        for (const hole of tapped) {
          const world = portWorld(hole.part, {
            id: hole.feature.id,
            p: [hole.feature.at[0], hole.feature.at[1], hole.part.extent[2] / 2],
            n: [0, 0, 1],
          })
          let best = null
          for (const bolt of fasteners) {
            if (bolt.shape !== 'bolt') continue
            const tightened = bolt.dia || (bolt.dims && bolt.dims[0]) || 0
            // 公称直径要对得上：M6 的孔配 M6 的螺钉，不是「差不多」。
            if (Math.abs(tightened - hole.nominal) > 0.01) continue
            const d = [bolt.at[0] - world.p[0], bolt.at[1] - world.p[1], bolt.at[2] - world.p[2]]
            const along = dot3(d, world.n)
            const perp = Math.hypot(d[0] - world.n[0] * along, d[1] - world.n[1] * along, d[2] - world.n[2] * along)
            // 偏心量不超过半个孔径，才算「穿在这个孔里」。
            if (perp > Math.max(1, hole.nominal / 2)) continue
            const gap = Math.abs(perp)
            if (!best || gap < best.gap) best = { bolt, gap, along }
          }
          if (best) used.add(best.bolt.id)
          else unfilled.push(hole)
        }

        if (unfilled.length) {
          const sample = unfilled
            .slice(0, 3)
            .map((hole) => `${hole.part.id}/${hole.feature.id}(${hole.feature.spec || `⌀${round2(hole.nominal)}`})`)
            .join('、')
          issues.push({
            code: 'fasten',
            level: 'warn',
            parts: unfilled.map((hole) => hole.part.id),
            message: `${unfilled.length} 个螺丝孔还没装螺钉：${sample}${unfilled.length > 3 ? ' …' : ''}`,
            hint: `补 bolt 零件，dims:[公称直径,夹紧厚度+旋入深度,头高]，用 place 贴到孔的所在面上，让杆穿过孔心；同一处也可以配 nut / washer`,
          })
        }
      }

      // ---- 紧固件规格要对得上 ------------------------------------------------
      //
      // 螺栓、螺母、垫圈是**同一套标准**里的三个零件，规格必须一致：
      // 一颗 M6 配一个 M8 的螺母，现实里拧不上去。
      //
      // 这里以前什么都不查，后果实测过：
      //   M6 螺钉 + M8 螺母 → **0 error、0 clash**，屏幕上看不出任何问题。
      //   M8 螺钉 + M6 螺母 → 只报一句「n1 整件埋在 b1 实体里（外件没有孔）」——
      //     那句话字面上没错，可它把原因说反了：不是「螺母没有孔」，
      //     是「孔比螺钉细」。用户照着那句话去改，会去给螺母加孔，而孔本来就有。
      //
      // 判据用**公称直径**（M6 = 6），不是底孔、不是对边宽：
      //   nut.hole 现在是 normalize 按 spec 定的公称值（M6 → 6）；
      //   washer.hole 是它的内孔；bolt.dims[0] 是螺纹大径。
      // 三者相等才算配套，否则报出来并指名该换成多少。
      {
        const byIdLocal = new Map(parts.map((part) => [part.id, part]))
        const specOf = (part) => {
          if (part.shape === 'bolt') return { size: finiteNumber(part.dims[0]) ? part.dims[0] : 0, label: '螺钉', key: 'dims[0]' }
          if (part.shape === 'nut') return { size: finiteNumber(part.hole) ? part.hole : 0, label: '螺母', key: 'hole' }
          if (part.shape === 'washer') return { size: finiteNumber(part.hole) ? part.hole : 0, label: '垫圈', key: 'hole' }
          return null
        }
        const bolts = parts.filter((part) => part.shape === 'bolt')
        for (const bolt of bolts) {
          const boltSize = specOf(bolt).size
          if (!(boltSize > 0)) continue
          for (const other of parts) {
            if (other.id === bolt.id) continue
            if (other.shape !== 'nut' && other.shape !== 'washer') continue
            const info = specOf(other)
            if (!(info.size > 0)) continue
            // 只查**装在一起**的：两件的轴心线距离在两倍大径以内，才算同一处紧固。
            // 不然一块板上 40 颗 M6 会去和 40 个 M8 螺母逐对报警，噪音淹没真问题。
            const delta = [other.at[0] - bolt.at[0], other.at[1] - bolt.at[1], other.at[2] - bolt.at[2]]
            const dist = Math.hypot(delta[0], delta[1], delta[2])
            if (dist > boltSize * 3) continue
            // 螺母比螺钉细 = 拧不进去（硬伤）；粗一点点是间隙配合，允许（垫圈内孔就是 6.4）。
            const tooTight = info.size < boltSize - 0.05
            // 螺母比螺钉粗得多 = 配错规格（M6 配 M8：差了一个档，晃得装不上）。
            const tooLoose = other.shape === 'nut' && info.size > boltSize + 1.2
            if (!tooTight && !tooLoose) continue
            issues.push({
              code: 'fit',
              level: 'error',
              parts: [bolt.id, other.id],
              message: tooTight
                ? `${labelOf(bolt)}（M${round2(boltSize)}）配的${info.label} ${labelOf(other)} 只有 ⌀${round2(info.size)}，拧不进去`
                : `${labelOf(bolt)}（M${round2(boltSize)}）配的${info.label} ${labelOf(other)} 是 ⌀${round2(info.size)}，规格差了一个档`,
              hint: `同一处紧固件的规格必须一致：写 spec:"M${round2(boltSize)}" 让它按标准算尺寸，`
                + `比手填 dims 可靠——M${round2(boltSize)} 的${info.label}该是`
                + (other.shape === 'nut'
                  ? ` 对边 ${round2(metricDimsOf('nut', boltSize).dims[0])}/厚 ${round2(metricDimsOf('nut', boltSize).dims[1])}`
                  : ` ⌀${round2(metricDimsOf('washer', boltSize).dims[0])}/⌀${round2(metricDimsOf('washer', boltSize).dims[1])}`),
            })
          }
        }
        void byIdLocal
      }

      // ---- 螺钉和它插的那个孔，粗细得对得上 ------------------------------------
      //
      // 上一节查的是「螺钉配螺母/垫圈」。这一节查**螺钉配孔**——那是另一回事。
      //
      // 以前这里什么都没有，后果实测过：
      //   一颗 M6 用 place:{on:"plate/h0"} 插进 ⌀14 的孔 → **0 error**。
      //   屏幕上看不见（杆在孔里，没有重叠体积），穿模检查也看不见
      //   （fitsThroughHole 只要求「比孔细」，细当然就穿过去了）——
      //   可现实里 ⌀6 的杆在 ⌀14 的孔里根本拧不住，一推就掉出来。
      //   「细就穿得过去」是几何上对的、装配上是错的。
      //
      // 判据用**配合**的眼光看：过孔留 0.2–0.4mm 间隙，螺孔按公称，
      // 所以孔比杆大一点是对的、也是必须的；大出一个档（M6 掉进 ⌀9 以上）就是配错了。
      {
        const holesLoose = []
        for (const bolt of parts) {
          if (bolt.shape !== 'bolt') continue
          const ref = bolt.placedInHole
          if (!ref) continue
          const host = parts.find((part) => part.id === ref.host)
          if (!host) continue
          const hole = holeById(host, ref.hole)
          // holeById 给的是**特征**（dia），不是 holesOf 的那种（radius）——两者别混。
          const boreDia = hole && finiteNumber(hole.dia) ? hole.dia : 0
          if (!(boreDia > 0)) continue
          const thread = finiteNumber(bolt.dims[0]) ? bolt.dims[0] : 0
          if (!(thread > 0)) continue
          // 孔径减杆径：≤0 是过盈（另一节/穿模管），0–2.5mm 是正常配合（含过孔间隙），
          // 超过就是「这颗螺钉太细，这个孔是给更粗的家伙留的」。
          const slack = boreDia - thread
          if (slack <= 2.5) continue
          holesLoose.push({ bolt, host, hole, thread, slack, boreDia })
        }
        for (const item of holesLoose) {
          issues.push({
            code: 'fit',
            level: 'error',
            parts: [item.bolt.id, item.host.id],
            message: `${labelOf(item.bolt)}（M${round2(item.thread)}）插在 ${labelOf(item.host)} 的 ⌀${round2(item.boreDia)} 孔里，差 ${round2(item.slack)} mm——拧不住`,
            hint: `过孔一般只比螺纹大 0.2–0.4mm（M${round2(item.thread)} 的过孔 ⌀${round2(item.thread + 0.3)}）。`
              + `要么把这个孔的 dia 改成 ⌀${round2(item.thread + 0.3)}，要么把螺钉换成 M${round2(item.boreDia - 0.3)}；`
              + `如果这个孔本来就不是给它用的，改用别的孔 id。`,
          })
        }
      }

      // ---- 汇总与排序 ---------------------------------------------------------
      //
      // 排序这件事比多查一类问题更重要。真实板子上穿模几百条，断链四条；
      // 按发现顺序排，前 400 条全是穿模，那 4 条要翻到底才看得到——
      // 而用户和模型真正要先知道的恰恰是「这条链为什么不动」。
      //
      // 顺序的依据是「改起来值不值」：
      //   error 且属于传动链路的（mesh / drive / axis）—— 一条就能让整机不转，先看
      //   error 其它（clash / fit）—— 装错了，但通常只影响局部
      //   warn（bore / buried）—— 缺特征，补一条 features 就好
      // 同类内部按「影响大小」排：穿模按深度从深到浅（深的一定要先处理），
      // 其余按零件在板上的顺序（保持稳定，同一版板每次报同一个顺序）。
      const CHAIN_CODES = new Set(['mesh', 'drive', 'axis'])
      const LEVEL_RANK = { error: 0, warn: 1, info: 2 }
      const order = new Map(parts.map((part, index) => [part.id, index]))
      const rankOf = (issue) => {
        if (issue.level === 'error' && CHAIN_CODES.has(issue.code)) return 0
        if (issue.level === 'error') return 1
        if (issue.level === 'warn') return 2
        return 3
      }
      const firstIndex = (issue) => {
        const ids = Array.isArray(issue.parts) ? issue.parts : []
        let best = Number.MAX_SAFE_INTEGER
        for (const id of ids) {
          const index = order.get(id)
          if (index !== undefined && index < best) best = index
        }
        return best
      }
      // ---- 同一个轮子上的多根同轴件，只报一条 ---------------------------------
      //
      // 一根刀轴上串着七八件：刀轴 ⌀15、进料套管 ⌀30、夹盘 ⌀34、隔套 ⌀21……
      // 一个 ⌀95 的进料盘套在这根轴上，缺孔的提示就**各报一条**：
      //
      //   上进料盘 B 套在 上刀轴（⌀15）上，但这件没有内孔
      //   上进料盘 B 套在 上进料套管（⌀30）上，但这件没有内孔
      //   上进料盘 B 套在 上夹盘 内（⌀34）上，但这件没有内孔
      //   上进料盘 B 套在 上隔套（⌀21）上，但这件没有内孔
      //
      // 同一件零件、同一个动作，说了四遍。真板子上 28 个缺孔件一共吐出 52 条——
      // 「这类共 52 处」看着像有 52 个问题，实际只有 28 处。
      //
      // 危险的地方在这里：**孔该开多大，不是取最小那根，是取最大那根**。
      // 四根轴件的直径是 15/30/34/21，孔必须 ≥ ⌀34，否则夹盘还是套不进去。
      // 逐条报的时候用户照着第一条（⌀15）改，改完还剩三条没解决；
      // 按最大那根合并成一条，改一次就全对了。
      //
      // 合并的键是「缺孔的件 id」。同一个件可以有多个不同的宿主，
      // 但它们对孔的要求是**取并集**——孔只有一个，得让最粗那根过得去。
      {
        const merged = new Map()
        for (const issue of missingBore) {
          const discId = issue.parts[0]
          const shaftId = issue.parts[1]
          const shaft = parts.find((part) => part.id === shaftId)
          const shaftDia = shaft ? Math.min(shaft.extent[0], shaft.extent[1]) : 0
          const prev = merged.get(discId)
          if (!prev) {
            merged.set(discId, { issue, shaftIds: [shaftId], shaftDia })
            continue
          }
          prev.shaftIds.push(shaftId)
          // 取最大那根：孔得让最粗的过得去。
          if (shaftDia > prev.shaftDia) {
            prev.shaftDia = shaftDia
            // 换掉代表，但保留已经攒下的 shafts —— 下面统一重写提示。
            prev.issue = issue
          }
        }
        const next = []
        for (const entry of merged.values()) {
          const { issue, shaftIds, shaftDia } = entry
          if (shaftIds.length <= 1) {
            next.push(issue)
            continue
          }
          // 偏心那一类的提示必须原样保留——它说的是位置，不是孔。
          // 两个原因不同（一个偏了、一个缺孔），不能糊成一条。
          if (/轴心差了/.test(issue.message)) {
            next.push(issue)
            continue
          }
          const disc = parts.find((part) => part.id === issue.parts[0])
          const gauges = shaftIds.map((id) => {
            const shaft = parts.find((part) => part.id === id)
            return { id, label: shaft ? labelOf(shaft) : id, dia: shaft ? Math.min(shaft.extent[0], shaft.extent[1]) : 0 }
          })
          const names = gauges.map((g) => `${g.label}（⌀${round2(g.dia)}）`)
          const thinnest = Math.min(...gauges.map((g) => g.dia))
          // 「照最细的改还是套不进去」这句话只在**确实有更细的**时候才有意义。
          // 一开始写死了「四根里最细」，可合并进来的常常只有两根——同一段文字
          // 换个件就自相矛盾。数字全部现算。
          const warning = thinnest < shaftDia - 0.01
            ? `（现在这几根里最细的只有 ⌀${round2(thinnest)}，照它开还是套不进去）`
            : ''
          next.push({
            code: 'bore',
            level: 'warn',
            // parts[0] 仍然是缺孔的那件，宿主只留最粗那根——下游按 parts 找件时不会落空。
            parts: [issue.parts[0], issue.parts[1]],
            message: `${labelOf(disc)} 套在 ${shaftIds.length} 件同轴件上（${names.join('、')}），但这件没有内孔`,
            hint: `给 ${disc.id} 加 features:[{kind:"bore", dia:轴径}]，孔径取**最粗那根** ⌀${round2(shaftDia)}${warning}`,
            // 这几条本来是同一次「补特征」，标出来让摘要能把它们算成一处。
            mergedShades: shaftIds.slice(),
          })
        }
        missingBore.length = 0
        missingBore.push(...next)
      }

      const all = missingBore.concat(buried, fits, issues)
      // 「这一条里有一件还没建模」——如实标出来，不改变判据本身。
      //
      // 为什么要标而不是直接丢：真件压在一个**估出来的**罩子上，这句话仍然
      // 值得听（罩子早晚要按真尺寸让开），但读者得知道这个数有一半是估的。
      // 实测 rev71 上 83 条是这种「一边未建模」，跟纯实件之间的 50 条混在一起时，
      // 没人分得清哪条要动手、哪条等模型细化完就自己消失了。
      const byId = new Map(parts.map((part) => [part.id, part]))
      for (const issue of all) {
        if (!Array.isArray(issue.parts)) continue
        const marked = issue.parts.map((id) => byId.get(id)).filter(Boolean)
        const names = marked.filter((part) => isPlaceholder(part)).map((part) => part.id)
        if (names.length) {
          issue.provisional = names
          issue.level = issue.level === 'error' ? 'warn' : issue.level
        }
      }
      all.sort((x, y) => {
        const rank = rankOf(x) - rankOf(y)
        if (rank !== 0) return rank
        // 穿模按深度：深的是真问题，浅的常常是刚好蹭到。
        const dx = finiteNumber(x.depth) ? x.depth : 0
        const dy = finiteNumber(y.depth) ? y.depth : 0
        if (dx !== dy) return dy - dx
        return firstIndex(x) - firstIndex(y)
      })
      const tally = (code) => all.filter((issue) => issue.code === code).length
      const counts = {
        parts: parts.length,
        bore: tally('bore'),
        buried: tally('buried'),
        fitlike: tally('fitlike'),
        clash: tally('clash'),
        tilt: tally('tilt'),
        axis: tally('axis'),
        fit: tally('fit'),
        drive: tally('drive'),
        mesh: tally('mesh'),
        // 画了螺丝孔却还没装螺钉：不是错，是「还没装完」，摘要里单独一行。
        fasten: tally('fasten'),
        // 要改的总数：warn 级里有几条是「补个特征」而不是「挪零件」，
        // 摘要里分开报，用户才知道这版是「装歪了」还是「还没细化」。
        errors: all.filter((issue) => issue.level === 'error').length,
        // 上一段那个「一边未建模」的标记：这几条是**在估计的几何上量的**。
        provisional: all.filter((issue) => issue.provisional).length,
        // 两边都未建模、因此整对没判的零件对数。
        unjudged: provisionalPairs,
      }
      return { ok: true, counts, issues: all, families: familiesOf(all, new Map(parts.map((part) => [part.id, part]))) }
    }

    /**
     * 把重复的穿模归成「族」，并给出一条**可以直接抄进 links 的 batch 声明**。
     *
     * 为什么这一步值得做：实测这块 164 件的四刀分瓣机有 177 处穿模，
     * 但它们只来自几十类重复的搭配——四重对称（上/前/下/后）把同一个设计意图
     * 在几何上放大了 4 倍（有时 8 倍、16 倍）。
     * 「内支臂压进内轴承座」是一条设计意图，不是 4 条各自的错误。
     *
     * 一条一条说，用户要处理 177 件事，而且下一版挪一个件、这 177 条全变；
     * 归成族以后是可数的几十件事，其中一部分可以**一句话声明掉**：
     *
     *   { batch:true, a:"*内支臂", b:"*内轴承座", kind:"press", sameStation:true }
     *
     * ⚠ 归族和**建议**是两件事，必须分开做，而且口径一严一松：
     *
     *   归族   纯展示用，可以宽：名字去工位前缀 + 形状一样就归一族。
     *          归错了只影响「这几条排在一起」，不影响任何检查结论。
     *
     *   建议   会给出一条会**关掉检查**的声明，必须严。
     *          这里的要求是：这一族里**每一处**都得像「真装在一起」——
     *          深度够（不是蹭到），件名去掉工位后**完全一致**（不是「差不多」），
     *          而且两个形状的组合在物理上讲得通（轴配盘、座配臂）。
     *          任何一处不满足，这一族就**不给建议**，只作为「重复 N 次」呈现。
     *
     * 为什么建议必须这么严：一块板子上 211 个族、其中 200 个都能「一句话消掉」，
     * 那不是声明做得好，那是**把检查器关掉了**。实测照着全部建议写下去，
     * 177 处穿模 → 0，听着完美，其实是连「刀轴穿过蜗轮」这种真错也一起放过了。
     * 能安全消掉的是**少数几类结构性重叠**，其余该由人去挪零件。
     */
    const SOCKET = ['bearing', 'sleeve', 'yoke', 'bracket']
    const SHAFTY = ['cylinder', 'rod', 'shaft']
    const ROUND = ['gear', 'helical', 'herringbone', 'pulley', 'sprocket', 'worm', 'bevel', 'cone', 'ratchet', 'geneva']
    /** 「这两个形状装在一起正常吗」。只列真的常见的组合；表外一律不给建议。 */
    const fitsPhysically = (shapeA, shapeB) => {
      const pair = [shapeA, shapeB].sort().join('|')
      const set = (x, y) => [x, y].sort().join('|')
      // 座/套 ⟷ 轴类、座/套 ⟷ 轮盘、座 ⟷ 结构件
      for (const socket of SOCKET) {
        for (const other of [...SHAFTY, ...ROUND, 'box', 'bearing', 'sleeve', ...SOCKET]) {
          if (socket === other && socket !== 'bearing') continue
          if (pair === set(socket, other)) return true
        }
      }
      // 轴类 ⟷ 轮盘
      for (const shaft of SHAFTY) {
        for (const disc of [...ROUND, 'bearing', 'sleeve', ...SHAFTY]) {
          if (pair === set(shaft, disc)) return true
        }
      }
      // 结构 ⟷ 结构
      if (pair === set('box', 'box')) return true
      return false
    }
    // 要转 / 要穿过的件：它们和别的件重叠，从来不是「焊在一起」。
    const MOVING = new Set([...ROUND, ...SHAFTY, 'cam', 'rack'])
    // 声明的 kind 按形状定：两件都是固定结构 → 焊死/一体 weld；有一边是轴/轮/套 → 压配 press。
    // 以前一律写 press——让「肋板焊在门架梁上」声明成压配，是在给模型一个说谎的模板。
    const PRESSISH = new Set([...ROUND, ...SHAFTY, 'sleeve'])
    const jointKind = (shapeA, shapeB) => (PRESSISH.has(shapeA) || PRESSISH.has(shapeB) ? 'press' : 'weld')
    /**
     * 一侧件名里**最长的那段公共子串**，再按首尾锚成通配模式。
     *
     * 以前的模式是 `*${strip 后的族名}`。strip 为了归族会把方位词剥掉
     * （「A 角肋板 前上」→「肋板」），可真件名的方位**既在头也在尾**：`*肋板`
     * 配不上任何一个真名，于是 6 个族、16 处实实在在的机架焊接搭接全被
     * 「配不上任何一件」拒掉——而它们正是最该一句话声明掉的那一类。
     *
     * 改成从**真件名**里取公共段：「A 角肋板 前上 / D 角肋板 前下」→「角肋板 前」→ `*角肋板 前*`；
     * 「A 角轴承座 前 / D 角轴承座 前」→「角轴承座 前」→ `*角轴承座 前`（不带尾星，
     * 才不会把「内轴承座 前」也扫进来）。首尾能锚就锚——**宁可漏配不可错配**。
     */
    function patternFor(labels) {
      // 没名字（测试板上不少件不写 label）就写不出模式——交给「件名不规整」去拒。
      if (!labels.length) return ''
      let core = labels[0]
      for (const label of labels.slice(1)) {
        let best = ''
        for (let i = 0; i < core.length; i += 1) {
          for (let j = 0; j < label.length; j += 1) {
            let k = 0
            while (i + k < core.length && j + k < label.length && core[i + k] === label[j + k]) k += 1
            if (k > best.length) best = core.slice(i, i + k)
          }
        }
        core = best
        if (!core) break
      }
      core = core.trim()
      if (!core) return ''
      const head = labels.every((label) => label.startsWith(core)) ? '' : '*'
      const tail = labels.every((label) => label.endsWith(core)) ? '' : '*'
      return `${head}${core}${tail}`
    }

    function familiesOf(issues, byId) {
      // ⚠ 这里**不能**复用 stationOf。
      //
      // 两者要的是相反的东西：
      //   stationOf  判「是不是同一个工位」。机架梁横跨整台机器，它不属于任何工位
      //              （见上面 FRAME_WORDS 那段），所以它返回 ''。
      //   strip      判「哪两件是同一类」。机架的料是按位置起名的——「上方纵梁 内」
      //              和「下方纵梁 内」是同一根梁的上下两份，「前门架 上梁」和
      //              「后门架 上梁」也一样。**前缀在这里是要去掉的那部分**。
      //
      // 一度让 strip 跟着 stationOf 走，结果机架族全散成了单件族：
      // 「上方纵梁 内 × 前门架 上梁」「上方纵梁 内 × 后门架 上梁」…… 一共 41 处
      // 搭接，每一处都因为「只出现 1 次，写成一条规则反而更难读」被拒。
      // 而它们本来是一条 `*方纵梁 内 × *门架 上梁` 就能说清的事。
      const strip = (label) => {
        const raw = typeof label === 'string' ? label : ''
        // 剥掉**方位词**：上/前/下/后、A角/B角/C角/D角。
        //
        // 方位既可能在前也可能在后：「上内支臂」是前缀，「A 角肋板 前上」是
        // 「A角 + 前上」。只剥一层的话，「A 角肋板 前上」和「D 角肋板 后下」
        // 会落进四个不同的族，每族只有 1 处，然后全被「只出现 1 次」拒掉。
        //
        // ⚠ 但这里只剥**方位**，不能顺手把「角」也当成方位剥掉。
        // 「A 角肋板」里的「角」是零件名的一部分（角上的肋板），剥掉就成了
        // 「肋板」——而板子上根本没有任何一件叫「肋板」，于是生成的
        // `*肋板` 一对都配不上，点的「接受」换来一句 warning 和零变化。
        // 实测就是这么来的：7 条建议，7 条全废。
        //
        // 所以方位词表里只有真正的方位字，且**逐字带着空白**去匹配原件名。
        const HEAD = ['A角', 'B角', 'C角', 'D角', '上', '前', '下', '后']
        const TAIL = ['前上', '前下', '后上', '后下']
        let text = raw.trim()
        // 前：A 角 / 上 / 前 …
        for (let guard = 0; guard < 4; guard += 1) {
          const packed = text.replace(/\s+/g, '')
          const head = HEAD.find((p) => packed.startsWith(p) && packed.length > p.length)
          if (!head) break
          let i = 0
          let eaten = 0
          while (i < text.length && eaten < head.length) {
            if (!/\s/.test(text[i])) eaten += 1
            i += 1
          }
          text = text.slice(i).trim()
        }
        // 后：前上 / 后下 …（整块一起剥，别把「前」和「上」分别剥两次把字吃掉）
        for (let guard = 0; guard < 4; guard += 1) {
          const packed = text.replace(/\s+/g, '')
          const tail = TAIL.find((p) => packed.endsWith(p) && packed.length > p.length)
          if (!tail) break
          let i = text.length - 1
          let eaten = 0
          while (i >= 0 && eaten < tail.length) {
            if (!/\s/.test(text[i])) eaten += 1
            i -= 1
          }
          text = text.slice(0, i + 1).trim()
        }
        return text || raw
      }
      const buckets = new Map()
      for (const issue of issues) {
        if (issue.code !== 'clash' && issue.code !== 'fitlike' && issue.code !== 'buried') continue
        const ids = Array.isArray(issue.parts) ? issue.parts : []
        if (ids.length !== 2) continue
        const pa = byId.get(ids[0])
        const pb = byId.get(ids[1])
        if (!pa || !pb) continue
        const left = { id: pa.id, shape: pa.shape, name: strip(pa.label), station: stationOf(pa.label) }
        const right = { id: pb.id, shape: pb.shape, name: strip(pb.label), station: stationOf(pb.label) }
        // 方向归一：族不分左右，{支臂, 轴承座} 和 {轴承座, 支臂} 是同一族。
        const [first, second] = `${left.shape}\u0000${left.name}` <= `${right.shape}\u0000${right.name}`
          ? [left, right]
          : [right, left]
        const key = `${first.shape}:${first.name}\u0000${second.shape}:${second.name}`
        if (!buckets.has(key)) buckets.set(key, { key, a: first, b: second, pairs: [] })
        buckets.get(key).pairs.push({ aId: first.id, bId: second.id, issue })
      }

      // ---- 合族：把「同一设计意图、只是另一侧按位置起名」的细族并成粗族 -------------
      //
      // 真板子上「内支臂 × 门架 上梁」「内支臂 × 门架 下梁」「内支臂 × 门架 前撑」
      // 「内支臂 × 门架 后撑」——四处 27mm 的支臂↔梁搭接，就因为梁按位置起名
      // 被切成 4 个「只出现 1 次」的族，一条建议都给不出；加上外支臂、搭扣、铰链，
      // 一共 16 处本该一句话声明掉的焊接/安装关系全被这条规则误杀。
      //
      // 并族判据只有一种形状：两侧形状各自相同，一侧的族名**完全一致**，另一侧的
      // 族名只在**空白边界**之后分岔（「门架 上梁 / 门架 下梁」→「门架」，
      // 「搭扣 1 / 搭扣 2」→「搭扣」）。「蜗杆座 前 / 蜗杆肋 前」在词中间分岔，不并——
      // 那是两种件，并成一个「内轴承座 × 蜗杆」的族名是在说假话。
      const variantCore = (x, y) => {
        // 公共前缀之后分岔：分岔点的前一个字符是空白（「门架 |上梁」），或者短名就是前缀本身。
        let head = 0
        while (head < x.length && head < y.length && x[head] === y[head]) head += 1
        if (head === x.length || head === y.length || (head > 0 && /\s/.test(x[head - 1]))) {
          const core = x.slice(0, head).trim()
          if (core.length >= 2) return core
        }
        // 公共后缀之前分岔：后缀的前一个字符是空白（「…| 轴承座」），同理。
        let tail = 0
        while (tail < x.length && tail < y.length && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail += 1
        if (tail === x.length || tail === y.length || /\s/.test(x[x.length - tail - 1])) {
          const core = x.slice(x.length - tail).trim()
          if (core.length >= 2) return core
        }
        return ''
      }
      const coarse = []
      for (const fine of buckets.values()) {
        const hit = coarse.find((cand) => cand.a.shape === fine.a.shape && cand.b.shape === fine.b.shape
          && ((cand.a.name === fine.a.name && variantCore(cand.b.name, fine.b.name))
            || (cand.b.name === fine.b.name && variantCore(cand.a.name, fine.a.name)))) || null
        if (!hit) {
          coarse.push({ a: { shape: fine.a.shape, name: fine.a.name }, b: { shape: fine.b.shape, name: fine.b.name }, pairs: [...fine.pairs] })
          continue
        }
        if (hit.a.name === fine.a.name) hit.b = { shape: hit.b.shape, name: variantCore(hit.b.name, fine.b.name) }
        else hit.a = { shape: hit.a.shape, name: variantCore(hit.a.name, fine.a.name) }
        hit.pairs.push(...fine.pairs)
      }
      for (const bucket of coarse) {
        bucket.key = `${bucket.a.shape}:${bucket.a.name}\u0000${bucket.b.shape}:${bucket.b.name}`
        bucket.issues = bucket.pairs.map((pair) => pair.issue)
      }

      const out = []
      for (const bucket of coarse) {
        const depths = bucket.issues.map((issue) => (finiteNumber(issue.depth) ? issue.depth : 0))
        const stations = new Set()
        for (const issue of bucket.issues) {
          for (const id of issue.parts) {
            const part = byId.get(id)
            const station = part ? stationOf(part.label) : ''
            if (station) stations.add(station)
          }
        }
        const minDepth = Math.min(...depths, Infinity)
        const maxDepth = Math.max(...depths, 0)
        const codes = [...new Set(bucket.issues.map((issue) => issue.code))]
        // ---- 能不能给一条建议：逐条核对，任何一条不过就不给 ---------------------
        //
        // 只给 clash 的族出建议。fitlike 本来就是「判成配合了」，不需要声明；
        // buried 是「装不进去」的硬证据，拿声明去盖它是错的，必须留着让人看见。
        const reasons = []
        if (!codes.includes('clash') || codes.includes('buried')) reasons.push('这一族里有「装不进去」的硬证据')
        if (bucket.issues.length < 2) reasons.push('只出现 1 次，写成一条规则反而更难读')
        if (!bucket.a.name || !bucket.b.name) reasons.push('件名不规整，通配符写不准')
        if (!fitsPhysically(bucket.a.shape, bucket.b.shape)) {
          // 说清楚「为什么不在表里」：真板子上被这条拒掉的族，绝大多数一边是要转/要穿的件
          // （刀轮 × 门架梁、刀轴 × 蜗轮、肋板 × 角轴）——那不是焊在一起，是缺孔或挡路。
          // 以前只说「不在表里」，模型看完只知道「不能声明」，不知道该干什么。
          const moving = [bucket.a.shape, bucket.b.shape].filter((shape) => MOVING.has(shape))
          reasons.push(
            `形状组合 ${bucket.a.shape} × ${bucket.b.shape} 不在「装在一起本来就该重叠」的表里`
            + (moving.length
              ? `——${moving.join(' / ')} 是要转或要穿的件，它和别的件重叠不是焊在一起：该开孔的开孔（features:[{kind:"bore", dia:…}]），否则挪开`
              : ''),
          )
        }
        // 轴类 ⟷ 轮盘/座套：表里有，但**得同轴**才算套装。轴横着穿过轮子的侧面
        // 不是压配，是撞上了——以前照样给一条 press 建议，用户点了「接受」就把一处
        // 真穿模声明成了配合。
        if (reasons.length === 0) {
          // 只管天生同轴的（轮盘、轴承、套、轴）；叉架/角码托的是轴端，本来就不要求同轴。
          const shaftSide = SHAFTY.includes(bucket.a.shape) ? 'a' : SHAFTY.includes(bucket.b.shape) ? 'b' : null
          const other = shaftSide === 'a' ? bucket.b.shape : shaftSide === 'b' ? bucket.a.shape : null
          // 轴 ⟷ 轴 也在这张表里（销插进空心轴），可两根轴**交叉**着撞上不是压配——
          // 真板子上「刀轴 × 角轴 A/B/C/D」11mm，以前照样给一条 press 建议。
          if (shaftSide && [...ROUND, 'bearing', 'sleeve', ...SHAFTY].includes(other)) {
            const offAxis = bucket.issues.some((issue) => {
              const pa = byId.get(issue.parts[0])
              const pb = byId.get(issue.parts[1])
              if (!pa || !pb) return true
              const A = axisOfPart(pa)
              const B = axisOfPart(pb)
              if (Math.abs(dot3(A, B)) < 0.995) return true
              const d = [pb.at[0] - pa.at[0], pb.at[1] - pa.at[1], pb.at[2] - pa.at[2]]
              const along = dot3(d, A)
              const perp = Math.hypot(d[0] - A[0] * along, d[1] - A[1] * along, d[2] - A[2] * along)
              const discR = Math.min(pa.extent[0], pa.extent[1], pb.extent[0], pb.extent[1]) / 2
              return perp > discR
            })
            if (offAxis) {
              reasons.push(SHAFTY.includes(other)
                ? '两根轴交叉着撞上了——这是布置冲突，不是配合：得挪开，或者中间加联轴器'
                : '轴和轮不同轴——重叠不是套装，是撞上了：该挪到同轴再 mount，或者挪开')
            }
          }
        }
        // 深度门槛：蹭到 1~2mm 是草图误差，几十毫米是真重叠。声明只适合后者——
        // 前者真该做的是把位置调准，用声明盖掉等于把一个「位置没摆对」永久封存。
        if (!(minDepth >= 5)) reasons.push(`有的一处只重叠 ${round2(minDepth)} mm，更像位置没摆准，该挪而不是声明`)
        // 同工位：这一族的每一处都发生在同一工位内部？（上↔上、前↔前）
        // 跨工位的重叠几乎都是「A 工位的件戳到了 B 工位的件」，那不是配合。
        const crossed = bucket.issues.find((issue) => {
          const sa = stationOf((byId.get(issue.parts[0]) || {}).label)
          const sb = stationOf((byId.get(issue.parts[1]) || {}).label)
          return sa && sb && sa !== sb
        })
        if (crossed) {
          // 真板子上被这条拒掉的是「上内支臂 × 前蜗杆肋 前」这类：相邻两个工位的固定件
          // 在角上互相插进去 10~24mm，推不开（推到间隙要飞出 74mm）。这不是一条 batch
          // 能替人决定的：一体就逐对声明，装错就挪——批量规则不猜设计意图。
          const la = byId.get(crossed.parts[0])
          const lb = byId.get(crossed.parts[1])
          reasons.push(
            `族里有跨工位的重叠（${labelOf(la)} 是 ${stationOf(la.label)} 工位、${labelOf(lb)} 是 ${stationOf(lb.label)} 工位），更像装错位置；`
            + `若两件本来就是一体的机架，就逐对写 links:[{a:"${la.id}", b:"${lb.id}", kind:"weld"}]，别用 batch 一刀切`,
          )
        }
        // 这一族里有没有机架构件？有的话别加 sameStation。
        //
        // 机架梁横跨整台机器，stationOf 对它返回 ''（见那个函数的注释）。
        // 而同一工位那条限制写的是 `sa !== sb` —— '' 和任何工位都不相等，
        // 于是只要一边是梁，**每一对都会被过滤掉**：一条 batch 明明展开了 4 对，
        // 声明却一对都不生效，而 `warnings` 里只留一句「一对都没配上」。
        //
        // 实测：机架搭接的 12 条建议全部这么失效——点了「接受」却一点变化都没有，
        // 比不给建议更糟。梁和梁、梁和肋本来就是**跨工位**焊在一起的，
        // 这里要的恰恰是「不限工位」。
        const hasFrame = bucket.issues.some((issue) => issue.parts.some((id) => {
          const part = byId.get(id)
          return part && FRAME_WORDS.test(typeof part.label === 'string' ? part.label : '')
        }))
        // 生成的模式得**真的能配上件**。
        //
        // 建议是一条会被直接写进 links 的规则，而它的两边是从族名拼出来的
        // `*名字`。族名是 `strip()` 的产物——它为了归族会剥掉方位词，
        // 剥多了就会造出一个板上不存在的名字（「A 角肋板」→「肋板」）。
        // 那样生成的规则一条都配不上：用户点了「接受」，得到一句
        // 「一对都没配上」，穿模一动不动。**给一条不生效的建议，比不给更糟。**
        //
        // 所以临出建议前用真的件名验一遍，配不上就不给，并说清楚为什么。
        //
        // ⚠ 要按**这一件在这一族里是哪一侧**取名字（细族建好的 aId/bId），不能假定 parts[0] 是 a。
        // 族键是排序过的，和 issue.parts 的先后没有关系；拿错边就会去比一个不相干的件名。
        const namesFor = (side) => [...new Set(bucket.pairs.map((pair) => {
          const pick = byId.get(side === 'a' ? pair.aId : pair.bId)
          return pick && typeof pick.label === 'string' ? pick.label : ''
        }).filter(Boolean))]
        const patternHits = (pattern, names) => {
          const re = new RegExp(`^${pattern.split('*').map((chunk) => chunk.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
          return names.filter((name) => re.test(name)).length
        }
        const patternA = patternFor(namesFor('a'))
        const patternB = patternFor(namesFor('b'))
        if (!reasons.length && (!patternA || !patternB || !patternHits(patternA, namesFor('a')) || !patternHits(patternB, namesFor('b')))) {
          reasons.push(
            `族名「${bucket.a.name}」「${bucket.b.name}」的件名里找不出一段共同的字，通配符写不准——`
            + `这条规则写下去不会生效，所以不给`,
          )
        }
        const suggest = reasons.length
          ? null
          : {
              batch: true,
              a: patternA,
              b: patternB,
              kind: jointKind(bucket.a.shape, bucket.b.shape),
              // 有梁时不限工位；纯工位内的族仍然按同工位限定，别放宽。
              sameStation: !hasFrame,
            }
        out.push({
          key: bucket.key,
          a: { shape: bucket.a.shape, name: bucket.a.name },
          b: { shape: bucket.b.shape, name: bucket.b.name },
          count: bucket.issues.length,
          codes,
          stations: [...stations].sort(),
          minDepth: round2(minDepth),
          maxDepth: round2(maxDepth),
          parts: [...new Set(bucket.issues.flatMap((issue) => issue.parts))],
          suggest,
          // 不给建议时说清楚为什么——否则用户只会看到「这一族没建议」，
          // 然后自己去写一条更松的规则，比原来更糟。
          why: reasons,
        })
      }
      out.sort((x, y) => y.count - x.count || y.maxDepth - x.maxDepth)
      return out
    }

    /**
     * 接头报告：显式接头 + 自动认出来的（同轴且贴得很近）。
     * 未接的端口会带上「最近的那个」，这就是下一版要补的东西。
     */
    function linkReport(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const entries = []
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index]
        for (const port of part.ports || []) {
          const world = portWorld(part, port)
          entries.push({
            ref: `${part.id}/${port.id}`,
            partIndex: index,
            partId: part.id,
            label: part.label,
            kind: port.kind,
            dia: port.dia || 0,
            p: world.p,
            n: world.n,
          })
        }
      }
      const taken = new Set()
      const links = []

      const push = (a, b, kind, auto) => {
        const gap = distance(a.p, b.p)
        const dot = a.n[0] * b.n[0] + a.n[1] * b.n[1] + a.n[2] * b.n[2]
        links.push({ a: a.ref, b: b.ref, kind, auto, gap: round2(gap), aligned: Math.abs(dot) >= ALIGN_DOT, dot: round2(dot) })
        taken.add(a.ref)
        taken.add(b.ref)
      }

      // 镶套 → 宿主孔：几何上必然同心，直接算一处压配接头，不靠距离阈值。
      for (const part of parts) {
        if (!part.insert) continue
        const host = parts.find((item) => item.id === part.insert.host)
        if (!host) continue
        const a = entries.find((entry) => entry.ref === `${host.id}/${part.insert.feature}`)
        const b = entries.find((entry) => entry.partId === part.id)
        if (a && b && !taken.has(a.ref) && !taken.has(b.ref)) push(a, b, 'press', true)
      }

      // 套装 → 宿主轴：这两件是**声明过的**装配关系，等于已经接上了。
      //
      // 但不给它编一条「接头」。端口是零件的两个**端面**，而套在轴中段的一个齿轮，
      // 两个端面离轴的两头各有上百毫米——按几何去配，配出来的是「gear1/e0≈shaft/e0 间152」，
      // 那不是一条装配关系，是把两个不相干的端面硬凑成一对。真正的关系已经写在零件行上
      // （「套 shaft 偏-110mm」），这里只做一件事：把这些端口标成**已经交代过**，
      // 别让它们掉进「未接：」——未接的意思是「有地方没接」，不是「这零件还有两个端面」。
      for (const part of parts) {
        if (!part.mount || !part.mount.hostId) continue
        const host = parts.find((item) => item.id === part.mount.hostId)
        if (!host) continue
        const mine = entries.filter((entry) => entry.partId === part.id)
        const theirs = entries.filter((entry) => entry.partId === host.id)
        // 两边都还在「未接」里才算数：宿主如果已经用真接头连了别人，别去动它。
        if (!mine.some((entry) => !taken.has(entry.ref)) || !theirs.some((entry) => !taken.has(entry.ref))) continue
        for (const entry of mine) taken.add(entry.ref)
        for (const entry of theirs) taken.add(entry.ref)
      }

      for (const link of Array.isArray(board.links) ? board.links : []) {
        // 一条 link 的 a/b 有两种写法：
        //   端口引用 "p1/f0" —— 直接对到那一个端口
        //   零件 id  "p1"    —— 声明的是**两件之间**的关系，端点取那件身上
        //                       最合适的端口（写了 aPort 就用它，否则取离对方最近的）
        // 第二种是新的（以前只有端口写法，而盒/轴/轴承的端口是自动生成的，
        // 于是真板子上根本写不出一条装配关系——见 normalize 里那段注释）。
        const endOf = (ref, portId, otherRef) => {
          if (typeof ref !== 'string' || !ref) return null
          if (ref.includes('/')) return entries.find((entry) => entry.ref === ref) || null
          const mine = entries.filter((entry) => entry.partId === ref)
          if (!mine.length) return null
          if (typeof portId === 'string' && portId) {
            const named = mine.find((entry) => entry.ref === `${ref}/${portId}`)
            if (named) return named
          }
          // 没点名端口：挑离对方最近的那个端口，这样「未接」里显示的是真实的那一头。
          const other = entries.find((entry) => entry.partId === otherRef) || null
          if (!other) return mine[0]
          let best = mine[0]
          let bestGap = Infinity
          for (const entry of mine) {
            const gap = distance(entry.p, other.p)
            if (gap < bestGap) {
              bestGap = gap
              best = entry
            }
          }
          return best
        }
        const a = endOf(link.a, link.aPort, link.b)
        const b = endOf(link.b, link.bPort, link.a)
        if (!a || !b || a.ref === b.ref) continue
        if (taken.has(a.ref) || taken.has(b.ref)) continue
        push(a, b, link.kind || 'bolt', false)
      }

      // 自动配对：只认「同轴且几乎贴住」，按间隙从小到大贪心。
      const pairs = []
      for (let i = 0; i < entries.length; i += 1) {
        for (let j = i + 1; j < entries.length; j += 1) {
          const a = entries[i]
          const b = entries[j]
          if (a.partIndex === b.partIndex) continue
          if (taken.has(a.ref) || taken.has(b.ref)) continue
          const dot = a.n[0] * b.n[0] + a.n[1] * b.n[1] + a.n[2] * b.n[2]
          if (Math.abs(dot) < ALIGN_DOT) continue
          const snap = Math.max(2.5, Math.min(6, Math.min(a.dia || 6, b.dia || 6) * 0.6))
          const gap = distance(a.p, b.p)
          if (gap > snap) continue
          pairs.push({ a, b, gap })
        }
      }
      pairs.sort((left, right) => left.gap - right.gap)
      for (const pair of pairs) {
        if (taken.has(pair.a.ref) || taken.has(pair.b.ref)) continue
        push(pair.a, pair.b, 'auto', true)
      }

      const open = []
      for (const entry of entries) {
        if (taken.has(entry.ref)) continue
        let nearest = null
        for (const other of entries) {
          if (other.partIndex === entry.partIndex || taken.has(other.ref)) continue
          const gap = distance(entry.p, other.p)
          if (!nearest || gap < nearest.gap) {
            const dot = entry.n[0] * other.n[0] + entry.n[1] * other.n[1] + entry.n[2] * other.n[2]
            nearest = { ref: other.ref, gap: round2(gap), aligned: Math.abs(dot) >= ALIGN_DOT }
          }
        }
        open.push({
          ref: entry.ref,
          partId: entry.partId,
          label: entry.label,
          kind: entry.kind,
          dia: entry.dia,
          at: entry.p.map(round2),
          nearest,
        })
      }

      return { links, open, total: entries.length, connected: taken.size }
    }

    // ---------------------------------------------------------------------------
    // 网格
    // ---------------------------------------------------------------------------

    function createMesh() {
      const verts = []
      const faces = []
      const addPoint = (point) => {
        verts.push(point)
        return verts.length - 1
      }
      const addLoop = (points) => points.map(addPoint)
      const addFace = (v, holes, inner) => {
        const face = holes && holes.length ? { v, holes } : { v }
        if (inner) face.inner = true
        faces.push(face)
        return face
      }
      return { verts, faces, addPoint, addLoop, addFace }
    }

    function circleLoop(cx, cy, cz, radius, segments) {
      const points = []
      for (let index = 0; index < segments; index += 1) {
        const angle = (index / segments) * Math.PI * 2
        points.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius, cz])
      }
      return points
    }

    /** 绕 Z 轴的回转体：profile = [[半径, z], …]，支持首尾半径为 0 的尖点。 */
    function lathe(profile, segments, capBottom, capTop) {
      const verts = []
      const rings = []
      for (const [radius, z] of profile) {
        if (radius <= 1e-9) {
          rings.push({ pole: verts.length })
          verts.push([0, 0, z])
          continue
        }
        const ring = []
        for (let index = 0; index < segments; index += 1) {
          const angle = (index / segments) * Math.PI * 2
          ring.push(verts.length)
          verts.push([Math.cos(angle) * radius, Math.sin(angle) * radius, z])
        }
        rings.push({ ring })
      }

      const faces = []
      for (let index = 0; index + 1 < rings.length; index += 1) {
        const lower = rings[index]
        const upper = rings[index + 1]
        for (let segment = 0; segment < segments; segment += 1) {
          const next = (segment + 1) % segments
          let indices
          if (lower.pole !== undefined && upper.pole !== undefined) continue
          if (lower.pole !== undefined) {
            indices = [lower.pole, upper.ring[segment], upper.ring[next]]
          } else if (upper.pole !== undefined) {
            indices = [lower.ring[segment], lower.ring[next], upper.pole]
          } else {
            indices = [lower.ring[segment], lower.ring[next], upper.ring[next], upper.ring[segment]]
          }
          faces.push({ v: indices })
        }
      }

      if (capBottom && rings[0] && rings[0].ring) {
        faces.push({ v: rings[0].ring.slice().reverse() })
      }
      if (capTop && rings[rings.length - 1] && rings[rings.length - 1].ring) {
        faces.push({ v: rings[rings.length - 1].ring.slice() })
      }
      return { verts, faces }
    }

    function torusMesh(outer, tube) {
      const major = Math.max((outer - tube) / 2, 0.5)
      const minor = tube / 2
      const verts = []
      for (let i = 0; i < TORUS_MAJOR; i += 1) {
        const u = (i / TORUS_MAJOR) * Math.PI * 2
        for (let j = 0; j < TORUS_MINOR; j += 1) {
          const v = (j / TORUS_MINOR) * Math.PI * 2
          verts.push([
            (major + minor * Math.cos(v)) * Math.cos(u),
            (major + minor * Math.cos(v)) * Math.sin(u),
            minor * Math.sin(v),
          ])
        }
      }
      const faces = []
      for (let i = 0; i < TORUS_MAJOR; i += 1) {
        for (let j = 0; j < TORUS_MINOR; j += 1) {
          const i1 = (i + 1) % TORUS_MAJOR
          const j1 = (j + 1) % TORUS_MINOR
          faces.push({ v: [i * TORUS_MINOR + j, i1 * TORUS_MINOR + j, i1 * TORUS_MINOR + j1, i * TORUS_MINOR + j1] })
        }
      }
      return { verts, faces }
    }

    function sphereProfile(diameter) {
      const r = diameter / 2
      const profile = []
      for (let index = 0; index <= SPHERE_LAT; index += 1) {
        const phi = -Math.PI / 2 + (index / SPHERE_LAT) * Math.PI
        profile.push([Math.cos(phi) * r, Math.sin(phi) * r])
      }
      return profile
    }

    function capsuleProfile(diameter, length) {
      const r = diameter / 2
      const half = length / 2
      const profile = []
      const bands = 6
      for (let index = 0; index <= bands; index += 1) {
        const phi = -Math.PI / 2 + (index / bands) * (Math.PI / 2)
        profile.push([Math.cos(phi) * r, -half + Math.sin(phi) * r])
      }
      for (let index = 0; index <= bands; index += 1) {
        const phi = (index / bands) * (Math.PI / 2)
        profile.push([Math.cos(phi) * r, half + Math.sin(phi) * r])
      }
      return profile
    }

    /** 方块/板：顶面（+Z）和底面（-Z）可以被孔、槽打穿；凸台从顶面长出来。 */
    function boxMesh(w, d, h, features, detail) {
      const x = w / 2
      const y = d / 2
      const z = h / 2
      const mesh = createMesh()
      const corners = [
        [-x, -y, -z],
        [x, -y, -z],
        [x, y, -z],
        [-x, y, -z],
        [-x, -y, z],
        [x, -y, z],
        [x, y, z],
        [-x, y, z],
      ].map(mesh.addPoint)

      mesh.addFace([corners[1], corners[2], corners[6], corners[5]])
      mesh.addFace([corners[0], corners[4], corners[7], corners[3]])
      mesh.addFace([corners[3], corners[7], corners[6], corners[2]])
      mesh.addFace([corners[0], corners[1], corners[5], corners[4]])
      const topFace = mesh.addFace([corners[4], corners[5], corners[6], corners[7]])
      const bottomFace = mesh.addFace([corners[0], corners[3], corners[2], corners[1]])

      const holesOnTop = []
      const holesOnBottom = []

      for (const feature of features || []) {
        if (feature.kind === 'bore') {
          const radius = feature.dia / 2
          const cx = feature.at[0]
          const cy = feature.at[1]
          const topLoop = mesh.addLoop(circleLoop(cx, cy, z, radius, HOLE_SEGMENTS))
          holesOnTop.push(topLoop)
          const bottomZ = feature.through ? -z : z - feature.depth
          const bottomLoop = mesh.addLoop(circleLoop(cx, cy, bottomZ, radius, HOLE_SEGMENTS))
          if (feature.through) holesOnBottom.push(bottomLoop)
          for (let index = 0; index < HOLE_SEGMENTS; index += 1) {
            const next = (index + 1) % HOLE_SEGMENTS
            mesh.addFace([topLoop[index], topLoop[next], bottomLoop[next], bottomLoop[index]], null, true)
          }
          if (!feature.through) mesh.addFace(bottomLoop.slice())
          continue
        }

        /**
         * 螺孔：和孔一样挖穿，但孔壁做成一圈「牙」——上下交替的内外两圈顶点连成螺距。
         * 这么画不追求造出真螺纹，只求一眼看出「这是螺丝孔，不是销孔」。
         */
        if (feature.kind === 'tap') {
          const radius = feature.dia / 2
          const cx = feature.at[0]
          const cy = feature.at[1]
          const topLoop = mesh.addLoop(circleLoop(cx, cy, z, radius, HOLE_SEGMENTS))
          holesOnTop.push(topLoop)
          const bottomZ = feature.through ? -z : z - feature.depth
          const bottomLoop = mesh.addLoop(circleLoop(cx, cy, bottomZ, radius, HOLE_SEGMENTS))
          if (feature.through) holesOnBottom.push(bottomLoop)
          // 真实模式：孔壁真的旋出一圈 60° 牙，和螺钉上那道螺纹是同一套牙型。
          // 原理模式：上下交替的内外两圈顶点连成「锯齿」，一眼看出这是螺孔不是销孔。
          if (detail === 'real') {
            buildRealTapWall(mesh, {
              cx,
              cy,
              topZ: z,
              bottomZ,
              radius,
              pitch: feature.pitch || threadPitchOf(feature.dia),
              through: feature.through,
            })
            if (!feature.through) mesh.addFace(bottomLoop.slice())
            if (feature.counter) addCounterBore(mesh, feature, cx, cy, z, radius, holesOnTop)
            continue
          }
          // 牙顶：沿孔壁绕一圈，半径交替 ±0.18 个螺距，形成螺旋的视觉暗示。
          const ridge = Math.max(0.12, Math.min(0.5, (feature.pitch || 1) * 0.22))
          const steps = feature.through ? 2 : 1
          let lowerRing = topLoop
          for (let band = 0; band < steps; band += 1) {
            const depthT = steps === 1 ? 1 : (band + 1) / steps
            const nextZ = z + (bottomZ - z) * depthT
            const innerRing = mesh.addLoop(
              Array.from({ length: HOLE_SEGMENTS }, (_, index) => {
                const angle = (index / HOLE_SEGMENTS) * Math.PI * 2
                const r = radius + (index % 2 === 0 ? ridge : -ridge)
                return [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r, nextZ]
              }),
            )
            for (let index = 0; index < HOLE_SEGMENTS; index += 1) {
              const next = (index + 1) % HOLE_SEGMENTS
              mesh.addFace([lowerRing[index], lowerRing[next], innerRing[next], innerRing[index]], null, true)
            }
            lowerRing = innerRing
          }
          if (!feature.through) mesh.addFace(bottomLoop.slice())
          // 沉孔台阶：孔口先下去一圈大孔，画面上一眼看出「这里是要埋头的」。
          if (feature.counter) {
            const counterRadius = feature.counter.dia / 2
            const outer = mesh.addLoop(circleLoop(cx, cy, z, counterRadius, HOLE_SEGMENTS))
            const floorZ = z - feature.counter.depth
            const floor = mesh.addLoop(circleLoop(cx, cy, floorZ, counterRadius, HOLE_SEGMENTS))
            const small = mesh.addLoop(circleLoop(cx, cy, floorZ, radius, HOLE_SEGMENTS))
            // 大孔壁（法线朝内）
            for (let index = 0; index < HOLE_SEGMENTS; index += 1) {
              const next = (index + 1) % HOLE_SEGMENTS
              mesh.addFace([outer[index], outer[next], floor[next], floor[index]], null, true)
            }
            // 台阶面：环带，用「外环挖内环」交给 fill 的奇偶规则
            mesh.addFace(floor.slice(), [small])
          }
          continue
        }

        if (feature.kind === 'slot') {
          const [length, width] = feature.size
          const hx = length / 2
          const hy = width / 2
          const cx = feature.at[0]
          const cy = feature.at[1]
          const rect = [
            [cx - hx, cy - hy],
            [cx + hx, cy - hy],
            [cx + hx, cy + hy],
            [cx - hx, cy + hy],
          ]
          const topLoop = mesh.addLoop(rect.map(([px, py]) => [px, py, z]))
          const bottomLoop = mesh.addLoop(rect.map(([px, py]) => [px, py, z - feature.depth]))
          holesOnTop.push(topLoop)
          for (let index = 0; index < 4; index += 1) {
            const next = (index + 1) % 4
            mesh.addFace([topLoop[index], topLoop[next], bottomLoop[next], bottomLoop[index]], null, true)
          }
          mesh.addFace(bottomLoop.slice())
          continue
        }

        if (feature.kind === 'boss') {
          const radius = feature.dia / 2
          const cx = feature.at[0]
          const cy = feature.at[1]
          const baseLoop = mesh.addLoop(circleLoop(cx, cy, z, radius, HOLE_SEGMENTS))
          const topLoop = mesh.addLoop(circleLoop(cx, cy, z + feature.height, radius, HOLE_SEGMENTS))
          const capHoles = []
          if (feature.bore) {
            const inner = mesh.addLoop(circleLoop(cx, cy, z + feature.height, feature.bore / 2, HOLE_SEGMENTS))
            capHoles.push(inner)
            const baseInner = mesh.addLoop(circleLoop(cx, cy, z, feature.bore / 2, HOLE_SEGMENTS))
            for (let index = 0; index < HOLE_SEGMENTS; index += 1) {
              const next = (index + 1) % HOLE_SEGMENTS
              // 孔壁的法线朝轴心，所以绕序和凸台外壁相反。
              mesh.addFace([inner[index], inner[next], baseInner[next], baseInner[index]], null, true)
            }
          }
          mesh.addFace(topLoop.slice(), capHoles)
          for (let index = 0; index < HOLE_SEGMENTS; index += 1) {
            const next = (index + 1) % HOLE_SEGMENTS
            mesh.addFace([baseLoop[index], baseLoop[next], topLoop[next], topLoop[index]])
          }
        }
      }

      if (holesOnTop.length) topFace.holes = holesOnTop
      if (holesOnBottom.length) bottomFace.holes = holesOnBottom
      return { verts: mesh.verts, faces: mesh.faces }
    }

    /** 圆柱类：给了内孔就是管（衬套、带孔的柱）。 */
    function cylinderMesh(outer, length, inner) {
      const ro = outer / 2
      const h = length / 2
      if (!inner) {
        return lathe(
          [
            [ro, -h],
            [ro, h],
          ],
          SEGMENTS,
          true,
          true,
        )
      }
      const ri = Math.max(0.2, inner / 2)
      return lathe(
        [
          [ri, -h],
          [ro, -h],
          [ro, h],
          [ri, h],
          [ri, -h],
        ],
        SEGMENTS,
        false,
        false,
      )
    }

    /** 管的孔壁：把法线朝轴心的那圈面标成内壁（投影时只画背对相机的那半边）。 */
    function markInnerWall(mesh, radius) {
      for (const face of mesh.faces) {
        let cx = 0
        let cy = 0
        for (const index of face.v) {
          cx += mesh.verts[index][0]
          cy += mesh.verts[index][1]
        }
        cx /= face.v.length
        cy /= face.v.length
        const r = Math.hypot(cx, cy)
        if (r < radius * 0.7 || r > radius * 1.12) continue
        const normal = faceNormal(mesh.verts, face.v)
        if ((normal[0] * cx + normal[1] * cy) / (r || 1) < -0.3) face.inner = true
      }
    }

    // ---------------------------------------------------------------------------
    // 机构形态：轮廓挤出 / 回转 / 螺旋扫掠
    // ---------------------------------------------------------------------------

    /** 平板类（齿条）上的通孔。螺孔也挖穿，只是盒体那边多画了螺纹。 */
    function featureHoles(features) {
      const holes = []
      for (const feature of features || []) {
        if (feature.kind !== 'bore' && feature.kind !== 'tap') continue
        holes.push(circle2D(feature.at[0], feature.at[1], feature.dia / 2, HOLE_SEGMENTS))
      }
      return holes
    }

    /**
     * 螺孔的真螺纹孔壁：沿孔壁旋一圈 60° 三角牙。
     *
     * 和螺钉那根 `threadedShaftMesh` 用同一套牙型常数（牙高 = 0.6134·p），
     * 所以拧进去的时候两边是配得上的——这正是「螺纹孔一模一样于现实」要的东西。
     *
     * 方向朝内（法线指轴心），牙尖落在**大径**上：螺母的牙尖收在孔壁上，
     * 螺钉的牙尖顶到小径，两者交错才咬得住。
     *
     * 注意：这是**画出来**的螺纹，干涉仍按 OBB 粗判，不参与螺纹啮合求解。
     */
    function buildRealTapWall(mesh, spec) {
      const { cx, cy, topZ, bottomZ, radius, pitch } = spec
      const p = Math.max(0.2, pitch)
      const rMajor = Math.max(0.6, radius) // 牙尖：贴着孔壁
      const rMinor = Math.max(0.3, rMajor - 0.6134 * p) // 牙根
      const rPitch = (rMajor + rMinor) / 2
      const length = Math.abs(topZ - bottomZ)
      if (!(length > 1e-6)) return
      const turns = Math.max(1, length / p)
      const perTurn = 12
      const steps = Math.max(12, Math.min(720, Math.ceil(turns * perTurn)))
      // 牙型按「一圈里的位置」取：大径 → 中径 → 小径，循环。
      const radiusAt = (t) => {
        const f = ((t % 1) + 1) % 1
        if (f < 1 / 3) return rMajor
        if (f < 2 / 3) return rPitch
        return rMinor
      }
      // 牙尖（大径）一直贴着孔壁；牙根那一侧留出来，看着才像螺纹而不是波纹。
      const wall = mesh.addLoop(circleLoop(cx, cy, topZ, rMajor, HOLE_SEGMENTS))
      let previous = null
      for (let index = 0; index <= steps; index += 1) {
        const t = (index / steps) * turns
        const angle = t * Math.PI * 2
        const r = radiusAt(t)
        const zz = topZ + (bottomZ - topZ) * (index / steps)
        const outIdx = mesh.addPoint([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r, zz])
        // 每个螺旋段再连一条到孔壁的窄带：那是牙的侧面，缺了它螺纹是浮空的。
        const wallIdx = mesh.addPoint([cx + Math.cos(angle) * rMajor, cy + Math.sin(angle) * rMajor, zz])
        if (previous) {
          mesh.addFace([previous.out, outIdx, wallIdx, previous.wall], null, true)
        }
        previous = { out: outIdx, wall: wallIdx }
      }
      // 孔口那一圈还是要留在「顶面挖洞」的表里，否则上面板是实心的。
      return wall
    }

    /** 沉孔台阶（埋头螺钉的孔口）。原理/真实两种模式共用。 */
    function addCounterBore(mesh, feature, cx, cy, z, radius, holesOnTop) {
      const counterRadius = feature.counter.dia / 2
      const outer = mesh.addLoop(circleLoop(cx, cy, z, counterRadius, HOLE_SEGMENTS))
      if (!holesOnTop.includes(outer)) holesOnTop.push(outer)
      const floorZ = z - feature.counter.depth
      const floor = mesh.addLoop(circleLoop(cx, cy, floorZ, counterRadius, HOLE_SEGMENTS))
      const small = mesh.addLoop(circleLoop(cx, cy, floorZ, radius, HOLE_SEGMENTS))
      for (let index = 0; index < HOLE_SEGMENTS; index += 1) {
        const next = (index + 1) % HOLE_SEGMENTS
        mesh.addFace([outer[index], outer[next], floor[next], floor[index]], null, true)
      }
      mesh.addFace(floor.slice(), [small])
    }

    function circle2D(cx, cy, radius, segments) {
      const points = []
      for (let index = 0; index < segments; index += 1) {
        const angle = (index / segments) * Math.PI * 2
        points.push([cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius])
      }
      return points
    }

    /**
     * 正多边形轮廓，尖朝 +Y（`rotation` 可转）。六角头 / 六角螺母用它对边宽。
     * 传的是**对边宽的一半**（内切圆半径），不是外接圆——扳手尺寸说的是对边宽。
     */
    function hexProfile(acrossFlatsRadius, sides, rotation) {
      const n = Math.max(3, Math.round(sides || 6))
      const r = Math.max(0.1, acrossFlatsRadius) / Math.cos(Math.PI / n)
      const turn = rotation === undefined ? Math.PI / 2 : rotation
      const points = []
      for (let index = 0; index < n; index += 1) {
        const angle = turn + (index / n) * Math.PI * 2
        points.push([Math.cos(angle) * r, Math.sin(angle) * r])
      }
      return points
    }

    /** 就地平移一个网格（顶点数组直接改，网格是自己的时候用）。 */
    function translateMesh(mesh, dx, dy, dz) {
      if (!mesh || !Array.isArray(mesh.verts)) return mesh
      for (const point of mesh.verts) {
        point[0] += dx
        point[1] += dy
        point[2] += dz
      }
      return mesh
    }

    /**
     * 在螺钉头顶上挖一个内六角沉坑（原理模式下「一眼认出这是内六角」的那一笔）。
     *
     * 真挖洞要布尔运算，这里不值得：把头的顶面换成一个**带六边形孔的环面**，
     * 再补一段坑壁和一个坑底面，看上去就是凹进去的六角。
     * 顶面是 z = +halfH 那一层，坑深按头高的 55% 取（ISO 4762 的 0.5d 量级）。
     */
    function carveSocket(headMesh, socketLoop, headHeight) {
      const half = headHeight / 2
      const depth = Math.max(0.3, headHeight * 0.55)
      const bottom = half - depth
      // 头是圆柱：找出顶面那一圈的顶点（z 最接近 +half 的），把它们抬成环。
      const topIdx = []
      for (let index = 0; index < headMesh.verts.length; index += 1) {
        if (Math.abs(headMesh.verts[index][2] - half) < 1e-6) topIdx.push(index)
      }
      if (topIdx.length < 3) return headMesh
      // 顶面那一圈按角度排序，才能和六边形一一对应地接出坑壁。
      topIdx.sort(
        (a, b) => Math.atan2(headMesh.verts[a][1], headMesh.verts[a][0]) - Math.atan2(headMesh.verts[b][1], headMesh.verts[b][0]),
      )
      const socketRim = []
      const socketFloor = []
      for (const [x, y] of socketLoop) {
        socketRim.push(headMesh.verts.length)
        headMesh.verts.push([x, y, half])
        socketFloor.push(headMesh.verts.length)
        headMesh.verts.push([x, y, bottom])
      }
      // 坑壁：朝内（法线指轴心），投影时看起来是凹的。
      for (let index = 0; index < socketRim.length; index += 1) {
        const next = (index + 1) % socketRim.length
        headMesh.faces.push({ v: [socketRim[index], socketRim[next], socketFloor[next], socketFloor[index]], inner: true })
      }
      // 坑底六边形。
      headMesh.faces.push({ v: socketFloor.slice() })
      // 把原来的顶面换成「外圈 → 六边形」的环面：一个面，带一个六边形洞。
      const ringOuter = topIdx.slice()
      const ringHoles = [socketRim.slice()]
      const keep = []
      for (const face of headMesh.faces) {
        // 顶面 = 顶点全落在 z=half 上的那个多边形（坑壁已经加过了，跳过它们）。
        const isTopFace =
          Array.isArray(face.v) &&
          face.v.length === ringOuter.length &&
          face.v.every((index) => Math.abs(headMesh.verts[index][2] - half) < 1e-6);
        if (isTopFace) continue
        keep.push(face)
      }
      keep.push({ v: ringOuter, holes: ringHoles })
      headMesh.faces = keep
      return headMesh
    }

    function mergeMesh() {
      const verts = []
      const faces = []
      for (let index = 0; index < arguments.length; index += 1) {
        const mesh = arguments[index]
        const offset = verts.length
        for (const point of mesh.verts) verts.push(point)
        for (const face of mesh.faces) {
          const next = { v: face.v.map((value) => value + offset) }
          if (face.holes) next.holes = face.holes.map((hole) => hole.map((value) => value + offset))
          if (face.inner) next.inner = true
          faces.push(next)
        }
      }
      return { verts, faces }
    }

    /**
     * 任意二维轮廓沿 Z 挤出（带孔）。齿轮/齿条/凸轮/棘轮/槽轮/连杆都走这一条路，
     * 所以「写个形状」和「真的长出齿」之间只差一个轮廓函数。
     */
    /**
     * 平面轮廓的有符号面积（鞋带公式）。>0 逆时针，<0 顺时针。
     * 只用来在测试和推导里核对绕向；挤出不再依赖它。
     */
    function loopArea(loop) {
      let sum = 0
      for (let index = 0; index < loop.length; index += 1) {
        const [x0, y0] = loop[index]
        const [x1, y1] = loop[(index + 1) % loop.length]
        sum += x0 * y1 - x1 * y0
      }
      return sum / 2
    }

    /**
     * 凹轮廓的端面朝向问题，以及为什么修在 faceNormal 而不是挤出这一步。
     *
     * 原来的 faceNormal 只取面片前三个点（ab×ac）。对三角形对，对多边形错：
     * 凹轮廓（链轮的齿根、棘轮的锯口、齿条两齿之间）的前三个点经常构成一个
     * 「往回收」的小三角，叉积方向和整张面真正的朝向正好相反。
     * 于是链轮、棘轮的顶盖法线算成了 −Z。
     *
     * 后果分两层，第二层才是硬伤：
     *   1. 画面：**不影响可见性**（这个渲染器不做背面剔除，只有孔壁按 face.inner
     *      挑朝向），但影响明暗——顶盖按 −Z 参与 Lambert，亮度只有本该的 1/1.35。
     *   2. 几何：导出的 TESSELLATED_SOLID 里那张端面绕向反了，有符号体积少 1/3。
     *      实测「网格体积 / 轮廓面积×厚」正好是 1.500（链轮/棘轮/齿条）、3.000（槽轮），
     *      整齐得像是公式错，实际是端面绕向错。体积又是质量/惯量/电机选型/阻力矩
     *      的共同底座，错在这里后面每个数都跟着错。
     *
     * 修在 faceNormal 里（Newell 求和）而不是挤出时翻转轮廓，原因很实在：
     * 所有轮廓生成器本来就是逆时针，挤出后再翻转是**永远不会触发的保险**——
     * 实测把它改成恒等函数一条测试都不红，是纯死代码。而前三点求法对凹轮廓
     * 是真的会错，改那里才治本。
     */
    function prismMesh(loop, thickness, holes) {
      const mesh = createMesh()
      const half = thickness / 2
      // 这里**不需要**先把轮廓规整成逆时针：所有轮廓生成器（gearProfile / sprocketProfile /
      // ratchetProfile / genevaProfile / camProfile / rackProfile / linkProfile /
      // hexProfile / circle2D / yoke / bracket）本来就是逆时针。
      // 曾经加过一个 ccwLoop() 来「保险」，实测它一次都没翻转过轮廓，
      // 是纯死代码——变异测试里把它改成恒等函数，一条测试都不红。
      // 顶盖朝向的真正保险在 faceNormal 的 Newell 求和里（那里对凹轮廓也成立），
      // 不在挤出这一步。
      const top = mesh.addLoop(loop.map(([x, y]) => [x, y, half]))
      const bottom = mesh.addLoop(loop.map(([x, y]) => [x, y, -half]))
      const topHoles = []
      const bottomHoles = []

      for (const hole of holes || []) {
        // 孔不规整绕向：孔的「实体在外侧」，它的绕向本来就该和外轮廓相反，
        // 调用方（circle2D / 齿形孔）给的就是这个朝向。这里一动反而把孔算成了实体
        // （实测螺母、垫圈、齿条的体积因此掉到 0.55 倍）。外轮廓必须规整，孔不能动。
        const topLoop = mesh.addLoop(hole.map(([x, y]) => [x, y, half]))
        const bottomLoop = mesh.addLoop(hole.map(([x, y]) => [x, y, -half]))
        topHoles.push(topLoop)
        bottomHoles.push(bottomLoop)
        for (let index = 0; index < topLoop.length; index += 1) {
          const next = (index + 1) % topLoop.length
          // 孔壁法线朝轴心：投影时只画背对相机的那半，孔才看起来是凹进去的。
          mesh.addFace([topLoop[index], topLoop[next], bottomLoop[next], bottomLoop[index]], null, true)
        }
      }

      mesh.addFace(top.slice(), topHoles)
      mesh.addFace(bottom.slice().reverse(), bottomHoles.map((hole) => hole.slice().reverse()))
      for (let index = 0; index < top.length; index += 1) {
        const next = (index + 1) % top.length
        mesh.addFace([top[index], bottom[index], bottom[next], top[next]])
      }
      return { verts: mesh.verts, faces: mesh.faces }
    }

    /**
     * 扭转挤出：把同一个轮廓沿 Z 逐层旋转、逐层缩放后挤出。
     *
     * 斜齿轮（一扭到底）、人字齿轮（扭到中间再扭回来）、锥齿轮（逐层收半径）都是
     * 「轮廓 + 每层的旋转角与缩放」这一件事，所以共用一条代码路径——写三个函数反而
     * 会有三份齿根/齿顶的一致性要维护。
     *
     * @param {number[][]} loop 二维轮廓
     * @param {{z:number, twist:number, scale:number}[]} layers 从下往上的每一层
     * @param {number[][]} [holes] 每一层都要挖掉的孔环（同样是二维轮廓）
     */
    function twistedPrism(loop, layers, holes) {
      const mesh = createMesh()
      const rings = []
      for (const layer of layers) {
        const angle = layer.twist || 0
        const scale = layer.scale === undefined ? 1 : layer.scale
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const z = layer.z
        const ring = []
        for (const [x, y] of loop) {
          const sx = x * scale
          const sy = y * scale
          ring.push(mesh.addPoint([sx * cos - sy * sin, sx * sin + sy * cos, z]))
        }
        const holeRings = []
        for (const hole of holes || []) {
          const inner = []
          for (const [x, y] of hole) {
            const sx = x * scale
            const sy = y * scale
            inner.push(mesh.addPoint([sx * cos - sy * sin, sx * sin + sy * cos, z]))
          }
          holeRings.push(inner)
        }
        rings.push({ ring, holeRings })
      }

      for (let index = 0; index + 1 < rings.length; index += 1) {
        const lower = rings[index]
        const upper = rings[index + 1]
        // 孔壁：逐层连通，法线朝轴心（跟 prismMesh 一个方向）。
        for (let h = 0; h < lower.holeRings.length; h += 1) {
          const a = lower.holeRings[h]
          const b = upper.holeRings[h]
          for (let k = 0; k < a.length; k += 1) {
            const next = (k + 1) % a.length
            mesh.addFace([a[k], a[next], b[next], b[k]], null, true)
          }
        }
        // 齿面：相邻两层同一位置连起来，扭转就体现在这儿。
        for (let k = 0; k < lower.ring.length; k += 1) {
          const next = (k + 1) % lower.ring.length
          mesh.addFace([lower.ring[k], lower.ring[next], upper.ring[next], upper.ring[k]])
        }
      }

      const first = rings[0]
      const last = rings[rings.length - 1]
      mesh.addFace(first.ring.slice().reverse(), first.holeRings.map((hole) => hole.slice().reverse()))
      mesh.addFace(last.ring.slice(), last.holeRings.map((hole) => hole.slice()))
      return { verts: mesh.verts, faces: mesh.faces }
    }

    /** 斜齿轮：齿廓沿轴向匀速扭转（螺旋角越大，齿越斜）。 */
    function helicalMesh(pitchRadius, teeth, thickness, helix, hole) {
      const angle = (helix || 20) * DEG
      const loop = gearProfile(pitchRadius, teeth)
      const holes = hole ? [circle2D(0, 0, hole / 2, HOLE_SEGMENTS)] : []
      // 扭转量：齿宽 × tan(螺旋角) / 分度圆半径 —— 就是「齿在端面上错开多少」。
      // 层从 −0.5 走到 +0.5，所以两端相差 twist；每一层用 (t−0.5)·twist 就正好是 ±twist/2。
      const twist = (thickness * Math.tan(angle)) / Math.max(1, pitchRadius)
      const layers = []
      const bands = 4
      for (let index = 0; index <= bands; index += 1) {
        const t = index / bands
        layers.push({ z: -thickness / 2 + t * thickness, twist: twist * (t - 0.5) })
      }
      return twistedPrism(loop, layers, holes)
    }

    /**
     * 人字齿轮：两半反向扭转，中间对成一个人字尖。
     *
     * 相位是**连续**的：下半从 −twist 扭到 0，上半从 0 扭回 −twist，
     * 于是中间那一层两层重合（人字尖），两端互相平行。写反了会变成一条直齿，
     * 只是中间多一圈接缝——所以这里特意按「中间为 0」起算。
     */
    function herringboneMesh(pitchRadius, teeth, thickness, helix, hole) {
      const angle = (helix || 30) * DEG
      const loop = gearProfile(pitchRadius, teeth)
      const holes = hole ? [circle2D(0, 0, hole / 2, HOLE_SEGMENTS)] : []
      const half = thickness / 2
      const twist = (half * Math.tan(angle)) / Math.max(1, pitchRadius)
      const bands = 4
      const layers = []
      for (let index = 0; index <= bands; index += 1) {
        const t = index / bands
        layers.push({ z: -half + t * half, twist: -twist * (1 - t) })
      }
      for (let index = 1; index <= bands; index += 1) {
        const t = index / bands
        layers.push({ z: t * half, twist: -twist * t })
      }
      return twistedPrism(loop, layers, holes)
    }

    /**
     * 锥齿轮：齿廓沿轴向一边收缩一边「收齿」。
     * 画出来是个截锥，齿顶圆从大端往小端变小——一眼看得出它跟直齿轮不是一回事。
     */
    function bevelMesh(pitchRadius, teeth, width, hole) {
      const loop = gearProfile(pitchRadius, teeth)
      const holes = hole ? [circle2D(0, 0, hole / 2, HOLE_SEGMENTS)] : []
      const half = width / 2
      const ratio = 0.55
      const bands = 3
      const layers = []
      for (let index = 0; index <= bands; index += 1) {
        const t = index / bands
        layers.push({ z: -half + t * width, scale: 1 - t * (1 - ratio) })
      }
      return twistedPrism(loop, layers, holes)
    }

    /** 直齿轮轮廓：齿槽底 → 齿面 → 齿顶 → 齿面，逐齿绕一圈。 */
    function gearProfile(pitchRadius, teeth) {
      const module = (2 * pitchRadius) / teeth
      const tip = pitchRadius + module
      const root = Math.max(pitchRadius * 0.2, pitchRadius - 1.25 * module)
      const step = (Math.PI * 2) / teeth
      const points = []
      const add = (angle, radius) => points.push([Math.cos(angle) * radius, Math.sin(angle) * radius])
      for (let index = 0; index < teeth; index += 1) {
        const base = index * step
        add(base, root)
        add(base + 0.19 * step, root)
        add(base + 0.34 * step, root)
        add(base + 0.42 * step, tip)
        add(base + 0.46 * step, tip)
        add(base + 0.54 * step, tip)
        add(base + 0.58 * step, tip)
        add(base + 0.66 * step, root)
      }
      return points
    }

    /** 链轮：齿矮而圆，齿槽深，看上去就是吃链条的那个轮。 */
    function sprocketProfile(pitchRadius, teeth) {
      const step = (Math.PI * 2) / teeth
      const tip = pitchRadius * (1 + 0.6 / teeth)
      const root = pitchRadius * (1 - 0.75 / teeth)
      const points = []
      const add = (angle, radius) => points.push([Math.cos(angle) * radius, Math.sin(angle) * radius])
      for (let index = 0; index < teeth; index += 1) {
        const base = index * step
        add(base, root)
        add(base + 0.22 * step, root)
        add(base + 0.32 * step, tip)
        add(base + 0.5 * step, tip)
        add(base + 0.68 * step, tip)
        add(base + 0.78 * step, root)
      }
      return points
    }

    /** 棘轮：缓坡上升 + 径向直落的锯齿轮廓。 */
    function ratchetProfile(radius, teeth) {
      const step = (Math.PI * 2) / teeth
      const root = radius * 0.72
      const points = []
      const add = (angle, r) => points.push([Math.cos(angle) * r, Math.sin(angle) * r])
      for (let index = 0; index < teeth; index += 1) {
        const base = index * step
        add(base, root)
        add(base + 0.16 * step, root)
        add(base + 0.55 * step, radius * 0.88)
        add(base + 0.94 * step, radius)
        add(base + 0.96 * step, root)
      }
      return points
    }

    /** 槽轮：圆盘上开 n 条开口槽（槽口朝外），拨盘销子从槽里进出。 */
    function genevaProfile(radius, slots) {
      const step = (Math.PI * 2) / slots
      const half = 0.1 * step
      const inner = radius * 0.58
      const points = []
      const at = (angle, r) => points.push([Math.cos(angle) * r, Math.sin(angle) * r])
      for (let index = 0; index < slots; index += 1) {
        const base = index * step
        // 槽口两侧到槽底
        at(base - half, radius)
        const samples = 4
        for (let k = 1; k < samples; k += 1) at(base - half + (2 * half * k) / samples, inner)
        at(base + half, inner)
        at(base + half, radius)
        // 槽与槽之间的外圆弧
        if (index + 1 < slots) {
          at(base + half + step * 0.16, radius)
          at(base + half + step * 0.44, radius)
        }
      }
      return points
    }

    /** 凸轮：偏心圆（升程从 0 到 rise 的余弦过渡），一眼能看出「转一圈顶一次」。 */
    function camProfile(baseRadius, rise) {
      const points = []
      const samples = 72
      for (let index = 0; index < samples; index += 1) {
        const angle = (index / samples) * Math.PI * 2
        const radius = baseRadius + rise * 0.5 * (1 - Math.cos(angle))
        points.push([Math.cos(angle) * radius, Math.sin(angle) * radius])
      }
      return points
    }

    /** 齿条：一侧是直边，另一侧长齿。 */
    function rackProfile(length, width, teeth) {
      const halfLength = length / 2
      const halfWidth = width / 2
      const pitch = length / Math.max(1, teeth)
      const height = Math.min(width * 0.32, pitch * 0.62)
      // 第三个点是「右上角」，也就是第一个齿的齿根起点；所以循环里**第一次**
      // 不能再推一次同一点。以前这里推了，轮廓里出现两个完全相同的点，
      // 于是有一条零长度边，earClip 把整条轮廓判成自交（实测自交对 [[1,3]]）、
      // 退回扇形兜底，齿条体积被算成真值的 3.67 倍。
      const points = [[-halfLength, -halfWidth], [halfLength, -halfWidth], [halfLength, halfWidth - height]]
      const push = (x, y) => {
        const last = points[points.length - 1]
        // 同一点就别推了：零长度边是三角化最讨厌的输入，能省则省。
        if (Math.abs(last[0] - x) < 1e-9 && Math.abs(last[1] - y) < 1e-9) return
        points.push([x, y])
      }
      for (let index = 0; index < teeth; index += 1) {
        const x0 = halfLength - index * pitch
        push(x0, halfWidth - height)
        push(x0 - pitch * 0.18, halfWidth)
        push(x0 - pitch * 0.62, halfWidth)
        push(x0 - pitch * 0.8, halfWidth - height)
        if (x0 - pitch < -halfLength) break
      }
      // 收口：齿顶那条线要连回左上角，再从左边竖下来闭合。
      push(-halfLength, halfWidth - height)
      push(-halfLength, -halfWidth)
      // 闭合点如果和起点重合，去掉（轮廓是隐式闭合的，不需要显式重复）。
      const first = points[0]
      const last = points[points.length - 1]
      if (Math.abs(first[0] - last[0]) < 1e-9 && Math.abs(first[1] - last[1]) < 1e-9) points.pop()
      return points
    }

    /** 连杆：两端半圆 + 直腰，形状就是「一根杆两头有销孔」。 */
    function linkProfile(length, width) {
      const radius = width / 2
      const half = length / 2
      const points = []
      const samples = 14
      for (let index = 0; index <= samples; index += 1) {
        const angle = -Math.PI / 2 + (index / samples) * Math.PI
        points.push([half + Math.cos(angle) * radius, Math.sin(angle) * radius])
      }
      for (let index = 0; index <= samples; index += 1) {
        const angle = Math.PI / 2 + (index / samples) * Math.PI
        points.push([-half + Math.cos(angle) * radius, Math.sin(angle) * radius])
      }
      return points
    }

    /**
     * 带轮的轮廓：两侧挡边 + 中间 V 槽的回转体 —— 外圆 + 那道槽 + 中心孔壁。
     *
     * 抽成独立函数是因为**体积要用同一份轮廓**。以前 pulley 的体积按「光圆柱 − 内孔」
     * 算，而画出来的带轮中间削掉了一圈 V 槽——槽里是空的，体积被高估 15%。
     * 两处各写一份几何，迟早会分叉；现在只有一个来源。
     */
    function pulleyProfile(outer, length, inner) {
      const ro = outer / 2
      const half = length / 2
      const ri = Math.max(0.8, inner ? inner / 2 : ro * 0.3)
      const grooveHalf = Math.max(0.6, Math.min(length * 0.16, ro * 0.16))
      const grooveRadius = Math.max(ri + 0.75, ro - Math.max(1.1, ro * 0.1))
      return [
        [ri, -half],
        [ro, -half],
        [ro, -grooveHalf],
        [grooveRadius, 0],
        [ro, grooveHalf],
        [ro, half],
        [ri, half],
        [ri, -half],
      ]
    }

    function pulleyMesh(outer, length, inner) {
      const ro = outer / 2
      const ri = Math.max(0.8, inner ? inner / 2 : ro * 0.3)
      const profile = pulleyProfile(outer, length, inner)
      const mesh = lathe(profile, SEGMENTS, false, false)
      markInnerWall(mesh, ri)
      return mesh
    }

    function normalize3(v) {
      const length = Math.hypot(v[0], v[1], v[2]) || 1
      return [v[0] / length, v[1] / length, v[2] / length]
    }

    function cross3(a, b) {
      return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    }

    /** 沿折线扫掠一根圆管（弹簧、螺纹、蜗杆共用）。 */
    function sweepTube(path, radius, sides) {
      const verts = []
      const rings = []
      let carried = null
      const addPoint = (point) => {
        verts.push(point)
        return verts.length - 1
      }
      for (let index = 0; index < path.length; index += 1) {
        const previous = path[Math.max(0, index - 1)]
        const next = path[Math.min(path.length - 1, index + 1)]
        const tangent = normalize3([next[0] - previous[0], next[1] - previous[1], next[2] - previous[2]])
        let normal
        if (!carried) {
          const seed = Math.abs(tangent[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1]
          normal = normalize3(cross3(tangent, seed))
        } else {
          const projected = [
            carried[0] - tangent[0] * (carried[0] * tangent[0] + carried[1] * tangent[1] + carried[2] * tangent[2]),
            carried[1] - tangent[1] * (carried[0] * tangent[0] + carried[1] * tangent[1] + carried[2] * tangent[2]),
            carried[2] - tangent[2] * (carried[0] * tangent[0] + carried[1] * tangent[1] + carried[2] * tangent[2]),
          ]
          const length = Math.hypot(projected[0], projected[1], projected[2])
          normal = length < 1e-6 ? normalize3(cross3(tangent, [1, 0, 0])) : [projected[0] / length, projected[1] / length, projected[2] / length]
        }
        carried = normal
        const binormal = cross3(tangent, normal)
        const ring = []
        for (let side = 0; side < sides; side += 1) {
          const angle = (side / sides) * Math.PI * 2
          const cx = Math.cos(angle)
          const sx = Math.sin(angle)
          ring.push(
            addPoint([
              path[index][0] + radius * (cx * normal[0] + sx * binormal[0]),
              path[index][1] + radius * (cx * normal[1] + sx * binormal[1]),
              path[index][2] + radius * (cx * normal[2] + sx * binormal[2]),
            ]),
          )
        }
        rings.push(ring)
      }
      const faces = []
      for (let index = 0; index + 1 < rings.length; index += 1) {
        for (let side = 0; side < sides; side += 1) {
          const nextSide = (side + 1) % sides
          faces.push({ v: [rings[index][side], rings[index][nextSide], rings[index + 1][nextSide], rings[index + 1][side]] })
        }
      }
      if (rings.length) {
        faces.push({ v: rings[0].slice().reverse() })
        faces.push({ v: rings[rings.length - 1].slice() })
      }
      return { verts, faces }
    }

    /** 绕 Z 的螺旋线，offset 用于多头螺纹错开角度。 */
    function helixPath(radius, length, pitch, offset) {
      const turns = Math.max(1, length / Math.max(1, pitch))
      const count = Math.max(20, Math.round(turns * 20))
      const points = []
      const start = offset || 0
      for (let index = 0; index <= count; index += 1) {
        const t = index / count
        const angle = start + t * turns * Math.PI * 2
        points.push([Math.cos(angle) * radius, Math.sin(angle) * radius, -length / 2 + t * length])
      }
      return points
    }

    /**
     * 机螺钉 / 丝杆。
     *
     * 原理模式：芯杆 + 绕在表面的螺旋管，一眼看出「这是螺纹件，不是光杆」。
     * 真实模式：换成 threadedShaftMesh 那套 60° 三角牙，螺距取标准粗牙——
     *           ⌀10 就是 1.5 的螺距（60mm 上 40 圈），而不是原来那个
     *           `直径×0.5` 的粗估（⌀10 给 7.5，60mm 只有 8 圈，看着像绕了几道铁丝）。
     *
     * 以前这里根本不看 detail：两种模式逐字节相同，而「螺丝和螺纹孔一模一样于现实」
     * 正是目标里点名要的东西。
     */
    function screwMesh(diameter, length, starts, detail) {
      const radius = diameter / 2
      const threads = Math.max(1, starts || 1)
      if (detail === 'real') {
        const body = threadedShaftMesh(diameter, length, threadPitchOf(diameter))
        if (threads === 1) return body
        // 多头丝杆：芯杆上再绕 (threads-1) 道起始角错开的牙。
        const parts = [body]
        const pitch = threadPitchOf(diameter) * threads
        const ridge = Math.max(0.7, diameter * 0.08)
        for (let index = 1; index < threads; index += 1) {
          parts.push(sweepTube(helixPath(radius, length, pitch, (index / threads) * Math.PI * 2), ridge, 6))
        }
        return mergeMesh.apply(null, parts)
      }
      const body = cylinderMesh(diameter, length, 0)
      const pitch = Math.max(diameter * 0.5, length / Math.max(2, Math.round(length / (diameter * 0.8))))
      const ridge = Math.max(0.7, diameter * 0.08)
      const parts = [body]
      for (let index = 0; index < threads; index += 1) {
        parts.push(sweepTube(helixPath(radius, length, pitch, (index / threads) * Math.PI * 2), ridge, 6))
      }
      return mergeMesh.apply(null, parts)
    }

    function wormMesh(diameter, length, starts) {
      const radius = diameter / 2
      const body = cylinderMesh(diameter, length, 0)
      const threads = Math.max(1, Math.min(4, starts || 1))
      const pitch = Math.max(diameter * 0.55, length / Math.max(2, Math.round(length / (diameter * 0.9))))
      const ridge = Math.max(1.2, diameter * 0.12)
      const parts = [body]
      for (let index = 0; index < threads; index += 1) {
        parts.push(sweepTube(helixPath(radius, length, pitch, (index / threads) * Math.PI * 2), ridge, 6))
      }
      return mergeMesh.apply(null, parts)
    }

    function springMesh(meanDiameter, length, wire) {
      const radius = meanDiameter / 2
      const coil = Math.max(wire * 2.4, meanDiameter * 0.55)
      const path = helixPath(radius, length, coil, 0)
      return sweepTube(path, Math.max(0.5, wire / 2), 7)
    }

    /** 轴承：外圈 + 内圈 + 一圈滚珠。 */
    function bearingMesh(outer, inner, width) {
      const ro = outer / 2
      const ri = Math.min(inner / 2, ro * 0.85)
      const half = width / 2
      const wall = Math.max(0.8, (ro - ri) * 0.26)
      const outerRing = lathe(
        [
          [ri + wall * 1.4, -half],
          [ro, -half],
          [ro, half],
          [ri + wall * 1.4, half],
          [ri + wall * 1.4, -half],
        ],
        SEGMENTS,
        false,
        false,
      )
      markInnerWall(outerRing, ro)
      const innerRing = lathe(
        [
          [ri, -half],
          [ri + wall, -half],
          [ri + wall, half],
          [ri, half],
          [ri, -half],
        ],
        SEGMENTS,
        false,
        false,
      )
      markInnerWall(innerRing, ri + wall)
      const ballRadius = Math.max(0.6, (ro - ri) * 0.26)
      const orbit = (ro + ri) / 2
      const balls = []
      for (let index = 0; index < 8; index += 1) {
        const angle = (index / 8) * Math.PI * 2
        const mesh = lathe(sphereProfile(ballRadius * 2), 12, false, false)
        const cx = Math.cos(angle) * orbit
        const cy = Math.sin(angle) * orbit
        balls.push({ verts: mesh.verts.map(([x, y, z]) => [x + cx, y + cy, z]), faces: mesh.faces })
      }
      return mergeMesh.apply(null, [outerRing, innerRing].concat(balls))
    }

    /**
     * 外部网格（shape:"mesh"）→ 局部网格。
     *
     * `part.mesh` 的形状是 `{verts:[[x,y,z],…], faces:[{indices:[i,…]},…]}`，
     * 坐标是**世界坐标/文件坐标**，这里把它挪到以自身包围盒中心为原点。
     *
     * 为什么不干脆不挪：板子上每一件的 localMesh 都以自己为中心，at（或者 solver
     * 算出来的位置）就是这个中心。别的形状都守这条约定，唯独外部件不守，
     * 那么「贴到 worktop 的 top 面」「装进 hub/f0 孔里」这些解算对它就只对了一半——
     * 中心点差出去多少，它就偏多少，而且不会有任何报错。
     *
     * 平移量记在 part.meshOffset 上，导出时不用管：导出走的是编译后的世界坐标顶点。
     */
    function externalMesh(part) {
      const mesh = createMesh()
      const source = part.mesh
      if (!source || !Array.isArray(source.verts) || !source.verts.length) return mesh
      const offset = Array.isArray(part.meshOffset) ? part.meshOffset : [0, 0, 0]
      const indexMap = new Map()
      for (const face of source.faces || []) {
        const indices = []
        for (const raw of face.indices || face.v || []) {
          const i = Math.round(raw)
          if (!(i >= 0 && i < source.verts.length)) continue
          if (!indexMap.has(i)) {
            const point = source.verts[i]
            indexMap.set(i, mesh.addPoint([point[0] - offset[0], point[1] - offset[1], point[2] - offset[2]]))
          }
          indices.push(indexMap.get(i))
        }
        if (indices.length >= 3) mesh.addFace(indices)
      }
      return mesh
    }

    /**
     * 一份网格文件 → 一堆零件（`shape:"mesh"`）。
     *
     * 这是「预览 / 导入常见 3D 格式」的总开关：STL、OBJ、GLB、glTF、3MF、PLY 都从这儿进。
     * 格式分派放在 core，是因为**两边都要用同一套判断**：
     * Host 侧（draft_import 读磁盘上的文件）和浏览器侧（拖一个文件进预览）
     * 走的必须是同一个函数，否则同一份文件在两边读出来的东西可能不一样。
     *
     * 解码器本身是纯函数（不碰 fs、不碰 window），由 build.mjs 和 core 一起注入，
     * 所以这个函数在 node 和浏览器里都能跑。
     */
    function decodeMeshFile(bytes, name) {
      const format = sniffMeshFormat(bytes, name)
      if (!format) {
        return {
          ok: false,
          error: `认不出这是什么格式（支持 STL / OBJ / GLB / glTF / 3MF / PLY）。看开头几个字节：${previewBytes(bytes)}`,
        }
      }
      try {
        let model = null
        if (format === 'stl') model = decodeStl(bytes)
        else if (format === 'obj') model = decodeObj(bytes)
        else if (format === 'glb' || format === 'gltf') model = decodeGlb(bytes)
        else if (format === '3mf') model = decode3mf(bytes)
        else if (format === 'ply') model = decodePly(bytes)
        if (model && typeof model.then === 'function') {
          // 3MF 里可能压着 deflate，解压要走 DecompressionStream，天生是异步的。
          // 这里**不主动 await**：调用方拿到 Promise 自己接，同步格式（STL/OBJ）保持同步，
          // 不然读一个 20MB 的 STL 也要多绕一个微任务，还会让所有调用点都变成 async。
          return model.then(
            (resolved) => finishDecode(resolved, format),
            (error) => ({
              ok: false,
              error: `${format.toUpperCase()} 读失败：${error && error.message ? error.message : String(error)}`,
            }),
          )
        }
        return finishDecode(model, format)
      } catch (error) {
        return { ok: false, error: `${format.toUpperCase()} 读失败：${error && error.message ? error.message : String(error)}` }
      }
    }

    function finishDecode(model, format) {
      if (!model || !model.parts || !model.parts.length) {
        return { ok: false, error: `读出来了，但里面没有一个三角面（${format}）` }
      }
      return { ok: true, format, model }
    }

    /** 认不出格式时把开头几个字节打出来：比「未知格式」有用得多。 */
    function previewBytes(bytes) {
      const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
      const head = []
      for (let index = 0; index < Math.min(16, view.length); index += 1) {
        const byte = view[index]
        head.push(byte >= 32 && byte < 127 ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`)
      }
      return head.length ? `"${head.join('')}"` : '（空文件）'
    }

    /**
     * 读一份外部网格：校验、量包围盒、算居中平移量。
     *
     * 只在**读进来那次**跑一遍。之后零件上留的是顶点数组本身（板子存盘时跟着走），
     * 每次编译不再重量——一块一万面的模型量一遍包围盒要几十毫秒，
     * 拖动视角时按帧跑就是灾难。
     *
     * 退化面直接丢：STL 里「零面积三角形」很常见（导出器把退化面也写了进去），
     * 留着它们会让法线算出 0 向量，最后渲染成一块黑斑。
     */
    function readExternalMesh(raw, field, warnings) {
      if (!raw || typeof raw !== 'object') return null
      const sourceVerts = Array.isArray(raw.verts) ? raw.verts : Array.isArray(raw.vertices) ? raw.vertices : null
      const sourceFaces = Array.isArray(raw.faces) ? raw.faces : Array.isArray(raw.triangles) ? raw.triangles : null
      if (!sourceVerts || !sourceVerts.length || !sourceFaces || !sourceFaces.length) return null

      const verts = []
      for (const point of sourceVerts) {
        if (!Array.isArray(point) || point.length < 3) continue
        if (!finiteNumber(point[0]) || !finiteNumber(point[1]) || !finiteNumber(point[2])) continue
        verts.push([point[0], point[1], point[2]])
      }
      if (!verts.length) return null

      const faces = []
      let dropped = 0
      for (const face of sourceFaces) {
        const rawIndices = Array.isArray(face) ? face : face && (face.indices || face.v)
        if (!Array.isArray(rawIndices)) {
          dropped += 1
          continue
        }
        const indices = []
        for (const value of rawIndices) {
          const index = Math.round(value)
          if (index >= 0 && index < verts.length) indices.push(index)
        }
        if (indices.length < 3) {
          dropped += 1
          continue
        }
        faces.push({ indices })
      }
      if (!faces.length) return null
      if (dropped) warnings.push(`${field}.mesh：丢掉 ${dropped} 个坏面（点不够或下标越界）`)

      // 包围盒 → 尺寸与中心。中心同时就是「挪到原点」要减掉的那个量。
      let minX = Infinity
      let minY = Infinity
      let minZ = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      let maxZ = -Infinity
      for (const point of verts) {
        if (point[0] < minX) minX = point[0]
        if (point[1] < minY) minY = point[1]
        if (point[2] < minZ) minZ = point[2]
        if (point[0] > maxX) maxX = point[0]
        if (point[1] > maxY) maxY = point[1]
        if (point[2] > maxZ) maxZ = point[2]
      }
      const size = [maxX - minX, maxY - minY, maxZ - minZ]
      // 完全扁的模型（单张薄片）有一边会是 0：extent 里出现 0 会让干涉判定退化，
      // 夹到一个极小的正数，语义上仍然是「很薄」，但不会除零。
      const dims = size.map((value) => (value > 1e-6 ? value : 0.01))
      const offset = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2]
      return { mesh: { verts, faces }, dims, offset }
    }

    function localMesh(part) {
      const dims = part.dims
      const features = part.features || []
      switch (part.shape) {
        case 'box':
        case 'plate':
          return boxMesh(dims[0], dims[1], dims[2], features, part.detail)
        case 'cylinder':
        case 'rod':
        case 'sleeve': {
          const inner = part.hole || (part.shape === 'sleeve' ? dims[0] * 0.55 : 0)
          const mesh = cylinderMesh(dims[0], dims[1], inner)
          if (inner) markInnerWall(mesh, inner / 2)
          return mesh
        }
        case 'sphere':
          return lathe(sphereProfile(dims[0]), SEGMENTS, false, false)
        case 'cone': {
          // 圆锥。写了 hole 就是「锥套」（入口导套、喇叭口、锥形衬套）——
          // 那类件天生是空的，竹管/轴要从中间穿过去。不写 hole 就是实心锥。
          //
          // 以前 cone 只会画实心圆锥：⌀60→⌀42 的「入口导套」里穿着 ⌀40 的竹管，
          // 小端 ⌀42 > ⌀40 明明穿得过去，却因为「cone 没有孔」被判成穿模 50mm。
          const h = dims[2] / 2
          const bore = finiteNumber(part.hole) && part.hole > 0 ? part.hole : 0
          if (bore > 0) {
            const ri = Math.min(bore / 2, Math.min(dims[0], dims[1]) / 2 - 0.2)
            if (ri > 0) {
              const mesh = lathe(
                [
                  [dims[0] / 2, -h],
                  [dims[1] / 2, h],
                  [ri, h],
                  [ri, -h],
                  [dims[0] / 2, -h],
                ],
                SEGMENTS,
                false,
                false,
              )
              markInnerWall(mesh, ri)
              return mesh
            }
          }
          return lathe([[dims[0] / 2, -h], [dims[1] / 2, h]], SEGMENTS, true, dims[1] > 1e-6)
        }
        case 'torus':
          return torusMesh(dims[0], Math.min(dims[1], dims[0] * 0.95))
        case 'capsule':
          return lathe(capsuleProfile(dims[0], dims[1]), SEGMENTS, false, false)
        // 外部网格：直接把读进来的顶点和面交出去。
        //
        // 唯一要做的手脚是**居中**：板子上所有零件的局部坐标都以自己为中心，
        // at 就是中心。外部模型的坐标是它自己的，可能是以某个角为原点——
        // 不居中，at 的语义就只对这一件不成立，摆放、贴合、干涉全跟着错位。
        case 'mesh':
          return externalMesh(part)
        // ---- 机构形态：轮廓真的按机构长出来 ---------------------------------
        case 'gear': {
          const teeth = Math.max(6, Math.round(part.teeth || 18))
          const holes = part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : []
          return prismMesh(gearProfile(dims[0] / 2, teeth), dims[1], holes)
        }
        case 'helical':
          return helicalMesh(dims[0] / 2, Math.max(6, Math.round(part.teeth || 18)), dims[1], part.helix, part.hole)
        case 'herringbone':
          return herringboneMesh(dims[0] / 2, Math.max(6, Math.round(part.teeth || 18)), dims[1], part.helix, part.hole)
        case 'bevel':
          return bevelMesh(dims[0] / 2, Math.max(6, Math.round(part.teeth || 18)), dims[1], part.hole)
        case 'sprocket': {
          const teeth = Math.max(6, Math.round(part.teeth || 18))
          const holes = part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : []
          return prismMesh(sprocketProfile(dims[0] / 2, teeth), dims[1], holes)
        }
        case 'pulley':
          return pulleyMesh(dims[0], dims[1], part.hole)
        case 'ratchet': {
          const teeth = Math.max(4, Math.round(part.teeth || 12))
          const holes = part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : []
          return prismMesh(ratchetProfile(dims[0] / 2, teeth), dims[1], holes)
        }
        case 'geneva': {
          const slots = Math.max(3, Math.round(part.slots || 4))
          const holes = part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : []
          return prismMesh(genevaProfile(dims[0] / 2, slots), dims[1], holes)
        }
        case 'cam': {
          const holes = part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : []
          return prismMesh(camProfile(dims[0] / 2, dims[1]), dims[2], holes)
        }
        case 'rack':
          return prismMesh(rackProfile(dims[0], dims[1], Math.max(4, Math.round(part.teeth || 16))), dims[2], featureHoles(features))
        case 'link': {
          const pin = linkPin(dims, features)
          const holes = [
            circle2D(-dims[0] / 2, 0, pin / 2, HOLE_SEGMENTS),
            circle2D(dims[0] / 2, 0, pin / 2, HOLE_SEGMENTS),
          ]
          for (const feature of features) {
            if (feature.kind !== 'bore') continue
            // 两端销孔已经画了，别叠成一个环套环（奇偶规则下会互相抵消）。
            if (Math.abs(Math.abs(feature.at[0]) - dims[0] / 2) < 1) continue
            holes.push(circle2D(feature.at[0], feature.at[1], feature.dia / 2, HOLE_SEGMENTS))
          }
          return prismMesh(linkProfile(dims[0], dims[1]), dims[2], holes)
        }
        case 'screw':
          return screwMesh(dims[0], dims[1], 1, part.detail)
        case 'worm':
          return wormMesh(dims[0], dims[1], part.starts || 1)
        case 'spring':
          return springMesh(dims[0], dims[1], dims[2])
        case 'bearing':
          return bearingMesh(dims[0], dims[1], dims[2])
        // ---- 紧固件与结构件 ------------------------------------------------
        case 'bolt':
          return boltMesh(dims[0], dims[1], dims[2], part.detail)
        case 'nut':
          return nutMesh(dims[0], dims[1], part.hole, part.detail)
        case 'washer':
          return washerMesh(dims[0], dims[1], dims[2])
        case 'yoke':
          return yokeMesh(dims[0], dims[1], dims[2], part.hole)
        case 'bracket':
          return bracketMesh(dims[0], dims[1], dims[2])
        case 'pin':
          // 圆柱销就是一根光杆 —— 和 cylinder 同一套画法，只是语义不同。
          return cylinderMesh(dims[0], dims[1], part.hole)
        default:
          return boxMesh(40, 40, 40, [])
      }
    }

    /**
     * 螺钉（原理模式）：杆 + 头。dims = [螺纹大径, 杆长, 头高]。
     *
     * 为什么不是真螺纹：一颗 M8×30 要几百个三角面才看得出螺纹，一块板装两百颗
     * 就上十万面，画板上根本分辨不出来。原理模式画「杆 + 头 + 内六角」，
     * 该认的地方（头在哪、杆多长、占了谁的空间）一个不少。
     * 要看真螺纹走「真实模式」（features 里声明 kind:'thread' 才长牙）。
     */
    /**
     * 螺钉（原理模式）：杆 + 头。dims = [螺纹大径, 杆长, 头高]。
     *
     * 为什么不是真螺纹：一颗 M8×30 要几百个三角面才看得出螺纹，一块板装两百颗
     * 就上十万面，画板上根本分辨不出来。原理模式画「杆 + 头 + 内六角」，
     * 该认的地方（头在哪、杆多长、占了谁的空间）一个不少。
     *
     * 真实模式（part.detail === 'real'）才真的把螺纹旋出来——那是给
     * 「要拿去加工 / 要看清配合」的时候用的，见 threadedShaftMesh。
     */
    function boltMesh(dia, length, headHeight, detail) {
      const d = Math.max(1, dia)
      // 头高缺省按大径的 0.7 估（ISO 4762 内六角头就是 0.7d）。
      const hh = headHeight > 0 ? headHeight : d * 0.7
      const headDia = boltHeadDia(d)
      const shaft = Math.max(0.5, length - hh)
      // 真实模式：杆上长出真正的螺旋牙。
      const mesh = detail === 'real' ? threadedShaftMesh(d, shaft, threadPitchOf(d)) : cylinderMesh(d, shaft, 0)
      // 杆往 −Z 长，头在 +Z 那一端：这样 at 就是「头底」，
      // 拧到底时 at 正好落在被连接件的表面上，位置好算。
      translateMesh(mesh, 0, 0, -shaft / 2)
      const head = cylinderMesh(headDia, hh, 0)
      // 内六角：凹进去的一个六边形坑（原理模式下这一下最像真螺钉）。
      //
      // 必须在**平移之前**挖：carveSocket 是按「顶面落在 z = headHeight/2」找顶圈的，
      // 而下面那行 translateMesh 会把头整体抬 hh/2（头要坐在杆顶上，z 从 −hh/2…+hh/2
      // 变成 0…hh）。顺序反了的话顶圈在 z=hh，一个点都找不到，carveSocket 直接
      // 早退返回——**坑根本没挖**，画出来是个光圆柱。
      // 实测：⌀10 的螺钉顶视图是个正圆，注释却写着「内六角」。
      const socket = hexProfile(d * 0.27, 6).map(([x, y]) => [x, y])
      carveSocket(head, socket, hh)
      translateMesh(head, 0, 0, hh / 2)
      // mergeMesh 返回的是新对象——直接 return，别再把旧的 mesh 丢掉头。
      return mergeMesh(mesh, head)
    }

    /** 粗牙螺纹的螺距（近似 ISO 261 粗牙系列）；超出表的按 1.25×√d 估。 */
    function threadPitchOf(dia) {
      const d = Math.max(1, dia)
      const coarse = { 3: 0.5, 4: 0.7, 5: 0.8, 6: 1, 8: 1.25, 10: 1.5, 12: 1.75, 16: 2, 20: 2.5, 24: 3 }
      if (coarse[d]) return coarse[d]
      // 落在两档之间就按小的那档（细牙更接近真实的小螺钉）。
      let picked = 0
      for (const key of Object.keys(coarse).map(Number).sort((a, b) => a - b)) {
        if (key <= d) picked = key
      }
      return picked ? coarse[picked] : Math.max(0.35, 1.25 * Math.sqrt(d) * 0.45)
    }

    /**
     * 真实模式的螺纹杆：一条真的螺旋牙绕轴转上去。
     *
     * 做法：沿轴向走一圈螺旋，牙型是 60° 三角牙（内径 → 中径 → 外径 循环）。
     * 每一段用「牙面那一点 + 芯轴上对应那一点」连成一条窄带——这是螺纹的画法，
     * 面数按每圈 10 段控制，200 圈也才两千面，不会像真布尔螺纹那样爆掉。
     *
     * 注意：这是**画出来**的真螺纹，不参与干涉判定（干涉按 OBB 粗判）。
     * 它的用途是「导出 / 看图 / 交给别人加工」时螺纹确实在模型里。
     */
    function threadedShaftMesh(dia, length, pitch) {
      const rMajor = Math.max(0.6, dia / 2)
      const p = Math.max(0.2, pitch)
      // 60° 牙型：牙高 = 0.6134·p。M10×1.5 → 牙顶 ⌀10、牙根 ⌀8.16。
      const rMinor = Math.max(0.3, rMajor - 0.6134 * p)
      // 牙脊走在中径上、半径正好是「到牙顶的距离」——于是这根管子**一头贴着牙根、
      // 一头顶着牙顶**，绕起来就是一条真正的 60° 三角牙，而不是一条飘在旁边的带子。
      const rPitch = (rMajor + rMinor) / 2
      const ridge = Math.max(0.15, (rMajor - rMinor) / 2)
      // 芯杆：牙根以下实心。它和牙脊管在 rMinor 处相接，两头自带端面。
      const core = cylinderMesh(rMinor * 2, length, 0)
      // 牙脊管的两头要缩进来一个 ridge：扫掠管在每个路径点上都长出一个半径 ridge
      // 的截面，路径直接跑满全长的话，端头会各鼓出 ridge 那么一截（实测 ⌀8 螺栓
      // 底部超出 0.332mm，包络 30 → 30.33，两种模式的包络就对不上了）。
      // 缩进去之后螺纹刚好收在零件端面以内，包络不受显示模式影响。
      const span = Math.max(1e-3, length - ridge * 2)
      const ridgeTube = sweepTube(helixPath(rPitch, span, p, 0), ridge, 6)
      return mergeMesh(core, ridgeTube)
    }

    /**
     * 米制螺纹紧固件的标准尺寸（mm）。
     *
     * **为什么需要这张表**：螺栓、螺母、垫圈是**同一套标准**里的三个零件，
     * 它们的尺寸由同一个 M 规格决定，互相之间必须对得上——
     *   M6 螺栓的头 ⌀10，配对边 10 的螺母、外 ⌀12 内 ⌀6.4 的垫圈。
     * 以前这三样全靠用户手填 dims，填错不报错：
     * 实测「M6 螺栓 + 对边 13 的螺母（那是 M8 的）」→ 0 error、0 clash，
     * 螺母内孔 8.45 套在 ⌀6 的杆上，画出来是一圈悬空的铁环。
     *
     * 数据来源：ISO 4762（内六角圆柱头）、ISO 4032（六角螺母）、ISO 7089（平垫圈）。
     * 缺的规格按内插/比例估，并在用了「估」的时候不声张——估得比拍脑袋准就够了。
     */
    const METRIC = {
      2: { head: 3.8, headHeight: 2, nutAF: 4, nutHeight: 1.6, washerOD: 4.5, washerID: 2.2 },
      2.5: { head: 4.5, headHeight: 2.5, nutAF: 5, nutHeight: 2, washerOD: 5.5, washerID: 2.7 },
      3: { head: 5.5, headHeight: 3, nutAF: 5.5, nutHeight: 2.4, washerOD: 7, washerID: 3.2 },
      4: { head: 7, headHeight: 4, nutAF: 7, nutHeight: 3.2, washerOD: 9, washerID: 4.3 },
      5: { head: 8.5, headHeight: 5, nutAF: 8, nutHeight: 4, washerOD: 10, washerID: 5.3 },
      6: { head: 10, headHeight: 6, nutAF: 10, nutHeight: 5, washerOD: 12, washerID: 6.4 },
      8: { head: 13, headHeight: 8, nutAF: 13, nutHeight: 6.5, washerOD: 16, washerID: 8.4 },
      10: { head: 16, headHeight: 10, nutAF: 16, nutHeight: 8, washerOD: 20, washerID: 10.5 },
      12: { head: 18, headHeight: 12, nutAF: 18, nutHeight: 10, washerOD: 24, washerID: 13 },
      14: { head: 21, headHeight: 14, nutAF: 21, nutHeight: 11, washerOD: 28, washerID: 15 },
      16: { head: 24, headHeight: 16, nutAF: 24, nutHeight: 13, washerOD: 30, washerID: 17 },
      20: { head: 30, headHeight: 20, nutAF: 30, nutHeight: 16, washerOD: 37, washerID: 21 },
      24: { head: 36, headHeight: 24, nutAF: 36, nutHeight: 19, washerOD: 44, washerID: 25 },
    }

    /** 认 "M6" / "m6" / "M6×20" / "6" → 6；认不出返回 0。 */
    function metricSizeOf(text) {
      if (finiteNumber(text)) return text > 0 ? text : 0
      if (typeof text !== 'string') return 0
      const match = /^\s*m?\s*(\d+(?:\.\d+)?)\s*(?:[x×*]\s*(\d+(?:\.\d+)?))?\s*$/i.exec(text)
      return match ? Number(match[1]) : 0
    }

    /**
     * 由 M 规格推一个标准件的整套尺寸。
     *
     * 表里没有的规格按最近的档等比缩放——工程上「M7」不存在，但用户写了也得给个答案，
     * 总比静默退回默认尺寸好。
     */
    function metricDimsOf(kind, size) {
      const d = metricSizeOf(size)
      if (!(d > 0)) return null
      const exact = METRIC[d]
      const spec = exact || scaleMetric(d)
      if (!spec) return null
      switch (kind) {
        case 'bolt':
          // dims = [螺纹大径, 杆长, 头高]；杆长用户必须给（它取决于夹紧厚度）。
          return { dia: d, head: round2(spec.head), headHeight: round2(spec.headHeight) }
        case 'nut':
          return { dims: [round2(spec.nutAF), round2(spec.nutHeight)], hole: d, acrossFlats: round2(spec.nutAF) }
        case 'washer':
          return { dims: [round2(spec.washerOD), round2(spec.washerID), round2(Math.max(0.8, d * 0.16))] }
        default:
          return null
      }
    }

    /** 表里没有的规格：按上下两档线性内插；超大/超小按最近档等比。 */
    function scaleMetric(d) {
      const known = Object.keys(METRIC).map(Number).sort((a, b) => a - b)
      if (!known.length) return null
      if (d <= known[0]) return METRIC[known[0]]
      if (d >= known[known.length - 1]) {
        const base = METRIC[known[known.length - 1]]
        const k = d / known[known.length - 1]
        return {
          head: base.head * k,
          headHeight: base.headHeight * k,
          nutAF: base.nutAF * k,
          nutHeight: base.nutHeight * k,
          washerOD: base.washerOD * k,
          washerID: base.washerID * k,
        }
      }
      let lower = known[0]
      let upper = known[known.length - 1]
      for (let index = 0; index < known.length - 1; index += 1) {
        if (known[index] <= d && d <= known[index + 1]) {
          lower = known[index]
          upper = known[index + 1]
          break
        }
      }
      const t = (d - lower) / (upper - lower)
      const a = METRIC[lower]
      const b = METRIC[upper]
      const mix = (key) => a[key] + (b[key] - a[key]) * t
      return {
        head: mix('head'),
        headHeight: mix('headHeight'),
        nutAF: mix('nutAF'),
        nutHeight: mix('nutHeight'),
        washerOD: mix('washerOD'),
        washerID: mix('washerID'),
      }
    }

    /** 内六角圆柱头的头径（ISO 4762）；表里没有的按 1.5d 估。 */
    function boltHeadDia(dia) {
      const d = finiteNumber(dia) ? dia : 0
      if (!(d > 0)) return 1
      const spec = METRIC[d] || scaleMetric(d)
      return spec ? Math.max(d + 0.5, spec.head) : Math.max(d + 1, d * 1.5)
    }

    /**
     * 螺母：正六棱柱 + 中心孔。dims = [对边宽, 厚]，hole 缺省按 M 系列估。
     *
     * 真实模式（detail:'real'）下内孔画成真的内螺纹：孔壁上绕着一圈螺旋牙。
     * 内螺纹在画法上就是「孔 + 一圈露出来的牙」，所以用同样的螺旋带、半径反过来。
     */
    function nutMesh(width, thickness, hole, detail) {
      const w = Math.max(2, width)
      const t = Math.max(0.4, thickness)
      const inner = hole > 0 ? hole : nutBoreFor(w)
      const body = prismMesh(hexProfile(w / 2, 6), t, [circle2D(0, 0, inner / 2, HOLE_SEGMENTS)])
      if (detail !== 'real') return body
      // 内螺纹：一小段螺旋牙贴在孔壁上（牙尖朝轴心）。
      const pitch = threadPitchOf(inner)
      const thread = threadedShaftMesh(inner + 0.2 * pitch, t, pitch)
      // 把牙「翻」到孔壁上：半径落在内孔附近，看起来就是孔里的一圈牙。
      const rInner = inner / 2
      for (const point of thread.verts) {
        const radius = Math.hypot(point[0], point[1]) || 1
        const target = rInner + (radius - rInner) * 0.45
        point[0] = (point[0] / radius) * target
        point[1] = (point[1] / radius) * target
      }
      return mergeMesh(body, thread)
    }

    /** 垫圈：一个扁环。dims = [外径, 内径, 厚]。 */
    function washerMesh(outer, inner, thickness) {
      const o = Math.max(1, outer)
      const i = inner > 0 && inner < o ? inner : o * 0.52
      const t = Math.max(0.2, thickness)
      return prismMesh(circle2D(0, 0, o / 2, HOLE_SEGMENTS), t, [circle2D(0, 0, i / 2, HOLE_SEGMENTS)])
    }

    /** 六角对边宽 → 孔径的粗估（M8 对边 13、孔 8.4 ≈ 0.65w）。 */
    function nutBoreFor(width) {
      return width * 0.65
    }

    /**
     * 叉架：U 形，托住轴端 / 卡住销子的那种。
     * dims = [宽, 高, 厚]，槽口朝 +Y，槽宽缺省按 0.5 倍宽。
     *
     * 轮廓画成「冂」形：两条腿 + 底，槽从顶部开进去。
     * 这类件在装配里专门解决「轴的一端怎么固定」——以前只能拿两个方块拼，
     * 拼出来的东西既不像零件、也认不出是个叉架。
     */
    function yokeMesh(width, height, thickness, slot) {
      const w = Math.max(4, width)
      const h = Math.max(4, height)
      const t = Math.max(0.6, thickness)
      const sw = slot > 0 && slot < w * 0.9 ? slot : w * 0.5
      const halfW = w / 2
      const halfS = sw / 2
      const top = h / 2
      const bottom = -h / 2
      // 从底部左角开始，逆时针绕一圈（中间是那条槽）。
      const loop = [
        [-halfW, bottom],
        [halfW, bottom],
        [halfW, top],
        [halfS, top],
        [halfS, bottom + h * 0.42],
        [-halfS, bottom + h * 0.42],
        [-halfS, top],
        [-halfW, top],
      ]
      return prismMesh(loop, t, [])
    }

    /**
     * 角码（L 形支架）：两块板成直角。dims = [长, 宽, 板厚]。
     * 轮廓是 L，沿厚度方向挤出——装配里最便宜的连接件，也最能体现「两件怎么固定」。
     */
    function bracketMesh(length, width, thickness) {
      const l = Math.max(4, length)
      const w = Math.max(4, width)
      const t = Math.max(0.6, Math.min(thickness, Math.min(l, w) / 3))
      const loop = [
        [0, 0],
        [l, 0],
        [l, t],
        [t, t],
        [t, w],
        [0, w],
      ]
      return prismMesh(loop, t, [])
    }

    /**
     * 多边形面的法线。
     *
     * **不能只看前三个点**（ab×ac）。那个做法对三角形是对的，对多边形是错的：
     * 一个 n 边形的「前三个点」只覆盖了它一小段边缘，如果那段边缘正好拐了个凹角
     * （齿轮的齿槽、链轮的齿根、齿条两齿之间、L 形角码的拐角），
     * 叉积的方向和整张面真正的朝向**正好相反**。
     *
     * 实测：链轮、棘轮的顶盖法线算成了 −Z。这个渲染器不做背面剔除，
     * 所以画面上不会「缺一块」，但明暗按 −Z 算，顶盖会偏暗（1/1.35）；
     * 真正的硬伤在导出：TESSELLATED_SOLID 里那张端面绕向反了，
     * 有符号体积少掉 1/3（实测 1.500 倍，槽轮 3.000 倍）。
     *
     * 正确做法：对「以第一个点为扇心的扇形分解」逐片叉积再求和。每个三角片
     * 按它自己的面积带符号累加，凹角那一片会被周围的片抵消，剩下的是真正的面积矢量
     * （Newell 法，三维也适用）。副产品：向量长度 = 2×面积，退化面自动落回 [0,0,0]。
     */
    function faceNormal(verts, indices) {
      if (!indices || indices.length < 3) return [0, 0, 0]
      const origin = verts[indices[0]]
      let nx = 0
      let ny = 0
      let nz = 0
      for (let index = 1; index + 1 < indices.length; index += 1) {
        const p = verts[indices[index]]
        const q = verts[indices[index + 1]]
        const ux = p[0] - origin[0]
        const uy = p[1] - origin[1]
        const uz = p[2] - origin[2]
        const vx = q[0] - origin[0]
        const vy = q[1] - origin[1]
        const vz = q[2] - origin[2]
        nx += uy * vz - uz * vy
        ny += uz * vx - ux * vz
        nz += ux * vy - uy * vx
      }
      const length = Math.hypot(nx, ny, nz)
      if (length < 1e-12) return [0, 0, 0]
      return [nx / length, ny / length, nz / length]
    }

    const LIGHT = (() => {
      const raw = [-0.35, -0.55, 0.76]
      const length = Math.hypot(raw[0], raw[1], raw[2])
      return [raw[0] / length, raw[1] / length, raw[2] / length]
    })()

    function shadeColor(hex, normal) {
      const lambert = Math.max(0, normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2])
      return { fill: scaleColor(hex, 0.74 + 0.34 * lambert), stroke: scaleColor(hex, 0.52) }
    }

    // ---------------------------------------------------------------------------
    // 传动副：带 / 链 / 啮合
    // ---------------------------------------------------------------------------

    /** 圆盘类零件的有效半径（带、链、啮合都按这个半径算切点）。 */
    function roundOf(part) {
      if (!part) return null
      let diameter = 0
      switch (part.shape) {
        case 'gear':
        case 'helical':
        case 'herringbone':
        case 'bevel':
          diameter = part.dims[0]
          break
        case 'sprocket':
        case 'cylinder':
        case 'rod':
        case 'sleeve':
        case 'ratchet':
        case 'geneva':
        case 'bearing':
          diameter = part.dims[0]
          break
        case 'pulley':
          // 带绕在轮缘上，不是埋在 V 槽里；贴着外径画才看得见。
          diameter = part.dims[0] * 0.995
          break
        case 'worm':
        case 'screw':
          // 蜗杆也是「Φ×长」的轴向件：它和蜗轮啮合，中心距按这两个分度圆半径算。
          diameter = part.dims[0]
          break
        default:
          return null
      }
      const axis = applyMatrix(rotationMatrix(part.rot || [0, 0, 0]), [0, 0, 1])
      const pitch = GEAR_SHAPES.includes(part.shape) || part.shape === 'sprocket' ? part.dims[0] / 2 : diameter / 2
      return { radius: diameter / 2, pitch, axis, center: part.at || [0, 0, 0] }
    }

    function centerGap(a, b, axis) {
      const delta = [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
      const along = delta[0] * axis[0] + delta[1] * axis[1] + delta[2] * axis[2]
      const planar = [delta[0] - along * axis[0], delta[1] - along * axis[1], delta[2] - along * axis[2]]
      return { planar: Math.hypot(planar[0], planar[1], planar[2]), along, delta }
    }

    /**
     * 两条**异面直线的公垂线距离**——交错轴传动（蜗杆副、准双曲面）的中心距就是它。
     *
     * 为什么不能沿用 centerGap(...).planar：那个是「到第一条轴的垂直距离」，等于
     * 假设第二条轴的轴心就落在垂足上。可蜗轮是**沿自己的轴**摆开的，偏出去的那段
     * 会被算进距离里。实测：蜗杆轴 +X、蜗轮轴 −Y、沿蜗轮轴各偏 0/5/10/20/−30mm，
     * 真实中心距始终是 32，planar 却给出 32.00/32.39/33.53/37.74/43.86——
     * 偏到 20mm 就开始误报（容差 2.56）。一块板上蜗轮沿轴偏个十几毫米很常见。
     *
     * 方向取两轴叉积（已归一化），距离就是 delta 在该方向上的投影。
     * 两轴平行时叉积退化，返回 null 让调用方自己决定怎么退。
     */
    function commonPerpendicular(a, b, axisA, axisB) {
      if (!Array.isArray(a && a.at) || !Array.isArray(b && b.at)) return null
      const del = [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
      const cross = crossNorm(axisA, axisB)
      if (!cross) return null
      return Math.abs(dot3(del, cross))
    }

    /**
     * 两个锥齿轮是不是一对**相交轴**锥齿副（节锥相切）。
     *
     * 返回 { gap, reachA, reachB } 或 null（不成立）。判据只有三条：
     *   1. 两轴不平行（den > 1e-4）——锥齿副是相交轴，平行轴上的两只锥齿是真撞了；
     *   2. 两条轴线**真的相交**（异面直线最近距离 gap ≤ 0.5mm）；
     *   3. 交点落在两件自己的尺度范围内，不是「远处理论上相交」。
     *
     * ⚠ 这条判据**故意**不去验证节锥角/锥距，理由：本代码库里的 bevel 其实是个
     * **直齿圆柱**（bevelMesh 按 dims[0]/2 的半径、dims[1] 的宽画，再往小端收 0.55），
     * 模型里根本没有节锥角这个自由度。硬凑一个「节锥相切」的公式，只会得到一个
     * 看似严谨、实则和真几何无关的数字（试过 `|√(rA²+rB²) − 中心距| ≤ 齿宽·0.6`，
     * 真板子上算出 4.525 > 3.840 直接判失败：那式子假设 OBB 中心在外锥距上，
     * 而实际中心在齿宽中点，差半个齿宽）。
     *
     * 所以它的定位是**降噪 + 认副**，不是精确判定：真正该拦的错——平行轴、
     * 交错轴、离得老远的两个锥齿——都被上面三条挡住了。
     *
     * 抽成函数是因为它有两个调用方，而它们**必须**用同一套判据：
     *   contactOf  —— 把它们从「穿模 error」降成「配合 warn」（不然 4 对好好的
     *                 锥齿副会被报成穿了 8mm）；
     *   mechsOf    —— 把它们认成一条传动副（不然锥齿盘永远没有转速，动画里一动不动）。
     * 从前 mechsOf 完全不认锥齿副，于是 `spinsOf` 推转速时走到刀锥齿盘就断了：
     * 真板子上 4 个角锥齿轮 + 4 个刀锥齿盘共 8 件，只有 4 个刀锥齿盘拿到转速
     * （靠同轴串联从刀轴传过来的），4 个角锥齿轮一个转数都没有。
     */
    function bevelPairGap(a, b) {
      if (!a || !b) return null
      if (a.shape !== 'bevel' || b.shape !== 'bevel') return null
      if (!Array.isArray(a.at) || !Array.isArray(b.at)) return null
      const A = axisOfPart(a)
      const B = axisOfPart(b)
      const u = [a.at[0] - b.at[0], a.at[1] - b.at[1], a.at[2] - b.at[2]]
      const bb = dot3(A, B)
      const den = 1 - bb * bb
      // den → 0 = 两轴平行。锥齿对不可能是平行轴，直接不成立。
      if (!(den > 1e-4)) return null
      const dd = dot3(u, A)
      const ee = dot3(u, B)
      const t = (bb * ee - dd) / den
      const s = (ee - bb * dd) / den
      const pa = [a.at[0] + A[0] * t, a.at[1] + A[1] * t, a.at[2] + A[2] * t]
      const pb = [b.at[0] + B[0] * s, b.at[1] + B[1] * s, b.at[2] + B[2] * s]
      const gap = Math.hypot(pa[0] - pb[0], pa[1] - pb[1], pa[2] - pb[2])
      const reachA = Math.hypot(a.at[0] - pa[0], a.at[1] - pa[1], a.at[2] - pa[2])
      const reachB = Math.hypot(b.at[0] - pb[0], b.at[1] - pb[1], b.at[2] - pb[2])
      const limitA = Math.max(a.extent[0], a.extent[2]) * 1.5 + 2
      const limitB = Math.max(b.extent[0], b.extent[2]) * 1.5 + 2
      if (!(gap <= 0.5) || !(reachA <= limitA) || !(reachB <= limitB)) return null
      return { gap, reachA, reachB }
    }

    // ---------------------------------------------------------------------------
    // 啮合求解：声明 kind:"mesh" 就该真的咬上 —— 摆到中心距上 + 齿槽对上
    // ---------------------------------------------------------------------------

    /**
     * 把「声明了啮合的那些件」拆成「谁跟着谁解」，让结果与 links 的书写顺序无关。
     *
     * 一轮啮合就是一根轴系：谁先落到位置上，其余的就跟着它摆。这里取「原本已有坐标的那一件」
     * 当作根（通常就是用户显式摆好的主动轮）；全都没坐标时按**零件在板上的数组顺序**取第一件
     * ——绝不能按 links 的顺序取，否则同一张图换个写法就算出不同的位置（实测 g3 在 150 和 123
     * 之间跳）。同一根轴上其余件都挂在离根最近的那一件上。
     *
     * 返回值里每项是一条待解的约束：{ driven, driver }。
     */
    function meshesToSolve(links, byId, warnings, parts) {
      // 「谁先在板上」用零件数组的下标，不是我遍历 links 的先后——后者正是要消灭的东西。
      const rankOf = (part) => {
        const at = (parts || []).indexOf(part)
        return at < 0 ? Number.MAX_SAFE_INTEGER : at
      }
      const rank = (part) => rankOf(part)
      const pairs = []
      for (const link of links) {
        if (link.mech !== true || link.kind !== 'mesh') continue
        const a = byId.get(link.a)
        const b = byId.get(link.b)
        if (!a || !b) continue
        const A = roundOf(a)
        const B = roundOf(b)
        if (!A || !B) continue
        if (!(A.pitch + B.pitch > 0)) continue
        // 锥齿本来就是相交轴，和直齿不是一个算法；这里只解同轴啮合。
        if (a.shape === 'bevel' || b.shape === 'bevel') continue
        pairs.push({ a, b })
      }
      if (!pairs.length) return []

      // 并查集把「一根轴系」里的人凑到一起。
      const parent = new Map()
      const find = (id) => {
        let root = id
        while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)
        while (parent.has(id) && parent.get(id) !== id) {
          const next = parent.get(id)
          parent.set(id, root)
          id = next
        }
        return root
      }
      const union = (x, y) => {
        const rx = find(x)
        const ry = find(y)
        if (rx !== ry) parent.set(rx, ry)
      }
      for (const pair of pairs) {
        if (!parent.has(pair.a.id)) parent.set(pair.a.id, pair.a.id)
        if (!parent.has(pair.b.id)) parent.set(pair.b.id, pair.b.id)
        union(pair.a.id, pair.b.id)
      }

      const groups = new Map()
      for (const pair of pairs) {
        const root = find(pair.a.id)
        if (!groups.has(root)) groups.set(root, [])
        groups.get(root).push(pair)
      }

      const out = []
      for (const group of groups.values()) {
        const members = []
        const addMember = (part) => {
          if (!members.some((item) => item.id === part.id)) members.push(part)
        }
        for (const pair of group) {
          addMember(pair.a)
          addMember(pair.b)
        }
        // 成员一律按"谁先在板上"排，跟 links 怎么写无关。
        members.sort((a, b) => rank(a) - rank(b))
        // 根：原本就摆好了坐标的那一件（用户亲手摆的主动轮）；都没摆就取板上第一件。
        const seated = members.find((part) => Array.isArray(part.at))
        const root = seated || members[0]
        // 广度优先：每条边都让「已就位的那端」去带另一端，活成一条链。
        // 同一层里也按板上顺序走，避免链的形状取决于 links 的书写顺序。
        const chain = []
        const placed = new Set([root.id])
        let frontier = [root]
        while (frontier.length) {
          const next = []
          for (const driver of frontier) {
            for (const pair of group) {
              const other = driver.id === pair.a.id ? pair.b : driver.id === pair.b.id ? pair.a : null
              if (!other || placed.has(other.id)) continue
              placed.add(other.id)
              chain.push({ driven: other, driver })
              next.push(other)
            }
          }
          next.sort((a, b) => rank(a) - rank(b))
          frontier = next
        }
        // 剩下的（理论上不会走到）按板上顺序接上，别留一条没解的边。
        for (const part of members) {
          if (!placed.has(part.id)) {
            placed.add(part.id)
            chain.push({ driven: part, driver: root })
          }
        }
        out.push(...chain)
      }
      return out
    }

    /**
     * 解一条啮合约束：把从动轮摆到「分度圆相切」的中心距上，相位解成齿对槽。
     *
     * 位置：连心线方向保持从动轮当前相对主动轮的方向（用户摆在哪一侧就留在哪一侧），
     * 只把距离改成 r1+r2；两心正好重合时随便挑一个垂直方向，别拿 NaN 去污染 at。
     *
     * 相位：齿廓的约定是「本地 0° 落在槽心，半个齿距处是齿心」，记
     *   t(φ) = (φ − rot)/step − 0.5      // 0 = 齿心，0.5 = 槽心
     * 外啮合要求两轮在连心线上的相位互补（一个吐齿，一个让槽）：
     *   t_A(θ) + t_B(θ+180) ≡ 0.5  (mod 1)
     * 解出从动轮 rot[2] = θ + 180 − stepB·(1.5 − (θ − rotA)/stepA)，已用 1152 组齿数/角度
     * 组合数值验算，残差 1e-14。只在两轮都正放时解（那样相位就是 rot[2]）；斜着摆的由
     * 画板按齿数错半齿示意。
     */
    function solveMesh(mesh, byId) {
      const driver = byId.get(mesh.driver.id)
      const driven = byId.get(mesh.driven.id)
      if (!driver || !driven) return false
      // 主动轮还没就位：这一轮先跳过。
      if (!Array.isArray(driver.at)) return false
      const A = roundOf(driver)
      const B = roundOf(driven)
      if (!A || !B) return true
      const want = A.pitch + B.pitch
      if (!(want > 0)) return true

      if (driven.place || driven.insert) {
        // 被另一条约束钉住了：中心距只能由那条算，这里别抢。
        return true
      }

      // 同轴：主动轮正放、从动轮却歪着，就把从动轮摆正（用户手写的 rot 不动）。
      if (driven.rotGiven !== true && Math.abs(dot3(A.axis, B.axis)) < 0.995) {
        driven.rot = (driver.rot || [0, 0, 0]).slice()
        driven.axisSolved = true
      }

      const axis = applyMatrix(rotationMatrix(driven.rot || [0, 0, 0]), [0, 0, 1])
      // 连心线方向：沿用快照里记下的方位（用户摆在从动轮哪一侧就留在哪一侧）。
      // 没有快照就取主动轮自己的 +X 方向——那正是自动排布的走向，
      // 否则首次摆放会莫名其妙落到主动轮左边（crossNorm 出来是 −X）。
      let u = mesh.side
      if (!u) {
        // 链条上第二段往后：主动轮自己就是被上一级摆到 +X 侧的，
        // 直接沿用「主动轮相对它上一级的方位」比重新推一遍稳得多。
        const inherited = mesh.driver.meshed && mesh.driver.meshSide
        if (inherited) {
          u = mesh.driver.meshSide
        } else {
          const localX = applyMatrix(rotationMatrix(mesh.driver.rot || [0, 0, 0]), [1, 0, 0])
          // 投影到「垂直于轴」的平面里，保证连心线真的横着。
          const alongX = dot3(localX, axis)
          const flatX = [localX[0] - axis[0] * alongX, localX[1] - axis[1] * alongX, localX[2] - axis[2] * alongX]
          const lengthX = Math.hypot(flatX[0], flatX[1], flatX[2])
          u = lengthX > 1e-6 ? [flatX[0] / lengthX, flatX[1] / lengthX, flatX[2] / lengthX] : [1, 0, 0]
        }
      }
      // 记下这一级用的方位，链上下一级可以照抄，免得每级都独立推一次、越推越歪。
      driven.meshSide = u.slice()
      // 从动轮此刻还没有 at（进求解前清掉了），所以轴向间距按上一版记下的方位算，
      // 新版第一次摆、没有方位时就落在同一端面上——平齐总比凭空错开一截好解释。
      const along = mesh.along || 0
      driven.at = [
        driver.at[0] + u[0] * want + axis[0] * along,
        driver.at[1] + u[1] * want + axis[1] * along,
        driver.at[2] + u[2] * want + axis[2] * along,
      ]
      delete driven.auto
      driven.meshed = { driver: driver.id, distance: round2(want) }

      if (driven.teeth && driver.teeth && driven.rotGiven !== true) {
        const rot = driven.rot || [0, 0, 0]
        const rotA = driver.rot || [0, 0, 0]
        const flatA = Math.abs(rotA[0]) < 1e-6 && Math.abs(rotA[1]) < 1e-6
        const flatB = Math.abs(rot[0]) < 1e-6 && Math.abs(rot[1]) < 1e-6
        if (flatA && flatB) {
          const stepA = 360 / driver.teeth
          const stepB = 360 / driven.teeth
          const theta = (Math.atan2(u[1], u[0]) * 180) / Math.PI
          let phase = theta + 180 - stepB * (1.5 - (theta - rotA[2]) / stepA)
          phase %= stepB
          // 落到 (−180, 180]：一个齿距之内取最短的那个等价角，别写出 300° 这种。
          if (phase > 180) phase -= 360
          if (phase < -180) phase += 360
          driven.rot = [rot[0], rot[1], Math.round(phase * 1000) / 1000]
          driven.phaseSolved = true
        }
      }
      return true
    }

    // ---------------------------------------------------------------------------
    // 齿条 / 蜗杆：也是约束，也每版重算
    // ---------------------------------------------------------------------------

    /**
     * 齿条：齿轮的分度圆要**切在齿条的分度线**上。
     *
     * 齿条的齿朝自身 +Y 边（见 rackProfile：齿槽沿 X 排开、齿顶在 +Y 那侧），
     * 所以「分度线」就是齿条中心沿 +Y 偏移 高度/2 − 齿高 的那条线，
     * 齿轮中心要落在它外面一个分度圆半径的地方。
     *
     * 和啮合一样：用户亲手写死坐标的件不动，交给检查去报。
     */
    function racksToSolve(links, byId, parts) {
      const rankOf = (part) => {
        const at = (parts || []).indexOf(part)
        return at < 0 ? Number.MAX_SAFE_INTEGER : at
      }
      const out = []
      for (const link of links) {
        if (link.mech !== true || link.kind !== 'rack') continue
        const pa = byId.get(link.a)
        const pb = byId.get(link.b)
        if (!pa || !pb) continue
        const gear = pa.shape === 'rack' ? pb : pa
        const rack = pa.shape === 'rack' ? pa : pb
        if (rack.shape !== 'rack') continue
        if (gear.shape === 'rack') continue
        const info = roundOf(gear)
        if (!info) continue
        out.push({ driver: rack, driven: gear, info, rank: rankOf(gear) })
      }
      // 一个齿轮只能被一条齿条驱动（多齿条就是过约束了）：取板上最靠前的那条，其余交检查。
      out.sort((a, b) => a.rank - b.rank)
      const seen = new Set()
      return out.filter((item) => {
        if (seen.has(item.driven.id)) return false
        seen.add(item.driven.id)
        return true
      })
    }

    /**
     * 检查齿轮齿条那一对：齿轮中心到齿条分度线的距离要等于分度圆半径。
     * 齿条不是圆盘，roundOf 对它返回 null，所以这条检查不能挂在「两件都得有分度圆」那个前提上。
     */
    function checkRackGap(a, b, issues, roundOfPart) {
      const rack = a.shape === 'rack' ? a : b
      const gear = rack === a ? b : a
      if (rack.shape !== 'rack') return
      const info = roundOfPart(gear)
      if (!info || !Array.isArray(rack.at) || !Array.isArray(gear.at)) return
      const line = rackPitchLine(rack)
      const delta = [gear.at[0] - line.point[0], gear.at[1] - line.point[1], gear.at[2] - line.point[2]]
      const off = Math.abs(dot3(delta, line.normal))
      const want = info.pitch
      if (off - want > Math.max(2, want * MESH_GAP_TOL)) {
        issues.push({
          code: 'fit',
          level: 'warn',
          parts: [rack.id, gear.id],
          message: `齿条 ${labelOf(rack)}×${labelOf(gear)} 的分度线到齿轮中心 ${round2(off)} ≠ 分度圆半径 ${round2(want)}`,
          hint: '齿条的分度线要和齿轮的分度圆相切；差得远就是一个悬空、一个插进去',
        })
      }
    }

    /** 齿条分度线：齿条本地 +Y 方向、离中心 高度/2 − 齿高 的那条线在世界里的位置。 */
    function rackPitchLine(rack) {
      const width = rack.dims[1]
      const length = rack.dims[0]
      const teeth = Math.max(1, Math.round(rack.teeth || 16))
      const pitch = length / teeth
      const height = Math.min(width * 0.32, pitch * 0.62)
      // 齿顶在 +Y，齿根在 +Y − 高度；分度线取齿高中线。
      const offset = width / 2 - height / 2
      const rotation = rotationMatrix(rack.rot || [0, 0, 0])
      const normal = applyMatrix(rotation, [0, 1, 0])
      return {
        point: [
          rack.at[0] + normal[0] * offset,
          rack.at[1] + normal[1] * offset,
          rack.at[2] + normal[2] * offset,
        ],
        normal,
        tangent: applyMatrix(rotation, [1, 0, 0]),
        axis: applyMatrix(rotation, [0, 0, 1]),
      }
    }

    /**
     * 解一条齿条约束：把齿轮摆到「分度圆切齿条分度线」的位置上。
     *
     * 齿条自己不动（它是基准）。齿轮只沿分度线的法向调整，沿线方向保持用户摆的位置——
     * 那是「齿轮在齿条哪一段上」的意图，不该被求解器抹掉。
     */
    function solveRack(pair, byId) {
      const rack = byId.get(pair.driver.id)
      const gear = byId.get(pair.driven.id)
      if (!rack || !gear) return false
      if (!Array.isArray(rack.at)) return false
      const info = roundOf(gear)
      if (!info) return true
      const line = rackPitchLine(rack)
      const radius = info.pitch
      if (!(radius > 0)) return true

      const gearAxis = applyMatrix(rotationMatrix(gear.rot || [0, 0, 0]), [0, 0, 1])
      // 齿条分度线方向就是齿轮的轴线方向时，两者不是齿轮齿条关系（更像带/链），不解。
      if (Math.abs(dot3(gearAxis, line.axis)) < 0.9) {
        return true
      }

      // 沿线方向保留用户摆的位置：快照里记着「齿轮在齿条哪一段上」。没有快照就摆中间。
      const alongTangent = pair.along || 0
      // 齿轮在分度线的哪一侧就留在哪一侧，只把距离改成半径。
      // 首版没有快照（pair.side 未定义）时落在齿顶那侧——那是「齿轮咬在齿条上」的正常样子。
      const side = pair.side === undefined ? 1 : pair.side >= 0 ? 1 : -1
      const base = [
        line.point[0] + line.tangent[0] * alongTangent,
        line.point[1] + line.tangent[1] * alongTangent,
        line.point[2] + line.tangent[2] * alongTangent,
      ]
      gear.at = [
        base[0] + line.normal[0] * radius * side,
        base[1] + line.normal[1] * radius * side,
        base[2] + line.normal[2] * radius * side,
      ]
      delete gear.auto
      gear.racked = { rack: rack.id, radius: round2(radius) }
      return true
    }

    /**
     * 蜗杆：两轴垂直**交错**（不是相交），蜗杆的分度圆与蜗轮的分度圆相切。
     *
     * 蜗杆的轴是它自己的 +Z（wormMesh 绕 Z 长出螺旋），蜗轮的轴也是自己的 +Z；
     * 两者要垂直。蜗杆中心到蜗轮中心的距离 = 蜗杆分度圆半径 + 蜗轮分度圆半径。
     *
     * 只解「蜗轮」的位置（蜗杆是主动件，通常用户先摆它）。两件事一起做：
     *   1. 蜗轮轴摆成与蜗杆轴垂直；
     *   2. 蜗轮中心摆到中心距上，落在垂直于蜗杆轴的平面里。
     */
    function wormsToSolve(links, byId, parts) {
      const rankOf = (part) => {
        const at = (parts || []).indexOf(part)
        return at < 0 ? Number.MAX_SAFE_INTEGER : at
      }
      const out = []
      for (const link of links) {
        if (link.mech !== true || link.kind !== 'worm') continue
        const pa = byId.get(link.a)
        const pb = byId.get(link.b)
        if (!pa || !pb) continue
        const worm = pa.shape === 'worm' ? pa : pb.shape === 'worm' ? pb : null
        if (!worm) continue
        const wheel = worm === pa ? pb : pa
        if (wheel.shape === 'worm') continue
        const info = roundOf(wheel)
        if (!info) continue
        out.push({ driver: worm, driven: wheel, rank: rankOf(wheel) })
      }
      out.sort((a, b) => a.rank - b.rank)
      const seen = new Set()
      return out.filter((item) => {
        if (seen.has(item.driven.id)) return false
        seen.add(item.driven.id)
        return true
      })
    }

    function solveWorm(pair, byId) {
      const worm = byId.get(pair.driver.id)
      const wheel = byId.get(pair.driven.id)
      if (!worm || !wheel) return false
      if (!Array.isArray(worm.at)) return false
      const W = roundOf(worm)
      const G = roundOf(wheel)
      if (!W || !G) return true
      const want = W.pitch + G.pitch
      if (!(want > 0)) return true

      // 蜗轮轴必须与蜗杆轴**垂直**（两轴交错，不是相交）。用户没自己写 rot 就摆正它。
      //
      // 约定（实测 rotationMatrix）：rot=[90,0,yaw] 把本地 +Z 转到 (sin yaw, −cos yaw, 0)。
      // 蜗杆横放时轴沿 −Y，蜗轮要垂直 → 轴落在 XZ 平面。这里**先定目标轴再赋 rot**：
      // 光看「当前 rot 和蜗杆轴垂不垂直」不行——rot 被清空后默认是 +Z，
      // 恰好和 −Y 垂直，于是永远不解，蜗轮也就永远立不起来。
      const wormAxis = normalize3(applyMatrix(rotationMatrix(worm.rot || [0, 0, 0]), [0, 0, 1]))
      let wheelAxis
      if (wheel.rotGiven === true) {
        wheelAxis = applyMatrix(rotationMatrix(wheel.rot || [0, 0, 0]), [0, 0, 1])
      } else {
        const flat = [wormAxis[0], wormAxis[1], 0]
        const flatLen = Math.hypot(flat[0], flat[1])
        // 垂直于蜗杆轴的水平方向；蜗杆正好竖放时就随便挑一个。
        const target = flatLen > 1e-6 ? [-flat[1] / flatLen, flat[0] / flatLen, 0] : [1, 0, 0]
        wheelAxis = target
        // target 在水平面里 → rot 取 [90,0,yaw]，yaw 由 (sin yaw, −cos yaw, 0) = target 反解。
        if (Math.abs(wheelAxis[2]) < 0.98) {
          const yaw = Math.atan2(target[0], -target[1]) * (180 / Math.PI)
          wheel.rot = [90, 0, Math.round(yaw * 1000) / 1000]
        } else {
          // 目标轴几乎竖直：那蜗杆就是横的，不该走到这里——退回「轴朝 +Z」。
          wheel.rot = [0, 0, 0]
        }
        wheel.axisSolved = true
      }

      // 蜗杆是基准；蜗轮摆到中心距上。方向必须是**两轴公垂线**方向——
      // 蜗杆横放（轴沿 −Y）时，蜗轮该往水平面里摆开，不能挑到竖直方向上去，
      // 否则蜗轮会悬在蜗杆正上方、看着像两件不相干的东西。默认取 +X，与自动排布同向。
      const cross = crossNorm(wormAxis, wheelAxis)
      const guess =
        pair.side ||
        cross ||
        crossNorm(wormAxis, [0, 0, 1]) ||
        crossNorm(wormAxis, [1, 0, 0]) ||
        crossNorm(wormAxis, [0, 1, 0]) ||
        [1, 0, 0]
      // crossNorm 给的符号可能朝 −X，翻一下让首版落在 +X 那侧，和别处一致。
      const forward = guess[0] !== 0 ? guess[0] > 0 : guess[2] >= 0
      const direction = forward ? guess : [-guess[0], -guess[1], -guess[2]]
      wheel.at = [
        worm.at[0] + direction[0] * want,
        worm.at[1] + direction[1] * want,
        worm.at[2] + direction[2] * want,
      ]
      delete wheel.auto
      wheel.wormed = { worm: worm.id, distance: round2(want) }
      return true
    }

    /**
     * 板上声明的传动副 + 自动认出来的齿轮啮合（分度圆相切）。
     * 只补注释和带/链的实体，不动零件本身。
     */
    function mechsOf(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const byId = new Map(parts.map((part) => [part.id, part]))
      const mechs = []
      const seen = new Set()
      const add = (kind, a, b, extra) => {
        const key = kind + '|' + [a, b].sort().join('|')
        if (seen.has(key)) return
        seen.add(key)
        mechs.push(Object.assign({ kind, a, b }, extra || {}))
      }
      for (const link of (board && Array.isArray(board.links) ? board.links : [])) {
        if (!link || link.mech !== true) continue
        const pa = byId.get(link.a)
        const pb = byId.get(link.b)
        if (!pa || !pb) continue
        add(link.kind, pa.id, pb.id, { crossed: link.crossed === true })
      }
      for (let index = 0; index < parts.length; index += 1) {
        const a = parts[index]
        if (!GEAR_SHAPES.includes(a.shape) && a.shape !== 'sprocket') continue
        for (let other = index + 1; other < parts.length; other += 1) {
          const b = parts[other]
          if (!GEAR_SHAPES.includes(b.shape) && b.shape !== 'sprocket') continue
          const A = roundOf(a)
          const B = roundOf(b)
          if (!A || !B) continue
          const dot = A.axis[0] * B.axis[0] + A.axis[1] * B.axis[1] + A.axis[2] * B.axis[2]
          if (Math.abs(dot) < 0.98) continue
          const gap = centerGap(a, b, A.axis)
          const want = A.pitch + B.pitch
          if (Math.abs(gap.planar - want) > Math.max(1.2, want * 0.1)) continue
          add('mesh', a.id, b.id, { auto: true })
        }
      }

      // 蜗杆副也按几何认：两轴垂直、公垂线距离 = 两分度圆半径和。
      //
      // 这一段以前**没有**，于是只有 links 里显式写了 kind:"worm" 的才算传动副。
      // 后果很具体：一块板上四个蜗杆副摆得一点不差（32.00 就是 32.00），
      // mechsOf 一条都认不出来，spinsOf 于是只有动力源自己在转、下游 86 个回转件全不动，
      // 摘要却还理直气壮地说「传动副 0 处」——检查器看着一块装好的板子说它没装。
      //
      // inferDrive 里早就有这套判据了，只是它算的是「推测」，没进 mechsOf。
      // 判据放在这里、和齿轮啮合并列，才能让转速、动画、检查器共用同一套传动关系。
      for (let index = 0; index < parts.length; index += 1) {
        const a = parts[index]
        if (a.shape !== 'worm' && a.shape !== 'screw') continue
        const A = roundOf(a)
        if (!A) continue
        for (let other = 0; other < parts.length; other += 1) {
          if (other === index) continue
          const b = parts[other]
          // 蜗杆只和齿盘配（gear 系），不会和带轮/凸轮成副。
          if (!GEAR_SHAPES.includes(b.shape)) continue
          // ⚠ 但**锥齿轮（bevel）要排除**：它和蜗杆都是「轴垂直」的，
          // 几何判据分不开这两种传动，于是会认错。
          //
          // 实测真板子上：蜗杆 p68 和上蜗轮 p64 的公垂线距离正好 32.00
          // （= 7 + 25，分毫不差），而它和刀锥齿盘 p49 是 25.00（want 27.0，差 2.0，
          // 在 2.7 的容差内）——**两个都成副**。可 p49 真正的啮合对象是
          // 角锥齿轮 p50（两轴相交、节锥相切），跟蜗杆毫无关系。
          //
          // 一条假边的代价不只是数字难看：spinsOf 顺着它推转速，
          // 会把锥齿盘算成「被蜗杆带动的件」，传动链从此是错的。
          // 锥齿轮有自己的一对（相交轴、按 bevel×bevel 判），不归蜗杆管。
          if (b.shape === 'bevel') continue
          const B = roundOf(b)
          if (!B) continue
          // 两轴必须近乎垂直（交错轴传动）。
          const dot = Math.abs(A.axis[0] * B.axis[0] + A.axis[1] * B.axis[1] + A.axis[2] * B.axis[2])
          if (dot > 0.08) continue
          // 公垂线距离：两异面直线的距离 = delta 在两轴叉积方向上的投影。
          const cross = crossNorm(A.axis, B.axis)
          if (!cross) continue
          const d = [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
          const distance = Math.abs(dot3(d, cross))
          const want = A.pitch + B.pitch
          if (!(want > 0)) continue
          // 容差和齿轮啮合同档：绝对 1.2mm 或相对 10%，取大的。
          if (Math.abs(distance - want) > Math.max(1.2, want * 0.1)) continue
          add('worm', a.id, b.id, { auto: true })
        }
      }

      // 锥齿副：两轴**相交**、交点落在两件尺度内，就是一对节锥相切的锥齿。
      //
      // 这一段以前完全没有。后果是锥齿副在 mechsOf 里根本不存在，于是：
      //   · 4 对「刀锥齿盘 ↔ 角锥齿轮」一条传动副都认不出来；
      //   · spinsOf 推转速时走到锥齿盘就断，4 个角锥齿轮永远没有转数；
      //   · 动画里锥齿盘跟着刀轴转，可咬在它上面的角锥齿轮一动不动——
      //     那是最刺眼的一种「看着像在动，其实没接上」。
      //
      // 判据复用 bevelPairGap：和 contactOf 里「把锥齿从穿模降成配合」用的是
      // **同一个函数**，两处对「什么算一对锥齿副」不可能各说各的。
      for (let index = 0; index < parts.length; index += 1) {
        const a = parts[index]
        if (a.shape !== 'bevel') continue
        for (let other = index + 1; other < parts.length; other += 1) {
          const b = parts[other]
          if (b.shape !== 'bevel') continue
          if (!bevelPairGap(a, b)) continue
          add('bevel', a.id, b.id, { auto: true })
        }
      }
      return mechs
    }

    /** 传动副的一句话说明，摘要里用。 */
    function mechText(mech, parts) {
      const list = Array.isArray(parts) ? parts : []
      const a = list.find((part) => part.id === mech.a)
      const b = list.find((part) => part.id === mech.b)
      if (!a || !b) return ''
      const A = roundOf(a)
      const B = roundOf(b)
      const name = (part) => part.label || part.id
      const ratio = (x, y) => {
        if (!x || !y || !y.pitch) return ''
        const value = x.pitch / y.pitch
        return value > 0.01 ? ` i ${Math.round(value * 100) / 100}` : ''
      }
      if (mech.kind === 'idler') {
        // 惰轮不写传动比——它不改任何转速，写个「i 1」只会让人以为它是减速级。
        const gap = A ? centerGap(a, b, A.axis).planar : 0
        return `惰轮 ${name(a)}→${name(b)} 中心距${Math.round(gap)}（不参与传动比）`
      }
      if (mech.kind === 'belt' || mech.kind === 'chain') {
        const gap = A ? centerGap(a, b, A.axis).planar : 0
        const word = mech.kind === 'belt' ? '带' : '链'
        return `${word} ${name(a)}→${name(b)} 中心距${Math.round(gap)}${ratio(B, A)}${mech.crossed ? ' 交叉' : ''}`
      }
      if (mech.kind === 'mesh') {
        const teethA = a.teeth || 0
        const teethB = b.teeth || 0
        const value = teethA && teethB ? Math.round((teethB / teethA) * 100) / 100 : 0
        return `啮合 ${name(a)}×${name(b)}${value ? ` i ${value}` : ''}${mech.auto ? '（自动）' : ''}`
      }
      if (mech.kind === 'rack') return `齿条 ${name(a)}×${name(b)}`
      if (mech.kind === 'worm') return `蜗杆 ${name(a)}×${name(b)}`
      if (mech.kind === 'coaxial') return `同轴 ${name(a)}×${name(b)}`
      if (mech.kind === 'bevel') return `锥齿轮 ${name(a)}×${name(b)}`
      return `${mech.kind || '未知传动'} ${name(a)}×${name(b)}`
    }

    // ---------------------------------------------------------------------------
    // 转速与转向：传动比不该只是摘要里的一行字
    // ---------------------------------------------------------------------------
    //
    // 给了 spin（rpm）的那一件是「源」，下游每一件的转速都从齿数/直径比推出来：
    //
    //   mesh（外啮合）  n_B = −n_A · z_A / z_B      转向相反，这就是「换向」
    //   mesh（内啮合）  n_B = +n_A · z_A / z_B      转向相同
    //   belt 开口      n_B = +n_A · d_A / d_B      同向
    //   belt 交叉      n_B = −n_A · d_A / d_B      反向，交叉带的意义就在这儿
    //   chain          n_B = +n_A · z_A / z_B      同向
    //   rack           v   =  n_A · πd_A / 60      直线速度 mm/s（齿条不转）
    //   worm           蜗杆转 q 圈蜗轮才转 1 圈：i = z_wheel / 头数，转向由蜗杆旋向决定
    //
    // 「转向」在这里就是 spin 的符号：绕这一件自己的轴，按右手定则。
    // 换句话说「反」的意思始终是「与驱动它的那一件反向」，而不是「从世界坐标看是逆时针」——
    // 两根轴朝向差 180° 的齿轮都写 +1，物理上确实是反向，但那要拿轴向去折算，
    // 而用户关心的是「这一级换没换向」，所以按相对转向来说最不容易看错。
    //
    // 一个件被两条路同时驱动、算出来的转速冲突 → 这是过约束，报出来。串联时两边一致就没事。

    /** 间歇机构：转过一圈，从动件才动一格，其余时间是停着的。 */
    function isIntermittent(part) {
      return !!part && (part.shape === 'cam' || part.shape === 'geneva' || part.shape === 'ratchet')
    }

    /**
     * 间歇运动的「此刻转到哪了」。
     *
     * 匀速转动是 `ω·t`；间歇机构的从动件不是这样：
     *   - 槽轮：主动拨盘转一圈，从动槽轮转过 360/N 度，拨盘其余时间从动件**不动**。
     *   - 凸轮：升程段推、回程段退，中间有停（这里用简化的「一半时间在动、一半停」）。
     *   - 棘轮：同上，单向一格一格走。
     *
     * 关键差别在「幅度」：匀速模型下从动件永远在动，看起来像齿轮；
     * 真实机构是「咔、咔、咔」。这就是「动作幅度自动决定」里
     * 最容易被忽略、又最影响观感的一项。
     *
     * 返回的是「在这一时刻，从动件等效转过的角度」，仍然从 t 重算，不累积。
     */
    function intermittentAngle(part, driveAngle) {
      if (!isIntermittent(part)) return null
      const slots = Math.max(3, Math.round(part.teeth || (part.shape === 'geneva' ? 4 : 6)))
      // 主动件转一整圈，从动件走一格。
      const stepAngle = (Math.PI * 2) / slots
      const turns = driveAngle / (Math.PI * 2)
      const whole = Math.floor(turns)
      const phase = turns - whole
      // 每圈的「动」占多大比例：槽轮大约 1/slots，凸轮取 0.5（推程+回程）。
      const active = part.shape === 'cam' ? 0.5 : 1 / slots
      let fraction = 0
      if (phase < active) {
        // 在这段里平滑地走过去：余弦缓动，起停都不突兀。
        const u = phase / active
        fraction = 0.5 - 0.5 * Math.cos(Math.PI * u)
      } else {
        fraction = 1
      }
      return (whole + fraction) * stepAngle
    }

    /**
     * 从 from 传到 to，转速要乘多少、要不要换向。
     *
     * 传动比本身是**有方向**的：z_wheel / starts 说的是「蜗杆转 i 圈、蜗轮转 1 圈」，
     * 反着推就要乘回去。写成「一条边的比」而不是「一种副的比」，
     * 就是因为同一对零件从哪个方向遍历过来都得算对——否则蜗轮一转，
     * 回头把蜗杆重算成 2.5rpm，凭空报一个不存在的过约束。
     */
    function stepOf(mech, from, to) {
      const A = roundOf(from)
      const B = roundOf(to)
      if (mech.kind === 'rack') return null
      if (mech.kind === 'worm') {
        // 头数是**蜗杆**的参数，不能从遍历的起点拿：每个零件都有默认 starts:1，
        // 从蜗轮往回推时若读齿轮的 starts，2 头蜗杆会被当成 1 头，转速直接差一倍。
        const worm = from.shape === 'worm' ? from : to.shape === 'worm' ? to : null
        if (!worm) return null
        const starts = Math.max(1, Math.round(worm.starts || 1))
        const wheel = worm === from ? to : from
        const teeth = Math.round(wheel.teeth || 0)
        if (!teeth) return null
        // i = 齿数 / 头数，是「蜗杆转 i 圈、蜗轮才转 1 圈」的减速比。
        // 这里的 ratio 是除数（下一件 = 这一件 / ratio），所以蜗杆带蜗轮时除 i，
        // 反着从蜗轮推回蜗杆时乘 i（即除以 1/i）。
        const i = teeth / starts
        const ratio = worm === from ? i : 1 / i
        return { ratio, sign: worm.hand === 'left' ? -1 : 1 }
      }
      if (mech.kind === 'mesh') {
        const teethFrom = Math.round(from.teeth || 0)
        const teethTo = Math.round(to.teeth || 0)
        // 凸轮和槽轮不是齿轮：它们的从动件做**间歇运动**，不是匀速转。
        // 传动比仍然按轮廓数（凸轮有几个凸起、槽轮有几道槽）算平均，
        // 但「什么时候动、动多久」由 intermittentOf 在这之后覆盖。
        if (isIntermittent(from) || isIntermittent(to)) {
          const driverTeeth = Math.round((isIntermittent(from) ? from : to).teeth || 0)
          const followerTeeth = Math.round((isIntermittent(from) ? to : from).teeth || 0)
          if (!driverTeeth || !followerTeeth) return { ratio: 1, sign: 1 }
          return { ratio: followerTeeth / driverTeeth, sign: 1 }
        }
        if (!teethFrom || !teethTo) return null
        return { ratio: teethTo / teethFrom, sign: reversesOf(mech, from, to) ? -1 : 1 }
      }
      // 锥齿副：相交轴，齿数比照常用 n_to = n_from · z_from / z_to。
      //
      // 真正严格的锥齿应该用「锥距比」，但那要节锥角，而本仓库的 bevel 是个
      // **直齿圆柱**（见 bevelPairGap 的说明）——没有锥角可用。好在等齿数的
      // miter 对（真板子上就是 24 对 24）两套说法给出同一个数，而齿数比至少
      // 保证了「大轮慢、小轮快」这个方向是对的。这比「完全不传」诚实得多：
      // 以前锥齿副根本不成边，角锥齿轮连转数都没有。
      if (mech.kind === 'bevel') {
        const teethFrom = Math.round(from.teeth || 0)
        const teethTo = Math.round(to.teeth || 0)
        if (!teethFrom || !teethTo) return null
        // 相交轴的两只锥齿，从节点看过去是**反向**转（一只的齿从另一只的齿槽里出来）。
        // 真板子上的 4 对 miter 都是 90° 交角、等齿数，正是教科书里的换向副。
        return { ratio: teethTo / teethFrom, sign: -1 }
      }
      // 同轴串联：同一根轴上的两件，转速**一模一样**（传动比 1、同向）。
      //
      // 这一支必须单独写。以前 coaxial 掉进了下面「带/链」那条兜底，
      // 按分度圆半径比算传动比——于是 ⌀60 的电机带动 ⌀50 的联轴器时算出 1800rpm，
      // 而它们明明拧在同一根轴上、只能同速。再往下传一级，齿轮又被除一次，
      // 一块板上每个同轴串联点都乘一次错的比例，转速很快就飞到没边的数。
      if (mech.kind === "coaxial") return { ratio: 1, sign: 1 }
      // 惰轮：带绕过去把它带转，但它**不参与传动比**（比 1、同向）。
      //
      // 不能走下面的带/链兜底：那会按两轮分度圆半径比算，于是 A→惰轮→B
      // 走两跳 = d_A/d_惰 × d_惰/d_B。数字上凑巧等于 d_A/d_B，
      // 可只要惰轮直径填错，整条链就错，而且错在哪一环看不出来——
      // 惰轮本来就不该左右任何转速。
      if (mech.kind === 'idler') return { ratio: 1, sign: 1 }
      // 带 / 链：按分度圆（带轮就是外径）比。
      if (!A || !B || !(A.pitch > 0) || !(B.pitch > 0)) return null
      return { ratio: B.pitch / A.pitch, sign: reversesOf(mech, from, to) ? -1 : 1 }
    }

    /** 这条传动副换不换向：true = 从动件与主动件转向相反。 */
    function reversesOf(mech, a, b) {
      if (mech.kind === 'belt') return mech.crossed === true
      if (mech.kind === 'chain') return false
      if (mech.kind === 'rack') return false
      if (mech.kind === 'worm') {
        const worm = a.shape === 'worm' ? a : b.shape === 'worm' ? b : null
        // 右旋蜗杆配右旋蜗轮时，蜗杆正转 → 蜗轮按「从蜗杆这侧看」也是正转；
        // 左旋的就反过来。这是蜗杆唯一能改转向的地方。
        return worm ? worm.hand === 'left' : false
      }
      // 外啮合反向；内啮合（中心距 = |r1 − r2|）同向。
      const A = roundOf(a)
      const B = roundOf(b)
      if (!A || !B) return true
      const gap = centerGap(a, b, A.axis).planar
      const outer = A.pitch + B.pitch
      const inner = Math.abs(A.pitch - B.pitch)
      if (inner > 1e-6 && Math.abs(gap - inner) < Math.abs(gap - outer)) return false
      return true
    }

    /**
     * 把 spin 沿着传动副推下去，得到每一件的转速与转向。
     *
     * 返回 { spins: Map<id,{rpm,depth,from}>, racks: Map<id,{speed}>, loops: [...] }。
     * spins 里 rpm 的符号就是转向；racks 是齿条这类直线运动的件，给 mm/s。
     *
     * 有几个源（或者一个源都没有）都照解：每个源各推一遍，某件被两条路推到同一个值就是
     * 一串正常传动，推到不同的值就是过约束——那才是真要报的错。
     */
    /**
     * 转速传播用的边表：传动副 + 同轴串联。
     *
     * 为什么不能直接用 mechsOf：mechsOf 只有**啮合类**关系（齿轮啮合、蜗杆副、带链）。
     * 一条真实的传动链里，刀盘和蜗轮之间不是啮合、是**同一根轴**——两个件同轴串着，
     * 转速当然一样。这类关系只存在于几何里，links 里没有，mechsOf 认不出来。
     *
     * 结果很分裂：simulate 走 inferDrive（含同轴边），带动 86 件里的 69 件；
     * spinsOf 走 mechsOf，只带动 8 件。同一块板、同一份数据，两个函数差八倍，
     * 而摘要把两边的数都印出来。
     *
     * 分组**不能按轴向**：一块板上，方向相同的轴有很多根，彼此平行但互不相干
     * （实测 x=30 上有四个蜗杆，方向都是 +X，位置却差着几十毫米）。
     * 要按**轴线**分组：同一条直线上的件才算一根轴。
     */
    function rotationLinksOf(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const list = mechsOf(board).slice()
      const key = (a, b) => [a, b].sort().join("|")
      const seen = new Set(list.map((mech) => key(mech.a, mech.b)))

      const seated = parts.filter((part) => Array.isArray(part.at) && roundOf(part))
      const parent = new Map(seated.map((part) => [part.id, part.id]))
      const find = (id) => {
        let root = id
        while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)
        return root
      }
      const union = (x, y) => {
        const rx = find(x)
        const ry = find(y)
        if (rx !== ry) parent.set(rx, ry)
      }

      // 并查集：两件轴线重合就并成一组（同一根物理轴）。
      //
      // ⚠ 这里**必须**调 coaxialGap，不能自己再写一份容差。
      //
      // 从前这里手算的是 `Math.max(1, min(radiusA, radiusB) * 0.5)`，而
      // coaxialGap（inferDrive 用的那份）是 `max(0.6, ... * 0.12)`——同一个问题
      // 「这两件在不在同一根轴上」，两块代码给出差 4 倍的答案。
      //
      // 后果不是数字难看，是**一处真实的装配错误被藏住了**：真板子上四个蜗轮
      // （⌀50）套在 ⌀30 的进料套管上，偏心整整 **7.00mm**——根本装不上去。
      // coaxialGap 算出来 7.0 > 1.8，判定「不在同一根轴」，inferDrive 于是
      // 认不出这条同轴关系（simulate 把四个蜗轮列进 unreached，这是对的）；
      // 可这里的 7.5mm 容差把它放过，spinsOf 于是理直气壮地说四个蜗轮
      // 「被套管带到了 28.8rpm」——检查器一边说没接上、一边算出转速。
      //
      // 现在只有一份判据。同轴就是同轴，偏心 7mm 的两个件**不是**一根轴。
      const gaps = new Map()
      for (let i = 0; i < seated.length; i += 1) {
        for (let j = i + 1; j < seated.length; j += 1) {
          const a = seated[i]
          const b = seated[j]
          const gap = coaxialGap(a, b)
          if (!gap || !gap.ok) continue
          union(a.id, b.id)
          gaps.set(key(a.id, b.id), { along: gap.along, perp: gap.perp })
        }
      }

      const groups = new Map()
      for (const part of seated) {
        const root = find(part.id)
        if (!groups.has(root)) groups.set(root, [])
        groups.get(root).push(part)
      }
      for (const members of groups.values()) {
        if (members.length < 2) continue
        const axis = roundOf(members[0]).axis
        const ordered = members.slice().sort((a, b) => {
          const ta = dot3(a.at, axis)
          const tb = dot3(b.at, axis)
          return ta - tb || String(a.id).localeCompare(String(b.id))
        })
        // 只连沿轴相邻的两件：一根轴上十几个件，两两连会变成完全图。
        for (let index = 0; index + 1 < ordered.length; index += 1) {
          const a = ordered[index]
          const b = ordered[index + 1]
          if (seen.has(key(a.id, b.id))) continue
          seen.add(key(a.id, b.id))
          list.push({ kind: "coaxial", a: a.id, b: b.id, auto: true })
        }
      }
      return list
    }

    function spinsOf(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const byId = new Map(parts.map((part) => [part.id, part]))
      const mechs = rotationLinksOf(board)
      const spins = new Map()
      const racks = new Map()
      const loops = []

      // 邻接表：一个件连着哪些传动副。
      const edges = new Map()
      for (const part of parts) edges.set(part.id, [])
      for (const mech of mechs) {
        if (!edges.has(mech.a) || !edges.has(mech.b)) continue
        edges.get(mech.a).push(mech)
        edges.get(mech.b).push(mech)
      }

      // 种子只认**显式写了 spin 的件**。
      //
      // 这里一度想改成「没写 spin 就按名字里的电机自动挑一个」，好让 drive 断链检查
      // 在没写 spin 的板上也能说话。四条测试当场把这条路堵死了，而且理由是对的：
      // 没写 spin 就**不能凭空编一个转速出来**——那会让 driveText 和摘要印出一串
      // 用户没要求过的数字，比不报更糟。真正的提示在自评的「没写动力源（spin）」那一步。
      //
      // 「simulate 自动找到了电机、spinsOf 没有」不是 bug：两者回答的是不同的问题——
      // simulate 问「如果电机真转起来会带得动谁」，spinsOf 问「你声明了谁在转」。
      const seeds = parts.filter((part) => finiteNumber(part.spin) && part.spin !== 0)
      for (const seed of seeds) {
        if (spins.has(seed.id)) continue
        const queue = [{ id: seed.id, rpm: seed.spin, depth: 0 }]
        spins.set(seed.id, { rpm: seed.spin, depth: 0, from: null })
        while (queue.length) {
          const current = queue.shift()
          const node = byId.get(current.id)
          if (!node) continue
          for (const mech of edges.get(current.id) || []) {
            const otherId = mech.a === current.id ? mech.b : mech.a
            if (otherId === current.id) continue
            const other = byId.get(otherId)
            if (!other) continue
            // 齿条：不转，只按主动轮的圆周速度走。主动端是齿轮、从动端是齿条才解。
            if (mech.kind === 'rack') {
              const gear = node.shape === 'rack' ? other : node
              const rack = gear === node ? other : node
              if (rack.shape !== 'rack' || gear.shape === 'rack') continue
              const info = roundOf(gear)
              if (!info) continue
              const speed = (current.rpm * Math.PI * info.pitch * 2) / 60
              const known = racks.get(rack.id)
              if (known && Math.abs(known.speed - speed) > Math.max(0.02, Math.abs(speed) * 0.001)) {
                loops.push({
                  parts: [rack.id, gear.id],
                  message: `${labelOf(rack)} 被两条路驱动，速度 ${round2(known.speed)} 与 ${round2(speed)} mm/s 对不上`,
                })
              } else if (!known) {
                racks.set(rack.id, { speed: round2(speed), from: gear.id, depth: current.depth + 1 })
              }
              continue
            }
            // 主动件必须是这一支里的「转的」那一端：齿条←齿轮 反过来不解。
            if (node.shape === 'rack') continue
            const step = stepOf(mech, node, other)
            if (!step) continue
            // 符号就是「相对驱动件」的转向：外啮合/交叉带回 −1，其余 +1。
            const rpm = (current.rpm / step.ratio) * step.sign
            const known = spins.get(otherId)
            if (known) {
              const tolerance = Math.max(1e-6, Math.abs(rpm) * 1e-6)
              if (Math.abs(known.rpm - rpm) > tolerance) {
                loops.push({
                  parts: [current.id, otherId],
                  message: `${labelOf(other)} 被两条路带动，转速 ${round2(known.rpm)} 与 ${round2(rpm)} rpm 对不上（过约束）`,
                })
              }
              continue
            }
            spins.set(otherId, { rpm, depth: current.depth + 1, from: current.id })
            queue.push({ id: otherId, rpm, depth: current.depth + 1 })
          }
        }
      }
      // 支撑件（轴承/轴承座）从「报告」里摘掉，但**不**从传播图里摘。
      //
      // 它们焊在机架上，转速这一栏不该有它们：真板子上 8 个蜗杆座全部拿到
      // 「1440rpm 正」，于是 driveText 印出「上蜗杆座 前 1440rpm 正、前蜗杆座 后
      // 1440rpm 正……」——四个铸件被说成跟蜗杆同速在转。
      //
      // 为什么不干脆不让它们进图：轴是从轴承内孔里穿过去的，这条轴向关系是真的，
      // 留着它当传导点，将来要区分「内圈转、外圈不转」时还有地方挂。
      // 后果也要说清楚：摘掉之后同一条直线上的件仍然**相邻**（中间点去掉不影响
      // 剩下的两件相邻），所以传播不受影响——这一点在测试里钉住了。
      for (const part of parts) {
        if (!SUPPORT_SHAPES.includes(part.shape)) continue
        // 除非用户**显式**给它写了 spin——那就照用户的意思来，别自作主张。
        if (finiteNumber(part.spin) && part.spin !== 0) continue
        spins.delete(part.id)
      }
      return { spins, racks, loops, seeds: seeds.map((part) => part.id) }
    }

    /** 传动链的文字：i、转速、转向。摘要里用它，不再是「i 1.5」一行字。 */
    function driveText(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      if (!parts.length) return ''
      const { spins, racks, loops, seeds } = spinsOf(board)
      if (!seeds.length) return ''
      const byId = new Map(parts.map((part) => [part.id, part]))
      const bits = []
      for (const id of seeds) {
        const record = spins.get(id)
        if (!record) continue
        bits.push(`${labelOf(byId.get(id))} ${round2(record.rpm)}rpm`)
      }
      // 从动件按层数排，一眼看出「经过几级」。
      const driven = [...spins.entries()]
        .filter(([id]) => !seeds.includes(id))
        .sort((a, b) => a[1].depth - b[1].depth)
        .map(([id, record]) => {
          const part = byId.get(id)
          const dir = record.rpm > 0 ? '正' : '反'
          return `${labelOf(part)} ${Math.abs(round2(record.rpm))}rpm ${dir}`
        })
      if (driven.length) bits.push(`→ ${driven.join('、')}`)
      for (const [id, record] of racks) {
        bits.push(`${labelOf(byId.get(id))} ${Math.abs(record.speed)}mm/s`)
      }
      if (loops.length) bits.push(`过约束 ${loops.length} 处`)
      return bits.join(' ')
    }

    function wrapAngle(value) {
      const twoPi = Math.PI * 2
      return ((value % twoPi) + twoPi) % twoPi
    }

    // ---------------------------------------------------------------------------
    // 传动拓扑：把「摆在一块板上的零件」认成「一条能动的传动链」
    // ---------------------------------------------------------------------------
    //
    // 前面几节的 mech 都是**声明出来的**（links 里写了 kind）。可真实的设计图里，
    // 大多数关系只是「摆在那儿」：蜗杆和蜗轮挨着、带轮和带轮同高、电机顶着联轴器。
    // 人一眼看得出这是一条传动链，程序不会——于是 check 说「没问题」，而板上一条链都推不动。
    //
    // 这一节负责把几何上的贴合认成拓扑上的边，三种关系：
    //   同轴  —— 两件轴重合（联轴器/带轮/蜗杆分动轮 串在同一根轴上）：转速直接相等；
    //   外啮合 —— 两轴平行、中心距≈分度圆半径和：按齿数比减速、转向相反；
    //   蜗杆副 —— 两轴垂直、公垂线距离≈分度圆半径和：大减速比。
    //
    // 认错的代价是「凭空多一条传动链」，所以每条边都带 confidence 和依据（为什么认成这个），
    // 检查器把低置信度的单独列出来让人过目——这比默默不动手强。

    /** 两件是不是同一根轴：轴平行 + 中心线重合（横向偏差在容差内）。 */
    function coaxialGap(a, b) {
      const A = roundOf(a)
      const B = roundOf(b)
      if (!A || !B) return null
      const parallel = Math.abs(dot3(A.axis, B.axis))
      if (parallel < 0.995) return null
      const axis = A.axis
      const d = [b.at[0] - a.at[0], b.at[1] - a.at[1], b.at[2] - a.at[2]]
      const along = dot3(d, axis)
      const perp = Math.hypot(d[0] - axis[0] * along, d[1] - axis[1] * along, d[2] - axis[2] * along)
      // 横向偏差容许到「两件里较小的那个半径」的 12%：轴承、垫圈这类件本来就有间隙。
      const slack = Math.max(0.6, Math.min(A.radius, B.radius) * 0.12)
      return { perp, along, parallel, slack, ok: perp <= slack }
    }

    /**
     * 过轴线的件：只有这些能「转起来」，其余（机架、肋板、锥齿盘…）当静止件。
     * bevel 虽然转，但它是相交轴，不在这套平行轴/垂直轴的计算里，单独排除。
     */
    const SPIN_SHAPES = ['gear', 'helical', 'herringbone', 'sprocket', 'pulley', 'ratchet', 'geneva', 'cam', 'worm', 'screw']

    /**

     * 「会转」但**不进传动比推断**的形状。
     *
     * 上面的 SPIN_SHAPES 兼着两个身份：① 判定「这件转不转」（动画要不要让它转）
     * ② 参与 mechsOf 的平行轴/相交轴传动比求解。锥齿轮属于①不属于②——
     * 它是相交轴，齿数比那套公式对它不成立（真正该用锥距比，那是另一套算法）。
     *
     * 以前锥齿轮两个身份都拿不到：既被 SPIN_SHAPES 排除（于是**永远没有转速**），
     * 又因为 `bevel` 在推断里被 continue 掉（于是**永远认不出传动副**）。
     * 结果是一副实实在在的锥齿副，写进 links 也只在 edges 里留条边，
     * 两件的转速都是空的——动画里两只锥齿轮一动不动。
     *
     * 现在拆开：推断仍然不做（那是诚实），但只要有人在 links 里声明了关系，
     * 转速就照传。声明是用户的判断，不该被「我推断不出来」连坐。
     */
    const SPIN_DECLARED_SHAPES = [...SPIN_SHAPES, 'bevel']

    /**
     * 固定在机架上、**永远不是回转件**的形状。
     *
     * `bearing` 在这个模型里是 [外径, 内孔, 宽] 的轴承/轴承座，它是**支撑**：
     * 轴从它的内孔里穿过去，它自己焊在机架上不动。
     *
     * 三个地方必须对这件事有同一个答案，从前各写各的：
     *   · 带/链检查   —— 带绕不到轴承座上（上一轮修的）；
     *   · 转速传播   —— 顺着同轴串联推转速时，**不能把轴承座算成被带动的件**；
     *   · 动画         —— 它不该转。
     *
     * 第二处漏掉的后果是具体的一组假数字：真板子上 8 个蜗杆座全部拿到
     * 「1440rpm 正」，`driveText` 于是印出「上蜗杆座 前 1440rpm 正、
     * 前蜗杆座 后 1440rpm 正……」——四个焊死的铸件被说成在转，而且转速跟蜗杆一样。
     * 它们确实和蜗杆**同一根轴线**（轴从里面穿过去），可「同轴」不等于「同一个转速」：
     * 轴在轴承里转，轴承不动。
     *
     * ⚠ 只是**不报**，不是从图里删掉。轴穿过轴承的两端仍然是同一根轴——把轴承
     * 从同轴串联里摘掉不会断开传播（同一条直线上去掉中间点，两边的件照样相邻），
     * 但留着它当代导点更稳妥，将来要做「轴承内外圈分别有转速」时也有地方挂。
     */
    const SUPPORT_SHAPES = ['bearing']

    /**
     * 从几何推断传动拓扑。返回边表，每条边说清楚「谁带谁、什么关系、比是多少、凭什么这么认」。
     *
     * 和 mechsOf 的区别：那个只认**声明过的**（外加分度圆刚好相切的齿轮），
     * 这个连没声明的也认。两条都跑，声明优先——声明是人的意图，几何是补充。
     */
    function inferDrive(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const mechs = mechsOf(board)
      const declared = new Set()
      const key = (a, b) => [a, b].sort().join('|')
      for (const mech of mechs) declared.add(key(mech.a, mech.b))

      const edges = []
      const suspects = { wormBest: new Map(), list: [] }
      const add = (from, to, kind, ratio, axis, extra) => {
        if (from === to) return
        edges.push(Object.assign({ from, to, kind, ratio, axis }, extra || {}))
      }

      // ---- 1. 声明的传动副：人的意图，最高优先级 ---------------------------
      for (const mech of mechs) {
        const a = parts.find((part) => part.id === mech.a)
        const b = parts.find((part) => part.id === mech.b)
        if (!a || !b) continue
        // 齿条不参与「转速」的传递（它不转），但必须进边表——
        // 否则它连「被带起来了」都不算，动画里齿轮飞转、齿条纹丝不动。
        // 这里给它一条 ratio=1 的边让遍历能走到它，真正的线速度在 simulate 里按
        // 配对齿轮的圆周速度算（v = ω·r）。
        if (mech.kind === 'rack') {
          const gearPart = a.shape === 'rack' ? b : a
          const rackPart = gearPart === a ? b : a
          add(gearPart.id, rackPart.id, 'rack', 1, roundOf(gearPart) ? roundOf(gearPart).axis : axisOfPart(gearPart), {
            sign: 1,
            confidence: mech.auto === true ? 0.85 : 1,
            declared: mech.auto !== true,
            why: '齿条：转速不传，按配对齿轮的圆周速度走直线',
          })
          continue
        }
        const step = stepOf(mech, a, b)
        if (!step) continue
        const axis = roundOf(a) ? roundOf(a).axis : axisOfPart(a)
        // mechsOf 也会按几何认出「挨得正好的两个回转件」，那是猜的，不是人写的。
        // 只有 links 里真写了 mech: true 的才算声明——把猜的当成声明的，
        // 报告里就会说「传动关系都是你声明的」，而用户其实一条都没写。
        const authored = mech.auto !== true
        // step.ratio 是除数（下一件 = 这一件 / ratio）；边表里存「乘以多少」更直接。
        add(a.id, b.id, mech.kind, 1 / step.ratio, axis, {
          sign: step.sign,
          confidence: authored ? 1 : 0.85,
          declared: authored,
          why: authored ? 'links 里声明过' : '两件挨得正好，按几何认出来的',
        })
      }

      // ---- 2. 同轴串联：任何件都可以（联轴器、轴、带轮、刀盘都串在一根轴上）----
      // 这一条不限形状：电机是 cylinder、联轴器也是 cylinder，它们和带轮同轴就是一根轴。
      //
      // 同一根轴上的件可能有十几个（刀盘 + 两个进料盘 + 蜗轮 + 三个轴承），
      // 两两连边会变成一张完全图——那既难读也拖慢遍历。做法是先把「同轴」的件并成一组，
      // 再沿轴向排个序、只连相邻的两件：一根轴上 φ 相等的转速是同一个，连成链就够传递了。
      {
        const seated = parts.filter((part) => Array.isArray(part.at) && roundOf(part))
        const parent = new Map()
        const find = (id) => {
          let root = id
          while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)
          return root
        }
        const union = (x, y) => {
          const rx = find(x)
          const ry = find(y)
          if (rx !== ry) parent.set(rx, ry)
        }
        const gaps = new Map()
        for (const part of seated) parent.set(part.id, part.id)
        for (let i = 0; i < seated.length; i += 1) {
          for (let j = i + 1; j < seated.length; j += 1) {
            const a = seated[i]
            const b = seated[j]
            if (declared.has(key(a.id, b.id))) continue
            const coaxial = coaxialGap(a, b)
            if (!coaxial || !coaxial.ok) continue
            // 完全重合（轴向也没错开）的是同一处建模重复了两次，不算传动关系。
            if (Math.abs(coaxial.along) < 0.5) continue
            union(a.id, b.id)
            gaps.set(key(a.id, b.id), coaxial)
          }
        }
        const groups = new Map()
        for (const part of seated) {
          const root = find(part.id)
          if (!groups.has(root)) groups.set(root, [])
          groups.get(root).push(part)
        }
        for (const members of groups.values()) {
          if (members.length < 2) continue
          const axis = roundOf(members[0]).axis
          // 沿轴排序，只连相邻两件。
          const ordered = members.slice().sort((a, b) => {
            const ta = dot3(a.at, axis)
            const tb = dot3(b.at, axis)
            return ta - tb || a.id.localeCompare(b.id)
          })
          for (let index = 0; index + 1 < ordered.length; index += 1) {
            const a = ordered[index]
            const b = ordered[index + 1]
            if (declared.has(key(a.id, b.id))) continue
            const coaxial = gaps.get(key(a.id, b.id)) || coaxialGap(a, b)
            add(a.id, b.id, 'coaxial', 1, axis, {
              sign: 1,
              confidence: 0.9,
              why: `同轴（横向偏差 ${round2(coaxial ? coaxial.perp : 0)}mm）`,
            })
          }
        }
      }

      // ---- 3. 啮合 / 蜗杆副：只在回转件之间认 -------------------------------
      const spinners = parts.filter((part) => SPIN_SHAPES.includes(part.shape) && Array.isArray(part.at))
      for (let i = 0; i < spinners.length; i += 1) {
        for (let j = i + 1; j < spinners.length; j += 1) {
          const a = spinners[i]
          const b = spinners[j]
          if (declared.has(key(a.id, b.id))) continue
          const A = roundOf(a)
          const B = roundOf(b)
          if (!A || !B) continue
          const parallel = Math.abs(dot3(A.axis, B.axis))
          const want = A.pitch + B.pitch
          if (!(want > 0)) continue

          // —— 平行轴外啮合：中心距 ≈ 两分度圆半径和。
          if (parallel > 0.995) {
            const gap = centerGap(a, b, A.axis)
            if (gap.planar < 0.5) continue
            const off = Math.abs(gap.planar - want)
            const tol = Math.max(0.8, want * 0.06)
            if (off <= tol) {
              const teethA = Math.round(a.teeth || 0)
              const teethB = Math.round(b.teeth || 0)
              const ratio = teethA && teethB ? teethA / teethB : A.pitch / B.pitch
              add(a.id, b.id, 'mesh', ratio, A.axis, {
                sign: -1,
                confidence: off <= tol * 0.35 ? 0.85 : 0.55,
                why: `平行轴、中心距 ${round2(gap.planar)} ≈ 分度圆半径和 ${round2(want)}`,
              })
            }
            continue
          }

          // —— 蜗杆副：两轴垂直，公垂线距离 ≈ 半径和。
          if (parallel < 0.08) {
            const worm = a.shape === 'worm' || a.shape === 'screw' ? a : b.shape === 'worm' || b.shape === 'screw' ? b : null
            if (!worm) continue
            const wheel = worm === a ? b : a
            // 蜗杆只和「蜗轮」配：蜗杆副的从动件一定是个齿盘（gear 系），不会是带轮/凸轮。
            // 不做这条限制的话，「蜗杆和对面那根轴上的刀轮」也会被算成一副，
            // 因为两轴同样垂直、公垂线距离也碰巧落在容差里——一块板上一次报 16 条，全淹了。
            if (!GEAR_SHAPES.includes(wheel.shape)) continue
            // 公垂线距离 = **两条轴之间**的距离，不是「到蜗杆轴的垂直距离」。
            // 详见 commonPerpendicular 的注释：planar 会把蜗轮沿自身轴的偏移算进中心距。
            const distance = commonPerpendicular(a, b, A.axis, B.axis)
            if (distance === null) continue
            const off = Math.abs(distance - want)
            const tight = Math.max(1, want * 0.08)
            const loose = Math.max(4, want * 0.35)
            const starts = Math.max(1, Math.round(worm.starts || 1))
            const teeth = Math.round(wheel.teeth || 0)
            if (!teeth) continue
            const i = teeth / starts
            if (off <= tight) {
              add(worm.id, wheel.id, 'worm', 1 / i, roundOf(worm).axis, {
                sign: worm.hand === 'left' ? -1 : 1,
                confidence: off <= tight * 0.35 ? 0.85 : 0.55,
                why: `垂直轴、公垂线距离 ${round2(distance)} ≈ 半径和 ${round2(want)}、${starts} 头对 ${teeth} 齿`,
              })
            } else if (off <= loose) {
              // 「像是一条蜗杆副，可是中心距不对」——这不是没传动，是**摆错了**。
              // 单独记下来交给检查器：说得出「差 7mm、该是 32」，比默默不算有用得多。
              //
              // 只认「距离更近、齿数更多」的那一个：一根蜗杆旁边可能同时坐着刀轮和蜗轮，
              // 真正配它的是蜗轮。挑最近的那一个，别把整根轴上的件都报一遍。
              const candidate = { worm: worm.id, wheel: wheel.id, distance, want, off: distance - want, teeth, i }
              const best = suspects.wormBest.get(worm.id)
              if (!best || Math.abs(candidate.off) < Math.abs(best.off)) suspects.wormBest.set(worm.id, candidate)
            }
          }
        }
      }
      // 每根蜗杆只留「最接近的那一个」候选，转成报告。
      const byId0 = new Map(parts.map((part) => [part.id, part]))
      for (const candidate of suspects.wormBest.values()) {
        const worm = byId0.get(candidate.worm)
        const wheel = byId0.get(candidate.wheel)
        if (!worm || !wheel) continue
        suspects.list.push({
          kind: 'worm',
          parts: [worm.id, wheel.id],
          distance: round2(candidate.distance),
          want: round2(candidate.want),
          off: round2(candidate.off),
          // 两轴方向一起带出去：调用方要算「往哪边挪多少」，而那要解公垂线方向。
          // 不带的话调用方只能自己再算一遍 axisOfPart —— 同一个量算两遍必然分叉。
          axisA: axisOfPart(worm),
          axisB: axisOfPart(wheel),
          message: `${labelOf(worm)}×${labelOf(wheel)} 看着是蜗杆副，但公垂线距离 ${round2(candidate.distance)} ≠ 分度圆半径和 ${round2(candidate.want)}（差 ${round2(candidate.off)}mm）`,
        })
      }
      Object.defineProperty(edges, 'suspects', { value: suspects.list, enumerable: false })
      return edges
    }

    // ---------------------------------------------------------------------------
    // 动力学仿真：一个够用的简化模型
    // ---------------------------------------------------------------------------
    //
    // 不做有限元、不做接触求解。要回答的是四个问题：
    //   1. 电机从静止带这条链，多久到稳态？
    //   2. 稳态转速是多少（由电机转速、传动比、阻力矩共同决定）？
    //   3. 负载大了会怎样——是会堵转，还是只是变慢？
    //   4. 停下来之后，自锁的蜗杆能不能把刀盘顶住？
    //
    // 模型：
    //   电机 —— 直流电机的线性特性：T = T_stall·(1 − ω/ω_0)。空载转速 ω_0、堵转转矩 T_stall，
    //          两者之比就是电机常数。这比「恒转速」真实得多：负载一大转速就会掉。
    //   每一级传动 —— 折到电机轴上的等效惯量 J_eq += J·i²，阻力矩 T_eq += T·i/η。
    //   负载 —— 执行机构（刀、锯、夹爪）给一个阻力矩；再叠加摩擦与切削阻力。
    //   自锁 —— 蜗杆副导程角小于摩擦角时反向传不动，到位后可以停住不动。
    //
    // 欧拉积分：J_eq·dω/dt = T_motor(ω) − T_load(ω) − b·ω。稳态就是导数为零的那个点。

    /**
     * 常用材质的密度（g/cm³），用来按体积估质量和重量。
     *
     * **这张表以前只有 11 条，而且只认「名字」，不认牌号。** 结果是：
     * 写 "6061"、"304"、"Q235"、"H62"、"POM"——工程上最常用的那几种写法——
     * 一个都认不出来，全部静悄悄退回钢。一个 100×100×10 的 6061 铝板
     * 真实 0.27 kg，报出来 0.785 kg，**偏大 2.91 倍**，而且没有任何提示。
     * 一块 164 件的板子上，这种偏差会把「这台机器 110 kg」这种数字
     * 变成纯粹的幻觉——它只反映了「什么都按钢算」。
     *
     * 现在每一条都带一组 `aliases`（牌号、俗称、英文名），另外加了一条
     * **纯数字牌号的兜底识别**：304/316 是 3 位 3 开头 → 不锈钢；
     * 6061/7075/2A12 是 4 位 1/3/5/6/7 开头 → 铝。
     */
    const MATERIALS = {
      steel: {
        label: '钢',
        density: 7.85,
        color: '#8a8f98',
        aliases: ['steel', '碳钢', '普通钢', '结构钢', '45', '45#', '45钢', 'q235', 'q345', '20#', '40cr', 'spcc', 's45c', '65mn', '3cr13', '20crmnti', '8.8', '12.9'],
      },
      stainless: {
        label: '不锈钢',
        density: 7.9,
        color: '#a8b0bb',
        aliases: ['stainless', 'sus', '304', '316', '303', '420', '440', 'sus304', 'sus316', '06cr19ni10', '1cr18ni9ti', '不锈钢304'],
      },
      aluminum: {
        label: '铝',
        density: 2.7,
        color: '#c8cfd8',
        aliases: ['aluminum', 'aluminium', 'al', '铝合金', '铝型材', '6061', '6063', '7075', '2024', '5052', '5083', '2a12', 'ly12', 'adc12', '铝6061'],
      },
      copper: { label: '铜', density: 8.9, color: '#c08a5a', aliases: ['copper', '紫铜', '纯铜', 't2', 't3'] },
      brass: { label: '黄铜', density: 8.5, color: '#d0a860', aliases: ['brass', 'h62', 'h59', 'hpb59', 'hpb59-1', 'cuzn'] },
      bronze: { label: '青铜', density: 8.8, color: '#b08050', aliases: ['bronze', '锡青铜', '铝青铜', 'qsn'] },
      castiron: { label: '铸铁', density: 7.2, color: '#6b7280', aliases: ['castiron', 'cast iron', 'ht200', 'ht250', 'qt450', '球铁'] },
      titanium: { label: '钛', density: 4.5, color: '#9aa8b8', aliases: ['titanium', 'ti', 'tc4', '纯钛'] },
      magnesium: { label: '镁合金', density: 1.8, color: '#b8c0c8', aliases: ['magnesium', '镁', 'az31'] },
      zinc: { label: '锌合金', density: 6.6, color: '#98a0a8', aliases: ['zinc', '锌', 'zamak'] },
      bamboo: { label: '竹', density: 0.8, color: '#b8a15a', aliases: ['bamboo', '毛竹', '竹木', '竹材'] },
      wood: { label: '木', density: 0.6, color: '#a98b5f', aliases: ['wood', '木材', '松木', '桦木', '橡木', 'mdf'] },
      plastic: { label: '工程塑料', density: 1.15, color: '#d8c8e0', aliases: ['plastic', '塑料', '树脂'] },
      nylon: { label: '尼龙', density: 1.14, color: '#e0dcc8', aliases: ['nylon', 'pa', 'pa6', 'pa66', 'mc尼龙', '聚酰胺'] },
      pom: { label: '赛钢', density: 1.41, color: '#e8e0d8', aliases: ['pom', '聚甲醛', 'delrin', 'pom-c'] },
      abs: { label: 'ABS', density: 1.04, color: '#e4dcd4', aliases: ['abs', '丙烯腈'] },
      peek: { label: 'PEEK', density: 1.3, color: '#d8d0c0', aliases: ['peek', '聚醚醚酮'] },
      acrylic: { label: '亚克力', density: 1.18, color: '#cfe4ee', aliases: ['acrylic', 'pmma', '有机玻璃', '压克力'] },
      bakelite: { label: '电木', density: 1.4, color: '#8a6a50', aliases: ['bakelite', '酚醛', '胶木'] },
      carbonfiber: { label: '碳纤维', density: 1.6, color: '#4a4a52', aliases: ['carbonfiber', 'carbon', '碳纤', 'cfrp'] },
      glass: { label: '玻璃', density: 2.5, color: '#c8dce8', aliases: ['glass', '钢化玻璃'] },
      rubber: { label: '橡胶', density: 1.1, color: '#4a4a52', aliases: ['rubber', 'nbr', '丁腈', '硅胶', '聚氨酯', 'pu', 'epdm'] },
    }

    /**
     * 纯数字牌号的兜底识别。工程上最常见的就是「只写一个数字」：
     *   304 / 316        → 不锈钢（3 位、3 开头）
     *   6061 / 7075 / 2A12 的纯数字形态 1050/3003/5052/6063 → 铝（4 位、1/3/5/6/7 开头）
     *   45 / 20 / 65     → 钢（1–2 位）
     * 认不出就返回空串，交给调用方决定怎么兜底。
     */
    function gradeMaterialOf(key) {
      if (!/^\d{1,4}[a-z#]?$/.test(key)) return ''
      const digits = key.replace(/[a-z#]/g, '')
      if (digits.length === 3 && digits[0] === '3') return 'stainless'
      if (digits.length === 4 && '13567'.includes(digits[0])) return 'aluminum'
      if (digits.length <= 2) return 'steel'
      return 'steel'
    }

    /**
     * 材质字符串 → { id, label, density, color }；认不出返回 null。
     *
     * 三级匹配，从精确到宽松：
     *   1. 内部 id（steel / aluminum / pom …）
     *   2. 中文名（钢 / 铝 / 赛钢 …）
     *   3. 别名表（6061 / SUS304 / Q235 / H62 / 丁腈 …）
     *   4. 纯数字牌号兜底
     */
    function materialOf(material) {
      if (typeof material !== 'string') return null
      const raw = material.trim()
      if (!raw) return null
      const key = raw.toLowerCase().replace(/\s+/g, '')
      if (MATERIALS[key]) return { id: key, ...MATERIALS[key] }
      for (const [id, spec] of Object.entries(MATERIALS)) {
        if (spec.label === raw) return { id, ...spec }
        if (Array.isArray(spec.aliases) && spec.aliases.includes(key)) return { id, ...spec }
      }
      const grade = gradeMaterialOf(key)
      if (grade && MATERIALS[grade]) return { id: grade, ...MATERIALS[grade] }
      return null
    }

    /** 这个材质名认不认得。认不出**不等于**没有——massOf 会按钢算，但调用方该提示。 */
    function isKnownMaterial(material) {
      return materialOf(material) !== null
    }

    /**
     * 从件名推材质。**只推明确的，推不出就不推**。
     *
     * 为什么要这条：一块 164 件的板子上，0 件写了 material。于是
     * 「竹管 Ø40」「竹瓣 45°-1」这些件名里明明写着竹的件，全按钢 7.85 算——
     * 竹管真实 0.50 kg，报出来 4.93 kg，**偏大 9.8 倍**。
     *
     * 但反过来乱推更糟。第一版这个函数读 desc，结果三条全错：
     *   上进料盘 A  desc「咬入竹壁 0.5 mm」→ 被判成竹（它是咬竹子的钢盘）
     *   顶盖（可启）desc 里同时写着「2 mm 铝板」和「2× 不锈钢」→ 长的那个赢，判成不锈钢
     *   竹瓣 45°-1   desc「45° 瓣第一折」里的 **45 命中了钢的牌号别名**→ 判成钢
     * 一个错到底的密度比一个空值危险得多：它会被拿去选电机、算惯量、判堵转。
     *
     * 所以现在只读 **label**（短、且是在给这件东西命名），不读 desc
     * （那是一段散文，描述的是整台机器，会提到别的材质）。
     *
     * 两条防止误匹配的规则：
     *   1. **最长优先 + 吃掉已命中的字**：「不锈钢」先命中并遮掉，于是里面的「钢」
     *      不会再被当成碳钢；「上方纵梁」不含任何材质词，返回空。
     *   2. **牌号要独立成词**：45 / 304 / 6061 这类纯数字别名，前后不能紧挨着
     *      数字或 **°**。否则「竹瓣 45°-1」里的 45 会被当成 45 号钢。
     *
     * 推不出返回空串——调用方按「没写材料」处理（按钢算，并在摘要里说清楚）。
     */
    function guessMaterial(label) {
      const text = typeof label === 'string' ? label.trim() : ''
      if (!text) return ''
      // 候选词：材质名 + 别名，长的排前面。
      const words = []
      for (const [id, spec] of Object.entries(MATERIALS)) {
        if (spec.label) words.push([spec.label, id])
        for (const alias of spec.aliases || []) {
          // 单个字母的别名（al/ti/pa/pu）误伤太大，不要。
          if (alias.length < 2) continue
          words.push([alias, id])
        }
      }
      words.sort((a, b) => b[0].length - a[0].length)

      // 已命中的字用占位符遮掉，防止短词在长词里面再命中一次。
      let working = text
      const found = new Set()
      for (const [word, id] of words) {
        const hit = matchWord(working, word)
        if (!hit) continue
        found.add(id)
        working = working.split(hit).join('\u0000'.repeat(hit.length))
      }
      // 认出不止一种材质 = 件名本身就有歧义（「不锈钢包铝板」），不猜。
      if (found.size !== 1) return ''
      return [...found][0]
    }

    /**
     * 在 text 里找 word 的**独立出现**，返回命中的原样子串（没命中返回空串）。
     *
     * - 中文词：直接包含即可（中文没有词边界）。
     * - 英文/数字：前后不能紧挨着字母、数字或 **°**。
     *   ° 那条是必须的：「45° 锥齿盘」里的 45 不是 45 号钢，
     *   「M6」里的 6 也不是牌号。
     */
    function matchWord(text, word) {
      if (/[\u4e00-\u9fa5]/.test(word)) return text.includes(word) ? word : ''
      const lower = text.toLowerCase()
      const target = word.toLowerCase()
      let from = 0
      for (;;) {
        const at = lower.indexOf(target, from)
        if (at < 0) return ''
        const before = at === 0 ? '' : lower[at - 1]
        const after = lower[at + target.length] || ''
        const blocked = (ch) => ch !== '' && /[a-z0-9°]/.test(ch)
        if (!blocked(before) && !blocked(after)) return text.slice(at, at + target.length)
        from = at + 1
      }
    }

    /** 材质密度；认不出就用钢（调用方应当先用 isKnownMaterial 提示）。 */
    function densityOf(material) {
      const found = materialOf(material)
      return found ? found.density : MATERIALS.steel.density
    }

    /**
     * 回转体轮廓 → 体积（mm³）。轮廓是 [[半径, z], …] 的闭合环，和 lathe() 吃的是同一种东西。
     *
     * 用圆盘积分（∫πr²dz 的梯形展开）而不是「圆柱近似」：
     *   两个相邻点 (r0,z0)→(r1,z1) 之间那一圈是个圆台，体积 = π(z1−z0)(r0²+r0r1+r1²)/3。
     * 对所有段求和就是这个回转体的体积，凸的凹的、带槽的砂漏形全都对。
     *
     * 这个式子对**绕向不敏感**（正着绕、反着绕都得正数），所以调用方不必关心轮廓
     * 是顺时针写的还是逆时针写的——实测两种绕向结果一致。
     */
    function latheVolume(profile) {
      let sum = 0
      for (let index = 0; index < profile.length; index += 1) {
        const [r0, z0] = profile[index]
        const [r1, z1] = profile[(index + 1) % profile.length]
        sum += (r0 * r0 + r0 * r1 + r1 * r1) * (z1 - z0)
      }
      return Math.abs((Math.PI / 3) * sum)
    }

    /**
     * 平面轮廓 → 拉伸体体积（mm³）。轮廓按多边形算，holes 逐个挖掉。
     *
     * 用鞋带公式，取绝对值：轮廓绕向不影响结果。齿形轮廓、U 形叉架、L 形角码
     * 都是「一个多边形沿厚度挤出」，所以它们共用这一个式子，不必各自写一个近似。
     */
    function prismVolume(loop, thickness, holes) {
      const area = (points) => {
        let sum = 0
        for (let index = 0; index < points.length; index += 1) {
          const [x0, y0] = points[index]
          const [x1, y1] = points[(index + 1) % points.length]
          sum += x0 * y1 - x1 * y0
        }
        return Math.abs(sum) / 2
      }
      let net = area(loop)
      for (const hole of holes || []) net -= area(hole)
      return Math.max(0, net) * Math.abs(thickness)
    }

    /** 环形件的体积：外圆面积减内圆面积，再乘厚度。 */
    function ringVolume(outer, inner, thickness) {
      const ro = Math.max(0, outer / 2)
      const ri = Math.max(0, (inner || 0) / 2)
      return Math.max(0, Math.PI * (ro * ro - ri * ri)) * Math.abs(thickness)
    }

    /**
     * 按外形估体积（mm³）。够估惯量和重量，不适合当加工图纸。
     *
     * **为什么不能再用「圆柱 × 系数」糊过去**：这个函数是质量、惯量、电机选型、
     * 仿真阻力矩的共同底座，估偏了后面每一个数都跟着偏。实测按网格真值比对，
     * 旧实现对 29 种形状里的 11 种偏差超过 15%，最狠的两个：
     *   bracket（L 形角码）+302%、bolt +295%——它们压根没有自己的分支，
     *   悄悄掉进了 `default` 那条「长×宽×高」的方块兜底；
     *   spring −73%（弹簧的真实体积是那根钢丝，不是它扫过的圆柱）。
     * 一个 L 形支架被当成实心方块，惯量就大了 4 倍，堵转判断也跟着错。
     *
     * 现在的做法：**和画网格用同一份几何**。回转件走 lathe 的同一副轮廓，
     * 挤出件走 prism 的同一个轮廓函数，于是「画出来的」和「算出来的」不可能再分叉。
     */
    function volumeOf(part) {
      if (!part || !Array.isArray(part.dims)) return 0
      const d = part.dims
      const flat = part.features || []
      switch (part.shape) {
        case 'box':
        case 'plate': {
          // 方块：长方体挖掉通孔/螺孔，加上凸台。
          let v = Math.abs(d[0] * d[1] * (d[2] || d[1]))
          for (const feature of flat) {
            if (feature.derived) continue
            const depth = feature.through === false ? Math.min(feature.depth || d[2] || 0, d[2] || 0) : d[2] || 0
            if (feature.kind === 'bore' || feature.kind === 'tap') {
              v -= Math.PI * (feature.dia / 2) ** 2 * depth
            } else if (feature.kind === 'slot') {
              v -= (feature.size[0] * feature.size[1]) * depth
            } else if (feature.kind === 'boss') {
              v += ringVolume(feature.dia, feature.bore || 0, feature.height)
            }
          }
          return Math.max(0, v)
        }
        case 'cylinder':
        case 'rod':
        case 'sleeve': {
          // 和 localMesh 同一行：sleeve 的孔按 0.55×外径缺省。
          const inner = part.hole || (part.shape === 'sleeve' ? d[0] * 0.55 : 0)
          return ringVolume(d[0], inner, d[1])
        }
        case 'pulley':
          // 带轮有那道 V 形槽，槽里是真空的——用 lathe 那副轮廓算，别拿光圆柱糊。
          return latheVolume(pulleyProfile(d[0], d[1], part.hole))
        case 'gear':
        case 'sprocket':
        case 'ratchet':
        case 'geneva':
        case 'cam': {
          const loop =
            part.shape === 'gear'
              ? gearProfile(d[0] / 2, Math.max(6, Math.round(part.teeth || 18)))
              : part.shape === 'sprocket'
                ? sprocketProfile(d[0] / 2, Math.max(6, Math.round(part.teeth || 18)))
                : part.shape === 'ratchet'
                  ? ratchetProfile(d[0] / 2, Math.max(4, Math.round(part.teeth || 12)))
                  : part.shape === 'geneva'
                    ? genevaProfile(d[0] / 2, Math.max(3, Math.round(part.slots || 4)))
                    : camProfile(d[0] / 2, d[1])
          const holes = part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : []
          return prismVolume(loop, part.shape === 'cam' ? d[2] : d[1], holes)
        }
        case 'helical':
        case 'herringbone':
        case 'bevel': {
          // 扭转挤出：每一层是同一个轮廓转了角、缩了比例。体积按各层的棱柱体积
          // 梯形求和（相邻两层之间近似线性），缩放层的面积按 ratio² 折。
          const loop = gearProfile(d[0] / 2, Math.max(6, Math.round(part.teeth || 18)))
          const area = prismVolume(loop, 1, part.hole ? [circle2D(0, 0, part.hole / 2, HOLE_SEGMENTS)] : [])
          const half = d[1] / 2
          if (part.shape === 'bevel') {
            // 从 1 线性缩到 0.55，面积按 scale² 走：∫s²ds = (1−0.55³)/3
            const ratio = 0.55
            return (area * half * 2 * (1 - ratio ** 3)) / (3 * (1 - ratio))
          }
          // 斜齿轮/人字齿轮：扭转不改变截面积，直接面积×厚。人字是对折，总厚不变。
          return area * half * 2
        }
        case 'cone': {
          // 有 hole 就是锥套（和 localMesh 一致），没有就是实心锥。
          const bore = finiteNumber(part.hole) && part.hole > 0 ? part.hole : 0
          const ri = bore > 0 ? Math.min(bore / 2, Math.min(d[0], d[1]) / 2 - 0.2) : 0
          const h = d[2] / 2
          if (ri > 0) {
            return latheVolume([
              [d[0] / 2, -h],
              [d[1] / 2, h],
              [ri, h],
              [ri, -h],
            ])
          }
          if (d[1] > 1e-6) return latheVolume([[d[0] / 2, -h], [d[1] / 2, h], [0, h], [0, -h]])
          // 顶径 0 的尖锥：轮廓退化成一条斜线 + 轴线。
          return (Math.PI * (d[2] || 0) * (d[0] / 2) ** 2) / 3
        }
        case 'sphere':
          return (4 / 3) * Math.PI * (d[0] / 2) ** 3
        case 'torus': {
          // 和 torusMesh 同一行：major 由 outer−tube 推出来，不是 d[0]/2。
          const tube = Math.min(d[1], d[0] * 0.95)
          const major = Math.max((d[0] - tube) / 2, 0.5)
          return 2 * Math.PI * Math.PI * major * (tube / 2) ** 2
        }
        case 'capsule':
          // 圆柱段 + 两头半球：πr²·L + (4/3)πr³。旧实现漏了两个半球。
          return Math.PI * (d[0] / 2) ** 2 * (d[1] || 0) + (4 / 3) * Math.PI * (d[0] / 2) ** 3
        case 'spring': {
          // 弹簧是那根钢丝的体积，不是它扫过的圆柱。
          //
          // 关键是钢丝**沿轴要往前走一个节距**：一圈的真实长度是 √((πD)² + 节距²)，
          // 不是 πD。旧式子用 πD，短了 16%，再乘圈数就少了同样比例——
          // 实测 ⌀20×60 线径6 的弹簧，旧算法 1777mm³，实际钢丝 7594mm³。
          // 和 springMesh 用同一个节距算式，两边的圈数才对得上。
          const coil = Math.max(d[2] * 2.4, d[0] * 0.55)
          const turns = Math.max(0, d[1]) / coil
          const perTurn = Math.hypot(Math.PI * d[0], coil)
          return Math.PI * (d[2] / 2) ** 2 * perTurn * turns
        }
        case 'bearing':
          return ringVolume(d[0], d[1], d[2] || d[1])
        case 'worm':
        case 'screw': {
          // 蜗杆 = 芯轴 + 绕上去的牙；丝杠同理。牙按 sweepTube 的截面估。
          const body = ringVolume(d[0], part.hole || 0, d[1])
          if (part.shape === 'worm') {
            const threads = Math.max(1, Math.min(4, part.starts || 1))
            const pitch = Math.max(d[0] * 0.55, d[1] / Math.max(2, Math.round(d[1] / (d[0] * 0.9))))
            const ridge = Math.max(1.2, d[0] * 0.12)
            return body + threads * (Math.PI * ridge * ridge * Math.hypot(Math.PI * d[0], pitch) * (d[1] / pitch))
          }
          return body
        }
        case 'rack':
          return prismVolume(
            rackProfile(d[0], d[1], Math.max(4, Math.round(part.teeth || 16))),
            d[2],
            featureHoles(flat),
          )
        case 'link': {
          const pin = linkPin(d, flat)
          const holes = [
            circle2D(-d[0] / 2, 0, pin / 2, HOLE_SEGMENTS),
            circle2D(d[0] / 2, 0, pin / 2, HOLE_SEGMENTS),
          ]
          return prismVolume(linkProfile(d[0], d[1]), d[2], holes)
        }
        case 'bolt': {
          // 和 boltMesh 一致：杆是 d[1]−头高 那么长，头是一个圆柱（内六角坑的
          // 体积按 0.27d 的六边形 × 头高扣掉）。
          const hh = d[2] > 0 ? d[2] : d[0] * 0.7
          const shaft = Math.max(0.5, d[1] - hh)
          const head = ringVolume(boltHeadDia(d[0]), 0, hh)
          const socket = hexProfile(d[0] * 0.27, 6)
          const socketVolume = prismVolume(socket, hh, [])
          return Math.max(0, ringVolume(d[0], 0, shaft) + head - socketVolume)
        }
        case 'nut': {
          const inner = part.hole > 0 ? part.hole : nutBoreFor(d[0])
          return prismVolume(hexProfile(d[0] / 2, 6), d[1], [circle2D(0, 0, inner / 2, HOLE_SEGMENTS)])
        }
        case 'washer': {
          const o = Math.max(1, d[0])
          const i = d[1] > 0 && d[1] < o ? d[1] : o * 0.52
          return ringVolume(o, i, d[2])
        }
        case 'yoke': {
          // 和 yokeMesh 同一个「冂」形轮廓：两腿 + 底，中间是那条槽。
          const w = Math.max(4, d[0])
          const h = Math.max(4, d[1])
          const t = Math.max(0.6, d[2])
          const sw = part.hole > 0 && part.hole < w * 0.9 ? part.hole : w * 0.5
          const halfW = w / 2
          const halfS = sw / 2
          const top = h / 2
          const bottom = -h / 2
          return prismVolume(
            [
              [-halfW, bottom],
              [halfW, bottom],
              [halfW, top],
              [halfS, top],
              [halfS, bottom + h * 0.42],
              [-halfS, bottom + h * 0.42],
              [-halfS, top],
              [-halfW, top],
            ],
            t,
            [],
          )
        }
        case 'bracket': {
          // 和 bracketMesh 同一个 L 形轮廓。
          const l = Math.max(4, d[0])
          const w = Math.max(4, d[1])
          const t = Math.max(0.6, Math.min(d[2], Math.min(l, w) / 3))
          return prismVolume(
            [
              [0, 0],
              [l, 0],
              [l, t],
              [t, t],
              [t, w],
              [0, w],
            ],
            t,
            [],
          )
        }
        case 'pin':
          // 光杆圆柱：π r² L。销没有头，比螺栓简单。
          return ringVolume(d[0], part.hole > 0 ? part.hole : 0, d[1])
        default:
          // 认不出的形状：退回包围盒。至少是个上界，不会算出 0。
          return d[0] * (d[1] || d[0]) * (d[2] || d[1])
      }
    }

    /** 质量 kg：体积 mm³ → cm³ 再乘密度。 */
    function massOf(part) {
      return (volumeOf(part) / 1000) * densityOf(part.material) / 1000
    }

    /**
     * 绕自身轴的回转惯量 kg·m²。
     *
     * 先用体积 × 密度得质量（kg），再按 I = k·m·r² 取。k 由**形状**决定：
     *   实心圆柱 ½、薄壁环/卡簧 1、带轮和齿轮 ~0.6（材料堆在外圈）、
     *   球 0.4（绕任意轴都是 2/5）、长轴类 ~0.5。
     *
     * 这里以前有一行 `const shape = 'cylinder'`，于是 k 恒等于 0.6——
     * 那个三元表达式从来没走过另一个分支。所有件都按 0.6 算，包括本该是 1.0 的
     * 薄环（卡簧、垫圈）和本该是 0.5 的实心轴。实测 ⌀100×100 的实心圆柱
     * 算出 I/(mr²)=0.6000，而真值是 0.5——惯量整体偏大 20%，
     * 而惯量直接决定「多久到稳态」和堵转判断。
     *
     * 半径同样按形状取：长轴类用 (d[0]/2)，环类用中径，薄盘类用外径。
     */
    function inertiaOf(part) {
      const mass = massOf(part)
      if (!(mass > 0)) return 0
      const d = Array.isArray(part.dims) ? part.dims : [0, 0]
      const shape = part.shape
      const outer = (d[0] || 0) / 2000 // mm → m，且除 2 取半径
      let k = 0.6
      let radius = outer
      if (shape === 'sphere') {
        k = 0.4
        radius = outer
      } else if (shape === 'torus') {
        // 薄壁环：材料几乎全在中径上，I ≈ m·R²。
        const tube = Math.min(d[1] || 0, (d[0] || 0) * 0.95)
        radius = Math.max((((d[0] || 0) - tube) / 2) / 1000, 1e-6)
        k = 1
      } else if (shape === 'washer' || shape === 'nut' || shape === 'sleeve' || shape === 'bearing') {
        // 空心件：内孔把材料往外推，k 介于 0.5 和 1 之间。
        // 按 (1 + (ri/ro)²)/2 精确算——空心圆柱绕轴就是这个式子。
        const inner = shape === 'bearing' ? d[1] : shape === 'washer' ? d[1] : part.hole || (shape === 'sleeve' ? d[0] * 0.55 : 0)
        const ri = Math.max(0, (inner || 0) / 2) / 1000
        k = 0.5 * (1 + (ri / Math.max(outer, 1e-9)) ** 2)
      } else if (GEAR_SHAPES.includes(shape) || shape === 'sprocket' || shape === 'pulley' || shape === 'ratchet' || shape === 'geneva' || shape === 'cam') {
        // 轮类：材料堆在外圈（轮齿/轮缘），比实心圆柱更「外」，k 用 0.6 并收半径。
        k = 0.6
        radius = outer * 0.92
      } else if (shape === 'rod' || shape === 'screw' || shape === 'worm') {
        k = 0.5
        radius = outer
      } else {
        k = 0.5
      }
      return k * mass * radius * radius
    }

    /**
     * 蜗杆副会不会自锁。
     *
     * 导程角 γ = atan(导程 / (π·d))；摩擦角 ρ = atan(μ)。
     * γ < ρ 时反向传不动 —— 这就是自锁，靠它刀盘能被顶住不倒退。
     * 单头蜗杆导程小、最容易自锁；多头蜗杆导程大，一般不自锁。
     */
    function wormSelfLocking(worm) {
      const d = worm && Array.isArray(worm.dims) ? worm.dims[0] : 0
      if (!(d > 0)) return false
      const starts = Math.max(1, Math.round(worm.starts || 1))
      // 蜗杆的轴向节距近似取 0.55·d（和 wormMesh 里那圈螺旋一致），导程 = 节距 × 头数。
      const pitch = Math.max(d * 0.55, 1)
      const lead = pitch * starts
      const gamma = Math.atan(lead / (Math.PI * d))
      const mu = 0.1
      const rho = Math.atan(mu)
      return { locking: gamma < rho, gamma: gamma * (180 / Math.PI), rho: rho * (180 / Math.PI), lead }
    }

    /**
     * 这块板的动力源是哪一件。
     *
     * 三级兜底，可信度从高到低：
     *   1. 显式写了 spin 的（人明确说了「这件在转」）
     *   2. 名字里带「电机 / 马达 / 伺服」的
     *   3. 最粗的圆柱件（实在没有线索时的最后手段）
     *
     * 抽出来是因为之前有两个版本：simulate 有完整三级兜底，spinsOf 只认第 1 级。
     * 同一块板于是出现「simulate 说 4 件在转、drive 检查一句话不说」——
     * 那块真的板子上**一个 spin 都没写**，所以 spinsOf 一条种子都没有，
     * 断链检查压根没启动，而 simulate 靠「名字里有电机」自己找到了主电机。
     * 一个概念两套实现，迟早要分叉，这次就收到了一个函数里。
     */
    function motorOf(parts) {
      const list = Array.isArray(parts) ? parts : []
      const withSpin = list.find((part) => finiteNumber(part.spin) && part.spin !== 0)
      if (withSpin) return withSpin
      // ⚠ 「电机座」「主电机安装座」「伺服电机支架」里都有「电机」，可它们是**固定件**，
      // 是电机装上去的那块铁，不是电机本身。只看「名字里有没有电机」会把这些
      // 底座、支架、法兰、联轴器统统认成动力源。
      //
      // 后果不算致命但很误导：simulate 会以「电机座 3000rpm」为基准往下推转速，
      // 而真正的电机在它旁边一动不动——报告里每个数都是拿错的那件算出来的。
      //
      // 判据是「带电机字样」**且**「不是安装件」。安装件的词表放在 MOUNT_WORD 里，
      // 和 roleKey 判定「这是 fix 还是 drive」用的是同一批词根。
      const MOUNT_WORD = /座|支架|支座|底座|机架|安装板|底板|法兰板|联轴器|coupling|bracket|mount|frame|base/i
      const MOTOR_WORD = /电机|马达|motor|伺服|servo/i
      const named = list.find((part) => {
        const text = `${part.label || ''}${part.desc || ''}`
        if (!MOTOR_WORD.test(text)) return false
        // 名字里有安装件的词根 → 不是电机。但只认 **label**：
        // desc 里说「用法兰装在电机座上」是在描述怎么装，不是说它自己是个座。
        return !MOUNT_WORD.test(part.label || '')
      })
      if (named) return named
      const cylindrical = list.filter(
        (part) => Array.isArray(part.dims) && (SPIN_SHAPES.includes(part.shape) || part.shape === 'cylinder'),
      )
      return cylindrical.sort((a, b) => (b.dims[0] || 0) - (a.dims[0] || 0))[0] || null
    }

    /**
     * 跑一次仿真。
     *
     * 输入：板子 + 选项
     *   motor     —— 主动件 id（不给就自动挑：有 spin 的 > 叫「电机」的 > 轴类最大件）
     *   rpm       —— 电机空载转速（不给用主动件的 spin，再不给 3000）
     *   torque    —— 电机堵转转矩 N·m（不给按功率/转速估）
     *   load      —— 执行机构阻力矩 N·m（不给按件数估）
     *   duration  —— 仿真时长 s
     *   dt        —— 步长 s
     *   material  —— 默认材质（件上写了 material 就用件的）
     *
     * 返回每一件的稳态转速、达到稳态的时间、电机工作点、以及过程中的问题。
     */
    function simulate(board, options) {
      const opts = options || {}
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const byId = new Map(parts.map((part) => [part.id, part]))
      const edges = inferDrive(board)

      // ---- 挑动力源 -----------------------------------------------------------
      let motor = null
      if (opts.motor && byId.has(opts.motor)) motor = byId.get(opts.motor)
      if (!motor) motor = motorOf(parts)

      const motorRpm = finiteNumber(opts.rpm)
        ? opts.rpm
        : finiteNumber(motor && motor.spin)
          ? motor.spin
          : 3000
      const omega0 = (motorRpm * Math.PI * 2) / 60

      // ---- 电机：功率 → 堵转转矩 ---------------------------------------------
      // 默认按 400 W 估：T = 9550·P(kW)/n(rpm)，再乘 2（伺服一般有 2–3 倍过载）。
      const power = finiteNumber(opts.power) ? opts.power : 400
      const stallTorque = finiteNumber(opts.torque)
        ? opts.torque
        : Math.max(0.01, ((9550 * (power / 1000)) / Math.max(1, motorRpm)) * 2)

      // ---- 折算到电机轴 -------------------------------------------------------
      // 每个件到电机的传动路径：用边表做广度优先，累积传动比和转向。
      const ratioTo = new Map()
      const signTo = new Map()
      const pathTo = new Map()
      if (motor) {
        ratioTo.set(motor.id, 1)
        signTo.set(motor.id, 1)
        pathTo.set(motor.id, [motor.id])
        const adjacent = new Map()
        for (const part of parts) adjacent.set(part.id, [])
        for (const edge of edges) {
          if (!adjacent.has(edge.from) || !adjacent.has(edge.to)) continue
          adjacent.get(edge.from).push({ edge, other: edge.to, forward: true })
          adjacent.get(edge.to).push({ edge, other: edge.from, forward: false })
        }
        const queue = [motor.id]
        while (queue.length) {
          const current = queue.shift()
          for (const step of adjacent.get(current) || []) {
            if (ratioTo.has(step.other)) continue
            const base = ratioTo.get(current)
            const factor = step.forward ? step.edge.ratio : 1 / step.edge.ratio
            const sign = step.forward ? step.edge.sign || 1 : step.edge.sign === -1 ? -1 : 1
            ratioTo.set(step.other, base * factor)
            signTo.set(step.other, (signTo.get(current) || 1) * sign)
            pathTo.set(step.other, [...(pathTo.get(current) || []), step.other])
            queue.push(step.other)
          }
        }
      }
      // ---- 没有动力源：**不许编一个转速出来** --------------------------------
      //
      // 这一条是实测抓出来的，也是「凭空编数」最典型的一处：
      // 一块只有底座 + 两个方柱的板子（用户要求「滑台往返 20mm」），
      // simulate 报 `motor: null`，同时报出 `rpm: 2380.3`。
      //
      // 原因很直接：`motorOf` 没认出动力源，`motor` 是 null，可下面那段
      // 仍然拿默认 `motorRpm=3000` 建电机模型、跑完欧拉积分，最后把稳态转速
      // 当成「这台机器转多快」报出来。**它一点依据都没有。**
      //
      // 用户对这件事的原话是准则级的：「没有 spin 就什么都不算——不能凭空编一个转速出来。」
      //
      // 所以这里提前返回一个**如实为空**的结果：有 `motor: null`、转速为 null、
      // 并在 `why` 里说清楚缺什么。下游（simulateText / digestText / 调度器）
      // 都按「没有读数」处理，而不是显示一个像结论的数。
      if (!motor) {
        return {
          ok: true,
          motor: null,
          why: '板上没有可识别的动力源：没有写 spin 的主动件，也没有名字像电机/马达/伺服的件',
          model: null,
          result: { rpm: null, targetRpm: null, settleSeed: null, stalled: false },
          speeds: [],
          slides: [],
          lockers: [],
          unreached: parts.filter((part) => SPIN_SHAPES.includes(part.shape)).map((part) => part.id),
          suspects: edges.suspects || [],
          edges: edges.map((edge) => ({
            from: edge.from,
            to: edge.to,
            kind: edge.kind,
            ratio: round2(edge.ratio),
            confidence: edge.confidence,
          })),
        }
      }

      // ---- 等效惯量与阻力矩 ---------------------------------------------------
      let inertia = 0
      const unreached = []
      for (const part of parts) {
        if (!SPIN_SHAPES.includes(part.shape)) continue
        if (!ratioTo.has(part.id)) {
          unreached.push(part.id)
          continue
        }
        const ratio = ratioTo.get(part.id)
        // 折到电机轴：J_eq = J·i²（i 是「电机转 1 圈、这件转多少」，所以乘的是它的平方）。
        inertia += inertiaOf(part) * ratio * ratio
      }
      // 电机转子自身的惯量：400W 伺服大约 1e-4 kg·m²。
      inertia += finiteNumber(opts.rotorInertia) ? opts.rotorInertia : 1e-4
      if (!(inertia > 0)) inertia = 1e-3

      // 执行机构阻力：默认 0.6 N·m（刀片切竹子的量级），可调。
      const loadTorque = finiteNumber(opts.load) ? opts.load : 0.6

      // ---- 负载挂在哪个件上，以及它折算到电机轴是多少 -------------------------
      //
      // 这一段以前是**直接拿负载当电机轴上的阻力**，等于假设负载就装在电机轴上。
      // 后果：减速比完全不参与，一块 10:1 的减速箱和一根直连轴算出同样的稳态转速。
      // 实测 20:200 减速的机器抗负载能力被低估 80%（稳态 332 rpm，真实该 1648 rpm）——
      // 那等于说「装不装减速箱一样」，而这正是仿真最该回答的问题之一。
      //
      // 正确的物理是功率守恒：P = T·ω。负载挂在末端、以 ω_load 转动，
      //   T_电机 · ω_电机 = T_负载 · ω_负载
      //   ⇒ T_电机 = T_负载 · (ω_负载/ω_电机) = T_负载 · ratio
      // 而减速比 i = 1/ratio，于是 T_电机 = T_负载 / i —— 这就是减速机「放大扭矩」。
      //
      // 「末端」怎么定：默认取**被带动的回转件里最慢的那一个**（|ratio| 最小），
      // 那正是执行机构。直连时 ratio=1，折算前后一样，不会影响老行为。
      // 用户想指定就写 loadAt。
      let loadRatio = 1
      let loadAt = null
      if (opts.loadAt && ratioTo.has(opts.loadAt)) {
        loadRatio = ratioTo.get(opts.loadAt)
        loadAt = opts.loadAt
      } else if (ratioTo.size > 1) {
        let slowest = null
        for (const part of parts) {
          if (!SPIN_SHAPES.includes(part.shape)) continue
          const ratio = ratioTo.get(part.id)
          if (ratio === undefined) continue
          const magnitude = Math.abs(ratio)
          if (slowest === null || magnitude < slowest.magnitude) slowest = { id: part.id, ratio, magnitude }
        }
        if (slowest) {
          loadRatio = slowest.ratio
          loadAt = slowest.id
        }
      }
      // 折算后的阻力矩。用绝对值：负载总是「反抗运动」，方向和转向无关。
      const reflectedLoad = Math.abs(loadTorque * loadRatio)

      const friction = finiteNumber(opts.friction) ? opts.friction : bottleneckTorque(ratioTo, byId) || 0.05

      // ---- 欧拉积分 -----------------------------------------------------------
      const duration = finiteNumber(opts.duration) && opts.duration > 0 ? opts.duration : 3
      const dt = finiteNumber(opts.dt) && opts.dt > 0 ? opts.dt : 0.001
      const steps = Math.min(200000, Math.ceil(duration / dt))
      let omega = 0
      let settleAt = null
      const trace = []
      const recordEvery = Math.max(1, Math.round(steps / 120))
      for (let step = 0; step < steps; step += 1) {
        // 电机的外特性：转速越高，能给出来的转矩越小。
        const torque = stallTorque * Math.max(0, 1 - omega / omega0)
        // 阻力用**折算到电机轴**的那个负载（reflectedLoad），不是原始 loadTorque。
        const drag = friction + (omega > 1e-9 ? reflectedLoad * (omega / omega0) : 0)
        const alpha = (torque - drag) / inertia
        omega += alpha * dt
        if (omega < 0) omega = 0
        if (step % recordEvery === 0) trace.push({ t: (step * dt), omega })
        if (settleAt === null && step > 20) {
          const target = steadyOmega(stallTorque, omega0, reflectedLoad, friction)
          if (Math.abs(omega - target) < Math.max(0.01, target * 0.02)) settleAt = step * dt
        }
      }
      const finalOmega = omega
      const targetOmega = steadyOmega(stallTorque, omega0, reflectedLoad, friction)

      // ---- 现算每一件的转速 / 线速度 ------------------------------------------
      // 齿条不转，它沿轴向平移：v = π·d·n / 60（d 是配对齿轮的分度圆直径）。
      // 之前它既不在 speeds 里也不在 omega 里，于是动画中「齿轮飞快、齿条纹丝不动」——
      // 那正是「动作幅度和速度自动决定」最该覆盖、却完全没有的一类。
      const speeds = []
      const slides = []
      for (const part of parts) {
        if (!ratioTo.has(part.id)) continue
        const ratio = ratioTo.get(part.id)
        const sign = signTo.get(part.id) || 1
        if (part.shape === 'rack') {
          // 配对齿轮：同一条边上的另一个端点，取它的分度圆半径。
          const mate = parts.find((other) => {
            if (other.id === part.id) return false
            const edge = edges.find(
              (item) =>
                (item.from === part.id && item.to === other.id) || (item.to === part.id && item.from === other.id),
            )
            return !!edge && GEAR_SHAPES.includes(other.shape)
          })
          const mateR = mate && roundOf(mate) ? roundOf(mate).pitch : 0
          // 齿条的平移方向是**它自己的长度方向**（本地 +X），不是它的「轴」。
          // axisOfPart 对齿条返回的是回转轴（+Z），那是齿条齿的朝向，拿它当运动方向
          // 会让齿条朝着齿轮撞过去——那个方向在物理上根本动不了。
          const rot = rotationMatrix(part.rot || [0, 0, 0])
          const travel = [rot[0][0], rot[1][0], rot[2][0]]
          // 齿条的线速度来自配对齿轮的圆周速度：v = ω_mate · r_mate。
          // ω_mate 已经是「电机转速 × 它自己的传动比」，所以这里直接用它的转速。
          const mateOmega = mate ? finalOmega * ratioTo.get(mate.id) || 0 : finalOmega * ratio
          const perSec = Math.abs(mateOmega) * mateR
          slides.push({
            id: part.id,
            label: labelOf(part),
            // mm/s。方向：跟着配对的转向走，正负只是「往哪头」。
            speed: Math.sign(mateOmega || 1) * perSec,
            // 沿齿条自己的长度方向走（本地 +X 转成世界坐标）。
            axis: travel,
            mate: mate ? mate.id : null,
            stage: (pathTo.get(part.id) || []).length - 1,
          })
          continue
        }
        // 用 SPIN_DECLARED_SHAPES：锥齿轮不进传动比推断（相交轴是另一套算法），
        // 但只要 links 里声明过关系，转速就该照传——否则声明了也白声明。
        //
        // ⚠ 这里**不需要**再排支撑件（轴承座）。转动件的白名单本身就不含 bearing，
        // 所以轴承座压根进不到 speeds 里——真板子上 simulate 一直是干净的，
        // 脏的是 spinsOf（它对形状一个字都没筛，只要同轴就往下传）。
        //
        // 曾经在这里加过一道 `if (!isRotor(part)) continue`，变异测试证明它是
        // 死代码：把这道闸门换回形状白名单，13 个变异体里它一个都杀不掉，
        // 因为两条判据对「bearing 转不转」给出同一个答案。宁可删掉，也不留一道
        // 看着在防守、其实永远不会触发的闸门——那会让人误以为这里有人把守。
        if (!SPIN_DECLARED_SHAPES.includes(part.shape)) continue
        speeds.push({
          id: part.id,
          label: labelOf(part),
          rpm: round2(((finalOmega * ratio * sign) / (Math.PI * 2)) * 60),
          ratio: round2(ratio),
          stage: (pathTo.get(part.id) || []).length - 1,
        })
      }
      speeds.sort((a, b) => a.stage - b.stage || a.id.localeCompare(b.id))
      slides.sort((a, b) => a.stage - b.stage || a.id.localeCompare(b.id))

      // ---- 自锁 ---------------------------------------------------------------
      const lockers = parts
        .filter((part) => part.shape === 'worm' && ratioTo.has(part.id))
        .map((part) => ({ id: part.id, label: labelOf(part), ...wormSelfLocking(part) }))

      return {
        ok: true,
        motor: motor
          ? { id: motor.id, label: labelOf(motor), rpm: motorRpm, stallTorque: round2(stallTorque), shape: motor.shape }
          : null,
        model: {
          omega0: round2((omega0 * 60) / (Math.PI * 2)),
          stallTorque: round2(stallTorque),
          inertia: Math.round(inertia * 1e6) / 1e6,
          // load 是用户给的原始值（挂在执行机构上）；loadAt/loadRatio/reflected
          // 是把它折算到电机轴之后的结果。三个都要给出来，否则「我明明写了 20N·m
          // 为什么堵转判断不变」这个问题在输出里查不到。
          load: loadTorque,
          loadAt,
          loadRatio: Math.round(loadRatio * 1000) / 1000,
          reflected: round2(reflectedLoad),
          friction: round2(friction),
        },
        result: {
          rpm: round2((finalOmega * 60) / (Math.PI * 2)),
          targetRpm: round2((targetOmega * 60) / (Math.PI * 2)),
          settleSeed: settleAt === null ? null : round2(settleAt),
          // 电机的两条线交叉在哪儿 —— 那就是工作点。
          stalled: finalOmega < Math.max(1, omega0 * 0.01),
        },
        speeds,
        // 平移件（齿条）：转不起来，但它在走。动画和报告都要它。
        slides,
        lockers,
        unreached,
        suspects: edges.suspects || [],
        edges: edges.map((edge) => ({
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          ratio: round2(edge.ratio),
          confidence: edge.confidence,
          declared: edge.declared === true,
          why: edge.why,
        })),
        trace: trace.slice(0, 120),
      }
    }

    /** 稳态角速度：电机外特性与阻力线的交点，闭式解出来，不必等积分收敛。 */
    function steadyOmega(stallTorque, omega0, loadTorque, friction) {
      if (!(omega0 > 0)) return 0
      // T_stall(1 − ω/ω0) = friction + load·(ω/ω0)
      // 令 x = ω/ω0：T_stall(1 − x) = friction + load·x
      //   x = (T_stall − friction) / (T_stall + load)
      const numerator = stallTorque - friction
      if (numerator <= 0) return 0
      const x = numerator / (stallTorque + loadTorque)
      return Math.max(0, x) * omega0
    }

    /** 各轴承/滑动处的常数摩擦，按整机规模估一个：越大越难启，但稳态几乎不受影响。 */
    function bottleneckTorque(ratioTo, byId) {
      let sum = 0
      for (const [id, ratio] of ratioTo) {
        const part = byId.get(id)
        if (!part) continue
        if (part.shape === 'bearing') sum += 0.004
        sum += inertiaOf(part) * ratio * ratio * 0.5
      }
      return round2(sum)
    }

    /**
     * 把仿真结果写成一句话，摘要和检查共用。
     */
    function simulateText(sim) {
      if (!sim || !sim.ok) return ''
      // 没有动力源就是**没有读数**，不是「0 rpm」。这句话以前会印成「稳态 nullrpm」，
      // 更早（在没认出电机时）印的是一个凭空算出来的 2380.3rpm。两种都不行：
      // 一种看着像坏了，一种看着像结论。
      if (!sim.motor) return sim.why || '没有动力源，没有可算的转速'
      const bits = []
      if (sim.motor) bits.push(`源 ${sim.motor.label} ${sim.motor.rpm}rpm`)
      bits.push(`稳态 ${sim.result.rpm}rpm`)
      if (sim.result.settleSeed !== null && sim.result.settleSeed !== undefined) {
        bits.push(`${sim.result.settleSeed}s 到位`)
      }
      if (sim.result.stalled) bits.push('堵转')
      const locked = sim.lockers.filter((item) => item.locking).map((item) => item.label)
      if (locked.length) bits.push(`${locked.join('/')} 自锁`)
      // 减速比会放大扭矩，所以「挂在末端的 20N·m」和「电机轴上的 20N·m」不是一回事。
      // 折算前后差得远的时候必须说出来，否则用户看到「我写了 20N·m 为什么不堵转」查不到原因。
      const model = sim.model || {}
      if (
        finiteNumber(model.load) &&
        finiteNumber(model.reflected) &&
        Math.abs(model.reflected - model.load) > Math.max(0.01, Math.abs(model.load) * 0.02)
      ) {
        const ratio = finiteNumber(model.loadRatio) ? model.loadRatio : 1
        const gear = ratio > 0 ? `（减速比 ${Math.round((1 / ratio) * 100) / 100}）` : ''
        bits.push(`负载 ${model.load}N·m${gear}折算到电机轴 ${model.reflected}N·m`)
      }
      return bits.join(' · ')
    }

    // ---------------------------------------------------------------------------
    // 动画：把「每一件的转速」变成「这一帧每一件转了多少」
    // ---------------------------------------------------------------------------

    /**
     * 动画状态机。仿真是慢的（要积分几秒钟），动画是快的（每帧 16ms），
     * 两者分开：simulate() 只在参数变了之后跑一次，advance() 每帧只做乘加。
     *
     * 时间轴是「仿真时刻」而不是墙上时间：拖慢放、暂停、单步都只是改 t 的走法，
     * 每一件的角度永远是 angleOf(id) = 起点相位 + ω·t，不累积。
     */
    function createAnimation(board, options) {
      const opts = options || {}
      const sim = simulate(board, opts)
      // ω 用「稳态转速」而不是积分曲线：到位之后本来就是这个值，
      // 曲线只用来回答「多久到位」，画面上没必要跟着抖。
      const omega = new Map()
      for (const item of sim.speeds) {
        omega.set(item.id, (item.rpm * Math.PI * 2) / 60)
      }
      const state = {
        board,
        sim,
        omega,
        // 平移件（齿条）：id → { speed(mm/s), axis }。它不转，但每一帧要沿轴挪 vt。
        slides: new Map((sim.slides || []).map((item) => [item.id, item])),
        t: 0,
        playing: true,
        // 倍率在下面算完 omega/slides 之后定：自动倍率要知道「最快的件有多快」。
        speed: 1,
        autoSpeed: 1,
        // 每件的初始相位：齿轮啮合要错开半齿，否则首帧两个齿顶对着顶。
        phase: new Map(),
      }
      // 相位按「谁被谁咬」来定，两个来源都算上：
      //   1. mechsOf：links 里声明的传动副
      //   2. inferDrive：从几何认出来的（两件挨得正好）
      // 只用第 1 个的话，一块没写 links、但齿轮清清楚楚咬着的板，首帧就是齿顶顶齿顶——
      // 看着像画错了。这件事和「动作幅度自动决定」是同一类：关系认得出来，就该自动用上。
      const bite = (drivenId) => {
        const driven = (board.parts || []).find((part) => part.id === drivenId)
        if (driven && finiteNumber(driven.teeth) && driven.teeth > 0) {
          state.phase.set(driven.id, Math.PI / driven.teeth)
        }
      }
      for (const mech of mechsOf(board)) {
        if (mech.kind !== 'mesh') continue
        bite(mech.b)
      }
      for (const edge of inferDrive(board)) {
        if (edge.kind !== 'mesh' || edge.declared) continue
        bite(edge.to)
      }
      // 间歇机构：找出「谁在推谁」。从动件每帧按间歇曲线走，不再匀速。
      //
      // 「谁是主动」不能按「谁不是间歇件」判——凸轮和槽轮都是间歇件（都在 isIntermittent 里），
      // 一对凸轮×槽轮时两边都命中，于是哪边都不算从动，间歇永远挂不上。
      // 正确的判据是「谁被谁驱动」：用传动边的方向（edge.from → edge.to），
      // 后面那个就是从动件；它是不是间歇件才决定要不要用间歇曲线。
      const intermittent = new Map()
      const byId = new Map((board.parts || []).map((part) => [part.id, part]))
      const noteIntermittent = (driverId, followerId) => {
        const follower = byId.get(followerId)
        if (!follower || !isIntermittent(follower)) return
        if (!state.omega.has(driverId) || !state.omega.has(followerId)) return
        // 凸轮自己作为主动件时**不该**走间歇曲线（它本来就是匀速转的）：
        // 只有当它被别的东西带、并且它在链条后端时，才按间歇走。
        intermittent.set(followerId, { driver: driverId, part: follower, sign: 1 })
      }
      for (const edge of inferDrive(board)) {
        if (edge.kind !== 'mesh') continue
        noteIntermittent(edge.from, edge.to)
      }
      state.intermittent = intermittent
      // 自动倍率只是**建议值**，不动 state.speed。
      //
      // 一开始我把 state.speed 的默认值直接设成了自动倍率，结果两个测试挂了：
      // 它们用 advance(anim, 主动件转一圈的时间) 来定位「停下来」的时刻，
      // 而这个时间是按 speed=1 推的。倍率一变成 0.72，advance 走过的仿真时间
      // 就少了一截，机构停在了两格之间。
      //
      // 往深了说这是职责划分问题：advance 的 speed 是**仿真时间倍率**，
      // 「转多快才好看」是**展示层的选择**。核心库不该替 UI 决定播放速度，
      // 否则任何按仿真时间做推理的调用方（测试、导出逐帧、离线渲染）都会莫名其妙加速。
      state.autoSpeed = autoSpeedOf(state)
      if (finiteNumber(opts.speed)) state.speed = opts.speed
      return state
    }

    /**
     * 一眼能看清的转速窗口（每帧转多少度）。
     *
     * 60fps 下：
     *   < 2°/帧   太慢，看着像静止（1 秒才转不到 1/6 圈）
     *   2–30°/帧  舒服，能看清齿在动
     *   > 60°/帧  太快，像在抖
     *   > 180°/帧 必然混叠——60fps 采样半圈以上的旋转，看上去可能**倒转**
     */
    const FRAME_FLOOR = 2
    const FRAME_CEIL = 30
    const FPS = 60

    /**
     * 让最快件刚好 30°/帧的倍率。
     *
     * **为什么需要它**：一块真实的减速箱上，转速跨度可以到 50:1
     * （实测这块板：蜗杆 1428.6 rpm，刀轮 28.6 rpm，差 50 倍）。
     * 固定的倍率表（0.05/0.1/0.25/0.5/1/2/5）在任何一档都只能看清一端：
     *   ×0.05…0.1  蜗杆可读，刀轮 0.14°/帧 —— 看着完全静止
     *   ×1 及以上  刀轮可读，蜗杆 143°/帧 —— 每帧转过半圈，看着像在乱闪
     * 用户看到的现象是「有的件在乱抖，有的件一动不动」，会以为动画坏了。
     *
     * 自动倍率不是万能药（50:1 的跨度没法一屏同时看清），但至少保证
     * **最快的那件是可读的**，而不是一上手就在混叠区。
     * 想盯住慢的那一端，把倍率往上调就是了——那是用户的选择，不该是默认。
     */
    function autoSpeedOf(animation) {
      if (!animation || !animation.omega) return 1
      const perFrame = []
      for (const speed of animation.omega.values()) {
        perFrame.push((Math.abs(speed) * 180) / Math.PI / FPS)
      }
      // 齿条：按「每帧走多少 mm」参与，30mm/帧 折算成 30°/帧 的同一把尺。
      for (const slide of (animation.slides || new Map()).values()) {
        const per = Math.abs(slide.speed || 0) / FPS
        if (per > 0) perFrame.push(per)
      }
      const moving = perFrame.filter((deg) => deg > 0)
      if (!moving.length) return 1

      // **不按最快件算，按「尽量多件落在窗口里」算。**
      //
      // 第一版按最快件定倍率，结果 24 件里只有 1 件可读：蜗杆舒服了，
      // 50 倍慢的刀轮变成 0.14°/帧——看上去完全静止。一块板子上刀轮有 16 个，
      // 蜗杆只有 4 个，「让蜗杆好看」是拿多数换少数。
      //
      // 现在扫一遍候选倍率，取**可读件数最多**的那个。这样慢的那一端先保住
      // （它们在件数上占多数），快的少数件转太快是能靠人眼容忍的。
      let best = 1
      let bestScore = -1
      // 候选：从「让最快件正好 30°/帧」一路到「让最慢件正好 30°/帧」，
      // 对数均匀取样，覆盖两个数量级。
      const fastest = Math.max(...moving)
      const slowest = Math.min(...moving)
      const hi = FRAME_CEIL / slowest   // 慢端也进窗口的最大倍率
      const lo = FRAME_CEIL / fastest   // 快端进窗口的最小倍率
      const steps = 60
      for (let index = 0; index <= steps; index += 1) {
        const ratio = lo > 0 ? (hi / lo) : 1
        const speed = lo * Math.pow(ratio, index / steps)
        let count = 0
        for (const deg of moving) {
          const scaled = deg * speed
          if (scaled >= FRAME_FLOOR && scaled <= FRAME_CEIL) count += 1
        }
        // 同样多的可读件时，偏好**更接近 1** 的倍率：能不调就不调。
        //
        // 一开始这里的偏好写反了（偏好更慢），于是「一块本来就看得清的板子」
        // 被判成该用 1.2× —— 实测 3rpm 的蜗杆板算出 1.2×，可 1.2× 下
        // 反而一件可读都没有（快的那件 30.01°/帧，刚好越过 30 的上限）。
        // 倍率是有代价的：它改变的是「这块机器看起来转多快」这件事本身。
        const score = count * 1000 - Math.abs(Math.log(speed))
        if (score > bestScore) {
          bestScore = score
          best = speed
        }
      }
      // 自动倍率只在**真的需要**的时候才偏离 1。
      // 一件可读都没有的倍率不该被选中——那是把一块本来还能看的板子调得更糟。
      const countAt = (speed) => moving.filter((deg) => {
        const scaled = deg * speed
        return scaled >= FRAME_FLOOR && scaled <= FRAME_CEIL
      }).length
      const baseline = countAt(1)
      if (countAt(best) <= baseline) return 1
      return tidySpeed(best)
    }

    /** 把倍率贴到好读的档位上：0.02 / 0.05 / 0.1 / 0.21 这类。 */
    function tidySpeed(value) {
      if (!(value > 0)) return 1
      if (value >= 1) return Math.round(value * 100) / 100
      if (value >= 0.1) return Math.round(value * 100) / 100
      if (value >= 0.01) return Math.round(value * 1000) / 1000
      return Math.max(0.001, Math.round(value * 10000) / 10000)
    }

    /**
     * 这一版的转速跨度有多宽，以及每个倍率下分别有几件能看清。
     *
     * 给面板用：让用户知道「为什么我调快了刀轮就变成一片糊」——
     * 那不是渲染坏了，是这块板子本身有 50 倍速差。
     */
    function speedSpreadOf(animation) {
      if (!animation || !animation.omega) return null
      const values = [...animation.omega.values()]
        .map((speed) => Math.abs(speed) * 180 / Math.PI)
        .filter((deg) => deg > 0)
      if (!values.length) return null
      const fastest = Math.max(...values)
      const slowest = Math.min(...values)
      return {
        // 最快件每帧转多少度（1× 下）
        fastestPerFrame: fastest / FPS,
        slowestPerFrame: slowest / FPS,
        // 比值：50 倍速差意味着一档倍率顾不了一头
        ratio: slowest > 0 ? fastest / slowest : Infinity,
        // 自动倍率下各有几件落在可读窗口里
        readableAtAuto: readableCount(animation, autoSpeedOf(animation)),
        total: values.length,
      }
    }

    /** 某个倍率下，有几件的每帧转角落在可读窗口里。 */
    function readableCount(animation, speed) {
      let count = 0
      for (const omega of animation.omega.values()) {
        const degPerFrame = (Math.abs(omega) * 180) / Math.PI / FPS * speed
        if (degPerFrame >= FRAME_FLOOR && degPerFrame <= FRAME_CEIL) count += 1
      }
      return count
    }

    /** 推进 dt 秒（仿真时间），返回当前时刻 t。 */
    function advance(animation, dt) {
      if (!animation || !animation.playing) return animation ? animation.t : 0
      animation.t += Math.max(0, dt) * (animation.speed || 1)
      return animation.t
    }

    /**
     * 这一帧每一件绕自身轴转了多少弧度。
     *
     * 只返回**真的会动**的件（转速不为零且在仿真里被推到了），
     * 没被推到的不动——那正是「链路断了」的视觉证据：电机在转，刀盘纹丝不动。
     */
    function anglesAt(animation) {
      const out = {}
      if (!animation) return out
      for (const [id, speed] of animation.omega) {
        const phase = animation.phase.get(id) || 0
        // 间歇机构（凸轮 / 槽轮 / 棘轮）：它们不是匀速转，而是「转一圈、咔一格、停住」。
        // 主动件匀速转过的角度是 speed·t，从动件按间歇曲线走——
        // 匀速模型下这类机构看起来和齿轮没区别，那才是「动作幅度不由参数决定」的根源。
        const source = animation.intermittent && animation.intermittent.get(id)
        if (source) {
          const driveAngle = (animation.omega.get(source.driver) || 0) * animation.t
          const stepped = intermittentAngle(source.part, driveAngle)
          if (stepped !== null) {
            // 注意**不加 phase**：那半齿的相位是给齿轮避开齿顶顶齿顶用的，
            // 间歇件的格位本来就是由槽数定死的整数格，叠上半个相位就永远停在格子中间
            // （实测 6 槽槽轮停在 1.5 格上，正是这个原因）。
            out[id] = stepped * (source.sign || 1)
            continue
          }
        }
        out[id] = phase + speed * animation.t
      }
      return out
    }

    /**
     * 这一帧每一件沿自身轴平移了多少毫米（齿条用）。
     *
     * 和角度一样是「速度 × 时间」，不在上一帧上累加：掉帧、暂停、变速都不会走偏。
     * 位移和转角分开两套，因为齿条转不了——它就是沿轴走直线。
     */
    function offsetsAt(animation) {
      const out = {}
      if (!animation || !animation.slides) return out
      for (const [id, slide] of animation.slides) {
        out[id] = { distance: (slide.speed || 0) * animation.t, axis: slide.axis || [0, 0, 1] }
      }
      return out
    }

    /**
     * 一帧的完整描述，交给渲染层。
     *
     * 顺带把「哪些件没被驱动到」挑出来：仿真说 25 件没推到，画面上一动不动，
     * 用户看到的就是「电机在转、刀盘不转」——这比任何文字都直接。
     */
    function frameAt(animation, dt) {
      advance(animation, dt)
      const angles = anglesAt(animation)
      const offsets = offsetsAt(animation)
      const moving = Object.keys(angles).filter((id) => Math.abs(animation.omega.get(id) || 0) > 0)
      return {
        t: animation.t,
        playing: animation.playing,
        angles,
        offsets,
        moving,
        sliding: Object.keys(offsets).filter((id) => Math.abs(offsets[id].distance) > 0),
        still: animation.sim.unreached.slice(),
      }
    }

    /** 带/链的中心线：两段包角 + 两条切线，闭合。交叉带用内公切线。 */
    function beltPath3D(a, b, crossed) {
      const A = roundOf(a)
      const B = roundOf(b)
      if (!A || !B) return null
      const dot = A.axis[0] * B.axis[0] + A.axis[1] * B.axis[1] + A.axis[2] * B.axis[2]
      if (Math.abs(dot) < 0.9) return null
      const axis = dot < 0 ? [-A.axis[0], -A.axis[1], -A.axis[2]] : A.axis
      const gap = centerGap(a, b, axis)
      const d = gap.planar
      if (d < 1e-3) return null
      const ra = A.radius
      const rb = B.radius
      const k = (crossed ? ra + rb : rb - ra) / d
      if (Math.abs(k) > 0.995) return null
      const u = [
        (b.at[0] - a.at[0] - gap.along * axis[0]) / d,
        (b.at[1] - a.at[1] - gap.along * axis[1]) / d,
        (b.at[2] - a.at[2] - gap.along * axis[2]) / d,
      ]
      const v = [
        axis[1] * u[2] - axis[2] * u[1],
        axis[2] * u[0] - axis[0] * u[2],
        axis[0] * u[1] - axis[1] * u[0],
      ]
      const scale = Math.sqrt(Math.max(0, 1 - k * k))
      const normalAt = (sign) => [
        u[0] * k + v[0] * scale * sign,
        u[1] * k + v[1] * scale * sign,
        u[2] * k + v[2] * scale * sign,
      ]
      const m1 = normalAt(1)
      const m2 = normalAt(-1)
      const pointOn = (center, radius, normal, outward) => [
        center[0] + normal[0] * radius * outward,
        center[1] + normal[1] * radius * outward,
        center[2] + normal[2] * radius * outward,
      ]
      const ca = a.at
      const cb = b.at
      const pA1 = pointOn(ca, ra, m1, 1)
      const pA2 = pointOn(ca, ra, m2, 1)
      const pB1 = pointOn(cb, rb, m1, crossed ? -1 : 1)
      const pB2 = pointOn(cb, rb, m2, crossed ? -1 : 1)
      const center = { x: ca, u, v, r: ra }
      const centerB = { x: cb, u, v, r: rb }
      const angleOf = (info, point) => {
        const dx = point[0] - info.x[0]
        const dy = point[1] - info.x[1]
        const dz = point[2] - info.x[2]
        return Math.atan2(dx * v[0] + dy * v[1] + dz * v[2], dx * u[0] + dy * u[1] + dz * u[2])
      }
      const arc = (info, from, to, through) => {
        const start = angleOf(info, from)
        const end = angleOf(info, to)
        let span = wrapAngle(end - start)
        if (wrapAngle(through - start) > span) span -= Math.PI * 2
        const steps = Math.max(8, Math.round((Math.abs(span) / (Math.PI * 2)) * 40))
        const points = []
        for (let index = 0; index <= steps; index += 1) {
          const angle = start + (span * index) / steps
          points.push([
            info.x[0] + Math.cos(angle) * info.r * u[0] + Math.sin(angle) * info.r * v[0],
            info.x[1] + Math.cos(angle) * info.r * u[1] + Math.sin(angle) * info.r * v[1],
            info.x[2] + Math.cos(angle) * info.r * u[2] + Math.sin(angle) * info.r * v[2],
          ])
        }
        return points
      }
      // 带永远绕在「远离对方」的那一侧：A 走 -u，B 走 +u。
      const arcA = arc(center, pA1, pA2, Math.PI)
      const arcB = arc(centerB, pB2, pB1, 0)
      return { axis, points: arcA.concat(arcB), width: Math.max(5, Math.min(ra, rb) * 0.5), ra, rb }
    }

    /** 沿闭环扫出一个矩形截面的「带」。 */
    function ribbonMesh(points, width, thickness, axis) {
      const verts = []
      const rings = []
      const count = points.length
      for (let index = 0; index < count; index += 1) {
        const point = points[index]
        const previous = points[(index - 1 + count) % count]
        const next = points[(index + 1) % count]
        const tangent = normalize3([next[0] - previous[0], next[1] - previous[1], next[2] - previous[2]])
        const side = normalize3([
          axis[1] * tangent[2] - axis[2] * tangent[1],
          axis[2] * tangent[0] - axis[0] * tangent[2],
          axis[0] * tangent[1] - axis[1] * tangent[0],
        ])
        const halfRadial = thickness / 2
        const halfAxial = width / 2
        const ring = []
        for (const [sr, sa] of [
          [1, 1],
          [1, -1],
          [-1, -1],
          [-1, 1],
        ]) {
          verts.push([
            point[0] + side[0] * halfRadial * sr + axis[0] * halfAxial * sa,
            point[1] + side[1] * halfRadial * sr + axis[1] * halfAxial * sa,
            point[2] + side[2] * halfRadial * sr + axis[2] * halfAxial * sa,
          ])
          ring.push(verts.length - 1)
        }
        rings.push(ring)
      }
      const faces = []
      for (let index = 0; index < rings.length; index += 1) {
        const nextRing = rings[(index + 1) % rings.length]
        for (let side = 0; side < 4; side += 1) {
          const nextSide = (side + 1) % 4
          faces.push({ v: [rings[index][side], rings[index][nextSide], nextRing[nextSide], nextRing[side]] })
        }
      }
      return { verts, faces }
    }

    function shadeFaces(color, verts, faces) {
      return faces.map((face) => {
        const normal = faceNormal(verts, face.v)
        const colors = shadeColor(color, normal)
        return {
          indices: face.v,
          holes: face.holes || null,
          inner: face.inner === true,
          normal,
          fill: colors.fill,
          stroke: colors.stroke,
        }
      })
    }

    const MECH_COLOR = { belt: '#4c5563', chain: '#5b6472', mesh: '#8b5cf6', rack: '#d97706', worm: '#0ea5e9', idler: '#4c5563' }

    /**
     * 传动副的世界空间几何：带/链是实体带，啮合是分度圆虚线圈。
     * 这些不进 parts（不占零件位），只作为叠加层画在零件之间。
     */
    function compileMechs(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const byId = new Map(parts.map((part) => [part.id, part]))
      const overlays = []
      const circles = []
      const skipped = []
      for (const mech of mechsOf(board)) {
        const a = byId.get(mech.a)
        const b = byId.get(mech.b)
        if (!a || !b) continue
        // 惰轮也画一段带：它和相邻轮之间的那段是真的存在的（就是带绕过去的那一小节）。
        // 不画的话，板子上会显示一个孤零零的轮子，看不出它是干什么的。
        if (mech.kind === 'idler' || mech.kind === 'belt' || mech.kind === 'chain') {
          const path = beltPath3D(a, b, mech.crossed === true)
          if (!path) {
            skipped.push(`${mechText(mech, parts)}：两轮不在同一平面或靠得太近，带画不出来`)
            continue
          }
          const bandWidth = Math.max(8, Math.min(path.ra, path.rb) * 0.9)
          const thickness = Math.max(1.4, Math.min(6, bandWidth * 0.14))
          const mesh = ribbonMesh(path.points, bandWidth, thickness, path.axis)
          const color = MECH_COLOR[mech.kind]
          overlays.push({
            id: `${mech.kind}-${a.id}-${b.id}`,
            kind: mech.kind,
            color,
            alpha: 0.88,
            verts: mesh.verts,
            faces: shadeFaces(color, mesh.verts, mesh.faces),
            edges: [],
            dashed: false,
          })
          continue
        }
        if (mech.kind === 'mesh') {
          for (const part of [a, b]) {
            const info = roundOf(part)
            if (!info) continue
            circles.push({ center: part.at, axis: info.axis, radius: info.pitch, color: MECH_COLOR.mesh })
            circles.push({ center: part.at, axis: info.axis, radius: info.pitch * 0.985, color: MECH_COLOR.mesh })
          }
          continue
        }
        if (mech.kind === 'rack') {
          // 齿轮齿条：画齿轮的分度圆 + 齿条的分度线，两条相切才叫真的咬上了。
          const rack = a.shape === 'rack' ? a : b
          const gear = rack === a ? b : a
          if (rack.shape !== 'rack') continue
          const info = roundOf(gear)
          if (info) {
            circles.push({ center: gear.at, axis: info.axis, radius: info.pitch, color: MECH_COLOR.rack })
            circles.push({ center: gear.at, axis: info.axis, radius: info.pitch * 0.985, color: MECH_COLOR.rack })
          }
          const line = rackPitchLine(rack)
          const reach = rack.dims[0] / 2
          const thickness = Math.max(1.2, Math.min(4, rack.dims[1] * 0.08))
          const half = rack.dims[2] / 2
          // 分度线画成一根细长的扁条：沿齿条长度方向，宽度取齿条厚度。
          const mesh = ribbonMesh(
            [
              [line.point[0] - line.tangent[0] * reach, line.point[1] - line.tangent[1] * reach, line.point[2] - line.tangent[2] * reach],
              [line.point[0] + line.tangent[0] * reach, line.point[1] + line.tangent[1] * reach, line.point[2] + line.tangent[2] * reach],
            ],
            Math.max(2, half * 2),
            thickness,
            line.normal,
          )
          if (mesh) {
            overlays.push({
              id: `rack-${a.id}-${b.id}`,
              kind: 'rack',
              color: MECH_COLOR.rack,
              alpha: 0.8,
              verts: mesh.verts,
              faces: shadeFaces(MECH_COLOR.rack, mesh.verts, mesh.faces),
              edges: [],
              dashed: false,
            })
          }
          continue
        }
        if (mech.kind === 'worm') {
          // 蜗轮蜗杆：两轮分度圆都画出来，外加一条中心距指示线——两轴垂直交错，
          // 光看两个圆是看不出「它们在咬」的。
          const worm = a.shape === 'worm' ? a : b.shape === 'worm' ? b : null
          if (!worm) continue
          const wheel = worm === a ? b : a
          for (const part of [worm, wheel]) {
            const info = roundOf(part)
            if (!info) continue
            circles.push({ center: part.at, axis: info.axis, radius: info.pitch, color: MECH_COLOR.worm })
            circles.push({ center: part.at, axis: info.axis, radius: info.pitch * 0.985, color: MECH_COLOR.worm })
          }
          if (Array.isArray(worm.at) && Array.isArray(wheel.at)) {
            const thickness = Math.max(1.2, Math.min(4, Math.min(roundOf(worm)?.pitch || 10, roundOf(wheel)?.pitch || 10) * 0.08))
            const mesh = ribbonMesh([worm.at.slice(), wheel.at.slice()], 3, thickness, axisOfPart(worm))
            if (mesh) {
              overlays.push({
                id: `worm-${a.id}-${b.id}`,
                kind: 'worm',
                color: MECH_COLOR.worm,
                alpha: 0.7,
                verts: mesh.verts,
                faces: shadeFaces(MECH_COLOR.worm, mesh.verts, mesh.faces),
                edges: [],
                dashed: false,
              })
            }
          }
          continue
        }
      }
      return { overlays, circles, skipped }
    }

    const LOCAL_MESH_CACHE_MAX = 512
    const LOCAL_MESH_CACHE = new Map()
    const EXTERNAL_MESH_CACHE = new WeakMap()

    function localMeshKey(part) {
      const dims = part.dims || []
      const d0 = dims[0] || 0
      const d1 = dims[1] || 0
      const d2 = dims[2] || 0
      const feats = part.features && part.features.length ? JSON.stringify(part.features) : ''
      return `${part.shape}|${d0},${d1},${d2}|${part.hole || 0}|${part.teeth || 0}|${part.starts || 0}|${part.slots || 0}|${part.helix || 0}|${part.detail || ''}|${feats}`
    }

    function buildLocalTopology(mesh) {
      const verts = mesh.verts || []
      const faces = mesh.faces || []
      const vCount = verts.length
      const fCount = faces.length
      const vertsFlat = new Float64Array(vCount * 3)
      for (let i = 0; i < vCount; i += 1) {
        const pt = verts[i]
        const o = i * 3
        vertsFlat[o] = pt[0]
        vertsFlat[o + 1] = pt[1]
        vertsFlat[o + 2] = pt[2]
      }
      const localNormals = new Float64Array(fCount * 3)
      const stride = vCount + 1
      const edgeIndex = new Map()
      const eA = []
      const eB = []
      const eF1 = []
      const eF2 = []
      const recordLoop = (indices, fi) => {
        const len = indices.length
        for (let k = 0; k < len; k += 1) {
          const a0 = indices[k]
          const b0 = indices[k + 1 === len ? 0 : k + 1]
          const lo = a0 < b0 ? a0 : b0
          const hi = a0 < b0 ? b0 : a0
          const key = lo * stride + hi
          const idx = edgeIndex.get(key)
          if (idx !== undefined) {
            eF2[idx] = fi
          } else {
            edgeIndex.set(key, eA.length)
            eA.push(lo)
            eB.push(hi)
            eF1.push(fi)
            eF2.push(-1)
          }
        }
      }
      for (let fi = 0; fi < fCount; fi += 1) {
        const face = faces[fi]
        const n = faceNormal(verts, face.v)
        const no = fi * 3
        localNormals[no] = n[0]
        localNormals[no + 1] = n[1]
        localNormals[no + 2] = n[2]
        recordLoop(face.v, fi)
        if (face.holes) {
          for (let h = 0; h < face.holes.length; h += 1) recordLoop(face.holes[h], fi)
        }
      }
      const eCount = eA.length
      const edgeA = Int32Array.from(eA)
      const edgeB = Int32Array.from(eB)
      const edgeF1 = Int32Array.from(eF1)
      const edgeF2 = Int32Array.from(eF2)
      const edgeCrease = new Uint8Array(eCount)
      for (let ei = 0; ei < eCount; ei += 1) {
        const f2 = edgeF2[ei]
        if (f2 < 0) {
          edgeCrease[ei] = 1
        } else {
          const o1 = edgeF1[ei] * 3
          const o2 = f2 * 3
          const dot =
            localNormals[o1] * localNormals[o2]
            + localNormals[o1 + 1] * localNormals[o2 + 1]
            + localNormals[o1 + 2] * localNormals[o2 + 2]
          edgeCrease[ei] = dot < CREASE_DOT ? 1 : 0
        }
      }
      return { verts, vertsFlat, faces, localNormals, edgeA, edgeB, edgeF1, edgeF2, edgeCrease }
    }

    function getCachedLocalTopology(part) {
      if (part.shape === 'mesh' && part.mesh) {
        const off = part.meshOffset
        const offsetKey = Array.isArray(off) ? `${off[0] || 0},${off[1] || 0},${off[2] || 0}` : ''
        const cached = EXTERNAL_MESH_CACHE.get(part.mesh)
        if (cached && cached.offsetKey === offsetKey) return cached.topo
        const topo = buildLocalTopology(externalMesh(part))
        EXTERNAL_MESH_CACHE.set(part.mesh, { offsetKey, topo })
        return topo
      }
      const key = localMeshKey(part)
      const cached = LOCAL_MESH_CACHE.get(key)
      if (cached !== undefined) {
        LOCAL_MESH_CACHE.delete(key)
        LOCAL_MESH_CACHE.set(key, cached)
        return cached
      }
      const topo = buildLocalTopology(localMesh(part))
      if (LOCAL_MESH_CACHE.size >= LOCAL_MESH_CACHE_MAX) {
        LOCAL_MESH_CACHE.delete(LOCAL_MESH_CACHE.keys().next().value)
      }
      LOCAL_MESH_CACHE.set(key, topo)
      return topo
    }

    /**
     * 把一块板编译成世界空间的顶点、面与特征边。相机变化时无需重算。
     */
    function compileBoard(board) {
      const parts = []
      const source = Array.isArray(board && board.parts) ? board.parts : []
      const sourceById = new Map()
      for (let i = 0; i < source.length; i += 1) {
        const p = source[i]
        if (p && p.id) sourceById.set(p.id, p)
      }
      // 啮合的齿轮错开半齿：否则两轮的齿顶会一头撞在另一头齿顶上，看着像插在一起。
      const phaseOf = new Map()
      for (const mech of mechsOf(board)) {
        if (mech.kind !== 'mesh') continue
        const driven = sourceById.get(mech.b)
        if (driven && driven.teeth) phaseOf.set(driven.id, 180 / driven.teeth)
      }
      for (let index = 0; index < source.length; index += 1) {
        const part = source[index]
        // 被隐藏的分层：留个空壳占位，下标不变（图例、悬停索引照旧对得上），但不生成网格，
        // 既省下这段几何计算，也不会进 bbox 把视野撑大。
        if (part && part.hidden) {
          parts.push({
            id: part.id,
            label: part.label,
            color: part.color,
            stroke: scaleColor(part.color, 0.5),
            light: scaleColor(part.color, 1.45),
            role: part.role,
            roleLabel: part.roleLabel,
            hidden: true,
            alpha: 0,
            confidence: part.confidence,
            dashed: false,
            verts: [],
            faces: [],
            // 投影按 part.edges 走：占位件也必须给一个空表，否则「把四层全藏起来」会当场抛。
            edges: [],
            ports: [],
            center: part.at || [0, 0, 0],
            at: part.at || [0, 0, 0],
          })
          continue
        }
        const topo = getCachedLocalTopology(part)
        const baseRot = part.rot || [0, 0, 0]
        const rotArr = rotationMatrix([baseRot[0], baseRot[1], baseRot[2] + (phaseOf.get(part.id) || 0)])
        const r00 = rotArr[0][0], r01 = rotArr[0][1], r02 = rotArr[0][2]
        const r10 = rotArr[1][0], r11 = rotArr[1][1], r12 = rotArr[1][2]
        const r20 = rotArr[2][0], r21 = rotArr[2][1], r22 = rotArr[2][2]
        const at = part.at || [0, 0, 0]
        const ax = at[0], ay = at[1], az = at[2]

        const srcFlat = topo.vertsFlat
        const vCount = topo.verts.length
        const verts = new Array(vCount)
        const vertsFlat = new Float64Array(vCount * 3)
        for (let vi = 0; vi < vCount; vi += 1) {
          const o = vi * 3
          const lx = srcFlat[o], ly = srcFlat[o + 1], lz = srcFlat[o + 2]
          const wx = r00 * lx + r01 * ly + r02 * lz + ax
          const wy = r10 * lx + r11 * ly + r12 * lz + ay
          const wz = r20 * lx + r21 * ly + r22 * lz + az
          vertsFlat[o] = wx
          vertsFlat[o + 1] = wy
          vertsFlat[o + 2] = wz
          verts[vi] = [wx, wy, wz]
        }

        const baseRgb = hexToRgb(part.color)
        const br = baseRgb[0], bg = baseRgb[1], bb = baseRgb[2]
        const partStroke = rgbScaledHex(br, bg, bb, 0.5)
        const partLight = rgbScaledHex(br, bg, bb, 1.45)
        const faceStroke = rgbScaledHex(br, bg, bb, 0.52)
        const lx0 = LIGHT[0], ly0 = LIGHT[1], lz0 = LIGHT[2]

        const topoFaces = topo.faces
        const fCount = topoFaces.length
        const localNormals = topo.localNormals
        const normalsFlat = new Float64Array(fCount * 3)
        const faces = new Array(fCount)
        for (let fi = 0; fi < fCount; fi += 1) {
          const no = fi * 3
          const nlx = localNormals[no], nly = localNormals[no + 1], nlz = localNormals[no + 2]
          const nx = r00 * nlx + r01 * nly + r02 * nlz
          const ny = r10 * nlx + r11 * nly + r12 * nlz
          const nz = r20 * nlx + r21 * nly + r22 * nlz
          normalsFlat[no] = nx
          normalsFlat[no + 1] = ny
          normalsFlat[no + 2] = nz
          const lambert = nx * lx0 + ny * ly0 + nz * lz0
          const fill = rgbScaledHex(br, bg, bb, 0.74 + 0.34 * (lambert > 0 ? lambert : 0))
          const srcFace = topoFaces[fi]
          faces[fi] = {
            indices: srcFace.v,
            holes: srcFace.holes || null,
            inner: srcFace.inner === true,
            normal: [nx, ny, nz],
            fill,
            stroke: faceStroke,
          }
        }

        // 特征边与拓扑已缓存：仅生成与公共 API 兼容的 edges 视图 + 保留平坦缓冲供 projectBoard 直读。
        const tEdgeA = topo.edgeA
        const tEdgeB = topo.edgeB
        const tEdgeF1 = topo.edgeF1
        const tEdgeF2 = topo.edgeF2
        const tEdgeCrease = topo.edgeCrease
        const eCount = tEdgeA.length
        const edgeList = new Array(eCount)
        for (let ei = 0; ei < eCount; ei += 1) {
          const f1 = tEdgeF1[ei]
          const f2 = tEdgeF2[ei]
          edgeList[ei] = {
            a: tEdgeA[ei],
            b: tEdgeB[ei],
            n1: faces[f1].normal,
            n2: f2 >= 0 ? faces[f2].normal : null,
            f1,
            f2,
            crease: tEdgeCrease[ei] === 1,
          }
        }

        const ports = (part.ports || []).map((port) => {
          const world = portWorld(part, port)
          return {
            id: port.id,
            kind: port.kind,
            dia: port.dia || 0,
            p: world.p,
            n: world.n,
          }
        })

        parts.push({
          id: part.id,
          label: part.label,
          color: part.color,
          stroke: partStroke,
          light: partLight,
          alpha: part.alpha,
          confidence: part.confidence,
          dashed: part.confidence < LOW_CONFIDENCE,
          verts,
          faces,
          edges: edgeList,
          ports,
          center: at,
          _vertsFlat: vertsFlat,
          _normalsFlat: normalsFlat,
          _edgeA: tEdgeA,
          _edgeB: tEdgeB,
          _edgeF1: tEdgeF1,
          _edgeF2: tEdgeF2,
          _edgeCrease: tEdgeCrease,
          // 动画要用的三样：绕哪根轴转、转心在哪、这件转不转得动。
          // 存的是**世界坐标下的原始顶点**（rest），每帧在它上面重新算，避免误差累积。
          spin: SPIN_SHAPES.includes(part.shape) ? { axis: axisOfPart(part), center: at } : null,
          // 平移件（齿条）走直线的方向：它自己的长度方向（本地 +X）。
          // 有这个字段，poseBoard 就知道这件该平移而不是旋转——哪怕这一帧没给位移
          // （复位时要能把顶点放回去，不能因为「没有 move」就跳过）。
          slide: part.shape === 'rack'
            ? { axis: [r00, r10, r20] }
            : null,
          rest: null,
        })
      }
      const report = linkReport(board)
      const lookup = new Map()
      for (const part of parts) for (const port of part.ports) lookup.set(`${part.id}/${port.id}`, port)
      const links = []
      for (const link of report.links) {
        const a = lookup.get(link.a)
        const b = lookup.get(link.b)
        if (!a || !b) continue
        links.push({ ...link, ap: a.p, an: a.n, bp: b.p, bn: b.n, dia: Math.min(a.dia, b.dia) })
      }
      const open = []
      for (const port of report.open) {
        const found = lookup.get(port.ref)
        if (!found) continue
        open.push({ ...port, p: found.p, n: found.n })
      }

      const mech = compileMechs(board)

      // 覆盖件（带 / 链）的边表与分度圆环同样是相机无关的，编译时算一次。
      const overlays = (mech.overlays || []).map((overlay) => {
        const edgeMap = new Map()
        const faces = overlay.faces
        const add = (indices, normal, faceIndex) => {
          for (let k = 0; k < indices.length; k += 1) {
            const a = indices[k]
            const b = indices[(k + 1) % indices.length]
            const key = a < b ? a + ':' + b : b + ':' + a
            const existing = edgeMap.get(key)
            if (existing) {
              existing.n2 = normal
              existing.f2 = faceIndex
            } else {
              edgeMap.set(key, { a: Math.min(a, b), b: Math.max(a, b), n1: normal, n2: null, f1: faceIndex, f2: -1 })
            }
          }
        }
        for (let faceIndex = 0; faceIndex < faces.length; faceIndex += 1) {
          const face = faces[faceIndex]
          add(face.indices, face.normal, faceIndex)
          if (face.holes) for (const hole of face.holes) add(hole, face.normal, faceIndex)
        }
        const color = scaleColor(overlay.color, 0.55)
        const light = scaleColor(overlay.color, 1.4)
        const edgeList = Array.from(edgeMap.values())
        for (const edge of edgeList) {
          edge.crease = edge.n2
            ? edge.n1[0] * edge.n2[0] + edge.n1[1] * edge.n2[1] + edge.n1[2] * edge.n2[2] < CREASE_DOT
            : true
          edge.color = color
          edge.light = light
        }
        return { ...overlay, edgeList }
      })
      const circles = (mech.circles || []).map((circle) => ({ ...circle, ring: circleRingPoints(circle) }))

      return {
        parts,
        links,
        open,
        overlays,
        circles,
        level: board && Number.isInteger(board.level) ? board.level : 0,
      }
    }

    function cameraBasis(camera) {
      const yaw = (camera.yaw || 0) * DEG
      const pitch = clamp(camera.pitch || 0, -89.9, 89.9) * DEG
      const cy = Math.cos(yaw)
      const sy = Math.sin(yaw)
      const cp = Math.cos(pitch)
      const sp = Math.sin(pitch)
      return {
        u: [cy, sy, 0],
        v: [-sy * sp, cy * sp, cp],
        w: [sy * cp, -cy * cp, sp],
      }
    }

    function projectPoint(point, camera) {
      const basis = cameraBasis(camera)
      return {
        x: point[0] * basis.u[0] + point[1] * basis.u[1] + point[2] * basis.u[2],
        y: -(point[0] * basis.v[0] + point[1] * basis.v[1] + point[2] * basis.v[2]),
        d: point[0] * basis.w[0] + point[1] * basis.w[1] + point[2] * basis.w[2],
      }
    }

    function addDashSegments(target, a, b, base, pattern, depths, depth) {
      const dx = b[0] - a[0]
      const dy = b[1] - a[1]
      const length = Math.hypot(dx, dy)
      if (length < 1e-6) return
      const on = pattern ? pattern[0] : 5
      const off = pattern ? pattern[1] : 4
      const period = on + off
      let travelled = 0
      while (travelled < length) {
        const end = Math.min(length, travelled + on)
        const t0 = travelled / length
        const t1 = end / length
        const segment = {
          ...base,
          a: [a[0] + dx * t0, a[1] + dy * t0],
          b: [a[0] + dx * t1, a[1] + dy * t1],
        }
        if (depths) {
          segment.d = depth
          depths.push(depth)
        }
        target.push(segment)
        travelled = end + off
      }
    }

    /**
     * 投影成可绘制列表：fills 与 edges 混合后按深度从远到近排序。
     * 每个 drawable：
     *   { kind:'fill', p, holes?, fill, alpha, d }
     *   { kind:'edge', a, b, color, light, alpha, width, d }
     */
    /**
     * 投影成可绘制列表：fills 与 edges 混合后按深度从远到近排序。
     *
     * 每个 drawable：
     *   { kind:'fill', p, holes?, fill, alpha, d }
     *   { kind:'edge', a, b, color, light, alpha, width, d }
     *
     * 性能上的三条硬规矩（72 件 ≈ 2.5 万个面时，一顿饭和一帧的区别就在这儿）：
     *   1. 顶点投影进每件自己的 Float64Array 草稿，逐帧不建对象、不惊动 GC；
     *   2. 折痕方向、覆盖件边表、分度圆环都是相机无关的，compileBoard 时就排好，
     *      逐帧只剩一次点乘判轮廓；
     *   3. 给了 viewport 就按**屏幕像素**剔掉看不见的亚像素面与边——本来也画不出来，
     *      省的是纯开销，不是细节。
     */
    const SORT_COUNTS = new Int32Array(256)
    let sortCap = 0
    let sortIdx = new Int32Array(0)
    let sortTmp = new Int32Array(0)
    let sortKeysHi = new Uint32Array(0)
    let sortKeysLo = new Uint32Array(0)
    let sortDepths = new Float64Array(0)
    let sortDepthsU32 = new Uint32Array(0)

    function ensureSortCapacity(n) {
      if (n <= sortCap) return
      let cap = sortCap ? sortCap : 4096
      while (cap < n) cap *= 2
      sortCap = cap
      sortIdx = new Int32Array(cap)
      sortTmp = new Int32Array(cap)
      sortKeysHi = new Uint32Array(cap)
      sortKeysLo = new Uint32Array(cap)
      sortDepths = new Float64Array(cap)
      sortDepthsU32 = new Uint32Array(sortDepths.buffer)
    }

    function radixSortOrder(depthsArr, total) {
      ensureSortCapacity(total)
      const depths = sortDepths
      const u32 = sortDepthsU32
      const idx = sortIdx
      const tmp = sortTmp
      const keysHi = sortKeysHi
      const keysLo = sortKeysLo
      const counts = SORT_COUNTS

      let hasNonFinite = false
      for (let i = 0; i < total; i += 1) {
        const d = depthsArr[i]
        if (!Number.isFinite(d)) {
          hasNonFinite = true
          break
        }
        depths[i] = d === 0 ? 0 : d
        idx[i] = i
      }
      if (hasNonFinite) {
        const fallback = new Array(total)
        for (let i = 0; i < total; i += 1) fallback[i] = i
        fallback.sort((a, b) => depthsArr[a] - depthsArr[b])
        return fallback
      }

      for (let i = 0; i < total; i += 1) {
        const uo = i * 2
        const lo = u32[uo]
        const hi = u32[uo + 1]
        const mask = hi >> 31
        keysHi[i] = (hi ^ (mask | 0x80000000)) >>> 0
        keysLo[i] = (lo ^ mask) >>> 0
      }

      let src = idx
      let dst = tmp
      for (let shift = 0; shift < 32; shift += 8) {
        counts.fill(0)
        for (let i = 0; i < total; i += 1) {
          counts[(keysHi[src[i]] >>> shift) & 255] += 1
        }
        let skip = false
        for (let b = 0; b < 256; b += 1) {
          if (counts[b] === total) {
            skip = true
            break
          }
        }
        if (skip) continue
        let sum = 0
        for (let b = 0; b < 256; b += 1) {
          const c = counts[b]
          counts[b] = sum
          sum += c
        }
        for (let i = 0; i < total; i += 1) {
          const id = src[i]
          dst[counts[(keysHi[id] >>> shift) & 255]++] = id
        }
        const swap = src
        src = dst
        dst = swap
      }

      // Exact IEEE-754 tie-breaker on the low 32 bits for identical keysHi runs (stable)
      for (let i = 1; i < total; i += 1) {
        if (keysHi[src[i]] === keysHi[src[i - 1]]) {
          const id = src[i]
          const kh = keysHi[id]
          const kl = keysLo[id]
          let j = i - 1
          while (j >= 0 && keysHi[src[j]] === kh && keysLo[src[j]] > kl) {
            src[j + 1] = src[j]
            j -= 1
          }
          src[j + 1] = id
        }
      }
      return src
    }

    function projectBoard(compiled, camera, options) {
      const cam = camera || VIEWS.iso
      const opts = options || {}
      const basis = cameraBasis(cam)
      const ux = basis.u[0]
      const uy = basis.u[1]
      const uz = basis.u[2]
      const vx = basis.v[0]
      const vy = basis.v[1]
      const vz = basis.v[2]
      const wx = basis.w[0]
      const wy = basis.w[1]
      const wz = basis.w[2]

      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity

      const projectInto = (holder) => {
        const flat = holder._vertsFlat
        if (flat) {
          const count = (flat.length / 3) | 0
          if (!holder._sx || holder._sx.length < count) {
            holder._sx = new Float64Array(count)
            holder._sy = new Float64Array(count)
            holder._sd = new Float64Array(count)
          }
          const sx = holder._sx
          const sy = holder._sy
          const sd = holder._sd
          for (let index = 0; index < count; index += 1) {
            const o = index * 3
            const x = flat[o]
            const y = flat[o + 1]
            const z = flat[o + 2]
            const px = x * ux + y * uy + z * uz
            const py = -(x * vx + y * vy + z * vz)
            const pd = x * wx + y * wy + z * wz
            sx[index] = px
            sy[index] = py
            sd[index] = pd
            if (px < minX) minX = px
            if (px > maxX) maxX = px
            if (py < minY) minY = py
            if (py > maxY) maxY = py
          }
          return
        }
        const verts = holder.verts
        const count = verts.length
        if (!holder._sx || holder._sx.length < count) {
          holder._sx = new Float64Array(count)
          holder._sy = new Float64Array(count)
          holder._sd = new Float64Array(count)
        }
        const sx = holder._sx
        const sy = holder._sy
        const sd = holder._sd
        for (let index = 0; index < count; index += 1) {
          const point = verts[index]
          const x = point[0]
          const y = point[1]
          const z = point[2]
          const px = x * ux + y * uy + z * uz
          const py = -(x * vx + y * vy + z * vz)
          const pd = x * wx + y * wy + z * wz
          sx[index] = px
          sy[index] = py
          sd[index] = pd
          if (px < minX) minX = px
          if (px > maxX) maxX = px
          if (py < minY) minY = py
          if (py > maxY) maxY = py
        }
      }

      const projectPoint = (point) => {
        const x = point[0]
        const y = point[1]
        const z = point[2]
        const px = x * ux + y * uy + z * uz
        const py = -(x * vx + y * vy + z * vz)
        const pd = x * wx + y * wy + z * wz
        if (px < minX) minX = px
        if (px > maxX) maxX = px
        if (py < minY) minY = py
        if (py > maxY) maxY = py
        return { x: px, y: py, d: pd }
      }

      for (let i = 0; i < compiled.parts.length; i += 1) projectInto(compiled.parts[i])
      const compiledOverlays = compiled.overlays || []
      for (let i = 0; i < compiledOverlays.length; i += 1) projectInto(compiledOverlays[i])

      // 分度圆：3D 环在 compile 时算好，逐帧只投影。
      const circleRings = []
      for (const circle of compiled.circles || []) {
        const ring = circle.ring && circle.ring.length ? circle.ring : circleRingPoints(circle)
        const projected = new Array(ring.length)
        for (let index = 0; index < ring.length; index += 1) {
          const point = ring[index]
          const x = point[0]
          const y = point[1]
          const z = point[2]
          const px = x * ux + y * uy + z * uz
          const py = -(x * vx + y * vy + z * vz)
          projected[index] = { x: px, y: py, d: x * wx + y * wy + z * wz }
          if (px < minX) minX = px
          if (px > maxX) maxX = px
          if (py < minY) minY = py
          if (py > maxY) maxY = py
        }
        circleRings.push(projected)
      }

      const viewport = opts.viewport
      const fit =
        viewport && isFinite(minX)
          ? fitTransform({ minX, minY, maxX, maxY }, viewport.width, viewport.height, viewport.padding)
          : null
      const scale = fit ? fit.scale : 1
      const minArea = fit && finiteNumber(opts.minArea) && opts.minArea > 0 ? opts.minArea : 0
      const minEdge = fit && finiteNumber(opts.minEdge) && opts.minEdge > 0 ? opts.minEdge : 0
      const scaleSq = scale * scale
      const minEdgeSq = minEdge > 0 ? (minEdge / scale) * (minEdge / scale) : 0

      const draw = []
      const depths = []
      const pushItem = (item, depth) => {
        item.d = depth
        draw.push(item)
        depths.push(depth)
      }

      for (let partIndex = 0; partIndex < compiled.parts.length; partIndex += 1) {
        const part = compiled.parts[partIndex]
        const faces = part.faces
        const count = faces.length
        if (!count && !(part.edges && part.edges.length)) continue
        const sx = part._sx
        const sy = part._sy
        const sd = part._sd
        if (!part._facing || part._facing.length < count) {
          part._facing = new Float64Array(count)
          part._front = new Uint8Array(count)
        }
        const facing = part._facing
        const front = part._front
        const normalsFlat = part._normalsFlat
        if (normalsFlat) {
          for (let index = 0; index < count; index += 1) {
            const no = index * 3
            const value = normalsFlat[no] * wx + normalsFlat[no + 1] * wy + normalsFlat[no + 2] * wz
            facing[index] = value
            front[index] = value > 0 ? 1 : 0
          }
        } else {
          for (let index = 0; index < count; index += 1) {
            const normal = faces[index].normal
            const value = normal[0] * wx + normal[1] * wy + normal[2] * wz
            facing[index] = value
            front[index] = value > 0 ? 1 : 0
          }
        }

        const alphaForCull = part.alpha < 0.12 ? 0.12 : part.alpha
        const partAlpha = part.alpha
        const areaThreshold = minArea > 0 ? minArea / (scaleSq * alphaForCull) : 0

        for (let index = 0; index < count; index += 1) {
          const face = faces[index]
          // 孔壁只画正对相机的那半边：通过孔口能看见的永远是远侧内壁，
          // 近侧那半在实体里被材料挡住，画出来会让孔看起来像凸出来的一根短管。
          if (face.inner && facing[index] < 0.06) continue
          const indices = face.indices
          const size = indices.length
          let depth = 0
          for (let k = 0; k < size; k += 1) depth += sd[indices[k]]
          depth /= size
          if (areaThreshold > 0) {
            let dbl = 0
            for (let k = 0; k < size; k += 1) {
              const a = indices[k]
              const b = indices[k + 1 === size ? 0 : k + 1]
              dbl += sx[a] * sy[b] - sx[b] * sy[a]
            }
            if ((dbl < 0 ? -dbl : dbl) * 0.5 < areaThreshold) continue
          }
          const p = new Array(size)
          for (let k = 0; k < size; k += 1) {
            const point = indices[k]
            p[k] = [sx[point], sy[point]]
          }
          const item = {
            kind: 'fill',
            part: partIndex,
            p,
            fill: face.fill,
            alpha: partAlpha,
            d: depth,
          }
          if (face.holes) {
            const holes = new Array(face.holes.length)
            for (let h = 0; h < face.holes.length; h += 1) {
              const loop = face.holes[h]
              const ring = new Array(loop.length)
              for (let k = 0; k < loop.length; k += 1) {
                const point = loop[k]
                ring[k] = [sx[point], sy[point]]
              }
              holes[h] = ring
            }
            item.holes = holes
          }
          draw.push(item)
          depths.push(depth)
        }

        const edgeAlpha = Math.min(0.95, 0.35 + partAlpha * 0.8)
        const partStroke = part.stroke
        const partLight = part.light
        const partDashed = part.dashed
        const eA = part._edgeA
        if (eA) {
          const eB = part._edgeB
          const eF1 = part._edgeF1
          const eF2 = part._edgeF2
          const eCr = part._edgeCrease
          const eLen = eA.length
          if (partDashed) {
            const base = { kind: 'edge', part: partIndex, color: partStroke, light: partLight, alpha: edgeAlpha, width: EDGE_WIDTH }
            for (let index = 0; index < eLen; index += 1) {
              const f2 = eF2[index]
              if (f2 >= 0 && !eCr[index] && front[eF1[index]] === front[f2]) continue
              const ai = eA[index]
              const bi = eB[index]
              const ax = sx[ai]
              const ay = sy[ai]
              const bx = sx[bi]
              const by = sy[bi]
              if (minEdgeSq > 0) {
                const dx = bx - ax
                const dy = by - ay
                if (dx * dx + dy * dy < minEdgeSq) continue
              }
              addDashSegments(draw, [ax, ay], [bx, by], base, undefined, depths, (sd[ai] + sd[bi]) * 0.5 + 1e-3)
            }
          } else {
            for (let index = 0; index < eLen; index += 1) {
              const f2 = eF2[index]
              if (f2 >= 0 && !eCr[index] && front[eF1[index]] === front[f2]) continue
              const ai = eA[index]
              const bi = eB[index]
              const ax = sx[ai]
              const ay = sy[ai]
              const bx = sx[bi]
              const by = sy[bi]
              if (minEdgeSq > 0) {
                const dx = bx - ax
                const dy = by - ay
                if (dx * dx + dy * dy < minEdgeSq) continue
              }
              const depth = (sd[ai] + sd[bi]) * 0.5 + 1e-3
              draw.push({
                kind: 'edge',
                part: partIndex,
                color: partStroke,
                light: partLight,
                alpha: edgeAlpha,
                width: EDGE_WIDTH,
                a: [ax, ay],
                b: [bx, by],
                d: depth,
              })
              depths.push(depth)
            }
          }
        } else {
          const edgeList = part.edges
          for (let index = 0; index < edgeList.length; index += 1) {
            const edge = edgeList[index]
            const second = edge.f2 === undefined ? -1 : edge.f2
            let visible
            if (second < 0) visible = true
            else {
              const crease =
                edge.crease !== undefined
                  ? edge.crease
                  : edge.n1[0] * edge.n2[0] + edge.n1[1] * edge.n2[1] + edge.n1[2] * edge.n2[2] < CREASE_DOT
              visible = crease || front[edge.f1] !== front[second]
            }
            if (!visible) continue
            const ai = edge.a
            const bi = edge.b
            const ax = sx[ai]
            const ay = sy[ai]
            const bx = sx[bi]
            const by = sy[bi]
            if (minEdgeSq > 0) {
              const dx = bx - ax
              const dy = by - ay
              if (dx * dx + dy * dy < minEdgeSq) continue
            }
            const depth = (sd[ai] + sd[bi]) * 0.5 + 1e-3
            if (partDashed) {
              addDashSegments(
                draw,
                [ax, ay],
                [bx, by],
                { kind: 'edge', part: partIndex, color: partStroke, light: partLight, alpha: edgeAlpha, width: EDGE_WIDTH },
                undefined,
                depths,
                depth,
              )
            } else {
              draw.push({
                kind: 'edge',
                part: partIndex,
                color: partStroke,
                light: partLight,
                alpha: edgeAlpha,
                width: EDGE_WIDTH,
                a: [ax, ay],
                b: [bx, by],
                d: depth,
              })
              depths.push(depth)
            }
          }
        }
      }

      // ---- 几何注释：接头（实线轴 + 虚线跨接）与未接端口（十字）----------------
      const annotation = (colorPair, alpha) => ({
        color: colorPair.color,
        light: colorPair.light,
        alpha,
        width: 1.05,
      })

      for (const link of compiled.links || []) {
        const a = projectPoint(link.ap)
        const b = projectPoint(link.bp)
        const depth = (a.d + b.d) / 2 + 0.6
        const base = { kind: 'edge', part: -1, ...annotation(ANNOTATION, 0.85) }
        const stub = Math.max(1.2, Math.min(4, (link.dia || 6) * 0.45))
        for (const end of [
          { point: link.ap, normal: link.an },
          { point: link.bp, normal: link.bn },
        ]) {
          const tip = [
            end.point[0] + end.normal[0] * stub,
            end.point[1] + end.normal[1] * stub,
            end.point[2] + end.normal[2] * stub,
          ]
          const p0 = projectPoint(end.point)
          const p1 = projectPoint(tip)
          pushItem({ ...base, a: [p0.x, p0.y], b: [p1.x, p1.y] }, p0.d + 0.6)
        }
        const gap = Math.hypot(a.x - b.x, a.y - b.y)
        if (gap > 1.5) {
          addDashSegments(draw, [a.x, a.y], [b.x, b.y], base, [4, 3], depths, depth)
        }
      }

      for (const port of compiled.open || []) {
        const at = projectPoint(port.p)
        const tick = Math.max(0.9, Math.min(3, (port.dia || 5) * 0.3))
        const base = { kind: 'edge', part: -1, ...annotation(OPEN_PORT, 0.9) }
        for (const [dx, dy] of [
          [tick, tick],
          [tick, -tick],
        ]) {
          pushItem({ ...base, a: [at.x - dx, at.y - dy], b: [at.x + dx, at.y + dy] }, at.d + 0.7)
        }
      }

      // ---- 传动副：带 / 链（实体）------------------------------------------------
      for (const overlay of compiled.overlays || []) {
        const sx = overlay._sx
        const sy = overlay._sy
        const sd = overlay._sd
        const faces = overlay.faces
        const count = faces.length
        if (!overlay._facing || overlay._facing.length < count) {
          overlay._facing = new Float64Array(count)
          overlay._front = new Uint8Array(count)
        }
        const facing = overlay._facing
        const front = overlay._front
        for (let index = 0; index < count; index += 1) {
          const normal = faces[index].normal
          const value = normal[0] * wx + normal[1] * wy + normal[2] * wz
          facing[index] = value
          front[index] = value > 0 ? 1 : 0
        }
        const alphaForCull = overlay.alpha < 0.12 ? 0.12 : overlay.alpha
        for (let index = 0; index < count; index += 1) {
          const face = faces[index]
          if (face.inner && facing[index] < 0.06) continue
          const indices = face.indices
          const size = indices.length
          let depth = 0
          for (let k = 0; k < size; k += 1) depth += sd[indices[k]]
          depth /= size
          if (minArea > 0) {
            let double = 0
            for (let k = 0; k < size; k += 1) {
              const a = indices[k]
              const b = indices[k + 1 === size ? 0 : k + 1]
              double += sx[a] * sy[b] - sx[b] * sy[a]
            }
            if (Math.abs(double) * 0.5 * scaleSq * alphaForCull < minArea) continue
          }
          const p = new Array(size)
          for (let k = 0; k < size; k += 1) {
            const point = indices[k]
            p[k] = [sx[point], sy[point]]
          }
          const item = { kind: 'fill', part: -2, p, fill: face.fill, alpha: overlay.alpha }
          if (face.holes) {
            const holes = new Array(face.holes.length)
            for (let h = 0; h < face.holes.length; h += 1) {
              const loop = face.holes[h]
              const ring = new Array(loop.length)
              for (let k = 0; k < loop.length; k += 1) {
                const point = loop[k]
                ring[k] = [sx[point], sy[point]]
              }
              holes[h] = ring
            }
            item.holes = holes
          }
          pushItem(item, depth)
        }

        const edgeAlpha = Math.min(0.95, 0.3 + overlay.alpha * 0.75)
        const edgeList = overlay.edgeList || []
        for (let index = 0; index < edgeList.length; index += 1) {
          const edge = edgeList[index]
          const second = edge.f2 === undefined ? -1 : edge.f2
          let visible
          if (second < 0) visible = true
          else {
            const crease =
              edge.crease !== undefined
                ? edge.crease
                : edge.n1[0] * edge.n2[0] + edge.n1[1] * edge.n2[1] + edge.n1[2] * edge.n2[2] < CREASE_DOT
            visible = crease || front[edge.f1] !== front[second]
          }
          if (!visible) continue
          const ai = edge.a
          const bi = edge.b
          const ax = sx[ai]
          const ay = sy[ai]
          const bx = sx[bi]
          const by = sy[bi]
          if (minEdge > 0) {
            const dx = bx - ax
            const dy = by - ay
            if (dx * dx + dy * dy < (minEdge / scale) * (minEdge / scale)) continue
          }
          pushItem(
            {
              kind: 'edge',
              part: -2,
              a: [ax, ay],
              b: [bx, by],
              color: edge.color,
              light: edge.light,
              alpha: edgeAlpha,
              width: EDGE_WIDTH,
            },
            (sd[ai] + sd[bi]) / 2 + 1e-3,
          )
        }
      }

      // ---- 啮合分度圆（虚线圈）---------------------------------------------------
      for (let index = 0; index < circleRings.length; index += 1) {
        const circle = compiled.circles[index]
        const points = circleRings[index]
        if (!points.length) continue
        const base = {
          kind: 'edge',
          part: -3,
          color: circle.color || '#8b5cf6',
          light: circle.color || '#8b5cf6',
          alpha: 0.5,
          width: 1,
        }
        const radius = circle.radius || 0
        for (let step = 0; step < points.length - 1; step += 1) {
          const a = points[step]
          const b = points[step + 1]
          // 虚线段的长度是屏幕量：半径极小的分度圆在缩小后不再撒一地碎段。
          if (minEdge > 0 && radius * scale < minEdge) break
          addDashSegments(
            draw,
            [a.x, a.y],
            [b.x, b.y],
            base,
            [5, 4],
            depths,
            points[0].d + 0.8,
          )
        }
      }

      const total = draw.length
      if (total > 1) {
        const order = radixSortOrder(depths, total)
        const sorted = new Array(total)
        for (let index = 0; index < total; index += 1) sorted[index] = draw[order[index]]
        if (!isFinite(minX)) {
          minX = 0
          minY = 0
          maxX = 1
          maxY = 1
        }
        return {
          draw: sorted,
          bbox: { minX, minY, maxX, maxY },
          scale: fit ? fit.scale : undefined,
          offsetX: fit ? fit.offsetX : undefined,
          offsetY: fit ? fit.offsetY : undefined,
          width: viewport ? viewport.width : undefined,
          height: viewport ? viewport.height : undefined,
        }
      }

      if (!isFinite(minX)) {
        minX = 0
        minY = 0
        maxX = 1
        maxY = 1
      }
      return {
        draw,
        bbox: { minX, minY, maxX, maxY },
        scale: fit ? fit.scale : undefined,
        offsetX: fit ? fit.offsetX : undefined,
        offsetY: fit ? fit.offsetY : undefined,
        width: viewport ? viewport.width : undefined,
        height: viewport ? viewport.height : undefined,
      }
    }

    /** 分度圆环（3D）：与相机无关，compile 时算一次。 */
    function circleRingPoints(circle, steps) {
      const count = Number.isInteger(steps) && steps > 8 ? steps : 48
      const axis = circle.axis || [0, 0, 1]
      const seed = Math.abs(axis[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1]
      const u = normalize3([
        seed[1] * axis[2] - seed[2] * axis[1],
        seed[2] * axis[0] - seed[0] * axis[2],
        seed[0] * axis[1] - seed[1] * axis[0],
      ])
      const v = [
        axis[1] * u[2] - axis[2] * u[1],
        axis[2] * u[0] - axis[0] * u[2],
        axis[0] * u[1] - axis[1] * u[0],
      ]
      const points = new Array(count + 1)
      for (let index = 0; index <= count; index += 1) {
        const angle = (index / count) * Math.PI * 2
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        points[index] = [
          circle.center[0] + (cos * u[0] + sin * v[0]) * circle.radius,
          circle.center[1] + (cos * u[1] + sin * v[1]) * circle.radius,
          circle.center[2] + (cos * u[2] + sin * v[2]) * circle.radius,
        ]
      }
      return points
    }

    /**
     * 把编译好的板转到某个姿态：按 parts 的 id 给出每件绕自身轴转过的角度（弧度）。
     *
     * 为什么不是「重新 compileBoard」：那要 114ms，动画根本跑不动。
     * 这里只动**可转件**的顶点（这块板上 29 件、2 万个顶点，0.2ms），
     * 法线和边表跟着一次性重算——因为齿轮一转，面法线就真的变了，不重算会让明暗停在原地，
     * 看着像「蛇在墙上蹭」。
     *
     * 顶点始终从 rest 上算，不在上一帧的结果上叠加：转 10 分钟也不会积累浮点误差。
     * 调用一次会把编译结果就地改掉，返回同一个对象（省一次 5 万顶点的分配）。
     */
    function poseBoard(compiled, angles, offsets) {
      if (!compiled || !Array.isArray(compiled.parts)) return compiled
      const map = angles || {}
      const moves = offsets || {}
      for (const part of compiled.parts) {
        // 平移件（齿条）：它没有 spin，但要沿轴挪。位移同样从 rest 上算，不累积。
        const move = moves[part.id]
        if (part.slide) {
          if (!part.rest) {
            part.rest = part.verts.map((v) => [v[0], v[1], v[2]])
            part.restNormals = part.faces.map((face) => [face.normal[0], face.normal[1], face.normal[2]])
            if (part._vertsFlat) part._restVertsFlat = Float64Array.from(part._vertsFlat)
            if (part._normalsFlat) part._restNormalsFlat = Float64Array.from(part._normalsFlat)
          }
          const axis = (move && move.axis) || part.slide.axis || [0, 0, 1]
          const dir = normalize3(axis)
          const shift = move && finiteNumber(move.distance) ? move.distance : 0
          const sx0 = dir[0] * shift
          const sy0 = dir[1] * shift
          const sz0 = dir[2] * shift
          const verts = part.verts
          const rest = part.rest
          const vFlat = part._vertsFlat
          const rFlat = part._restVertsFlat
          if (vFlat && rFlat) {
            for (let index = 0; index < rest.length; index += 1) {
              const o = index * 3
              const vx = rFlat[o] + sx0
              const vy = rFlat[o + 1] + sy0
              const vz = rFlat[o + 2] + sz0
              vFlat[o] = vx
              vFlat[o + 1] = vy
              vFlat[o + 2] = vz
              verts[index][0] = vx
              verts[index][1] = vy
              verts[index][2] = vz
            }
          } else {
            for (let index = 0; index < rest.length; index += 1) {
              verts[index][0] = rest[index][0] + sx0
              verts[index][1] = rest[index][1] + sy0
              verts[index][2] = rest[index][2] + sz0
            }
          }
          const nFlat = part._normalsFlat
          const rnFlat = part._restNormalsFlat
          if (nFlat && rnFlat) {
            nFlat.set(rnFlat)
          }
          for (let index = 0; index < part.faces.length; index += 1) {
            const n = part.restNormals[index]
            part.faces[index].normal[0] = n[0]
            part.faces[index].normal[1] = n[1]
            part.faces[index].normal[2] = n[2]
          }
          continue
        }
        if (!part.spin) continue
        const angle = finiteNumber(map[part.id]) ? map[part.id] : 0
        if (!part.rest) {
          part.rest = part.verts.map((v) => [v[0], v[1], v[2]])
          part.restNormals = part.faces.map((face) => [face.normal[0], face.normal[1], face.normal[2]])
          if (part._vertsFlat) part._restVertsFlat = Float64Array.from(part._vertsFlat)
          if (part._normalsFlat) part._restNormalsFlat = Float64Array.from(part._normalsFlat)
        }
        const axis = normalize3(part.spin.axis)
        const ax = axis[0], ay = axis[1], az = axis[2]
        const center = part.spin.center
        const cx0 = center[0], cy0 = center[1], cz0 = center[2]
        const cos = Math.cos(angle)
        const sin = Math.sin(angle)
        const oneMinusCos = 1 - cos
        // Rodrigues：v' = v·cosθ + (k×v)·sinθ + k(k·v)(1−cosθ)，再平移到转心。
        const verts = part.verts
        const rest = part.rest
        const vFlat = part._vertsFlat
        const rFlat = part._restVertsFlat
        if (vFlat && rFlat) {
          for (let index = 0; index < rest.length; index += 1) {
            const o = index * 3
            const x = rFlat[o] - cx0
            const y = rFlat[o + 1] - cy0
            const z = rFlat[o + 2] - cz0
            const k = (ax * x + ay * y + az * z) * oneMinusCos
            const vx = cx0 + x * cos + (ay * z - az * y) * sin + ax * k
            const vy = cy0 + y * cos + (az * x - ax * z) * sin + ay * k
            const vz = cz0 + z * cos + (ax * y - ay * x) * sin + az * k
            vFlat[o] = vx
            vFlat[o + 1] = vy
            vFlat[o + 2] = vz
            verts[index][0] = vx
            verts[index][1] = vy
            verts[index][2] = vz
          }
        } else {
          for (let index = 0; index < rest.length; index += 1) {
            const source = rest[index]
            const x = source[0] - cx0
            const y = source[1] - cy0
            const z = source[2] - cz0
            const k = (ax * x + ay * y + az * z) * oneMinusCos
            verts[index][0] = cx0 + x * cos + (ay * z - az * y) * sin + ax * k
            verts[index][1] = cy0 + y * cos + (az * x - ax * z) * sin + ay * k
            verts[index][2] = cz0 + z * cos + (ax * y - ay * x) * sin + az * k
          }
        }
        const nFlat = part._normalsFlat
        const rnFlat = part._restNormalsFlat
        if (nFlat && rnFlat) {
          for (let index = 0; index < part.faces.length; index += 1) {
            const no = index * 3
            const n0 = rnFlat[no], n1 = rnFlat[no + 1], n2 = rnFlat[no + 2]
            const k = (ax * n0 + ay * n1 + az * n2) * oneMinusCos
            const rnx = n0 * cos + (ay * n2 - az * n1) * sin + ax * k
            const rny = n1 * cos + (az * n0 - ax * n2) * sin + ay * k
            const rnz = n2 * cos + (ax * n1 - ay * n0) * sin + az * k
            nFlat[no] = rnx
            nFlat[no + 1] = rny
            nFlat[no + 2] = rnz
            const fn = part.faces[index].normal
            fn[0] = rnx
            fn[1] = rny
            fn[2] = rnz
          }
        } else {
          for (let index = 0; index < part.faces.length; index += 1) {
            const face = part.faces[index]
            const n = part.restNormals[index]
            const k = (ax * n[0] + ay * n[1] + az * n[2]) * oneMinusCos
            face.normal[0] = n[0] * cos + (ay * n[2] - az * n[1]) * sin + ax * k
            face.normal[1] = n[1] * cos + (az * n[0] - ax * n[2]) * sin + ay * k
            face.normal[2] = n[2] * cos + (ax * n[1] - ay * n[0]) * sin + az * k
          }
        }
      }
      return compiled
    }

    function buildScene(board, camera) {
      return projectBoard(compileBoard(board), camera || VIEWS[board.view] || VIEWS.iso)
    }

    function fitTransform(bbox, width, height, padding) {
      const pad = typeof padding === 'number' ? padding : 0.1
      const boxWidth = Math.max(bbox.maxX - bbox.minX, 1e-6)
      const boxHeight = Math.max(bbox.maxY - bbox.minY, 1e-6)
      const scale = Math.min((width * (1 - pad * 2)) / boxWidth, (height * (1 - pad * 2)) / boxHeight)
      const centerX = (bbox.minX + bbox.maxX) / 2
      const centerY = (bbox.minY + bbox.maxY) / 2
      return { scale, offsetX: width / 2 - centerX * scale, offsetY: height / 2 - centerY * scale }
    }

    function summarize(board) {
      const parts = Array.isArray(board && board.parts) ? board.parts : []
      const report = linkReport(board)
      const total = parts.reduce((sum, part) => sum + part.confidence, 0)
      const low = parts
        .filter((part) => part.confidence < LOW_CONFIDENCE)
        .map((part) => ({ label: labelOf(part), confidence: part.confidence }))
      return {
        count: parts.length,
        average: parts.length ? Math.round((total / parts.length) * 100) / 100 : 0,
        low,
        level: Number.isInteger(board && board.level) ? board.level : levelOf(parts, (board && board.links) || []),
        features: parts.reduce((sum, part) => sum + (part.features ? part.features.length : 0), 0),
        ports: report.total,
        connected: report.connected,
        links: report.links.length,
        open: report.open.length,
        mechs: mechsOf(board).length,
        sources: spinsOf(board).seeds.length,
      }
    }

    function round(value) {
      return Math.round(value * 10) / 10
    }

    /** 显示用的名字：没起名就用 id。 */
    function labelOf(part) {
      if (!part) return '?'
      return part.label || part.id || '?'
    }

    function dimsText(part) {
      const d = part.dims
      switch (part.shape) {
        case 'box':
        case 'plate':
          return `${round(d[0])}×${round(d[1])}×${round(d[2])}`
        case 'cylinder':
        case 'rod':
        case 'capsule':
          return part.hole ? `⌀${round(d[0])}×${round(d[1])} 内⌀${round(part.hole)}` : `⌀${round(d[0])}×${round(d[1])}`
        case 'sleeve':
          return `⌀${round(d[0])}×${round(d[1])} 内⌀${round(part.hole || d[0] * 0.55)}`
        case 'sphere':
          return `⌀${round(d[0])}`
        case 'cone':
          return `⌀${round(d[0])}→⌀${round(d[1])}×${round(d[2])}`
        case 'torus':
          return `⌀${round(d[0])}/管⌀${round(d[1])}`
        case 'gear':
          return `分度⌀${round(d[0])} z${part.teeth || '?'} 厚${round(d[1])}`
        case 'helical':
          return `分度⌀${round(d[0])} z${part.teeth || '?'} 厚${round(d[1])} 螺旋角${round(part.helix || 20)}°`
        case 'herringbone':
          return `分度⌀${round(d[0])} z${part.teeth || '?'} 厚${round(d[1])} 人字${round(part.helix || 30)}°`
        case 'bevel':
          return `分度⌀${round(d[0])} z${part.teeth || '?'} 齿宽${round(d[1])}`
        case 'sprocket':
          return `分度⌀${round(d[0])} z${part.teeth || '?'} 厚${round(d[1])}`
        case 'pulley':
          return `⌀${round(d[0])}×${round(d[1])}`
        case 'worm':
          return `⌀${round(d[0])}×${round(d[1])}${part.starts > 1 ? ` ${part.starts}头` : ''}`
        case 'screw':
          return `⌀${round(d[0])}×${round(d[1])}`
        case 'ratchet':
          return `⌀${round(d[0])} z${part.teeth || '?'} 厚${round(d[1])}`
        case 'geneva':
          return `⌀${round(d[0])} ${part.slots || 4}槽 厚${round(d[1])}`
        case 'cam':
          return `基圆⌀${round(d[0])} 升程${round(d[1])} 厚${round(d[2])}`
        case 'rack':
          return `${round(d[0])}×${round(d[1])}×${round(d[2])} z${part.teeth || '?'}`
        case 'link':
          return `中心距${round(d[0])} 宽${round(d[1])} 厚${round(d[2])}`
        case 'spring':
          return `中径⌀${round(d[0])} 线径${round(d[2])} 自由长${round(d[1])}`
        case 'bearing':
          return `⌀${round(d[0])}/⌀${round(d[1])}×${round(d[2])}`
        // ---- 紧固件与结构件：带上「这台机器该用多大」的那种说法 ----------------
        // 以前这五种全落到 default 的 `d.map(round).join('×')`，
        // 于是螺钉显示成「8×30×0」——第三个 0 是「头高没写」的内部占位，
        // 印给用户看就是一句错话（读者会以为有个 0mm 的尺寸）。
        case 'bolt': {
          // 头高缺省按 0.7d，显示出来比显示 0 诚实。
          const head = d[2] > 0 ? d[2] : d[0] * 0.7
          return `M${round(d[0])}×${round(d[1])} 头⌀${round(boltHeadDia(d[0]))}×${round(head)}`
        }
        case 'nut':
          // dims[0] 是**对边宽**，不是公称直径——别套 M 系列。
          // M13 这种写法是错的：13 是 13mm 的对边，配的是 M8（对边正好 13）。
          // 想写公称就自己算：M8 用 dims:[13, 6.5]。
          return `对边${round(d[0])} 厚${round(d[1])} 内孔${round(d[0] * 0.65)}`
        case 'washer':
          return `⌀${round(d[0])}/⌀${round(d[1])}×${round(d[2])}`
        case 'yoke':
          return `宽${round(d[0])} 高${round(d[1])} 厚${round(d[2])}`
        case 'bracket':
          return `长${round(d[0])} 宽${round(d[1])} 板厚${round(d[2])}`
        case 'pin':
          // 销没有头也没有螺纹，只有直径和长度 —— 别套螺钉那套「M×长 头⌀」。
          return `⌀${round(d[0])}×${round(d[1])} 销`
        default:
          return d.map(round).join('×')
      }
    }

    /**
     * 一句话描述这个零件是什么（含机构参数）：摘要和画板底部都用它，
     * 这样「齿轮」不只是个圆柱，而是 z20 m6 的直齿轮。
     */
    function shapeText(part) {
      if (!part) return ''
      const spec = SHAPES[part.shape]
      const name = spec && spec.mech ? spec.mech : part.shape
      const dims = dimsText(part)
      let extra = ''
      if (GEAR_SHAPES.includes(part.shape) && part.teeth) {
        const module = part.dims[0] / part.teeth
        extra = ` · m${Math.round(module * 100) / 100} 齿顶⌀${Math.round(part.extent[0])}`
      } else if (part.shape === 'sprocket' && part.teeth) {
        extra = ` · 节距${Math.round((Math.PI * part.dims[0]) / part.teeth * 100) / 100}`
      }
      return `${name} ${dims}${extra}`
    }

    /** 特征的一句话说明，摘要里用。 */
    function featuresText(part) {
      const features = part.features || []
      if (!features.length) return ''
      const count = { bore: 0, boss: 0, slot: 0, tap: 0 }
      for (const feature of features) {
        if (feature.derived) continue
        count[feature.kind] = (count[feature.kind] || 0) + 1
      }
      const bits = []
      if (count.bore) bits.push(`孔${count.bore}`)
      if (count.tap) bits.push(`螺孔${count.tap}`)
      if (count.boss) bits.push(`台${count.boss}`)
      if (count.slot) bits.push(`槽${count.slot}`)
      return bits.join(' ')
    }

    /** 螺孔的一句话：M6、M6×2、沉孔。摘要里带上，模型才知道这里拧什么螺丝。 */
    function tapsText(part) {
      const taps = (part.features || []).filter((feature) => feature.kind === 'tap')
      if (!taps.length) return ''
      return taps
        .map((tap) => {
          const name = tap.spec || `⌀${Math.round(tap.dia * 10) / 10}`
          const counter = tap.counter ? `+沉⌀${Math.round(tap.counter.dia)}` : ''
          return `${name}${counter}`
        })
        .join(' ')
    }

    // ---------------------------------------------------------------------------
    // 渲染内核
    // ---------------------------------------------------------------------------

    // 两档画质：拖动时只画「看得出」的图元，松手后补一帧全细节。
    // 阈值是屏幕像素：小于 minArea 的面、短于 minEdge 的线肉眼不可见，直接不投影不建路径。
    const QUALITY = {
      motion: { minArea: 10, minEdge: 7 },
      settle: { minArea: 0.9, minEdge: 1.2 },
    }

    const styleCache = new Map()

    function renderHexToRgb(hex) {
      const text = typeof hex === 'string' && hex.length >= 7 ? hex : '#888888'
      return [parseInt(text.slice(1, 3), 16), parseInt(text.slice(3, 5), 16), parseInt(text.slice(5, 7), 16)]
    }

    function styleOf(hex, alpha) {
      const key = `${hex}|${alpha}`
      const cached = styleCache.get(key)
      if (cached !== undefined) return cached
      const rgb = renderHexToRgb(hex)
      const value = alpha === 1 || alpha === undefined ? `rgb(${rgb[0]},${rgb[1]},${rgb[2]})` : `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha})`
      if (styleCache.size > 4096) styleCache.clear()
      styleCache.set(key, value)
      return value
    }

    function fillStyleOf(item) {
      return styleOf(item.fill, item.alpha)
    }

    function strokeStyleOf(item, dark) {
      return styleOf(dark ? item.light : item.color, item.alpha)
    }

    /**
     * 投影 + 生成「图元 + 样式串」。平行 styles 数组 + 非重叠连续批次绘制。
     * @param {object} compiled compileBoard 的结果
     * @param {{yaw:number,pitch:number}} camera
     * @param {number} zoom
     * @param {{width:number,height:number,dpr:number}} size CSS 像素尺寸
     * @param {'motion'|'settle'} quality
     * @param {{css:string,dark:boolean}} background
     */
    function buildFrame(compiled, camera, zoom, size, quality, background) {
      const width = Math.max(1, Math.round(size.width))
      const height = Math.max(1, Math.round(size.height))
      const dpr = Math.min(size.dpr || 1, 2)
      const motion = quality === 'motion'
      const tier = motion ? QUALITY.motion : QUALITY.settle
      const scene = projectBoard(compiled, camera, {
        viewport: { width, height, padding: 0.12 },
        minArea: tier.minArea / (zoom * zoom),
        minEdge: tier.minEdge / zoom,
      })
      const baseScale = scene.scale !== undefined ? scene.scale : fitTransform(scene.bbox, width, height, 0.12).scale
      const scale = baseScale * zoom
      const centerX = (scene.bbox.minX + scene.bbox.maxX) * 0.5
      const centerY = (scene.bbox.minY + scene.bbox.maxY) * 0.5
      const offsetX = width * 0.5 - centerX * scale
      const offsetY = height * 0.5 - centerY * scale
      const dark = !!(background && background.dark)
      const draw = scene.draw
      const total = draw.length
      const styles = new Array(total)
      const partLimit = (compiled && Array.isArray(compiled.parts) ? compiled.parts.length : 0) + 4
      const seen = new Uint8Array(partLimit)
      let partCount = 0
      let extraSeen = null
      for (let index = 0; index < total; index += 1) {
        const item = draw[index]
        styles[index] = item.kind === 'fill' ? fillStyleOf(item) : strokeStyleOf(item, dark)
        const p = item.part
        if (p >= 0 && p < partLimit) {
          if (!seen[p]) {
            seen[p] = 1
            partCount += 1
          }
        } else {
          if (!extraSeen) extraSeen = new Set()
          if (!extraSeen.has(p)) {
            extraSeen.add(p)
            partCount += 1
          }
        }
      }
      return {
        key: `${camera.yaw}|${camera.pitch}|${zoom}|${width}x${height}@${dpr}|${motion ? 'm' : 's'}`,
        compiled,
        quality: motion ? 'motion' : 'settle',
        items: total,
        parts: partCount,
        width,
        height,
        dpr,
        background: background || { css: '#f7f8fa', dark: false },
        scale,
        offsetX,
        offsetY,
        draw,
        styles,
      }
    }

    function traceLoop(context, loop, scale, offsetX, offsetY) {
      if (!loop.length) return
      context.moveTo(loop[0][0] * scale + offsetX, loop[0][1] * scale + offsetY)
      for (let index = 1; index < loop.length; index += 1) {
        context.lineTo(loop[index][0] * scale + offsetX, loop[index][1] * scale + offsetY)
      }
      context.closePath()
    }

    function traceLoopScaled(context, loop, scale, offsetX, offsetY) {
      const len = loop.length
      if (!len) return
      context.moveTo(loop[0][0] * scale + offsetX, loop[0][1] * scale + offsetY)
      for (let index = 1; index < len; index += 1) {
        context.lineTo(loop[index][0] * scale + offsetX, loop[index][1] * scale + offsetY)
      }
      context.closePath()
    }

    function paintItemsBatched(context, draw, styles, scale, offsetX, offsetY, filterPart) {
      if (!(scale > 0)) return
      const fillEps = 1 / scale
      const edgePadBase = 0.5 / scale
      const len = draw.length
      let batchKind = ''
      let batchStyle = ''
      let batchWidth = 0
      let curFill = ''
      let curStroke = ''
      let curLineWidth = -1
      let bMinX = 0
      let bMaxX = 0
      let bMinY = 0
      let bMaxY = 0

      const flush = () => {
        if (batchKind === 'fill') {
          if (curFill !== batchStyle) {
            context.fillStyle = batchStyle
            curFill = batchStyle
          }
          context.fill('evenodd')
        } else if (batchKind === 'edge') {
          if (curStroke !== batchStyle) {
            context.strokeStyle = batchStyle
            curStroke = batchStyle
          }
          if (curLineWidth !== batchWidth) {
            context.lineWidth = batchWidth
            curLineWidth = batchWidth
          }
          context.stroke()
        }
        batchKind = ''
      }

      for (let index = 0; index < len; index += 1) {
        const item = draw[index]
        if (filterPart >= 0 && item.part !== filterPart) continue
        const style = styles[index]
        if (item.kind === 'fill') {
          if (item.holes) {
            flush()
            context.beginPath()
            traceLoopScaled(context, item.p, scale, offsetX, offsetY)
            const holes = item.holes
            for (let h = 0; h < holes.length; h += 1) traceLoopScaled(context, holes[h], scale, offsetX, offsetY)
            if (curFill !== style) {
              context.fillStyle = style
              curFill = style
            }
            context.fill('evenodd')
            continue
          }
          const p = item.p
          const pLen = p.length
          if (!pLen) continue
          let minX = p[0][0]
          let maxX = minX
          let minY = p[0][1]
          let maxY = minY
          for (let k = 1; k < pLen; k += 1) {
            const px = p[k][0]
            const py = p[k][1]
            if (px < minX) minX = px
            else if (px > maxX) maxX = px
            if (py < minY) minY = py
            else if (py > maxY) maxY = py
          }
          if (
            batchKind === 'fill'
            && batchStyle === style
            && (maxX < bMinX - fillEps || minX > bMaxX + fillEps || maxY < bMinY - fillEps || minY > bMaxY + fillEps)
          ) {
            if (minX < bMinX) bMinX = minX
            if (maxX > bMaxX) bMaxX = maxX
            if (minY < bMinY) bMinY = minY
            if (maxY > bMaxY) bMaxY = maxY
          } else {
            flush()
            context.beginPath()
            batchKind = 'fill'
            batchStyle = style
            bMinX = minX
            bMaxX = maxX
            bMinY = minY
            bMaxY = maxY
          }
          traceLoopScaled(context, p, scale, offsetX, offsetY)
        } else {
          const a = item.a
          const b = item.b
          const ax = a[0]
          const ay = a[1]
          const bx = b[0]
          const by = b[1]
          const pad = (item.width / scale) * 0.5 + edgePadBase
          const minX = (ax < bx ? ax : bx) - pad
          const maxX = (ax > bx ? ax : bx) + pad
          const minY = (ay < by ? ay : by) - pad
          const maxY = (ay > by ? ay : by) + pad
          if (
            batchKind === 'edge'
            && batchStyle === style
            && batchWidth === item.width
            && (maxX < bMinX || minX > bMaxX || maxY < bMinY || minY > bMaxY)
          ) {
            if (minX < bMinX) bMinX = minX
            if (maxX > bMaxX) bMaxX = maxX
            if (minY < bMinY) bMinY = minY
            if (maxY > bMaxY) bMaxY = maxY
          } else {
            flush()
            context.beginPath()
            batchKind = 'edge'
            batchStyle = style
            batchWidth = item.width
            bMinX = minX
            bMaxX = maxX
            bMinY = minY
            bMaxY = maxY
          }
          context.moveTo(ax * scale + offsetX, ay * scale + offsetY)
          context.lineTo(bx * scale + offsetX, by * scale + offsetY)
        }
      }
      flush()
    }

    /** 画整块板。ctx 的 canvas 尺寸必须是 width*dpr × height*dpr。 */
    function paintFrame(context, frame) {
      context.setTransform(frame.dpr, 0, 0, frame.dpr, 0, 0)
      context.fillStyle = frame.background.css
      context.fillRect(0, 0, frame.width, frame.height)
      context.lineJoin = 'round'
      context.lineCap = 'round'
      paintItemsBatched(context, frame.draw, frame.styles, frame.scale, frame.offsetX, frame.offsetY, -1)
    }

    /** 悬停叠加层：盖一层背景色（别人淡出），再把悬停零件按原样画一遍。 */
    function paintHover(context, frame, hover) {
      const deviceWidth = Math.round(frame.width * frame.dpr)
      const deviceHeight = Math.round(frame.height * frame.dpr)
      context.setTransform(1, 0, 0, 1, 0, 0)
      context.clearRect(0, 0, deviceWidth, deviceHeight)
      if (hover < 0) return
      context.setTransform(frame.dpr, 0, 0, frame.dpr, 0, 0)
      context.globalAlpha = 0.87
      context.fillStyle = frame.background.css
      context.fillRect(0, 0, frame.width, frame.height)
      context.globalAlpha = 1
      context.lineJoin = 'round'
      context.lineCap = 'round'
      paintItemsBatched(context, frame.draw, frame.styles, frame.scale, frame.offsetX, frame.offsetY, hover)
    }

    /** 解析式拾取：屏幕坐标反变换回世界坐标，从最前面往后找。 */
    function hitAt(frame, x, y) {
      const scale = frame.scale
      if (!(scale > 0)) return -1
      const wx = (x - frame.offsetX) / scale
      const wy = (y - frame.offsetY) / scale
      const tol = 3.5 / scale
      const draw = frame.draw
      let best = -1
      let bestDepth = -Infinity
      for (let index = draw.length - 1; index >= 0; index -= 1) {
        const entry = draw[index]
        const item = entry && entry.item ? entry.item : entry
        // 负索引是叠加层（带/链）与注释，不算「零件」，悬停时不该把整板变暗。
        if (item.part < 0) continue
        if (item.kind === 'fill') {
          const p = item.p
          let minX = p[0][0]
          let maxX = minX
          let minY = p[0][1]
          let maxY = minY
          for (let k = 1; k < p.length; k += 1) {
            const px = p[k][0]
            const py = p[k][1]
            if (px < minX) minX = px
            else if (px > maxX) maxX = px
            if (py < minY) minY = py
            else if (py > maxY) maxY = py
          }
          if (wx < minX || wx > maxX || wy < minY || wy > maxY) continue
          if (pointInLoops(wx, wy, p, item.holes)) return item.part
        } else if (item.d > bestDepth) {
          const a = item.a
          const b = item.b
          const minX = (a[0] < b[0] ? a[0] : b[0]) - tol
          const maxX = (a[0] > b[0] ? a[0] : b[0]) + tol
          if (wx < minX || wx > maxX) continue
          const minY = (a[1] < b[1] ? a[1] : b[1]) - tol
          const maxY = (a[1] > b[1] ? a[1] : b[1]) + tol
          if (wy < minY || wy > maxY) continue
          if (nearSegment(wx, wy, a, b, tol)) {
            bestDepth = item.d
            best = item.part
          }
        }
      }
      return best
    }

    function pointInLoops(x, y, loop, holes) {
      if (!pointInLoop(x, y, loop)) return false
      if (holes) {
        for (const hole of holes) {
          if (pointInLoop(x, y, hole)) return false
        }
      }
      return true
    }

    function pointInLoop(x, y, loop) {
      let inside = false
      for (let i = 0, j = loop.length - 1; i < loop.length; j = i, i += 1) {
        const xi = loop[i][0]
        const yi = loop[i][1]
        const xj = loop[j][0]
        const yj = loop[j][1]
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
      }
      return inside
    }

    function nearSegment(x, y, a, b, tol) {
      const dx = b[0] - a[0]
      const dy = b[1] - a[1]
      const lengthSq = dx * dx + dy * dy
      let t = lengthSq > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / lengthSq : 0
      if (t < 0) t = 0
      else if (t > 1) t = 1
      const px = a[0] + dx * t - x
      const py = a[1] + dy * t - y
      return px * px + py * py <= tol * tol
    }

    // ---------------------------------------------------------------------------
    // 右栏计划面板：**面板该说什么话，由这里决定**
    // ---------------------------------------------------------------------------

    /**
     * 把一份 `boardState` 投影成计划面板要画的几行。
     *
     * 为什么这段逻辑不放在 client.js 里：它做的全是判断，没有一行是画图——
     * 该不该说「缺东西」、判不出来时印什么、哪一句是「断点」。
     * 放在浏览器里的话，它只能在真浏览器里被验，而这个插件的大部分测试跑在 Node 下。
     * 判断写一份、画图写一份，正是 R4 里 `fitsThroughHole` 写两份、一份对一份错的重演。
     *
     * 返回结构：
     *   rows   [{key,label,text?,tone?,hint?,bar?}]  面板从上到下这几行
     *   empty  没登记意图时那句话（有 rows 时为空串）
     *   more   {approved,modules,ports,relations}    折叠按钮上的计数
     *   detail 展开后的条目 [{kind:'head'|'decision'|'item',tag?,tone?,text,note?}]
     */
    function planView(state) {
      const s = state && typeof state === 'object' ? state : {}
      const design = s.design || null
      const schedule = s.schedule || null

      // 没登记设计意图：这不是「没问题」，是「没说要做什么」。
      // 程序只能从「板上已经有什么」猜进度，于是没建出来的机构不会被发现。
      if (!design) {
        return {
          rows: [],
          empty:
            '这块板还没登记「要做什么」——程序只能从「板上已经有什么」猜进度，'
            + '所以一个根本没建出来的机构不会被发现。让 agent 调一次 draft_design 说清：'
            + '做什么动作、输入是什么、量谁相对谁、交付到哪一档。',
          more: null,
          detail: [],
        }
      }

      const req = design.requirements || {}
      const rows = []

      // ---- 1. 这台机器要做什么 -------------------------------------------------
      const taskLabel = { motion: '运动', locate: '定位夹持', manual: '手动', structure: '承载' }[req.task] || ''
      const completion = (schedule && schedule.completion) || {}
      const deliveryLabel = completion.levelLabel && completion.levelLabel !== '未定' ? completion.levelLabel : ''
      rows.push({
        key: 'goal',
        label: '在做',
        text: (taskLabel ? '做「' + taskLabel + '」' : '没说清是哪一类机构')
          + (req.purpose ? '：' + req.purpose : '')
          + (deliveryLabel ? ' · 交付到「' + deliveryLabel + '」' : ' · 还没定交付等级'),
      })

      // ---- 2. 结清率（分母是当前交付等级要求的义务，不是件数）------------------
      if (completion.evaluable) {
        const done = Number(completion.done) || 0
        const total = Number(completion.total) || 0
        const ratio = total > 0 ? Math.max(0, Math.min(1, Number(completion.ratio) || 0)) : 0
        rows.push({ key: 'bar', label: '已结清', bar: { done, total, ratio } })
      }

      // ---- 3. 为什么失败 / 还欠什么 -------------------------------------------
      // 「还欠」和「断在」是两件事，面板上要分开说：
      //   还欠 = 东西没给/没建（下一句是把缺的补上）
      //   断在 = 给了但关系断了（下一句是去修那条断链）
      // 混成一个词会让模型以为「补数据」和「修机械」是同一类动作。
      //
      // obligation-open 也归「还欠」：它的 message 本来就以「还欠：」开头。
      const MISSING_CODES = [
        'no-intent', 'no-task-kind', 'no-delivery', 'observable-missing',
        'lead-missing', 'no-input', 'no-nut', 'turns-unknown', 'input-missing-part',
        'obligation-open', 'na-without-reason', 'measure-insufficient',
      ]
      const item = schedule && schedule.item
      if (item) {
        const missing = MISSING_CODES.includes(item.code)
        rows.push({
          key: 'block',
          label: missing ? '还欠' : '断在',
          text: item.message,
          tone: missing ? 'warn' : Number(item.priority) <= 2 ? 'bad' : '',
        })
        if (item.hint) rows.push({ key: 'hint', label: '', text: item.hint, hint: true })
        if (Number(schedule.queued) > 0) {
          rows.push({ key: 'queued', label: '', text: '（另有 ' + schedule.queued + ' 件排在它后面，先别管）', tone: 'quiet' })
        }
      } else if (schedule) {
        rows.push({ key: 'block', label: '断在', text: '没有未结项的断点了', tone: 'ok' })
      }

      // ---- 4. 改完差在哪：实测 vs 预期 ---------------------------------------
      //
      // 判不出来（insufficient）时**不印数字**：actual 是 null 就是没量出来。
      // 印 0 会被读成「它一步没走」——那是结论，不是缺证据。
      const probe = schedule && schedule.probe
      if (probe && probe.target) {
        const unit = probe.unit || ''
        const who = probe.frame ? probe.target + ' 相对 ' + probe.frame : probe.target
        if (probe.status === 'passed') {
          rows.push({ key: 'probe', label: '差在哪', text: who + ' 实测 ' + probe.actual + ' ' + unit + '，预期 ' + probe.expected + ' ' + unit + '（符合）', tone: 'ok' })
        } else if (probe.status === 'failed') {
          rows.push({ key: 'probe', label: '差在哪', text: who + ' 实测 ' + probe.actual + ' ' + unit + '，预期 ' + probe.expected + ' ' + unit, tone: 'bad' })
        } else {
          rows.push({ key: 'probe', label: '差在哪', text: who + ' 没量出来：' + (probe.why || '缺输入'), tone: 'warn' })
        }
        // 「该固定的有没有跟着动」比「差多少」更根本：那是机器散架与否的问题。
        const fixed = Array.isArray(probe.fixedMoves) ? probe.fixedMoves : []
        if (fixed.length) {
          rows.push({
            key: 'fixed',
            label: '该固定的',
            text: '跟着动了：' + fixed.map((part) => part.label || part.id).join('、') + '——这机器是散架的',
            tone: 'bad',
          })
        }
      }

      // ---- 5. 这一轮拿到了哪些证据 --------------------------------------------
      const doneList = Array.isArray(schedule && schedule.done) ? schedule.done : []
      if (doneList.length) rows.push({ key: 'done', label: '有了证据', text: doneList.slice(0, 3).join('；') })

      // ---- 展开：谁说的、分了哪些块、接口接了几个 ------------------------------
      const decisions = Array.isArray(design.decisions) ? design.decisions : []
      const approved = decisions.filter((entry) => entry && entry.status === 'approved')
      const proposed = decisions.filter((entry) => entry && entry.status === 'proposed')
      const modules = Array.isArray(design.modules) ? design.modules : []
      const ports = Array.isArray(design.ports) ? design.ports : []
      const relations = Array.isArray(design.relations) ? design.relations : []

      const detail = []
      if (approved.length) {
        detail.push({ kind: 'head', text: '已认可（' + approved.length + '）——这些改了要先问' })
        for (const entry of approved.slice(0, 8)) {
          // 「哪些是我说的，哪些是它先假设的」要分得开：from 就是这句话的答案。
          detail.push({
            kind: 'decision',
            tag: entry.from === 'user' ? '用户' : '模型',
            tone: entry.from === 'user' ? 'user' : 'model',
            text: entry.label,
            note: entry.invariants && entry.invariants.length ? '锁 ' + entry.invariants.length : '没锁',
          })
        }
      }
      if (proposed.length) {
        detail.push({ kind: 'head', text: '模型先假设的（' + proposed.length + '）——用户还没表态' })
        for (const entry of proposed.slice(0, 8)) {
          detail.push({ kind: 'decision', tag: '假设', tone: 'model', text: entry.label, note: '' })
        }
      }
      if (modules.length) {
        detail.push({ kind: 'head', text: '分区（' + modules.length + '）' })
        for (const entry of modules.slice(0, 10)) {
          const count = Array.isArray(entry.parts) ? entry.parts.length : 0
          detail.push({
            kind: 'item',
            text: (entry.label || entry.id) + ' · ' + count + ' 件' + (entry.frame ? ' · 基准 ' + entry.frame : ' · 自带基准'),
          })
        }
      }
      if (ports.length) {
        const open = ports.filter((entry) => entry && !entry.mate)
        detail.push({ kind: 'head', text: '接口（' + ports.length + '，未接 ' + open.length + '）' })
        for (const entry of ports.slice(0, 10)) {
          detail.push({
            kind: 'item',
            tag: entry.mate ? '已接' : '未接',
            tone: entry.mate ? 'user' : 'model',
            text: (entry.label || entry.id) + (entry.module ? ' · ' + entry.module : '') + (entry.mate ? ' → ' + entry.mate : ''),
          })
        }
      }
      if (relations.length) {
        // 五类关系分开数：几何定位 / 自由度 / 运动转换 / 刚性连接 / 支承。
        // 混成一个总数会让人以为「关系都登记了」，而实际可能只有定位。
        // 六类关系**分开数**：几何定位 / 自由度 / 运动转换 / 刚性连接 / 支承 / 允许接触。
        // 混成一个总数会让人以为「关系都登记了」，而实际可能只有定位——
        // 而「同轴只证同轴」正是这个插件反复强调的一条：定位不蕴含传扭。
        const REL_LABEL = {
          locate: '定位', dof: '自由度', motion: '运动转换',
          rigid: '刚性', support: '支承', contact: '允许接触',
        }
        const tally = {}
        for (const entry of relations) {
          const kind = (entry && entry.kind) || ''
          tally[kind] = (tally[kind] || 0) + 1
        }
        detail.push({
          kind: 'head',
          text: '关系（' + relations.length + '）：'
            + Object.keys(tally).map((kind) => (REL_LABEL[kind] || '未分类') + ' ' + tally[kind]).join(' · '),
        })
        for (const entry of relations.slice(0, 10)) {
          detail.push({
            kind: 'item',
            text: entry.a + ' — ' + entry.b + ' · ' + (entry.kind || '未分类') + (entry.note ? ' · ' + entry.note : ''),
          })
        }
      }

      return {
        rows,
        empty: '',
        more: {
          approved: approved.length,
          modules: modules.length,
          ports: ports.length,
          relations: relations.length,
        },
        detail,
      }
    }
    // __CORE_END__

    const STATE_URL = '/api/freecad-draft/state'
    const EVENTS_URL = '/api/freecad-draft/events'
    const REMOVE_URL = '/api/freecad-draft/remove'
    const GAZE_URL = '/api/freecad-draft/gaze'
    const VIEW_LABELS = [
      ['iso', '等轴'],
      ['front', '正视'],
      ['side', '侧视'],
      ['top', '俯视'],
    ]

    const CSS = `
.draftb-root { display:flex; flex-direction:column; height:100%; min-height:280px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:12px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; }
.draftb-head { display:flex; align-items:center; gap:6px; padding:8px 10px 0; flex:0 0 auto; }
.draftb-title { font-weight:600; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:42%; }
.draftb-sub { color:var(--dsw-alias-label-secondary); font-size:11px; white-space:nowrap; }
/* 复制路径失败时把路径摆出来：绝对路径可以很长，不能让它把顶栏撑爆。
   截断 + 省略号比换行好——换行会把工具栏挤成两行，截断至少还能点开 title 看全。 */
.draftb-pathnote { max-width:16em; overflow:hidden; text-overflow:ellipsis; direction:rtl; text-align:left; user-select:all; cursor:text; }
.draftb-pill { border:1px solid var(--dsw-alias-border-l1); border-radius:999px; padding:0 7px; font-size:10px; line-height:16px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.draftb-pill[data-lvl="1"] { border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, transparent); color:var(--dsw-alias-label-primary); }
.draftb-pill[data-lvl="2"] { border-color:var(--dsw-alias-brand-primary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); color:var(--dsw-alias-label-primary); }
.draftb-spacer { flex:1 1 auto; }
.draftb-tools { display:flex; align-items:center; gap:6px; padding:6px 10px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.draftb-boards { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:6px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.draftb-seg { display:flex; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; overflow:hidden; }
.draftb-seg button { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; padding:3px 8px; cursor:pointer; }
.draftb-seg button + button { border-left:1px solid var(--dsw-alias-border-l1); }
.draftb-seg button[data-on="1"] { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.draftb-toggle { appearance:none; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); border-radius:7px; font:inherit; font-size:11px; padding:3px 8px; cursor:pointer; }
.draftb-toggle[data-on="1"] { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.draftb-step { display:flex; align-items:center; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; overflow:hidden; flex:0 0 auto; }
.draftb-step button { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; width:19px; line-height:18px; padding:0; cursor:pointer; }
.draftb-step button:disabled { opacity:.3; cursor:default; }
.draftb-step span { font-size:10px; color:var(--dsw-alias-label-secondary); line-height:18px; padding:0 5px; border-left:1px solid var(--dsw-alias-border-l1); border-right:1px solid var(--dsw-alias-border-l1); font-variant-numeric:tabular-nums; }
.draftb-banner { flex:0 0 auto; display:flex; align-items:center; gap:8px; padding:4px 10px; font-size:11px; color:var(--dsw-alias-label-secondary); background:color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, transparent); border-bottom:1px solid var(--dsw-alias-border-l1); }
.draftb-banner button { appearance:none; margin-left:auto; border:0; background:transparent; color:var(--dsw-alias-brand-primary); font:inherit; font-size:11px; cursor:pointer; padding:0; }
.draftb-stage { position:relative; flex:1 1 auto; min-height:220px; }
.draftb-layers { position:absolute; inset:0; }
.draftb-canvas { position:absolute; inset:0; display:block; width:100%; height:100%; touch-action:none; }
.draftb-base { background:var(--dsw-alias-bg-base); cursor:grab; }
.draftb-base:active { cursor:grabbing; }
.draftb-hover { pointer-events:none; }
.draftb-fade { position:absolute; inset:0; animation:draftb-in 220ms ease-out; }
@keyframes draftb-in { from { opacity:0 } to { opacity:1 } }
.draftb-foot { flex:0 0 auto; border-top:1px solid var(--dsw-alias-border-l1); padding:6px 8px; display:flex; gap:6px; overflow-x:auto; }
/* 计划面板：这块板「应当做到什么」——不是「已经有什么」。
   放在画布上方、固定高度，因为它答的是「我现在该干什么」，扫一眼就要有。
   以前右栏只有件数/置信度/接了几个端口，全是「板上已经有什么」，
   于是量测报了「鞍座没被丝杠带动」，人这边看到的却是一片正常。 */
.draftb-plan { flex:0 0 auto; display:flex; flex-direction:column; gap:3px; padding:6px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); background:color-mix(in srgb, var(--dsw-alias-bg-layer-2) 55%, transparent); }
.draftb-planrow { display:flex; align-items:baseline; gap:6px; font-size:11px; line-height:1.45; }
.draftb-plankey { flex:0 0 auto; font-size:10px; color:var(--dsw-alias-label-secondary); opacity:.8; min-width:4.2em; }
.draftb-planval { flex:1 1 auto; min-width:0; color:var(--dsw-alias-label-primary); overflow-wrap:anywhere; }
.draftb-planval[data-tone="bad"] { color:var(--dsw-alias-state-error-primary); }
.draftb-planval[data-tone="warn"] { color:var(--dsw-alias-brand-primary); }
.draftb-planval b { font-weight:600; }
.draftb-planhint { font-size:11px; line-height:1.4; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.draftb-planhint::before { content:'怎么试 · '; opacity:.7; }
/* 结清率是唯一该被当成完成度的数；分母为 0 时不画条，因为那是「还没登记」，不是「做完了」。 */
.draftb-bar { flex:0 0 auto; display:flex; align-items:center; gap:6px; }
.draftb-bartrack { flex:1 1 auto; height:3px; border-radius:2px; background:var(--dsw-alias-border-l1); overflow:hidden; }
.draftb-barfill { height:100%; background:var(--dsw-alias-brand-primary); }
.draftb-barfill[data-full="1"] { background:var(--dsw-alias-state-success-primary, #16a34a); }
.draftb-barnum { flex:0 0 auto; font-size:10px; color:var(--dsw-alias-label-secondary); font-variant-numeric:tabular-nums; }
/* 还没登记设计意图：明说「缺什么」，而不是画一片空白让人以为没毛病。 */
.draftb-planempty { font-size:11px; line-height:1.5; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.draftb-planempty b { color:var(--dsw-alias-label-primary); font-weight:600; }
.draftb-tag { border:1px solid var(--dsw-alias-border-l1); border-radius:999px; padding:0 5px; font-size:10px; color:var(--dsw-alias-label-secondary); white-space:nowrap; }
.draftb-tag[data-tone="user"] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary); }
.draftb-tag[data-tone="model"] { border-style:dashed; opacity:.8; }
/* 展开后的设计状态：模块 / 端口 / 关系 / 决定，一次只看一类。 */
.draftb-planmore { flex:0 0 auto; max-height:26vh; overflow-y:auto; display:flex; flex-direction:column; gap:4px; padding:2px 10px 6px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.draftb-planmore h6 { margin:4px 0 0; font-size:10px; font-weight:600; color:var(--dsw-alias-label-secondary); text-transform:none; letter-spacing:.02em; }
.draftb-planitem { display:flex; align-items:baseline; gap:5px; font-size:11px; line-height:1.4; }
.draftb-planitem span { flex:1 1 auto; min-width:0; overflow-wrap:anywhere; }

.draftb-picker { display:flex; align-items:center; gap:6px; flex:1 1 auto; min-width:0; border:1px solid var(--dsw-alias-border-l1); border-radius:7px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font:inherit; font-size:11px; line-height:18px; padding:2px 6px; cursor:pointer; text-align:left; }
.draftb-picker:hover { border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1)); }
.draftb-picker:focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.draftb-pickerlabel { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.draftb-pickerarrow { flex:0 0 auto; opacity:.6; }
.draftb-boardlist { flex:0 0 auto; max-height:34vh; overflow-y:auto; border-bottom:1px solid var(--dsw-alias-border-l1); padding:4px 8px; display:flex; flex-direction:column; gap:3px; }
.draftb-brow { display:flex; align-items:center; gap:4px; border:1px solid transparent; border-radius:7px; padding:2px; }
.draftb-brow:hover { background:color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); }
.draftb-brow[data-on="1"] { border-color:color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, transparent); }
.draftb-bmain { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; align-items:flex-start; gap:1px; border:0; background:transparent; color:inherit; font:inherit; text-align:left; cursor:pointer; padding:2px 4px; }
.draftb-bname { font-size:11px; color:var(--dsw-alias-label-primary); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.draftb-bmeta { font-size:10px; color:var(--dsw-alias-label-secondary); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.draftb-bact { flex:0 0 auto; border:1px solid var(--dsw-alias-border-l1); border-radius:6px; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:10px; line-height:16px; padding:0 5px; cursor:pointer; }
.draftb-bact:hover:not(:disabled) { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary); }
.draftb-bact:disabled { opacity:.35; cursor:default; }
.draftb-bdanger:hover:not(:disabled) { border-color:#dc2626; color:#dc2626; }
.draftb-confirm { flex:0 0 auto; display:flex; align-items:center; gap:6px; padding:6px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); background:color-mix(in srgb, #dc2626 8%, transparent); }
.draftb-confirmtext { flex:1 1 auto; min-width:0; font-size:11px; color:var(--dsw-alias-label-primary); line-height:1.35; }
.draftb-note { flex:0 0 auto; padding:4px 10px; font-size:11px; color:#dc2626; border-bottom:1px solid var(--dsw-alias-border-l1); }
.draftb-chip { display:flex; align-items:center; gap:5px; border:1px solid var(--dsw-alias-border-l1); border-radius:999px; padding:1px 8px 1px 6px; font-size:11px; color:var(--dsw-alias-label-secondary); white-space:nowrap; cursor:default; background:transparent; }
.draftb-chip[data-on="1"] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary); }
.draftb-roles { flex:0 0 auto; display:flex; gap:6px; padding:6px 8px 0; overflow-x:auto; }
.draftb-role { appearance:none; font:inherit; cursor:pointer; }
.draftb-role[data-on="0"] { opacity:.4; text-decoration:line-through; }
/* 分类细分：默认收起一行，展开后按层分组、每组换行。 */
.draftb-classes { flex:0 0 auto; display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:6px 8px 0; }
.draftb-detail-label { font-size:11px; color:var(--dsw-alias-label-secondary); opacity:.75; margin-right:1px; }
.draftb-classgroup { display:flex; flex-wrap:wrap; align-items:center; gap:5px; width:100%; }
.draftb-classgroup > .draftb-sub { flex:0 0 auto; min-width:28px; }
.draftb-class { appearance:none; font:inherit; cursor:pointer; }
.draftb-class[data-on="0"] { opacity:.4; text-decoration:line-through; }
/* 整层藏了但分类还在：画成虚线，表示「点它能单独放出来」。 */
.draftb-class[data-muted="1"] { border-style:dashed; opacity:.55; }
.draftb-chip-off { opacity:.4; text-decoration:line-through; cursor:default; }
.draftb-dot { width:7px; height:7px; border-radius:50%; flex:0 0 auto; }
.draftb-empty { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; color:var(--dsw-alias-label-secondary); font-size:12px; pointer-events:none; text-align:center; padding:0 16px; }
.draftb-empty b { font-weight:600; color:var(--dsw-alias-label-primary); }
.draftb-caption { position:absolute; left:12px; right:12px; bottom:26px; padding:4px 8px; border-radius:6px; background:color-mix(in srgb, var(--dsw-alias-bg-layer-1) 88%, transparent); border:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.4; pointer-events:none; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.draftb-caption b { color:var(--dsw-alias-label-primary); font-weight:600; }
.draftb-err { margin:8px 12px; padding:6px 8px; border-radius:6px; background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); color:var(--dsw-alias-state-error-primary); font-size:11px; }
.draftb-window { position:fixed; right:16px; bottom:16px; width:min(430px, calc(100vw - 32px)); height:min(58vh, 540px); display:flex; flex-direction:column; border:1px solid var(--dsw-alias-border-l1); border-radius:12px; background:var(--dsw-alias-bg-layer-1); box-shadow:0 14px 44px rgba(0,0,0,.20), 0 2px 8px rgba(0,0,0,.10); overflow:hidden; pointer-events:auto; z-index:40; }
.draftb-window[data-wide="1"] { width:min(760px, calc(100vw - 32px)); height:min(78vh, 780px); }
.draftb-window .draftb-root { height:100%; min-height:0; border-radius:0; }
.draftb-iconbtn { appearance:none; border:0; background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:18px; width:20px; padding:0; border-radius:5px; cursor:pointer; flex:0 0 auto; }
.draftb-iconbtn:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
.draftb-file { height:100%; min-height:320px; background:transparent; }
.draftb-filebar { display:flex; align-items:center; gap:6px; padding:8px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); flex:0 0 auto; }
.draftb-file .draftb-stage { margin:8px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; overflow:hidden; }
@media (prefers-reduced-motion: reduce) { .draftb-fade { animation:none } }
`

    // ------------------------------------------------------------------
    // 数据：一条 SSE + 一个共享快照
    //
    // 一个对话一块板（Host 按会话分文件夹）。右栏是全局面板，所以这里有一个「看谁」的
    // 选择：默认跟着最新一版走，挑了某一块之后就钉住，直到点「跟随」。
    //
    // 「挑了哪一块」要跨会话记住：**所有对话的预览共用这一个状态**。
    // 存 localStorage 而不是存 Host：这是「这台机器上这个人正在看哪块板」，
    // 换台机器不该跟着走，而同一台机器的每个窗口都该看到同一块。
    // ------------------------------------------------------------------
    const BOARD_PICK_KEY = 'dsh-freecad-draft.pinnedBoard'

    /** 读回上次挑的那块板。读不出（首次 / 存储被清 / 隐私模式）就是「跟随最新」。 */
    function readPinned() {
      try {
        const raw = window.localStorage.getItem(BOARD_PICK_KEY)
        if (!raw) return null
        const parsed = JSON.parse(raw)
        // 存对象而不是裸字符串：留个版本位，将来要改语义不至于把旧值当新值读。
        if (parsed && parsed.v === 1 && typeof parsed.board === 'string' && parsed.board) return parsed.board
        return null
      } catch {
        return null
      }
    }

    function writePinned(board) {
      try {
        if (!board) window.localStorage.removeItem(BOARD_PICK_KEY)
        else window.localStorage.setItem(BOARD_PICK_KEY, JSON.stringify({ v: 1, board }))
      } catch {
        /* 存不下就算了：这一次仍然生效，只是下次打开回到「跟随最新」 */
      }
    }

    const store = {
      state: { loading: true },
      listeners: new Set(),
      started: false,
      pinned: readPinned(),
    }

    function publish(next) {
      store.state = next
      for (const listener of store.listeners) {
        try {
          listener(next)
        } catch {
          /* 单个订阅者出错不影响其它 */
        }
      }
    }

    async function refresh() {
      try {
        const key = store.pinned
        const url = key ? `${STATE_URL}?board=${encodeURIComponent(key)}` : STATE_URL
        const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' })
        if (!response.ok) throw new Error(`state ${response.status}`)
        const data = await response.json()
        publish({ loading: false, ...data })
      } catch (error) {
        publish({ ...store.state, loading: false, error: error instanceof Error ? error.message : String(error) })
      }
    }

    /**
     * 换一块板看：传空字符串（或 null）= 回到跟着最新一版。
     *
     * 顺手记下来：关掉页面再打开、换个对话、开另一个窗口，右栏还是这块板——
     * 用户说的是「所有对话预览共用一个状态」，所以这份选择是全局的、跨会话的，
     * 不做成每块板各记各的。
     *
     * 钉住的那块板如果已经被删掉了，Host 会退回最新那块；这时**不**清掉记忆，
     * 因为那多半是暂时的（换了工作区、板还没同步过来），清掉就等于让用户
     * 下次还得重新挑一次。真要放开就点「跟随」。
     */
    function selectBoard(key) {
      const next = typeof key === 'string' && key ? key : null
      if (next === store.pinned) return
      store.pinned = next
      writePinned(next)
      void refresh()
    }

    /**
     * 删掉一块草稿。**只删板子，不碰对话**——板子和聊天记录是两件事。
     * 走 POST /remove，Host 那边删整个 boards/<会话键>/（当前版 + 全部历史）。
     * 删的要是正钉着的那块，就退回「跟随最新」，否则界面会指着一块不存在的板。
     */
    async function removeBoard(key) {
      if (!key) return { ok: false, message: '没有选中哪一块' }
      try {
        const response = await fetch(REMOVE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ board: key }),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok || data.ok !== true) {
          return { ok: false, message: data.message || `删除失败（${response.status}）` }
        }
        if (store.pinned === key) selectBoard('')
        await refresh()
        return { ok: true }
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }

    function ensureStream() {
      if (store.started) return
      store.started = true
      void refresh()      // 另一个窗口换了板：这边跟着换。「所有对话预览共用一个状态」包括多开的情况，
      // 否则两个窗口各盯一块板，看到的东西对不上。storage 事件只会在**别的**窗口
      // 写入时触发，所以这边不会自己触发自己。
      try {
        window.addEventListener('storage', (event) => {
          if (event.key !== BOARD_PICK_KEY) return
          const next = readPinned()
          if (next === store.pinned) return
          store.pinned = next
          void refresh()
        })
      } catch {
        /* 没有 window 就不同步，不影响单窗口 */
      }
      try {
        const source = new EventSource(EVENTS_URL)
        source.addEventListener('rev', () => void refresh())
        source.onerror = () => {
          /* EventSource 自己会重连；state 会在重连后重新拉一次 */
        }
      } catch {
        setInterval(() => void refresh(), 2000)
      }
    }

    function useBoard() {
      const [state, setState] = React.useState(store.state)
      React.useEffect(() => {
        store.listeners.add(setState)
        ensureStream()
        return () => {
          store.listeners.delete(setState)
        }
      }, [])
      return state
    }

    // ------------------------------------------------------------------
    // 「用户在右栏看什么」上报给 Host
    //
    // 用户的原话：「当我这样打开草稿板同时和 ta 说话时，它的上下文要感知到
    // 我在看的项目」，以及「我隐藏和展示的部件分类」「我点中的部件」。
    //
    // 这份状态原本只活在浏览器里（钉住哪块板在 localStorage，隐藏层也在
    // localStorage，点选只在 React state），Host 侧一个字都看不见，于是模型
    // 只能靠猜——截图那次它猜成了「当前草稿板是空的」，而用户正看着一块
    // 164 件的板。这不是模型笨，是**面板从来没长过一条通向模型的线**。
    //
    // 三个设计要点：
    //
    // ① **变化才发**。画板每秒会重渲染几十次（悬停、拖动、动画），每次都发
    //    一轮 POST 是白白烧网络。所以只在「看着哪块板 / 藏了什么 / 选中了什么
    //    / 视角 / 爆炸」这几个字段真的变了才发，而且串行化，避免连发乱序。
    //
    // ② **发不出去不许报错弹窗**。这只是给模型的补充信息，失败了不能影响
    //    看图和画图。静默重试下一轮就够了。
    //
    // ③ **关掉页面时要说一声**。不然 Host 那份会停在最后一次上报上，
    //    模型会以为用户一直盯着这块板。用 sendBeacon，页面卸载时也能发出去。
    // ------------------------------------------------------------------
    const gazeStore = {
      last: '',
      // 最近一次真正发出去的那份状态 + 时间：心跳靠它原样重发。
      // 不给「按签名去重」用的 `last` 复用，因为那只是一个字符串。
      lastPayload: null,
      inflight: false,
      pending: null,
      timer: 0,
    }

    /**
     * 串行化发送：同一时刻最多一发在路上。
     *
     * 期间来的新状态只留最新一份，回来后补发——并发会让「先发的后到」把新状态
     * 写成旧的，而 Host 那份是**覆盖**写入的，没有任何版本号保护。
     *
     * 心跳也走这里（见 `gazeHeartbeat`），不是自己另开一发：否则心跳和一次
     * 正在路上的状态上报会同时飞出去，谁后到就把对方的结论盖掉。
     */
    function flushGaze() {
      if (gazeStore.inflight) return
      const payload = gazeStore.pending
      gazeStore.pending = null
      if (!payload) return
      gazeStore.inflight = true
      void fetch(GAZE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      })
        .catch(() => {})
        .then(() => {
          gazeStore.inflight = false
          if (gazeStore.pending) flushGaze()
        })
    }

    /**
     * 心跳间隔：**必须**明显小于 Host 那边的 `GAZE_STALE_MS`（120 秒）。
     *
     * 只在「状态变了」才上报是不够的，而且这个缺口很隐蔽：用户打开面板、
     * 看着那块板想了五分钟、再发消息时，盘上那份已经 300 秒没动过，
     * Host 判定「浏览器早就不在了」，这一轮**一个字都不说**——
     * 用户明明正看着，模型却退回「不知道」。
     *
     * 真实会话里就是这么坏的（session-e68a5844）：
     *   第一条消息  距上次上报  15 秒 → 那段话在，模型正确认出「另一块板」
     *   第二条消息  距上次上报 362 秒 → 整段消失，模型说「我读不到」
     * 中间用户什么都没动，所以一次上报都没发生。
     *
     * 45 秒是「够快」和「别拿网络换噪声」的折中：一分钟最多一发。
     */
    const GAZE_HEARTBEAT_MS = 45000

    /**
     * 心跳：把**上一份**原样再发一次，只更新「我还在这儿」。
     *
     * 不能用 `reportGaze` 的常规路径来做——它按签名去重，
     * 状态没变时会被 `signature === gazeStore.last` 直接吞掉，
     * 于是「心跳」永远不会真的发出去（这个坑写在 `reportGaze` 里那句注释旁边）。
     * 所以这里绕过**去重**，但不绕过**串行化**。
     */
    function gazeHeartbeat() {
      const payload = gazeStore.lastPayload
      if (!payload) return
      // 心跳要刷新的**只有时间**，内容就是上一次真正发出去的那份。
      //
      // 这里原来有一句 `if (gazeStore.pending === null)`，注释写着「别拿旧样子
      // 顶掉他刚改成的样子」。写变异测试时发现它是**死代码**：
      // `reportGaze` 里 `lastPayload` 和 `pending` 是同一个对象、同时赋值，
      // 所以「pending 非空且比 lastPayload 旧」这个状态根本不存在，
      // 去掉那个 if 一个测试都红不了（变异 ③ 全绿逃逸就是这个原因）。
      // **不可达的防御比没有防御更坏**——它让人以为这块已经防住了。
      // 真正守住顺序的是这条不变式：`lastPayload` 永远是**最新一次状态上报**，
      // 重发它绝不会让 Host 那边倒退。
      gazeStore.pending = payload
      flushGaze()
    }

    /** 把这一轮想说的话摊成一份可比较的快照。顺序固定，不然每次都不相等。 */
    function gazePayload() {
      const state = store.state || {}
      const boards = Array.isArray(state.boards) ? state.boards : []
      // 优先以实际画出来的 state.board 为准（跟随最新模式下 store.pinned 为 null，
      // 钉住的板被删时也会退回最新一块）；只有 state.board 还没出现（旧测试桩等）才退回 store.pinned。
      const hasBoard = typeof state.board === 'string'
      const board = hasBoard ? state.board : (store.pinned || '')
      // 这块板属于哪个对话：右栏是全局的，用户完全可能正看着**别的对话**的板。
      // 不带这个，模型就分不出「这是我正在写的板」和「那是隔壁会话的板」，
      // 于是会拿别人的进度当自己的。
      const target = boards.find((entry) => entry && entry.key === board)
      return {
        board,
        rev: Number(state.rev) || 0,
        sessionId: target && typeof target.sessionId === 'string' ? target.sessionId : '',
      }
    }

    function postGaze(payload, beacon) {
      const body = JSON.stringify(payload)
      if (beacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        try {
          // sendBeacon 只能发 Blob/字符串；页面卸载时用它是唯一还能发出去的办法。
          if (navigator.sendBeacon(GAZE_URL, new Blob([body], { type: 'application/json' }))) return
        } catch {
          /* 落到下面的 fetch 兜底 */
        }
      }
      void fetch(GAZE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body,
        // 卸载路径上 keepalive 能让请求活着出港。
        keepalive: beacon,
      }).catch(() => {
        /* 静默：这是补充信息，发不出去不该影响画图 */
      })
    }

    /**
     * 上报「用户在看什么」。
     *
     * `extra` 是当前这一拍的完整状态（板 / 视角 / 爆炸 / 隐藏 / 选中）。
     * 只在快照真的变了的时候才发——拖动视角的时候画板每秒重绘几十次，
     * 每次都 POST 一轮就是在拿网络换噪声。
     */
    function reportGaze(extra, beacon) {
      const base = gazePayload()
      const next = {
        board: base.board,
        rev: base.rev,
        sessionId: base.sessionId,
        view: extra && typeof extra.view === 'string' ? extra.view : '',
        explode: !!(extra && extra.explode),
        hidden: extra && Array.isArray(extra.hidden) ? extra.hidden : [],
        picked: extra && Array.isArray(extra.picked) ? extra.picked : [],
      }
      // 比较用固定顺序的 JSON：`{a,b}` 和 `{b,a}` 是同一份状态，不该算变化。
      const signature = JSON.stringify([
        next.board,
        next.rev,
        next.sessionId,
        next.view,
        next.explode,
        next.hidden.join('|'),
        next.picked.join('|'),
      ])
      if (signature === gazeStore.last) return
      gazeStore.last = signature
      // 心跳要「把这一刻的状态原样再发一次」，所以这一份必须留着。
      // 没有它，心跳就只能是「我记得的状态」，而那已经过时了。
      gazeStore.lastPayload = next
      if (beacon) {
        postGaze(next, true)
        return
      }
      // 串行化：上一发还没回来就记住最新的一发，回来后补上（见 flushGaze）。
      gazeStore.pending = next
      flushGaze()
    }

    // 页面卸载时说一声「这边关了」。
    //
    // 不说的后果很具体：Host 那份会停在最后一次上报上，超过 GAZE_STALE_MS 才过期；
    // 而在过期之前，模型会一直以为用户盯着那块板。用户关掉窗口、第二天开新会话，
    // 系统提示词里还写着「用户正在右栏看 rev 85」——**一句听着很像事实的过期状态**。
    //
    // 只报 `{closed: true}`，不是报「面板开着但没打开板」那一种空——两句话不一样。
    //
    // 判据是**有没有上报过**，不是浮窗开没开：和上面那个 effect 同一个坑。
    // 面板住在右栏标签页里的时候 `ui.open` 一直是 false，用它会发现
    // 「一次都没上报过的人」要报关闭（多余），而**真正在看的标签页**反而不报（漏）。
    // `gazeStore.last` 非空 = 这个页面确实上报过，那它关的时候才该说一声。
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const sayClosed = () => {
        if (!gazeStore.last) return
        postGaze({ closed: true }, true)
      }
      window.addEventListener('beforeunload', sayClosed)
      window.addEventListener('pagehide', sayClosed)
    }

    // ------------------------------------------------------------------
    // 小工具
    // ------------------------------------------------------------------
    function ago(iso) {
      if (!iso) return ''
      const time = Date.parse(iso)
      if (!Number.isFinite(time)) return ''
      const delta = Math.max(0, Date.now() - time)
      if (delta < 60000) return '刚刚'
      if (delta < 3600000) return `${Math.floor(delta / 60000)} 分钟前`
      if (delta < 86400000) return `${Math.floor(delta / 3600000)} 小时前`
      return `${Math.floor(delta / 86400000)} 天前`
    }

    function pct(value) {
      return `${Math.round((Number(value) || 0) * 100)}%`
    }

    /** 下拉框里的一行：优先用对话名，其次草稿名，后面补件数与时间。 */
    function boardLabel(entry) {
      const head = entry.conversation || entry.title || '未命名草稿'
      const bits = []
      if (entry.conversation && entry.title && entry.conversation !== entry.title) bits.push(entry.title)
      // 子代理画的那块板：标出是谁画进去的，不然看不出跟别的对话有什么不同。
      const makers = contributorNames(entry)
      if (makers) bits.push(makers)
      if (entry.count) bits.push(`${entry.count} 件`)
      if (entry.updatedAt) bits.push(ago(entry.updatedAt))
      return bits.length ? `${head} · ${bits.join(' · ')}` : head
    }

    /** 「子代理 reviewer」这种人话；没有子代理署名就是空串。 */
    function contributorNames(entry) {
      const list = entry && Array.isArray(entry.contributors) ? entry.contributors : []
      const names = []
      for (const item of list) {
        if (!item || typeof item !== 'object') continue
        const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : ''
        if (name && !names.includes(name)) names.push(name)
      }
      if (names.length === 0) return ''
      if (names.length > 3) return `子代理 ${names.slice(0, 2).join('、')} 等 ${names.length} 个`
      return `子代理 ${names.join('、')}`
    }

    function cameraOf(view) {
      return VIEWS[view] || VIEWS.iso
    }

    function readBackground(canvas) {
      let text = ''
      try {
        text = window.getComputedStyle(canvas).backgroundColor || ''
      } catch {
        text = ''
      }
      const match = /rgba?\(([^)]+)\)/.exec(text)
      let rgb = [247, 248, 250]
      let alpha = 1
      if (match) {
        const parts = match[1].split(',').map((value) => Number(value.trim()))
        if (parts.length >= 3 && parts.every((value) => Number.isFinite(value))) {
          rgb = [parts[0], parts[1], parts[2]]
          if (parts.length >= 4) alpha = parts[3]
        }
      }
      if (!alpha) rgb = [247, 248, 250]
      const luma = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255
      return { css: `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`, dark: luma < 0.45 }
    }

    // ------------------------------------------------------------------
    // 绘制
    // ------------------------------------------------------------------
    // 投影与「生成绘制指令」是贵活，填色是便宜活。分成两段：
    //   buildFrame 只在相机/缩放/尺寸变了才跑，产出每个图元一条原生 Path2D；
    //   paint 每次都只是把缓存好的路径填出来，所以悬停、点高亮不再重算投影。
    // 拾取也走 Path2D：命中测试交给浏览器，不再对每个零件做 JS 顶点循环。
    function measureCanvas(canvas) {
      const rect = canvas.getBoundingClientRect()
      const width = Math.max(1, Math.round(rect.width))
      const height = Math.max(1, Math.round(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      return { width, height, dpr }
    }


    // 背景色只跟主题走，主题不会在拖动中变：按 canvas 缓存，命不上才读 computed style。
    const backgroundCache = new WeakMap()

    function cachedBackground(canvas) {
      const cached = backgroundCache.get(canvas)
      if (cached) return cached
      const value = readBackground(canvas)
      backgroundCache.set(canvas, value)
      return value
    }

    // 桥：量尺寸、对齐设备像素、决定要不要重画；画什么交给 render-core（Worker 里跑的是同一份）。
    function paint(canvas, compiled, camera, zoom, hover, cached, measured, quality) {
      const size = measured || measureCanvas(canvas)
      const tier = quality === 'motion' ? 'motion' : 'settle'
      const key = `${camera.yaw}|${camera.pitch}|${zoom}|${size.width}x${size.height}@${size.dpr}|${tier === 'motion' ? 'm' : 's'}`
      const frame =
        cached && cached.key === key && cached.compiled === compiled
          ? cached
          : buildFrame(compiled, camera, zoom, size, tier, cachedBackground(canvas))
      const deviceWidth = Math.round(frame.width * frame.dpr)
      const deviceHeight = Math.round(frame.height * frame.dpr)
      // 底板已经是这一帧就整段跳过：hover、松手回静置档这些高频重绘不用再走一万多次 fill/stroke。
      if (canvas.__draftKey === frame.key && canvas.__draftCompiled === compiled && canvas.__draftW === deviceWidth && canvas.__draftH === deviceHeight) {
        return frame
      }
      if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
        canvas.width = deviceWidth
        canvas.height = deviceHeight
      }
      const context = canvas.getContext('2d')
      if (!context) return null
      paintFrame(context, frame)
      canvas.__draftKey = frame.key
      canvas.__draftCompiled = compiled
      canvas.__draftW = deviceWidth
      canvas.__draftH = deviceHeight
      return frame
    }

    function paintHoverCanvas(canvas, frame, hover) {
      if (!canvas || !frame) return
      const deviceWidth = Math.round(frame.width * frame.dpr)
      const deviceHeight = Math.round(frame.height * frame.dpr)
      if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
        canvas.width = deviceWidth
        canvas.height = deviceHeight
      }
      const context = canvas.getContext('2d')
      if (context) paintHover(context, frame, hover)
    }

    // 渲染 Worker：投影 + 绘制都在后台线程，主线程只剩事件转发。
    const WORKER_URL = '/api/freecad-draft/worker.js'

    /**
     * 推进动画时间，返回这一帧每件绕自身轴转过的弧度。
     *
     * 角度永远从「初始相位 + ω·t」重算，不在上一帧上累加：
     * 掉一帧、切后台回来、拖慢放，位置都还是对的（不会越转越偏）。
     * 这件事 core 里已经有 createAnimation/advance/anglesAt，这里只做转发。
     */
    function advanceAngles(animation, dt) {
      if (!animation) return {}
      advance(animation, dt)
      return anglesAt(animation)
    }

    /**
     * 这一帧的完整姿态：转角 + 平移。
     *
     * 齿条不转，它沿轴走直线。之前只发 angles，于是齿条一帧都不动——
     * 「齿轮飞快、齿条纹丝不动」在画面上就是个 bug，不是「还没做」。
     */
    function currentPose(animation, dt) {
      if (!animation) return { angles: {}, offsets: {} }
      advance(animation, dt)
      return { angles: anglesAt(animation), offsets: offsetsAt(animation) }
    }

    /**
     * 可选的播放倍率：慢放用来盯住一个刀盘，快放用来看整机联动。
     *
     * 注意默认值**不是**从这里挑的：一块真实减速箱的转速跨度可以到 50:1
     * （实测：蜗杆 1428.6 rpm，刀轮 28.6 rpm）。固定档位在任何一档都只能看清一端——
     * 小倍率下刀轮 0.14°/帧看着静止，大倍率下蜗杆 143°/帧每帧转过半圈、看着像在乱闪。
     * 所以默认倍率由 createAnimation 按「最快件」现算（autoSpeed），
     * 这里只提供用户手动覆盖的档位。自动算出来的值如果不在表里，会额外插一项显示它。
     */
    const ANIM_SPEEDS = [0.02, 0.05, 0.1, 0.2, 0.3, 0.5, 0.72, 1, 2, 5]

    /**
     * 执行机构阻力的可选值（N·m）。
     *
     * 跨度拉到三个数量级：0.1 是空载试转，0.6 是切竹子的量级，
     * 20 往上是「卡死了」——用户拉到那一档能亲眼看到堵转，比读一行文字有用。
     */
    const LOAD_CHOICES = [0.1, 0.3, 0.6, 1.5, 4, 10, 20]

    function canUseWorker() {
      try {
        return (
          typeof window.Worker === 'function' &&
          typeof window.OffscreenCanvas === 'function' &&
          typeof HTMLCanvasElement !== 'undefined' &&
          typeof HTMLCanvasElement.prototype.transferControlToOffscreen === 'function'
        )
      } catch {
        return false
      }
    }

    function DraftCanvas(props) {
      const { compiled, source, camera, zoom, hover, onCamera, onZoom, onHover, animation } = props
      const onPick = props.onPick
      const canvasRef = React.useRef(null)
      const overlayRef = React.useRef(null)
      const overlayFrameRef = React.useRef(null)
      const overlayHoverRef = React.useRef(-1)
      const frameRef = React.useRef(null)
      const sizeRef = React.useRef(null)
      const dragRef = React.useRef(null)
      const rafRef = React.useRef(0)
      const workerRef = React.useRef(null)
      // 试过一次就记住：Worker 起不来（CSP / 404 / 老浏览器）就永远走主线程，不再反复重试。
      const workerOffRef = React.useRef(false)
      const [workerGen, setWorkerGen] = React.useState(0)
      const poseBusyAtRef = React.useRef(0)
      const probeRafRef = React.useRef(0)
      const probeCoordsRef = React.useRef(null)
      // 交互期间只改这个 ref，再排一帧；React 的 state 留到验证过的那一拍再同步。
      const viewRef = React.useRef({ camera, zoom, hover })
      const seenRef = React.useRef({ camera, zoom, hover })
      const sourceRef = React.useRef(source)
      const hoverSinkRef = React.useRef(onHover)
      // 动画：主线程算角度、Worker 画。动画对象是 ref，因为它每帧都在变，
      // 塞进 state 会让整棵树每 16ms 重渲染一次——那正是「卡」的来源。
      const animRef = React.useRef(animation)
      const animRafRef = React.useRef(0)
      const animStartRef = React.useRef(0)
      sourceRef.current = source
      hoverSinkRef.current = onHover

      // 仅在无 Worker 或 Worker 退回主线程时才在主线程编译网格，避免重复 6 万顶点编译。
      const resolvedCompiled = React.useMemo(() => {
        if (compiled) return compiled
        if (!workerOffRef.current && canUseWorker()) return null
        if (!source) return { parts: [], links: [], open: [] }
        try {
          return compileBoard(source)
        } catch {
          return { parts: [], links: [], open: [] }
        }
      }, [compiled, source, workerGen])

      if (seenRef.current.camera !== camera) {
        seenRef.current.camera = camera
        viewRef.current.camera = camera
      }
      if (seenRef.current.zoom !== zoom) {
        seenRef.current.zoom = zoom
        viewRef.current.zoom = zoom
      }
      if (seenRef.current.hover !== hover) {
        seenRef.current.hover = hover
        viewRef.current.hover = hover
      }

      const draw = React.useCallback(() => {
        const canvas = canvasRef.current
        if (!canvas) return
        const view = viewRef.current
        const quality = dragRef.current ? 'motion' : 'settle'
        const worker = workerRef.current
        if (worker) {
          // 后台线程画：只发一条消息，主线程不碰像素。
          const size = sizeRef.current || measureCanvas(canvas)
          if (!sizeRef.current) sizeRef.current = size
          worker.postMessage({
            type: 'view',
            camera: view.camera,
            zoom: view.zoom,
            quality,
            width: size.width,
            height: size.height,
            dpr: size.dpr,
            background: cachedBackground(canvas),
          })
          return
        }
        if (!resolvedCompiled) return
        const frame = paint(canvas, resolvedCompiled, view.camera, view.zoom, -1, frameRef.current, sizeRef.current, quality)
        frameRef.current = frame
        if (!frame) return
        sizeRef.current = { width: frame.width, height: frame.height, dpr: frame.dpr }
        const overlay = overlayRef.current
        const wantHover = dragRef.current ? -1 : view.hover
        if (overlay && (overlayFrameRef.current !== frame || overlayHoverRef.current !== wantHover)) {
          overlayFrameRef.current = frame
          overlayHoverRef.current = wantHover
          paintHoverCanvas(overlay, frame, wantHover)
        }
      }, [resolvedCompiled])

      const schedule = React.useCallback(() => {
        if (rafRef.current) return
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = 0
          draw()
        })
      }, [draw])

      // ---- Worker 启动 ----------------------------------------------------
      React.useEffect(() => {
        if (workerOffRef.current || !sourceRef.current || !canUseWorker()) return undefined
        const canvas = canvasRef.current
        const overlay = overlayRef.current
        if (!canvas || !overlay) return undefined
        let worker
        try {
          worker = new Worker(WORKER_URL)
        } catch {
          workerOffRef.current = true
          return undefined
        }
        let base
        let over
        try {
          base = canvas.transferControlToOffscreen()
          over = overlay.transferControlToOffscreen()
        } catch {
          try {
            worker.terminate()
          } catch {
            /* ignore */
          }
          workerOffRef.current = true
          return undefined
        }
        let alive = true
        workerRef.current = worker
        worker.onmessage = (event) => {
          const message = event.data || {}
          if (message.type === 'hover') {
            const part = typeof message.part === 'number' ? message.part : -1
            viewRef.current.hover = part
            if (hoverSinkRef.current) hoverSinkRef.current(part)
          } else if (message.type === 'frame-done') {
            poseBusyAtRef.current = 0
          }
        }
        worker.onerror = () => {
          // Worker 起不来（CSP、不支持、脚本 404）就退回主线程：换一批 canvas 重挂。
          if (!alive) return
          alive = false
          workerOffRef.current = true
          workerRef.current = null
          setWorkerGen((value) => value + 1)
        }
        const size = sizeRef.current || measureCanvas(canvas)
        worker.postMessage(
          {
            type: 'boot',
            base,
            hover: over,
            width: size.width,
            height: size.height,
            dpr: size.dpr,
            camera: viewRef.current.camera,
            zoom: viewRef.current.zoom,
            background: cachedBackground(canvas),
            board: sourceRef.current,
          },
          [base, over],
        )
        frameRef.current = null
        overlayFrameRef.current = null
        return () => {
          alive = false
          if (workerRef.current === worker) workerRef.current = null
          try {
            worker.terminate()
          } catch {
            /* ignore */
          }
        }
      }, [workerGen])

      // 板子变了只发一条 board 消息，不重建 Worker。
      React.useEffect(() => {
        const worker = workerRef.current
        if (!worker || !source) return
        worker.postMessage({ type: 'board', board: source })
      }, [source])

      // ---- 动画循环 ------------------------------------------------------
      //
      // 主线程只做两件轻活：推进仿真时间、把「这一帧每件转多少」发出去。
      // 重活（转顶点 + 投影 + 上色）全在 Worker 里。实测一帧 ~8ms，还有余量。
      //
      // 用 requestAnimationFrame 而不是 setInterval：浏览器切到后台时它会自动停，
      // 不会攒下一堆追不上的帧。dt 用两次回调的实测时间差，而不是固定的 16ms——
      // 掉帧时动画会「跳」一下，但不会越来越慢。
      animRef.current = animation
      React.useEffect(() => {
        const anim = animRef.current
        // 一件都转不动的板（没认出动力源、或者链路在源头上就断了）：
        // 别开循环空转 requestAnimationFrame，白烧 CPU 还挡着省电。
        if (!anim || anim.playable === false) return undefined
        let last = 0
        let stop = false
        // 暂停时是不是已经补过高清帧。播放→暂停只该补一次；补完再补就是每帧 80ms 白烧。
        let settled = false
        const step = (now) => {
          if (stop) return
          animRafRef.current = window.requestAnimationFrame(step)
          const current = animRef.current
          if (!current || !current.playing) {
            // 暂停了。这一帧的几何还停在「粗档」上（播放时一直用 motion：小于 10 像素的
            // 面直接不投影）。用户按暂停就是想细看，结果看到的是被剔除过的画面——
            // 那是**真的损失**，不是「看不见所以无所谓」。所以暂停后补一帧 settle 全细节，
            // 只补一次，之后的普通重绘会走 settle 档本身。
            if (!settled && current && animRef.current) {
              settled = true
              const target = workerRef.current
              if (target) {
                // 姿态不变，只把 quality 提上去：几何已经在原位，不必再推进时间。
                const pose = currentPose(current, 0)
                target.postMessage({ type: 'pose', angles: pose.angles, offsets: pose.offsets, quality: 'settle' })
              }
            }
            last = now
            return
          }
          settled = false
          const dt = last ? Math.min(0.05, (now - last) / 1000) : 0
          last = now
          const target = workerRef.current
          if (target) {
            if (poseBusyAtRef.current && now - poseBusyAtRef.current < 500) return
            const pose = currentPose(current, dt)
            poseBusyAtRef.current = now || Date.now()
            target.postMessage({ type: 'pose', angles: pose.angles, offsets: pose.offsets, quality: 'motion' })
            return
          }
          // 没有 Worker（退回主线程）：退化成「不转」，但至少视角还能拖。
        }
        animRafRef.current = window.requestAnimationFrame(step)
        return () => {
          stop = true
          if (animRafRef.current) window.cancelAnimationFrame(animRafRef.current)
          animRafRef.current = 0
          const target = workerRef.current
          // 关掉动画时把几何转回静止姿态，别停在半路上。
          if (target) target.postMessage({ type: 'stop' })
        }
      }, [animation, workerGen])

      React.useEffect(() => {
        draw()
      }, [draw])

      React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return undefined
        let observer
        try {
          observer = new ResizeObserver(() => {
            sizeRef.current = null
            schedule()
          })
          observer.observe(canvas)
        } catch {
          observer = null
        }
        return () => {
          if (observer) observer.disconnect()
        }
      }, [schedule, workerGen])

      React.useEffect(() => {
        schedule()
      }, [camera, zoom, hover, schedule])

      React.useEffect(
        () => () => {
          if (rafRef.current) window.cancelAnimationFrame(rafRef.current)
          rafRef.current = 0
          if (probeRafRef.current) window.cancelAnimationFrame(probeRafRef.current)
          probeRafRef.current = 0
        },
        [],
      )

      React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          onZoom(clamp(viewRef.current.zoom * (event.deltaY < 0 ? 1.12 : 0.9), 0.4, 3))
        }
        const target = canvas.parentElement || canvas
        target.addEventListener('wheel', onWheel, { passive: false })
        return () => target.removeEventListener('wheel', onWheel)
      }, [onZoom, workerGen])

      const onPointerDown = (event) => {
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
          /* ignore */
        }
        dragRef.current = { x: event.clientX, y: event.clientY, moved: false }
      }

      const onPointerMove = (event) => {
        const drag = dragRef.current
        if (drag) {
          const dx = event.clientX - drag.x
          const dy = event.clientY - drag.y
          if (Math.abs(dx) + Math.abs(dy) > 1) drag.moved = true
          drag.x = event.clientX
          drag.y = event.clientY
          viewRef.current.camera = {
            // 左右拖动跟手：往右拖，模型跟着往右转（相机反向绕）。
            yaw: viewRef.current.camera.yaw - dx * 0.45,
            pitch: clamp(viewRef.current.camera.pitch + dy * 0.45, -89, 89),
          }
          schedule()
          return
        }
        const rect = event.currentTarget.getBoundingClientRect()
        const x = event.clientX - rect.left
        const y = event.clientY - rect.top
        const worker = workerRef.current
        if (worker) {
          probeCoordsRef.current = { x, y }
          if (!probeRafRef.current) {
            probeRafRef.current = window.requestAnimationFrame(() => {
              probeRafRef.current = 0
              const w = workerRef.current
              const coords = probeCoordsRef.current
              if (w && coords) w.postMessage({ type: 'probe', x: coords.x, y: coords.y })
            })
          }
          return
        }
        const frame = frameRef.current
        if (!frame) return
        const hit = hitAt(frame, x, y)
        if (hit !== viewRef.current.hover) {
          viewRef.current.hover = hit
          schedule()
          onHover(hit)
        }
      }

      const onPointerUp = (event) => {
        const drag = dragRef.current
        dragRef.current = null
        try {
          event.currentTarget.releasePointerCapture(event.pointerId)
        } catch {
          /* ignore */
        }
        if (drag && drag.moved) {
          onCamera(viewRef.current.camera)
          // 松手补一帧全细节（拖动时是粗档）。
          schedule()
          return
        }
        // 没拖动就是一次点击 = 选中/取消选中。
        //
        // 为什么点选要单独做：在这之前画板只有「悬停」——鼠标移开就没了，
        // 所以「我点中的部件」这个说法在代码里根本不存在。而用户要的正是它：
        // 点一下留住那一件，模型才知道「把这件改小」指的是哪一件。
        //
        // 拾取复用 hover 那一路的实现（Worker 里是 hitAt，主线程也是），
        // 不另写一套——两套拾取迟早会对不上，而「我看的和它算的不是一件」是最难查的 bug。
        if (!onPick) return
        const rect = event.currentTarget.getBoundingClientRect()
        const x = event.clientX - rect.left
        const y = event.clientY - rect.top
        const frame = frameRef.current
        const part = frame ? hitAt(frame, x, y) : -1
        onPick(part)
      }

      const onPointerLeave = () => {
        if (dragRef.current) return
        const worker = workerRef.current
        if (worker) {
          worker.postMessage({ type: 'leave' })
          return
        }
        if (viewRef.current.hover !== -1) {
          viewRef.current.hover = -1
          schedule()
          onHover(-1)
        }
      }

      return h(
        'div',
        {
          className: 'draftb-layers',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel: onPointerUp,
          onPointerLeave,
          onDoubleClick: () => {
            onCamera(null)
            onZoom(1)
          },
        },
        h('canvas', { key: 'base-' + workerGen, ref: canvasRef, className: 'draftb-canvas draftb-base' }),
        h('canvas', { key: 'hover-' + workerGen, ref: overlayRef, className: 'draftb-canvas draftb-hover' }),
      )
    }

    // ------------------------------------------------------------------
    // 历史版本（只读回看）：每版都落成 history/rev-N.json，按版本号取一次就永久缓存
    // ------------------------------------------------------------------
    const boardCache = new Map()

    async function loadRevision(boardKey, rev) {
      const key = typeof boardKey === 'string' ? boardKey : ''
      const cacheKey = `${key}:${rev}`
      const cached = boardCache.get(cacheKey)
      if (cached) return cached
      const query = key ? `board=${encodeURIComponent(key)}&rev=${rev}` : `rev=${rev}`
      const response = await fetch(`/api/freecad-draft/board?${query}`, { cache: 'no-store', credentials: 'same-origin' })
      if (!response.ok) throw new Error(`rev ${rev} 读不到`)
      const board = await response.json()
      boardCache.set(cacheKey, board)
      return board
    }

    function averageOf(parts) {
      if (!parts || !parts.length) return 0
      let total = 0
      for (const part of parts) total += Number(part.confidence) || 0
      return total / parts.length
    }

    // ------------------------------------------------------------------
    // 开合状态：窗口和按钮共用一个极小的外部 store（不依赖任何 tab 服务）
    // ------------------------------------------------------------------
    const ui = { open: false, wide: false, listeners: new Set() }

    function setUi(patch) {
      Object.assign(ui, patch)
      const snapshot = { open: ui.open, wide: ui.wide }
      for (const listener of ui.listeners) {
        try {
          listener(snapshot)
        } catch {
          /* ignore */
        }
      }
    }

    function useUi() {
      const [value, setValue] = React.useState({ open: ui.open, wide: ui.wide })
      React.useEffect(() => {
        const listener = (next) => setValue(next)
        ui.listeners.add(listener)
        setValue({ open: ui.open, wide: ui.wide })
        return () => {
          ui.listeners.delete(listener)
        }
      }, [])
      return value
    }

    // ------------------------------------------------------------------
    // 右栏画板
    // ------------------------------------------------------------------
    // 分层过滤：记忆在本机，四层各自能关。
    const ROLE_FILTER_KEY = 'dsh-freecad-draft.hiddenRoles'
    const ROLE_COLOR = { shell: '#94a3b8', fix: '#64748b', drive: '#2563eb', act: '#ea580c' }

    function readRoleFilter() {
      try {
        const raw = window.localStorage.getItem(ROLE_FILTER_KEY)
        if (!raw) return {}
        const parsed = JSON.parse(raw)
        const out = {}
        if (parsed && typeof parsed === 'object') {
          // 存的是 hideRoles 认的那套键：整层 'drive'、分类 'drive:gear'、单件 'p42'。
          // 只收字符串，别把 localStorage 里手改出来的对象喂进渲染管线。
          for (const [key, value] of Object.entries(parsed)) {
            if (value && typeof key === 'string' && key) out[key] = true
          }
        }
        return out
      } catch {
        return {}
      }
    }

    function writeRoleFilter(value) {
      try {
        window.localStorage.setItem(ROLE_FILTER_KEY, JSON.stringify(value))
      } catch {
        /* ignore */
      }
    }

    /**
     * 显示模式：原理 / 真实。
     *
     * 这不是「画质」开关，是**同一张图的两种说法**：
     *   原理 —— 螺钉是杆+头+内六角，面少，一百多颗也不卡；
     *   真实 —— 杆上真的旋出螺纹、螺母孔里真有内螺纹，面数是原理的三四倍。
     * 它只改几何细节，不改尺寸、位置、装配关系和干涉判定栏——所以随时可以来回切，
     * 不会因为切了一下就发现「装不上了」。
     *
     * 存在本机而不是存进板子：这是**看图的偏好**，不是设计内容。
     * 存进板子的话，两个人看同一块草稿会互相改掉对方的视图。
     */
    const DETAIL_KEY = 'dsh-freecad-draft.detail'
    const DETAIL_MODES = [
      { key: 'principle', label: '原理', title: '画原理：螺钉是杆+头+内六角。面少、一百多颗也不卡。' },
      { key: 'real', label: '真实', title: '画真的：杆上真的旋出螺纹。面数是原理的三四倍，件多会明显变慢。' },
    ]

    function readDetail() {
      try {
        const raw = window.localStorage.getItem(DETAIL_KEY)
        return raw === 'real' ? 'real' : 'principle'
      } catch {
        return 'principle'
      }
    }

    function writeDetail(value) {
      try {
        window.localStorage.setItem(DETAIL_KEY, value === 'real' ? 'real' : 'principle')
      } catch {
        /* ignore */
      }
    }

    /**
     * 复制一段文字到剪贴板。
     *
     * 为什么不能只写 `navigator.clipboard.writeText`：那个 API 有两个前提——
     * **安全上下文**（https 或 localhost）和**用户手势**。DSH 的右栏未必是 https，
     * 而且在 `await` 之后手势就过期了。只写这一条的话，在某些环境里点一下毫无反应，
     * 没有任何提示，用户只会以为按钮坏了。
     *
     * 所以退到 `execCommand('copy')`：老、丑，但几乎哪儿都能用。
     * 两条都失败就把文字**选中**显示出来，让用户自己 Ctrl+C —— 复制不成至少能把东西拿走。
     *
     * 返回 'clipboard' | 'exec' | false，调用方据此决定要不要换提示语。
     */
    async function copyText(text) {
      const value = String(text == null ? '' : text)
      if (!value) return false
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return 'clipboard'
        }
      } catch {
        /* 落到下面的老办法 */
      }
      try {
        const area = document.createElement('textarea')
        area.value = value
        // 必须在文档里、且不能在滚动视野外被浏览器忽略：用 fixed + 透明，而不是 display:none。
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.top = '0'
        area.style.left = '0'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        area.setSelectionRange(0, value.length)
        const ok = document.execCommand && document.execCommand('copy')
        document.body.removeChild(area)
        if (ok) return 'exec'
      } catch {
        /* ignore */
      }
      return false
    }

    /**
     * 计划面板：这块板**应当做到什么**、断在哪、怎么试、改完差在哪。
     *
     * 这是 R5 的正题。之前右栏画的全部是「板上已经有什么」——件数、平均置信度、
     * 接了几个端口。那些数在「一个根本没建出来的机构」上照样漂亮：
     * 实测三轴铣床板驱动 Y 电机，丝杠转、鞍座不动，摘要那边已经报了断点，
     * 而右栏一片正常。**两条信息源，一个深一个浅，久了必然互相打脸。**
     *
     * 现在两边读的是 Host 侧同一个 `scheduleOf()`：面板显示的就是摘要里那一行。
     *
     * 这个组件**只负责画**。说什么话、什么时候说「缺东西」、判不出来时印什么，
     * 全在 core 的 `planView()` 里——那份判断跑在 Node 测试里，不用开浏览器就能验。
     * 在这里重写一份判断，就等于又造了第二个信息源。
     */
    function PlanPanel(props) {
      const state = props.state || {}
      const [more, setMore] = React.useState(false)
      const view = planView(state)

      // 没登记设计意图：明说「还没说要做什么」，而不是画一片空白让人以为没毛病。
      if (view.empty) {
        return h('div', { className: 'draftb-plan' }, h('div', { className: 'draftb-planempty' }, view.empty))
      }

      const rows = view.rows.map((row) => {
        // 结清率画成一条细线：分母是交付等级要求的义务，不是件数。
        if (row.bar) {
          return h(
            'div',
            { className: 'draftb-bar', key: row.key },
            h('span', { className: 'draftb-plankey' }, row.label),
            h(
              'div',
              { className: 'draftb-bartrack' },
              h('div', {
                className: 'draftb-barfill',
                style: { width: Math.round(row.bar.ratio * 100) + '%' },
                'data-full': row.bar.ratio >= 1 ? '1' : '0',
              }),
            ),
            h('span', { className: 'draftb-barnum' }, row.bar.done + '/' + row.bar.total),
          )
        }
        if (row.hint) return h('div', { className: 'draftb-planhint', key: row.key }, row.text)
        return h(
          'div',
          { className: 'draftb-planrow', key: row.key },
          h('span', { className: 'draftb-plankey' }, row.label),
          h('span', { className: 'draftb-planval', 'data-tone': row.tone || '' }, row.text),
        )
      })

      const moreLabel = view.more
        ? '设计状态（认可 ' + view.more.approved + ' · 分区 ' + view.more.modules + ' · 接口 ' + view.more.ports + ' · 关系 ' + view.more.relations + '）'
        : ''
      const detail = []
      for (let i = 0; i < view.detail.length; i += 1) {
        const item = view.detail[i]
        if (item.kind === 'head') {
          detail.push(h('h6', { key: 'h' + i }, item.text))
          continue
        }
        detail.push(
          h(
            'div',
            { className: 'draftb-planitem', key: 'i' + i },
            item.tag ? h('span', { className: 'draftb-tag', 'data-tone': item.tone || '' }, item.tag) : null,
            h('span', null, item.text),
            item.note ? h('span', { className: 'draftb-tag' }, item.note) : null,
          ),
        )
      }

      return h(
        'div',
        { className: 'draftb-plan', key: 'plan' },
        rows,
        view.more
          ? h(
              'div',
              { className: 'draftb-planrow', key: 'more' },
              h('span', { className: 'draftb-plankey' }),
              h(
                'button',
                {
                  type: 'button',
                  className: 'draftb-toggle',
                  'data-on': more ? '1' : '0',
                  style: { fontSize: '10px', padding: '0 6px' },
                  title: '看设计状态：谁说的、分了哪些块、接口接了几个、关系分哪几类',
                  onClick: () => setMore((value) => !value),
                },
                more ? '收起设计状态' : moreLabel,
              ),
            )
          : null,
        more && detail.length ? h('div', { className: 'draftb-planmore', key: 'detail' }, detail) : null,
      )
    }


    function BoardPanel(props) {
      const onClose = props && props.onClose ? props.onClose : () => {}
      // 收在右栏 tab 里时没有「放大/缩小」这回事：栏本身就能拖宽、能拆。
      const inTab = !!(props && props.inTab)
      const shell = useUi()
      const wide = shell.wide
      const state = useBoard()
      const [view, setView] = React.useState('iso')
      const [camera, setCamera] = React.useState(null)
      const [zoom, setZoom] = React.useState(1)
      const [explode, setExplode] = React.useState(false)
      // 分层显示：按 壳/固定/传动/执行 隐藏某一层，选择记在本机。
      const [hiddenRoles, setHiddenRoles] = React.useState(() => readRoleFilter())
      // 显示模式：原理 / 真实。同样记在本机（这是看图的偏好，不是设计内容）。
      const [detail, setDetail] = React.useState(() => readDetail())
      React.useEffect(() => {
        writeDetail(detail)
      }, [detail])
      const [hover, setHover] = React.useState(-1)
      // 点选：用户点中的那几件（存 id）。和悬停不同，悬停移开就没了，点选要留住。
      //
      // 为什么存 id 而不是下标：板每提交一版都会重新编号，下标会漂；
      // 而用户说的是「这件」，跨版本指的仍是同一件东西。
      const [picked, setPicked] = React.useState([])
      const [scrub, setScrub] = React.useState(0)
      const [past, setPast] = React.useState(null)
      const [pastError, setPastError] = React.useState('')
      const boardRef = React.useRef('')
      const pickedRef = React.useRef(false)
      const revisionRef = React.useRef('')
      // 动画对象只建一次（每次重建都要跑 3 秒的仿真），暂停/变速靠改它的字段。
      // animTick 只是个「挤一下重渲染」的开关，让按钮上的字跟着变。
      const [animTick, setAnimTick] = React.useState(0)
      const animRef = React.useRef(null)
      // 执行机构的固定阻力系数（N·m）和电机功率（W）。
      // 默认 0.6 N·m 是「刀片切竹子」的量级，和 core 里的默认值一致。
      const [animLoad, setAnimLoad] = React.useState(0.6)
      const [animPower, setAnimPower] = React.useState(0)
      // 草稿列表：null = 自动（有两块以上就展开），true/false = 用户自己点过。
      // 默认展开是有意的——用户报的就是「怎么只看得到最近一个，看不到全部草稿」，
      // 藏在一个要再点一下的折叠里等于没解决。一块板时当然没什么可列的，就收起。
      const [boardsOpen, setBoardsOpen] = React.useState(null)
      // 删草稿要先问一句：这是不可撤销的，而且「删板子」听上去像「删对话」，得说清。
      const [pendingRemove, setPendingRemove] = React.useState(null)
      const [removeNote, setRemoveNote] = React.useState('')
      // 「复制路径」的即时反馈。三种结果：成功了（复制到剪贴板）、成功了但走了老办法、
      // 两条路都失败（那就把路径露出来让用户自己选）。null = 还没点过。
      const [pathNote, setPathNote] = React.useState(null)
      const pathNoteTimer = React.useRef(0)
      const showPathNote = React.useCallback((note) => {
        setPathNote(note)
        // 提示是「一次性回执」，不是状态：3 秒后自己消失，否则它会永远挂在那儿
        // 变成第二个按钮，用户下次还得先关掉它。
        //
        // 定时器优先用全局的那个：`window.setTimeout` 在真实浏览器里当然有，
        // 但这个文件也跑在几个精简的宿主壳里（测试、预览沙箱），那里可能只给了全局的。
        // 为这个去要求宿主补一个 window.setTimeout 不值得——两种写法在浏览器里完全等价。
        const setTimer = typeof window !== 'undefined' && typeof window.setTimeout === 'function'
          ? window.setTimeout.bind(window)
          : setTimeout
        const clearTimer = typeof window !== 'undefined' && typeof window.clearTimeout === 'function'
          ? window.clearTimeout.bind(window)
          : clearTimeout
        if (pathNoteTimer.current) clearTimer(pathNoteTimer.current)
        pathNoteTimer.current = setTimer(() => setPathNote(null), 3200)
      }, [])
      React.useEffect(
        () => () => {
          if (!pathNoteTimer.current) return
          const clearTimer = typeof window !== 'undefined' && typeof window.clearTimeout === 'function'
            ? window.clearTimeout.bind(window)
            : clearTimeout
          clearTimer(pathNoteTimer.current)
        },
        [],
      )

      const requestRemove = (entry) => {
        setRemoveNote('')
        setPendingRemove(entry)
      }

      const openSession = (entry) => {
        const sessionId = entry && entry.sessionId
        if (!sessionId) {
          setRemoveNote('这块板没记下对话，跳不过去')
          return
        }
        // 会话可能已经被归档/删了：跳不过去就明说，别点了没反应。
        try {
          if (typeof props.onOpenSession === 'function') props.onOpenSession(sessionId)
          else throw new Error('这个位置不支持跳到对话')
        } catch (error) {
          setRemoveNote(error instanceof Error ? error.message : String(error))
        }
      }

      React.useEffect(() => {
        const board = state.board || ''
        if (board !== boardRef.current) {
          boardRef.current = board
          pickedRef.current = false
          setPicked([])
        }
        const rev = Number(state.rev) || 0
        const stamp = `${board}:${rev}`
        if (stamp === revisionRef.current) return
        revisionRef.current = stamp
        if (!pickedRef.current) setView(state.view || 'iso')
        setHover(-1)
        setScrub(0)
      }, [state.board, state.rev, state.view])

      React.useEffect(() => {
        if (!scrub) {
          setPast(null)
          setPastError('')
          return undefined
        }
        let alive = true
        setPastError('')
        loadRevision(state.board || '', scrub)
          .then((board) => {
            if (alive) setPast(board)
          })
          .catch((error) => {
            if (alive) setPastError(error instanceof Error ? error.message : String(error))
          })
        return () => {
          alive = false
        }
      }, [scrub, state.board, state.rev])

      const shown = React.useMemo(
        () =>
          scrub && past
            ? past
            : { parts: Array.isArray(state.parts) ? state.parts : [], links: state.links || [], level: state.level },
        [scrub, past, state.parts, state.links, state.level],
      )
      const shownRev = scrub || Number(state.rev) || 0
      const revs = Array.isArray(state.revs) ? state.revs : []
      // 所有对话的草稿（Host 每块板一行摘要），列表拿它换板看、删板、跳对话。
      const boards = Array.isArray(state.boards) ? state.boards : []
      const currentBoard = boards.find((entry) => entry.key === state.board) || boards[0] || null
      // 这块板在磁盘上的目录。Host 侧 boardState 给的，没落盘时是空。
      // 用 current.json 那一级（而不是 current.json 本身）：用户要的多半是「打开这个文件夹」，
      // 想看文件的话文件夹里就是。
      const boardDir = (state.paths && typeof state.paths.dir === 'string' && state.paths.dir) || ''
      const canOpenSession = typeof props.onOpenSession === 'function'
      // 两块以上默认就把列表铺开；只有一块时收着，省下窄栏的空间。
      const listOpen = boardsOpen === null ? boards.length > 1 : !!boardsOpen
      const stepIndex = scrub ? Math.max(0, revs.findIndex((entry) => entry.rev === scrub)) : 0
      const older = scrub ? revs[stepIndex + 1] : revs[1]
      const newer = scrub ? (stepIndex <= 1 ? null : revs[stepIndex - 1]) : null

      const drawSource = React.useMemo(() => {
        const parts = Array.isArray(shown.parts) ? shown.parts : []
        const prepared = explode
          ? parts.map((part) => ({
              ...part,
              at: Array.isArray(part.at) ? part.at.map((value) => value * 1.25) : part.at,
            }))
          : parts
        // 显示模式：整块板按当前档位重画。零件自己写了 detail 就以零件为准，
        // 没写的跟着右栏这个开关走——layer 优于零件、零件优于默认。
        const detailed =
          detail === 'real' || prepared.some((part) => part.detail === 'real')
            ? prepared.map((part) => (part.detail ? part : { ...part, detail }))
            : prepared
        // 分层/分类/单件的隐藏：只打标记不删零件，下标不变，图例和悬停还能对上。
        // 这里曾经漏掉这一步——芯片会变色、状态也存进了 localStorage，唯独画布不变，
        // 整个「分类隐藏」看着就是个摆设。文件预览那份反而写了，两份实现要一起改。
        const flagged =
          hiddenRoles && Object.keys(hiddenRoles).length
            ? hideRoles(detailed, Object.keys(hiddenRoles))
            : detailed
        return { parts: flagged, links: shown.links || [] }
      }, [shown, explode, hiddenRoles, detail])

      const jointSummary = React.useMemo(() => {
        try {
          const visibleParts = (drawSource.parts || []).filter((part) => !(part && part.hidden))
          const rep = linkReport({ parts: visibleParts, links: drawSource.links || [] })
          return { links: rep.links.length, open: rep.open.length }
        } catch {
          return { links: 0, open: 0 }
        }
      }, [drawSource])
      const compiled = null

      // ---- 上报「用户在看什么」 ------------------------------------------
      //
      // 放在 `shown` 之后：依赖数组在**渲染期**求值，写在前面对 `shown` 就是
      // 一时区死锁（TDZ），而这个文件跑在浏览器里，报错只会表现成「面板白屏」。
      //
      // 依赖里刻意带上了 hiddenRoles / picked / view / explode：
      // 用户点一下「藏掉传动层」、点中一件、拧一下视角，模型下一轮就该知道。
      // 这正是用户原话里点名的两件事（隐藏/显示的分类、点中的部件）。
      //
      // 用 ref 兜住 reportGaze：它每次渲染都是新函数，进依赖会让效应无限重跑。
      const gazeRef = React.useRef(reportGaze)
      gazeRef.current = reportGaze
      // 心跳单独存一份：它绕开 `reportGaze` 的去重（见 gazeHeartbeat 那段注释）。
      const beatRef = React.useRef(gazeHeartbeat)
      beatRef.current = gazeHeartbeat
      React.useEffect(() => {
        // 面板**没显示**就不报。
        //
        // 判据必须看「这个面板是不是真的挂在用户面前」，不能看浮窗那个开关：
        // `ui.open` 只管浮窗，而右栏标签页模式（`inTab`）下它被显式置成 false
        // （见 attachSidebar：右栏接手后要把浮窗收掉）。**画板平时就住在标签页里**，
        // 所以第一版写 `if (!ui.open) return` 的后果是：真实使用时一次都不上报，
        // 而 14 条测试全绿——它们都是在测 reportGaze 本身，从没经过面板。
        //
        // 现在两个座位都算「在用户面前」：浮窗开着，或者这个实例本身就是标签页正文。
        const showing = ui.open || inTab
        if (!showing) return
        if (state.loading) return
        const ids = []
        const list = Array.isArray(shown.parts) ? shown.parts : []
        for (const id of picked) {
          // 选中的件可能已经被删了（改了一版）：报上去会让模型指着一件不存在的件。
          // 只在它还在板上时才报。
          if (list.some((part) => part && part.id === id)) ids.push(id)
        }
        gazeRef.current({ view, explode, hidden: Object.keys(hiddenRoles), picked: ids })
      }, [state.loading, state.rev, state.board, view, explode, hiddenRoles, picked, shown.parts, inTab, ui.open])

      // 心跳：面板在用户面前时，定期把**当前**状态重发一次。
      //
      // 上面那个 effect 只在状态**变了**才跑，于是「打开面板、盯着看、什么都不动」
      // 这个最常见的用法里一次都不会上报——Host 那份 120 秒后就判过期，
      // 用户再发消息时模型退回「不知道」。真机上就是这样坏的（session-e68a5844，
      // 第二条消息距上次上报 362 秒，整段 gaze 上下文消失）。
      //
      // 分开一个 effect 是有意的：心跳不能靠改依赖来触发（那会把
      // 「状态没变」这件事本身变成一次重渲染），只能靠定时器。
      // 面板不在用户面前就停表——看不见的面板不该维持「他在看」这个断言。
      React.useEffect(() => {
        if (!(ui.open || inTab)) return undefined
        if (typeof setInterval !== 'function') return undefined
        const timer = setInterval(() => beatRef.current(), GAZE_HEARTBEAT_MS)
        return () => clearInterval(timer)
      }, [ui.open, inTab])

      const cameraValue = camera || cameraOf(view)
      const isEmpty = !shown.parts || shown.parts.length === 0

      // 分类筛选：一层里可能同时有齿轮、带轮、轴承，想单看啮合就得能按形状切。
      // 用 shown.parts（已按「分离」处理过）算，芯片上的件数才和画面上的一致。
      const classes = React.useMemo(() => (shown.parts ? partClasses(shown.parts) : []), [shown.parts])
      const classTotal = classes.reduce((sum, entry) => sum + entry.groups.length, 0)
      const [classesOpen, setClassesOpen] = React.useState(false)

      // ---- 动画 ----------------------------------------------------------
      // 换板/换版本/换阻力才重建动画（重建要跑一次仿真，几十毫秒，别每帧都跑）。
      // 播放/暂停/变速只改对象上的字段，不重建。
      //
      // 阻力和功率是「执行机构设定固定阻力系数」那一项：同一个模型，
      // 阻力调大稳态就降、调够大就堵转。之前这两个值只有 draft_animate 工具能传，
      // 右栏没有入口——用户看不到「改这个数，机器就转不动了」这件事。
      const anim = React.useMemo(() => {
        if (isEmpty || !drawSource.parts || !drawSource.parts.length) return null
        try {
          const built = createAnimation(drawSource, {
            duration: 2,
            load: animLoad,
            ...(animPower ? { power: animPower } : {}),
          })
          const sim = built.sim
          // 会转的不算全部：齿条不转但在走。只看 omega.size 的话，
          // 一块「齿轮 + 齿条」的板会被判成「没什么可动的」，按钮直接置灰。
          const playable = built.omega.size > 0 || (built.slides && built.slides.size > 0)
          return Object.assign(built, {
            playable,
            motorLabel: sim.motor ? sim.motor.label : '',
            moving: built.omega.size + (built.slides ? built.slides.size : 0),
            still: sim.unreached.length,
            playing: false,
            // 稳态和堵转直接放在对象上，按钮的 title 里就能说清楚「现在这份阻力下转多快」。
            rpm: sim.result.rpm,
            stalled: sim.result.stalled,
            settle: sim.result.settleSeed,
            // 转速跨度：倍率下拉的提示要用它说明「为什么顾不了一头」。
            spread: speedSpreadOf(built),
            // 播放倍率的默认值由展示层决定，核心库只给建议值。
            //
            // 不在 createAnimation 里直接设成 autoSpeed：advance 的 speed 是
            // **仿真时间倍率**，测试和离线逐帧都按 speed=1 推理时间。核心库替 UI
            // 定了播放速度，那些调用方就会莫名其妙加速（实测两个测试因此挂掉）。
            speed: built.autoSpeed,
          })
        } catch {
          return null
        }
      }, [drawSource, isEmpty, animLoad, animPower])
      animRef.current = anim
      // animTick 只是让按钮重渲染；真正的状态在 anim 上。
      void animTick

      const level = scrub ? (past ? past.level : state.level) : state.level
      const levelLabel = LEVEL_LABEL[level] || ''
      const jointTotal = jointSummary.links + jointSummary.open
      const meta = []
      if (!isEmpty) {
        meta.push(`${shown.parts.length} 件`)
        meta.push(`平均 ${pct(averageOf(shown.parts))}`)
        if (jointTotal) meta.push(`接 ${jointSummary.links}`)
        if (jointSummary.open) meta.push(`未接 ${jointSummary.open}`)
        if (state.mechs) meta.push(`传动 ${state.mechs}`)
      }

      return h(
        'div',
        { className: 'draftb-root' },
        h('style', { key: 'css' }, CSS),
        h(
          'div',
          { className: 'draftb-head', key: 'head' },
          h('span', { className: 'draftb-title' }, state.title || '未命名草稿'),
          shownRev ? h('span', { className: 'draftb-pill' }, `rev ${shownRev}`) : null,
          levelLabel ? h('span', { className: 'draftb-pill', 'data-lvl': String(level) }, levelLabel) : null,
          h('span', { className: 'draftb-sub' }, isEmpty ? '等待第一版' : ago(state.updatedAt)),
          h('span', { className: 'draftb-spacer' }),
          revs.length > 1
            ? h(
                'div',
                { className: 'draftb-step', title: '逐版回看（只读）：看它是怎么一步步具体起来的' },
                h(
                  'button',
                  { type: 'button', disabled: !older, onClick: () => older && setScrub(older.rev), 'aria-label': '更早一版' },
                  '‹',
                ),
                h('span', null, `${stepIndex + 1}/${revs.length}`),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: !scrub,
                    onClick: () => setScrub(newer ? newer.rev : 0),
                    'aria-label': '更新一版',
                  },
                  '›',
                ),
              )
            : null,
          inTab
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  className: 'draftb-iconbtn',
                  title: wide ? '缩小' : '放大',
                  onClick: () => setUi({ wide: !wide }),
                },
                wide ? '◱' : '◰',
              ),
          h(
            'button',
            {
              type: 'button',
              className: 'draftb-iconbtn',
              title: inTab ? '关掉这个标签页' : '收起 freecad 草稿',
              onClick: onClose,
            },
            '×',
          ),
        ),
        boards.length
          ? h(
              'div',
              { className: 'draftb-boards', key: 'boards' },
              h('span', { className: 'draftb-sub' }, '对话草稿'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'draftb-picker',
                  title: listOpen ? '收起草稿列表' : `本机共 ${boards.length} 块草稿，点开挑一块`,
                  onClick: () => setBoardsOpen(!listOpen),
                },
                h('span', { className: 'draftb-pickerlabel' }, currentBoard ? boardLabel(currentBoard) : '挑一块草稿'),
                h('span', { className: 'draftb-pickerarrow' }, listOpen ? '▴' : `▾ ${boards.length}`),
              ),
              store.pinned
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'draftb-toggle',
                      title: '回到跟着最新一版走',
                      onClick: () => selectBoard(''),
                    },
                    '跟随',
                  )
                : null,
            )
          : null,
        // 全部草稿列表：下拉框只能选，删不掉也找不回对话，所以改成一张能展开的列表。
        listOpen && boards.length
          ? h(
              'div',
              { className: 'draftb-boardlist', key: 'boardlist' },
              boards.map((entry) => {
                const active = entry.key === state.board
                return h(
                  'div',
                  { className: 'draftb-brow', key: entry.key, 'data-on': active ? '1' : '0' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'draftb-bmain',
                      title: `${entry.key}\n点一下就看这一块`,
                      onClick: () => {
                        selectBoard(entry.key)
                        setBoardsOpen(false)
                      },
                    },
                    h('span', { className: 'draftb-bname' }, entry.conversation || entry.title || '未命名草稿'),
                    h(
                      'span',
                      { className: 'draftb-bmeta' },
                      [
                        entry.title && entry.conversation !== entry.title ? entry.title : '',
                        entry.count ? `${entry.count} 件` : '',
                        entry.rev ? `rev ${entry.rev}` : '',
                        entry.updatedAt ? ago(entry.updatedAt) : '',
                        contributorNames(entry),
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    ),
                  ),
                  // 定位到对话：板子是哪个对话画的，就跳到那个对话去。
                  // 会话 id 不是凭空的（Host 从 board.sessionId 带过来），跳不过去就明说。
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'draftb-bact',
                      title: entry.sessionId ? '跳到画这块草稿的那个对话' : '这块板没记下对话，跳不过去',
                      disabled: !entry.sessionId || !canOpenSession,
                      onClick: () => openSession(entry),
                    },
                    '对话',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'draftb-bact draftb-bdanger',
                      title: '删掉这块草稿（当前版和历史版本都删，聊天记录不动）',
                      onClick: () => requestRemove(entry),
                    },
                    '删',
                  ),
                )
              }),
            )
          : null,
        h(
          'div',
          { className: 'draftb-tools', key: 'tools' },
          h(
            'div',
            { className: 'draftb-seg' },
            VIEW_LABELS.map(([id, label]) =>
              h(
                'button',
                {
                  key: id,
                  type: 'button',
                  'data-on': view === id ? '1' : '0',
                  onClick: () => {
                    pickedRef.current = true
                    setCamera(null)
                    setView(id)
                  },
                },
                label,
              ),
            ),
          ),
          h('span', { className: 'draftb-spacer' }),
          anim
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'draftb-toggle',
                  'data-on': anim.playing ? '1' : '0',
                  title: anim.playable
                    ? `从「${anim.motorLabel || '动力源'}」出发：会动的 ${anim.moving} 件，带不动的 ${anim.still} 件` +
                      `；阻力 ${animLoad} N·m 下稳态 ${anim.rpm} rpm` +
                      (anim.stalled ? '（堵转：顶不动这份负载）' : '')
                    : '这块板上没认出能转的传动件，画不出动作',
                  disabled: !anim.playable,
                  onClick: () => {
                    // 动画对象是 ref，改了它 React 不会自己重渲染：挤一下 state 让按钮换个样子。
                    anim.playing = !anim.playing
                    setAnimTick((value) => value + 1)
                  },
                },
                anim.playing ? '暂停' : '运转',
              )
            : null,
          anim && anim.playable
            ? h(
                'select',
                {
                  className: 'draftb-toggle',
                  title: (() => {
                    const spread = anim.spread
                    if (!spread) return '播放速度（仿真时间的倍率）'
                    const auto = `默认 ${anim.autoSpeed}× 是让最快的件每帧转 ${spread.fastestPerFrame > 30 ? '30' : spread.fastestPerFrame.toFixed(1)}° 算出来的`
                    // 跨度超过 10 倍就必须说破：用户会以为「有东西不转」或「有东西在乱闪」。
                    if (spread.ratio >= 10) {
                      return `转速跨度 ${spread.ratio.toFixed(0)}:1（最快 ${spread.fastestPerFrame.toFixed(1)}°/帧，最慢 ${spread.slowestPerFrame.toFixed(2)}°/帧）。`
                        + `${auto}。跨度这么大，一档倍率只能顾一头：调慢看清刀轮，蜗杆就转得快到糊；`
                        + `调快看清蜗杆，刀轮就看着不动。这不是渲染坏了，是这块板本身有 ${spread.ratio.toFixed(0)} 倍速差。`
                    }
                    return `${auto}。`
                  })(),
                  value: anim.speed,
                  onChange: (event) => {
                    anim.speed = Number(event.target.value) || 1
                    setAnimTick((value) => value + 1)
                  },
                },
                // 自动算出来的倍率如果不在固定档位里，得把它自己列出来，
                // 否则 select 的 value 匹配不上任何 option，浏览器会显示成空。
                (ANIM_SPEEDS.includes(anim.speed) ? ANIM_SPEEDS : [...ANIM_SPEEDS, anim.speed].sort((a, b) => a - b))
                  .map((value) => h(
                    'option',
                    { key: value, value },
                    value === anim.autoSpeed ? `${value}× 自动` : `${value}×`,
                  )),
              )
            : null,
          // 执行机构的固定阻力：同一个模型，调大稳态就降、调够大就堵转。
          // 这是「按材质和体积估算重力 / 设定固定阻力系数到速度平稳点」那条需求的入口——
          // 之前只有 draft_animate 能传，右栏看不见也调不了。
          anim && anim.playable
            ? h(
                'select',
                {
                  className: 'draftb-toggle',
                  'data-stalled': anim.stalled ? '1' : '0',
                  title: `执行机构阻力（N·m）。现在稳态 ${anim.rpm} rpm${
                    anim.settle !== null && anim.settle !== undefined ? `，${anim.settle}s 到位` : ''
                  }${anim.stalled ? ' —— 已经堵转，电机顶不动这份负载' : ''}`,
                  value: animLoad,
                  onChange: (event) => setAnimLoad(Number(event.target.value) || 0),
                },
                LOAD_CHOICES.map((value) => h('option', { key: value, value }, `阻 ${value}N·m`)),
              )
            : null,
          anim && anim.playable && anim.stalled
            ? h('span', { className: 'draftb-sub', key: 'stalled', title: '电机给的力矩顶不动这份阻力' }, '堵转')
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'draftb-toggle',
              'data-on': explode ? '1' : '0',
              title: '把零件沿中心拉开，方便看互相关系',
              onClick: () => setExplode((value) => !value),
            },
            '分离',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'draftb-toggle',
              title: '回到默认视角',
              onClick: () => {
                pickedRef.current = true
                setCamera(null)
                setZoom(1)
              },
            },
            '复位',
          ),
          // 一键复制这块草稿的本地路径：贴到资源管理器、终端、或者别的工具里。
          // 没有路径（板子还空着）时按钮禁用而不是藏起来——藏起来用户会以为这功能没有。
          h(
            'button',
            {
              type: 'button',
              className: 'draftb-toggle',
              'data-on': pathNote && pathNote.ok ? '1' : '0',
              disabled: !boardDir,
              title: boardDir
                ? `复制这块草稿的本地路径：${boardDir}`
                : '这块板还没有落盘（先让 agent 画点东西）',
              onClick: async () => {
                const result = await copyText(boardDir)
                if (result === false) {
                  // 两条路都没成：不能只说「失败」，得把路径给人看。
                  showPathNote({ ok: false, text: boardDir })
                  return
                }
                showPathNote({ ok: true, text: boardDir })
              },
            },
            pathNote && pathNote.ok ? '已复制' : '复制路径',
          ),
          pathNote
            ? h(
                'span',
                {
                  className: 'draftb-sub draftb-pathnote',
                  key: 'pnote',
                  title: pathNote.ok ? '已复制到剪贴板' : '浏览器不让复制，路径在下面，手动选一下',
                },
                pathNote.ok ? '草稿目录已复制' : pathNote.text,
              )
            : null,
        ),
        scrub && pastError
          ? h('div', { className: 'draftb-err', key: 'pasterr' }, `历史版本：${pastError}`)
          : null,
        scrub
          ? h(
              'div',
              { className: 'draftb-banner', key: 'banner' },
              h('span', null, `只看 rev ${shownRev}，画板不会跟着新版动`),
              h('button', { type: 'button', onClick: () => setScrub(0) }, '回最新'),
            )
          : null,
        state.error ? h('div', { className: 'draftb-err', key: 'err' }, `画板连不上：${state.error}`) : null,
        // 计划面板放在画布**上方**：它答的是「我这台机器应当做到什么 / 现在断在哪」，
        // 是开工前要看的东西；件数、置信度那些「已经有什么」在下面。
        //
        // 回看历史版本时也照样显示，但用的是**那一版**的状态——
        // 那一版的调度由 /board 路由一起带回来（见 index.js 的注释）。
        // 带不回来（旧文件、算不出）就显示「这一版没登记意图」，
        // 绝不拿最新版的建议顶上去：一块旧板配一条不属于它的建议比空白更坏。
        h(PlanPanel, {
          key: 'plan',
          state: scrub && past ? { schedule: past.schedule || null, design: past.design || null } : state,
        }),
        h(
          'div',
          {
            className: 'draftb-stage',
            key: 'stage',
            // 藏着几件、还剩几件看得见：既是给用户的一眼交代（藏完了怎么画面上没东西），
            // 也是「隐藏到底有没有生效」唯一可观测的地方——画布是 canvas，外面看不见。
            'data-hidden': String(
              drawSource.parts.reduce((count, part) => (part && part.hidden ? count + 1 : count), 0),
            ),
            'data-visible': String(
              drawSource.parts.reduce((count, part) => (part && part.hidden ? count : count + 1), 0),
            ),
          },
          h(
            'div',
            { className: 'draftb-fade', key: `rev-${shownRev}` },
            h(DraftCanvas, {
              compiled,
              source: drawSource,
              camera: cameraValue,
              zoom,
              hover,
              animation: anim,
              onCamera: (next) => {
                if (next === null) return
                setCamera(next)
              },
              onZoom: setZoom,
              onHover: setHover,
              // 点一下选中，点空白取消。
              //
              // 点同一件再点一次 = 取消（不然选中了就再也去不掉，只能点空白——
              // 而空白在密集的装配图上并不好点）。
              onPick: (index) => {
                const part = index >= 0 && shown.parts ? shown.parts[index] : null
                if (!part || !part.id) {
                  setPicked([])
                  return
                }
                setPicked((current) => (current.includes(part.id) ? current.filter((id) => id !== part.id) : [part.id]))
              },
            }),
          ),
          isEmpty
            ? h(
                'div',
                { className: 'draftb-empty' },
                h('b', null, '还没有草稿'),
                h('span', null, '让模型描述一下它想象的形状——说「齿轮」「带传动」，外形会自己长出来'),
              )
            : null,
          !isEmpty && meta.length
            ? h(
                'div',
                {
                  className: 'draftb-sub',
                  style: { position: 'absolute', left: 12, bottom: 8, pointerEvents: 'none' },
                },
                meta.join(' · '),
              )
            : null,
          !isEmpty && hover >= 0 && shown.parts && shown.parts[hover]
            ? h(
                'div',
                { className: 'draftb-caption', key: 'caption' },
                h('b', null, shown.parts[hover].label || shown.parts[hover].id),
                ` · ${shapeText(shown.parts[hover])}`,
                shown.parts[hover].desc ? ` · ${shown.parts[hover].desc}` : '',
              )
            : null,
        ),
        !isEmpty && shown.parts
          ? h(
              'div',
              { className: 'draftb-roles', key: 'roles' },
              (() => {
                const counts = roleCounts(shown.parts)
                const chips = ROLE_KEYS.filter((key) => counts[key] > 0).map((key) => {
                  const hidden = !!hiddenRoles[key]
                  // 整层藏了，但层里还有被单独藏起来的分类时，芯片上加个点数提示，
                  // 否则用户点回来发现「这层还是没全回来」，会以为是坏了。
                  const partHidden = classes
                    .filter((entry) => entry.role === key)
                    .reduce((sum, entry) => sum + entry.groups.filter((group) => hiddenRoles[group.key]).length, 0)
                  return h(
                    'button',
                    {
                      key,
                      type: 'button',
                      className: 'draftb-chip draftb-role',
                      'data-on': hidden ? '0' : '1',
                      title: `${ROLES[key].hint} · 点一下${hidden ? '显示' : '隐藏'}这一层`,
                      onClick: () => {
                        const next = { ...hiddenRoles }
                        if (hidden) {
                          delete next[key]
                          // 取消整层隐藏时，顺手把这层下被单独藏掉的分类也放开：
                          // 「点一下这层」的预期是整层回来，不是回来一半。
                          for (const entry of classes) {
                            if (entry.role !== key) continue
                            for (const group of entry.groups) delete next[group.key]
                          }
                        } else {
                          next[key] = true
                        }
                        setHiddenRoles(next)
                        writeRoleFilter(next)
                      },
                    },
                    h('span', { className: 'draftb-dot', style: { background: ROLE_COLOR[key] } }),
                    ROLES[key].label,
                    h('span', { style: { opacity: 0.6 } }, String(counts[key])),
                    partHidden ? h('span', { className: 'draftb-sub' }, `-${partHidden}`) : null,
                  )
                })
                // 「全部」和「只剩这层」两个快捷动作：都在筛选面板里，不用去记忆快捷键。
                const allHidden = ROLE_KEYS.filter((key) => counts[key] > 0).every((key) => hiddenRoles[key])
                const anyHidden = Object.keys(hiddenRoles).length > 0
                if (chips.length > 1) {
                  chips.push(
                    h(
                      'button',
                      {
                        key: '__all',
                        type: 'button',
                        className: 'draftb-chip draftb-role',
                        'data-on': allHidden ? '0' : '1',
                        title: allHidden ? '把四层都放出来' : '把四层都藏起来',
                        onClick: () => {
                          const next = {}
                          if (!allHidden) for (const key of ROLE_KEYS) if (counts[key] > 0) next[key] = true
                          setHiddenRoles(next)
                          writeRoleFilter(next)
                        },
                      },
                      allHidden ? '全显' : '全藏',
                    ),
                  )
                }
                if (anyHidden) {
                  chips.push(
                    h(
                      'button',
                      {
                        key: '__reset',
                        type: 'button',
                        className: 'draftb-chip draftb-role',
                        title: '清掉所有隐藏（整层、分类、单件都算）',
                        onClick: () => {
                          setHiddenRoles({})
                          writeRoleFilter({})
                        },
                      },
                      '复位',
                    ),
                  )
                }
                return chips
              })(),
            )
          : null,
        // 显示模式：原理 / 真实。
        //
        // 放在分层芯片下面单独一行，因为它和「看哪一层」是两回事：分层是筛选，
        // 这个是**同一批零件画得多细**。混在一排芯片里会被当成又一个筛选开关。
        // 件数多的时候真实模式会明显变慢，所以标签上带件数提示，让人自己掂量。
        !isEmpty
          ? h(
              'div',
              { className: 'draftb-classes', key: 'detail' },
              h('span', { className: 'draftb-detail-label' }, '显示'),
              ...DETAIL_MODES.map((mode) =>
                h(
                  'button',
                  {
                    key: mode.key,
                    type: 'button',
                    className: 'draftb-chip draftb-role',
                    'data-on': detail === mode.key ? '1' : '0',
                    title:
                      mode.key === 'real' && shown.parts && shown.parts.length > 40
                        ? `${mode.title}这块板 ${shown.parts.length} 件，切过去可能要等一下`
                        : mode.title,
                    onClick: () => setDetail(mode.key),
                  },
                  mode.label,
                ),
              ),
            )
          : null,
        // 分类细分：一层里可能同时有齿轮、带轮、轴承，想单看啮合就得能按形状切。
        // 默认收起——四层芯片已经够日常用，细分是「我要盯一类」时才展开。
        !isEmpty && shown.parts && classes.length
          ? h(
              'div',
              { className: 'draftb-classes', key: 'classes' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'draftb-chip draftb-role',
                  'data-on': classesOpen ? '1' : '0',
                  title: '按形状细分：同一层里只看齿轮、只看带轮……',
                  onClick: () => setClassesOpen((value) => !value),
                },
                classesOpen ? '分类 ▾' : '分类 ▸',
                h('span', { style: { opacity: 0.6 } }, String(classTotal)),
              ),
              classesOpen
                ? classes.map((entry) =>
                    h(
                      'div',
                      { className: 'draftb-classgroup', key: entry.role },
                      h('span', { className: 'draftb-sub' }, entry.label),
                      entry.groups.map((group) => {
                        const roleHidden = !!hiddenRoles[entry.role]
                        const hidden = !!hiddenRoles[group.key]
                        return h(
                          'button',
                          {
                            key: group.key,
                            type: 'button',
                            className: 'draftb-chip draftb-class',
                            'data-on': hidden ? '0' : '1',
                            // 整层藏了的时候，分类芯片是「跟着层一起藏」的，别让人以为点了没用。
                            'data-muted': roleHidden ? '1' : '0',
                            title: roleHidden
                              ? `${entry.label}整层已藏；点这里单独放出「${group.label}」`
                              : `只看或藏起这 ${group.count} 件${group.label}`,
                            onClick: () => {
                              const next = { ...hiddenRoles }
                              if (hidden) delete next[group.key]
                              else next[group.key] = true
                              // 明确点开一个分类 = 想看到它：把这一层的整层隐藏让开。
                              if (roleHidden && hidden) delete next[entry.role]
                              setHiddenRoles(next)
                              writeRoleFilter(next)
                            },
                          },
                          group.label,
                          h('span', { style: { opacity: 0.6 } }, String(group.count)),
                        )
                      }),
                    ),
                  )
                : null,
            )
          : null,
        // 删草稿的确认条：删的是板子（当前版 + 全部历史），对话和聊天记录都不动。
        // 这一点必须写出来，否则「删除」两个字会让人以为聊天要没了。
        pendingRemove
          ? h(
              'div',
              { className: 'draftb-confirm', key: 'confirm' },
              h(
                'span',
                { className: 'draftb-confirmtext' },
                `删掉「${pendingRemove.conversation || pendingRemove.title || pendingRemove.key}」这块草稿？`,
                h('span', { className: 'draftb-sub' }, ' （删板子和历史版本，对话记录不动）'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'draftb-toggle draftb-bdanger',
                  onClick: async () => {
                    const target = pendingRemove
                    setPendingRemove(null)
                    setRemoveNote('')
                    const result = await removeBoard(target.key)
                    if (!result.ok) setRemoveNote(result.message)
                  },
                },
                '删掉',
              ),
              h(
                'button',
                { type: 'button', className: 'draftb-toggle', onClick: () => setPendingRemove(null) },
                '算了',
              ),
            )
          : null,
        removeNote
          ? h('div', { className: 'draftb-note', key: 'removenote' }, removeNote)
          : null,
        !isEmpty && shown.parts
          ? h(
              'div',
              { className: 'draftb-foot', key: 'foot' },
              shown.parts.map((part, index) => {
                const details = [shapeText(part)]
                const roleOfPart = partRole(part)
                details.unshift(ROLES[roleOfPart].label)
                const off = !!hiddenRoles[roleOfPart]
                details.push(`确信度 ${pct(part.confidence)}`)
                if (part.desc) details.push(part.desc)
                const features = featuresText(part)
                if (features) details.push(features)
                if (part.insert && part.insert.host) details.push(`镶 ${part.insert.host}`)
                return h(
                  'span',
                  {
                    key: `${part.label}-${index}`,
                    className: off ? 'draftb-chip draftb-chip-off' : 'draftb-chip',
                    'data-on': hover === index && !off ? '1' : '0',
                    onMouseEnter: () => setHover(off ? -1 : index),
                    onMouseLeave: () => setHover(-1),
                    title: details.join(' · '),
                  },
                  h('span', { className: 'draftb-dot', style: { background: part.color } }),
                  part.label,
                  h('span', { style: { opacity: 0.65 } }, pct(part.confidence)),
                )
              }),
            )
          : null,
      )
    }

    // ------------------------------------------------------------------
    // 私有格式预览：.draftboard
    //
    // 交付文件就是一块板本身。DSH 的文档预览按后缀派发渲染器，我们登记这个后缀，
    // 再把画板挂到 sidebar.right.tab.document——于是对话末尾点一下交付卡片，
    // 右栏里就是同一套绘制代码画出来的草稿，能转、能缩、能悬停。
    // ------------------------------------------------------------------
    const PREVIEW_ID = 'dsh-freecad-draft/board'
    const PREVIEW_EXTENSION = '.draftboard'
    // 右栏那个「页面型」标签：没有 patterns，按 kind 打开，正文在 sidebar.right.pane.tab 里。
    const DRAFT_TAB_ID = 'dsh-freecad-draft/board-tab'
    const DRAFT_KIND = 'freecad-draft'

    /**
     * 预览正文的 content 有三种形态：整段文本、分页文本、整块字节。
     * 字节在传输线上是 base64，落到组件里也可能是 Uint8Array（不同版本不一样），
     * 所以这里都认，认不出就不解码——宁可显示「正在读」，也不要抛异常把整块面板打成空白。
     */
    function bytesOf(data) {
      if (!data) return null
      if (typeof data === 'string') {
        const slim = data.replace(/\s+/g, '')
        if (slim.length < 8 || slim.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(slim)) return null
        try {
          const binary = atob(slim)
          const out = new Uint8Array(binary.length)
          for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index)
          return out
        } catch {
          return null
        }
      }
      if (data instanceof Uint8Array) return data
      if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return new Uint8Array(data)
      if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      }
      return null
    }

    function decodeDraftText(content) {
      if (!content) return ''
      if (content.kind === 'text') {
        if (typeof content.text === 'string') return content.text
        if (Array.isArray(content.pages)) {
          return content.pages
            .map((page) => (typeof page.text === 'string' ? page.text : Array.isArray(page.lines) ? page.lines.join('\n') : ''))
            .join('\n')
        }
        return ''
      }
      if (content.kind === 'bytes') {
        const bytes = bytesOf(content.data)
        if (bytes) {
          try {
            return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
          } catch {
            return ''
          }
        }
        return typeof content.data === 'string' ? content.data : ''
      }
      return ''
    }

    function BoardFilePreview(props) {
      const content = props && props.content
      const [camera, setCamera] = React.useState(null)
      const [zoom, setZoom] = React.useState(1)
      const [hover, setHover] = React.useState(-1)
      const [explode, setExplode] = React.useState(false)
      // 预览跟着画板的分层开关走（只读）：在右栏标签里隐藏的层，点开文件预览也不该突然冒出来。
      const [hiddenRoles] = React.useState(() => readRoleFilter())

      const parsed = React.useMemo(() => {
        const text = decodeDraftText(content)
        if (!text) return { pending: true }
        try {
          const spec = JSON.parse(text)
          const normalized = normalize(
            {
              title: spec.title,
              note: spec.note,
              view: spec.view,
              parts: Array.isArray(spec.parts) ? spec.parts : [],
              links: Array.isArray(spec.links) ? spec.links : [],
            },
            { maxParts: 0 },
          )
          if (!normalized.ok) return { error: (normalized.error && normalized.error.message) || '文件读不懂' }
          const board = normalized.board
          return { board, summary: summarize(board) }
        } catch (error) {
          return { error: error && error.message ? error.message : String(error) }
        }
      }, [content])

      const board = parsed.board
      const parts = (board && board.parts) || []
      const drawSource = React.useMemo(() => {
        if (!board) return { parts: [], links: [] }
        const prepared = explode
          ? board.parts.map((part) => ({
              ...part,
              at: Array.isArray(part.at) ? part.at.map((value) => value * 1.25) : part.at,
            }))
          : board.parts
        // 隐藏某一层：只打标记不删零件，下标不变，图例和悬停还能对上。
        const flagged = prepared.map((part) => {
          const key = partRole(part)
          return hiddenRoles[key] ? { ...part, hidden: true } : part
        })
        return { parts: flagged, links: board.links || [] }
      }, [board, explode, hiddenRoles])

      const jointSummary = React.useMemo(() => {
        try {
          const visibleParts = (drawSource.parts || []).filter((part) => !(part && part.hidden))
          const rep = linkReport({ parts: visibleParts, links: drawSource.links || [] })
          return { links: rep.links.length, open: rep.open.length }
        } catch {
          return { links: 0, open: 0 }
        }
      }, [drawSource])
      const compiled = null

      if (parsed.pending) {
        return h(
          'div',
          { className: 'draftb-root draftb-file' },
          h('style', { key: 'css' }, CSS),
          h('div', { className: 'draftb-empty', style: { position: 'static', padding: '24px 16px' } }, h('b', null, '正在读草稿…')),
        )
      }
      if (parsed.error) {
        return h(
          'div',
          { className: 'draftb-root draftb-file' },
          h('style', { key: 'css' }, CSS),
          h('div', { className: 'draftb-err', key: 'err' }, `这个文件不是一块 freecad 草稿：${parsed.error}`),
        )
      }

      const summary = parsed.summary
      const level = Number.isInteger(summary.level) ? summary.level : 0
      const view = board.view || 'iso'
      const meta = [`${parts.length} 件`, `平均 ${pct(summary.average)}`]
      const jointTotal = jointSummary.links + jointSummary.open
      if (jointTotal) meta.push(`接 ${jointSummary.links}`)
      if (jointSummary.open) meta.push(`未接 ${jointSummary.open}`)

      return h(
        'div',
        { className: 'draftb-root draftb-file' },
        h('style', { key: 'css' }, CSS),
        h(
          'div',
          { className: 'draftb-filebar', key: 'bar' },
          h('span', { className: 'draftb-title' }, board.title || '未命名草稿'),
          h('span', { className: 'draftb-pill' }, `rev ${board.rev || 1}`),
          h('span', { className: 'draftb-pill', 'data-lvl': String(level) }, LEVEL_LABEL[level] || ''),
          h('span', { className: 'draftb-spacer' }),
          h(
            'button',
            {
              type: 'button',
              className: 'draftb-toggle',
              'data-on': explode ? '1' : '0',
              title: '把零件沿中心拉开，方便看互相关系',
              onClick: () => setExplode((value) => !value),
            },
            '分离',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'draftb-toggle',
              title: '回到默认视角',
              onClick: () => {
                setCamera(null)
                setZoom(1)
              },
            },
            '复位',
          ),
        ),
        h(
          'div',
          { className: 'draftb-stage', key: 'stage' },
          h(DraftCanvas, {
            compiled,
            source: drawSource,
            camera: camera || cameraOf(view),
            zoom,
            hover,
            onCamera: (next) => {
              if (next !== null) setCamera(next)
            },
            onZoom: setZoom,
            onHover: setHover,
          }),
          h(
            'div',
            { className: 'draftb-sub', style: { position: 'absolute', left: 12, bottom: 8, pointerEvents: 'none' } },
            meta.join(' · '),
          ),
          hover >= 0 && parts[hover]
            ? h(
                'div',
                { className: 'draftb-caption', key: 'caption' },
                h('b', null, parts[hover].label || parts[hover].id),
                ` · ${shapeText(parts[hover])}`,
                parts[hover].desc ? ` · ${parts[hover].desc}` : '',
              )
            : null,
        ),
      )
    }

    /**
     * 预览组件一旦抛异常，DSH 的 slot 边界只会把整块正文留成空白——用户看到一块黑，什么线索都没有。
     * 用错误边界把异常变成一行可读的字，至少知道是哪一步炸的。
     */
    const BoundaryBase = typeof React.Component === 'function' ? React.Component : class {}

    class PreviewBoundary extends BoundaryBase {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error, info) {
        console.error('[draft] 预览渲染失败', error, info)
      }

      render() {
        if (!this.state.error) return this.props.children
        const message = (this.state.error && this.state.error.message) || String(this.state.error)
        return h(
          'div',
          { className: 'draftb-root draftb-file' },
          h('style', { key: 'css' }, CSS),
          h('div', { className: 'draftb-err', key: 'err' }, `草稿预览渲染失败：${message}`),
        )
      }
    }

    function BoardPreviewSafe(props) {
      return h(PreviewBoundary, null, h(BoardFilePreview, props))
    }

    // ------------------------------------------------------------------
    // 浮动窗口
    // ------------------------------------------------------------------
    function DraftWindow() {
      const state = useBoard()
      const shell = useUi()
      if (!shell.open) return null
      const rev = Number(state.rev) || 0
      return h(
        'div',
        { className: 'draftb-window', 'data-wide': shell.wide ? '1' : '0', key: `draft-window-${rev > 0 ? 1 : 0}` },
        h(BoardPanel, { onClose: () => setUi({ open: false }), onOpenSession: openSessionById }),
      )
    }

    // 右栏标签页的正文：板还是原来那块，只是座位从浮层换成了 DSH 的右栏。
    function DraftTabBody(props) {
      const useTabInfo = props && props.useTabInfo
      let close = () => {}
      if (typeof useTabInfo === 'function') {
        const info = useTabInfo()
        const tab = info && info.tab
        if (tab && tab.actions && typeof tab.actions.close === 'function') close = () => tab.actions.close()
      }
      // 右上角那个「跳到对话」要是可用的：这一版靠 uiWorkspace（openSessionById），
      // 走不到就把按钮置灰并说明，别让人点了没反应。
      const board = h(BoardPanel, {
        onClose: close,
        inTab: true,
        onOpenSession: (props && props.onOpenSession) || openSessionById,
      })
      const SwDraftView = window[Symbol.for('dsh.engineering.sw-draft-view')]
      return SwDraftView ? h(SwDraftView, null, board) : board
    }

    // 打开画板的唯一入口：右栏服务在就用右栏，不在才退回浮窗。
    let openBoardView = () => setUi({ open: true })

    /**
     * 跳到画这块草稿的那个对话。
     *
     * 用 DSH 的 uiWorkspace.openSession —— 这是「选中一个会话并显示它」的官方动作，
     * 走它比自己拼路由稳。服务不在（更老的版本）就抛，由界面那头说明白，
     * 不要点了没反应。
     */
    let sessionOpener = null
    function openSessionById(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (!id) throw new Error('这块板没记下对话，跳不过去')
      if (!sessionOpener) throw new Error('这个位置还连不上会话列表，先在右栏标签里试')
      sessionOpener(id)
    }

    function Watcher() {
      const state = useBoard()
      const baselineRef = React.useRef(null)
      React.useEffect(() => {
        if (!state || state.loading) return
        // 一个对话一块板，版本号会在不同板之间重复，所以用「哪块板 + 第几版」当基线。
        const stamp = `${state.board || ''}:${Number(state.rev) || 0}`
        if (baselineRef.current === null) {
          // 页面打开时已经存在的板不主动弹出，只记录基线；之后每出现新的一版就打开画板。
          baselineRef.current = stamp
          return
        }
        if (stamp === baselineRef.current) return
        baselineRef.current = stamp
        if (state.config && state.config.autoOpen === false) return
        openBoardView()
      }, [state && state.board, state && state.rev, state && state.loading])
      return null
    }

    // ------------------------------------------------------------------
    // 注册
    // ------------------------------------------------------------------
    return {
      inject: ['slots'],
      apply(ctx) {
        const mount = (slot, id, Component) => {
          try {
            ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id }, Component))
          } catch (error) {
            console.error(`[draft] ${slot} 注册失败`, error)
          }
        }

        // 画板住在 DSH 右栏：一个「页面型」标签类型（没有 patterns，按 kind 打开），
        // 正文就是原来那块板。右栏服务若比本插件晚就位，就等它出现；
        // 一直等不到（更早的版本没有右栏注册）才退回帧级浮层的浮动窗口。
        let inSidebar = false
        let windowMounted = false

        // 「跳到对话」：uiWorkspace.openSession 是 DSH 选中会话并显示它的官方动作。
        // 服务可能比本插件晚就位，所以同样等它出现；等不到就一直是 null，
        // 界面上的按钮据此置灰并说明原因，而不是点了没反应。
        const attachSessionOpener = (host) => {
          const workspace = host.get('uiWorkspace')
          if (!workspace || typeof workspace.openSession !== 'function') return false
          sessionOpener = (sessionId) => workspace.openSession(sessionId)
          return true
        }
        try {
          if (!attachSessionOpener(ctx) && typeof ctx.inject === 'function') {
            ctx.inject(['uiWorkspace'], (inner) => {
              try {
                attachSessionOpener(inner)
              } catch (error) {
                console.error('[draft] 会话跳转不可用', error)
              }
            })
          }
        } catch (error) {
          console.error('[draft] 会话跳转不可用', error)
        }

        const ensureWindow = () => {
          if (inSidebar || windowMounted) return
          windowMounted = true
          mount('shell.overlay', 'draft-window', DraftWindow)
        }

        const attachSidebar = (host) => {
          if (inSidebar) return true
          const tabs = host.get('sidebarRightTabs')
          const nav = host.get('sidebarRight')
          if (!tabs || !nav || typeof tabs.register !== 'function' || typeof nav.openTab !== 'function') return false
          host.effect(() =>
            tabs.register({
              id: DRAFT_TAB_ID,
              kind: DRAFT_KIND,
              // 标签文字是在开页那一刻取的。这个函数每次重开都会重新调，
              // 所以钉住哪块板就写哪块的名字——右栏同时开着几个标签时靠这行字分辨。
              // （这版 DSH 的 sidebar.right.pane.tab 下面没有 title 子槽，
              //   想在渲染时实时改标题是做不到的，只能在这里按当时的 board 名字取。）
              title: () => {
                const boards = Array.isArray(store.state.boards) ? store.state.boards : []
                const pinned = store.pinned
                const current = pinned ? boards.find((entry) => entry.key === pinned) : null
                const name = current ? boardLabel(current).split(' · ')[0] : store.state.title || ''
                return name ? `草稿 · ${name}` : 'freecad 草稿'
              },
              // 右栏空着的时候画的是那张「开始」罗盘（guide 页）。不往它上面放一个卡片，
              // 用户在这张图上就找不到草稿入口——只能等一版草稿画完自动弹出。
              // 卡片是「我想看的时候自己点进去」，和自动弹是两条路，都要有。
              //
              // title/description 必须是**函数**，不能是字符串。DSH 那边是直接
              // `entry.title()` / `entry.description?.()` 调用的，给了字符串就是
              // TypeError: entry.title is not a function。
              //
              // 症状是「右栏空白」而不是「少一张卡片」：GuideBody 自己就是
              // sidebar.right.pane.tab 里 guide 类型的正文，它抛错会被
              // SlotErrorBoundary 兜住（普通 TypeError 它接），然后渲染成一个空的
              // <div data-slot-error>。于是 tab 条上的「开始」还在，正文整片空白。
              // 不是整棵树崩掉——是这一格被换成了空 div。2026-11-28 踩过。
              guide: [
                {
                  id: 'board',
                  // 内置那三张卡片是 10/20/30，排在它们后面。
                  order: 40,
                  title: () => '设计草稿',
                  description: () => '看一眼当前对话画的装配，可转可缩',
                },
              ],
            }),
          )
          host.effect(() =>
            host.slots.inject('sidebar.right.pane.tab', () =>
              host.slots.register({ name: 'sidebar.right.pane.tab', key: DRAFT_TAB_ID }, DraftTabBody),
            ),
          )
          openBoardView = () => {
            try {
              nav.openTab(DRAFT_KIND)
            } catch (error) {
              console.error('[draft] 打开右栏标签页失败', error)
            }
          }
          inSidebar = true
          // 右栏接手后，之前弹出来的浮窗不该继续留着。
          setUi({ open: false })
          return true
        }

        mount('shell.overlay', 'draft-autowatch', Watcher)

        // 右栏还没就位时的退路：第一次真要打开时才把浮窗挂上去。
        openBoardView = () => {
          ensureWindow()
          setUi({ open: true })
        }

        try {
          if (!attachSidebar(ctx)) {
            if (typeof ctx.inject === 'function') {
              ctx.inject(['sidebarRightTabs', 'sidebarRight'], (inner) => {
                try {
                  attachSidebar(inner)
                } catch (error) {
                  console.error('[draft] 右栏标签页注册失败', error)
                }
              })
            }
          }
        } catch (error) {
          console.error('[draft] 右栏标签页注册失败', error)
        }

        // 私有格式的说明书写在这儿：.draftboard 后缀 → 本插件的渲染器。
        // 注册不上也不影响浮窗（两条路各走各的）。
        const registerPreview = (host) => {
          const previews = host.get('documentPreviews')
          if (!previews || typeof previews.register !== 'function') return false
          host.effect(() =>
            previews.register({
              id: PREVIEW_ID,
              extensions: [PREVIEW_EXTENSION],
              priority: 'extension',
              title: () => '设计草稿',
              loading: 'bytes-complete',
              wrap: false,
            }),
          )
          host.effect(() =>
            host.slots.inject('sidebar.right.tab.document', () =>
              host.slots.register({ name: 'sidebar.right.tab.document', key: PREVIEW_ID }, BoardPreviewSafe),
            ),
          )
          return true
        }

        try {
          // 服务可能比本插件晚就位：先直接试，没就位就等它出现（等不到就只是没有文件预览）。
          if (!registerPreview(ctx) && typeof ctx.inject === 'function') {
            ctx.inject(['documentPreviews'], (inner) => {
              try {
                registerPreview(inner)
              } catch (error) {
                console.error('[draft] .draftboard 预览注册失败', error)
              }
            })
          }
        } catch (error) {
          console.error('[draft] .draftboard 预览注册失败', error)
        }
      },
    }
  },
})
