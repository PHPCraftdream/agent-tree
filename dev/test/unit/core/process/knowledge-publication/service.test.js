// Service-contract tests for knowledge-write/service.js (§8, #90): option,
// context and request normalization, root/prefix/area preparation, unsafe
// stored snapshots, discovery passthrough, happy save with idempotency and
// authority, save updates over rich/legacy documents, all document kinds,
// navigation author-byte preservation, nested-area filtering and injected
// mutex/body error passthrough. Git publication is always stubbed — no test
// here ever reaches real git. Filesystem work stays under a temp root.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  MARKDOWN_FORMAT, MarkdownDocumentError, createMarkdownDocument,
  parseMarkdownDocument,
} from '../../../../../../skills/agent-new/assets/markdown/index.js';
import { readMarkdownSnapshot } from '../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import { MarkdownIndexError } from '../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { KnowledgeWriteError } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js';
import {
  ID_A, ID_B, ID_C, ID_D, KnowledgePublicationError, MutexTimeoutError,
  PortableMemoryError, areaDir, expectPubError, publishKnowledgeSave,
  readFile, sha, tmpRoot, withServiceDeps, writeFile,
} from './fixtures.js';

const GIT_OFF = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] };
const COORD = { owner: 'coord', agent: 'coord' };
const HEX = /^[0-9a-f]{64}$/;
// publishTextFile receives segments with the pathPrefix stripped, so on disk
// every document lives at root/<area>/<rest>; repo paths keep the prefix.
function diskOf(repoPath) {
  return repoPath.split('/').slice(1).join('/');
}

function gitSpy(calls = []) {
  return (agentsRoot, area, pathPrefix, operation, id, documentPath, entries, message) => {
    calls.push({
      root: agentsRoot, area, pathPrefix, operation, id, documentPath,
      entries: entries.map((entry) => ({ ...entry })), message,
    });
    return { ...GIT_OFF };
  };
}

function withGit(overrides, fn) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }), ...overrides }, fn);
}

function createNote(root, id, key, body = '# Note\n', area = 'coord', context = { owner: 'editor' }, options = {}) {
  return withServiceDeps({ publishGitChanges: gitSpy() }, () =>
    publishKnowledgeSave(root, context, { area, id, key, kind: 'note', body, expectedRevision: null }, options));
}

function assertHex(value, label) {
  assert.equal(typeof value, 'string', label);
  assert.match(value, HEX, label);
}

