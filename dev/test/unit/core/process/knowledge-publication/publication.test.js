// Publication-contract tests for knowledge-write/publication.js (§8, #90):
// segment/root validation, no-follow UTF-8 reads, stale-write-guarded atomic
// create (link) / update (rename), parent creation with EEXIST tolerance,
// ensureSafeDirectories, injected fs failures with temp cleanup, and
// competing-writer detection. Never touches the real repository — all
// filesystem work happens under a per-test temp root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ensureSafeDirectories, hashText, publishTextFile, readTextFile, requireRoot,
} from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js';
import { MarkdownSnapshotError } from '../../../../../../skills/agent-new/assets/markdown/snapshot-fs.js';
import {
  captureRealFs, expectPubError, readFile, sha, tmpRoot, withFsOverrides, writeFile,
} from './fixtures.js';

const fsReal = captureRealFs();
const tmpCount = (dir) => readdirSync(dir).filter((name) => name.endsWith('.tmp')).length;

test('hashText produces the sha256 hex digest of the text', () => {
  assert.equal(hashText(''), sha(''));
  assert.equal(hashText('# Note\n'), sha('# Note\n'));
  assert.equal(hashText('hello knowledge'), sha('hello knowledge'));
  assert.match(hashText('x'), /^[0-9a-f]{64}$/);
});

test('requireRoot accepts a real directory and rejects missing/non-directory roots', (t) => {
  const root = tmpRoot(t);
  const entry = requireRoot(root);
  assert.ok(entry, 'existing real root returns a directory entry');
  assert.equal(typeof entry.isDirectory, 'function');

  expectPubError(() => requireRoot(join(root, 'no-such-root')), 'invalid_root');
  const file = join(root, 'plain.txt');
  writeFileSync(file, 'x');
  const thrown = expectPubError(() => requireRoot(file), 'unsafe_path', { cause: true });
  assert.ok(thrown.cause instanceof MarkdownSnapshotError);
});

test('assertSegments rejects non-array, empty and invalid segments via read/publish', (t) => {
  const root = tmpRoot(t);
  for (const segments of [null, undefined, 'a.md', [], ['']]) {
    expectPubError(() => readTextFile(root, segments, 'note'), 'invalid_path');
  }
  for (const segment of ['', '.', '..', 'a/b', 'a\\b', 'a\u0000b', 42]) {
    expectPubError(() => readTextFile(root, [segment], 'note'), 'invalid_path');
    expectPubError(() => publishTextFile(root, [segment], 'x'), 'invalid_path');
  }
  expectPubError(() => publishTextFile(root, [], 'x'), 'invalid_path');
});

test('readTextFile returns null for missing roots/ancestors/files and reads valid UTF-8', (t) => {
  const root = tmpRoot(t);
  assert.equal(readTextFile(join(root, 'missing-root'), ['a.md'], 'note'), null);
  assert.equal(readTextFile(root, ['missing', 'a.md'], 'note'), null);
  assert.equal(readTextFile(root, ['a.md'], 'note'), null);

  const content = '# Title\n\nbody text\n';
  writeFile(root, 'coord/notes/a.md', content);
  const stored = readTextFile(root, ['coord', 'notes', 'a.md'], 'note');
  assert.equal(stored.content, content);
  assert.equal(stored.hash, sha(content));
});

test('readTextFile refuses non-UTF-8 bytes with invalid_content and no cause', (t) => {
  const root = tmpRoot(t);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'binary.md'), Buffer.from([0xff, 0xfe]));
  expectPubError(() => readTextFile(root, ['binary.md'], 'note'), 'invalid_content');
});

test('readTextFile maps unsafe targets and parent files to unsafe_path with cause', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'dir.md'), { recursive: true });
  const thrown = expectPubError(
    () => readTextFile(root, ['dir.md'], 'note'),
    'unsafe_path',
    { cause: true },
  );
  assert.ok(thrown.cause instanceof MarkdownSnapshotError);

  writeFile(root, 'parent-file', 'x');
  expectPubError(
    () => readTextFile(root, ['parent-file', 'a.md'], 'note'),
    'unsafe_path',
    { cause: true },
  );
});

