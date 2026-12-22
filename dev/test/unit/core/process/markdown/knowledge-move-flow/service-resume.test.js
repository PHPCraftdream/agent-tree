// Lifecycle executor tests for knowledge-move resume (§9, #92, chunk 5B-1):
// completing interrupted operations at each stage, reconstructing completed
// results from the journal, authority and refusal codes, and on-disk state
// reconciliation with confirmations and conflicts — on real temp roots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyKnowledgeMove, previewKnowledgeMove, resumeKnowledgeMove, rollbackKnowledgeMove,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';
import { knowledgeMoveDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import { knowledgeMoveGitDeps as gitSeam } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/git.js';
import { readMarkdownSnapshot } from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  ID_A, ID_B, ID_C, ID_D, KnowledgePublicationError,
  areaDir, docContent, expectMoveError, headEntry, otherBlob, readFile, tmpRoot, withDeps,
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
    repositoryDeps: { ...gitSeam.repositoryDeps, gitCell: () => ({ status: 0, stdout: '' }) },
  };
}

function gitCurrent(root, commitBehavior) {
  const calls = [];
  return {
    calls,
    deps: {
      boundAgentsRoot: root, samePath: (a, b) => a === b, cellCommitsMode: () => 'current',
      taskCommitGuards: () => false,
      repositoryDeps: {
        ...gitSeam.repositoryDeps,
        gitCell: (area, args) => (args[0] === 'ls-tree' ? headEntry(args) : { status: args[0] === 'check-ignore' ? 1 : 0 }),
        withGitMutex: (fn) => fn(),
      },
      hashBlob: otherBlob,
      commitSnapshot: (area) => { calls.push(area); return commitBehavior(area); },
    },
  };
}

function journal(root, operationId) {
  return readFile(root, `_meta/knowledge-moves/${operationId}/journal.jsonl`)
    .split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

function rewriteJournal(root, operationId, rows) {
  writeFile(root, `_meta/knowledge-moves/${operationId}/journal.jsonl`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

// Applies with a failing publish on the second write (the y.md link update),
// returning the partial result with the destination file already landed.
function interruptedAtSecondWrite(root) {
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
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

test('resume completes an operation interrupted at a link write', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  assert.equal(partial.status, 'partial');
  const destBefore = readFile(root, 'beta/notes/x.md');
  const result = withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.action, 'resume');
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.error, null);
  assert.equal(readFile(root, 'beta/notes/x.md'), destBefore, 'resume must not rewrite a landed file');
  assert.equal(existsSync(join(root, 'alpha', 'notes', 'x.md')), false);
  assert.ok(readFile(root, 'alpha/notes/y.md').includes('[x](../../beta/notes/x.md)'));
  assert.ok(readFile(root, 'gamma/notes/g.md').includes('[x](../../beta/notes/x.md)'));
  assert.equal(readMarkdownSnapshot(root).status, 'ok');
  const rows = journal(root, partial.operationId);
  assert.ok(rows.some((r) => r.step === 'complete' && r.status === 'done'));
});

test('resume retries a failed index stage and publishes', (t) => {
  const root = buildTree(t);
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  const partial = withDeps({ syncMarkdownMemory: () => { throw new Error('sync'); } }, () =>
    withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId })));
  assert.equal(partial.index.status, 'failed');
  const result = withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'published');
  assert.ok(['synced', 'unchanged'].includes(result.index.status));
  const rows = journal(root, partial.operationId);
  assert.equal(rows.filter((r) => r.step === 'index' && r.status === 'intent').length, 2, 'index intent retried');
  assert.ok(rows.some((r) => r.step === 'index' && r.status === 'done'));
  assert.ok(rows.some((r) => r.step === 'complete' && r.status === 'done'));
});

test('resume finishes only the remaining git areas and reports both commits', (t) => {
  const root = buildTree(t);
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  const first = gitCurrent(root, (area) => (area === 'beta' ? { result: 'committed' } : { result: 'failed' }));
  const partial = withGitDeps(first.deps, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(partial.status, 'partial');
  assert.deepEqual(first.calls, ['beta', 'alpha']);
  const rows = journal(root, partial.operationId);
  assert.ok(rows.some((r) => r.step === 'git' && r.status === 'done' && r.area === 'beta' && r.note === 'committed'));
  assert.ok(rows.some((r) => r.step === 'git' && r.status === 'failed' && r.area === 'alpha' && r.note === 'failed'));
  const second = gitCurrent(root, () => ({ result: 'committed' }));
  const result = withGitDeps(second.deps, () => resumeKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'published');
  assert.equal(result.git.status, 'committed');
  assert.deepEqual(second.calls, ['alpha', 'gamma'], 'only the remaining areas are committed');
  for (const path of ['.agents/beta/notes/x.md', '.agents/alpha/notes/y.md', '.agents/alpha/notes/x.md']) {
    assert.ok(result.git.committed.includes(path), `committed must include ${path}`);
  }
  assert.ok(journal(root, partial.operationId).some((r) => r.step === 'complete' && r.status === 'done'));
});

test('resume reports the journal-recorded index note unchanged', (t) => {
  const root = buildTree(t);
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  const failing = gitCurrent(root, () => ({ result: 'failed' }));
  const partial = withGitDeps(failing.deps, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(partial.status, 'partial');
  rewriteJournal(root, partial.operationId, journal(root, partial.operationId).map((r) => (
    r.step === 'index' && r.status === 'done' ? { ...r, note: 'unchanged' } : r)));
  const result = withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: partial.operationId }));
  assert.equal(result.status, 'published');
  assert.equal(result.index.status, 'unchanged');
});

