#!/usr/bin/env node
/**
 * 确定性草稿转交接规格脚本：把 .draftboard / current.json 转换为 spec.json，
 * 并支持在已有 spec.json 上做无损增量合并（几何变动自动置 stale）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const STANDARD_RE =
  /螺钉|螺栓|螺母|垫圈|轴承|带轮|同步带|齿轮|锥齿|蜗轮|蜗杆|型材|电机|伺服|步进|联轴器|铰链|搭扣|卡簧|平键|丝杠|导轨|滑块|弹簧|挡圈|接头|角件|M\d+(?:[×xX]\d+)?|6[028]\d{2}|HTD|GB\/T|ISO\s*\d/i;
const PLACEHOLDER_RE = /示意|占位|placeholder|替身|竹管|竹瓣|工件|workpiece/i;
const ELECTRICAL_RE =
  /电机|伺服|步进|传感器|开关|限位|驱动器|电源|急停|继电器|电控箱|控制箱|接线盒|航插|plc|motor|servo|stepper|sensor|switch|limit|driver|psu/i;
const STRUCTURAL_MOUNT_RE =
  /(?:支架|安装座|固定座|安装板|固定板|法兰|法兰板|托架|底座|底板|背板|侧板|盖板|护罩|挡板|转接板|垫板|垫块|压板|夹块|机座|机架|壳体|bracket|mount|flange|plate|holder|frame|cover|guard|housing)(?:[\s_\-]*[A-Za-z0-9#]+)?$/i;
const FACE_WORDS = new Set(['top', 'bottom', 'left', 'right', 'front', 'back', 'center', 'start', 'end']);

export function sanitizeId(value) {
  const cleaned = String(value ?? 'item')
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'item';
}

function numArr(value, len, fill = 0) {
  const arr = Array.isArray(value) ? value.map((v) => Number(v) || 0) : [];
  if (len === undefined) return arr;
  const out = [];
  for (let i = 0; i < len; i += 1) out.push(arr[i] ?? fill);
  return out;
}

export function classifyCategory(part) {
  if (part?.placeholder === true) return 'placeholder';
  const text = `${part?.id ?? ''} ${part?.label ?? ''} ${part?.desc ?? ''} ${part?.shape ?? ''}`;
  if (PLACEHOLDER_RE.test(text)) return 'placeholder';
  if (STANDARD_RE.test(text)) return 'standard';
  return 'custom';
}

export function computeGeomSig(part) {
  const payload = {
    shape: String(part?.shape ?? ''),
    dims_mm: Array.isArray(part?.dims_mm) ? part.dims_mm : numArr(part?.dims ?? part?.extent),
    at_mm: Array.isArray(part?.at_mm) ? part.at_mm : numArr(part?.at, 3, 0),
    rot_deg: Array.isArray(part?.rot_deg) ? part.rot_deg : numArr(part?.rot, 3, 0),
    features: Array.isArray(part?.features) ? part.features : [],
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
}

function extractHostId(obj, partIdSet) {
  if (!obj || typeof obj !== 'object') return null;
  for (const key of ['hostId', 'hostPart', 'host', 'into', 'target']) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  if (typeof obj.on === 'string' && obj.on.trim()) {
    const on = obj.on.trim();
    if (!FACE_WORDS.has(on.toLowerCase()) || partIdSet.has(on)) return on;
  }
  return null;
}

const WORKPIECE_RE = /竹管|竹瓣|工件|workpiece/i;

function isElectricalPart(raw, category) {
  if (raw?.electrical === true) return true;
  if (raw?.electrical === false) return false;
  const primary = `${raw?.label ?? ''} ${raw?.id ?? ''}`.trim();
  if (!primary || WORKPIECE_RE.test(primary) || !ELECTRICAL_RE.test(primary)) return false;
  // 纯机械安装座/支架/法兰（如「电机安装座」「传感器支架」「电机法兰板」）不应进入 electrical[]
  const labelOnly = String(raw?.label ?? '').trim();
  if (labelOnly && STRUCTURAL_MOUNT_RE.test(labelOnly)) return false;
  if (!labelOnly && STRUCTURAL_MOUNT_RE.test(String(raw?.id ?? '').trim())) return false;
  return true;
}

function deriveDims(raw) {
  const direct = numArr(raw?.dims_mm ?? raw?.dims ?? raw?.extent).filter((v) => Number.isFinite(v) && v > 0);
  if (direct.length > 0) return direct;
  const p = raw?.params && typeof raw.params === 'object' ? raw.params : null;
  if (p) {
    if (Array.isArray(p.size) && p.size.length > 0) {
      const sz = numArr(p.size).filter((v) => v > 0);
      if (sz.length > 0) return sz;
    }
    const lx = Number(p.lx ?? p.length ?? p.l ?? p.w ?? p.width ?? 0);
    const ly = Number(p.ly ?? p.depth ?? p.b ?? 0);
    const lz = Number(p.lz ?? p.height ?? p.h ?? p.t ?? p.thickness ?? 0);
    if (lx > 0 && ly > 0 && lz > 0) return [lx, ly, lz];
    const dia = Number(p.od ?? p.dia ?? p.diameter ?? p.d ?? (Number(p.r) > 0 ? Number(p.r) * 2 : 0) ?? 0);
    const len = Number(p.h ?? p.height ?? p.l ?? p.length ?? p.w ?? p.width ?? p.t ?? p.thickness ?? 0);
    if (dia > 0 && len > 0) return [dia, len];
    if (dia > 0) return [dia];
    if (lx > 0 && lz > 0) return [lx, lz];
    if (Number(p.size) > 0) return [Number(p.size), Number(p.size), Number(p.size)];
  }
  if (Array.isArray(raw?.bbox) && raw.bbox.length >= 6) {
    const bb = raw.bbox.map(Number);
    if (bb.every(Number.isFinite)) {
      const span = [Math.abs(bb[3] - bb[0]), Math.abs(bb[4] - bb[1]), Math.abs(bb[5] - bb[2])];
      if (span.some((v) => v > 0)) return span.map((v) => Math.round(v * 1000) / 1000);
    }
  }
  return [];
}

function deriveEnvelope(parts) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let count = 0;
  for (const p of parts) {
    if (p.category === 'placeholder') continue;
    const at = Array.isArray(p.at_mm) ? p.at_mm : [0, 0, 0];
    const d = Array.isArray(p.dims_mm) ? p.dims_mm : [];
    const hx = (d[0] || 0) / 2;
    const hy = (d.length >= 3 ? d[1] : d[0] || 0) / 2;
    const hz = (d.length >= 3 ? d[2] : d.length === 2 ? d[1] : d[0] || 0) / 2;
    if (hx <= 0 && hy <= 0 && hz <= 0) continue;
    count += 1;
    minX = Math.min(minX, (at[0] || 0) - hx);
    maxX = Math.max(maxX, (at[0] || 0) + hx);
    minY = Math.min(minY, (at[1] || 0) - hy);
    maxY = Math.max(maxY, (at[1] || 0) + hy);
    minZ = Math.min(minZ, (at[2] || 0) - hz);
    maxZ = Math.max(maxZ, (at[2] || 0) + hz);
  }
  if (count === 0) return [0, 0, 0];
  const r1 = (v) => Math.round(v * 10) / 10;
  return [r1(maxX - minX), r1(maxY - minY), r1(maxZ - minZ)];
}

function inferElectricalKind(text) {
  if (/电机|伺服|步进|motor|servo|stepper/i.test(text)) return 'motor';
  if (/传感器|sensor/i.test(text)) return 'sensor';
  if (/开关|限位|急停|switch|limit/i.test(text)) return 'switch';
  if (/驱动|控制|电控箱|控制箱|driver|plc/i.test(text)) return 'controller';
  return 'power';
}

function isNonEmpty(val) {
  return val !== undefined && val !== null && val !== '';
}

function defaultVerify(isAsm = false) {
  return isAsm
    ? { reopened: false, components: null, interference_mm3: null, motionChecked: false, checkedAt: null, notes: '' }
    : { reopened: false, volume_mm3: null, bbox_mm: null, bodies: null, interference_mm3: null, checkedAt: null, notes: '' };
}

export function convertDraftToSpec(board, options = {}) {
  const now = options.now || new Date().toISOString();
  const projectName = options.projectName || board?.title || 'Untitled Project';
  const projectId = options.projectId || sanitizeId(projectName);
  const rootDir = options.rootDir || '.';
  const cadDir = (options.cadDir || '20-CAD').replace(/\\/g, '/').replace(/\/+$/g, '');
  const rawParts = Array.isArray(board?.parts) ? board.parts : [];
  const partIdSet = new Set(rawParts.map((p) => String(p?.id ?? '')).filter(Boolean));

  const ifaceMap = new Map();
  const addIface = (a, b, kind, notes = '', critical = false) => {
    if (!a || !b || a === b) return;
    const key = `${a}|${b}|${kind}`;
    if (!ifaceMap.has(key)) {
      ifaceMap.set(key, { id: `IF-${ifaceMap.size + 1}`, a, b, kind, notes, critical });
    }
  };

  for (const link of Array.isArray(board?.links) ? board.links : []) {
    if (!link?.a || !link?.b) continue;
    addIface(String(link.a), String(link.b), String(link.kind || 'link'), String(link.note || ''), Boolean(link.mech));
  }

  const parts = [];
  const electrical = [];

  for (const raw of rawParts) {
    const id = String(raw?.id ?? `part_${parts.length + 1}`);
    const label = String(raw?.label ?? id);
    const desc = String(raw?.desc ?? '');
    const category = classifyCategory(raw);
    const dims_mm = deriveDims(raw);
    const at_mm = numArr(raw?.at, 3, 0);
    const rot_deg = numArr(raw?.rot, 3, 0);
    const features = Array.isArray(raw?.features) ? raw.features : [];
    const deps = new Set();

    for (const relKey of ['mount', 'place', 'insert', 'seat']) {
      const host = extractHostId(raw?.[relKey], partIdSet);
      if (host && host !== id && partIdSet.has(host)) {
        deps.add(host);
        addIface(host, id, relKey, '', relKey === 'mount' || relKey === 'insert');
      }
    }

    const partObj = {
      id,
      label,
      desc,
      role: String(raw?.role ?? ''),
      category,
      shape: String(raw?.shape ?? 'box'),
      dims_mm,
      at_mm,
      rot_deg,
      features,
      material: raw?.material ?? null,
      process: null,
      source: {
        type: category === 'standard' ? 'standard' : category === 'placeholder' ? 'unknown' : 'custom',
        vendor: null,
        model: null,
        ref: null,
        price_cny: null,
      },
      deps: [...deps],
      acceptance: {
        dims_tol_mm: category === 'placeholder' ? null : 0.2,
        volume_mm3: null,
        notes: dims_mm.length ? `dims ${dims_mm.join('x')} mm` : '',
      },
      cad: {
        preset: 'sw-native',
        targetFile: `${cadDir}/parts/${sanitizeId(id)}.SLDPRT`,
        status: 'pending',
        sha256: null,
        geomSig: null,
        verify: defaultVerify(false),
      },
    };
    partObj.cad.geomSig = computeGeomSig(partObj);
    parts.push(partObj);

    const elecText = `${id} ${label}`;
    if (isElectricalPart(raw, category)) {
      electrical.push({
        id: `EL-${electrical.length + 1}`,
        partId: id,
        label,
        kind: inferElectricalKind(elecText),
        rating: '',
        io: '',
        eplanTag: '',
        status: 'pending',
      });
    }
  }

  // Design requirements / decisions from R13d+ boards
  const design = board?.design && typeof board.design === 'object' ? board.design : null;
  const req = design?.requirements || {};
  const taskKind = ['motion', 'locate', 'manual', 'structure'].includes(req.task) ? req.task : 'motion';
  const delivery = ['concept', 'assembly', 'manufacturing'].includes(req.delivery) ? req.delivery : 'concept';

  const metrics = [];
  for (const obs of Array.isArray(req.observables) ? req.observables : []) {
    metrics.push({
      id: String(obs.id || `M-${metrics.length + 1}`),
      text: `${obs.part || ''} ${obs.quantity || 'displacement'}`.trim(),
      target: obs.expect ?? null,
      unit: obs.unit ?? 'mm',
      tolerance: obs.tol ?? null,
      mandatory: true,
    });
  }
  for (const con of Array.isArray(req.constraints) ? req.constraints : []) {
    metrics.push({
      id: String(con.id || `C-${metrics.length + 1}`),
      text: String(con.statement || con.text || con.label || JSON.stringify(con)),
      target: con.value ?? null,
      unit: con.unit ?? null,
      tolerance: null,
      mandatory: true,
    });
  }

  const decisions = (Array.isArray(design?.decisions) ? design.decisions : []).map((d, idx) => ({
    id: String(d.id || `DEC-${idx + 1}`),
    label: String(d.label || d.id || '已认可决定'),
    rev: d.rev ?? board?.rev ?? null,
    locked: d.locked !== false,
    invariants: Array.isArray(d.invariants) ? d.invariants.map(String) : [],
  }));

  const assumptions = [];
  for (const item of Array.isArray(req?.source?.assumed) ? req.source.assumed : []) {
    assumptions.push({
      id: `SUP-${assumptions.length + 1}`,
      item: typeof item === 'string' ? item : String(item.item || JSON.stringify(item)),
      value: item?.value ?? null,
      unit: item?.unit ?? null,
      impact: String(item?.impact || ''),
      verifyMethod: String(item?.verifyMethod || ''),
      status: 'open',
    });
  }

  for (const rel of Array.isArray(design?.relations) ? design.relations : []) {
    if (rel?.a && rel?.b) {
      addIface(String(rel.a), String(rel.b), String(rel.kind || 'relation'), String(rel.note || ''), true);
    }
  }

  const asmParts = parts.filter((p) => p.category !== 'placeholder').map((p) => p.id);
  const assemblies = [
    {
      id: 'ASM-MAIN',
      label: `${projectName} 总装配`,
      preset: 'sw-assembly',
      parts: asmParts,
      mates: [...ifaceMap.values()].map((i) => ({ a: i.a, b: i.b, kind: i.kind })),
      targetFile: `${cadDir}/asm/${projectId}-ASM.SLDASM`,
      status: 'pending',
      sha256: null,
      verify: defaultVerify(true),
    },
  ];

  return {
    schema: 'engineering-spec/1',
    project: {
      id: projectId,
      name: projectName,
      rootDir,
      updatedAt: now,
      sourceBoard: options.sourceBoard || null,
    },
    requirements: {
      summary: String(req.purpose || board?.note || projectName),
      taskKind,
      delivery,
      envelope_mm:
        Array.isArray(req.envelope) && req.envelope.length === 3 && numArr(req.envelope, 3).some((n) => n > 0)
          ? numArr(req.envelope, 3)
          : deriveEnvelope(parts),
      budget_cny: typeof req.budget === 'number' ? req.budget : null,
      metrics,
    },
    assumptions,
    decisions,
    interfaces: [...ifaceMap.values()],
    parts,
    assemblies,
    electrical,
    history: [
      {
        at: now,
        action: 'init',
        target: projectId,
        detail: `Converted from draftboard (${parts.length} parts, rev ${board?.rev ?? '?'})`,
      },
    ],
  };
}

function mergeById(existingList, incomingList, mergeItemFn) {
  const prevMap = new Map((existingList || []).map((x) => [x.id, x]));
  const result = [];
  for (const inc of incomingList || []) {
    const prev = prevMap.get(inc.id);
    result.push(prev ? mergeItemFn(prev, inc) : inc);
  }
  return result;
}

export function mergeSpec(existing, incoming) {
  const now = incoming?.project?.updatedAt || new Date().toISOString();
  const history = Array.isArray(existing?.history) ? [...existing.history] : [];
  const staleTargets = [];

  const prevReq = existing?.requirements || {};
  const incReq = incoming?.requirements || {};
  const mergedMetrics = mergeById(prevReq.metrics, incReq.metrics, (prev, inc) => ({
    ...prev,
    ...inc,
    target: inc.target ?? prev.target,
  }));
  // Keep existing metrics not emitted by draftboard
  const incMetricIds = new Set(mergedMetrics.map((m) => m.id));
  for (const m of prevReq.metrics || []) {
    if (!incMetricIds.has(m.id)) mergedMetrics.push(m);
  }

  const parts = mergeById(existing?.parts, incoming?.parts, (prev, inc) => {
    const prevSig = prev?.cad?.geomSig || computeGeomSig(prev);
    const incSig = inc?.cad?.geomSig || computeGeomSig(inc);
    const geomChanged = prevSig !== incSig;
    const prevStatus = prev?.cad?.status || 'pending';
    let nextCad = {
      ...inc.cad,
      targetFile: prev?.cad?.targetFile || inc.cad.targetFile,
      status: prevStatus,
      sha256: prev?.cad?.sha256 ?? null,
      geomSig: incSig,
      verify: prev?.cad?.verify ? { ...prev.cad.verify } : defaultVerify(false),
    };

    if (geomChanged && (prevStatus === 'built' || prevStatus === 'verified')) {
      nextCad.status = 'stale';
      nextCad.verify.reopened = false;
      staleTargets.push(inc.id);
      history.push({
        at: now,
        action: 'stale',
        target: inc.id,
        detail: `Geometry changed (${prevSig} -> ${incSig}); marked stale`,
      });
    }

    return {
      ...inc,
      material: prev.material ?? inc.material,
      process: prev.process ?? inc.process,
      source: {
        type: prev?.source?.type && prev.source.type !== 'unknown' ? prev.source.type : inc.source.type,
        vendor: prev?.source?.vendor ?? inc.source.vendor,
        model: prev?.source?.model ?? inc.source.model,
        ref: prev?.source?.ref ?? inc.source.ref,
        price_cny: prev?.source?.price_cny ?? inc.source.price_cny,
      },
      acceptance: {
        dims_tol_mm: prev?.acceptance?.dims_tol_mm ?? inc.acceptance.dims_tol_mm,
        volume_mm3: prev?.acceptance?.volume_mm3 ?? inc.acceptance.volume_mm3,
        notes: isNonEmpty(prev?.acceptance?.notes) ? prev.acceptance.notes : inc.acceptance.notes,
      },
      cad: nextCad,
    };
  });

  // 几何变更时，顺带把依赖它们的下游已建/已验零件也级联标为 stale
  const downstreamMap = new Map();
  for (const p of parts) {
    for (const dep of p.deps || []) {
      if (!downstreamMap.has(dep)) downstreamMap.set(dep, new Set());
      downstreamMap.get(dep).add(p.id);
    }
  }
  const partById = new Map(parts.map((p) => [p.id, p]));
  const staleSet = new Set(staleTargets);
  const cascadeQueue = [...staleTargets];
  while (cascadeQueue.length > 0) {
    const cur = cascadeQueue.shift();
    for (const nextId of downstreamMap.get(cur) || []) {
      if (staleSet.has(nextId)) continue;
      const depPart = partById.get(nextId);
      if (!depPart || depPart.category === 'placeholder' || !depPart.cad) continue;
      staleSet.add(nextId);
      cascadeQueue.push(nextId);
      if (depPart.cad.status === 'built' || depPart.cad.status === 'verified') {
        depPart.cad.status = 'stale';
        depPart.cad.verify = {
          ...(depPart.cad.verify || defaultVerify(false)),
          reopened: false,
          notes: `上游 ${cur} 几何变更，同步级联失效`,
        };
        staleTargets.push(nextId);
        history.push({
          at: now,
          action: 'stale',
          target: nextId,
          detail: `Upstream ${cur} geometry changed; cascaded stale`,
        });
      }
    }
  }
  const assemblies = mergeById(existing?.assemblies, incoming?.assemblies, (prev, inc) => {
    const prevStatus = prev?.status || 'pending';
    const memberChanged =
      JSON.stringify(prev.parts || []) !== JSON.stringify(inc.parts || []) ||
      (inc.parts || []).some((id) => staleSet.has(id));
    let status = prevStatus;
    const verify = prev?.verify ? { ...prev.verify } : defaultVerify(true);
    if (memberChanged && (prevStatus === 'built' || prevStatus === 'verified')) {
      status = 'stale';
      verify.reopened = false;
      history.push({
        at: now,
        action: 'stale',
        target: inc.id,
        detail: 'Assembly members or geometry changed; marked stale',
      });
    }
    return {
      ...inc,
      targetFile: prev.targetFile || inc.targetFile,
      status,
      sha256: prev.sha256 ?? null,
      verify,
    };
  });

  // Preserve custom assumptions & decisions
  const assumptions = [...(existing?.assumptions || [])];
  const existingAssumpItems = new Set(assumptions.map((a) => a.item));
  for (const a of incoming?.assumptions || []) {
    if (!existingAssumpItems.has(a.item)) assumptions.push(a);
  }

  const decisions = mergeById(existing?.decisions, incoming?.decisions, (prev, inc) => ({
    ...prev,
    ...inc,
    locked: prev.locked || inc.locked,
  }));
  const decIds = new Set(decisions.map((d) => d.id));
  for (const d of existing?.decisions || []) {
    if (!decIds.has(d.id)) decisions.push(d);
  }

  const prevElecByPart = new Map((existing?.electrical || []).map((e) => [e.partId, e]));
  const electrical = (incoming?.electrical || []).map((inc) => {
    const prev = prevElecByPart.get(inc.partId);
    if (!prev) return inc;
    return {
      ...inc,
      id: prev.id || inc.id,
      rating: isNonEmpty(prev.rating) ? prev.rating : inc.rating,
      io: isNonEmpty(prev.io) ? prev.io : inc.io,
      eplanTag: isNonEmpty(prev.eplanTag) ? prev.eplanTag : inc.eplanTag,
      status: prev.status || inc.status,
    };
  });

  const prevIfaceMap = new Map(
    (existing?.interfaces || []).map((i) => [`${i.a}|${i.b}|${i.kind}`, i]),
  );
  const interfaces = (incoming?.interfaces || []).map((inc) => {
    const prev = prevIfaceMap.get(`${inc.a}|${inc.b}|${inc.kind}`);
    return prev
      ? { ...inc, id: prev.id, notes: isNonEmpty(prev.notes) ? prev.notes : inc.notes, critical: prev.critical || inc.critical }
      : inc;
  });

  history.push({
    at: now,
    action: 'sync',
    target: existing?.project?.id || incoming.project.id,
    detail: `Merged draftboard (${parts.length} parts, ${staleTargets.length} marked stale)`,
  });

  return {
    schema: 'engineering-spec/1',
    project: {
      ...existing?.project,
      ...incoming.project,
      id: existing?.project?.id || incoming.project.id,
      rootDir: existing?.project?.rootDir && existing.project.rootDir !== '.' ? existing.project.rootDir : incoming.project.rootDir,
    },
    requirements: {
      ...prevReq,
      ...incReq,
      summary: isNonEmpty(prevReq.summary) && (!isNonEmpty(incReq.summary) || incReq.summary === incoming.project.name)
        ? prevReq.summary
        : incReq.summary,
      envelope_mm: (prevReq.envelope_mm || []).some((n) => n !== 0) ? prevReq.envelope_mm : incReq.envelope_mm,
      budget_cny: prevReq.budget_cny ?? incReq.budget_cny,
      metrics: mergedMetrics,
    },
    assumptions,
    decisions,
    interfaces,
    parts,
    assemblies,
    electrical,
    history,
  };
}

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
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
  return { pos, flags };
}

function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  if (pos.length < 2) {
    console.error('用法: node 工作流本体\\工具\\draft2spec.mjs <boardPath> <outSpecPath> [--project <name>] [--cad-dir <relDir>]');
    process.exit(2);
  }
  const boardPath = path.resolve(pos[0]);
  const outPath = path.resolve(pos[1]);
  const board = JSON.parse(fs.readFileSync(boardPath, 'utf8'));
  const incoming = convertDraftToSpec(board, {
    projectName: typeof flags.project === 'string' ? flags.project : undefined,
    cadDir: typeof flags['cad-dir'] === 'string' ? flags['cad-dir'] : '20-CAD',
    rootDir: path.dirname(outPath),
    sourceBoard: boardPath,
  });

  let finalSpec = incoming;
  const existed = fs.existsSync(outPath);
  if (existed) {
    const existing = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    finalSpec = mergeSpec(existing, incoming);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(finalSpec, null, 2)}\n`, 'utf8');

  const counts = {};
  for (const p of finalSpec.parts) counts[p.cad.status] = (counts[p.cad.status] || 0) + 1;
  console.log(
    `${existed ? '已增量合并' : '已生成'} ${outPath} | 零件 ${finalSpec.parts.length} | 装配 ${finalSpec.assemblies.length} | 电气 ${finalSpec.electrical.length} | 状态 ${JSON.stringify(counts)}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
