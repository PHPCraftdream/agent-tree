// Sync/rebuild-contract tests for the portable memory snapshot layer
// (sync.js). Covers: canonical first sync and change diffing, pathPrefix
// forwarding, idempotent re-sync, same-size/mtime-hidden edits, rename/copy/
// delete pipelines, fail-closed aborts that preserve the previous snapshot,
// refusal over unsafe stored snapshot paths, stale_write CAS protection
// (including from a missing snapshot), rebuild after loss/corruption/
// incompatible snapshots, and store error propagation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildMarkdownIndex, syncMarkdownIndex } from '../../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { MutexTimeoutError } from '../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import {
  ID_A, ID_B, ID_C, areaFiles, doc, envelopeFor, expectMemoryError, expectStoreError,
  fakeStats, fileBytes, join as joinPath, markdownSnapshotPath, realLstat, realReaddir,
  realWithMutexAt, readMarkdownSnapshot, rebuildMarkdownMemory, sha, snapshotStoreDeps,
  syncMarkdownMemory, tmpRoot, withOverrides, writeRawText,
} from './fixtures.js';
import { collectMarkdownDocuments } from '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';

const FIX = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
const charter = () => doc({ id: ID_A, key: 'charter', kind: 'charter' }, '# Charter\n');
const noteB = (text) => doc({ id: ID_B, key: 'note-b', kind: 'note' }, text);
const noteC = () => doc({ id: ID_C, key: 'note-c', kind: 'note', links: [ID_A] }, '# Note C\n');

const COMPLETE = { completeAreas: true };

function baseTree(root) {
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'notes/a.md': noteC(),
    'tasks/done/old.md': '# Legacy\n',
    'prompts/p.md': '# Prompt\n',
    'prompt-journal/pj.md': '# Journal\n',
    'node.json': '{}',
  });
}

const collect = (root, options) => collectMarkdownDocuments(root, ['coord'], options);
const snapshotIs = (root, expected) => {
  const read = readMarkdownSnapshot(root);
  assert.equal(read.status, 'ok');
  assert.deepEqual(read.snapshot, expected);
};

test('first sync publishes the canonical snapshot and reports all additions', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const documents = collect(root);
  const expectedIndex = buildMarkdownIndex(documents);
  const result = syncMarkdownMemory(root, ['coord'], COMPLETE);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.previous, { status: 'missing', reason: null });
  assert.match(result.revision, /^[0-9a-f]{64}$/);
  assert.match(result.snapshotRevision, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.changes, syncMarkdownIndex(buildMarkdownIndex([]), documents).changes);
  assert.ok(result.changes.every((change) => change.kind === 'added'));
  assert.deepEqual(result.changes.map((change) => change.path), documents.map((entry) => entry.path));
  snapshotIs(root, expectedIndex);
  assert.equal(result.snapshotRevision, sha(JSON.stringify(expectedIndex)));
  const record = expectedIndex.documents.find((entry) => entry.path === '.agents/coord/notes/a.md');
  assert.equal(record.contentHash, sha(noteC()));
  const stored = expectedIndex.documents.find((entry) => entry.path === '.agents/coord/charter.md');
  assert.equal(stored.id, ID_A);
  const paths = expectedIndex.documents.map((entry) => entry.path);
  for (const excluded of ['.agents/coord/prompts/p.md', '.agents/coord/prompt-journal/pj.md', '.agents/coord/node.json']) {
    assert.equal(paths.includes(excluded), false, `${excluded} must not be in the snapshot`);
  }
  assert.equal(fileBytes(join(root, 'coord', 'notes', 'a.md')).toString('utf8'), noteC());
});

test('options.pathPrefix is forwarded through sync into the published snapshot', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const result = syncMarkdownMemory(root, ['coord'], { pathPrefix: 'memory', completeAreas: true });
  assert.equal(result.status, 'published');
  const expectedIndex = buildMarkdownIndex(collect(root, { pathPrefix: 'memory' }));
  assert.ok(expectedIndex.documents.every((entry) => entry.path.startsWith('memory/coord/')));
  snapshotIs(root, expectedIndex);
});

