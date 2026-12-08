/**
 * 度量：**这套机制到底有没有让模型把机器做出来。**
 *
 * ## 为什么这个文件必须存在
 *
 * 到 R6 为止，每一轮都在加「更好的判断」。但判断变好和**交付变好**是两件事：
 * 一个判据可以更严谨，同时让模型多绕三圈。没有度量的话，优化就没有靶子——
 * 每次都能说服自己「这一版更对了」，而没有任何一个数字会因此变差。
 *
 * ## 只记程序**自己能测**的东西
 *
 * 这一条是踩出来的：上一版有个「进度 ■■■□□□ 4/7」，它也是个数，但它从
 * 「板上已经有什么」反推，于是没建出来的机构永远不会让它下降。
 * 一个测不准的数比没有数更坏，因为它会让人以为自己在改进。
 *
 * 所以这里只记四类，每一类都有明确的可观测依据：
 *
 * | 指标 | 怎么测（不靠谁的说法） |
 * |---|---|
 * | 可用交付率 | 这一版结束时 `completion.ratio === 1` 且没有 `insufficient` 义务 |
 * | 错误放行 | 某个检查器在 rev N 报 passed，之后它盯的那条又被改坏了（rev M > N 报 failed）|
 * | 返工 | 同一件/同一个 scope 在**已经报过断点之后**又被改，且断点没变 |
 * | 等待 | 工单从 drafted 到 submitted 的墙钟时间 |
 *
 * ## 记在哪
 *
 * 和板放一起：`<board>/metrics.jsonl`，一行一笔，只追加不重写。
 * 不写进板本身——板是**交付物**，度量是**过程记录**，混在一起会让
 * 「打开看这块板」变成「看一堆统计」，那正是用户反对的那种东西。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

const METRICS_FILE = 'metrics.jsonl'

/** 单笔操作记录。字段少而稳：多了以后读的人分不清哪条重要。 */
function entryOf(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const num = (value) => (typeof value === 'number' && isFinite(value) ? value : null)
  return {
    // 什么时候、哪一版、用什么工具干的。
    at: typeof input.at === 'string' ? input.at : new Date().toISOString(),
    rev: num(input.rev),
    tool: typeof input.tool === 'string' ? input.tool.slice(0, 32) : '',
    // 「这次改的是哪一件事」——返工判断靠它。没有就记空串，不编。
    operationId: typeof input.operationId === 'string' ? input.operationId.slice(0, 64) : '',
    // 这一版有多少件真的加了/挪了（不是"提交了几次"）。
    added: num(input.added),
    updated: num(input.updated),
    removed: num(input.removed),
    // 调度快照：这一版结束时程序怎么判断这台机器。
    phase: typeof input.phase === 'string' ? input.phase : '',
    itemCode: typeof input.itemCode === 'string' ? input.itemCode.slice(0, 40) : '',
    // 结清率。`null` 是「还没定交付等级」——不是 0，也不是 1。
    ratio: num(input.ratio),
    level: typeof input.level === 'string' ? input.level.slice(0, 24) : '',
    // 证据不足的义务有几条：它们把「通过」和「没查」区分开。
    insufficient: num(input.insufficient),
    // 这一笔的墙钟耗时（毫秒）：用于看「是不是卡住了」，不是性能跑分。
    durationMs: num(input.durationMs),
    // 检查器的通过/失败快照：错误放行靠它跨版本比对。
    checks: Array.isArray(input.checks)
      ? input.checks
          .filter((item) => item && typeof item.id === 'string')
          .slice(0, 120)
          .map((item) => ({ id: item.id, status: String(item.status || '') }))
      : [],
  }
}

