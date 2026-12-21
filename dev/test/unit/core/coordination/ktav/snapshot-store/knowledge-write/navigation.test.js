import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTEXT, ID_A, ID_B, ID_C, ID_D, MarkdownIndexError, doc, entry, expectCode,
  expectWriteError, planKnowledgeArchive, planKnowledgeSave, sha,
} from './fixtures.js';
import {
  NAVIGATION_END_MARKER, NAVIGATION_START_MARKER, planKnowledgeNavigation,
} from '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/navigation.js';

const INDEX = '.agents/coord/index.md';
const NOTES = '.agents/coord/notes';
const START = NAVIGATION_START_MARKER;
const END = NAVIGATION_END_MARKER;
const EMPTY_PLAN = { version: 1, operation: 'navigation', changed: false, changes: [] };
const BAD_BLOCK = [
  '```ktav agent-tree-metadata',
  'format: 999',
  `id: ${ID_D}`,
  'key: bad',
  'owner: coordination',
  'kind: note',
  'links: []',
  'sources: []',
  'superseded_by: null',
  'verified: null',
  '```',
  '',
].join('\n');

function applyChanges(documents, plan) {
  for (const change of plan.changes) {
    const found = documents.find((candidate) => candidate.path === change.path);
    if (found) found.content = change.content;
    else documents.push({ path: change.path, content: change.content });
  }
}

function plan(documents, request = { path: INDEX }) {
  return planKnowledgeNavigation(documents, CONTEXT, request);
}

function linesOf(content) {
  const body = content.slice(content.indexOf(START) + START.length, content.indexOf(END));
  return body.split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
    .filter((line) => line !== '');
}

function assertSingleMarkerPair(content) {
  assert.equal(content.split(START).length - 1, 1);
  assert.equal(content.split(END).length - 1, 1);
}

test('empty documents create a minimal index with exact plan shape', () => {
  const documents = [];
  const before = JSON.stringify(documents);
  const request = { path: INDEX };
  const requestBefore = JSON.stringify(request);
  const result = plan(documents, request);
  assert.deepEqual(Object.keys(result), ['version', 'operation', 'changed', 'changes']);
  assert.deepEqual(
    { version: result.version, operation: result.operation, changed: result.changed },
    { version: 1, operation: 'navigation', changed: true },
  );
  assert.equal(result.changes.length, 1);
  const change = result.changes[0];
  assert.deepEqual(
    Object.keys(change),
    ['path', 'action', 'id', 'content', 'expectedRevision', 'contentHash'],
  );
  assert.equal(change.path, INDEX);
  assert.equal(change.action, 'create');
  assert.equal(change.id, null);
  assert.equal(change.expectedRevision, null);
  assert.equal(change.content, `${START}\n${END}\n`);
  assert.equal(change.contentHash, sha(change.content));
  assert.equal(JSON.stringify(documents), before);
  assert.equal(JSON.stringify(request), requestBefore);
});

test('rich create renders all record statuses in sorted path order', () => {
  const documents = [
    entry(`${NOTES}/charter.md`, doc({ id: ID_A, key: 'charter', kind: 'charter' })),
    entry(`${NOTES}/plain.md`, doc({ id: ID_B, key: 'note_a' })),
    entry(`${NOTES}/old.md`, doc({ id: ID_C, key: 'old-note', superseded_by: ID_B })),
    entry(`${NOTES}/legacy.md`, '# Legacy\n'),
    entry(`${NOTES}/bad.md`, `${BAD_BLOCK}\n# Bad\n`),
    entry(`${NOTES}/Моя заметка.md`, doc({ id: ID_D, key: 'note-space' })),
    entry(`${NOTES}/a#b&c%d<e>?f(g).md`, '# Legacy encoded\n'),
  ];
  const charterBefore = documents[0].content;
  const result = plan(documents);
  assert.equal(result.changes.length, 1);
  const change = result.changes[0];
  assert.equal(change.action, 'create');
  assert.deepEqual(linesOf(change.content), [
    '- [notes/a\\#b\\&c%d\\<e\\>?f\\(g\\).md](<notes/a%23b%26c%25d%3Ce%3E%3Ff(g).md>) (legacy)',
    '- [notes/bad.md](notes/bad.md) (invalid metadata)',
    '- [charter](notes/charter.md) — charter',
    '- [notes/legacy.md](notes/legacy.md) (legacy)',
    '- [old-note](notes/old.md) — note (superseded)',
    '- [note\\_a](notes/plain.md) — note',
    '- [note-space](<notes/Моя заметка.md>) — note',
  ]);
  assert.equal(documents[0].content, charterBefore);
});

