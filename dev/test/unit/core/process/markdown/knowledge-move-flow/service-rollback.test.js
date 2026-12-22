// Lifecycle executor tests for knowledge-move rollback (§9, #92, chunk 5B-1):
// reversing partial operations at every stage, refusal codes before any write,
// partial rollbacks with retries and index-stage outcomes — on real temp
// roots with git publication always faked through knowledgeMoveGitDeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyKnowledgeMove, previewKnowledgeMove, resumeKnowledgeMove, rollbackKnowledgeMove,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';
import { knowledgeMoveDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import { knowledgeMoveGitDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/git.js';
import { readMarkdownSnapshot } from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  ID_A, ID_B, ID_C, ID_D, KnowledgePublicationError,
  areaDir, docContent, expectMoveError, readFile, tmpRoot, withDeps,
  withGitDeps, writeFile,
} from '../knowledge-move/fixtures.js';

const NAV_REGION = '# Index\n\n<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const OWNER = { owner: 'owner' };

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

function gitOff(root) {
  return {
    boundAgentsRoot: root, samePath: (a, b) => a === b, cellCommitsMode: () => 'off',
    taskCommitGuards: () => false,
    repositoryDeps: { ...knowledgeMoveGitDeps.repositoryDeps, gitCell: () => ({ status: 0, stdout: '' }) },
  };
}

function journal(root, operationId) {
  return readFile(root, `_meta/knowledge-moves/${operationId}/journal.jsonl`)
    .split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

function rewriteJournal(root, operationId, rows) {
  writeFile(root, `_meta/knowledge-moves/${operationId}/journal.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function planOf(root, request = { id: ID_A, area: 'alpha', to: 'beta' }) {
  return withDeps({}, () => previewKnowledgeMove(root, OWNER, request)).planId;
}

function originalTree(root) {
  const paths = ['alpha/notes/x.md', 'alpha/decisions/d.md', 'alpha/notes/y.md', 'gamma/notes/g.md', 'alpha/index.md', 'beta/index.md'];
  return new Map(paths.map((p) => [p, readFile(root, p)]));
}

function assertTreeOriginal(root, before) {
  for (const [path, content] of before) {
    assert.equal(readFile(root, path), content, `${path} must be restored byte-identically`);
  }
  assert.equal(existsSync(join(root, 'beta', 'notes', 'x.md')), false, 'created destination must be removed');
}

// Applies until the destination create has landed and the y.md link write fails.
function interruptedAtSecondWrite(root) {
  const planId = planOf(root);
  const savedPublish = knowledgeMoveDeps.publishTextFile;
  try {
    knowledgeMoveDeps.publishTextFile = (r, segments, content, options) => {
      if (segments[segments.length - 1] === 'y.md') throw new KnowledgePublicationError('stale_write', 'stale');
      return savedPublish(r, segments, content, options);
    };
    return withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  } finally {
    knowledgeMoveDeps.publishTextFile = savedPublish;
  }
}

test('rollback of a partially applied move restores the original tree', (t) => {
  const root = buildTree(t);
  const before = originalTree(root);
  const partial = interruptedAtSecondWrite(root);
  const result = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.action, 'rollback');
  assert.equal(result.status, 'rolled_back');
  assert.equal(result.partial, false);
  assert.equal(result.error, null);
  assert.ok(['synced', 'unchanged'].includes(result.index.status));
  assert.equal(result.index.error, null);
  assert.deepEqual(result.git, { policy: null, status: 'not_needed', reason: null, committed: [] });
  assertTreeOriginal(root, before);
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
  const snapshot = readMarkdownSnapshot(root);
  assert.ok(snapshot.snapshot.documents.some((entry) => entry.path === '.agents/alpha/notes/x.md'));
  assert.equal(snapshot.snapshot.documents.some((entry) => entry.path === '.agents/beta/notes/x.md'), false);
  const rows = journal(root, partial.operationId);
  assert.ok(rows.some((r) => r.step === 'rollback' && r.status === 'intent'));
  assert.ok(rows.some((r) => r.step === 'rollback_file' && r.status === 'done' && r.path === '.agents/beta/notes/x.md'));
  assert.ok(rows.some((r) => r.step === 'rollback_file' && r.status === 'done' && r.path === '.agents/gamma/notes/g.md'));
  assert.ok(rows.some((r) => r.step === 'rollback_file' && r.status === 'done' && r.note === 'not_landed'));
  const fileRows = rows.filter((r) => r.step === 'rollback_file' && r.status === 'done');
  const order = rows.map((r) => `${r.step}:${r.path ?? ''}`);
  assert.ok(order.indexOf('rollback_file:.agents/gamma/notes/g.md') < order.indexOf('rollback_file:.agents/beta/notes/x.md'), 'reverse change order');
  assert.ok(rows.some((r) => r.step === 'rollback_index' && r.status === 'intent'));
  assert.ok(rows.some((r) => r.step === 'rollback_index' && r.status === 'done'));
  assert.ok(rows.some((r) => r.step === 'rolled_back' && r.status === 'done'));
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId })), 'already_resolved');
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    resumeKnowledgeMove(root, OWNER, { operation: partial.operationId })), 'already_resolved');
});

test('rollback of an operation whose first write failed only journals not_landed rows', (t) => {
  const root = buildTree(t);
  const before = originalTree(root);
  const planId = planOf(root);
  const savedPublish = knowledgeMoveDeps.publishTextFile;
  let partial;
  try {
    knowledgeMoveDeps.publishTextFile = (r, segments, content, options) => {
      if (segments[segments.length - 1] === 'x.md') throw new Error('io');
      return savedPublish(r, segments, content, options);
    };
    partial = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  } finally {
    knowledgeMoveDeps.publishTextFile = savedPublish;
  }
  assert.equal(partial.status, 'partial');
  const result = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'rolled_back');
  assertTreeOriginal(root, before);
  const rows = journal(root, partial.operationId).filter((r) => r.step === 'rollback_file');
  assert.equal(rows.length, result.changes.length);
  assert.ok(rows.every((r) => r.status === 'done' && r.note === 'not_landed'));
});

test('completed, resolved and committed operations refuse rollback', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const applied = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    rollbackKnowledgeMove(root, OWNER, { operation: applied.operationId })), 'completed_refused');
  assert.ok(existsSync(join(root, '_meta', 'knowledge-moves', applied.operationId)), 'completed run dir untouched');
  const second = buildTree(t);
  const partial = interruptedAtSecondWrite(second);
  rewriteJournal(second, partial.operationId, [
    ...journal(second, partial.operationId),
    { step: 'git', status: 'done', area: 'beta', note: 'committed' },
  ]);
  expectMoveError(() => withGitDeps(gitOff(second), () =>
    rollbackKnowledgeMove(second, OWNER, { operation: partial.operationId })), 'git_committed');
  const gamma = { owner: 'gamma', agent: 'gamma' };
  expectMoveError(() => withGitDeps(gitOff(second), () =>
    rollbackKnowledgeMove(second, gamma, { operation: partial.operationId })), 'forbidden');
});

test('a foreign edit to a landed file blocks rollback before any journal write', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const op = partial.operationId;
  writeFile(root, 'beta/notes/x.md', '# Foreign\n');
  const before = readFile(root, `_meta/knowledge-moves/${op}/journal.jsonl`);
  expectMoveError(() => withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: op })), 'state_conflict');
  assert.equal(readFile(root, `_meta/knowledge-moves/${op}/journal.jsonl`), before, 'no rollback intent on conflict');
  assert.equal(journal(root, op).some((r) => r.step === 'rollback'), false);
});

test('a foreign file at the deleted source path blocks rollback', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const partial = withDeps({ syncMarkdownMemory: () => { throw new Error('sync'); } }, () =>
    withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId })));
  assert.equal(partial.index.status, 'failed', 'interrupted at the index stage after the delete landed');
  writeFile(root, 'alpha/notes/x.md', '# Foreign replacement\n');
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId })), 'state_conflict');
});

test('a foreign edit to an already rolled-back file blocks a retry', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const realUnlink = knowledgeMoveDeps.unlinkSync;
  const first = withDeps({
    unlinkSync: (path) => {
      if (String(path).replace(/\\/g, '/').endsWith('beta/notes/x.md')) throw new Error('io');
      return realUnlink(path);
    },
  }, () => withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId })));
  assert.equal(first.status, 'partial');
  writeFile(root, 'gamma/notes/g.md', '# Foreign\n');
  const before = readFile(root, `_meta/knowledge-moves/${partial.operationId}/journal.jsonl`);
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId })), 'state_conflict');
  assert.equal(readFile(root, `_meta/knowledge-moves/${partial.operationId}/journal.jsonl`), before);
});

test('a partial rollback retries to completion without rewriting reversed files twice', (t) => {
  const root = buildTree(t);
  const before = originalTree(root);
  const planId = planOf(root);
  const realSync = knowledgeMoveDeps.syncMarkdownMemory;
  const realUnlink = knowledgeMoveDeps.unlinkSync;
  let partial;
  try {
    knowledgeMoveDeps.syncMarkdownMemory = () => { throw new Error('sync'); };
    partial = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  } finally {
    knowledgeMoveDeps.syncMarkdownMemory = realSync;
  }
  assert.equal(partial.status, 'partial');
  const first = withDeps({
    unlinkSync: (path) => {
      if (String(path).replace(/\\/g, '/').endsWith('beta/notes/x.md')) throw new Error('io');
      return realUnlink(path);
    },
  }, () => withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId })));
  assert.equal(first.status, 'partial');
  assert.equal(first.partial, true);
  assert.equal(first.error.code, 'publication_failed');
  assert.deepEqual(first.index, { status: 'skipped', revision: null, snapshotRevision: null, error: null });
  assert.deepEqual(first.git, { policy: null, status: 'not_needed', reason: null, committed: [] });
  assert.ok(journal(root, partial.operationId).some((r) => r.step === 'rollback_file' && r.status === 'failed'));
  const gammaBefore = readFile(root, 'gamma/notes/g.md');
  const result = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'rolled_back');
  assertTreeOriginal(root, before);
  assert.equal(readFile(root, 'gamma/notes/g.md'), gammaBefore, 'already-reversed file not rewritten');
  const restores = journal(root, partial.operationId).filter((r) => (
    r.step === 'rollback_file' && r.status === 'done' && r.path === '.agents/gamma/notes/g.md'));
  assert.equal(restores.filter((r) => r.note !== 'not_landed').length, 1, 'g.md restored exactly once');
});

test('a rollback index failure is retried on the next rollback', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const realSync = knowledgeMoveDeps.syncMarkdownMemory;
  let calls = 0;
  let first;
  try {
    knowledgeMoveDeps.syncMarkdownMemory = (...args) => {
      calls += 1;
      if (calls >= 1) throw new Error('sync');
      return realSync(...args);
    };
    first = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  } finally {
    knowledgeMoveDeps.syncMarkdownMemory = realSync;
  }
  assert.equal(first.status, 'partial');
  assert.equal(first.index.status, 'failed');
  const result = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'rolled_back');
  assert.ok(journal(root, partial.operationId).some((r) => r.step === 'rollback_index' && r.status === 'done'));
});

test('a journal-recorded unchanged rollback index is reconstructed, not re-run', (t) => {
  const root = buildTree(t);
  const before = originalTree(root);
  const partial = interruptedAtSecondWrite(root);
  withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  rewriteJournal(root, partial.operationId, journal(root, partial.operationId)
    .filter((r) => r.step !== 'rolled_back')
    .map((r) => (r.step === 'rollback_index' && r.status === 'done' ? { ...r, note: 'unchanged' } : r)));
  const result = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'rolled_back');
  assert.equal(result.index.status, 'unchanged');
  assertTreeOriginal(root, before);
});

test('rollback after a git-stage failure reverses every landed change', (t) => {
  const root = buildTree(t);
  const before = originalTree(root);
  const planId = planOf(root);
  const git = {
    boundAgentsRoot: root, samePath: (a, b) => a === b, cellCommitsMode: () => 'current',
    taskCommitGuards: () => false,
    repositoryDeps: {
      ...knowledgeMoveGitDeps.repositoryDeps,
      gitCell: (area, args) => (args[0] === 'check-ignore' ? { status: 1 } : { status: 0 }),
      withGitMutex: (fn) => fn(),
    },
    commitSnapshot: () => ({ result: 'failed' }),
  };
  const partial = withGitDeps(git, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(partial.status, 'partial');
  assert.equal(partial.git.status, 'failed');
  assert.equal(journal(root, partial.operationId).some((r) => r.step === 'git' && r.note === 'committed'), false);
  const result = withGitDeps(gitOff(root), () => rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'rolled_back');
  assertTreeOriginal(root, before);
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
});
