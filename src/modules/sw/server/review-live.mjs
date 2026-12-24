import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/**
 * 审查门要看的「这一版模型现在长什么样」，由 MCP 服务写、宿主插件读。
 *
 * 为什么需要这一份：PTC 模式下，模型的所有 `mcp__sw__*` 调用都发生在 `run_code`
 * 内部，不经过宿主侧的 `tools/execute`；宿主插件被调用的只有外层那一个
 * `run_code`，它的返回里没有图，也没有 designId。于是审查门每次都判定「这一轮
 * 没有留下任何图」，交付被永久拒绝 —— 一次实测里模型连追 6 次，全部落空，
 * 而 `logs/review.jsonl` 里对这个零件一行记录都没有。
 *
 * 谁看得见事实，就由谁记账：MCP 服务看得到每一次 capture / build，于是它把
 * 「当前这一版是哪一版、图在哪、是哪个零件」写在这一个文件里。插件只读。
 *
 * 只保留有图的记录，按 updatedAt 取最新的；文件小（每份设计几百字节），
 * 上限 40 份设计。
 *
 * 后来加了第二类事实：确定性核对（inspect action="verify"）的结果也记在这里
 * （record.verify）。审查门读它之前先比 revision —— 只认「同一版」的核对结论，
 * 几何改过就作废，见 review-gate.js 的 syncFromLive / evaluateVerifyGate。
 */

export const LIVE_SCHEMA_VERSION = 1
const MAX_DESIGNS = 40

// live.json 是**跨进程**共享的（每个 MCP 会话一个 server 进程，宿主 review-gate 还会
// 同时读它），所以每一次「读 → 改 → 写」都必须在跨进程锁里做。旧实现只有原子
// rename、没有锁：两个会话同时 bump/recordImage 时，后写的那个把自己读到的旧快照
// 整个盖回去，另一个会话的记录就凭空消失（S1 lost update）。只有 rename 不够：
// 它保证文件不半截，但不保证更新不丢。
const LOCK_WAIT_MS = 15
// 锁的持有窗口只有一次小文件读改写（毫秒级）。超过 STALE_MS 的锁视为持锁进程
// 已崩/被杀留下的；超时（TIMEOUT_MS > STALE_MS）时明确抛 LIVE_LOCK_TIMEOUT，
// 不静默丢更新。
const LOCK_STALE_MS = 3000
const LOCK_TIMEOUT_MS = 8000

function livePath(dataDir) {
  return join(dataDir, 'review', 'live.json')
}

function lockPath(dataDir) {
  return `${livePath(dataDir)}.lock`
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // Atomics.wait 不可用时退化为短暂忙等（只在锁竞争时才走）。
    const until = Date.now() + ms
    while (Date.now() < until) { /* spin */ }
  }
}

function readStore(dataDir) {
  const file = livePath(dataDir)
  try {
    const store = JSON.parse(readFileSync(file, 'utf8'))
    if (store && typeof store === 'object' && store.designs && typeof store.designs === 'object') return store
  } catch {}
  return { version: LIVE_SCHEMA_VERSION, designs: {} }
}

function writeStore(dataDir, store) {
  const file = livePath(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  // 临时文件名带 pid + 随机数：同一进程里两个写入也不会撞同一个 tmp。
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    const failure = new Error(`LIVE_WRITE_FAILED: live.json 写入失败：${error?.message ?? error}`)
    failure.code = 'LIVE_WRITE_FAILED'
    failure.cause = error
    throw failure
  }
}

/**
 * 取得 live.json 的跨进程锁（`open(..., 'wx')` 的排他创建）。
 *
 * 返回 { release }；拿不到锁且超过等待上限时抛 LIVE_LOCK_TIMEOUT（带 lockFile 与
 * timeoutMs）。调用方要么把它当记账失败上报、要么让工具结果照常返回 —— 但绝不能
 * 在没有锁的情况下继续写，否则又回到 lost update。
 */
