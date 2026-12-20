import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sandbox, useAgentsRoot } from '../helpers/lifecycle/fixture.js';
process.env.AT_MUTEX_WAIT_MS = '300';
const agentsRoot = sandbox('agent-tree-area-return-resume-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const fx = await import('./fixtures.js');
const { state, meta, model, store, scan, apply, outcome, LEAD, CHILD, OTHER, OUTSIDER, hashOf, freshTree, writeNote, createNode, nextOperationId, seedPrivate, appendJournalLines, holdReturnMutex, releaseReturnMutex, readManifestFile } = fx;

// ---- helpers ---------------------------------------------------------------

const attempt = (fn) => { try { return { result: fn(), error: null }; } catch (error) { return { result: null, error }; } };
const codes = (run) => run.error.findings.map((f) => f.code);
function returnRefusal(run, reason, flags = {}) {
  assert.ok(run.error instanceof outcome.ReturnRefusal, `expected ReturnRefusal, got ${run.error}`);
  assert.equal(run.error.reasonCode, reason);
  for (const key of ['workStarted', 'partial', 'exitCode']) if (key in flags) assert.equal(run.error[key], flags[key]);
}
const prepareFresh = ({ notes = ['topic.md'], topic = 'Topic', id = nextOperationId(), resolve = new Map(), onConflict = 'fail' } = {}) => {
  freshTree();
  const res = apply.prepareReturn({ caller: { agent: CHILD }, operation: id, address: CHILD, notes, topic, resolve, onConflict });
  return { id, res, manifest: readManifestFile(id) };
};
const planOf = (manifest) => model.normalizeReturnPlan({
  operation_id: manifest.operation_id, specialist: manifest.specialist,
  parent: manifest.parent, topic: manifest.topic, selected_notes: manifest.selected_notes,
});
const seedAccepted = (id, journal) => seedPrivate(id, { decision: 'accepted', journal });
const parentPath = (...parts) => join(agentsRoot, LEAD, 'notes', ...parts);
const mapPath = (id) => parentPath('area-handoffs', `${id}.md`);
const childPath = (...parts) => join(agentsRoot, ...CHILD.split('/'), ...parts);
const copyDoneRow = (notePath = 'topic.md', dest = 'topic.md', extra = {}) => ({
  step: 'copy_note', status: 'done', path: notePath, destination: dest, created: true, existed: false,
  sha256: hashOf(readFileSync(childPath('notes', notePath))), ...extra,
});
const journalRows = (id) => readFileSync(store.journalPath(id), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const passportPath = () => join(agentsRoot, '_meta', ...CHILD.split('/'), 'passport.json');
const resume = (id, caller = null) => attempt(() => apply.resumeReturn({ caller, id }));
function seedPreRetired(id, manifest, extra = []) {
  const childBytes = readFileSync(childPath('notes', 'topic.md'));
  mkdirSync(dirname(parentPath('topic.md')), { recursive: true });
  writeFileSync(parentPath('topic.md'), childBytes);
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), model.ownerMapBytes(planOf(manifest)));
  seedAccepted(id, [
    { step: 'retire_intent', status: 'done' }, copyDoneRow(),
    { step: 'copied', status: 'done' },
    { step: 'map_intent', status: 'done', existed: false },
    { step: 'map_done', status: 'done', created: true }, ...extra,
  ]);
  return childBytes;
}

// ---- 1. terminal states, unknown operations, authorization ------------------

test('1a resume with complete journal is a no-op', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'complete', status: 'done' }]);
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
  assert.equal(run.result.alreadyComplete, true);
  assert.equal(run.result.applied, false);
  assert.equal(run.result.changed, false);
  assert.equal(run.result.state.progress.complete, true);
});

test('1b rolled_back refuses as already resolved', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'rolled_back', status: 'done' }]);
  const run = resume(id);
  returnRefusal(run, 'area_return_already_resolved', { workStarted: false });
});

