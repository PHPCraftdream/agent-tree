// Service recovery tests for knowledge-write/service.js (§8, #90): competing
// edits between planning and publication, injected navigation/snapshot sync
// failures with retry recovery, git failure/conflict surfacing,
// link/archive/decision contracts and result privacy on partial results.
// publishGitChanges is always stubbed; filesystem work stays under a temp root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MARKDOWN_FORMAT, createMarkdownDocument, parseMarkdownDocument,
} from '../../../../../../skills/agent-new/assets/markdown/index.js';
import { readMarkdownSnapshot } from '../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import { KnowledgeWriteError } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js';
import {
  ID_A, ID_B, ID_C, ID_D, KnowledgePublicationError, MarkdownSnapshotError,
  areaDir, expectPubError, knowledgePublicationDeps, publishDecisionRecord,
  publishKnowledgeArchive, publishKnowledgeLink, publishKnowledgeSave,
  readFile, sha, tmpRoot, withServiceDeps, writeFile,
} from './fixtures.js';

const GIT_OFF = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] };
const COORD = { owner: 'coord', agent: 'coord' };
const HEX = /^[0-9a-f]{64}$/;
function gitSpy(calls = []) {
  return (agentsRoot, area, pathPrefix, operation, id, documentPath, entries, message) => {
    calls.push({ root: agentsRoot, area, pathPrefix, operation, id, documentPath, entries: entries.map((entry) => ({ ...entry })), message });
    return { ...GIT_OFF };
  };
}
function withGit(overrides, fn) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }), ...overrides }, fn);
}

// KnowledgeWriteError expectations
function expectWriteError(fn, code) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown instanceof KnowledgeWriteError, `expected KnowledgeWriteError ${code}, got ${String(thrown)}`);
  assert.equal(thrown.code, code);
  return thrown;
}

function metadata(id, key, owner = 'coord', kind = 'note', extras = {}) {
  return {
    format: MARKDOWN_FORMAT, id, key, owner, kind, links: [], sources: [],
    superseded_by: null, verified: null, ...extras,
  };
}

function createNote(root, id, key, body = '# Note\n', area = 'coord', context = { owner: 'editor' }) {
  return withServiceDeps({ publishGitChanges: gitSpy() }, () =>
    publishKnowledgeSave(root, context, { area, id, key, kind: 'note', body, expectedRevision: null }));
}

// Disk paths never carry the pathPrefix: publishTextFile strips it; repo paths stay prefixed.
const fsDocPath = (area, filename) => `${area}/notes/${filename}`;

test('link publishes the backlink in the source document only', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  createNote(root, ID_A, 'note-a');
  createNote(root, ID_B, 'note-b');
  const revA = sha(readFile(root, fsDocPath('coord', 'note-a.md')));
  const targetBefore = readFile(root, fsDocPath('coord', 'note-b.md'));
  const calls = [];
  const result = withServiceDeps({ publishGitChanges: gitSpy(calls) }, () =>
    publishKnowledgeLink(root, COORD, { area: 'coord', source: ID_A, target: ID_B, expectedRevision: revA }));
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.operation, 'link');
  assert.equal(result.id, ID_A);
  const sourceAfter = readFile(root, fsDocPath('coord', 'note-a.md'));
  assert.deepEqual(result.document, {
    path: '.agents/coord/notes/note-a.md', action: 'update', changed: true, published: true, revision: sha(sourceAfter),
  });
  const nav = readFile(root, 'coord/index.md');
  assert.deepEqual(result.navigation, {
    path: '.agents/coord/index.md', action: 'none', changed: false, published: false, revision: sha(nav), error: null,
  });
  assert.equal(result.index.status, 'synced');
  assert.equal(result.index.error, null);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    root, area: 'coord', pathPrefix: '.agents', operation: 'link', id: ID_A,
    documentPath: '.agents/coord/notes/note-a.md',
    entries: [{ path: '.agents/coord/notes/note-a.md', contentHash: sha(sourceAfter) }],
    message: `knowledge link: ${ID_A}`,
  });
  const parsed = parseMarkdownDocument(sourceAfter);
  assert.deepEqual(parsed.metadata.links, [ID_B]);
  assert.equal(parsed.body, '# Note\n');
  assert.equal(readFile(root, fsDocPath('coord', 'note-b.md')), targetBefore);
});

