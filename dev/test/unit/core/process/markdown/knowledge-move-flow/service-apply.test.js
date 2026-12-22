// Lifecycle executor tests for knowledge-move apply (§9, #92, chunk 5B-1):
// happy owner and specialist moves, same-area no-ops, refusal codes before any
// write, partial outcomes at the file, index and git stages — on real temp
// roots with git publication always faked through knowledgeMoveGitDeps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  applyKnowledgeMove, previewKnowledgeMove,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/service.js';
import { toPlanRecord } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/lifecycle.js';
import { knowledgeMoveDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import { knowledgeMoveGitDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/git.js';
import { readMarkdownSnapshot } from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  ID_A, ID_B, ID_C, ID_D, HEX_A, HEX_B, OP_ID, KnowledgePublicationError,
  areaDir, docContent, exists, expectMoveError, headEntry, otherBlob, readFile, tmpRoot,
  withDeps, withGitDeps, writeFile,
} from '../knowledge-move/fixtures.js';

const HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const NAV_REGION = '# Index\n\n<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const OWNER = { owner: 'owner' };
const GIT_OFF = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] };

function buildTree(t, withBetaIndex = true) {
  const root = tmpRoot(t);
  areaDir(root, 'alpha');
  areaDir(root, 'beta');
  areaDir(root, 'gamma');
  writeFile(root, 'alpha/notes/x.md', docContent({ id: ID_A, key: 'x', body: '# X\n\n[d](../decisions/d.md)\n' }));
  writeFile(root, 'alpha/decisions/d.md', docContent({ id: ID_D, key: 'd', kind: 'decision', body: '# D\n' }));
  writeFile(root, 'alpha/notes/y.md', docContent({ id: ID_C, key: 'y', body: '# Y\n\n[x](x.md)\n' }));
  writeFile(root, 'gamma/notes/g.md', docContent({ id: ID_B, key: 'g', owner: 'gamma', body: '# G\n\n[x](../../alpha/notes/x.md)\n' }));
  writeFile(root, 'alpha/index.md', NAV_REGION);
  if (withBetaIndex) writeFile(root, 'beta/index.md', NAV_REGION);
  return root;
}

function gitOff(root) {
  return {
    boundAgentsRoot: root, samePath: (a, b) => a === b, cellCommitsMode: () => 'off',
    taskCommitGuards: () => false, repositoryDeps: { ...knowledgeMoveGitDeps.repositoryDeps }, withGitMutex: (fn) => fn(),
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
        ...knowledgeMoveGitDeps.repositoryDeps,
        gitCell: (area, args) => (args[0] === 'ls-tree' ? headEntry(args) : { status: args[0] === 'check-ignore' ? 1 : 0 }),
        withGitMutex: (fn) => fn(),
      },
      hashBlob: otherBlob,
      commitSnapshot: (area, message, entries) => { calls.push(area); return commitBehavior(area, entries); },
    },
  };
}

function planOf(root, request = { id: ID_A, area: 'alpha', to: 'beta' }) {
  return withDeps({}, () => previewKnowledgeMove(root, OWNER, request)).planId;
}

function journal(root, operationId) {
  return readFile(root, `_meta/knowledge-moves/${operationId}/journal.jsonl`)
    .split('\n').filter((line) => line !== '').map((line) => JSON.parse(line));
}

test('toPlanRecord produces the snake_case record written into plan.json', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const result = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  const record = JSON.parse(readFile(root, `_meta/knowledge-moves/${result.operationId}/plan.json`));
  assert.equal(record.version, 1);
  assert.equal(record.operation_id, result.operationId);
  assert.equal(record.plan_id, planId);
  assert.equal(record.id, ID_A);
  assert.equal(record.path_prefix, '.agents');
  assert.equal(record.actor, null);
  assert.equal(record.snapshot_revision === null || HEX.test(record.snapshot_revision), true);
  assert.ok(Array.isArray(record.changes) && record.changes.length > 0);
  assert.deepEqual(Object.keys(record.changes[0]).sort(), ['action', 'area', 'content', 'content_hash', 'expected_revision', 'original', 'path', 'role']);
  const live = toPlanRecord({ ...record, version: record.version, planId: record.plan_id, id: record.id, pathPrefix: record.path_prefix, areas: record.areas, actor: record.actor, from: { ...record.from, revision: record.from.revision }, to: record.to, snapshotRevision: record.snapshot_revision, findings: record.findings, changes: record.changes.map((c) => ({ ...c, expectedRevision: c.expected_revision, contentHash: c.content_hash })) }, OP_ID);
  assert.equal(live.operation_id, OP_ID);
  assert.equal(live.changes[0].expected_revision, record.changes[0].expected_revision);
});