export function acquireLiveLock(dataDir, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = LOCK_STALE_MS, file = lockPath(dataDir) } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  const timeoutFailure = () => {
    const failure = new Error(
      `LIVE_LOCK_TIMEOUT: ${file} 被占用超过 ${timeoutMs}ms，放弃这次 live.json 更新（没有丢失其他进程的写入）`,
    )
    failure.code = 'LIVE_LOCK_TIMEOUT'
    failure.detail = { lockFile: file, timeoutMs, staleMs }
    return failure
  }
  const waitOrTimeout = () => {
    if (Date.now() >= deadline) throw timeoutFailure()
    sleepSync(LOCK_WAIT_MS + Math.floor(Math.random() * 10))
  }
  for (;;) {
    try {
      const fd = openSync(file, 'wx')
      try {
        writeSync(fd, `${process.pid}\n${Date.now()}\n`)
      } catch { /* 锁内容只用于诊断；创建成功本身就是锁 */ }
      closeSync(fd)
      let released = false
      return {
        file,
        release() {
          if (released) return
          released = true
          try { unlinkSync(file) } catch { /* 已被当作 stale 清掉也没关系 */ }
        },
      }
    } catch (error) {
      // 锁文件被别的进程创建/释放/回收的瞬间，Windows 的 open(..., 'wx') 可能短暂
      // 返回 EPERM / EACCES / EBUSY，而不是 EEXIST。这是竞争，不是权限错误：
      // 与 EEXIST 一样进入等待/超时逻辑；其他 errno 才是真的失败。
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error
      let stale = false
      try {
        const stat = statSync(file)
        stale = Date.now() - stat.mtimeMs > staleMs
      } catch {
        // 锁在这一瞬间被释放了（或瞬时 EPERM 时还看不到文件）：稍等重试，别热转。
        waitOrTimeout()
        continue
      }
      if (stale) {
        try { unlinkSync(file) } catch { /* 别人先清了 */ }
        continue
      }
      waitOrTimeout()
    }
  }
}

/** 在跨进程锁里执行 fn（给需要额外读写的调用方用）；fn 抛错时锁一定释放。 */
export function withLiveLock(dataDir, fn, options = {}) {
  const lock = acquireLiveLock(dataDir, options)
  try {
    return fn()
  } finally {
    lock.release()
  }
}

/**
 * 带锁的「读 → 改 → 写」。update(previous, store) 返回新的 design 记录；
 * 返回 null 表示这次没有可记的事实（不写盘）。写失败/拿不到锁时抛错，不吞。
 */
export function updateLiveRecord({ dataDir, designId, update }) {
  if (typeof designId !== 'string' || designId.length === 0) return null
  if (typeof update !== 'function') throw new TypeError('updateLiveRecord requires update(previous, store)')
  return withLiveLock(dataDir, () => {
    const store = readStore(dataDir)
    const previous = store.designs[designId] ?? { designId, revision: 0, images: [] }
    const next = update(previous, store)
    if (next === null || typeof next !== 'object') return null
    store.designs[designId] = next
    prune(store)
    writeStore(dataDir, store)
    return next
  })
}

function prune(store) {
  const entries = Object.entries(store.designs)
  if (entries.length <= MAX_DESIGNS) return store
  entries.sort((a, b) => String(b[1]?.updatedAt ?? '').localeCompare(String(a[1]?.updatedAt ?? '')))
  store.designs = Object.fromEntries(entries.slice(0, MAX_DESIGNS))
  return store
}

function recordOf(store, designId) {
  if (typeof designId !== 'string' || designId.length === 0) return null
  return store.designs[designId] ?? null
}

// ---------------------------------------------------------------------------
// 图的来源标注（origin / view）。
//
// 审查门要回答的第一个问题是「这是图纸还是模型」：把工程图裁剪块当成模型渲染图，
// 审查员会去挑「模型」的毛病；反过来把模型图当成图纸，它会把渲染出来的明暗当成轮廓。
// live.json 以前只记 path，读的人只好一律当 'mcp'，于是「参考图纸」恒为 0 ——
// 实测里审查员每次都走「这次没有参考图纸」的分支，confidence 被封在 0.5。
//
// 服务出图的命名是固定的：fig-07（figure 裁剪）、cmp-03（并排合成）、shot-12（capture）。
// 能拿到真实来源/视角时（调用方给 origin/view）优先用调用方的；否则按文件名反推，
// 两者都判不出来才留空，由读的人兜底。老数据没有这些字段，不能因此崩。
// ---------------------------------------------------------------------------
const ORIGIN_FROM_NAME = [
  [/^fig(?:ure)?[-_.]|^figure/, 'figure'],
  [/^(?:cmp|compare)[-_.]|^compare/, 'compare'],
  [/^(?:shot|capture)[-_.]|^shot|^capture/, 'capture'],
]

/** 按文件名反推来源；认不出来返回 null。 */
export function originFromImagePath(imagePath) {
  const base = basename(typeof imagePath === 'string' ? imagePath : '').toLowerCase()
  if (base.length === 0) return null
  for (const [pattern, origin] of ORIGIN_FROM_NAME) {
    if (pattern.test(base)) return origin
  }
  return null
}

/** 调用方给的来源归一：'figure' / 'compare' / 'capture'，其它一律 null。 */
export function normalizeImageOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  const text = value.toLowerCase()
  if (text.includes('figure') || text === 'fig') return 'figure'
  if (text.includes('compare') || text === 'cmp') return 'compare'
  if (text.includes('capture') || text.includes('shot') || text.includes('inspect') || text.includes('model')) return 'capture'
  return null
}

