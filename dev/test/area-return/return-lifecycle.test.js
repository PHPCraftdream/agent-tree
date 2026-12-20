import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../helpers/lifecycle/fixture.js';
const agentsRoot = sandbox('agent-tree-area-return-lifecycle-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const fx = await import('./fixtures.js');
const specialistMod = await import('../../../skills/agent-new/assets/lib/views/cold/specialist.js');
const diagnoseMod = await import('../../../skills/agent-new/assets/lib/views/cold/diagnose.js');
const { state, meta, store, model, apply, commands, outcome, LEAD, CHILD, OTHER, OUTSIDER, hashOf, freshTree, createNode, writeNote, callCommand, nextOperationId, readManifestFile, seedPrivate, areaEvents } = fx;

const CELL = (address) => join(state.AGENTS_ROOT, ...address.split('/'));
const noteOf = (address, path) => readFileSync(join(CELL(address), 'notes', ...path.split('/')), 'utf8');
const decisionPath = (id) => store.decisionPath(id);
const journalBytes = (id) => readFileSync(store.journalPath(id), 'utf8');

function request(id, { notes = 'topic.md,details.md', topic = 'Child area', caller = CHILD, flags = {}, argv, rawArgv } = {}) {
  return callCommand({
    argv: argv ?? ['return', 'request', CHILD],
    flags: { notes, topic, operation: id, ...flags }, caller, rawArgv,
  });
}
function accept(id, caller = null, extra = {}) {
  return callCommand({ argv: ['return', 'accept', id], caller, ...extra });
}
function reject(id, { reason, caller = null } = {}) {
  return callCommand({ argv: ['return', 'reject', id], flags: reason === undefined ? {} : { reason }, caller });
}
function status(id, caller = null) {
  return callCommand({ argv: ['return', 'status', id], caller });
}
// Run an area-return invocation as the tree owner (no caller identity).
function owner(fn) { return fx.asOwner(fn); }

function writeTask(address, name) {
  mkdirSync(join(CELL(address), 'tasks'), { recursive: true });
  writeFileSync(join(CELL(address), 'tasks', name), 'task\n');
}
function setIdentity(address, role) {
  const m = meta.readMeta(address);
  meta.writeMeta(address, { ...m, role });
  const profile = { schema_version: 1, id: m.node_id, role, state: 'active' };
  writeFileSync(join(CELL(address), 'node.json'), `${JSON.stringify(profile, null, 2)}\n`);
}
// ---- 1. request ---------------------------------------------------------------

test('clean request as the specialist dies(5) with an awaiting-approval outcome and no mutation', () => {
  freshTree();
  const id = nextOperationId();
  const r = request(id);
  assert.equal(r.error?.code, 5);
  for (const [key, value] of Object.entries({ reason_code: 'area_return_requested', exit_code: 5, work_started: false, partial: false, paid_stage: 'not_started' })) assert.equal(r.machine[key], value);
  assert.deepEqual(r.machine.ids, { address: CHILD, operation_id: id });
  assert.equal(r.result.status, 'awaiting_approval');
  for (const value of Object.values(r.result.progress)) assert.equal(value, false);
  assert.ok(r.result.progress.copy_intent === false);
  assert.match(r.lines[0], /parent decision required/);
  assert.match(r.lines[0], /nothing in parent memory changed/);
  assert.ok(existsSync(store.manifestPath(id)));
  assert.ok(!existsSync(join(CELL(LEAD), 'notes', 'topic.md')) && !existsSync(join(CELL(LEAD), 'notes', 'details.md')));
  assert.equal(meta.readMeta(CHILD).state, 'live');
  assert.ok(!existsSync(join(CELL(LEAD), 'notes', 'area-handoffs')));
});

test('exact retry of a pending request is idempotent: same state, no duplicate journal or events', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  const manifestBefore = readFileSync(store.manifestPath(id));
  assert.ok(!existsSync(store.journalPath(id)));
  const r = request(id);
  assert.equal(r.error?.code, 5);
  assert.equal(r.result.status, 'awaiting_approval');
  assert.ok(readFileSync(store.manifestPath(id)).equals(manifestBefore));
  assert.ok(!existsSync(store.journalPath(id)));
  assert.equal(areaEvents().filter((e) => e.status === 'requested').length, 1);
});