test('happy owner move publishes files, links, navigation, index and journal', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const result = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(result.version, 1);
  assert.equal(result.operation, 'move');
  assert.equal(result.action, 'apply');
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.error, null);
  assert.ok(UUID.test(result.operationId), 'operationId must be a v4 uuid');
  assert.equal(result.planId, planId);
  assert.equal(result.id, ID_A);
  assert.deepEqual(result.git, GIT_OFF);
  assert.ok(['synced', 'unchanged'].includes(result.index.status));
  assert.equal(result.index.error, null);
  assert.ok(exists(root, 'beta/notes/x.md'), 'destination document must exist');
  assert.equal(exists(root, 'alpha/notes/x.md'), false, 'source must be removed');
  const source = docContent({ id: ID_A, key: 'x', body: '# X\n\n[d](../decisions/d.md)\n' });
  const dest = readFile(root, 'beta/notes/x.md');
  assert.equal(dest.slice(0, dest.indexOf('# X')), source.slice(0, source.indexOf('# X')), 'metadata block must be byte-identical');
  assert.ok(dest.includes('[d](../../alpha/decisions/d.md)'), 'moved link must be recomputed');
  assert.equal(readFile(root, 'alpha/notes/y.md'), docContent({ id: ID_C, key: 'y', body: '# Y\n\n[x](../../beta/notes/x.md)\n' }));
  assert.ok(readFile(root, 'gamma/notes/g.md').includes('[x](../../beta/notes/x.md)'));
  assert.equal(exists(root, 'alpha/index.md'), true);
  assert.ok(!readFile(root, 'alpha/index.md').includes('notes/x.md'), 'alpha navigation must drop the moved row');
  const betaNav = readFile(root, 'beta/index.md');
  assert.ok(betaNav.includes('notes/x.md'), 'beta navigation must list the moved note');
  assert.ok(betaNav.includes('x'));
  const snapshot = readMarkdownSnapshot(root);
  assert.equal(snapshot.status, 'ok');
  const record = snapshot.snapshot.documents.find((entry) => entry.id === ID_A);
  assert.ok(record, 'snapshot must contain the moved document');
  assert.equal(record.path, '.agents/beta/notes/x.md');
  assert.equal(snapshot.snapshot.documents.some((entry) => entry.path === '.agents/alpha/notes/x.md'), false);
  const rows = journal(root, result.operationId);
  assert.deepEqual(rows[0], { step: 'begin', status: 'done' });
  assert.ok(rows.some((r) => r.step === 'write' && r.status === 'intent' && r.path === '.agents/beta/notes/x.md'));
  assert.ok(rows.some((r) => r.step === 'delete' && r.status === 'done' && r.path === '.agents/alpha/notes/x.md'));
  assert.ok(rows.some((r) => r.step === 'index' && r.status === 'intent'));
  assert.ok(rows.some((r) => r.step === 'index' && r.status === 'done' && ['synced', 'unchanged'].includes(r.note)));
  assert.ok(rows.some((r) => r.step === 'git' && r.status === 'done' && r.area === 'beta' && r.note === 'skipped'));
  assert.ok(rows.some((r) => r.step === 'git' && r.status === 'done' && r.area === 'alpha' && r.note === 'skipped'));
  assert.ok(rows.some((r) => r.step === 'complete' && r.status === 'done'));
});

test('a move into an area without an index creates the navigation document', (t) => {
  const root = buildTree(t, false);
  const planId = planOf(root);
  const result = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(result.status, 'published');
  const navChange = result.changes.find((c) => c.path === '.agents/beta/index.md');
  assert.equal(navChange.action, 'create');
  assert.ok(readFile(root, 'beta/index.md').includes('notes/x.md'));
});

test('a specialist cannot move into a child area; the owner performs it', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'alpha');
  areaDir(root, 'alpha/sub');
  areaDir(root, 'gamma');
  writeFile(root, 'alpha/notes/x.md', docContent({ id: ID_A, key: 'x', owner: 'alpha', body: '# X\n' }));
  writeFile(root, 'alpha/notes/y.md', docContent({ id: ID_C, key: 'y', owner: 'alpha', body: '# Y\n\n[x](x.md)\n' }));
  const alpha = { owner: 'alpha', agent: 'alpha' };
  const planId = withDeps({}, () => previewKnowledgeMove(root, alpha, { id: ID_A, to: 'alpha/sub' })).planId;
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    applyKnowledgeMove(root, alpha, { id: ID_A, to: 'alpha/sub', plan: planId })), 'blockers_present');
  assert.equal(exists(root, '_meta/knowledge-moves'), false);
  assert.equal(exists(root, 'alpha/sub/notes/x.md'), false);
  const ownerPlan = planOf(root, { id: ID_A, area: 'alpha', to: 'alpha/sub' });
  const result = withGitDeps(gitOff(root), () =>
    applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'alpha/sub', plan: ownerPlan }));
  assert.equal(result.status, 'published');
  assert.ok(exists(root, 'alpha/sub/notes/x.md'));
  assert.ok(readFile(root, 'alpha/notes/y.md').includes('[x](../sub/notes/x.md)'));
});

