// Unit tests for skills/agent-new/assets/lib/work/tasks/recovery/private-state.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { privateStateDeps, recordTaskAttempt, recordCheckpointAttempt } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/private-state.js';
import { TaskMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';

const ID = 'task-1';
const ID2 = 'checkpoint-1';

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'private-state-'));
  t.after(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows EBUSY */ } });
  return root;
}

const statePath = (root) => join(root, '_meta', 'coord', 'task-memory.json');

function readState(root) { return JSON.parse(readFileSync(statePath(root), 'utf8')); }

test('recordTaskAttempt stores a fresh attempt', (t) => {
  const root = makeRoot(t);
  const result = recordTaskAttempt(root, 'coord', {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  });
  assert.equal(result, 'stored');
  assert.equal(existsSync(statePath(root)), true);
  const state = readState(root);
  assert.equal(state.version, 1);
  assert.equal(state.tasks[ID].brief, 'b.md');
  assert.deepEqual(state.tasks[ID].attempts.main, {
    executor: 'owner', worktree: '/tmp/wt', at: '2026-12-22T01:00:00.000Z',
  });
});

test('recordTaskAttempt unchanged when identical and changed:false', (t) => {
  const root = makeRoot(t);
  const input = {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  };
  assert.equal(recordTaskAttempt(root, 'coord', input), 'stored');
  const bytes = readFileSync(statePath(root));
  const same = { ...input, changed: false };
  assert.equal(recordTaskAttempt(root, 'coord', same), 'unchanged');
  assert.deepEqual(readFileSync(statePath(root)), bytes);
});

test('recordTaskAttempt re-stores when changed with new at (expectedRevision hash path)', (t) => {
  const root = makeRoot(t);
  const input = {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  };
  assert.equal(recordTaskAttempt(root, 'coord', input), 'stored');
  assert.equal(recordTaskAttempt(root, 'coord', { ...input, at: '2026-12-22T01:01:00.000Z' }), 'stored');
  assert.equal(readState(root).tasks[ID].attempts.main.at, '2026-12-22T01:01:00.000Z');
});

test('recordTaskAttempt adds and keeps a second attempt id', (t) => {
  const root = makeRoot(t);
  assert.equal(recordTaskAttempt(root, 'coord', {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  }), 'stored');
  const runner2 = {
    taskId: ID, brief: 'b.md', attempt: 'runner-2', executor: 'worker',
    worktree: '/tmp/wt2', changed: false, at: '2026-12-22T01:02:00.000Z',
  };
  assert.equal(recordTaskAttempt(root, 'coord', runner2), 'stored');
  const attempts = readState(root).tasks[ID].attempts;
  assert.ok(attempts.main);
  assert.ok(attempts['runner-2']);
  assert.equal(recordTaskAttempt(root, 'coord', runner2), 'unchanged');
});

test('recordCheckpointAttempt stores, repeats unchanged, then re-stores on change', (t) => {
  const root = makeRoot(t);
  const input = {
    checkpointId: ID2, area: 'coord', attempt: 'main', executor: 'coord',
    worktree: '/tmp/wt2', changed: true, at: '2026-12-22T02:00:00.000Z',
  };
  assert.equal(recordCheckpointAttempt(root, 'coord', input), 'stored');
  let state = readState(root);
  assert.equal(state.checkpoints[ID2].area, 'coord');
  assert.deepEqual(state.checkpoints[ID2].attempts.main, {
    executor: 'coord', worktree: '/tmp/wt2', at: '2026-12-22T02:00:00.000Z',
  });
  assert.equal(recordCheckpointAttempt(root, 'coord', { ...input, changed: false }), 'unchanged');
  assert.equal(recordCheckpointAttempt(root, 'coord', {
    ...input, changed: true, at: '2026-12-22T02:01:00.000Z',
  }), 'stored');
  state = readState(root);
  assert.equal(state.checkpoints[ID2].attempts.main.at, '2026-12-22T02:01:00.000Z');
});

test('malformed nested entries are reset', (t) => {
  const root = makeRoot(t);
  mkdirSync(join(root, '_meta', 'coord'), { recursive: true });
  writeFileSync(statePath(root), JSON.stringify({
    version: 1,
    tasks: { [ID]: 'bad' },
    checkpoints: { [ID2]: { attempts: null } },
  }));
  assert.equal(recordTaskAttempt(root, 'coord', {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  }), 'stored');
  assert.equal(typeof readState(root).tasks[ID], 'object');
  assert.equal(recordCheckpointAttempt(root, 'coord', {
    checkpointId: ID2, area: 'coord', attempt: 'main', executor: 'coord',
    worktree: '/tmp/wt2', changed: true, at: '2026-12-22T02:00:00.000Z',
  }), 'stored');
  assert.equal(typeof readState(root).checkpoints[ID2], 'object');
});

test('invalid JSON state throws private_state_invalid with cause', (t) => {
  const root = makeRoot(t);
  mkdirSync(join(root, '_meta', 'coord'), { recursive: true });
  writeFileSync(statePath(root), '{bad');
  assert.throws(() => recordTaskAttempt(root, 'coord', {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  }), (error) => {
    assert.ok(error instanceof TaskMemoryError);
    assert.equal(error.code, 'private_state_invalid');
    assert.ok(error.cause !== undefined);
    return true;
  });
});

test('invalid shape state throws private_state_invalid', (t) => {
  const root = makeRoot(t);
  mkdirSync(join(root, '_meta', 'coord'), { recursive: true });
  writeFileSync(statePath(root), JSON.stringify({ version: 2, tasks: {}, checkpoints: {} }));
  assert.throws(() => recordTaskAttempt(root, 'coord', {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  }), (error) => error instanceof TaskMemoryError && error.code === 'private_state_invalid');
});

test('unreadable state via readTextFile seam throws private_state_invalid with cause', (t) => {
  const root = makeRoot(t);
  const original = privateStateDeps.readTextFile;
  privateStateDeps.readTextFile = () => { throw new Error('read boom'); };
  try {
    assert.throws(() => recordTaskAttempt(root, 'coord', {
      taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
      worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
    }), (error) => {
      assert.ok(error instanceof TaskMemoryError);
      assert.equal(error.code, 'private_state_invalid');
      assert.ok(error.cause !== undefined);
      return true;
    });
  } finally {
    privateStateDeps.readTextFile = original;
  }
});

test('write failure via publishTextFile seam propagates', (t) => {
  const root = makeRoot(t);
  const original = privateStateDeps.publishTextFile;
  privateStateDeps.publishTextFile = () => { throw new Error('write boom'); };
  try {
    assert.throws(() => recordTaskAttempt(root, 'coord', {
      taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
      worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
    }), (error) => error.message === 'write boom');
  } finally {
    privateStateDeps.publishTextFile = original;
  }
});

test('nested address creates nested _meta directories', (t) => {
  const root = makeRoot(t);
  assert.equal(recordTaskAttempt(root, 'coord/worker', {
    taskId: ID, brief: 'b.md', attempt: 'main', executor: 'owner',
    worktree: '/tmp/wt', changed: true, at: '2026-12-22T01:00:00.000Z',
  }), 'stored');
  assert.equal(existsSync(join(root, '_meta', 'coord', 'worker', 'task-memory.json')), true);
});
