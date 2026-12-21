import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ID_A, ID_B, MarkdownDocumentError, MarkdownIndexError,
  doc, entry, expectCode, expectWriteError, planKnowledgeSave, richDoc, sha,
} from './fixtures.js';

const NOTES = '.agents/coord/notes';
const GOOD = 'a'.repeat(64);
const createRequest = (overrides = {}) => ({
  id: ID_A,
  path: `${NOTES}/new.md`,
  key: 'new-note',
  kind: 'note',
  body: '# B\n',
  ...overrides,
});

test('context must be a plain object with a valid owner', () => {
  const request = createRequest();
  for (const bad of [null, [], 'x']) {
    expectWriteError(() => planKnowledgeSave([], bad, request), 'invalid_context');
  }
  expectWriteError(() => planKnowledgeSave([], {}, request), 'invalid_context', { cause: true });
  expectWriteError(() => planKnowledgeSave([], { owner: 'bad owner' }, request), 'invalid_context', { cause: true });
});

test('request container and unknown keys are rejected', () => {
  const documents = [entry(`${NOTES}/a.md`, doc())];
  for (const bad of [null, [], 'x']) {
    expectWriteError(() => planKnowledgeSave(documents, CONTEXT, bad), 'invalid_request');
  }
  expectWriteError(() => planKnowledgeSave(documents, CONTEXT, { id: ID_A, owner: 'x' }), 'invalid_request');
});

test('document id must be a stable id string', () => {
  for (const bad of [undefined, 'bad', 42]) {
    expectWriteError(() => planKnowledgeSave([], CONTEXT, createRequest({ id: bad })), 'invalid_request');
  }
});

test('expectedRevision must be a lowercase sha-256 hex digest', () => {
  const documents = [entry(`${NOTES}/a.md`, doc())];
  for (const bad of ['ABC', 42, 'a'.repeat(63), 'A'.repeat(64)]) {
    expectWriteError(
      () => planKnowledgeSave(documents, CONTEXT, createRequest({ expectedRevision: bad })),
      'invalid_request',
    );
  }
});

test('invalid documents propagate MarkdownIndexError invalid_documents', () => {
  const request = createRequest({ path: `${NOTES}/new.md` });
  expectCode(() => planKnowledgeSave(null, CONTEXT, request), MarkdownIndexError, 'invalid_documents');
  expectCode(() => planKnowledgeSave([null], CONTEXT, request), MarkdownIndexError, 'invalid_documents');
});

test('path is required to create a document when the id is absent from the index', () => {
  expectWriteError(
    () => planKnowledgeSave([], CONTEXT, { id: ID_A, key: 'k', kind: 'note', body: '# B\n' }),
    'invalid_request',
  );
});

test('invalid paths are rejected on create and update', () => {
  for (const path of ['../escape', 'a//b']) {
    expectCode(
      () => planKnowledgeSave([], CONTEXT, createRequest({ path })),
      MarkdownIndexError,
      'invalid_path',
    );
  }
  const source = doc();
  expectCode(
    () => planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
      id: ID_A, path: '../x', expectedRevision: sha(source),
    }),
    MarkdownIndexError,
    'invalid_path',
  );
});

test('create over an occupied path conflicts', () => {
  const occupied = [entry(`${NOTES}/a.md`, doc({ id: ID_A }))];
  expectWriteError(
    () => planKnowledgeSave(occupied, CONTEXT, createRequest({ id: ID_B, path: `${NOTES}/a.md` })),
    'path_conflict',
  );
  const invalid = '```ktav agent-tree-metadata\nformat: 1\n```\n';
  expectWriteError(
    () => planKnowledgeSave([entry(`${NOTES}/a.md`, invalid)], CONTEXT, createRequest({ id: ID_B, path: `${NOTES}/a.md` })),
    'path_conflict',
  );
});

test('update cannot move a document to another existing path', () => {
  const source = doc();
  const documents = [
    entry(`${NOTES}/a.md`, source),
    entry(`${NOTES}/b.md`, doc({ id: ID_B })),
  ];
  expectWriteError(
    () => planKnowledgeSave(documents, CONTEXT, {
      id: ID_A, path: `${NOTES}/b.md`, expectedRevision: sha(source), key: 'new-key',
    }),
    'path_conflict',
  );
});

