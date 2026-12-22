// Handler tests for knowledge-command/handlers.js (§8, #91): trusted caller
// context derivation (owner vs specialist, spoof resistance, invalid callers)
// and the full save/link/archive/decision dispatch through the unchanged #90
// publication service against a real temp root with git publication stubbed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMarkdownDocument } from '../../../../../../../../../../skills/agent-new/assets/markdown/index.js';
import {
  knowledgeContext, handleKnowledgeWrite,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/handlers.js';
import {
  ID_A, ID_B, ID_C, ID_D, areaDir, expectPubError, readFile, sha, tmpRoot,
  withServiceDeps,
} from '../../../../../../process/knowledge-publication/fixtures.js';

const GIT_OFF = () => ({ policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] });
const OWNER = { agent: null };

test('knowledgeContext: owner, specialist and spoofed callers', () => {
  assert.deepEqual(knowledgeContext({ agent: null }), { owner: 'owner' });
  assert.deepEqual(knowledgeContext({ agent: null, owner: 'evil' }), { owner: 'owner' });
  assert.deepEqual(knowledgeContext({ agent: 'coord/worker', owner: 'evil' }),
    { owner: 'coord/worker', agent: 'coord/worker' });
});

test('knowledgeContext: invalid callers refuse with invalid_context', () => {
  for (const caller of [null, undefined, [], 'x', 7, {}, { agent: undefined }, Object.create({ agent: null }), { agent: 42 }, { agent: '' }]) {
    expectPubError(() => knowledgeContext(caller), 'invalid_context');
  }
});

test('handleKnowledgeWrite: owner save create publishes under coord', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  areaDir(root, 'coord/worker');
  const result = withServiceDeps({ publishGitChanges: GIT_OFF }, () =>
    handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_A, key: 'handler-a', kind: 'note', body: '# A\n', expectedRevision: null }));
  assert.equal(result.status, 'published');
  const parsed = parseMarkdownDocument(readFile(root, 'coord/notes/handler-a.md'));
  assert.equal(parsed.metadata.owner, 'owner');
  assert.equal(parsed.metadata.id, ID_A);
  assert.equal(parsed.body, '# A\n');
});

test('handleKnowledgeWrite: specialist save defaults to its own nested area', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  areaDir(root, 'coord/worker');
  const result = withServiceDeps({ publishGitChanges: GIT_OFF }, () =>
    handleKnowledgeWrite('save', root, { agent: 'coord/worker' },
      { id: ID_B, key: 'handler-b', kind: 'note', body: '# B\n', expectedRevision: null }));
  assert.equal(result.status, 'published');
  const parsed = parseMarkdownDocument(readFile(root, 'coord/worker/notes/handler-b.md'));
  assert.equal(parsed.metadata.owner, 'coord/worker');
  assert.equal(parsed.metadata.id, ID_B);
  assert.equal(parsed.body, '# B\n');
});

test('handleKnowledgeWrite: link dispatch preserves the source body', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  withServiceDeps({ publishGitChanges: GIT_OFF }, () => {
    handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_A, key: 'handler-a', kind: 'note', body: '# A\n', expectedRevision: null });
    handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_C, key: 'handler-c', kind: 'note', body: '# C\n', expectedRevision: null });
    const result = handleKnowledgeWrite('link', root, OWNER, {
      area: 'coord', source: ID_A, target: ID_C,
      expectedRevision: sha(readFile(root, 'coord/notes/handler-a.md')),
    });
    assert.equal(result.status, 'published');
    const parsed = parseMarkdownDocument(readFile(root, 'coord/notes/handler-a.md'));
    assert.deepEqual(parsed.metadata.links, [ID_C]);
    assert.equal(parsed.body, '# A\n');
  });
});

test('handleKnowledgeWrite: archive dispatch supersedes the target', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  withServiceDeps({ publishGitChanges: GIT_OFF }, () => {
    handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_A, key: 'handler-a', kind: 'note', body: '# A\n', expectedRevision: null });
    handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_C, key: 'handler-c', kind: 'note', body: '# C\n', expectedRevision: null });
    const result = handleKnowledgeWrite('archive', root, OWNER, {
      area: 'coord', id: ID_C, superseded_by: ID_A,
      expectedRevision: sha(readFile(root, 'coord/notes/handler-c.md')),
    });
    assert.equal(result.status, 'published');
    const parsed = parseMarkdownDocument(readFile(root, 'coord/notes/handler-c.md'));
    assert.equal(parsed.metadata.superseded_by, ID_A);
    assert.equal(parsed.body, '# C\n');
  });
});

test('handleKnowledgeWrite: decision dispatch publishes a specialist decision', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  areaDir(root, 'coord/worker');
  const result = withServiceDeps({ publishGitChanges: GIT_OFF }, () =>
    handleKnowledgeWrite('decision', root, { agent: 'coord/worker' }, {
      id: ID_D, key: 'handler-dec', body: '# Decision\n', links: [], sources: [],
    }));
  assert.equal(result.status, 'published');
  const parsed = parseMarkdownDocument(readFile(root, 'coord/worker/decisions/handler-dec.md'));
  assert.equal(parsed.metadata.owner, 'coord/worker');
  assert.equal(parsed.metadata.kind, 'decision');
  assert.equal(parsed.body, '# Decision\n');
});

test('handleKnowledgeWrite: authority and request refusals', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  areaDir(root, 'coord/worker');
  withServiceDeps({ publishGitChanges: GIT_OFF }, () => {
    expectPubError(() => handleKnowledgeWrite('save', root, { agent: 'coord' },
      { area: 'coord/worker', id: ID_B, key: 'nope', kind: 'note', body: '# X\n', expectedRevision: null }),
      'forbidden');
    assert.throws(() => readFile(root, 'coord/worker/notes/nope.md'));
    expectPubError(() => handleKnowledgeWrite('save', root, OWNER,
      { id: ID_A, key: 'no-area', kind: 'note', body: '# X\n', expectedRevision: null }),
      'invalid_request');
    expectPubError(() => handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null, owner: 'x' }),
      'invalid_request');
    expectPubError(() => handleKnowledgeWrite('save', root, OWNER,
      { area: 'coord', id: ID_A, key: 'k', kind: 'note', body: '# X\n', expectedRevision: null, path: 'x.md' }),
      'invalid_request');
  });
});

test('handleKnowledgeWrite: unsupported operation refuses before touching the root', () => {
  expectPubError(() => handleKnowledgeWrite('bogus', null, OWNER, null), 'invalid_request');
});