test('repeating a link with a stale revision is unchanged and keeps the link', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  createNote(root, ID_A, 'note-a');
  createNote(root, ID_B, 'note-b');
  withServiceDeps({ publishGitChanges: gitSpy() }, () =>
    publishKnowledgeLink(root, COORD, {
      area: 'coord', source: ID_A, target: ID_B, expectedRevision: sha(readFile(root, fsDocPath('coord', 'note-a.md'))),
    }));
  const sourceAfter = readFile(root, fsDocPath('coord', 'note-a.md'));
  const navAfter = readFile(root, 'coord/index.md');
  const result = withGit({}, () =>
    publishKnowledgeLink(root, COORD, { area: 'coord', source: ID_A, target: ID_B, expectedRevision: 'f'.repeat(64) }));
  assert.equal(result.status, 'unchanged');
  assert.equal(result.partial, false);
  assert.deepEqual(result.document, {
    path: '.agents/coord/notes/note-a.md', action: 'none', changed: false, published: false, revision: sha(sourceAfter),
  });
  assert.deepEqual(result.navigation, {
    path: '.agents/coord/index.md', action: 'none', changed: false, published: false, revision: sha(navAfter), error: null,
  });
  assert.equal(result.index.status, 'unchanged');
  assert.deepEqual(parseMarkdownDocument(readFile(root, fsDocPath('coord', 'note-a.md'))).metadata.links, [ID_B]);
});

test('self links and ambiguous document ids are refused with KnowledgeWriteError', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  createNote(root, ID_A, 'note-a');
  createNote(root, ID_B, 'note-b');
  expectWriteError(() => withGit({}, () =>
    publishKnowledgeLink(root, COORD, { area: 'coord', source: ID_A, target: ID_A })), 'self_link');
  writeFile(root, 'coord/notes/dup.md', createMarkdownDocument(metadata(ID_A, 'dup'), '# Dup\n'));
  expectWriteError(() => withGit({}, () =>
    publishKnowledgeSave(root, COORD, { area: 'coord', id: ID_A, key: 'x' })), 'ambiguous_target');
  expectWriteError(() => withGit({}, () =>
    publishKnowledgeLink(root, COORD, { area: 'coord', source: ID_A, target: ID_B })), 'ambiguous_target');
  expectWriteError(() => withGit({}, () =>
    publishKnowledgeArchive(root, COORD, { area: 'coord', id: ID_A, superseded_by: ID_B })), 'ambiguous_target');
});

test('a specialist may link across areas only from its own source document', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  areaDir(root, 'other');
  createNote(root, ID_A, 'note-a');
  createNote(root, ID_C, 'note-c', '# C\n', 'other', { owner: 'other' });
  const otherBefore = readFile(root, fsDocPath('other', 'note-c.md'));
  const revA = sha(readFile(root, fsDocPath('coord', 'note-a.md')));
  const result = withGit({}, () =>
    publishKnowledgeLink(root, COORD, { area: 'coord', source: ID_A, target: ID_C, expectedRevision: revA }));
  assert.equal(result.status, 'published');
  assert.deepEqual(parseMarkdownDocument(readFile(root, fsDocPath('coord', 'note-a.md'))).metadata.links, [ID_C]);
  const coordNav = readFile(root, 'coord/index.md');
  assert.ok(coordNav.includes('note-a'));
  assert.ok(!coordNav.includes('note-c'), 'coord navigation must not list other-area documents');
  assert.equal(readFile(root, fsDocPath('other', 'note-c.md')), otherBefore);

  expectPubError(
    () => withGit({}, () => publishKnowledgeLink(root, COORD, { area: 'coord', source: ID_C, target: ID_A })),
    'forbidden',
  );
  expectPubError(
    () => withGit({}, () => publishKnowledgeSave(root, COORD, {
      area: 'coord', id: ID_C, kind: 'note', expectedRevision: sha(otherBefore),
    })),
    'forbidden',
  );
  expectPubError(
    () => withGit({}, () => publishKnowledgeArchive(root, COORD, { area: 'coord', id: ID_C, superseded_by: ID_A })),
    'forbidden',
  );
  assert.equal(readFile(root, fsDocPath('other', 'note-c.md')), otherBefore);
});