test('create with a non-null expectedRevision conflicts', () => {
  expectWriteError(
    () => planKnowledgeSave([], CONTEXT, createRequest({ expectedRevision: GOOD })),
    'revision_conflict',
  );
});

test('create body validation', () => {
  const missing = createRequest();
  delete missing.body;
  expectWriteError(() => planKnowledgeSave([], CONTEXT, missing), 'invalid_request');
  expectWriteError(() => planKnowledgeSave([], CONTEXT, createRequest({ body: 42 })), 'invalid_request');
  expectWriteError(
    () => planKnowledgeSave([], CONTEXT, createRequest({ body: doc() })),
    'metadata_in_body',
  );
  expectWriteError(
    () => planKnowledgeSave([], CONTEXT, createRequest({ body: '```ktav agent-tree-metadata\nformat: 1\n' })),
    'metadata_in_body',
    { cause: true },
  );
});

test('create metadata validation failures', () => {
  expectCode(
    () => planKnowledgeSave([], CONTEXT, createRequest({ kind: 'bogus' })),
    MarkdownDocumentError,
    'invalid_metadata',
  );
  expectCode(
    () => planKnowledgeSave([], CONTEXT, createRequest({ key: 'Bad Key' })),
    MarkdownDocumentError,
    'invalid_metadata',
  );
});

test('update revision conflicts on wrong or missing expectedRevision', () => {
  const source = doc();
  const documents = [entry(`${NOTES}/a.md`, source)];
  expectWriteError(
    () => planKnowledgeSave(documents, CONTEXT, { id: ID_A, key: 'new-key', expectedRevision: GOOD }),
    'revision_conflict',
  );
  expectWriteError(
    () => planKnowledgeSave(documents, CONTEXT, { id: ID_A, key: 'new-key' }),
    'revision_conflict',
  );
});

test('update metadata validation failures', () => {
  const source = doc();
  expectCode(
    () => planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
      id: ID_A, kind: 'bogus', expectedRevision: sha(source),
    }),
    MarkdownDocumentError,
    'invalid_metadata',
  );
});

test('an id declared by multiple paths is ambiguous', () => {
  const documents = [
    entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'one' })),
    entry(`${NOTES}/b.md`, doc({ id: ID_A, key: 'two' })),
  ];
  expectWriteError(() => planKnowledgeSave(documents, CONTEXT, { id: ID_A, key: 'x' }), 'ambiguous_target');
});

test('legacy assignment revision and field conflicts', () => {
  const legacy = '# Legacy\r\n\r\nText\r\n';
  const path = `${NOTES}/legacy.md`;
  const documents = [entry(path, legacy)];
  const base = { id: ID_A, path, key: 'legacy-note', kind: 'note' };
  expectWriteError(
    () => planKnowledgeSave(documents, CONTEXT, { ...base, expectedRevision: GOOD }),
    'revision_conflict',
  );
  expectWriteError(() => planKnowledgeSave(documents, CONTEXT, base), 'revision_conflict');
  expectCode(
    () => planKnowledgeSave(documents, CONTEXT, { id: ID_A, path, kind: 'note', expectedRevision: sha(legacy) }),
    MarkdownDocumentError,
    'invalid_metadata',
  );
  expectWriteError(
    () => planKnowledgeSave(documents, CONTEXT, {
      ...base, expectedRevision: sha(legacy), body: doc(),
    }),
    'metadata_in_body',
  );
});

test('null links or sources are rejected across create, legacy and update', () => {
  for (const field of ['links', 'sources']) {
    expectCode(
      () => planKnowledgeSave([], CONTEXT, createRequest({ [field]: null })),
      MarkdownDocumentError,
      'invalid_metadata',
    );
    const legacy = '# Legacy\n';
    const path = `${NOTES}/legacy-null.md`;
    expectCode(
      () => planKnowledgeSave([entry(path, legacy)], CONTEXT, {
        id: ID_A,
        path,
        key: 'legacy-null',
        kind: 'note',
        expectedRevision: sha(legacy),
        [field]: null,
      }),
      MarkdownDocumentError,
      'invalid_metadata',
    );
    const source = doc({ id: ID_A });
    expectCode(
      () => planKnowledgeSave([entry(`${NOTES}/a.md`, source)], CONTEXT, {
        id: ID_A,
        expectedRevision: sha(source),
        [field]: null,
      }),
      MarkdownDocumentError,
      'invalid_metadata',
    );
  }
});
