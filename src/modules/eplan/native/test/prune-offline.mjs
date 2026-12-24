#!/usr/bin/env node
// C-17.5 回归：prune.mjs 除了 %TEMP%\eplan-mcp 的 look/pdf/backups，还要清
// %LOCALAPPDATA%\eplan-mcp 下会越攒越多的可见副本 renders / images / video-digest，
// 同时绝不能碰 ops（回退依据）和 knowledge（经验库）。
//
// 全程在沙箱里跑（子进程的 TEMP/TMP 和 LOCALAPPDATA 都指向临时目录），不碰真实用户数据。
//
//   node src/modules/eplan/native/test/prune-offline.mjs
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pruneScript = join(resolve(here, '..'), 'script', 'prune.mjs')

let pass = 0
let fail = 0
function check(name, condition, detail = '') {
  if (condition) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    fail += 1
    console.log(`  ✗ ${name}  ${detail}`)
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'eplan-prune-offline-'))
const tempRoot = join(sandbox, 'temp', 'eplan-mcp')
const localRoot = join(sandbox, 'local', 'eplan-mcp')

function put(dir, relative, content, ageSeconds) {
  const path = join(dir, relative)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, 'utf8')
  const when = new Date(Date.now() - ageSeconds * 1000)
  utimesSync(path, when, when)
  return path
}

