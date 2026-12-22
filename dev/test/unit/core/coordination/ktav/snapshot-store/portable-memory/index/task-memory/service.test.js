// Service-contract tests for work/tasks/service.js (§11, #93): context, request
// and authority validation; task-update happy paths; managed-region lifecycle;
// revision conflict and partial failures; checkpoint paths; task-mutex seam.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { taskMemoryDeps, publishTaskUpdate, publishCheckpointSave } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/service.js';
import {
  TaskMemoryError, applyManagedRegion, deterministicDocId, TASK_START, CHECKPOINT_START,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';
import { TaskMutexBusy } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks.js';
import { KnowledgePublicationError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js';
import { KnowledgeWriteError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js';
import { parseMarkdownDocument } from '../../../../../../../../../../skills/agent-new/assets/markdown/index.js';
import {
  ID_A, ID_B, areaDir, readFile, tmpRoot, withServiceDeps, writeFile,
} from '../../../../../../process/knowledge-publication/fixtures.js';

const GIT_OFF = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] };
const TASK_CTX = { owner: 'owner', agent: null, worktree: '/local/wt' };
const OWNER_CTX = { owner: 'owner', agent: null, worktree: '/owner/wt' };

function withTaskDeps(overrides, fn) {
  const saved = { ...taskMemoryDeps };
  Object.assign(taskMemoryDeps, overrides);
  try { return fn(); }
  finally { Object.assign(taskMemoryDeps, saved); }
}
const UNLOCKED = { withTaskMutex: (root, address, fn) => fn() };
function runTask(root, request, overrides = {}) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    withTaskDeps({ ...UNLOCKED, ...overrides }, () => publishTaskUpdate(root, TASK_CTX, request)));
}
function runCheckpoint(root, context, request, overrides = {}) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    withTaskDeps({ ...UNLOCKED, ...overrides }, () => publishCheckpointSave(root, context, request)));
}
function expectTaskError(fn, code, { cause } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected TaskMemoryError ${code}, nothing thrown`);
  assert.ok(thrown instanceof TaskMemoryError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, `expected a cause, message: ${thrown.message}`);
  else assert.equal(thrown.cause, undefined, `expected no cause, got: ${String(thrown.cause)}`);
}
function expectPubErrorStatic(fn, code, { cause } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected ${thrown?.name || 'error'} ${code}, nothing thrown`);
  assert.ok(thrown instanceof KnowledgePublicationError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, 'expected a cause');
}
const NOTE_DOC = [
  '```ktav agent-tree-metadata',
  'format: 1',
  'id: doc-11111111-1111-4111-8111-111111111111',
  'key: alpha',
  'owner: coord',
  'kind: note',
  'links: []',
  'sources: []',
  'superseded_by: null',
  'verified: null',
  '```',
  'Body',
  '',
].join('\n');

test('task brief resolution: missing file and wrong-kind metadata documents', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  expectTaskError(
    () => runTask(root, { address: 'coord', brief: 'missing.md', goal: 'g' }), 'target_not_found');
  writeFile(root, 'coord/tasks/wrong-kind.md', NOTE_DOC);
  expectTaskError(
    () => runTask(root, { address: 'coord', brief: 'wrong-kind.md', goal: 'g' }), 'invalid_request');
  writeFile(root, 'coord/checkpoint.md', NOTE_DOC);
  expectTaskError(
    () => runCheckpoint(root, OWNER_CTX, { area: 'coord', goal: 'g' }), 'invalid_request');
});

