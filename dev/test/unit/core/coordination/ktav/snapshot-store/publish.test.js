// Publish-contract tests for the derived Markdown snapshot store
// (snapshot-store.js). Covers argument/structural validation ordering, the
// private exclusive temp-open regression, stale-write/rebuild/corruption
// replacement, unsafe-path substitution with recursive directory creation and
// EEXIST tolerance, and mutex failure mapping. Injected fs failures and temp
// ownership live in atomic.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  constants as fsConstants, existsSync, mkdirSync, openSync as realOpenBinding,
  readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join as joinPath } from 'node:path';
import { MutexTimeoutError } from '../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { buildMarkdownIndex } from '../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { markdownSnapshotPath, publishMarkdownSnapshot, readMarkdownSnapshot } from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  ID_B, doc, expectSnapshotError, fakeStats, fileBytes, rich2Documents, rich2Snapshot,
  richDocuments, richSnapshot, shaBytes, tmpRoot, withDeps, writeRawText,
} from './fixtures.js';

import { lstatSync as realLstatBinding } from 'node:fs';

const snapshotFile = (root) => markdownSnapshotPath(root);
const metaOf = (root) => joinPath(root, '_meta');
const locksOf = (root) => joinPath(metaOf(root), 'locks');

test('publish argument and structural validation happens before any filesystem work', (t) => {
  const root = tmpRoot(t);
  const snap = richSnapshot();

  for (const options of [null, ['x'], 'nope']) {
    expectSnapshotError(() => publishMarkdownSnapshot(root, snap, options), 'invalid_request');
  }
  for (const expectedRevision of ['ABC', 'a'.repeat(63), 42, {}]) {
    expectSnapshotError(
      () => publishMarkdownSnapshot(root, snap, { expectedRevision }),
      'invalid_request',
    );
  }
  for (const documents of [null, 'x']) {
    expectSnapshotError(() => publishMarkdownSnapshot(root, snap, { documents }), 'invalid_request');
  }
  // documents that cannot be built -> invalid_snapshot WITH cause
  expectSnapshotError(
    () => publishMarkdownSnapshot(root, snap, { documents: [null] }),
    'invalid_snapshot',
    { cause: true },
  );
  expectSnapshotError(
    () => publishMarkdownSnapshot(root, snap, { documents: [{ path: '/abs/path.md', content: '# x\n' }] }),
    'invalid_snapshot',
    { cause: true },
  );
  // snapshot is not a plain object -> invalid_snapshot without cause
  expectSnapshotError(
    () => publishMarkdownSnapshot(root, 'not-an-object', { documents: richDocuments() }),
    'invalid_snapshot',
  );
  // snapshot built from a different document (ID_B at other/b.md) -> mismatch
  const otherSnapshot = buildMarkdownIndex([
    { path: 'other/b.md', content: doc({ id: ID_B, key: 'note-b' }, '# B\n') },
  ]);
  assert.equal(otherSnapshot.documents.some((record) => record.path === 'other/b.md'), true);
  expectSnapshotError(
    () => publishMarkdownSnapshot(root, otherSnapshot, { documents: richDocuments() }),
    'invalid_snapshot',
  );
  // empty snapshot object without documents -> validator rejects it
  expectSnapshotError(() => publishMarkdownSnapshot(root, {}), 'invalid_snapshot');
  // expectedRevision is checked before documents
  expectSnapshotError(
    () => publishMarkdownSnapshot(root, snap, { expectedRevision: 'ABC', documents: null }),
    'invalid_request',
  );

  assert.equal(existsSync(metaOf(root)), false, 'validation must not touch the filesystem');
  assert.deepEqual(readdirSync(root), []);
});

test('publish creates a private exclusive temp via O_EXCL|O_CREAT|O_WRONLY, mode 0o600', (t) => {
  const root = tmpRoot(t);
  const file = snapshotFile(root);
  const captured = [];
  const result = withDeps({
    openSync(path, flags, ...rest) {
      captured.push({ path: String(path), flags, mode: rest[0] });
      return realOpenBinding(path, flags, ...rest);
    },
  }, () => publishMarkdownSnapshot(root, richSnapshot(), { documents: richDocuments() }));

  assert.equal(result.status, 'published');
  assert.match(result.revision, /^[0-9a-f]{64}$/);
  const tempOpens = captured.filter((call) => call.path.endsWith('.tmp'));
  assert.equal(tempOpens.length, 1, 'exactly one temp open expected');
  const tempCall = tempOpens[0];
  const expectedPrefix = `${file}.${process.pid}.`;
  assert.equal(tempCall.path.startsWith(expectedPrefix), true, `temp prefix: ${tempCall.path}`);
  assert.equal(tempCall.path.endsWith('.tmp'), true);
  assert.equal(tempCall.mode, 0o600);
  const wanted = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  assert.equal((tempCall.flags & wanted) === wanted, true, `flags include O_WRONLY|O_CREAT|O_EXCL: ${tempCall.flags}`);
  if (fsConstants.O_NOFOLLOW !== undefined) {
    assert.equal((tempCall.flags & fsConstants.O_NOFOLLOW) === fsConstants.O_NOFOLLOW, true);
  }
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
  assert.deepEqual(readdirSync(locksOf(root)), []);
  assert.equal(readdirSync(metaOf(root)).some((name) => name.endsWith('.tmp')), false);
});

