import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { convertDraftToSpec, mergeSpec } from './draft2spec.mjs';
import { buildBrief, buildTaskSlice, cascadeStale, checkSpec, markItem, pickNextTask, pickNextTasks } from './runner.mjs';

const REAL_REV71 = 'C:\\Users\\mota\\Desktop\\工程自动化\\工作文件夹\\竹序\\R10\\drafts\\竹管四刀分瓣机-·-现定版-rev71.draftboard';

test('convertDraftToSpec parses real rev71 draftboard and passes checkSpec', () => {
  const board = JSON.parse(fs.readFileSync(REAL_REV71, 'utf8'));
  const spec = convertDraftToSpec(board, { sourceBoard: REAL_REV71, rootDir: 'R10' });

  assert.equal(spec.schema, 'engineering-spec/1');
  assert.equal(spec.parts.length, board.parts.length);
  assert.ok(spec.parts.some((p) => p.category === 'standard'), 'should classify standard parts');
  assert.ok(spec.parts.some((p) => p.category === 'custom'), 'should classify custom parts');
  assert.ok(spec.parts.some((p) => p.category === 'placeholder'), 'should classify bamboo workpieces as placeholder');
  assert.ok(spec.interfaces.length >= 1, 'should extract links into interfaces');
  assert.ok(spec.electrical.length >= 1, 'should extract motors into electrical list');
  assert.equal(spec.assemblies.length, 1);

  const checked = checkSpec(spec);
  assert.equal(checked.ok, true, `unexpected errors: ${checked.errors.join('; ')}`);
});

test('convertDraftToSpec extracts R13d design fields, mount/place/insert deps, and features', () => {
  const board = {
    rev: 12,
    title: '加工盒子原型',
    parts: [
      { id: 'base', label: '底座板', shape: 'box', dims: [200, 150, 12], at: [0, 0, 6], rot: [0, 0, 0], features: [{ kind: 'bore', dia: 6.6 }] },
      { id: 'block', label: '导向块', shape: 'box', dims: [60, 40, 30], at: [0, 0, 27], rot: [0, 0, 0], place: { on: 'top', hostId: 'base' } },
      { id: 'shaft', label: '传动轴', shape: 'cylinder', dims: [15, 120], at: [0, 0, 27], rot: [0, 90, 0], insert: { hostPart: 'block', feature: 'f0' } },
      { id: 'bearing', label: '深沟球轴承 6202', shape: 'bearing', dims: [35, 15, 11], at: [30, 0, 27], rot: [0, 90, 0], mount: { on: 'shaft', hostId: 'shaft' } },
      { id: 'bamboo', label: '竹片示意', shape: 'box', dims: [300, 20, 4], at: [0, 0, 45], rot: [0, 0, 0] },
    ],
    links: [{ a: 'base', b: 'block', kind: 'bolt', mech: true }],
    design: {
      schema: 'draft-design/1',
      requirements: {
        task: 'motion',
        delivery: 'assembly',
        purpose: '竹片定厚修边',
        observables: [{ id: 'obs-1', part: 'bamboo', quantity: 'displacement', expect: 100, unit: 'mm', tol: 1 }],
        source: { assumed: [{ item: '进料摩擦力', value: 40, unit: 'N', impact: '压轮弹簧选型', verifyMethod: '测力计拉拔' }] },
      },
      decisions: [{ id: 'dec-1', label: '双压轮导向布局', locked: true, invariants: ['part:block@at'] }],
    },
  };

  const spec = convertDraftToSpec(board);
  assert.equal(spec.requirements.taskKind, 'motion');
  assert.equal(spec.requirements.delivery, 'assembly');
  assert.equal(spec.decisions.length, 1);
  assert.equal(spec.decisions[0].locked, true);
  assert.equal(spec.assumptions.length, 1);

  const block = spec.parts.find((p) => p.id === 'block');
  const shaft = spec.parts.find((p) => p.id === 'shaft');
  const bearing = spec.parts.find((p) => p.id === 'bearing');
  assert.deepEqual(block.deps, ['base']);
  assert.deepEqual(shaft.deps, ['block']);
  assert.deepEqual(bearing.deps, ['shaft']);
  assert.equal(bearing.category, 'standard');
  assert.equal(spec.parts.find((p) => p.id === 'bamboo').category, 'placeholder');
  assert.equal(block.features.length, 0);
  assert.equal(spec.parts.find((p) => p.id === 'base').features.length, 1);
});

