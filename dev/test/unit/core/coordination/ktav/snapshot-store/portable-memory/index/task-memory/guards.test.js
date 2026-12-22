// Guard regressions for work/tasks service/command (§11, #93 review):
// trusted identity/authority, address-first validation, root-bound no-follow
// task lock, deterministic-ID collisions and resolved brief references.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import {
  publishTaskUpdate, publishCheckpointSave, taskMemoryDeps,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/service.js';
import {
  TaskMemoryError, deterministicDocId,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';
import { TaskMutexBusy } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks.js';
import {
  cmdTaskUpdate,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/command.js';
import {
  KnowledgePublicationError,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js';
import { PortableMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js';
import { MUTEX_TIMEOUT } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/locks-core.js';
import { parseMarkdownDocument } from '../../../../../../../../../../skills/agent-new/assets/markdown/index.js';
import { EngineDie } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { setOutcomeObserver } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';
import {
  ID_A, areaDir, existsSync, readFile, snapshotFsDeps, tmpRoot,
  withFsOverrides, withServiceDeps, writeFile,
} from '../../../../../../process/knowledge-publication/fixtures.js';

const GIT_OFF = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] };
const OWNER_CTX = { owner: 'owner', agent: null, worktree: '/owner/wt' };
const SPECIALIST = { owner: 'coord', agent: 'coord', worktree: '/coord/wt' };
const HASH = 'a'.repeat(64);

function withTaskDeps(overrides, fn) {
  const saved = { ...taskMemoryDeps };
  Object.assign(taskMemoryDeps, overrides);
  try { return fn(); }
  finally { Object.assign(taskMemoryDeps, saved); }
}
function runTask(root, context, request) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    publishTaskUpdate(root, context, request));
}
function runCheckpoint(root, context, request) {
  return withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    publishCheckpointSave(root, context, request));
}
function normalizePath(value) {
  return String(value).replaceAll('\\', '/');
}
function metadataDoc(id, kind, key, owner, body = 'foreign body\n') {
  return [
    '```ktav agent-tree-metadata',
    'format: 1',
    `id: ${id}`,
    `key: ${key}`,
    `owner: ${owner}`,
    `kind: ${kind}`,
    'links: []',
    'sources: []',
    'superseded_by: null',
    'verified: null',
    '```',
    body,
  ].join('\n');
}
function expectContextError(context) {
  for (const call of [
    () => publishTaskUpdate(null, context, { address: 'coord', brief: 'x.md', goal: 'g' }),
    () => publishCheckpointSave(null, context, { area: 'coord', goal: 'g' }),
  ]) {
    assert.throws(call, (error) => error instanceof KnowledgePublicationError && error.code === 'invalid_context',
      `expected invalid_context for ${JSON.stringify(context)}`);
  }
}

test('trusted context requires explicit owner, agent and worktree identity', () => {
  for (const context of [null, [], 'x']) expectContextError(context);
  expectContextError({ owner: 'owner', agent: null, worktree: '/w', extra: 1 });
  for (const owner of [42, '']) expectContextError({ owner, agent: null, worktree: '/w' });
  expectContextError({ owner: 'owner', worktree: '/w' });
  expectContextError({ owner: 'o', agent: 5, worktree: '/w' });
  expectContextError({ owner: 'coord', agent: 'a//b', worktree: '/w' });
  expectContextError({ owner: 'other', agent: 'coord', worktree: '/w' });
  for (const worktree of [null, '', 'w'.repeat(4097), '/w\u0000x']) {
    expectContextError({ owner: 'owner', agent: null, worktree });
  }
});