test('planning is deterministic and does not mutate inputs', () => {
  const documents = [
    entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'a' })),
    entry(INDEX, `${START}\n${END}\n`),
  ];
  const before = JSON.stringify(documents);
  const request = { path: INDEX, expectedRevision: sha(`${START}\n${END}\n`) };
  const requestBefore = JSON.stringify(request);
  const direct = plan(documents, request);
  const reversed = plan([...documents].reverse(), request);
  assert.deepEqual(reversed, direct);
  assert.equal(JSON.stringify(documents), before);
  assert.equal(JSON.stringify(request), requestBefore);
});

test('repeat planning of an applied create is a no-op even with a stale revision', () => {
  const documents = [entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'agent-tree-navigation' }))];
  applyChanges(documents, plan(documents));
  const content = documents.find((candidate) => candidate.path === INDEX).content;
  assertSingleMarkerPair(content);
  assert.ok(content.includes('- [agent-tree-navigation](notes/a.md) — note\n'));
  assert.deepEqual(plan(documents, { path: INDEX, expectedRevision: 'f'.repeat(64) }), EMPTY_PLAN);
  assert.deepEqual(plan(documents), EMPTY_PLAN);
});

test('append mode preserves CRLF BOM author bytes and detects CRLF', () => {
  const source = '\uFEFF# Index\r\n\r\nAuthor notes.\r\n';
  const documents = [entry(INDEX, source), entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'a' }))];
  const result = plan(documents, { path: INDEX, expectedRevision: sha(source) });
  assert.equal(result.changes[0].action, 'update');
  assert.equal(result.changes[0].expectedRevision, sha(source));
  const content = result.changes[0].content;
  assert.equal(content, source + `${START}\r\n- [a](notes/a.md) — note\r\n${END}\r\n`);
});

test('append mode adds a separator after an unterminated LF BOM author file', () => {
  const source = '\uFEFF# Notes\nAuthor text';
  const documents = [entry(INDEX, source)];
  const result = plan(documents, { path: INDEX, expectedRevision: sha(source) });
  assert.equal(result.changes[0].content, source + `\n${START}\n${END}\n`);
});

test('BOM-only content gets no separator', () => {
  const source = '\uFEFF';
  const documents = [entry(INDEX, source)];
  const result = plan(documents, { path: INDEX, expectedRevision: sha(source) });
  assert.equal(result.changes[0].content, source + `${START}\n${END}\n`);
});

test('valid region replacement preserves surrounding bytes with both fence types', () => {
  const source = '\uFEFF# Index\r\nAuthor text.\n```md\r\ncode\r\n```\n~~~\r\ntilde\n~~~\r\n'
    + `${START}\r\n- [stale](old.md) — stale\r\n${END}\r\nSuffix.\n`;
  const documents = [entry(INDEX, source), entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'a' }))];
  const result = plan(documents, { path: INDEX, expectedRevision: sha(source) });
  assert.equal(result.changes[0].action, 'update');
  const content = result.changes[0].content;
  const prefixEnd = source.indexOf(START) + START.length + 2;
  assert.equal(content, source.slice(0, prefixEnd) + '- [a](notes/a.md) — note\r\n' + source.slice(source.indexOf(END)));
  applyChanges(documents, result);
  assert.deepEqual(plan(documents, { path: INDEX, expectedRevision: 'f'.repeat(64) }), EMPTY_PLAN);
  assertSingleMarkerPair(documents.find((candidate) => candidate.path === INDEX).content);
});

const AMBIGUOUS_CONTENTS = [
  ['# Notes\n```md\nexample', 'unclosed fence before first insertion'],
  ['﻿~~~\r\ntext\r\n', 'unclosed tilde fence after BOM'],
  [`# x\n${START}\n`, 'only start'],
  [`# x\n${END}\n`, 'only end'],
  [`${START}\n${START}\n${END}\n`, 'duplicate start'],
  [`${START}\n${END}\n${END}\n`, 'valid pair plus duplicate end'],
  [`${START}\n${END}\n${START}\n${END}\n`, 'two full pairs'],
  [`${END}\n${START}\n`, 'reversed order'],
  [`token agent-tree-navigation prose\n${START}\n${END}\n`, 'extra token before markers'],
  [`${START}\n${END}\ntoken agent-tree-navigation prose\n`, 'extra token after markers'],
  [`prefix ${START}\n${END}\n`, 'start not on its own line'],
  [`  ${START}\n${END}\n`, 'indented start'],
  ['```md\n' + `${START}\n${END}\n` + '```\n', 'markers inside backtick fence'],
  ['~~~\n' + `${END}\n${START}\n` + '~~~\n', 'markers inside tilde fence'],
  ['````\n```\n' + `${START}\n${END}\n` + '```\n', 'long fence not closed by shorter fence'],
];

