// Preview-contract tests for portable-memory repair (repair.js, #84).
// Covers: read-only preview without writes, repair classification for
// missing/stale/corrupt/incompatible/tampered snapshots, unresolved
// structural findings, fail-closed input and unsafe-snapshot refusals,
// plan-id binding of scope/known inputs/root/base state, and privacy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPLETE, HEX64, ID_A, ID_B, ID_C, ID_STALE, MARKDOWN_REPAIR_PLAN_VERSION,
  addedChanges, applyMarkdownRepair, areaFiles, assertNoLeak, buildMarkdownIndex,
  buildOtherTree, buildTree, collectMarkdownDocuments, doc, existsSync,
  expectMemoryError, fileBytes, join, markdownSnapshotPath, mkdirSync,
  previewMarkdownRepair, publishMarkdownSnapshot, readFileSync, readMarkdownSnapshot,
  sha, tmpRoot, withOverrides, withWriteForbidden, writeFileSync, writeRawText,
} from './fixtures.js';

test('preview on a missing snapshot is read-only and plans all additions', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['coord']);
  let result;
  withWriteForbidden(() => {
    result = previewMarkdownRepair(root, ['coord'], COMPLETE);
  });
  assert.match(result.planId, HEX64);
  assert.equal(result.status, 'repair');
  assert.deepEqual(result.snapshot, { status: 'missing', reason: null });
  assert.deepEqual(result.changes, addedChanges(documents));
  assert.ok(result.changes.length > 0);
  assert.ok(result.changes.every((change) => change.kind === 'added'));
  assert.deepEqual(result.findings, []);
  assert.equal(existsSync(markdownSnapshotPath(root)), false);
  assert.equal(existsSync(join(root, '_meta')), false);
  assert.equal(MARKDOWN_REPAIR_PLAN_VERSION, 1);
  const again = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assert.deepEqual(again, result);
});

test('preview reports none for a canonical snapshot and never writes', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['coord']);
  const index = buildMarkdownIndex(documents);
  const published = publishMarkdownSnapshot(root, index, { expectedRevision: null, documents });
  const before = fileBytes(markdownSnapshotPath(root));
  let result;
  withWriteForbidden(() => {
    result = previewMarkdownRepair(root, ['coord'], COMPLETE);
  });
  assert.match(result.planId, HEX64);
  assert.equal(result.status, 'none');
  assert.deepEqual(result.snapshot, { status: 'ok', reason: null });
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(fileBytes(markdownSnapshotPath(root)), before);
  const read = readMarkdownSnapshot(root);
  assert.deepEqual(read.snapshot, index);
  assert.equal(sha(JSON.stringify(index)), published.snapshotRevision);
  assert.equal(read.revision, published.revision);
});

test('preview plans repair for stale, corrupt and incompatible snapshots without writing', (t) => {
  const staleRoot = tmpRoot(t);
  buildTree(staleRoot);
  const documents = collectMarkdownDocuments(staleRoot, ['coord']);
  publishMarkdownSnapshot(staleRoot, buildMarkdownIndex(documents), { expectedRevision: null, documents });
  const note = join(staleRoot, 'coord', 'notes', 'a.md');
  writeFileSync(note, doc({ id: ID_C, key: 'note-a', kind: 'note', links: [ID_A], sources: ['src/a.js'] }, '# Note A changed\n'));
  const staleBytes = fileBytes(markdownSnapshotPath(staleRoot));
  let stale;
  withWriteForbidden(() => {
    stale = previewMarkdownRepair(staleRoot, ['coord'], COMPLETE);
  });
  assert.equal(stale.status, 'repair');
  assert.deepEqual(stale.snapshot, { status: 'ok', reason: null });
  assert.deepEqual(stale.changes.map((change) => [change.kind, change.path]), [['changed', '.agents/coord/notes/a.md']]);
  assert.deepEqual(stale.findings, []);
  assert.deepEqual(fileBytes(markdownSnapshotPath(staleRoot)), staleBytes);

  const corruptRoot = tmpRoot(t);
  buildTree(corruptRoot);
  writeRawText(corruptRoot, '{"format":');
  const corrupt = previewMarkdownRepair(corruptRoot, ['coord'], COMPLETE);
  assert.equal(corrupt.status, 'repair');
  assert.deepEqual(corrupt.snapshot, { status: 'corrupt', reason: 'invalid_json' });
  assert.deepEqual(corrupt.changes, addedChanges(collectMarkdownDocuments(corruptRoot, ['coord'])));
  assert.deepEqual(corrupt.findings, []);

  const incompatibleRoot = tmpRoot(t);
  buildTree(incompatibleRoot);
  writeRawText(incompatibleRoot, JSON.stringify({ storeVersion: 2 }));
  const incompatible = previewMarkdownRepair(incompatibleRoot, ['coord'], COMPLETE);
  assert.equal(incompatible.status, 'repair');
  assert.deepEqual(incompatible.snapshot, { status: 'incompatible', reason: 'unsupported_store_version' });
  assert.deepEqual(incompatible.changes, addedChanges(collectMarkdownDocuments(incompatibleRoot, ['coord'])));
  assert.deepEqual(incompatible.findings, []);
});

