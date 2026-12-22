// Unit regression tests for the knowledge-impact schema-2 projections (#89):
// the internal allowlist `projectKnowledgeImpactResult` for every branch and
// malformed row, plus its wiring through `projectResult`/`machineResult` in
// result-projections.js. Every `return null` / `return undefined` line in
// knowledge-impact/projections.js must be exercised here.
import test from 'node:test';
import { assert } from '../../repair/integrity/fixtures.js';
import { projectKnowledgeImpactResult } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-impact/index.js';
import {
  machineResult, projectResult,
} from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js';

const ID1 = 'doc-11111111-1111-4111-8111-111111111111';
const ID2 = 'doc-22222222-2222-4222-8222-222222222222';
const LONG = 'x'.repeat(301);
const CONTROL = 'a\u0000b';

const goodFindings = () => [
  { code: 'possibly_stale', severity: 'warn', path: '.agents/backend/notes/a.md', owner: 'backend' },
  { code: 'duplicate_id', severity: 'error', id: ID1, paths: ['.agents/a/one.md', '.agents/a/two.md'] },
  { code: 'path_case_conflict', severity: 'error', paths: ['.agents/a/A.md', '.agents/a/a.md'] },
  { code: 'invalid_document', severity: 'error', path: '.agents/broken.md', reason: 'invalid_metadata' },
  { code: 'stale_link', severity: 'error', path: '.agents/a/l.md', target: ID2 },
  { code: 'ambiguous_link', severity: 'warn', path: '.agents/a/l2.md', target: ID2 },
  { code: 'stale_superseded_by', severity: 'error', path: '.agents/a/s.md', target: ID2 },
  { code: 'ambiguous_superseded_by', severity: 'error', path: '.agents/a/s2.md', target: ID2 },
  { code: 'unknown_owner', severity: 'error', path: '.agents/a/o.md', owner: 'tests/team' },
  { code: 'missing_source', severity: 'warn', path: '.agents/a/m.md', source: 'src/a.js' },
  { code: 'index_mismatch', severity: 'error' },
];

const goodChanges = () => [
  { kind: 'added', path: 'src/new.js', from: null, documents: [], owners: [] },
  { kind: 'deleted', path: 'src/gone.js', from: null, documents: ['.agents/a/m.md'], owners: ['coordination'] },
  { kind: 'modified', path: 'src/a.js', from: null, documents: ['.agents/backend/notes/a.md'], owners: ['backend'] },
  { kind: 'renamed', path: 'src/new-name.js', from: 'src/old-name.js', documents: [], owners: [] },
  { kind: 'copied', path: 'src/dst.js', from: 'src/src.js', documents: [], owners: [] },
];