test('request validation and checkpoint authority run before any access', () => {
  assert.throws(() => publishTaskUpdate(null, OWNER_CTX, null),
    (error) => error instanceof TaskMemoryError && error.code === 'invalid_request');
  assert.throws(() => publishTaskUpdate(null, OWNER_CTX, { address: 'coord', brief: 'x.md' }),
    (error) => error instanceof TaskMemoryError && error.code === 'invalid_request');
  assert.throws(() => publishCheckpointSave(null, OWNER_CTX, { area: '../bad', goal: 'g' }),
    (error) => error instanceof TaskMemoryError && error.code === 'invalid_request' && error.cause !== undefined);
  assert.throws(() => publishCheckpointSave(null, OWNER_CTX, { goal: 'g' }),
    (error) => error instanceof KnowledgePublicationError && error.code === 'invalid_request');
  assert.throws(() => publishCheckpointSave(null, SPECIALIST, { area: 'other', goal: 'g' }),
    (error) => error instanceof KnowledgePublicationError && error.code === 'forbidden');
  assert.throws(() => publishCheckpointSave(null, SPECIALIST, { area: 'coord', goal: 'g' }),
    (error) => error instanceof PortableMemoryError && error.code === 'invalid_root');
});

test('task authority checks own or descendant before access and distinguishes a specialist named owner', () => {
  for (const context of [SPECIALIST, { owner: 'owner', agent: 'owner', worktree: '/w' }]) {
    assert.throws(() => publishTaskUpdate(null, context, { address: 'other', brief: 'x.md', goal: 'g' }),
      (error) => error instanceof KnowledgePublicationError && error.code === 'forbidden');
  }
  assert.throws(() => publishTaskUpdate(null, SPECIALIST, { address: 'coord2', brief: 'x.md', goal: 'g' }),
    (error) => error instanceof KnowledgePublicationError && error.code === 'forbidden');
  for (const [context, address] of [
    [SPECIALIST, 'coord'], [SPECIALIST, 'coord/child'], [OWNER_CTX, 'coord/child'],
  ]) {
    assert.throws(() => publishTaskUpdate(null, context, { address, brief: 'x.md', goal: 'g' }),
      (error) => error instanceof PortableMemoryError && error.code === 'invalid_root');
  }
});

test('specialist updates its own and descendant briefs with trusted author identity', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0100-own.md', 'own body\n');
  writeFile(root, 'coord/child/tasks/2026-12-22-0101-child.md', 'child body\n');
  const own = runTask(root, SPECIALIST, { address: 'coord', brief: '2026-12-22-0100-own.md', goal: 'own goal' });
  assert.equal(own.status, 'published');
  assert.equal(own.document.path, '.agents/coord/tasks/2026-12-22-0100-own.md');
  const ownParsed = parseMarkdownDocument(readFile(root, 'coord/tasks/2026-12-22-0100-own.md'));
  assert.equal(ownParsed.metadata.owner, 'coord');
  const ownState = JSON.parse(readFile(root, '_meta/coord/task-memory.json'));
  assert.equal(ownState.tasks[ownParsed.metadata.id].attempts.main.executor, 'coord');
  const child = runTask(root, SPECIALIST, {
    address: 'coord/child', brief: '2026-12-22-0101-child.md', next_step: 'child next',
  });
  assert.equal(child.status, 'published');
  assert.equal(child.document.path, '.agents/coord/child/tasks/2026-12-22-0101-child.md');
  const childParsed = parseMarkdownDocument(readFile(root, 'coord/child/tasks/2026-12-22-0101-child.md'));
  assert.equal(childParsed.metadata.owner, 'coord');
  const childState = JSON.parse(readFile(root, '_meta/coord/child/task-memory.json'));
  assert.equal(childState.tasks[childParsed.metadata.id].attempts.main.executor, 'coord');
});

test('task mutex is bound to the passed root and keeps the shared cell mutex path', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0100-lock.md', 'lock body\n');
  const seen = [];
  withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    withTaskDeps({
      withMutexAt: (mutexPath, label, fn, options) => {
        seen.push({ mutexPath, label, options });
        return fn();
      },
    }, () => publishTaskUpdate(root, OWNER_CTX, {
      address: 'coord', brief: '2026-12-22-0100-lock.md', goal: 'g',
    })));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].mutexPath, join(resolve(root), '_meta', 'coord', 'locks', '_cell.mutex'));
  assert.equal(seen[0].label, 'coord, task');
  assert.deepEqual(seen[0].options, { failClosed: true });
  assert.equal(existsSync(join(root, '_meta', 'coord', 'locks', '_cell.mutex')), false);
});

