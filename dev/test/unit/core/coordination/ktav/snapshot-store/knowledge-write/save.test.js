import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ID_A, ID_B, ID_C, KNOWLEDGE_WRITE_PLAN_VERSION, VERIFIED,
  doc, entry, parseMarkdownDocument, planKnowledgeSave, richDoc, sha,
} from './fixtures.js';

const NOTES = '.agents/coord/notes';

test('create builds a full document change with exact keys', () => {
  assert.equal(KNOWLEDGE_WRITE_PLAN_VERSION, 1);
  const body = '# Новая заметка\r\n\r\nТекст 🧭\r\n';
  const request = {
    id: ID_A,
    path: `${NOTES}/new.md`,
    key: 'new-note',
    kind: 'note',
    body,
    links: [ID_B],
    sources: ['src/a.js'],
    verified: VERIFIED,
    expectedRevision: null,
  };
  const documents = [entry(`${NOTES}/a.md`, doc({ id: ID_B }))];
  const before = JSON.stringify(documents);
  const requestBefore = JSON.stringify(request);
  const plan = planKnowledgeSave(documents, CONTEXT, request);
  assert.deepEqual(Object.keys(plan), ['version', 'operation', 'changed', 'changes']);
  assert.deepEqual(
    { version: plan.version, operation: plan.operation, changed: plan.changed },
    { version: 1, operation: 'save', changed: true },
  );
  assert.equal(plan.changes.length, 1);
  const change = plan.changes[0];
  assert.deepEqual(
    Object.keys(change),
    ['path', 'action', 'id', 'content', 'expectedRevision', 'contentHash'],
  );
  assert.equal(change.path, `${NOTES}/new.md`);
  assert.equal(change.action, 'create');
  assert.equal(change.id, ID_A);
  assert.equal(change.expectedRevision, null);
  assert.equal(change.contentHash, sha(change.content));
  const parsed = parseMarkdownDocument(change.content);
  assert.deepEqual(parsed.metadata, {
    format: 1,
    id: ID_A,
    key: 'new-note',
    owner: 'coordination',
    kind: 'note',
    links: [ID_B],
    sources: ['src/a.js'],
    superseded_by: null,
    verified: VERIFIED,
  });
  assert.equal(parsed.body, body);
  assert.equal(JSON.stringify(documents), before);
  assert.equal(JSON.stringify(request), requestBefore);
});

test('create defaults links, sources, superseded_by, verified to empty/unknown', () => {
  const plan = planKnowledgeSave([], { owner: 'coordination/worker' }, {
    id: ID_A,
    path: `${NOTES}/note.md`,
    key: 'note',
    kind: 'note',
    body: '# Note\n',
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.deepEqual(parsed.metadata, {
    format: 1,
    id: ID_A,
    key: 'note',
    owner: 'coordination/worker',
    kind: 'note',
    links: [],
    sources: [],
    superseded_by: null,
    verified: null,
  });
  assert.equal(parsed.body, '# Note\n');
});

test('update of a rich document preserves bytes and prefix', () => {
  const source = richDoc({ id: ID_A, key: 'old-key', links: [ID_B], sources: ['src/a.js'], verified: VERIFIED });
  const documents = [entry(`${NOTES}/a.md`, source)];
  const plan = planKnowledgeSave(documents, CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    key: 'new-key',
    links: [ID_B],
    sources: ['src/a.js'],
    verified: VERIFIED,
  });
  assert.equal(plan.operation, 'save');
  assert.equal(plan.changed, true);
  const change = plan.changes[0];
  assert.equal(change.action, 'update');
  assert.equal(change.path, `${NOTES}/a.md`);
  assert.equal(change.expectedRevision, sha(source));
  assert.equal(change.contentHash, sha(change.content));
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.key, 'new-key');
  assert.deepEqual(parsed.metadata.links, [ID_B]);
  assert.deepEqual(parsed.metadata.sources, ['src/a.js']);
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
  assert.equal(parsed.body, '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n');
});

