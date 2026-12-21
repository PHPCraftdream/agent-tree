import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandbox, useAgentsRoot } from '../helpers/lifecycle/fixture.js';
process.env.AT_MUTEX_WAIT_MS = '300';
const agentsRoot = sandbox('agent-tree-area-return-rollback-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const fx = await import('./fixtures.js');
const { parseProfileKtav } = await import('../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js');
const { state, meta, model, store, apply, LEAD, CHILD, OUTSIDER, hashOf, freshTree, writeNote, callCommand, nextOperationId, seedPrivate, readManifestFile, areaEvents, locks, cellRetire, outcome, journalRows, stepsOf: steps, copyDoneRow, childPath, parentPath, retiredWorld } = fx;

// ---- helpers ---------------------------------------------------------------

const codes = (run) => (run.machine?.findings ?? []).map((f) => f.code);
const mapPath = (id) => parentPath('area-handoffs', `${id}.md`);
const planOf = (manifest) => model.normalizeReturnPlan({
  operation_id: manifest.operation_id, specialist: manifest.specialist,
  parent: manifest.parent, topic: manifest.topic, selected_notes: manifest.selected_notes,
});
const prepareFresh = ({ notes = ['topic.md', 'details.md'], topic = 'T', id = nextOperationId(), resolve = new Map() } = {}) => {
  freshTree();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes, topic, resolve });
  return { id, manifest: readManifestFile(id) };
};
const seedAccepted = (id, journal) => seedPrivate(id, { decision: 'accepted', journal });
const passportPath = () => join(agentsRoot, '_meta', ...CHILD.split('/'), 'passport.json');
const nodeProfile = () => existsSync(childPath('agent.ktav'))
  ? parseProfileKtav(readFileSync(childPath('agent.ktav'), 'utf8'), `agent.ktav at ${CHILD}`)
  : JSON.parse(readFileSync(childPath('node.json'), 'utf8'));
// Materialize the interrupted-apply world: returned note bytes under the parent,
// the published owner map, and the specialist retired (passport + node.json).
function materialize(id, manifest, notes = ['topic.md', 'details.md']) {
  const plan = planOf(manifest);
  for (const note of plan.selected_notes.filter((n) => notes.includes(n.path))) {
    mkdirSync(dirname(parentPath(note.destination)), { recursive: true });
    writeFileSync(parentPath(note.destination), readFileSync(childPath('notes', note.path)));
  }
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), model.ownerMapBytes(plan));
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'retired' });
  const profile = nodeProfile();
  profile.state = 'retired';
  writeFileSync(childPath('node.json'), `${JSON.stringify(profile, null, 2)}\n`);
}
// Materialize the interrupted-apply FILES (parent notes + owner map) without
// touching the specialist; pairs with seeded journal rows.
function seedFiles(id, notes = ['topic.md']) {
  const manifest = readManifestFile(id);
  for (const note of notes) {
    mkdirSync(dirname(parentPath(note)), { recursive: true });
    writeFileSync(parentPath(note), readFileSync(childPath('notes', note)));
  }
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), model.ownerMapBytes(planOf(manifest)));
  return manifest;
}
const rollback = (id, caller = LEAD, extra = {}) =>
  callCommand({ argv: ['return', 'rollback', id], caller, ...extra });

// ---- 1. full rollback of an interrupted apply -------------------------------