test('a same-area apply with the previewed plan is an unchanged no-op', (t) => {
  const root = buildTree(t);
  const planId = planOf(root, { id: ID_A, area: 'alpha', to: 'alpha' });
  const result = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'alpha', plan: planId }));
  assert.equal(result.status, 'unchanged');
  assert.equal(result.partial, false);
  assert.equal(result.operationId, null);
  assert.deepEqual(result.changes, []);
  assert.equal(result.index, null);
  assert.equal(result.git, null);
  assert.equal(result.error, null);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].code, 'same_area');
  assert.equal(exists(root, '_meta/knowledge-moves'), false, 'no run directory for a no-op');
});

test('blocked and stale plans are refused before any write', (t) => {
  const root = buildTree(t);
  writeFile(root, 'beta/notes/x.md', docContent({ id: ID_B, key: 'x', owner: 'beta', body: '# Occupied\n' }));
  const blockedPlan = planOf(root);
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: blockedPlan })), 'blockers_present');
  assert.equal(exists(root, '_meta/knowledge-moves'), false);
  const stalePlan = planOf(root, { id: ID_A, area: 'alpha', to: 'gamma' });
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: stalePlan })), 'stale_plan');
});

test('an unfinished operation refuses a fresh apply with its own plan id', (t) => {
  const root = buildTree(t);
  const savedPublish = knowledgeMoveDeps.publishTextFile;
  const planId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  let partial;
  try {
    knowledgeMoveDeps.publishTextFile = (r, segments, content, options) => {
      if (segments[segments.length - 1] === 'g.md') throw new KnowledgePublicationError('stale_write', 'stale');
      return savedPublish(r, segments, content, options);
    };
    partial = applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId });
  } finally {
    knowledgeMoveDeps.publishTextFile = savedPublish;
  }
  assert.equal(partial.status, 'partial');
  const nextPlanId = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' })).planId;
  expectMoveError(() => withGitDeps(gitOff(root), () =>
    applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: nextPlanId })), 'interrupted_operation');
});

test('a source file changed between preview and apply raises state_conflict', (t) => {
  const root = buildTree(t);
  const realRead = knowledgeMoveDeps.readTextFile;
  const planId = planOf(root);
  let thrown;
  try {
    withDeps({
      readTextFile: (r, segments, what) => (segments.join('/') === 'alpha/notes/x.md'
        ? { content: 'tampered', hash: HEX_B }
        : realRead(r, segments, what)),
    }, () => {
      withGitDeps(gitOff(root), () =>
        applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
    });
  } catch (error) { thrown = error; }
  assert.equal(thrown.code, 'state_conflict');
  assert.ok(exists(root, 'alpha/notes/x.md'), 'source must stay untouched');
  assert.equal(exists(root, '_meta/knowledge-moves'), false, 'no run directory on precondition failure');
});

test('an unlink failure at the delete step yields a partial result and failed journal row', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const result = withDeps({ unlinkSync: () => { throw new Error('io'); } }, () =>
    withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId })));
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.ok(UUID.test(result.operationId));
  assert.deepEqual(result.error, { code: 'publication_failed', message: 'knowledge move stage failed' });
  assert.deepEqual(result.index, { status: 'skipped', revision: null, snapshotRevision: null, error: null });
  assert.deepEqual(result.git, { policy: null, status: 'not_needed', reason: null, committed: [] });
  assert.ok(exists(root, 'beta/notes/x.md'), 'earlier writes must have landed');
  const rows = journal(root, result.operationId);
  const failed = rows.find((r) => r.step === 'delete' && r.status === 'failed');
  assert.ok(failed, 'delete failed row expected');
  assert.equal(failed.note, 'publication_failed');
  assert.equal(rows.some((r) => r.step === 'index'), false, 'no index rows after a file-stage failure');
});

test('a stale write on a link update yields a partial result with the stale code', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const savedPublish = knowledgeMoveDeps.publishTextFile;
  let result;
  try {
    knowledgeMoveDeps.publishTextFile = (r, segments, content, options) => {
      if (segments[segments.length - 1] === 'y.md') throw new KnowledgePublicationError('stale_write', 'stale');
      return savedPublish(r, segments, content, options);
    };
    result = withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  } finally {
    knowledgeMoveDeps.publishTextFile = savedPublish;
  }
  assert.equal(result.status, 'partial');
  assert.equal(result.error.code, 'stale_write');
  assert.ok(exists(root, 'beta/notes/x.md'), 'the destination create must have landed');
  assert.equal(exists(root, '_meta/knowledge-moves'), true);
  const rows = journal(root, result.operationId);
  assert.ok(rows.some((r) => r.step === 'write' && r.status === 'failed' && r.path === '.agents/alpha/notes/y.md'));
  assert.equal(rows.some((r) => r.path === '.agents/gamma/notes/g.md'), false, 'later intents must be absent');
});

