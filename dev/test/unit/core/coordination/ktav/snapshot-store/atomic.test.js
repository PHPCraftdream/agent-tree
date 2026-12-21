// Atomic-publication regression tests for the derived Markdown snapshot store
// (snapshot-store.js + snapshot-fs.js, issue #78 review). Everything runs
// through the injected fs seam (snapshotStoreDeps) with deterministic,
// platform-independent overrides — no real symlinks, no machine paths.
// Covers: partial/raw temp write failures cleaning only OUR temp, private
// temp ownership (a substituted/deleted/foreign temp path is never unlinked),
// and target/_meta substitutions between the revision check and publication.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import {
  markdownSnapshotPath, publishMarkdownSnapshot, readMarkdownSnapshot, snapshotStoreDeps,
} from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  expectSnapshotError, fakeStats, fileBytes, richDocuments, richSnapshot, tmpRoot, withDeps,
} from './fixtures.js';

// Real bindings captured BEFORE any withDeps override, so wrappers can
// delegate without recursing through the seam.
const realLstat = snapshotStoreDeps.lstatSync;
const realWrite = snapshotStoreDeps.writeFileSync;
const realRename = snapshotStoreDeps.renameSync;
const realOpen = snapshotStoreDeps.openSync;
const realFstat = snapshotStoreDeps.fstatSync;
const realUnlink = snapshotStoreDeps.unlinkSync;
const realMkdir = snapshotStoreDeps.mkdirSync;

function setup(t) {
  const root = tmpRoot(t);
  const snap = richSnapshot();
  const initial = publishMarkdownSnapshot(root, snap, { documents: richDocuments() });
  const metaPath = joinPath(root, '_meta');
  const file = markdownSnapshotPath(root);
  const foreign = joinPath(metaPath, 'foreign.txt');
  writeFileSync(foreign, 'keep-me');
  return { root, snap, initial, metaPath, file, foreign, goodBytes: fileBytes(file), expected: { expectedRevision: initial.revision } };
}

function assertIntact(ctx, label, expectNoTemp = true) {
  assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, `${label}: snapshot bytes changed`);
  assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), `${label}: foreign file changed`);
  assert.equal(
    JSON.stringify(readMarkdownSnapshot(ctx.root).snapshot),
    JSON.stringify(ctx.snap),
    `${label}: snapshot content changed`,
  );
  if (expectNoTemp) {
    assert.deepEqual(
      readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')),
      [],
      `${label}: leftover .tmp files`,
    );
  }
}

// removeTempLeftover deletes a real leftover temp file with the real rmSync
// binding (never the seam), tolerating absence.
const removeTempLeftover = (tempPath) => rmSync(tempPath, { force: true });