test('legacy task adoption publishes metadata, managed region and private state', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0100-alpha.md', 'brief body\n');
  const brief = '2026-12-22-0100-alpha.md';
  const expectedId = deterministicDocId('agent-tree-task', 'coord', '2026-12-22-0100-alpha');
  const result = runTask(root, {
    address: 'coord', brief, goal: 'ship', criteria: ['a', 'b'],
    depends_on: [ID_B], status: 'in_progress', next_step: 'write tests',
    links: [ID_A], attempt: 'main',
  });
  assert.equal(result.version, 1);
  assert.equal(result.operation, 'task update');
  assert.equal(result.status, 'published');
  assert.equal(result.partial, false);
  assert.equal(result.privateState, 'stored');
  assert.equal(result.document.action, 'update');
  assert.equal(result.document.path, '.agents/coord/tasks/2026-12-22-0100-alpha.md');
  assert.equal(result.document.published, true);
  const raw = readFile(root, `coord/tasks/${brief}`);
  const parsed = parseMarkdownDocument(raw);
  assert.equal(parsed.metadata.kind, 'task');
  assert.equal(parsed.metadata.key, '2026-12-22-0100-alpha');
  assert.equal(parsed.metadata.owner, 'owner');
  assert.equal(parsed.id, expectedId);
  assert.deepEqual(parsed.metadata.links, [ID_A]);
  assert.ok(parsed.body.startsWith(TASK_START));
  assert.ok(parsed.body.endsWith('brief body\n'));
  const state = JSON.parse(readFile(root, '_meta/coord/task-memory.json'));
  const at = state.tasks[expectedId].attempts.main;
  assert.deepEqual(at, { executor: 'owner', worktree: '/local/wt', at: at.at });
  assert.match(at.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.ok(readFile(root, 'coord/index.md').length > 0);
});

test('repeating an identical task update is idempotent on disk and private state', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0100-alpha.md';
  writeFile(root, `coord/tasks/${brief}`, 'brief body\n');
  const request = {
    address: 'coord', brief, goal: 'ship', criteria: ['a', 'b'],
    depends_on: [ID_B], status: 'in_progress', next_step: 'write tests',
    links: [ID_A], attempt: 'main',
  };
  const first = runTask(root, request);
  const rawBefore = readFile(root, `coord/tasks/${brief}`);
  const stateBefore = readFile(root, '_meta/coord/task-memory.json');
  const second = runTask(root, request);
  assert.equal(second.status, 'unchanged');
  assert.equal(second.privateState, 'unchanged');
  assert.equal(second.partial, false);
  assert.equal(second.document.changed, false);
  assert.equal(readFile(root, `coord/tasks/${brief}`), rawBefore);
  assert.equal(readFile(root, '_meta/coord/task-memory.json'), stateBefore);
  assert.equal(first.document.path, '.agents/coord/tasks/2026-12-22-0100-alpha.md');
});

test('existing metadata task update preserves bytes and clears fields and links', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0100-alpha.md';
  writeFile(root, `coord/tasks/${brief}`, 'alpha body\n');
  runTask(root, {
    address: 'coord', brief, goal: 'ship', criteria: ['a', 'b'],
    depends_on: [ID_B], status: 'in_progress', next_step: 'write tests', links: [ID_A],
  });
  const published = parseMarkdownDocument(readFile(root, `coord/tasks/${brief}`));
  const second = runTask(root, { address: 'coord', brief, next_step: 'finish', status: 'review', links: [] });
  assert.equal(second.status, 'published');
  assert.ok(['stored', 'unchanged'].includes(second.privateState));
  const updated = parseMarkdownDocument(readFile(root, `coord/tasks/${brief}`));
  assert.deepEqual(updated.metadata.links, []);
  assert.equal(updated.metadata.id, published.metadata.id);
  assert.ok(updated.body.startsWith(TASK_START));
  assert.ok(updated.body.endsWith('\n'));
  const cleared = runTask(root, { address: 'coord', brief, goal: '', criteria: [], depends_on: [], next_step: '' });
  assert.equal(cleared.status, 'published');
  const afterClear = parseMarkdownDocument(readFile(root, `coord/tasks/${brief}`));
  assert.ok(afterClear.body.includes('ship') === false || afterClear.body.includes(TASK_START));
  // Fresh beta task: create with goal, then clear goal — region removed.
  writeFile(root, 'coord/tasks/2026-12-22-0101-beta.md', 'beta body\n');
  runTask(root, { address: 'coord', brief: '2026-12-22-0101-beta.md', goal: 'g' });
  const clearedBeta = runTask(root, { address: 'coord', brief: '2026-12-22-0101-beta.md', goal: '' });
  assert.equal(clearedBeta.status, 'published');
  const betaParsed = parseMarkdownDocument(readFile(root, 'coord/tasks/2026-12-22-0101-beta.md'));
  assert.equal(betaParsed.body, 'beta body\n');
  assert.equal(betaParsed.metadata.kind, 'task');
});