test('archive marks the superseded document and refreshes navigation', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  createNote(root, ID_A, 'note-a', '# A\n');
  createNote(root, ID_B, 'note-b');
  const revA = sha(readFile(root, fsDocPath('coord', 'note-a.md')));
  const calls = [];
  const result = withServiceDeps({ publishGitChanges: gitSpy(calls) }, () =>
    publishKnowledgeArchive(root, COORD, { area: 'coord', id: ID_A, superseded_by: ID_B, expectedRevision: revA }));
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.operation, 'archive');
  assert.equal(result.id, ID_A);
  const fileAfter = readFile(root, fsDocPath('coord', 'note-a.md'));
  assert.deepEqual(result.document, {
    path: '.agents/coord/notes/note-a.md', action: 'update', changed: true, published: true, revision: sha(fileAfter),
  });
  const navAfter = readFile(root, 'coord/index.md');
  assert.deepEqual(result.navigation, {
    path: '.agents/coord/index.md', action: 'update', changed: true, published: true, revision: sha(navAfter), error: null,
  });
  assert.deepEqual(calls[0], {
    root, area: 'coord', pathPrefix: '.agents', operation: 'archive', id: ID_A,
    documentPath: '.agents/coord/notes/note-a.md',
    entries: [{ path: '.agents/coord/notes/note-a.md', contentHash: sha(fileAfter) }, { path: '.agents/coord/index.md', contentHash: sha(navAfter) }],
    message: `knowledge archive: ${ID_A}`,
  });
  const parsed = parseMarkdownDocument(fileAfter);
  assert.equal(parsed.metadata.superseded_by, ID_B);
  assert.equal(parsed.body, '# A\n');
  assert.ok(readFile(root, 'coord/index.md').includes('(superseded)'));

  const stale = withGit({}, () =>
    publishKnowledgeArchive(root, COORD, { area: 'coord', id: ID_A, superseded_by: ID_B, expectedRevision: 'f'.repeat(64) }));
  assert.equal(stale.status, 'unchanged');
  assert.equal(stale.document.action, 'none');
  assert.equal(stale.navigation.action, 'none');
  assert.equal(stale.index.status, 'unchanged');
});

test('decision records publish, repeat idempotently and refuse divergence', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const request = {
    area: 'coord', id: ID_D, key: 'adopt-x', body: '# Decision\nAdopt X.\n', sources: ['src/x.js'],
  };
  const calls = [];
  const result = withServiceDeps({ publishGitChanges: gitSpy(calls) }, () =>
    publishDecisionRecord(root, COORD, request));
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.operation, 'decision');
  assert.equal(result.id, ID_D);
  assert.equal(result.document.path, '.agents/coord/decisions/adopt-x.md');
  assert.equal(result.document.action, 'create');
  assert.equal(result.navigation.action, 'create');
  assert.equal(result.navigation.published, true);
  const fileAfter = readFile(root, 'coord/decisions/adopt-x.md');
  const parsed = parseMarkdownDocument(fileAfter);
  assert.equal(parsed.metadata.kind, 'decision');
  assert.equal(parsed.metadata.owner, 'coord');
  assert.equal(parsed.metadata.id, ID_D);
  assert.deepEqual(parsed.metadata.sources, ['src/x.js']);
  assert.ok(readFile(root, 'coord/index.md').includes('— decision'));
  assert.deepEqual(calls[0], {
    root, area: 'coord', pathPrefix: '.agents', operation: 'decision', id: ID_D,
    documentPath: '.agents/coord/decisions/adopt-x.md',
    entries: [
      { path: '.agents/coord/decisions/adopt-x.md', contentHash: sha(fileAfter) }, { path: '.agents/coord/index.md', contentHash: sha(readFile(root, 'coord/index.md')) },
    ],
    message: `knowledge decision: ${ID_D}`,
  });
  const repeat = withGit({}, () => publishDecisionRecord(root, COORD, request));
  assert.equal(repeat.status, 'unchanged');
  assert.deepEqual(repeat.document, {
    path: '.agents/coord/decisions/adopt-x.md', action: 'none', changed: false, published: false, revision: sha(fileAfter),
  });
  const navAfter = readFile(root, 'coord/index.md');
  assert.equal(repeat.navigation.action, 'none');
  assert.equal(repeat.navigation.revision, sha(navAfter));
  assert.equal(repeat.index.status, 'unchanged');
  assert.equal(readdirSync(join(root, 'coord', 'decisions')).length, 1);
  assert.equal(repeat.id, ID_D);

  expectWriteError(() => withGit({}, () =>
    publishDecisionRecord(root, COORD, { ...request, body: '# Other\n' })), 'already_exists');
  assert.equal(readFile(root, 'coord/decisions/adopt-x.md'), fileAfter);

  expectPubError(
    () => withGit({}, () => publishDecisionRecord(root, COORD, { area: 'coord', id: ID_D, body: '# X\n' })),
    'invalid_request',
  );

  writeFile(root, 'coord/decisions/take.md', createMarkdownDocument(metadata(ID_A, 'take'), '# Take\n'));
  expectWriteError(() => withGit({}, () =>
    publishDecisionRecord(root, COORD, { area: 'coord', id: ID_B, key: 'take', body: '# Take\n' })), 'path_conflict');
});