test('1a full rollback reverts retire, map, and both notes; state rolled_back', () => {
  const { id, manifest } = prepareFresh();
  const childTopic = readFileSync(childPath('notes', 'topic.md'));
  const childDetails = readFileSync(childPath('notes', 'details.md'));
  const parentOriginal = readFileSync(parentPath('parent-note.md'));
  materialize(id, manifest);
  seedAccepted(id, [
    { step: 'copy_intent', status: 'done' },
    copyDoneRow('topic.md', 'topic.md'),
    copyDoneRow('details.md', 'details.md'),
    { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false },
    { step: 'map_done', status: 'done', created: true },
    { step: 'retire_intent', status: 'done', was_state: 'live' },
  ]);
  const run = rollback(id);
  assert.equal(run.error, null);
  assert.equal(run.result.status, 'rolled_back');
  assert.ok(run.result.reversed >= 3);
  assert.equal(run.result.reversed, 4);
  assert.equal(run.machine.reason_code, 'area_return_rolled_back');
  assert.equal(run.machine.exit_code, 0);
  assert.equal(run.machine.work_started, true);
  assert.equal(run.machine.reversed, run.result.reversed);
  assert.deepEqual(
    ['rollback_intent', 'rollback_retire', 'rollback_map', 'rollback_note', 'rolled_back'].filter((s) => steps(id).includes(s)),
    ['rollback_intent', 'rollback_retire', 'rollback_map', 'rollback_note', 'rolled_back']);
  assert.ok(!existsSync(parentPath('topic.md')));
  assert.ok(!existsSync(parentPath('details.md')));
  assert.ok(!existsSync(mapPath(id)));
  assert.ok(readFileSync(parentPath('parent-note.md')).equals(parentOriginal));
  assert.ok(readFileSync(childPath('notes', 'topic.md')).equals(childTopic));
  assert.ok(readFileSync(childPath('notes', 'details.md')).equals(childDetails));
  assert.equal(meta.readMeta(CHILD).state, 'live');
  assert.equal(nodeProfile().state, 'active');
  assert.ok(areaEvents().some((e) => e.operation_id === id && e.status === 'rolled_back'));
  assert.match(run.lines[0], /rolled back/);
});

// ---- 2. created-note from open intent; map owned via map_intent only ---------

test('2a intent rows alone drive rollback (no done rows, no retirement)', () => {
  const { id, manifest } = prepareFresh({ notes: ['topic.md'] });
  const childTopic = readFileSync(childPath('notes', 'topic.md'));
  writeFileSync(parentPath('topic.md'), childTopic);
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), model.ownerMapBytes(planOf(manifest)));
  seedAccepted(id, [
    { step: 'copy_note', status: 'intent', path: 'topic.md', destination: 'topic.md', existed: false },
    { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false },
  ]);
  const run = rollback(id);
  assert.equal(run.error, null);
  assert.equal(run.result.status, 'rolled_back');
  assert.equal(run.result.reversed, 2); // map + note; child never retired
  assert.ok(!existsSync(parentPath('topic.md')));
  assert.ok(!existsSync(mapPath(id)));
  assert.equal(meta.readMeta(CHILD).state, 'live');
  assert.ok(!steps(id).includes('rollback_retire'));
});

// ---- 3. no artifacts; idempotent second rollback ------------------------------

test('3a accepted with no artifacts rolls back nothing; repeat is a no-op', () => {
  const { id } = prepareFresh();
  seedAccepted(id, []);
  const first = rollback(id);
  assert.equal(first.error, null);
  assert.equal(first.result.status, 'rolled_back');
  assert.equal(first.result.reversed, 0);
  assert.equal(first.machine.work_started, true);
  const second = rollback(id);
  assert.equal(second.error, null);
  assert.equal(second.result.status, 'rolled_back');
  assert.equal(second.result.reversed, 0);
  assert.equal(second.machine.work_started, false);
  assert.equal(second.machine.reason_code, 'area_return_rolled_back');
  assert.match(second.lines[0], /rolled back/);
});

// ---- 4. artifacts vanished before rollback -----------------------------------

test('4a journal claims creations but targets are already gone: reversed 0', () => {
  const { id } = prepareFresh({ notes: ['topic.md'] });
  seedAccepted(id, [copyDoneRow('topic.md', 'topic.md'), { step: 'map_done', status: 'done', created: true }]);
  const run = rollback(id);
  assert.equal(run.error, null);
  assert.equal(run.result.status, 'rolled_back');
  assert.equal(run.result.reversed, 0);
  assert.ok(steps(id).includes('rollback_intent'));
  assert.ok(!steps(id).includes('rollback_note') && !steps(id).includes('rollback_map'));
});

// ---- 5. state and authorization refusals through the command layer ------------

test('5a completed return refuses rollback with exit 4 and no work', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'complete', status: 'done' }]);
  const run = rollback(id);
  assert.equal(run.error?.code, 4);
  assert.equal(run.machine.reason_code, 'area_return_completed_refused');
  assert.equal(run.machine.exit_code, 4);
  assert.equal(run.machine.work_started, false);
  assert.match(run.lines[0], /Refused: area_return_completed_refused/);
});

