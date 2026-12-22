// #94 (§13): the `recovery` CLI entry points, their machine outcomes, the safe json-v2
// projection and the dispatcher wiring.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmdRecovery, RECOVERY_USAGE } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/command.js';
import { projectRecoveryResult } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/recovery/projection.js';
import { taskMemoryDeps } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/service.js';
import { TaskMutexBusy } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks.js';
import { setOutcomeObserver, observeOutcome } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';
import { dispatchOutputFormat } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/json-v2.js';
import { COMMAND_FLAGS, EngineDie, reachOf } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { dispatchCommand } from '../../../../../../../../../../skills/agent-new/assets/commands/dispatch.js';
import { areaDir, tmpRoot, writeFile } from '../../../../../../process/knowledge-publication/fixtures.js';

const BRIEF = '2026-12-22-0100-alpha.md';
const OWNER = { agent: null, via: 'owner' };
const ID = 'doc-11111111-1111-4111-8111-111111111111';

function setup(t) {
  const root = tmpRoot(t);
  areaDir(root, 'coord');
  writeFile(root, `coord/tasks/${BRIEF}`, 'brief\n');
  return root;
}
function run(root, operands, { flags = {}, ...deps } = {}) {
  const events = [];
  const lines = [];
  const restore = setOutcomeObserver((event) => events.push(event));
  let value; let error = null;
  try {
    value = cmdRecovery({
      parsedArgs: { _: operands, ...flags }, root, worktree: root, caller: OWNER, readMeta: () => null,
      resolveBrief: () => BRIEF, output: (line) => lines.push(line), ...deps,
    });
  } catch (caught) { error = caught; } finally { restore(); }
  return { value, error, text: lines.join('\n'), machine: events[0]?.document };
}
function refused(result, code, exit, next) {
  assert.ok(result.error instanceof EngineDie, `expected a refusal, got ${result.error}`);
  assert.equal(result.error.code, exit);
  assert.equal(result.machine.outcome, 'pre_call_refusal');
  assert.match(result.machine.reason_code, new RegExp(`_${code}$`));
  if (next) assert.equal(result.machine.safe_next_action, next);
}
const tokenOf = (result) => /^ {2}claim: (\S+)$/m.exec(result.text)[1];

test('usage, format and target refusals', (t) => {
  const root = setup(t);
  for (const operands of [[], ['bogus', 'coord'], ['show'], ['show', 'coord', 'x'], ['claim', 'a', 'b', 'c']]) {
    const result = run(root, operands);
    refused(result, 'invalid_request', 1, 'correct_request');
    assert.equal(result.error.message, RECOVERY_USAGE);
  }
  refused(run(root, undefined), 'invalid_request', 1);
  refused(run(root, ['claim', 'coord'], { flags: { 'output-format': 'json-v2' } }), 'text_only', 1, 'correct_request');
  refused(run(root, ['show', 'nobody']), 'agent_not_found', 3, 'correct_request');
  refused(run(root, ['show', 'coord/../x']), 'invalid_request', 1);
  assert.throws(() => cmdRecovery({
    parsedArgs: { _: ['show', 'coord'] }, root, readMeta: () => { throw new Error('bug'); },
  }), /bug/);
});

test('show reads without taking control; claim, takeover and release move it', (t) => {
  const root = setup(t);
  const shown = run(root, ['show', 'coord']);
  assert.equal(shown.error, null);
  assert.equal(shown.value.operation, 'recovery show');
  assert.match(shown.text, /^Recovery: coord \(read-only; control not taken\)/);
  assert.equal(shown.machine.reason_code, 'recovery_show_reported');
  assert.deepEqual(shown.machine.ids, { address: 'coord' });
  assert.equal(shown.value.claims.length, 0);

  const first = run(root, ['claim', 'coord']);
  assert.equal(first.error, null);
  assert.equal(first.machine.reason_code, 'recovery_claim_claimed');
  assert.equal('result' in first.machine, false);
  assert.match(first.text, /target=checkpoint, epoch=1, attempt=epoch-1/);
  assert.match(first.text, /previous: none/);
  assert.match(first.text, /Do NOT repeat/);

  refused(run(root, ['claim', 'coord']), 'claim_held', 7, 'inspect_state_no_retry');
  refused(run(root, ['claim', 'coord'], { flags: { 'take-over': '9' } }), 'claim_conflict', 7);
  refused(run(root, ['claim', 'coord'], { flags: { 'take-over': 'x' } }), 'invalid_request', 1);
  refused(run(root, ['claim', 'coord'], { flags: { 'take-over': true } }), 'invalid_request', 1);
  refused(run(root, ['claim', 'coord'], { flags: { attempt: 'BAD ID' } }), 'invalid_request', 1);
  const second = run(root, ['claim', 'coord'], { flags: { 'take-over': '1', attempt: 'run-2' } });
  assert.match(second.text, /previous: held by the tree owner at epoch 1/);
  assert.match(second.text, /attempt=run-2/);

  refused(run(root, ['release', 'coord']), 'claim_required', 1, 'correct_request');
  refused(run(root, ['release', 'coord'], { flags: { claim: tokenOf(first) } }), 'claim_superseded', 1, 'inspect_state_no_retry');
  const released = run(root, ['release', 'coord'], { flags: { claim: tokenOf(second) } });
  assert.deepEqual(released.value, { version: 1, operation: 'recovery release', address: 'coord', target: 'checkpoint', epoch: 2 });
  assert.match(released.text, /stays fenced/);
});

