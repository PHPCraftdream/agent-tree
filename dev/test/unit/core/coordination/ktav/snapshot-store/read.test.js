// Read-contract tests for the derived Markdown snapshot store (snapshot-store.js).
// Covers: exported constants, invalid roots, read-absence (no writes), publish/read
// round-trip with per-tree locality, corrupt/incompatible envelope matrix, injected
// read-path fs failures, and descriptor/no-follow identity regressions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  constants as fsConstants, existsSync, lstatSync as realLstatBinding,
  mkdirSync, openSync as realOpenBinding, readdirSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import {
  MARKDOWN_SNAPSHOT_FILENAME, MARKDOWN_SNAPSHOT_FORMAT, MARKDOWN_SNAPSHOT_RELATIVE_PATH,
  MARKDOWN_SNAPSHOT_STORE_VERSION, markdownSnapshotPath, publishMarkdownSnapshot,
  readMarkdownSnapshot, validateMarkdownSnapshot,
} from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  HEX, envelopeFor, expectSnapshotError, fakeStats, fileBytes, rich2Documents, rich2Snapshot,
  richDocuments, richSnapshot, sha, shaBytes, tmpRoot, withDeps, writeRawText,
} from './fixtures.js';

const NUL = String.fromCharCode(0);
const expectedFlags = fsConstants.O_NOFOLLOW !== undefined
  ? (fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW) : 'r';
const mustNotRead = () => { throw new Error('must not read'); };
const realLstat = (path) => realLstatBinding(path);

function expectRead(result, status, reason, revision = null) {
  assert.deepEqual(result, { status, reason, revision, snapshot: null });
}

function expectUnsafe(result) {
  expectRead(result, 'unsafe', 'unsafe_path');
}

function expectUnchanged(file, before, what) {
  assert.deepEqual(fileBytes(file), before, `${what}: bytes changed`);
}

// envelope for a MUTATED snapshot with a revision matching the mutated snapshot,
// so the store reaches the snapshot validator (not the integrity check)
function envelopeMatching(snapshot) {
  const envelope = { ...envelopeFor(richSnapshot()), snapshot };
  envelope.revision = sha(JSON.stringify(snapshot));
  return JSON.stringify(envelope);
}

test('exported constants and markdownSnapshotPath layout', () => {
  assert.equal(MARKDOWN_SNAPSHOT_FORMAT, 'agent-tree-markdown-index');
  assert.equal(MARKDOWN_SNAPSHOT_STORE_VERSION, 1);
  assert.equal(MARKDOWN_SNAPSHOT_FILENAME, 'markdown-index.json');
  assert.equal(MARKDOWN_SNAPSHOT_RELATIVE_PATH, '_meta/markdown-index.json');
  const base = resolvePath('sep-test', 'root');
  const expected = joinPath(base, '_meta', MARKDOWN_SNAPSHOT_FILENAME);
  assert.equal(markdownSnapshotPath(base), expected);
});

test('invalid roots throw invalid_root from read/path/publish and create nothing', (t) => {
  const root = tmpRoot(t);
  for (const bad of [undefined, null, 42, '', `x${NUL}y`]) {
    expectSnapshotError(() => readMarkdownSnapshot(bad), 'invalid_root');
    expectSnapshotError(() => markdownSnapshotPath(bad), 'invalid_root');
    expectSnapshotError(() => publishMarkdownSnapshot(bad, richSnapshot()), 'invalid_root');
  }
  assert.equal(existsSync(joinPath(root, '_meta')), false);
  assert.deepEqual(readdirSync(root), []);
});

test('read absence returns missing without writing anything', (t) => {
  const root = tmpRoot(t);
  const nested = joinPath(root, 'nope', 'deeper');
  expectRead(readMarkdownSnapshot(nested), 'missing', null);
  assert.equal(existsSync(joinPath(root, 'nope')), false);
  const empty = tmpRoot(t);
  expectRead(readMarkdownSnapshot(empty), 'missing', null);
  assert.equal(existsSync(joinPath(empty, '_meta')), false);
  mkdirSync(joinPath(empty, '_meta'));
  expectRead(readMarkdownSnapshot(empty), 'missing', null);
  assert.deepEqual(readdirSync(joinPath(empty, '_meta')), []);
});

