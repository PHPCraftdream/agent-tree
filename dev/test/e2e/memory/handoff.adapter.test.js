import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-handoff-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const decide = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/decide.js');
const birthImpl = await import('../../../../skills/agent-new/assets/lib/lifecycle/birth/impl.js');
const wakeCommands = await import('../../../../skills/agent-new/assets/lib/lifecycle/wake/commands.js');
const LEAD = 'handoff-lead';
const CHILD = `${LEAD}/specialist`;
const OTHER = 'handoff-other';
const ID = '10000000-0000-4000-8000-000000000001';
const HASH = (text) => createHash('sha256').update(text).digest('hex');
const codeOne = (error) => error instanceof state.EngineDie && error.code === 1;

function withCaller(address, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = address;
  try { return fn(); }
  finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}
function asOwner(fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  delete process.env.AGENT_TREE_CALLER;
  try { return fn(); }
  finally { if (previous !== undefined) process.env.AGENT_TREE_CALLER = previous; }
}
function createNode(address, { parent, children = [], id } = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  const profileId = id || (address === CHILD ? '30000000-0000-4000-8000-000000000003'
    : address === OTHER ? '40000000-0000-4000-8000-000000000004' : '50000000-0000-4000-8000-000000000005');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: actualParent, children, contacts: [], limits: {}, pending_requests: [],
    state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: profileId,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: profileId, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
function setupParties() {
  createNode(LEAD, { children: ['specialist'] });
  createNode(CHILD, { parent: LEAD });
  createNode(OTHER, { children: ['worker'] });
  createNode(`${OTHER}/worker`, { parent: OTHER, id: '70000000-0000-4000-8000-000000000007' });
}
function note(path, content) {
  const target = join(agentsRoot, LEAD, 'notes', ...path.split('/'));
  mkdirSync(join(target, '..'), { recursive: true });
  writeFileSync(target, content);
  return target;
}
function plan({ id = ID, recipient = CHILD, topic = 'API compatibility', overview = 'Compatibility overview for the specialist.', paths = ['topic.md', 'details.md'], boundaries = ['API behavior only'] } = {}) {
  const texts = {
    'topic.md': paths.includes('details.md') ? '# Compatibility\n\nSee [details](<details.md#versioning>) and [overview](#local).\n' : '# Compatibility\n\nSelf-contained note.\n',
    'details.md': '# Versioning\n\nPreserve the stable response shape.\n',
  };
  for (const path of paths) if (texts[path] !== undefined) note(path, texts[path]);
  return {
    operation_id: id, sender: LEAD, recipient, topic, overview, boundaries,
    selected_notes: paths.map((path) => ({ path, sha256: HASH(texts[path] ?? readFileSync(join(agentsRoot, LEAD, 'notes', path))) })),
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
}
function prepared(input = plan()) { return withCaller(LEAD, () => handoff.prepareHandoff(input)); }

// Command-adapter coverage: snapshotHandoffNote, cmdAreaHandoff routing and cmdDelegateAreaHandoff.
// These run the production argv/args objects through the real exported commands with temporary
// fixtures and the injectable stdin seam; no backend, birth or paid call is involved.
function withArgs(overrides, fn) {
  const saved = { _: state.args._ };
  for (const key of Object.keys(overrides)) if (key !== '_') saved[key] = state.args[key];
  state.args._ = overrides._ ?? state.args._;
  for (const key of Object.keys(overrides)) if (key !== '_') state.args[key] = overrides[key];
  try { return fn(); }
  finally {
    state.args._ = saved._;
    for (const key of Object.keys(overrides)) if (key !== '_') {
      if (saved[key] === undefined) delete state.args[key]; else state.args[key] = saved[key];
    }
  }
}
function capturedLog(fn) {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try { return { lines, value: fn() }; }
  finally { console.log = original; }
}

test('cold status reports absent on a fresh temporary tree without creating the service directory', () => {
  const coldStatusId = '10000000-0000-4000-8000-00000000002f';
  assert.equal(existsSync(join(agentsRoot, '_meta')), false, 'fixture begins with no private metadata directory');
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: ['agent_engine', 'agent_push', 'initiative'],
    policyEnforced: ['agent_engine', 'agent_push', 'initiative'], envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { throw new Error('cold status must never reach a backend'); },
  };
  const coldStatus = withArgs({ _: ['handoff', 'status', coldStatusId] }, () => capturedLog(() => handoff.cmdAreaHandoff()));
  delete state.backendRegistry.fake;
  assert.equal(coldStatus.value, null);
  assert.deepEqual(coldStatus.lines, ['No handoff operation found.']);
  assert.equal(existsSync(join(agentsRoot, '_meta')), false, 'cold status does not create metadata or the service directory');
});

test('snapshotHandoffNote returns path plus verified digest and refuses unsafe or missing paths', () => {
  setupParties();
  const content = '# Snapshot target\n';
  note('snapshot.md', content);
  const snap = withCaller(LEAD, () => handoff.snapshotHandoffNote(LEAD, 'snapshot.md'));
  assert.deepEqual(snap, { path: 'snapshot.md', sha256: HASH(content) });
  assert.throws(() => withCaller(LEAD, () => handoff.snapshotHandoffNote(LEAD, '../outside.md')), codeOne, 'unsafe path is refused');
  assert.throws(() => withCaller(LEAD, () => handoff.snapshotHandoffNote(LEAD, 'missing.md')), codeOne, 'missing note is refused');
});

test('cmdAreaHandoff routes status, accept, reject and finalize through the shared durable pipeline', () => {
  setupParties();
  const routedId = '10000000-0000-4000-8000-00000000002b';
  const rejectedId = '10000000-0000-4000-8000-00000000002c';
  prepared(plan({ id: routedId }));
  prepared(plan({ id: rejectedId }));

  assert.throws(() => withArgs({ _: ['handoff', 'cancel', routedId] }, () => handoff.cmdAreaHandoff()), codeOne, 'unknown action is a usage error');
  assert.throws(() => withArgs({ _: ['handoff', 'status'] }, () => handoff.cmdAreaHandoff()), codeOne, 'missing operation id is a usage error');
  const missing = withArgs({ _: ['handoff', 'status', '10000000-0000-4000-8000-00000000002a'] },
    () => capturedLog(() => handoff.cmdAreaHandoff()));
  assert.equal(missing.value, null, 'unknown status returns null');
  assert.deepEqual(missing.lines, ['No handoff operation found.']);

  const status = withCaller(LEAD, () => withArgs({ _: ['handoff', 'status', routedId] },
    () => capturedLog(() => handoff.cmdAreaHandoff())));
  assert.equal(status.value.status, 'awaiting_receipt');
  assert.equal(JSON.parse(status.lines[0]).status, 'awaiting_receipt', 'status prints the durable state');
  assert.throws(() => withCaller(OTHER, () => withArgs({ _: ['handoff', 'status', routedId] },
    () => handoff.cmdAreaHandoff())), codeOne, 'resolved nonparticipant cannot read status through the command adapter');

  assert.throws(() => withCaller(CHILD, () => withArgs({ _: ['handoff', 'reject', routedId] },
    () => handoff.cmdAreaHandoff())), codeOne, 'reject without --reason is refused');
  const accepted = withCaller(CHILD, () => withArgs({ _: ['handoff', 'accept', routedId] },
    () => capturedLog(() => handoff.cmdAreaHandoff())));
  assert.equal(accepted.value.status, 'accepted', 'accept routes to recordHandoffReceipt');
  assert.equal(accepted.value.receipt.by, CHILD);
  assert.deepEqual(accepted.lines, [`Handoff ${routedId}: accepted.`]);

  const rejected = withCaller(CHILD, () => withArgs({ _: ['handoff', 'reject', rejectedId], reason: 'Not enough scope.' },
    () => handoff.cmdAreaHandoff()));
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.receipt.reason, 'Not enough scope.');

  assert.throws(() => asOwner(() => withArgs({ _: ['handoff', 'finalize', routedId] },
    () => handoff.cmdAreaHandoff())),
    (error) => codeOne(error) && /only an explicitly accepted child can publish an owner map/.test(error.message),
    'finalize without a delivered first task refuses through the routing layer');
});

