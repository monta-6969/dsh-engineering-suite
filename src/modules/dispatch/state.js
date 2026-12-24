/**
 * 共享状态：每单快照 + 跟踪记录 + 隔离磁盘持久化。
 *
 * 用 Symbol.for 挂在 globalThis 上，保证宿主插件（根作用域）与预设行/探针
 * 即使通过不同模块 URL 加载，也读同一份状态；不使用全局可变「下一单」变量，
 * 所有状态都按 childId/batchId 键控。
 *
 * 持久化（可选，由 apply 通过 configurePersistence 配置）：
 *   - 文件只落在 config.stateFile，或 config.traceFile 同目录的 dispatch-state.json；
 *     两者都没给时不写盘（不会写项目目录/夹具/desktop）。
 *   - 主快照 stateFile（version 2）做规范化：能力库快照进顶层 tables.capabilities，
 *     每单只存 {$dsh$cap: key} 引用；promptBlocks / refs / materials / sections /
 *     toolPlan 等大块与重复值进 tables.nodes 值表（长字符串与对象按内容去重），
 *     订单里只留引用，加载时物化回原对象形状。内存 API（listOrders/getOrder）不变。
 *   - 能力库快照在内存中按内容共享同一份深冻结对象；同内容多单只持久化一份。
 *   - 单项状态变化（applied / settled / revived / counters、调用方对订单顶层字段的
 *     直接修改、以及主快照已是 v2 后的新订单登记）不再重写主文件，而是同步追加到
 *     stateFile + '.journal'（NDJSON，逐条顺序写）。journal 记录带 epoch/seq：主快照
 *     带 epoch 与 seq，加载时只重放同 epoch 且 seq 大于主快照 seq 的记录。达到阈值
 *     （条数随快照体积自适应，最少 5 条；或 journal 过大）时才原子写一次新主快照
 *     并清空 journal。首次登记（主快照不存在或仍是旧 v1）会原子写一次 v2 主快照。
 *   - 主快照或 journal 损坏/无效/读取失败时 fail-closed：进入只读保护，不覆盖
 *     任何已有文件；registerOrder 落盘失败时回滚内存订单并抛 STATE_PERSIST_FAILED；
 *     保护状态下 registerOrder 抛 STATE_READ_ONLY。旧 version 1 单文件状态仍可读。
 */