test('publish/read round-trip, locality and expectedRevision update', (t) => {
  const rootA = tmpRoot(t);
  const rootB = tmpRoot(t);
  const snap = richSnapshot();
  mkdirSync(joinPath(rootA, '_meta'), { recursive: true });
  const foreign = joinPath(rootA, '_meta', 'foreign-note.txt');
  writeFileSync(foreign, 'keep me');
  const published = publishMarkdownSnapshot(rootA, snap, { documents: richDocuments() });
  assert.equal(published.status, 'published');
  assert.match(published.revision, HEX);
  assert.match(published.snapshotRevision, HEX);
  const file = markdownSnapshotPath(rootA);
  const expectedBytes = Buffer.from(`${JSON.stringify(envelopeFor(snap))}\n`, 'utf8');
  assert.deepEqual(fileBytes(file), expectedBytes);
  assert.deepEqual(JSON.parse(fileBytes(file).toString('utf8')), envelopeFor(snap));
  assert.deepEqual(fileBytes(foreign), Buffer.from('keep me'));

  // descriptor read with no-follow flags captured for the snapshot path only
  const sawPaths = [];
  const firstRead = withDeps({
    openSync(path, flags, ...rest) {
      sawPaths.push([String(path), flags]);
      return realOpenBinding(path, flags, ...rest);
    },
  }, () => readMarkdownSnapshot(rootA));
  assert.deepEqual(
    sawPaths.filter(([path]) => path.endsWith(MARKDOWN_SNAPSHOT_FILENAME)).map(([, flags]) => flags),
    [expectedFlags],
  );
  assert.equal(firstRead.status, 'ok');
  assert.equal(firstRead.reason, null);
  assert.equal(firstRead.revision, published.revision);
  assert.deepEqual(firstRead.snapshot, snap);
  const owners = firstRead.snapshot.owners;
  const sources = firstRead.snapshot.sources;
  assert.equal(Object.getPrototypeOf(owners), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(owners, '__proto__'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(sources, '__proto__'), true);
  assert.equal(validateMarkdownSnapshot(firstRead.snapshot), null);
  assert.deepEqual(readdirSync(joinPath(rootA, '_meta', 'locks')), []);
  assert.equal(readdirSync(joinPath(rootA, '_meta')).some((name) => name.endsWith('.tmp')), false);

  const bytesAfterFirst = fileBytes(file);
  const secondRead = readMarkdownSnapshot(rootA);
  assert.equal(secondRead.status, 'ok');
  assert.deepEqual(secondRead.snapshot, snap);
  expectUnchanged(file, bytesAfterFirst, 'second read');

  // per-tree locality: a second tree stays independent
  const snapB = rich2Snapshot();
  const publishedB = publishMarkdownSnapshot(rootB, snapB, { documents: rich2Documents() });
  assert.equal(publishedB.status, 'published');
  assert.notEqual(publishedB.revision, published.revision);
  expectUnchanged(file, bytesAfterFirst, 'root A after B publish');
  assert.deepEqual(readMarkdownSnapshot(rootB).snapshot, snapB);
  assert.deepEqual(readMarkdownSnapshot(rootA).snapshot, snap);

  // publish B again WITHOUT documents, guarded by expectedRevision (validator path)
  const republishedB = publishMarkdownSnapshot(rootB, snapB, { expectedRevision: publishedB.revision });
  assert.equal(republishedB.status, 'published');
  assert.equal(republishedB.revision, publishedB.revision);

  // update A over the existing snapshot with expectedRevision + documents
  const snap2 = rich2Snapshot();
  const updated = publishMarkdownSnapshot(rootA, snap2, { expectedRevision: published.revision, documents: rich2Documents() });
  assert.equal(updated.status, 'published');
  assert.deepEqual(fileBytes(file), Buffer.from(`${JSON.stringify(envelopeFor(snap2))}\n`, 'utf8'));
  assert.deepEqual(readMarkdownSnapshot(rootA).snapshot, snap2);
  assert.deepEqual(readMarkdownSnapshot(rootB).snapshot, snapB);
});

test('corrupt and incompatible envelope matrix', (t) => {
  const root = tmpRoot(t);
  const snap = richSnapshot();
  const valid = envelopeFor(snap);
  const validJson = `${JSON.stringify(valid)}\n`;
  const tampered = {
    ...snap,
    documents: snap.documents.map((record) => record.status === 'metadata' ? { ...record, verified: null } : record),
  };
  const cases = [
    ['{"format":', 'corrupt', 'invalid_json'],
    ['[]\n', 'corrupt', 'invalid_envelope'],
    ['{}\n', 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, format: 'someone-elses-format' }), 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, storeVersion: '1' }), 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, indexVersion: '1' }), 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, revision: 'deadbeef' }), 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, snapshot: [] }), 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, extraKey: true }), 'corrupt', 'invalid_envelope'],
    [JSON.stringify({ ...valid, snapshot: tampered }), 'corrupt', 'integrity_mismatch'],
    [`${envelopeMatching({ ...snap, extraTop: 1 })}\n`, 'corrupt', 'invalid_snapshot'],
    [`${envelopeMatching({ ...snap, version: 2 })}\n`, 'corrupt', 'invalid_snapshot'],
    [JSON.stringify({ ...valid, storeVersion: 2 }), 'incompatible', 'unsupported_store_version'],
    ['{"storeVersion":2}', 'incompatible', 'unsupported_store_version'],
    [JSON.stringify({ ...valid, indexVersion: 2 }), 'incompatible', 'unsupported_index_version'],
  ];
  for (const [text, status, reason] of cases) {
    const file = writeRawText(root, text);
    const before = fileBytes(file);
    expectRead(readMarkdownSnapshot(root), status, reason, shaBytes(before));
    expectUnchanged(file, before, `${status}/${reason}`);
    writeRawText(root, validJson);
  }
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
  assert.equal(readMarkdownSnapshot(root).revision, shaBytes(Buffer.from(validJson, 'utf8')));
});

