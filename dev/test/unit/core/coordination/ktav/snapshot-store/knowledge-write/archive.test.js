import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ID_A, ID_B, ID_C, KNOWLEDGE_WRITE_PLAN_VERSION, MarkdownDocumentError,
  MarkdownIndexError, VERIFIED, doc, entry, expectCode, expectWriteError,
  parseMarkdownDocument, planDecisionRecord, planKnowledgeArchive, planKnowledgeSave, richDoc, sha,
} from './fixtures.js';

const NOTES = '.agents/coord/notes';
const RICH_BODY = '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n';
const NOOP = { version: 1, operation: 'archive', changed: false, changes: [] };

function applyChange(documents, plan) {
  documents[0].content = plan.changes[0].content;
}

test('archive stamps superseded_by on the source only, with exact plan shape', () => {
  assert.equal(KNOWLEDGE_WRITE_PLAN_VERSION, 1);
  const source = richDoc({ id: ID_A, verified: VERIFIED });
  const replacement = doc({ id: ID_B, key: 'note-b' });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, replacement)];
  const before = JSON.stringify(documents);
  const request = { id: ID_A, superseded_by: ID_B, expectedRevision: sha(source) };
  const requestBefore = JSON.stringify(request);
  const plan = planKnowledgeArchive(documents, CONTEXT, request);
  assert.deepEqual(Object.keys(plan), ['version', 'operation', 'changed', 'changes']);
  assert.deepEqual(
    { version: plan.version, operation: plan.operation, changed: plan.changed },
    { version: 1, operation: 'archive', changed: true },
  );
  assert.equal(plan.changes.length, 1);
  const change = plan.changes[0];
  assert.deepEqual(
    Object.keys(change),
    ['path', 'action', 'id', 'content', 'expectedRevision', 'contentHash'],
  );
  assert.equal(Object.hasOwn(change, 'move'), false);
  assert.equal(Object.hasOwn(change, 'rename'), false);
  assert.equal(change.action, 'update');
  assert.equal(change.path, `${NOTES}/a.md`);
  assert.equal(change.id, ID_A);
  assert.equal(change.expectedRevision, sha(source));
  assert.equal(change.contentHash, sha(change.content));
  assert.ok(change.content.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  const parsed = parseMarkdownDocument(change.content);
  assert.equal(parsed.metadata.superseded_by, ID_B);
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
  assert.equal(parsed.body, RICH_BODY);
  assert.equal(JSON.stringify(documents), before);
  assert.equal(JSON.stringify(request), requestBefore);
});

test('archive is idempotent after the plan is applied', () => {
  const source = richDoc({ id: ID_A, verified: VERIFIED });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  const request = { id: ID_A, superseded_by: ID_B, expectedRevision: sha(source) };
  const plan = planKnowledgeArchive(documents, CONTEXT, request);
  applyChange(documents, plan);
  const repeat = planKnowledgeArchive(documents, CONTEXT, request);
  assert.deepEqual(repeat, NOOP);
});

test('archive repeats as no-op when superseded_by already matches', () => {
  const source = richDoc({ id: ID_A, superseded_by: ID_B });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  const stale = { id: ID_A, superseded_by: ID_B, expectedRevision: 'f'.repeat(64) };
  assert.deepEqual(planKnowledgeArchive(documents, CONTEXT, stale), NOOP);
});

test('archive replaces an existing superseded_by value and preserves the body', () => {
  const source = richDoc({ id: ID_A, superseded_by: ID_C, verified: VERIFIED });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  const plan = planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B, expectedRevision: sha(source) });
  assert.equal(plan.changes.length, 1);
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.equal(parsed.metadata.superseded_by, ID_B);
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
  assert.equal(parsed.body, RICH_BODY);
});

test('archive rejects an invalid context and malformed requests', () => {
  const documents = [entry(`${NOTES}/a.md`, richDoc({ id: ID_A })), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectWriteError(() => planKnowledgeArchive(documents, null, { id: ID_A, superseded_by: ID_B }), 'invalid_context');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, null), 'invalid_request');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, []), 'invalid_request');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B, target: 'x' }), 'invalid_request');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, { id: ID_A }), 'invalid_request');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, { id: 'bad', superseded_by: ID_B }), 'invalid_request');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: 'bad' }), 'invalid_request');
  expectWriteError(() => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B, expectedRevision: 'ABC' }), 'invalid_request');
});