test('brief references, authority and a busy mutex', (t) => {
  const root = setup(t);
  const claimed = run(root, ['claim', 'coord', 'alpha']);
  assert.match(claimed.text, new RegExp(`target=${BRIEF}`));
  const missing = { resolveBrief: () => { throw new EngineDie('no open brief', 2); } };
  refused(run(root, ['claim', 'coord', 'gone'], missing), 'task_not_found', 2, 'correct_request');
  refused(run(root, ['release', 'coord', 'gone'], missing), 'task_not_found', 2);
  const released = run(root, ['release', 'coord', `tasks/${BRIEF}`], { ...missing, flags: { claim: tokenOf(claimed) } });
  assert.equal(released.value.target, BRIEF, 'a closed brief is released by its filename');
  assert.throws(() => cmdRecovery({
    parsedArgs: { _: ['claim', 'coord', 'x'] }, root, caller: OWNER, readMeta: () => null,
    resolveBrief: () => { throw new EngineDie('unsafe', 1); },
  }), /unsafe/);
  refused(run(root, ['claim', 'coord'], { caller: { agent: 'other', via: 'env' } }), 'forbidden', 1);
  const saved = taskMemoryDeps.withTaskMutex;
  taskMemoryDeps.withTaskMutex = () => { throw new TaskMutexBusy('busy'); };
  try { refused(run(root, ['claim', 'coord']), 'mutex_busy', 7, 'retry_from_start'); }
  finally { taskMemoryDeps.withTaskMutex = saved; }
});

const FULL = {
  version: 1, operation: 'recovery show', address: 'coord', local_state: 'available', history: 'available',
  published: {
    checkpoint: { path: 'coord/checkpoint.md', id: ID, links: [ID, '/private/x'], fields: { goal: 'PROSE' }, error: null },
    tasks: [
      { brief: BRIEF, path: `coord/tasks/${BRIEF}`, id: null, links: [], fields: { status: 'blocked', goal: 'PROSE' }, error: null },
      { brief: 'b.md', path: '/abs/b.md', id: 'bad', links: [], fields: {}, error: 'ambiguous_markup' },
    ],
    tasksTotal: 2,
    decisions: ['why.md'], notes: ['git/shared.md', '../x.md', ...Array.from({ length: 45 }, (_, i) => `n${i}.md`)], notesCut: true,
  },
  claims: [{ target: 'checkpoint', epoch: 2, active: true, agent: 'secret-holder' }, { target: '../x', epoch: 1 }],
  attempts: [{ target: BRIEF, count: 1, executor: 'PRIVATE', worktree: { relation: 'current' } }, { target: 'no' }],
  git: {
    available: true, branch: 'main', head: 'abc', dirty: 1,
    documents: [{ path: 'coord/checkpoint.md', committed: { commit: 'abc' }, modified: false, commitsSince: 2 }, { path: '/abs.md' }],
  },
  executors: {
    status: 'active',
    sessions: [{ address: 'coord', name: 'main', backend: 'claude', state: 'open', call: 'live' }, { address: '../x', name: 'n' }],
    runs: [{ run_id: '1-1', address: 'coord', state: 'lost' }, { run_id: 'x', address: 'coord' }],
  },
  safe_next_action: 'inspect_state_no_retry',
};