test('normalizeOptions rejects non-plain objects and unknown option keys', () => {
  for (const options of [null, [], 'x', 7]) {
    expectPubError(
      () => publishKnowledgeSave(null, COORD, { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n' }, options),
      'invalid_options',
    );
  }
  expectPubError(
    () => publishKnowledgeSave(null, COORD, { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n' }, { pathPrefix: 'memory', owner: 'x' }),
    'invalid_options',
  );
});

test('normalizeContext validates shape, keys, owner and specialist agent', () => {
  const request = { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n' };
  for (const context of [null, [], 'x']) {
    expectPubError(() => publishKnowledgeSave(null, context, request), 'invalid_context');
  }
  expectPubError(() => publishKnowledgeSave(null, {}, request), 'invalid_context', { cause: true });
  expectPubError(() => publishKnowledgeSave(null, { owner: 'bad owner' }, request), 'invalid_context', { cause: true });
  expectPubError(() => publishKnowledgeSave(null, { owner: 'coord', extra: 1 }, request), 'invalid_context');
  expectPubError(() => publishKnowledgeSave(null, { owner: 'coord', agent: 42 }, request), 'invalid_context');
  expectPubError(() => publishKnowledgeSave(null, { owner: 'coord', agent: 'a//b' }, request), 'invalid_context', { cause: true });
  expectPubError(() => publishKnowledgeSave(null, { owner: 'coord', agent: '..' }, request), 'invalid_context', { cause: true });
  expectPubError(() => publishKnowledgeSave(null, { owner: 'other', agent: 'coord' }, request), 'invalid_context');
});

test('request shape: plain object, allowed keys, area validation and authority', () => {
  const context = { owner: 'editor' };
  for (const request of [null, [], 'x']) {
    expectPubError(() => publishKnowledgeSave(null, context, request), 'invalid_request');
  }
  for (const request of [
    { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', path: 'x.md' },
    { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', owner: 'x' },
  ]) {
    expectPubError(() => publishKnowledgeSave(null, context, request), 'invalid_request');
  }
  expectPubError(
    () => publishKnowledgeSave(null, context, { area: 42, id: ID_A, key: 'k', kind: 'note', body: '# X\n' }),
    'invalid_request',
  );
  expectPubError(
    () => publishKnowledgeSave(null, context, { area: '../bad', id: ID_A, key: 'k', kind: 'note', body: '# X\n' }),
    'invalid_request',
    { cause: true },
  );
  expectPubError(
    () => publishKnowledgeSave(null, context, { id: ID_A, key: 'k', kind: 'note', body: '# X\n' }),
    'invalid_request',
  );
  expectPubError(
    () => publishKnowledgeSave(null, COORD, { area: 'other', id: ID_A, key: 'k', kind: 'note', body: '# X\n' }),
    'forbidden',
  );
});

test('root preparation: bad agentsRoot, missing root path and unsafe path prefix', (t) => {
  const request = { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n' };
  for (const agentsRoot of [null, '']) {
    let thrown;
    try {
      withGit({}, () => publishKnowledgeSave(agentsRoot, { owner: 'editor' }, request));
    } catch (error) { thrown = error; }
    assert.ok(thrown instanceof PortableMemoryError, 'invalid agentsRoot must surface as PortableMemoryError');
    assert.equal(thrown.code, 'invalid_root');
  }
  const root = tmpRoot(t);
  const missing = join(root, 'no-such-root');
  expectPubError(() => withGit({}, () => publishKnowledgeSave(missing, { owner: 'editor' }, request)), 'invalid_root');
  assert.equal(existsSync(missing), false, 'missing root must not be created');
  let pathThrown;
  try {
    withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, request, { pathPrefix: '../x' }));
  } catch (error) { pathThrown = error; }
  assert.ok(pathThrown instanceof PortableMemoryError, 'bad pathPrefix must surface as PortableMemoryError');
  assert.equal(pathThrown.code, 'invalid_path');
});

test('unknown area is refused and leaves no files behind', (t) => {
  const root = tmpRoot(t);
  expectPubError(
    () => withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, { area: 'ghost', id: ID_A, key: 'k', kind: 'note', body: '# X\n' })),
    'area_not_found',
  );
  assert.deepEqual(readdirSync(root), ['_meta'], 'only the mutex _meta tree may appear');
});

test('unsafe stored snapshot aborts before any write', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  mkdirSync(join(root, '_meta', 'markdown-index.json'), { recursive: true });
  expectPubError(
    () => withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, { area: 'coord', id: ID_A, key: 'unsafe', kind: 'note', body: '# X\n' })),
    'unsafe_path',
  );
  assert.equal(existsSync(join(root, 'coord', 'notes', 'unsafe.md')), false, 'note file must be absent');
});

test('discovery domain errors pass through unchanged', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/decisions/team/node.json', '{}');
  let thrown;
  try {
    withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n' }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof PortableMemoryError, 'PortableMemoryError must be rethrown');
  assert.equal(thrown.code, 'conflict');
  assert.equal(existsSync(join(root, 'coord', 'notes', 'k.md')), false, 'no note file');
});

test('happy owner save publishes document, navigation, index and git stages', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const calls = [];
  const result = withServiceDeps({ publishGitChanges: gitSpy(calls) }, () =>
    publishKnowledgeSave(
      root, { owner: 'editor' },
      { area: 'coord', id: ID_A, key: 'note-a', kind: 'note', body: '# Note\n', expectedRevision: null },
      { pathPrefix: 'memory' },
    ));
  assert.equal(result.version, 1);
  assert.equal(result.operation, 'save');
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.area, 'coord');
  assert.equal(result.id, ID_A);
  const fileContent = readFile(root, diskOf('memory/coord/notes/note-a.md'));
  assert.deepEqual(result.document, {
    path: 'memory/coord/notes/note-a.md', action: 'create', changed: true, published: true, revision: sha(fileContent),
  });
  assert.match(result.document.revision, HEX);
  const navContent = readFile(root, diskOf('memory/coord/index.md'));
  assert.deepEqual(result.navigation, {
    path: 'memory/coord/index.md', action: 'create', changed: true, published: true, revision: sha(navContent), error: null,
  });
  assert.equal(result.index.status, 'synced');
  assert.match(result.index.revision, HEX);
  assert.match(result.index.snapshotRevision, HEX);
  assert.ok(Array.isArray(result.index.changes));
  assert.equal(result.index.error, null);
  assert.deepEqual(result.git, GIT_OFF);
  const parsed = parseMarkdownDocument(fileContent);
  assert.equal(parsed.metadata.owner, 'editor');
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.metadata.key, 'note-a');
  assert.equal(parsed.metadata.kind, 'note');
  assert.equal(parsed.body, '# Note\n');
  assert.equal(navContent, '<!-- agent-tree-navigation:start -->\n- [note-a](notes/note-a.md) — note\n<!-- agent-tree-navigation:end -->\n');
  const snapshot = readMarkdownSnapshot(root);
  assert.equal(snapshot.status, 'ok');
  const record = snapshot.snapshot.documents.find((entry) => entry.id === ID_A);
  assert.ok(record, 'snapshot must include the published record');
  assert.equal(record.path, 'memory/coord/notes/note-a.md');
  const json = JSON.stringify(result);
  assert.ok(!json.includes(root), 'result JSON must not leak the absolute root');
  assert.ok(!json.includes('# Note'), 'result JSON must not leak the document body');
  assert.deepEqual(calls, [{
    root, area: 'coord', pathPrefix: 'memory', operation: 'save', id: ID_A,
    documentPath: 'memory/coord/notes/note-a.md',
    entries: [
      { path: 'memory/coord/notes/note-a.md', contentHash: sha(fileContent) },
      { path: 'memory/coord/index.md', contentHash: sha(navContent) },
    ],
    message: `knowledge save: ${ID_A}`,
  }]);
});