test('cmdDelegateAreaHandoff snapshots notes, records the pending request and publishes no child', () => {
  setupParties(); writeFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'), '# Compatibility\n\nSelf-contained note.\n');
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  plan({ paths: ['topic.md'] });
  // Same registry-level stub family as installSafeStubs: the command inherits the requester's
  // main session, so a local fake backend keeps the whole path model-free.
  const FAKE_POLICY_DELEGATE = ['agent_engine', 'agent_push', 'initiative'];
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: FAKE_POLICY_DELEGATE, policyEnforced: FAKE_POLICY_DELEGATE, envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { throw new Error('the registry stub must never be called directly; no birth happens here'); },
  };
  meta.updateMeta(LEAD, (parentMeta) => { parentMeta.sessions.main = { backend: 'fake', backendOpts: {}, model: 'fake-model' }; parentMeta.model = 'fake-model'; });
  const id = '10000000-0000-4000-8000-00000000002d';
  const child = `${LEAD}/delegated`;
  const restoreStdin = handoff.setHandoffStdin(() => Buffer.from(`  Review the notes.\n`));
  try {
    const outcome = withCaller(LEAD, () => withArgs({
      _: ['area', child], operation: id, topic: 'Delegated topic', overview: 'Delegated overview.',
      boundaries: 'Delegation boundary', notes: 'topic.md', effort: 'low',
    }, () => capturedLog(() => {
      try { handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }); }
      catch (error) { return error; }
      return null;
    })));
    const error = outcome.value;
    assert.ok(error instanceof state.EngineDie && error.code === 5, 'the command ends with the recorded exit code: ' + (error && error.message));
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.json`)), true, 'the pending manifest is durable');
    const state1 = asOwner(() => handoff.readHandoffForApproval(id));
    assert.equal(state1.status, 'awaiting_approval', 'nothing is born before approval');
    assert.equal(state1.recipient_pending, true, 'the recipient stays pending until the senior approves');
    assert.equal(state1.first_task, 'Review the notes.', 'stdin supplies the trimmed first task');
    assert.equal(state1.topic, 'Delegated topic');
    assert.deepEqual(state1.selected_notes.map(({ path, sha256 }) => ({ path, sha256 })),
      [{ path: 'topic.md', sha256: HASH(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'))) }]);
    assert.equal(meta.readMeta(child), null, 'no child passport is created');
    assert.equal(existsSync(join(agentsRoot, ...child.split('/'))), false, 'no child cell is created');
    const pending = meta.readMeta(LEAD).pending_requests;
    assert.equal(pending.length, 1, 'exactly one area request is reserved');
    assert.equal(pending[0].handoff_operation_id, id);
    assert.equal(pending[0].address, child);
    assert.equal(meta.parentAddress(child), pending[0].requester, 'the requester holding the reservation is the child address parent, so dropAreaRequest(child) removes it');
    assert.equal(pending[0].handoff_plan_sha256, handoff.handoffPlanSha256({
      operation_id: id, sender: LEAD, recipient: child, topic: 'Delegated topic', overview: 'Delegated overview.',
      boundaries: ['Delegation boundary'], selected_notes: [{ path: 'topic.md', sha256: HASH(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'))) }],
      first_task: 'Review the notes.',
    }), 'reservation stores the exported normalized plan digest');
    assert.match(outcome.lines[0], new RegExp(`Handoff ${id} recorded; no child is created until approval.`));
  } finally {
    restoreStdin();
    delete state.backendRegistry.fake;
    meta.updateMeta(LEAD, (parentMeta) => { parentMeta.pending_requests = []; });
  }
});

test('cmdArea requires the matching --handoff ID before approving a handoff reservation', () => {
  setupParties();
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  const id = '10000000-0000-4000-8000-000000000035';
  const child = `${LEAD}/legacy-bypass`;
  const input = plan({ id, recipient: child });
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoffRequest(input)).status, 'awaiting_approval');
  const request = {
    kind: 'area', address: child, requester: LEAD, role: 'Specialist: API compatibility', model: 'fake-model',
    effort: 'low', source: null, reason: `Handoff ${id}: API compatibility`, time: new Date().toISOString(),
    backend: 'fake', backend_opts: {}, handoff_operation_id: id, handoff_plan_sha256: handoff.handoffPlanSha256(input),
  };
  meta.updateMeta(LEAD, (parent) => { parent.pending_requests.push(request); });

  let backendCalls = 0, birthCalls = 0, taskCalls = 0;
  const policy = ['agent_engine', 'agent_push', 'initiative'];
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: policy, policyEnforced: policy, envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { backendCalls++; throw new Error('no live backend calls in this safe fixture'); },
  };
  meta.updateMeta(LEAD, (parent) => { parent.sessions.main = { backend: 'fake', backendOpts: {}, model: 'fake-model' }; });
  birthImpl.setBirthDeps({
    backendCall: (draft) => { birthCalls++; return { isError: false, result: `stub born: ${draft.address}`, sessionId: 'fake-session', costUsd: 0, costAvailable: true }; },
    initGit: () => {},
  });
  wakeCommands.setCommandDeps({
    wakeImpl: (address) => { taskCalls++; return { isError: false, result: 'stub task', sessionId: 'fake-session', costUsd: 0, costAvailable: true, session: 'main' }; },
  });
  try {
    const expectedPending = meta.readMeta(LEAD).pending_requests;
    for (const handoffId of [undefined, '10000000-0000-4000-8000-000000000036']) {
      const args = { _: ['approve', child], handoff: handoffId };
      assert.throws(() => withArgs(args, () => asOwner(() => decide.cmdArea({ caller: null }))),
        (error) => codeOne(error) && (handoffId ? /does not match the pending operation/.test(error.message) : /requires --handoff/.test(error.message)),
        handoffId ? 'a wrong operation ID is rejected' : 'legacy area approve without --handoff is rejected');
      assert.deepEqual(meta.readMeta(LEAD).pending_requests, expectedPending, 'the pending reservation is unchanged');
      assert.equal(meta.readMeta(child), null, 'no child passport was created');
      assert.equal(existsSync(join(agentsRoot, LEAD, 'legacy-bypass')), false, 'no child cell was created');
      assert.deepEqual(['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent']
        .filter((phase) => existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.${phase}.json`))), [], 'no handoff phase advanced');
      assert.equal(asOwner(() => handoff.readHandoffForApproval(id)).status, 'awaiting_approval');
      assert.equal(backendCalls, 0);
      assert.equal(birthCalls, 0);
      assert.equal(taskCalls, 0);
      assert.equal(backendCalls, 0);
    }

    const approved = withArgs({ _: ['approve', child], handoff: id }, () => capturedLog(() => decide.cmdArea({ caller: null })));
    assert.equal(approved.value.status, 'awaiting_receipt', 'the matching ID enters the operation-bound approval pipeline');
    assert.equal(birthCalls, 1);
    assert.equal(taskCalls, 1);
    assert.equal(backendCalls, 0, 'all work uses safe local stubs');
    assert.equal(meta.readMeta(child).handoff_operation_id, id);
    assert.deepEqual(meta.readMeta(LEAD).pending_requests, [], 'the child-parent reservation is removed after task delivery');
  } finally {
    birthImpl.setBirthDeps({});
    wakeCommands.setCommandDeps({});
    delete state.backendRegistry.fake;
    meta.updateMeta(LEAD, (parent) => { parent.pending_requests = []; });
  }
});

