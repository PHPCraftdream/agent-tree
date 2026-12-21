// Unit regression tests for the portable-memory integrity service (§7 #87):
// check/doctor/preview/apply through the public facade index.js. Covers the
// clean-clone shape, full content re-read, the defect matrix, known-facts
// handling, validation-before-discovery refusals, unsafe stored snapshots,
// doctor summarization, preview/apply lifecycle, invalid plan ids and the
// deterministic stale_write races.
import test from 'node:test';
import {
  DEFECT_CODES, MarkdownSnapshotError, applyPortableMemoryRepair, areaFiles, assert,
  assertNoLeak, buildTree, capture, checkPortableMemoryIntegrity, defectTree, doc,
  existsSync, expectMemoryError, fileBytes, join, leakNeedles, mkdirSync,
  portableIntegrityDeps, previewPortableMemoryRepair, publishSnapshot,
  readMarkdownSnapshot, sameSizeEdit, summarizePortableMemoryDoctor, throwingDeps,
  tmpRoot, withIntegrityDeps, withWriteForbidden, writeFileSync, writeRawText,
} from './fixtures.js';
import { syncMarkdownMemory } from '../portable-memory/repair/fixtures.js';

const HEX64 = /^[0-9a-f]{64}$/;
const codeList = (findings) => findings.map((finding) => finding.code);

test('a clean clone with documents and a missing snapshot reports index_mismatch and writes nothing', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const result = checkPortableMemoryIntegrity(root);
  assert.equal(result.ok, false);
  assert.deepEqual(result.snapshot, { status: 'missing', reason: null });
  assert.equal(result.area_count, 1);
  assert.equal(result.document_count, 4);
  assert.ok(result.error_count >= 1);
  assert.equal(result.warning_count, 0);
  assert.ok(codeList(result.findings).includes('index_mismatch'));
  assert.ok(!codeList(result.findings).includes('unknown_owner'));
  assert.ok(!codeList(result.findings).includes('missing_source'));
  assert.equal(existsSync(join(root, '_meta')), false, 'check must never create _meta');
});

test('an empty existing root reports an empty area list while a missing root refuses incomplete_scan', (t) => {
  const empty = tmpRoot(t);
  const result = checkPortableMemoryIntegrity(empty);
  assert.deepEqual([result.area_count, result.document_count], [0, 0]);
  assert.ok(codeList(result.findings).includes('index_mismatch'), 'an empty index still mismatches a missing snapshot');
  assert.equal(result.ok, false);
  const missing = join(empty, 'vanished');
  expectMemoryError(() => checkPortableMemoryIntegrity(missing), 'incomplete_scan');
});

test('a check re-reads content: a same-length, same-mtime edit flips ok and reports index_mismatch', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  publishSnapshot(root);
  const synced = checkPortableMemoryIntegrity(root);
  assert.equal(synced.ok, true);
  assert.deepEqual(synced.snapshot, { status: 'ok', reason: null });
  assert.equal(synced.error_count, 0);
  sameSizeEdit(join(root, 'coord', 'notes', 'a.md'), '# Note A\n', '# Note Z\n');
  const after = checkPortableMemoryIntegrity(root);
  assert.equal(after.ok, false);
  assert.ok(codeList(after.findings).includes('index_mismatch'));
  assert.deepEqual(after.snapshot, { status: 'ok', reason: null });
});

test('the defect matrix reports every stable code with its severity and fails the check', (t) => {
  const root = tmpRoot(t);
  defectTree(root);
  const result = checkPortableMemoryIntegrity(root, { owners: ['coordination'], sources: ['src/nope.js'] });
  const codes = new Map(result.findings.map((finding) => [finding.code, finding]));
  for (const [code, severity] of DEFECT_CODES) {
    assert.ok(codes.has(code), `missing finding ${code}`);
    assert.equal(codes.get(code).severity, severity, `wrong severity for ${code}`);
  }
  assert.ok(codeList(result.findings).includes('index_mismatch'));
  assert.equal(codes.get('unknown_owner').owner, 'ghost');
  assert.equal(codes.get('missing_source').source, 'src/a.js');
  assert.ok(result.error_count > 0);
  assert.ok(result.warning_count > 0);
  assert.equal(result.ok, false);
});

