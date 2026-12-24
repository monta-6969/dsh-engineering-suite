/**
 * Host 侧：PNG 光栅化 + 落盘（current.json / history / digest）。
 * 只在 Node 里跑，可以用 node: 内置模块。
 */
/**
 * 无依赖光栅器 + PNG 编码器。
 *
 * 只做一件事：把 `buildScene()` 的多边形列表画进一张 RGBA 缓冲，再编码成 PNG。
 * 用扫描线填充 + 2× 超采样，纯 JS，不依赖 canvas / OpenGL / 第三方包；
 * 同样的输入得到同样的字节，方便测试与缓存。
 */
import { deflateSync, crc32 as zlibCrc32 } from 'node:zlib'

const SUPERSAMPLE = 2

const IS_LITTLE_ENDIAN = (() => {
  const b = new ArrayBuffer(4)
  new Uint8Array(b).set([1, 2, 3, 4])
  return new Uint32Array(b)[0] === 0x04030201
})()

const RGB_CACHE = new Map()
function cachedRgb(hex) {
  let rgb = RGB_CACHE.get(hex)
  if (rgb !== undefined) return rgb
  rgb = hexToRgb(hex)
  if (RGB_CACHE.size > 4096) RGB_CACHE.clear()
  RGB_CACHE.set(hex, rgb)
  return rgb
}

let polyCap = 256
let polyX = new Float64Array(polyCap)
let polyY = new Float64Array(polyCap)
let loopCap = 16
let loopStarts = new Int32Array(loopCap)
let loopCounts = new Int32Array(loopCap)
let scanCap = 128
let scanXs = new Float64Array(scanCap)

function ensurePolyCap(n) {
  if (n <= polyCap) return
  while (polyCap < n) polyCap *= 2
  polyX = new Float64Array(polyCap)
  polyY = new Float64Array(polyCap)
}

function ensureLoopCap(n) {
  if (n <= loopCap) return
  while (loopCap < n) loopCap *= 2
  loopStarts = new Int32Array(loopCap)
  loopCounts = new Int32Array(loopCap)
}

function ensureScanCap(n) {
  if (n <= scanCap) return
  while (scanCap < n) scanCap *= 2
  scanXs = new Float64Array(scanCap)
}

/**
 * 奇偶规则填充：外环 + 可选孔环直接原位变换并光栅化，零逐面数组分配。
 */
