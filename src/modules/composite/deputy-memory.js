/**
 * 工程副手持久化记忆与项目引导简报（Chief-of-Staff Deputy Layer）。
 *
 * - 全局工程偏好：`<dataDir>/deputy-prefs.md`
 * - 当前项目决策备忘：`<cwd>/.dsh-deputy.md`
 * - 在 `composite`（调度与工程副手）层注入 `composite:deputy-brief`（order 18，<=1500 字），
 *   并在该层提供 `deputy_memory` 结构化读写工具。
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  cwdOf,
  getSharedState,
  makeToolOutput,
  sessionIdOf,
} from './shared-state.js'

export const MAX_DEPUTY_BRIEF_CHARS = 1500

function readTrimmed(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return ''
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch {
    return ''
  }
}

function summarizeBoundSpec(specPath) {
  try {
    if (!specPath || !fs.existsSync(specPath)) return ''
    const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
    const parts = (spec.parts || []).filter((p) => p.category !== 'placeholder')
    const verified = parts.filter((p) => p.cad?.status === 'verified').length
    const stale = parts.filter((p) => p.cad?.status === 'stale').length
    return `Bound project: ${spec.project?.name || path.basename(path.dirname(specPath))} (${verified}/${parts.length} verified, ${stale} stale) — \`${specPath}\``
  } catch {
    return ''
  }
}

export function renderDeputyBrief({ dataDir, cwd, shared, sessionId, maxChars = MAX_DEPUTY_BRIEF_CHARS }) {
  const globalPrefs = dataDir ? readTrimmed(path.join(dataDir, 'deputy-prefs.md')) : ''
  const projectNotes = cwd ? readTrimmed(path.join(cwd, '.dsh-deputy.md')) : ''
  const boundSpec = shared?.getBoundSpec?.(sessionId) || (cwd && fs.existsSync(path.join(cwd, 'spec.json')) ? path.join(cwd, 'spec.json') : '')
  const specLine = summarizeBoundSpec(boundSpec)

  const blocks = []
  if (specLine) blocks.push(specLine)
  if (globalPrefs) blocks.push(`### Global Engineering Preferences\n${globalPrefs.slice(0, 600)}`)
  if (projectNotes) blocks.push(`### Project Deputy Notes\n${projectNotes.slice(0, 600)}`)
  if (blocks.length === 0) return ''

  const text = `## Deputy Brief\n\n${blocks.join('\n\n')}`
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

export function registerDeputyTools(ctx, { role, dataDir, shared }) {
  if (role !== 'lead') return () => {}
  const state = shared ?? getSharedState(dataDir)
  const disposers = []

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    const offSection = ctx.systemPrompt.section({
      name: 'composite:deputy-brief',
      order: 18,
      interpolate: false,
      text: (context) => {
        const session = context?.session ?? context?.agent?.session
        const sid = session?.id ?? 'default'
        const cwd = session?.cwd || context?.cwd || ''
        return renderDeputyBrief({ dataDir, cwd, shared: state, sessionId: sid })
      },
    })
    if (typeof offSection === 'function') disposers.push(offSection)
  }

  if (ctx.tools && typeof ctx.tools.register === 'function') {
    disposers.push(
      ctx.tools.register({
        name: 'deputy_memory',
        description: '读写个人工程副手的跨项目工程偏好（global）或当前工作区项目决策笔记（project）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          required: ['action'],
          properties: {
            action: { type: 'string', enum: ['read', 'append', 'replace'], description: '读、追加或整篇覆盖。' },
            scope: { type: 'string', enum: ['global', 'project'], description: 'global=跨项目偏好；project=当前项目决策笔记（默认 global）。' },
            content: { type: 'string', description: 'append 或 replace 时写入的 Markdown 内容。' },
          },
        },
        output: makeToolOutput(
          {
            ok: { type: 'boolean' },
            scope: { type: 'string' },
            path: { type: 'string' },
            content: { type: 'string' },
          },
          (v) => `[${v?.scope}] ${v?.path}: ${(v?.content || '').slice(0, 140)}`,
        ),
        isConcurrencySafe: () => false,
        timeoutMs: 8000,
        async execute(args, exec) {
          const scope = args?.scope === 'project' ? 'project' : 'global'
          const cwd = await cwdOf(ctx, exec)
          const targetFile =
            scope === 'project'
              ? path.join(cwd, '.dsh-deputy.md')
              : path.join(dataDir || cwd, 'deputy-prefs.md')

          if (args?.action === 'read') {
            return { ok: true, scope, path: targetFile, content: readTrimmed(targetFile) }
          }

          const body = String(args?.content ?? '').trim()
          if (!body) {
            return { ok: false, scope, path: targetFile, content: readTrimmed(targetFile), message: '写入内容不能为空' }
          }
          fs.mkdirSync(path.dirname(targetFile), { recursive: true })
          const next =
            args.action === 'append'
              ? [readTrimmed(targetFile), body].filter(Boolean).join('\n\n')
              : body
          const tmp = `${targetFile}.${process.pid}.tmp`
          fs.writeFileSync(tmp, `${next}\n`, 'utf8')
          fs.renameSync(tmp, targetFile)
          state.markCheckpoint(sessionIdOf(exec), `deputy_memory:${scope}`, [targetFile])
          return { ok: true, scope, path: targetFile, content: next }
        },
      }),
    )
  }

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

export default {
  MAX_DEPUTY_BRIEF_CHARS,
  renderDeputyBrief,
  registerDeputyTools,
}