test('retry with the same ID but a different plan is an operation conflict (exit 4)', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  const r = request(id, { notes: 'topic.md' });
  assert.equal(r.error?.code, 4);
  assert.equal(r.machine.reason_code, 'area_return_operation_conflict');
  assert.equal(r.machine.work_started, false);
  assert.equal(r.machine.findings[0].code, 'operation_conflict');
  const r2 = request(id, { topic: 'Other topic' });
  assert.equal(r2.error?.code, 4);
  assert.equal(r2.machine.reason_code, 'area_return_operation_conflict');
});

test('shorthand `area return <address>` with operation + notes flags prepares a pending request', () => {
  freshTree();
  const id = nextOperationId();
  const r = request(id, { argv: ['return', CHILD] });
  assert.equal(r.error?.code, 5);
  assert.equal(r.result.status, 'awaiting_approval');
  assert.deepEqual(r.machine.ids, { address: CHILD, operation_id: id });
});

test('own-work findings do not block the request, but block accept until cleared', () => {
  freshTree();
  const id = nextOperationId();
  writeTask(CHILD, 'open.md');
  const token = fx.locks.acquireLock(CHILD, 'main', 'test-call');
  let r, blocked;
  try {
    r = request(id, { notes: 'topic.md' });
    assert.equal(r.error?.code, 5);
    assert.ok(r.result.findings.some((f) => f.code === 'active_tasks'));
    assert.ok(r.machine.findings.some((f) => f.code === 'active_lock'));
    assert.ok(r.lines.some((line) => line.includes('active_lock')));
    blocked = owner(() => accept(id));
    assert.equal(blocked.error?.code, 4);
    assert.equal(blocked.machine.reason_code, 'area_return_blockers_present');
    assert.equal(blocked.machine.work_started, false);
    assert.ok(blocked.machine.findings.some((f) => f.code === 'active_lock'));
    assert.ok(!existsSync(decisionPath(id)) && !existsSync(join(CELL(LEAD), 'notes', 'topic.md')));
    assert.equal(meta.readMeta(CHILD).state, 'live');
  } finally { fx.locks.releaseLock(CHILD, 'main', token); }
  rmSync(join(CELL(CHILD), 'tasks', 'open.md'));
  const done = owner(() => accept(id));
  assert.equal(done.error, null);
  assert.equal(done.result.status, 'complete');
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('request scoping: only the specialist itself or the tree owner may request', () => {
  freshTree();
  const id = nextOperationId();
  const other = request(id, { caller: OTHER });
  assert.equal(other.error?.code, 1);
  assert.match(other.error.message, /only the specialist/);
  assert.equal(request(id, { caller: LEAD }).error?.code, 1);
  const owned = owner(() => request(id, { caller: null }));
  assert.equal(owned.error?.code, 5);
  assert.equal(owned.result.status, 'awaiting_approval');
});

test('request input usage: missing/invalid operands and flags die with exit 1', () => {
  freshTree();
  const id = nextOperationId();
  const cases = [
    () => request(id, { flags: { notes: 'topic.md', operation: undefined } }),
    () => request(id, { argv: ['return', 'request', CHILD, 'extra'] }),
    () => request(id, { argv: ['return', 'request', '../x'] }),
    () => request(id, { flags: { operation: 'not-a-uuid' } }),
    () => request(id, { flags: { 'on-conflict': 'nope' } }),
    () => request(id, { flags: { to: '../bad' } }),
    () => request(id, { flags: { resolve: 'nope.md=skip' } }),
    () => request(id, { rawArgv: ['--resolve'] }),
    () => request(id, { rawArgv: ['--resolve', 'topic.md=skip', '--resolve', 'topic.md=details.md'] }),
    () => request(id, { rawArgv: ['--resolve', 'topic.md=../bad'] }),
  ];
  for (const run of cases) {
    const r = run();
    assert.ok(r.error, `expected die for ${run}`);
    assert.equal(r.error.code, 1);
    assert.equal(r.machine, null);
  }
  // cleanup the successful-side effects: nothing prepared
  assert.ok(!existsSync(join(state.META_ROOT, 'area-returns')));
});

// ---- 2. status ---------------------------------------------------------------

test('status of an unknown operation is a clean absent result with a schema-1 JSON document', () => {
  freshTree();
  const id = nextOperationId();
  const r = status(id);
  assert.equal(r.error, null);
  assert.equal(r.lines[0], 'No area return operation found.');
  assert.deepEqual(r.result, { operation_id: id, status: 'absent', progress: {} });
  const json = callCommand({ argv: ['return', 'status', id], flags: { json: true } });
  assert.equal(json.error, null);
  assert.deepEqual(JSON.parse(json.lines[0]), { schema: 1, operation_id: id, status: 'absent', progress: {} });
  assert.equal(json.machine.reason_code, 'area_return_status_ok');
  assert.equal(json.machine.exit_code, 0);
  assert.deepEqual(json.machine.ids, { operation_id: id });
});

test('status of a pending operation is readable by the owner, parent and specialist', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  for (const caller of [null, LEAD, CHILD]) {
    const r = caller === null ? owner(() => status(id)) : status(id, caller);
    assert.equal(r.error, null);
    assert.equal(r.lines[0], `Area return ${id}: awaiting_approval.`);
    assert.equal(r.result.status, 'awaiting_approval');
    assert.equal(r.machine.reason_code, 'area_return_status_ok');
  }
});

test('status is party-scoped: outsiders are refused, but unknown IDs leak nothing', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  const outsider = status(id, OUTSIDER);
  assert.equal(outsider.error?.code, 1);
  assert.match(outsider.error.message, /not a party/);
  const unknown = status(nextOperationId(), OUTSIDER);
  assert.equal(unknown.error, null);
  assert.equal(unknown.result.status, 'absent');
  assert.equal(status(id, OTHER).error?.code, 1);
});

