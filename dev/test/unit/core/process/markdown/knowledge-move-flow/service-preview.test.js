// Service-contract tests for knowledge-move/service.js preview and validation
// (§9, #92, chunk 5B-1): option/context/request normalization, plan glue,
// blocked findings, refusals and error mapping — all on real temp roots with
// the production seam overridden only where a failure must be injected.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  previewKnowledgeMove, applyKnowledgeMove, resumeKnowledgeMove,
  rollbackKnowledgeMove, knowledgeMoveContext, handleKnowledgeMove,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';
import { KnowledgeMoveError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import { MutexTimeoutError } from '../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { KnowledgePublicationError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js';
import { PortableMemoryError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js';
import {
  ID_A, ID_B, ID_C, ID_D, OP_ID, HEX_A, docContent, expectMoveError,
  exists, knowledgeMoveDeps, readFile, tmpRoot, withDeps, writeFile, areaDir,
} from '../knowledge-move/fixtures.js';

const HEX = /^[0-9a-f]{64}$/;
const NAV_REGION = '# Index\n\n<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const OWNER = { owner: 'owner' };
const ALPHA = { owner: 'alpha', agent: 'alpha' };

function buildTree(t) {
  const root = tmpRoot(t);
  areaDir(root, 'alpha');
  areaDir(root, 'beta');
  areaDir(root, 'gamma');
  writeFile(root, 'alpha/notes/x.md', docContent({ id: ID_A, key: 'x', body: '# X\n\n[d](../decisions/d.md)\n' }));
  writeFile(root, 'alpha/decisions/d.md', docContent({ id: ID_D, key: 'd', kind: 'decision', body: '# D\n' }));
  writeFile(root, 'alpha/notes/y.md', docContent({ id: ID_C, key: 'y', body: '# Y\n\n[x](x.md)\n' }));
  writeFile(root, 'gamma/notes/g.md', docContent({ id: ID_B, key: 'g', owner: 'gamma', body: '# G\n\n[x](../../alpha/notes/x.md)\n' }));
  writeFile(root, 'alpha/index.md', NAV_REGION);
  writeFile(root, 'beta/index.md', NAV_REGION);
  return root;
}

function preview(root, context, request, options) {
  return withDeps({}, () => previewKnowledgeMove(root, context, request, options));
}

function hasCode(findings, code) {
  return findings.some((f) => f.code === code);
}

test('options must be a plain object with known keys only', () => {
  for (const options of [null, [], 'x', 7]) {
    expectMoveError(() => previewKnowledgeMove(null, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }, options), 'invalid_options');
  }
  expectMoveError(() => previewKnowledgeMove(null, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }, { pathPrefix: '.agents', other: 1 }), 'invalid_options');
});

test('context must be a plain object with known keys, valid owner and matching agent', () => {
  for (const context of [null, [], 'x', 7]) {
    expectMoveError(() => previewKnowledgeMove(null, context, { id: ID_A, area: 'alpha', to: 'beta' }), 'invalid_context');
  }
  expectMoveError(() => previewKnowledgeMove(null, { owner: 'owner', extra: 1 }, { id: ID_A, area: 'alpha', to: 'beta' }), 'invalid_context');
  expectMoveError(() => previewKnowledgeMove(null, { owner: 'a b' }, { id: ID_A, area: 'alpha', to: 'beta' }), 'invalid_context');
  expectMoveError(() => previewKnowledgeMove(null, { owner: 'owner', agent: 42 }, { id: ID_A, area: 'alpha', to: 'beta' }), 'invalid_context');
  expectMoveError(() => previewKnowledgeMove(null, { owner: 'owner', agent: 'a b' }, { id: ID_A, area: 'alpha', to: 'beta' }), 'invalid_context');
  expectMoveError(() => previewKnowledgeMove(null, { owner: 'beta', agent: 'alpha' }, { id: ID_A, area: 'alpha', to: 'beta' }), 'invalid_context');
});

