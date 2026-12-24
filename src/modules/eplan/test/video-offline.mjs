// 离线验证视频摘要：不需要 DSH、不需要 EPLAN。
// 用一个假的 ctx 跑真实视频，检查「切阶段 → 逐张图 → 摘要文字」这条装配线，
// 以及 server/video.mjs 里几个纯函数（切段/取帧时刻/时长格式）。
//
//   node test/video-offline.mjs [视频路径]
//
// 2026-11-23 改版：工具不再返回 JSON + 关键帧，而是返回 <video-digest> 文字 + 逐张图。
// 旧断言（digest.steps / frames / region）随之作废，这里按新契约重写。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import * as mod from '../preset/video-tool.js'
import { clock, planStages, renderDigest, stableTime } from '../server/video.mjs'
const { apply } = mod

/** 找一段现成的测试视频：优先命令行参数，其次桌面的 eplan 目录。 */
function pickVideo() {
  if (process.argv[2]) return process.argv[2]
  for (const folder of [join(homedir(), 'Desktop', 'eplan'), join(homedir(), 'Desktop', '工程自动化')]) {
    if (!existsSync(folder)) continue
    const found = readdirSync(folder).find((entry) => /\.(mp4|mkv|mov)$/i.test(entry))
    if (found) return join(folder, found)
  }
  return null
}

