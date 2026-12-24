// F3/F5 regressions: mandatory metric contracts, draft/spec merge invariants, and rev rollback.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { convertDraftToSpec, syncDraft } from '../src/shared/workflow/draft2spec.mjs';
import { checkSpec, markItem } from '../src/shared/workflow/runner.mjs';
import { sandbox, sample, markSample } from '../src/shared/workflow/test-fixture.mjs';

const box = (id = 'part') => ({ id, label: '底板', shape: 'box', dims: [10, 20, 30], at: [0, 0, 0], rot: [0, 0, 0] });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const draftBoard = (rev, requirements) => ({
  rev, title: 'workflow-hardening', parts: [box()],
  design: { requirements: { task: 'motion', delivery: 'assembly', ...requirements } },
});

function assemblyWithTravel(spec, travel) {
  markSample(spec, 'part');
  const { file, metrics } = sample(spec, 'ASM-MAIN');
  metrics.travel = travel;
  return { file, metrics };
}

test('F6: schema and docs describe 2.0.0 fileStamp evidence and 1.x migration, not legacy hash requirements', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const schemaText = fs.readFileSync(path.join(root, 'src/shared/workflow/spec.schema.json'), 'utf8');
  const schema = JSON.parse(schemaText);
  const json = JSON.stringify(schema);
  assert.match(schema.title, /2\.0\.0/);
  for (const field of ['fileStamp', 'geomKey', 'evidenceVersion']) assert.ok(json.includes(`"${field}"`), `schema must describe ${field}`);
  assert.doesNotMatch(json, /artifactHash|geomSig|sha256|sourceHash/, '2.0 schema must not require legacy hash fields');
  const verifiedPart = schema.properties.parts.items.properties.cad.allOf[0].then;
  assert.deepEqual(verifiedPart.required, ['fileStamp', 'verify']);
  const verifiedAsm = schema.properties.assemblies.items.allOf[0].then;
  assert.deepEqual(verifiedAsm.required, ['fileStamp', 'verify']);
  for (const field of ['designRevision', 'batchId', 'capturedAt', 'checkedAt', 'reopened', 'interference_mm3']) {
    assert.ok(json.includes(`"${field}"`), `2.0 verify evidence must describe ${field}`);
  }

  const guide = fs.readFileSync(path.join(root, 'src/shared/workflow/验收与状态.md'), 'utf8');
  assert.match(guide, /fileStamp/);
  assert.match(guide, /1\.x 规格迁移到 2\.0\.0/);
  assert.doesNotMatch(guide, /工作流本体/, 'old 1.x workflow paths must be updated');
  assert.doesNotMatch(guide, /取得 `artifactHash`/, 'evidence no longer produces artifactHash');
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /npm ci/);
  assert.match(readme, /1\.x 旧规格.*不会自动迁移/);
});

