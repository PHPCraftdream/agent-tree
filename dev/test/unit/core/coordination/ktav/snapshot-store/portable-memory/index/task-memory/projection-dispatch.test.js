// #93: unit coverage of the safe json-v2 projection for task-memory results
// (projection.js) and its wiring through the json-v2 envelope, the dispatcher
// (dispatch.js), the caller reach table (caller.js) and the flag tables (args.js).
import test from 'node:test';
import assert from 'node:assert/strict';

const UP = '../../../../../../../../../../skills/agent-new/assets/';
const { projectTaskMemoryResult } = await import(`${UP}lib/work/tasks/projection.js`);
const { dispatchOutputFormat } = await import(`${UP}lib/foundation/backend-call/json-v2.js`);
const { observeOutcome } = await import(`${UP}lib/foundation/backend-call/outcome.js`);
const { EngineDie, COMMAND_FLAGS, parseArgs } = await import(`${UP}lib/foundation/state.js`);
const { dispatchCommand, defaultDispatchDeps, validateCommandFlags }
  = await import(`${UP}commands/dispatch.js`);
const { reachOf, ownerOnlyName } = await import(`${UP}lib/foundation/state/caller.js`);

const ID = 'doc-11111111-1111-4111-8111-111111111111';
const HASH = 'a'.repeat(64);

function okResult(operation) {
  return {
    version: 1,
    operation,
    status: 'published',
    partial: false,
    area: 'coord',
    id: ID,
    privateState: 'stored',
    document: { path: '.agents/coord/tasks/a.md', action: 'update', changed: true, published: true, revision: HASH },
    navigation: { path: '.agents/coord/index.md', action: 'update', changed: false, published: true, revision: HASH, error: null },
    index: { status: 'synced', revision: HASH, snapshotRevision: HASH, changes: [], error: null },
    git: { policy: 'off', status: 'skipped', reason: null, committed: [] },
  };
}

function expectedProjection(operation, overrides = {}) {
  return {
    version: 1,
    operation,
    status: 'published',
    partial: false,
    area: 'coord',
    id: ID,
    document: { path: '.agents/coord/tasks/a.md', action: 'update', changed: true, published: true, revision: HASH },
    navigation: { path: '.agents/coord/index.md', action: 'update', changed: false, published: true, revision: HASH, error: null },
    index: { status: 'synced', revision: HASH, snapshotRevision: HASH, changes: [], error: null },
    git: { policy: 'off', status: 'skipped', reason: null, committed: [] },
    ...overrides,
  };
}

// --- projectTaskMemoryResult -------------------------------------------------

test('projectTaskMemoryResult returns undefined for non-task-memory commands', () => {
  assert.equal(projectTaskMemoryResult('knowledge save', okResult('task update')), undefined);
});

test('projectTaskMemoryResult returns undefined for null/array/primitive results', () => {
  assert.equal(projectTaskMemoryResult('task update', null), undefined);
  assert.equal(projectTaskMemoryResult('task update', []), undefined);
  assert.equal(projectTaskMemoryResult('task update', 'x'), undefined);
});

test('projectTaskMemoryResult returns undefined on operation mismatch', () => {
  assert.equal(projectTaskMemoryResult('task update', { ...okResult('task update'), operation: 'save' }), undefined);
});

test('projectTaskMemoryResult returns undefined when the inner projection is malformed', () => {
  assert.equal(projectTaskMemoryResult('task update', { ...okResult('task update'), version: 2 }), undefined,
    'a non-1 version fails the #91 allowlist');
  assert.equal(projectTaskMemoryResult('task update', { ...okResult('task update'), area: '../bad' }), undefined,
    'an unsafe area fails the #91 allowlist');
});

test('projectTaskMemoryResult projects a valid task update result', () => {
  const projected = projectTaskMemoryResult('task update', okResult('task update'));
  assert.deepEqual(projected, expectedProjection('task update'));
  assert.equal(projected.operation, 'task update', 'the public operation token is restored');
  assert.equal('privateState' in projected, false, 'private fields never leak');
  assert.equal('key' in projected, false);
  assert.deepEqual(projected.document.error, undefined);
});

test('projectTaskMemoryResult projects a valid checkpoint save result', () => {
  const projected = projectTaskMemoryResult('checkpoint save', okResult('checkpoint save'));
  assert.deepEqual(projected, expectedProjection('checkpoint save'));
  assert.equal(projected.operation, 'checkpoint save');
});

// --- json-v2 envelopes -------------------------------------------------------