test('reconcileBirth recovers an interrupted birth: recognizes the operation-marked passport, records born once and never rebills', () => {
  setupParties();
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  const id = '10000000-0000-4000-8000-000000000037';
  const child = `${LEAD}/reconciled`;
  const input = plan({ id, recipient: child });
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoffRequest(input)).status, 'awaiting_approval');
  meta.updateMeta(LEAD, (parent) => { parent.pending_requests.push({
    kind: 'area', address: child, requester: LEAD, role: 'Specialist: API compatibility', model: 'fake-model',
    effort: 'low', source: null, reason: `Handoff ${id}: API compatibility`, time: new Date().toISOString(),
    backend: 'fake', backend_opts: {}, handoff_operation_id: id, handoff_plan_sha256: handoff.handoffPlanSha256(input),
  }); });
  const policy = ['agent_engine', 'agent_push', 'initiative'];
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: policy, policyEnforced: policy, envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { throw new Error('no live backend calls in this safe fixture'); },
  };
  meta.updateMeta(LEAD, (parent) => { parent.sessions.main = { backend: 'fake', backendOpts: {}, model: 'fake-model' }; });
  let birthCalls = 0, taskCalls = 0;
  birthImpl.setBirthDeps({
    backendCall: (draft) => { birthCalls++; return { isError: false, result: `stub born: ${draft.address}`, sessionId: 'fake-session', costUsd: 0, costAvailable: true }; },
    initGit: () => {},
  });
  wakeCommands.setCommandDeps({
    wakeImpl: (address) => { taskCalls++; return { isError: false, result: 'stub task', sessionId: 'fake-session', costUsd: 0, costAvailable: true, session: 'main' }; },
  });
  try {
    // Interrupt exactly as production would: birth_intent is durable and the paid stub birth wrote
    // its operation-marked child passport, but the crash lands before the `born` phase is recorded.
    asOwner(() => handoff.recordHandoffPhase(id, 'birth_intent'));
    asOwner(() => birthImpl.birthNode({ address: child, role: 'Specialist: API compatibility', model: 'fake-model',
      effort: 'low', forkFrom: null, backendName: 'fake', backendOpts: {}, policyArgv: [], limits: {}, handoffOperationId: id }));
    assert.equal(asOwner(() => handoff.readHandoffForApproval(id)).status, 'birth_uncertain', 'the interruption leaves birth_uncertain');
    assert.equal(asOwner(() => handoff.readHandoffForApproval(id)).progress.born, false);
    assert.equal(birthCalls, 1, 'exactly one billed birth happened before the crash');
    assert.equal(meta.readMeta(child).handoff_operation_id, id, 'the passport is operation-marked');

    // Retry approval: reconcileBirth must adopt the marked passport without a second birth.
    const approved = withArgs({ _: ['approve', child], handoff: id }, () => capturedLog(() => asOwner(() => decide.cmdArea({ caller: null }))));
    assert.equal(approved.value.status, 'awaiting_receipt');
    assert.equal(birthCalls, 1, 'reconcileBirth does NOT call the birth stub again');
    assert.equal(taskCalls, 1, 'copy and task still complete through the safe stubs');
    assert.deepEqual(['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent']
      .filter((phase) => existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.${phase}.json`))),
      ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent'], 'born is recorded exactly once, phases complete in order');
    assert.deepEqual(meta.readMeta(LEAD).children, ['specialist', 'reconciled'], 'the direct parent child listing is restored');
    assert.equal(meta.readMeta(child).handoff_operation_id, id, 'the passport identity is retained');
    assert.deepEqual(meta.readMeta(LEAD).pending_requests, [], 'the reservation is consumed after delivery');
  } finally {
    birthImpl.setBirthDeps({});
    wakeCommands.setCommandDeps({});
    delete state.backendRegistry.fake;
    meta.updateMeta(LEAD, (parent) => { parent.pending_requests = []; });
  }
});

// Additional adapter checks below this point use the same private temporary fixture.
test('cmdDelegateAreaHandoff refuses a cross-tree recipient without publishing state', () => {
  setupParties();
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  plan();
  const FAKE_POLICY_REJECT = ['agent_engine', 'agent_push', 'initiative'];
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: FAKE_POLICY_REJECT, policyEnforced: FAKE_POLICY_REJECT, envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { throw new Error('the registry stub must never be called directly'); },
  };
  meta.updateMeta(LEAD, (parentMeta) => { parentMeta.sessions.main = { backend: 'fake', backendOpts: {}, model: 'fake-model' }; parentMeta.model = 'fake-model'; });
  const id = '10000000-0000-4000-8000-00000000002e';
  const restoreStdin = handoff.setHandoffStdin(() => Buffer.from('Review.'));
  try {
    assert.throws(() => withCaller(LEAD, () => withArgs({
      _: ['area', `${OTHER}/worker`], operation: id, topic: 'T', overview: 'O.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    }, () => handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }))),
      codeOne, 'a non-child recipient is refused before anything is published');
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.json`)), false, 'nothing is published for the refused command');
  } finally {
    restoreStdin();
    delete state.backendRegistry.fake;
  }
});