test('an index sync failure yields a partial result with a failed index stage', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const result = withDeps({ syncMarkdownMemory: () => { throw new Error('sync'); } }, () =>
    withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId })));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.index, { status: 'failed', revision: null, snapshotRevision: null, error: { code: 'publication_failed', message: 'knowledge move stage failed' } });
  assert.deepEqual(result.git, { policy: null, status: 'not_needed', reason: null, committed: [] });
  assert.deepEqual(result.error, result.index.error);
  const rows = journal(root, result.operationId);
  assert.ok(rows.some((r) => r.step === 'index' && r.status === 'failed' && r.note === 'publication_failed'));

  // The source is already gone: both entry points name the unfinished move, not a missing note.
  assert.equal(exists(root, 'alpha/notes/x.md'), false);
  const again = { id: ID_A, area: 'alpha', to: 'beta' };
  expectMoveError(() => previewKnowledgeMove(root, OWNER, again), 'interrupted_operation');
  expectMoveError(() => applyKnowledgeMove(root, OWNER, { ...again, plan: planId }), 'interrupted_operation');
});

test('an unsafe snapshot at the index stage fails the index with unsafe_path', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const realRead = knowledgeMoveDeps.readMarkdownSnapshot;
  let count = 0;
  const result = withDeps({
    readMarkdownSnapshot: (r) => {
      count += 1;
      return count === 1 ? realRead(r) : { status: 'unsafe', revision: null, snapshot: null };
    },
  }, () => withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId })));
  assert.equal(result.status, 'partial');
  assert.equal(result.index.status, 'failed');
  assert.deepEqual(result.index.error, { code: 'unsafe_path', message: 'unsafe filesystem path refused' });
});

test('a sync with no changes reports the index as unchanged', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const result = withDeps({
    syncMarkdownMemory: () => ({ status: 'published', changes: [], revision: HEX_A, snapshotRevision: HEX_B }),
  }, () => withGitDeps(gitOff(root), () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId })));
  assert.equal(result.status, 'published');
  assert.deepEqual(result.index, { status: 'unchanged', revision: HEX_A, snapshotRevision: HEX_B, error: null });
});

test('git commits each area under the current policy', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const git = gitCurrent(root, () => ({ result: 'committed' }));
  const result = withGitDeps(git.deps, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(result.status, 'published');
  assert.equal(result.git.policy, 'current');
  assert.equal(result.git.status, 'committed');
  assert.equal(result.git.reason, null);
  assert.ok(result.git.committed.includes('.agents/beta/notes/x.md'));
  assert.ok(result.git.committed.includes('.agents/alpha/notes/x.md'));
  assert.deepEqual(git.calls, ['beta', 'alpha', 'gamma']);
  assert.ok(journal(root, result.operationId).some((r) => r.step === 'git' && r.status === 'done' && r.area === 'beta' && r.note === 'committed'));
});

test('a failed git commit yields a partial result with the failed stage', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const git = gitCurrent(root, () => ({ result: 'failed' }));
  const result = withGitDeps(git.deps, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.deepEqual(result.error, { code: 'failed', message: 'git publication failed' });
  assert.equal(result.git.status, 'failed');
  assert.equal(result.git.committed.length, 0);
  assert.ok(journal(root, result.operationId).some((r) => r.step === 'git' && r.status === 'failed'));
});

test('a refused git commit surfaces as a conflict error', (t) => {
  const root = buildTree(t);
  const planId = planOf(root);
  const git = gitCurrent(root, () => ({ result: 'failed', refused: true }));
  const result = withGitDeps(git.deps, () => applyKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta', plan: planId }));
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.error, { code: 'conflict', message: 'git refused the publication' });
  assert.equal(result.git.status, 'conflict');
});

test('a directory at the destination still blocks via the destination probe', (t) => {
  const root = buildTree(t);
  mkdirSync(join(root, 'beta', 'notes', 'x.md'), { recursive: true });
  const result = withDeps({}, () => previewKnowledgeMove(root, OWNER, { id: ID_A, area: 'alpha', to: 'beta' }));
  assert.equal(result.status, 'blocked');
  assert.ok(result.findings.some((f) => f.code === 'destination_conflict'));
  assert.equal(existsSync(join(root, 'alpha', 'notes', 'x.md')), true);
});