test('5b pending and rejected decisions refuse rollback as not accepted', () => {
  const pending = prepareFresh();
  let run = rollback(pending.id);
  assert.equal(run.error?.code, 4);
  assert.equal(run.machine.reason_code, 'area_return_not_accepted');
  assert.equal(run.machine.exit_code, 4);
  assert.equal(run.machine.work_started, false);
  const rejected = prepareFresh();
  seedPrivate(rejected.id, { decision: 'rejected' });
  run = rollback(rejected.id);
  assert.equal(run.error?.code, 4);
  assert.equal(run.machine.reason_code, 'area_return_not_accepted');
  assert.equal(run.machine.exit_code, 4);
});

test('5c unknown operation id refuses with operation_conflict finding', () => {
  freshTree();
  const id = nextOperationId();
  const run = rollback(id);
  assert.equal(run.error?.code, 4);
  assert.equal(run.machine.reason_code, 'area_return_unknown_operation');
  assert.equal(run.machine.exit_code, 4);
  assert.equal(run.machine.findings[0].code, 'operation_conflict');
});

test('5d outsider caller dies(1); extra operand dies(1)', () => {
  const { id } = prepareFresh();
  seedAccepted(id, []);
  let run = rollback(id, OUTSIDER);
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 1);
  assert.match(run.error.message, /not a party/);
  assert.equal(run.machine, null);
  run = rollback(id, LEAD, { argv: ['return', 'rollback', id, 'extra'] });
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 1);
  assert.equal(run.machine, null);
});

// ---- 6. preflight conflicts: nothing is modified, no rollback_intent row -------

// Shared preflight world: exact returned note + published map; each test then
// corrupts one target. The refusal reports the interrupted apply's already-durable
// work (exit 4, work_started true, partial true) with no rollback_intent row.
function preflightCase({ id }) {
  const run = rollback(id);
  assert.equal(run.error?.code, 4);
  assert.equal(run.machine.reason_code, 'area_return_conflict');
  assert.equal(run.machine.exit_code, 4);
  assert.equal(run.machine.work_started, true);
  assert.equal(run.machine.partial, true);
  assert.ok(codes(run).includes('unsafe_path') || ['note_conflict', 'map_conflict', 'specialist_missing'].some((c) => codes(run).includes(c)));
  assert.ok(!steps(id).includes('rollback_intent'));
  return run;
}
function preflightWorld(extra = []) {
  const { id, manifest } = prepareFresh();
  materialize(id, manifest);
  seedAccepted(id, [
    copyDoneRow('topic.md', 'topic.md'),
    { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false },
    ...extra,
  ]);
  return id;
}

test('6a edited returned note bytes conflict; foreign bytes preserved', () => {
  const id = preflightWorld();
  writeFileSync(parentPath('topic.md'), 'edited by someone else\n');
  const run = preflightCase({ id });
  assert.equal(codes(run)[0], 'note_conflict');
  assert.equal(readFileSync(parentPath('topic.md'), 'utf8'), 'edited by someone else\n');
});

test('6b returned note path occupied by a directory is unsafe', () => {
  const id = preflightWorld();
  rmSync(parentPath('topic.md'));
  mkdirSync(parentPath('topic.md'), { recursive: true });
  const run = preflightCase({ id });
  assert.equal(codes(run)[0], 'unsafe_path');
  rmSync(parentPath('topic.md'), { recursive: true, force: true });
});

test('6c unsafe ancestor above a resolved returned note path is unsafe', () => {
  const { id } = prepareFresh({
    notes: ['details.md'],
    resolve: new Map([['details.md', { action: 'path', destination: 'sub/details.md' }]]),
  });
  mkdirSync(dirname(parentPath('sub/details.md')), { recursive: true });
  writeFileSync(parentPath('sub/details.md'), readFileSync(childPath('notes', 'details.md')));
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), model.ownerMapBytes(planOf(readManifestFile(id))));
  seedAccepted(id, [
    copyDoneRow('details.md', 'sub/details.md'),
    { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false },
  ]);
  rmSync(parentPath('sub'), { recursive: true, force: true });
  writeFileSync(parentPath('sub'), 'not a directory\n'); // ancestor became a file
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('unsafe_path'));
  assert.equal(readFileSync(parentPath('sub'), 'utf8'), 'not a directory\n');
});