test('default task mutex creates the lock under the passed root and refuses a busy sentinel', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0100-real.md', 'real body\n');
  let held = false;
  const realPublish = taskMemoryDeps.publishKnowledgeSave;
  const result = withServiceDeps({ publishGitChanges: () => ({ ...GIT_OFF }) }, () =>
    withTaskDeps({
      publishKnowledgeSave: (...args) => {
        held = existsSync(join(root, '_meta', 'coord', 'locks', '_cell.mutex'));
        return realPublish(...args);
      },
    }, () => publishTaskUpdate(root, OWNER_CTX, {
      address: 'coord', brief: '2026-12-22-0100-real.md', goal: 'g',
    })));
  assert.equal(result.status, 'published');
  assert.equal(held, true);
  assert.equal(existsSync(join(root, '_meta', 'coord', 'locks', '_cell.mutex')), false);
  assert.throws(() => withTaskDeps({ withMutexAt: () => MUTEX_TIMEOUT }, () =>
    publishTaskUpdate(root, OWNER_CTX, { address: 'coord', brief: '2026-12-22-0100-real.md', goal: 'again' })),
  (error) => error instanceof TaskMutexBusy && error.message.includes('"coord"'));
});

test('symlinked lock directory and lock file are refused before locking', (t) => {
  const root = tmpRoot(t);
  writeFile(root, 'coord/tasks/2026-12-22-0100-link.md', 'link body\n');
  const request = { address: 'coord', brief: '2026-12-22-0100-link.md', goal: 'g' };
  const fakeLink = { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
  const realLstat = snapshotFsDeps.lstatSync;
  let called = false;
  const lockDir = normalizePath(join(resolve(root), '_meta', 'coord', 'locks'));
  assert.throws(() => withTaskDeps({ withMutexAt: () => { called = true; return undefined; } }, () =>
    withFsOverrides({
      lstatSync: (path) => (normalizePath(path) === lockDir ? fakeLink : realLstat(path)),
    }, () => publishTaskUpdate(root, OWNER_CTX, request))),
  (error) => error instanceof KnowledgePublicationError && error.code === 'unsafe_path');
  assert.equal(called, false);
  const root2 = tmpRoot(t);
  writeFile(root2, 'coord/tasks/2026-12-22-0101-link.md', 'link file body\n');
  const mutexPath = normalizePath(join(resolve(root2), '_meta', 'coord', 'locks', '_cell.mutex'));
  const realLstat2 = snapshotFsDeps.lstatSync;
  let called2 = false;
  assert.throws(() => withTaskDeps({ withMutexAt: () => { called2 = true; return undefined; } }, () =>
    withFsOverrides({
      lstatSync: (path) => (normalizePath(path) === mutexPath ? fakeLink : realLstat2(path)),
    }, () => publishTaskUpdate(root2, OWNER_CTX, {
      address: 'coord', brief: '2026-12-22-0101-link.md', goal: 'g',
    }))),
  (error) => error instanceof KnowledgePublicationError && error.code === 'unsafe_path'
    && error.message.includes('mutex path'));
  assert.equal(called2, false);
});

test('deterministic task and checkpoint ids owned by another document refuse untouched', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0100-alpha.md';
  const briefText = 'brief body\n';
  writeFile(root, `coord/tasks/${brief}`, briefText);
  const taskId = deterministicDocId('agent-tree-task', 'coord', '2026-12-22-0100-alpha');
  const taskForeign = metadataDoc(taskId, 'note', 'other', 'coord');
  writeFile(root, 'coord/notes/other.md', taskForeign);
  assert.throws(() => runTask(root, OWNER_CTX, { address: 'coord', brief, goal: 'g' }),
    (error) => error instanceof TaskMemoryError && error.code === 'id_conflict');
  assert.equal(readFile(root, `coord/tasks/${brief}`), briefText);
  assert.equal(readFile(root, 'coord/notes/other.md'), taskForeign);
  assert.equal(existsSync(join(root, '_meta', 'coord', 'task-memory.json')), false);
  assert.equal(existsSync(join(root, 'coord', 'index.md')), false);

  const root2 = tmpRoot(t);
  areaDir(root2, 'coord');
  const checkpointId = deterministicDocId('agent-tree-checkpoint', 'coord', 'checkpoint');
  const checkpointForeign = metadataDoc(checkpointId, 'note', 'other', 'coord');
  writeFile(root2, 'coord/notes/other.md', checkpointForeign);
  assert.throws(() => runCheckpoint(root2, OWNER_CTX, { area: 'coord', goal: 'g' }),
    (error) => error instanceof TaskMemoryError && error.code === 'id_conflict');
  assert.equal(existsSync(join(root2, 'coord', 'checkpoint.md')), false);
  assert.equal(readFile(root2, 'coord/notes/other.md'), checkpointForeign);
  assert.equal(existsSync(join(root2, '_meta', 'coord', 'task-memory.json')), false);
});