test('repeating an identical save is unchanged everywhere', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const request = { area: 'coord', id: ID_A, key: 'note-a', kind: 'note', body: '# Note\n', expectedRevision: null };
  withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, request, { pathPrefix: 'memory' }));
  const fileBefore = readFile(root, diskOf('memory/coord/notes/note-a.md'));
  const navBefore = readFile(root, diskOf('memory/coord/index.md'));
  const snapshotBefore = JSON.stringify(readMarkdownSnapshot(root).snapshot);
  const calls = [];
  const result = withServiceDeps({ publishGitChanges: gitSpy(calls) }, () =>
    publishKnowledgeSave(root, { owner: 'editor' }, request, { pathPrefix: 'memory' }));
  assert.equal(result.status, 'unchanged');
  assert.equal(result.partial, false);
  assert.deepEqual(result.document, {
    path: 'memory/coord/notes/note-a.md', action: 'none', changed: false, published: false, revision: sha(fileBefore),
  });
  assert.deepEqual(result.navigation, {
    path: 'memory/coord/index.md', action: 'none', changed: false, published: false, revision: sha(navBefore), error: null,
  });
  assert.deepEqual(result.index, { status: 'unchanged', revision: result.index.revision, snapshotRevision: result.index.snapshotRevision, changes: [], error: null });
  assert.match(result.index.revision, HEX);
  assert.match(result.index.snapshotRevision, HEX);
  assert.deepEqual(result.git, GIT_OFF);
  assert.equal(readFile(root, diskOf('memory/coord/notes/note-a.md')), fileBefore);
  assert.equal(readFile(root, diskOf('memory/coord/index.md')), navBefore);
  assert.equal(JSON.stringify(readMarkdownSnapshot(root).snapshot), snapshotBefore);
  assert.deepEqual(calls, [{
    root, area: 'coord', pathPrefix: 'memory', operation: 'save', id: ID_A,
    documentPath: 'memory/coord/notes/note-a.md',
    entries: [], message: `knowledge save: ${ID_A}`,
  }]);
});

test('a specialist agent may publish into its own area', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const result = createNote(root, ID_B, 'note-b', '# B\n', 'coord', COORD);
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.deepEqual(result.document, {
    path: '.agents/coord/notes/note-b.md', action: 'create', changed: true, published: true,
    revision: sha(readFile(root, diskOf('.agents/coord/notes/note-b.md'))),
  });
  assert.equal(existsSync(join(root, 'coord', 'notes', 'note-b.md')), true);
});

function writeRichDocument(root) {
  const metadata = {
    format: MARKDOWN_FORMAT, id: ID_A, key: 'old', owner: 'coord', kind: 'note',
    links: [], sources: [], superseded_by: null, verified: null,
  };
  const body = '# Body\r\n\r\n```markdown\r\n## in code\r\n```\r\n';
  const doc = '\uFEFF' + createMarkdownDocument(metadata, body).replace(
    '```ktav agent-tree-metadata\r\n',
    '```ktav agent-tree-metadata\r\n## comment\r\n',
  );
  writeFile(root, diskOf('.agents/coord/notes/rich.md'), doc);
  return doc;
}