test('read fs failures: missing race, unreadable, ELOOP, fstat failures', (t) => {
  const root = tmpRoot(t);
  publishMarkdownSnapshot(root, richSnapshot(), { documents: richDocuments() });
  const file = markdownSnapshotPath(root);
  const before = fileBytes(file);

  // read fd race: readFileSync on the fd reports ENOENT
  const missingRace = withDeps({
    readFileSync(...args) {
      assert.equal(typeof args[0], 'number', 'read should go through the descriptor');
      throw Object.assign(new Error('race gone'), { code: 'ENOENT' });
    },
  }, () => readMarkdownSnapshot(root));
  expectRead(missingRace, 'missing', null);
  expectUnchanged(file, before, 'ENOENT read race');

  const throwEacces = () => { throw new Error('EACCES'); };
  expectRead(withDeps({ readFileSync: throwEacces }, () => readMarkdownSnapshot(root)), 'corrupt', 'unreadable');
  expectRead(withDeps({ lstatSync: throwEacces }, () => readMarkdownSnapshot(root)), 'corrupt', 'unreadable');
  expectRead(withDeps({ openSync: throwEacces }, () => readMarkdownSnapshot(root)), 'corrupt', 'unreadable');
  expectUnchanged(file, before, 'EACCES variants');

  // ELOOP at open converts to unsafe (kernel no-follow refusal)
  expectUnsafe(withDeps({
    openSync: () => { throw Object.assign(new Error('loop'), { code: 'ELOOP' }); },
  }, () => readMarkdownSnapshot(root)));
  expectUnchanged(file, before, 'ELOOP open');

  // fstat failure: corrupt/unreadable, and the finally still closed the fd
  expectRead(withDeps({
    fstatSync: () => { throw new Error('fstat failed'); },
  }, () => readMarkdownSnapshot(root)), 'corrupt', 'unreadable');
  expectUnchanged(file, before, 'fstat failure');

  // descriptor identity not regular: unsafe, read never attempted
  let readAttempted = false;
  const dirStats = withDeps({
    fstatSync: () => fakeStats({ kind: 'dir', dev: 1, ino: 1 }),
    readFileSync: () => { readAttempted = true; throw new Error('must not read'); },
  }, () => readMarkdownSnapshot(root));
  expectUnsafe(dirStats);
  assert.equal(readAttempted, false);
  expectUnchanged(file, before, 'descriptor identity not regular');
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
});