test('6d edited owner map conflicts; foreign bytes preserved', () => {
  const id = preflightWorld();
  writeFileSync(mapPath(id), 'foreign map\n');
  const run = preflightCase({ id });
  assert.equal(codes(run)[0], 'map_conflict');
  assert.equal(readFileSync(mapPath(id), 'utf8'), 'foreign map\n');
});

test('6e map path occupied by a directory is unsafe', () => {
  const id = preflightWorld();
  rmSync(mapPath(id));
  mkdirSync(mapPath(id), { recursive: true });
  const run = preflightCase({ id });
  assert.equal(codes(run)[0], 'unsafe_path');
  rmSync(mapPath(id), { recursive: true, force: true });
});

test('6f junctioned area-handoffs ancestor makes the map path unsafe', () => {
  const id = preflightWorld();
  rmSync(parentPath('area-handoffs'), { recursive: true, force: true });
  symlinkSync(childPath('notes'), parentPath('area-handoffs'), 'junction');
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('unsafe_path'));
});

test('6g removed specialist passport refuses with specialist_missing', () => {
  const id = preflightWorld();
  rmSync(passportPath());
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('specialist_missing'));
});

test('6h changed specialist identity (role) refuses with specialist_missing', () => {
  const id = preflightWorld();
  const role = `${meta.readMeta(CHILD).role}-changed`;
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), role });
  const profile = nodeProfile();
  profile.role = role;
  writeFileSync(childPath('node.json'), `${JSON.stringify(profile, null, 2)}\n`);
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('specialist_missing'));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('6i retirement outside the operation is not reverted', () => {
  const id = preflightWorld(); // journal has NO retire_intent row
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'retired' });
  const profile = nodeProfile();
  profile.state = 'retired';
  writeFileSync(childPath('node.json'), `${JSON.stringify(profile, null, 2)}\n`);
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('specialist_missing'));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('6j neither-live-nor-retired passport state refuses with specialist_missing', () => {
  const id = preflightWorld();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'weird' });
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('specialist_missing'));
  assert.equal(meta.readMeta(CHILD).state, 'weird');
});

test('6k passport leaf replaced by a directory blocks the passport read', () => {
  const id = preflightWorld();
  rmSync(passportPath());
  mkdirSync(passportPath(), { recursive: true });
  const run = preflightCase({ id });
  assert.ok(codes(run).includes('specialist_missing'));
});

