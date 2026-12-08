#!/usr/bin/env node
/**
 * 生成两个产物（都别手改）：
 *   core.js   → client.js 里 __CORE 标记区（浏览器兜底渲染）
 *   core.js   → worker.js（渲染 Worker：投影 + 绘制）
 *
 *   node build.mjs          # 写入
 *   node build.mjs --check  # 只校验，不一致退出码 1
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const corePath = path.join(here, 'core.js')
const codecPath = path.join(here, 'meshcodec.js')
const designPath = path.join(here, 'design.js')
const promptsPath = path.join(here, 'prompts.js')
const clientPath = path.join(here, 'client.js')
const workerPath = path.join(here, 'worker.js')

const START = '    // __CORE_START__ 以下整段由 node build.mjs 从 core.js 生成，不要手改'
const END = '    // __CORE_END__'
const PLAIN_START = '// __PLAIN_CORE_START__'
const PLAIN_END = '// __PLAIN_CORE_END__'

/** 去掉 ESM 语法，好拼进普通脚本作用域。 */
function plain(source) {
  return source
    .replace(/^import [^\n]*from [^\n]*$/gm, '')
    .replace(/^import [^\n]*$/gm, '')
    // 合并产物的末尾有一行 `export { a, b, c }`（给 node 侧当 ESM 用）。
    // 拼进 client/worker 时必须去掉——那里是普通脚本，留着就是 SyntaxError。
    .replace(/^export \{[^}]*\}\s*$/gm, '')
    .replace(/^export (?=(?:async )?function |const |let |class )/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}

function indent(text, pad) {
  return text
    .split('\n')
    .map((line) => (line.length ? pad + line : line))
    .join('\n')
}

function buildClient(core) {
  const client = readFileSync(clientPath, 'utf8')
  const start = client.indexOf(START)
  const end = client.indexOf(END)
  if (start === -1 || end === -1 || end < start) throw new Error('client.js 缺少 __CORE 标记')
  // 网格编解码和 core 一起注入：浏览器侧解 STL/OBJ/GLB 用的是同一份代码。
  // 放在 core **之前**——core 里的 normalize 会调用 decodeMesh，函数声明会提升，
  // 但 const 不会，顺序摆在前面就不用去想提升的细节了。
  const codec = plain(readFileSync(codecPath, 'utf8'))
  // design.js 必须**在 core 之前**注入，而且和 codec 一样按下标顺序来。
  //
  // 这一条踩过一次，症状很难看出来：core.js 顶部 `import { normalizeDesign } from './design.js'`
  // 被 plain() 剥掉了（浏览器里没有模块系统），而 design.js 没被注入，于是
  // `normalize()` 在浏览器里调用一个未定义的 `normalizeDesign` —— 画板预览
  // 落到 catch 分支，显示成「这个文件不是一块 freecad 草稿」。
  // **node 侧全绿**，因为 node 走的是真 import。
  //
  // 浏览器里三个文件是**同一个作用域**（同一个 <script>），所以函数声明会提升，
  // 但 design.js 里的顶层 `const`（DESIGN_SCHEMA / DELIVERY_LEVELS…）不会——
  // 顺序必须排在 core 前面，和 codec 同一个理由。
  const design = plain(readFileSync(designPath, 'utf8'))
  // prompts.js 同理，也必须排在 core **之前**：core 的 `normalize()` 会调
  // `mergePrompts()` 保留板上的 `prompts` 区，而它里面的 `PROMPT_MAX_COUNT`
  // 是顶层 const。不注入的话，浏览器侧 `normalize()` 会在同一处抛
  // `mergePrompts is not defined`，而 node 侧全绿——和 design.js 那次一模一样的坑。
  const prompts = plain(readFileSync(promptsPath, 'utf8'))
  return (
    client.slice(0, start + START.length)
    + '\n'
    + indent(codec, '    ')
    + '\n'
    + indent(design, '    ')
    + '\n'
    + indent(prompts, '    ')
    + '\n'
    + indent(plain(core), '    ')
    + '\n'
    + client.slice(end)
  )
}

