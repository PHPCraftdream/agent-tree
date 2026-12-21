// Apply-contract tests for portable-memory repair (repair.js, #84).
// Covers: confirmed-plan publication without touching author documents,
// repair of missing/corrupt/incompatible snapshots, unresolved structural
// findings and preserved ambiguous ids, malformed/stale/changed-input
// refusals without writes, CAS protection against a concurrent newer
// snapshot, unsafe traversal/snapshot refusals, write-free repeats and
// privacy of results/errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COMPLETE, HEX64, ID_A, ID_B, ID_C, ID_STALE, applyMarkdownRepair, areaFiles,
  assertNoLeak, buildMarkdownIndex, buildOtherTree, buildTree, canonicalIndex,
  collectMarkdownDocuments, doc, envelopeFor, existsSync, expectMemoryError,
  expectStoreError, fakeStats, fileBytes, join, markdownSnapshotPath, mkdirSync,
  previewMarkdownRepair, publishMarkdownSnapshot, readMarkdownSnapshot, realLstat,
  realReaddir, sha, tmpRoot, withOverrides, withWriteForbidden, writeFileSync,
  writeRawText,
} from './fixtures.js';

test('apply publishes the confirmed current plan and never modifies documents', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const docPaths = [
    'coord/charter.md', 'coord/checkpoint.md', 'coord/notes/a.md',
    'coord/tasks/done/old.md', 'coord/prompts/p.md', 'coord/node.json',
  ];
  const before = docPaths.map((path) => fileBytes(join(root, ...path.split('/'))));
  const plan = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assert.equal(plan.status, 'repair');
  const expected = canonicalIndex(root);
  const applied = applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE);
  assert.equal(applied.status, 'repaired');
  assert.match(applied.revision, HEX64);
  assert.match(applied.snapshotRevision, HEX64);
  assert.deepEqual(applied.changes, plan.changes);
  assert.deepEqual(applied.findings, plan.findings);
  assert.equal(applied.snapshotRevision, sha(JSON.stringify(expected)));
  const read = readMarkdownSnapshot(root);
  assert.equal(read.status, 'ok');
  assert.equal(read.revision, applied.revision);
  assert.deepEqual(read.snapshot, expected);
  assert.equal(read.snapshot.documents.find((entry) => entry.path === '.agents/coord/notes/a.md').id, ID_C);
  const after = docPaths.map((path) => fileBytes(join(root, ...path.split('/'))));
  assert.deepEqual(after, before);
  const fresh = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assert.equal(fresh.status, 'none');
  assert.notEqual(fresh.planId, plan.planId);
  assert.deepEqual(fresh.changes, []);
  assert.deepEqual(fresh.findings, []);
  const noop = withWriteForbidden(() => applyMarkdownRepair(root, fresh.planId, ['coord'], COMPLETE));
  assert.equal(noop.status, 'unchanged');
  assert.equal(noop.revision, read.revision);
  assert.equal(noop.snapshotRevision, sha(JSON.stringify(read.snapshot)));
  assert.deepEqual(noop.changes, []);
  assert.deepEqual(noop.findings, []);
  const snapshotBytes = fileBytes(markdownSnapshotPath(root));
  const repeated = expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE)),
    'stale_plan',
  );
  assert.equal(repeated.message.includes(root), false);
  assert.deepEqual(fileBytes(markdownSnapshotPath(root)), snapshotBytes);
  const noopAgain = withWriteForbidden(() => applyMarkdownRepair(root, fresh.planId, ['coord'], COMPLETE));
  assert.deepEqual(noopAgain, noop);
});

test('apply repairs missing, corrupt and incompatible snapshots explicitly', (t) => {
  const scenarios = [
    { setup: () => {}, snapshot: { status: 'missing', reason: null } },
    {
      setup: (root) => writeRawText(root, '{"format":'),
      snapshot: { status: 'corrupt', reason: 'invalid_json' },
    },
    {
      setup: (root) => writeRawText(root, JSON.stringify({ storeVersion: 2 })),
      snapshot: { status: 'incompatible', reason: 'unsupported_store_version' },
    },
  ];
  for (const scenario of scenarios) {
    const root = tmpRoot(t);
    buildTree(root);
    scenario.setup(root);
    const plan = previewMarkdownRepair(root, ['coord'], COMPLETE);
    assert.equal(plan.status, 'repair');
    assert.deepEqual(plan.snapshot, scenario.snapshot);
    const result = applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE);
    assert.equal(result.status, 'repaired');
    assert.ok(result.changes.every((change) => change.kind === 'added'));
    const read = readMarkdownSnapshot(root);
    assert.equal(read.status, 'ok');
    assert.deepEqual(read.snapshot, canonicalIndex(root));
    assert.equal(result.snapshotRevision, sha(JSON.stringify(read.snapshot)));
    assert.equal(result.revision, read.revision);
  }
});

