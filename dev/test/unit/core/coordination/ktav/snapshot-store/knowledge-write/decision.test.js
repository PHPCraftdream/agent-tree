import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ID_A, ID_D, KNOWLEDGE_WRITE_PLAN_VERSION, MarkdownDocumentError,
  MarkdownIndexError, VERIFIED, doc, entry, expectCode, expectWriteError,
  parseMarkdownDocument, planDecisionRecord, sha,
} from './fixtures.js';

const DECISIONS = '.agents/coord/decisions';
const NOTES = '.agents/coord/notes';
const BODY = '# Decision\r\n\r\nAdopt X.\r\n';

test('decision create builds a full document change with exact keys', () => {
  assert.equal(KNOWLEDGE_WRITE_PLAN_VERSION, 1);
  const documents = [entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'note-a' }))];
  const before = JSON.stringify(documents);
  const request = {
    id: ID_D,
    path: `${DECISIONS}/adopt-x.md`,
    key: 'adopt-x',
    body: BODY,
    links: [ID_A],
    sources: ['src/x.js'],
    verified: VERIFIED,
  };
  const requestBefore = JSON.stringify(request);
  const plan = planDecisionRecord(documents, CONTEXT, request);
  assert.deepEqual(Object.keys(plan), ['version', 'operation', 'changed', 'changes']);
  assert.deepEqual(
    { version: plan.version, operation: plan.operation, changed: plan.changed },
    { version: 1, operation: 'decision', changed: true },
  );
  assert.equal(plan.changes.length, 1);
  const change = plan.changes[0];
  assert.deepEqual(
    Object.keys(change),
    ['path', 'action', 'id', 'content', 'expectedRevision', 'contentHash'],
  );
  assert.equal(change.path, `${DECISIONS}/adopt-x.md`);
  assert.equal(change.action, 'create');
  assert.equal(change.id, ID_D);
  assert.equal(change.expectedRevision, null);
  assert.equal(change.contentHash, sha(change.content));
  const parsed = parseMarkdownDocument(change.content);
  assert.deepEqual(parsed.metadata, {
    format: 1,
    id: ID_D,
    key: 'adopt-x',
    owner: 'coordination',
    kind: 'decision',
    links: [ID_A],
    sources: ['src/x.js'],
    superseded_by: null,
    verified: VERIFIED,
  });
  assert.equal(parsed.body, BODY);
  assert.equal(JSON.stringify(documents), before);
  assert.equal(JSON.stringify(request), requestBefore);
});

test('decision create applies metadata defaults', () => {
  const plan = planDecisionRecord([], { owner: 'coordination/worker' }, {
    id: ID_D,
    path: `${DECISIONS}/d.md`,
    key: 'd',
    body: '# D\n',
  });
  const parsed = parseMarkdownDocument(plan.changes[0].content);
  assert.deepEqual(parsed.metadata, {
    format: 1,
    id: ID_D,
    key: 'd',
    owner: 'coordination/worker',
    kind: 'decision',
    links: [],
    sources: [],
    superseded_by: null,
    verified: null,
  });
  assert.equal(parsed.body, '# D\n');
});

test('decision retries are exact no-ops with a single document after apply', () => {
  const documents = [entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'note-a' }))];
  const request = {
    id: ID_D,
    path: `${DECISIONS}/adopt-x.md`,
    key: 'adopt-x',
    body: BODY,
    links: [ID_A],
    sources: ['src/x.js'],
    verified: VERIFIED,
  };
  const plan = planDecisionRecord(documents, CONTEXT, request);
  documents.push(entry(`${DECISIONS}/adopt-x.md`, plan.changes[0].content));
  const repeat = planDecisionRecord(documents, CONTEXT, request);
  assert.deepEqual(repeat, { version: 1, operation: 'decision', changed: false, changes: [] });
  const ids = documents.map((item) => parseMarkdownDocument(item.content).metadata.id);
  assert.deepEqual(ids.filter((id) => id === ID_D), [ID_D]);
});