import {
  appendFileSync, mkdirSync, readFileSync, renameSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'

const KEY = Symbol.for('dsh-engineering-suite.dispatch.state.v1')
// 内部表（能力库共享表、值表索引、journal 游标、持久化影子）挂在 state 的非枚举
// Symbol 上，不改变 getState() 的既有形状，也能被不同模块 URL 的 state.js 副本共享。
const INTERNAL = Symbol.for('dsh-engineering-suite.dispatch.state.internal.v2')
const MAX_TRACE = 4000
const STATE_VERSION = 2
const STATE_FORMAT = 'dsh-engineering-suite.dispatch.state'
const LEGACY_VERSION = 1

// 磁盘规范化：这些订单顶层字段（含完整 assembly）体积大或与订单内其他字段重复，
// 写入主快照时编码为值表引用；journal 不内联它们，若被直接改动则回退一次全量快照。
const HEAVY_ORDER_FIELDS = new Set(['assembly', 'promptBlocks', 'inheritedRefs', 'bodyText', 'task'])
// 结构字段：childId 是订单键，变化时同样走全量快照，journal 补丁不允许改/删。
const STRUCTURAL_ORDER_FIELDS = new Set(['childId'])
// 超过该长度的字符串进值表（共享相同长文本，如能力正文、引用原文、任务正文）。
const STRING_INTERN_MIN = 24
const NODE_REF = '$dsh$node'
const CAP_REF = '$dsh$cap'
// journal 压缩阈值：最少 5 条；快照越大允许攒越多条（每 ~4KB 快照多攒 1 条），
// 使单次增量写的摊还成本不随历史线性增长；同时用绝对字节上限兜底。
// 下限取 5 让一次完整的“应用→结算→两次恢复”流程在结束前压缩一次，主快照保持较新。
const MIN_JOURNAL_RECORDS = 5
const JOURNAL_SNAPSHOT_DIVISOR = 4096
const MAX_JOURNAL_BYTES = 1024 * 1024

// protection 仅在“已有状态文件/journal 无法可信读取/解析”时设置；它让一切持久化写拒绝覆盖。
// load 记录最近一次 loadState 的结果，供诊断与人工恢复判断。
let persistence = { stateFile: null, onEvent: null, protection: null, load: null }

function newEpoch() {
  return `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function freshInternal({ epoch = newEpoch(), seq = 0, snapshotBytes = 0 } = {}) {
  return {
    epoch,
    seq,
    snapshotBytes,
    capabilities: new Map(),     // capKey -> { canonical, value(冻结) }
    capByCanonical: new Map(),   // canonical -> capKey
    capSeq: 0,
    nodes: new Map(),            // nodeId -> encoded node（与主快照 tables.nodes 一致）
    nodeIndex: new Map(),        // canonical(encoded node) -> nodeId
    nodeSeq: 0,
    shadows: new Map(),          // childId -> Map<field, canonical>
    journalReady: false,         // 磁盘上的 journal 头是否已绑定当前 epoch
    journalCount: 0,             // 当前 journal 中已落盘的增量记录数
    journalBytes: 0,
    journalBroken: false,        // 追加失败且无法回退截断：下次写改走全量快照
    forceSnapshot: false,        // 内存已有订单但主快照不存在：下次写全量快照
    mainIsV2: false,             // 当前主快照是否已是 v2（决定新订单能否追加 add 记录）
  }
}

function freshState() {
  const state = {
    orders: new Map(),      // childId -> order snapshot (含 applied 标记；内存中保持完整对象形状)
    batches: new Map(),     // batchId -> { parentId, jobs: [childId|...], createdAt }
    trace: [],              // { at, kind, ... } 短记录（不转储完整提示词/隐藏推理）
    counters: { order: 0, batch: 0 },
  }
  Object.defineProperty(state, INTERNAL, {
    value: freshInternal(), enumerable: false, configurable: true, writable: true,
  })
  return state
}

function internalOf(state) {
  if (!state[INTERNAL]) {
    Object.defineProperty(state, INTERNAL, {
      value: freshInternal(), enumerable: false, configurable: true, writable: true,
    })
  }
  return state[INTERNAL]
}

export function getState() {
  if (!globalThis[KEY]) globalThis[KEY] = freshState()
  return globalThis[KEY]
}

export function resetState() {
  globalThis[KEY] = freshState()
  persistence = { stateFile: null, onEvent: null, protection: null, load: null }
  return globalThis[KEY]
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 记录持久化降级事件：内存 trace + 宿主 trace 文件（若配置），自身永不抛。 */
function reportPersistenceIssue(kind, data) {
  let entry
  try { entry = trace(kind, { persistence: 'degraded', ...data }) } catch { entry = { kind, ...data } }
  try {
    if (typeof persistence.onEvent === 'function') persistence.onEvent({ ...data, kind, persistence: 'degraded' })
  } catch { /* trace failure must not change tool behaviour */ }
  return entry
}

/**
 * 配置隔离状态文件并读回旧单（apply 时调用）。
 * 重新配置会清空上一次的只读保护（随后应立即调用 loadState 重新判定）。
 * @param {{stateFile?: string|null, onEvent?: Function}} opts
 */
export function configurePersistence(opts = {}) {
  const stateFile = opts.stateFile ? resolve(opts.stateFile) : null
  // 对同一状态文件的既有只读保护不因重配而消失：仍须 loadState 重新读到可信状态（或显式解锁）才可写。
  const keepProtection = persistence.protection && persistence.stateFile === stateFile ? persistence.protection : null
  persistence = {
    stateFile,
    onEvent: typeof opts.onEvent === 'function' ? opts.onEvent : null,
    protection: keepProtection,
    load: null,
  }
  return { stateFile }
}

export function persistencePath() {
  return persistence.stateFile
}

/** 当前持久化保护状态（只读诊断用；不触发任何文件操作）。 */
export function persistenceStatus() {
  const p = persistence.protection
  const internal = internalOf(getState())
  return {
    stateFile: persistence.stateFile,
    readOnly: Boolean(p),
    protection: p ? { ...p } : null,
    lastLoad: persistence.load ? { ...persistence.load } : null,
    journal: persistence.stateFile ? {
      path: `${persistence.stateFile}.journal`,
      ready: internal.journalReady,
      entries: internal.journalCount,
      bytes: internal.journalBytes,
    } : null,
  }
}

/** 人工修复/移走状态文件后的显式解锁；本身不读写文件，下一次 load/persist 才会重新判定。 */
export function clearPersistenceProtection() {
  const had = persistence.protection
  persistence.protection = null
  if (had) {
    try { trace('state-protection-cleared', { path: had.path ?? persistence.stateFile, reason: had.reason ?? had.kind ?? null }) } catch { /* ignore */ }
  }
  return persistenceStatus()
}

function protectionError(protection) {
  const file = protection?.path ?? persistence.stateFile
  const detail = protection?.detail ? `：${protection.detail}` : ''
  return `状态文件处于只读保护，拒绝覆盖已有状态：${file}（${protection?.kind ?? 'unknown'}${detail}）。本单未启动；请先人工修复或移走该文件，再重新加载状态（loadState）或显式解除保护后重试`
}

/** 进入只读保护：记录原因；之后持久化写不再落盘，直至文件被人工修复/移走并重新加载。 */
function protect(kind, detail, extra = {}) {
  const record = {
    kind,
    path: persistence.stateFile,
    detail: typeof detail === 'string' ? detail : errorText(detail),
    at: new Date().toISOString(),
    ...extra,
  }
  persistence.protection = record
  return record
}

/* -------------------------------------------------------------------------- */
/* 纯 JSON 工具：稳定序列化 / 深冻结 / 能力库内容共享                          */
/* -------------------------------------------------------------------------- */

/** 稳定序列化（对象键排序；与 JSON.stringify 相同的 undefined/非有限数语义），用于内容去重。 */
function stableStringify(value) {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'number' || type === 'boolean') {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? 'null' : encoded
  }
  if (type !== 'object') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item === undefined ? null : item)).join(',')}]`
  }
  const keys = Object.keys(value).filter(key => {
    const item = value[key]
    return item !== undefined && typeof item !== 'function' && typeof item !== 'symbol'
  }).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function cloneJson(value) {
  if (value === undefined) return undefined
  const text = JSON.stringify(value)
  return text === undefined ? undefined : JSON.parse(text)
}

function deepFreeze(value, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  return Object.freeze(value)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/** 能力库快照按内容 intern：同内容只保留一份深冻结对象，返回 capKey。 */
function internCapability(internal, value) {
  const canonical = stableStringify(value)
  const existing = internal.capByCanonical.get(canonical)
  if (existing) return existing
  internal.capSeq += 1
  const key = `cap-${internal.capSeq}`
  const frozen = deepFreeze(cloneJson(value))
  internal.capabilities.set(key, { canonical, value: frozen })
  internal.capByCanonical.set(canonical, key)
  return key
}

/** 把已经冻结/克隆好的能力库对象直接挂到表里（不二次克隆，保持引用共享）。 */
function adoptPreparedCapability(internal, canonical, value) {
  const existing = internal.capByCanonical.get(canonical)
  if (existing) return existing
  internal.capSeq += 1
  const key = `cap-${internal.capSeq}`
  internal.capabilities.set(key, { canonical, value })
  internal.capByCanonical.set(canonical, key)
  return key
}

/**
 * 把订单 assembly.capability 换成共享冻结对象（同内容多单同一引用），
 * 并确保能力表里有对应条目。旧 v1 文件读回后也走这里完成共享。
 */
function adoptOrderCapabilities(orders, internal) {
  for (const order of orders.values()) {
    const assembly = order?.assembly
    if (!assembly || typeof assembly !== 'object' || Array.isArray(assembly)) continue
    if (!hasOwn(assembly, 'capability') || assembly.capability === undefined) continue
    const key = internCapability(internal, assembly.capability)
    order.assembly = { ...assembly, capability: internal.capabilities.get(key).value }
  }
}

/* -------------------------------------------------------------------------- */
/* 编码器：值表 nodes + 能力库表 capabilities + 订单引用                        */
/* -------------------------------------------------------------------------- */

/**
 * 创建编码器。fresh=true 用于整份主快照（从空值表开始）；fresh=false 用于
 * journal add 增量（沿用主快照已有的值表/能力表 id，只产出新增节点与新能力）。
 * 编码阶段不改 internal：新能力/新节点都先暂存，写盘成功后再 commitEncoderState。
 */
function createEncoder(internal, { fresh = false, preparedCaps = null } = {}) {
  const nodes = fresh ? new Map() : new Map(internal.nodes)
  const nodeIndex = fresh ? new Map() : new Map(internal.nodeIndex)
  let nodeSeq = fresh ? 0 : internal.nodeSeq
  const capKeys = new Map(internal.capByCanonical)
  let capSeq = internal.capSeq
  const newCaps = new Map()       // key -> { canonical, value, encoded }
  const referencedCaps = new Set()

  function refNode(encoded) {
    const canonical = stableStringify(encoded)
    let id = nodeIndex.get(canonical)
    if (!id) {
      nodeSeq += 1
      id = `n${nodeSeq}`
      nodeIndex.set(canonical, id)
      nodes.set(id, encoded)
    }
    return { [NODE_REF]: id }
  }

  function encodeValue(value) {
    if (value === null) return null
    const type = typeof value
    if (type === 'string') return value.length >= STRING_INTERN_MIN ? refNode(value) : value
    if (type === 'number') return Number.isFinite(value) ? value : null
    if (type === 'boolean') return value
    if (type !== 'object') return null
    if (Array.isArray(value)) return refNode(value.map(item => encodeValue(item === undefined ? null : item)))
    const out = {}
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = encodeValue(item)
    }
    return refNode(out)
  }

  function capRefFor(item) {
    const canonical = stableStringify(item)
    let key = capKeys.get(canonical)
    if (!key) {
      capSeq += 1
      key = `cap-${capSeq}`
      const frozen = (preparedCaps && preparedCaps.get(canonical)) || deepFreeze(cloneJson(item))
      const encoded = encodeValue(frozen)
      newCaps.set(key, { canonical, value: frozen, encoded })
      capKeys.set(canonical, key)
    }
    referencedCaps.add(key)
    return key
  }

  function encodeAssembly(assembly) {
    const out = {}
    for (const key of Object.keys(assembly)) {
      const item = assembly[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      if (key === 'capability') {
        out.capability = { [CAP_REF]: capRefFor(item) }
        continue
      }
      out[key] = encodeValue(item)
    }
    return refNode(out)
  }

  function encodeOrder(order) {
    const out = {}
    for (const key of Object.keys(order)) {
      const item = order[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      if (key === 'assembly' && item && typeof item === 'object' && !Array.isArray(item)) out[key] = encodeAssembly(item)
      else if (HEAVY_ORDER_FIELDS.has(key)) out[key] = encodeValue(item)
      else out[key] = item
    }
    return out
  }

  /** 主快照用：本次编码引用到的全部能力（旧能力重新编码，新能力用暂存值）。 */
  function usedCapEntries() {
    const out = new Map()
    for (const key of referencedCaps) {
      if (newCaps.has(key)) out.set(key, newCaps.get(key).encoded)
      else out.set(key, encodeValue(internal.capabilities.get(key).value))
    }
    return out
  }

  return {
    encodeOrder,
    usedCapEntries,
    nodes,
    nodeIndex,
    get nodeSeq() { return nodeSeq },
    get capSeq() { return capSeq },
    newCaps,
  }
}

/** 写盘成功后把编码器新增的节点/能力提交到 internal。 */
function commitEncoderState(internal, encoder) {
  internal.nodes = encoder.nodes
  internal.nodeIndex = encoder.nodeIndex
  internal.nodeSeq = encoder.nodeSeq
  internal.capSeq = encoder.capSeq
  for (const [key, info] of encoder.newCaps) {
    internal.capabilities.set(key, { canonical: info.canonical, value: info.value })
    internal.capByCanonical.set(info.canonical, key)
  }
}

/** 生成 version 2 主快照 payload（含新 epoch 与当前 seq）。 */
function buildSnapshotPayload(state, internal, epoch, preparedCaps = null) {
  const encoder = createEncoder(internal, { fresh: true, preparedCaps })
  const orders = [...state.orders.values()].map(order => encoder.encodeOrder(order))
  // 先编码能力表（可能向 nodes 追加节点），再冻结 nodes 快照，避免漏掉能力表引用的节点。
  const capabilities = encoder.usedCapEntries()
  const nodes = Object.fromEntries(encoder.nodes)
  const payload = JSON.stringify({
    version: STATE_VERSION,
    format: STATE_FORMAT,
    savedAt: new Date().toISOString(),
    epoch,
    seq: internal.seq,
    counters: { order: state.counters.order, batch: state.counters.batch },
    tables: { nodes, capabilities: Object.fromEntries(capabilities) },
    orders,
    batches: [...state.batches.entries()],
  })
  return { payload, encoder }
}

/* -------------------------------------------------------------------------- */
/* 主快照解码（v1 / v2）                                                        */
/* -------------------------------------------------------------------------- */

function parseBatches(parsed) {
  const batches = new Map()
  if (Array.isArray(parsed.batches)) {
    for (const pair of parsed.batches) {
      if (!Array.isArray(pair) || typeof pair[0] !== 'string') throw new Error('batches 条目格式无效')
      batches.set(pair[0], pair[1])
    }
  }
  return batches
}

function parseCounters(parsed) {
  const toCount = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : 0)
  return { order: toCount(parsed.counters?.order), batch: toCount(parsed.counters?.batch) }
}

/** 旧版（version 1）单文件状态：orders 为完整订单数组，能力库随每单各存一份。 */
function decodeStateV1(parsed) {
  if (!Array.isArray(parsed.orders)) throw new Error('orders 不是数组')
  const orders = new Map()
  for (const item of parsed.orders) {
    if (!item || typeof item !== 'object' || typeof item.childId !== 'string' || item.childId === '') {
      throw new Error('订单记录缺少 childId')
    }
    if (orders.has(item.childId)) throw new Error(`订单 childId 重复：${item.childId}`)
    orders.set(item.childId, { ...item })
  }
  return {
    orders,
    batches: parseBatches(parsed),
    counters: parseCounters(parsed),
    seq: 0,
    epoch: null,
    capabilities: new Map(),
    capByCanonical: new Map(),
    capSeq: 0,
    nodes: {},
    mainIsV2: false,
  }
}

/**
 * version 2 主快照：解码值表/能力表并物化每单完整对象；引用缺失、成环或结构错误都抛错。
 * 返回值同时带 applyAdd(record, lineNo)：journal 重放 add 记录时，把记录里的增量
 * 节点/能力并入当前值表后解码新订单，保证跨进程恢复时多单共享与去重仍然成立。
 */
function decodeStateV2(parsed) {
  if (typeof parsed.epoch !== 'string' || parsed.epoch === '') throw new Error('epoch 无效')
  if (!Number.isInteger(parsed.seq) || parsed.seq < 0) throw new Error('seq 无效')
  if (!Array.isArray(parsed.orders)) throw new Error('orders 不是数组')
  const tables = parsed.tables
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) throw new Error('tables 无效')
  const nodes = tables.nodes
  const rawCaps = tables.capabilities
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) throw new Error('tables.nodes 无效')
  if (!rawCaps || typeof rawCaps !== 'object' || Array.isArray(rawCaps)) throw new Error('tables.capabilities 无效')

  const workingNodes = { ...nodes }
  const capValues = new Map()     // capKey -> frozen decoded value
  const capabilities = new Map()  // capKey -> { canonical, value }
  const capByCanonical = new Map()
  let capSeq = 0

  function decodeNode(id, stack) {
    if (typeof id !== 'string' || !hasOwn(workingNodes, id)) throw new Error(`节点引用缺失：${String(id)}`)
    if (stack.has(id)) throw new Error(`节点引用成环：${id}`)
    stack.add(id)
    const value = decodeValue(workingNodes[id], stack)
    stack.delete(id)
    return value
  }

  function decodeValue(value, stack) {
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.map(item => decodeValue(item, stack))
    const keys = Object.keys(value)
    if (keys.length === 1 && keys[0] === NODE_REF && typeof value[NODE_REF] === 'string') {
      return decodeNode(value[NODE_REF], stack)
    }
    if (keys.length === 1 && keys[0] === CAP_REF && typeof value[CAP_REF] === 'string') {
      const key = value[CAP_REF]
      if (!capValues.has(key)) throw new Error(`能力库引用缺失：${key}`)
      return capValues.get(key)
    }
    const out = {}
    for (const key of keys) out[key] = decodeValue(value[key], stack)
    return out
  }

  function addCapability(key, encoded) {
    if (typeof key !== 'string' || key === '') throw new Error('能力库 key 无效')
    const value = deepFreeze(decodeValue(encoded, new Set()))
    if (capValues.has(key)) {
      if (stableStringify(capValues.get(key)) !== stableStringify(value)) throw new Error(`能力库 key 重复且内容不同：${key}`)
      return
    }
    capValues.set(key, value)
    const canonical = stableStringify(value)
    if (!capByCanonical.has(canonical)) {
      capabilities.set(key, { canonical, value })
      capByCanonical.set(canonical, key)
    }
    const match = /^cap-(\d+)$/.exec(key)
    if (match) capSeq = Math.max(capSeq, Number(match[1]))
  }

  function decodeOrder(item) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('订单记录必须是对象')
    const order = {}
    for (const key of Object.keys(item)) {
      order[key] = HEAVY_ORDER_FIELDS.has(key) ? decodeValue(item[key], new Set()) : item[key]
    }
    return order
  }

  for (const key of Object.keys(rawCaps)) addCapability(key, rawCaps[key])

  const orders = new Map()
  for (const item of parsed.orders) {
    const order = decodeOrder(item)
    if (typeof order.childId !== 'string' || order.childId === '') throw new Error('订单记录缺少 childId')
    if (orders.has(order.childId)) throw new Error(`订单 childId 重复：${order.childId}`)
    orders.set(order.childId, order)
  }

  function applyAdd(record, lineNo) {
    if (record.nodes !== undefined) {
      if (!record.nodes || typeof record.nodes !== 'object' || Array.isArray(record.nodes)) {
        throw new Error(`journal 第 ${lineNo} 行 add.nodes 无效`)
      }
      for (const id of Object.keys(record.nodes)) {
        if (hasOwn(workingNodes, id)) {
          if (stableStringify(workingNodes[id]) !== stableStringify(record.nodes[id])) {
            throw new Error(`journal 第 ${lineNo} 行 add 覆盖已有节点：${id}`)
          }
          continue
        }
        workingNodes[id] = record.nodes[id]
      }
    }
    if (record.capabilities !== undefined) {
      if (!record.capabilities || typeof record.capabilities !== 'object' || Array.isArray(record.capabilities)) {
        throw new Error(`journal 第 ${lineNo} 行 add.capabilities 无效`)
      }
      for (const key of Object.keys(record.capabilities)) addCapability(key, record.capabilities[key])
    }
    if (!record.order || typeof record.order !== 'object' || Array.isArray(record.order)) {
      throw new Error(`journal 第 ${lineNo} 行 add.order 无效`)
    }
    const order = decodeOrder(record.order)
    if (typeof order.childId !== 'string' || order.childId === '') throw new Error(`journal 第 ${lineNo} 行 add 订单缺少 childId`)
    if (record.id !== order.childId) throw new Error(`journal 第 ${lineNo} 行 add id 与订单不一致`)
    if (orders.has(order.childId)) throw new Error(`journal 第 ${lineNo} 行 add 重复订单：${order.childId}`)
    orders.set(order.childId, order)
  }

  return {
    orders,
    batches: parseBatches(parsed),
    counters: parseCounters(parsed),
    seq: parsed.seq,
    epoch: parsed.epoch,
    capabilities,
    capByCanonical,
    getCapSeq: () => capSeq,
    nodes: workingNodes,
    applyAdd,
    mainIsV2: true,
  }
}

