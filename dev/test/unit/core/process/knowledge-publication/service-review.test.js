// Review regressions for knowledge-write/service.js (§8, #90): nested-area
// ownership refusals (authority is decided by the discovered area of the
// target path, never by document metadata.owner), refusal to traverse or
// create anything through unsafe `_meta`/`_meta/locks` entries, sanitized
// stageFailure payloads that never leak private paths or external messages,
// and git-stage committed/partial/retry semantics. Every service call runs
// with a stubbed publishGitChanges — real git is never reached. Filesystem
// work stays under a temp root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  MARKDOWN_FORMAT, createMarkdownDocument, parseMarkdownDocument,
} from '../../../../../../skills/agent-new/assets/markdown/index.js';
import {
  ID_A, ID_B, ID_C, ID_D, areaDir, captureRealFs, expectPubError,
  publishDecisionRecord, publishKnowledgeArchive, publishKnowledgeLink,
  publishKnowledgeSave, readFile, sha, tmpRoot,
  withFsOverrides, withServiceDeps, writeFile,
} from './fixtures.js';

const GIT_OFF = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] };
const COORD = { owner: 'coord', agent: 'coord' };

function withGit(overrides, fn) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }), ...overrides }, fn);
}

function metadata(id, key, owner, kind = 'note') {
  return {
    format: MARKDOWN_FORMAT, id, key, owner, kind,
    links: [], sources: [], superseded_by: null, verified: null,
  };
}

// Recursive relative-posix-path -> bytes map of the root, excluding the
// mutex lock directory (created/removed inside the service on every call).
function snapshotTree(root, dir = root, prefix = '') {
  const files = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (rel === '_meta/locks' || rel.startsWith('_meta/locks/')) continue;
    if (entry.isDirectory()) Object.assign(files, snapshotTree(root, join(dir, entry.name), rel));
    else files[rel] = readFileSync(join(dir, entry.name));
  }
  return files;
}

test('nested-area ownership is refused for every operation regardless of metadata.owner', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'a');
  areaDir(root, 'a/b');
  areaDir(root, 'a/decisions');
  writeFile(root, 'a/b/charter.md', createMarkdownDocument(metadata(ID_B, 'b-charter', 'a/b', 'charter'), '# B\n'));
  writeFile(root, 'a/decisions/charter.md', createMarkdownDocument(metadata(ID_C, 'dec-charter', 'a/decisions', 'charter'), '# Dec\n'));
  const own = withGit({}, () => publishKnowledgeSave(root, { owner: 'a', agent: 'a' }, {
    id: ID_D, key: 'own', kind: 'note', body: '# Own\n', expectedRevision: null,
  }));
  assert.equal(own.status, 'published', 'the specialist may publish into its own area');
  const nestedContent = createMarkdownDocument(metadata(ID_A, 'nested', 'a'), '# Nested\n');
  writeFile(root, 'a/b/notes/nested.md', nestedContent);
  const revision = sha(nestedContent);
  const before = snapshotTree(root);
  const specialist = { owner: 'a', agent: 'a' };
  expectPubError(() => withGit({}, () => publishKnowledgeSave(root, specialist, {
    id: ID_A, key: 'changed', kind: 'note', body: '# Changed\n', expectedRevision: revision,
  })), 'forbidden');
  expectPubError(() => withGit({}, () => publishKnowledgeLink(root, specialist, {
    source: ID_A, target: ID_D, expectedRevision: revision,
  })), 'forbidden');
  expectPubError(() => withGit({}, () => publishKnowledgeArchive(root, specialist, {
    id: ID_A, superseded_by: ID_D, expectedRevision: revision,
  })), 'forbidden');
  expectPubError(() => withGit({}, () => publishDecisionRecord(root, specialist, {
    id: 'doc-66666666-6666-4666-8666-666666666666', key: 'new-dec', body: '# D\n',
  })), 'forbidden');
  expectPubError(() => withGit({}, () => publishKnowledgeSave(root, specialist, {
    id: 'doc-77777777-7777-4777-8777-777777777777', key: 'new-dec2', kind: 'decision',
    body: '# D\n', expectedRevision: null,
  })), 'forbidden');
  expectPubError(() => withGit({}, () => publishKnowledgeSave(root, { owner: 'owner' }, {
    area: 'a', id: ID_A, key: 'changed', kind: 'note', body: '# Changed\n', expectedRevision: revision,
  })), 'forbidden');
  assert.deepEqual(snapshotTree(root), before, 'a refusal must leave every file untouched');
  assert.equal(readFile(root, 'a/b/notes/nested.md'), nestedContent);
  const result = withGit({}, () => publishKnowledgeSave(root, { owner: 'a/b', agent: 'a/b' }, {
    id: ID_A, key: 'nested2', kind: 'note', body: '# Nested\n', expectedRevision: revision,
  }));
  assert.equal(result.status, 'published', 'the true owner-area specialist may publish');
  const parsed = parseMarkdownDocument(readFile(root, 'a/b/notes/nested.md'));
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.metadata.key, 'nested2');
  assert.equal(parsed.metadata.owner, 'a', 'the planner must preserve the original metadata.owner');
});

