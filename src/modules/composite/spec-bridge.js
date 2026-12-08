/**
 * 工程账本控制面桥接（直连 工作流本体/工具/runner.mjs）。
 *
 * 让调度层（lead）、侦察员（inspector）、整合者（integrator）在不获得工作区写文件与
 * Shell 权限的前提下，直接通过确定性结构化工具读写工程 spec.json。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  cwdOf,
  getSharedState,
  makeToolOutput,
  sessionIdOf,
} from './shared-state.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_RUNNER_PATH = path.resolve(HERE, '..', '..', 'shared', 'workflow', 'runner.mjs')
const DEFAULT_DRAFT2SPEC_PATH = path.resolve(HERE, '..', '..', 'shared', 'workflow', 'draft2spec.mjs')

let cachedRunnerPromise = null
async function loadRunner(runnerPath = DEFAULT_RUNNER_PATH) {
  if (runnerPath === DEFAULT_RUNNER_PATH && cachedRunnerPromise) return cachedRunnerPromise
  const loader = (async () => {
    if (!fs.existsSync(runnerPath)) {
      throw new Error(`找不到工作流引擎 runner.mjs: ${runnerPath}`)
    }
    return await import(pathToFileURL(runnerPath).href)
  })()
  if (runnerPath === DEFAULT_RUNNER_PATH) cachedRunnerPromise = loader
  return loader
}

let cachedDraft2SpecPromise = null
async function loadDraft2Spec(draft2SpecPath = DEFAULT_DRAFT2SPEC_PATH) {
  if (draft2SpecPath === DEFAULT_DRAFT2SPEC_PATH && cachedDraft2SpecPromise) return cachedDraft2SpecPromise
  const loader = (async () => {
    if (!fs.existsSync(draft2SpecPath)) {
      throw new Error(`找不到草稿转规格脚本 draft2spec.mjs: ${draft2SpecPath}`)
    }
    return await import(pathToFileURL(draft2SpecPath).href)
  })()
  if (draft2SpecPath === DEFAULT_DRAFT2SPEC_PATH) cachedDraft2SpecPromise = loader
  return loader
}

function resolveSpecPath(specPathArg, cwd) {
  if (typeof specPathArg === 'string' && specPathArg.trim().length > 0) {
    return path.isAbsolute(specPathArg) ? specPathArg : path.resolve(cwd, specPathArg)
  }
  return path.resolve(cwd, 'spec.json')
}

export function registerSpecBridgeTools(
  ctx,
  { role, dataDir, shared, runnerPath = DEFAULT_RUNNER_PATH, draft2SpecPath = DEFAULT_DRAFT2SPEC_PATH },
) {
  const tools = ctx.tools
  if (!tools || typeof tools.register !== 'function') return () => {}

  const state = shared ?? getSharedState(dataDir)
  const disposers = []

  const whenRead =
    role === 'lead'
      ? undefined
      : ({ agent }) => state.capabilityEnabled(agent?.session?.id, role, 'eng_read')
  const whenWrite =
    role === 'lead'
      ? undefined
      : ({ agent }) => state.capabilityEnabled(agent?.session?.id, role, 'eng')

  disposers.push(
    tools.register(
      {
        name: 'eng_status',
        description: '读取工程 spec.json 的各状态统计、装配现状与下一批依赖就绪任务。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            specPath: { type: 'string', description: 'spec.json 路径（省略则取当前工作目录 spec.json）。' },
            count: { type: 'number', description: '同时预览几项就绪任务（默认 3）。' },
          },
        },
        output: makeToolOutput(
          {
            ok: { type: 'boolean' },
            specPath: { type: 'string' },
            project: { type: 'object' },
            counts: { type: 'object' },
            assemblies: { type: 'array', items: { type: 'object' } },
            nextTasks: { type: 'array', items: { type: 'object' } },
            blockedReason: { type: 'string' },
            message: { type: 'string' },
          },
          (v) =>
            v?.ok
              ? `[${v.project?.name || '?'}] verified=${v.counts?.verified ?? 0} stale=${v.counts?.stale ?? 0} pending=${v.counts?.pending ?? 0}; next=${(v.nextTasks ?? []).map((t) => `${t.id}(${t.preset})`).join(', ') || v.blockedReason || 'done'}`
              : `eng_status 失败: ${v?.message ?? ''}`,
        ),
        isConcurrencySafe: () => true,
        timeoutMs: 10000,
        async execute(args, exec) {
          const cwd = await cwdOf(ctx, exec)
          const specPath = resolveSpecPath(args?.specPath, cwd)
          if (!fs.existsSync(specPath)) {
            return { ok: false, specPath, message: `spec.json 不存在: ${specPath}` }
          }
          state.setBoundSpec(sessionIdOf(exec), specPath)
          const runner = await loadRunner(runnerPath)
          const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
          const counts = {}
          for (const s of runner.VALID_STATUSES) counts[s] = 0
          for (const p of spec.parts || []) {
            if (p.category === 'placeholder') continue
            const st = p.cad?.status || 'pending'
            counts[st] = (counts[st] || 0) + 1
          }
          const batch = runner.pickNextTasks(spec, { count: Number(args?.count) > 0 ? Number(args.count) : 3 })
          return {
            ok: true,
            specPath,
            project: spec.project ?? {},
            counts,
            assemblies: (spec.assemblies || []).map((a) => ({ id: a.id, status: a.status, preset: a.preset })),
            nextTasks: (batch.tasks || []).map((t) => ({ id: t.item.id, label: t.item.label, kind: t.kind, preset: t.preset })),
            blockedReason: batch.reason || '',
          }
        },
      },
      whenRead ? { when: whenRead } : undefined,
    ),
  )

  disposers.push(
    tools.register(
      {
        name: 'eng_check',
        description: '对 spec.json 执行结构、依赖环、悬空接口与 verified 强制证据（reopened/零干涉）校验。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            specPath: { type: 'string', description: 'spec.json 路径（省略则取工作目录或已绑定路径）。' },
          },
        },
        output: makeToolOutput(
          {
            ok: { type: 'boolean' },
            specPath: { type: 'string' },
            errors: { type: 'array', items: { type: 'string' } },
            warnings: { type: 'array', items: { type: 'string' } },
          },
          (v) =>
            v?.ok
              ? `spec 检查通过（警告 ${(v.warnings ?? []).length} 条）`
              : `spec 检查失败 (${(v?.errors ?? []).length} 项): ${(v?.errors ?? []).join('; ')}`,
        ),
        isConcurrencySafe: () => true,
        timeoutMs: 10000,
        async execute(args, exec) {
          const cwd = await cwdOf(ctx, exec)
          const sid = sessionIdOf(exec)
          const specPath = resolveSpecPath(args?.specPath || state.getBoundSpec(sid), cwd)
          if (!fs.existsSync(specPath)) {
            return { ok: false, specPath, errors: [`找不到 spec.json: ${specPath}`], warnings: [] }
          }
          const runner = await loadRunner(runnerPath)
          const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
          const res = runner.checkSpec(spec)
          return { ok: res.ok, specPath, errors: res.errors, warnings: res.warnings }
        },
      },
      whenRead ? { when: whenRead } : undefined,
    ),
  )

  if (role === 'lead' || role === 'blank') {
    disposers.push(
      tools.register(
        {
          name: 'eng_sync_draft',
          description:
            '确定性把 .draftboard / current.json 转换为 spec.json（已有 spec.json 时执行无损增量合并并级联标记几何变更零件与下游为 stale），自动执行 checkSpec、绑定项目 spec 并登记检查点。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['boardPath'],
            properties: {
              boardPath: { type: 'string', description: '.draftboard 或 current.json 路径（相对 cwd 或绝对路径）。' },
              specPath: { type: 'string', description: '目标 spec.json 路径（省略则写到当前工作目录 spec.json）。' },
              projectName: { type: 'string', description: '覆盖项目名称（省略则取草稿标题）。' },
              cadDir: { type: 'string', description: 'CAD 产物相对目录（默认 20-CAD）。' },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              merged: { type: 'boolean' },
              boardPath: { type: 'string' },
              specPath: { type: 'string' },
              projectId: { type: 'string' },
              partsCount: { type: 'number' },
              assembliesCount: { type: 'number' },
              electricalCount: { type: 'number' },
              staleParts: { type: 'array', items: { type: 'string' } },
              counts: { type: 'object' },
              checkOk: { type: 'boolean' },
              errors: { type: 'array', items: { type: 'string' } },
              warnings: { type: 'array', items: { type: 'string' } },
              message: { type: 'string' },
            },
            (v) =>
              v?.ok
                ? `${v.merged ? '已增量合并' : '已生成'} ${v.specPath} | parts=${v.partsCount} asm=${v.assembliesCount} elec=${v.electricalCount} stale=${(v.staleParts ?? []).length} check=${v.checkOk ? 'OK' : 'FAIL'}`
                : `eng_sync_draft 失败: ${v?.message ?? ''}`,
          ),
          isConcurrencySafe: () => false,
          timeoutMs: 15000,
          async execute(args, exec) {
            const cwd = await cwdOf(ctx, exec)
            const sid = sessionIdOf(exec)
            const rawBoardPath = String(args?.boardPath || '').trim()
            const boardPath = rawBoardPath
              ? (path.isAbsolute(rawBoardPath) ? rawBoardPath : path.resolve(cwd, rawBoardPath))
              : ''
            const specPath = resolveSpecPath(args?.specPath || state.getBoundSpec(sid), cwd)
            if (!boardPath || !fs.existsSync(boardPath)) {
              return {
                ok: false,
                merged: false,
                boardPath,
                specPath,
                projectId: '',
                partsCount: 0,
                assembliesCount: 0,
                electricalCount: 0,
                staleParts: [],
                counts: {},
                checkOk: false,
                errors: [`找不到草稿文件: ${boardPath || '(empty)'}`],
                warnings: [],
                message: `找不到草稿文件: ${boardPath || '(empty)'}`,
              }
            }
            try {
              const [d2s, runner] = await Promise.all([
                loadDraft2Spec(draft2SpecPath),
                loadRunner(runnerPath),
              ])
              const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'))
              const incoming = d2s.convertDraftToSpec(board, {
                projectName: typeof args?.projectName === 'string' && args.projectName.trim() ? args.projectName.trim() : undefined,
                cadDir: typeof args?.cadDir === 'string' && args.cadDir.trim() ? args.cadDir.trim() : '20-CAD',
                rootDir: path.dirname(specPath),
                sourceBoard: boardPath,
              })
              const existed = fs.existsSync(specPath)
              const finalSpec = existed
                ? d2s.mergeSpec(JSON.parse(fs.readFileSync(specPath, 'utf8')), incoming)
                : incoming

              fs.mkdirSync(path.dirname(specPath), { recursive: true })
              const tmp = `${specPath}.${process.pid}.tmp`
              fs.writeFileSync(tmp, `${JSON.stringify(finalSpec, null, 2)}\n`, 'utf8')
              fs.renameSync(tmp, specPath)

              const check = runner.checkSpec(finalSpec)
              const counts = {}
              const staleParts = []
              for (const p of finalSpec.parts || []) {
                if (p.category === 'placeholder') continue
                const st = p.cad?.status || 'pending'
                counts[st] = (counts[st] || 0) + 1
                if (st === 'stale') staleParts.push(p.id)
              }
              state.setBoundSpec(sid, specPath)
              state.markCheckpoint(sid, `eng_sync_draft:${path.basename(boardPath)}`, [specPath])
              return {
                ok: true,
                merged: existed,
                boardPath,
                specPath,
                projectId: String(finalSpec.project?.id || ''),
                partsCount: (finalSpec.parts || []).length,
                assembliesCount: (finalSpec.assemblies || []).length,
                electricalCount: (finalSpec.electrical || []).length,
                staleParts,
                counts,
                checkOk: Boolean(check.ok),
                errors: check.errors || [],
                warnings: check.warnings || [],
                message: '',
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              return {
                ok: false,
                merged: false,
                boardPath,
                specPath,
                projectId: '',
                partsCount: 0,
                assembliesCount: 0,
                electricalCount: 0,
                staleParts: [],
                counts: {},
                checkOk: false,
                errors: [msg],
                warnings: [],
                message: msg,
              }
            }
          },
        },
        whenWrite ? { when: whenWrite } : undefined,
      ),
    )

    disposers.push(
      tools.register(
        {
          name: 'eng_next',
          description: '从 spec.json 中按依赖拓扑提取下一批（受 SW/EPLAN 单实例互斥约束）可并行派发的精简任务简报。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              specPath: { type: 'string' },
              id: { type: 'string', description: '强制指定某个零件或装配 ID。' },
              count: { type: 'number', description: '最多返回几项并发就绪任务（默认 1）。' },
              checklist: { type: 'string', description: '附加清单文件名。' },
              preset: { type: 'string', description: '覆盖默认 preset。' },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              kind: { type: 'string' },
              reason: { type: 'string' },
              tasks: { type: 'array', items: { type: 'object' } },
              skippedByMutex: { type: 'array', items: { type: 'object' } },
            },
            (v) =>
              v?.tasks?.length
                ? `下一批就绪 (${v.tasks.length}): ${v.tasks.map((t) => `${t.id}[${t.preset}]`).join(', ')}`
                : `${v?.kind ?? 'none'}: ${v?.reason ?? ''}`,
          ),
          isConcurrencySafe: () => true,
          timeoutMs: 10000,
          async execute(args, exec) {
            const cwd = await cwdOf(ctx, exec)
            const sid = sessionIdOf(exec)
            const specPath = resolveSpecPath(args?.specPath || state.getBoundSpec(sid), cwd)
            if (!fs.existsSync(specPath)) {
              return { ok: false, kind: 'none', reason: `找不到 spec.json: ${specPath}`, tasks: [], skippedByMutex: [] }
            }
            state.setBoundSpec(sid, specPath)
            const runner = await loadRunner(runnerPath)
            const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
            const batch = runner.pickNextTasks(spec, {
              id: args?.id,
              count: Number(args?.count) > 0 ? Number(args.count) : 1,
              preset: args?.preset,
            })
            return {
              ok: batch.kind === 'tasks' || batch.kind === 'done',
              kind: batch.kind,
              reason: batch.reason || '',
              tasks: (batch.tasks || []).map((task) => ({
                id: task.item.id,
                label: task.item.label,
                kind: task.kind,
                preset: task.preset,
                strikes: task.item.cad?.strikes ?? task.item.strikes ?? 0,
                brief: runner.buildBrief(spec, task, { specPath, checklist: args?.checklist }),
                slice: typeof runner.buildTaskSlice === 'function'
                  ? runner.buildTaskSlice(spec, task, { specPath })
                  : undefined,
              })),
              skippedByMutex: batch.skippedByMutex || [],
            }
          },
        },
        whenWrite ? { when: whenWrite } : undefined,
      ),
    )

    disposers.push(
      tools.register(
        {
          name: 'eng_mark',
          description:
            '更新 spec.json 中零件/装配状态（verified 强校验 reopened=true 与零干涉），自动计算 SHA256、记录质量/基建失败计数并级联下游 stale，原子写盘且登记检查点。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'status'],
            properties: {
              specPath: { type: 'string' },
              id: { type: 'string', description: '零件或装配 ID。' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'built', 'verified', 'stale', 'blocked'] },
              file: { type: 'string', description: '产物文件（用于计算 12 位 SHA256）。' },
              metrics: { type: 'object', description: '实测指标（如 { reopened: true, interference_mm3: 0, volume_mm3: ... }）。' },
              note: { type: 'string' },
              cascade: { type: 'boolean', description: '显式触发下游 stale 级联。' },
              failureKind: { type: 'string', enum: ['infra', 'quality'], description: '失败归因（quality 累进 strikes，infra 不累进）。' },
            },
          },
          output: makeToolOutput(
            {
              ok: { type: 'boolean' },
              specPath: { type: 'string' },
              id: { type: 'string' },
              status: { type: 'string' },
              message: { type: 'string' },
            },
            (v) => (v?.ok ? `已更新 ${v.id} -> ${v.status}` : `eng_mark 拒绝: ${v?.message ?? ''}`),
          ),
          isConcurrencySafe: () => false,
          timeoutMs: 10000,
          async execute(args, exec) {
            const cwd = await cwdOf(ctx, exec)
            const sid = sessionIdOf(exec)
            const specPath = resolveSpecPath(args?.specPath || state.getBoundSpec(sid), cwd)
            if (!fs.existsSync(specPath)) {
              return { ok: false, specPath, id: args?.id, status: args?.status, message: `找不到 spec.json: ${specPath}` }
            }
            const runner = await loadRunner(runnerPath)
            const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'))
            try {
              runner.markItem(spec, args.id, args.status, {
                file: args.file ? (path.isAbsolute(args.file) ? args.file : path.resolve(cwd, args.file)) : undefined,
                metrics: args.metrics,
                note: args.note,
                cascade: args.cascade === true,
                failureKind: args.failureKind,
              })
              const tmp = `${specPath}.${process.pid}.tmp`
              fs.writeFileSync(tmp, `${JSON.stringify(spec, null, 2)}\n`, 'utf8')
              fs.renameSync(tmp, specPath)
              state.setBoundSpec(sid, specPath)
              state.markCheckpoint(sid, `eng_mark:${args.id}=${args.status}`, [specPath])
              return { ok: true, specPath, id: args.id, status: args.status, message: '' }
            } catch (err) {
              return {
                ok: false,
                specPath,
                id: args?.id,
                status: args?.status,
                message: err instanceof Error ? err.message : String(err),
              }
            }
          },
        },
        whenWrite ? { when: whenWrite } : undefined,
      ),
    )
  }

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

export default { registerSpecBridgeTools }