function maxIds(orders, batches) {
  let maxOrder = 0
  let maxBatch = 0
  for (const item of orders.values()) {
    const om = /^JOB-(\d+)$/.exec(String(item?.orderId ?? ''))
    if (om) maxOrder = Math.max(maxOrder, Number(om[1]))
    const bm = /^BATCH-(\d+)$/.exec(String(item?.batchId ?? ''))
    if (bm) maxBatch = Math.max(maxBatch, Number(bm[1]))
  }
  for (const batchId of batches.keys()) {
    const bm = /^BATCH-(\d+)$/.exec(batchId)
    if (bm) maxBatch = Math.max(maxBatch, Number(bm[1]))
  }
  return { maxOrder, maxBatch }
}

/* -------------------------------------------------------------------------- */
/* journal：NDJSON 增量记录（add / patch / counters），按 epoch + seq 绑定主快照 */
/* -------------------------------------------------------------------------- */

function journalError(kind, detail) {
  const error = new Error(detail)
  error.journalKind = kind
  return error
}

/**
 * 解析 journal 文本。第一条非空行必须是头（version/epoch）；其余每行一条记录。
 * 头部缺失/损坏或记录 JSON 损坏都抛错，由 loadState 进入只读保护。
 */
function parseJournal(raw) {
  const lines = raw.split(/\r?\n/)
  let header = null
  const entries = []
  let lineNo = 0
  for (const line of lines) {
    lineNo += 1
    if (line.trim() === '') continue
    let item
    try {
      item = JSON.parse(line)
    } catch (error) {
      throw journalError('corrupt', `journal 第 ${lineNo} 行 JSON 解析失败：${errorText(error)}`)
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw journalError('corrupt', `journal 第 ${lineNo} 行不是对象`)
    }
    if (!header) {
      if (item.v !== STATE_VERSION || item.journal !== true || (typeof item.epoch !== 'string' && item.epoch !== null)) {
        throw journalError('corrupt', `journal 头无效（第 ${lineNo} 行）`)
      }
      header = item
      continue
    }
    entries.push({ item, lineNo })
  }
  return { header, entries }
}