for (const [content, label] of AMBIGUOUS_CONTENTS) {
  test(`ambiguous markup refused: ${label}`, () => {
    const documents = [entry(INDEX, content)];
    expectWriteError(() => plan(documents), 'ambiguous_navigation_markup');
  });
}

test('invalid contexts are refused with invalid_context', () => {
  const documents = [];
  for (const context of [null, [], 'x']) {
    expectWriteError(() => planKnowledgeNavigation(documents, context, { path: INDEX }), 'invalid_context');
  }
  for (const context of [{}, { owner: 'bad owner' }]) {
    expectWriteError(() => planKnowledgeNavigation(documents, context, { path: INDEX }), 'invalid_context', { cause: true });
  }
});

test('invalid requests are refused with invalid_request', () => {
  const documents = [];
  for (const request of [null, [], 'x']) {
    expectWriteError(() => planKnowledgeNavigation(documents, CONTEXT, request), 'invalid_request');
  }
  expectWriteError(() => plan(documents, { path: INDEX, owner: 'x' }), 'invalid_request');
  expectWriteError(() => plan(documents, {}), 'invalid_request');
  expectWriteError(() => plan(documents, { path: '.agents/coord/notes/a.md' }), 'invalid_request');
});

test('invalid paths propagate MarkdownIndexError invalid_path', () => {
  const documents = [];
  for (const path of ['../escape/index.md', 'a//index.md']) {
    expectCode(() => plan(documents, { path }), MarkdownIndexError, 'invalid_path');
  }
});

test('invalid expectedRevision values are refused with invalid_request', () => {
  const documents = [];
  for (const expectedRevision of ['ABC', 42, 'a'.repeat(63), 'A'.repeat(64)]) {
    expectWriteError(() => plan(documents, { path: INDEX, expectedRevision }), 'invalid_request');
  }
});

test('null documents propagate MarkdownIndexError invalid_documents', () => {
  expectCode(() => plan(null), MarkdownIndexError, 'invalid_documents');
});

test('content-changing updates require a matching expectedRevision', () => {
  const source = '# Index\n';
  const documents = [entry(INDEX, source), entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'a' }))];
  expectWriteError(() => plan(documents), 'revision_conflict');
  expectWriteError(() => plan(documents, { path: INDEX, expectedRevision: 'f'.repeat(64) }), 'revision_conflict');
});

test('creating an index with a non-null expectedRevision is refused', () => {
  const documents = [entry(`${NOTES}/a.md`, doc({ id: ID_A, key: 'a' }))];
  expectWriteError(() => plan(documents, { path: INDEX, expectedRevision: sha('x') }), 'revision_conflict');
});

test('save, navigation, archive and navigation compose without duplicate lines', () => {
  const documents = [entry(`${NOTES}/base.md`, doc({ id: ID_C, key: 'base' }))];
  const save = planKnowledgeSave(documents, CONTEXT, {
    id: ID_B,
    path: `${NOTES}/new.md`,
    key: 'new-note',
    kind: 'note',
    body: '# New\n',
  });
  applyChanges(documents, save);
  const created = plan(documents);
  assert.equal(created.changes[0].action, 'create');
  assert.ok(created.changes[0].content.includes('- [new-note](notes/new.md) — note\n'));
  applyChanges(documents, created);
  let index = documents.find((candidate) => candidate.path === INDEX).content;
  const newContent = documents.find((candidate) => candidate.path === `${NOTES}/new.md`).content;
  const archive = planKnowledgeArchive(documents, CONTEXT, {
    id: ID_B,
    superseded_by: ID_C,
    expectedRevision: sha(newContent),
  });
  applyChanges(documents, archive);
  const updated = plan(documents, { path: INDEX, expectedRevision: sha(index) });
  assert.equal(updated.changes[0].action, 'update');
  assert.ok(updated.changes[0].content.includes('- [new-note](notes/new.md) — note (superseded)\n'));
  applyChanges(documents, updated);
  index = documents.find((candidate) => candidate.path === INDEX).content;
  const rendered = linesOf(index);
  assert.deepEqual(rendered, [...new Set(rendered)]);
  assert.deepEqual(plan(documents, { path: INDEX, expectedRevision: 'f'.repeat(64) }), EMPTY_PLAN);
  assertSingleMarkerPair(index);
});