test('update with differing arrays and fields rewrites metadata', () => {
  const source = richDoc({ id: ID_A, links: [ID_B], sources: ['src/a.js'], verified: VERIFIED });
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    kind: 'decision',
    links: [ID_B, ID_C],
    sources: ['src/b.js'],
    superseded_by: ID_C,
    verified: null,
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.equal(parsed.metadata.kind, 'decision');
  assert.deepEqual(parsed.metadata.links, [ID_B, ID_C]);
  assert.deepEqual(parsed.metadata.sources, ['src/b.js']);
  assert.equal(parsed.metadata.superseded_by, ID_C);
  assert.equal(parsed.metadata.verified, null);
  assert.equal(parsed.body, '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n');
});

test('body replacement resets unconfirmed verification but keeps prefix', () => {
  const source = richDoc({ id: ID_A, verified: VERIFIED });
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    body: '# Replacement\r\n\r\nBody.\r\n',
  });
  const change = plan.changes[0];
  assert.equal(change.action, 'update');
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.verified, null);
  assert.equal(parsed.body, '# Replacement\r\n\r\nBody.\r\n');
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
});

test('body replacement with explicit verified keeps the confirmation', () => {
  const source = richDoc({ id: ID_A, verified: VERIFIED });
  const verified = { at: '2026-12-22', revision: 'git-1234567', by: 'coordination' };
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    body: '# Confirmed\n',
    verified,
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.deepEqual(parsed.metadata.verified, verified);
  assert.equal(parsed.body, '# Confirmed\n');
});

test('identical body and fields is a no-op despite stale expectedRevision', () => {
  const source = doc({ id: ID_A }, '# Same\n');
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    body: '# Same\n',
    expectedRevision: 'f'.repeat(64),
  });
  assert.deepEqual(plan, { version: 1, operation: 'save', changed: false, changes: [] });
});

test('applied update re-plans as a no-op and accepts the same path', () => {
  const source = richDoc({ id: ID_A, key: 'old-key', links: [ID_B], sources: ['src/a.js'], verified: VERIFIED });
  const request = {
    id: ID_A,
    path: `${NOTES}/a.md`,
    expectedRevision: sha(source),
    key: 'new-key',
    links: [ID_B],
    sources: ['src/a.js'],
    verified: VERIFIED,
  };
  const documents = [entry(`${NOTES}/a.md`, source)];
  const plan = planKnowledgeSave(documents, CONTEXT, request);
  assert.equal(plan.changed, true);
  const applied = [entry(`${NOTES}/a.md`, plan.changes[0].content)];
  const retry = planKnowledgeSave(applied, CONTEXT, request);
  assert.deepEqual(retry, { version: 1, operation: 'save', changed: false, changes: [] });
});

test('legacy explicit id assignment preserves the original body', () => {
  const legacy = '# Legacy\r\n\r\nText\r\n';
  const path = `${NOTES}/legacy.md`;
  const documents = [entry(path, legacy)];
  const request = {
    id: ID_A,
    path,
    key: 'legacy-note',
    kind: 'note',
    expectedRevision: sha(legacy),
  };
  const plan = planKnowledgeSave(documents, CONTEXT, request);
  const change = plan.changes[0];
  assert.equal(change.action, 'update');
  assert.equal(change.id, ID_A);
  assert.equal(change.path, path);
  assert.equal(change.expectedRevision, sha(legacy));
  assert.equal(change.contentHash, sha(change.content));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.owner, 'coordination');
  assert.equal(parsed.metadata.key, 'legacy-note');
  assert.equal(parsed.metadata.kind, 'note');
  assert.deepEqual(parsed.metadata.links, []);
  assert.deepEqual(parsed.metadata.sources, []);
  assert.equal(parsed.metadata.superseded_by, null);
  assert.equal(parsed.metadata.verified, null);
  assert.equal(parsed.body, legacy);
  const retry = planKnowledgeSave([entry(path, change.content)], CONTEXT, request);
  assert.deepEqual(retry, { version: 1, operation: 'save', changed: false, changes: [] });
});

test('legacy assignment with a provided body replaces it', () => {
  const legacy = '# Old\n';
  const path = `${NOTES}/legacy-lf.md`;
  const plan = planKnowledgeSave([entry(path, legacy)], CONTEXT, {
    id: ID_A,
    path,
    key: 'legacy-note',
    kind: 'note',
    body: '# Rewritten\n',
    expectedRevision: sha(legacy),
  });
  const change = plan.changes[0];
  assert.equal(change.action, 'update');
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.body, '# Rewritten\n');
  assert.ok(change.content.indexOf(parsed.body) > 0);
  assert.ok(change.content.startsWith('```ktav agent-tree-metadata\n'));
});