test('apply reports structural findings as unresolved and preserves ambiguous ids', (t) => {
  const root = tmpRoot(t);
  const xBody = '# X\nSECRET-X-BODY-MARKER\n';
  const zBody = '# Z\nSECRET-Z-BODY-MARKER\n';
  areaFiles(root, 'coord', {
    'charter.md': doc({ id: ID_A, key: 'charter', kind: 'charter' }, '# Charter\n'),
    'notes/x.md': doc({
      id: ID_B, key: 'note-x', kind: 'note', owner: 'ghost', links: [ID_STALE], sources: ['src/missing.js'],
    }, xBody),
    'notes/y.md': doc({ id: ID_C, key: 'note-y', kind: 'note' }, '# Y\n'),
    'notes/z.md': doc({ id: ID_C, key: 'note-z', kind: 'note' }, zBody),
    'notes/broken.md': '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBROKEN-BODY-MARKER\n',
    'node.json': '{"secret":"PRIVATE-NODE-MARKER"}',
    'prompts/p.md': 'PRIVATE-PROMPT-MARKER',
  });
  const options = { completeAreas: true, owners: ['coordination'], sources: ['src/known.js'] };
  const before = new Map(['notes/x.md', 'notes/z.md', 'notes/broken.md']
    .map((rel) => [rel, fileBytes(join(root, 'coord', ...rel.split('/')))]));
  const plan = previewMarkdownRepair(root, ['coord'], options);
  const result = applyMarkdownRepair(root, plan.planId, ['coord'], options);
  assert.equal(result.status, 'repaired');
  assert.deepEqual(result.findings, plan.findings);
  const codes = result.findings.map((finding) => finding.code);
  for (const code of ['duplicate_id', 'invalid_document', 'missing_source', 'stale_link', 'unknown_owner']) {
    assert.equal(codes.includes(code), true, `missing unresolved finding ${code}`);
  }
  assert.equal(codes.includes('index_mismatch'), false);
  const snapshot = readMarkdownSnapshot(root).snapshot;
  for (const path of ['.agents/coord/notes/y.md', '.agents/coord/notes/z.md']) {
    assert.equal(snapshot.documents.find((entry) => entry.path === path).ambiguous, true);
  }
  assert.ok(snapshot.findings.some((finding) => finding.code === 'duplicate_id' && finding.id === ID_C));
  assert.equal(snapshot.findings.some((finding) => finding.code === 'invalid_document'), true);
  for (const [rel, bytes] of before) {
    assert.deepEqual(fileBytes(join(root, 'coord', ...rel.split('/'))), bytes);
  }
  const forbidden = [
    'SECRET-X-BODY-MARKER', 'SECRET-Z-BODY-MARKER', 'BROKEN-BODY-MARKER',
    'PRIVATE-NODE-MARKER', 'PRIVATE-PROMPT-MARKER', root,
    root.replaceAll('\\', '/'), root.replaceAll('\\', '\\\\'),
  ];
  assertNoLeak(result, forbidden);
  assertNoLeak(plan, forbidden);
});

test('apply refuses malformed ids, stale plans and changed inputs without writing', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  for (const badId of [undefined, null, 42, '', 'abc', 'A'.repeat(64), 'g'.repeat(64), '0'.repeat(63)]) {
    withOverrides({ store: { lstatSync: () => { throw new Error('must not touch fs'); } } }, () => {
      expectMemoryError(() => applyMarkdownRepair(root, badId, ['coord'], COMPLETE), 'invalid_plan');
    });
  }
  const plan = previewMarkdownRepair(root, ['coord'], COMPLETE);
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(root, plan.planId, ['coord'])),
    'incomplete_scope',
  );
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(
      root, plan.planId, ['coord'], { completeAreas: true, owners: 'coord' },
    )),
    'invalid_options',
  );
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(
      root, plan.planId, ['coord'], { completeAreas: true, sources: [''] },
    )),
    'invalid_options',
  );
  const note = join(root, 'coord', 'notes', 'a.md');
  const changedBody = doc({
    id: ID_C, key: 'note-a', kind: 'note', links: [ID_A], sources: ['src/a.js'],
  }, '# Note A changed\n');
  writeFileSync(note, changedBody);
  const stale = expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE)),
    'stale_plan',
  );
  assert.equal(stale.message.includes(root), false);
  assert.equal(fileBytes(note).toString('utf8'), changedBody);
  assert.equal(existsSync(join(root, '_meta')), false);

  const inputRoot = tmpRoot(t);
  buildTree(inputRoot);
  buildOtherTree(inputRoot);
  const inputOptions = { completeAreas: true, owners: ['alpha'], sources: ['src/x.js'] };
  const inputPlan = previewMarkdownRepair(inputRoot, ['coord', 'other'], inputOptions);
  const changedInputs = [
    [inputRoot, ['coord'], inputOptions],
    [inputRoot, ['coord', 'other'], { ...inputOptions, pathPrefix: 'memory' }],
    [inputRoot, ['coord', 'other'], { ...inputOptions, owners: ['beta'] }],
    [inputRoot, ['coord', 'other'], { ...inputOptions, sources: ['src/y.js'] }],
  ];
  for (const [agentsRoot, areas, options] of changedInputs) {
    expectMemoryError(
      () => withWriteForbidden(() => applyMarkdownRepair(agentsRoot, inputPlan.planId, areas, options)),
      'stale_plan',
    );
  }
  const otherRoot = tmpRoot(t);
  buildTree(otherRoot);
  buildOtherTree(otherRoot);
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(
      otherRoot, inputPlan.planId, ['coord', 'other'], inputOptions,
    )),
    'stale_plan',
  );
  assert.equal(existsSync(join(inputRoot, '_meta')), false);
  assert.equal(existsSync(join(otherRoot, '_meta')), false);

  const stateRoot = tmpRoot(t);
  buildTree(stateRoot);
  const statePlan = previewMarkdownRepair(stateRoot, ['coord'], COMPLETE);
  const stateDocs = collectMarkdownDocuments(stateRoot, ['coord']);
  publishMarkdownSnapshot(stateRoot, buildMarkdownIndex(stateDocs), {
    expectedRevision: null,
    documents: stateDocs,
  });
  const newerBytes = fileBytes(markdownSnapshotPath(stateRoot));
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(
      stateRoot, statePlan.planId, ['coord'], COMPLETE,
    )),
    'stale_plan',
  );
  assert.deepEqual(fileBytes(markdownSnapshotPath(stateRoot)), newerBytes);
});