// TEMP 侧：look 4 个（keep=2 应留最新 2 个）、pdf 2 个、backups 旧遗留。
put(tempRoot, join('look', 'old-1.png'), 'x', 400)
put(tempRoot, join('look', 'old-2.png'), 'x', 300)
put(tempRoot, join('look', 'new-1.png'), 'x', 20)
put(tempRoot, join('look', 'new-2.png'), 'x', 10)
const newRenderDir = join(tempRoot, 'look', 'render-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const oldRenderDir = join(tempRoot, 'look', 'render-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
put(tempRoot, join('look', 'render-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'page.png'), 'x', 5)
put(tempRoot, join('look', 'render-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'page.png'), 'x', 500)
// 目录自身 mtime 决定条目新旧；显式设一下，避免 NTFS 时间粒度让两个目录同毫秒诞生。
utimesSync(newRenderDir, new Date(Date.now() - 5000), new Date(Date.now() - 5000))
utimesSync(oldRenderDir, new Date(Date.now() - 500000), new Date(Date.now() - 500000))
put(tempRoot, join('pdf', 'a.png'), 'x', 100)
put(tempRoot, join('pdf', 'b.png'), 'x', 10)
put(tempRoot, join('backups', 'legacy.elk'), 'x', 50)

// LOCALAPPDATA 侧：renders 3 个留 1、images 2 个留 1、video-digest 2 个目录留 1。
put(localRoot, join('renders', 'r-old.png'), 'x', 300)
put(localRoot, join('renders', 'r-mid.png'), 'x', 100)
put(localRoot, join('renders', 'r-new.png'), 'x', 10)
put(localRoot, join('images', 'i-old.png'), 'x', 200)
put(localRoot, join('images', 'i-new.png'), 'x', 5)
put(localRoot, join('video-digest', 'old-key', 'stage-01.png'), 'x', 200)
put(localRoot, join('video-digest', 'old-key', 'digest.json'), '{}', 200)
put(localRoot, join('video-digest', 'new-key', 'stage-01.png'), 'x', 5)
put(localRoot, join('video-digest', 'new-key', 'digest.json'), '{}', 5)
// 显式设目录自身 mtime：trim 的是整目录，按目录 mtime 排序。
utimesSync(join(localRoot, 'video-digest', 'old-key'), new Date(Date.now() - 200000), new Date(Date.now() - 200000))
utimesSync(join(localRoot, 'video-digest', 'new-key'), new Date(Date.now() - 5000), new Date(Date.now() - 5000))
// 绝不能碰：
put(localRoot, join('ops', 'proj.jsonl'), '{"id":"op1"}', 9999)
put(localRoot, join('knowledge', 'notes.jsonl'), '{"note":"keep"}', 9999)

const childEnv = { ...process.env, TEMP: join(sandbox, 'temp'), TMP: join(sandbox, 'temp'), LOCALAPPDATA: join(sandbox, 'local') }
function runPrune(extra = []) {
  const result = spawnSync(process.execPath, [pruneScript, ...extra], { encoding: 'utf8', env: childEnv, timeout: 60000 })
  let report = null
  try {
    report = JSON.parse((result.stdout ?? '').trim())
  } catch {
    report = null
  }
  return { result, report }
}

try {
  // --- dry-run：只报告，不删 ---
  const dry = runPrune(['--dry-run', '--keep', '2', '--keep-visible', '1'])
  check('prune --dry-run 退出码 0 且有 JSON 报告', dry.result.status === 0 && dry.report !== null, (dry.result.stderr ?? '').slice(0, 300))
  check('dry-run 报告了 temp root 与 localRoot', dry.report?.root === tempRoot && dry.report?.localRoot === localRoot, JSON.stringify({ root: dry.report?.root, localRoot: dry.report?.localRoot }))
  check('dry-run 后文件一个都没删（look 仍是 4 个文件 + 2 个子目录）',
    readdirSync(join(tempRoot, 'look')).length === 6 && existsSync(join(localRoot, 'renders', 'r-old.png')))

  // --- 实跑 ---
  const run = runPrune(['--keep', '2', '--keep-visible', '1'])
  check('prune 退出码 0 且有 JSON 报告', run.result.status === 0 && run.report !== null, (run.result.stderr ?? '').slice(0, 300))

  const lookEntries = readdirSync(join(tempRoot, 'look')).sort()
  check('look 把新版 render-<id> 子目录也当条目清：keep=2 保留最新目录 + new-2.png，删掉 old-1/old-2/new-1/旧渲染目录',
    JSON.stringify(lookEntries) === JSON.stringify(['new-2.png', 'render-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].sort()), JSON.stringify(lookEntries))
  check('旧渲染子目录被删、新渲染子目录保留', !existsSync(oldRenderDir) && existsSync(newRenderDir) && existsSync(join(newRenderDir, 'page.png')))
  check('pdf 按 --keep 2 保留 2 个（无删除）', JSON.stringify(readdirSync(join(tempRoot, 'pdf')).sort()) === JSON.stringify(['a.png', 'b.png']))

  const renderEntries = readdirSync(join(localRoot, 'renders')).sort()
  check('LOCALAPPDATA renders 清到只剩最新 1 个（r-new.png）', JSON.stringify(renderEntries) === JSON.stringify(['r-new.png']), JSON.stringify(renderEntries))
  const imageEntries = readdirSync(join(localRoot, 'images')).sort()
  check('LOCALAPPDATA images 清到只剩最新 1 个（i-new.png）', JSON.stringify(imageEntries) === JSON.stringify(['i-new.png']), JSON.stringify(imageEntries))
  const videoEntries = readdirSync(join(localRoot, 'video-digest')).sort()
  check('LOCALAPPDATA video-digest 整目录清到只剩 new-key', JSON.stringify(videoEntries) === JSON.stringify(['new-key']), JSON.stringify(videoEntries))
  check('video-digest 保留目录内的帧/缓存仍在', existsSync(join(localRoot, 'video-digest', 'new-key', 'stage-01.png')) && existsSync(join(localRoot, 'video-digest', 'new-key', 'digest.json')))
  check('旧 video-digest 目录被删除', !existsSync(join(localRoot, 'video-digest', 'old-key')))

  check('test/backups 旧遗留目录被清掉', !existsSync(join(tempRoot, 'backups')))
  check('ops（回退依据）绝不被清', existsSync(join(localRoot, 'ops', 'proj.jsonl')))
  check('knowledge（经验库）绝不被清', existsSync(join(localRoot, 'knowledge', 'notes.jsonl')))

  check('报告含 renders/images/video-digest 三个 LOCALAPPDATA 条目',
    ['renders', 'images', 'video-digest'].every((name) => (run.report?.details ?? []).some((item) => item.dir === join(localRoot, name) && item.removed > 0)),
    JSON.stringify((run.report?.details ?? []).map((item) => ({ dir: item.dir, removed: item.removed }))))
  check('freedBytes 是正数且等于各条目之和',
    run.report?.freedBytes > 0 && run.report.freedBytes === (run.report.details ?? []).reduce((sum, item) => sum + (item.freedBytes ?? 0), 0),
    String(run.report?.freedBytes))
  check('dry-run 估算的 freedBytes 与实际删除一致', dry.report?.freedBytes === run.report?.freedBytes, `${dry.report?.freedBytes} vs ${run.report?.freedBytes}`)

  // 再跑一次：没有超额，不删任何东西。
  const again = runPrune(['--keep', '2', '--keep-visible', '1'])
  check('幂等：第二次运行 freedBytes=0 且文件仍在', again.result.status === 0 && again.report?.freedBytes === 0 && existsSync(join(localRoot, 'renders', 'r-new.png')), String(again.report?.freedBytes))
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
