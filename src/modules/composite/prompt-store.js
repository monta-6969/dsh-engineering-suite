/**
 * The prompt store for 复合子个体.
 *
 * Two files matter:
 *   · `assets/prompt.default.json` — read-only shipped baseline. `en` is the only
 *     field that ever reaches a request; `zh` there is a seed translation.
 *   · `<profile>/composite-prompt/prompt.json` — the user's copy. Only `en`,
 *     `enabled` and the translation cache are stored; a missing key falls back to
 *     the baseline, so a new shipped segment appears without a migration.
 *
 * Invariants this module exists to hold:
 *   1. `render()` reads `en` only. Translation text is unreachable from the
 *      request path, so it can never be injected by accident.
 *   2. Writes are atomic (`tmp` + rename) and the previous file is kept as a
 *      timestamped backup, so a crashed save cannot leave a half-written prompt.
 *   3. Every write is a read-modify-write of the *current* file on private copies,
 *      so the translation queue and a page save cannot drop each other's fields,
 *      and a rejected write cannot leave a mutated cache behind.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PACKAGE_DIR } from './data-dir.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))

/** Shipped baseline path. */
export const DEFAULT_ASSET = path.join(HERE, 'assets', 'prompt.default.json')

/** Schema version of the user file. */
export const SCHEMA_VERSION = 1

/** One segment may not grow past this many characters. */
export const MAX_SEGMENT_CHARS = 60000

/** The whole composed prompt may not grow past this many characters. */
export const MAX_TOTAL_CHARS = 400000

/** How many timestamped backups to keep beside the live file. */
export const BACKUP_KEEP = 5

/** A failure the routes can turn into a user-facing message. */
export class StoreError extends Error {
  /**
   * @param {'CONFLICT' | 'INVALID' | 'UNKNOWN_SEGMENT' | 'TOO_LARGE' | 'EMPTY' | 'IO'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'StoreError'
    this.code = code
  }
}

/** @param {string} value */
export function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Read one JSON file, or `undefined` when it is missing or unparsable. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** `20261125-223105-123`, safe on Windows filenames and unique to the millisecond. */
function stamp(date) {
  return date.toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '')
}

