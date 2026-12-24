#!/usr/bin/env node
// 清临时目录。
//
// %TEMP%\eplan-mcp 下三类东西一直是只增不减的：
//   look\  每次渲染一张 PNG（现在在每次渲染的 render-<id>\ 子目录里）；
//   pdf\   手册页面渲染出来的图，单个会话就能攒出几 MB；
//   backups\  旧版本写操作前复制的 .elk —— 那玩意儿只有 30 字节（真正数据在 .edb），
//             从来就不是备份，纯粹是垃圾。新版本已经不再产生它。
//
// C-17.5：%LOCALAPPDATA%\eplan-mcp 下的「给人直接打开」的副本也一直没人清：
//   renders\        look 渲染图的可见副本；
//   images\         注入上下文前复制出来的图片副本（image-budget）；
//   video-digest\   录屏摘要帧的可见副本（每个视频一个子目录）。
//
// ops\ 不动：那是 operation_rollback 的依据，按时间删等于毁掉回退能力。
// knowledge\ 不动：那是经验库。
//
//   node native/script/prune.mjs              按默认策略清
//   node native/script/prune.mjs --dry-run    只报会删什么
//   node native/script/prune.mjs --keep 50    改临时目录的保留数量
//   node native/script/prune.mjs --keep-visible 40  改 LOCALAPPDATA 可见副本的保留数量
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const keepIndex = args.indexOf('--keep')
const keep = keepIndex >= 0 ? Number(args[keepIndex + 1]) : 200
const keepVisibleIndex = args.indexOf('--keep-visible')
const keepVisible = keepVisibleIndex >= 0 ? Number(args[keepVisibleIndex + 1]) : 40

const tempRoot = join(tmpdir(), 'eplan-mcp')
const localRoot = join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'eplan-mcp')
const pruneReport = []

function sizeOf(path) {
  try {
    const stat = statSync(path)
    if (!stat.isDirectory()) return stat.size
    let total = 0
    for (const entry of readdirSync(path)) total += sizeOf(join(path, entry))
    return total
  } catch {
    return 0
  }
}

// 目录里条目太多时，按修改时间从旧到新删，直到只剩 keep 个。
// includeDirs=true 时把子目录也当成一个条目（video-digest 每个视频一个目录）；
// 否则只清普通文件（look/pdf/renders/images 都是平铺的图片）。
function trimDir(root, name, options = {}) {
  const dir = join(root, name)
  if (!existsSync(dir)) return
  const limit = options.keep ?? keep
  const includeDirs = options.includeDirs === true

  let entries
  try {
    entries = readdirSync(dir)
      .map((entry) => {
        const path = join(dir, entry)
        let stat = null
        try {
          stat = statSync(path)
        } catch {
          /* 刚被别的进程删了：跳过 */
        }
        return { entry, path, stat, time: stat ? stat.mtimeMs : 0 }
      })
      .filter((item) => item.stat && (item.stat.isFile() || (includeDirs && item.stat.isDirectory())))
      .sort((a, b) => a.time - b.time)
  } catch {
    return
  }

  const excess = entries.slice(0, Math.max(0, entries.length - limit))
  let freed = 0
  for (const item of excess) {
    freed += sizeOf(item.path)
    if (!dryRun) {
      try {
        rmSync(item.path, { recursive: true, force: true })
      } catch {
        // 正在被别的进程读着就跳过，下次再说。
      }
    }
  }
  pruneReport.push({
    dir,
    keep: limit,
    total: entries.length,
    removed: excess.length,
    freedBytes: freed,
    ...(includeDirs ? { units: 'dirs' } : {}),
    ...(dryRun ? { dryRun: true } : {}),
  })
}

// backups 是历史遗留：整个目录清掉，新版本不会再往里写。
function dropLegacyBackups() {
  const dir = join(tempRoot, 'backups')
  if (!existsSync(dir)) return
  let count = 0
  let freed = 0
  try {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      freed += sizeOf(path)
      count += 1
      if (!dryRun) {
        try {
          rmSync(path, { recursive: true, force: true })
        } catch {}
      }
    }
    if (!dryRun && count > 0) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {}
    }
  } catch {
    return
  }
  pruneReport.push({
    dir,
    total: count,
    removed: count,
    freedBytes: freed,
    legacy: true,
    ...(dryRun ? { dryRun: true } : {}),
  })
}

// look 里既有旧版平铺的 png，也有新版每次渲染的 render-<id>\ 子目录：
// 把子目录也当成一个条目按时间清，免得 S-2 的独占渲染目录永远攒着。
trimDir(tempRoot, 'look', { includeDirs: true })
trimDir(tempRoot, 'pdf')
trimDir(localRoot, 'renders', { keep: keepVisible })
trimDir(localRoot, 'images', { keep: keepVisible })
trimDir(localRoot, 'video-digest', { keep: keepVisible, includeDirs: true })
dropLegacyBackups()

const freedTotal = pruneReport.reduce((sum, item) => sum + item.freedBytes, 0)
process.stdout.write(
  `${JSON.stringify(
    {
      root: tempRoot,
      localRoot,
      keep,
      keepVisible,
      dryRun,
      freedBytes: freedTotal,
      details: pruneReport,
      untouched: ['ops（回退依据，不按时间删）', 'knowledge（经验库）'],
    },
    null,
    2,
  )}\n`,
)