test('readTextFile maps injected open failures to publication_failed with a generic message', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'a.md', 'content');
  withFsOverrides({
    openSync() {
      throw Object.assign(new Error('io'), { code: 'EIO' });
    },
  }, () => {
    const thrown = expectPubError(
      () => readTextFile(root, ['a.md'], 'note'),
      'publication_failed',
      { cause: true },
    );
    assert.ok(!thrown.message.includes(root), 'message must not leak the absolute path');
  });
});

test('publishTextFile validates content, options and expectedRevision before touching the fs', (t) => {
  const root = tmpRoot(t);
  for (const content of [undefined, null, 42, Buffer.from('x'), {}]) {
    expectPubError(() => publishTextFile(root, ['a.md'], content), 'invalid_request');
  }
  for (const options of [null, [], 'x', 7]) {
    expectPubError(() => publishTextFile(root, ['a.md'], 'body', options), 'invalid_request');
  }
  for (const expectedRevision of ['ABC', 42, 'a'.repeat(63), 'g'.repeat(64), {}]) {
    expectPubError(
      () => publishTextFile(root, ['a.md'], 'body', { expectedRevision }),
      'invalid_request',
    );
  }
  assert.equal(existsSync(join(root, 'a.md')), false, 'validation must not touch the filesystem');
});

test('publishTextFile creates a new file in an existing area with a missing notes dir', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  const content = '# Created\n';
  const result = publishTextFile(root, ['coord', 'notes', 'a.md'], content, {
    expectedRevision: null,
    createParent: true,
    what: 'note',
  });
  assert.deepEqual(result, { action: 'create', contentHash: sha(content) });
  assert.equal(readFile(root, 'coord/notes/a.md'), content);
  assert.equal(tmpCount(join(root, 'coord', 'notes')), 0);
});

test('publishTextFile creates in an existing parent without createParent and a default what', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  const result = publishTextFile(root, ['coord', 'b.md'], 'plain\n', {});
  assert.deepEqual(result, { action: 'create', contentHash: sha('plain\n') });
  assert.equal(readFile(root, 'coord/b.md'), 'plain\n');
});

test('publishTextFile updates an existing file when the expected revision matches', (t) => {
  const root = tmpRoot(t);
  const old = '# Old\n';
  const updated = '# New\n';
  writeFile(root, 'coord/notes/a.md', old);
  const result = publishTextFile(root, ['coord', 'notes', 'a.md'], updated, {
    expectedRevision: sha(old),
    what: 'note',
  });
  assert.deepEqual(result, { action: 'update', contentHash: sha(updated) });
  assert.equal(readFile(root, 'coord/notes/a.md'), updated);
  assert.equal(tmpCount(join(root, 'coord', 'notes')), 0);
});

test('publishTextFile overwrites with unicode, CRLF and BOM content byte-exactly', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/uni.md', 'old');
  const content = '\ufeff# Título\r\n中文\r\nemoji 🚀\n';
  publishTextFile(root, ['coord', 'uni.md'], content, { expectedRevision: sha('old') });
  assert.equal(fsReal.readFileSync(join(root, 'coord', 'uni.md')).toString('utf8'), content);
});

test('stale guards: create over an existing file and update with wrong/missing revisions', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/a.md', 'original');
  expectPubError(
    () => publishTextFile(root, ['coord', 'a.md'], 'new', { expectedRevision: null }),
    'stale_write',
  );
  assert.equal(readFile(root, 'coord/a.md'), 'original');

  expectPubError(
    () => publishTextFile(root, ['coord', 'a.md'], 'new', { expectedRevision: sha('not-it') }),
    'stale_write',
  );
  expectPubError(
    () => publishTextFile(root, ['coord', 'a.md'], 'new', { expectedRevision: sha('x'.repeat(1)) }),
    'stale_write',
  );
  assert.equal(readFile(root, 'coord/a.md'), 'original');
  assert.equal(tmpCount(join(root, 'coord')), 0);
});