/** @param {unknown} value @returns {string} */
function text(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * Load the shipped baseline and index it.
 * @param {string} assetPath
 */
function loadBaseline(assetPath) {
  const raw = readJson(assetPath)
  const segments = {}
  for (const [id, entry] of Object.entries(raw?.segments ?? {})) {
    if (typeof id !== 'string' || entry === null || typeof entry !== 'object') continue
    segments[id] = {
      id,
      title: text(entry.title) || id,
      kind: text(entry.kind) || 'codex',
      manual: entry.manual === true,
      enabled: entry.enabled !== false,
      en: text(entry.en),
      zh: text(entry.zh),
      zhAt: text(entry.zhAt),
      zhSource: entry.zh ? text(entry.zhSource) || 'seed' : '',
    }
  }
  if (Object.keys(segments).length === 0) {
    throw new StoreError('IO', `默认提示词资产不可用：${assetPath}`)
  }
  const order = []
  for (const id of Array.isArray(raw?.order) ? raw.order : []) {
    if (typeof id === 'string' && segments[id] !== undefined && !order.includes(id)) order.push(id)
  }
  for (const id of Object.keys(segments)) if (!order.includes(id)) order.push(id)
  return { order, segments }
}

/**
 * Open the store. Cheap: the baseline is parsed once here, the user file is
 * re-read only when its mtime or size changes.
 *
 * Callers pass the directory resolved by `resolveDataDir(ctx)` (`data-dir.js`) so
 * the Host half and the preset half always agree; the default keeps the module
 * usable from a bare `node` session.
 *
 * @param {{ assetPath?: string, dataDir?: string, now?: () => Date }} [options]
 */
export function createStore(options = {}) {
  const assetPath = options.assetPath ?? DEFAULT_ASSET
  const dataDir = options.dataDir ?? path.join(PACKAGE_DIR, 'data')
  const now = options.now ?? (() => new Date())
  const baseline = loadBaseline(assetPath)
  const dataFile = path.join(dataDir, 'prompt.json')

  /** @type {{ key: string, user: any } | null} */
  let cache = null
  /** @type {string | null} */
  let quarantined = null
  /** Highest `zhSeq` this process has handed out; see `nextTicket()`. */
  let ticketSeq = 0

  const emptyUser = () => ({ revision: 0, updatedAt: '', settings: {}, segments: {} })

  /** Read the user file with a stat-based cache; quarantine a corrupt file once. */
  function readUser() {
    let stat
    try {
      stat = fs.statSync(dataFile)
    } catch {
      cache = null
      return emptyUser()
    }
    const key = `${stat.mtimeMs}:${stat.size}`
    if (cache !== null && cache.key === key) return cache.user

    const parsed = readJson(dataFile)
    if (parsed === undefined) {
      if (quarantined !== key) {
        quarantined = key
        try {
          fs.renameSync(dataFile, path.join(dataDir, `prompt.corrupt-${stamp(now())}.json`))
        } catch {
          /* fall back to defaults even when the quarantine rename fails */
        }
      }
      cache = null
      return emptyUser()
    }

    const user = {
      revision: Number.isSafeInteger(parsed?.revision) && parsed.revision >= 0 ? parsed.revision : 0,
      updatedAt: text(parsed?.updatedAt),
      settings: parsed?.settings !== null && typeof parsed?.settings === 'object' ? { ...parsed.settings } : {},
      segments: {},
    }
    for (const [id, entry] of Object.entries(parsed?.segments ?? {})) {
      if (baseline.segments[id] === undefined) continue
      if (entry === null || typeof entry !== 'object') continue
      user.segments[id] = {
        en: typeof entry.en === 'string' ? entry.en : undefined,
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : undefined,
        zh: text(entry.zh),
        zhAt: text(entry.zhAt),
        zhSource: text(entry.zhSource),
        zhHash: text(entry.zhHash),
        zhSeq: Number.isSafeInteger(entry.zhSeq) ? entry.zhSeq : undefined,
      }
    }
    cache = { key, user }
    return user
  }

  /** Baseline ⊕ user overlay — the single view the page and `render()` share. */
  function state() {
    const user = readUser()
    const segments = {}
    for (const id of baseline.order) {
      const base = baseline.segments[id]
      const mine = user.segments[id] ?? {}
      const en = mine.en !== undefined ? mine.en : base.en
      const mineZh = text(mine.zh)
      const overridden = mineZh.length > 0
      const zh = overridden ? mineZh : base.zh
      const hash = sha256(en)
      const fresh = overridden ? text(mine.zhHash) === hash : base.en === en
      segments[id] = {
        id,
        title: base.title,
        kind: base.kind,
        manual: base.manual,
        order: baseline.order.indexOf(id),
        enabled: mine.enabled !== undefined ? mine.enabled : base.enabled,
        en,
        chars: en.length,
        zh,
        zhChars: zh.length,
        zhAt: overridden ? mine.zhAt : base.zhAt,
        zhSource: overridden ? mine.zhSource || 'runtime' : base.zh ? 'seed' : '',
        stale: zh.length > 0 && !fresh,
      }
    }
    return {
      schemaVersion: SCHEMA_VERSION,
      revision: user.revision,
      updatedAt: user.updatedAt,
      settings: {
        provider: text(user.settings.provider),
        autoTranslateOnOpen: user.settings.autoTranslateOnOpen !== false,
      },
      order: [...baseline.order],
      segments,
    }
  }

  /** Total characters of the enabled, non-empty segments. */
  function totalOf(segments) {
    let total = 0
    for (const id of baseline.order) {
      const segment = segments[id]
      if (segment === undefined || !segment.enabled) continue
      total += segment.en.trim().length
    }
    return total
  }

  /** Keep the newest `BACKUP_KEEP` backups and delete the rest. */
  function pruneBackups() {
    let names
    try {
      names = fs.readdirSync(dataDir).filter((name) => name.startsWith('prompt.bak-') && name.endsWith('.json'))
    } catch {
      return
    }
    if (names.length <= BACKUP_KEEP) return
    names.sort()
    for (const name of names.slice(0, names.length - BACKUP_KEEP)) {
      try {
        fs.unlinkSync(path.join(dataDir, name))
      } catch {
        /* a busy backup file is not worth failing the save over */
      }
    }
  }

  /**
   * Read-modify-write on private copies, then atomic replacement.
   *
   * `bump: false` is used by translation writes: a finished translation is not a
   * user edit, so it must not invalidate the page's compare-and-set revision —
   * otherwise every save that lands while a translation is running would be
   * rejected as a stale-tab conflict.
   *
   * @param {(user: any) => any} change
   * @param {{ bump?: boolean }} [options]
   */
  function mutate(change, options = {}) {
    fs.mkdirSync(dataDir, { recursive: true })
    const current = readUser()
    const working = {
      revision: current.revision,
      updatedAt: current.updatedAt,
      settings: { ...current.settings },
      segments: {},
    }
    for (const [id, entry] of Object.entries(current.segments)) working.segments[id] = { ...entry }

    try {
      change(working)
    } catch (error) {
      cache = null
      throw error
    }

    const next = {
      schemaVersion: SCHEMA_VERSION,
      revision: current.revision + (options.bump === false ? 0 : 1),
      updatedAt: now().toISOString(),
      settings: {},
      segments: {},
    }
    for (const id of baseline.order) {
      const entry = working.segments[id]
      if (entry === undefined) continue
      next.segments[id] = {
        en: typeof entry.en === 'string' ? entry.en : baseline.segments[id].en,
        enabled: typeof entry.enabled === 'boolean' ? entry.enabled : baseline.segments[id].enabled,
        zh: text(entry.zh),
        zhAt: text(entry.zhAt),
        zhSource: text(entry.zhSource),
        zhHash: text(entry.zhHash),
        zhSeq: Number.isSafeInteger(entry.zhSeq) ? entry.zhSeq : undefined,
      }
    }
    if (text(working.settings.provider).length > 0) next.settings.provider = working.settings.provider
    if (working.settings.autoTranslateOnOpen === false) next.settings.autoTranslateOnOpen = false

    if (fs.existsSync(dataFile)) {
      try {
        fs.copyFileSync(dataFile, path.join(dataDir, `prompt.bak-${stamp(now())}.json`))
      } catch {
        /* backups are best effort */
      }
    }
    const temp = path.join(dataDir, `.prompt.${process.pid}.${Date.now()}.tmp`)
    fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, dataFile)
    pruneBackups()
    cache = null
    return state()
  }

  /**
   * Validate one page-supplied segment patch.
   * @param {unknown} value
   * @param {string} id
   */
  function validatePatch(value, id) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new StoreError('INVALID', `${id} 的修改必须是对象。`)
    }
    const patch = {}
    if (value.en !== undefined) {
      if (typeof value.en !== 'string') throw new StoreError('INVALID', `${id} 的正文必须是字符串。`)
      if (value.en.length > MAX_SEGMENT_CHARS) {
        throw new StoreError('TOO_LARGE', `${id} 超过单段上限 ${MAX_SEGMENT_CHARS} 字符。`)
      }
      patch.en = value.en
    }
    if (value.enabled !== undefined) {
      if (typeof value.enabled !== 'boolean') throw new StoreError('INVALID', `${id} 的启用开关必须是布尔值。`)
      patch.enabled = value.enabled
    }
    if (patch.en === undefined && patch.enabled === undefined) {
      throw new StoreError('INVALID', `${id} 的修改没有任何可用字段。`)
    }
    return patch
  }

  return {
    dataFile,
    dataDir,
    assetPath,

    /** Full merged view, for the routes and the settings page. */
    state,

    /** Current stored revision (0 when nothing was saved yet). */
    revision() {
      return readUser().revision
    },

    /** The exact text the preset injects. `en` only — never `zh`. */
    render() {
      const current = state()
      const parts = []
      for (const id of current.order) {
        const segment = current.segments[id]
        if (!segment.enabled) continue
        const body = segment.en.trim()
        if (body.length > 0) parts.push(body)
      }
      return parts.join('\n\n')
    },

    /** Render only the requested fragment ids (in requested order, deduplicated, `en` only). */
    renderIds(ids) {
      if (!Array.isArray(ids) || ids.length === 0) return ''
      const current = state()
      const seen = new Set()
      const parts = []
      for (const rawId of ids) {
        const id = String(rawId || '').trim()
        if (!id || seen.has(id)) continue
        seen.add(id)
        const segment = current.segments[id]
        if (!segment || !segment.enabled) continue
        const body = segment.en.trim()
        if (body.length > 0) parts.push(body)
      }
      return parts.join('\n\n')
    },

    /**
     * Apply the page's save.
     * @param {{ revision?: number, segments?: Record<string, unknown>, settings?: Record<string, unknown> }} input
     */
    save(input) {
      const rawSegments = input?.segments
      const settings = input?.settings
      const hasSegments = rawSegments !== null && typeof rawSegments === 'object' && !Array.isArray(rawSegments)
      const hasSettings = settings !== null && typeof settings === 'object' && !Array.isArray(settings)
      if (!hasSegments && !hasSettings) throw new StoreError('INVALID', '请求体既没有 segments 也没有 settings。')

      const validated = {}
      if (hasSegments) {
        for (const [id, value] of Object.entries(rawSegments)) {
          if (baseline.segments[id] === undefined) throw new StoreError('UNKNOWN_SEGMENT', `未知的提示词段：${id}`)
          validated[id] = validatePatch(value, id)
        }
      }

      return mutate((user) => {
        if (typeof input?.revision === 'number' && Number.isSafeInteger(input.revision)) {
          if (input.revision !== user.revision) {
            throw new StoreError('CONFLICT', '提示词已在其它页面被修改，请重新读取后再保存。')
          }
        }
        for (const [id, patch] of Object.entries(validated)) {
          const entry = user.segments[id] ?? {}
          if (patch.en !== undefined) entry.en = patch.en
          if (patch.enabled !== undefined) entry.enabled = patch.enabled
          user.segments[id] = entry
        }
        if (hasSettings) {
          if (typeof settings.provider === 'string') user.settings.provider = settings.provider
          if (typeof settings.autoTranslateOnOpen === 'boolean') user.settings.autoTranslateOnOpen = settings.autoTranslateOnOpen
        }

        // Size guard runs before anything is written.
        let total = 0
        for (const id of baseline.order) {
          const entry = user.segments[id]
          const enabled = entry?.enabled ?? baseline.segments[id].enabled
          if (!enabled) continue
          total += String(entry?.en ?? baseline.segments[id].en).trim().length
        }
        if (total > MAX_TOTAL_CHARS) {
          throw new StoreError('TOO_LARGE', `启用中的提示词合计 ${total} 字符，超过上限 ${MAX_TOTAL_CHARS}。`)
        }
        if (total === 0) throw new StoreError('EMPTY', '所有段都是空的：拒绝保存一个没有内容的系统提示词。')
        return user
      })
    },

    /**
     * Restore one segment (or every segment) to the shipped baseline.
     * @param {{ revision?: number, id?: string }} [input]
     */
    reset(input = {}) {
      const id = typeof input.id === 'string' && input.id.length > 0 ? input.id : undefined
      if (id !== undefined && baseline.segments[id] === undefined) {
        throw new StoreError('UNKNOWN_SEGMENT', `未知的提示词段：${id}`)
      }
      return mutate((user) => {
        if (typeof input.revision === 'number' && Number.isSafeInteger(input.revision)) {
          if (input.revision !== user.revision) {
            throw new StoreError('CONFLICT', '提示词已在其它页面被修改，请重新读取后再保存。')
          }
        }
        if (id === undefined) user.segments = {}
        else delete user.segments[id]
        return user
      })
    },

    /**
     * Hand out the ordering ticket for one translation attempt.
     *
     * Every writer of `zh` takes a ticket **before** it starts producing text, so
     * the file can tell "this translation was started later" from "this one was
     * started earlier". Numbers of dead processes stay in the file, so the counter
     * resumes above whatever it finds — a fresh process must not hand out lower
     * tickets than the ones already stored, or the first write after a restart
     * would look older than everything.
     * @returns {number}
     */
    nextTicket() {
      const user = readUser()
      let highest = 0
      for (const entry of Object.values(user.segments)) {
        const value = Number(entry?.zhSeq)
        if (Number.isSafeInteger(value) && value > highest) highest = value
      }
      ticketSeq = Math.max(ticketSeq, highest) + 1
      return ticketSeq
    },

    /**
     * Store one finished translation.
     *
     * Not revision-guarded on purpose: the queue re-reads the file here, so a
     * concurrent page save cannot be lost.
     *
     * It *is* order-guarded, and that guard is the whole point of the ticket: a
     * translation is produced over seconds, and in that window the human can
     * rewrite the English and hand-write a Chinese of their own. Replaying the
     * stale answer over that would silently replace what the human typed — the
     * reference pane would show a machine translation of text that no longer
     * exists, and the queue would still report `done`. So a write only lands when
     * no **later-started** translation has already been stored.
     * @param {{ id: string, zh: string, source?: string, hash?: string, seq?: number }} input
     * @returns {boolean} whether this write is the one that landed.
     */
    setTranslation(input) {
      const id = input?.id
      if (typeof id !== 'string' || baseline.segments[id] === undefined) {
        throw new StoreError('UNKNOWN_SEGMENT', `未知的提示词段：${String(id)}`)
      }
      const zh = typeof input.zh === 'string' ? input.zh : ''
      const givenHash = text(input.hash)
      const incoming = Number(input.seq)
      // Pre-check, not a check inside the mutation: this module is fully
      // synchronous, so nothing can land between these two reads, and a refused
      // write should not churn `updatedAt` or spend a backup slot on a no-op.
      const current = readUser().segments[id]
      const storedSeq = Number(current?.zhSeq)
      if (
        text(current?.zh).length > 0
        && Number.isSafeInteger(incoming)
        && Number.isSafeInteger(storedSeq)
        && storedSeq > incoming
      ) {
        // A later attempt already landed; this one is an echo from before it.
        return false
      }
      mutate((user) => {
        const entry = user.segments[id] ?? {}
        entry.zh = zh
        entry.zhAt = now().toISOString()
        entry.zhSource = text(input.source) || 'runtime'
        entry.zhHash = givenHash.length > 0 ? givenHash : sha256(entry.en ?? baseline.segments[id].en)
        if (Number.isSafeInteger(incoming)) entry.zhSeq = incoming
        user.segments[id] = entry
        return user
      }, { bump: false })
      return true
    },

    /** Total characters currently rendered. */
    totalChars() {
      return totalOf(state().segments)
    },

    /** Baseline access for the page's "restore" copy and for tests. */
    baseline,
  }
}

export default {
  createStore,
  sha256,
  StoreError,
  DEFAULT_ASSET,
  MAX_SEGMENT_CHARS,
  MAX_TOTAL_CHARS,
  BACKUP_KEEP,
  SCHEMA_VERSION,
}
