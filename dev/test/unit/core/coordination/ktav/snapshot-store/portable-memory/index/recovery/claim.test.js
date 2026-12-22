// #94 (§13): attempt ownership — issue, compare-and-swap takeover, release, authority,
// version 1 private state compatibility and fencing of task update / checkpoint save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAttemptOwnership, assertClaimAuthority, claimKey, holderName, releaseClaim, takeClaim,
} from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/claim.js';
import { recordTaskAttempt } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/private-state.js';
import { TaskMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';
import { publishCheckpointSave, publishTaskUpdate } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/service.js';
import {
  areaDir, readFile, tmpRoot, withServiceDeps, writeFile,
} from '../../../../../../process/knowledge-publication/fixtures.js';

const OWNER = { agent: null };
const CTX = { owner: 'owner', agent: null, worktree: '/wt' };
const STATE = '_meta/coord/task-memory.json';
const BRIEF = '2026-12-22-0100-alpha.md';
const gitOff = (fn) => withServiceDeps(
  { publishGitChanges: () => ({ policy: 'off', status: 'skipped', reason: 'off', committed: [] }) }, fn,
);
const refuses = (fn, code, message) => assert.throws(fn, (error) => error instanceof TaskMemoryError
  && error.code === code && (!message || message.test(error.message)), code);
const take = (root, extra = {}) => takeClaim(root, { address: 'coord', brief: null, agent: null, worktree: '/wt', ...extra });
const owns = (root, claim, context = OWNER) => assertAttemptOwnership(root, { address: 'coord' }, context, claim);

function setup(t, area = 'coord') {
  const root = tmpRoot(t);
  areaDir(root, area);
  return root;
}

test('one claim holds a target; takeover is compare-and-swap and fences the former holder', (t) => {
  const root = setup(t);
  assert.deepEqual(owns(root, undefined), { claimed: false });
  refuses(() => owns(root, `1.${'a'.repeat(48)}`), 'claim_superseded', /no claim exists/);
  const first = take(root);
  assert.equal(first.epoch, 1);
  assert.equal(first.attempt, 'epoch-1');
  assert.equal(first.previous, null);
  assert.ok(!readFile(root, STATE).includes(first.token), 'only the hash is stored');
  assert.deepEqual(owns(root, first.token), { claimed: true, epoch: 1, attempt: 'epoch-1' });
  refuses(() => owns(root, undefined), 'claim_required', /held by the tree owner/);
  refuses(() => owns(root, 'not-a-token'), 'claim_mismatch');
  refuses(() => owns(root, `1.${'a'.repeat(48)}`), 'claim_mismatch');
  refuses(() => owns(root, first.token, { agent: 'coord' }), 'claim_mismatch');

  refuses(() => take(root), 'claim_held', /--take-over 1/);
  refuses(() => take(root, { takeOver: 5 }), 'claim_conflict');
  const second = take(root, { takeOver: 1 });
  assert.equal(second.epoch, 2);
  assert.deepEqual(second.previous, { agent: null, epoch: 1 });
  refuses(() => take(root, { takeOver: 1 }), 'claim_conflict'); // the second taker of one epoch loses
  refuses(() => owns(root, first.token), 'claim_superseded');

  const release = (claim) => releaseClaim(root, { address: 'coord', brief: null, agent: null, claim });
  refuses(() => release(undefined), 'claim_required');
  refuses(() => release(first.token), 'claim_superseded');
  assert.deepEqual(release(second.token), { epoch: 2 });
  refuses(() => owns(root, undefined), 'claim_required', /released/);
  refuses(() => owns(root, second.token), 'claim_superseded', /released/);
  const third = take(root, { attempt: 'run-7' });
  assert.equal(third.epoch, 3);
  assert.equal(third.attempt, 'run-7');
  assert.equal(third.previous, null);
});

test('authority: seniors may take over, juniors and outsiders may not', (t) => {
  assert.equal(claimKey(null), 'checkpoint');
  assert.equal(claimKey(BRIEF), `task:${BRIEF}`);
  assert.equal(holderName('a/b'), 'a/b');
  assertClaimAuthority(null, 'a', null);
  assertClaimAuthority('a', 'a', null);
  assertClaimAuthority('a', 'a/b', BRIEF);
  refuses(() => assertClaimAuthority('a', 'a/b', null), 'forbidden'); // another area's checkpoint
  refuses(() => assertClaimAuthority('x', 'a', BRIEF), 'forbidden');

  const root = setup(t, 'coord/kid');
  const claim = (agent, takeOver) => takeClaim(root, {
    address: 'coord/kid', brief: BRIEF, agent, takeOver, worktree: '/wt',
  });
  claim(null);
  refuses(() => claim('coord', 1), 'forbidden', /tree owner/);
  claim(null, 1);
  const released = setup(t, 'coord/kid');
  const junior = (agent, takeOver) => takeClaim(released, {
    address: 'coord/kid', brief: BRIEF, agent, takeOver, worktree: '/wt',
  });
  junior('coord/kid');
  assert.equal(junior('coord', 1).epoch, 2);
  refuses(() => junior('coord/kid', 2), 'forbidden', /coord/);
});

test('invalid context and damaged claim records fail closed', (t) => {
  const root = setup(t);
  refuses(() => owns(root, undefined, {}), 'invalid_context');
  refuses(() => owns(root, undefined, { agent: '' }), 'invalid_context');
  refuses(() => owns(root, undefined, null), 'invalid_context');
  const damaged = (claims) => writeFile(root, STATE, JSON.stringify({ version: 1, tasks: {}, checkpoints: {}, claims }));
  damaged({ checkpoint: { epoch: 0, active: true, agent: null, attempt: 'a' } });
  refuses(() => owns(root, undefined), 'private_state_invalid');
  damaged({ checkpoint: null });
  refuses(() => take(root), 'private_state_invalid');
  damaged([]);
  refuses(() => owns(root, undefined), 'private_state_invalid');
});

test('version 1 state written before claims is read and preserved', (t) => {
  const root = setup(t);
  const attempts = { main: { executor: 'owner', worktree: '/old', at: '2026-12-21T00:00:00.000Z' } };
  writeFile(root, STATE, `${JSON.stringify({ version: 1, tasks: { x: { brief: BRIEF, attempts } }, checkpoints: {} }, null, 2)}\n`);
  assert.deepEqual(owns(root, undefined), { claimed: false });
  take(root);
  recordTaskAttempt(root, 'coord', {
    taskId: 'x', brief: BRIEF, attempt: 'second', executor: 'owner', worktree: '/new', changed: true, at: '2026-12-22T00:00:00.000Z',
  });
  const state = JSON.parse(readFile(root, STATE));
  assert.equal(state.version, 1);
  assert.deepEqual(state.tasks.x.attempts.main, attempts.main);
  assert.ok(state.tasks.x.attempts.second);
  assert.equal(state.claims.checkpoint.epoch, 1, 'attempt records keep claims');
});

test('after a takeover the former leader cannot confirm a task result', (t) => {
  const root = setup(t);
  writeFile(root, `coord/tasks/${BRIEF}`, 'brief body\n');
  const update = (extra) => gitOff(() => publishTaskUpdate(root, CTX, { address: 'coord', brief: BRIEF, ...extra }));
  const claim = (takeOver) => takeClaim(root, { address: 'coord', brief: BRIEF, agent: null, takeOver, worktree: '/wt' });
  update({ goal: 'before any claim' });
  const former = claim();
  const before = readFile(root, `coord/tasks/${BRIEF}`);
  refuses(() => update({ status: 'review' }), 'claim_required');
  refuses(() => update({ status: 'review', claim: former.token, attempt: 'other' }), 'claim_mismatch', /epoch-1/);
  assert.equal(readFile(root, `coord/tasks/${BRIEF}`), before);
  update({ next_step: 'continue', claim: former.token });
  const current = claim(1);
  const handed = readFile(root, `coord/tasks/${BRIEF}`);
  refuses(() => update({ status: 'review', claim: former.token }), 'claim_superseded');
  assert.equal(readFile(root, `coord/tasks/${BRIEF}`), handed);
  assert.equal(update({ status: 'review', claim: current.token, attempt: 'epoch-2' }).status, 'published');
  const [task] = Object.values(JSON.parse(readFile(root, STATE)).tasks);
  assert.deepEqual(Object.keys(task.attempts).sort(), ['epoch-1', 'epoch-2', 'main']);
});

test('a claimed area checkpoint accepts only its holder', (t) => {
  const root = setup(t);
  const save = (extra) => gitOff(() => publishCheckpointSave(root, CTX, { area: 'coord', ...extra }));
  const holder = take(root);
  refuses(() => save({ goal: 'g' }), 'claim_required');
  assert.equal(save({ goal: 'g', claim: holder.token }).status, 'published');
  assert.ok(!readFile(root, 'coord/checkpoint.md').includes(holder.token), 'the claim is never published');
  refuses(() => save({ goal: 'h', claim: '' }), 'invalid_request');
});