function fillProjectedPolygon(buffer, width, height, outer, holes, scale, offsetX, offsetY, rgb, alpha) {
  if (alpha <= 0) return
  const holeCount = Array.isArray(holes) ? holes.length : 0
  const loopTotal = 1 + holeCount
  ensureLoopCap(loopTotal)

  let totalVerts = outer.length
  for (let h = 0; h < holeCount; h += 1) totalVerts += holes[h].length
  if (totalVerts < 3) return
  ensurePolyCap(totalVerts)

  let vIdx = 0
  let minX = Infinity
  let maxX = -Infinity
  let minY = Infinity
  let maxY = -Infinity

  const pushRing = (ring, li) => {
    const len = ring.length
    loopStarts[li] = vIdx
    loopCounts[li] = len
    for (let k = 0; k < len; k += 1) {
      const pt = ring[k]
      const x = pt[0] * scale + offsetX
      const y = pt[1] * scale + offsetY
      polyX[vIdx] = x
      polyY[vIdx] = y
      vIdx += 1
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }

  pushRing(outer, 0)
  for (let h = 0; h < holeCount; h += 1) pushRing(holes[h], h + 1)

  if (!isFinite(minY) || maxX < 0 || minX >= width || maxY < 0 || minY >= height) return
  const firstRow = Math.max(0, Math.floor(minY))
  const lastRow = Math.min(height - 1, Math.ceil(maxY))
  if (firstRow > lastRow) return

  ensureScanCap(totalVerts)
  const r = rgb[0]
  const g = rgb[1]
  const b = rgb[2]
  const opaque = alpha >= 1
  const inv = opaque ? 0 : 1 - alpha
  const sr = opaque ? r : r * alpha
  const sg = opaque ? g : g * alpha
  const sb = opaque ? b : b * alpha

  for (let row = firstRow; row <= lastRow; row += 1) {
    const scan = row + 0.5
    let crossCount = 0
    for (let li = 0; li < loopTotal; li += 1) {
      const start = loopStarts[li]
      const len = loopCounts[li]
      for (let k = 0; k < len; k += 1) {
        const ia = start + k
        const ib = start + (k + 1 === len ? 0 : k + 1)
        const ay = polyY[ia]
        const by = polyY[ib]
        if ((ay <= scan && by > scan) || (by <= scan && ay > scan)) {
          const ax = polyX[ia]
          scanXs[crossCount] = ax + ((scan - ay) / (by - ay)) * (polyX[ib] - ax)
          crossCount += 1
        }
      }
    }
    if (crossCount < 2) continue
    if (crossCount === 2) {
      if (scanXs[0] > scanXs[1]) {
        const t = scanXs[0]
        scanXs[0] = scanXs[1]
        scanXs[1] = t
      }
    } else {
      for (let i = 1; i < crossCount; i += 1) {
        const key = scanXs[i]
        let j = i - 1
        while (j >= 0 && scanXs[j] > key) {
          scanXs[j + 1] = scanXs[j]
          j -= 1
        }
        scanXs[j + 1] = key
      }
    }
    const rowBase = row * width
    if (opaque) {
      for (let i = 0; i + 1 < crossCount; i += 2) {
        const from = Math.max(0, Math.ceil(scanXs[i] - 0.5))
        const to = Math.min(width - 1, Math.floor(scanXs[i + 1] - 0.5))
        let off = (rowBase + from) * 4
        for (let x = from; x <= to; x += 1) {
          buffer[off] = r
          buffer[off + 1] = g
          buffer[off + 2] = b
          buffer[off + 3] = 255
          off += 4
        }
      }
    } else {
      for (let i = 0; i + 1 < crossCount; i += 2) {
        const from = Math.max(0, Math.ceil(scanXs[i] - 0.5))
        const to = Math.min(width - 1, Math.floor(scanXs[i + 1] - 0.5))
        let off = (rowBase + from) * 4
        for (let x = from; x <= to; x += 1) {
          buffer[off] = sr + buffer[off] * inv
          buffer[off + 1] = sg + buffer[off + 1] * inv
          buffer[off + 2] = sb + buffer[off + 2] * inv
          buffer[off + 3] = 255
          off += 4
        }
      }
    }
  }
}

function strokeEdgeCoords(buffer, width, height, ax, ay, bx, by, rgb, alpha, halfWidth) {
  if (alpha <= 0) return
  const dx = bx - ax
  const dy = by - ay
  const lengthSquared = dx * dx + dy * dy
  if (lengthSquared <= 1e-9) return

  const minX = Math.max(0, Math.floor((ax < bx ? ax : bx) - halfWidth - 1))
  const maxX = Math.min(width - 1, Math.ceil((ax > bx ? ax : bx) + halfWidth + 1))
  const minY = Math.max(0, Math.floor((ay < by ? ay : by) - halfWidth - 1))
  const maxY = Math.min(height - 1, Math.ceil((ay > by ? ay : by) + halfWidth + 1))
  if (minX > maxX || minY > maxY) return

  const invLenSq = 1 / lengthSquared
  const hwSq = halfWidth * halfWidth
  const r = rgb[0]
  const g = rgb[1]
  const b = rgb[2]
  const opaque = alpha >= 1
  const inv = opaque ? 0 : 1 - alpha
  const sr = opaque ? r : r * alpha
  const sg = opaque ? g : g * alpha
  const sb = opaque ? b : b * alpha
  const horiz = Math.abs(dy) <= 1e-9

  for (let y = minY; y <= maxY; y += 1) {
    const py = y + 0.5 - ay
    let rowMinX = minX
    let rowMaxX = maxX
    if (horiz) {
      if (Math.abs(py) > halfWidth) continue
    } else {
      const uA = (py - halfWidth) / dy
      const uB = (py + halfWidth) / dy
      const uLo = uA < uB ? uA : uB
      const uHi = uA > uB ? uA : uB
      if (uLo > 1 || uHi < 0) continue
      const cLo = uLo < 0 ? 0 : uLo
      const cHi = uHi > 1 ? 1 : uHi
      const x0 = ax + cLo * dx
      const x1 = ax + cHi * dx
      const sMin = (x0 < x1 ? x0 : x1) - halfWidth - 1
      const sMax = (x0 > x1 ? x0 : x1) + halfWidth + 1
      rowMinX = Math.max(minX, Math.floor(sMin))
      rowMaxX = Math.min(maxX, Math.ceil(sMax))
      if (rowMinX > rowMaxX) continue
    }

    const rowBase = y * width
    let off = (rowBase + rowMinX) * 4
    for (let x = rowMinX; x <= rowMaxX; x += 1) {
      const px = x + 0.5 - ax
      let t = (px * dx + py * dy) * invLenSq
      t = t < 0 ? 0 : t > 1 ? 1 : t
      const ex = px - t * dx
      const ey = py - t * dy
      if (ex * ex + ey * ey <= hwSq) {
        if (opaque) {
          buffer[off] = r
          buffer[off + 1] = g
          buffer[off + 2] = b
          buffer[off + 3] = 255
        } else {
          buffer[off] = sr + buffer[off] * inv
          buffer[off + 1] = sg + buffer[off + 1] * inv
          buffer[off + 2] = sb + buffer[off + 2] * inv
          buffer[off + 3] = 255
        }
      }
      off += 4
    }
  }
}

function downsample(source, width, height, factor) {
  const outWidth = Math.floor(width / factor)
  const outHeight = Math.floor(height / factor)
  const target = new Uint8Array(outWidth * outHeight * 4)
  if (factor === 2) {
    const stride = width * 4
    let dst = 0
    for (let y = 0; y < outHeight; y += 1) {
      let row0 = (y * 2) * stride
      let row1 = row0 + stride
      for (let x = 0; x < outWidth; x += 1) {
        const r = source[row0] + source[row0 + 4] + source[row1] + source[row1 + 4]
        const g = source[row0 + 1] + source[row0 + 5] + source[row1 + 1] + source[row1 + 5]
        const b = source[row0 + 2] + source[row0 + 6] + source[row1 + 2] + source[row1 + 6]
        target[dst] = (r + 2) >> 2
        target[dst + 1] = (g + 2) >> 2
        target[dst + 2] = (b + 2) >> 2
        target[dst + 3] = 255
        row0 += 8
        row1 += 8
        dst += 4
      }
    }
    return target
  }
  const count = factor * factor
  for (let y = 0; y < outHeight; y += 1) {
    for (let x = 0; x < outWidth; x += 1) {
      let r = 0
      let g = 0
      let b = 0
      for (let sy = 0; sy < factor; sy += 1) {
        for (let sx = 0; sx < factor; sx += 1) {
          const offset = ((y * factor + sy) * width + (x * factor + sx)) * 4
          r += source[offset]
          g += source[offset + 1]
          b += source[offset + 2]
        }
      }
      const offset = (y * outWidth + x) * 4
      target[offset] = Math.round(r / count)
      target[offset + 1] = Math.round(g / count)
      target[offset + 2] = Math.round(b / count)
      target[offset + 3] = 255
    }
  }
  return target
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

function crc32(bytes) {
  if (typeof zlibCrc32 === 'function') return zlibCrc32(bytes) >>> 0
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const total = 12 + data.length
  const out = Buffer.allocUnsafe(total)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  data.copy(out, 8)
  const crcVal = typeof zlibCrc32 === 'function'
    ? zlibCrc32(out.subarray(4, 8 + data.length)) >>> 0
    : crc32(out.subarray(4, 8 + data.length))
  out.writeUInt32BE(crcVal, 8 + data.length)
  return out
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** RGBA 缓冲 → PNG Buffer。 */
export function encodePng(width, height, rgba) {
  const stride = width * 4
  const rowBytes = stride + 1
  const raw = Buffer.allocUnsafe(rowBytes * height)
  const srcBuf = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength)
  for (let y = 0; y < height; y += 1) {
    const dstStart = y * rowBytes
    raw[dstStart] = 0
    srcBuf.copy(raw, dstStart + 1, y * stride, y * stride + stride)
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * 渲染一块板。
 * @param {object} board 归一化后的板
 * @param {object} [options] { width, height, background, camera, padding }
 * @returns {{ png: Buffer, width: number, height: number, scene: object }}
 */
export function renderBoard(board, options) {
  const opts = options || {}
  const width = Math.max(64, Math.floor(opts.width || 720))
  const height = Math.max(48, Math.floor(opts.height || 540))
  const padding = typeof opts.padding === 'number' ? opts.padding : 0.1
  const background = cachedRgb(opts.background || '#f7f8fa')
  const camera = opts.camera || VIEWS[board.view] || VIEWS.iso
  const scene = buildScene(board, camera)

  const workWidth = width * SUPERSAMPLE
  const workHeight = height * SUPERSAMPLE
  const buffer = new Uint8Array(workWidth * workHeight * 4)
  const bg32 = IS_LITTLE_ENDIAN
    ? ((255 << 24) | (background[2] << 16) | (background[1] << 8) | background[0]) >>> 0
    : ((background[0] << 24) | (background[1] << 16) | (background[2] << 8) | 255) >>> 0
  new Uint32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength >>> 2).fill(bg32)

  const fit = fitTransform(scene.bbox, workWidth, workHeight, padding)
  const scale = fit.scale
  const offsetX = fit.offsetX
  const offsetY = fit.offsetY

  for (let i = 0; i < scene.draw.length; i += 1) {
    const item = scene.draw[i]
    if (item.kind === 'fill') {
      fillProjectedPolygon(
        buffer,
        workWidth,
        workHeight,
        item.p,
        item.holes,
        scale,
        offsetX,
        offsetY,
        cachedRgb(item.fill),
        item.alpha,
      )
    } else {
      const a = item.a
      const b = item.b
      strokeEdgeCoords(
        buffer,
        workWidth,
        workHeight,
        a[0] * scale + offsetX,
        a[1] * scale + offsetY,
        b[0] * scale + offsetX,
        b[1] * scale + offsetY,
        cachedRgb(item.color),
        item.alpha,
        (item.width * SUPERSAMPLE) / 2,
      )
    }
  }

  const final = downsample(buffer, workWidth, workHeight, SUPERSAMPLE)
  return { png: encodePng(width, height, final), width, height, rgba: final, scene }
}

// ---------------------------------------------------------------------------
// 持久层
// ---------------------------------------------------------------------------

/**
 * 草稿板的持久层：**文件即真相**。
 *
 * 工具那一半（tools.js）只负责写 current.json 与 PNG；画板那一半（index.js）只负责读、
 * 监视变化、推给浏览器。两边不共享内存，任何一边被禁用，另一边仍然工作。
 */
import { promises as fs } from 'node:fs'
import { existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { commitFile, snapshot } from '../../shared/workflow/file-commit.mjs'
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
import path from 'node:path'
import os from 'node:os'
import {
  buildScene,
  dimsText,
  faceKey,
  fitTransform,
  hexToRgb,
  featuresText,
  hideRoles,
  inspectBoard,
  LEVEL_LABEL,
  linkReport,
  driveText,
  MATERIALS,
  materialOf,
  massOf,
  mechText,
  mechsOf,
  roleCounts,
  ROLES,
  shapeText,
  SHAPES,
  simulate,
  simulateText,
  SPIN_SHAPES,
  summarize,
  tapsText,
  VIEWS,
} from './core.js'
import { nextStep, nextStepText } from './workflow.js'
import { designIsEmpty } from './design.js'
import { ordersText } from './orders.js'

const HISTORY_KEEP = 30
const RENDER_KEEP = 12

const LINK_LABEL = { press: '压', bolt: '栓', slide: '滑', pin: '销', auto: '贴合' }

export function resolveBoardDir(config) {
  const explicit = config && typeof config.boardDir === 'string' && config.boardDir.trim()
  if (explicit) return path.resolve(explicit.trim())
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim()
  return path.join(home || path.join(os.homedir(), '.dsh'), 'draft')
}

export function boardPaths(dir) {
  return {
    dir,
    current: path.join(dir, 'current.json'),
    history: path.join(dir, 'history'),
    render: path.join(dir, 'render'),
    digest: path.join(dir, 'digest.md'),
  }
}

/** 会话 → 文件夹名：一个对话一块板，各自一间房。 */
export function boardKey(sessionId) {
  const text = String(sessionId || '').trim()
  const safe = text
    .replace(/[^0-9A-Za-z._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 96)
  return safe || 'local'
}

export function boardDirFor(root, sessionId) {
  return path.join(root, 'boards', boardKey(sessionId))
}

function boardsRow(root) {
  return path.join(root, 'boards')
}

/**
 * 旧布局（根下直接 current.json）搬进 boards/<会话键>/，只搬一次。
 * 已经有同名板就不动旧文件——宁可留一份多余，也不覆盖别人的板。
 */
export async function adoptLegacyBoard(root) {
  let legacy
  try {
    legacy = JSON.parse(await fs.readFile(path.join(root, 'current.json'), 'utf8'))
  } catch {
    return null
  }
  if (!legacy || legacy.schema !== 'draft-board/1') return null
  const target = boardDirFor(root, legacy.sessionId)
  try {
    await fs.access(path.join(target, 'current.json'))
    return target
  } catch {
    /* 这个会话还没有板，可以搬 */
  }
  await fs.mkdir(target, { recursive: true })
  for (const name of ['current.json', 'digest.md']) {
    try {
      await fs.rename(path.join(root, name), path.join(target, name))
    } catch {
      /* 单个文件搬不动就跳过 */
    }
  }
  for (const name of ['history', 'render']) {
    const from = path.join(root, name)
    let names = []
    try {
      names = await fs.readdir(from)
    } catch {
      continue
    }
    await fs.mkdir(path.join(target, name), { recursive: true })
    for (const entry of names) {
      try {
        await fs.rename(path.join(from, entry), path.join(target, name, entry))
      } catch {
        /* 同上 */
      }
    }
    try {
      await fs.rmdir(from)
    } catch {
      /* 还有剩余就先留着 */
    }
  }
  return target
}

/**
 * 子代理以前自己一块板（boards/<子代理会话>/）。现在子代理的草稿一律并进树根那块板，
 * 于是这些旧板会变成「没人再写的孤儿」。这里把它们搬进宿主对话：
 *
 *   - 目标板上还没有零件 → 整块搬过去（连同作者署名），历史与渲染图一起搬；
 *   - 目标板上已经有东西 → 不覆盖，只把旧板的路径抹进 note 里留个线索。
 *
 * **不会**把两块板的零件混在一起：零件 id 会撞，混了以后谁也对不上原来那一版。
 * 搬不动就原地留着，什么都不删。
 */
export async function adoptChildBoards(root, resolveHost) {
  let entries = []
  try {
    entries = await fs.readdir(boardsRow(root), { withFileTypes: true })
  } catch {
    return []
  }
  const adopted = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const from = path.join(boardsRow(root), entry.name)
    const board = await readBoard(from)
    if (!board) continue
    // 先看这块板属于哪个会话，再问它现在应该并给谁。并给自己就跳过。
    let host = ''
    try {
      host = await resolveHost(board.sessionId || entry.name)
    } catch {
      continue
    }
    if (!host || host === boardKey(board.sessionId || entry.name)) continue
    const target = path.join(boardsRow(root), boardKey(host))
    if (path.resolve(target) === path.resolve(from)) continue

    const existing = await readBoard(target)
    if (existing) {
      // 目标板已在：只留线索，不合并零件。
      const hostBoard = { ...existing }
      const noted = `并入前的旧板：${board.title || '(无标题)'} rev ${board.rev} 曾单独存放`
      if (!String(hostBoard.note || '').includes(noted)) {
        hostBoard.note = [hostBoard.note, noted].filter(Boolean).join('；')
        await writeBoard(target, hostBoard)
      }
      continue
    }

    // 目标板还没有：整块搬过去，版本号接着走，作者署名带着。
    const carried = { ...board }
    carried.sessionId = host
    const contributors = Array.isArray(carried.contributors) ? carried.contributors.filter(Boolean) : []
    const selfId = String(board.sessionId || '')
    delete carried.author
    if (selfId && !contributors.some((item) => item && item.sessionId === selfId)) {
      contributors.push({ sessionId: selfId, name: selfId })
    }
    carried.contributors = contributors
    if (contributors.length) carried.author = contributors[contributors.length - 1]
    await writeBoard(target, carried)
    // 历史与渲染图也搬过去，右栏翻历史时不至于空着。
    for (const name of ['history', 'render']) {
      const fromDir = path.join(from, name)
      let names = []
      try {
        names = await fs.readdir(fromDir)
      } catch {
        continue
      }
      await fs.mkdir(path.join(target, name), { recursive: true })
      for (const file of names) {
        try {
          await fs.rename(path.join(fromDir, file), path.join(target, name, file))
        } catch {
          /* 单个搬不动就留着 */
        }
      }
    }
    adopted.push({ from: entry.name, to: boardKey(host) })
    // 搬完把源那块拆掉：留在原地会让右栏里同一段草稿出现两次。
    // 只删已经确认搬空的那份（current.json 搬走之后才动整个目录）。
    try {
      if (!existsSync(path.join(target, 'current.json'))) continue
      await fs.rm(from, { recursive: true, force: true })
    } catch {
      /* 删不掉就留着，反正 current.json 已经搬走了，不会再被列出来 */
    }
  }
  return adopted
}

/**
 * 所有对话的板，按更新时间倒序。
 * 返回的是挑板子用的摘要（不含零件几何）——右栏那个下拉框只吃这个。
 */
export async function listBoards(root) {
  let entries = []
  try {
    entries = await fs.readdir(boardsRow(root), { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    let board
    try {
      board = JSON.parse(await fs.readFile(path.join(boardsRow(root), entry.name, 'current.json'), 'utf8'))
    } catch {
      continue
    }
    if (!board || board.schema !== 'draft-board/1' || !Array.isArray(board.parts)) continue
    out.push({
      key: entry.name,
      sessionId: board.sessionId || entry.name,
      title: board.title || '',
      rev: Number.isInteger(board.rev) ? board.rev : 0,
      count: board.parts.length,
      updatedAt: board.updatedAt || '',
      // 归属：子代理写的板记着作者，右栏据此把「谁画的」标出来。
      author: board.author && typeof board.author === 'object' ? board.author : null,
      contributors: Array.isArray(board.contributors) ? board.contributors : [],
    })
  }
  out.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
  return out
}

async function writeAtomic(file, text) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  await fs.writeFile(temp, text, 'utf8')
  await fs.rename(temp, file)
}

export async function ensureDirs(dir) {
  const paths = boardPaths(dir)
  await fs.mkdir(paths.history, { recursive: true })
  await fs.mkdir(paths.render, { recursive: true })
  return paths
}

/**
 * 一块板同一时刻只让一个「读—改—写」进来。
 *
 * 一个对话一块板之后，这块板可能同时被主代理和几个子代理改（子代理的草稿会落到
 * 树根那张板上）。工具本身是 in-process 的，所以一把进程内的串行锁就够了；
 * 它挡的是「两个都读到 rev N、各自写成 rev N+1、后者把前者抹掉」这种丢更新。
 */
const boardLocks = new Map()

export async function withBoardLock(dir, task) {
  const key = path.resolve(dir)
  const tail = boardLocks.get(key) || Promise.resolve()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const queued = tail.then(() => gate)
  boardLocks.set(key, queued)
  await tail
  try {
    return await task()
  } finally {
    release()
    // 只有自己还是队尾时才清理，否则会把后面排队的链整条摘掉。
    if (boardLocks.get(key) === queued) boardLocks.delete(key)
  }
}

export async function readBoard(dir) {
  try {
    const text = await fs.readFile(boardPaths(dir).current, 'utf8')
    const parsed = JSON.parse(text)
    if (!parsed || parsed.schema !== 'draft-board/1' || !Array.isArray(parsed.parts)) return null
    return parsed
  } catch {
    return null
  }
}

/** 读某一版历史（只读回看用），不存在就是 null。 */
export async function readRevision(dir, rev) {
  if (!Number.isInteger(rev) || rev <= 0) return null
  try {
    const text = await fs.readFile(path.join(boardPaths(dir).history, `rev-${rev}.json`), 'utf8')
    const parsed = JSON.parse(text)
    if (!parsed || parsed.schema !== 'draft-board/1' || !Array.isArray(parsed.parts)) return null
    return parsed
  } catch {
    return null
  }
}

/** 写入 current.json（原子）、history/rev-N.json，并清理过旧版本。 */
export async function writeBoard(dir, board) {
  const paths = await ensureDirs(dir)
  const text = JSON.stringify(board, null, 2)
  await writeAtomic(paths.current, text)
  await writeAtomic(path.join(paths.history, `rev-${board.rev}.json`), text)
  await prune(paths.history, HISTORY_KEEP, /^rev-(\d+)\.json$/)
  return paths
}

async function prune(directory, keep, pattern) {
  let names = []
  try {
    names = await fs.readdir(directory)
  } catch {
    return
  }
  const ranked = []
  for (const name of names) {
    const match = pattern.exec(name)
    if (!match) continue
    ranked.push({ name, order: Number(match[1]) })
  }
  if (ranked.length <= keep) return
  ranked.sort((left, right) => left.order - right.order)
  for (const item of ranked.slice(0, ranked.length - keep)) {
    try {
      await fs.unlink(path.join(directory, item.name))
    } catch {
      /* 清理失败不影响这次写入 */
    }
  }
}

export async function writeRender(dir, rev, png) {
  const paths = await ensureDirs(dir)
  const file = path.join(paths.render, `rev-${rev}.png`)
  await fs.writeFile(file, png)
  await prune(paths.render, RENDER_KEEP, /^rev-(\d+)\.png$/)
  return file
}

export function renderPng(board, options) {
  return renderBoard(board, options).png
}

/** 历史版本索引：版本号只增不改，所以每块的摘要可以永久缓存。 */
const revisionCache = new Map()

export async function listRevisions(dir, limit) {
  const keep = Number.isInteger(limit) && limit > 0 ? limit : 12
  let names = []
  try {
    names = await fs.readdir(boardPaths(dir).history)
  } catch {
    return []
  }
  const revs = []
  for (const name of names) {
    const match = /^rev-(\d+)\.json$/.exec(name)
    if (match) revs.push(Number(match[1]))
  }
  revs.sort((left, right) => right - left)
  const slice = revs.slice(0, keep)
  const out = []
  for (const rev of slice) {
    const key = `${dir}|${rev}`
    const cached = revisionCache.get(key)
    if (cached) {
      out.push(cached)
      continue
    }
    const board = await readRevision(dir, rev)
    if (!board) continue
    const summary = summarize(board)
    const entry = {
      rev,
      title: board.title || '',
      level: summary.level,
      count: summary.count,
      at: board.updatedAt || '',
      note: board.note || '',
    }
    revisionCache.set(key, entry)
    out.push(entry)
  }
  return out
}

const VIEW_LABEL = { iso: '等轴', front: '正视', side: '侧视', top: '俯视' }

/**
 * 服务端出图：按视角 + 藏起若干层渲染一块板。
 *
 * 分层隐藏复用内核的 `hideRoles`（给零件打 hidden 标记），所以「模型看到的图」和
 * 「人在画板上点掉一层看到的图」走的是同一套几何代码——不会出现两套隐藏语义。
 * 相机可以给预设视角名，也可以给 yaw/pitch 数字。
 */
export function renderView(board, options) {
  const opts = options || {}
  const camera = cameraOf(opts)
  const hidden = opts.hidden instanceof Set ? opts.hidden : new Set(Array.isArray(opts.hidden) ? opts.hidden : [])
  const source = hidden.size ? { ...board, parts: hideRoles(board.parts, hidden) } : board
  const width = Math.max(64, Math.floor(opts.width || 720))
  const height = Math.max(48, Math.floor(opts.height || Math.round(width * 0.75)))
  const png = renderPng(source, { width, height, camera, background: opts.background, padding: opts.padding })
  return { png, width, height, camera, hidden: [...hidden] }
}

/** 视角：先认预设名（iso/front/side/top），再认自定义 yaw/pitch。 */
export function cameraOf(options) {
  const opts = options || {}
  const named = typeof opts.view === 'string' ? opts.view.trim().toLowerCase() : ''
  if (named && VIEWS[named]) return VIEWS[named]
  if (named === 'custom' || opts.yaw !== undefined || opts.pitch !== undefined) {
    return {
      yaw: Number.isFinite(opts.yaw) ? opts.yaw : 0,
      pitch: Number.isFinite(opts.pitch) ? opts.pitch : 0,
    }
  }
  return undefined
}

/** 「等轴 yaw−35 pitch32」这种人话，摘要和工具返回都用它。 */
export function describeView(camera) {
  if (!camera) return '默认视角'
  const name = Object.keys(VIEWS).find((key) => VIEWS[key].yaw === camera.yaw && VIEWS[key].pitch === camera.pitch)
  if (name) return `${VIEW_LABEL[name]}（${name}）`
  return `yaw ${Math.round(camera.yaw)}° pitch ${Math.round(camera.pitch)}°`
}

/** 板是谁画的：主代理自己写的不提，子代理写的才标出来。 */
export function authorshipText(board) {
  const list = Array.isArray(board && board.contributors) ? board.contributors : []
  if (list.length === 0) return ''
  const names = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : ''
    if (name && !names.includes(name)) names.push(name)
  }
  if (names.length === 0) return ''
  return `${names.join('、')}（子代理）`
}

function pointText(at) {
  if (!Array.isArray(at)) return ''
  return `(${at.map((value) => Math.round(value * 10) / 10).join(',')})`
}

/**
 * 给人的摘要；模型读到的就是这段文字。
 *
 * `options.previous` 是**上一版**的板：传进来才查「认可过的构型有没有被改坏」。
 * 不传就只算当前这一版能算的东西——不能因为拿不到上一版就把不变量检查当成通过。
 */
export function digestText(board, paths, options) {
  const opts0 = options && typeof options === 'object' ? options : {}
  const summary = summarize(board)
  const report = linkReport(board)
  const title = board.title ? `「${board.title}」` : ''
  const view = VIEW_LABEL[board.view] || VIEW_LABEL.iso
  const level = Number.isInteger(summary.level) ? LEVEL_LABEL[summary.level] : LEVEL_LABEL[0]
  const joint = report.links.length ? ` · 接头 ${report.links.length}` : ''
  const mechs = mechsOf(board)
  const power = mechs.length ? ` · 传动 ${mechs.length}` : ''
  const lines = [
    `DRAFT${title} rev ${board.rev} · ${level} · ${view} · ${summary.count} 件 · 平均 ${Math.round(
      summary.average * 100,
    )}%${joint}${power}`,
  ]

  // 分层一览：壳 / 固定 / 传动 / 执行。画板按这四种分组，可以单独隐藏某一层。
  const counts = roleCounts(board.parts)
  const layered = Object.keys(ROLES)
    .filter((key) => counts[key] > 0)
    .map((key) => `${ROLES[key].label} ${counts[key]}`)
  if (layered.length > 1) lines.push(`分层：${layered.join(' · ')}`)

  board.parts.forEach((part, index) => {
    let line = ` ${index + 1} ${part.id || `p${index + 1}`}`
    if (part.label) line += ` ${part.label}`
    const spec = SHAPES[part.shape]
    line += spec && spec.mech ? ` · ${shapeText(part)}` : ` · ${part.shape} · ${dimsText(part)}`
    line += ` · ${part.color} · ${Math.round(part.confidence * 100)}%`
    if (part.role && ROLES[part.role]) line += ` · ${ROLES[part.role].label}`
    if (part.desc) line += ` ·「${part.desc}」`
    const features = featuresText(part)
    if (features) line += ` · ${features}`
    const taps = tapsText(part)
    if (taps) line += ` · ${taps}`
    if (part.place && part.place.hostId) {
      // 装到孔上和面贴面是两回事，摘要里得分开说。
      // 以前这里不看 hole，一律印「贴 宿主/顶面」——可孔定位压根没碰那个面，
      // 模型回读时就会以为自己写的是面贴合，然后把 at 手算一遍去「修正」它。
      if (part.place.hole) {
        line += ` · 装 ${part.place.hostId}/${part.place.hole} 孔里`
        if (part.place.gap) line += ` 离孔口${Math.round(part.place.gap)}mm`
      } else {
        line += ` · 贴 ${part.place.hostId}/${part.place.on}（${part.place.face}面）`
        if (part.place.at && (part.place.at[0] || part.place.at[1])) {
          line += ` 偏(${Math.round(part.place.at[0])},${Math.round(part.place.at[1])})`
        }
      }
    }
    if (part.insert && part.insert.host) line += ` · 镶 ${part.insert.host}/${part.insert.feature}`
    // mount 是「套在谁身上」：写明宿主与轴向偏移，模型回读摘要时才知道这一件是套装件、
    // 坐标是算出来的——别去改它的 at，改了下一版也会被重算回去。
    if (part.mountedOn && part.mountedOn.host) {
      line += ` · 套 ${part.mountedOn.host}`
      if (part.mountedOn.along) line += ` 偏${Math.round(part.mountedOn.along)}mm`
    }
    if (part.confidence < 0.4) line += ' · 未定'
    lines.push(line)
  })

  if (report.links.length) {
    const text = report.links
      .map((link) => {
        const joined = `${link.a}${link.auto ? '≈' : '–'}${link.b} ${LINK_LABEL[link.kind] || link.kind}`
        return link.gap > 0.5 ? `${joined} 间${link.gap}` : joined
      })
      .slice(0, 6)
      .join('、')
    lines.push(`接：${text}${report.links.length > 6 ? ' …' : ''}`)
  }

  if (mechs.length) {
    const text = mechs
      .slice(0, 6)
      .map((mech) => mechText(mech, board.parts))
      .filter(Boolean)
      .join('、')
    lines.push(`传动：${text}${mechs.length > 6 ? ' …' : ''}`)
    // 给了转速的那一件是源，这条线上一转，下游每一件的转速和转向都是算出来的。
    const drive = driveText(board)
    if (drive) lines.push(`转速：${drive}`)
  }

  // 运转这一行**不挂在 mechs 下面**：链路断掉的时候恰恰一条声明都没有，
  // 而那正是最需要说「电机在转、刀盘不转」的时候。只要板上有会转的件就说。
  // 转速是「按传动比该转多快」，仿真是「带上摩擦和负载实际能转多快」——后者才看得见断链。
  if (board.parts.some((part) => SPIN_SHAPES.includes(part.shape))) {
    const sim = simulate(board, { duration: 2 })
    const simLine = simulateText(sim)
    if (simLine) {
      const still = sim.unreached.length
      lines.push(`运转：${simLine}${still ? ` · ${still} 件没被带起来` : ''}`)
    }
  }

  if (report.open.length) {
    const text = report.open
      .slice(0, 4)
      .map((port) => {
        const near = port.nearest
          ? `（最近 ${port.nearest.ref} 距 ${port.nearest.gap}${port.nearest.aligned ? '，同轴' : '，不同轴'}）`
          : ''
        return `${port.ref}${port.dia ? ` ⌀${Math.round(port.dia)}` : ''} @${pointText(port.at)}${near}`
      })
      .join('；')
    lines.push(`未接：${text}${report.open.length > 4 ? ` …共 ${report.open.length} 处` : ''}`)
  }

  if (summary.low.length) {
    lines.push(`未定：${summary.low.map((item) => `${item.label} ${Math.round(item.confidence * 100)}%`).join('、')}`)
  }
  // 检查：穿模 / 摆放角度 / 传动的轴 / 该贴的没贴住。摘要里直接说出来，
  // 模型不用专门调一次 draft_check 才知道自己画歪了。
  const checked = opts0.report || inspectBoard(board)
  const tally = checked.counts
  // 只把 error 计入「检查：」那一行。fitlike 是「几何上重叠但多半是配合」，
  // 一块真实装配上有一百多条；混进这一行，用户看到的永远是「穿模 320」，
  // 而真正需要动手的那几条被埋掉——这一轮修的就是这件事。
  const total =
    tally.clash + tally.tilt + tally.axis + tally.fit + (tally.drive || 0) + (tally.mesh || 0)
  if (total > 0) {
    const bits = []
    if (tally.clash) bits.push(`穿模 ${tally.clash}`)
    if (tally.tilt) bits.push(`角度 ${tally.tilt}`)
    if (tally.axis) bits.push(`轴不平行 ${tally.axis}`)
    if (tally.fit) bits.push(`没贴住 ${tally.fit}`)
    if (tally.drive) bits.push(`传动对不上 ${tally.drive}`)
    // 「看着是蜗杆副、中心距却不对」不属于穿模也不是轴不平行：它是一条断链。
    // 漏掉它，摘要里就只剩几百条穿模，用户永远看不到「电机转、刀盘不转」的原因。
    if (tally.mesh) bits.push(`咬不上 ${tally.mesh}`)
    lines.push(`检查：${bits.join(' · ')} —— 详细调 draft_check`)
    // 头两条直接给出来：多数时候看这两条就能改完。
    // issues 已按「值不值得改」排过序，断链在最前。
    for (const issue of checked.issues.slice(0, 2)) lines.push(` · ${issue.message}`)
  }
  // 缺特征那一类单独一行：它们是「还没细化」，不是「装错了」，
  // 和上面那行混在一起，用户分不清这版到底是画歪了还是没画完。
  const unfinished = (tally.bore || 0) + (tally.buried || 0) + (tally.fasten || 0)
  if (unfinished > 0) {
    const bits = []
    if (tally.bore) bits.push(`缺内孔 ${tally.bore}`)
    if (tally.buried) bits.push(`埋进实体 ${tally.buried}`)
    if (tally.fasten) bits.push(`螺孔空着 ${tally.fasten}`)
    lines.push(`待细化：${bits.join(' · ')} —— 补 features / insert / 螺钉，不是撞了`)
  }
  // 配合那种也不进「检查：」，但要说一句，否则用户会以为检查器漏看了：
  // 真实装配上几十上百处重叠本来就是轴穿孔、面贴合。
  if (tally.fitlike > 0) {
    lines.push(`配合：${tally.fitlike} 处体积重叠按配合处理（同轴贯穿/孔轴/贴面），不算干涉`)
  }
  // 材质与估重。
  //
  // 以前摘要里**一个材料字都没有**，于是「164 件」旁边的重量读数
  // 看着像结论，其实只说明「什么都没写，全按钢算」。一块写着竹管、
  // 铝型材的板子按全钢算能报出真值两倍的重量，使用者没有任何办法知道。
  //
  // 第一版这行写的是「估重 0.6 kg（9 件有材料）」——**那是全机 164 件里 9 件的和**。
  // 一台一百多件的机器报出 0.6 kg，比不报还误导：它看着像整机重量。
  // 现在按**有效材质**把全板加起来，再说清其中多少是推断的、多少是兜底的，
  // 读者才知道这个数能信几分。
  {
    const guessed = board.parts.filter((part) => part.materialFrom)
    const missing = board.parts.filter((part) => !part.material)
    const weighed = board.parts.filter((part) => part.material)
    const totalMass = board.parts.reduce((sum, part) => sum + massOf(part), 0)
    const bits = []
    if (totalMass > 0) bits.push(`整机估重 ${totalMass.toFixed(1)} kg`)
    if (guessed.length) {
      const kinds = [...new Set(guessed.map((part) => {
        const found = materialOf(part.material)
        return found ? found.label : part.material
      }))]
      bits.push(`${guessed.length} 件按件名推断（${kinds.join('/')}）`)
    }
    if (missing.length) bits.push(`${missing.length} 件没写材料按钢算`)
    if (bits.length) lines.push(`材料：${bits.join(' · ')}`)

    // 认得出名字的材料按材质给一行构成：一眼看出「这台机器主要是铝还是钢」。
    if (weighed.length) {
      const tally = {}
      for (const part of weighed) {
        const found = materialOf(part.material)
        const label = found ? found.label : part.material
        tally[label] = (tally[label] || 0) + 1
      }
      const entries = Object.entries(tally).sort((a, b) => b[1] - a[1])
      if (entries.length > 1) {
        lines.push(`材质：${entries.map(([label, count]) => `${label} ${count}`).join(' · ')}`)
      }
    }
  }
  if (board.note) lines.push(`备注：${board.note}`)
  // ---- 设计状态与调度 ------------------------------------------------------
  //
  // 这一段取代了上一版的 `assess()` 那两行「进度：■■■□□□□（3/7）」。
  //
  // 为什么换掉：
  //   · 用户明确反对「照着一个阶段数字补越来越不重要的细节」——进度条会让人
  //     （和模型）盯着数字，而不是盯着还欠什么。
  //   · 更糟的是那个数字**是假的**：它从「板上已经有什么」推出来，于是
  //     「一个根本没建出来的机构」永远不会让它下降。实测三轴铣床板驱动 Y 电机，
  //     丝杠转、鞍座不动，进度照样 100%「这版可以导出」。
  //
  // 现在给的是：阶段（视图，没有分母）+ 结清率（分母是当前交付等级要求的义务）
  // + 第一条断点 + 怎么试 + 已经拿到什么证据。
  // `previous` 传进来才查不变量：认可过的构型被改坏要排在最前面。
  //
  // 调度本身走 `scheduleOf` —— 右栏面板读的是**同一个函数**。
  // 以前这里是内联调用，于是面板那边根本没得看；两边各写一遍就一定会分家。
  if (board.design) {
    if (opts0.step && opts0.step.ok && !designIsEmpty(board.design)) {
      const text = nextStepText(opts0.step)
      if (text) lines.push(text)
    } else {
      const step = scheduleOf(board, opts0.previous)
      if (step === SCHEDULE_UNSET) {
        // 还没登记意图。这是**正常的起步状态**，不是故障。
        //
        // 以前这里和「调度真的抛了」共用一句话，于是每一块新板的第一行都是
        // 「调度出错了」——一块三百件的板打开就被告知程序坏了。
        // 现在说清是什么状态、下一步该做什么（和调度给出的 no-intent 是同一件事，
        // 只是这一句在**还没法调度**的时候也要能印出来）。
        lines.push('阶段：还没登记设计意图（调 draft_design 说清要做什么、量谁相对谁）')
      } else if (step) {
        const text = nextStepText(step)
        if (text) lines.push(text)
      } else {
        // 调度算崩了不能把整份摘要带走：摘要还要给用户看零件表。
        lines.push('阶段：（调度出错了：算不出下一步，看右栏面板）')
      }
    }
  }
  // 设计状态里的告警单独一行：它们不是几何问题，混进「注意：」会让人以为形状算错了。
  if (Array.isArray(board.designWarnings) && board.designWarnings.length) {
    lines.push(`设计状态：${board.designWarnings.slice(0, 3).join('；')}${board.designWarnings.length > 3 ? ' …' : ''}`)
  }
  // 已认可的决定：**用户说过的**要能一眼看到，否则下一轮很容易又改回去。
  const approved = (board.design && Array.isArray(board.design.decisions) ? board.design.decisions : []).filter(
    (item) => item && item.status === 'approved',
  )
  if (approved.length) {
    const items = approved.slice(0, 4).map((item) => {
      const locked = item.invariants && item.invariants.length
      return `${item.label}${locked ? `（锁 ${item.invariants.length} 条）` : '（没有不变量，改坏了检测不出来）'}`
    })
    lines.push(`已认可：${items.join('；')}${approved.length > 4 ? ' …' : ''}`)
  }
  // 外包工单：派出去的那几件卡在哪。
  //
  // 这一段和调度里的 order-* 分工不同：调度只报**一条**最该做的；
  // 摘要里把这个板上所有在途工单列出来，主代理才不用去翻 design.orders。
  const orderLines = ordersText(board.design && board.design.orders, board.rev, board)
  if (orderLines) lines.push(`外包：\n${orderLines}`)
  // 子代理画的板：主代理回读到的是「谁画的」，不然它会以为是自己画的。
  const authored = authorshipText(board)
  if (authored) lines.push(`作者：${authored}`)
  if (board.workspaceSave?.status === 'failed') lines.push('工作区未同步，当前版本仅保存在会话板。')
  if (board.workspaceSave?.status === 'candidate') lines.push('原稿已保留，本次写入独立候选。')
  if (board.workspaceFile && board.workspaceSave?.status !== 'failed') lines.push('文件：' + board.workspaceFile)
  if (Array.isArray(board.warnings) && board.warnings.length) {
    lines.push(`注意：${board.warnings.slice(0, 3).join('；')}${board.warnings.length > 3 ? ' …' : ''}`)
  }
  if (paths) {
    lines.push(`看：${paths.digest} · ${path.join(paths.render, `rev-${board.rev}.png`)}`)
  }
  return lines.join('\n')
}

export async function writeDigest(dir, text) {
  const paths = await ensureDirs(dir)
  await writeAtomic(paths.digest, `${text}\n`)
  return paths.digest
}

/**
 * 交付文件：`.draftboard` 是这个插件的私有格式（JSON 外壳 + 自描述头），
 * 落在用户工作区的 `drafts/` 下，一路随会话走。它有两个读者：
 *   人 —— 在对话末尾点一下，由 DSH 的文档预览分派到本插件注册的渲染器；
 *   下一轮的模型 —— 纯文本，读得懂，改得动。
 */
export const DRAFT_FILE_FORMAT = 'dsh-draft/1'

export function draftSlug(title) {
  const raw = String(title || '').trim() || 'draft'
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
  return (cleaned || 'draft').slice(0, 48)
}

/**
 * 私有格式的正文：自描述 + 完整可重算的零件表。
 *
 * R11：这个文件**漏了一半的板**。
 *
 * 它是这个插件唯一的交付物，persona 里写着「看得见、量得出、能重开接着做」。
 * 但它只写 parts/links —— `params` / `batches` / `design` 三个都不在里面：
 *
 *   · `params` 丢了 → `parts[].expr` 里的 `{dims:["baseW"]}` 变成悬空引用。
 *     下一版改 `baseW`，什么都不动。参数化名存实亡，而且**不报错**。
 *   · `batches` 丢了 → 「所有压板都算配合」这类规则没了，新加的件不会自动命中。
 *   · `design` 丢了 → 用户登记过什么、认可过哪个布局、还欠什么，全部归零。
 *     这是最要命的一条：下一个会话拿到文件，看到的是「这块板还没有登记意图」，
 *     于是它要么重问一遍用户已经答过的问题，要么**按自己的理解重画**——
 *     而用户说的是「接着做」。
 *
 * 为什么不带：当年 `design` 还没进板（R3 才加的），这份格式是照着当时的板面写的，
 * 后来板上加了新区，这份手抄的字段表没跟着长。**手抄的字段表一定会跟板上新增的字段分家**，
 * 所以这里改成**默认转发**：板上有的区，除非在 `DRAFT_FILE_OMIT` 里写明理由，
 * 否则一律带出去。新增一个区不用回来改这个函数——这样同一类 bug 不会换个字段名再来一遍。
 *
 * 老文件没有这几个键，读回来是 undefined —— 打开旧板的行为一个字都没变。
 */

/**
 * 板上**故意不写进交付文件**的字段，以及理由。
 *
 * 这是一张「要写理由才能通过的黑名单」，不是白名单：
 * 反过来做（列「要带哪些」）正是原来那个 bug 的形状——新加的区默认被丢掉，而且没人发现。
 */
export const DRAFT_FILE_OMIT = {
  // 下面这些都是 Host 侧的记账，换个会话/换台机器就没意义了：
  // 它们描述的是「这块板在这个安装里的位置」，不是「这台机器是什么」。
  rev: '文件头已经把 rev 写成自描述字段了；再抄一份会出现两个版本号，谁对不上都说不清',
  workspaceFile: '这台机器上的绝对路径，进了文件换台机器就是错的',
  workspaceBinding: '仅用于本机文件归属和写入前的摘要核对',
  workspaceSave: '本次保存结果仅对本机工作区有效',
  pngHash: '渲染缓存的位置信息，不是板的内容',
  sessionId: '会话 id，跨会话复用会指向一个不相干的会话',
  contributors: '谁改过这块板的记录，属于会话历史不属于板本身',
  updatedBy: '最后一次是谁改的，同样属于会话历史；换个会话读回来只会误导人',
  warnings: '上一次调用的临时告警，重放出来会让人以为现在还有问题',
  designWarnings: '和 warnings 同理：它们是某一次登记的产物，不是板的稳定属性',
  schema: '板内格式版本，已经由文件头的 format/kind 表达',
}

export function draftFileText(board) {
  const summary = summarize(board)
  const out = {
    format: DRAFT_FILE_FORMAT,
    kind: 'draft-board',
    title: board.title || '',
    // 文件头这几行是给人看的自描述，和板上同名区间名不同义，先写死。
    rev: board.rev,
    level: summary.level,
    levelLabel: LEVEL_LABEL[summary.level] || LEVEL_LABEL[0],
    view: board.view || 'iso',
    updatedAt: board.updatedAt || '',
    note: board.note || '',
    parts: board.parts,
    links: Array.isArray(board.links) ? board.links : [],
  }
  // 其余区默认转发（空值不写：老文件本来也没有，凭空多出一行 {} 是噪音）。
  for (const key of Object.keys(board)) {
    if (key in out || key in DRAFT_FILE_OMIT) continue
    const value = board[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value) && !value.length) continue
    if (typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length) continue
    // 空的 design 空壳不带：它只表示「还没登记」，带上反而会让下一个会话
    // 以为登记过（`designIsEmpty` 是唯一该判这件事的地方）。
    if (key === 'design' && designIsEmpty(value)) continue
    out[key] = value
  }
  return `${JSON.stringify(out, null, 1)}\n`
}

// 旧板没有摘要时，仅允许更新字节与旧版导出完全一致的文件。
export function saveWorkspaceDraft({ board, previous, dir, cwd, slug, targetFile }) {
  const binding = previous?.workspaceBinding
  const prior = binding?.file || previous?.workspaceFile
  const owner = sha256(path.resolve(dir))
  const explicit = typeof targetFile === 'string' && path.isAbsolute(targetFile)
    && path.extname(targetFile).toLowerCase() === '.draftboard'
    ? targetFile
    : null
  const fresh = explicit || (cwd ? path.resolve(cwd, 'drafts', slug + '.draftboard') : null)
  let file = prior || fresh
  if (!file) return { status: 'internal' }

  const text = draftFileText(board)
  const digest = sha256(text)
  const validPath = path.isAbsolute(file) && path.extname(file).toLowerCase() === '.draftboard'
  const disk = validPath ? snapshot(file) : null
  const matches = prior && disk && (binding
    ? binding.owner === owner && (binding.file === previous.workspaceFile || previous.workspaceSave?.status === 'failed') &&
      binding.digest === sha256(disk)
    : disk.equals(Buffer.from(draftFileText(previous))))
  const conflict = prior ? !matches : disk !== null
  if (conflict) {
    if (!fresh) throw new Error('原稿已变化，缺少另存候选的工作目录')
    file = fresh.slice(0, -path.extname(fresh).length) + '.candidate-' + randomUUID() + '.draftboard'
  }
  commitFile(file, conflict ? null : disk, text)
  board.workspaceFile = file
  board.workspaceBinding = { owner, file, digest, rev: board.rev }
  return { status: conflict ? 'candidate' : 'saved', digest, file }
}


/**
 * 调度结果：**摘要文本和右栏面板共用的那一份**。
 *
 * 为什么要有这个函数而不是各处自己调 `nextStep`：
 *   R3 把摘要里的「进度：■■■□□□□」换成了 `nextStep`，但那一步只改了**文字那边**。
 *   右栏（人在看的那半边）仍然只有「板上有什么」——件数、平均置信度、接了几个端口。
 *   于是同一块板，模型读到的下一句是「鞍座没被丝杠带动」，用户右栏看到的却是
 *   一串绿油油的进度条。**两条信息源，一个深一个浅，久了必然互相打脸。**
 *   这正是 R4 里 `fitsThroughHole` 写两份、一份对一份错的重演，所以这次从源头合并：
 *   `digestText`（模型看）和 `boardState`（人看）都从这里拿同一个对象。
 *
 * 出错返回 `null` 而不是抛：调度算崩不能把整份摘要和整个面板带走——
 * 零件的几何信息还要给用户看。调用方各自决定怎么显示 `null`。
 *
 * R11：`null` 原来有两个来源，而调用方把它们都说成「调度出错了」——
 *   · 这块板**还没登记意图**（`designIsEmpty`）——这是每一块新板的正常状态；
 *   · 调度**真的抛了**——这才是出错。
 * 实测后果：4 块真实板、以及任何一个刚开的会话，摘要第一行永远写着
 * 「阶段：（调度出错了：算不出下一步，看右栏面板）」。一块三百件、几何完全正常的板，
 * 一打开就被告知程序坏了。而且它把自己的正常状态报成故障，用户会去查一个不存在的 bug。
 * 现在两种情形分开返回：见 `SCHEDULE_UNSET`。
 */
export const SCHEDULE_UNSET = Symbol('schedule-not-registered')

export function scheduleOf(board, previous) {
  if (!board || !board.design) return SCHEDULE_UNSET
  // 「有 design 这个键」不等于「登记了意图」：normalize 总会造一个空壳。
  // 真正的判据是 designIsEmpty —— 否则一块什么都没说的板会被投影出一个
  // 空 design，右栏以为它登记过，于是画出一片「没问题」。
  if (designIsEmpty(board.design)) return SCHEDULE_UNSET
  try {
    const step = nextStep(board, { previous })
    return {
      // `ok` 必须带：`nextStepText` 第一行就是 `if (!step || !step.ok) return ''`。
      //
      // 这一条踩过一次，症状很难看：为了「只挑面板用得上的字段」而裁出一个
      // 近似对象，漏掉了 `ok`，于是**摘要里整整一段调度凭空消失**，
      // 而且不报错——摘要只是变短了，谁也说不出发了什么。
      // 所以这里不再「凭印象挑字段」，而是**保留 nextStep 的完整契约**：
      // 同一个对象既喂 `nextStepText`（摘要），也喂右栏面板。
      ok: true,
      phase: step.phase,
      phaseLabel: step.phaseLabel,
      item: step.item,
      queued: step.queued,
      done: step.done,
      completion: step.completion,
      // probe 里装着「实测 vs 预期」原文，右栏要显示的就是这一行。
      // 整个对象塞进 /state 会让响应膨胀（164 件板 85KB 已经不小），
      // 所以只挑面板真用得上的字段 —— 但 `ok` 之外一个都不许省。
      probe: step.probe
        ? {
            ok: step.probe.ok !== false,
            status: step.probe.status || '',
            target: step.probe.target || '',
            frame: step.probe.frame || '',
            quantity: step.probe.quantity || '',
            expected: step.probe.expected === undefined ? null : step.probe.expected,
            actual: step.probe.actual === undefined ? null : step.probe.actual,
            tol: step.probe.tol === undefined ? null : step.probe.tol,
            unit: step.probe.unit || '',
            why: step.probe.why || '',
            // `measureText` 读的就是这几个字段——缺了它就静默不印那一行。
            notes: Array.isArray(step.probe.notes) ? step.probe.notes : [],
            targetId: step.probe.targetId || step.probe.target || '',
            measured: step.probe.measured || null,
            // 「哪些件动了、哪些该动不动」是诊断的核心，但只留名字和数字。
            moved: (Array.isArray(step.probe.movedParts) ? step.probe.movedParts : []).slice(0, 12).map((part) => ({
              id: part.id,
              label: part.label,
              moved: part.moved,
              angle: part.angle,
            })),
            fixedMoves: (Array.isArray(step.probe.fixedMoves) ? step.probe.fixedMoves : []).slice(0, 12).map((part) => ({
              id: part.id,
              label: part.label,
              moved: part.moved,
            })),
          }
        : null,
      counts: step.counts || {},
      parts: step.parts || 0,
      roles: step.roles || {},
    }
  } catch {
    return null
  }
}

/** 画板半边用的状态投影（不含 PNG 字节）。 */
export function boardState(board, paths, revisions, options) {
  const summary = summarize(board)
  const opts = options && typeof options === 'object' ? options : {}
  // 摘要文本和这块面板必须说同一件事 —— 见 scheduleOf 的注释。
  const schedule = scheduleOf(board, opts.previous)
  return {
    ok: true,
    rev: board.rev,
    title: board.title || '',
    note: board.note || '',
    view: board.view || 'iso',
    level: summary.level,
    levelLabel: LEVEL_LABEL[summary.level] || LEVEL_LABEL[0],
    updatedAt: board.updatedAt || '',
    count: summary.count,
    average: summary.average,
    low: summary.low,
    features: summary.features,
    ports: summary.ports,
    connected: summary.connected,
    mechs: summary.mechs,
    links: Array.isArray(board.links) ? board.links : [],
    warnings: Array.isArray(board.warnings) ? board.warnings : [],
    // ---- 设计状态与调度（R5：右栏要能答「我在做一台什么机器」）--------------
    //
    // 只给面板真画得出来的部分。`design` 原样塞进来是危险的：evidence 里装着
    // 每一轮的预期/实测原文，obligations 按交付等级派生，两块加起来能到几十 KB，
    // 而面板只显示其中几行。所以这里**按用途裁**，不按结构裁。
    //
    // 注意 `design` 本身仍然完整地存在板里（落盘不动），这里只是投影。
    // 和 scheduleOf 用同一个判据：空壳当「没登记」，否则面板会以为登记过。
    design: board.design && !designIsEmpty(board.design)
      ? {
          requirements: board.design.requirements || {},
          // 「哪些是用户说的、哪些是模型假设的」—— 侧栏要一眼分得开。
          modules: (Array.isArray(board.design.modules) ? board.design.modules : []).map((item) => ({
            id: item.id,
            label: item.label || '',
            frame: item.frame || '',
            parts: Array.isArray(item.parts) ? item.parts : [],
          })),
          ports: (Array.isArray(board.design.ports) ? board.design.ports : []).map((item) => ({
            id: item.id,
            module: item.module || '',
            label: item.label || '',
            mate: item.mate || '',
          })),
          relations: (Array.isArray(board.design.relations) ? board.design.relations : []).map((item) => ({
            a: item.a,
            b: item.b,
            kind: item.kind || '',
            // 几何定位 / 自由度 / 运动转换 / 刚性连接 / 支承 —— 这张分类是 R1 的交付物。
            freedom: item.freedom || '',
            note: item.note || '',
          })),
          decisions: (Array.isArray(board.design.decisions) ? board.design.decisions : []).map((item) => ({
            id: item.id,
            label: item.label || '',
            status: item.status || '',
            scope: item.scope || '',
            // 这一条是**用户说的**还是模型假设的。面板拿它上色：
            // 「哪些是我说的，哪些是它先假设的」要能一眼分得开。
            from: item.from || '',
            invariants: Array.isArray(item.invariants) ? item.invariants : [],
          })),
          obligationCount: Array.isArray(board.design.obligations) ? board.design.obligations.length : 0,
          evidenceCount: Array.isArray(board.design.evidence) ? board.design.evidence.length : 0,
        }
      : null,
    // 调度：阶段 / 断在哪 / 怎么试 / 已拿到什么证据 / 结清率。
    // 摘要文本读的是同一个对象（见 scheduleOf），所以面板和模型不会各说一套。
    //
    // `SCHEDULE_UNSET` 在这里换成 `null`：Symbol 是 truthy，但它进不了 JSON
    // （`JSON.stringify` 直接把 Symbol 值丢掉），于是面板收到的不是「还没登记」
    // 而是**这个字段压根不存在**——前端分不清「没数据」和「字段名改了」。
    schedule: schedule === SCHEDULE_UNSET ? null : schedule,
    parts: board.parts.map((part) => ({
      id: part.id,
      label: part.label,
      desc: part.desc || '',
      shape: part.shape,
      teeth: part.teeth,
      starts: part.starts,
      slots: part.slots,
      // 螺旋角决定斜齿/人字齿画出来什么样：漏了它，右栏预览和模型看到的图就不是一回事。
      helix: part.helix,
      dims: part.dims,
      extent: part.extent,
      hole: part.hole,
      at: part.at,
      rot: part.rot,
      oblique: part.oblique === true,
      color: part.color,
      confidence: part.confidence,
      alpha: part.alpha,
      auto: part.auto === true,
      features: Array.isArray(part.features) ? part.features : [],
      ports: Array.isArray(part.ports) ? part.ports : [],
      insert: part.insert || null,
      place: part.place || null,
    })),
    revs: revisions || [],
    digest: digestText(board, paths),
    views: Object.keys(VIEWS),
    // 这块板在磁盘上的真实位置。右栏那个「复制路径」按钮就靠它。
    //
    // 只给**路径**，不给文件内容：用户要的是「去资源管理器里打开」「贴到终端」，
    // 而这些路径本来就是本机的（DSH_HOME 下），不是秘密。
    // 出厂是绝对路径——相对路径在这里没用，粘贴出去找不到东西。
    paths: paths
      ? {
          dir: paths.dir,
          current: paths.current,
          history: paths.history,
          render: paths.render,
          digest: paths.digest,
        }
      : null,
  }
}