test('request must be a plain object with known keys, a valid id and a valid to area', () => {
  for (const request of [null, [], 'x']) {
    expectMoveError(() => previewKnowledgeMove(null, OWNER, request), 'invalid_request');
  }
  for (const request of [
    { id: ID_A, area: 'alpha', to: 'beta', path: 'x' },
    { id: ID_A, area: 'alpha', to: 'beta', owner: 'x' },
    { area: 'alpha', to: 'beta' },
    { id: 'nope', area: 'alpha', to: 'beta' },
    { id: ID_A, area: 'alpha' },
    { id: ID_A, area: 'alpha', to: 42 },
    { id: ID_A, area: 'alpha', to: 'a b' },
    { id: ID_A, area: 'alpha', to: '../x' },
  ]) {
    expectMoveError(() => previewKnowledgeMove(null, OWNER, request), 'invalid_request');
  }
});

test('owner preview of a clean tree is ready and creates no _meta directory', (t) => {
  const root = buildTree(t);
  const result = preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' });
  assert.equal(result.version, 1);
  assert.equal(result.operation, 'move');
  assert.equal(result.action, 'preview');
  assert.equal(result.status, 'ready');
  assert.equal(result.partial, false);
  assert.equal(result.operationId, null);
  assert.equal(result.planId !== null && HEX.test(result.planId), true, 'planId must be 64-hex');
  assert.equal(result.id, ID_A);
  assert.deepEqual(result.from, { area: 'alpha', path: '.agents/alpha/notes/x.md' });
  assert.deepEqual(result.to, { area: 'beta', path: '.agents/beta/notes/x.md' });
  assert.equal(result.index, null);
  assert.equal(result.git, null);
  assert.equal(result.error, null);
  assert.deepEqual(result.findings, []);
  const byPath = new Map(result.changes.map((c) => [c.path, c]));
  const create = byPath.get('.agents/beta/notes/x.md');
  assert.equal(create.action, 'create');
  assert.equal(create.role, 'document');
  assert.ok(HEX.test(create.revision), 'create revision must be a hash');
  assert.equal(byPath.get('.agents/alpha/notes/y.md').action, 'update');
  assert.equal(byPath.get('.agents/gamma/notes/g.md').action, 'update');
  assert.equal(byPath.get('.agents/alpha/index.md').role, 'navigation');
  assert.equal(byPath.get('.agents/beta/index.md').role, 'navigation');
  const navPaths = result.changes.filter((c) => c.role === 'navigation').map((c) => c.path);
  assert.deepEqual(navPaths, [...navPaths].sort(), 'navigation rows must be sorted');
  const del = byPath.get('.agents/alpha/notes/x.md');
  assert.equal(del.action, 'delete');
  assert.equal(del.revision, null);
  assert.equal(exists(root, '_meta'), false, 'preview must not create _meta');
});

test('specialist previews its own area by default and with an explicit area', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'alpha');
  areaDir(root, 'alpha/sub');
  writeFile(root, 'alpha/notes/x.md', docContent({ id: ID_A, key: 'x', owner: 'alpha', body: '# X\n' }));
  const implicit = preview(root, ALPHA, { id: ID_A, to: 'alpha/sub' });
  assert.equal(implicit.status, 'blocked', 'a child area is not the specialist own area');
  assert.ok(hasCode(implicit.findings, 'destination_forbidden'));
  assert.deepEqual(implicit.from, { area: 'alpha', path: '.agents/alpha/notes/x.md' });
  const explicit = preview(root, ALPHA, { id: ID_A, area: 'alpha', to: 'alpha/sub' });
  assert.equal(explicit.planId, implicit.planId);
});

test('a destination that is already occupied blocks the plan', (t) => {
  const root = buildTree(t);
  writeFile(root, 'beta/notes/x.md', docContent({ id: ID_B, key: 'x', owner: 'beta', body: '# Other\n' }));
  const result = preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' });
  assert.equal(result.status, 'blocked');
  assert.ok(hasCode(result.findings, 'destination_conflict'));
});

test('a specialist moving into a foreign destination area is blocked', (t) => {
  const root = buildTree(t);
  const result = preview(root, ALPHA, { id: ID_A, area: 'alpha', to: 'gamma' });
  assert.equal(result.status, 'blocked');
  assert.ok(hasCode(result.findings, 'destination_forbidden'));
});

test('a specialist leaving an incoming link in a foreign area is blocked', (t) => {
  const root = buildTree(t);
  areaDir(root, 'alpha/sub');
  const result = preview(root, ALPHA, { id: ID_A, area: 'alpha', to: 'alpha/sub' });
  assert.equal(result.status, 'blocked');
  assert.ok(hasCode(result.findings, 'incoming_link_forbidden'));
});