/** 渲染 Worker 的入口：投影 + 绘制 + 命中测试，主线程只发消息。 */
/**
 * 渲染 Worker 的入口：投影 + 绘制 + 命中测试 + 动画，主线程只发消息。
 *
 * 动画放在 Worker 里跑的原因：一帧要重投影 5 万个顶点，
 * 在主线程上会和「拖动视角」「输入框」抢同一条时间线，一卡全卡。
 * 主线程只发一条 {type:'anim', speeds}，之后每帧发时间戳，画家这边的活全在这儿。
 */
const WORKER_ENTRY = String.raw`// 渲染 Worker：投影和绘制都在这里跑，主线程只发消息、不碰像素。
// 这一段由 build.mjs 追加到 core.js 之后（同一作用域，直接调用）。
const workerState = {
  baseCtx: null,
  hoverCtx: null,
  width: 1,
  height: 1,
  dpr: 1,
  camera: { yaw: 35, pitch: 24 },
  zoom: 1,
  quality: 'settle',
  background: { css: '#f7f8fa', dark: false },
  compiled: null,
  frame: null,
  hover: -1,
  scheduled: false,
  lastKey: '',
  lastCompiled: null,
  lastMs: 0,
  // 动画：angles 是「这一刻每件转过的弧度」，主线程算好送进来；
  // 这是刻意的分工——动力学在主线程（要能被工具读到），画在这里（要每帧跑）。
  // offsets 是平移件（齿条）沿轴走了多少毫米，和转角分开两套。
  animating: false,
  posed: false,
  angles: null,
  offsets: null,
  timer: null,
  lastTick: 0,
}

function applyCanvasSize(canvas, width, height) {
  if (!canvas) return
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width
    canvas.height = height
  }
}

function workerPaint() {
  workerState.scheduled = false
  const state = workerState
  if (!state.baseCtx || !state.compiled) return
  const dpr = Math.min(state.dpr || 1, 2)
  const w = Math.max(1, Math.round(state.width))
  const h = Math.max(1, Math.round(state.height))
  const bgCss = state.background && state.background.css ? state.background.css : '#f7f8fa'
  const key = state.camera.yaw + '|' + state.camera.pitch + '|' + state.zoom + '|' + w + 'x' + h + '@' + dpr + '|' + (state.quality === 'motion' ? 'm' : 's') + '|' + bgCss
  if (!state.posed && state.lastKey === key && state.lastCompiled === state.compiled) {
    return
  }
  const started = Date.now()
  // 每一帧先把几何转到这一帧的姿态，再投影。poseBoard 只动可转件的顶点（这块板 0.3ms）。
  if (state.angles || state.offsets) poseBoard(state.compiled, state.angles, state.offsets)
  const frame = buildFrame(
    state.compiled,
    state.camera,
    state.zoom,
    { width: state.width, height: state.height, dpr: state.dpr },
    state.quality,
    state.background,
  )
  state.frame = frame
  const deviceWidth = Math.round(frame.width * frame.dpr)
  const deviceHeight = Math.round(frame.height * frame.dpr)
  applyCanvasSize(state.baseCtx.canvas, deviceWidth, deviceHeight)
  applyCanvasSize(state.hoverCtx && state.hoverCtx.canvas, deviceWidth, deviceHeight)
  paintFrame(state.baseCtx, frame)
  paintHover(state.hoverCtx, frame, state.hover)
  state.lastKey = state.posed ? '' : key
  state.lastCompiled = state.compiled
  state.lastMs = Date.now() - started
}

function workerSchedule() {
  if (workerState.scheduled) return
  workerState.scheduled = true
  // 合并同一批消息：拖动时会连发好几条 view，只画最后一帧。
  setTimeout(workerPaint, 0)
}

function workerStopAnimation() {
  const state = workerState
  if (state.timer !== null) {
    clearInterval(state.timer)
    state.timer = null
  }
  state.animating = false
}

self.onmessage = (event) => {
  const state = workerState
  const msg = event.data || {}
  switch (msg.type) {
    case 'boot': {
      state.baseCtx = msg.base ? msg.base.getContext('2d') : null
      state.hoverCtx = msg.hover ? msg.hover.getContext('2d') : null
      if (msg.camera) state.camera = msg.camera
      if (msg.zoom) state.zoom = msg.zoom
      if (msg.background) state.background = msg.background
      if (msg.width) state.width = msg.width
      if (msg.height) state.height = msg.height
      if (msg.dpr) state.dpr = msg.dpr
      if (msg.board) state.compiled = compileBoard(msg.board)
      state.lastKey = ''
      state.posed = false
      workerSchedule()
      self.postMessage({ type: 'ready' })
      break
    }
    case 'board': {
      workerStopAnimation()
      state.angles = null
      state.offsets = null
      state.posed = false
      state.lastKey = ''
      state.compiled = msg.board ? compileBoard(msg.board) : null
      state.hover = -1
      workerSchedule()
      break
    }
    case 'view': {
      if (msg.camera) state.camera = msg.camera
      if (typeof msg.zoom === 'number') state.zoom = msg.zoom
      if (msg.quality) state.quality = msg.quality
      if (msg.background) state.background = msg.background
      if (msg.width) state.width = msg.width
      if (msg.height) state.height = msg.height
      if (msg.dpr) state.dpr = msg.dpr
      workerSchedule()
      break
    }
    // 主线程算好了这一帧每件转多少度，送过来画。
    case 'pose': {
      state.angles = msg.angles || null
      state.offsets = msg.offsets || null
      state.posed = true
      if (msg.quality) state.quality = msg.quality
      workerPaint()
      self.postMessage({ type: 'frame-done' })
      break
    }
    // 停动画：把几何转回静止姿态，别停在半路上。
    case 'stop': {
      if ((state.angles || state.offsets) && state.compiled) poseBoard(state.compiled, {}, {})
      state.angles = null
      state.offsets = null
      state.posed = false
      state.lastKey = ''
      state.quality = 'settle'
      workerSchedule()
      break
    }
    case 'probe': {
      if (!state.frame) break
      const part = hitAt(state.frame, msg.x, msg.y)
      if (part !== state.hover) {
        state.hover = part
        paintHover(state.hoverCtx, state.frame, part)
        self.postMessage({ type: 'hover', part })
      }
      break
    }
    case 'leave': {
      if (state.hover !== -1) {
        state.hover = -1
        if (state.frame) paintHover(state.hoverCtx, state.frame, -1)
        self.postMessage({ type: 'hover', part: -1 })
      }
      break
    }
    case 'stats': {
      self.postMessage({ type: 'stats', ms: state.lastMs, items: state.frame ? state.frame.items : 0 })
      break
    }
    default:
      break
  }
}

self.postMessage({ type: 'boot-ok' })`

function buildWorker(core) {
  return `/* 由 node build.mjs 生成，不要手改：投影 + 绘制全在 Worker 里跑，主线程只发消息。 */
'use strict'
${plain(readFileSync(codecPath, 'utf8'))}
${plain(readFileSync(designPath, 'utf8'))}
${plain(readFileSync(promptsPath, 'utf8'))}
${plain(core)}

${WORKER_ENTRY}`
}

const core = readFileSync(corePath, 'utf8')
const nextClient = buildClient(core)
const nextWorker = buildWorker(core)

if (process.argv.includes('--check')) {
  if (readFileSync(clientPath, 'utf8') !== nextClient) {
    console.error('client.js 与 core.js 不一致；运行 node build.mjs')
    process.exit(1)
  }
  if (readFileSync(workerPath, 'utf8') !== nextWorker) {
    console.error('worker.js 与 core.js 不一致；运行 node build.mjs')
    process.exit(1)
  }
  console.log('client.js / worker.js 与 core.js 一致')
  process.exit(0)
}

writeFileSync(clientPath, nextClient)
writeFileSync(workerPath, nextWorker)
console.log(`已生成 client.js 与 worker.js（core.js ${(core.length / 1024).toFixed(1)} KB）`)

