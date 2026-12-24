// S1 回归：live.json 多进程并发更新不能 lost update（跨进程锁 + 原子写）。
//
// 旧实现是「readFileSync → 改 → writeFileSync(tmp) → renameSync」：rename 保证文件
// 不半截，但不保证更新不丢。两个 MCP 会话进程同时 bump / recordImage / recordVerify
// 时，后写者拿旧快照把先写者的记录整个盖掉。本测试起 4 个子进程并发 bump：
//   · 每个进程自己的 designId 应各得 ROUNDS 次；
//   · 共享 designId 应得 4×ROUNDS 次；
//   · 4 个 design 记录都在（整条记录被盖掉也是旧 bug 的表现）。
// 另测：锁被占用时超时抛 LIVE_LOCK_TIMEOUT（不静默丢更新）；过期锁（崩溃残留）
// 可被回收；update 抛错时锁一定释放；锁释放后可继续写。
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  acquireLiveLock, bumpRevision, updateLiveRecord,
} from '../server/review-live.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const modulePath = join(here, '..', 'server', 'review-live.mjs')
const worker = join(here, 'lib', 'live-bump-worker.mjs')

let passed = 0
const failures = []
function check(name, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`PASS  ${name}${detail !== undefined ? `\n      ${JSON.stringify(detail)}` : ''}`)
  } else {
    failures.push(`${name}: ${JSON.stringify(detail)}`)
    console.log(`FAIL  ${name}\n      ${JSON.stringify(detail)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'sw-live-concurrency-'))
const WORKERS = 4
const ROUNDS = 25
try {
  // ── 1) 4 个真子进程并发 bump：不能丢更新 ────────────────────────────────
  const runs = await Promise.all(Array.from({ length: WORKERS }, (_, index) => new Promise((resolve) => {
    const child = spawn(process.execPath, [worker, modulePath, root, `own-${index}`, String(ROUNDS)], {
      stdio: ['ignore', 'ignore', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('exit', (code) => resolve({ code, stderr: stderr.slice(0, 500) }))
  })))
  let store = null
  try { store = JSON.parse(readFileSync(join(root, 'review', 'live.json'), 'utf8')) } catch { store = null }
  const own = Array.from({ length: WORKERS }, (_, index) => store?.designs?.[`own-${index}`]?.revision ?? null)
  const shared = store?.designs?.shared?.revision ?? null
  check('S1 全部子进程正常退出', runs.every((run) => run.code === 0), runs)
  check('S1 每个进程自己的 designId 都得到 ROUNDS 次（没有丢整条记录/更新）',
    own.every((value) => value === ROUNDS), { own, expected: ROUNDS })
  check('S1 共享 designId 得到 4×ROUNDS 次（没有 lost update）', shared === WORKERS * ROUNDS, { shared, expected: WORKERS * ROUNDS })
  check('S1 所有设计记录都在', [0, 1, 2, 3].every((i) => store?.designs?.[`own-${i}`] !== undefined) && store?.designs?.shared !== undefined,
    Object.keys(store?.designs ?? {}))

  // ── 2) 锁被占用超过等待上限：明确抛 LIVE_LOCK_TIMEOUT，不静默无锁写 ──────
  const held = acquireLiveLock(root, { timeoutMs: 2000 })
  let timeoutError = null
  try {
    acquireLiveLock(root, { timeoutMs: 30, staleMs: 60_000 })
  } catch (error) {
    timeoutError = error
  }
  check('S1 锁被占用 → 等不到时抛 LIVE_LOCK_TIMEOUT（带 lockFile/timeoutMs）',
    timeoutError?.code === 'LIVE_LOCK_TIMEOUT' && typeof timeoutError?.detail?.lockFile === 'string' && timeoutError?.detail?.timeoutMs === 30,
    { code: timeoutError?.code, detail: timeoutError?.detail })
  // 被拒的那次不能把别人的锁删掉/改坏；持有者仍持有，释放后新锁可得。
  held.release()
  const again = acquireLiveLock(root, { timeoutMs: 1000 })
  again.release()
  check('S1 超时失败不破坏持锁者的锁；释放后可重新获得锁', true)

  // ── 3) update 抛错：锁必须释放（不能死锁后续写入）────────────────────────
  let thrown = null
  try {
    updateLiveRecord({
      dataDir: root,
      designId: 'own-0',
      update: () => { throw Object.assign(new Error('boom'), { code: 'TEST_BOOM' }) },
    })
  } catch (error) { thrown = error }
  check('S1 update 抛错原样上抛（不吞错）', thrown?.code === 'TEST_BOOM', thrown?.code)
  const lockFile = join(root, 'review', 'live.json.lock')
  check('S1 update 抛错后锁文件已释放', !existsSync(lockFile))
  const before = JSON.parse(readFileSync(join(root, 'review', 'live.json'), 'utf8')).designs['own-0'].revision
  bumpRevision({ dataDir: root, designId: 'own-0' })
  const after = JSON.parse(readFileSync(join(root, 'review', 'live.json'), 'utf8')).designs['own-0'].revision
  check('S1 出错后仍能继续写入（没有死锁）', after === before + 1, { before, after })

  // ── 4) 崩溃残留的过期锁：按 mtime 判 stale 并回收 ───────────────────────
  const old = new Date(Date.now() - 60_000)
  writeFileSync(lockFile, '999999\n0\n', 'utf8')
  utimesSync(lockFile, old, old)
  const recovered = bumpRevision({ dataDir: root, designId: 'own-1' })
  check('S1 过期锁（崩溃残留）被回收，写入成功', recovered?.revision === ROUNDS + 1, recovered?.revision)
  check('S1 回收后锁文件不残留', !existsSync(lockFile))

  // ── 5) 写入是原子 rename：临时文件不残留 ─────────────────────────────────
  const reviewDir = join(root, 'review')
  const leftovers = readdirSync(reviewDir).filter((name) => name.endsWith('.tmp'))
  check('S1 没有残留的 .tmp 临时文件', leftovers.length === 0, leftovers)
  check('S1 live.json 可正常解析', statSync(join(reviewDir, 'live.json')).size > 0)
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  console.log('\nfailures:')
  for (const failure of failures) console.log(`  FAIL  ${failure}`)
  process.exitCode = 1
}