test('F3: mandatory N metrics and missing targets fail closed; supported mm travel is enforced', t => {
  const root = sandbox(t);

  // N is not a machine-checkable travel unit in this 2.0 contract, even if actual matches.
  for (const actual of [0, 10]) {
    const spec = convertDraftToSpec(draftBoard(1, {
      observables: [{ id: 'M1', part: 'part', quantity: 'force', expect: 10, unit: 'N', tol: 1 }],
    }), { rootDir: root });
    assert.equal(spec.requirements.metrics[0].mandatory, true);
    const pre = checkSpec(spec);
    assert.equal(pre.ok, false, 'N mandatory must not pass checkSpec silently');
    assert.ok(pre.errors.some(e => /单位 "N"/.test(e)), pre.errors.join(' | '));
    const { file, metrics } = assemblyWithTravel(spec, [{ id: 'M1', actual, unit: 'N' }]);
    assert.throws(() => markItem(spec, 'ASM-MAIN', 'verified', { file, metrics }), /无法自动验收|缺测或超差/);
  }

  // Missing target on a mandatory observable (still mandatory:true) also fails closed.
  {
    const spec = convertDraftToSpec(draftBoard(1, {
      observables: [{ id: 'M2', part: 'part', quantity: 'displacement', unit: 'mm', tol: 1 }],
    }), { rootDir: root });
    assert.equal(spec.requirements.metrics[0].mandatory, true);
    assert.equal(spec.requirements.metrics[0].target, null);
    const pre = checkSpec(spec);
    assert.equal(pre.ok, false);
    assert.ok(pre.errors.some(e => /缺少有限数字 target/.test(e)), pre.errors.join(' | '));
    const { file, metrics } = assemblyWithTravel(spec, [{ id: 'M2', actual: 0, unit: 'mm' }]);
    assert.throws(() => markItem(spec, 'ASM-MAIN', 'verified', { file, metrics }), /target/);
  }

  // Normal mm: under-tolerance fails, exact reading closes the metric and clears its warning.
  {
    const spec = convertDraftToSpec(draftBoard(1, {
      observables: [{ id: 'M3', part: 'part', quantity: 'displacement', expect: 10, unit: 'mm', tol: 1 }],
    }), { rootDir: root });
    const pre = checkSpec(spec);
    assert.equal(pre.ok, true, pre.errors.join(' | '));
    assert.ok(pre.warnings.some(w => /M3/.test(w)));
    const bad = assemblyWithTravel(spec, [{ id: 'M3', actual: 0, unit: 'mm' }]);
    assert.throws(() => markItem(spec, 'ASM-MAIN', 'verified', bad), /缺测或超差 M3/);

    const good = assemblyWithTravel(spec, [{ id: 'M3', actual: 10, unit: 'mm' }]);
    markItem(spec, 'ASM-MAIN', 'verified', good);
    const post = checkSpec(spec);
    assert.equal(post.ok, true, post.errors.join(' | '));
    assert.equal(post.warnings.some(w => /M3/.test(w)), false, 'a measured mandatory metric must clear its own warning');
  }
});

test('F3: one verified assembly cannot clear warnings for a mandatory metric it did not measure', t => {
  const root = sandbox(t);
  const spec = convertDraftToSpec(draftBoard(1, {
    observables: [
      { id: 'M1', part: 'part', quantity: 'displacement', expect: 10, unit: 'mm', tol: 1 },
      { id: 'M2', part: 'part', quantity: 'displacement', expect: 20, unit: 'mm', tol: 1 },
    ],
  }), { rootDir: root });
  const { file, metrics } = assemblyWithTravel(spec, [
    { id: 'M1', actual: 10, unit: 'mm' },
    { id: 'M2', actual: 20, unit: 'mm' },
  ]);
  markItem(spec, 'ASM-MAIN', 'verified', { file, metrics });
  assert.equal(checkSpec(spec).ok, true);

  // Simulate a forged/legacy "verified" assembly whose evidence only covers M1.
  const asm = spec.assemblies.find(a => a.id === 'ASM-MAIN');
  asm.verify.travel = [{ id: 'M1', actual: 10, unit: 'mm' }];
  const res = checkSpec(spec);
  assert.equal(res.ok, false, 'missing M2 travel evidence must be an error');
  assert.ok(res.warnings.some(w => /M2/.test(w)), 'M2 must keep its warning despite a verified assembly existing');
  assert.equal(res.warnings.some(w => /M1/.test(w)), false, 'M1 is still measured and should not be warned');
});