test('json-v2 projection keeps facts and drops prose, holders, attempts detail and unsafe values', () => {
  const projected = projectRecoveryResult('recovery show', FULL);
  const text = JSON.stringify(projected);
  for (const secret of ['PROSE', 'secret-holder', 'PRIVATE', '/private/x', '/abs', '../x.md']) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(projected.claims, [{ target: 'checkpoint', epoch: 2, active: true }]);
  assert.deepEqual(projected.attempts, [{ target: BRIEF, count: 1 }]);
  assert.deepEqual(projected.checkpoint, { path: 'coord/checkpoint.md', id: ID, links: [ID], error: null });
  assert.equal(projected.tasks[0].status, 'blocked');
  assert.equal(projected.tasks[1].path, null);
  assert.deepEqual(projected.decisions, { total: 1, paths: ['decisions/why.md'], more_in_subfolders: false });
  assert.equal(projected.notes.total, 47);
  assert.equal(projected.notes.paths.length, 40);
  assert.equal(projected.notes.paths[0], 'notes/git/shared.md');
  assert.equal(projected.notes.more_in_subfolders, true);
  assert.equal(projected.git.documents.length, 1);
  assert.equal(projected.executors.sessions.length, 1);
  assert.equal(projected.executors.runs.length, 1);
  assert.equal(projected.next_action, 'inspect_state_no_retry');
  const bare = projectRecoveryResult('recovery show', {
    ...FULL, local_state: 'odd', published: { checkpoint: null, tasks: [], tasksTotal: -1 }, git: { available: false },
  });
  assert.equal(bare.local_state, 'unknown');
  assert.equal(bare.checkpoint, null);
  assert.equal(bare.tasks_total, null);
  assert.deepEqual(bare.notes, { total: 0, paths: [], more_in_subfolders: false });
  assert.deepEqual(bare.git, { available: false });
  const release = { version: 1, operation: 'recovery release', address: 'coord', target: BRIEF, epoch: 3 };
  assert.deepEqual(projectRecoveryResult('recovery release', release), release);
  assert.equal(projectRecoveryResult('recovery release', { ...release, target: '../x' }), undefined);
  assert.equal(projectRecoveryResult('recovery claim', release), undefined);
  assert.equal(projectRecoveryResult('recovery show', release), undefined);
  assert.equal(projectRecoveryResult('recovery show', null), undefined);
});

test('the json-v2 envelope carries the projected report', () => {
  const original = [console.log, console.error];
  let stdout = '';
  console.log = (line) => { stdout += line; };
  try {
    dispatchOutputFormat({
      format: 'json-v2', commandName: 'recovery', subName: 'show', parsedArgs: { _: ['show', 'coord'] },
      argv: [], deps: {}, checkTreeFormat: () => {}, refuseWakeOnOldTree: () => {},
      dispatchCommand: () => {
        observeOutcome({ type: 'machine_outcome', document: {
          outcome: 'success', reason_code: 'recovery_show_reported', exit_code: 0, work_started: false,
          partial: false, paid_stage: 'not_started', ids: { address: 'coord' }, safe_next_action: 'none',
        } });
        return FULL;
      },
    });
  } finally { [console.log, console.error] = original; }
  const document = JSON.parse(stdout);
  assert.equal(document.command, 'recovery show');
  assert.equal(document.result.address, 'coord');
  assert.ok(!stdout.includes('PROSE'));
});

test('dispatcher, reach and flag tables', () => {
  const calls = [];
  const parsedArgs = { _: ['show', 'coord'] };
  dispatchCommand('recovery', 'show', parsedArgs, {
    validate: () => {}, caller: OWNER, deps: { cmdRecovery: (deps) => calls.push(deps) },
  });
  assert.deepEqual(calls, [{ parsedArgs, caller: OWNER }]);
  assert.deepEqual(reachOf('recovery', 'claim', { _: ['claim', 'coord'] }),
    { verb: 'recovery claim', address: 'coord', mode: 'own', required: true });
  assert.equal(reachOf('recovery', 'release', { _: ['release'] }).address, null);
  assert.equal(reachOf('recovery', 'bogus', { _: ['bogus'] }), null);
  assert.deepEqual(COMMAND_FLAGS.recovery, { show: [], claim: ['attempt', 'take-over'], release: ['claim'] });
  assert.throws(() => dispatchCommand('recovery', 'show', { _: ['show', 'other'] }, {
    validate: () => {}, caller: { agent: 'coord', via: 'env' }, deps: { cmdRecovery: () => {} },
  }), (error) => error instanceof EngineDie && /outside your reach/.test(error.message));
});