/** 几何改过一次就 +1。审查结论只对得上同一个 revision。
 *
 *  verify 故意**不在这里清掉**：清掉的话旧证据会变成「没有 verify」（审查门放行），
 *  而留着它、只让 revision 对不上，审查门能判出「这条核对量的是改之前那一版」，
 *  按 VERIFY_NOT_RUN 要求重新核对。见 review-gate.js 的 syncFromLive。
 */
export function bumpRevision({ dataDir, designId, documentPath, designKey }) {
  const id = designId ?? designKey
  if (typeof id !== 'string' || id.length === 0) return null
  return updateLiveRecord({
    dataDir,
    designId: id,
    update: (previous) => ({
      ...previous,
      designId: id,
      revision: (previous.revision ?? 0) + 1,
      ...(typeof documentPath === 'string' && documentPath.length > 0 ? { documentPath } : {}),
      updatedAt: new Date().toISOString(),
    }),
  })
}

/** 记一张当前 revision 的图。同一路径同一 revision 不重复记。
 *
 *  origin / view 是可选的：调用方（server.mjs 的 trackLive）手里有 capture 的
 *  view 参数或 compare 的 view 时应当一并传进来；没传时按文件名反推 origin，
 *  推不出来就不写这一项 —— 宁可缺，也不要写一个假的来源。
 */
export function recordImage({ dataDir, designId, designKey, documentPath, imagePath, origin, view, caption }) {
  const id = designId ?? designKey
  if (typeof id !== 'string' || id.length === 0) return null
  if (typeof imagePath !== 'string' || imagePath.length === 0) return null
  if (!existsSync(imagePath)) return null
  return updateLiveRecord({
    dataDir,
    designId: id,
    update: (previous) => {
      const revision = previous.revision ?? 0
      const resolvedOrigin = normalizeImageOrigin(origin) ?? originFromImagePath(imagePath) ?? 'mcp'
      const images = (previous.images ?? []).filter((item) => item.path !== imagePath)
      images.push({
        path: imagePath,
        atRevision: revision,
        at: new Date().toISOString(),
        // origin 只有四种：capture / compare / figure / mcp（认不出来才 mcp）。
        // 老数据没有这一项，读的人必须能接受缺失（review-gate 会按文件名再推一次）。
        origin: resolvedOrigin,
        ...(typeof view === 'string' && view.length > 0 ? { view } : {}),
        ...(typeof caption === 'string' && caption.length > 0 ? { caption } : {}),
      })
      return {
        ...previous,
        designId: id,
        revision,
        ...(typeof documentPath === 'string' && documentPath.length > 0 ? { documentPath } : {}),
        images: images.slice(-8),
        updatedAt: new Date().toISOString(),
      }
    },
  })
}

/** 记一次确定性核对（inspect action="verify"）的结果，挂到当前 revision 上。
 *
 *  为什么必须记：PTC 模式下 verify 发生在 run_code 内部，宿主插件看不到子调用的返回，
 *  审查快照里没有 record.verify 时，交付门要么走豁免、要么永远 VERIFY_NOT_RUN ——
 *  实测就是「核对明明跑了、门却不知道」。
 *
 *  只记审查门要判的那几项（status / checks / unmeasured / revision / at），外加摘要与
 *  条数；其余字段（measurements 的几何快照）留在工具回包里，不往 live.json 里灌。
 *  revision 记的是**这次核对量的那一版**：几何再改一次 bumpRevision 就比它大，
 *  读的人看 revision 不一致就知道这是旧证据。
 */
export function recordVerify({ dataDir, designId, designKey, documentPath, verify }) {
  const id = designId ?? designKey
  if (typeof id !== 'string' || id.length === 0) return null
  if (verify === null || typeof verify !== 'object') return null
  return updateLiveRecord({
    dataDir,
    designId: id,
    update: (previous) => {
      const revision = previous.revision ?? 0
      const checks = Array.isArray(verify.checks) ? verify.checks : []
      const unmeasured = Array.isArray(verify.unmeasured)
        ? verify.unmeasured
        : checks.filter((item) => item?.status === 'unmeasured')
      return {
        ...previous,
        designId: id,
        revision,
        ...(typeof documentPath === 'string' && documentPath.length > 0 ? { documentPath } : {}),
        verify: {
          status: typeof verify.status === 'string' ? verify.status : null,
          // 逐条核对结果原样留着：回注要能说出「哪一条没量到、候选是什么」。
          checks,
          unmeasured,
          revision,
          at: typeof verify.at === 'string' && verify.at.length > 0 ? verify.at : new Date().toISOString(),
          ...(typeof verify.summary === 'string' && verify.summary.length > 0
            ? { summary: verify.summary.slice(0, 400) }
            : {}),
          checkCount: Number.isFinite(Number(verify.checkCount)) ? Number(verify.checkCount) : checks.length,
        },
        updatedAt: new Date().toISOString(),
      }
    },
  })
}