test('F3: prose constraints are not mandatory; only measurable constraints become mandatory', t => {
  const spec = convertDraftToSpec(draftBoard(1, {
    observables: [{ id: 'OBS', part: 'part', quantity: 'displacement', expect: 30, unit: 'mm', tol: 0.2 }],
    constraints: [
      { id: 'C1', statement: '所有零件 Z_min >= 0', from: 'user' },
      { id: 'C2', text: '旧字段兼容', from: 'model' },
      { id: 'C3', statement: '主轴轴向间隙', value: 0.05, unit: 'mm', tol: 0.02 },
    ],
  }), { rootDir: sandbox(t) });
  const byId = Object.fromEntries(spec.requirements.metrics.map(m => [m.id, m]));
  assert.equal(byId.OBS.mandatory, true);
  assert.equal(byId.C1.mandatory, false);
  assert.equal(byId.C2.mandatory, false);
  assert.equal(byId.C3.mandatory, true);
  assert.equal(byId.C3.target, 0.05);
  assert.equal(byId.C3.tolerance, 0.02);
  // Only the two measurable items warn; prose constraints must not create fake warnings/errors.
  const checked = checkSpec(spec);
  assert.equal(checked.ok, true, checked.errors.join(' | '));
  assert.equal(checked.warnings.length, 2);
  assert.ok(checked.warnings.every(w => /OBS|C3/.test(w)));
});

test('F5: syncDraft updates assumption draft fields and preserves id/manual status', t => {
  const dir = sandbox(t);
  const boardPath = path.join(dir, 'board.draftboard');
  const specPath = path.join(dir, 'spec.json');
  const assumed = (value, impact, verifyMethod) => [{ item: '进料摩擦力', value, unit: 'N', impact, verifyMethod }];
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(1, { source: { assumed: assumed(40, '选型', '测力计') } })));
  syncDraft(boardPath, specPath);
  const first = read(specPath);
  assert.equal(first.assumptions[0].id, 'SUP-1');

  first.assumptions[0].status = 'confirmed';
  first.assumptions[0].confirmedBy = 'lead-manual';
  fs.writeFileSync(specPath, JSON.stringify(first, null, 2));

  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(2, { source: { assumed: assumed(55, '选型-新', '弹簧秤') } })));
  const { spec, changed } = syncDraft(boardPath, specPath);
  assert.equal(changed, true);
  assert.equal(spec.assumptions.length, 1);
  assert.equal(spec.assumptions[0].id, 'SUP-1');
  assert.equal(spec.assumptions[0].value, 55);
  assert.equal(spec.assumptions[0].impact, '选型-新');
  assert.equal(spec.assumptions[0].verifyMethod, '弹簧秤');
  assert.equal(spec.assumptions[0].status, 'confirmed', 'manual status must not be reset by an incoming draft edit');
  assert.equal(spec.assumptions[0].confirmedBy, 'lead-manual', 'unknown manual fields must survive');
});

test('F5: assumptions removed from the draft are deleted through the dry-run/review gate', t => {
  const dir = sandbox(t);
  const boardPath = path.join(dir, 'board.draftboard');
  const specPath = path.join(dir, 'spec.json');
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(1, {
    source: { assumed: [{ item: '保留假设', value: 1 }, { item: '待删假设', value: 2 }] },
  })));
  syncDraft(boardPath, specPath);
  const first = read(specPath);
  assert.deepEqual(first.assumptions.map(a => [a.id, a.item]), [['SUP-1', '保留假设'], ['SUP-2', '待删假设']]);
  const before = fs.readFileSync(specPath);

  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(2, { source: { assumed: [{ item: '保留假设', value: 3 }] } })));
  assert.throws(() => syncDraft(boardPath, specPath), /删除/);
  assert.deepEqual(fs.readFileSync(specPath), before, 'unreviewed removal must not touch disk');
  const preview = syncDraft(boardPath, specPath, { dryRun: true });
  assert.deepEqual(preview.removed.assumptions, ['SUP-2']);
  syncDraft(boardPath, specPath, { review: preview.review });
  const after = read(specPath);
  assert.deepEqual(after.assumptions.map(a => [a.id, a.item, a.value]), [['SUP-1', '保留假设', 3]]);
});