test('omitted known facts skip owner/source checks; empty lists report every declared fact', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const omitted = checkPortableMemoryIntegrity(root);
  assert.ok(!codeList(omitted.findings).includes('unknown_owner'));
  assert.ok(!codeList(omitted.findings).includes('missing_source'));
  const everything = checkPortableMemoryIntegrity(root, { owners: [], sources: [] });
  const owners = everything.findings.filter((finding) => finding.code === 'unknown_owner');
  const sources = everything.findings.filter((finding) => finding.code === 'missing_source');
  assert.equal(owners.length, 3, 'every metadata document owner must be reported');
  assert.equal(sources.length, 1);
  assert.ok(owners.every((finding) => finding.owner === 'coordination'));
  assert.deepEqual(sources[0], { code: 'missing_source', severity: 'warn', path: '.agents/coord/notes/a.md', source: 'src/a.js' });
  const filtered = checkPortableMemoryIntegrity(root, { owners: ['coordination'], sources: ['src/a.js'] });
  assert.ok(!codeList(filtered.findings).includes('unknown_owner'));
  assert.ok(!codeList(filtered.findings).includes('missing_source'));
});

test('invalid options throw invalid_options before discovery runs', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  let discoverCalls = 0;
  const run = (options) => withIntegrityDeps({
    discoverAllowedAreas: () => { discoverCalls += 1; return []; },
  }, () => checkPortableMemoryIntegrity(root, options));
  for (const options of [
    { owners: 'coord' }, { owners: [5] }, { owners: [''] }, { sources: 42 },
    { sources: [null] },
  ]) {
    expectMemoryError(() => run(options), 'invalid_options');
  }
  assert.equal(discoverCalls, 0, 'options must be normalized before discovery');
});

test('invalid root, scope and pathPrefix surface the collector errors', (t) => {
  let touched = 0;
  withIntegrityDeps({ discoverAllowedAreas: () => { touched += 1; return []; } }, () => {
    expectMemoryError(() => checkPortableMemoryIntegrity(5), 'invalid_root');
    expectMemoryError(() => checkPortableMemoryIntegrity('ROOT', ['not', 'an', 'object']), 'invalid_scope');
    expectMemoryError(() => checkPortableMemoryIntegrity('ROOT', { pathPrefix: ['C', ':/bad'].join('') }), 'invalid_path');
  });
  assert.equal(touched, 0, 'validation must happen before discovery');
});

test('an unsafe stored snapshot path refuses check, preview and apply without touching foreign data', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  mkdirSync(join(root, '_meta', 'markdown-index.json'), { recursive: true });
  const sentinel = join(root, '_meta', 'markdown-index.json', 'sentinel');
  writeFileSync(sentinel, 'FOREIGN-SENTINEL', 'utf8');
  const needles = leakNeedles(root, ['FOREIGN-SENTINEL']);
  for (const run of [
    () => checkPortableMemoryIntegrity(root),
    () => previewPortableMemoryRepair(root),
    () => applyPortableMemoryRepair(root, 'a'.repeat(64)),
  ]) {
    const error = expectMemoryError(run, 'unsafe_path');
    assert.ok(!error.message.includes(root), 'refusal message leaked the absolute root');
    assertNoLeak(error.message, needles);
  }
  assert.ok(existsSync(sentinel), 'foreign data inside the unsafe path was removed');
  assert.equal(readMarkdownSnapshot(root).status, 'unsafe');
});

test('doctor: healthy tree, warning-only tree and failing/stale snapshots', (t) => {
  const healthy = tmpRoot(t);
  buildTree(healthy);
  publishSnapshot(healthy);
  const ok = summarizePortableMemoryDoctor(healthy);
  assert.deepEqual(ok, {
    status: 'ok', ok: true, snapshot: { status: 'ok', reason: null },
    area_count: 1, document_count: 4, error_count: 0, warning_count: 0, repair_needed: false,
  });
  const warningOnly = summarizePortableMemoryDoctor(healthy, { sources: ['src/nope.js'] });
  assert.equal(warningOnly.status, 'ok');
  assert.equal(warningOnly.ok, true);
  assert.equal(warningOnly.warning_count, 1);
  assert.equal(warningOnly.repair_needed, false);
  const failing = tmpRoot(t);
  buildTree(failing);
  const issues = summarizePortableMemoryDoctor(failing);
  assert.equal(issues.status, 'issues');
  assert.equal(issues.ok, false);
  assert.ok(issues.error_count > 0);
  assert.equal(issues.repair_needed, true, 'index_mismatch alone forces repair');
  const stale = tmpRoot(t);
  buildTree(stale);
  writeRawText(stale, '{"format":');
  const corrupt = summarizePortableMemoryDoctor(stale);
  assert.equal(corrupt.ok, false);
  assert.deepEqual(corrupt.snapshot, { status: 'corrupt', reason: 'invalid_json' });
  assert.equal(corrupt.repair_needed, true, 'a non-ok snapshot always needs repair');
});