test('an unfinished operation blocks new plans with its operation id', (t) => {
  const root = buildTree(t);
  writeFile(root, `_meta/knowledge-moves/${OP_ID}/journal.jsonl`, `${JSON.stringify({ step: 'begin', status: 'done' })}\n`);
  const result = preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' });
  assert.equal(result.status, 'blocked');
  const finding = result.findings.find((f) => f.code === 'operation_in_progress');
  assert.ok(finding, 'operation_in_progress finding expected');
  assert.equal(finding.operation, OP_ID);
});

test('a same-area preview is unchanged with a same_area info finding', (t) => {
  const root = buildTree(t);
  const result = preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'alpha' });
  assert.equal(result.status, 'unchanged');
  assert.deepEqual(result.changes, []);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].code, 'same_area');
  assert.equal(result.findings[0].severity, 'info');
  assert.equal(exists(root, '_meta'), false);
});

test('unknown, ambiguous and non-note targets are refused', (t) => {
  const root = buildTree(t);
  expectMoveError(() => preview(root, OWNER, { id: ID_B, area: 'alpha', to: 'beta' }), 'target_not_found');
  writeFile(root, 'alpha/notes/clone.md', docContent({ id: ID_A, key: 'clone', body: '# Clone\n' }));
  expectMoveError(() => preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }), 'ambiguous_target');
  expectMoveError(() => preview(root, OWNER, { id: ID_D, area: 'alpha', to: 'beta' }), 'invalid_target');
});

test('the tree owner must name an area and specialists may not name another', (t) => {
  const root = buildTree(t);
  expectMoveError(() => preview(root, OWNER, { id: ID_A, to: 'beta' }), 'invalid_request');
  expectMoveError(() => preview(root, ALPHA, { id: ID_A, area: 'beta', to: 'alpha' }), 'forbidden');
});

test('an undiscovered source or destination area is refused', (t) => {
  const root = buildTree(t);
  expectMoveError(() => preview(root, OWNER, { id: ID_A, area: 'ghost', to: 'beta' }), 'area_not_found');
  expectMoveError(() => preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'ghost' }), 'area_not_found');
});

test('an unsafe stored snapshot aborts the preview', (t) => {
  const root = buildTree(t);
  let thrown;
  try {
    withDeps({ readMarkdownSnapshot: () => ({ status: 'unsafe', revision: null, snapshot: null }) }, () =>
      previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof KnowledgeMoveError);
  assert.equal(thrown.code, 'unsafe_path');
});

test('a destination path occupied by a directory counts as present', (t) => {
  const root = buildTree(t);
  mkdirSync(join(root, 'beta', 'notes', 'x.md'), { recursive: true });
  const result = preview(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' });
  assert.equal(result.status, 'blocked');
  assert.ok(hasCode(result.findings, 'destination_conflict'));
});

test('a generic discovery error maps to publication_failed with a cause', (t) => {
  const root = buildTree(t);
  let thrown;
  try {
    withDeps({ discoverAllowedAreas: () => { throw new Error('boom'); } }, () =>
      previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof KnowledgeMoveError);
  assert.equal(thrown.code, 'publication_failed');
  assert.equal(thrown.cause.message, 'boom');
});

test('a domain collection error passes through unchanged', (t) => {
  const root = buildTree(t);
  let thrown;
  try {
    withDeps({ collectMarkdownDocuments: () => { throw new PortableMemoryError('incomplete_scan', 'x'); } }, () =>
      previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }));
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof PortableMemoryError);
  assert.equal(thrown.code, 'incomplete_scan');
});

test('apply validation runs before the lock and creates no _meta', (t) => {
  const root = buildTree(t);
  for (const request of [
    null,
    { id: ID_A, area: 'alpha', to: 'beta', plan: HEX_A, extra: 1 },
    { area: 'alpha', to: 'beta', plan: HEX_A },
    { id: 'nope', area: 'alpha', to: 'beta', plan: HEX_A },
    { id: ID_A, area: 'alpha', plan: HEX_A },
    { id: ID_A, area: 'alpha', to: 42, plan: HEX_A },
    { id: ID_A, area: 'alpha', to: 'beta' },
    { id: ID_A, area: 'alpha', to: 'beta', plan: 'abc' },
    { id: ID_A, area: 'alpha', to: 'beta', plan: 7 },
  ]) {
    expectMoveError(() => applyKnowledgeMove(root, OWNER, request), 'invalid_request');
  }
  expectMoveError(() => applyKnowledgeMove(root, OWNER, { id: ID_A, to: 'beta', plan: HEX_A }), 'invalid_request');
  expectMoveError(() => applyKnowledgeMove(root, ALPHA, { id: ID_A, area: 'beta', to: 'alpha', plan: HEX_A }), 'forbidden');
  assert.equal(exists(root, '_meta'), false, 'failed validation must not create _meta');
  let thrown;
  try {
    applyKnowledgeMove(join(root, 'missing'), OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: HEX_A });
  } catch (error) { thrown = error; }
  assert.ok(thrown instanceof KnowledgePublicationError);
  assert.equal(thrown.code, 'invalid_root');
});