test('decision already_exists on any divergence from the created content', () => {
  const request = {
    id: ID_D,
    path: `${DECISIONS}/adopt-x.md`,
    key: 'adopt-x',
    body: BODY,
    links: [ID_A],
    sources: ['src/x.js'],
    verified: VERIFIED,
  };
  const documents = [
    entry(`${DECISIONS}/adopt-x.md`, doc({ id: ID_D, key: 'adopt-x', kind: 'decision', links: [ID_A], sources: ['src/x.js'], verified: VERIFIED }, BODY)),
  ];
  expectWriteError(
    () => planDecisionRecord(documents, CONTEXT, { ...request, body: '# Different\r\n' }),
    'already_exists',
  );
  expectWriteError(
    () => planDecisionRecord(documents, CONTEXT, { ...request, verified: null }),
    'already_exists',
  );
  expectWriteError(
    () => planDecisionRecord(documents, CONTEXT, { ...request, path: `${DECISIONS}/other.md` }),
    'already_exists',
  );
});

test('decision refuses occupied paths', () => {
  expectWriteError(
    () => planDecisionRecord([entry(`${DECISIONS}/adopt-x.md`, doc({ id: ID_A }))], CONTEXT, {
      id: ID_D, path: `${DECISIONS}/adopt-x.md`, key: 'adopt-x', body: BODY,
    }),
    'path_conflict',
  );
  expectWriteError(
    () => planDecisionRecord([entry(`${DECISIONS}/adopt-x.md`, '# Legacy note\n')], CONTEXT, {
      id: ID_D, path: `${DECISIONS}/adopt-x.md`, key: 'adopt-x', body: BODY,
    }),
    'path_conflict',
  );
});

test('decision validates the request shape', () => {
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, key: 'adopt-x', body: BODY }),
    'invalid_request',
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd' }),
    'invalid_request',
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: 42 }),
    'invalid_request',
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: doc() }),
    'metadata_in_body',
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: '```ktav agent-tree-metadata\nformat: 1\n' }),
    'metadata_in_body',
    { cause: true },
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: 'bad', path: `${DECISIONS}/d.md`, key: 'd', body: BODY }),
    'invalid_request',
  );
});

test('decision metadata is validated against the markdown schema', () => {
  expectCode(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, body: BODY }),
    MarkdownDocumentError,
    'invalid_metadata',
  );
  expectCode(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'Bad Key', body: BODY }),
    MarkdownDocumentError,
    'invalid_metadata',
  );
});

test('decision rejects null links and null sources', () => {
  for (const field of ['links', 'sources']) {
    expectCode(
      () => planDecisionRecord([], CONTEXT, {
        id: ID_D, path: `${DECISIONS}/null.md`, key: 'null-decision', body: BODY, [field]: null,
      }),
      MarkdownDocumentError,
      'invalid_metadata',
    );
  }
});

test('decision rejects unknown request keys', () => {
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: BODY, kind: 'decision' }),
    'invalid_request',
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: BODY, expectedRevision: null }),
    'invalid_request',
  );
  expectWriteError(
    () => planDecisionRecord([], CONTEXT, { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: BODY, owner: 'x' }),
    'invalid_request',
  );
});

test('decision rejects an invalid context and invalid inputs', () => {
  const request = { id: ID_D, path: `${DECISIONS}/d.md`, key: 'd', body: BODY };
  expectWriteError(() => planDecisionRecord([], null, request), 'invalid_context');
  expectCode(() => planDecisionRecord([], CONTEXT, { ...request, path: '../escape' }), MarkdownIndexError, 'invalid_path');
  expectCode(() => planDecisionRecord(null, CONTEXT, request), MarkdownIndexError, 'invalid_documents');
});

test('decision reports an ambiguous existing id as ambiguous_target', () => {
  const documents = [
    entry(`${DECISIONS}/one.md`, doc({ id: ID_D, key: 'one', kind: 'decision' }, BODY)),
    entry(`${DECISIONS}/two.md`, doc({ id: ID_D, key: 'two', kind: 'decision' }, BODY)),
  ];
  expectWriteError(
    () => planDecisionRecord(documents, CONTEXT, { id: ID_D, path: `${DECISIONS}/three.md`, key: 'three', body: BODY }),
    'ambiguous_target',
  );
});