test('partial/raw temp write failures clean only OUR temp and keep old snapshot + foreign data', (t) => {
  // 1a. partial write throws mid-write: fd must be closed before cleanup
  // (Windows cannot unlink an open fd), then our partial temp is removed.
  {
    const ctx = setup(t);
    const error = expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes.subarray(0, 4));
        throw new Error('disk full');
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'disk full');
    assertIntact(ctx, 'partial write throw');
  }

  // 1b. no-op write: post-write size mismatch is refused as unsafe_path
  // (no cause), and our own temp is still cleaned up.
  {
    const ctx = setup(t);
    expectSnapshotError(() => withDeps({
      writeFileSync: () => {},
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assertIntact(ctx, 'no-op write');
  }

  // 1c. write completes fully but the write call then reports failure:
  // the error after creation still cleans our own complete temp.
  {
    const ctx = setup(t);
    const error = expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        throw new Error('write reported failure');
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'write reported failure');
    assertIntact(ctx, 'write ok then throw');
  }

  // 1d. rename fails: the temp is cleaned up by identity, no .tmp remains.
  {
    const ctx = setup(t);
    const error = expectSnapshotError(() => withDeps({
      renameSync: () => { throw new Error('rename denied'); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'rename denied');
    assertIntact(ctx, 'rename throw');
  }

  // 1e. rename AND unlink both fail: cleanup is best-effort and swallows the
  // unlink failure, so the temp remains; the original error is not masked.
  {
    const ctx = setup(t);
    let tempPath = null;
    const error = expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) tempPath = String(path);
        return fd;
      },
      renameSync: () => { throw new Error('rename denied'); },
      unlinkSync: () => { throw new Error('unlink denied'); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'rename denied');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'rename+unlink throw: old bytes changed');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'rename+unlink throw: foreign changed');
    assert.equal(readdirSync(ctx.metaPath).some((name) => name.endsWith('.tmp')), true, 'temp should remain when unlink also fails');
    assert.ok(tempPath, 'temp path must have been captured');
    removeTempLeftover(tempPath);
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'leftover not removed');
  }

  // 1f. cleanup's lstat probe itself fails: cleanupOwnedTemp swallows the
  // probe error and never masks the original rename failure.
  {
    const ctx = setup(t);
    let tempPath = null;
    let cleanupProbe = false;
    const error = expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) tempPath = String(path);
        return fd;
      },
      renameSync: () => { cleanupProbe = true; throw new Error('rename denied'); },
      lstatSync: (path) => {
        if (cleanupProbe && String(path) === String(tempPath)) {
          throw new Error('probe denied');
        }
        return realLstat(path);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'rename denied');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'probe-error cleanup: old bytes changed');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'probe-error cleanup: foreign changed');
    assert.ok(tempPath, 'temp path must have been captured');
    removeTempLeftover(tempPath);
  }

  // 1g. readFileSync fails during publish-time target inspection (fd overload).
  {
    const ctx = setup(t);
    const error = expectSnapshotError(() => withDeps({
      readFileSync: () => { throw new Error('read failed'); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'read failed');
    assertIntact(ctx, 'readFileSync throw during inspect');
  }

  // 1h. mkdir failures for the publication directories propagate (only EEXIST
  // is tolerated) and map to publication_failed with cause.
  for (const code of ['ENOENT', 'EACCES']) {
    const ctx = setup(t);
    const error = expectSnapshotError(() => withDeps({
      mkdirSync: () => { throw Object.assign(new Error(code), { code }); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.code, code);
    assertIntact(ctx, `mkdir throw ${code}`);
  }
});

test('private temp ownership: failures/cleanup never delete a substituted path', (t) => {
  // 2a. temp open fails with EACCES: nothing was created, error maps to
  // publication_failed with cause, nothing to clean.
  {
    const ctx = setup(t);
    const error = expectSnapshotError(() => withDeps({
      openSync: (path, flags, ...rest) => {
        if (String(path).endsWith('.tmp')) {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        }
        return realOpen(path, flags, ...rest);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.code, 'EACCES');
    assertIntact(ctx, 'temp open EACCES');
  }

  // 2b. temp path replaced by another regular file after the write: the
  // publication is refused (identity mismatch) and cleanup must NOT unlink
  // the substituted path — only a proven-ours path would be unlinked.
  {
    const ctx = setup(t);
    const foreignOther = joinPath(ctx.metaPath, 'foreign-other.txt');
    writeFileSync(foreignOther, 'foreign-data');
    const foreignOtherBytes = fileBytes(foreignOther);
    let tempPath = null;
    let swapped = false;
    const unlinkCalls = [];
    expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) tempPath = String(path);
        return fd;
      },
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        swapped = true;
      },
      lstatSync: (path) => (swapped && String(path) === String(tempPath)
        ? realLstat(foreignOther)
        : realLstat(path)),
      unlinkSync: (path) => { unlinkCalls.push(String(path)); return realUnlink(path); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assert.equal(unlinkCalls.includes(String(tempPath)), false, 'cleanup must not unlink the substituted temp path');
    assert.deepEqual(fileBytes(foreignOther), foreignOtherBytes, 'substituted foreign file was modified');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'old snapshot was modified');
    assert.equal(existsSync(tempPath), true, 'real own temp remains physically until manual cleanup');
    // the real own temp is physically hidden by the lstat wrapper; remove it for real
    removeTempLeftover(tempPath);
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'temp leftover not cleaned');
  }

  // 2c. temp path deleted after the write: assertTemporarySnapshot sees
  // absence and refuses; cleanup skips (nothing to prove), no unlink.
  {
    const ctx = setup(t);
    let tempPath = null;
    let gone = false;
    const unlinkCalls = [];
    expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) tempPath = String(path);
        return fd;
      },
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        gone = true;
      },
      lstatSync: (path) => {
        if (gone && String(path) === String(tempPath)) {
          throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        }
        return realLstat(path);
      },
      unlinkSync: (path) => { unlinkCalls.push(String(path)); return realUnlink(path); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assert.equal(unlinkCalls.includes(String(tempPath)), false, 'cleanup must not unlink an absent temp path');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'old snapshot changed');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    removeTempLeftover(tempPath);
  }

  // 2d. first fstat (temp identity) throws: identity stays unknown, so
  // cleanup must skip unlinking entirely even though the temp exists.
  {
    const ctx = setup(t);
    let tempFd = null;
    let tempPath = null;
    let threw = false;
    const unlinkCalls = [];
    const error = expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) { tempPath = String(path); tempFd = fd; }
        return fd;
      },
      fstatSync: (fd) => {
        if (fd === tempFd && !threw) { threw = true; throw new Error('fstat failed'); }
        return realFstat(fd);
      },
      unlinkSync: (path) => { unlinkCalls.push(String(path)); return realUnlink(path); },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'publication_failed', { cause: true });
    assert.equal(error.cause.message, 'fstat failed');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'old snapshot changed');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    assert.equal(unlinkCalls.includes(String(tempPath)), false, 'cleanup must skip when identity is unknown');
    removeTempLeftover(tempPath);
  }

  // 2e. first fstat reports a non-file: refused as unsafe_path, and cleanup
  // skips because the identity is not a regular file.
  {
    const ctx = setup(t);
    let tempFd = null;
    let tempPath = null;
    let firstDone = false;
    expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) { tempPath = String(path); tempFd = fd; }
        return fd;
      },
      fstatSync: (fd) => {
        if (fd === tempFd && !firstDone) {
          firstDone = true;
          return fakeStats({ kind: 'dir', dev: 1, ino: 1 });
        }
        return realFstat(fd);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'old snapshot changed');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    removeTempLeftover(tempPath);
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'temp leftover not cleaned');
  }

  // 2f. post-write fstat identity mismatch: the write is refused, but the
  // identity from the FIRST fstat still matches the real path, so cleanup
  // succeeds and no .tmp remains.
  {
    const ctx = setup(t);
    let tempFd = null;
    let calls = 0;
    let first = null;
    expectSnapshotError(() => withDeps({
      openSync(path, flags, ...rest) {
        const fd = realOpen(path, flags, ...rest);
        if (String(path).endsWith('.tmp')) tempFd = fd;
        return fd;
      },
      fstatSync: (fd) => {
        if (fd === tempFd) {
          calls += 1;
          if (calls === 1) {
            first = realFstat(fd);
            return first;
          }
          return fakeStats({ kind: 'file', dev: first.dev, ino: first.ino === 1 ? 2 : 1, size: first.size });
        }
        return realFstat(fd);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'old snapshot changed');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'own temp should have been cleaned');
  }
});