test('stale guard: update with a non-null expectedRevision and a missing parent dir', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  expectPubError(() => publishTextFile(root, ['coord', 'missing', 'x.md'], 'body', {
    expectedRevision: 'a'.repeat(64), createParent: false,
  }), 'stale_write');
  assert.equal(existsSync(join(root, 'coord', 'missing')), false);
});

test('stale-style failures: create with missing ancestors maps to publication_failed', (t) => {
  const root = tmpRoot(t);
  // non-immediate missing ancestor with createParent: the intermediate level
  // cannot be created in one step, so publication fails outright
  expectPubError(() => publishTextFile(root, ['missing', 'notes', 'x.md'], 'body', {
    expectedRevision: null, createParent: true,
  }), 'publication_failed');
  expectPubError(() => publishTextFile(root, ['coord', 'x.md'], 'body', {
    expectedRevision: null, createParent: false,
  }), 'publication_failed');
  expectPubError(() => publishTextFile(join(root, 'gone'), ['x.md'], 'body', {
    expectedRevision: null, createParent: true,
  }), 'publication_failed');
});

test('publishTextFile refuses to publish over a directory and over a file ancestor', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  mkdirSync(join(root, 'coord', 'target.md'), { recursive: true });
  const thrown = expectPubError(
    () => publishTextFile(root, ['coord', 'target.md'], 'body', { expectedRevision: null }),
    'unsafe_path', { cause: true },
  );
  assert.ok(thrown.cause instanceof MarkdownSnapshotError);
  assert.ok(existsSync(join(root, 'coord', 'target.md')), 'directory must stay untouched');

  writeFile(root, 'coord/blocker', 'not a dir');
  expectPubError(() => publishTextFile(root, ['coord', 'blocker', 'x.md'], 'body', {
    expectedRevision: null, createParent: true,
  }), 'unsafe_path', { cause: true });
});

test('parent creation tolerates EEXIST races but fails on real mkdir errors', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  withFsOverrides({
    mkdirSync(path, ...rest) {
      fsReal.mkdirSync(path, ...rest);
      const error = new Error('exists');
      error.code = 'EEXIST';
      throw error;
    },
  }, () => {
    const result = publishTextFile(root, ['coord', 'notes', 'eexist.md'], 'body', {
      expectedRevision: null,
      createParent: true,
    });
    assert.deepEqual(result, { action: 'create', contentHash: sha('body') });
    assert.equal(readFile(root, 'coord/notes/eexist.md'), 'body');
  });

  withFsOverrides({
    mkdirSync() {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
  }, () => {
    const thrown = expectPubError(() => publishTextFile(root, ['coord', 'decisions', 'denied.md'], 'body', {
      expectedRevision: null, createParent: true,
    }), 'publication_failed', { cause: true });
    assert.ok(!thrown.message.includes(root));
    assert.equal(existsSync(join(root, 'coord', 'decisions', 'denied.md')), false);
  });
});