test('archive reports a missing source or replacement as target_not_found', () => {
  const replacementOnly = [entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectWriteError(() => planKnowledgeArchive(replacementOnly, CONTEXT, { id: ID_A, superseded_by: ID_B }), 'target_not_found');
  const sourceOnly = [entry(`${NOTES}/a.md`, richDoc({ id: ID_A }))];
  expectWriteError(() => planKnowledgeArchive(sourceOnly, CONTEXT, { id: ID_A, superseded_by: ID_B }), 'target_not_found');
});

test('archive reports ambiguous source and replacement ids as ambiguous_target', () => {
  const ambiguousSource = [
    entry(`${NOTES}/a.md`, richDoc({ id: ID_A })),
    entry(`${NOTES}/a-copy.md`, richDoc({ id: ID_A })),
    entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' })),
  ];
  expectWriteError(() => planKnowledgeArchive(ambiguousSource, CONTEXT, { id: ID_A, superseded_by: ID_B }), 'ambiguous_target');
  const ambiguousReplacement = [
    entry(`${NOTES}/a.md`, richDoc({ id: ID_A })),
    entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' })),
    entry(`${NOTES}/b-copy.md`, doc({ id: ID_B, key: 'note-b' })),
  ];
  expectWriteError(() => planKnowledgeArchive(ambiguousReplacement, CONTEXT, { id: ID_A, superseded_by: ID_B }), 'ambiguous_target');
});

test('archive refuses a self supersession', () => {
  const source = richDoc({ id: ID_A });
  const documents = [entry(`${NOTES}/a.md`, source)];
  expectCode(
    () => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_A, expectedRevision: sha(source) }),
    MarkdownDocumentError,
    'invalid_metadata',
  );
});

test('archive enforces the expected revision of the source document', () => {
  const source = richDoc({ id: ID_A });
  const documents = [entry(`${NOTES}/a.md`, source), entry(`${NOTES}/b.md`, doc({ id: ID_B, key: 'note-b' }))];
  expectWriteError(
    () => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B, expectedRevision: 'b'.repeat(64) }),
    'revision_conflict',
  );
  expectWriteError(
    () => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B }),
    'revision_conflict',
  );
});

test('archive rejects invalid documents', () => {
  expectCode(
    () => planKnowledgeArchive(null, CONTEXT, { id: ID_A, superseded_by: ID_B }),
    MarkdownIndexError,
    'invalid_documents',
  );
});

test('archive rejects a two-node supersession cycle A->B->A', () => {
  const sourceB = richDoc({ id: ID_B, key: 'note-b' });
  const sourceA = richDoc({ id: ID_A, superseded_by: ID_B, verified: VERIFIED });
  const documents = [entry(`${NOTES}/a.md`, sourceA), entry(`${NOTES}/b.md`, sourceB)];
  expectWriteError(
    () => planKnowledgeArchive(documents, CONTEXT, { id: ID_B, superseded_by: ID_A, expectedRevision: sha(sourceB) }),
    'supersession_cycle',
  );
});

test('save and decision cannot close a supersession cycle through a dangling reference', () => {
  const documents = [entry(`${NOTES}/a.md`, richDoc({ id: ID_A, superseded_by: ID_B }))];
  const request = { id: ID_B, key: 'next', path: `${NOTES}/b.md`, body: '# B\n', superseded_by: ID_A };
  expectWriteError(() => planKnowledgeSave(documents, CONTEXT, { ...request, kind: 'note' }), 'supersession_cycle');
  expectWriteError(() => planDecisionRecord(documents, CONTEXT, request), 'supersession_cycle');
});

test('archive rejects a long supersession cycle C->A->B->C', () => {
  const sourceA = richDoc({ id: ID_A, superseded_by: ID_B });
  const sourceB = richDoc({ id: ID_B, superseded_by: ID_C });
  const sourceC = richDoc({ id: ID_C, superseded_by: null });
  const documents = [
    entry(`${NOTES}/a.md`, sourceA),
    entry(`${NOTES}/b.md`, sourceB),
    entry(`${NOTES}/c.md`, sourceC),
  ];
  expectWriteError(
    () => planKnowledgeArchive(documents, CONTEXT, { id: ID_C, superseded_by: ID_A, expectedRevision: sha(sourceC) }),
    'supersession_cycle',
  );
});

test('archive allows an acyclic supersession chain', () => {
  const sourceA = richDoc({ id: ID_A, superseded_by: ID_C, verified: VERIFIED });
  const sourceB = richDoc({ id: ID_B, key: 'note-b', superseded_by: ID_C });
  const sourceC = richDoc({ id: ID_C, key: 'note-c' });
  const documents = [
    entry(`${NOTES}/a.md`, sourceA),
    entry(`${NOTES}/b.md`, sourceB),
    entry(`${NOTES}/c.md`, sourceC),
  ];
  const plan = planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B, expectedRevision: sha(sourceA) });
  assert.equal(plan.changed, true);
  assert.equal(plan.changes.length, 1);
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.equal(parsed.metadata.superseded_by, ID_B);
  assert.deepEqual(parsed.metadata.verified, VERIFIED);
  assert.equal(parsed.body, RICH_BODY);
});

test('archive rejects when the replacement is already inside a cycle', () => {
  const sourceA = richDoc({ id: ID_A });
  const sourceB = richDoc({ id: ID_B, key: 'note-b', superseded_by: ID_C });
  const sourceC = richDoc({ id: ID_C, key: 'note-c', superseded_by: ID_B });
  const documents = [
    entry(`${NOTES}/a.md`, sourceA),
    entry(`${NOTES}/b.md`, sourceB),
    entry(`${NOTES}/c.md`, sourceC),
  ];
  expectWriteError(
    () => planKnowledgeArchive(documents, CONTEXT, { id: ID_A, superseded_by: ID_B, expectedRevision: sha(sourceA) }),
    'supersession_cycle',
  );
});