test('deterministic id owned by a document in another area also refuses', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0102-cross.md';
  writeFile(root, `coord/tasks/${brief}`, 'cross body\n');
  const id = deterministicDocId('agent-tree-task', 'coord', '2026-12-22-0102-cross');
  const foreign = metadataDoc(id, 'note', 'other', 'other');
  writeFile(root, 'other/notes/other.md', foreign);
  assert.throws(() => runTask(root, OWNER_CTX, { address: 'coord', brief, goal: 'g' }),
    (error) => error instanceof TaskMemoryError && error.code === 'id_conflict');
  assert.equal(readFile(root, `coord/tasks/${brief}`), 'cross body\n');
  assert.equal(readFile(root, 'other/notes/other.md'), foreign);
});

test('checkpoint save on a missing area refuses area_not_found before publication', (t) => {
  const root = tmpRoot(t);
  assert.throws(() => runCheckpoint(root, OWNER_CTX, { area: 'coord', goal: 'g' }),
    (error) => error instanceof KnowledgePublicationError && error.code === 'area_not_found');
  assert.equal(existsSync(join(root, 'coord')), false);
});

test('publication resolving a different document path is refused without a private attempt', (t) => {
  const root = tmpRoot(t);
  const brief = '2026-12-22-0100-mismatch.md';
  writeFile(root, `coord/tasks/${brief}`, 'mismatch body\n');
  let recorded = false;
  const fake = {
    version: 1, status: 'published', partial: false, area: 'coord', id: 'x',
    document: {
      path: '.agents/coord/tasks/other.md', action: 'update', changed: true, published: true, revision: HASH,
    },
    navigation: {}, index: {}, git: {},
  };
  assert.throws(() => withTaskDeps({
    publishKnowledgeSave: () => fake,
    recordTaskAttempt: () => { recorded = true; return 'stored'; },
  }, () => publishTaskUpdate(root, OWNER_CTX, { address: 'coord', brief, goal: 'g' })),
  (error) => error instanceof TaskMemoryError && error.code === 'id_conflict'
    && error.message.includes('.agents/coord/tasks/other.md'));
  assert.equal(recorded, false);
});