/** 严格校验并重放 journal 记录到 loaded（只改 loaded 的副本，不触碰内存状态）。 */
function replayJournal(loaded, parsedEntries, snapshotSeq) {
  let lastSeq = 0
  let applied = 0
  let ignored = 0

  const requireCount = (value, label, lineNo) => {
    if (!Number.isInteger(value) || value < 0) throw new Error(`journal 第 ${lineNo} 行 ${label} 无效`)
  }

  for (const { item, lineNo } of parsedEntries) {
    if (item.v !== STATE_VERSION) throw new Error(`journal 第 ${lineNo} 行版本无效：${String(item.v)}`)
    if (!Number.isInteger(item.seq) || item.seq <= 0) throw new Error(`journal 第 ${lineNo} 行 seq 无效`)
    if (item.seq <= lastSeq) throw new Error(`journal 第 ${lineNo} 行 seq 非递增`)
    lastSeq = item.seq
    const isNew = item.seq > snapshotSeq
    if (item.t === 'counters') {
      if (item.order === undefined && item.batch === undefined) throw new Error(`journal 第 ${lineNo} 行 counters 缺字段`)
      if (item.order !== undefined) requireCount(item.order, 'order', lineNo)
      if (item.batch !== undefined) requireCount(item.batch, 'batch', lineNo)
      if (isNew) {
        if (item.order !== undefined) loaded.counters.order = Math.max(loaded.counters.order, item.order)
        if (item.batch !== undefined) loaded.counters.batch = Math.max(loaded.counters.batch, item.batch)
        applied += 1
      } else {
        ignored += 1
      }
      continue
    }
    if (item.t === 'patch') {
      if (typeof item.id !== 'string' || item.id === '') throw new Error(`journal 第 ${lineNo} 行补丁缺少订单 id`)
      const order = loaded.orders.get(item.id)
      if (!order) throw new Error(`journal 第 ${lineNo} 行补丁引用未知订单：${item.id}`)
      const set = item.set
      const del = item.del
      if (set !== undefined && (!set || typeof set !== 'object' || Array.isArray(set))) {
        throw new Error(`journal 第 ${lineNo} 行 set 无效`)
      }
      if (del !== undefined && !Array.isArray(del)) throw new Error(`journal 第 ${lineNo} 行 del 无效`)
      if (isNew) {
        if (set !== undefined) {
          for (const key of Object.keys(set)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
              throw new Error(`journal 第 ${lineNo} 行 set 含非法字段：${key}`)
            }
            if (HEAVY_ORDER_FIELDS.has(key) || STRUCTURAL_ORDER_FIELDS.has(key)) {
              throw new Error(`journal 第 ${lineNo} 行不允许内联重型/结构字段：${key}`)
            }
            order[key] = set[key]
          }
        }
        if (del !== undefined) {
          for (const key of del) {
            if (typeof key !== 'string') throw new Error(`journal 第 ${lineNo} 行 del 项无效`)
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
              throw new Error(`journal 第 ${lineNo} 行 del 含非法字段：${key}`)
            }
            if (STRUCTURAL_ORDER_FIELDS.has(key)) {
              throw new Error(`journal 第 ${lineNo} 行不允许删除结构字段：${key}`)
            }
            delete order[key]
          }
        }
        applied += 1
      } else {
        ignored += 1
      }
      continue
    }
    if (item.t === 'add') {
      if (typeof item.id !== 'string' || item.id === '') throw new Error(`journal 第 ${lineNo} 行 add 缺少订单 id`)
      if (isNew) {
        if (typeof loaded.applyAdd !== 'function') {
          throw new Error(`journal 第 ${lineNo} 行 add 需要 version 2 主快照`)
        }
        loaded.applyAdd(item, lineNo)
        applied += 1
      } else {
        ignored += 1
      }
      continue
    }
    throw new Error(`journal 第 ${lineNo} 行类型未知：${String(item.t)}`)
  }

  loaded.seq = Math.max(snapshotSeq, lastSeq)
  return { applied, ignored }
}