test('1c resume without an accepted decision refuses', () => {
  const { id } = prepareFresh();
  const run = resume(id);
  returnRefusal(run, 'area_return_not_accepted', { workStarted: false });
});

test('1d resume of an unknown operation id refuses with operation_conflict', () => {
  freshTree();
  const id = nextOperationId();
  const run = resume(id);
  returnRefusal(run, 'area_return_unknown_operation', { workStarted: false });
  assert.equal(codes(run)[0], 'operation_conflict');
  assert.equal(run.error.ids.operation_id, id);
});

test('1e outsider cannot resume; bogus decision dies with exit 1', () => {
  const { id } = prepareFresh();
  seedAccepted(id, []);
  const run = resume(id, { agent: OUTSIDER });
  assert.ok(run.error instanceof state.EngineDie && run.error.code === 1);
  assert.match(run.error.message, /not a party/);
  const decide = attempt(() => apply.decideReturn({ caller: null, id, decision: 'bogus' }));
  assert.ok(decide.error instanceof state.EngineDie && decide.error.code === 1);
});

// ---- 2. copy_note done-row verification branches ----------------------------

test('2a prior copied note missing at destination conflicts, prior work reported', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, copyDoneRow()]);
  rmSync(parentPath('topic.md'), { force: true });
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict', { workStarted: true, partial: true });
  assert.equal(codes(run)[0], 'note_conflict');
});

test('2b prior copied note replaced by a directory conflicts', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, copyDoneRow()]);
  rmSync(parentPath('topic.md'), { force: true });
  mkdirSync(parentPath('topic.md'), { recursive: true });
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'note_conflict');
  rmSync(parentPath('topic.md'), { recursive: true, force: true });
});

test('2c prior copied note edited afterwards conflicts; foreign bytes preserved', () => {
  const { id } = prepareFresh();
  const childBytes = readFileSync(childPath('notes', 'topic.md'));
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, copyDoneRow()]);
  writeFileSync(parentPath('topic.md'), 'changed\n');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'note_conflict');
  assert.equal(readFileSync(parentPath('topic.md'), 'utf8'), 'changed\n');
  assert.ok(readFileSync(childPath('notes', 'topic.md')).equals(childBytes));
});

test('2d restored destination completes the return with prior progress', () => {
  const { id, manifest } = prepareFresh();
  const childBytes = readFileSync(childPath('notes', 'topic.md'));
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, copyDoneRow()]);
  writeFileSync(parentPath('topic.md'), childBytes);
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
  assert.ok(existsSync(mapPath(id)));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
  const steps = journalRows(id).map((r) => `${r.step}:${r.status}`);
  for (const want of ['copy_note:done', 'copied:done', 'map_done:done', 'retire_intent:done', 'retired:done', 'complete:done']) {
    assert.ok(steps.includes(want), `missing journal row ${want}`);
  }
  assert.equal(manifest.operation_id, id);
});

// ---- 3. source failure branches (journal holds retire_intent only) ----------

test('3a missing source note refuses with source_changed, no prior work', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  rmSync(childPath('notes', 'topic.md'));
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict', { workStarted: false, partial: false });
  assert.equal(codes(run)[0], 'source_changed');
});

test('3b source note replaced by a directory refuses with source_changed', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  rmSync(childPath('notes', 'topic.md'));
  mkdirSync(childPath('notes', 'topic.md'), { recursive: true });
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'source_changed');
  rmSync(childPath('notes', 'topic.md'), { recursive: true, force: true });
});

test('3c changed source bytes refuse; original plan hash mismatched, bytes kept', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  writeFileSync(childPath('notes', 'topic.md'), 'rewritten\n');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'source_changed');
  assert.equal(readFileSync(childPath('notes', 'topic.md'), 'utf8'), 'rewritten\n');
});

test('3d junctioned notes directory makes the source path unsafe', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  renameSync(childPath('notes'), childPath('notes-real'));
  symlinkSync(childPath('notes-real'), childPath('notes'), 'junction');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict', { workStarted: false });
  assert.equal(codes(run)[0], 'unsafe_path');
});