test('read path substitutions return unsafe without reading or writing', (t) => {
  const root = tmpRoot(t);
  const metaPath = joinPath(root, '_meta');
  const file = markdownSnapshotPath(root);
  const before = Buffer.from(`${JSON.stringify(envelopeFor(richSnapshot()))}\n`, 'utf8');
  writeRawText(root, before.toString('utf8'));

  // targeted fake-lstat substitutions; readFileSync must never be reached
  for (const override of [
    (p) => (String(p) === String(root) ? fakeStats({ kind: 'symlink' }) : realLstat(p)),
    (p) => (String(p) === String(root) ? fakeStats({ kind: 'file' }) : realLstat(p)),
    (p) => (String(p) === String(metaPath) ? fakeStats({ kind: 'symlink' }) : realLstat(p)),
    (p) => (String(p) === String(file) ? fakeStats({ kind: 'symlink' }) : realLstat(p)),
    (p) => (String(p) === String(file) ? fakeStats({ kind: 'dir', dev: 1, ino: 1 }) : realLstat(p)),
  ]) {
    expectUnsafe(withDeps({ lstatSync: override, readFileSync: mustNotRead }, () => readMarkdownSnapshot(root)));
  }
  expectUnchanged(file, before, 'fake substitutions');

  // real fs: _meta replaced by a regular file
  const fileRoot = tmpRoot(t);
  writeFileSync(joinPath(fileRoot, '_meta'), 'not a dir');
  expectUnsafe(readMarkdownSnapshot(fileRoot));

  // real fs: snapshot path is a directory with a child
  const dirRoot = tmpRoot(t);
  mkdirSync(joinPath(dirRoot, '_meta'));
  mkdirSync(joinPath(dirRoot, '_meta', MARKDOWN_SNAPSHOT_FILENAME));
  writeFileSync(joinPath(dirRoot, '_meta', MARKDOWN_SNAPSHOT_FILENAME, 'child.txt'), 'kept');
  expectUnsafe(readMarkdownSnapshot(dirRoot));
  assert.deepEqual(fileBytes(joinPath(dirRoot, '_meta', MARKDOWN_SNAPSHOT_FILENAME, 'child.txt')), Buffer.from('kept'));

  // real fs: snapshot path is a symlink to a sentinel file
  const linkRoot = tmpRoot(t);
  mkdirSync(joinPath(linkRoot, '_meta'));
  const sentinel = joinPath(linkRoot, '_meta', 'sentinel.txt');
  writeFileSync(sentinel, 'sentinel bytes');
  let linked = true;
  try {
    symlinkSync(sentinel, joinPath(linkRoot, '_meta', MARKDOWN_SNAPSHOT_FILENAME), 'file');
  } catch {
    linked = false;
  }
  if (linked) {
    expectUnsafe(readMarkdownSnapshot(linkRoot));
    assert.deepEqual(fileBytes(sentinel), Buffer.from('sentinel bytes'));
    assert.equal(existsSync(joinPath(linkRoot, '_meta', MARKDOWN_SNAPSHOT_FILENAME)), true);
  }

  // parent directory identity changed after open, before read (assertSameDirectories mismatch)
  let opened = false;
  expectUnsafe(withDeps({
    openSync(path, flags, ...rest) {
      const fd = realOpenBinding(path, flags, ...rest);
      if (String(path).endsWith(MARKDOWN_SNAPSHOT_FILENAME)) opened = true;
      return fd;
    },
    lstatSync(path) {
      if (opened && String(path).endsWith('_meta')) return fakeStats({ kind: 'dir', dev: 999, ino: 999 });
      return realLstat(path);
    },
    readFileSync: mustNotRead,
  }, () => readMarkdownSnapshot(root)));
  assert.equal(opened, true, 'snapshot must have been opened before the mismatch');

  // snapshot path identity changed after open, before read (current identity mismatch)
  const realStat = realLstat(file);
  let lstatCalls = 0;
  expectUnsafe(withDeps({
    lstatSync(path) {
      if (String(path) === String(file)) {
        lstatCalls += 1;
        if (lstatCalls === 2) return fakeStats({ kind: 'file', dev: realStat.dev, ino: realStat.ino === 1 ? 2 : 1, size: realStat.size });
      }
      return realLstat(path);
    },
    readFileSync: mustNotRead,
  }, () => readMarkdownSnapshot(root)));
  assert.equal(lstatCalls >= 2, true);

  // snapshot path deleted after open, before read (current null branch)
  let probes = 0;
  expectUnsafe(withDeps({
    lstatSync(path) {
      if (String(path) === String(file)) {
        probes += 1;
        if (probes === 2) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      return realLstat(path);
    },
    readFileSync: mustNotRead,
  }, () => readMarkdownSnapshot(root)));
  assert.equal(probes >= 2, true);

  expectUnchanged(file, before, 'post-open substitution cases');
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
});