test('a mutex timeout and a generic in-lock error map through the wrapped surface', (t) => {
  const root = buildTree(t);
  const request = { id: ID_A, area: 'alpha', to: 'beta', plan: HEX_A };
  const locked = expectMoveError(
    () => withDeps({ withMutexAt: () => { throw new MutexTimeoutError('knowledge move'); } }, () =>
      applyKnowledgeMove(root, OWNER, request)),
    'publication_locked',
  );
  assert.ok(locked.cause instanceof MutexTimeoutError);
  const failed = expectMoveError(
    () => withDeps({ readMarkdownSnapshot: () => { throw new Error('boom'); } }, () =>
      applyKnowledgeMove(root, OWNER, request)),
    'publication_failed',
  );
  assert.equal(failed.cause.message, 'boom');
});

test('resume and rollback validate the request before touching the lock', (t) => {
  const root = buildTree(t);
  for (const request of [
    null,
    { operation: OP_ID, extra: 1 },
    {},
    { operation: 42 },
    { operation: '11111111-1111-1111-8111-111111111111' },
    { operation: '11111111-1111-4111-7111-111111111111' },
  ]) {
    expectMoveError(() => resumeKnowledgeMove(root, OWNER, request), 'invalid_request');
    expectMoveError(() => rollbackKnowledgeMove(root, OWNER, request), 'invalid_request');
  }
  assert.equal(exists(root, '_meta'), false, 'failed validation must not create _meta');
  const unknown = '11111111-1111-4111-8111-111111111111';
  expectMoveError(() => resumeKnowledgeMove(root, OWNER, { operation: unknown }), 'unknown_operation');
  expectMoveError(() => rollbackKnowledgeMove(root, OWNER, { operation: unknown }), 'unknown_operation');
});

test('knowledgeMoveContext normalizes plain objects and rejects bad agents', () => {
  for (const caller of [null, [], {}]) {
    expectMoveError(() => knowledgeMoveContext(caller), 'invalid_context');
  }
  assert.deepEqual(knowledgeMoveContext({ agent: null }), { owner: 'owner' });
  assert.deepEqual(knowledgeMoveContext({ agent: 'alpha' }), { owner: 'alpha', agent: 'alpha' });
  expectMoveError(() => knowledgeMoveContext({ agent: 42 }), 'invalid_context');
  expectMoveError(() => knowledgeMoveContext({ agent: '' }), 'invalid_context');
});

test('handleKnowledgeMove dispatches known actions and refuses unknown ones', (t) => {
  const root = buildTree(t);
  expectMoveError(() => handleKnowledgeMove('bogus', root, { agent: null }, {}), 'invalid_request');
  const result = handleKnowledgeMove('preview', root, { agent: null }, { id: ID_A, area: 'alpha', to: 'beta' });
  assert.equal(result.action, 'preview');
  assert.equal(result.status, 'ready');
  assert.ok(exists(root, 'alpha/notes/x.md'), 'preview via handle must not move files');
});

test('journal reading tolerates the crafted begin-only operation file', (t) => {
  const root = buildTree(t);
  writeFile(root, `_meta/knowledge-moves/${OP_ID}/journal.jsonl`, `${JSON.stringify({ step: 'begin', status: 'done' })}\n`);
  assert.match(readFile(root, `_meta/knowledge-moves/${OP_ID}/journal.jsonl`), /begin/);
});
