#!/usr/bin/env node
/**
 * 确定性工程进度推进器与机检器：
 *   status <spec.json>
 *   next   <spec.json> [--id <id>] [--count <N>] [--checklist <file>] [--write-brief <path>] [--dispatch] [--dry-run] [--preset <preset>]
 *   mark   <spec.json> <id> <status> [--file <path>] [--metrics <json>] [--note <text>] [--cascade] [--failure-kind <infra|quality>] [--strike]
 *   check  <spec.json>
 *   evidence <spec.json> <id>
 */
import { spawnSync } from 'node:child_process';
import { commitFile, snapshot } from './file-commit.mjs';
import { evidenceFor, fileStamp, getTarget, metricContractProblem, sameStamp, targetPath, validateEvidence, verifyItem } from './cad-evidence.mjs';
export { evidenceFor, verifyItem };
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const VALID_STATUSES = ['pending', 'in_progress', 'built', 'verified', 'stale', 'blocked'];
const DONE_STATUSES = new Set(['built', 'verified']);
const ACTIONABLE_STATUSES = new Set(['stale', 'pending']);
const EXCLUSIVE_PRESET_GROUPS = new Map([
  ['sw-native', 'solidworks'],
  ['sw-assembly', 'solidworks'],
  ['eplan', 'eplan'],
]);

function mutexGroupOf(preset) {
  return EXCLUSIVE_PRESET_GROUPS.get(String(preset || '')) || null;
}

export function cascadeStale(spec, changedId, opts = {}) {
  const includeInterfaces = opts.includeInterfaces === true;
  const now = opts.now || new Date().toISOString();
  const parts = spec.parts || [];
  const assemblies = spec.assemblies || [];
  const partById = new Map(parts.map((p) => [p.id, p]));

  const downstream = new Map();
  for (const p of parts) {
    for (const dep of p.deps || []) {
      if (!downstream.has(dep)) downstream.set(dep, new Set());
      downstream.get(dep).add(p.id);
    }
  }
  if (includeInterfaces) {
    for (const iface of spec.interfaces || []) {
      if (!iface?.a || !iface?.b) continue;
      if (!downstream.has(iface.a)) downstream.set(iface.a, new Set());
      if (!downstream.has(iface.b)) downstream.set(iface.b, new Set());
      downstream.get(iface.a).add(iface.b);
      downstream.get(iface.b).add(iface.a);
    }
  }

  const visited = new Set([changedId]);
  const queue = [changedId];
  const cascadedParts = [];

  while (queue.length > 0) {
    const cur = queue.shift();
    const nextIds = downstream.get(cur);
    if (!nextIds) continue;
    for (const nextId of nextIds) {
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      queue.push(nextId);
      const depPart = partById.get(nextId);
      if (!depPart || depPart.category === 'placeholder' || !depPart.cad) continue;
      if (DONE_STATUSES.has(depPart.cad.status) || depPart.cad.status === 'in_progress') {
        depPart.cad.status = 'stale';
        depPart.cad.evidenceVersion = (depPart.cad.evidenceVersion || 0) + 1;
        depPart.cad.verify = {
          ...(depPart.cad.verify || {}),
          reopened: false,
          checkedAt: now,
          notes: `上游 ${changedId} 变更，级联失效`,
        };
        cascadedParts.push(nextId);
      }
    }
  }

  const affectedPartSet = new Set([changedId, ...cascadedParts]);
  const cascadedAssemblies = [];
  for (const asm of assemblies) {
    const touchesAffected = (asm.parts || []).some((pid) => affectedPartSet.has(pid));
    if (!touchesAffected) continue;
    if (DONE_STATUSES.has(asm.status) || asm.status === 'in_progress') {
      asm.status = 'stale';
      asm.evidenceVersion = (asm.evidenceVersion || 0) + 1;
      asm.verify = {
        ...(asm.verify || {}),
        reopened: false,
        checkedAt: now,
        notes: `组件变更 (${changedId})，总装级联失效`,
      };
      cascadedAssemblies.push(asm.id);
    }
  }

  return { cascadedParts, cascadedAssemblies };
}

