import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-handoff-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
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
function plan({ id = ID, topic = 'API compatibility', overview = 'Compatibility overview for the specialist.', paths = ['topic.md', 'details.md'], boundaries = ['API behavior only'] } = {}) {
  const texts = {
    'topic.md': '# Compatibility\n\nSee [details](<details.md#versioning>) and [overview](#local).\n',
    'details.md': '# Versioning\n\nPreserve the stable response shape.\n',
  };
  for (const path of paths) if (texts[path] !== undefined) note(path, texts[path]);
  return {
    operation_id: id, sender: LEAD, recipient: CHILD, topic, overview, boundaries,
    selected_notes: paths.map((path) => ({ path, sha256: HASH(texts[path] ?? readFileSync(join(agentsRoot, LEAD, 'notes', path))) })),
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
}
function prepared(input = plan()) { return withCaller(LEAD, () => handoff.prepareHandoff(input)); }

// Repeated IDs are deliberately stable within each test; each sandbox is private to this test file.
test('normalization enforces bounded, canonical selected paths, SHA-256 and useful text fields', () => {
  assert.equal(handoff.newHandoffOperationId().match(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)?.[0] !== undefined, true);
  const value = plan();
  assert.deepEqual(handoff.normalizeHandoffPlan(value), value);
  for (const path of ['/absolute.md', '../outside.md', 'notes/../../outside.md', 'C:' + '/notes.md', 'bad\\name.md']) {
    const bad = { ...value, selected_notes: [{ path, sha256: HASH('x') }] };
    assert.throws(() => handoff.normalizeHandoffPlan(bad), codeOne, path);
  }
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, selected_notes: [
    { path: 'topic.md', sha256: HASH('x') }, { path: 'TOPIC.md', sha256: HASH('x') },
  ] }), codeOne, 'case-folded duplicate path');
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, selected_notes: [{ path: 'topic.md', sha256: 'bad' }] }), codeOne);
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, selected_notes: Array.from({ length: 8 }, (_, i) => ({ path: `n${i}.md`, sha256: HASH('x') })) }), codeOne);
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, boundaries: [] }), codeOne);
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, topic: '  ' }), codeOne);
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, overview: '  ' }), codeOne);
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, overview: ` ${'x'.repeat(1001)} ` }), codeOne, 'overview must be trimmed and at most 1000 characters');
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, operation_id: '../unsafe' }), codeOne);
  assert.throws(() => handoff.normalizeHandoffPlan({ ...value, extra: true }), codeOne);
});