test('status with an extra operand dies with the usage message', () => {
  freshTree();
  const id = nextOperationId();
  const r = callCommand({ argv: ['return', 'status', id, 'extra'] });
  assert.equal(r.error?.code, 1);
  assert.equal(r.machine, null);
});

// ---- 3. reject ---------------------------------------------------------------

test('owner rejection is terminal: receipt recorded, nothing mutated, status rejected', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  const childTopic = noteOf(CHILD, 'topic.md');
  const r = owner(() => reject(id, { reason: 'scope not needed' }));
  assert.equal(r.error, null);
  assert.equal(r.result.status, 'rejected');
  assert.equal(r.machine.reason_code, 'area_return_rejected');
  assert.equal(r.machine.work_started, false);
  const receipt = JSON.parse(readFileSync(decisionPath(id), 'utf8'));
  assert.equal(receipt.decision + receipt.by + receipt.identity + receipt.reason, 'rejected' + 'user' + null + 'scope not needed');
  assert.equal(meta.readMeta(CHILD).state, 'live');
  assert.equal(noteOf(CHILD, 'topic.md'), childTopic);
  assert.equal(noteOf(LEAD, 'parent-note.md'), 'parent original\n');
  assert.ok(!existsSync(join(CELL(LEAD), 'notes', 'topic.md')));
  const s = owner(() => status(id));
  assert.equal(s.result.status, 'rejected');
});

test('reject retry idempotence and decision conflicts', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  owner(() => reject(id, { reason: 'scope not needed' }));
  const before = readFileSync(decisionPath(id));
  const again = owner(() => reject(id, { reason: 'scope not needed' }));
  assert.equal(again.error, null);
  assert.ok(readFileSync(decisionPath(id)).equals(before));
  const diff = owner(() => reject(id, { reason: 'different reason' }));
  assert.equal(diff.error?.code, 4);
  assert.equal(diff.machine.reason_code, 'area_return_decision_conflict');
  const acc = owner(() => accept(id));
  assert.equal(acc.error?.code, 4);
  assert.equal(acc.machine.reason_code, 'area_return_decision_conflict');
});