test('F5: duplicate assumption items no longer crash repeated syncs and last value wins', t => {
  const dir = sandbox(t);
  const boardPath = path.join(dir, 'board.draftboard');
  const specPath = path.join(dir, 'spec.json');
  const assumed = (v1, v2) => [{ item: '同一假设', value: v1 }, { item: '同一假设', value: v2 }];
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(1, { source: { assumed: assumed(1, 2) } })));

  const first = syncDraft(boardPath, specPath);
  assert.equal(first.spec.assumptions.length, 1, 'duplicate draft items collapse to one stable row');
  assert.deepEqual([first.spec.assumptions[0].id, first.spec.assumptions[0].value], ['SUP-1', 2]);
  const preview = syncDraft(boardPath, specPath, { dryRun: true });
  assert.equal(preview.changed, false, 'the second sync must be stable, not throw');
  assert.equal(syncDraft(boardPath, specPath).changed, false);

  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(2, { source: { assumed: assumed(3, 4) } })));
  const updated = syncDraft(boardPath, specPath);
  assert.equal(updated.spec.assumptions.length, 1);
  assert.deepEqual([updated.spec.assumptions[0].id, updated.spec.assumptions[0].value], ['SUP-1', 4]);
});

test('F5: rev rollback is rejected for missing/string values and legacy string sourceRev', t => {
  const dir = sandbox(t);
  const boardPath = path.join(dir, 'board.draftboard');
  const specPath = path.join(dir, 'spec.json');
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(1, {})));
  syncDraft(boardPath, specPath);
  assert.equal(read(specPath).project.sourceRev, 1);

  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(2, {})));
  syncDraft(boardPath, specPath);
  assert.equal(read(specPath).project.sourceRev, 2);
  const before = fs.readFileSync(specPath);

  for (const rev of [undefined, null, 0, 1]) {
    const board = draftBoard(undefined, {});
    if (rev !== undefined) board.rev = rev;
    fs.writeFileSync(boardPath, JSON.stringify(board));
    assert.throws(() => syncDraft(boardPath, specPath), /回退/, `rev=${String(rev)} must not roll back`);
    assert.deepEqual(fs.readFileSync(specPath), before);
  }
  for (const rev of ['5', '2', true, {}]) {
    fs.writeFileSync(boardPath, JSON.stringify(draftBoard(rev, {})));
    assert.throws(() => syncDraft(boardPath, specPath), /有限数字/, `rev=${JSON.stringify(rev)} must be rejected`);
    assert.deepEqual(fs.readFileSync(specPath), before);
  }

  // Legacy spec written by the old bug stored sourceRev as string "5": numeric 3 must still be rejected.
  const legacy = read(specPath);
  legacy.project.sourceRev = '5';
  fs.writeFileSync(specPath, JSON.stringify(legacy, null, 2));
  const legacyBefore = fs.readFileSync(specPath);
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(3, {})));
  assert.throws(() => syncDraft(boardPath, specPath), /回退/);
  assert.deepEqual(fs.readFileSync(specPath), legacyBefore);

  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(5, {})));
  const next = syncDraft(boardPath, specPath);
  assert.equal(next.spec.project.sourceRev, 5);
  assert.equal(typeof next.spec.project.sourceRev, 'number');
});

test('F5: a brand-new draft without rev defaults to 0 (compatibility); a string rev is still rejected', t => {
  const dir = sandbox(t);
  const boardPath = path.join(dir, 'board.draftboard');
  const specPath = path.join(dir, 'spec.json');
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard(undefined, {})));
  const { spec } = syncDraft(boardPath, specPath);
  assert.equal(spec.project.sourceRev, 0);
  assert.equal(read(specPath).project.sourceRev, 0);

  const another = path.join(dir, 'spec2.json');
  fs.writeFileSync(boardPath, JSON.stringify(draftBoard('2', {})));
  assert.throws(() => syncDraft(boardPath, another), /有限数字/);
  assert.equal(fs.existsSync(another), false);
});