/* -------------------------------------------------------------------------- */
/* 写入：原子主快照 + 追加 journal + 阈值压缩                                   */
/* -------------------------------------------------------------------------- */

/** 原子写主快照（新 epoch），成功后清理 journal 并重建影子；失败不改 epoch/journal 游标。 */
function writeSnapshotAtomic(state, internal, preparedCaps = null) {
  const file = persistence.stateFile
  let tmp = null
  try {
    mkdirSync(dirname(file), { recursive: true })
    const epoch = newEpoch()
    const { payload, encoder } = buildSnapshotPayload(state, internal, epoch, preparedCaps)
    tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
    commitEncoderState(internal, encoder)
    internal.epoch = epoch
    internal.snapshotBytes = Buffer.byteLength(payload, 'utf8')
    internal.journalReady = false
    internal.journalCount = 0
    internal.journalBytes = 0
    internal.journalBroken = false
    internal.forceSnapshot = false
    internal.mainIsV2 = true
    // 主快照已包含当前全部状态；旧 journal 的 epoch 已过期，删掉或留给下次追加时覆盖。
    // 若旧 journal 删不掉（例如路径被目录占用），后续写改走全量快照，保证状态仍可落盘。
    try {
      unlinkSync(`${file}.journal`)
    } catch (error) {
      if (!(error && error.code === 'ENOENT')) internal.journalBroken = true
    }
    rebuildShadows(state, internal)
    return { ok: true }
  } catch (error) {
    if (tmp) { try { unlinkSync(tmp) } catch { /* ignore */ } }
    const message = errorText(error)
    reportPersistenceIssue('state-persist-failed', { path: file, error: message })
    return { ok: false, reason: 'write-failed', error: message }
  }
}

/** 追加一条 journal 记录；首次写入/epoch 失效时先重置 journal 头。失败不更新内存游标。 */
function appendJournal(internal, record) {
  const file = persistence.stateFile
  const journalFile = `${file}.journal`
  try {
    mkdirSync(dirname(journalFile), { recursive: true })
    if (!internal.journalReady) {
      const header = `${JSON.stringify({ v: STATE_VERSION, journal: true, epoch: internal.epoch, at: new Date().toISOString() })}\n`
      writeFileSync(journalFile, header, 'utf8')
      internal.journalReady = true
      internal.journalCount = 0
      internal.journalBytes = Buffer.byteLength(header, 'utf8')
    }
    const before = internal.journalBytes
    const line = `${JSON.stringify(record)}\n`
    try {
      appendFileSync(journalFile, line, 'utf8')
    } catch (error) {
      // 尽量把可能写了一半的行截掉，保持 journal 可重放；截不掉则下次写改走全量快照。
      try {
        truncateSync(journalFile, before)
      } catch {
        internal.journalBroken = true
      }
      throw error
    }
    internal.journalCount += 1
    internal.journalBytes += Buffer.byteLength(line, 'utf8')
    return { ok: true }
  } catch (error) {
    const message = errorText(error)
    reportPersistenceIssue('state-persist-failed', { path: file, error: message, journal: true })
    return { ok: false, reason: 'write-failed', error: message }
  }
}