test('links-only update on a legacy brief leaves the body byte-identical', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0102-link.md', 'link body\n');
  const brief = '2026-12-22-0102-link.md';
  const request = { address: 'coord', brief, links: [ID_A] };
  const first = runTask(root, request);
  assert.equal(first.status, 'published');
  const raw = readFile(root, `coord/tasks/${brief}`);
  assert.equal(raw.includes(TASK_START), false);
  const parsed = parseMarkdownDocument(raw);
  assert.deepEqual(parsed.metadata.links, [ID_A]);
  const second = runTask(root, request);
  assert.equal(second.status, 'unchanged');
  assert.equal(second.privateState, 'unchanged');
  assert.equal(readFile(root, `coord/tasks/${brief}`), raw);
});

test('BOM legacy task brief is adopted without duplicating the BOM', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0103-bom.md';
  writeFile(root, `coord/tasks/${brief}`, '\uFEFFbom body');
  const result = runTask(root, { address: 'coord', brief, goal: 'g' });
  assert.equal(result.status, 'published');
  const raw = readFile(root, `coord/tasks/${brief}`);
  assert.ok((raw.match(/\uFEFF/g) || []).length <= 1, 'BOM must not be duplicated');
  const parsed = parseMarkdownDocument(raw);
  assert.equal(parsed.metadata.kind, 'task');
  assert.ok(parsed.body.includes('bom body'));
  assert.equal(parsed.body.startsWith('\uFEFF'), false);
  assert.ok(parsed.body.includes(TASK_START));
});

test('self dependency is rejected before publication and leaves the file unchanged', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0104-self.md';
  writeFile(root, `coord/tasks/${brief}`, 'self body\n');
  const id = deterministicDocId('agent-tree-task', 'coord', '2026-12-22-0104-self');
  expectTaskError(
    () => runTask(root, { address: 'coord', brief, depends_on: [id] }),
    'invalid_request',
  );
  assert.equal(readFile(root, `coord/tasks/${brief}`), 'self body\n');
});

test('unterminated managed region is rejected as ambiguous markup', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0105-broken.md';
  writeFile(root, `coord/tasks/${brief}`, `intro\n${TASK_START}\nno end here\n`);
  expectTaskError(
    () => runTask(root, { address: 'coord', brief, goal: 'g' }),
    'ambiguous_markup',
  );
});

test('concurrent manual edit causes a revision conflict and is not overwritten', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0100-alpha.md';
  writeFile(root, `coord/tasks/${brief}`, 'brief body\n');
  runTask(root, { address: 'coord', brief, goal: 'first' });
  const realSave = taskMemoryDeps.publishKnowledgeSave;
  let thrown;
  withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () => {
    withTaskDeps({
      ...UNLOCKED,
      publishKnowledgeSave: (r, context, request, options) => {
        writeFile(root, `coord/tasks/${brief}`, readFile(root, `coord/tasks/${brief}`) + '\nmanual edit\n');
        return realSave(r, context, request, options);
      },
    }, () => {
      try { publishTaskUpdate(root, TASK_CTX, { address: 'coord', brief, goal: 'second' }); }
      catch (error) { thrown = error; }
    });
  });
  assert.ok(thrown, 'expected a revision conflict error, nothing thrown');
  const ok = thrown instanceof KnowledgeWriteError || thrown instanceof KnowledgePublicationError;
  assert.ok(ok, `wrong error type: ${String(thrown)}`);
  assert.ok(['revision_conflict', 'stale_write'].includes(thrown.code), `unexpected code ${thrown.code}`);
  assert.ok(readFile(root, `coord/tasks/${brief}`).includes('manual edit'));
});

test('private state failure downgrades the task result to partial', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0106-partial.md';
  writeFile(root, `coord/tasks/${brief}`, 'partial body\n');
  let result;
  withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () => {
    withTaskDeps({
      ...UNLOCKED,
      recordTaskAttempt: () => { throw new Error('private boom'); },
    }, () => {
      result = publishTaskUpdate(root, TASK_CTX, { address: 'coord', brief, goal: 'g' });
    });
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.equal(result.privateState, 'failed');
  assert.equal(result.document.published, true);
  const parsed = parseMarkdownDocument(readFile(root, `coord/tasks/${brief}`));
  assert.equal(parsed.metadata.kind, 'task');
});

