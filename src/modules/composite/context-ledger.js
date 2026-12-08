/**
 * 选择性上下文段拼装账本（Selective Context Assembly）。
 *
 * 将会话历史按轮次自动索引为 `seg-001`、`seg-002`…（支持手动 `ctx_pin` 锚定与 `ctx_pack`
 * 按需拼装），输出结构化 Context Packet：
 *   - 剔除 thinking/reasoning 块与冗长原始工具倾倒（防 Context Rot，不破坏 Prompt Cache）；
 *   - `<= 6144` 字节直接内联返回；超限或附带图片时落盘 `<cwd>/.dsh-handoffs/<taskId>.md`；
 *   - 图片上限硬截断 `<= 6` 张（防 provider 超限）。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  cwdOf,
  extractTicketIdFromText,
  getSharedState,
  makeToolOutput,
  safeGetService,
  sessionIdOf,
} from './shared-state.js'

export const DEFAULT_INLINE_LIMIT_BYTES = 6144
export const MAX_HANDOFF_IMAGES = 6

const FILE_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]+|(?:src|docs|工作流本体|工作文件夹|drafts|cad|eplan)[\\/][^\s"'`<>|*?]+|\b[A-Za-z0-9._-]+\.(?:json|mjs|js|ts|py|md|yml|yaml|SLDPRT|SLDASM|draftboard|png|jpg|svg)\b)/g
const PART_ID_RE = /\b(?:P\d{1,3}|BOX\d{1,3}|ASM-[A-Z0-9_-]+|EL-\d+|M-\d+|DEC-\d+|SUP-\d+|seg-\d{3}|pin-\d{3})\b/gi
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'present', 'eng_mark', 'ctx_pin', 'draft'])

function safeSessionFilename(sessionId) {
  return String(sessionId || 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'default'
}

function uniqueStrings(list, limit = 24) {
  const out = []
  const seen = new Set()
  for (const item of list) {
    const val = String(item || '').trim()
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push(val)
    if (out.length >= limit) break
  }
  return out
}

/** 从事件或文本内容块中提取纯文本与图片引用，剥离 thinking/reasoning 块。 */
export function extractTextAndImages(content) {
  const texts = []
  const imageRefs = []
  const visit = (node) => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') {
      texts.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (typeof node !== 'object') return
    if (node.type === 'thinking' || node.type === 'reasoning') return
    if (node.type === 'text' && typeof node.text === 'string') {
      texts.push(node.text)
      return
    }
    if (node.type === 'image' && node.attachment && typeof node.attachment.attachmentId === 'string') {
      imageRefs.push(node.attachment)
      return
    }
    if (typeof node.content === 'string' || Array.isArray(node.content)) visit(node.content)
    else if (typeof node.text === 'string') texts.push(node.text)
  }
  visit(content)
  return { text: texts.join('\n').trim(), imageRefs }
}

/** 从文本中抽取文件路径、零件/装配 ID 等元数据。 */
export function extractMetadata(text) {
  const src = String(text || '')
  const files = uniqueStrings(src.match(FILE_PATH_RE) ?? [], 20)
  const partIds = uniqueStrings((src.match(PART_ID_RE) ?? []).map((s) => s.toUpperCase()), 20)
  return { files, partIds }
}

function clip(text, max = 180) {
  const single = String(text || '').replace(/\s+/g, ' ').trim()
  if (single.length <= max) return single
  return `${single.slice(0, max - 1)}…`
}