// ---- 7. cell commits and the shared retirement primitive --------------------
test('commits: accept commits parent notes, owner map and specialist retirement before their done rows', () => {
  freshTree();
  const { id } = prepareFresh({ notes: ['topic.md', 'details.md'] });
  const commits = [];
  apply.setReturnDeps({ commit: (address, message) => commits.push({ address, message, steps: steps(id) }) });
  cellRetire.setCellRetireDeps({ commit: (address, message) => commits.push({ address, message, steps: steps(id) }) });
  let run;
  try { run = apply.decideReturn({ caller: null, id, decision: 'accepted' }); } finally { apply.setReturnDeps(); cellRetire.setCellRetireDeps(); }
  assert.equal(run.state.status, 'complete');
  assert.deepEqual(commits.map((c) => `${c.address}:${c.message}`), [
    `${LEAD}:area return: ${id} returned notes`, `${LEAD}:area return: ${id} owner map`, `${CHILD}:retire: mark cell retired`,
  ]);
  assert.ok(!commits[0].steps.includes('copied') && !commits[1].steps.includes('map_done') && !commits[2].steps.includes('retired'));
  const metaNow = meta.readMeta(CHILD), profile = nodeProfile();
  assert.equal(metaNow.node_id, profile.id);
  assert.deepEqual(metaNow.competencies ?? [], profile.competencies ?? []); assert.deepEqual(metaNow.boundaries ?? [], profile.boundaries ?? []);
});
test('commits: retry with existing files and done rows still commits notes, map and retirement', () => {
  freshTree();
  const { id, manifest } = prepareFresh();
  materialize(id, manifest);
  seedAccepted(id, [copyDoneRow('topic.md'), copyDoneRow('details.md'), { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false }, { step: 'map_done', status: 'done', created: true },
    { step: 'retire_intent', status: 'done', was_state: 'live' }]);
  const commits = [];
  apply.setReturnDeps({ commit: (address, message) => commits.push(`${address}:${message}`) });
  cellRetire.setCellRetireDeps({ commit: (address, message) => commits.push(`${address}:${message}`) });
  let run;
  try { run = apply.decideReturn({ caller: null, id, decision: 'accepted' }); } finally { apply.setReturnDeps(); cellRetire.setCellRetireDeps(); }
  assert.equal(run.state.status, 'complete');
  assert.deepEqual(commits, [`${LEAD}:area return: ${id} returned notes`,
    `${LEAD}:area return: ${id} owner map`, `${CHILD}:retire: mark cell retired`]);
});
test('commits: a cell-mutex timeout on the parent commit refuses area_return_locked and resume retries it', () => {
  freshTree();
  const { id } = prepareFresh();
  apply.setReturnDeps({ commit: () => { throw new state.MutexTimeoutError('cell mutex'); } });
  let error = null;
  try { apply.decideReturn({ caller: null, id, decision: 'accepted' }); } catch (caught) { error = caught; } finally { apply.setReturnDeps(); }
  assert.ok(error instanceof outcome.ReturnRefusal);
  assert.equal(error.reasonCode, 'area_return_locked'); assert.equal(error.workStarted, true);
  assert.equal(error.partial, true);
  assert.ok(existsSync(parentPath('topic.md')) && !existsSync(mapPath(id)));
  const retry = apply.decideReturn({ caller: null, id, decision: 'accepted' });
  assert.equal(retry.state.status, 'complete');
});
test('retirement: a born node without node.json adopts the journal-recorded id on accept', () => {
  freshTree();
  rmSync(childPath('node.json'));
  const m = meta.readMeta(CHILD); delete m.node_id; meta.writeMeta(CHILD, m);
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md'], topic: 'T' });
  apply.decideReturn({ caller: null, id, decision: 'accepted' });
  const profile = nodeProfile();
  assert.equal(profile.state, 'retired'); assert.equal(meta.readMeta(CHILD).node_id, profile.id);
  assert.equal(journalRows(id).find((r) => r.step === 'retire_intent' && r.status === 'done').adopted_id, profile.id);
});
test('rollback: a born node retired by this operation unretires via its adopted id', () => {
  freshTree();
  rmSync(childPath('node.json'));
  const m = meta.readMeta(CHILD); delete m.node_id; meta.writeMeta(CHILD, m);
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md'], topic: 'T' });
  const adopted = nextOperationId();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), node_id: adopted, state: 'retired', competencies: [], boundaries: [] });
  writeFileSync(childPath('node.json'), `${JSON.stringify({ schema_version: 1, id: adopted, role: m.role, state: 'retired' }, null, 2)}\n`);
  seedFiles(id);
  seedAccepted(id, [copyDoneRow('topic.md'), { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false }, { step: 'map_done', status: 'done', created: true },
    { step: 'retire_intent', status: 'done', was_state: 'live', adopted_id: adopted }]);
  const run = rollback(id);
  assert.equal(run.error, null); assert.equal(run.result.status, 'rolled_back');
  assert.equal(meta.readMeta(CHILD).state, 'live'); assert.equal(nodeProfile().state, 'active');
  assert.equal(meta.readMeta(CHILD).node_id, adopted);
  assert.ok(!existsSync(parentPath('topic.md')) && !existsSync(mapPath(id)));
});
test('retirement: a live session lock refuses resume with active_lock and honest partial, then retires after release', () => {
  freshTree();
  const id = nextOperationId();
  apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md'], topic: 'T' });
  seedFiles(id);
  seedAccepted(id, [copyDoneRow('topic.md'), { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false }, { step: 'map_done', status: 'done', created: true },
    { step: 'retire_intent', status: 'done', was_state: 'live' }]);
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } } });
  const token = locks.acquireLock(CHILD, 'main', 'test-call');
  let busy = null;
  try { apply.resumeReturn({ caller: null, id }); } catch (caught) { busy = caught; }
  finally { locks.releaseLock(CHILD, 'main', token); }
  assert.ok(busy instanceof outcome.ReturnRefusal);
  assert.equal(busy.reasonCode, 'area_return_blockers_present'); assert.equal(busy.workStarted, true);
  assert.equal(busy.partial, true);
  assert.equal(busy.findings[0].code, 'active_lock'); assert.equal(busy.findings[0].session, 'main');
  assert.equal(meta.readMeta(CHILD).state, 'live');
  const done = apply.resumeReturn({ caller: null, id });
  assert.equal(done.state.status, 'complete'); assert.equal(meta.readMeta(CHILD).state, 'retired');
});
test('rollback: a live session lock refuses the unretire without reversing; release then rollback commits', () => {
  const id = retiredWorld();
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), sessions: { main: { id: 'm', state: 'open', calls: 0, cost_usd: 0 } } });
  const token = locks.acquireLock(CHILD, 'main', 'test-call');
  let busy = null;
  try { apply.rollbackReturn({ caller: null, id }); } catch (caught) { busy = caught; }
  finally { locks.releaseLock(CHILD, 'main', token); }
  assert.ok(busy instanceof outcome.ReturnRefusal);
  assert.equal(busy.reasonCode, 'area_return_blockers_present'); assert.equal(busy.workStarted, true);
  assert.ok(existsSync(mapPath(id)) && existsSync(parentPath('topic.md')));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
  const commits = [];
  apply.setReturnDeps({ commit: (address, message) => commits.push({ address, message,
    mapGone: !existsSync(mapPath(id)), noteGone: !existsSync(parentPath('topic.md')), retired: meta.readMeta(CHILD).state === 'retired' }) });
  cellRetire.setCellRetireDeps({ commit: (address, message) => commits.push({ address, message,
    mapGone: !existsSync(mapPath(id)), noteGone: !existsSync(parentPath('topic.md')), retired: meta.readMeta(CHILD).state === 'retired' }) });
  let run;
  try { run = rollback(id); } finally { apply.setReturnDeps(); cellRetire.setCellRetireDeps(); }
  assert.equal(run.result.status, 'rolled_back');
  assert.deepEqual(commits.map((c) => `${c.address}:${c.message}`),
    [`${CHILD}:area return: ${id} rollback`, `${LEAD}:area return: ${id} rollback`]);
  assert.equal(commits[0].retired, false); assert.ok(commits[1].mapGone && commits[1].noteGone);
});
test('rollback: a passport failure during unretire restores the retired profile and refuses typed', () => {
  const id = retiredWorld();
  const retiredProfile = nodeProfile();
  const passportBefore = readFileSync(passportPath());
  cellRetire.setCellRetireDeps({ updatePassport: () => { throw new Error('injected unretire failure'); } });
  let error = null;
  try { apply.rollbackReturn({ caller: null, id }); } catch (caught) { error = caught; }
  finally { cellRetire.setCellRetireDeps(); }
  assert.ok(error instanceof outcome.ReturnRefusal);
  assert.equal(error.reasonCode, 'area_return_conflict');
  assert.equal(error.findings[0].code, 'specialist_missing'); assert.equal(error.workStarted, true);
  assert.equal(error.partial, true); assert.deepEqual(nodeProfile(), retiredProfile);
  assert.ok(readFileSync(passportPath()).equals(passportBefore));
  assert.ok(existsSync(mapPath(id)) && existsSync(parentPath('topic.md')));
  const retry = rollback(id);
  assert.equal(retry.error, null); assert.equal(retry.result.status, 'rolled_back');
});
test('retirement: a passport failure during retire restores the prior profile and refuses typed', () => {
  freshTree();
  const { id } = prepareFresh({ notes: ['topic.md'] });
  const priorProfile = nodeProfile();
  const passportBefore = readFileSync(passportPath());
  cellRetire.setCellRetireDeps({ updatePassport: () => { throw new Error('injected retire failure'); } });
  let error = null;
  try { apply.decideReturn({ caller: null, id, decision: 'accepted' }); } catch (caught) { error = caught; }
  finally { cellRetire.setCellRetireDeps(); }
  assert.ok(error instanceof outcome.ReturnRefusal);
  assert.equal(error.reasonCode, 'area_return_conflict');
  assert.equal(error.findings[0].code, 'specialist_missing'); assert.equal(error.workStarted, true);
  assert.equal(error.partial, true); assert.deepEqual(nodeProfile(), priorProfile);
  assert.ok(readFileSync(passportPath()).equals(passportBefore));
  assert.ok(!steps(id).includes('retired') && !steps(id).includes('complete'));
  const retry = apply.decideReturn({ caller: null, id, decision: 'accepted' });
  assert.equal(retry.state.status, 'complete');
});