function shouldCompact(internal) {
  const threshold = Math.max(MIN_JOURNAL_RECORDS, Math.floor(internal.snapshotBytes / JOURNAL_SNAPSHOT_DIVISOR))
  return internal.journalCount >= threshold || internal.journalBytes >= MAX_JOURNAL_BYTES
}

/** 追加成功后按阈值决定是否压缩；压缩失败不回滚已追加的 journal 记录。 */
function maybeCompact(state, internal) {
  if (!internal.forceSnapshot && !internal.journalBroken && !shouldCompact(internal)) return { ok: true }
  return writeSnapshotAtomic(state, internal)
}

function refuseProtectedWrite() {
  const file = persistence.stateFile
  const protection = persistence.protection
  const error = protectionError(protection)
  reportPersistenceIssue('state-write-refused', {
    path: file, protection: protection.kind, error, readOnly: true,
    ...(protection.detail ? { detail: protection.detail } : {}),
  })
  return { ok: false, reason: 'protected', error, protected: true }
}

/** 计数器变化（nextOrderId/nextBatchId）：追加一条绝对计数器记录。 */
function persistCounters() {
  const file = persistence.stateFile
  if (!file) return { ok: false, reason: 'disabled' }
  if (persistence.protection) return refuseProtectedWrite()
  const state = getState()
  const internal = internalOf(state)
  if (internal.forceSnapshot || internal.journalBroken) return writeSnapshotAtomic(state, internal)
  const appended = appendJournal(internal, {
    v: STATE_VERSION, seq: internal.seq + 1, t: 'counters',
    order: state.counters.order, batch: state.counters.batch,
  })
  if (!appended.ok) return appended
  internal.seq += 1
  return maybeCompact(state, internal)
}

function shadowForOrder(order) {
  const map = new Map()
  for (const key of Object.keys(order)) {
    const value = order[key]
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue
    map.set(key, stableStringify(value))
  }
  return map
}

/** 单个订单顶层字段变化：与上次落盘影子做 diff，只把变化字段追加为 patch。 */
function diffOrder(order, internal) {
  const prev = internal.shadows.get(order.childId) || new Map()
  const next = new Map()
  const set = {}
  const del = []
  let heavyChanged = false
  for (const key of Object.keys(order)) {
    const value = order[key]
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue
    const canonical = stableStringify(value)
    next.set(key, canonical)
    if (prev.get(key) === canonical) continue
    if (HEAVY_ORDER_FIELDS.has(key) || STRUCTURAL_ORDER_FIELDS.has(key)) heavyChanged = true
    else set[key] = value
  }
  for (const key of prev.keys()) {
    if (next.has(key)) continue
    if (HEAVY_ORDER_FIELDS.has(key) || STRUCTURAL_ORDER_FIELDS.has(key)) heavyChanged = true
    else del.push(key)
  }
  return {
    changed: heavyChanged || Object.keys(set).length > 0 || del.length > 0,
    heavyChanged, set, del, next,
  }
}

function persistOrderChange(order) {
  const file = persistence.stateFile
  if (!file) return { ok: false, reason: 'disabled' }
  if (persistence.protection) return refuseProtectedWrite()
  const state = getState()
  const internal = internalOf(state)
  const diff = diffOrder(order, internal)
  if (!diff.changed) return { ok: true, noop: true }
  // 重型/结构字段被直接改动（正常 mark* 不会）或 journal 已不可追加：回退一次原子全量快照。
  if (diff.heavyChanged || internal.forceSnapshot || internal.journalBroken) {
    return writeSnapshotAtomic(state, internal)
  }
  const record = { v: STATE_VERSION, seq: internal.seq + 1, t: 'patch', id: order.childId }
  if (Object.keys(diff.set).length > 0) record.set = diff.set
  if (diff.del.length > 0) record.del = diff.del
  const appended = appendJournal(internal, record)
  if (!appended.ok) return appended
  internal.seq += 1
  internal.shadows.set(order.childId, diff.next)
  return maybeCompact(state, internal)
}

function rebuildShadows(state, internal) {
  const shadows = new Map()
  for (const order of state.orders.values()) shadows.set(order.childId, shadowForOrder(order))
  internal.shadows = shadows
}

/* -------------------------------------------------------------------------- */
/* loadState                                                                    */
/* -------------------------------------------------------------------------- */

function failLoad(kind, detail, extra = {}) {
  const protection = protect(kind, detail, extra)
  reportPersistenceIssue('state-load-failed', {
    path: extra.part === 'journal' ? `${persistence.stateFile}.journal` : persistence.stateFile,
    error: detail, readOnly: true, protection: protection.kind,
    ...(extra.part ? { part: extra.part } : {}),
  })
  const result = {
    loaded: false, reason: kind, readOnly: true, protection: { ...protection },
    ...(extra.part ? { part: extra.part } : {}),
  }
  persistence.load = result
  return result
}

/**
 * 从隔离状态文件读回旧订单/批次/计数器，并重放 journal 增量。
 * - 主文件不存在（ENOENT）→ 正常可写空态，reason='absent'（残留 journal 不可信，忽略）。
 * - 读取失败（非 ENOENT）/ JSON 损坏 / 结构或版本无效 / journal 损坏或重放失败 →
 *   进入只读保护，reason 对应 'read-error' | 'corrupt' | 'invalid'，返回 readOnly:true；
 *   不修改内存订单，不抛。
 * - 成功 → 清空保护。
 */