export function checkSpec(spec, opts = {}) {
  const errors = [];
  const warnings = [];
  if (!spec || spec.schema !== 'engineering-spec/1') {
    errors.push(`schema 必须为 "engineering-spec/1"，当前为 ${JSON.stringify(spec?.schema)}`);
    return { ok: false, errors, warnings };
  }

  for (const field of ['parts', 'assemblies', 'interfaces', 'electrical', 'assumptions', 'decisions', 'history']) {
    if (!Array.isArray(spec[field]) || spec[field].some(x => !x || typeof x !== 'object')) errors.push(field + ' 需要对象数组');
  }
  if (!spec.project?.id || !Array.isArray(spec.requirements?.metrics)) errors.push('缺少项目 ID 或验收项');
  if (errors.length) return { ok: false, errors, warnings };
  const paths = new Map();
  function checkTarget(id, holder) {
    try {
      const file = targetPath(spec, holder, opts.specPath);
      const key = process.platform === 'win32' ? file.toLowerCase() : file;
      if (paths.has(key)) errors.push(id + ' 与 ' + paths.get(key) + ' 使用同一目标文件');
      paths.set(key, id);
    } catch (e) { errors.push(id + ' ' + e.message); }
    if (holder?.status === 'verified') {
      try { verifyItem(spec, id, opts); }
      catch (e) { errors.push(id + ' 的验收证据无效: ' + e.message + '，登记干涉体积 ' + String(holder.verify?.interference_mm3)); }
    }
  }
  const partIds = new Set();
  for (const p of spec.parts || []) {
    if (!p.id) {
      errors.push('存在缺少 id 的零件');
      continue;
    }
    if (partIds.has(p.id)) errors.push(`零件 id 重复: ${p.id}`);
    partIds.add(p.id);

    const status = p.cad?.status;
    if (!VALID_STATUSES.includes(status)) errors.push(`零件 ${p.id} 状态非法: ${status}`);
    if (p.category !== 'placeholder' && (!Array.isArray(p.dims_mm) || p.dims_mm.length === 0)) {
      errors.push(`零件 ${p.id} 缺少 dims_mm`);
    }
    if (p.category !== 'placeholder' || status === 'verified') checkTarget(p.id, p.cad);
  }

  for (const p of spec.parts || []) {
    for (const dep of p.deps || []) {
      if (!partIds.has(dep)) errors.push(`零件 ${p.id} 的依赖 "${dep}" 不存在`);
    }
  }

  const ifaceIds = new Set();
  for (const iface of spec.interfaces || []) {
    if (!iface.id || ifaceIds.has(iface.id)) errors.push('接口 id 缺失或重复: ' + iface.id);
    ifaceIds.add(iface.id);
    if (!partIds.has(iface.a) || !partIds.has(iface.b)) {
      errors.push(`接口 ${iface.id || '?'} 引用不存在的零件: ${iface.a} <-> ${iface.b}`);
    }
  }

  const asmIds = new Set();
  for (const asm of spec.assemblies || []) {
    if (!asm.id) {
      errors.push('存在缺少 id 的装配');
      continue;
    }
    if (partIds.has(asm.id) || asmIds.has(asm.id)) errors.push(`装配 id 重复: ${asm.id}`);
    asmIds.add(asm.id);
    if (!VALID_STATUSES.includes(asm.status)) errors.push(`装配 ${asm.id} 状态非法: ${asm.status}`);
    for (const pid of asm.parts || []) {
      if (!partIds.has(pid)) errors.push(`装配 ${asm.id} 引用不存在的零件: ${pid}`);
    }
    checkTarget(asm.id, asm);
  }

  const elecIds = new Set();
  for (const e of spec.electrical || []) {
    if (!e.id) errors.push('存在缺少 id 的电气条目');
    else if (elecIds.has(e.id)) errors.push(`电气条目 id 重复: ${e.id}`);
    elecIds.add(e.id);
    if (!partIds.has(e.partId)) errors.push(`电气条目 ${e.id} 关联零件 ${e.partId} 不在 parts 中`);
  }

  // 逐项闭环：一项已验收装配不能把别的强制指标一起“消警告”。只有该装配的
  // verify.travel 里确实按 id/单位/公差记录了该指标，才认为它已实测闭环。
  const verifiedAssemblies = (spec.assemblies || []).filter((a) => a.status === 'verified');
  for (const m of spec.requirements?.metrics || []) {
    if (!m.mandatory) continue;
    const problem = metricContractProblem(m);
    if (problem) {
      errors.push(`强制验收项 ${m.id || '?'} 无法自动验收: ${problem}`);
      continue;
    }
    const closed = verifiedAssemblies.some((a) => {
      const rows = Array.isArray(a.verify?.travel) ? a.verify.travel : [];
      const row = rows.find((r) => r?.id === m.id && r.unit === m.unit);
      return Boolean(row) && Number.isFinite(row.actual) &&
        Math.abs(row.actual - m.target) <= (m.tolerance ?? 0) + 1e-9;
    });
    if (!closed) {
      warnings.push(`强制验收项 ${m.id} (${m.text}) 尚未在任何已验证装配里按 ${m.target}±${m.tolerance ?? 0} ${m.unit} 实测闭环`);
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function pickNextTasks(spec, opts = {}) {
  const count = Number.isInteger(opts.count) && opts.count > 0 ? opts.count : 1;
  const excludeIds = new Set(Array.isArray(opts.excludeIds) ? opts.excludeIds : []);
  const busyMutex = new Set();
  for (const preset of Array.isArray(opts.activePresets) ? opts.activePresets : []) {
    const group = mutexGroupOf(preset);
    if (group) busyMutex.add(group);
  }
  const parts = spec.parts || [];
  const assemblies = spec.assemblies || [];
  const partById = new Map(parts.map((p) => [p.id, p]));

  for (const p of parts) {
    if (p.category !== 'placeholder' && p.cad?.status === 'in_progress') {
      const group = mutexGroupOf(p.cad?.preset || 'sw-native');
      if (group) busyMutex.add(group);
    }
  }
  for (const asm of assemblies) {
    if (asm.status === 'in_progress') {
      const group = mutexGroupOf(asm.preset || 'sw-assembly');
      if (group) busyMutex.add(group);
    }
  }

  if (opts.id) {
    const single = pickNextTask(spec, opts);
    if (single.kind === 'part' || single.kind === 'assembly') return { kind: 'tasks', tasks: [single], skippedByMutex: [] };
    return { kind: single.kind, reason: single.reason, tasks: [], skippedByMutex: [] };
  }

  const isDepReady = (depId) => {
    const dep = partById.get(depId);
    if (!dep) return false;
    if (dep.category === 'placeholder') return true;
    return DONE_STATUSES.has(dep.cad?.status);
  };

  const selected = [];
  const skippedByMutex = [];
  const pickedMutex = new Set(busyMutex);

  const tryPick = (task) => {
    if (selected.length >= count) return;
    if (excludeIds.has(task.item.id)) return;
    const group = mutexGroupOf(task.preset);
    if (group && pickedMutex.has(group)) {
      skippedByMutex.push({ id: task.item.id, preset: task.preset, mutex: group });
      return;
    }
    if (group) pickedMutex.add(group);
    selected.push(task);
  };

  for (const targetStatus of ['stale', 'pending']) {
    for (const p of parts) {
      if (p.category === 'placeholder') continue;
      if (p.cad?.status !== targetStatus) continue;
      const deps = p.deps || [];
      if (deps.every(isDepReady)) {
        tryPick({ kind: 'part', item: p, preset: opts.preset || p.cad?.preset || 'sw-native' });
      }
    }
  }

  const remainingParts = parts.filter((p) => p.category !== 'placeholder' && !DONE_STATUSES.has(p.cad?.status));
  if (remainingParts.length === 0) {
    for (const targetStatus of ['stale', 'pending']) {
      for (const asm of assemblies) {
        if (asm.status === targetStatus) {
          tryPick({ kind: 'assembly', item: asm, preset: opts.preset || asm.preset || 'sw-assembly' });
        }
      }
    }
  }

  if (selected.length > 0) {
    return { kind: 'tasks', tasks: selected, skippedByMutex };
  }

  const fallback = pickNextTask(spec, opts);
  if (skippedByMutex.length > 0) {
    return {
      kind: 'blocked',
      reason: `全部就绪项均受单实例互斥锁占用: ${skippedByMutex.map((s) => `${s.id}(${s.mutex})`).join(', ')}`,
      tasks: [],
      skippedByMutex,
    };
  }
  return { kind: fallback.kind, reason: fallback.reason, tasks: [], skippedByMutex: [] };
}

export function pickNextTask(spec, opts = {}) {
  const parts = spec.parts || [];
  const assemblies = spec.assemblies || [];
  const partById = new Map(parts.map((p) => [p.id, p]));

  if (opts.id) {
    const p = partById.get(opts.id);
    if (p) return { kind: 'part', item: p, preset: opts.preset || p.cad?.preset || 'sw-native' };
    const asm = assemblies.find((a) => a.id === opts.id);
    if (asm) return { kind: 'assembly', item: asm, preset: opts.preset || asm.preset || 'sw-assembly' };
    return { kind: 'none', reason: `找不到对象 ${opts.id}` };
  }

  const isDepReady = (depId) => {
    const dep = partById.get(depId);
    if (!dep) return false;
    if (dep.category === 'placeholder') return true;
    return DONE_STATUSES.has(dep.cad?.status);
  };

  // Prioritize stale before pending, preserving order
  for (const targetStatus of ['stale', 'pending']) {
    for (const p of parts) {
      if (p.category === 'placeholder') continue;
      if (p.cad?.status !== targetStatus) continue;
      const deps = p.deps || [];
      if (deps.every(isDepReady)) {
        return { kind: 'part', item: p, preset: opts.preset || p.cad?.preset || 'sw-native' };
      }
    }
  }

  // Check if parts are still unfinished due to in_progress / blocked / dependency cycle
  const remainingParts = parts.filter((p) => p.category !== 'placeholder' && !DONE_STATUSES.has(p.cad?.status));
  if (remainingParts.length === 0) {
    for (const targetStatus of ['stale', 'pending']) {
      const asm = assemblies.find((a) => a.status === targetStatus);
      if (asm) return { kind: 'assembly', item: asm, preset: opts.preset || asm.preset || 'sw-assembly' };
    }
    const unfinishedAsm = assemblies.filter((a) => !DONE_STATUSES.has(a.status));
    if (unfinishedAsm.length === 0) return { kind: 'done', reason: '全部非占位零件与装配均已 built/verified' };
    return {
      kind: 'blocked',
      reason: `装配未就绪: ${unfinishedAsm.map((a) => `${a.id}(${a.status})`).join(', ')}`,
    };
  }

  const blockedOrActive = remainingParts.map((p) => {
    const unmet = (p.deps || []).filter((d) => !isDepReady(d));
    return `${p.id}[${p.cad?.status}${unmet.length ? ` 等:${unmet.join(',')}` : ''}]`;
  });
  return {
    kind: 'blocked',
    reason: `当前无依赖就绪的 pending/stale 零件（剩余 ${remainingParts.length} 件）: ${blockedOrActive.slice(0, 6).join('; ')}`,
  };
}

export function buildTaskSlice(spec, task, opts = {}) {
  const item = task.item;
  const specPath = opts.specPath || 'spec.json';
  const rootDir =
    spec?.project?.rootDir && spec.project.rootDir !== '.'
      ? spec.project.rootDir
      : path.dirname(specPath);
  const resolveTarget = (rel) =>
    rel ? (path.isAbsolute(rel) ? rel : path.join(rootDir, rel)) : '';

  if (task.kind === 'part') {
    const relatedInterfaces = (spec.interfaces || [])
      .filter((iface) => iface.a === item.id || iface.b === item.id)
      .slice(0, 12);
    return {
      kind: 'part',
      id: item.id,
      label: item.label || item.id,
      desc: item.desc || '',
      preset: task.preset,
      category: item.category || 'custom',
      shape: item.shape || 'box',
      dims_mm: item.dims_mm || [],
      at_mm: item.at_mm || [0, 0, 0],
      rot_deg: item.rot_deg || [0, 0, 0],
      material: item.material ?? null,
      features: item.features || [],
      deps: item.deps || [],
      interfaces: relatedInterfaces,
      targetFile: resolveTarget(item.cad?.targetFile),
      acceptance: item.acceptance || {},
    };
  }

  const partById = new Map((spec.parts || []).map((p) => [p.id, p]));
  const components = (item.parts || []).map((pid) => {
    const p = partById.get(pid);
    return {
      id: pid,
      label: p?.label || pid,
      path: resolveTarget(p?.cad?.targetFile),
      status: p?.cad?.status || 'pending',
      at_mm: p?.at_mm || [0, 0, 0],
      rot_deg: p?.rot_deg || [0, 0, 0],
      dims_mm: p?.dims_mm || [],
    };
  });
  return {
    kind: 'assembly',
    id: item.id,
    label: item.label || item.id,
    preset: task.preset,
    targetFile: resolveTarget(item.targetFile),
    components,
    mates: item.mates || [],
    interfaces: (spec.interfaces || []).slice(0, 32),
  };
}

export function buildBrief(spec, task, opts = {}) {
  const item = task.item;
  const specPath = opts.specPath || 'spec.json';
  const rootDir = spec?.project?.rootDir && spec.project.rootDir !== '.' ? spec.project.rootDir : path.dirname(specPath);
  const targetRel = task.kind === 'part' ? item.cad?.targetFile : item.targetFile;
  const targetPath = targetRel ? (path.isAbsolute(targetRel) ? targetRel : path.join(rootDir, targetRel)) : '';
  const checklist = opts.checklist
    ? path.isAbsolute(opts.checklist)
      ? opts.checklist
      : fs.existsSync(path.join(__dirname, 'checklists', opts.checklist))
        ? path.join(__dirname, 'checklists', opts.checklist)
        : path.join(path.resolve(__dirname, '..', '清单'), opts.checklist)
    : '无';

  const dims =
    task.kind === 'part'
      ? `dims=${(item.dims_mm || []).join('x')}mm`
      : `组件=${(item.parts || []).length}件`;
  const checkRule =
    task.kind === 'part'
      ? `${dims}；保存关闭重开回读实体/体积/包围盒，干涉=0`
      : `${dims}；按配合装配，关闭重开读组件数，干涉=0`;

  const lines = [
    `角色：纯执行手（${task.preset}）`,
    `对象：${item.id} ${String(item.label || '').slice(0, 28)}`,
    `规格：${specPath}`,
    `写入：${targetPath}`,
    `判据：${checkRule}`,
    `清单：${checklist}｜回报：DONE/BLOCKED+重开实测+新图路径`,
  ];
  let brief = lines.join('\n');
  if (brief.length > 500) {
    // Compact paths when absolute workspace paths exceed 500 chars
    const shortSpec = path.basename(specPath);
    const shortTarget = targetRel || path.basename(targetPath);
    const shortChecklist = opts.checklist ? path.basename(String(opts.checklist)) : '无';
    brief = [
      `角色：纯执行手（${task.preset}）`,
      `对象：${item.id} ${String(item.label || '').slice(0, 20)}`,
      `规格：${shortSpec}（项目根 ${path.basename(rootDir)}）`,
      `写入：${shortTarget}`,
      `判据：${checkRule}`,
      `清单：${shortChecklist}｜回报：DONE/BLOCKED+重开实测+新图路径`,
    ].join('\n');
  }
  return brief.slice(0, 500);
}

export function markItem(spec, id, status, opts = {}) {
  if (!VALID_STATUSES.includes(status)) {
    throw new Error(`非法状态 "${status}"，允许: ${VALID_STATUSES.join(', ')}`);
  }
  const now = opts.now || new Date().toISOString();
  const { part, holder } = getTarget(spec, id);
  const prevStatus = holder.status;
  const prevStamp = holder.fileStamp || null;
  let stamp, nextVerify;
  if (status === 'verified') {
    // 新报告必须独立满足全部条件，缺项不能从前一版补齐。
    stamp = validateEvidence(spec, id, opts.metrics, opts);
    nextVerify = structuredClone(opts.metrics);
  } else {
    if (opts.file) stamp = fileStamp(path.resolve(opts.file));
    nextVerify = { reopened: false };
    if (status === 'stale' || prevStatus === 'verified' || (stamp && !sameStamp(stamp, prevStamp))) {
      holder.evidenceVersion = (holder.evidenceVersion || 0) + 1;
    }
  }
  if (stamp) holder.fileStamp = stamp;

  const failureKind = opts.failureKind === 'infra' || opts.failureKind === 'quality' ? opts.failureKind : null;
  if (DONE_STATUSES.has(status)) {
    holder.strikes = 0;
    holder.lastFailureKind = null;
  } else if (failureKind) {
    holder.lastFailureKind = failureKind;
    if (failureKind === 'quality' || opts.incrementStrike === true) {
      holder.strikes = (Number.isInteger(holder.strikes) ? holder.strikes : 0) + 1;
    }
  } else if (opts.incrementStrike === true) {
    holder.strikes = (Number.isInteger(holder.strikes) ? holder.strikes : 0) + 1;
  }

  holder.status = status;
  nextVerify.checkedAt = now;
  if (opts.note) nextVerify.notes = String(opts.note);
  holder.verify = nextVerify;

  const fileChangedOnVerified = Boolean(part && ((prevStamp && stamp && !sameStamp(stamp, prevStamp)) ||
    (prevStatus === 'verified' && status !== 'verified')));
  const shouldCascade =
    Boolean(part) && (opts.cascade === true || status === 'stale' || fileChangedOnVerified);
  const cascaded = shouldCascade
    ? cascadeStale(spec, id, { includeInterfaces: opts.includeInterfaces === true, now })
    : { cascadedParts: [], cascadedAssemblies: [] };

  spec.project.updatedAt = now;
  spec.history = Array.isArray(spec.history) ? spec.history : [];
  const cascadeDetail =
    cascaded.cascadedParts.length || cascaded.cascadedAssemblies.length
      ? ` cascade=[${[...cascaded.cascadedParts, ...cascaded.cascadedAssemblies].join(',')}]`
      : '';
  const failureDetail = failureKind ? ` failureKind=${failureKind} strikes=${holder.strikes ?? 0}` : '';
  spec.history.push({
    at: now,
    action: 'mark',
    target: id,
    ...(status === 'verified' ? { batchId: nextVerify.batchId, designRevision: nextVerify.designRevision } : {}),
    detail: `status=${status}${holder.fileStamp ? ` size=${holder.fileStamp.size}` : ''}${failureDetail}${cascadeDetail}${opts.note ? ` (${opts.note})` : ''}`,
  });
  return spec;
}

export function markSpecFile(specPath, id, status, opts = {}) {
  const before = snapshot(specPath);
  if (!before) throw new Error('未找到规格 ' + specPath);
  const spec = JSON.parse(before.toString('utf8'));
  markItem(spec, id, status, { ...opts, specPath });
  const check = checkSpec(spec, { specPath });
  if (!check.ok) throw new Error(check.errors.join('。'));
  commitFile(specPath, before, JSON.stringify(spec, null, 2) + '\n',
    status === 'verified' ? () => verifyItem(spec, id, { specPath }) : undefined);
  return spec;
}

function summarize(spec) {
  const counts = {};
  for (const s of VALID_STATUSES) counts[s] = 0;
  let placeholders = 0;
  for (const p of spec.parts || []) {
    if (p.category === 'placeholder') {
      placeholders += 1;
      continue;
    }
    counts[p.cad?.status || 'pending'] = (counts[p.cad?.status || 'pending'] || 0) + 1;
  }
  const asmSummary = (spec.assemblies || []).map((a) => `${a.id}:${a.status}`).join(', ');
  const next = pickNextTask(spec);
  return { counts, placeholders, asmSummary, next };
}

function parseCli(argv) {
  const cmd = argv[0];
  const pos = [];
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i += 1;
      } else {
        flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { cmd, pos, flags };
}

function whereDshm() {
  try {
    const which = spawnSync('where.exe', ['dshm'], { encoding: 'utf8', windowsHide: true });
    if (which.status === 0 && which.stdout) {
      return which.stdout.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
  } catch { /* non-Windows / where.exe missing: fall through to the sibling fallback */ }
  return [];
}

/**
 * 判断一个 dshm 候选是否真的可用。普通 exe 只验存在；.cmd/.bat 包装器还要求其中
 * 引用的本机脚本/可执行文件实际存在（例如 WindowsApps\dshm.cmd 可能指向已删掉的
 * ...\dsh-codex 桥接\local\dsh.mjs）。无法解析的包装器不误杀。
 */
export function isUsableLauncher(file) {
  if (typeof file !== 'string' || !file.trim()) return false;
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!/\.(cmd|bat)$/i.test(file)) return true;
    const baseDir = path.dirname(path.resolve(file));
    const text = fs.readFileSync(file, 'utf8').replace(/%~dp0\\?/gi, baseDir + path.sep);
    const refs = new Set();
    for (const pattern of [/"([^"\r\n]+\.(?:m?js|cjs|exe))"/gi, /(?:^|[\s=])([A-Za-z]:[\\/][^\r\n"']*?\.(?:m?js|cjs|exe))(?=\s|$|&|\|)/gim]) {
      for (const match of text.matchAll(pattern)) {
        const ref = match[1].trim();
        if (ref && !/%[^%]+%/.test(ref) && path.isAbsolute(ref)) refs.add(ref);
      }
    }
    // 只约束能识别的目标；包装器里的 PATH 命令或动态变量无法离线验证，保留可用。
    return [...refs].every((ref) => fs.existsSync(ref));
  } catch { return false; }
}

/** 仓库开发态的回退启动器：<repo>/../dsh-codex 桥接/启动.cmd（即 dsh插件 下与仓库同级）。 */
export function dshmFallbackPaths(moduleDir = __dirname) {
  return [path.resolve(moduleDir, '..', '..', '..', '..', 'dsh-codex 桥接', '启动.cmd')];
}

/**
 * 解析 dshm：DSHM_PATH（显式覆盖，必须是可用启动器）→ PATH 中 where 命中的可用项
 * → 同级 dsh-codex 桥接/启动.cmd。返回 null 表示没有可用启动器。
 */
export function findDshm(specDir, options = {}) {
  const env = options.env ?? process.env;
  const usable = options.isUsable ?? isUsableLauncher;
  const explicit = typeof env.DSHM_PATH === 'string' ? env.DSHM_PATH.trim() : '';
  if (explicit) return usable(explicit) ? explicit : null;
  const found = (typeof options.where === 'function' ? options.where() : whereDshm()) || [];
  for (const candidate of found) if (usable(candidate)) return candidate;
  const fallbacks = Array.isArray(options.fallbackPaths) ? options.fallbackPaths : dshmFallbackPaths();
  for (const candidate of fallbacks) if (usable(candidate)) return candidate;
  return null;
}

function main() {
  const { cmd, pos, flags } = parseCli(process.argv.slice(2));
  if (!cmd || pos.length < 1) {
    console.error('用法: node runner.mjs <status|next|mark|check|evidence> <spec.json> [参数...]');
    process.exit(2);
  }
  const specPath = path.resolve(pos[0]);
  const spec = cmd === 'mark' ? null : JSON.parse(fs.readFileSync(specPath, 'utf8'));
  if (cmd === 'evidence') {
    console.log(JSON.stringify(evidenceFor(spec, pos[1], { specPath }), null, 2));
    return;
  }

  if (cmd === 'status') {
    const { counts, placeholders, asmSummary, next } = summarize(spec);
    const totalActive = (spec.parts || []).length - placeholders;
    console.log(`项目: ${spec.project?.name} (${spec.project?.id}) | 更新: ${spec.project?.updatedAt}`);
    console.log(`零件(${totalActive} 实体 + ${placeholders} 占位): ` + VALID_STATUSES.map((s) => `${s}=${counts[s]}`).join(' '));
    console.log(`装配: ${asmSummary || '无'} | 电气: ${(spec.electrical || []).length} 项`);
    if (next.kind === 'part' || next.kind === 'assembly') {
      console.log(`下一项: [${next.preset}] ${next.item.id} ${next.item.label}`);
    } else {
      console.log(`下一项: ${next.reason}`);
    }
    return;
  }

  if (cmd === 'check') {
    const res = checkSpec(spec, { specPath });
    if (res.warnings.length) {
      console.log(`警告 (${res.warnings.length}):`);
      for (const w of res.warnings.slice(0, 10)) console.log(`  - ${w}`);
      if (res.warnings.length > 10) console.log(`  ... 另有 ${res.warnings.length - 10} 条`);
    }
    if (!res.ok) {
      console.error(`失败 (${res.errors.length} 项错误):`);
      for (const e of res.errors) console.error(`  ✗ ${e}`);
      process.exit(1);
    }
    console.log(`检查通过: parts=${(spec.parts || []).length}, assemblies=${(spec.assemblies || []).length}, interfaces=${(spec.interfaces || []).length}`);
    return;
  }

  if (cmd === 'next') {
    const count = typeof flags.count === 'string' ? Number.parseInt(flags.count, 10) : 1;
    if (Number.isInteger(count) && count > 1 && !flags.dispatch) {
      const batch = pickNextTasks(spec, {
        count,
        id: typeof flags.id === 'string' ? flags.id : undefined,
        preset: typeof flags.preset === 'string' ? flags.preset : undefined,
      });
      if (batch.kind === 'done') {
        console.log(`DONE: ${batch.reason}`);
        return;
      }
      if (batch.kind !== 'tasks' || batch.tasks.length === 0) {
        console.error(batch.reason || '无就绪任务');
        process.exit(1);
      }
      const briefs = batch.tasks.map((task) => ({
        id: task.item.id,
        kind: task.kind,
        preset: task.preset,
        brief: buildBrief(spec, task, {
          specPath,
          checklist: typeof flags.checklist === 'string' ? flags.checklist : undefined,
        }),
      }));
      console.log(JSON.stringify({ tasks: briefs, skippedByMutex: batch.skippedByMutex }, null, 2));
      return;
    }

    const task = pickNextTask(spec, {
      id: typeof flags.id === 'string' ? flags.id : undefined,
      preset: typeof flags.preset === 'string' ? flags.preset : undefined,
    });
    if (task.kind === 'done') {
      console.log(`DONE: ${task.reason}`);
      return;
    }
    if (task.kind === 'none' || task.kind === 'blocked') {
      console.error(task.reason);
      process.exit(1);
    }
    const brief = buildBrief(spec, task, {
      specPath,
      checklist: typeof flags.checklist === 'string' ? flags.checklist : undefined,
    });
    if (typeof flags['write-brief'] === 'string') {
      const bp = path.resolve(flags['write-brief']);
      fs.mkdirSync(path.dirname(bp), { recursive: true });
      fs.writeFileSync(bp, `${brief}\n`, 'utf8');
    }
    console.log(brief);

    if (flags.dispatch) {
      const dshm = findDshm(path.dirname(specPath));
      if (!dshm) {
        console.error('未找到可用的 dshm（PATH 包装器需指向存在的脚本；可用 DSHM_PATH 指定启动器），无法自动派遣。');
        process.exit(1);
      }
      const safeId = String(task.item.id || 'task').replace(/[^A-Za-z0-9_-]+/g, '-');
      const briefFile =
        typeof flags['write-brief'] === 'string'
          ? path.resolve(flags['write-brief'])
          : path.join(os.tmpdir(), `brief-${safeId}.md`);
      if (typeof flags['write-brief'] !== 'string') {
        fs.writeFileSync(briefFile, `${brief}\n`, 'utf8');
      }
      const dshmArgs = [
        'run',
        '--preset',
        task.preset,
        '--cwd',
        path.dirname(specPath),
        '--label',
        safeId,
        '--text-file',
        briefFile,
        '--no-wait',
      ];
      if (flags['dry-run']) {
        console.log(`[dry-run] "${dshm}" ${dshmArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
        return;
      }
      const res = spawnSync(dshm, dshmArgs, {
        encoding: 'utf8',
        shell: /\.(cmd|bat)$/i.test(dshm),
      });
      if (res.status !== 0) {
        console.error(res.stderr || res.stdout || `dshm 退出码 ${res.status}`);
        process.exit(res.status || 1);
      }
      console.log(res.stdout.trim());
    }
    return;
  }

  if (cmd === 'mark') {
    const targetId = pos[1];
    const nextStatus = pos[2];
    if (!targetId || !nextStatus) {
      console.error('用法: node runner.mjs mark <spec.json> <id> <status> [--file <path>] [--metrics <json>] [--note <text>]');
      process.exit(2);
    }
    if (flags['metrics-file'] && flags.metrics) throw new Error('请只提供一份回读记录');
    const raw = flags['metrics-file'] ? fs.readFileSync(flags['metrics-file'], 'utf8').replace(/^\uFEFF/, '') : flags.metrics;
    const metrics = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    markSpecFile(specPath, targetId, nextStatus, {
      file: typeof flags.file === 'string' ? flags.file : undefined,
      metrics,
      note: typeof flags.note === 'string' ? flags.note : undefined,
      cascade: flags.cascade === true,
      failureKind: typeof flags['failure-kind'] === 'string' ? flags['failure-kind'] : undefined,
      incrementStrike: flags.strike === true,
    });
    console.log(`已更新 ${targetId} -> ${nextStatus}`);
    return;
  }

  console.error(`未知子命令: ${cmd}`);
  process.exit(2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try { main(); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