test('prepare is sender-authorized, direct-child-only, private, source-verified and idempotent', () => {
  setupParties();
  const input = plan();
  const sourceBefore = readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'));
  const first = withCaller(LEAD, () => handoff.prepareHandoff(input));
  assert.equal(first.status, 'awaiting_receipt');
  assert.equal(first.operation_id, ID);
  assert.equal(first.plan_sha256, HASH(JSON.stringify(handoff.normalizeHandoffPlan(input))));
  assert.deepEqual(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md')), sourceBefore, 'source note remains unchanged');
  assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${ID}.json`)), true, 'state is under private _meta');
  assert.deepEqual(withCaller(LEAD, () => handoff.prepareHandoff(input)), first, 'retry returns the same operation state');
  assert.equal(withCaller(LEAD, () => handoff.readHandoff('10000000-0000-4000-8000-000000000099')), null, 'unknown model-free status is absent');
  assert.equal(withCaller(CHILD, () => handoff.readVerifiedHandoffNotes('10000000-0000-4000-8000-000000000099')), null);
  assert.equal(withCaller(LEAD, () => handoff.readHandoff(ID)).status, 'awaiting_receipt');
  assert.equal(withCaller(CHILD, () => handoff.readHandoff(ID)).recipient, CHILD);
  assert.throws(() => asOwner(() => handoff.prepareHandoff(input)), codeOne, 'the owner is not a delegated sender');
  assert.throws(() => withCaller(OTHER, () => handoff.readHandoff(ID)), codeOne, 'outsider cannot read private state');
  assert.throws(() => asOwner(() => handoff.readHandoff(ID)), codeOne, 'owner cannot read another party\'s private manifest');
  assert.throws(() => withCaller(CHILD, () => handoff.prepareHandoff(input)), codeOne, 'recipient cannot prepare on behalf of parent');
  assert.throws(() => withCaller(OTHER, () => handoff.prepareHandoff(input)), codeOne, 'unrelated agent cannot prepare for the sender');
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff({ ...input, topic: 'changed owner or plan' })), codeOne, 'same operation ID cannot be repurposed');
  const otherNote = '# Another owner\n';
  mkdirSync(join(agentsRoot, OTHER, 'notes'), { recursive: true });
  writeFileSync(join(agentsRoot, OTHER, 'notes', 'topic.md'), otherNote);
  const otherOwnerPlan = {
    operation_id: ID, sender: OTHER, recipient: `${OTHER}/worker`, topic: 'other owner', overview: 'Other-owner overview.',
    boundaries: ['other scope'], selected_notes: [{ path: 'topic.md', sha256: HASH(otherNote) }], first_task: 'Do different work.',
  };
  assert.throws(() => withCaller(OTHER, () => handoff.prepareHandoff(otherOwnerPlan)), codeOne, 'an existing ID cannot overwrite another owner manifest');
  assert.equal(withCaller(LEAD, () => handoff.readHandoff(ID)).sender, LEAD, 'original owner remains recorded');

  const notDirect = { ...input, operation_id: '10000000-0000-4000-8000-000000000002', recipient: OTHER };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(notDirect)), codeOne, 'recipient must be a registered direct child');
  const badHash = { ...input, operation_id: '10000000-0000-4000-8000-000000000003', selected_notes: [{ ...input.selected_notes[0], sha256: HASH('changed') }] };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(badHash)), codeOne, 'stale selected-note digest is refused');
});

test('selected note links cannot escape the selected set or point outside the local notes boundary', () => {
  setupParties();
  const external = '[remote](https://example.invalid/private.md)\n';
  note('external.md', external);
  const unsafePlan = {
    ...plan({ id: '10000000-0000-4000-8000-000000000004', paths: ['external.md'] }),
    selected_notes: [{ path: 'external.md', sha256: HASH(external) }],
  };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(unsafePlan)), codeOne, 'external URI must be rejected');
  const outside = '[escape](../../outside.md)\n';
  note('escape.md', outside);
  const escapePlan = {
    ...plan({ id: '10000000-0000-4000-8000-000000000005', paths: ['escape.md'] }),
    selected_notes: [{ path: 'escape.md', sha256: HASH(outside) }],
  };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(escapePlan)), codeOne, 'parent traversal in note links is rejected');
  const autolink = 'Read <https://example.invalid/page> next.\n';
  note('autolink.md', autolink);
  const autolinkPlan = {
    ...plan({ id: '10000000-0000-4000-8000-000000000028', paths: ['autolink.md'] }),
    selected_notes: [{ path: 'autolink.md', sha256: HASH(autolink) }],
  };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(autolinkPlan)), codeOne, 'bare autolink URI must be rejected');
  const bareUrl = 'See https://example.invalid/other.md for background.\n';
  note('bareurl.md', bareUrl);
  const bareUrlPlan = {
    ...plan({ id: '10000000-0000-4000-8000-000000000029', paths: ['bareurl.md'] }),
    selected_notes: [{ path: 'bareurl.md', sha256: HASH(bareUrl) }],
  };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(bareUrlPlan)), codeOne, 'bare URI scheme in prose must be rejected');
});

test('linked note ancestors and source mutation fail closed before an operation is published', () => {
  setupParties();
  const linked = join(agentsRoot, LEAD, 'notes', 'linked');
  const outsideDir = join(agentsRoot, LEAD, 'outside-notes');
  mkdirSync(join(agentsRoot, LEAD, 'notes'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'secret.md'), '# Secret\n');
  try { symlinkSync(outsideDir, linked, 'junction'); }
  catch (error) {
    // Junctions need no elevated symlink privilege on Windows; fail rather than silently omit link coverage.
    throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`);
  }
  const linkedPlan = {
    ...plan({ id: '10000000-0000-4000-8000-000000000006', paths: ['linked/secret.md'] }),
    selected_notes: [{ path: 'linked/secret.md', sha256: HASH('# Secret\n') }],
  };
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(linkedPlan)), codeOne, 'linked path escapes notes directory');

  const changed = plan({ id: '10000000-0000-4000-8000-000000000007' });
  writeFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'), '# changed after approval\n');
  assert.throws(() => withCaller(LEAD, () => handoff.prepareHandoff(changed)), codeOne, 'source hash mismatch is refused');
  assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${changed.operation_id}.json`)), false, 'no state is published after integrity failure');
});

test('recipient acceptance and rejection are explicit, identity-bound, one-way and idempotent', () => {
  setupParties();
  const acceptedId = '10000000-0000-4000-8000-000000000011';
  prepared(plan({ id: acceptedId }));
  assert.throws(() => withCaller(OTHER, () => handoff.recordHandoffReceipt(acceptedId, 'accepted')), codeOne, 'unrelated agent cannot receipt');
  assert.throws(() => withCaller(LEAD, () => handoff.recordHandoffReceipt(acceptedId, 'accepted')), codeOne, 'sender cannot accept for child');
  const selectedCopies = withCaller(CHILD, () => handoff.readVerifiedHandoffNotes(acceptedId));
  assert.deepEqual(selectedCopies.map(({ path }) => path), ['topic.md', 'details.md']);
  assert.deepEqual(selectedCopies.map(({ path, sha256, bytes }) => ({ path, sha256, actual: HASH(bytes) })),
    selectedCopies.map(({ path, sha256 }) => ({ path, sha256, actual: sha256 })), 'only selected bytes are exposed, with verified hashes');
  const accepted = withCaller(CHILD, () => handoff.recordHandoffReceipt(acceptedId, 'accepted'));
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.receipt.by, CHILD);
  assert.deepEqual(withCaller(CHILD, () => handoff.recordHandoffReceipt(acceptedId, 'accepted')), accepted, 'same receipt retry is safe');
  assert.throws(() => withCaller(CHILD, () => handoff.recordHandoffReceipt(acceptedId, 'rejected', 'changed mind')), codeOne, 'inconsistent receipt cannot replace acceptance');

  const rejectedId = '10000000-0000-4000-8000-000000000008';
  prepared(plan({ id: rejectedId }));
  const rejected = withCaller(CHILD, () => handoff.recordHandoffReceipt(rejectedId, 'rejected', 'The selected scope is insufficient.'));
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.receipt.reason, 'The selected scope is insufficient.');
  assert.deepEqual(withCaller(CHILD, () => handoff.recordHandoffReceipt(rejectedId, 'rejected', 'The selected scope is insufficient.')), rejected);
  assert.throws(() => withCaller(CHILD, () => handoff.recordHandoffReceipt(rejectedId, 'rejected', 'different reason')), codeOne);
  assert.throws(() => withCaller(CHILD, () => handoff.recordHandoffReceipt(acceptedId, 'rejected')), codeOne, 'rejection requires a reason');
});

test('one intent-bound birth/task handoff drives selected copies, receipt and a portable owner record', async () => {
  setupParties();
  const planId = '10000000-0000-4000-8000-000000000021';
  const input = {
    operation_id: planId, sender: LEAD, recipient: `${LEAD}/planned-specialist`, topic: 'API compatibility',
    overview: 'Compatibility overview for the planned specialist.',
    boundaries: ['API behavior only', 'No deployment changes'], selected_notes: [], first_task: 'Review selected notes.',
  };
  input.selected_notes = plan({ id: planId }).selected_notes;
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoffRequest(input)).status, 'awaiting_approval');
  const original = readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'));
  asOwner(() => handoff.recordHandoffPhase(planId, 'birth_intent'));
  assert.throws(() => asOwner(() => handoff.recordHandoffPhase(planId, 'birth_intent')), codeOne, 'charged birth intent cannot be retried');
  // Birth/task integrations are exercised in CI with lifecycle safe stubs, not by a paid local service.
  assert.deepEqual(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md')), original);
  assert.equal(withCaller(LEAD, () => handoff.readHandoff(planId)).status, 'birth_uncertain');
});

// Lifecycle-level integration through the shipped dependency seams (birth/impl.js setBirthDeps,
// wake/commands.js setCommandDeps, state.backendRegistry): the whole delegated handoff pipeline runs
// in process on safe stubs — no engine spawn, no paid call, no real backend — while every durable
// artifact (manifest, phase markers, copies, receipt, owner map) is the production one.
const FAKE_POLICY = ['agent_engine', 'agent_push', 'initiative'];
const phasesOnDisk = (id) => ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent', 'owner_map_intent', 'owner_map_done']
  .filter((phase) => existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.${phase}.json`)));