test('temp write failure cleans the owned temp and leaves the original file intact', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/a.md', 'original');
  mkdirSync(join(root, 'coord'), { recursive: true });
  withFsOverrides({
    writeFileSync() {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
  }, () => {
    expectPubError(
      () => publishTextFile(root, ['coord', 'a.md'], 'new', { expectedRevision: sha('original') }),
      'publication_failed',
      { cause: true },
    );
  });
  assert.equal(readFile(root, 'coord/a.md'), 'original');
  assert.equal(tmpCount(join(root, 'coord')), 0);

  // create-case temp write failure leaves no file and no temp
  withFsOverrides({
    writeFileSync() {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
  }, () => {
    expectPubError(
      () => publishTextFile(root, ['coord', 'fresh.md'], 'new', { expectedRevision: null }),
      'publication_failed',
      { cause: true },
    );
  });
  assert.equal(existsSync(join(root, 'coord', 'fresh.md')), false);
  assert.equal(tmpCount(join(root, 'coord')), 0);
});

test('link failure on create cleans the owned temp and never touches the target', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  withFsOverrides({
    linkSync() {
      throw Object.assign(new Error('io'), { code: 'EIO' });
    },
  }, () => {
    expectPubError(() => publishTextFile(root, ['coord', 'new.md'], 'body', {
      expectedRevision: null, createParent: false,
    }), 'publication_failed', { cause: true });
  });
  assert.equal(existsSync(join(root, 'coord', 'new.md')), false);
  assert.equal(tmpCount(join(root, 'coord')), 0);

  writeFile(root, 'coord/a.md', 'original');
  withFsOverrides({
    renameSync() {
      throw Object.assign(new Error('io'), { code: 'EIO' });
    },
  }, () => {
    expectPubError(
      () => publishTextFile(root, ['coord', 'a.md'], 'new', { expectedRevision: sha('original') }),
      'publication_failed', { cause: true },
    );
  });
  assert.equal(readFile(root, 'coord/a.md'), 'original');
  assert.equal(tmpCount(join(root, 'coord')), 0);
});

test('create maps a link EEXIST race to stale_write and preserves the foreign file', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  withFsOverrides({
    linkSync(src, dest) {
      fsReal.writeFileSync(dest, 'foreign');
      throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    },
  }, () => {
    expectPubError(() => publishTextFile(root, ['coord', 'new.md'], 'ours', {
      expectedRevision: null, createParent: false,
    }), 'stale_write');
  });
  assert.equal(readFile(root, 'coord/new.md'), 'foreign');
  assert.equal(tmpCount(join(root, 'coord')), 0);
});

test('a competing edit between the initial check and the rename yields stale_write', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  const target = join(root, 'coord', 'a.md');
  writeFile(root, 'coord/a.md', 'old');
  withFsOverrides({
    writeFileSync(fd, data, ...rest) {
      fsReal.writeFileSync(fd, data, ...rest);
      if (typeof fd === 'number') fsReal.writeFileSync(target, 'competitor');
    },
  }, () => {
    expectPubError(
      () => publishTextFile(root, ['coord', 'a.md'], 'new', { expectedRevision: sha('old') }),
      'stale_write',
    );
  });
  assert.equal(readFile(root, 'coord/a.md'), 'competitor');
  assert.equal(tmpCount(join(root, 'coord')), 0);
});

test('a competing create between the initial check and the rename yields stale_write', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  const target = join(root, 'coord', 'new.md');
  withFsOverrides({
    writeFileSync(fd, data, ...rest) {
      fsReal.writeFileSync(fd, data, ...rest);
      if (typeof fd === 'number') fsReal.writeFileSync(target, 'competitor');
    },
  }, () => {
    expectPubError(
      () => publishTextFile(root, ['coord', 'new.md'], 'new', { expectedRevision: null }),
      'stale_write',
    );
  });
  assert.equal(readFile(root, 'coord/new.md'), 'competitor');
  assert.equal(tmpCount(join(root, 'coord')), 0);
});

test('ensureSafeDirectories creates missing dirs, is idempotent and defaults what', (t) => {
  const root = tmpRoot(t);
  mkdirSync(join(root, 'coord'), { recursive: true });
  ensureSafeDirectories(root, ['_meta', 'locks'], 'locks dir');
  assert.equal(existsSync(join(root, '_meta')) && existsSync(join(root, '_meta', 'locks')), true);
  ensureSafeDirectories(root, ['_meta', 'locks'], 'locks dir');
  ensureSafeDirectories(root, ['express']);
  assert.equal(existsSync(join(root, 'express')), true);
});