const fullPayload = () => ({
  ok: false, findings: goodFindings(),
  documents: [
    { path: '.agents/backend/notes/a.md', id: ID1, owner: 'backend', kind: 'note', ambiguous: false,
      verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' }, matchedSources: ['src/a.js'] },
    { path: '.agents/a/m.md', id: ID2, owner: 'coordination', kind: 'decision', ambiguous: true,
      verified: 'never', matchedSources: [] },
  ],
  owners: ['backend', 'coordination', 'nope owner'],
  changes: goodChanges(),
  unlinkedPaths: ['src/b.js', 'src/deep/x.js'],
  areas: ['backend', 'backend/helper'],
  ownerlessAreas: ['backend/helper'],
  content: 'LEAK', integrity: { secret: 'LEAK' }, base: 'LEAK', version: 99, secret: 'LEAK',
});

const expectedProjection = () => ({
  ok: false, findings: goodFindings(),
  documents: [
    { path: '.agents/backend/notes/a.md', id: ID1, owner: 'backend', kind: 'note', ambiguous: false,
      verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' }, matchedSources: ['src/a.js'] },
    { path: '.agents/a/m.md', id: ID2, owner: 'coordination', kind: 'decision', ambiguous: true,
      verified: null, matchedSources: [] },
  ],
  owners: ['backend', 'coordination'],
  changes: goodChanges(),
  unlinkedPaths: ['src/b.js', 'src/deep/x.js'],
  areas: ['backend', 'backend/helper'],
  ownerlessAreas: ['backend/helper'],
});

test('the full payload allowlists exactly the eight fields and drops every leak', () => {
  const projected = projectKnowledgeImpactResult(fullPayload());
  assert.deepEqual(projected, expectedProjection());
  assert.ok(!JSON.stringify(projected).includes('LEAK'), 'a leak field survived the projection');
  assert.deepEqual(projectResult('knowledge impact', fullPayload()), expectedProjection());
  assert.deepEqual(machineResult('knowledge impact', { result: fullPayload() }), expectedProjection());
  assert.equal(machineResult('knowledge impact', {}), undefined);
});

test('non-object results and missing or non-array lists project to undefined or empty arrays', () => {
  for (const result of [null, 'x', 5, []]) {
    assert.equal(projectKnowledgeImpactResult(result), undefined, String(result));
    assert.equal(projectResult('knowledge impact', result), undefined, String(result));
    assert.equal(machineResult('knowledge impact', { result }), undefined, String(result));
  }
  assert.equal(projectKnowledgeImpactResult({ ok: 'yes' }), undefined);
  assert.equal(projectKnowledgeImpactResult({ ok: 1 }), undefined);
  const weak = projectKnowledgeImpactResult({
    ok: true, findings: 'no', documents: null, owners: 5, changes: 'no',
    unlinkedPaths: 'no', areas: null, ownerlessAreas: 5,
  });
  assert.deepEqual(weak, {
    ok: true, findings: [], documents: [], owners: [], changes: [],
    unlinkedPaths: [], areas: [], ownerlessAreas: [],
  });
});

const badFinding = (row) => projectKnowledgeImpactResult({ ok: true, findings: [row] }).findings;

test('every finding code validates its fields; malformed rows are dropped', () => {
  assert.deepEqual(badFinding('row'), []);
  assert.deepEqual(badFinding(5), []);
  assert.deepEqual(badFinding(['row']), []);
  assert.deepEqual(badFinding({ code: 'possibly_stale', severity: 'info', path: 'a.md', owner: 'b' }), []);
  assert.deepEqual(badFinding({ code: 'possibly_stale', severity: 5, path: 'a.md', owner: 'b' }), []);
  assert.deepEqual(badFinding({ code: 'possibly_stale', severity: 'warn', path: '/abs', owner: 'b' }), []);
  assert.deepEqual(badFinding({ code: 'possibly_stale', severity: 'warn', path: 'a.md', owner: 'has space' }), []);
  assert.deepEqual(badFinding({ code: 'possibly_stale', severity: 'warn', path: 'a.md', owner: 'b', extra: 'LEAK' }), [{ code: 'possibly_stale', severity: 'warn', path: 'a.md', owner: 'b' }]);
  assert.deepEqual(badFinding({ code: 'duplicate_id', severity: 'error', id: ID1, paths: 'no' }), []);
  assert.deepEqual(badFinding({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md'] }), []);
  assert.deepEqual(badFinding({ code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a.md', CONTROL] }), []);
  assert.deepEqual(badFinding({ code: 'duplicate_id', severity: 'error', id: 'nope', paths: ['a.md', 'b.md'] }), []);
  assert.deepEqual(badFinding({ code: 'path_case_conflict', severity: 'error', paths: 'no' }), []);
  assert.deepEqual(badFinding({ code: 'path_case_conflict', severity: 'error', paths: ['a.md'] }), []);
  assert.deepEqual(badFinding({ code: 'path_case_conflict', severity: 'error', paths: ['a.md', ['C', ':/x.md'].join('')] }), []);
  assert.deepEqual(badFinding({ code: 'invalid_document', severity: 'error', path: '/abs', reason: 'invalid_metadata' }), []);
  assert.deepEqual(badFinding({ code: 'invalid_document', severity: 'error', path: 'a/bad.md', reason: 'weird' }), []);
  assert.deepEqual(badFinding({ code: 'invalid_document', severity: 'error', path: 'a/bad.md' }), []);
  for (const code of ['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by']) {
    assert.deepEqual(badFinding({ code, severity: 'error', path: 'a/l.md', target: ID2 }),
      [{ code, severity: 'error', path: 'a/l.md', target: ID2 }], code);
    assert.deepEqual(badFinding({ code, severity: 'error', path: '/abs', target: ID2 }), [], code);
    assert.deepEqual(badFinding({ code, severity: 'error', path: 'a/l.md', target: 'nope' }), [], code);
  }
  for (const owner of [5, '', 'a'.repeat(129), 'has space', 'has\\slash', 'has:colon', 'a//b', 'a/./b',
    'a/../b', 'con', 'com1', 'aux.txt', 'trailing.', 'a(b)', CONTROL]) {
    assert.deepEqual(badFinding({ code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner }), [],
      `owner ${String(owner)} passed`);
  }
  assert.deepEqual(badFinding({ code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'tests' }), [{ code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'tests' }]);
  assert.deepEqual(badFinding({ code: 'missing_source', severity: 'warn', path: '/abs', source: 'src/a.js' }), []);
  assert.deepEqual(badFinding({ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src a.js' }), []);
  assert.deepEqual(badFinding({ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'x'.repeat(257) }), []);
  assert.deepEqual(badFinding({ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src//a.js' }), []);
  assert.deepEqual(badFinding({ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' }),
    [{ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' }]);
  assert.deepEqual(badFinding({ code: 'index_mismatch', severity: 'error', extra: 'LEAK' }),
    [{ code: 'index_mismatch', severity: 'error' }]);
  assert.deepEqual(badFinding({ code: 'unknown_code', severity: 'error' }), []);
  assert.equal(projectKnowledgeImpactResult({ ok: true, findings: goodFindings() }).findings.length,
    goodFindings().length);
});

const badDocument = (row) => projectKnowledgeImpactResult({ ok: true, documents: [row] }).documents;
const goodDocument = () => ({
  path: '.agents/a/m.md', id: ID2, owner: 'coordination', kind: 'decision', ambiguous: true,
  verified: null, matchedSources: ['src/a.js'],
});

test('document rows validate path/id/owner/kind/ambiguous/matchedSources; bad verified normalizes to null', () => {
  assert.deepEqual(badDocument('row'), []);
  assert.deepEqual(badDocument(['row']), []);
  assert.deepEqual(badDocument({ ...goodDocument(), path: '/abs' }), []);
  assert.deepEqual(badDocument({ ...goodDocument(), id: 'nope' }), []);
  assert.deepEqual(badDocument({ ...goodDocument(), owner: 'nope owner' }), []);
  assert.deepEqual(badDocument({ ...goodDocument(), kind: 'blog' }), []);
  assert.deepEqual(badDocument({ ...goodDocument(), ambiguous: 'yes' }), []);
  assert.deepEqual(badDocument({ ...goodDocument(), matchedSources: 'no' }), []);
  assert.deepEqual(badDocument({ ...goodDocument(), matchedSources: ['src/a.js', 'src bad.js'] }), []);
  for (const verified of ['never', [], 5,
    { at: '2026-1-1', revision: 'git-fb66293', by: 'coordination' },
    { at: '2026-12-21', revision: 'git-xyz', by: 'coordination' },
    { at: '2026-12-21', revision: 'git-123', by: 'coordination' },
    { at: '2026-12-21', revision: 'git-fb66293', by: 'nope owner' },
  ]) {
    const projected = badDocument({ ...goodDocument(), verified });
    assert.equal(projected.length, 1, JSON.stringify(verified));
    assert.equal(projected[0].verified, null, JSON.stringify(verified));
  }
  const kept = badDocument({
    ...goodDocument(),
    verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' },
    extra: 'LEAK', body: 'LEAK', detail: 'LEAK',
  });
  assert.deepEqual(kept, [{
    path: '.agents/a/m.md', id: ID2, owner: 'coordination', kind: 'decision', ambiguous: true,
    verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' },
    matchedSources: ['src/a.js'],
  }]);
});

const badChange = (row) => projectKnowledgeImpactResult({ ok: true, changes: [row] }).changes;

test('every change kind validates its fields; malformed rows are dropped', () => {
  assert.deepEqual(badChange('row'), []);
  assert.deepEqual(badChange(['row']), []);
  assert.deepEqual(badChange({ kind: 'unknown', path: 'a.md', from: null, documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'added', path: '/abs', from: null, documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'added', path: 'a.md', from: 'x', documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'renamed', path: 'b.md', documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'renamed', path: 'b.md', from: 'b.md', documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'renamed', path: 'b.md', from: '/abs', documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'copied', path: 'b.md', from: 'b.md', documents: [], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'added', path: 'a.md', from: null, documents: 'no', owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'added', path: 'a.md', from: null, documents: ['/abs'], owners: [] }), []);
  assert.deepEqual(badChange({ kind: 'added', path: 'a.md', from: null, documents: [], owners: ['nope owner'] }), []);
  assert.deepEqual(badChange({ kind: 'added', path: 'a.md', from: null, documents: [], owners: 'no' }), []);
  const kept = badChange({ ...goodChanges()[2], extra: 'LEAK' });
  assert.deepEqual(kept, [{ kind: 'modified', path: 'src/a.js', from: null,
    documents: ['.agents/backend/notes/a.md'], owners: ['backend'] }]);
  assert.equal(projectKnowledgeImpactResult({ ok: true, changes: goodChanges() }).changes.length,
    goodChanges().length);
});

test('unlinked paths drop unsafe relative paths; addresses follow safeAddress exactly', () => {
  const paths = (list) => projectKnowledgeImpactResult({ ok: true, unlinkedPaths: list }).unlinkedPaths;
  for (const path of ['/abs', 'a/../b', 'a//b', CONTROL, 5, LONG, 'a\\b', 'con', '.', 'a./b', ['C', ':/x'].join('')]) {
    assert.deepEqual(paths([path, 'ok.js']), ['ok.js'], `path ${String(path)} passed`);
  }
  assert.deepEqual(paths([]), []);
  const areas = (list, field = 'areas') => projectKnowledgeImpactResult({ ok: true, [field]: list })[field];
  const invalid = ['x/', '/x', 'a//b', '.', '..', 'a\\b', CONTROL, 'parent', 'a(b)', '_meta',
    'config.json', 'con', 'toString', 'trailing.', 'has:space'];
  for (const area of invalid) {
    assert.deepEqual(areas([area, 'coord']), ['coord'], `area ${String(area)} passed`);
    assert.deepEqual(areas([area, 'coord'], 'ownerlessAreas'), ['coord'], `ownerless ${String(area)} passed`);
  }
  assert.deepEqual(areas([]), []);
  assert.deepEqual(areas(['coord', 'coord/worker', '.team', 'root/.team', 'кириллица']),
    ['coord', 'coord/worker', '.team', 'root/.team', 'кириллица']);
});