test('unsafe _meta entries are refused before the mutex or any write', (t) => {
  let mutex = false;
  const stub = {
    withMutexAt() { mutex = true; throw new Error('must not reach the mutex'); },
    publishGitChanges: () => ({ ...GIT_OFF }),
  };
  const request = (id) => ({ area: 'coord', id, key: 'k', kind: 'note', body: '# X\n' });

  const fileRoot = tmpRoot(t);
  areaDir(fileRoot, 'coord');
  writeFile(fileRoot, '_meta', 'x');
  expectPubError(
    () => withServiceDeps(stub, () => publishKnowledgeSave(fileRoot, COORD, request(ID_A))),
    'unsafe_path',
    { cause: true },
  );
  assert.equal(mutex, false, 'the mutex must never be taken through an unsafe ancestor');
  assert.equal(readFile(fileRoot, '_meta'), 'x', 'the foreign _meta file must stay untouched');
  assert.equal(existsSync(join(fileRoot, 'coord', 'notes', 'k.md')), false, 'no note may be written');

  const locksRoot = tmpRoot(t);
  areaDir(locksRoot, 'coord');
  mkdirSync(join(locksRoot, '_meta'));
  writeFile(locksRoot, '_meta/locks', 'x');
  expectPubError(
    () => withServiceDeps(stub, () => publishKnowledgeSave(locksRoot, COORD, request(ID_B))),
    'unsafe_path',
    { cause: true },
  );
  assert.equal(mutex, false, 'the mutex must never be taken through an unsafe lock path');
  assert.equal(readFile(locksRoot, '_meta/locks'), 'x', 'the foreign locks file must stay untouched');
  assert.equal(existsSync(join(locksRoot, 'coord', 'notes', 'k.md')), false, 'no note may be written');
});