test('preview detects an index-only mismatch while document content is unchanged', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['coord']);
  const index = buildMarkdownIndex(documents);
  const tampered = JSON.parse(JSON.stringify(index));
  const record = tampered.documents.find((entry) => entry.path === '.agents/coord/notes/a.md');
  record.owner = 'tests';
  tampered.owners.coordination = tampered.owners.coordination.filter((path) => path !== record.path);
  if (tampered.owners.coordination.length === 0) delete tampered.owners.coordination;
  tampered.owners.tests = [record.path];
  publishMarkdownSnapshot(root, tampered, { expectedRevision: null });
  const preview = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assert.equal(preview.status, 'repair');
  assert.deepEqual(preview.snapshot, { status: 'ok', reason: null });
  assert.deepEqual(preview.changes, []);
  assert.deepEqual(preview.findings, []);
  const repaired = applyMarkdownRepair(root, preview.planId, ['coord'], COMPLETE);
  assert.equal(repaired.status, 'repaired');
  assert.deepEqual(repaired.changes, []);
  assert.deepEqual(repaired.findings, []);
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, index);
});

test('preview keeps structural findings unresolved and never reports index mismatch', (t) => {
  const root = tmpRoot(t);
  areaFiles(root, 'coord', {
    'charter.md': doc({ id: ID_A, key: 'charter', kind: 'charter' }, '# Charter\n'),
    'notes/x.md': doc({ id: ID_B, key: 'note-x', kind: 'note', owner: 'ghost', links: [ID_STALE], sources: ['src/missing.js'] }, '# X\n'),
    'notes/y.md': doc({ id: ID_C, key: 'note-y', kind: 'note' }, '# Y\n'),
    'notes/z.md': doc({ id: ID_C, key: 'note-z', kind: 'note' }, '# Z\n'),
    'notes/broken.md': '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken\n',
  });
  const options = { completeAreas: true, owners: ['coordination'], sources: ['src/known.js'] };
  const preview = previewMarkdownRepair(root, ['coord'], options);
  assert.equal(preview.status, 'repair');
  const codes = preview.findings.map((finding) => finding.code);
  assert.equal(codes.includes('index_mismatch'), false);
  for (const code of ['duplicate_id', 'invalid_document', 'missing_source', 'stale_link', 'unknown_owner']) {
    assert.equal(codes.includes(code), true, `missing finding ${code}`);
  }
  assert.ok(preview.findings.some((finding) => finding.severity === 'error'));
  assert.ok(preview.findings.some((finding) => finding.code === 'missing_source' && finding.severity === 'warn'));
  const published = applyMarkdownRepair(root, preview.planId, ['coord'], options);
  assert.equal(published.status, 'repaired');
  assert.deepEqual(published.findings, preview.findings);
  assert.ok(published.findings.some((finding) => finding.severity === 'error'));
  const after = previewMarkdownRepair(root, ['coord'], options);
  assert.equal(after.status, 'none');
  assert.deepEqual(after.changes, []);
  assert.deepEqual(after.findings, preview.findings);
});

