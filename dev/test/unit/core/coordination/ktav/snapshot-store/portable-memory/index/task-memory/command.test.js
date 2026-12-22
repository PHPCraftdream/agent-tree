// Unit tests for lib/work/tasks/command.js — `task update` and `checkpoint save`
// CLI entry points: usage refusal, request building, publication delegation,
// domain refusals, partial output and schema-2 machine outcome documents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cmdTaskUpdate, cmdCheckpointSave, TASK_UPDATE_USAGE, CHECKPOINT_SAVE_USAGE } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/command.js';
import { TaskMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks/record.js';
import { TaskMutexBusy } from '../../../../../../../../../../skills/agent-new/assets/lib/work/tasks.js';
import { KnowledgePublicationError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js';
import { KnowledgeWriteError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/write.js';
import { PortableMemoryError } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js';
import { MarkdownDocumentError } from '../../../../../../../../../../skills/agent-new/assets/markdown/index.js';
import { MarkdownIndexError } from '../../../../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { EngineDie } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { setOutcomeObserver } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';

const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
const HASH = 'a'.repeat(64);

function capture(fn) {
  const events = [];
  const restore = setOutcomeObserver((e) => events.push(e));
  let value; let error = null;
  try { try { value = fn(); } catch (e) { error = e; } } finally { restore(); }
  return { value, error, events };
}
function machineOf(captured) {
  assert.equal(captured.events.length, 1);
  assert.equal(captured.events[0].type, 'machine_outcome');
  return captured.events[0].document;
}
function okResult(operation = 'task update', overrides = {}) {
  return {
    version: 1, operation, status: 'published', partial: false, area: 'coord', id: ID_A, privateState: 'stored',
    document: { path: '.agents/coord/tasks/a.md', action: 'update', changed: true, published: true, revision: HASH },
    navigation: { path: '.agents/coord/index.md', action: 'create', changed: true, published: true, revision: HASH, error: null },
    index: { status: 'synced', revision: HASH, snapshotRevision: HASH, changes: [{ kind: 'added', path: '.agents/coord/tasks/a.md', id: ID_A }], error: null },
    git: { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: [] },
    ...overrides,
  };
}
const noOutput = () => { throw new Error('output must not run'); };
const noPublish = () => { throw new Error('publish must not run'); };
const noReadMeta = () => { throw new Error('readMeta must not run'); };
const noResolve = () => { throw new Error('resolve must not run'); };
function baseDeps(overrides = {}) {
  return {
    parsedArgs: { _: ['update', 'coord', 'alpha.md'] },
    root: 'ROOT', caller: { agent: null, via: 'owner' },
    readMeta: () => ({}), resolveBrief: () => 'alpha.md',
    worktree: '/wt', publish: () => okResult(), output: () => {},
    ...overrides,
  };
}

test('task update usage/malformed refusals', () => {
  const bad = [{ _: [] }, { _: ['resolve', 'a', 'b'] }, { _: ['update', 'a'] }, { _: ['update', 'a', 'b', 'c'] }, { _: 5 }];
  for (const parsedArgs of bad) {
    const deps = baseDeps({ parsedArgs, readMeta: noReadMeta, resolveBrief: noResolve, publish: noPublish, output: noOutput });
    const got = capture(() => cmdTaskUpdate(deps));
    assert.ok(got.error instanceof EngineDie);
    assert.equal(got.error.code, 1);
    assert.equal(got.error.message, TASK_UPDATE_USAGE);
    assert.deepEqual(got.value, undefined);
    const machine = machineOf(got);
    assert.equal(machine.outcome, 'pre_call_refusal');
    assert.equal(machine.reason_code, 'task_update_invalid_request');
    assert.equal(machine.exit_code, 1);
    assert.equal(machine.work_started, false);
    assert.equal(machine.partial, false);
    assert.equal(machine.paid_stage, 'not_started');
    assert.deepEqual(machine.ids, {});
    assert.equal(machine.safe_next_action, 'correct_request');
  }
});

test('checkpoint save usage/malformed refusals', () => {
  const bad = [{ _: [] }, { _: ['record'] }, { _: ['save', 'x'] }, { _: 5 }];
  for (const parsedArgs of bad) {
    const deps = { parsedArgs, publish: noPublish, output: noOutput };
    const got = capture(() => cmdCheckpointSave(deps));
    assert.ok(got.error instanceof EngineDie);
    assert.equal(got.error.code, 1);
    assert.equal(got.error.message, CHECKPOINT_SAVE_USAGE);
    const machine = machineOf(got);
    assert.equal(machine.outcome, 'pre_call_refusal');
    assert.equal(machine.reason_code, 'checkpoint_save_invalid_request');
    assert.equal(machine.exit_code, 1);
    assert.equal(machine.work_started, false);
    assert.equal(machine.partial, false);
    assert.equal(machine.paid_stage, 'not_started');
    assert.deepEqual(machine.ids, {});
    assert.equal(machine.safe_next_action, 'correct_request');
  }
});

test('default dependency expressions execute safely before usage refusal', () => {
  assert.throws(() => cmdTaskUpdate({ parsedArgs: { _: [] } }), (e) => e instanceof EngineDie && e.message === TASK_UPDATE_USAGE);
  assert.throws(() => cmdCheckpointSave({ parsedArgs: { _: [] } }), (e) => e instanceof EngineDie && e.message === CHECKPOINT_SAVE_USAGE);
});

test('task update success with all flags builds publish request and prints six lines', () => {
  const calls = []; const lines = [];
  const deps = baseDeps({
    parsedArgs: {
      _: ['update', 'coord', 'alpha.md'], goal: ' ship ', criteria: 'a,b',
      'depends-on': `["${ID_A}"]`, status: 'in_progress', 'next-step': 'go', links: '', attempt: 'try-1',
    },
    caller: { agent: 'coord', via: 'cwd' },
    publish: (...a) => { calls.push(a); return okResult(); },
    output: (l) => lines.push(l),
  });
  const returned = cmdTaskUpdate(deps);
  assert.ok(returned);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['ROOT', { owner: 'coord', agent: 'coord', worktree: '/wt' }, {
    address: 'coord', brief: 'alpha.md', goal: ' ship ', criteria: ['a', 'b'],
    depends_on: [ID_A], status: 'in_progress', next_step: 'go', links: [], attempt: 'try-1',
  }]);
  assert.deepEqual(lines, [
    `Task update: published (area=coord, id=${ID_A})`,
    `  document: update .agents/coord/tasks/a.md (changed=true, published=true, revision=${HASH})`,
    `  navigation: create .agents/coord/index.md (changed=true, published=true, revision=${HASH}, error=none)`,
    `  index: synced (revision=${HASH}, snapshot=${HASH}, changes=1, error=none)`,
    `  git: skipped (policy=off, reason=cell_commits=off, committed=none)`,
    `  private: stored`,
  ]);
  const captured = capture(() => cmdTaskUpdate(deps));
  const doc = machineOf(captured);
  assert.equal(doc.outcome, 'success');
  assert.equal(doc.reason_code, 'task_update_published');
  assert.equal(doc.exit_code, 0);
  assert.equal(doc.work_started, false);
  assert.equal(doc.partial, false);
  assert.equal(doc.paid_stage, 'not_started');
  assert.deepEqual(doc.ids, {});
  assert.equal(doc.safe_next_action, 'none');
  assert.equal(doc.result, captured.value);
});

test('task update owner caller sends minimal request', () => {
  const calls = [];
  const deps = baseDeps({
    parsedArgs: { _: ['update', 'coord', 'alpha.md'] },
    publish: (...a) => { calls.push(a); return okResult(); },
  });
  const got = capture(() => cmdTaskUpdate(deps));
  assert.equal(got.error, null);
  assert.deepEqual(calls[0][1], { owner: 'owner', agent: null, worktree: '/wt' });
  assert.deepEqual(calls[0][2], { address: 'coord', brief: 'alpha.md' });
  assert.ok(got.value !== undefined);
});

test('task update list flag parsing branches', () => {
  const seen = [];
  const run = (extra) => {
    const calls = [];
    capture(() => cmdTaskUpdate(baseDeps({
      parsedArgs: { _: ['update', 'coord', 'alpha.md'], ...extra },
      publish: (r, c, req) => { calls.push(req); return okResult(); },
    })));
    seen.push(calls[0]);
  };
  run({ criteria: '["x y","z"]' });
  assert.deepEqual(seen[0].criteria, ['x y', 'z']);
  run({ links: '' });
  assert.deepEqual(seen[1].links, []);
  run({ criteria: 'a,b' });
  assert.deepEqual(seen[2].criteria, ['a', 'b']);
});

test('task update invalid flag values refuse before publish', () => {
  const cases = [
    [{ goal: true }, '--goal requires a value'],
    [{ criteria: true }, '--criteria requires a value'],
    [{ criteria: '[bad' }, '--criteria must be a JSON array of strings or a comma-separated list'],
    [{ criteria: '{"a":1}' }, '--criteria must be a JSON array of strings or a comma-separated list'],
    [{ criteria: '[1]' }, '--criteria must be a JSON array of strings or a comma-separated list'],
    [{ links: '[1]' }, '--links must be a JSON array of strings or a comma-separated list'],
  ];
  for (const [extra, fragment] of cases) {
    const got = capture(() => cmdTaskUpdate(baseDeps({
      parsedArgs: { _: ['update', 'coord', 'alpha.md'], ...extra },
      publish: noPublish,
    })));
    assert.ok(got.error instanceof EngineDie, `expected EngineDie for ${JSON.stringify(extra)}`);
    assert.equal(got.error.code, 1);
    assert.ok(got.error.message.includes(fragment), `${got.error.message} should include ${fragment}`);
    const machine = machineOf(got);
    assert.equal(machine.outcome, 'pre_call_refusal');
    assert.equal(machine.reason_code, 'task_update_invalid_request');
  }
});

test('task update resolution refusals and passthrough errors', () => {
  let got = capture(() => cmdTaskUpdate(baseDeps({ readMeta: () => null, publish: noPublish })));
  assert.ok(got.error instanceof EngineDie);
  assert.equal(got.error.code, 3);
  assert.equal(got.error.message, 'Task update refused (agent_not_found): Agent "coord" not found.');
  let machine = machineOf(got);
  assert.equal(machine.outcome, 'pre_call_refusal');
  assert.equal(machine.reason_code, 'task_update_agent_not_found');
  assert.equal(machine.exit_code, 3);
  assert.equal(machine.safe_next_action, 'correct_request');

  got = capture(() => cmdTaskUpdate(baseDeps({ resolveBrief: () => { throw new EngineDie('brief is ambiguous', 2); }, publish: noPublish })));
  assert.ok(got.error instanceof EngineDie);
  assert.equal(got.error.code, 2);
  assert.ok(got.error.message.includes('brief is ambiguous'));
  machine = machineOf(got);
  assert.equal(machine.reason_code, 'task_update_task_not_found');
  assert.equal(machine.exit_code, 2);
  assert.equal(machine.safe_next_action, 'correct_request');

  got = capture(() => cmdTaskUpdate(baseDeps({ resolveBrief: () => { throw new EngineDie('other die', 1); }, publish: noPublish })));
  assert.ok(got.error instanceof EngineDie);
  assert.equal(got.error.code, 1);
  assert.equal(got.error.message, 'other die');
  assert.deepEqual(got.events, []);

  got = capture(() => cmdTaskUpdate(baseDeps({ resolveBrief: () => { throw new TypeError('bug'); }, publish: noPublish })));
  assert.ok(got.error instanceof TypeError);
  assert.equal(got.error.message, 'bug');
  assert.deepEqual(got.events, []);

  got = capture(() => cmdTaskUpdate(baseDeps({ publish: () => { throw new TypeError('bug'); } })));
  assert.ok(got.error instanceof TypeError);
  assert.equal(got.error.message, 'bug');
  assert.deepEqual(got.events, []);
});

test('task update domain refusal table', () => {
  const table = [
    [() => new TaskMemoryError('invalid_request', 'detail'), 1, 'correct_request'],
    [() => new TaskMemoryError('task_not_found', 'detail'), 2, 'correct_request'],
    [() => new TaskMemoryError('agent_not_found', 'detail'), 3, 'correct_request'],
    [() => new TaskMemoryError('private_state_invalid', 'detail'), 1, 'inspect_state_no_retry'],
    [() => new KnowledgePublicationError('publication_locked', 'detail'), 7, 'retry_from_start'],
    [() => new KnowledgePublicationError('stale_write', 'detail'), 1, 'retry_from_start'],
    [() => new KnowledgeWriteError('revision_conflict', 'detail'), 1, 'retry_from_start'],
    [() => new MarkdownDocumentError('invalid_metadata', 'detail'), 1, 'correct_request'],
    [() => new MarkdownIndexError('invalid_path', 'detail'), 1, 'correct_request'],
    [() => new PortableMemoryError('conflict', 'detail'), 1, 'inspect_state_no_retry'],
    [() => new TaskMutexBusy('detail'), 7, 'retry_from_start'],
    [() => new KnowledgePublicationError('invalid_context', 'detail'), 1, 'correct_request'],
  ];
  for (const [make, exit, action] of table) {
    const error = make();
    const code = error instanceof TaskMutexBusy ? 'mutex_busy' : error.code;
    const got = capture(() => cmdTaskUpdate(baseDeps({ publish: () => { throw make(); } })));
    assert.ok(got.error instanceof EngineDie, `expected EngineDie for ${code}`);
    assert.equal(got.error.code, exit, `exit code for ${code}`);
    assert.equal(got.error.message, `Task update refused (${code}): detail`);
    const machine = machineOf(got);
    assert.equal(machine.outcome, 'pre_call_refusal');
    assert.equal(machine.reason_code, `task_update_${code}`);
    assert.equal(machine.exit_code, exit);
    assert.equal(machine.safe_next_action, action);
  }
});

test('task update partial result output and machine outcome', () => {
  const result = okResult('task update', {
    status: 'partial', partial: true, privateState: 'failed',
    document: { path: '.agents/coord/tasks/a.md', action: 'none', changed: false, published: false, revision: null },
    navigation: { path: '.agents/coord/index.md', action: 'none', changed: false, published: false, revision: null, error: { code: 'nav_fail', message: 'boom' } },
    index: { status: 'failed', revision: null, snapshotRevision: null, changes: [], error: { code: 'idx_fail', message: 'bad' } },
    git: { policy: 'current', status: 'committed', reason: 'blocked', committed: ['coord/a.md', 'coord/b.md'] },
  });
  const lines = [];
  const got = capture(() => cmdTaskUpdate(baseDeps({ publish: () => result, output: (l) => lines.push(l) })));
  assert.ok(got.error instanceof EngineDie);
  assert.equal(got.error.code, 1);
  assert.equal(got.error.message, '');
  const text = lines.join('\n');
  assert.ok(lines[0].includes('partial'), 'header should carry partial status');
  assert.ok(text.includes('error=nav_fail: boom'));
  assert.ok(text.includes('error=idx_fail: bad'));
  assert.ok(text.includes('committed=coord/a.md, coord/b.md'));
  assert.ok(text.includes('revision=none'));
  assert.ok(text.includes('private: failed'));
  const machine = machineOf(got);
  assert.equal(machine.outcome, 'partial');
  assert.equal(machine.reason_code, 'task_update_partial');
  assert.equal(machine.exit_code, 1);
  assert.equal(machine.partial, true);
  assert.equal(machine.safe_next_action, 'review_partial_result_no_automatic_retry');
  assert.equal(machine.result, result);
});

test('checkpoint save success with all flags', () => {
  const calls = []; const lines = [];
  const deps = {
    parsedArgs: {
      _: ['save'], area: 'coord', goal: 'g', done: 'a,b', decisions: '["d1","d2"]', blockers: '',
      verification: 'v', 'next-step': 'n', links: ID_B, attempt: 'cp',
    },
    caller: { agent: 'coord', via: 'cwd' }, root: 'ROOT', worktree: '/wt',
    publish: (...a) => { calls.push(a); return okResult('checkpoint save'); },
    output: (l) => lines.push(l),
  };
  const got = capture(() => cmdCheckpointSave(deps));
  assert.equal(got.error, null);
  assert.deepEqual(calls, [['ROOT', { owner: 'coord', agent: 'coord', worktree: '/wt' }, {
    area: 'coord', goal: 'g', done: ['a', 'b'], decisions: ['d1', 'd2'], blockers: [],
    verification: 'v', next_step: 'n', links: [ID_B], attempt: 'cp',
  }]]);
  assert.equal(lines[0], `Checkpoint save: published (area=coord, id=${ID_A})`);
  const machine = machineOf(got);
  assert.equal(machine.reason_code, 'checkpoint_save_published');
  assert.equal(machine.outcome, 'success');
});

test('checkpoint save owner caller sends minimal request', () => {
  const calls = [];
  const got = capture(() => cmdCheckpointSave({
    parsedArgs: { _: ['save'], area: 'coord', goal: 'g' },
    caller: { agent: null, via: 'owner' }, root: 'ROOT', worktree: '/wt',
    publish: (...a) => { calls.push(a); return okResult('checkpoint save'); }, output: () => {},
  }));
  assert.equal(got.error, null);
  assert.deepEqual(calls[0][1], { owner: 'owner', agent: null, worktree: '/wt' });
  assert.deepEqual(calls[0][2], { area: 'coord', goal: 'g' });
});

test('checkpoint save default dependencies execute', () => {
  const calls = [];
  const got = capture(() => cmdCheckpointSave({
    parsedArgs: { _: ['save'], goal: 'g' },
    publish: (...a) => { calls.push(a); return okResult('checkpoint save'); }, output: () => {},
  }));
  assert.equal(got.error, null);
  assert.equal(calls.length, 1);
  const [root, context, request] = calls[0];
  assert.equal(typeof root, 'string');
  assert.ok(root.length > 0);
  assert.equal(context.owner, 'owner');
  assert.equal(context.agent, null);
  assert.equal(typeof context.worktree, 'string');
  assert.ok(context.worktree.length > 0);
  assert.deepEqual(request, { goal: 'g' });
});

test('checkpoint save domain refusal and passthrough', () => {
  let got = capture(() => cmdCheckpointSave({
    parsedArgs: { _: ['save'], goal: 'g' }, caller: { agent: 'coord', via: 'cwd' },
    root: 'ROOT', worktree: '/wt',
    publish: () => { throw new KnowledgePublicationError('forbidden', 'detail'); }, output: noOutput,
  }));
  assert.ok(got.error instanceof EngineDie);
  assert.equal(got.error.code, 1);
  assert.equal(got.error.message, 'Checkpoint save refused (forbidden): detail');
  const machine = machineOf(got);
  assert.equal(machine.reason_code, 'checkpoint_save_forbidden');
  assert.equal(machine.exit_code, 1);
  assert.equal(machine.safe_next_action, 'inspect_state_no_retry');

  got = capture(() => cmdCheckpointSave({
    parsedArgs: { _: ['save'], goal: 'g' }, caller: { agent: 'coord', via: 'cwd' },
    root: 'ROOT', worktree: '/wt',
    publish: () => { throw new TypeError('bug'); }, output: noOutput,
  }));
  assert.ok(got.error instanceof TypeError);
  assert.equal(got.error.message, 'bug');
  assert.deepEqual(got.events, []);
});