// ---- 4. destination pre-existing branches ------------------------------------

test('4a destination directory refuses with unsafe_path', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  mkdirSync(parentPath('topic.md'), { recursive: true });
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict', { workStarted: false });
  assert.equal(codes(run)[0], 'unsafe_path');
  rmSync(parentPath('topic.md'), { recursive: true, force: true });
});

test('4b differing destination bytes refuse with note_conflict, foreign preserved', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  writeFileSync(parentPath('topic.md'), 'different\n');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'note_conflict');
  assert.equal(readFileSync(parentPath('topic.md'), 'utf8'), 'different\n');
});

test('4c identical destination plus open copy intent adopts progress and completes', () => {
  const { id } = prepareFresh();
  const childBytes = readFileSync(childPath('notes', 'topic.md'));
  seedAccepted(id, [
    { step: 'retire_intent', status: 'done' },
    { step: 'copy_note', status: 'intent', path: 'topic.md', destination: 'topic.md', existed: false },
  ]);
  writeFileSync(parentPath('topic.md'), childBytes);
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
  const doneRow = journalRows(id).find((r) => r.step === 'copy_note' && r.status === 'done');
  assert.equal(doneRow.created, true);
  assert.equal(doneRow.existed, true);
  assert.equal(meta.readMeta(CHILD).state, 'retired');
  assert.ok(existsSync(mapPath(id)));
});

// ---- 5. owner-map branches ----------------------------------------------------

test('5a junctioned area-handoffs directory makes the map path unsafe', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  mkdirSync(dirname(parentPath('area-handoffs')), { recursive: true });
  symlinkSync(childPath('notes'), parentPath('area-handoffs'), 'junction');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'unsafe_path');
});

test('5b map path occupied by a directory refuses with unsafe_path', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  mkdirSync(mapPath(id), { recursive: true });
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'unsafe_path');
  rmSync(mapPath(id), { recursive: true, force: true });
});

test('5c foreign map bytes refuse with map_conflict and are preserved', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), 'foreign map\n');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'map_conflict');
  assert.equal(readFileSync(mapPath(id), 'utf8'), 'foreign map\n');
  assert.equal(meta.readMeta(CHILD).state, 'live');
});

test('5d pre-existing identical map is adopted without rewriting', () => {
  const { id, manifest } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  const expected = model.ownerMapBytes(planOf(manifest));
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), expected);
  const run = resume(id);
  assert.equal(run.error, null);
  assert.ok(readFileSync(mapPath(id)).equals(expected));
  const mapDone = journalRows(id).find((r) => r.step === 'map_done' && r.status === 'done');
  assert.equal(mapDone.created, false);
  assert.equal(run.result.state.status, 'complete');
});

test('5e crash after map write, before map_done, resumes and records created true', () => {
  const { id, manifest } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, { step: 'map_intent', status: 'done', existed: false }]);
  const expected = model.ownerMapBytes(planOf(manifest));
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), expected);
  const run = resume(id);
  assert.equal(run.error, null);
  const mapDone = journalRows(id).find((r) => r.step === 'map_done' && r.status === 'done');
  assert.equal(mapDone.created, true);
  assert.ok(existsSync(mapPath(id)));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('5f map_done with matching map present skips republication', () => {
  const { id, manifest } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, { step: 'map_done', status: 'done', created: true }]);
  mkdirSync(dirname(mapPath(id)), { recursive: true });
  writeFileSync(mapPath(id), model.ownerMapBytes(planOf(manifest)));
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
});

test('5g map_done claims creation but the map is missing', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, { step: 'map_done', status: 'done', created: true }]);
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'map_conflict');
  assert.match(run.error.findings[0].detail, /missing/);
  assert.equal(meta.readMeta(CHILD).state, 'live');
});

test('5h map_intent claims pre-existing map that disappeared', () => {
  const { id } = prepareFresh();
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }, { step: 'map_intent', status: 'done', existed: true }]);
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'map_conflict');
  assert.equal(meta.readMeta(CHILD).state, 'live');
});