/** 追加一笔。**失败不抛**：度量坏了不该让画图失败。 */
export async function recordOperation(dir, raw) {
  try {
    await fs.mkdir(dir, { recursive: true })
    await fs.appendFile(path.join(dir, METRICS_FILE), `${JSON.stringify(entryOf(raw))}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读回全部记录。读不出就是空表——不编。 */
export async function readOperations(dir) {
  try {
    const text = await fs.readFile(path.join(dir, METRICS_FILE), 'utf8')
    const out = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object') out.push(parsed)
      } catch {
        // 半行（写到一半断电）跳过就好，不该让整份统计失败
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * 从记录里算出四个指标。
 *
 * 每一个都**只在有依据时给数**，否则给 `null` 并说明为什么——
 * 「这一轮没有可评估的义务」和「全都没通过」是两件事，
 * 混成 0% 会让人去修一个不存在的问题。
 */
export function summarizeOperations(operations) {
  const rows = Array.isArray(operations) ? operations.filter((item) => item && typeof item === 'object') : []
  if (!rows.length) {
    return {
      empty: true,
      operations: 0,
      delivery: null,
      deliveryWhy: '还没有任何一笔操作记录——不是「交付率为 0」，是没开始',
      wrongPass: [],
      rework: null,
      reworkWhy: '没有记录就没有返工可言',
      waiting: null,
      waitingWhy: '没有工单记录',
      span: null,
    }
  }

  // ---- 可用交付率 --------------------------------------------------------
  //
  // 分母是**能评估的那些版本**：交付等级没定的版本不进分母（那时候
  // `ratio` 是 null，不是 0）。分子是结清率 1 且没有「证据不足」的版本。
  //
  // 为什么要求 insufficient === 0：一条「证据不足」的义务在 ratio 里照样算「没结清」，
  // 但如果某块板的 ratio 因为分母是 0 而给了 null，它就会被错当成"没问题"。
  const evaluable = rows.filter((row) => typeof row.ratio === 'number')
  const delivered = evaluable.filter((row) => row.ratio >= 1 && (row.insufficient || 0) === 0)
  const delivery = evaluable.length ? delivered.length / evaluable.length : null
  const deliveryWhy = evaluable.length
    ? `${delivered.length}/${evaluable.length} 个可评估版本真的结清了`
    : '每个版本都还没定交付等级——无从判断交付与否'

  // ---- 错误放行 ----------------------------------------------------------
  //
  // 一个检查器在 rev N 报 passed、之后又在 rev M > N 报 failed，
  // 说明 rev N 那次「通过」放过了真问题。这不是模型作弊，
  // 是检查器不够严——**它比"没检查"更危险，因为看起来验过了**。
  const wrongPass = []
  const lastOk = new Map()
  for (const row of rows) {
    if (typeof row.rev !== 'number') continue
    for (const check of Array.isArray(row.checks) ? row.checks : []) {
      if (!check || typeof check.id !== 'string') continue
      const previous = lastOk.get(check.id)
      if (check.status === 'failed' && previous) {
        wrongPass.push({ id: check.id, passedAt: previous.rev, failedAt: row.rev })
        lastOk.delete(check.id)
        continue
      }
      if (check.status === 'passed') lastOk.set(check.id, { rev: row.rev })
      else if (check.status !== 'passed') lastOk.delete(check.id)
    }
  }

  // ---- 返工 --------------------------------------------------------------
  //
  // 同一件事（operationId 或同一个断点 code）被反复处理：
  // 记录里连续出现同一个 `itemCode`，说明这个断点没被真正解决，
  // 而是一直在同一个地方来回改。
  const reworkMarks = []
  let run = 0
  let runCode = ''
  for (const row of rows) {
    const code = row.itemCode || ''
    if (code && code === runCode) run += 1
    else {
      if (run > 1) reworkMarks.push({ code: runCode, times: run })
      runCode = code
      run = code ? 1 : 0
    }
  }
  if (run > 1) reworkMarks.push({ code: runCode, times: run })
  // 返工率 = 卡在同一个断点上超过一次的，占全部断点出现次数的比例
  const totalMentions = rows.filter((row) => row.itemCode).length
  const rework = totalMentions ? reworkMarks.reduce((sum, item) => sum + (item.times - 1), 0) / totalMentions : null

  // ---- 等待 --------------------------------------------------------------
  //
  // 工单是唯一有「等」这个状态的：从下单到候选交回来。
  // 板本身没有等待——它只在你调工具时变。
  const waits = []
  const drafted = new Map()
  for (const row of rows) {
    if (!row.operationId) continue
    if (row.tool === 'draft_order:submit' && drafted.has(row.operationId)) {
      const start = drafted.get(row.operationId)
      const grown = new Date(row.at).getTime() - new Date(start).getTime()
      if (isFinite(grown) && grown >= 0) waits.push(grown)
      drafted.delete(row.operationId)
    } else if (row.tool === 'draft_order:draft') {
      drafted.set(row.operationId, row.at)
    }
  }
  const waiting = waits.length ? Math.round(waits.reduce((sum, ms) => sum + ms, 0) / waits.length / 1000) : null
  const waitingWhy = waits.length ? `${waits.length} 张工单从下单到交回候选的平均墙钟秒数` : '没有完成过一次「下单→交候选」'

  // 时间跨度：用于说清这些数是**同一轮预算下**的
  const times = rows.map((row) => new Date(row.at).getTime()).filter((t) => isFinite(t))
  const span = times.length ? { from: new Date(Math.min(...times)).toISOString(), to: new Date(Math.max(...times)).toISOString(), operations: rows.length } : null

  return {
    empty: false,
    operations: rows.length,
    revisions: rows.filter((row) => typeof row.rev === 'number').length,
    delivery,
    deliveryWhy,
    wrongPass,
    rework,
    reworkWhy: totalMentions ? `${reworkMarks.length} 处断点被反复处理` : '没有重复出现的断点',
    waiting,
    waitingWhy,
    span,
  }
}

/** 给人看的一段。写进 `draft_metrics` 的回执，也进摘要（只在有数据时）。 */
export function metricsText(summary) {
  const s = summary && typeof summary === 'object' ? summary : {}
  if (s.empty) return `度量：${s.deliveryWhy || '还没有记录'}`
  const lines = []
  const pct = (value) => (typeof value === 'number' ? `${Math.round(value * 100)}%` : '—')
  lines.push(`度量（${s.operations} 笔操作 · ${s.revisions} 版）`)
  lines.push(`  可用交付率 ${pct(s.delivery)} —— ${s.deliveryWhy}`)
  lines.push(`  错误放行 ${s.wrongPass.length} 处${s.wrongPass.length ? `：${s.wrongPass.slice(0, 3).map((item) => `${item.id} 在 rev ${item.passedAt} 放过、rev ${item.failedAt} 又坏了`).join('；')}` : '（没有检查器先过后坏）'}`)
  lines.push(`  返工 ${pct(s.rework)} —— ${s.reworkWhy}`)
  if (s.waiting !== null) lines.push(`  等待 ${s.waiting}s —— ${s.waitingWhy}`)
  return lines.join('\n')
}
