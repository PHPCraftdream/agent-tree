// Unit regression tests for the integrity schema-2 projections (#87): the
// internal allowlist `projectIntegrityResult` for every branch and malformed
// row, and its wiring through `projectResult`/`machineResult` in
// result-projections.js. Every `return null` / `return undefined` / assignment
// line in portable-memory-integrity/projections.js must be exercised here.
import test from 'node:test';
import {
  assert, projectIntegrityResult, projectResult,
} from './fixtures.js';
import { machineResult } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js';

const ID1 = 'doc-11111111-1111-4111-8111-111111111111';
const ID2 = 'doc-22222222-2222-4222-8222-222222222222';
const HEX1 = 'a'.repeat(64);
const HEX2 = 'b'.repeat(64);
const LONG = 'x'.repeat(301);
const CONTROL = 'a\u0000b';

// A valid finding row for each code, so every projectFinding return line runs.
export const goodFindings = () => [
  { code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a/one.md', 'a/two.md'] },
  { code: 'path_case_conflict', severity: 'error', paths: ['a/A.md', 'a/a.md'] },
  { code: 'invalid_document', severity: 'error', path: 'a/bad.md', reason: 'invalid_metadata' },
  { code: 'stale_link', severity: 'error', path: 'a/l.md', target: ID2 },
  { code: 'ambiguous_link', severity: 'error', path: 'a/l2.md', target: ID2 },
  { code: 'stale_superseded_by', severity: 'warn', path: 'a/s.md', target: ID2 },
  { code: 'ambiguous_superseded_by', severity: 'error', path: 'a/s2.md', target: ID2 },
  { code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'tests/team' },
  { code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' },
  { code: 'index_mismatch', severity: 'error' },
];

// A valid change row for each kind, so every projectChange return line runs.
export const goodChanges = () => [
  { kind: 'added', path: 'a/new.md', id: ID1 },
  { kind: 'added', path: 'a/newer.md', id: null },
  { kind: 'deleted', path: 'a/gone.md', id: ID1 },
  { kind: 'changed', path: 'a/ch.md', id: ID1, previousId: ID2 },
  { kind: 'changed', path: 'a/ch2.md', id: null, previousId: null },
  { kind: 'renamed', from: 'a/old.md', to: 'a/new.md', id: ID1, contentChanged: true },
  { kind: 'renamed', from: 'a/o2.md', to: 'a/n2.md', id: ID2, contentChanged: false },
  { kind: 'copied', from: 'a/src.md', path: 'a/dst.md', id: ID1 },
];

const validCheck = () => ({
  ok: false, snapshot: { status: 'missing', reason: null },
  area_count: 1, document_count: 4, error_count: 2, warning_count: 0,
  findings: goodFindings(), secret: 'LEAK', documents: 'LEAK',
});

test('projectResult allowlists the check result exactly and drops leaky extras', () => {
  const projected = projectResult('integrity check', validCheck());
  assert.deepEqual(projected, {
    ok: false, snapshot: { status: 'missing', reason: null },
    area_count: 1, document_count: 4, error_count: 2, warning_count: 0,
    findings: goodFindings(),
  });
  assert.ok(!JSON.stringify(projected).includes('LEAK'));
  assert.ok(!projected.findings.some((finding) => JSON.stringify(finding).includes('\\')), 'a backslash path leaked');
});

test('check projection drops malformed snapshots, counts and fields', () => {
  const weak = projectResult('integrity check', {
    ok: true,
    snapshot: 'no', area_count: -1, document_count: 1.5, error_count: 'x', warning_count: null,
    findings: 'not-array', extra: 'LEAK',
  });
  assert.deepEqual(weak, { ok: true, findings: [] });
  const noSnapshot = projectResult('integrity check', { ok: true, findings: [] });
  assert.deepEqual(noSnapshot, { ok: true, findings: [] });
  const badReason = projectResult('integrity check', {
    ok: true, snapshot: { status: 'corrupt', reason: 'Bad Reason With Spaces' }, findings: [],
  });
  assert.deepEqual(badReason.snapshot, { status: 'corrupt', reason: null });
  assert.equal(projectResult('integrity check', { ok: 'yes', findings: [] }), undefined);
  assert.equal(projectResult('integrity check', { ok: 1, findings: [] }), undefined);
});

test('non-object results return undefined for check, doctor and repair', () => {
  for (const command of ['integrity check', 'doctor', 'integrity repair']) {
    assert.equal(projectResult(command, null), undefined);
    assert.equal(projectResult(command, 'x'), undefined);
    assert.equal(projectResult(command, 5), undefined);
    assert.equal(projectResult(command, []), undefined);
  }
  for (const kind of ['check', 'doctor', 'repair', 'unknown']) {
    assert.equal(projectIntegrityResult(kind, null), undefined);
    assert.equal(projectIntegrityResult(kind, 'x'), undefined);
  }
});

test('doctor projection allowlists status, snapshot, counts and boolean repair_needed', () => {
  const full = projectResult('doctor', {
    ok: true, status: 'ok', snapshot: { status: 'ok', reason: null },
    area_count: 2, document_count: 7, error_count: 0, warning_count: 0,
    repair_needed: false, secret: 'LEAK', findings: 'LEAK',
  });
  assert.deepEqual(full, {
    ok: true, status: 'ok', snapshot: { status: 'ok', reason: null },
    area_count: 2, document_count: 7, error_count: 0, warning_count: 0, repair_needed: false,
  });
  const issues = projectResult('doctor', {
    ok: false, status: 'issues', snapshot: { status: 'corrupt', reason: 'invalid_json' },
    repair_needed: true,
  });
  assert.deepEqual(issues, {
    ok: false, status: 'issues', snapshot: { status: 'corrupt', reason: 'invalid_json' },
    repair_needed: true,
  });
  assert.deepEqual(projectResult('doctor', { ok: true, status: 'weird' }), { ok: true });
  assert.deepEqual(projectResult('doctor', { ok: true, status: 5, repair_needed: 'yes', snapshot: 9 }), { ok: true });
  assert.deepEqual(projectResult('doctor', { ok: false }), { ok: false });
  assert.equal(projectResult('doctor', { status: 'ok' }), undefined);
});

test('repair preview projection allowlists all change kinds and finding codes', () => {
  const preview = {
    action: 'preview', status: 'repair', plan_id: HEX1,
    snapshot: { status: 'missing', reason: null },
    changes: goodChanges(), findings: goodFindings(),
    secret: 'LEAK', planId: 'LEAK', revision: 'LEAK',
  };
  const projected = projectResult('integrity repair', preview);
  assert.deepEqual(projected, {
    action: 'preview', status: 'repair', plan_id: HEX1,
    snapshot: { status: 'missing', reason: null },
    changes: goodChanges(), findings: goodFindings(),
  });
  assert.ok(!JSON.stringify(projected).includes('LEAK'));
});

test('repair preview projection drops malformed values per field', () => {
  assert.equal(projectResult('integrity repair', { action: 'preview', status: 'nope' }), undefined);
  assert.equal(projectIntegrityResult('repair', { action: 'sync' }), undefined);
  assert.deepEqual(
    projectResult('integrity repair', { action: 'preview', status: 'none', plan_id: 'XYZ', changes: 'no', findings: 5 }),
    { action: 'preview', status: 'none', changes: [], findings: [] },
  );
  const planIdDropped = projectIntegrityResult('repair', {
    action: 'preview', status: 'repair', plan_id: HEX1.toUpperCase(),
  });
  assert.equal('plan_id' in planIdDropped, false);
  const shortPlan = projectIntegrityResult('repair', {
    action: 'preview', status: 'repair', plan_id: 'a'.repeat(63),
  });
  assert.equal('plan_id' in shortPlan, false);
  assert.equal('snapshot' in projectIntegrityResult('repair', { action: 'preview', status: 'none', snapshot: null }), false);
});

test('repair apply projection allowlists status, revisions, changes and findings', () => {
  const applied = projectResult('integrity repair', {
    action: 'apply', status: 'repaired', revision: HEX1, snapshot_revision: HEX2,
    changes: goodChanges(), findings: goodFindings(), secret: 'LEAK',
  });
  assert.deepEqual(applied, {
    action: 'apply', status: 'repaired', revision: HEX1, snapshot_revision: HEX2,
    changes: goodChanges(), findings: goodFindings(),
  });
  const unchanged = projectResult('integrity repair', {
    action: 'apply', status: 'unchanged', revision: HEX1, snapshot_revision: HEX2,
    changes: [], findings: [],
  });
  assert.deepEqual(unchanged, {
    action: 'apply', status: 'unchanged', revision: HEX1, snapshot_revision: HEX2,
    changes: [], findings: [],
  });
  const weak = projectIntegrityResult('repair', {
    action: 'apply', status: 'unchanged', revision: 'nope', snapshot_revision: 5, changes: 'no', findings: null,
  });
  assert.deepEqual(weak, { action: 'apply', status: 'unchanged', changes: [], findings: [] });
  assert.equal(projectResult('integrity repair', { action: 'apply', status: 'failed' }), undefined);
  assert.equal(projectIntegrityResult('unknown', {}), undefined);
  assert.equal(projectIntegrityResult('repair', { action: 'other' }), undefined);
});

test('every finding code validates its fields; malformed rows are dropped', () => {
  const bad = (row) => projectIntegrityResult('check', { ok: true, findings: [row] }).findings;
  assert.deepEqual(bad('row'), []);
  assert.deepEqual(bad(5), []);
  assert.deepEqual(bad(['row']), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'info' }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md'] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', LONG] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', 'a\\b.md'] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', '/abs.md'] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', ['C', ':/x.md'].join('')] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', CONTROL] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', 'up/../down.md'] }), []);
  assert.deepEqual(bad({ code: 'duplicate_id', severity: 'error', id: 'nope', paths: ['a.md', 'b.md'] }), []);
  assert.deepEqual(bad({ code: 'path_case_conflict', severity: 'error', paths: 'no' }), []);
  assert.deepEqual(bad({ code: 'invalid_document', severity: 'error', path: 'a/bad.md', reason: 'weird' }), []);
  assert.deepEqual(bad({ code: 'invalid_document', severity: 'error', path: 'a/bad.md' }), []);
  assert.deepEqual(bad({ code: 'stale_link', severity: 'error', path: 'a/l.md', target: 'nope' }), []);
  assert.deepEqual(bad({ code: 'ambiguous_link', severity: 'error', path: 'a/l.md' }), []);
  assert.deepEqual(bad({ code: 'stale_superseded_by', severity: 'error', path: LONG, target: ID2 }), []);
  assert.deepEqual(bad({ code: 'ambiguous_superseded_by', severity: 'error', target: ID2 }), []);
  for (const owner of [5, '', 'a'.repeat(129), 'has space', 'has\\slash', 'has:colon', 'has*star', 'q?', 'q"', 'q<', 'q>', 'q|', "q'", 'q(', 'q)', 'q~', 'q{', 'q}', 'q[', 'q]', 'a//b', 'a/./b', 'a/../b', 'con', 'com1', 'aux.txt', 'trailing.', CONTROL]) {
    assert.deepEqual(bad({ code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner }), [], `owner ${String(owner)} passed`);
  }
  assert.deepEqual(bad({ code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'tests' }), [{ code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'tests' }]);
  assert.deepEqual(bad({ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src//a.js' }), []);
  assert.deepEqual(bad({ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'x'.repeat(257) }), []);
  assert.deepEqual(bad({ code: 'unknown_code', severity: 'error' }), []);
  assert.equal(projectIntegrityResult('check', { ok: true, findings: goodFindings() })
    .findings.length, goodFindings().length);
  for (const status of ['ok', 'missing', 'corrupt', 'incompatible', 'unsafe']) {
    assert.deepEqual(
      projectIntegrityResult('check', { ok: true, snapshot: { status, reason: 'invalid_json' }, findings: [] }).snapshot,
      { status, reason: 'invalid_json' },
    );
  }
  assert.deepEqual(
    projectIntegrityResult('check', { ok: true, snapshot: { status: 'ok' }, findings: [] }).snapshot,
    { status: 'ok', reason: null },
  );
  assert.deepEqual(
    projectIntegrityResult('check', { ok: true, snapshot: { status: 'ok', reason: 5 }, findings: [] }).snapshot,
    { status: 'ok', reason: null },
  );
  assert.equal('snapshot' in projectIntegrityResult('check', { ok: true, snapshot: { status: 'nope' }, findings: [] }), false);
  assert.equal('snapshot' in projectIntegrityResult('check', { ok: true, snapshot: [1], findings: [] }), false);
  assert.equal(projectIntegrityResult('check', { ok: true, snapshot: 'x', findings: [] }).snapshot, undefined);
  assert.deepEqual(
    projectIntegrityResult('check', { ok: true, snapshot: { status: 'ok', reason: 'a'.repeat(65) }, findings: [] }).snapshot,
    { status: 'ok', reason: null },
  );
});

test('every change kind validates its fields; malformed rows and kinds are dropped', () => {
  const bad = (row) => projectIntegrityResult('repair', { action: 'preview', status: 'repair', changes: [row] }).changes;
  assert.deepEqual(bad('row'), []);
  assert.deepEqual(bad({ kind: 'unknown', path: 'a.md' }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'a\\b.md' }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'a/../b.md' }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'a.md', id: 'nope' }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'a.md', id: ID1.toUpperCase() }), []);
  assert.deepEqual(bad({ kind: 'renamed', from: 'a.md', to: 'b.md', id: ID1, contentChanged: 'yes' }), []);
  assert.deepEqual(bad({ kind: 'renamed', from: 'a.md', to: 'b.md', id: 'nope', contentChanged: true }), []);
  assert.deepEqual(bad({ kind: 'renamed', from: '/a.md', to: 'b.md', id: ID1, contentChanged: true }), []);
  assert.deepEqual(bad({ kind: 'renamed', from: 'a.md', id: ID1, contentChanged: true }), []);
  assert.deepEqual(bad({ kind: 'copied', from: 'a.md', path: 'b.md', id: 'nope' }), []);
  assert.deepEqual(bad({ kind: 'copied', from: 'a.md', id: ID1 }), []);
  assert.deepEqual(bad({ kind: 'copied', from: 'a.md', path: LONG, id: ID1 }), []);
  assert.deepEqual(bad({ kind: 'changed', path: 'a.md', id: 'nope', previousId: null }), []);
  assert.deepEqual(bad({ kind: 'changed', path: 'a.md', id: ID1, previousId: 5 }), []);
  assert.deepEqual(bad({ kind: 'changed', path: 'a.md' }), []);
  assert.deepEqual(bad({ kind: 'added', path: CONTROL }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'a//b' }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'a./b' }), []);
  assert.deepEqual(bad({ kind: 'added', path: '/abs' }), []);
  assert.deepEqual(bad({ kind: 'added', path: ['C', ':/x'].join('') }), []);
  assert.deepEqual(bad({ kind: 'added', path: '.' }), []);
  assert.deepEqual(bad({ kind: 'added', path: '..' }), []);
  assert.deepEqual(bad({ kind: 'added', path: 'x'.repeat(301) }), []);
  assert.equal(
    projectIntegrityResult('repair', { action: 'preview', status: 'repair', changes: goodChanges() }).changes.length,
    goodChanges().length,
  );
  assert.deepEqual(
    projectIntegrityResult('repair', { action: 'preview', status: 'repair', changes: null }).changes,
    [],
  );
});

test('machineResult projects integrity check, doctor and repair from the stored outcome', () => {
  assert.deepEqual(machineResult('integrity check', { result: validCheck() }), projectResult('integrity check', validCheck()));
  const doctor = { result: { ok: true, status: 'ok', snapshot: { status: 'ok', reason: null }, area_count: 1, document_count: 4, error_count: 0, warning_count: 0, repair_needed: false } };
  assert.deepEqual(machineResult('doctor', doctor), projectResult('doctor', doctor.result));
  const repair = { result: { action: 'apply', status: 'repaired', revision: HEX1, snapshot_revision: HEX2, changes: [], findings: [] } };
  assert.equal(machineResult('integrity check', {}), undefined);
  assert.equal(machineResult('doctor', {}), undefined);
  // machineResult only carries check/doctor: repair results flow through the
  // success-path projection only.
  assert.equal(machineResult('integrity repair', repair), undefined);
  assert.equal(machineResult('integrity repair', { result: repair.result }), undefined);
});