/** 从 session 事件流中抽取按轮次划分的精简记录。 */
export function extractTurnsFromEvents(events = []) {
  const turns = []
  let current = null

  const flush = () => {
    if (!current) return
    if (current.userText || current.assistantText || current.files.length > 0) {
      turns.push(current)
    }
    current = null
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start') {
      flush()
      current = {
        turn: turns.length + 1,
        userText: '',
        assistantText: '',
        files: [],
        partIds: [],
        tags: [],
        imageRefs: [],
        checkpoint: false,
      }
      continue
    }
    if (!current) {
      if (event.type === 'user/message' || event.type === 'assistant/message') {
        current = {
          turn: turns.length + 1,
          userText: '',
          assistantText: '',
          files: [],
          partIds: [],
          tags: [],
          imageRefs: [],
          checkpoint: false,
        }
      } else {
        continue
      }
    }

    if (event.type === 'user/message') {
      const { text, imageRefs } = extractTextAndImages(event.data?.content ?? event.data)
      if (text) current.userText = current.userText ? `${current.userText}\n${text}` : text
      if (imageRefs.length) current.imageRefs.push(...imageRefs)
    } else if (event.type === 'assistant/message') {
      const { text, imageRefs } = extractTextAndImages(event.data?.content ?? event.data)
      if (text) current.assistantText = current.assistantText ? `${current.assistantText}\n${text}` : text
      if (imageRefs.length) current.imageRefs.push(...imageRefs)
      const calls = Array.isArray(event.data?.toolCalls) ? event.data.toolCalls : []
      for (const call of calls) {
        const toolName = call?.name
        if (WRITE_TOOLS.has(toolName)) current.checkpoint = true
        const args = call?.arguments
        if (args && typeof args === 'object') {
          for (const key of ['file_path', 'path', 'specPath', 'targetFile']) {
            if (typeof args[key] === 'string') current.files.push(args[key])
          }
          if (typeof args.itemId === 'string') current.partIds.push(args.itemId)
          if (toolName === 'run_code' && typeof args.code === 'string') {
            if (/\b(?:writeFile|write|edit|apply_patch|eng_mark|present)\b/.test(args.code)) {
              current.checkpoint = true
            }
          }
        }
      }
    } else if (event.type === 'tool/result') {
      const toolName = event.data?.name ?? event.data?.toolName
      if (WRITE_TOOLS.has(toolName)) current.checkpoint = true
      const { text, imageRefs } = extractTextAndImages(event.data?.content ?? event.data?.result)
      if (imageRefs.length) current.imageRefs.push(...imageRefs)
      if (toolName === 'run_code' && /"ok"\s*:\s*true/.test(text) && /(?:written|saved|specPath|handoff|eng_mark)/i.test(text)) {
        current.checkpoint = true
      }
    } else if (event.type === 'turn/end') {
      flush()
    }
  }
  flush()

  return turns.map((t) => {
    const combined = `${t.userText}\n${t.assistantText}`
    const meta = extractMetadata(combined)
    return {
      ...t,
      files: uniqueStrings([...t.files, ...meta.files], 20),
      partIds: uniqueStrings([...t.partIds, ...meta.partIds], 20),
      chars: combined.length,
      summary: clip(t.assistantText || t.userText || '(empty turn)', 180),
    }
  })
}