export function loadState() {
  const file = persistence.stateFile
  if (!file) {
    persistence.load = { loaded: false, reason: 'disabled' }
    return { loaded: false, reason: 'disabled' }
  }
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      // 主快照不存在：没有任何已提交订单可被覆盖；旧 journal 的 epoch 对不上，下次写时重置。
      // 保留旧实现“absent 不清内存”的语义；若内存里已有订单，下次持久化改为全量快照落盘。
      const state = getState()
      const previous = internalOf(state)
      const priorOrders = state.orders.size
      const internal = freshInternal({ epoch: newEpoch(), seq: 0 })
      internal.forceSnapshot = priorOrders > 0
      // 沿用内存里的能力库共享表，保证既有订单与新登记订单仍引用同一份冻结对象。
      internal.capabilities = previous.capabilities
      internal.capByCanonical = previous.capByCanonical
      internal.capSeq = previous.capSeq
      adoptOrderCapabilities(state.orders, internal)
      rebuildShadows(state, internal)
      state[INTERNAL] = internal
      persistence.protection = null
      persistence.load = { loaded: false, reason: 'absent' }
      return { loaded: false, reason: 'absent' }
    }
    const detail = errorText(error)
    return failLoad('read-error', detail, { code: error?.code ?? null })
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return failLoad('corrupt', `JSON 解析失败：${errorText(error)}`)
  }

  let loaded
  try {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('状态根必须是对象')
    // 版本严格匹配：未知/未来版本不猜测、不覆盖，进入只读保护等待人工处理。
    if (parsed.version === LEGACY_VERSION) loaded = decodeStateV1(parsed)
    else if (parsed.version === STATE_VERSION) loaded = decodeStateV2(parsed)
    else throw new Error(`不支持的状态版本：${String(parsed.version)}`)
  } catch (error) {
    return failLoad('invalid', `状态无效：${errorText(error)}`)
  }

  const internal = freshInternal({
    epoch: loaded.epoch,
    seq: loaded.seq,
    snapshotBytes: Buffer.byteLength(raw, 'utf8'),
  })
  internal.capabilities = loaded.capabilities
  internal.capByCanonical = loaded.capByCanonical
  internal.capSeq = typeof loaded.getCapSeq === 'function' ? loaded.getCapSeq() : loaded.capSeq
  internal.mainIsV2 = loaded.mainIsV2 === true

  // ---- journal：读取、校验、重放（任何异常都 fail-closed，且不提交内存） ----
  const journalPath = `${file}.journal`
  let journalRaw = null
  try {
    journalRaw = readFileSync(journalPath, 'utf8')
  } catch (error) {
    if (!(error && error.code === 'ENOENT')) {
      return failLoad('read-error', `journal 读取失败：${errorText(error)}`, { part: 'journal', journalPath })
    }
  }
  let journalInfo = { status: 'absent', applied: 0, ignored: 0, bytes: 0 }
  let journalReady = false
  let journalCount = 0
  let journalBytes = 0
  if (journalRaw !== null) {
    if (journalRaw.trim() === '') {
      journalInfo = { status: 'empty', applied: 0, ignored: 0, bytes: 0 }
    } else {
      let parsedJournal
      try {
        parsedJournal = parseJournal(journalRaw)
      } catch (error) {
        const kind = error?.journalKind === 'invalid' ? 'invalid' : 'corrupt'
        return failLoad(kind, `journal 无效：${errorText(error)}`, { part: 'journal', journalPath })
      }
      if (!parsedJournal.header) {
        return failLoad('corrupt', 'journal 缺少头部记录', { part: 'journal', journalPath })
      }
      if (parsedJournal.header.epoch !== loaded.epoch) {
        // 上一次压缩/注册遗留的旧 journal：主快照已包含其全部记录，整份忽略。
        journalInfo = { status: 'stale', applied: 0, ignored: parsedJournal.entries.length, bytes: 0, reason: 'epoch-mismatch' }
      } else {
        let replay
        try {
          replay = replayJournal(loaded, parsedJournal.entries, loaded.seq)
        } catch (error) {
          return failLoad('invalid', `journal 重放失败：${errorText(error)}`, { part: 'journal', journalPath })
        }
        journalReady = true
        journalCount = replay.applied
        journalBytes = Buffer.byteLength(journalRaw, 'utf8')
        journalInfo = { status: 'ok', applied: replay.applied, ignored: replay.ignored, bytes: journalBytes }
      }
    }
  }

  // 重放后的最终结构校验与计数器兜底（订单号最大值优先，避免旧单重号）。
  try {
    for (const [id, order] of loaded.orders) {
      if (!order || typeof order !== 'object' || Array.isArray(order)) throw new Error(`订单记录无效：${id}`)
      if (typeof order.childId !== 'string' || order.childId === '' || order.childId !== id) {
        throw new Error(`订单 childId 与键不一致：${id}`)
      }
    }
    const { maxOrder, maxBatch } = maxIds(loaded.orders, loaded.batches)
    loaded.counters = {
      order: Math.max(loaded.counters.order, maxOrder),
      batch: Math.max(loaded.counters.batch, maxBatch),
    }
  } catch (error) {
    return failLoad('invalid', `状态无效：${errorText(error)}`, journalRaw !== null ? { part: 'journal', journalPath } : {})
  }

  // 值表索引与能力表（含 journal add 合并后的最终状态）交给 internal，供后续增量 add 复用 id。
  const nodeTable = loaded.nodes && typeof loaded.nodes === 'object' ? loaded.nodes : {}
  internal.nodes = new Map(Object.entries(nodeTable))
  internal.nodeIndex = new Map()
  let nodeSeq = 0
  for (const [id, encoded] of internal.nodes) {
    internal.nodeIndex.set(stableStringify(encoded), id)
    const match = /^n(\d+)$/.exec(id)
    if (match) nodeSeq = Math.max(nodeSeq, Number(match[1]))
  }
  internal.nodeSeq = nodeSeq
  // journal 重放会推进 loaded.seq 与 loaded.getCapSeq()，必须在 adoptOrderCapabilities 和提交内存前同步回 internal，
  // 否则重启后续写 journal 会从旧主快照 seq 重新编号，导致下次重启触发 seq 非递增并锁死为只读保护。
  internal.seq = loaded.seq
  internal.capSeq = typeof loaded.getCapSeq === 'function' ? loaded.getCapSeq() : loaded.capSeq

  // 旧 v1 订单（以及任何内联了完整 capability 的订单）接入共享能力表；v2 订单重复调用是幂等的。
  adoptOrderCapabilities(loaded.orders, internal)

  const state = getState()
  state.orders = loaded.orders
  state.batches = loaded.batches
  state.counters = loaded.counters
  internal.journalReady = journalReady
  internal.journalCount = journalCount
  internal.journalBytes = journalBytes
  rebuildShadows(state, internal)
  state[INTERNAL] = internal
  persistence.protection = null
  const result = {
    loaded: true,
    orders: state.orders.size,
    counters: { ...state.counters },
    journal: journalInfo,
  }
  persistence.load = result
  return result
}

/* -------------------------------------------------------------------------- */
/* 对外状态 API                                                                 */
/* -------------------------------------------------------------------------- */

export function nextOrderId() {
  const s = getState()
  let id = ''
  do {
    s.counters.order += 1
    id = `JOB-${String(s.counters.order).padStart(4, '0')}`
  } while ([...s.orders.values()].some(o => o.orderId === id))
  persistCounters()
  return id
}

export function nextBatchId() {
  const s = getState()
  const taken = new Set([...s.batches.keys(), ...[...s.orders.values()].map(o => o.batchId)])
  let id = ''
  do {
    s.counters.batch += 1
    id = `BATCH-${String(s.counters.batch).padStart(4, '0')}`
  } while (taken.has(id))
  persistCounters()
  return id
}

export function newChildId() {
  return `eng-${crypto.randomUUID()}`
}

