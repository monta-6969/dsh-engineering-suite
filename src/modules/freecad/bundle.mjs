#!/usr/bin/env node
/**
 * 把几个**纯函数**模块（无 import、不碰 node 内置、不碰 window）拼成一份，
 * 好让 build.mjs 一起注入 client.js。
 *
 * 为什么不让他们各自 import：client.js 和 worker.js 是**同一作用域**的普通脚本，
 * 里面没有模块系统——core.js 是靠 build.mjs 把 ESM 语法剥掉拼进去的。
 * 一份 import 都留不下的环境里，唯一稳的办法就是构建时先合并成一份。
 *
 *   node src/bundle.mjs           # 生成 src/meshcodec.js
 *   node src/bundle.mjs --check   # 只校验
 *
 * 生成物**不要手改**：手改会在下一次生成时被覆盖。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

// 顺序有讲究：meshio 用不到 glb，glb 也用不到 meshio，但都要求
// 「没有任何 import」——所以合并顺序只影响可读性，不影响正确性。
const SOURCES = ['meshio.js', 'glb.js']
const TARGET = path.join(here, 'meshcodec.js')

const START = '// __MESH_CODEC_START__'
const END = '// __MESH_CODEC_END__'

const HEAD = `${START}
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
 */`

/** 去掉 ESM 语法（和 build.mjs 的 plain() 同一套规则，保持一致）。 */
function plain(source) {
  return source
    .replace(/^import [^\n]*from [^\n]*$/gm, '')
    .replace(/^import [^\n]*$/gm, '')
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


const chunks = []
// 合并之后要重新导出的名字：**从源文件的 export 里自动收集**，不手抄一份。
// 手抄的清单一定会过时——加了函数忘了加导出，症状是「node 侧读不了 mesh，浏览器里好好的」。
const exported = new Set()
for (const name of SOURCES) {
  const file = path.join(here, name)
  const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  for (const match of raw.matchAll(/^export (?:async )?(?:function|const|let|class) ([A-Za-z_$][\w$]*)/gm)) {
    exported.add(match[1])
  }
  const source = plain(raw)
  // 直接平铺合并、**不加作用域包裹**，因为合并后的东西要能被 core.js 直接调用
  // （core 里的 normalize 要认得 mesh，client 里的预览要能解码）。
  // 包一层就等于把它们关进盒子里，core 拿不到。
  //
  // 代价是两份源码不能有同名顶层符号。这不是猜的：第一次合并就撞了
  // DEFAULT_COLOR / viewOf / trianglesOf 三个。处理办法是给**不导出的**内部名字
  // 加文件名前缀（见各文件里的 meshioViewOf / glbViewOf 等），导出的 API 名保持干净。
  // 下面的重名检查就是为了下次有人加函数时立刻炸出来，而不是等到浏览器白屏。
  chunks.push(`// ---------------------------------------------------------------------------\n// 来自 ${name}\n// ---------------------------------------------------------------------------\n${source}`)
}

if (!exported.size) {
  console.error('一个 export 都没收集到，源文件八成被改坏了')
  process.exit(1)
}

// ESM 的 export 列表。build.mjs 拼进 client/worker 时会把这几行剥掉
// （`export {` 不在它认的几种前缀里，所以要单独写成它也会去掉的形式——见 build.mjs 的 plain）。
const EXPORTS = `\nexport { ${[...exported].sort().join(', ')} }\n`

// 重名检查：合并后同名就是 SyntaxError，但那时报错信息指向生成文件，看不出是哪个源文件。
// 在这儿先查一遍，报错就能直接说清楚是哪个名字、哪两个文件。
{
  const seen = new Map()
  for (const name of SOURCES) {
    const source = plain(readFileSync(path.join(here, name), 'utf8').replace(/\r\n/g, '\n'))
    for (const match of source.matchAll(/^(?:async )?(?:export )?(?:function|const|let|class) ([A-Za-z_$][\w$]*)/gm)) {
      const key = match[1]
      if (seen.has(key) && seen.get(key) !== name) {
        console.error(`合并冲突：「${key}」在 ${seen.get(key)} 和 ${name} 里都定义了。给其中一个加文件名前缀。`)
        process.exit(1)
      }
      seen.set(key, name)
    }
  }
}

/**
 * **跨 bundle 边界的重名检查。**
 *
 * 上面那段只管 meshcodec 内部（meshio + glb）。但 build.mjs 把
 * meshcodec + design.js + core.js 拼进**同一个作用域**（client.js / worker.js
 * 都是普通脚本，没有模块边界），跨这三份的重名一样会出事——
 * 而且**不会报错**：两个同名函数声明并存时后者静默覆盖前者。
 *
 * 真实踩到的三个：
 *   normalize3   glb.js  + core.js   网格法线归一化被几何向量归一化顶掉
 *   cross3       glb.js  + core.js
 *   dimsText     design.js + core.js
 * 前两个是历史遗留（node 侧各在各的模块里，合法），第三个是新增 design.js 时带进去的。
 * 三个的症状都属于「偶发、只在某些形状/某些提示语上」，非常难查——所以在这里拦住。
 */
{
  const files = [...SOURCES, 'design.js', 'core.js']
  const seen = new Map()
  for (const name of files) {
    let source = ''
    try {
      source = plain(readFileSync(path.join(here, name), 'utf8').replace(/\r\n/g, '\n'))
    } catch {
      continue
    }
    for (const match of source.matchAll(/^(?:async )?(?:export )?(?:function|const|let|class) ([A-Za-z_$][\w$]*)/gm)) {
      const key = match[1]
      const owner = seen.get(key)
      if (owner && owner !== name) {
        console.error(
          `跨文件重名：「${key}」在 ${owner} 和 ${name} 里都定义了。\n`
          + '这两份会被 build.mjs 拼进同一个作用域，同名声明不报错但会静默覆盖。'
          + '给其中一个加文件名前缀（如 glbNormalize3 / designDimsText）。',
        )
        process.exit(1)
      }
      seen.set(key, name)
    }
  }
}

const next = `${HEAD}\n\n${chunks.join('\n\n')}\n\n${EXPORTS}\n${END}\n`

if (process.argv.includes('--check')) {
  let current = ''
  try {
    current = readFileSync(TARGET, 'utf8').replace(/\r\n/g, '\n')
  } catch {
    console.error('meshcodec.js 不存在；运行 node src/bundle.mjs')
    process.exit(1)
  }
  if (current !== next) {
    console.error('meshcodec.js 与 meshio.js / glb.js 不一致；运行 node src/bundle.mjs')
    process.exit(1)
  }
  console.log('meshcodec.js 与源文件一致')
  process.exit(0)
}

writeFileSync(TARGET, next)
console.log(`已生成 meshcodec.js（${(next.length / 1024).toFixed(1)} KB）`)