test('parent-agent rejection without --reason stores the parent identity; owner retry conflicts', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  const r = reject(id, { caller: LEAD });
  assert.equal(r.error, null);
  assert.equal(r.result.status, 'rejected');
  const receipt = JSON.parse(readFileSync(decisionPath(id), 'utf8'));
  assert.deepEqual([receipt.by, receipt.identity, receipt.reason], [LEAD, readManifestFile(id).parent_identity, null]);
  const retry = owner(() => reject(id, { reason: 'too late' }));
  assert.equal(retry.error?.code, 4);
  assert.equal(retry.machine.reason_code, 'area_return_decision_conflict');
});

test('reject permissions and unknown operations', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  assert.equal(reject(id, { caller: OUTSIDER }).error?.code, 1);
  assert.equal(reject(id, { caller: CHILD }).error?.code, 1);
  const unknown = owner(() => reject(nextOperationId(), { reason: 'x' }));
  assert.equal(unknown.error?.code, 4);
  assert.equal(unknown.machine.reason_code, 'area_return_unknown_operation');
  assert.throws(() => apply.decideReturn({ caller: null, id, decision: 'bogus' }),
    (e) => e.code === 1);
});

test('reject usage: extra operand and bare --reason die with exit 1', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  assert.equal(callCommand({ argv: ['return', 'reject', id, 'extra'] }).error?.code, 1);
  assert.equal(reject(id, { reason: true }).error?.code, 1);
});

// ---- 4. accept clean path + idempotence --------------------------------------

test('clean accept returns the notes, retires the child, publishes the owner map and completes', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  const childTopic = noteOf(CHILD, 'topic.md'), childDetails = noteOf(CHILD, 'details.md');
  const r = owner(() => accept(id));
  assert.equal(r.error, null);
  assert.equal(r.result.status, 'complete');
  for (const [key, value] of Object.entries({ reason_code: 'area_return_complete', exit_code: 0, work_started: true, partial: false, paid_stage: 'not_started' })) assert.equal(r.machine[key], value);
  assert.deepEqual(r.machine.ids, { operation_id: id });
  assert.match(r.lines[0], /complete: lead\/specialist returned to lead and retired; 2 note\(s\) returned\./);
  assert.equal(noteOf(LEAD, 'topic.md') + noteOf(LEAD, 'details.md') + noteOf(CHILD, 'topic.md'), childTopic + childDetails + childTopic);
  assert.equal(meta.readMeta(CHILD).state, 'retired');
  const node = JSON.parse(readFileSync(join(CELL(CHILD), 'node.json'), 'utf8'));
  assert.equal(node.state, 'retired');
  const map = readFileSync(join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`), 'utf8');
  assert.ok(map.includes(`<!-- area-return:${id}:`) && map.includes('Owner: [') && map.includes('Former specialist:'));
  const receipt = JSON.parse(readFileSync(decisionPath(id), 'utf8'));
  assert.equal(receipt.decision, 'accepted');
  const steps = store.readReturnJournal(id).map((row) => row.step);
  for (const step of ['copy_intent', 'copy_note', 'copied', 'map_intent', 'map_done', 'retire_intent', 'retired', 'complete']) assert.ok(steps.includes(step), `journal missing ${step}`);
  const kinds = areaEvents().map((e) => e.status);
  for (const kind of ['requested', 'accepted', 'copied', 'map_published', 'retired', 'complete']) assert.ok(kinds.includes(kind), `events missing ${kind}`);
});

test('exact accept retry is a no-op with work_started false and no duplicated artifacts', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  owner(() => accept(id));
  const journal = journalBytes(id);
  const map = readFileSync(join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`));
  const topic = readFileSync(join(CELL(LEAD), 'notes', 'topic.md'));
  const r = owner(() => accept(id));
  assert.equal(r.error, null);
  assert.equal(r.machine.reason_code, 'area_return_complete');
  assert.equal(r.machine.work_started, false);
  assert.equal(r.result.applied, false);
  assert.ok(journalBytes(id) === journal
    && readFileSync(join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`)).equals(map)
    && readFileSync(join(CELL(LEAD), 'notes', 'topic.md')).equals(topic));
  assert.equal(areaEvents().filter((e) => e.status === 'complete').length, 1);
});

test('resume after complete reports already complete without applying anything', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  owner(() => accept(id));
  const r = owner(() => callCommand({ argv: ['return', 'resume', id] }));
  assert.equal(r.error, null);
  assert.equal(r.result.applied, false);
  assert.equal(r.machine.reason_code, 'area_return_complete');
  assert.equal(r.machine.work_started, false);
  assert.match(r.lines[0], /already complete/);
});

test('accept with an explicit --resolve skip preserves the conflicting parent note and maps only copies', () => {
  freshTree();
  writeNote(LEAD, 'details.md', '# Parent details\n');
  const id = nextOperationId();
  request(id, { notes: 'details.md', flags: { resolve: 'details.md=skip' } });
  const parentBytes = noteOf(LEAD, 'details.md');
  const childBytes = noteOf(CHILD, 'details.md');
  const r = accept(id, LEAD);
  assert.equal(r.error, null);
  assert.equal(r.result.status, 'complete');
  assert.deepEqual(r.result.notes, [{ path: 'details.md', destination: null }]);
  assert.equal(noteOf(LEAD, 'details.md'), parentBytes);
  assert.equal(noteOf(CHILD, 'details.md'), childBytes);
  const map = readFileSync(join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`), 'utf8');
  assert.ok(!map.includes('details.md') && map.includes('Returned notes:'));
});