test('command validates the address first and sends the resolved brief filename', () => {
  const events = [];
  const restore = setOutcomeObserver((event) => events.push(event));
  try {
    assert.throws(() => cmdTaskUpdate({
      parsedArgs: { _: ['update', '../bad', 'alpha'] }, root: 'ROOT', worktree: '/wt',
      readMeta: () => { throw new Error('readMeta must not run'); },
      resolveBrief: () => { throw new Error('resolveBrief must not run'); },
      publish: () => { throw new Error('publish must not run'); }, output: () => {},
    }), (error) => error instanceof EngineDie && error.code === 1
      && events.length === 1
      && events[0].document.reason_code === 'task_update_invalid_request'
      && events[0].document.safe_next_action === 'correct_request');
    const okResult = {
      version: 1, operation: 'task update', status: 'published', partial: false, area: 'coord',
      id: ID_A, privateState: 'stored',
      document: {
        path: '.agents/coord/tasks/2026-12-22-0100-alpha.md', action: 'update',
        changed: true, published: true, revision: HASH,
      },
      navigation: {
        path: '.agents/coord/index.md', action: 'none', changed: false,
        published: false, revision: null, error: null,
      },
      index: { status: 'unchanged', revision: HASH, snapshotRevision: null, changes: [], error: null },
      git: { policy: 'off', status: 'skipped', reason: null, committed: [] },
    };
    for (const reference of ['alpha', 'tasks/2026-12-22-0100-alpha.md', '2026-12-22-0100-alpha.md']) {
      events.length = 0;
      const calls = [];
      cmdTaskUpdate({
        parsedArgs: { _: ['update', 'coord', reference] }, root: 'ROOT',
        caller: { agent: null, via: 'owner' }, worktree: '/wt', readMeta: () => ({}),
        resolveBrief: (address, raw) => {
          assert.equal(address, 'coord');
          assert.equal(raw, reference);
          return '2026-12-22-0100-alpha.md';
        },
        publish: (...args) => { calls.push(args); return okResult; }, output: () => {},
      });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0][1], { owner: 'owner', agent: null, worktree: '/wt' });
      assert.equal(calls[0][2].brief, '2026-12-22-0100-alpha.md');
    }
  } finally { restore(); }
});

test('task update refuses linked passport paths before reading metadata', (t) => {
  const root = tmpRoot(t);
  writeFile(root, '_meta/coord/passport.json', '{}');
  const real = snapshotFsDeps.lstatSync;
  for (const path of [join(root, '_meta'), join(root, '_meta', 'coord', 'passport.json')]) {
    assert.throws(() => withFsOverrides({
      lstatSync: (p) => p === path ? { isSymbolicLink: () => true } : real(p),
    }, () => cmdTaskUpdate({
      root, parsedArgs: { _: ['update', 'coord', 'alpha'], goal: 'ship' }, caller: { agent: null },
      readMeta: () => assert.fail('unsafe passport read'),
    })), (error) => error instanceof EngineDie && error.message.includes('unsafe_path'));
  }
});

test('default brief resolution walks the root chain without following links and refuses symlinks', (t) => {
  const root = tmpRoot(t);
  const address = 'task-memory-no-such-node';
  const deps = {
    parsedArgs: { _: ['update', address, 'zzzz-no-such-brief'] }, root,
    worktree: '/w', caller: { agent: null, via: 'owner' }, readMeta: () => ({}),
    publish: () => { throw new Error('publish must not run'); }, output: () => {},
  };
  assert.throws(() => cmdTaskUpdate(deps), (error) => error instanceof EngineDie && error.code === 2);
  areaDir(root, address);
  assert.throws(() => cmdTaskUpdate(deps), (error) => error instanceof EngineDie && error.code === 2);
  writeFile(root, `${address}/tasks/seed.md`, 'seed');
  assert.throws(() => cmdTaskUpdate(deps), (error) => error instanceof EngineDie && error.code === 2);
  writeFile(root, `${address}/tasks/done/seed.md`, 'seed');
  assert.throws(() => cmdTaskUpdate(deps), (error) => error instanceof EngineDie && error.code === 2);
  const donePath = normalizePath(join(resolve(root), ...address.split('/'), 'tasks', 'done'));
  const fakeLink = { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
  const realLstat = snapshotFsDeps.lstatSync;
  assert.throws(() => withFsOverrides({
    lstatSync: (path) => (normalizePath(path) === donePath ? fakeLink : realLstat(path)),
  }, () => cmdTaskUpdate(deps)),
  (error) => error instanceof EngineDie && error.code === 1
    && error.message.includes('unsafe_path'));
});