test('stale writes, rebuilds over corrupt/incompatible bytes, and missing-file recovery', (t) => {
  const root = tmpRoot(t);
  const file = snapshotFile(root);
  const snap1 = richSnapshot();
  const snap2 = rich2Snapshot();
  const r1 = publishMarkdownSnapshot(root, snap1, { documents: richDocuments() });
  assert.equal(r1.status, 'published');
  const r2 = publishMarkdownSnapshot(root, snap2, { expectedRevision: r1.revision, documents: rich2Documents() });
  assert.equal(r2.status, 'published');

  // stale: old expectedRevision over a newer snapshot
  const stale = expectSnapshotError(
    () => publishMarkdownSnapshot(root, snap1, { expectedRevision: r1.revision }),
    'stale_write',
  );
  assert.equal(stale.cause, undefined);
  assert.equal(readMarkdownSnapshot(root).revision, r2.revision);
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, snap2);

  // stale: omitted expectedRevision is NOT "accept anything" over an existing file
  expectSnapshotError(
    () => publishMarkdownSnapshot(root, snap1, {}),
    'stale_write',
  );
  assert.equal(readMarkdownSnapshot(root).revision, r2.revision);

  // corrupt bytes: read reports corrupt with the raw revision; publishing over it
  // with that revision as expected succeeds
  writeRawText(root, '{"format":');
  const corruptRead = readMarkdownSnapshot(root);
  assert.equal(corruptRead.status, 'corrupt');
  assert.equal(corruptRead.revision, shaBytes(fileBytes(file)));
  const republished = publishMarkdownSnapshot(root, snap1, {
    expectedRevision: corruptRead.revision,
    documents: richDocuments(),
  });
  assert.equal(republished.status, 'published');
  const afterCorruptRead = readMarkdownSnapshot(root);
  assert.equal(afterCorruptRead.status, 'ok');
  assert.deepEqual(afterCorruptRead.snapshot, snap1);

  // incompatible store version: same replacement contract, no documents needed
  writeRawText(root, JSON.stringify({ storeVersion: 2 }));
  const incompatibleRead = readMarkdownSnapshot(root);
  assert.equal(incompatibleRead.status, 'incompatible');
  assert.equal(typeof incompatibleRead.revision, 'string');
  const overIncompatible = publishMarkdownSnapshot(root, snap2, {
    expectedRevision: incompatibleRead.revision,
  });
  assert.equal(overIncompatible.status, 'published');
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, snap2);

  // missing file: read reports revision null, expectedRevision null publishes
  rmSync(file);
  assert.equal(readMarkdownSnapshot(root).revision, null);
  const recreated = publishMarkdownSnapshot(root, snap1, { expectedRevision: null });
  assert.equal(recreated.status, 'published');
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, snap1);
});

test('publish refuses unsafe path substitutions and leaves bytes untouched', (t) => {
  // agents root is a regular file
  const fileRoot = tmpRoot(t);
  const rootAsFile = joinPath(fileRoot, 'agents-root');
  writeFileSync(rootAsFile, 'i-am-a-file');
  const rootBytes = fileBytes(rootAsFile);
  expectSnapshotError(
    () => publishMarkdownSnapshot(rootAsFile, richSnapshot(), { documents: richDocuments() }),
    'unsafe_path',
  );
  assert.deepEqual(fileBytes(rootAsFile), rootBytes);

  // _meta is a regular file
  const metaRoot = tmpRoot(t);
  const metaAsFile = metaOf(metaRoot);
  writeFileSync(metaAsFile, 'not a dir');
  const metaBytes = fileBytes(metaAsFile);
  expectSnapshotError(
    () => publishMarkdownSnapshot(metaRoot, richSnapshot(), { documents: richDocuments() }),
    'unsafe_path',
  );
  assert.deepEqual(fileBytes(metaAsFile), metaBytes);

  // _meta/locks is a regular file
  const locksRoot = tmpRoot(t);
  mkdirSync(metaOf(locksRoot), { recursive: true });
  const locksAsFile = locksOf(locksRoot);
  writeFileSync(locksAsFile, 'not a dir');
  const locksBytes = fileBytes(locksAsFile);
  expectSnapshotError(
    () => publishMarkdownSnapshot(locksRoot, richSnapshot(), { documents: richDocuments() }),
    'unsafe_path',
  );
  assert.deepEqual(fileBytes(locksAsFile), locksBytes);

  // snapshot path is a directory with a child
  const dirRoot = tmpRoot(t);
  mkdirSync(joinPath(dirRoot, '_meta', 'markdown-index.json'), { recursive: true });
  const child = joinPath(dirRoot, '_meta', 'markdown-index.json', 'child.txt');
  writeFileSync(child, 'kept');
  expectSnapshotError(
    () => publishMarkdownSnapshot(dirRoot, richSnapshot(), { documents: richDocuments() }),
    'unsafe_path',
  );
  assert.deepEqual(fileBytes(child), Buffer.from('kept'));

  // snapshot path is a real symlink to a sentinel (fall back to fake lstat when
  // the platform refuses symlink creation)
  const linkRoot = tmpRoot(t);
  mkdirSync(metaOf(linkRoot), { recursive: true });
  const sentinel = joinPath(metaOf(linkRoot), 'sentinel.txt');
  writeFileSync(sentinel, 'sentinel bytes');
  const snapshotPath = joinPath(metaOf(linkRoot), 'markdown-index.json');
  let linked = true;
  try {
    symlinkSync(sentinel, snapshotPath, 'file');
  } catch {
    linked = false;
  }
  const publishLinked = () => publishMarkdownSnapshot(linkRoot, richSnapshot(), { documents: richDocuments() });
  if (linked) {
    expectSnapshotError(publishLinked, 'unsafe_path');
    assert.deepEqual(fileBytes(sentinel), Buffer.from('sentinel bytes'));
    assert.equal(existsSync(snapshotPath), true);
  } else {
    const sentinelBytes = fileBytes(sentinel);
    expectSnapshotError(() => withDeps({
      lstatSync: (path) => (String(path) === String(snapshotPath)
        ? fakeStats({ kind: 'symlink' })
        : realLstatBinding(path)),
    }, publishLinked), 'unsafe_path');
    assert.deepEqual(fileBytes(sentinel), sentinelBytes);
  }
});