test('an unchanged second sync reports no changes and keeps the revision', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const first = syncMarkdownMemory(root, ['coord'], COMPLETE);
  const second = syncMarkdownMemory(root, ['coord'], COMPLETE);
  assert.deepEqual(second.previous, { status: 'ok', reason: null });
  assert.deepEqual(second.changes, []);
  assert.equal(second.revision, first.revision);
  assert.equal(second.snapshotRevision, first.snapshotRevision);
  snapshotIs(root, buildMarkdownIndex(collect(root)));
});

test('same-size, same-mtime edits are still detected as changed', (t) => {
  const root = tmpRoot(t);
  const note = join(root, 'coord', 'notes', 'a.md');
  areaFiles(root, 'coord', { 'charter.md': charter(), 'notes/a.md': noteB('# Note AAA\n') });
  const first = syncMarkdownMemory(root, ['coord'], COMPLETE);
  utimesSync(note, FIX, FIX);
  const before = realLstat(note);
  writeFileSync(note, noteB('# Note BBB\n'));
  utimesSync(note, FIX, FIX);
  const after = realLstat(note);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  const result = syncMarkdownMemory(root, ['coord'], COMPLETE);
  assert.notEqual(result.revision, first.revision);
  snapshotIs(root, buildMarkdownIndex(collect(root)));
  const record = readMarkdownSnapshot(root).snapshot.documents.find((entry) => entry.path === '.agents/coord/notes/a.md');
  assert.equal(record.contentHash, sha(noteB('# Note BBB\n')));
  assert.equal(fileBytes(note).toString('utf8'), noteB('# Note BBB\n'));
});

test('rename, copy and delete are classified across successive syncs', (t) => {
  const root = tmpRoot(t);
  const notes = join(root, 'coord', 'notes');
  areaFiles(root, 'coord', {
    'charter.md': charter(),
    'notes/m1.md': noteB('# M1\n'),
    'notes/m2.md': doc({ id: ID_C, key: 'm2', kind: 'note' }, '# M2\n'),
  });
  syncMarkdownMemory(root, ['coord'], COMPLETE);
  const m1Path = '.agents/coord/notes/m1.md';
  const m1rPath = '.agents/coord/notes/m1r.md';
  const copyPath = '.agents/coord/notes/m1copy.md';

  renameSync(join(notes, 'm1.md'), join(notes, 'm1r.md'));
  const renamed = syncMarkdownMemory(root, ['coord'], COMPLETE).changes.find((change) => change.kind === 'renamed');
  assert.deepEqual(renamed, { kind: 'renamed', from: m1Path, to: m1rPath, id: ID_B, contentChanged: false });

  writeFileSync(join(notes, 'm1copy.md'), noteB('# M1\n'));
  const copyResult = syncMarkdownMemory(root, ['coord'], COMPLETE);
  assert.deepEqual(copyResult.changes.find((change) => change.kind === 'copied'),
    { kind: 'copied', from: m1rPath, path: copyPath, id: ID_B });
  const snapshot = readMarkdownSnapshot(root).snapshot;
  assert.ok(snapshot.findings.some((finding) => finding.code === 'duplicate_id' && finding.id === ID_B));
  for (const path of [m1rPath, copyPath]) {
    assert.equal(snapshot.documents.find((entry) => entry.path === path).ambiguous, true);
  }

  rmSync(join(notes, 'm1copy.md'));
  const deleted = syncMarkdownMemory(root, ['coord'], COMPLETE).changes.find((change) => change.kind === 'deleted');
  assert.deepEqual(deleted, { kind: 'deleted', path: copyPath, id: ID_B });
  assert.equal(readMarkdownSnapshot(root).snapshot.documents.some((entry) => entry.path === copyPath), false);
  assert.deepEqual(syncMarkdownMemory(root, ['coord'], COMPLETE).changes, []);
});

