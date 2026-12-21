import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ID_A, ID_B, ID_C, KNOWLEDGE_WRITE_PLAN_VERSION, MarkdownDocumentError,
  MarkdownIndexError, VERIFIED, doc, entry, expectCode, expectWriteError,
  parseMarkdownDocument, planKnowledgeLink, richDoc, sha,
} from './fixtures.js';

const NOTES = '.agents/coord/notes';
const RICH_BODY = '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n';
const SIXTY_FOUR_LINKS = Array.from({ length: 64 }, (_, i) => `doc-${String(i + 1).padStart(8, '0')}-1111-4111-8111-111111111111`);

function applyChange(documents, plan) {
  documents[0].content = plan.changes[0].content;
}

test('link appends the target id to source metadata with exact plan shape', () => {
  assert.equal(KNOWLEDGE_WRITE_PLAN_VERSION, 1);
  const source = richDoc({ id: ID_A, links: [ID_C], sources: ['src/a.js'], verified: VERIFIED });
  const target = doc({ id: ID_B, key: 'note-b' });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, target)];
  const before = JSON.stringify(documents);
  const request = { source: ID_A, target: ID_B, expectedRevision: sha(source) };
  const requestBefore = JSON.stringify(request);
  const plan = planKnowledgeLink(documents, CONTEXT, request);
  assert.deepEqual(Object.keys(plan), ['version', 'operation', 'changed', 'changes']);
  assert.deepEqual(
    { version: plan.version, operation: plan.operation, changed: plan.changed },
    { version: 1, operation: 'link', changed: true },
  );
  assert.equal(plan.changes.length, 1);
  const change = plan.changes[0];
  assert.deepEqual(
    Object.keys(change),
    ['path', 'action', 'id', 'content', 'expectedRevision', 'contentHash'],
  );
  assert.equal(change.action, 'update');
  assert.equal(change.path, `${NOTES}/a.md`);
  assert.equal(change.id, ID_A);
  assert.equal(change.expectedRevision, sha(source));
  assert.equal(change.contentHash, sha(change.content));
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.deepEqual(parsed.metadata.links, [ID_C, ID_B]);
  assert.deepEqual(parsed.metadata.sources, ['src/a.js']);
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
  assert.equal(parsed.body, RICH_BODY);
  assert.equal(JSON.stringify(documents), before);
  assert.equal(JSON.stringify(request), requestBefore);
});

test('link leaves the target document content untouched', () => {
  const source = richDoc({ id: ID_A, links: [ID_C] });
  const target = doc({ id: ID_B, key: 'note-b' });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, target)];
  const plan = planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B, expectedRevision: sha(source) });
  assert.equal(plan.changes.length, 1);
  assert.notEqual(plan.changes[0].path, `${NOTES}/b.md`);
  assert.equal(documents[1].content, target);
});

test('link is idempotent even with a stale expectedRevision', () => {
  const source = doc({ id: ID_A, links: [ID_B] }, '# Source\n');
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  const stale = planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B, expectedRevision: 'f'.repeat(64) });
  assert.deepEqual(
    { version: stale.version, operation: stale.operation, changed: stale.changed, changes: stale.changes },
    { version: 1, operation: 'link', changed: false, changes: [] },
  );
  const repeated = planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B });
  assert.deepEqual(
    { version: repeated.version, operation: repeated.operation, changed: repeated.changed, changes: repeated.changes },
    { version: 1, operation: 'link', changed: false, changes: [] },
  );
});

test('link repeats as no-op after the happy plan is applied', () => {
  const source = richDoc({ id: ID_A, links: [ID_C], sources: ['src/a.js'], verified: VERIFIED });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  const request = { source: ID_A, target: ID_B, expectedRevision: sha(source) };
  const plan = planKnowledgeLink(documents, CONTEXT, request);
  applyChange(documents, plan);
  const repeat = planKnowledgeLink(documents, CONTEXT, request);
  assert.deepEqual(
    { version: repeat.version, operation: repeat.operation, changed: repeat.changed, changes: repeat.changes },
    { version: 1, operation: 'link', changed: false, changes: [] },
  );
});

test('link rejects an invalid context and malformed requests', () => {
  const documents = [entry(`${NOTES}/a.md`, richDoc({ id: ID_A })), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectWriteError(() => planKnowledgeLink(documents, null, { source: ID_A, target: ID_B }), 'invalid_context');
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, null), 'invalid_request');
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, []), 'invalid_request');
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B, owner: 'x' }), 'invalid_request');
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, { source: 'bad', target: ID_B }), 'invalid_request');
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: 'bad' }), 'invalid_request');
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B, expectedRevision: 'ABC' }), 'invalid_request');
});

test('link rejects invalid documents', () => {
  expectCode(
    () => planKnowledgeLink(null, CONTEXT, { source: ID_A, target: ID_B }),
    MarkdownIndexError,
    'invalid_documents',
  );
});

test('link reports a missing source or target as target_not_found', () => {
  const targetOnly = [entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectWriteError(() => planKnowledgeLink(targetOnly, CONTEXT, { source: ID_A, target: ID_B }), 'target_not_found');
  const sourceOnly = [entry(`${NOTES}/a.md`, richDoc({ id: ID_A }))];
  expectWriteError(() => planKnowledgeLink(sourceOnly, CONTEXT, { source: ID_A, target: ID_B }), 'target_not_found');
});

test('link reports ambiguous source and target ids as ambiguous_target', () => {
  const ambiguousSource = [
    entry(`${NOTES}/a.md`, richDoc({ id: ID_A })),
    entry(`${NOTES}/a-copy.md`, richDoc({ id: ID_A })),
    entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' })),
  ];
  expectWriteError(() => planKnowledgeLink(ambiguousSource, CONTEXT, { source: ID_A, target: ID_B }), 'ambiguous_target');
  const ambiguousTarget = [
    entry(`${NOTES}/a.md`, richDoc({ id: ID_A })),
    entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' })),
    entry(`${NOTES}/b-copy.md`, doc({ id: ID_B, key: 'note-b' })),
  ];
  expectWriteError(() => planKnowledgeLink(ambiguousTarget, CONTEXT, { source: ID_A, target: ID_B }), 'ambiguous_target');
});

test('link refuses a self link', () => {
  const documents = [entry(`${NOTES}/a.md`, richDoc({ id: ID_A }))];
  expectWriteError(() => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_A }), 'self_link');
});

test('link enforces the expected revision of the source document', () => {
  const source = richDoc({ id: ID_A, links: [ID_C] });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectWriteError(
    () => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B, expectedRevision: 'a'.repeat(64) }),
    'revision_conflict',
  );
  expectWriteError(
    () => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B }),
    'revision_conflict',
  );
});

test('link cannot exceed the 64-link metadata limit', () => {
  const source = richDoc({ id: ID_A, links: SIXTY_FOUR_LINKS });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectCode(
    () => planKnowledgeLink(documents, CONTEXT, { source: ID_A, target: ID_B, expectedRevision: sha(source) }),
    MarkdownDocumentError,
    'invalid_metadata',
  );
});