test('publish creates nested roots recursively and tolerates existing directories (EEXIST)', (t) => {
  const base = tmpRoot(t);
  const deep = joinPath(base, 'deep', 'nested');
  const snap1 = richSnapshot();
  const snap2 = rich2Snapshot();
  const first = publishMarkdownSnapshot(deep, snap1, { documents: richDocuments() });
  assert.equal(first.status, 'published');
  assert.equal(readMarkdownSnapshot(deep).status, 'ok');
  // publish again over the existing _meta/locks directories
  const second = publishMarkdownSnapshot(deep, snap2, {
    expectedRevision: first.revision,
    documents: rich2Documents(),
  });
  assert.equal(second.status, 'published');
  assert.deepEqual(readMarkdownSnapshot(deep).snapshot, snap2);

  // an already-created empty root publishes fine (meta creation path)
  const emptyRoot = tmpRoot(t);
  mkdirSync(emptyRoot, { recursive: true });
  const emptyResult = publishMarkdownSnapshot(emptyRoot, snap1, { documents: richDocuments() });
  assert.equal(emptyResult.status, 'published');
  assert.deepEqual(readMarkdownSnapshot(emptyRoot).snapshot, snap1);
});

test('locks directory vanishing after creation is refused, then recovers without injection', (t) => {
  const root = tmpRoot(t);
  expectSnapshotError(() => withDeps({
    lstatSync: (path) => (String(path).endsWith('locks')
      ? null
      : realLstatBinding(path)),
  }, () => publishMarkdownSnapshot(root, richSnapshot(), { documents: richDocuments() })), 'unsafe_path');

  // without the injection the same root publishes (file absent -> expectedRevision null)
  const result = publishMarkdownSnapshot(root, richSnapshot(), { documents: richDocuments() });
  assert.equal(result.status, 'published');
  assert.equal(result.snapshotRevision.length, 64);
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, richSnapshot());
});

test('mutex timeout maps to snapshot_locked with cause; other mutex errors to publication_failed', (t) => {
  const root = tmpRoot(t);
  const snap1 = richSnapshot();
  const snap2 = rich2Snapshot();
  const initial = publishMarkdownSnapshot(root, snap1, { documents: richDocuments() });
  const file = snapshotFile(root);
  const before = fileBytes(file);

  const locked = expectSnapshotError(
    () => withDeps({
      withMutexAt: () => { throw new MutexTimeoutError('test'); },
    }, () => publishMarkdownSnapshot(root, snap2, { expectedRevision: initial.revision })),
    'snapshot_locked',
    { cause: true },
  );
  assert.ok(locked.cause instanceof MutexTimeoutError);
  assert.deepEqual(fileBytes(file), before);
  const stillOk = readMarkdownSnapshot(root);
  assert.equal(stillOk.status, 'ok');
  assert.deepEqual(stillOk.snapshot, snap1);

  const failed = expectSnapshotError(
    () => withDeps({
      withMutexAt: () => { throw new Error('mutex exploded'); },
    }, () => publishMarkdownSnapshot(root, snap2, { expectedRevision: initial.revision })),
    'publication_failed',
    { cause: true },
  );
  assert.equal(failed.cause.message, 'mutex exploded');
  assert.deepEqual(fileBytes(file), before);
  assert.deepEqual(readMarkdownSnapshot(root).snapshot, snap1);
});