test('failed collection aborts sync and preserves the previous snapshot', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  syncMarkdownMemory(root, ['coord'], COMPLETE);
  const snapshotFile = markdownSnapshotPath(root);
  const bytes = fileBytes(snapshotFile);
  const notes = join(root, 'coord', 'notes');

  expectMemoryError(() => syncMarkdownMemory(root, ['coord', 'ghost'], COMPLETE), 'incomplete_scan');
  withOverrides({ memory: { readdirSync: (path) => path === notes ? (() => { throw new Error('boom'); })() : readdirSync(path) } },
    () => expectMemoryError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'incomplete_scan', { cause: true }));
  withOverrides({ store: { lstatSync: (path) => path === join(notes, 'a.md') ? fakeStats({ kind: 'symlink' }) : realLstat(path) } },
    () => expectMemoryError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'unsafe_path'));
  assert.deepEqual(fileBytes(snapshotFile), bytes);
  snapshotIs(root, buildMarkdownIndex(collect(root)));
});

test('validation failures before the store create nothing at all', (t) => {
  const root = tmpRoot(t);
  expectMemoryError(() => syncMarkdownMemory(root, null), 'invalid_scope');
  assert.equal(existsSync(join(root, '_meta')), false);
});

test('an unsafe stored snapshot path is refused by sync and rebuild alike', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const snapshotFile = markdownSnapshotPath(root);
  mkdirSync(snapshotFile, { recursive: true });
  const sentinel = join(snapshotFile, 'sentinel.txt');
  writeFileSync(sentinel, 'keep me');
  expectMemoryError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'unsafe_path');
  expectMemoryError(() => rebuildMarkdownMemory(root, ['coord'], COMPLETE), 'unsafe_path');
  assert.equal(existsSync(sentinel), true);
});

test('a concurrent writer inside the mutex wins: sync refuses with stale_write', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const first = syncMarkdownMemory(root, ['coord'], COMPLETE);
  const concurrentIndex = buildMarkdownIndex([{ path: '.agents/coord/notes/a.md', content: '# Concurrent\n' }]);
  const concurrentBytes = () => writeRawText(root, `${JSON.stringify(envelopeFor(concurrentIndex))}\n`);
  writeFileSync(join(root, 'coord', 'notes', 'a.md'), noteB('# Note BBB\n'));
  withOverrides({
    store: { withMutexAt: (path, what, fn) => { concurrentBytes(); return realWithMutexAt(path, what, fn); } },
  }, () => expectStoreError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'stale_write'));
  snapshotIs(root, concurrentIndex);
  assert.equal(fileBytes(join(root, 'coord', 'notes', 'a.md')).toString('utf8'), noteB('# Note BBB\n'));
  assert.notEqual(readMarkdownSnapshot(root).revision, first.revision);
});

test('a snapshot appearing before a first publish is also stale_write-protected', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const concurrentIndex = buildMarkdownIndex([{ path: '.agents/coord/charter.md', content: charter() }]);
  withOverrides({
    store: { withMutexAt: (path, what, fn) => { writeRawText(root, `${JSON.stringify(envelopeFor(concurrentIndex))}\n`); return realWithMutexAt(path, what, fn); } },
  }, () => expectStoreError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'stale_write'));
  snapshotIs(root, concurrentIndex);
});