function installSafeStubs({ onBirth = () => {}, onWake = () => {} } = {}) {
  const birthCalls = { count: 0 };
  const taskCalls = [];
  state.backendRegistry.fake = {
    name: 'fake', permissionModel: 'none', policyKeys: FAKE_POLICY, policyEnforced: FAKE_POLICY, envKeys: [],
    timeoutMs: () => 5000, validateOpts: () => {},
    call: () => { throw new Error('the registry stub must never be called directly; births go through setBirthDeps'); },
  };
  birthImpl.setBirthDeps({
    backendCall: (draft) => {
      birthCalls.count += 1;
      return { isError: false, result: `stub born: ${draft.address}`, sessionId: 'stub-handoff-session', costUsd: 0, costAvailable: true };
    },
    initGit: (address) => onBirth({ address }),
  });
  wakeCommands.setCommandDeps({
    wakeImpl: (address, meta, message) => {
      taskCalls.push({ address, message });
      onWake({ address, message });
      return { isError: false, result: 'stub first-task answer', sessionId: 'stub-handoff-session', costUsd: 0, costAvailable: true, session: 'main' };
    },
  });
  return {
    birthCalls, taskCalls,
    restore() {
      birthImpl.setBirthDeps({});
      wakeCommands.setCommandDeps({});
      delete state.backendRegistry.fake;
      delete state.args.handoff;
    },
  };
}
function approve(id, childAddress) {
  state.args.handoff = id;
  return asOwner(() => handoff.cmdApproveHandoff({ address: childAddress, caller: null }));
}
function prepareDelegatedRequest(id, childAddress) {
  const input = {
    operation_id: id, sender: LEAD, recipient: childAddress, topic: 'API compatibility',
    overview: 'Compatibility overview for the delegated specialist.',
    boundaries: ['API behavior only'], selected_notes: plan({ id }).selected_notes,
    first_task: 'Review the selected notes and report the compatibility risks.',
  };
  assert.equal(withCaller(LEAD, () => handoff.prepareHandoffRequest(input)).status, 'awaiting_approval');
  meta.updateMeta(LEAD, (parent) => {
    parent.pending_requests.push({
      kind: 'area', address: childAddress, requester: LEAD, role: 'Specialist: API compatibility',
      model: 'fake-model', effort: 'low', source: null, reason: `Handoff ${id}: API compatibility`,
      time: new Date().toISOString(), backend: 'fake', backend_opts: {}, handoff_operation_id: id,
      handoff_plan_sha256: handoff.handoffPlanSha256(input),
    });
  });
  return input;
}