test('body equal update with key change updates only key and preserves verified', () => {
  const source = richDoc({ id: ID_A, verified: VERIFIED });
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    key: 'renamed-key',
    body: '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n',
  });
  assert.equal(plan.changed, true);
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.equal(parsed.metadata.key, 'renamed-key');
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
  assert.equal(parsed.body, '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n');
});

test('legacy assignment with BOM replaces the body', () => {
  const legacy = '\uFEFF# Legacy\r\n\r\nText\r\n';
  const path = `${NOTES}/legacy-bom.md`;
  const body = '# New legacy\r\n\r\nBody.\r\n';
  const plan = planKnowledgeSave([entry(path, legacy)], CONTEXT, {
    id: ID_A,
    path,
    key: 'legacy-bom',
    kind: 'note',
    body,
    expectedRevision: sha(legacy),
  });
  const change = plan.changes[0];
  assert.equal(change.action, 'update');
  assert.equal(change.expectedRevision, sha(legacy));
  assert.equal(change.contentHash, sha(change.content));
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n'));
  assert.ok(change.content.includes('\r\n```\r\n# New legacy\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.metadata.key, 'legacy-bom');
  assert.equal(parsed.metadata.owner, 'coordination');
  assert.equal(parsed.body, body);
});

test('legacy assignment with BOM without body keeps the original body', () => {
  const legacy = '\uFEFF# Legacy BOM\r\n\r\nBody.\r\n';
  const path = `${NOTES}/legacy-bom-keep.md`;
  const plan = planKnowledgeSave([entry(path, legacy)], CONTEXT, {
    id: ID_A,
    path,
    key: 'legacy-bom-keep',
    kind: 'note',
    expectedRevision: sha(legacy),
  });
  const change = plan.changes[0];
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.body, legacy.slice(1));
});

test('body append after a document ending at the closing fence without LF', () => {
  const source = doc({ id: ID_A, key: 'edge-note' }, '').slice(0, -1);
  assert.equal(parseMarkdownDocument(source).body, '');
  const body = '# First body\n';
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    body,
  });
  const change = plan.changes[0];
  assert.equal(change.action, 'update');
  assert.equal(change.expectedRevision, sha(source));
  assert.ok(change.content.endsWith('\n```\n# First body\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.body, body);
});

test('body append after a CRLF BOM commented document without trailing CRLF', () => {
  const source = richDoc({ id: ID_A, key: 'edge-crlf' }, '').slice(0, -2);
  assert.equal(parseMarkdownDocument(source).body, '');
  const body = '# Added\r\n\r\nBody.\r\n';
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    body,
  });
  const change = plan.changes[0];
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  assert.ok(change.content.endsWith('\r\n```\r\n# Added\r\n\r\nBody.\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.metadata.key, 'edge-crlf');
  assert.equal(parsed.body, body);
});

test('body removal empties the document body', () => {
  const source = doc({ id: ID_A }, 'Body\n');
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    body: '',
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.body, '');
});

test('sources change without verified resets verification and keeps prefix', () => {
  const source = richDoc({ id: ID_A, sources: ['src/a.js'], verified: VERIFIED });
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    sources: ['src/b.js'],
  });
  const change = plan.changes[0];
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.deepEqual(parsed.metadata.sources, ['src/b.js']);
  assert.equal(parsed.metadata.verified, null);
  assert.equal(parsed.body, '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n');
});

test('sources change with explicit verified keeps the confirmation', () => {
  const source = richDoc({ id: ID_A, sources: ['src/a.js'], verified: VERIFIED });
  const verified = { at: '2026-12-22', revision: 'git-1234567', by: 'coordination' };
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    sources: ['src/b.js'],
    verified,
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.deepEqual(parsed.metadata.sources, ['src/b.js']);
  assert.deepEqual(parsed.metadata.verified, verified);
});

test('unchanged sources with a key change preserve verified', () => {
  const source = richDoc({ id: ID_A, key: 'old-key', sources: ['src/a.js'], verified: VERIFIED });
  const plan = planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
    id: ID_A,
    expectedRevision: sha(source),
    key: 'new-key',
    sources: ['src/a.js'],
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.equal(parsed.metadata.key, 'new-key');
  assert.deepEqual(parsed.metadata.sources, ['src/a.js']);
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
});