test('rich update rejects a wrong expectedRevision without touching anything', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const original = writeRichDocument(root);
  let thrown;
  try {
    withGit({}, () => publishKnowledgeSave(root, COORD, {
      area: 'coord', id: ID_A, key: 'bad', kind: 'note', body: '# New\r\n', expectedRevision: 'f'.repeat(64),
    }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof KnowledgeWriteError, 'revision_conflict must surface as KnowledgeWriteError');
  assert.equal(thrown.code, 'revision_conflict');
  assert.equal(readFile(root, diskOf('.agents/coord/notes/rich.md')), original);
  assert.equal(existsSync(join(root, 'coord', 'index.md')), false, 'navigation must stay absent');
});

test('rich update preserves BOM, comment line and replaces key and body', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const original = writeRichDocument(root);
  const result = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'new-key', kind: 'note', body: '# New\r\n\r\nText\r\n',
    expectedRevision: sha(original),
  }));
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.document.action, 'update');
  assert.equal(result.document.published, true);
  const updated = readFile(root, diskOf('.agents/coord/notes/rich.md'));
  assert.ok(updated.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## comment\r\n'), 'BOM and comment must be preserved');
  const parsed = parseMarkdownDocument(updated);
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.metadata.key, 'new-key');
  assert.equal(parsed.metadata.owner, 'coord');
  assert.equal(parsed.body, '# New\r\n\r\nText\r\n');
  const nav = readFile(root, 'coord/index.md');
  assert.ok(nav.includes('new-key'), 'navigation must list the new key');
  assert.deepEqual(result.git, GIT_OFF);
});

test('legacy document adoption assigns metadata and preserves the body', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const legacy = '# Legacy\r\nBody\r\n';
  writeFile(root, diskOf('.agents/coord/notes/legacy.md'), legacy);
  const result = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_B, key: 'legacy', kind: 'note', expectedRevision: sha(legacy),
  }));
  assert.equal(result.status, 'published');
  assert.equal(result.document.action, 'update');
  assert.equal(result.document.published, true);
  const parsed = parseMarkdownDocument(readFile(root, diskOf('.agents/coord/notes/legacy.md')));
  assert.equal(parsed.metadata.id, ID_B);
  assert.equal(parsed.metadata.owner, 'coord');
  assert.equal(parsed.body, legacy);
  assert.ok(readFile(root, 'coord/index.md').includes('legacy'));
});

test('all document kinds map to their area paths and invalid shapes are refused', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const ID_E = 'doc-55555555-5555-4555-8555-555555555555';
  const kinds = [
    ['charter', ID_A, '.agents/coord/charter.md'],
    ['checkpoint', ID_B, '.agents/coord/checkpoint.md'],
    ['note', ID_C, '.agents/coord/notes/kind-note.md'],
    ['decision', ID_D, '.agents/coord/decisions/kind-decision.md'],
    ['task', ID_E, '.agents/coord/tasks/kind-task.md'],
  ];
  for (const [kind, id, path] of kinds) {
    const result = withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, {
      area: 'coord', id, key: `kind-${kind}`, kind, body: '# X\n', expectedRevision: null,
    }));
    assert.equal(result.status, 'published', kind);
    assert.equal(result.document.path, path, kind);
    assert.equal(existsSync(join(root, diskOf(path))), true, kind);
  }
  const unusedId = 'doc-66666666-6666-4666-8666-666666666666';
  expectPubError(
    () => withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, { area: 'coord', id: unusedId, key: 'x', kind: 'bogus', body: '# X\n' })),
    'invalid_request',
  );
  expectPubError(
    () => withGit({}, () => publishKnowledgeSave(root, { owner: 'editor' }, { area: 'coord', id: unusedId, key: '', kind: 'note', body: '# X\n' })),
    'invalid_request',
  );
});

test('existing index.md author bytes are preserved and navigation appends with CRLF', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const source = '\uFEFF# Index\r\n\r\nAuthor intro.\r\n';
  writeFile(root, 'coord/index.md', source);
  const result = createNote(root, ID_A, 'a', '# A\n');
  assert.equal(result.navigation.action, 'update');
  assert.equal(result.navigation.published, true);
  assert.equal(result.status, 'published');
  const nav = readFile(root, 'coord/index.md');
  assert.equal(
    nav,
    source + '<!-- agent-tree-navigation:start -->\r\n- [a](notes/a.md) — note\r\n<!-- agent-tree-navigation:end -->\r\n',
  );
});