test('mergeSpec preserves verified state and marks geometry-changed parts and assemblies stale', () => {
  const boardV1 = {
    rev: 1,
    title: '测试机构',
    parts: [
      { id: 'p1', label: '机架底板', shape: 'box', dims: [100, 100, 10], at: [0, 0, 5], rot: [0, 0, 0] },
      { id: 'p2', label: '固定支架', shape: 'box', dims: [40, 40, 50], at: [0, 0, 35], rot: [0, 0, 0], place: { hostId: 'p1' } },
    ],
    links: [],
  };
  const spec1 = convertDraftToSpec(boardV1);
  spec1.parts[0].material = '6061-T6';
  spec1.parts[0].source.vendor = '本地机加';
  markItem(spec1, 'p1', 'verified', { metrics: { reopened: true, interference_mm3: 0, volume_mm3: 100000 } });
  markItem(spec1, 'p2', 'verified', { metrics: { reopened: true, interference_mm3: 0, volume_mm3: 80000 } });
  markItem(spec1, 'ASM-MAIN', 'verified', { metrics: { reopened: true, interference_mm3: 0, components: 2 } });

  const boardV2 = structuredClone(boardV1);
  boardV2.rev = 2;
  boardV2.parts[1].dims = [45, 40, 50]; // p2 changed, p1 unchanged

  const merged = mergeSpec(spec1, convertDraftToSpec(boardV2));
  const p1 = merged.parts.find((p) => p.id === 'p1');
  const p2 = merged.parts.find((p) => p.id === 'p2');
  const asm = merged.assemblies.find((a) => a.id === 'ASM-MAIN');

  assert.equal(p1.cad.status, 'verified');
  assert.equal(p1.material, '6061-T6');
  assert.equal(p1.source.vendor, '本地机加');
  assert.equal(p2.cad.status, 'stale');
  assert.equal(p2.cad.verify.reopened, false);
  assert.equal(asm.status, 'stale');
});