test('apply CAS-refuses a snapshot published during collection without overwriting it', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const plan = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assert.equal(plan.status, 'repair');
  const concurrentIndex = buildMarkdownIndex([
    {
      path: '.agents/coord/notes/a.md',
      content: doc({ id: ID_C, key: 'note-a', kind: 'note' }, '# Concurrent\n'),
    },
  ]);
  const notes = join(root, 'coord', 'notes');
  let injected = false;
  withOverrides({
    memory: {
      readdirSync: (path) => {
        if (path === notes && !injected) {
          injected = true;
          writeRawText(root, `${JSON.stringify(envelopeFor(concurrentIndex))}\n`);
        }
        return realReaddir(path);
      },
    },
  }, () => expectStoreError(
    () => applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE),
    'stale_write',
  ));
  assert.equal(injected, true);
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, concurrentIndex);
});

test('apply refuses incomplete or unsafe traversal and unsafe snapshot paths without writing', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(root, 'a'.repeat(64), ['coord', 'ghost'], COMPLETE)),
    'incomplete_scan',
  );
  assert.equal(existsSync(join(root, '_meta')), false);
  const charterPath = join(root, 'coord', 'charter.md');
  expectMemoryError(
    () => withWriteForbidden(() => withOverrides({
      store: {
        lstatSync: (path) => path === charterPath ? fakeStats({ kind: 'symlink' }) : realLstat(path),
      },
    }, () => applyMarkdownRepair(root, 'b'.repeat(64), ['coord'], COMPLETE))),
    'unsafe_path',
    { cause: true },
  );
  assert.equal(existsSync(join(root, '_meta')), false);

  const unsafeRoot = tmpRoot(t);
  buildTree(unsafeRoot);
  const snapshotPath = markdownSnapshotPath(unsafeRoot);
  mkdirSync(snapshotPath, { recursive: true });
  const sentinel = join(snapshotPath, 'sentinel.txt');
  writeFileSync(sentinel, 'keep');
  expectMemoryError(
    () => withWriteForbidden(() => applyMarkdownRepair(unsafeRoot, 'c'.repeat(64), ['coord'], COMPLETE)),
    'unsafe_path',
  );
  assert.equal(fileBytes(sentinel).toString('utf8'), 'keep');
});

test('repeated apply of a current no-change plan is a write-free unchanged result', (t) => {
  const root = tmpRoot(t);
  buildTree(root);
  const documents = collectMarkdownDocuments(root, ['coord']);
  const index = buildMarkdownIndex(documents);
  publishMarkdownSnapshot(root, index, { expectedRevision: null, documents });
  const plan = previewMarkdownRepair(root, ['coord'], COMPLETE);
  assert.equal(plan.status, 'none');
  const before = fileBytes(markdownSnapshotPath(root));
  const first = withWriteForbidden(() => applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE));
  const second = withWriteForbidden(() => applyMarkdownRepair(root, plan.planId, ['coord'], COMPLETE));
  assert.equal(first.status, 'unchanged');
  assert.deepEqual(second, first);
  assert.equal(first.snapshotRevision, sha(JSON.stringify(index)));
  assert.equal(first.revision, readMarkdownSnapshot(root).revision);
  assert.deepEqual(fileBytes(markdownSnapshotPath(root)), before);
});