test('preview writes nothing, reports additions and keeps structural findings (never index_mismatch)', (t) => {
  const root = tmpRoot(t);
  defectTree(root);
  const result = withWriteForbidden(() => previewPortableMemoryRepair(root, { owners: ['coordination'], sources: ['src/nope.js'] }));
  assert.equal(result.status, 'repair');
  assert.match(result.planId, HEX64);
  assert.ok(result.changes.length >= 7);
  assert.ok(result.changes.every((change) => change.kind === 'added'));
  const codes = codeList(result.findings);
  for (const [code] of DEFECT_CODES) assert.ok(codes.includes(code), `preview lost ${code}`);
  assert.ok(!codes.includes('index_mismatch'), 'preview must never report index_mismatch');
  assert.equal(existsSync(join(root, '_meta')), false, 'preview created _meta');
});

test('apply repairs the snapshot, never touches author documents, and converges to unchanged', (t) => {
  const root = tmpRoot(t);
  defectTree(root);
  const beforeDocs = ['coord/charter.md', 'coord/notes/dup.md', 'coord/node.json']
    .map((rel) => [rel, fileBytes(join(root, ...rel.split('/')))]);
  const plan = previewPortableMemoryRepair(root);
  const applied = applyPortableMemoryRepair(root, plan.planId);
  assert.equal(applied.status, 'repaired');
  assert.match(applied.revision, HEX64);
  assert.match(applied.snapshotRevision, HEX64);
  assert.deepEqual(applied.changes, plan.changes);
  assert.deepEqual(applied.findings, plan.findings);
  const stored = readMarkdownSnapshot(root);
  assert.equal(stored.status, 'ok');
  assert.equal(stored.revision, applied.revision);
  for (const [rel, bytes] of beforeDocs) {
    assert.deepEqual(fileBytes(join(root, ...rel.split('/'))), bytes, `author document ${rel} changed`);
  }
  const afterCheck = checkPortableMemoryIntegrity(root, { owners: ['coordination'], sources: ['src/nope.js'] });
  assert.equal(afterCheck.snapshot.status, 'ok');
  assert.ok(!codeList(afterCheck.findings).includes('index_mismatch'), 'the repaired snapshot must not mismatch its index');
  assert.ok(codeList(afterCheck.findings).includes('duplicate_id'), 'structural findings are never repaired');
  const nonePlan = previewPortableMemoryRepair(root);
  assert.equal(nonePlan.status, 'none');
  const unchanged = withWriteForbidden(() => applyPortableMemoryRepair(root, nonePlan.planId));
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.revision, applied.revision);
  assert.equal(unchanged.snapshotRevision, applied.snapshotRevision);
  assert.deepEqual(unchanged.changes, []);
});

test('re-applying a superseded plan refuses stale_plan and leaves the snapshot bytes untouched', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const oldPlan = previewPortableMemoryRepair(root);
  applyPortableMemoryRepair(root, oldPlan.planId);
  const before = fileBytes(join(root, '_meta', 'markdown-index.json'));
  const refreshed = previewPortableMemoryRepair(root);
  assert.equal(refreshed.status, 'none');
  withWriteForbidden(() => expectMemoryError(
    () => applyPortableMemoryRepair(root, oldPlan.planId),
    'stale_plan',
  ));
  assert.deepEqual(fileBytes(join(root, '_meta', 'markdown-index.json')), before);
});

test('malformed plan ids throw invalid_plan before any dependency is touched', () => {
  for (const bad of [undefined, null, 42, '', 'abc', 'A'.repeat(64), 'a'.repeat(63), `g${'a'.repeat(63)}`]) {
    withIntegrityDeps(throwingDeps(), () => expectMemoryError(
      () => applyPortableMemoryRepair('ROOT', bad),
      'invalid_plan',
    ));
  }
  const valid = 'b'.repeat(64);
  expectMemoryError(() => applyPortableMemoryRepair(5, valid), 'invalid_root');
  let discoverCalls = 0;
  withIntegrityDeps({ discoverAllowedAreas: () => { discoverCalls += 1; return []; } }, () => {
    expectMemoryError(() => applyPortableMemoryRepair('ROOT', valid, { owners: 7 }), 'invalid_options');
  });
  assert.equal(discoverCalls, 0);
});