test('rebuild works over ok, lost, corrupt and incompatible snapshots', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const expectedIndex = buildMarkdownIndex(collect(root));
  const snapshotFile = markdownSnapshotPath(root);
  const revisionOf = () => readMarkdownSnapshot(root).revision;

  assert.deepEqual(syncMarkdownMemory(root, ['coord'], COMPLETE).previous, { status: 'missing', reason: null });
  let result = rebuildMarkdownMemory(root, ['coord'], COMPLETE);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.previous, { status: 'ok', reason: null });
  snapshotIs(root, expectedIndex);

  rmSync(snapshotFile);
  assert.deepEqual(readMarkdownSnapshot(root), { status: 'missing', reason: null, revision: null, snapshot: null });
  result = rebuildMarkdownMemory(root, ['coord'], COMPLETE);
  assert.deepEqual(result.previous, { status: 'missing', reason: null });
  assert.equal(result.snapshotRevision, sha(JSON.stringify(expectedIndex)));
  snapshotIs(root, expectedIndex);

  writeRawText(root, '{"format":');
  assert.equal(readMarkdownSnapshot(root).status, 'corrupt');
  result = rebuildMarkdownMemory(root, ['coord'], COMPLETE);
  assert.deepEqual(result.previous, { status: 'corrupt', reason: 'invalid_json' });
  snapshotIs(root, expectedIndex);
  assert.notEqual(revisionOf(), null);

  writeRawText(root, JSON.stringify({ storeVersion: 2 }));
  assert.deepEqual(readMarkdownSnapshot(root), { status: 'incompatible', reason: 'unsupported_store_version', revision: sha(JSON.stringify({ storeVersion: 2 })), snapshot: null });
  result = rebuildMarkdownMemory(root, ['coord'], COMPLETE);
  assert.deepEqual(result.previous, { status: 'incompatible', reason: 'unsupported_store_version' });
  snapshotIs(root, expectedIndex);
});

test('sync recovers from a corrupt snapshot by diffing against an empty index', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const expectedIndex = buildMarkdownIndex(collect(root));
  writeRawText(root, '{"format":');
  const result = syncMarkdownMemory(root, ['coord'], COMPLETE);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.previous, { status: 'corrupt', reason: 'invalid_json' });
  assert.ok(result.changes.every((change) => change.kind === 'added'));
  snapshotIs(root, expectedIndex);
});

test('a mutex timeout propagates as snapshot_locked and preserves the snapshot', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const first = syncMarkdownMemory(root, ['coord'], COMPLETE);
  const bytes = fileBytes(markdownSnapshotPath(root));
  withOverrides({ store: { withMutexAt: () => { throw new MutexTimeoutError('test'); } } },
    () => expectStoreError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'snapshot_locked', { cause: true }));
  assert.deepEqual(fileBytes(markdownSnapshotPath(root)), bytes);
  assert.equal(readMarkdownSnapshot(root).revision, first.revision);
});

test('an unconfirmed area list is refused and cannot wipe other areas', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  areaFiles(root, 'other', { 'charter.md': charter(), 'notes/sibling.md': '# Sibling\n' });
  syncMarkdownMemory(root, ['coord', 'other'], COMPLETE);
  const bytes = fileBytes(markdownSnapshotPath(root));
  expectMemoryError(() => syncMarkdownMemory(root, ['coord']), 'incomplete_scope');
  expectMemoryError(() => syncMarkdownMemory(root, ['coord'], { completeAreas: false }), 'incomplete_scope');
  expectMemoryError(() => rebuildMarkdownMemory(root, ['coord']), 'incomplete_scope');
  assert.deepEqual(fileBytes(markdownSnapshotPath(root)), bytes);
  snapshotIs(root, buildMarkdownIndex(collectMarkdownDocuments(root, ['coord', 'other'])));
  const selective = collectMarkdownDocuments(root, ['coord']);
  assert.ok(selective.every((entry) => entry.path.startsWith('.agents/coord/')));
  assert.deepEqual(fileBytes(markdownSnapshotPath(root)), bytes);
  const fresh = tmpRoot(t);
  areaFiles(fresh, 'coord', { 'charter.md': charter() });
  expectMemoryError(() => syncMarkdownMemory(fresh, ['coord']), 'incomplete_scope');
  assert.equal(existsSync(join(fresh, '_meta')), false);
});