const checks = []
function check(name, ok, detail) {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`)
}

// ── 纯函数 ────────────────────────────────────────────────────────────────
check('clock 把秒格式化成分:秒', clock(248.15) === '4:08' && clock(0) === '0:00', `${clock(248.15)}`)

// 合成一段「一页画 90 秒 → 换页 → 再画 90 秒」的采样：只有两处大变化。
const series = {
  canvas: [],
  strip: [],
}
for (let t = 1; t <= 180; t += 1) {
  const boundary = t === 90 || t === 91
  series.canvas.push({ t, mean: boundary ? 120 : 1, changed: boundary ? 0.95 : 0.01 })
  series.strip.push({ t, mean: boundary ? 140 : 0.4, changed: boundary ? 0.97 : 0.002 })
}
const SEGMENTS = planStages(series, { duration: 180 }, 4)
check('planStages 按强边界切段', SEGMENTS.length === 4 && SEGMENTS[1].t1 === 90, SEGMENTS.map((s) => `${s.t0}-${s.t1}`).join(' '))
check('planStages 覆盖全长', SEGMENTS[0].t0 === 0 && SEGMENTS[SEGMENTS.length - 1].t1 === 180)
check('planStages 段数不超过上限', planStages(series, { duration: 180 }, 1).length === 1)
check('planStages 上限 2 时也守住', planStages(series, { duration: 180 }, 2).length === 2)
const late = stableTime({ t0: 0, t1: 100, seconds: 100 }, { canvas: series.canvas.slice(0, 99) })
check('stableTime 靠后取（越画越全）', late >= 80, `t=${late}`)

const rendered = renderDigest({
  meta: { duration: 100, width: 1920, height: 1080, fps: 20 },
  pages: [{ index: 1, t0: 0, t1: 100, seconds: 100, shotAt: 60, shot: { path: 'x.png', visiblePath: 'x.png' } }],
  speech: { verdict: 'none', headline: '无', note: '全片 1:40 没有可识别的语音。', transcript: [], totalSeconds: 0, coverage: 0 },
  visibleDir: 'C:\\tmp',
})
// 摘要正文只陈述事实。以下是 2026-11-27 刻意改掉的三类「露馅」写法，
// 保留成反向检查：一旦有人把祈使句加回来，这里会立刻红。
check('摘要说明没有讲解', rendered.includes('讲解：') && rendered.includes('没有可识别的语音'))
check('摘要逐段列出时间与代表帧', rendered.includes('0:00') && rendered.includes('1:00') && rendered.includes('第 1 张图'))
check('摘要不写面向模型的祈使句', !/不要|别再|已预处理|逐张给图|不拼图|不要再/.test(rendered), '（不得出现「不要/已预处理/逐张给图」这类祈使句）')
check('摘要不包 video-digest 标签', !rendered.includes('<video-digest>') && !rendered.includes('</video-digest>'))
check('摘要给出原图目录', rendered.includes('原图目录') && rendered.includes('C:\\tmp'))

// ── 语音失败的一句话：不许把 DSH 缺件的英文堆栈甩给用户/模型 ──────────────
// 2026-11-30：本机 DSH 装包缺 sherpa-onnx-win-x64 的原生文件，摘要里连着五行
// candidate 路径，看着像本插件坏了 —— 模型去修环境、用户以为录屏不可用。
{
  const raw = 'Speech worker exited before readiness: Could not find sherpa-onnx-node. Tried\n\n'
    + '  ../build/Release/sherpa-onnx.node\n  ../build/Debug/sherpa-onnx.node\n'
    + '  ./node_modules/sherpa-onnx-win-x64/sherpa-onnx.node\n  ../sherpa-onnx-win-x64/sherpa-onnx.node\n  ./sherpa-onnx.node'
  const broken = renderDigest({
    meta: { duration: 100, width: 1920, height: 1080, fps: 20 },
    pages: [{ index: 1, t0: 0, t1: 100, seconds: 100, shotAt: 60, shot: { path: 'x.png', visiblePath: 'x.png' } }],
    speech: { verdict: 'failed', headline: '失败', note: raw, transcript: [], totalSeconds: 0, coverage: 0 },
    visibleDir: 'C:\\tmp',
  })
  console.log(`  ${broken.split('\n')[1]}`)
  check('缺 sherpa 时改成中文一句话', broken.includes('语音组件缺文件'), '')
  check('缺 sherpa 时不甩英文堆栈', !broken.includes('Could not find sherpa-onnx-node'), '')
  check('缺 sherpa 时不列 candidate 路径', !broken.includes('sherpa-onnx.node'), '')
  check('缺 sherpa 时说明照图照画', broken.includes('照图里看到的画就行'), '')
  check('缺 sherpa 时仍列出阶段与代表帧', broken.includes('第 1 张图'), '')
  // 别的语音失败原因原样保留，不许被这句改写吞掉。
  const other = renderDigest({
    meta: { duration: 100, width: 1920, height: 1080, fps: 20 },
    pages: [{ index: 1, t0: 0, t1: 100, seconds: 100, shotAt: 60, shot: { path: 'x.png', visiblePath: 'x.png' } }],
    speech: { verdict: 'failed', headline: '失败', note: '部分片段转写失败（1/3）。', transcript: [], totalSeconds: 0, coverage: 0 },
    visibleDir: 'C:\\tmp',
  })
  check('别的失败原因原样写出来', other.includes('部分片段转写失败（1/3）'), '')
}

// ── 工具装配 ──────────────────────────────────────────────────────────────
const VIDEO = pickVideo()
if (!VIDEO) {
  console.log('\n跳过工具装配：没有测试视频（可以传路径：node test/video-offline.mjs <视频>）')
  const failedPure = checks.filter((item) => !item.ok)
  console.log(`${failedPure.length === 0 ? '纯函数全部通过' : `失败 ${failedPure.length} 项`}：${checks.length - failedPure.length}/${checks.length}`)
  process.exitCode = failedPure.length === 0 ? 0 : 1
} else {
  let captured = null
  const registered = {}
  const savedImages = []
  // 假转写引擎：和真服务一样，没 prepare 就没就绪，没就绪 transcribe 直接拒。
  let enginePhase = 'unprepared'
  const speechCalls = []
  const speechService = {
    resolve: ({ audio }) => ({ provider: { info: { id: 'fake-local' } }, audio }),
    snapshot: () => ({ providers: [{ id: 'fake-local', preparation: { phase: enginePhase } }], selection: {} }),
    prepare(id) {
      speechCalls.push(`prepare:${id}`)
      setTimeout(() => { enginePhase = 'ready' }, 60)
    },
    transcribe: async () => {
      speechCalls.push(`transcribe:${enginePhase}`)
      if (enginePhase !== 'ready' && enginePhase !== 'standby') throw new Error('Prepare the local speech provider before recording')
      return { text: '这一段是讲解' }
    },
  }
  const ctx = {
    tools: {
      register: (definition) => {
        registered[definition.name] = definition
        if (definition.name === 'video') captured = definition
        return () => {}
      },
    },
    get(name) {
      if (name === 'speechToText') return speechService
      if (name === 'attachments') {
        return {
          fileHostPath: () => VIDEO,
          saveImages: async (inputs) => inputs.map((input, index) => {
            savedImages.push(input)
            return { attachmentId: `att-${savedImages.length}-${index}`, name: input.name, bytes: input.data.byteLength }
          }),
        }
      }
      return undefined
    },
  }

  check('声明了 inject: [tools]', Array.isArray(mod.inject) && mod.inject.includes('tools'))
  apply(ctx)
  check('注册了 video 工具', captured?.name === 'video')
  check('注册了 measure 工具', registered.measure?.name === 'measure')
  check('参数要求 path', captured?.parameters?.required?.includes('path'))

  // 第一次不带 at：要的是完整摘要（阶段 + 讲解 + 图）。
  const full = await captured.execute({ path: VIDEO, maxImages: 3 }, {})
  const fullBlocks = full?.content ?? []
  const text = fullBlocks.find((block) => block.type === 'text')?.text ?? ''
  const images = fullBlocks.filter((block) => block.type === 'image')

  // 摘要正文只陈述事实，不出现「已预处理完毕 / 不要再调 video()」这类面向模型的祈使句。
  check('返回文字摘要', text.length > 0 && text.includes('画面阶段'))
  check(`图片逐张返回（不超过 maxImages=${3}）`, images.length > 0 && images.length <= 3, `${images.length} 张`)
  check('每张图都有独立附件引用', images.every((block) => block.attachment?.attachmentId))
  check('图片张数与摘要里列的阶段数一致', (text.match(/第 \d+ 张图/g) ?? []).length === images.length,
    `文字 ${(text.match(/第 \d+ 张图/g) ?? []).length} / 图 ${images.length}`)
  check('有讲解时写「讲解：N 段」', /讲解：\d+ 段/.test(text), (text.match(/讲解：[^\n]*/) ?? [''])[0])
  check('摘要给出原图目录', text.includes('原图目录：'))
  check('摘要不含面向模型的祈使句', !/不要|别再|已预处理|不拼图|逐张给图/.test(text))

  // 第二次带 at，且摘要已在缓存里：只该回那一张图 + 一行说明，
  // 不许把几千字的摘要再发一遍（session-400917a2 里重复发了 5 次，17.6 KB）。
  const again = await captured.execute({ path: VIDEO, maxImages: 3, at: 60 }, {})
  const againBlocks = again?.content ?? []
  const againText = againBlocks.find((block) => block.type === 'text')?.text ?? ''
  const againImages = againBlocks.filter((block) => block.type === 'image')
  if (againText.includes('画面阶段')) {
    // 缓存没命中（比如临时目录被清了）：退化成完整摘要，这也是对的。
    check('at 冷启动时退回完整摘要', againImages.length > 0 && againText.includes('指定时间点'))
  } else {
    check('at 命中缓存时只回一张图', againImages.length === 1, `${againImages.length} 张`)
    check('at 命中缓存时不重发全文', againText.length < 300 && !againText.includes('画面阶段'), `${againText.length} 字符`)
    check('at 命中缓存时只报时刻', /这一帧/.test(againText) && !/没有重新解码|摘要已在上文/.test(againText))
  }

  // ── 转写引擎就绪（2026-11-30 session-73adbb3e：三段录屏讲解全丢，只剩英文报错）────
  // 现造一段带声音的短片，用独立缓存目录保证走冷启动、真的调到转写。
  const { buildDigest } = await import('../preset/video-digest.js')
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { spawnSync } = await import('node:child_process')
  const { findBinary } = await import('../server/video.mjs')
  const speechDir = mkdtempSync(join(tmpdir(), 'eplan-speech-'))
  const spoken = join(speechDir, '有声.mp4')
  const made = spawnSync(findBinary('ffmpeg'), [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=5:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-shortest', '-pix_fmt', 'yuv420p', spoken,
  ], { encoding: 'utf8', timeout: 60000 })
  if (made.status !== 0) {
    check('造得出带声音的测试片', false, String(made.stderr ?? '').slice(0, 200))
  } else {
    const withSpeech = (service) => ({ get: (name) => (name === 'speechToText' ? service : ctx.get(name)) })
    const textOf = (result) => result.blocks.find((block) => block.type === 'text')?.text ?? ''

    // 坏引擎：prepare 之后永远卡在 loading。摘要要写清中文原因，且不能把英文原话甩给用户。
    const stuck = { ...speechService, snapshot: () => ({ providers: [{ id: 'fake-local', preparation: { phase: 'loading', step: 'load' } }] }), prepare() {} }
    const brokenRoot = mkdtempSync(join(speechDir, 'cache-'))
    const broken = await buildDigest(withSpeech(stuck), spoken, { workRoot: brokenRoot, prepareTimeoutMs: 800 })
    check('引擎等不起来时写明中文原因', textOf(broken).includes('本机转写引擎没就绪') && textOf(broken).includes('仍没就绪'), (textOf(broken).match(/讲解：[^\n]*/) ?? [''])[0])
    check('不再把英文报错甩给用户', !textOf(broken).includes('Prepare the local speech'))

    // 同一缓存、引擎修好：命中缓存也要重转，不能让一次失败永久缓存。
    // 审计 C-16：前面的真实 buildDigest 已经把 fake enginePhase 推到 ready；
    // 这里要验证的是「引擎还没就绪 → prepare 再 transcribe」，所以先重置为 unprepared，
    // 否则断言的是测试自己的状态泄漏（ensureSpeechReady 看到 ready 不再 prepare 才是对的）。
    speechCalls.length = 0
    enginePhase = 'unprepared'
    const healed = await buildDigest(withSpeech(speechService), spoken, { workRoot: brokenRoot })
    check('失败过的缓存命中时重转', /讲解：\d+ 段/.test(textOf(healed)), (textOf(healed).match(/讲解：[^\n]*/) ?? [''])[0])
    check('先 prepare 再 transcribe', speechCalls[0] === 'prepare:fake-local' && speechCalls[1] === 'transcribe:ready', speechCalls.join(' '))

    // 好引擎冷启动：同样先拉起引擎再转写。
    speechCalls.length = 0
    enginePhase = 'unprepared'
    const fresh = await buildDigest(withSpeech(speechService), spoken, { workRoot: mkdtempSync(join(speechDir, 'fresh-')) })
    check('冷启动也是 prepare 先于 transcribe', speechCalls[0] === 'prepare:fake-local' && speechCalls[1] === 'transcribe:ready', speechCalls.join(' '))
    check('讲解进了摘要', /讲解：\d+ 段/.test(textOf(fresh)), (textOf(fresh).match(/讲解：[^\n]*/) ?? [''])[0])
  }

  const failed = checks.filter((item) => !item.ok)
  console.log(`\n${failed.length === 0 ? '全部通过' : `失败 ${failed.length} 项`}：${checks.length - failed.length}/${checks.length}`)
  process.exitCode = failed.length === 0 ? 0 : 1
}