test('ensureSafeDirectories rejects invalid segment lists', (t) => {
  const root = tmpRoot(t);
  for (const segments of [[], 'x', [''], ['..']]) {
    expectPubError(() => ensureSafeDirectories(root, segments, 'state'), 'invalid_path');
  }
});

test('ensureSafeDirectories rejects missing and non-directory roots', (t) => {
  const root = tmpRoot(t);
  expectPubError(() => ensureSafeDirectories(join(root, 'missing'), ['_meta'], 'state'), 'invalid_root');
  const file = join(root, 'plain.txt');
  writeFileSync(file, 'x');
  expectPubError(() => ensureSafeDirectories(file, ['_meta'], 'state'), 'unsafe_path', { cause: true });
});

test('ensureSafeDirectories maps an ancestor regular file to unsafe_path with cause', (t) => {
  const root = tmpRoot(t);
  writeFileSync(join(root, '_meta'), 'not a dir');
  expectPubError(() => ensureSafeDirectories(root, ['_meta', 'locks'], 'state'), 'unsafe_path', { cause: true });
});

// lstat override that fakes `join(root, '_meta')` via a per-call behavior
// callback (receives the nth call count) and delegates everything else.
function metaLstat(root, behavior) {
  let calls = 0;
  return {
    lstatSync(path, ...rest) {
      if (path === join(root, '_meta')) {
        calls += 1;
        return behavior(calls, path, rest);
      }
      return fsReal.lstatSync(path, ...rest);
    },
  };
}

test('ensureSafeDirectories tolerates an mkdir EEXIST race', (t) => {
  const root = tmpRoot(t);
  const overrides = metaLstat(root, (calls) => {
    if (calls === 1) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    return fsReal.lstatSync(join(root, '_meta'));
  });
  overrides.mkdirSync = (path, ...rest) => {
    fsReal.mkdirSync(path, ...rest);
    throw Object.assign(new Error('exists'), { code: 'EEXIST' });
  };
  withFsOverrides(overrides, () => ensureSafeDirectories(root, ['_meta'], 'state'));
  assert.ok(fsReal.lstatSync(join(root, '_meta')).isDirectory());
});

test('ensureSafeDirectories maps a real mkdir failure to publication_failed', (t) => {
  const root = tmpRoot(t);
  withFsOverrides({
    ...metaLstat(root, () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }),
    mkdirSync() {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
  }, () => {
    expectPubError(() => ensureSafeDirectories(root, ['_meta'], 'state'), 'publication_failed', { cause: true });
  });
});

test('ensureSafeDirectories fails when the directory is still missing after creation', (t) => {
  const root = tmpRoot(t);
  withFsOverrides({
    ...metaLstat(root, () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }),
    mkdirSync() {},
  }, () => {
    const thrown = expectPubError(() => ensureSafeDirectories(root, ['_meta'], 'state'), 'publication_failed');
    assert.match(thrown.message, /missing after creation/);
  });
});

test('ensureSafeDirectories propagates a second requireDirectory failure after mkdir', (t) => {
  const root = tmpRoot(t);
  withFsOverrides({
    ...metaLstat(root, (calls) => {
      if (calls === 1) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      throw Object.assign(new Error('io'), { code: 'EIO' });
    }),
    mkdirSync(path, ...rest) {
      fsReal.mkdirSync(path, ...rest);
    },
  }, () => {
    expectPubError(() => ensureSafeDirectories(root, ['_meta'], 'state'), 'publication_failed', { cause: true });
  });
});

test('ensureSafeDirectories refuses a symlink-like target and creates nothing beneath it', (t) => {
  const root = tmpRoot(t);
  withFsOverrides({
    ...metaLstat(root, () => (
      { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, dev: 1, ino: 1 }
    )),
  }, () => {
    expectPubError(
      () => ensureSafeDirectories(root, ['_meta', 'locks'], 'state'),
      'unsafe_path',
      { cause: true },
    );
  });
  assert.equal(existsSync(join(root, '_meta', 'locks')), false);
});