// ---- 6. retirement branches ----------------------------------------------------

test('6a unavailable passport refuses with specialist_missing', () => {
  const { id, manifest } = prepareFresh();
  seedPreRetired(id, manifest);
  rmSync(passportPath());
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict', { workStarted: true, partial: true });
  assert.equal(codes(run)[0], 'specialist_missing');
});

test('6b corrupt node.json profile refuses with specialist_missing', () => {
  const { id, manifest } = prepareFresh();
  seedPreRetired(id, manifest);
  writeFileSync(childPath('node.json'), '{"schema_version":1');
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'specialist_missing');
});

test('6c passport state neither live nor retired refuses', () => {
  const { id, manifest } = prepareFresh();
  seedPreRetired(id, manifest);
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'weird' });
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict');
  assert.equal(codes(run)[0], 'specialist_missing');
});

test('6d half-retired passport finishes: profile rewritten to retired', () => {
  const { id, manifest } = prepareFresh();
  seedPreRetired(id, manifest);
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'retired' });
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
  assert.equal(JSON.parse(readFileSync(childPath('node.json'), 'utf8')).state, 'retired');
  assert.ok(journalRows(id).some((r) => r.step === 'retired' && r.status === 'done'));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('6e passport and profile already retired complete without rewriting', () => {
  const { id, manifest } = prepareFresh();
  seedPreRetired(id, manifest);
  meta.writeMeta(CHILD, { ...meta.readMeta(CHILD), state: 'retired' });
  const profile = JSON.parse(readFileSync(childPath('node.json'), 'utf8'));
  profile.state = 'retired';
  writeFileSync(childPath('node.json'), `${JSON.stringify(profile, null, 2)}\n`);
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
  assert.ok(journalRows(id).some((r) => r.step === 'retired' && r.status === 'done'));
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

test('6f live retirement retires passport and node.json on resume', () => {
  const { id, manifest } = prepareFresh();
  seedPreRetired(id, manifest);
  const run = resume(id);
  assert.equal(run.error, null);
  assert.equal(run.result.state.status, 'complete');
  assert.equal(JSON.parse(readFileSync(childPath('node.json'), 'utf8')).state, 'retired');
  assert.equal(meta.readMeta(CHILD).state, 'retired');
});

// ---- 7. resume blockers and the global return mutex ----------------------------

test('7a open task briefs block resume before any work starts', () => {
  const { id } = prepareFresh();
  seedAccepted(id, []);
  mkdirSync(childPath('tasks'), { recursive: true });
  writeFileSync(childPath('tasks', 'open.md'), 'open brief\n');
  const run = resume(id);
  returnRefusal(run, 'area_return_blockers_present', { workStarted: false, partial: false });
  assert.ok(codes(run).includes('active_tasks'));
  assert.equal(meta.readMeta(CHILD).state, 'live');
  assert.equal(run.result, null);
});

test('7b a held return mutex makes prepareReturn refuse area_return_locked', () => {
  const { id } = prepareFresh();
  holdReturnMutex();
  let run;
  try {
    run = attempt(() => apply.prepareReturn({ caller: { agent: CHILD }, operation: nextOperationId(), address: CHILD, notes: [], topic: 'T' }));
  } finally {
    releaseReturnMutex();
  }
  returnRefusal(run, 'area_return_locked', { exitCode: 4, workStarted: false, partial: false });
  assert.ok(existsSync(store.manifestPath(id)) || !readManifestFile(id));
});

// ---- 8. no partial modifications on pre-call refusals ---------------------------

test('8a pre-call refusals leave the child area byte-identical', () => {
  const { id } = prepareFresh({ notes: ['topic.md', 'details.md'] });
  seedAccepted(id, [{ step: 'retire_intent', status: 'done' }]);
  rmSync(childPath('notes', 'topic.md'));
  const before = readFileSync(childPath('notes', 'details.md'));
  const run = resume(id);
  returnRefusal(run, 'area_return_conflict', { workStarted: false, partial: false });
  assert.equal(codes(run)[0], 'source_changed');
  assert.ok(readFileSync(childPath('notes', 'details.md')).equals(before));
  assert.ok(!existsSync(parentPath('topic.md')));
  assert.ok(!existsSync(parentPath('details.md')));
  assert.ok(!existsSync(mapPath(id)));
});

test('9a exact retry of a request with a skip resolve map is idempotent', () => {
  freshTree();
  const id = nextOperationId();
  const base = { caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md', 'details.md'], topic: 'T' };
  const skip = new Map([['details.md', { action: 'skip' }]]);
  assert.equal(apply.prepareReturn({ ...base, resolve: skip }).created, true);
  const second = apply.prepareReturn({ ...base, resolve: skip });
  assert.equal(second.state.status, 'awaiting_approval');
  assert.equal(second.created, false);
});
test('9b rename resolve retries match; a different destination conflicts', () => {
  freshTree();
  const id = nextOperationId();
  const base = { caller: { agent: CHILD }, operation: id, address: CHILD, notes: ['topic.md', 'details.md'], topic: 'T' };
  const rename = new Map([['details.md', { action: 'path', destination: 'alt.md' }]]);
  assert.equal(apply.prepareReturn({ ...base, resolve: rename }).created, true);
  assert.equal(apply.prepareReturn({ ...base, resolve: rename }).created, false);
  const run = attempt(() => apply.prepareReturn({ ...base, resolve: new Map([['details.md', { action: 'path', destination: 'other.md' }]]) }));
  returnRefusal(run, 'area_return_operation_conflict');
  assert.equal(codes(run)[0], 'operation_conflict');
});
test('9c resubmitting an already-completed request reports complete without recreating', () => {
  freshTree();
  const id = nextOperationId();
  const call = () => fx.callCommand({ argv: ['return', 'request', CHILD], flags: { notes: 'topic.md', topic: 'T', operation: id }, caller: CHILD });
  assert.equal(call().error.code, 5);
  apply.decideReturn({ caller: null, id, decision: 'accepted' });
  const second = call();
  assert.equal(second.error, null);
  assert.equal(second.result.status, 'complete');
  assert.equal(second.result.created, false);
  assert.equal(second.machine.reason_code, 'area_return_status');
  assert.equal(second.machine.exit_code, 0);
  assert.match(second.lines[0], /Area return .*: complete\./);
});
test('9d --json pending request emits one schema-1 awaiting_approval document', () => {
  freshTree();
  const id = nextOperationId();
  const run = fx.callCommand({ argv: ['return', 'request', CHILD], flags: { notes: 'topic.md', topic: 'T', operation: id, json: true }, caller: CHILD });
  assert.equal(run.error.code, 5);
  const doc = JSON.parse(run.lines[0]);
  assert.equal(doc.schema, 1);
  assert.equal(doc.operation_id, id);
  assert.equal(doc.status, 'awaiting_approval');
  assert.equal(doc.created, true);
  assert.equal(doc.specialist, CHILD);
  assert.equal(doc.parent, LEAD);
  for (const value of Object.values(doc.progress)) assert.equal(value, false);
  assert.equal(run.machine.reason_code, 'area_return_requested');
});
test('9e --json typed refusal without refusalDoc emits the refusal envelope', () => {
  freshTree();
  const id = nextOperationId();
  writeNote(LEAD, 'topic.md', 'parent version\n');
  const run = fx.callCommand({ argv: ['return', 'request', CHILD], flags: { notes: 'topic.md', topic: 'T', operation: id, json: true }, caller: CHILD });
  assert.equal(run.error.code, 4);
  const doc = JSON.parse(run.lines[0]);
  assert.equal(doc.schema, 1);
  assert.equal(doc.scope, CHILD);
  assert.equal(doc.refusal, 'area_return_request_blockers_present');
  assert.ok(doc.findings.some((f) => f.code === 'note_conflict'));
  assert.equal(run.machine.reason_code, 'area_return_request_blockers_present');
});