test('preview refuses incomplete scope and invalid known facts before touching the filesystem', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  expectMemoryError(() => previewMarkdownRepair(root, ['coord']), 'incomplete_scope');
  expectMemoryError(() => previewMarkdownRepair(root, ['coord'], { completeAreas: false }), 'incomplete_scope');
  const noFs = { store: { lstatSync: () => { throw new Error('must not touch fs'); } } };
  for (const options of [
    { completeAreas: true, owners: 'coord' },
    { completeAreas: true, owners: [5] },
    { completeAreas: true, owners: ['ok', ''] },
    { completeAreas: true, sources: {} },
    { completeAreas: true, sources: [''] },
  ]) {
    withOverrides(noFs, () => expectMemoryError(
      () => previewMarkdownRepair(root, ['coord'], options),
      'invalid_options',
    ));
  }
  for (const [fn, code] of [
    [() => previewMarkdownRepair(null, [], COMPLETE), 'invalid_root'],
    [() => previewMarkdownRepair(root, null, COMPLETE), 'invalid_scope'],
    [() => previewMarkdownRepair(root, ['coord'], null), 'invalid_scope'],
    [() => previewMarkdownRepair(root, ['coord'], []), 'invalid_scope'],
    [() => previewMarkdownRepair(root, ['coord'], { completeAreas: true, pathPrefix: '../escape' }), 'invalid_path'],
    [() => previewMarkdownRepair(root, ['_meta'], COMPLETE), 'invalid_scope'],
  ]) {
    expectMemoryError(fn, code);
  }
  assert.equal(existsSync(join(root, '_meta')), false);
});

test('preview refuses an unsafe stored snapshot path and preserves foreign data', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const snapshotPath = markdownSnapshotPath(root);
  mkdirSync(snapshotPath, { recursive: true });
  const sentinel = join(snapshotPath, 'sentinel.txt');
  writeFileSync(sentinel, 'keep');
  const error = expectMemoryError(() => previewMarkdownRepair(root, ['coord'], COMPLETE), 'unsafe_path');
  assert.equal(error.message.includes(root), false);
  assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  assert.equal(existsSync(markdownSnapshotPath(root)), true);
  expectMemoryError(() => previewMarkdownRepair(root, ['coord'], COMPLETE), 'unsafe_path');
});

test('plan id binds scope, known facts, root and base snapshot state deterministically', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  buildOtherTree(root);
  const root2 = tmpRoot(t);
  buildTree(root2);
  buildOtherTree(root2);
  const options = { completeAreas: true, owners: ['beta', 'alpha'], sources: ['src/y.js', 'src/x.js'] };
  const base = previewMarkdownRepair(root, ['coord', 'other'], options);
  assert.equal(base.status, 'repair');
  const reordered = previewMarkdownRepair(root, ['other', 'coord'], {
    completeAreas: true,
    owners: ['alpha', 'beta', 'alpha'],
    sources: ['src/x.js', 'src/y.js', 'src/x.js'],
  });
  assert.deepEqual(reordered, base);
  const variants = [
    previewMarkdownRepair(root, ['coord'], options),
    previewMarkdownRepair(root, ['coord', 'other'], { ...options, owners: ['alpha'] }),
    previewMarkdownRepair(root, ['coord', 'other'], { ...options, owners: null }),
    previewMarkdownRepair(root, ['coord', 'other'], { ...options, sources: ['src/x.js'] }),
    previewMarkdownRepair(root, ['coord', 'other'], { ...options, pathPrefix: 'memory' }),
    previewMarkdownRepair(root2, ['coord', 'other'], options),
  ];
  for (const variant of variants) assert.notEqual(variant.planId, base.planId);
  const emptyOwners = previewMarkdownRepair(root, ['coord', 'other'], { ...options, owners: [] });
  assert.notEqual(emptyOwners.planId, variants[2].planId);
  const documents = collectMarkdownDocuments(root, ['coord', 'other']);
  publishMarkdownSnapshot(root, buildMarkdownIndex(documents), { expectedRevision: null, documents });
  const after = previewMarkdownRepair(root, ['coord', 'other'], options);
  assert.equal(after.status, 'none');
  assert.notEqual(after.planId, base.planId);
  assert.equal(after.planId, previewMarkdownRepair(root, ['other', 'coord'], options).planId);
});

test('preview results and errors never disclose contents, private fields or absolute paths', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const plan = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assertNoLeak(plan, [
    '# Charter', '# Note A', 'PRIVATE-PROMPT-MARKER', 'PRIVATE-JOURNAL-MARKER',
    'PRIVATE-NODE-MARKER', root, root.replaceAll('\\', '/'), root.replaceAll('\\', '\\\\'),
  ]);
  const text = JSON.stringify(plan);
  for (const hidden of ['node.json', 'prompts', 'prompt-journal']) {
    assert.equal(text.includes(hidden), false, `plan must not list ${hidden}`);
  }
  const stale = expectMemoryError(
    () => applyMarkdownRepair(root, 'f'.repeat(64), ['coord'], COMPLETE),
    'stale_plan',
  );
  assertNoLeak({ message: stale.message }, [root.replaceAll('\\', '/'), 'PRIVATE', 'node.json']);
});