test('target and _meta substitutions between revision check and publication are refused', (t) => {
  // 3a. target deleted during the temp write: post-write inspection reports
  // absence -> stale_write; our own temp is still cleaned.
  {
    const ctx = setup(t);
    expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        rmSync(ctx.file);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'stale_write');
    assert.equal(existsSync(ctx.file), false, 'old snapshot should be externally gone');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'own temp not cleaned');
  }

  // 3b. target replaced by another regular file with DIFFERENT bytes during
  // the temp write: revision check fails -> stale_write, target untouched.
  {
    const ctx = setup(t);
    expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        const sibling = joinPath(ctx.metaPath, 'replacement.tmp');
        realWrite(sibling, 'replacement bytes');
        realRename(sibling, ctx.file);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'stale_write');
    assert.deepEqual(fileBytes(ctx.file), Buffer.from('replacement bytes'), 'module overwrote the replaced target');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'own temp not cleaned');
  }

  // 3c. target replaced by another regular file with the SAME bytes but a
  // NEW identity: revision matches, yet identityProven fails -> unsafe_path.
  {
    const ctx = setup(t);
    expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        const sibling = joinPath(ctx.metaPath, 'replacement.tmp');
        realWrite(sibling, ctx.goodBytes);
        realRename(sibling, ctx.file);
      },
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assert.deepEqual(fileBytes(ctx.file), ctx.goodBytes, 'same-bytes replacement changed bytes');
    assert.deepEqual(fileBytes(ctx.foreign), Buffer.from('keep-me'), 'foreign changed');
    assert.deepEqual(readdirSync(ctx.metaPath).filter((name) => name.endsWith('.tmp')), [], 'own temp not cleaned');
  }

  // 3d. target becomes a directory during the temp write on a fresh root:
  // publish with no expectedRevision; the directory occupant is never renamed
  // over and our own temp is cleaned.
  {
    const freshRoot = tmpRoot(t);
    const file = markdownSnapshotPath(freshRoot);
    const metaPath = joinPath(freshRoot, '_meta');
    expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        realMkdir(file);
      },
    }, () => publishMarkdownSnapshot(freshRoot, richSnapshot(), { expectedRevision: null })), 'unsafe_path');
    assert.equal(existsSync(file), true, 'directory at snapshot path should remain');
    assert.deepEqual(readdirSync(metaPath).filter((name) => name.endsWith('.tmp')), [], 'own temp not cleaned');
  }

  // 3e. _meta directory identity changes after the temp write: the parent
  // re-verification refuses the publication before anything is renamed.
  {
    const ctx = setup(t);
    const realMetaStat = realLstat(ctx.metaPath);
    let changed = false;
    expectSnapshotError(() => withDeps({
      writeFileSync(fd, bytes) {
        realWrite(fd, bytes);
        changed = true;
      },
      lstatSync: (path) => (changed && String(path) === String(ctx.metaPath)
        ? fakeStats({ kind: 'dir', dev: realMetaStat.dev, ino: realMetaStat.ino === 1 ? 2 : 1 })
        : realLstat(path)),
    }, () => publishMarkdownSnapshot(ctx.root, ctx.snap, ctx.expected)), 'unsafe_path');
    assertIntact(ctx, '_meta identity changed');
  }
});