test('a competing document edit between planning and publication aborts with stale_write', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const original = createMarkdownDocument(metadata(ID_A, 'a'), '# Old\n');
  writeFile(root, 'coord/notes/a.md', original);
  const realPublish = knowledgePublicationDeps.publishTextFile;
  let thrown;
  try {
    withServiceDeps({
      publishGitChanges: gitSpy(),
      publishTextFile(rootArg, segments, content, options) {
        if (segments[segments.length - 1] === 'a.md') {
          writeFileSync(join(rootArg, ...segments), 'competitor');
        }
        return realPublish(rootArg, segments, content, options);
      },
    }, () => publishKnowledgeSave(root, COORD, {
      area: 'coord', id: ID_A, key: 'a2', body: '# New\n', expectedRevision: sha(original),
    }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof KnowledgePublicationError || thrown.name === 'KnowledgePublicationError');
  assert.equal(thrown.code, 'stale_write');
  assert.equal(readFile(root, 'coord/notes/a.md'), 'competitor');
  assert.equal(existsSync(join(root, 'coord', 'index.md')), false, 'navigation must stay absent');
  assert.equal(readMarkdownSnapshot(root).status, 'missing');
  assert.equal(readdirSync(join(root, 'coord', 'notes')).filter((name) => name.endsWith('.tmp')).length, 0);
});

test('a competing index edit yields a partial result that a retry completes', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  writeFile(root, 'coord/index.md', '# Index\nAuthor\n');
  const realPublish = knowledgePublicationDeps.publishTextFile;
  let count = 0;
  const calls = [];
  const first = withServiceDeps({
    publishGitChanges: gitSpy(calls),
    publishTextFile(rootArg, segments, content, options) {
      if (segments[segments.length - 1] === 'index.md') {
        count += 1;
        writeFileSync(join(rootArg, ...segments), '# Index\nManual\n');
      }
      return realPublish(rootArg, segments, content, options);
    },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'r', kind: 'note', body: '# Note\n', expectedRevision: null,
  }));
  assert.equal(first.status, 'partial');
  assert.equal(first.partial, true);
  assert.equal(first.document.action, 'create');
  assert.deepEqual(first.navigation, {
    path: '.agents/coord/index.md', action: 'update', changed: true, published: false, revision: null,
    error: { code: 'stale_write', message: 'concurrent change detected; refresh and retry' },
  });
  assert.equal(first.index.status, 'synced');
  assert.equal(first.index.error, null);
  assert.deepEqual(first.git, GIT_OFF);
  assert.deepEqual(calls[0].entries, [{ path: '.agents/coord/notes/r.md', contentHash: sha(readFile(root, 'coord/notes/r.md')) }], 'git must see only the document, not the failed navigation');
  assert.equal(existsSync(join(root, 'coord', 'notes', 'r.md')), true);
  assert.equal(readFile(root, 'coord/index.md'), '# Index\nManual\n');
  assert.ok(readMarkdownSnapshot(root).status === 'ok');
  assert.ok(readMarkdownSnapshot(root).snapshot.documents.some((record) => record.id === ID_A));

  const second = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'r', kind: 'note', body: '# Note\n', expectedRevision: null,
  }));
  assert.equal(second.status, 'published');
  assert.equal(second.partial, false);
  assert.equal(second.document.action, 'none');
  assert.equal(second.document.published, false);
  assert.equal(second.navigation.action, 'update');
  assert.equal(second.navigation.published, true);
  assert.equal(second.navigation.error, null);
  assert.equal(second.index.status, 'unchanged');
  assert.equal(second.index.error, null);
  assert.equal(readFile(root, 'coord/index.md'), '# Index\nManual\n<!-- agent-tree-navigation:start -->\n- [r](notes/r.md) — note\n<!-- agent-tree-navigation:end -->\n');
  assert.equal(readdirSync(join(root, 'coord', 'notes')).length, 1, 'document must not be duplicated');

  const third = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'r', kind: 'note', body: '# Note\n', expectedRevision: null,
  }));
  assert.equal(third.status, 'unchanged');
  assert.equal(third.partial, false);
  assert.equal(third.document.action, 'none');
  assert.equal(third.navigation.action, 'none');
  assert.equal(third.index.status, 'unchanged');
});