function runEnvelope({ parsedArgs, impl, commandName = 'task', subName = undefined }) {
  const originalLog = console.log;
  const originalError = console.error;
  let stdout = '';
  let threw = null;
  try {
    console.log = (line) => { stdout += `${line}\n`; };
    console.error = () => {};
    try {
      dispatchOutputFormat({
        format: 'json-v2', commandName, subName, parsedArgs,
        argv: ['node', 'agent-tree.js'], deps: {}, dispatchCommand: impl,
        checkTreeFormat: () => {}, refuseWakeOnOldTree: () => {},
      });
    } catch (error) {
      threw = error;
    }
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { document: JSON.parse(stdout), stdout, threw };
}

test('envelope: task update success carries the projected task-memory result', () => {
  const machine = {
    outcome: 'success', reason_code: 'task_update_published', exit_code: 0, work_started: false,
    partial: false, paid_stage: 'not_started', ids: { address: 'coord' }, safe_next_action: 'none',
  };
  const { document, threw } = runEnvelope({
    parsedArgs: { _: ['update', 'coord', 'alpha.md'] },
    impl: () => {
      observeOutcome({ type: 'machine_outcome', document: machine });
      return okResult('task update');
    },
  });
  assert.equal(threw, null);
  assert.equal(document.schema, 2);
  assert.equal(document.command, 'task update');
  assert.equal(document.outcome, 'success');
  assert.deepEqual(document.ids, { address: 'coord' });
  assert.deepEqual(document.result, expectedProjection('task update'),
    'the task update result rides through the task-memory projection');
});

test('envelope: checkpoint save success carries the projected checkpoint result', () => {
  const machine = {
    outcome: 'success', reason_code: 'checkpoint_save_published', exit_code: 0, work_started: false,
    partial: false, paid_stage: 'not_started', ids: {}, safe_next_action: 'none',
  };
  const { document, threw } = runEnvelope({
    commandName: 'checkpoint', subName: 'save',
    parsedArgs: { _: ['save'], area: 'coord' },
    impl: () => {
      observeOutcome({ type: 'machine_outcome', document: machine });
      return okResult('checkpoint save');
    },
  });
  assert.equal(threw, null);
  assert.equal(document.command, 'checkpoint save');
  assert.deepEqual(document.ids, {}, 'checkpoint save names no address id');
  assert.equal(document.result.operation, 'checkpoint save');
});

test('envelope: partial task update death carries the projected partial result', () => {
  const partialResult = { ...okResult('task update'), status: 'partial', partial: true, privateState: 'failed' };
  const machine = {
    outcome: 'partial', reason_code: 'task_update_partial', exit_code: 1, work_started: false,
    partial: true, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_partial_result_no_automatic_retry', result: partialResult,
  };
  const { document, threw } = runEnvelope({
    parsedArgs: { _: ['update', 'coord', 'alpha.md'] },
    impl: () => {
      observeOutcome({ type: 'machine_outcome', document: machine });
      throw new EngineDie('', 1);
    },
  });
  assert.equal(document.schema, 2);
  assert.equal(document.outcome, 'partial');
  assert.equal(document.exit_code, 1);
  assert.equal(document.reason_code, 'task_update_partial');
  assert.deepEqual(document.result, expectedProjection('task update', { status: 'partial', partial: true }),
    'the partial result is projected with the public operation restored');
  assert.ok(threw instanceof EngineDie);
  assert.equal(threw.code, 1);
});

// --- dispatch wiring ---------------------------------------------------------

test('dispatchCommand routes task update / resolve / checkpoint save to the right dep', () => {
  const calls = [];
  const taskUpdate = (...a) => calls.push(['taskUpdate', ...a]);
  const checkpoint = (...a) => calls.push(['checkpoint', ...a]);
  const task = (...a) => calls.push(['task', ...a]);
  const deps = { cmdTaskUpdate: taskUpdate, cmdCheckpointSave: checkpoint, cmdTask: task };
  const parsedArgs = { _: ['update', 'coord', 'alpha.md'] };
  const caller = { agent: null, via: 'owner' };
  dispatchCommand('task', 'update', parsedArgs, { validate: () => {}, caller, deps });
  assert.deepEqual(calls, [['taskUpdate', { parsedArgs, caller }]],
    'the update verb dispatches exactly one cmdTaskUpdate call with the same objects');
  calls.length = 0;
  dispatchCommand('task', undefined, { _: ['resolve', 'coord', 'x'] }, { validate: () => {}, caller, deps });
  assert.deepEqual(calls, [['task']]);
  calls.length = 0;
  const saveArgs = { _: ['save'], area: 'coord' };
  dispatchCommand('checkpoint', 'save', saveArgs, { validate: () => {}, caller, deps });
  assert.deepEqual(calls, [['checkpoint', { parsedArgs: saveArgs, caller }]]);
  calls.length = 0;
  dispatchCommand('task', 'update', { _: ['resolve'] }, { validate: () => {}, caller, deps });
  assert.deepEqual(calls, [['task']], 'a bare `task` without the update verb falls to the display command');
});

test('defaultDispatchDeps exposes the task-memory command implementations', () => {
  assert.equal(typeof defaultDispatchDeps.cmdTaskUpdate, 'function');
  assert.equal(typeof defaultDispatchDeps.cmdCheckpointSave, 'function');
});

test('dispatchCommand enforces reach for an agent caller (refuseOutOfReach path)', () => {
  const deps = { cmdTaskUpdate: () => 'ok', cmdCheckpointSave: () => 'ok', cmdTask: () => 'ok' };
  const inside = dispatchCommand('task', 'update', { _: ['update', 'coord', 'alpha.md'] },
    { validate: () => {}, caller: { agent: 'coord', via: 'cwd' }, deps });
  assert.equal(inside, 'ok', 'an update on the own node is in reach');
  assert.throws(() => dispatchCommand('task', 'update', { _: ['update', 'other', 'x.md'] },
    { validate: () => {}, caller: { agent: 'coord', via: 'cwd' }, deps }),
  (error) => error instanceof EngineDie && /outside your reach/.test(error.message),
  'an out-of-subtree address is refused');
});

// --- reachOf / ownerOnlyName -------------------------------------------------

test('reachOf reads the task update reach from the dispatcher parse', () => {
  assert.deepEqual(reachOf('task', 'update', { _: ['update', 'coord', 'alpha.md'] }),
    { verb: 'task update', address: 'coord', mode: 'own' });
  assert.deepEqual(reachOf('task', undefined, { _: ['update', 'coord', 'alpha.md'] }),
    { verb: 'task update', address: 'coord', mode: 'own' }, 'the shorthand form matches too');
  assert.deepEqual(reachOf('task', 'update', { _: ['update'] }),
    { verb: 'task update', address: null, mode: 'own' }, 'a missing address is null, not undefined');
});

test('ownerOnlyName leaves task update and checkpoint save open to agents', () => {
  assert.equal(ownerOnlyName('checkpoint', 'save', {}), null);
  assert.equal(ownerOnlyName('task', 'update', {}), null);
});

// --- validateCommandFlags / COMMAND_FLAGS ------------------------------------

test('validateCommandFlags reports the task update scope and own flags', () => {
  assert.deepEqual(validateCommandFlags('task', 'update', { _: ['update'], goal: 'g' }),
    { scope: 'task update', ownFlags: ['goal', 'criteria', 'depends-on', 'status', 'next-step', 'links', 'attempt', 'claim'] });
});

test('validateCommandFlags reports the checkpoint save scope and own flags', () => {
  assert.deepEqual(validateCommandFlags('checkpoint', 'save', { _: ['save'], area: 'coord', goal: 'g' }),
    { scope: 'checkpoint save', ownFlags: ['area', 'goal', 'done', 'decisions', 'blockers', 'verification', 'next-step', 'links', 'attempt', 'claim'] });
});

test('validateCommandFlags refuses unknown flags for task update and checkpoint save', () => {
  assert.throws(() => validateCommandFlags('task', 'update', { _: ['update'], path: 'x' }),
    EngineDie, /Unknown flag --path/);
  assert.throws(() => validateCommandFlags('checkpoint', 'save', { _: ['save'], id: 'x' }),
    EngineDie, /Unknown flag --id/);
});

test('COMMAND_FLAGS lists the exact task update and checkpoint save flag tables', () => {
  assert.deepEqual(COMMAND_FLAGS.task.update,
    ['goal', 'criteria', 'depends-on', 'status', 'next-step', 'links', 'attempt', 'claim']);
  assert.deepEqual(COMMAND_FLAGS.checkpoint.save,
    ['area', 'goal', 'done', 'decisions', 'blockers', 'verification', 'next-step', 'links', 'attempt', 'claim']);
});

test('state.js exports the parse surface the dispatcher relies on', () => {
  assert.equal(typeof parseArgs, 'function');
  assert.equal(typeof EngineDie, 'function');
});
