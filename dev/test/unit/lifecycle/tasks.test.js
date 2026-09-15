import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
const tasks = await import('../../../../skills/agent-new/assets/lib/work/tasks.js?tasks-unit');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js?tasks-state-unit');
const locks = await import('../../../../skills/agent-new/assets/lib/coordination/locks-core.js?tasks-locks-unit');

test('tasks write, list, resolve, and append a follow-up', () => {
  const address = `unit-tasks-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const rel = tasks.writeTaskBrief(address, 'refactor', '# Task\nDo it');
  assert.match(rel, /^tasks\/\d{4}-\d{2}-\d{2}-\d{4}-refactor\.md$/);
  assert.ok(tasks.openTaskFiles(address).includes(rel.slice('tasks/'.length)));
  assert.equal(tasks.resolveTaskFile(address, 'refactor'), rel.slice('tasks/'.length));
  const appended = tasks.appendTaskFollowup(address, rel.slice('tasks/'.length), 'done', 'because');
  assert.equal(appended.round, 1);
  assert.match(tasks.composeBrief(address, 'hello', {}), /hello/);
  assert.ok(state.tasksDir(address).includes('unit-tasks'));
});

test('tasks render variables and reject invalid variables', () => {
  assert.equal(tasks.renderPreamble('Hi {{name}}', { name: 'Ada' }), 'Hi Ada');
  assert.throws(() => tasks.renderPreamble('{{missing}}', {}), /missing/);
});

test('tasks cover preambles, collisions, done briefs, and ambiguous resolution', () => {
  const address = `unit-task-branches-${Date.now()}`;
  mkdirSync(state.cellDir(address), { recursive: true });
  writeFileSync(join(state.cellDir(address), 'preamble.md'), 'Rule {{owner}}');
  assert.match(tasks.composeBrief(address, 'body', { owner: 'router' }), /Rule router/);
  assert.throws(() => tasks.composeBrief(address, 'body', { wrong: 'x' }), /owner/);
  assert.throws(() => tasks.composeBrief(address, 'body', {}), /owner/);
  const first = tasks.writeTaskBrief(address, 'same', 'one');
  assert.throws(() => tasks.writeTaskBrief(address, 'same', 'two'), tasks.TaskBriefCollision);
  const doneDir = state.tasksDoneDir(address);
  mkdirSync(doneDir, { recursive: true });
  renameSync(join(state.tasksDir(address), first.slice('tasks/'.length)), join(doneDir, first.slice('tasks/'.length)));
  assert.equal(tasks.doneTaskFiles(address).length, 1);
  assert.equal(tasks.listTaskBriefs(address)[0].state, 'done');
  assert.throws(() => tasks.writeTaskBrief(address, 'same', 'again'), tasks.TaskBriefCollision);
  assert.throws(() => tasks.appendTaskFollowup(address, first.slice('tasks/'.length), 'late', ''), tasks.TaskBriefCollision);
  assert.throws(() => tasks.resolveTaskFile(address, first.slice('tasks/'.length)), /already-closed/);
  tasks.writeTaskBrief(address, 'xray', 'x');
  tasks.writeTaskBrief(address, 'xeno', 'x');
  assert.throws(() => tasks.resolveTaskFile(address, 'x'), /ambiguous/);
  assert.match(readFileSync(join(doneDir, first.slice('tasks/'.length)), 'utf8'), /one/);
});

test('tasks fail closed when the task mutex is busy', () => {
  try {
    tasks.setTaskDeps({ mutex: () => locks.MUTEX_TIMEOUT });
    assert.throws(() => tasks.withTaskMutex('busy-task', () => 'unreachable'), tasks.TaskMutexBusy);
  } finally {
    tasks.setTaskDeps();
  }
});

test('tasks reject unused variables, missing preambles, and vanished briefs', () => {
  assert.throws(() => tasks.renderPreamble('static', { extra: 'x' }), /preamble has no/);
  const address = `unit-task-missing-${Date.now()}`;
  assert.throws(() => tasks.composeBrief(address, 'body', { owner: 'router' }), /has no preamble/);
  assert.throws(() => tasks.appendTaskFollowup(address, 'gone.md', 'late', ''), /no longer exists/);
});
