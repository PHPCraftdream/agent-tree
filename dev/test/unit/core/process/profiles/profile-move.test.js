// Task #81 §4 review fix: `local.ktav` address sections travel with a moved subtree on
// `move apply` (journal step `move_local`, after the root renames, before restitch) and
// return on `move rollback` (`rollback_move_local`, the CURRENT destination section —
// fresh edits preserved). Fail closed: destination pre-occupied, snapshot drift,
// both-present and lost-original conflicts refuse BEFORE any write. Unit-level, fully
// in-process (no CLI spawn, no model calls); covers every line of move-local-sections.js,
// the ktav remove helper, and the new run/rollback branches.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-profile-move-');
const A = join(root, '.agents');
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', A];
const state = await import('../../../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const outcome = await import('../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const apply = await import('../../../../../../skills/agent-new/assets/lib/views/cold/move-apply.js');
const ls = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/local-settings.js');
const schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
const ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
const mls = await import('../../../../../../skills/agent-new/assets/lib/views/cold/move/move-local-sections.js');
const out = await import('../../../../../../skills/agent-new/assets/lib/views/cold/move/move-apply-out.js');

const LK = join(A, '_meta', 'local.ktav');
const MOVES_ROOT = join(A, '_meta', 'moves');
const SRC = 'mover';
const KID = 'mover/kid';
const TGT = 'target-home';
const NEW_SRC = `${TGT}/mover`;
const NEW_KID = `${NEW_SRC}/kid`;
const KTAV_OPTS = { strict: true, schema: schema.LOCAL_KTAV_SCHEMA };
const SECTION = {
  model: 'local-model', limits: { depth_max: 3, fanout_max: 4 }, policy: { agent_engine: 'allow' },
  local_activation: { backend: 'claude' }, restored_from_profile: true,
  sessions: { main: { backend: 'claude', backend_opts: { timeout: 5 } } },
};
const KID_SECTION = { model: 'kid-model', limits: { fanout_max: 2 }, restored_from_profile: true };

let nextNodeId = 0;
const newNodeId = () => `5c000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
function createNode(address, { children = [] } = {}) {
  const slash = address.lastIndexOf('/');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash), children,
    contacts: [], limits: {}, pending_requests: [], state: 'live',
    born: `2026-12-15T00:00:00.000Z-${address}`, node_id: newNodeId(),
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 },
    sessions: { main: { id: `sess-${address}`, state: 'open' } },
  });
  const cell = join(A, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: meta.readMeta(address).node_id, state: 'active' }, null, 2)}\n`);
}
function setupTree({ treeLocal = {}, sections = {} } = {}) {
  rmSync(A, { recursive: true, force: true });
  mkdirSync(A, { recursive: true });
  writeKtavTreeConfig(A, { portable: {}, local: treeLocal });
  createNode(SRC, { children: ['kid'] });
  createNode(KID);
  createNode(TGT);
  for (const [address, section] of Object.entries(sections)) ls.writeLocalSection(address, section);
}
function run(fn, { args: argv = null, resume } = {}) {
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const lines = [], events = [];
  const restore = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = argv;
  if (resume === undefined) delete state.args.resume; else state.args.resume = resume;
  let error = null, result = null;
  try { result = fn({ caller: null }); } catch (caught) { error = caught; }
  finally {
    console.log = realLog; restore(); state.args._ = prevArgs;
    if (prevJson === undefined) delete state.args.json; else state.args.json = prevJson;
    if (prevResume === undefined) delete state.args.resume; else state.args.resume = prevResume;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const applyOnce = (argv, resume) => run(apply.cmdMoveApply, { args: argv, resume });
const rollbackOnce = (argv) => run(apply.cmdMoveRollback, { args: argv });
const expectRefused = (ran, reason, workStarted = false) => {
  assert.ok(ran.error instanceof state.EngineDie && ran.error.code === 4, `${ran.error?.message}`);
  assert.deepEqual([ran.machine?.reason_code, ran.machine?.work_started, ran.machine?.paid_stage],
    [reason, workStarted, 'not_started']);
  return ran.machine;
};
const runDirOf = (id) => join(MOVES_ROOT, id);
const journalOf = (dir) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const dropSteps = (dir, steps) => writeFileSync(join(dir, 'journal.jsonl'),
  `${journalOf(dir).filter((r) => !steps.includes(r.step)).map((r) => JSON.stringify(r)).join('\n')}\n`);
const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const readSection = (address) => ls.readLocalSection(address);
const readLocalRaw = () => schema.parseLocalKtav(readFileSync(LK, 'utf8'), 'local.ktav');
const removeSections = (addresses) => {
  let next = readFileSync(LK, 'utf8');
  for (const address of addresses) next = ktav.removeKtavValue(next, [address], KTAV_OPTS);
  ktav.writeKtavFile(LK, next, KTAV_OPTS);
};
// --- run-level helpers end; no landedJournal/writeJournal fixtures needed (real runs only)

// --- ktav remove helper -----------------------------------------------------------

test('removeKtavValue removes one section, preserves tree keys and siblings, validates both sides', () => {
  setupTree({ treeLocal: { prompt_retention: 'off' }, sections: { [SRC]: { model: 'm' }, [KID]: { model: 'k' } } });
  const next = ktav.removeKtavValue(readFileSync(LK, 'utf8'), [SRC], KTAV_OPTS);
  const parsed = schema.parseLocalKtav(next, 'local.ktav');
  assert.equal(parsed[SRC], undefined);
  assert.deepEqual(parsed[KID], { model: 'k' });
  assert.equal(parsed.prompt_retention, 'off');
  assert.throws(() => ktav.removeKtavValue('garbage {', [SRC], KTAV_OPTS));
});

// --- apply success ----------------------------------------------------------------

test('move apply moves nested sections atomically: new addresses hold the sections, old keys are gone, tree keys survive, overlay shows the values', () => {
  setupTree({ treeLocal: { prompt_retention: 'off' }, sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const ran = applyOnce(['apply', SRC, TGT]);
  assert.equal(ran.error, null, `${ran.error?.message}`);
  assert.equal(ran.machine.reason_code, 'move_apply_ok');
  assert.deepEqual(readSection(NEW_SRC), SECTION);
  assert.deepEqual(readSection(NEW_KID), KID_SECTION);
  assert.equal(readSection(SRC), null);
  assert.equal(readSection(KID), null);
  assert.equal(readSection(TGT), null);
  assert.equal(readLocalRaw().prompt_retention, 'off'); // tree key untouched
  const overlay = meta.readMeta(NEW_SRC);
  assert.equal(overlay.model, 'local-model');
  assert.equal(overlay.limits.depth_max, 3);
  assert.equal(overlay.policy.agent_engine, 'allow');
  assert.equal(overlay.local_activation.backend, 'claude');
  assert.equal(overlay.sessions.main.backend, 'claude');
  const raw = JSON.parse(readFileSync(join(A, '_meta', ...NEW_SRC.split('/'), 'passport.json'), 'utf8'));
  assert.equal(raw.limits, undefined); // writeMeta strips ALL moved local fields from passport.json
  assert.equal(raw.model, undefined);
  assert.equal(raw.policy, undefined);
  assert.equal(raw.local_activation, undefined);
  // The plan rows carry the snapshots; the public projection never leaks them.
  const plan = JSON.parse(readFileSync(join(runDirOf(ran.machine.ids.move_run_id), 'plan.json'), 'utf8'));
  assert.deepEqual(plan.moves.find((r) => r.old === SRC).local_section, SECTION);
  assert.deepEqual(plan.moves.find((r) => r.old === KID).local_section, KID_SECTION);
  assert.equal(ran.machine.moves, undefined); // success documents carry no moves projection
  // Journal: move_local intent/done per moved address, between move_meta and restitch.
  const rows = journalOf(runDirOf(ran.machine.ids.move_run_id));
  const metaDone = rows.findIndex((r) => r.step === 'move_meta' && r.status === 'done');
  const restitch = rows.findIndex((r) => r.step === 'restitch');
  const local = rows.filter((r) => r.step === 'move_local');
  assert.deepEqual(local.map((r) => `${r.status}:${r.address}`),
    [`intent:${SRC}`, `done:${SRC}`, `intent:${KID}`, `done:${KID}`]);
  assert.ok(rows.indexOf(local[0]) > metaDone && rows.indexOf(local[0]) < restitch);
  // A future node at the old address sees NO stale section values.
  createNode(SRC);
  const fresh = meta.readMeta(SRC);
  assert.deepEqual(fresh.limits, {});
  assert.equal(fresh.model, undefined);
  assert.equal(fresh.policy, undefined);
  assert.equal(fresh.local_activation, undefined);
});

// --- apply refuses a pre-occupied destination BEFORE any write --------------------

test('fresh apply refuses when local.ktav already holds a destination section: no run dir, no writes', () => {
  setupTree({ sections: { [SRC]: SECTION, [NEW_SRC]: { model: 'stale' } } });
  const before = hashOf(LK);
  const ran = applyOnce(['apply', SRC, TGT]);
  const machine = expectRefused(ran, 'move_apply_conflict');
  assert.match(machine.detail, /local\.ktav already has a section for target-home\/mover/);
  assert.deepEqual(machine.moves.map((m) => Object.keys(m).sort().join()), ['id,new,old', 'id,new,old']); // no local_section leak
  assert.equal(existsSync(MOVES_ROOT), false);
  assert.equal(hashOf(LK), before);
});

// --- resume -----------------------------------------------------------------------

test('resume after a lost move_local/complete journal tail reconciles landed sections idempotently (already_moved)', () => {
  setupTree({ sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const first = applyOnce(['apply', SRC, TGT]);
  assert.equal(first.error, null, `${first.error?.message}`);
  const runDir = runDirOf(first.machine.ids.move_run_id);
  dropSteps(runDir, ['complete', 'move_local']);
  const ran = applyOnce(['apply', SRC, TGT], true);
  assert.equal(ran.error, null, `${ran.error?.message}`);
  assert.equal(ran.machine.reason_code, 'move_apply_resumed_ok');
  const local = journalOf(runDir).filter((r) => r.step === 'move_local');
  assert.deepEqual(local.map((r) => [r.status, r.address, r.note]),
    [['done', SRC, 'already_moved'], ['done', KID, 'already_moved']]);
  assert.deepEqual(readSection(NEW_SRC), SECTION);
});

test('resume refuses (pre-write) when the destination section changed after the crash; the fresh edit survives', () => {
  setupTree({ sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const first = applyOnce(['apply', SRC, TGT]);
  const runDir = runDirOf(first.machine.ids.move_run_id);
  dropSteps(runDir, ['complete', 'move_local']);
  ls.writeLocalSection(NEW_SRC, { model: 'fresh' });
  const before = hashOf(LK), journalBefore = hashOf(join(runDir, 'journal.jsonl'));
  const ran = applyOnce(['apply', SRC, TGT], true);
  const machine = expectRefused(ran, 'move_apply_conflict');
  assert.match(machine.detail, /conflicting section for mover -> target-home\/mover/);
  assert.equal(hashOf(LK), before);
  assert.equal(hashOf(join(runDir, 'journal.jsonl')), journalBefore);
  assert.equal(readSection(NEW_SRC).model, 'fresh');
});

// --- rollback ---------------------------------------------------------------------

test('rollback returns the CURRENT destination section (fresh edits preserved) and the nested child section', () => {
  setupTree({ sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const first = applyOnce(['apply', SRC, TGT]);
  const runDir = runDirOf(first.machine.ids.move_run_id);
  dropSteps(runDir, ['complete']);
  ls.writeLocalSection(NEW_SRC, { model: 'fresh', limits: { budget_usd: 9 } });
  const ran = rollbackOnce(['rollback', SRC]);
  assert.equal(ran.error, null, `${ran.error?.message}`);
  assert.equal(ran.machine.reason_code, 'move_apply_rolled_back');
  const back = readSection(SRC);
  assert.equal(back.model, 'fresh');
  assert.equal(back.limits.budget_usd, 9);
  assert.equal(back.limits.depth_max, 3);
  assert.deepEqual(readSection(KID), KID_SECTION);
  assert.equal(readSection(NEW_SRC), null);
  assert.equal(readSection(NEW_KID), null);
  const overlay = meta.readMeta(SRC);
  assert.equal(overlay.model, 'fresh');
  assert.equal(overlay.limits.budget_usd, 9);
  const local = journalOf(runDir).filter((r) => r.step === 'rollback_move_local');
  assert.deepEqual(local.map((r) => `${r.status}:${r.address}`),
    [`intent:${SRC}`, `done:${SRC}`, `intent:${KID}`, `done:${KID}`]);
});

test('rollback moves nothing (no journal line) when the section already sits at the old address', () => {
  setupTree({ sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const first = applyOnce(['apply', SRC, TGT]);
  const runDir = runDirOf(first.machine.ids.move_run_id);
  dropSteps(runDir, ['complete']);
  mls.moveLocalSection(NEW_SRC, SRC, null);
  mls.moveLocalSection(NEW_KID, KID, null);
  const ran = rollbackOnce(['rollback', SRC]);
  assert.equal(ran.error, null, `${ran.error?.message}`);
  assert.deepEqual(journalOf(runDir).filter((r) => r.step === 'rollback_move_local'), []);
  assert.deepEqual(readSection(SRC), SECTION); // no duplicate/merge drift
  assert.equal(readLocalRaw().prompt_retention, undefined); // layer-less tree key: absent stays absent
});

test('rollback refuses both-present and lost-original conflicts BEFORE any journal write', () => {
  setupTree({ sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const first = applyOnce(['apply', SRC, TGT]);
  const runDir = runDirOf(first.machine.ids.move_run_id);
  dropSteps(runDir, ['complete']);
  const clean = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
  ls.writeLocalSection(SRC, { model: 'old-side' });
  let ran = rollbackOnce(['rollback', SRC]);
  let machine = expectRefused(ran, 'move_apply_conflict');
  assert.match(machine.detail, /refusing to overwrite/);
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), clean);
  removeSections([NEW_SRC, NEW_KID]);
  ran = rollbackOnce(['rollback', SRC]);
  machine = expectRefused(ran, 'move_apply_conflict');
  assert.match(machine.detail, /refusing to overwrite/);
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), clean);
  assert.equal(journalOf(runDir).some((r) => r.step === 'rolled_back'), false); // no state change of any kind
});

// --- pure verdicts ----------------------------------------------------------------

test('applyLocalAction covers none / landed / pending / conflict on both null-snapshot and changed-snapshot paths', () => {
  const a = { model: 'a' }; const b = { model: 'b' };
  assert.equal(mls.applyLocalAction(null, null, null), 'none');
  assert.equal(mls.applyLocalAction(null, a, null), 'conflict');
  assert.equal(mls.applyLocalAction(null, null, a), 'conflict');
  assert.equal(mls.applyLocalAction(a, null, a), 'landed');
  assert.equal(mls.applyLocalAction(a, a, null), 'pending');
  assert.equal(mls.applyLocalAction(a, b, null), 'conflict');
  assert.equal(mls.applyLocalAction(a, null, b), 'conflict');
  assert.equal(mls.applyLocalAction(a, null, null), 'conflict');
  assert.equal(mls.applyLocalAction(a, b, a), 'conflict');
  // Key order never fakes a difference; nested keys are compared recursively.
  assert.equal(mls.applyLocalAction({ limits: { depth_max: 1, fanout_max: 2 } },
    { limits: { fanout_max: 2, depth_max: 1 } }, null), 'pending');
});

test('rollbackLocalAction covers conflict/none/pending/none/conflict', () => {
  const a = { model: 'a' };
  assert.equal(mls.rollbackLocalAction(a, a, a), 'conflict');
  assert.equal(mls.rollbackLocalAction(null, a, a), 'conflict');
  assert.equal(mls.rollbackLocalAction(a, a, null), 'none'); // fresh edits at old stay
  assert.equal(mls.rollbackLocalAction(a, null, a), 'pending'); // current section moves back
  assert.equal(mls.rollbackLocalAction(null, null, null), 'none');
  assert.equal(mls.rollbackLocalAction(a, null, null), 'conflict'); // lost original: fail closed
});

// --- snapshot / precheck / transfer helpers ---------------------------------------

test('snapshotLocalSections: no layer and missing sections snapshot null; a destination section conflicts', () => {
  setupTree();
  const moves = [{ old: SRC, new: NEW_SRC }, { old: SRC, new: SRC }];
  assert.deepEqual(mls.snapshotLocalSections(moves), { snapshots: [null, null], conflict: null });
  setupTree({ sections: { [SRC]: SECTION } });
  assert.deepEqual(mls.snapshotLocalSections(moves), { snapshots: [SECTION, null], conflict: null });
  ls.writeLocalSection(NEW_SRC, { model: 'stale' });
  const snap = mls.snapshotLocalSections(moves);
  assert.equal(snap.snapshots, null);
  assert.match(snap.conflict, /already has a section for target-home\/mover; refusing to move mover over it/);
});

test('sectionAt: tree keys are never sections; missing keys are null', () => {
  setupTree({ treeLocal: { prompt_retention: 'off' }, sections: { [SRC]: { model: 'm' } } });
  const local = readLocalRaw();
  assert.deepEqual(mls.sectionAt(local, SRC), { model: 'm' });
  assert.equal(mls.sectionAt(local, 'policy'), null);
  assert.equal(mls.sectionAt(local, 'ghost'), null);
});

test('precheckApplyLocalSections / precheckRollbackLocalSections return exact conflict details or null', () => {
  setupTree({ sections: { [SRC]: SECTION } });
  const plan = { moves: [{ old: SRC, new: NEW_SRC, local_section: { model: 'other' } }] };
  assert.match(mls.precheckApplyLocalSections(plan),
    /conflicting section for mover -> target-home\/mover; refusing to choose a winner/);
  ls.writeLocalSection(NEW_SRC, { model: 'new-side' });
  const rollbackPlan = { moves: [{ old: SRC, new: NEW_SRC, local_section: null }] };
  assert.match(mls.precheckRollbackLocalSections(rollbackPlan), /refusing to overwrite/); // both present
  assert.equal(mls.precheckRollbackLocalSections({ moves: [{ old: SRC, new: NEW_SRC, local_section: { model: 'other' } }] }) !== null, true); // drifted snapshot + both present
  removeSections([NEW_SRC]);
  const current = readSection(SRC); // the CURRENT SRC section (old side), after the new side was removed
  assert.equal(mls.precheckRollbackLocalSections({ moves: [{ old: SRC, new: NEW_SRC }] }), null); // old-only => 'none'
  assert.equal(mls.precheckApplyLocalSections({ moves: [{ old: SRC, new: NEW_SRC, local_section: current }] }), null); // 'pending'
});

test('applyLocalSectionTransfers: a layer without sections runs the loop and skips the none verdict silently; a stale snapshot throws', () => {
  setupTree({ treeLocal: { prompt_retention: 'off' } }); // local.ktav EXISTS, no sections
  let called = false;
  mls.applyLocalSectionTransfers({ plan: { moves: [{ old: SRC, new: NEW_SRC, local_section: null }] },
    rowsNow: () => [], jw: () => { called = true; }, step: () => { called = true; } });
  assert.equal(called, false); // 'none' verdict: nothing journaled
  setupTree({ sections: { [SRC]: SECTION } });
  assert.throws(() => mls.applyLocalSectionTransfers({
    plan: { moves: [{ old: SRC, new: NEW_SRC, local_section: { model: 'drifted' } }] },
    rowsNow: () => [], jw: () => {}, step: () => {} }),
  /local\.ktav changed during move apply for mover -> target-home\/mover/);
});

test('rollbackLocalSectionTransfers: no layer is a silent no-op; a conflict throws', () => {
  setupTree();
  let called = false;
  mls.rollbackLocalSectionTransfers({ plan: { moves: [{ old: SRC, new: NEW_SRC }] }, step: () => { called = true; } });
  assert.equal(called, false);
  setupTree({ sections: { [SRC]: { model: 'a' }, [NEW_SRC]: { model: 'b' } } });
  assert.throws(() => mls.rollbackLocalSectionTransfers({
    plan: { moves: [{ old: SRC, new: NEW_SRC, local_section: null }] }, step: () => {} }),
  /local\.ktav changed during move rollback for mover -> target-home\/mover/);
});

test('moveLocalSection: expected mismatch, missing section and occupied destination all throw with no write; success preserves tree keys and siblings', () => {
  setupTree({ treeLocal: { prompt_retention: 'off' }, sections: { [SRC]: SECTION, [KID]: KID_SECTION } });
  const before = hashOf(LK);
  assert.throws(() => mls.moveLocalSection(SRC, NEW_SRC, { model: 'drifted' }), /refused/);
  assert.throws(() => mls.moveLocalSection('ghost', NEW_SRC, null), /refused/);
  assert.equal(hashOf(LK), before);
  ls.writeLocalSection(NEW_SRC, { model: 'occupied' });
  const occupied = hashOf(LK);
  assert.throws(() => mls.moveLocalSection(SRC, NEW_SRC, null), /refused/);
  assert.equal(hashOf(LK), occupied);
  removeSections([NEW_SRC]);
  mls.moveLocalSection(SRC, NEW_SRC, SECTION);
  const parsed = readLocalRaw();
  assert.deepEqual(parsed[NEW_SRC], SECTION);
  assert.deepEqual(parsed[KID], KID_SECTION);
  assert.equal(parsed.prompt_retention, 'off');
  assert.equal(parsed[SRC], undefined);
});

test('validatePlan accepts an absent or null local_section and refuses a non-object one', () => {
  const was = { address: SRC, parent: null, contacts: null, sessions: {} };
  const row = { id: '123e4567-e89b-42d3-a456-426614174000', old: SRC, new: SRC, was };
  const base = { schema: 1, src: SRC, target: null, new_root: SRC, moves: [row] };
  assert.equal(out.validatePlan(base), null); // absent local_section: fixture-compatible
  assert.equal(out.validatePlan({ ...base, moves: [{ ...row, local_section: null }] }), null); // null accepted
  assert.equal(out.validatePlan({ ...base, moves: [{ ...row, local_section: { model: 'm' } }] }), null); // plain object accepted
  assert.equal(out.validatePlan({ ...base, moves: [{ local_section: [] }] }), 'moves row local_section');
  assert.equal(out.validatePlan({ ...base, moves: [{ local_section: 'nope' }] }), 'moves row local_section');
});

// --- run-level: a no-local tree is byte-identical to the pre-§4 behavior ----------

test('on a tree without any local.ktav section the plan omits local_section and no move_local lines are written', () => {
  setupTree();
  const ran = applyOnce(['apply', SRC, TGT]);
  assert.equal(ran.error, null, `${ran.error?.message}`);
  const runDir = runDirOf(ran.machine.ids.move_run_id);
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  assert.equal(plan.moves.some((r) => r.local_section !== undefined), false);
  assert.equal(journalOf(runDir).some((r) => r.step === 'move_local'), false);
  dropSteps(runDir, ['complete']);
  const back = rollbackOnce(['rollback', SRC]);
  assert.equal(back.error, null, `${back.error?.message}`);
  assert.equal(journalOf(runDir).some((r) => r.step === 'rollback_move_local'), false);
});