test('an injected navigation failure yields a partial result that a retry completes', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const realPublish = knowledgePublicationDeps.publishTextFile;
  const calls = [];
  const first = withServiceDeps({
    publishGitChanges: gitSpy(calls),
    publishTextFile(rootArg, segments, content, options) {
      if (segments[segments.length - 1] === 'index.md') throw new Error('nav boom');
      return realPublish(rootArg, segments, content, options);
    },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'r', kind: 'note', body: '# Note\n', expectedRevision: null,
  }));
  assert.equal(first.status, 'partial');
  assert.equal(first.partial, true);
  assert.deepEqual(first.navigation, {
    path: '.agents/coord/index.md', action: 'create', changed: true, published: false, revision: null,
    error: { code: 'publication_failed', message: 'publication stage failed' },
  });
  assert.equal(first.index.status, 'synced');
  assert.deepEqual(calls[0].entries, [{ path: '.agents/coord/notes/r.md', contentHash: sha(readFile(root, 'coord/notes/r.md')) }], 'git must see only the published document');
  assert.equal(existsSync(join(root, 'coord', 'index.md')), false);
  assert.equal(existsSync(join(root, 'coord', 'notes', 'r.md')), true);
  assert.ok(readMarkdownSnapshot(root).snapshot.documents.some((record) => record.id === ID_A));

  const second = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'r', kind: 'note', body: '# Note\n', expectedRevision: null,
  }));
  assert.equal(second.status, 'published');
  assert.equal(second.partial, false);
  assert.equal(second.document.action, 'none');
  assert.equal(second.navigation.action, 'create');
  assert.equal(second.navigation.published, true);
  assert.equal(second.index.status, 'unchanged');
  assert.equal(readFile(root, 'coord/index.md'), '<!-- agent-tree-navigation:start -->\n- [r](notes/r.md) — note\n<!-- agent-tree-navigation:end -->\n');

  const third = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'r', kind: 'note', body: '# Note\n', expectedRevision: null,
  }));
  assert.equal(third.status, 'unchanged');
  assert.equal(third.partial, false);
});