test('resume of a completed off-policy operation reconstructs the result without new rows', (t) => {
  const root = buildTree(t);
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  const applied = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(applied.status, 'published');
  const before = readFile(root, `_meta/knowledge-moves/${applied.operationId}/journal.jsonl`);
  const result = withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: applied.operationId }));
  assert.equal(result.action, 'resume');
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.error, null);
  assert.equal(result.operationId, applied.operationId);
  assert.ok(['synced', 'unchanged'].includes(result.index.status));
  assert.equal(result.index.error, null);
  assert.deepEqual(result.git, { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] });
  assert.equal(readFile(root, `_meta/knowledge-moves/${applied.operationId}/journal.jsonl`), before);
});

test('resume of a completed committed operation reconstructs the git stage', (t) => {
  const root = buildTree(t);
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  const git = gitCurrent(root, () => ({ result: 'committed' }));
  const applied = withGitDeps(git.deps, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(applied.git.status, 'committed');
  const result = withGitDeps(git.deps, () => resumeKnowledgeMove(root, OWNER, { operation: applied.operationId }));
  assert.equal(result.git.status, 'committed');
  assert.ok(result.git.committed.includes('.agents/beta/notes/x.md'));
});

test('resume refuses rolled back, rolling back and foreign operations', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const gamma = { owner: 'gamma', agent: 'gamma' };
  const before = readFile(root, `_meta/knowledge-moves/${partial.operationId}/journal.jsonl`);
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    resumeKnowledgeMove(root, gamma, { operation: partial.operationId })), 'forbidden');
  assert.equal(readFile(root, `_meta/knowledge-moves/${partial.operationId}/journal.jsonl`), before);
  rewriteJournal(root, partial.operationId, [
    ...journal(root, partial.operationId),
    { step: 'rollback', status: 'intent' },
  ]);
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    resumeKnowledgeMove(root, OWNER, { operation: partial.operationId })), 'rollback_in_progress');
  rollbackKnowledgeMove(root, OWNER, { operation: partial.operationId });
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    resumeKnowledgeMove(root, OWNER, { operation: partial.operationId })), 'already_resolved');
});

test('resume confirms a landed file whose done row was lost', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const op = partial.operationId;
  rewriteJournal(root, op, journal(root, op).filter((r) => !(
    r.step === 'write' && r.status === 'done' && r.path === '.agents/beta/notes/x.md')));
  const result = withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: op }));
  assert.equal(result.status, 'published');
  const rows = journal(root, op);
  assert.ok(rows.some((r) => r.step === 'write' && r.status === 'done' && r.path === '.agents/beta/notes/x.md'), 'confirmation row appended');
  assert.ok(rows.some((r) => r.step === 'complete' && r.status === 'done'));
});

test('resume re-performs a create whose rows were lost and file removed', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const op = partial.operationId;
  unlinkSync(join(root, 'beta', 'notes', 'x.md'));
  rewriteJournal(root, op, journal(root, op).filter((r) => r.path !== '.agents/beta/notes/x.md'));
  const result = withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: op }));
  assert.equal(result.status, 'published');
  assert.ok(existsSync(join(root, 'beta', 'notes', 'x.md')), 'pending create re-performed');
  assert.ok(journal(root, op).some((r) => r.step === 'write' && r.status === 'done' && r.path === '.agents/beta/notes/x.md'));
});

test('resume refuses when a journaled-done file changed on disk', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const op = partial.operationId;
  writeFile(root, 'beta/notes/x.md', docContent({ id: ID_A, key: 'x', body: '# Corrupted\n' }));
  const before = readFile(root, `_meta/knowledge-moves/${op}/journal.jsonl`);
  expectMoveError(() => withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: op })), 'state_conflict');
  assert.equal(readFile(root, `_meta/knowledge-moves/${op}/journal.jsonl`), before, 'no journal rows on conflict');
});

test('resume refuses a foreign file with no journal rows', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const op = partial.operationId;
  rewriteJournal(root, op, journal(root, op).filter((r) => r.path !== '.agents/beta/notes/x.md'));
  writeFile(root, 'beta/notes/x.md', '# Foreign\n');
  expectMoveError(() => withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: op })), 'state_conflict');
});

test('resume refuses a change marked done whose file is back to its initial state', (t) => {
  const root = buildTree(t);
  const partial = interruptedAtSecondWrite(root);
  const op = partial.operationId;
  rewriteJournal(root, op, [
    ...journal(root, op),
    { step: 'write', status: 'done', path: '.agents/alpha/notes/y.md', role: 'link' },
  ]);
  expectMoveError(() => withGitDeps(gitOff(root), () => resumeKnowledgeMove(root, OWNER, { operation: op })), 'state_conflict');
});