/** 记录一条短跟踪信息；超过上限时丢最早的一半。 */
export function trace(kind, data = {}) {
  const s = getState()
  const entry = { at: new Date().toISOString(), kind, ...data }
  s.trace.push(entry)
  if (s.trace.length > MAX_TRACE) s.trace.splice(0, Math.floor(s.trace.length / 2))
  return entry
}

export function getTrace() {
  return getState().trace.slice()
}

/**
 * 组装待登记订单：填默认字段，并把 assembly.capability 换成共享冻结对象。
 * 若能力库内容尚不在表里，返回 preparedCaps（canonical -> 冻结对象）供编码器复用同一引用。
 */
function prepareOrderRecord(order, internal) {
  const record = {
    applied: false,
    status: 'starting',
    createdAt: new Date().toISOString(),
    startedAt: null,
    settledAt: null,
    ...order,
  }
  let preparedCaps = null
  const assembly = record.assembly
  if (assembly && typeof assembly === 'object' && !Array.isArray(assembly)
    && hasOwn(assembly, 'capability') && assembly.capability !== undefined) {
    const canonical = stableStringify(assembly.capability)
    const existingKey = internal.capByCanonical.get(canonical)
    let shared
    if (existingKey) {
      shared = internal.capabilities.get(existingKey).value
    } else {
      shared = deepFreeze(cloneJson(assembly.capability))
      preparedCaps = new Map([[canonical, shared]])
    }
    record.assembly = { ...assembly, capability: shared }
  }
  return { record, preparedCaps }
}

/** 登记落盘失败：回滚内存订单并抛 STATE_PERSIST_FAILED（调用方不得启动子代理）。 */
function abortRegister(state, internal, record, saved) {
  state.orders.delete(record.childId)
  internal.shadows.delete(record.childId)
  const error = `订单 ${record.orderId ?? record.childId ?? ''} 未能落盘，已回滚内存订单且未启动子代理：${saved.error ?? '状态写入失败'}`
  reportPersistenceIssue('order-register-aborted', {
    path: persistence.stateFile, orderId: record.orderId ?? null, childId: record.childId ?? null,
    error, reason: saved.reason ?? 'write-failed', rolledBack: true,
  })
  const err = new Error(error)
  err.code = 'STATE_PERSIST_FAILED'
  return err
}

/**
 * 登记单笔派发快照（必须在 startActivation 之前调用），登记后立即同步落盘。
 * - 主快照已是 v2：把新订单作为 journal add 增量追加（值表/能力表只写新增部分），不重写全量。
 * - 主快照不存在或仍是旧 v1：原子写一次 v2 主快照（升级/建库），保证 stateFile 可读且订单已落盘。
 * - 落盘失败（只读保护或写入失败）时回滚内存订单并抛错——调用方不得再启动子代理。
 */
export function registerOrder(order) {
  const s = getState()
  if (s.orders.has(order.childId)) throw new Error(`订单快照重复：${order.childId}`)
  if (persistence.protection) {
    const error = protectionError(persistence.protection)
    reportPersistenceIssue('order-register-refused', {
      path: persistence.stateFile, orderId: order.orderId ?? null, childId: order.childId ?? null,
      error, protection: persistence.protection.kind, readOnly: true,
    })
    const err = new Error(error)
    err.code = 'STATE_READ_ONLY'
    throw err
  }
  const internal = internalOf(s)
  const { record, preparedCaps } = prepareOrderRecord(order, internal)

  // 未配置持久化（stateFile=null）是受支持的“仅内存”模式：仍共享能力库对象，但不写盘。
  if (!persistence.stateFile) {
    if (preparedCaps) for (const [canonical, value] of preparedCaps) adoptPreparedCapability(internal, canonical, value)
    s.orders.set(record.childId, record)
    internal.shadows.set(record.childId, shadowForOrder(record))
    return record
  }

  // 增量登记：主快照已是 v2 且 journal 可正常追加。新增能力/值只写增量，不重写历史订单。
  if (internal.mainIsV2 && !internal.forceSnapshot && !internal.journalBroken) {
    const encoder = createEncoder(internal, { fresh: false, preparedCaps })
    const encodedOrder = encoder.encodeOrder(record)
    const newNodes = {}
    for (const [id, encoded] of encoder.nodes) {
      if (!internal.nodes.has(id)) newNodes[id] = encoded
    }
    const newCaps = {}
    for (const [key, info] of encoder.newCaps) newCaps[key] = info.encoded
    const journalRecord = { v: STATE_VERSION, seq: internal.seq + 1, t: 'add', id: record.childId, order: encodedOrder }
    if (Object.keys(newNodes).length > 0) journalRecord.nodes = newNodes
    if (Object.keys(newCaps).length > 0) journalRecord.capabilities = newCaps
    const appended = appendJournal(internal, journalRecord)
    if (!appended.ok) throw abortRegister(s, internal, record, appended)
    s.orders.set(record.childId, record)
    internal.seq += 1
    commitEncoderState(internal, encoder)
    internal.shadows.set(record.childId, shadowForOrder(record))
    maybeCompact(s, internal)
    return record
  }

  // 首次登记 / 旧 v1 升级 / journal 已损坏：原子写全量 v2 主快照。
  s.orders.set(record.childId, record)
  const saved = writeSnapshotAtomic(s, internal, preparedCaps)
  if (!saved.ok) throw abortRegister(s, internal, record, saved)
  return record
}

export function getOrder(childId) {
  return getState().orders.get(childId)
}

export function markOrderApplied(childId, detail = {}) {
  const order = getOrder(childId)
  if (!order) return undefined
  order.applied = true
  order.status = 'running'
  order.startedAt = new Date().toISOString()
  Object.assign(order, detail)
  persistOrderChange(order)
  return order
}

export function markOrderSettled(childId, status, detail = {}) {
  const order = getOrder(childId)
  if (!order) return undefined
  order.status = status
  order.settledAt = new Date().toISOString()
  Object.assign(order, detail)
  persistOrderChange(order)
  return order
}

/**
 * 唤醒/冷恢复已有订单的工程子会话：只累加恢复计数，不改已结算状态。
 * materializedAllowedInherited 是首次物化的不可变基线，只允许 markOrderApplied 写入；
 * 恢复只更新 lastReviveAllowedInherited（本次实际允许集），绝不把临时缺失写回基线。
 */
export function markOrderRevived(childId, detail = {}) {
  const order = getOrder(childId)
  if (!order) return undefined
  order.revivedAt = new Date().toISOString()
  order.reviveCount = (order.reviveCount ?? 0) + 1
  const { materializedAllowedInherited: _immutableBaseline, ...rest } = detail
  Object.assign(order, rest)
  persistOrderChange(order)
  return order
}

export function listOrders() {
  return [...getState().orders.values()]
}