test('cmdDelegateAreaHandoff refuses a destination reserved by another operation without publishing a manifest, and exact same-ID retries stay idempotent', () => {
  setupParties(); writeFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'), '# Compatibility\n\nSelf-contained note.\n');
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  plan({ paths: ['topic.md'] });
  const FAKE_POLICY_CONFLICT = ['agent_engine', 'agent_push', 'initiative'];
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: FAKE_POLICY_CONFLICT, policyEnforced: FAKE_POLICY_CONFLICT, envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { throw new Error('the registry stub must never be called directly'); },
  };
  meta.updateMeta(LEAD, (parentMeta) => { parentMeta.sessions.main = { backend: 'fake', backendOpts: {}, model: 'fake-model' }; parentMeta.model = 'fake-model'; });
  const reservedId = '10000000-0000-4000-8000-000000000031';
  const conflictId = '10000000-0000-4000-8000-000000000032';
  const legacyId = '10000000-0000-4000-8000-000000000033';
  const child = `${LEAD}/reserved`;
  const retryPlan = {
    operation_id: reservedId, sender: LEAD, recipient: child, topic: 'Reserved topic', overview: 'Reserved overview.',
    boundaries: ['B'], selected_notes: [{ path: 'topic.md', sha256: HASH(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'))) }], first_task: 'Review.',
  };
  const retryPlanHash = handoff.handoffPlanSha256(retryPlan);
  meta.updateMeta(LEAD, (parentMeta) => {
    parentMeta.pending_requests.push({
      kind: 'area', address: child, requester: LEAD, role: 'Specialist: reserved',
      model: 'fake-model', effort: 'low', source: null, reason: `Handoff ${reservedId}: reserved`,
      time: new Date().toISOString(), backend: 'fake', backend_opts: {}, handoff_operation_id: reservedId,
      handoff_plan_sha256: retryPlanHash,
    });
  });
  const restoreStdin = handoff.setHandoffStdin(() => Buffer.from('Review.'));
  try {
    assert.throws(() => withCaller(LEAD, () => withArgs({
      _: ['area', child], operation: conflictId, topic: 'T', overview: 'O.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    }, () => handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }))), codeOne,
      'a destination reserved by another operation ID is refused');
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${conflictId}.json`)), false,
      'no orphan manifest is published for the refused operation');

    const retry = withCaller(LEAD, () => withArgs({
      _: ['area', child], operation: reservedId, topic: 'Reserved topic', overview: 'Reserved overview.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    }, () => capturedLog(() => {
      try { handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }); } catch (error) { return error; }
      return null;
    })));
    assert.ok(retry.value instanceof state.EngineDie && retry.value.code === 5, 'the same-ID retry records and exits pending');
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${reservedId}.json`)), true, 'the same-ID retry publishes its manifest');
    const manifestBytes = readFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${reservedId}.json`));
    const exactRetry = withCaller(LEAD, () => withArgs({
      _: ['area', child], operation: reservedId, topic: 'Reserved topic', overview: 'Reserved overview.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    }, () => {
      try { handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }); } catch (error) { return error; }
      return null;
    }));
    assert.ok(exactRetry instanceof state.EngineDie && exactRetry.code === 5, 'exact same-ID/same-plan retry returns pending idempotently');
    assert.deepEqual(readFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${reservedId}.json`)), manifestBytes,
      'exact retry leaves the original immutable manifest unchanged');
    const pending = meta.readMeta(LEAD).pending_requests.filter((value) => value.kind === 'area' && value.address === child);
    assert.equal(pending.length, 1, 'the reservation stays exactly one');
    assert.equal(pending[0].handoff_operation_id, reservedId, 'the reservation keeps its original operation ID');
    assert.equal(pending[0].handoff_plan_sha256, retryPlanHash, 'the reservation records the exported normalized plan digest');

    const changedPlanError = withCaller(LEAD, () => withArgs({
      _: ['area', child], operation: reservedId, topic: 'Changed topic', overview: 'Reserved overview.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    }, () => {
      try { handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }); } catch (error) { return error; }
      return null;
    }));
    assert.ok(codeOne(changedPlanError), 'same operation ID with a different immutable plan is refused');

    meta.updateMeta(LEAD, (parentMeta) => {
      parentMeta.pending_requests = parentMeta.pending_requests.filter((value) => value.address !== child);
      parentMeta.pending_requests.push({ ...pending[0], handoff_operation_id: legacyId, handoff_plan_sha256: undefined });
    });
    const legacyError = withCaller(LEAD, () => withArgs({
      _: ['area', child], operation: legacyId, topic: 'Reserved topic', overview: 'Reserved overview.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    }, () => {
      try { handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }); } catch (error) { return error; }
      return null;
    }));
    assert.ok(codeOne(legacyError), 'a legacy reservation without a plan digest fails closed');
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${legacyId}.json`)), false,
      'legacy reservation does not cause a manifest to be published');

    const interruptedId = '10000000-0000-4000-8000-000000000034';
    const interruptedChild = `${LEAD}/interrupted`;
    const obstructedManifest = join(agentsRoot, '_meta', 'area-handoffs', `${interruptedId}.json`);
    mkdirSync(obstructedManifest);
    const interruptedArgs = {
      _: ['area', interruptedChild], operation: interruptedId, topic: 'Interrupted topic', overview: 'Interrupted overview.',
      boundaries: 'B', notes: 'topic.md', effort: 'low',
    };
    const interruptedPlan = {
      operation_id: interruptedId, sender: LEAD, recipient: interruptedChild, topic: 'Interrupted topic', overview: 'Interrupted overview.',
      boundaries: ['B'], selected_notes: [{ path: 'topic.md', sha256: HASH(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'))) }], first_task: 'Review.',
    };
    assert.throws(() => withCaller(LEAD, () => withArgs(interruptedArgs, () => handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }))), codeOne,
      'manifest obstruction fails after the passport reservation is durable');
    const interruptedReservation = meta.readMeta(LEAD).pending_requests.find((value) => value.address === interruptedChild);
    assert.equal(interruptedReservation.handoff_operation_id, interruptedId);
    assert.equal(interruptedReservation.handoff_plan_sha256, handoff.handoffPlanSha256(interruptedPlan));
    rmSync(obstructedManifest, { recursive: true });
    const resumed = withCaller(LEAD, () => withArgs(interruptedArgs, () => capturedLog(() => {
      try { handoff.cmdDelegateAreaHandoff({ caller: { agent: LEAD } }); } catch (error) { return error; }
      return null;
    })));
    assert.ok(resumed.value instanceof state.EngineDie && resumed.value.code === 5, 'same-ID/same-plan retry finishes the reserved operation');
    assert.equal(existsSync(obstructedManifest), true, 'the retry publishes the manifest without losing the reservation');
  } finally {
    restoreStdin();
    delete state.backendRegistry.fake;
    meta.updateMeta(LEAD, (parentMeta) => { parentMeta.pending_requests = []; });
  }
});