test('a competitor publishing during discovery makes preview refuse stale_write', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const first = publishSnapshot(root);
  let competitor = null;
  withIntegrityDeps({
    discoverAllowedAreas: (discoveredRoot) => {
      // The competitor adds a document (so the snapshot content — and thus its
      // content-derived revision — really changes) and publishes while this
      // preview is between binding the revision and re-checking it.
      areaFiles(discoveredRoot, 'coord', { 'notes/competitor.md': '# Competitor\n' });
      competitor = syncMarkdownMemory(discoveredRoot, ['coord'], { completeAreas: true });
      return ['coord'];
    },
  }, () => {
    let thrown;
    try { previewPortableMemoryRepair(root); } catch (error) { thrown = error; }
    assert.ok(thrown instanceof MarkdownSnapshotError, `wrong error: ${String(thrown)}`);
    assert.equal(thrown.code, 'stale_write');
  });
  assert.equal(competitor.status, 'published');
  assert.notEqual(competitor.revision, first.revision);
  assert.equal(readMarkdownSnapshot(root).revision, competitor.revision, 'the newer snapshot must remain current');
});

test('a competitor publishing after the preview returns makes the post-preview re-check refuse stale_write', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const realPreview = portableIntegrityDeps.previewMarkdownRepair;
  let competitor = null;
  withIntegrityDeps({
    previewMarkdownRepair: (previewRoot, areas, options) => {
      const previewed = realPreview(previewRoot, areas, options);
      areaFiles(root, 'coord', { 'notes/competitor.md': '# Competitor\n' });
      competitor = syncMarkdownMemory(root, ['coord'], { completeAreas: true });
      return previewed;
    },
  }, () => {
    let thrown;
    try { previewPortableMemoryRepair(root); } catch (error) { thrown = error; }
    assert.ok(thrown instanceof MarkdownSnapshotError);
    assert.equal(thrown.code, 'stale_write');
  });
  assert.equal(competitor.status, 'published');
  assert.equal(readMarkdownSnapshot(root).revision, competitor.revision);
});

test('a competitor publishing during apply discovery refuses stale_write and overwrites nothing', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const charterBytes = fileBytes(join(root, 'coord', 'charter.md'));
  const plan = previewPortableMemoryRepair(root);
  let competitor = null;
  withIntegrityDeps({
    discoverAllowedAreas: (discoveredRoot) => {
      areaFiles(discoveredRoot, 'coord', { 'notes/competitor.md': '# Competitor\n' });
      competitor = syncMarkdownMemory(discoveredRoot, ['coord'], { completeAreas: true });
      return ['coord'];
    },
  }, () => {
    let thrown;
    try { applyPortableMemoryRepair(root, plan.planId); } catch (error) { thrown = error; }
    assert.ok(thrown instanceof MarkdownSnapshotError);
    assert.equal(thrown.code, 'stale_write');
  });
  assert.equal(readMarkdownSnapshot(root).revision, competitor.revision, 'competitor snapshot must remain current');
  assert.deepEqual(fileBytes(join(root, 'coord', 'charter.md')), charterBytes, 'an author document was overwritten');
});

test('a stale plan after a document edit refuses stale_plan and writes nothing', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const plan = previewPortableMemoryRepair(root);
  writeFileSync(join(root, 'coord', 'charter.md'), '# Edited Charter\n', 'utf8');
  withWriteForbidden(() => expectMemoryError(
    () => applyPortableMemoryRepair(root, plan.planId),
    'stale_plan',
  ));
});

test('results and errors from a secret-bearing tree leak no markers and no absolute paths', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': doc({ key: 'secret', id: 'doc-abababab-abab-4bab-8bab-abababababab' }, '# Secret\nBODY-SECRET\n'),
    'notes/p.md': 'PROMPT-SECRET\n',
    'node.json': '"PROFILE-SECRET"\n',
  });
  const needles = leakNeedles(root, ['BODY-SECRET', 'PROMPT-SECRET', 'PROFILE-SECRET']);
  const checked = checkPortableMemoryIntegrity(root);
  assert.equal(checked.findings.some((finding) => finding.code === 'unknown_owner'), false);
  assertNoLeak(checked, needles);
  assertNoLeak(summarizePortableMemoryDoctor(root), needles);
  assertNoLeak(previewPortableMemoryRepair(root), needles);
  let applyError = null;
  try { applyPortableMemoryRepair(root, 'c'.repeat(64)); } catch (error) { applyError = error; }
  assert.ok(applyError instanceof Error);
  assertNoLeak(applyError.message, needles);
  const stale = capture(() => withIntegrityDeps({
    discoverAllowedAreas: (r) => {
      syncMarkdownMemory(r, ['coord'], { completeAreas: true });
      return ['coord'];
    },
  }, () => previewPortableMemoryRepair(root)));
  assert.ok(stale.error instanceof MarkdownSnapshotError);
  assertNoLeak(stale.error.message, needles);
  assert.equal(codeList(checked.findings).includes('index_mismatch'), true);
});