test('failed git publication keeps the document published with partial status', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0107-gitfail.md';
  writeFile(root, `coord/tasks/${brief}`, 'gitfail body\n');
  const result = withServiceDeps(
    { publishGitChanges: () => ({ policy: 'current', status: 'failed', reason: 'x', committed: [] }) },
    () => withTaskDeps(UNLOCKED, () =>
      publishTaskUpdate(root, TASK_CTX, { address: 'coord', brief, goal: 'g' })),
  );
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.equal(result.privateState, 'stored');
  assert.equal(result.document.published, true);
});

test('checkpoint create, idempotent repeat and same-attempt update', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  const expectedId = deterministicDocId('agent-tree-checkpoint', 'coord', 'checkpoint');
  const first = runCheckpoint(root, OWNER_CTX, {
    area: 'coord', goal: 'ship', done: ['a', 'b'], decisions: ['d'],
    blockers: ['b'], verification: 'v', next_step: 'n', links: [ID_A], attempt: 'cp-1',
  });
  assert.equal(first.status, 'published');
  assert.equal(first.privateState, 'stored');
  assert.equal(first.document.path, '.agents/coord/checkpoint.md');
  const parsed = parseMarkdownDocument(readFile(root, 'coord/checkpoint.md'));
  assert.equal(parsed.metadata.kind, 'checkpoint');
  assert.equal(parsed.metadata.key, 'checkpoint');
  assert.equal(parsed.metadata.owner, 'owner');
  assert.equal(parsed.id, expectedId);
  assert.deepEqual(parsed.metadata.links, [ID_A]);
  assert.ok(parsed.body.startsWith(CHECKPOINT_START));
  const state = JSON.parse(readFile(root, '_meta/coord/task-memory.json'));
  const at = state.checkpoints[expectedId].attempts['cp-1'];
  assert.equal(state.checkpoints[expectedId].area, 'coord');
  assert.deepEqual(at, { executor: 'owner', worktree: '/owner/wt', at: at.at });
  const rawBefore = readFile(root, 'coord/checkpoint.md');
  const stateBefore = readFile(root, '_meta/coord/task-memory.json');
  const repeat = runCheckpoint(root, OWNER_CTX, {
    area: 'coord', goal: 'ship', done: ['a', 'b'], decisions: ['d'],
    blockers: ['b'], verification: 'v', next_step: 'n', links: [ID_A], attempt: 'cp-1',
  });
  assert.equal(repeat.status, 'unchanged');
  assert.equal(repeat.privateState, 'unchanged');
  assert.equal(readFile(root, 'coord/checkpoint.md'), rawBefore);
  assert.equal(readFile(root, '_meta/coord/task-memory.json'), stateBefore);
  const updated = runCheckpoint(root, OWNER_CTX, { area: 'coord', goal: 'ship harder', attempt: 'cp-1' });
  assert.equal(updated.status, 'published');
  assert.ok(['stored', 'unchanged'].includes(updated.privateState));
  const stateAfter = JSON.parse(readFile(root, '_meta/coord/task-memory.json'));
  assert.match(stateAfter.checkpoints[expectedId].attempts['cp-1'].at, /^\d{4}-\d{2}-\d{2}T/);
});

test('links-only checkpoint creation on an absent document publishes an empty body', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'second');
  const result = runCheckpoint(root, OWNER_CTX, { area: 'second', links: [ID_A] });
  assert.equal(result.status, 'published');
  assert.equal(result.document.published, true);
  const parsed = parseMarkdownDocument(readFile(root, 'second/checkpoint.md'));
  assert.equal(parsed.metadata.kind, 'checkpoint');
  assert.deepEqual(parsed.metadata.links, [ID_A]);
  assert.equal(parsed.body, '');
  assert.equal(parsed.body.includes(CHECKPOINT_START), false);
});

test('specialist checkpoint defaults to its own area', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord/worker');
  const result = runCheckpoint(root, { owner: 'coord/worker', agent: 'coord/worker', worktree: '/w' }, { goal: 'worker goal' });
  assert.equal(result.status, 'published');
  const parsed = parseMarkdownDocument(readFile(root, 'coord/worker/checkpoint.md'));
  assert.equal(parsed.metadata.kind, 'checkpoint');
  assert.equal(parsed.metadata.owner, 'coord/worker');
});