test('pickNextTask follows dependency order, builds <=500 char brief, and markItem enforces reopened guard + sha256', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-auto-test-'));
  try {
    const board = {
      rev: 1,
      title: '依赖顺序测试',
      parts: [
        { id: 'child', label: '从动支架', shape: 'box', dims: [30, 30, 30], at: [0, 0, 25], rot: [0, 0, 0], place: { hostId: 'base' } },
        { id: 'base', label: '基准底座', shape: 'box', dims: [120, 80, 10], at: [0, 0, 5], rot: [0, 0, 0] },
      ],
      links: [],
    };
    const spec = convertDraftToSpec(board, { rootDir: tmpDir });

    // Must pick base before child because child depends on base
    const t1 = pickNextTask(spec);
    assert.equal(t1.kind, 'part');
    assert.equal(t1.item.id, 'base');

    const brief = buildBrief(spec, t1, {
      specPath: path.join(tmpDir, 'spec.json'),
      checklist: '03-零件与装拆.md',
    });
    assert.ok(brief.length <= 500, `brief too long: ${brief.length}`);
    assert.match(brief, /sw-native/);
    assert.match(brief, /base/);

    // Guard rejects verified without reopened: true
    assert.throws(() => markItem(spec, 'base', 'verified', { metrics: { volume_mm3: 96000 } }), /reopened/);

    const dummyCad = path.join(tmpDir, 'base.SLDPRT');
    fs.writeFileSync(dummyCad, 'dummy-solidworks-part-content');
    markItem(spec, 'base', 'verified', { file: dummyCad, metrics: { reopened: true, interference_mm3: 0 } });
    assert.equal(spec.parts.find((p) => p.id === 'base').cad.sha256.length, 12);

    // Now child is unblocked
    const t2 = pickNextTask(spec);
    assert.equal(t2.kind, 'part');
    assert.equal(t2.item.id, 'child');

    markItem(spec, 'child', 'verified', { metrics: { reopened: true, interference_mm3: 0 } });

    // Now assembly is picked
    const t3 = pickNextTask(spec);
    assert.equal(t3.kind, 'assembly');
    assert.equal(t3.item.id, 'ASM-MAIN');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('checkSpec catches dangling interfaces, interference on verified parts, and duplicate ids', () => {
  const board = {
    rev: 1,
    title: '异常拦截测试',
    parts: [
      { id: 'p1', label: '底座', shape: 'box', dims: [100, 100, 10], at: [0, 0, 5], rot: [0, 0, 0] },
      { id: 'p1', label: '重复ID', shape: 'box', dims: [50, 50, 10], at: [0, 0, 15], rot: [0, 0, 0] },
    ],
    links: [{ a: 'p1', b: 'missing_part', kind: 'bolt' }],
  };
  const spec = convertDraftToSpec(board);
  spec.parts[0].cad.status = 'verified';
  spec.parts[0].cad.verify.reopened = true;
  spec.parts[0].cad.verify.interference_mm3 = 12.5;

  const res = checkSpec(spec);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.includes('重复')));
  assert.ok(res.errors.some((e) => e.includes('missing_part')));
  assert.ok(res.errors.some((e) => e.includes('12.5')));
});

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('runner next --dispatch --dry-run emits valid dshm run command', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-auto-dry-'));
  try {
    const specPath = path.join(tmpDir, 'spec.json');
    const board = {
      rev: 1,
      title: '干跑调度测试',
      parts: [{ id: 'p1', label: '底座', shape: 'box', dims: [100, 100, 10], at: [0, 0, 5], rot: [0, 0, 0] }],
    };
    fs.writeFileSync(specPath, JSON.stringify(convertDraftToSpec(board, { rootDir: tmpDir }), null, 2));
    const runnerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runner.mjs');
    const out = spawnSync(process.execPath, [runnerPath, 'next', specPath, '--dispatch', '--dry-run'], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /run --preset sw-native/);
    assert.match(out.stdout, /--text-file/);
    assert.match(out.stdout, /--no-wait/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cascadeStale propagates stale downstream, pickNextTasks enforces mutex, and markItem tracks strikes', () => {
  const board = {
    rev: 1,
    title: '级联与互斥测试',
    parts: [
      { id: 'base', label: '基准座', shape: 'box', dims: [100, 100, 10], at: [0, 0, 5], rot: [0, 0, 0] },
      { id: 'mid', label: '中间架', shape: 'box', dims: [50, 50, 20], at: [0, 0, 20], rot: [0, 0, 0], place: { hostId: 'base' } },
      { id: 'top', label: '顶盖', shape: 'box', dims: [40, 40, 10], at: [0, 0, 35], rot: [0, 0, 0], place: { hostId: 'mid' } },
      { id: 'side', label: '独立侧板', shape: 'box', dims: [20, 80, 10], at: [60, 0, 20], rot: [0, 0, 0] },
    ],
    links: [],
  };
  const spec = convertDraftToSpec(board);
  spec.parts.find((p) => p.id === 'side').cad.preset = 'freecad-draft';

  // Both base (sw-native) and side (freecad-draft) are independent; two sw-native parts must mutex
  const batch = pickNextTasks(spec, { count: 4 });
  assert.equal(batch.kind, 'tasks');
  assert.equal(batch.tasks.length, 2);
  assert.deepEqual(batch.tasks.map((t) => t.item.id), ['base', 'side']);

  // Mark all verified then stale base -> mid, top, ASM-MAIN cascade stale; side stays verified
  for (const pid of ['base', 'mid', 'top', 'side']) {
    markItem(spec, pid, 'verified', { metrics: { reopened: true, interference_mm3: 0 } });
  }
  markItem(spec, 'ASM-MAIN', 'verified', { metrics: { reopened: true, interference_mm3: 0 } });

  markItem(spec, 'base', 'stale', { note: '尺寸修改' });
  assert.equal(spec.parts.find((p) => p.id === 'mid').cad.status, 'stale');
  assert.equal(spec.parts.find((p) => p.id === 'mid').cad.verify.reopened, false);
  assert.equal(spec.parts.find((p) => p.id === 'top').cad.status, 'stale');
  assert.equal(spec.parts.find((p) => p.id === 'side').cad.status, 'verified');
  assert.equal(spec.assemblies[0].status, 'stale');

  // Infra failure does not increment strikes; quality failure increments strikes; verified resets strikes
  markItem(spec, 'base', 'blocked', { failureKind: 'infra', note: '429' });
  assert.equal(spec.parts.find((p) => p.id === 'base').cad.strikes ?? 0, 0);
  markItem(spec, 'base', 'blocked', { failureKind: 'quality', note: '未重开' });
  assert.equal(spec.parts.find((p) => p.id === 'base').cad.strikes, 1);
  markItem(spec, 'base', 'verified', { metrics: { reopened: true, interference_mm3: 0 } });
  assert.equal(spec.parts.find((p) => p.id === 'base').cad.strikes, 0);
});

test('draft2spec handles statement constraints, pure electrical filtering, derived dims/envelope, merge cascade, and SW task slices', () => {
  const board = {
    rev: 5,
    title: '端到端链路测试机',
    parts: [
      { id: 'base', label: '电机安装座', desc: '用来固定主驱动电机', shape: 'box', params: { lx: 200, ly: 120, lz: 15 }, at: [0, 0, 7.5], rot: [0, 0, 0] },
      { id: 'sensor_brkt', label: '光电传感器支架', shape: 'box', dims: [30, 20, 40], at: [80, 0, 35], rot: [0, 0, 0], place: { hostId: 'base' } },
      { id: 'm1', label: '主驱动步进电机 57BYG', shape: 'cylinder', params: { od: 57, h: 76 }, at: [-50, 0, 53], rot: [0, 0, 0], mount: { hostId: 'base' } },
      { id: 'sw1', label: '安全门联锁开关', shape: 'box', dims: [24, 24, 50], at: [80, 40, 40], rot: [0, 0, 0], mount: { hostId: 'sensor_brkt' } },
      { id: 'box_e', label: '电控箱', shape: 'box', dims: [160, 120, 80], at: [-120, 0, 55], rot: [0, 0, 0] },
    ],
    links: [{ a: 'base', b: 'm1', kind: 'bolt', mech: true }],
    design: {
      schema: 'draft-design/1',
      requirements: {
        task: 'motion',
        delivery: 'assembly',
        purpose: '验证草稿到SW全链路',
        constraints: [
          { id: 'c1', statement: '所有零件 Z_min >= 0', from: 'user' },
          { id: 'c2', text: '旧字段兼容', from: 'model' },
        ],
      },
    },
  };

  const spec = convertDraftToSpec(board, { rootDir: 'C:\\proj' });
  const checked = checkSpec(spec);
  assert.equal(checked.ok, true, `unexpected errors: ${checked.errors.join('; ')}`);

  // constraints must read .statement without JSON.stringify fallback
  assert.equal(spec.requirements.metrics[0].text, '所有零件 Z_min >= 0');
  assert.equal(spec.requirements.metrics[1].text, '旧字段兼容');

  // dims derived from params
  assert.deepEqual(spec.parts.find((p) => p.id === 'base').dims_mm, [200, 120, 15]);
  assert.deepEqual(spec.parts.find((p) => p.id === 'm1').dims_mm, [57, 76]);

  // envelope derived from parts AABB (non-zero)
  assert.ok(spec.requirements.envelope_mm.every((v) => v > 0), `envelope=${JSON.stringify(spec.requirements.envelope_mm)}`);

  // electrical[] must exclude structural mounts (base, sensor_brkt) and keep true electrical items (m1, sw1, box_e)
  assert.deepEqual(
    spec.electrical.map((e) => e.partId).sort(),
    ['box_e', 'm1', 'sw1'],
  );

  // buildTaskSlice for part & assembly
  const tPart = pickNextTask(spec, { id: 'm1' });
  const pSlice = buildTaskSlice(spec, tPart, { specPath: 'C:\\proj\\spec.json' });
  assert.equal(pSlice.kind, 'part');
  assert.deepEqual(pSlice.dims_mm, [57, 76]);
  assert.ok(pSlice.targetFile.endsWith('m1.SLDPRT'));
  assert.equal(pSlice.interfaces.length, 2); // link + mount

  const tAsm = pickNextTask(spec, { id: 'ASM-MAIN' });
  const aSlice = buildTaskSlice(spec, tAsm, { specPath: 'C:\\proj\\spec.json' });
  assert.equal(aSlice.kind, 'assembly');
  assert.equal(aSlice.components.length, 5);
  assert.ok(aSlice.components.every((c) => c.path.endsWith('.SLDPRT')));

  // mergeSpec cascades stale downstream (base -> sensor_brkt -> sw1 & m1 & ASM-MAIN)
  for (const p of spec.parts) markItem(spec, p.id, 'verified', { metrics: { reopened: true, interference_mm3: 0 } });
  markItem(spec, 'ASM-MAIN', 'verified', { metrics: { reopened: true, interference_mm3: 0 } });
  const boardV2 = structuredClone(board);
  boardV2.parts[0].params.lz = 20;
  const merged = mergeSpec(spec, convertDraftToSpec(boardV2, { rootDir: 'C:\\proj' }));
  assert.equal(merged.parts.find((p) => p.id === 'base').cad.status, 'stale');
  assert.equal(merged.parts.find((p) => p.id === 'sensor_brkt').cad.status, 'stale');
  assert.equal(merged.parts.find((p) => p.id === 'sw1').cad.status, 'stale');
  assert.equal(merged.parts.find((p) => p.id === 'm1').cad.status, 'stale');
  assert.equal(merged.parts.find((p) => p.id === 'box_e').cad.status, 'verified');
  assert.equal(merged.assemblies[0].status, 'stale');
});