/**
 * 交付审批：deliver 成功那一刻，把「这一版已经过交付门」钉在记录上。
 *
 * 为什么必须落在 live.json 里：F4 要拦 `job action="submit" op=save`、
 * `model action="invoke" member=SaveAs*`、`task` 里的 save/export —— 这些调用
 * 由 MCP 服务自己执行，宿主侧的审查门看不见它们，唯一能判的依据就是服务侧
 * 写下的「这一版审批过了」。几何再改一次 bumpRevision 会让 revision 前进，
 * 旧审批因为 `delivery.approvedAtRevision !== revision` 自动失效，不用显式清。
 */
export function recordDeliveryApproval({ dataDir, designId, documentPath, kind, path, bytes }) {
  if (typeof designId !== 'string' || designId.length === 0) return null
  return updateLiveRecord({
    dataDir,
    designId,
    update: (previous) => {
      const revision = previous.revision ?? 0
      return {
        ...previous,
        designId,
        revision,
        ...(typeof documentPath === 'string' && documentPath.length > 0 ? { documentPath } : {}),
        delivery: {
          approvedAtRevision: revision,
          at: new Date().toISOString(),
          kind: typeof kind === 'string' ? kind : null,
          path: typeof path === 'string' ? path : null,
          bytes: Number.isFinite(Number(bytes)) ? Number(bytes) : null,
        },
        updatedAt: new Date().toISOString(),
      }
    },
  })
}

/**
 * 设计 → 文档标题的登记（F6 的数据来源）。
 *
 * 为什么要单独记标题：桥接器按 designId 找文档，但它回包里的 `document.title`
 * 才是「这次真的量了谁」。实测里 `designId=bracket-06v1` 的 measure 回了
 * `锁盖.SLDPRT` 的数字，模型照用，验收等于量了别的零件。有了这份登记，
 * Node 侧就能在回包时对一次：登记的标题 ≠ 实际标题 → WRONG_DOCUMENT。
 *
 * 只从「没有冲突」的回包里学（调用方只在身份核对通过时调这里），否则量错了
 * 一次就把错标题学进来，第二次就永远对不上了。
 */
export function recordDocumentTitle({ dataDir, designId, title, documentPath }) {
  if (typeof designId !== 'string' || designId.length === 0) return null
  if (typeof title !== 'string' || title.trim().length === 0) return null
  return updateLiveRecord({
    dataDir,
    designId,
    update: (previous) => ({
      ...previous,
      designId,
      revision: previous.revision ?? 0,
      documentTitle: title.trim(),
      ...(typeof documentPath === 'string' && documentPath.length > 0 ? { documentPath } : {}),
      updatedAt: new Date().toISOString(),
    }),
  })
}

/** 按 designId 读一条原始记录；没有就是 null（不猜、不取最新）。 */
export function readLiveRecord({ dataDir, designId }) {
  if (typeof designId !== 'string' || designId.length === 0) return null
  return recordOf(readStore(dataDir), designId)
}

/** 本设计自己那一版几何的 revision。没有记录就返回 null（不许拿别人的凑）。 */
export function liveRevisionOf({ dataDir, designId }) {
  const record = readLiveRecord({ dataDir, designId })
  return Number.isFinite(record?.revision) ? record.revision : null
}

/** 所有登记过的 designId（按 updatedAt 新到旧，最多 limit 条）。 */
export function liveDesignIds({ dataDir, limit = 20 }) {
  const store = readStore(dataDir)
  return Object.values(store.designs)
    .filter((item) => typeof item?.designId === 'string' && item.designId.length > 0)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .slice(0, limit)
    .map((item) => item.designId)
}

/** 读回：按 designId 取；给不出 designId 时取全局最新的一条（调用方必须自己说明
 *  这是「最新」而不是「我要的那份」）。 */
export function readLive({ dataDir, designId }) {
  const store = readStore(dataDir)
  const direct = recordOf(store, designId)
  if (direct !== null) return { record: direct, matchedBy: 'designId' }
  if (typeof designId === 'string' && designId.length > 0) return { record: null, matchedBy: null }
  const entries = Object.values(store.designs)
  if (entries.length === 0) return { record: null, matchedBy: null }
  entries.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  return { record: entries[0], matchedBy: 'latest' }
}