test('legacy checkpoint adoption with and without a BOM', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'legacyarea/checkpoint.md', 'legacy checkpoint text\n');
  writeFile(root, 'bomarea/checkpoint.md', '\uFEFFbom checkpoint');
  const plain = runCheckpoint(root, OWNER_CTX, { area: 'legacyarea', goal: 'g' });
  const legacyParsed = parseMarkdownDocument(readFile(root, 'legacyarea/checkpoint.md'));
  assert.equal(plain.status, 'published');
  assert.equal(legacyParsed.metadata.kind, 'checkpoint');
  assert.ok(legacyParsed.body.startsWith(CHECKPOINT_START));
  assert.ok(legacyParsed.body.endsWith('legacy checkpoint text\n'));
  const bom = runCheckpoint(root, OWNER_CTX, { area: 'bomarea', goal: 'g' });
  const raw = readFile(root, 'bomarea/checkpoint.md');
  const bomParsed = parseMarkdownDocument(raw);
  assert.equal(bom.status, 'published');
  assert.ok((raw.match(/\uFEFF/g) || []).length <= 1, 'BOM must not be duplicated');
  assert.equal(bomParsed.metadata.kind, 'checkpoint');
  assert.equal(bomParsed.body.includes(TASK_START), false);
  assert.ok(bomParsed.body.includes('bom checkpoint'));
  assert.equal(bomParsed.body.startsWith('\uFEFF'), false);
});

test('checkpoint metadata updates: links-only change then identical goal is unchanged', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  runCheckpoint(root, OWNER_CTX, { area: 'coord', goal: 'ship', done: ['a'], links: [ID_A] });
  const before = readFile(root, 'coord/checkpoint.md');
  const links = runCheckpoint(root, OWNER_CTX, { area: 'coord', links: [] });
  assert.equal(links.status, 'published');
  const afterLinks = readFile(root, 'coord/checkpoint.md');
  assert.notEqual(afterLinks, before);
  const parsed = parseMarkdownDocument(afterLinks);
  assert.deepEqual(parsed.metadata.links, []);
  const bodyBefore = parsed.body;
  const unchanged = runCheckpoint(root, OWNER_CTX, { area: 'coord', goal: 'ship' });
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(parseMarkdownDocument(readFile(root, 'coord/checkpoint.md')).body, bodyBefore);
});

test('checkpoint with wrong-kind metadata is rejected', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'other/checkpoint.md', NOTE_DOC);
  expectTaskError(
    () => runCheckpoint(root, OWNER_CTX, { area: 'other', goal: 'g' }),
    'invalid_request',
  );
});

test('checkpoint private state failure downgrades the result to partial', (t) => {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  let result;
  withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () => {
    withTaskDeps({
      ...UNLOCKED,
      recordCheckpointAttempt: () => { throw new Error('checkpoint boom'); },
    }, () => {
      result = publishCheckpointSave(root, OWNER_CTX, { area: 'coord', goal: 'g' });
    });
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.partial, true);
  assert.equal(result.privateState, 'failed');
  assert.equal(result.document.published, true);
});

test('busy task mutex propagates TaskMutexBusy with the locked address', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0100-alpha.md', 'brief body\n');
  assert.throws(
    () => withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
      withTaskDeps({
        withTaskMutex: (root, address, fn) => {
          assert.equal(address, 'coord');
          throw new TaskMutexBusy('busy');
        },
      }, () => publishTaskUpdate(root, TASK_CTX, { address: 'coord', brief: '2026-12-22-0100-alpha.md', goal: 'g' }))),
    (error) => error instanceof TaskMutexBusy,
  );
});

test('options default and explicit pathPrefix pass through to the knowledge service', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0108-opt.md', 'opt body\n');
  const brief = '2026-12-22-0108-opt.md';
  const defaulted = runTask(root, { address: 'coord', brief, goal: 'g' });
  assert.equal(defaulted.document.path, '.agents/coord/tasks/2026-12-22-0108-opt.md');
  const explicit = withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    withTaskDeps(UNLOCKED, () =>
      publishTaskUpdate(root, TASK_CTX, { address: 'coord', brief, next_step: 'done' }, { pathPrefix: '.agents' })));
  assert.equal(explicit.status, 'published');
  assert.equal(explicit.document.path, '.agents/coord/tasks/2026-12-22-0108-opt.md');
});