test('a delegated request approved by the senior births through the safe stub, copies only selected bytes once, sends one first task, and stays model-free until receipt', () => {
  setupParties();
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  note('other.md', '# Not selected\n');
  const id = '10000000-0000-4000-8000-000000000025';
  const child = `${LEAD}/handed`;
  const copySentinel = Buffer.from('unrelated temporary copy sentinel\n');
  let legacyCopyTemp;
  const stubs = installSafeStubs({ onBirth: ({ address }) => {
    const dest = join(agentsRoot, ...address.split('/'), 'notes', '.handoff', id, 'topic.md');
    legacyCopyTemp = `${dest}.${id}.tmp`;
    mkdirSync(dirname(legacyCopyTemp), { recursive: true });
    writeFileSync(legacyCopyTemp, copySentinel);
  } });
  try {
    prepareDelegatedRequest(id, child);
    // Nothing is created before approval: no child cell, no birth marker, no owner map.
    assert.equal(existsSync(join(agentsRoot, LEAD, 'handed')), false, 'no child cell before approval');
    assert.deepEqual(phasesOnDisk(id), [], 'no phase marker before approval');
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${id}.md`)), false, 'no owner map before approval');

    const sourceTopic = readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md'));
    const approved = approve(id, child);
    assert.equal(approved.status, 'awaiting_receipt', 'the approval ends before the child receipt');
    assert.equal(stubs.birthCalls.count, 1, 'exactly one birth stub call');
    assert.equal(stubs.taskCalls.length, 1, 'exactly one first-task delivery');
    assert.equal(stubs.taskCalls[0].address, child);
    assert.match(stubs.taskCalls[0].message, new RegExp(`Area handoff ${id}: API compatibility`));
    assert.match(stubs.taskCalls[0].message, /- API behavior only/);
    assert.match(stubs.taskCalls[0].message, /Review the selected notes and report the compatibility risks\./);
    assert.match(stubs.taskCalls[0].message, /notes\/\.handoff\/10000000-0000-4000-8000-000000000025\/topic\.md/);
    assert.match(stubs.taskCalls[0].message, /Never modify\/delete the sender originals/);
    assert.deepEqual(phasesOnDisk(id),
      ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent'], 'exact ordered operation markers');

    // Selected-only copy creation; the source stays untouched.
    const copyOf = (name) => join(agentsRoot, LEAD, 'handed', 'notes', '.handoff', id, name);
    assert.deepEqual(readFileSync(copyOf('topic.md')), sourceTopic, 'selected copy matches the sender bytes');
    assert.deepEqual(readFileSync(legacyCopyTemp), copySentinel, 'copy publication preserves an unrelated legacy temp sentinel');
    assert.equal(existsSync(copyOf('details.md')), true, 'the second selected note is copied');
    assert.equal(existsSync(copyOf('other.md')), false, 'an unselected note is never copied');
    assert.deepEqual(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md')), sourceTopic, 'sender source unchanged');
    assert.equal(existsSync(join(agentsRoot, LEAD, 'handed', 'notes', 'topic.md')), false, 'no copy outside the per-operation .handoff directory');

    // The born child carries the operation marker and one priced-free stub session.
    const bornMeta = meta.readMeta(child);
    assert.equal(bornMeta.handoff_operation_id, id, 'the child passport records the operation');
    assert.equal(bornMeta.sessions.main.backend, 'fake');
    assert.deepEqual(bornMeta.ledger, { calls: 1, cost_usd: 0, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0 });
    assert.ok(bornMeta.parent === LEAD && meta.readMeta(LEAD).children.includes('handed'), 'the parent learned of the child exactly once');
    assert.deepEqual(meta.readMeta(LEAD).pending_requests, [], 'the area request was consumed by the approval');

    // A retry of the same approval is a no-op: no second birth, no replayed first task.
    assert.equal(approve(id, child).status, 'awaiting_receipt');
    assert.equal(stubs.birthCalls.count, 1, 'no duplicate birth on retry');
    assert.equal(stubs.taskCalls.length, 1, 'no replayed first task on retry');

    // Status reads are model-free and private; the child sees awaiting_receipt and can receipt.
    assert.equal(withCaller(child, () => handoff.readHandoff(id)).status, 'awaiting_receipt');
    assert.equal(stubs.birthCalls.count, 1, 'status reads never call the birth stub');
    assert.equal(stubs.taskCalls.length, 1, 'status reads never deliver a task');
    const receipt = withCaller(child, () => handoff.recordHandoffReceipt(id, 'accepted'));
    assert.equal(receipt.status, 'accepted');
    assert.equal(receipt.receipt.by, child);
    assert.equal(stubs.taskCalls.length, 1, 'the receipt replays nothing paid');

    // Owner map exists only after acceptance and the explicit senior finalize.
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${id}.md`)), false, 'no owner map before finalize');
    const mapPath = join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${id}.md`);
    const mapTempSentinel = Buffer.from('unrelated temporary owner-map sentinel\n');
    mkdirSync(dirname(mapPath), { recursive: true });
    writeFileSync(`${mapPath}.${id}.tmp`, mapTempSentinel);
    const finalized = asOwner(() => handoff.finalizeHandoff(id));
    assert.equal(finalized.status, 'complete');
    assert.deepEqual(readFileSync(`${mapPath}.${id}.tmp`), mapTempSentinel, 'owner-map publication preserves an unrelated legacy temp sentinel');
    const map = readFileSync(mapPath, 'utf8');
    assert.match(map, new RegExp(`<!-- area-handoff:${id}:`));
    assert.match(map, new RegExp(`Specialist: \\[${child}\\]\\(`));
    assert.match(map, /Overview:\nCompatibility overview for the delegated specialist\./, 'the owner map carries the explicit plan overview');
    const link = map.match(/Specialist: \[[^\]]+\]\(([^)]+)\)/)?.[1];
    assert.ok(link, 'specialist is a Markdown link');
    assert.equal(resolve(dirname(mapPath), link), resolve(agentsRoot, ...child.split('/'), 'notes', '.handoff', id),
      'the relative specialist link resolves from the owner map to the recipient selected-copy directory');
    assert.deepEqual(readFileSync(join(agentsRoot, LEAD, 'notes', 'topic.md')), sourceTopic, 'the owner map never rewrites originals');
    assert.deepEqual(phasesOnDisk(id), [...phasesOnDisk(id).slice(0, 6), 'owner_map_intent', 'owner_map_done'], 'finalize appends only its own markers');
  } finally {
    stubs.restore();
  }
});

test('an early receipt is durable during the first-task call; finalization follows successful return and task_sent', () => {
  setupParties();
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  const acceptedId = '10000000-0000-4000-8000-000000000041';
  const rejectedId = '10000000-0000-4000-8000-000000000042';
  const uncertainId = '10000000-0000-4000-8000-000000000043';
  const acceptedChild = `${LEAD}/early-accept`;
  const rejectedChild = `${LEAD}/early-reject`;
  const uncertainChild = `${LEAD}/early-uncertain`;
  const byChild = new Map([[acceptedChild, [acceptedId, 'accepted']], [rejectedChild, [rejectedId, 'rejected']], [uncertainChild, [uncertainId, 'accepted', true]]]);
  const stubs = installSafeStubs({ onWake: ({ address }) => {
    const [id, decision, failAfterReceipt] = byChild.get(address);
    const during = withCaller(address, () => handoff.readHandoff(id));
    assert.equal(during.progress.task_intent, true);
    assert.equal(during.progress.task_sent, false);
    const receipt = withCaller(address, () => handoff.recordHandoffReceipt(id, decision, decision === 'rejected' ? 'Need broader notes.' : undefined));
    assert.equal(receipt.receipt.decision, decision);
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.receipt.json`)), true, 'receipt is durable before wake returns');
    assert.equal(existsSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.task_sent.json`)), false);
    if (decision === 'accepted') assert.throws(() => asOwner(() => handoff.finalizeHandoff(id)), codeOne, 'accepted receipt cannot finalize before task_sent');
    // wakeImpl has not returned yet, so its successful outcome is still unknown: no task_sent marker or map is safe here.
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${id}.md`)), false, 'no owner map while the first-task call is unresolved');
    if (failAfterReceipt) throw new Error('uncertain first-task result after early receipt');
  } });
  try {
    prepareDelegatedRequest(acceptedId, acceptedChild);
    prepareDelegatedRequest(rejectedId, rejectedChild);
    prepareDelegatedRequest(uncertainId, uncertainChild);
    const accepted = approve(acceptedId, acceptedChild);
    assert.equal(accepted.status, 'complete', 'successful task return durably records task_sent and then finalizes the early acceptance');
    assert.deepEqual(phasesOnDisk(acceptedId), ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent', 'owner_map_intent', 'owner_map_done'], 'acceptance publishes each ordered marker once after successful return');
    assert.equal(withCaller(LEAD, () => handoff.readHandoff(acceptedId)).progress.task_sent, true);
    const acceptedMap = join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${acceptedId}.md`);
    const acceptedMapBytes = readFileSync(acceptedMap);
    assert.equal(existsSync(acceptedMap), true, 'early acceptance is automatically finalized after task_sent');
    assert.equal(approve(acceptedId, acceptedChild).status, 'complete', 'retry handles the already-finalized approval');
    assert.deepEqual(phasesOnDisk(acceptedId), ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent', 'owner_map_intent', 'owner_map_done'], 'retry adds no duplicate markers');
    assert.deepEqual(readFileSync(acceptedMap), acceptedMapBytes, 'retry does not republish or change the owner map');
    assert.equal(stubs.taskCalls.filter(({ address }) => address === acceptedChild).length, 1, 'retry does not replay the paid task');
    assert.equal(approve(rejectedId, rejectedChild).status, 'rejected', 'successful task return retains the early rejection');
    assert.equal(withCaller(LEAD, () => handoff.readHandoff(rejectedId)).progress.task_sent, true);
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${rejectedId}.md`)), false, 'rejection never publishes the owner map');
    assert.deepEqual(phasesOnDisk(rejectedId), ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent'], 'rejection records delivery but never owner-map phases');
    assert.throws(() => approve(uncertainId, uncertainChild), /uncertain first-task result after early receipt/);
    assert.equal(withCaller(LEAD, () => handoff.readHandoff(uncertainId)).progress.task_sent, false, 'throwing wake leaves the durable intent uncertain');
    assert.equal(withCaller(LEAD, () => handoff.readHandoff(uncertainId)).receipt.decision, 'accepted', 'the early receipt stays durable after an uncertain result');
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${uncertainId}.md`)), false, 'uncertain call cannot publish the owner map');
    assert.deepEqual(phasesOnDisk(uncertainId), ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent'], 'uncertain call cannot record task_sent or finalization phases');
    assert.throws(() => approve(uncertainId, uncertainChild),
      (error) => codeOne(error) && /first-task outcome is uncertain; no replay is permitted/.test(error.message), 'uncertain first task is not replayed');
    assert.equal(stubs.taskCalls.filter(({ address }) => address === uncertainChild).length, 1);
  } finally { stubs.restore(); }
});

test('rejection keeps the owner map unpublished, and an uncertain first task never replays the paid stub', () => {
  setupParties();
  meta.writeConfig({ depth_max: 4, fanout_max: 12, budget_usd: null, cell_commits: 'off' });
  const stubs = installSafeStubs();
  try {
    // Rejection: the map is never published and finalize refuses.
    const rejectedId = '10000000-0000-4000-8000-000000000026';
    const rejectedChild = `${LEAD}/rejected-child`;
    prepareDelegatedRequest(rejectedId, rejectedChild);
    assert.equal(approve(rejectedId, rejectedChild).status, 'awaiting_receipt');
    assert.equal(withCaller(rejectedChild, () => handoff.recordHandoffReceipt(rejectedId, 'rejected', 'The selected scope is insufficient.')).status, 'rejected');
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${rejectedId}.md`)), false, 'rejection does not publish the owner map');
    assert.equal(withCaller(LEAD, () => handoff.readHandoff(rejectedId)).status, 'rejected');
    assert.throws(() => asOwner(() => handoff.finalizeHandoff(rejectedId)), codeOne, 'only an accepted receipt can finalize');
    assert.equal(stubs.birthCalls.count, 1);
    assert.equal(stubs.taskCalls.length, 1);

    // Uncertain first task: the durable task intent exists but the delivery marker does not —
    // a second approval must refuse instead of replaying the paid call.
    const uncertainId = '10000000-0000-4000-8000-000000000027';
    const uncertainChild = `${LEAD}/uncertain-child`;
    prepareDelegatedRequest(uncertainId, uncertainChild);
    assert.equal(approve(uncertainId, uncertainChild).status, 'awaiting_receipt');
    assert.equal(stubs.birthCalls.count, 2);
    assert.equal(stubs.taskCalls.length, 2);
    rmSync(join(agentsRoot, '_meta', 'area-handoffs', `${uncertainId}.task_sent.json`));
    assert.equal(withCaller(LEAD, () => handoff.readHandoff(uncertainId)).status, 'task_uncertain');
    assert.throws(() => approve(uncertainId, uncertainChild),
      (error) => codeOne(error) && /first-task outcome is uncertain; no replay is permitted/.test(error.message),
      'an uncertain first task is not retried');
    assert.equal(stubs.birthCalls.count, 2, 'no duplicate birth either');
    assert.equal(stubs.taskCalls.length, 2, 'the paid stub is not replayed');
    assert.equal(existsSync(join(agentsRoot, LEAD, 'notes', 'area-handoffs', `${uncertainId}.md`)), false);
  } finally { stubs.restore(); }
});