test('a confirmed empty area list legitimately clears the snapshot', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  syncMarkdownMemory(root, ['coord'], COMPLETE);
  const result = syncMarkdownMemory(root, [], COMPLETE);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.previous, { status: 'ok', reason: null });
  assert.ok(result.changes.length > 0 && result.changes.every((change) => change.kind === 'deleted'));
  snapshotIs(root, buildMarkdownIndex([]));

  areaFiles(root, 'coord', { 'charter.md': charter() });
  syncMarkdownMemory(root, ['coord'], COMPLETE);
  const rebuilt = rebuildMarkdownMemory(root, [], COMPLETE);
  assert.equal(rebuilt.status, 'published');
  assert.deepEqual(rebuilt.previous, { status: 'ok', reason: null });
  snapshotIs(root, buildMarkdownIndex([]));

  const fresh = tmpRoot(t);
  const empty = rebuildMarkdownMemory(fresh, [], COMPLETE);
  assert.equal(empty.status, 'published');
  assert.deepEqual(empty.previous, { status: 'missing', reason: null });
  snapshotIs(fresh, buildMarkdownIndex([]));
});

// Deterministic concurrency regressions: the snapshot revision is bound
// BEFORE collection, so a writer publishing during the scan must surface as
// stale_write instead of being silently overwritten.
function raceSetup(t) {
  const root = tmpRoot(t);
  baseTree(root);
  const first = syncMarkdownMemory(root, ['coord'], COMPLETE);
  const indexB = buildMarkdownIndex([
    { path: '.agents/coord/notes/a.md', content: '# B State\n' },
    { path: '.agents/coord/charter.md', content: charter() },
  ]);
  const note = join(root, 'coord', 'notes', 'a.md');
  writeFileSync(note, noteB('# A State\n'));
  const notes = join(root, 'coord', 'notes');
  let injected = false;
  const injectB = { memory: { readdirSync: (path) => {
    if (path === notes && !injected) {
      injected = true;
      writeRawText(root, `${JSON.stringify(envelopeFor(indexB))}\n`);
    }
    return realReaddir(path);
  } } };
  return { root, first, indexB, note, injectB };
}

test('a concurrent publication during sync collection wins via stale_write', (t) => {
  const { root, first, indexB, note, injectB } = raceSetup(t);
  withOverrides(injectB, () => expectStoreError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'stale_write'));
  snapshotIs(root, indexB);
  assert.notEqual(readMarkdownSnapshot(root).revision, first.revision);
  assert.equal(fileBytes(note).toString('utf8'), noteB('# A State\n'));
});

test('a concurrent publication during rebuild collection wins via stale_write', (t) => {
  const { root, indexB, injectB } = raceSetup(t);
  withOverrides(injectB, () => expectStoreError(() => rebuildMarkdownMemory(root, ['coord'], COMPLETE), 'stale_write'));
  snapshotIs(root, indexB);
});

test('a snapshot appearing during the first collection also triggers stale_write', (t) => {
  const root = tmpRoot(t);
  baseTree(root);
  const indexB = buildMarkdownIndex([{ path: '.agents/coord/charter.md', content: charter() }]);
  const notes = join(root, 'coord', 'notes');
  let injected = false;
  withOverrides({ memory: { readdirSync: (path) => {
    if (path === notes && !injected) {
      injected = true;
      writeRawText(root, `${JSON.stringify(envelopeFor(indexB))}\n`);
    }
    return realReaddir(path);
  } } }, () => expectStoreError(() => syncMarkdownMemory(root, ['coord'], COMPLETE), 'stale_write'));
  snapshotIs(root, indexB);
});

test('joinPath re-export resolves relative to the agents root as the store does', (t) => {
  const root = tmpRoot(t);
  assert.equal(joinPath(root, '_meta', 'markdown-index.json'), markdownSnapshotPath(root));
  assert.equal(typeof snapshotStoreDeps.withMutexAt, 'function');
});