function writeNoteFile(root, rel, id, key, owner) {
  const metadata = {
    format: MARKDOWN_FORMAT, id, key, owner, kind: 'note',
    links: [], sources: [], superseded_by: null, verified: null,
  };
  const body = rel.endsWith('b.md') ? '# B\n' : '# A\n';
  const doc = createMarkdownDocument(metadata, body);
  writeFile(root, rel, doc);
  return doc;
}

test('nested areas: parent navigation excludes nested-cell documents', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  areaDir(root, 'coord/worker');
  const fileA = writeNoteFile(root, 'coord/notes/a.md', ID_A, 'a', 'coord');
  writeNoteFile(root, 'coord/worker/notes/b.md', ID_B, 'b', 'coord/worker');
  const result = withGit({}, () => publishKnowledgeSave(root, COORD, {
    area: 'coord', id: ID_A, key: 'a2', kind: 'note', expectedRevision: sha(fileA),
  }));
  assert.equal(result.status, 'published');
  const nav = readFile(root, 'coord/index.md');
  assert.ok(nav.includes('notes/a.md'));
  assert.ok(nav.includes('a2'));
  assert.ok(!nav.includes('worker/notes/b.md'), 'parent navigation must exclude nested-cell documents');
  assert.equal(readFile(root, 'coord/worker/notes/b.md'), createMarkdownDocument({
    format: MARKDOWN_FORMAT, id: ID_B, key: 'b', owner: 'coord/worker', kind: 'note',
    links: [], sources: [], superseded_by: null, verified: null,
  }, '# B\n'), 'nested document must stay untouched');

  const fileB = readFile(root, 'coord/worker/notes/b.md');
  const nested = withServiceDeps({ publishGitChanges: gitSpy() }, () =>
    publishKnowledgeSave(root, { owner: 'coord/worker', agent: 'coord/worker' }, {
      area: 'coord/worker', id: ID_B, key: 'b2', kind: 'note', expectedRevision: sha(fileB),
    }));
  assert.equal(nested.status, 'published');
  assert.equal(nested.navigation.path, '.agents/coord/worker/index.md');
  const nestedNav = readFile(root, 'coord/worker/index.md');
  assert.ok(nestedNav.includes('notes/b.md'));
  assert.ok(nestedNav.includes('b2'));
  assert.ok(!nestedNav.includes('../notes/a.md'), 'nested navigation must exclude parent-cell documents');
});

test('an unknown kind in an update body surfaces MarkdownDocumentError untouched', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const original = writeNoteFile(root, 'coord/notes/a.md', ID_A, 'a', 'coord');
  let thrown;
  try {
    withGit({}, () => publishKnowledgeSave(root, COORD, {
      area: 'coord', id: ID_A, kind: 'bogus', expectedRevision: sha(original),
    }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof MarkdownDocumentError);
  assert.equal(thrown.code, 'invalid_metadata');
  assert.equal(readFile(root, 'coord/notes/a.md'), original);
});

test('a reserved key maps to MarkdownIndexError before any file is created', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  let thrown;
  try {
    withGit({}, () => publishKnowledgeSave(root, COORD, {
      area: 'coord', id: ID_A, key: 'con', kind: 'note', body: '# X\n', expectedRevision: null,
    }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof MarkdownIndexError);
  assert.equal(thrown.code, 'invalid_path');
  assert.equal(existsSync(join(root, 'coord', 'notes', 'con.md')), false);
});

test('mutex timeout, plain errors and KnowledgePublicationError pass through runOperation', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const request = { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null };

  const locked = expectPubError(
    () => withServiceDeps({ withMutexAt() { throw new MutexTimeoutError('x'); } }, () => publishKnowledgeSave(root, COORD, request)),
    'publication_locked',
    { cause: true },
  );
  assert.ok(locked.cause instanceof MutexTimeoutError);

  const failed = expectPubError(
    () => withServiceDeps({ withMutexAt() { throw new Error('boom'); } }, () => publishKnowledgeSave(root, COORD, request)),
    'publication_failed',
    { cause: true },
  );
  assert.equal(failed.cause.message, 'boom');

  const custom = new KnowledgePublicationError('custom', 'mine');
  let thrown;
  try {
    withServiceDeps({ withMutexAt() { throw custom; } }, () => publishKnowledgeSave(root, COORD, request));
  } catch (error) { thrown = error; }
  assert.equal(thrown, custom, 'KnowledgePublicationError must pass through unchanged');
  assert.equal(thrown.code, 'custom');
});