export function createContextLedger(options = {}) {
  const dataDir = options.dataDir
  const shared = options.shared ?? getSharedState(dataDir)
  const sessionsDir = dataDir ? path.join(dataDir, 'sessions') : null
  const memory = new Map()

  const ledgerFileOf = (sessionId) =>
    sessionsDir ? path.join(sessionsDir, `${safeSessionFilename(sessionId)}.ledger.json`) : null

  const load = (sessionId) => {
    const sid = String(sessionId || 'default')
    if (memory.has(sid)) return memory.get(sid)
    const file = ledgerFileOf(sid)
    if (file && fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (parsed && Array.isArray(parsed.segments)) {
          const data = { nextSeq: Number(parsed.nextSeq) || parsed.segments.length + 1, segments: parsed.segments }
          memory.set(sid, data)
          return data
        }
      } catch {
        /* start fresh on corrupt ledger */
      }
    }
    const fresh = { nextSeq: 1, segments: [] }
    memory.set(sid, fresh)
    return fresh
  }

  const persist = (sessionId, ledger) => {
    const file = ledgerFileOf(sessionId)
    if (!file) return
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const tmp = `${file}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${JSON.stringify({ sessionId, ...ledger }, null, 2)}\n`, 'utf8')
      fs.renameSync(tmp, file)
    } catch {
      /* persistence must not break turn loop */
    }
  }

  return {
    recordSegment(sessionId, entry = {}) {
      const ledger = load(sessionId)
      const seq = ledger.nextSeq++
      const id = entry.id || `${entry.pinned ? 'seg' : 'seg'}-${String(seq).padStart(3, '0')}`
      const combined = `${entry.userText || ''}\n${entry.assistantText || ''}\n${entry.summary || ''}`
      const meta = extractMetadata(combined)
      const files = uniqueStrings([...(entry.files ?? []), ...meta.files], 20)
      const partIds = uniqueStrings([...(entry.partIds ?? []), ...meta.partIds], 20)
      const tags = uniqueStrings(entry.tags ?? [], 12)
      const summary = clip(entry.summary || entry.assistantText || entry.userText || id, 180)
      const body = String(entry.body || entry.assistantText || entry.summary || entry.userText || '').trim()

      const seg = {
        id,
        turn: Number.isInteger(entry.turn) ? entry.turn : seq,
        label: entry.label ? String(entry.label) : '',
        summary,
        body: body.slice(0, 6000),
        files,
        partIds,
        tags,
        chars: entry.chars ?? body.length,
        imageRefs: Array.isArray(entry.imageRefs) ? entry.imageRefs.slice(0, MAX_HANDOFF_IMAGES) : [],
        pinned: entry.pinned === true,
        checkpoint: entry.checkpoint === true,
        at: entry.at || new Date().toISOString(),
      }
      ledger.segments.push(seg)
      if (seg.checkpoint) shared.markCheckpoint(sessionId, seg.label || 'segment-checkpoint', seg.files)
      persist(sessionId, ledger)
      return seg
    },

    syncFromEvents(sessionId, events) {
      const ledger = load(sessionId)
      const extracted = extractTurnsFromEvents(events)
      const existingTurns = new Set(ledger.segments.map((s) => s.turn))
      const added = []
      for (const turn of extracted) {
        if (existingTurns.has(turn.turn)) continue
        const bodyParts = []
        if (turn.userText) bodyParts.push(`Request: ${turn.userText.slice(0, 1200)}`)
        if (turn.assistantText) bodyParts.push(`Outcome: ${turn.assistantText.slice(0, 2400)}`)
        added.push(
          this.recordSegment(sessionId, {
            turn: turn.turn,
            userText: turn.userText,
            assistantText: turn.assistantText,
            body: bodyParts.join('\n'),
            summary: turn.summary,
            files: turn.files,
            partIds: turn.partIds,
            imageRefs: turn.imageRefs,
            checkpoint: turn.checkpoint,
            chars: turn.chars,
          }),
        )
      }
      return added
    },

    index(sessionId, opts = {}) {
      const ledger = load(sessionId)
      const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20
      const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : ''
      const tag = typeof opts.tag === 'string' ? opts.tag.trim().toLowerCase() : ''
      const pinnedOnly = opts.pinnedOnly === true

      let list = ledger.segments
      if (pinnedOnly) list = list.filter((s) => s.pinned)
      if (tag) list = list.filter((s) => s.tags.some((t) => t.toLowerCase() === tag))
      if (query) {
        list = list.filter((s) =>
          `${s.id} ${s.label} ${s.summary} ${s.files.join(' ')} ${s.partIds.join(' ')} ${s.tags.join(' ')}`
            .toLowerCase()
            .includes(query),
        )
      }

      const sliced = list.slice(-limit).map((s) => ({
        id: s.id,
        turn: s.turn,
        label: s.label,
        summary: s.summary,
        files: s.files,
        partIds: s.partIds,
        tags: s.tags,
        chars: s.chars,
        images: s.imageRefs.length,
        pinned: s.pinned,
        checkpoint: s.checkpoint,
      }))
      const pins = ledger.segments
        .filter((s) => s.pinned)
        .map((s) => ({ id: s.id, label: s.label || s.id, summary: s.summary, files: s.files }))
      return { ok: true, total: ledger.segments.length, segments: sliced, pins }
    },

    pin(sessionId, opts = {}) {
      const ledger = load(sessionId)
      const label = clip(opts.label || opts.segId || '关键约束', 80)
      if (typeof opts.segId === 'string' && opts.segId.trim()) {
        const found = ledger.segments.find((s) => s.id === opts.segId.trim())
        if (found) {
          found.pinned = true
          found.checkpoint = true
          if (opts.label) found.label = label
          if (opts.summary) found.summary = clip(opts.summary, 180)
          if (Array.isArray(opts.tags)) found.tags = uniqueStrings([...found.tags, ...opts.tags], 12)
          if (Array.isArray(opts.files)) found.files = uniqueStrings([...found.files, ...opts.files], 20)
          shared.markCheckpoint(sessionId, `pin:${found.id}`, found.files)
          persist(sessionId, ledger)
          return { ok: true, segment: found, updated: true }
        }
      }
      const created = this.recordSegment(sessionId, {
        label,
        summary: opts.summary || label,
        body: opts.summary || label,
        tags: opts.tags ?? ['pin'],
        files: opts.files ?? [],
        pinned: true,
        checkpoint: true,
      })
      return { ok: true, segment: created, updated: false }
    },

    async pack(opts = {}) {
      const sessionId = String(opts.sessionId || 'default')
      const ledger = load(sessionId)
      const wantedIds = Array.isArray(opts.segmentIds) ? opts.segmentIds.map(String) : []
      const selected = wantedIds.length > 0
        ? ledger.segments.filter((s) => wantedIds.includes(s.id))
        : ledger.segments.filter((s) => s.pinned).slice(-6)
      const missingIds = wantedIds.filter((id) => !selected.some((s) => s.id === id))

      const taskId = String(opts.taskId || `task-${Date.now()}`).replace(/[^A-Za-z0-9._-]+/g, '-')
      const cwd = opts.cwd || process.cwd()
      const inlineLimitBytes =
        Number.isInteger(opts.inlineLimitBytes) && opts.inlineLimitBytes > 0
          ? opts.inlineLimitBytes
          : DEFAULT_INLINE_LIMIT_BYTES
      const maxImages = Math.min(
        MAX_HANDOFF_IMAGES,
        Number.isInteger(opts.maxImages) && opts.maxImages >= 0 ? opts.maxImages : MAX_HANDOFF_IMAGES,
      )

      const collectedImages = []
      for (const seg of selected) {
        for (const ref of seg.imageRefs || []) {
          if (collectedImages.length >= maxImages) break
          if (!collectedImages.some((r) => r.attachmentId === ref.attachmentId)) collectedImages.push(ref)
        }
      }

      const copiedMedia = []
      const mediaDir = path.join(cwd, '.dsh-handoffs', taskId, 'media')
      if (collectedImages.length > 0 && typeof opts.readImageFn === 'function') {
        fs.mkdirSync(mediaDir, { recursive: true })
        for (let i = 0; i < collectedImages.length; i += 1) {
          const ref = collectedImages[i]
          try {
            const bytes = await opts.readImageFn(ref.attachmentId)
            if (bytes && bytes.length > 0) {
              const ext = String(ref.mediaType || 'image/png').includes('jpeg') ? 'jpg' : 'png'
              const file = path.join(mediaDir, `${i + 1}-${ref.attachmentId.replace(/[^A-Za-z0-9_-]/g, '')}.${ext}`)
              fs.writeFileSync(file, Buffer.from(bytes))
              copiedMedia.push(file)
            }
          } catch {
            /* skip unreadable attachment without failing handoff */
          }
        }
      }

      const allFiles = uniqueStrings(
        [...(Array.isArray(opts.files) ? opts.files : []), ...selected.flatMap((s) => s.files)],
        30,
      )
      const pinnedOutside = ledger.segments.filter((s) => s.pinned && !selected.some((x) => x.id === s.id)).slice(-5)

      const sections = [`# Context Packet (${taskId})`]
      if (allFiles.length > 0) {
        sections.push(`## Relevant Files\n${allFiles.map((f) => `- ${f}`).join('\n')}`)
      }
      if (pinnedOutside.length > 0) {
        sections.push(
          `## Active Pinned Constraints\n${pinnedOutside.map((p) => `- [${p.id}] ${p.label ? `${p.label}: ` : ''}${p.summary}`).join('\n')}`,
        )
      }
      if (selected.length > 0) {
        sections.push(
          `## Selected Context Segments\n${selected
            .map((s) => `### ${s.id}${s.label ? ` (${s.label})` : ''}\n${s.body || s.summary}`)
            .join('\n\n')}`,
        )
      }
      if (typeof opts.extraNotes === 'string' && opts.extraNotes.trim().length > 0) {
        sections.push(`## Dispatch Notes\n${opts.extraNotes.trim()}`)
      }
      if (copiedMedia.length > 0) {
        sections.push(`## Attached Media (${copiedMedia.length}, cap ${MAX_HANDOFF_IMAGES})\n${copiedMedia.map((p) => `- ${p}`).join('\n')}`)
      } else if (collectedImages.length > 0) {
        sections.push(`## Image References (${collectedImages.length})\n${collectedImages.map((r) => `- ${r.name || r.attachmentId}`).join('\n')}`)
      }

      const packet = sections.join('\n\n')
      const bytes = Buffer.byteLength(packet, 'utf8')
      const segmentIdsUsed = selected.map((s) => s.id)

      if (bytes <= inlineLimitBytes && copiedMedia.length === 0) {
        return {
          ok: true,
          mode: 'inline',
          taskId,
          bytes,
          segmentsUsed: segmentIdsUsed,
          missingIds,
          imagesCopied: [],
          text: packet,
        }
      }

      const handoffDir = path.join(cwd, '.dsh-handoffs')
      fs.mkdirSync(handoffDir, { recursive: true })
      const handoffPath = path.join(handoffDir, `${taskId}.md`)
      const tmp = `${handoffPath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `${packet}\n`, 'utf8')
      fs.renameSync(tmp, handoffPath)

      shared.recordHandoff(sessionId, { taskId, path: handoffPath })
      shared.markCheckpoint(sessionId, `handoff:${taskId}`, [handoffPath])

      return {
        ok: true,
        mode: 'file',
        taskId,
        path: handoffPath,
        bytes,
        segmentsUsed: segmentIdsUsed,
        missingIds,
        imagesCopied: copiedMedia,
        preview: clip(packet, 240),
      }
    },

    listPinned(sessionId, limit = 5) {
      const ledger = load(sessionId)
      return ledger.segments.filter((s) => s.pinned).slice(-limit)
    },
  }
}

/**
 * 为预设作用域注册 `ctx_index` / `ctx_pin` / `ctx_pack` 并监听本预设会话事件。
 */
export function registerContextTools(ctx, { role, dataDir, shared, ledger }) {
  const disposers = []
  const store = ledger ?? createContextLedger({ dataDir, shared })

  // 监听会话事件：自动绑定父级 Ticket + 记录检查点与分段索引。
  if (typeof ctx.on === 'function') {
    const off = ctx.on('session/event', (session, event) => {
      if (!session || !event) return
      if (event.type === 'user/message') {
        const { text } = extractTextAndImages(event.data?.content ?? event.data)
        const ticketId = extractTicketIdFromText(text)
        if (ticketId) shared.bindSessionTicket(session.id, ticketId)
      } else if (event.type === 'turn/end') {
        const query = safeGetService(ctx, 'sessionQuery')
        if (query && typeof query.readSession === 'function') {
          void Promise.resolve(query.readSession(session.id))
            .then((snap) => {
              if (Array.isArray(snap?.events)) store.syncFromEvents(session.id, snap.events)
            })
            .catch(() => {})
        }
      } else if (event.type === 'tool/result') {
        const toolName = event.data?.name ?? event.data?.toolName
        if (WRITE_TOOLS.has(toolName)) {
          shared.markCheckpoint(session.id, `tool:${toolName}`)
        }
      }
    })
    if (typeof off === 'function') disposers.push(off)
  }

  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return () => disposers.forEach((d) => d?.())

  const ensureHydrated = async (sessionId) => {
    const query = safeGetService(ctx, 'sessionQuery')
    if (query && typeof query.readSession === 'function') {
      try {
        const snap = await query.readSession(sessionId)
        if (Array.isArray(snap?.events)) store.syncFromEvents(sessionId, snap.events)
      } catch {
        /* ignore unavailable query */
      }
    }
  }

  const whenCtx =
    role === 'lead'
      ? undefined
      : ({ agent }) => shared.capabilityEnabled(agent?.session?.id, role, 'ctx')

  disposers.push(
    tools.register(
      {
        name: 'ctx_index',
        description: '列出当前会话已自动分段索引的上下文段落（seg-001…）与已钉选约束，供按需拼装给子代理。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'number', description: '最多返回最近 N 段（默认 20）。' },
            tag: { type: 'string', description: '按标签过滤。' },
            pinnedOnly: { type: 'boolean', description: '仅看 pinned 段。' },
            query: { type: 'string', description: '按关键字/文件/零件号过滤。' },
          },
        },
        output: makeToolOutput(
          {
            ok: { type: 'boolean' },
            total: { type: 'number' },
            segments: { type: 'array', items: { type: 'object' } },
            pins: { type: 'array', items: { type: 'object' } },
          },
          (v) => `已索引 ${v?.total ?? 0} 段（返回 ${(v?.segments ?? []).length} 条，pin ${(v?.pins ?? []).length} 条）`,
        ),
        isConcurrencySafe: () => true,
        timeoutMs: 10000,
        async execute(args, exec) {
          const sid = sessionIdOf(exec)
          await ensureHydrated(sid)
          return store.index(sid, args || {})
        },
      },
      whenCtx ? { when: whenCtx } : undefined,
    ),
  )

  if (role !== 'readonly') {
    disposers.push(
      tools.register(
        {
          name: 'ctx_pin',
          description: '把某个分段或一条关键工程决策/文件路径钉选进压缩锚点（同时标记文件/状态检查点）。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['label'],
            properties: {
              segId: { type: 'string', description: '已有分段 id（如 seg-003）；省略则新建一条 pin。' },
              label: { type: 'string', description: '锚点名称（如 基准与干涉结论）。' },
              summary: { type: 'string', description: '精炼摘要（<=180字）。' },
              tags: { type: 'array', items: { type: 'string' } },
              files: { type: 'array', items: { type: 'string' } },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              updated: { type: 'boolean' },
              segment: { type: 'object' },
            },
            (v) => `已钉选 ${v?.segment?.id ?? ''}: ${v?.segment?.label || v?.segment?.summary || ''}`,
          ),
          isConcurrencySafe: () => false,
          timeoutMs: 10000,
          async execute(args, exec) {
            return store.pin(sessionIdOf(exec), args || {})
          },
        },
        whenCtx ? { when: whenCtx } : undefined,
      ),
    )

    disposers.push(
      tools.register(
        {
          name: 'ctx_pack',
          description:
            '按需拼装指定上下文段（seg-XXX）为干净 Context Packet（自动去 thinking 块）；<=6KB 内联返回，超限落盘 `.dsh-handoffs/<taskId>.md` 并裁剪图片<=6张。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              segmentIds: { type: 'array', items: { type: 'string' }, description: '要拼装的分段 ID 列表；省略则自动取最近 pinned 段。' },
              taskId: { type: 'string', description: '任务/交接标识（决定 handoff 文件名）。' },
              files: { type: 'array', items: { type: 'string' }, description: '附加目标文件路径清单。' },
              extraNotes: { type: 'string', description: '补充约束或交接说明。' },
              maxImages: { type: 'number', description: '最多附带图片数（硬上限 6）。' },
              inlineLimitBytes: { type: 'number', description: '内联阈值（默认 6144 字节）。' },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              mode: { type: 'string' },
              taskId: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'number' },
              text: { type: 'string' },
              segmentsUsed: { type: 'array', items: { type: 'string' } },
              imagesCopied: { type: 'array', items: { type: 'string' } },
            },
            (v) =>
              v?.mode === 'file'
                ? `已生成交接文件 ${v.path}（${v.bytes}B，含 ${(v.segmentsUsed ?? []).length} 段）`
                : `已内联拼装 Context Packet（${v?.bytes ?? 0}B，含 ${(v?.segmentsUsed ?? []).length} 段）`,
          ),
          isConcurrencySafe: () => false,
          timeoutMs: 15000,
          async execute(args, exec) {
            const sid = sessionIdOf(exec)
            await ensureHydrated(sid)
            const cwd = await cwdOf(ctx, exec)
            const attachments = safeGetService(ctx, 'attachments')
            const readImageFn =
              attachments && typeof attachments.readImage === 'function'
                ? async (attachmentId) => {
                    const res = await attachments.readImage(attachmentId)
                    return res?.bytes ?? res?.data ?? res
                  }
                : undefined
            return await store.pack({
              ...(args || {}),
              sessionId: sid,
              cwd,
              readImageFn,
            })
          },
        },
        whenCtx ? { when: whenCtx } : undefined,
      ),
    )
  }

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

export default {
  DEFAULT_INLINE_LIMIT_BYTES,
  MAX_HANDOFF_IMAGES,
  extractTextAndImages,
  extractMetadata,
  extractTurnsFromEvents,
  createContextLedger,
  registerContextTools,
}