test('identical parent and child notes are adopted without a copy and listed in the map', () => {
  freshTree();
  writeNote(CHILD, 'same.md', 'same\n');
  writeNote(LEAD, 'same.md', 'same\n');
  const id = nextOperationId();
  request(id, { notes: 'same.md' });
  const before = readFileSync(join(CELL(LEAD), 'notes', 'same.md'));
  const r = owner(() => accept(id));
  assert.equal(r.error, null);
  assert.equal(r.result.status, 'complete');
  assert.ok(readFileSync(join(CELL(LEAD), 'notes', 'same.md')).equals(before));
  const row = store.readReturnJournal(id).find((x) => x.step === 'copy_note' && x.status === 'done' && x.path === 'same.md');
  assert.equal(row.created, false);
  const map = readFileSync(join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`), 'utf8');
  assert.ok(map.includes('same.md'));
});

test('a --resolve rename returns the note under a new parent path and preserves the original', () => {
  freshTree();
  writeNote(LEAD, 'details.md', '# Parent details\n');
  const id = nextOperationId();
  const r = request(id, {
    notes: 'details.md', flags: { },
    rawArgv: ['--resolve', 'details.md=returned/details.md'],
  });
  assert.equal(r.error?.code, 5);
  assert.deepEqual(r.result.notes, [{ path: 'details.md', destination: 'returned/details.md' }]);
  owner(() => accept(id));
  assert.equal(noteOf(LEAD, 'returned/details.md'), noteOf(CHILD, 'details.md'));
  assert.equal(noteOf(LEAD, 'details.md'), '# Parent details\n');
  const map = readFileSync(join(CELL(LEAD), 'notes', 'area-handoffs', `${id}.md`), 'utf8');
  assert.ok(map.includes('returned/details.md'));
});

test('--on-conflict skip resolves a differing parent note to destination null', () => {
  freshTree();
  writeNote(LEAD, 'details.md', '# Parent details\n');
  const id = nextOperationId();
  const r = request(id, { notes: 'details.md', flags: { 'on-conflict': 'skip' } });
  assert.equal(r.error?.code, 5);
  assert.equal(r.result.notes[0].destination, null);
  const parentBytes = noteOf(LEAD, 'details.md');
  const acc = owner(() => accept(id));
  assert.equal(acc.error, null);
  assert.equal(noteOf(LEAD, 'details.md'), parentBytes);
});

// ---- 5. blockers and conflicts between request and accept --------------------

test('a parent-side conflict introduced after the request blocks accept, then clears once removed', () => {
  freshTree();
  const id = nextOperationId();
  request(id, { notes: 'topic.md' });
  writeNote(LEAD, 'topic.md', 'changed parent\n');
  const r = owner(() => accept(id));
  assert.equal(r.error?.code, 4);
  assert.equal(r.machine.reason_code, 'area_return_blockers_present');
  assert.ok(r.machine.findings.some((f) => f.code === 'note_conflict'));
  assert.ok(!existsSync(decisionPath(id)));
  assert.equal(noteOf(LEAD, 'topic.md'), 'changed parent\n');
  assert.equal(noteOf(CHILD, 'topic.md') + meta.readMeta(CHILD).state, '# Child topic\nlive');
  rmSync(join(CELL(LEAD), 'notes', 'topic.md'));
  const retry = owner(() => accept(id));
  assert.equal(retry.error, null);
  assert.equal(retry.result.status, 'complete');
  assert.equal(noteOf(LEAD, 'topic.md'), '# Child topic\n');
});

test('a specialist source note edited after the request blocks accept and keeps the edit', () => {
  freshTree();
  const id = nextOperationId();
  request(id, { notes: 'details.md' });
  writeNote(CHILD, 'details.md', 'child edited\n');
  const r = owner(() => accept(id));
  assert.equal(r.error?.code, 4);
  assert.equal(r.machine.reason_code, 'area_return_blockers_present');
  assert.ok(r.machine.findings.some((f) => f.code === 'source_changed'));
  assert.ok(!existsSync(decisionPath(id)) && !existsSync(join(CELL(LEAD), 'notes', 'details.md')));
  assert.equal(noteOf(CHILD, 'details.md'), 'child edited\n');
});

test('identity drift on either party blocks accept with parent_missing and specialist_missing', () => {
  freshTree();
  const id = nextOperationId();
  request(id, { notes: 'topic.md' });
  setIdentity(LEAD, 'new-lead');
  setIdentity(CHILD, 'new-specialist');
  const r = owner(() => accept(id));
  assert.equal(r.error?.code, 4);
  assert.equal(r.machine.reason_code, 'area_return_blockers_present');
  const codes = r.machine.findings.map((f) => f.code);
  assert.ok(codes.includes('parent_missing') && codes.includes('specialist_missing'));
  assert.ok(!existsSync(decisionPath(id)));
});

test('accept permissions, unknown operations and usage die correctly', () => {
  freshTree();
  const id = nextOperationId();
  request(id);
  assert.equal(accept(id, OUTSIDER).error?.code, 1);
  assert.equal(accept(id, CHILD).error?.code, 1);
  const unknown = owner(() => accept(nextOperationId()));
  assert.equal(unknown.error?.code, 4);
  assert.equal(unknown.machine.reason_code, 'area_return_unknown_operation');
  assert.equal(callCommand({ argv: ['return', 'accept', id, 'extra'] }).error?.code, 1);
  assert.throws(() => apply.decideReturn({ caller: null, id, decision: 'bogus' }), (e) => e.code === 1);
});

// ---- 6. specialist search and diagnosis after return -------------------------

test('specialist search finds the live specialist by role and loses it after the return', () => {
  freshTree();
  const id = nextOperationId();
  const search = () => specialistMod.specialistSearch({ parsedArgs: { _: ['search', 'role-lead/specialist'] }, caller: null, output: () => { } });
  assert.ok(search().matches.some((m) => m.address === CHILD));
  request(id, { notes: 'topic.md' });
  owner(() => accept(id));
  const after = search();
  assert.equal(after.status, 'no_match');
  assert.ok(!after.matches.some((m) => m.address === CHILD));
});

test('handoff diagnose after a completed return reports no owner_specialist_missing finding', () => {
  freshTree();
  const id = nextOperationId();
  request(id, { notes: 'topic.md' });
  owner(() => accept(id));
  const r = callCommand({ command: diagnoseMod.cmdHandoffDiagnose, argv: ['handoff', 'diagnose'], caller: null });
  const findings = r.error ? (r.machine?.findings ?? []) : r.result.findings;
  assert.ok(!findings.some((f) => f.code === 'owner_specialist_missing'), JSON.stringify(findings));
});