test('a symlinked _meta is refused through the lstat seam without creating anything', (t) => {
  const realLstat = captureRealFs().lstatSync;
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  let mutex = false;
  withFsOverrides({
    lstatSync(path, ...rest) {
      if (path === join(root, '_meta')) {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false, dev: 1, ino: 1 };
      }
      return realLstat(path, ...rest);
    },
  }, () => {
    expectPubError(
      () => withServiceDeps({
        withMutexAt() { mutex = true; throw new Error('must not reach the mutex'); },
        publishGitChanges: () => ({ ...GIT_OFF }),
      }, () => publishKnowledgeSave(root, COORD, { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n' })),
      'unsafe_path',
      { cause: true },
    );
  });
  assert.equal(mutex, false, 'the mutex must never be taken for a symlinked _meta');
  assert.equal(existsSync(join(root, '_meta')), false, 'the symlink-looking _meta must not be created');
  assert.equal(existsSync(join(root, 'coord', 'notes', 'k.md')), false, 'no note may be written');
});

test('stage failures carry only the sanitized code and message, never private details', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = withServiceDeps({
    publishGitChanges: () => ({ ...GIT_OFF }),
    syncMarkdownMemory() {
      const error = new Error('/private/abs/secret token');
      error.code = 'stale_write';
      throw error;
    },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'secret', kind: 'note', body: '# SECRET-BODY\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.index.error, {
    code: 'stale_write', message: 'concurrent change detected; refresh and retry',
  });
  const json = JSON.stringify(result);
  assert.ok(!json.includes('/private/abs'), 'no absolute private path may leak');
  assert.ok(!json.includes('secret token'), 'no external error message may leak');
  assert.ok(!json.includes(root), 'no absolute root may leak');
  assert.ok(!json.includes('# SECRET-BODY'), 'no document body may leak');
});

test('a string stage failure maps to the publication_failed fallback', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = withServiceDeps({
    publishGitChanges: () => ({ ...GIT_OFF }),
    syncMarkdownMemory() { throw '/private/string'; },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.index.error, { code: 'publication_failed', message: 'publication stage failed' });
  const json = JSON.stringify(result);
  assert.ok(!json.includes('/private/string'), 'no external message may leak');
  assert.ok(!json.includes(root), 'no absolute root may leak');
});

test('a git throw yields a sanitized failed git stage', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = withServiceDeps({
    publishGitChanges() { throw new Error('/private/git path'); },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.git, { policy: null, status: 'failed', reason: 'publication stage failed', committed: [] });
  const json = JSON.stringify(result);
  assert.ok(!json.includes('/private/git'), 'no external git message may leak');
  assert.ok(!json.includes(root), 'no absolute root may leak');
});

test('a non-regex-safe failure code maps to the publication_failed fallback', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = withServiceDeps({
    publishGitChanges: () => ({ ...GIT_OFF }),
    syncMarkdownMemory() {
      const error = new Error('boom');
      error.code = 'private/code path';
      throw error;
    },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_B, key: 'b', kind: 'note', body: '# B\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.index.error, { code: 'publication_failed', message: 'publication stage failed' });
});

test('a fully committed git stage keeps the result published', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const committed = ['.agents/coord/notes/k.md', '.agents/coord/index.md'];
  const result = withServiceDeps({
    publishGitChanges: () => ({ policy: 'current', status: 'committed', reason: null, committed }),
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.deepEqual(result.git.committed, committed);
  assert.equal(existsSync(join(root, 'coord', 'notes', 'k.md')), true);
});

test('a committed git stage with a reason is reported as partial', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const committed = ['.agents/coord/notes/k.md', '.agents/coord/index.md'];
  const result = withServiceDeps({
    publishGitChanges: () => ({
      policy: 'current', status: 'committed',
      reason: 'the git commit was published but the git index was not aligned',
      committed,
    }),
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.equal(result.git.reason, 'the git commit was published but the git index was not aligned');
  assert.deepEqual(result.git.committed, committed);
});

test('a failed git stage retries to committed with no new entries', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const calls = [];
  let count = 0;
  const fake = (agentsRoot, area, pathPrefix, operation, id, documentPath, entries, message) => {
    calls.push({ root: agentsRoot, area, pathPrefix, operation, id, documentPath, entries: entries.map((entry) => ({ ...entry })), message });
    count += 1;
    if (count === 1) return { policy: 'current', status: 'failed', reason: 'git publication failed', committed: [] };
    return { policy: 'current', status: 'committed', reason: null, committed: calls[calls.length - 1].entries.map((entry) => entry.path) };
  };
  const request = { area: 'coord', id: ID_A, key: 'g', kind: 'note', body: '# G\n', expectedRevision: null };
  const first = withServiceDeps({ publishGitChanges: fake }, () => publishKnowledgeSave(root, COORD, request));
  assert.equal(first.status, 'partial');
  assert.equal(first.partial, true);
  assert.equal(first.git.status, 'failed');
  assert.equal(first.document.published, true);

  const second = withServiceDeps({ publishGitChanges: fake }, () => publishKnowledgeSave(root, COORD, request));
  assert.equal(second.status, 'published');
  assert.equal(second.partial, false);
  assert.equal(second.document.action, 'none');
  assert.equal(second.navigation.action, 'none');
  assert.equal(second.index.status, 'unchanged');
  assert.equal(second.git.status, 'committed');
  assert.deepEqual(calls, [
    {
      root, area: 'coord', pathPrefix: '.agents', operation: 'save', id: ID_A,
      documentPath: '.agents/coord/notes/g.md',
      entries: [
        { path: '.agents/coord/notes/g.md', contentHash: sha(readFile(root, 'coord/notes/g.md')) },
        { path: '.agents/coord/index.md', contentHash: sha(readFile(root, 'coord/index.md')) },
      ],
      message: `knowledge save: ${ID_A}`,
    },
    {
      root, area: 'coord', pathPrefix: '.agents', operation: 'save', id: ID_A,
      documentPath: '.agents/coord/notes/g.md',
      entries: [],
      message: `knowledge save: ${ID_A}`,
    },
  ], 'the retry must pass no new writes and keep operation and id');
});