test('an index sync failure is reported and repaired by a retry sync', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const calls = [];
  const first = withServiceDeps({
    publishGitChanges: gitSpy(calls),
    syncMarkdownMemory() { throw new MarkdownSnapshotError('stale_write', 'snapshot changed'); },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 's', kind: 'note', body: '# S\n', expectedRevision: null,
  }));
  assert.equal(first.status, 'partial');
  assert.equal(first.partial, true);
  assert.equal(first.navigation.action, 'create');
  assert.deepEqual(first.index, {
    status: 'failed', revision: null, snapshotRevision: null, changes: [],
    error: { code: 'stale_write', message: 'concurrent change detected; refresh and retry' },
  });
  assert.deepEqual(calls[0].entries, [
    { path: '.agents/coord/notes/s.md', contentHash: sha(readFile(root, 'coord/notes/s.md')) }, { path: '.agents/coord/index.md', contentHash: sha(readFile(root, 'coord/index.md')) },
  ]);
  assert.equal(existsSync(join(root, 'coord', 'notes', 's.md')), true);
  assert.equal(existsSync(join(root, 'coord', 'index.md')), true);
  assert.equal(readMarkdownSnapshot(root).status, 'missing');

  const second = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 's', kind: 'note', body: '# S\n', expectedRevision: null,
  }));
  assert.equal(second.status, 'published');
  assert.equal(second.partial, false);
  assert.equal(second.document.action, 'none');
  assert.equal(second.navigation.action, 'none');
  assert.equal(second.index.status, 'synced');
  assert.equal(second.index.error, null);
  assert.ok(Array.isArray(second.index.changes));
  const snapshot = readMarkdownSnapshot(root);
  assert.equal(snapshot.status, 'ok');
  assert.ok(snapshot.snapshot.documents.some((record) => record.id === ID_A));

  const third = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 's', kind: 'note', body: '# S\n', expectedRevision: null,
  }));
  assert.equal(third.status, 'unchanged');
  assert.equal(third.partial, false);
  assert.equal(third.index.status, 'unchanged');
});

test('a non-object sync failure maps to the publication_failed fallback', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = withServiceDeps({
    publishGitChanges: gitSpy(),
    syncMarkdownMemory() { throw 'boom'; },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_B, key: 'b', kind: 'note', body: '# B\n', expectedRevision: null,
  }));
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.deepEqual(result.index.error, { code: 'publication_failed', message: 'publication stage failed' });
  assert.equal(result.index.status, 'failed');
});

test('git publication failure and conflict surface as partial results', (t) => {
  const request = { area: 'coord', id: ID_A, key: 'g', kind: 'note', body: '# G\n', expectedRevision: null };
  const failedRoot = tmpRoot(t);
  areaDir(failedRoot, 'coord');
  const failed = withServiceDeps({
    publishGitChanges() { throw new Error('git down'); },
  }, () => publishKnowledgeSave(failedRoot, COORD, request));
  assert.equal(failed.status, 'partial');
  assert.equal(failed.partial, true);
  assert.deepEqual(failed.git, { policy: null, status: 'failed', reason: 'publication stage failed', committed: [] });
  assert.equal(failed.document.published, true);
  assert.equal(existsSync(join(failedRoot, 'coord', 'notes', 'g.md')), true);

  const conflictRoot = tmpRoot(t);
  areaDir(conflictRoot, 'coord');
  const conflicted = withServiceDeps({
    publishGitChanges: () => ({ policy: 'current', status: 'conflict', reason: 'staged foreign', committed: [] }),
  }, () => publishKnowledgeSave(conflictRoot, COORD, request));
  assert.equal(conflicted.status, 'partial');
  assert.equal(conflicted.partial, true);
  assert.equal(conflicted.git.status, 'conflict');
  assert.equal(conflicted.git.reason, 'staged foreign');
  assert.equal(existsSync(join(conflictRoot, 'coord', 'notes', 'g.md')), true);
});

test('partial results keep body and root path out of the JSON payload', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = withServiceDeps({
    publishGitChanges: gitSpy(),
    syncMarkdownMemory() { throw new MarkdownSnapshotError('stale_write', 'snapshot changed'); },
  }, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_C, key: 'p', kind: 'note', body: '# Note\nsecret-body', expectedRevision: null,
  }));
  assert.equal(result.partial, true);
  const json = JSON.stringify(result);
  assert.ok(!json.includes(root), 'partial result JSON must not leak the absolute root');
  assert.ok(!json.includes('# Note') && !json.includes('secret-body'), 'partial result JSON must not leak the document body');
});
