// #46 REWORK coverage-gap tests for branches plain flows cannot reach: fixtures for
// (a) pre-move_cell, (b) cell intent-only, (c) torn cell-only (resumes), (c') meta-only (proof fails), (d) post-move_meta,
// (e) mid-restitch, (f) pre-cross, (g) pre-complete; the apply-side step failure catch,
// the pre-write UUID identity proof under the CORRECTED truth table (landed intent =
// claimed rename; done without landed = drift; NO journal row is neutral; mismatch
// refuses BEFORE any write, work_started false, no identity line), pre-mutex planMatches
// drift, NEVER-forgiven blockers, BETWEEN-RENAMES dual-location success/mismatch, and
// listRuns discipline (corrupt plan refuses; only a stray REGULAR FILE is inert). Every
// plan fixture is computed on the clean tree BEFORE landing (realPlan asserts clean).
// Unreachable here (stated, not faked): IN-MUTEX duplicates of pre-mutex refusals and
// step() ENOENT/EEXIST categories need fs drift between two reads inside one call;
// doRename both/both-absent and reverse-rename destination_exists/both-sides-gone are
// PRE-EMPTED by the identity proof; `reconcilableWith` !newRoot (out.js:274) is
// unreachable through validated plans (validatePlan requires new_root first).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

process.env.AT_MUTEX_WAIT_MS = '300'; // test seam (state/args.js): short mutex deadlines
const agentsRoot = sandbox('agent-tree-move-apply-gaps-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const preview = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const outcome = await import('../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const { newLockToken } = await import('../../../../../skills/agent-new/assets/lib/coordination/locks-core/process.js');
const apply = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-apply.js');

const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${K1}/kid-two`; // NESTED: a grandchild, the rework's real subtree shape
const TGT = 'target-home';
const NEW_SRC = `${TGT}/mover`;
const NEW_K1 = `${NEW_SRC}/kid-one`;
const NEW_K2 = `${NEW_K1}/kid-two`;
const OUT = 'out-link'; // outside passport whose `parent` names a moved old address
const OUT2 = 'out-kids'; // outside passport holding a FULL-address children row
const MOVES_ROOT = join(agentsRoot, '_meta', 'moves');
const RUN1 = '5f000000-0000-4000-8000-000000000001';
let nextNodeId = 0;
const newNodeId = () => `5e000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
function createNode(address, { children = [], contacts = [] } = {}) {
  const slash = address.lastIndexOf('/');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash), children,
    contacts, limits: {}, pending_requests: [], state: 'live',
    born: `2026-12-15T00:00:00.000Z-${address}`, node_id: newNodeId(),
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: meta.readMeta(address).node_id, state: 'active' }, null, 2)}\n`);
}
function setupTree() {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(SRC, { children: ['kid-one'] });
  createNode(K1, { children: ['kid-two'] });
  createNode(K2);
  createNode(TGT);
}
function run(fn, { args: argv, resume, json = false } = {}) {
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const events = [];
  const restore = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = () => {};
  state.args._ = argv;
  if (resume === undefined) delete state.args.resume; else state.args.resume = resume;
  if (json) state.args.json = true; else delete state.args.json;
  let error = null, result = null;
  try { result = fn({ caller: null }); }
  catch (caught) { error = caught; }
  finally {
    console.log = realLog; restore(); state.args._ = prevArgs;
    if (prevJson === undefined) delete state.args.json; else state.args.json = prevJson;
    if (prevResume === undefined) delete state.args.resume; else state.args.resume = prevResume;
  }
  return { error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const resumeOnce = (target) => run(apply.cmdMoveApply, { args: target ? ['apply', target] : ['apply'], resume: SRC });
const onlyRunDir = () => join(MOVES_ROOT, readdirSync(MOVES_ROOT)[0]);
const journalPathOf = (dir) => join(dir, 'journal.jsonl');
const journalOf = (dir) => readFileSync(journalPathOf(dir), 'utf8').trim().split('\n')
  .map((line) => { try { return JSON.parse(line); } catch { return null; } })
  .filter((row) => row && typeof row === 'object');
const writeJournal = (dir, rows) => writeFileSync(journalPathOf(dir), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
const jLine = (step, status, address, extra = {}) =>
  ({ at: '2026-12-15T00:00:00.000Z', step, status, ...(address ? { address } : {}), ...extra });function makeRun(id, plan, journalLines = []) {
  const dir = join(MOVES_ROOT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  if (journalLines.length) writeJournal(dir, journalLines);
  return dir;
}
// A REAL plan-shaped fixture: the fresh scan's moves rows (stable UUIDs) plus FULL-shape
// `was` snapshots ({ address, parent, contacts, sessions }) and the run's new_root.
// planMatches compares only src/target/moves, so the extras ride along.
function realPlan(id, src = SRC, target = TGT) {
  const scan = preview.movePreviewScan(src, target);
  assert.deepEqual(scan.findings.filter((f) => f.severity === 'error'), [], 'fixture previews clean');
  const moves = scan.moves.map((row) => {
    const m = meta.readMeta(row.old);
    const slash = row.old.lastIndexOf('/');
    return { ...row, was: { address: row.old,
      parent: slash < 0 ? null : row.old.slice(0, slash),
      contacts: Array.isArray(m.contacts) ? JSON.parse(JSON.stringify(m.contacts)) : null,
      sessions: {} } };
  });
  return { schema: 1, move_run_id: id, src, target,
    new_root: target ? `${target}/${src.split('/').pop()}` : src.split('/').pop(),
    started_at: '2026-12-15T00:00:00.000Z',
    moves, cross_before: [], target_children_before: [], warnings: [] };
}
// The rework's physical rename: ONE root pair moves the whole nested subtree.
function landRoot() {
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
}
const dieOf = (ran, code, reason) => {
  assert.ok(ran.error instanceof state.EngineDie && ran.error.code === code, `dies with exit ${code}: ${ran.error?.message}`);
  if (reason) assert.equal(ran.machine?.reason_code, reason);
  assert.equal(ran.machine?.paid_stage, 'not_started');
  return ran.machine;
};
// A live holder on a cell mutex: the fail-closed deadline must fire, never a corpse reclaim.
function holdCellMutex(address) {
  const dir = join(agentsRoot, '_meta', ...address.split('/'), 'locks');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, '_cell.mutex');
  writeFileSync(path, `${JSON.stringify({ started_at: new Date().toISOString(), what: 'holder', pid: process.pid, token: newLockToken() })}\n`);
  return path;
}

test('(a) interruption between plan write and move_cell: resume executes the two root renames, every restitch and completes', () => {
  setupTree();
  makeRun(RUN1, realPlan(RUN1), []); // plan.json only: the crash hit before the first intent
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.deepEqual([resumed.machine.reason_code, resumed.machine.exit_code, resumed.machine.work_started, resumed.machine.partial],
    ['move_apply_resumed_ok', 0, true, false]);
  assert.deepEqual(resumed.machine.ids, { address: SRC, move_run_id: RUN1, moved: 3 });  // NESTED geometry: the whole subtree sits at the new addresses under ONE root pair.
  assert.equal(existsSync(join(agentsRoot, ...SRC.split('/'))), false);
  assert.ok(existsSync(join(agentsRoot, ...NEW_K2.split('/'))), 'the grandchild moved with the root');
  assert.ok(existsSync(join(agentsRoot, '_meta', ...NEW_K2.split('/'))));
  // The restitch rewrote each moved passport's current-address fields.
  assert.equal(meta.readMeta(NEW_SRC).address, NEW_SRC);  assert.equal(meta.readMeta(NEW_SRC).parent, TGT);
  assert.equal(meta.readMeta(NEW_K1).address, NEW_K1);
  assert.equal(meta.readMeta(NEW_K1).parent, NEW_SRC);
  assert.equal(meta.readMeta(NEW_K2).parent, NEW_K1);
  assert.deepEqual(meta.readMeta(TGT).children, ['mover'], 'the new parent children[] gains the SHORT leaf name');
  const journal = journalOf(onlyRunDir());
  assert.equal(journal.filter((row) => row.step === 'move_cell' && row.status === 'intent').length, 1,
    'exactly ONE cell rename for the whole run (the rework geometry)');
  assert.equal(journal.filter((row) => row.step === 'move_meta' && row.status === 'done').length, 1);
  assert.equal(journal.at(0).step, 'begin');
  for (const address of [SRC, K1, K2]) {
    assert.ok(journal.some((row) => row.step === 'restitch' && row.address === address && row.status === 'done'), `restitch done for ${address}`);
  }
  assert.equal(journal.at(-1).step, 'complete');
});

test('(b) interruption between move_cell intent and its actual rename: the intent-only journal replays the rename', () => {  setupTree();
  makeRun(RUN1, realPlan(RUN1), [jLine('begin', 'done', SRC), jLine('move_cell', 'intent', SRC)]);
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the rename never landed');
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.equal(resumed.machine.reason_code, 'move_apply_resumed_ok');
  assert.ok(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), 'the replayed rename landed');
  const journal = journalOf(onlyRunDir());
  const intents = journal.filter((row) => row.step === 'move_cell' && row.status === 'intent');
  assert.equal(intents.length, 2, 'the fixture intent plus the replay intent — append-only, never rewritten');
  assert.equal(journal.filter((row) => row.step === 'move_cell' && row.status === 'done').length, 1);
  assert.equal(journal.at(-1).step, 'complete');
});
test('(c) torn rename, cell moved and _meta not: resume completes from the filesystem alone', () => {
  setupTree();
  const plan = realPlan(RUN1); // clean scan BEFORE the cell lands
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/'))); // cell ONLY
  makeRun(RUN1, plan, [jLine('begin', 'done', SRC), jLine('move_cell', 'intent', SRC)]);
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.equal(resumed.machine.reason_code, 'move_apply_resumed_ok');
  assert.ok(existsSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/'))), 'the missing meta rename was executed');
  assert.equal(existsSync(join(agentsRoot, '_meta', ...SRC.split('/'))), false);
  assert.equal(meta.readMeta(NEW_SRC).parent, TGT);
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'complete');
});
test("(c') torn rename the other way (_meta moved, cell not): the landed-rename proof FAILS, so resume refuses the source_missing without any write", () => {
  setupTree();
  const plan = realPlan(RUN1); // clean scan BEFORE the meta lands
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/'))); // meta ONLY
  makeRun(RUN1, plan, [jLine('begin', 'done', SRC), jLine('move_meta', 'intent', SRC)]);
  const journalBefore = readFileSync(journalPathOf(onlyRunDir()), 'utf8');
  const planBefore = readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8');
  const refused = resumeOnce(TGT);
  dieOf(refused, 4, 'move_apply_blockers_present');
  assert.equal(refused.machine.work_started, false);
  assert.equal(refused.machine.partial, false);
  // reconcilableWith demands the OLD root cell GONE: the cell is still here → the blocker stands.
  assert.equal(existsSync(join(agentsRoot, ...SRC.split('/'))), true, 'nothing was renamed');
  assert.equal(readFileSync(journalPathOf(onlyRunDir()), 'utf8'), journalBefore, 'the journal is byte-identical: no write happened');
  assert.equal(readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8'), planBefore);
});

test('(d) interruption between move_meta and restitch: landed root pair is recognized, rows are re-stitched at the new addresses', () => {
  setupTree();
  const plan = realPlan(RUN1); // clean scan BEFORE the root pair lands
  landRoot();
  makeRun(RUN1, plan, [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.equal(resumed.machine.reason_code, 'move_apply_resumed_ok');
  // Landed renames NOT re-executed (doRename saw 'moved'); mid-flight findings reconciled.
  assert.equal(journalOf(onlyRunDir()).filter((row) => row.step === 'move_cell' && row.status === 'intent').length, 1,
    'the landed cell rename was NOT re-executed (doRename saw moved)');
  assert.equal(journalOf(onlyRunDir()).filter((row) => row.step === 'move_meta' && row.status === 'intent').length, 1,
    'the missing meta rename was not duplicated beyond its own execution');
  assert.equal(meta.readMeta(NEW_K2).address, NEW_K2);
  assert.equal(meta.readMeta(NEW_SRC).parent, TGT);
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'complete');
});

test('(e) mid-restitch across rows: the src row is skipped as done, the descendants are re-stitched', () => {
  setupTree();
  const applied = run(apply.cmdMoveApply, { args: ['apply', SRC, TGT] });
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  // Roll back to "src restitched, descendants not": drop descendants' done lines, un-write fields.
  const kept = journalOf(runDir).filter((row) => !(row.step === 'restitch' && row.address !== SRC && row.status === 'done')
    && row.step !== 'complete');
  writeJournal(runDir, kept);
  const oldK1 = meta.readMeta(NEW_K1);
  meta.writeMeta(NEW_K1, { ...oldK1, address: K1, parent: SRC });
  const oldK2 = meta.readMeta(NEW_K2);
  meta.writeMeta(NEW_K2, { ...oldK2, address: K2, parent: K1 });
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.equal(resumed.machine.reason_code, 'move_apply_resumed_ok');
  const journal = journalOf(runDir);
  assert.equal(journal.filter((row) => row.step === 'restitch' && row.address === SRC && row.status === 'done').length, 1, 'the src row was NOT re-restitched (journal says done)');
  assert.ok(journal.some((row) => row.step === 'restitch' && row.address === K1 && row.status === 'intent'));
  assert.equal(meta.readMeta(NEW_K1).address, NEW_K1, 'the descendant was re-stitched');
  assert.equal(meta.readMeta(NEW_K1).parent, NEW_SRC);
  assert.equal(meta.readMeta(NEW_K2).parent, NEW_K1);
  assert.deepEqual(meta.readMeta(TGT).children, ['mover'], 'the src row idempotence: no duplicate children entry');
  assert.equal(journal.at(-1).step, 'complete');
});

test('(f) interruption between restitch and the cross steps: outside links are rewritten, already-rewritten full-address rows are journal-only', () => {
  setupTree();
  createNode(OUT);
  meta.writeMeta(OUT, { ...meta.readMeta(OUT), parent: SRC }); // cross_parent target
  createNode(OUT2);
  meta.writeMeta(OUT2, { ...meta.readMeta(OUT2), children: [K1] }); // cross_child target
  const applied = run(apply.cmdMoveApply, { args: ['apply', SRC, TGT] });
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  // Roll back to "restitch done, cross NOT done": drop cross_* lines, restore outside passports.
  const kept = journalOf(runDir).filter((row) => !row.step.startsWith('cross_') && row.step !== 'complete');
  writeJournal(runDir, kept);
  meta.writeMeta(OUT, { ...meta.readMeta(OUT), parent: SRC });
  meta.writeMeta(OUT2, { ...meta.readMeta(OUT2), children: [K1] });
  // A POST-FAILURE outside edit already at the NEW address: reconciled as already rewritten.
  meta.writeMeta(OUT2, { ...meta.readMeta(OUT2), children: [NEW_K1] });
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.equal(resumed.machine.reason_code, 'move_apply_resumed_ok');
  const journal = journalOf(runDir);
  assert.equal(journal.filter((row) => row.step === 'cross_parent' && row.status === 'intent').length, 1,
    'the stale parent link was rewritten exactly once');
  assert.equal(meta.readMeta(OUT).parent, NEW_SRC);
  assert.ok(journal.some((row) => row.step === 'cross_child' && row.address === OUT2 && row.ref === K1
    && row.status === 'done'), 'the already-rewritten full-address row is confirmed under the ORIGINAL ref (K1), like a fresh apply journals it');
  assert.equal(journal.filter((row) => row.step === 'cross_child' && row.address === OUT2 && row.status === 'intent').length, 0,
    '…without an intent: nothing was mutated for it');
  assert.deepEqual(meta.readMeta(OUT2).children, [NEW_K1]);
  assert.equal(journal.at(-1).step, 'complete');
});

test('(g) interruption between the cross steps and complete: resume re-verifies, skips every done step idempotently and closes the run', () => {
  setupTree();
  createNode(OUT);
  meta.writeMeta(OUT, { ...meta.readMeta(OUT), parent: SRC });
  const applied = run(apply.cmdMoveApply, { args: ['apply', SRC, TGT] });
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  const before = journalOf(runDir);
  writeJournal(runDir, before.filter((row) => row.step !== 'complete')); // everything else done
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.deepEqual([resumed.machine.reason_code, resumed.machine.ids.moved], ['move_apply_resumed_ok', 3]);
  const journal = journalOf(runDir);
  assert.equal(journal.filter((row) => row.step === 'cross_parent' && row.status === 'intent').length, 1,
    'no second cross intent: the done step is skipped by the journal');
  assert.equal(journal.filter((row) => row.step === 'restitch' && row.status === 'done').length, 3,
    'no row was re-restitched');
  assert.equal(meta.readMeta(OUT).parent, NEW_SRC, 'the rewritten link was not touched again');
  assert.equal(journal.at(-1).step, 'complete');
});

test('pre-write UUID identity proof on resume: a foreign node.json at a row new address refuses as move_apply_conflict BEFORE any write (work_started false, journal byte-identical)', () => {
  setupTree();
  const plan = realPlan(RUN1); // clean scan BEFORE the root pair lands
  landRoot();
  makeRun(RUN1, plan, [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  // The source is landed so the fresh scan has no moves rows: the initial all-row proof catches it.
  writeFileSync(join(agentsRoot, ...NEW_K1.split('/'), 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: newNodeId(), state: 'active' }, null, 2)}\n`);
  const journalBefore = readFileSync(journalPathOf(onlyRunDir()), 'utf8');
  const refused = resumeOnce(TGT);
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial, refused.machine.paid_stage],
    [false, false, 'not_started']);
  assert.deepEqual(refused.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.ok((refused.machine.detail ?? '').includes(`cell/passport identity disagreement for ${K1}`));
  const journal = journalOf(onlyRunDir());
  assert.equal(journal.some((row) => row.step === 'identity' && row.status === 'failed'), false,
    'the pre-write proof emits no identity failed line');
  assert.equal(journal.some((row) => row.step === 'restitch'), false,
    'no row was restitched: the refusal precedes every write');
  assert.equal(readFileSync(journalPathOf(onlyRunDir()), 'utf8'), journalBefore, 'journal byte-identical');
  assert.equal(journal.some((row) => row.step === 'complete'), false);
});

test('pre-mutex planMatches drift: a resume whose plan lost a row while the source is still in place refuses before anything runs', () => {
  setupTree();
  const plan = realPlan(RUN1);
  plan.moves = plan.moves.filter((row) => row.old !== K2); // drifted: a row is gone
  makeRun(RUN1, plan, [jLine('move_cell', 'intent', SRC)]);
  const refused = resumeOnce(TGT);
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false]);
  assert.deepEqual(refused.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.equal(refused.machine.target, TGT, 'the refusal carries the target observation');
  assert.ok(Array.isArray(refused.machine.moves), 'the refusal carries the run plan as the moves observation');
  assert.ok(Array.isArray(refused.machine.findings), 'findings ride along in the refusal outcome');
  // NOTE: the in-mutex duplicate of this check is unreachable in-process — see the header.
});

test('a run plan without new_root is structurally invalid: readPlan rejects it, listRuns is null, and resume refuses move_apply_conflict BEFORE any write', () => {
  setupTree();
  const plan = realPlan(RUN1);
  delete plan.new_root; // validatePlan requires new_root, so the plan is never trusted
  makeRun(RUN1, plan, [jLine('move_cell', 'intent', SRC)]);
  landRoot();
  const refused = resumeOnce(TGT);
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.ids, refused.machine.work_started], [{ address: SRC }, false]);
  assert.equal(existsSync(join(agentsRoot, ...NEW_K2.split('/'))), true, 'nothing was touched');
});

test('NEVER-forgiven blockers on OLD and NEW paths refuse a resume WITHOUT any write', () => {
  // 1. active_lock on the OLD source path (a real session lock json, status live).
  setupTree();
  makeRun(RUN1, realPlan(RUN1), [jLine('begin', 'done', SRC)]);
  const lockDir = join(agentsRoot, '_meta', ...SRC.split('/'), 'locks');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'main.json'),
    `${JSON.stringify({ started_at: new Date().toISOString(), call: 'send', token: newLockToken() })}\n`);
  const journalBefore = readFileSync(journalPathOf(onlyRunDir()), 'utf8');
  const refusedLock = resumeOnce(TGT);
  dieOf(refusedLock, 4, 'move_apply_blockers_present');
  assert.equal(refusedLock.machine.work_started, false);
  assert.equal(readFileSync(journalPathOf(onlyRunDir()), 'utf8'), journalBefore, 'no write happened');
  // 2. active_run on the OLD path: a live detached-run descriptor inside the subtree.
  setupTree();
  makeRun(RUN1, realPlan(RUN1), [jLine('begin', 'done', SRC)]);
  mkdirSync(join(agentsRoot, '_meta', 'runs'), { recursive: true });
  const runId = `${process.pid}-1`;
  writeFileSync(join(agentsRoot, '_meta', 'runs', `${runId}.json`),
    `${JSON.stringify({ run_id: runId, address: SRC, pid: process.pid, state: 'running' }, null, 2)}\n`);
  const refusedRun = resumeOnce(TGT);
  dieOf(refusedRun, 4, 'move_apply_blockers_present');
  assert.equal(refusedRun.machine.work_started, false);
  // 3. unsafe_path on a NEW path: a junction under _meta/<target> poisons the fanout count;
  //    unsafe_path is never forgiven anywhere.
  setupTree();
  const plan = realPlan(RUN1); // clean scan BEFORE the root pair lands
  landRoot();
  makeRun(RUN1, plan, [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  symlinkSync(agentsRoot, join(agentsRoot, '_meta', ...TGT.split('/'), 'link'), 'junction');
  const planBefore = readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8');
  const journalBeforeJ = readFileSync(journalPathOf(onlyRunDir()), 'utf8');
  const refusedUnsafe = resumeOnce(TGT);
  dieOf(refusedUnsafe, 4, 'move_apply_blockers_present');
  assert.equal(refusedUnsafe.machine.work_started, false);
  assert.equal(readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8'), planBefore, 'tree bytes unchanged');
  assert.equal(readFileSync(journalPathOf(onlyRunDir()), 'utf8'), journalBeforeJ, 'tree bytes unchanged');
});

test("resume identity pre-emption: a foreign passport-less _meta destination at the NEW root refuses as a conflict BEFORE any rename replay", () => {
  setupTree();
  makeRun(RUN1, realPlan(RUN1), [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
  ]);
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/'))); // cell landed
  // A bare, passport-less _meta dir at the NEW root: the source row's _meta is at BOTH old
  // and new — a collision the pre-rename verifyRowIdentity proof refuses (doRename `both` is
  // pre-empted, unreachable).
  mkdirSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/')), { recursive: true });
  const journalBefore = readFileSync(journalPathOf(onlyRunDir()), 'utf8');
  const refused = resumeOnce(TGT);
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial, refused.machine.paid_stage],
    [false, false, 'not_started'], 'the collision is a pre-write identity refusal');
  assert.match(refused.machine.detail ?? '', /_meta dir of mover: present at BOTH/);
  assert.equal(readFileSync(journalPathOf(onlyRunDir()), 'utf8'), journalBefore, 'journal byte-identical');
});

test('apply-side step failure: a live foreign cell mutex on the new parent makes the src restitch throw mid-run (move_apply_step_failed, io_error, partial)', () => {
  setupTree();
  makeRun(RUN1, realPlan(RUN1), [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  landRoot(); // the journalled rename dones match the landed geometry
  const holder = holdCellMutex(TGT); // invisible to the scan (a .mutex file)
  try {
    const failed = resumeOnce(TGT);
    dieOf(failed, 4, 'move_apply_step_failed');
    assert.deepEqual([failed.machine.work_started, failed.machine.partial, failed.machine.paid_stage],
      [true, true, 'not_started']);
    assert.deepEqual(failed.machine.ids, { address: SRC, move_run_id: RUN1 });
    // Everything before the failing step landed: both renames of the run are done.
    assert.equal(existsSync(join(agentsRoot, ...SRC.split('/'))), false);
    assert.ok(existsSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/'))));
    assert.equal(existsSync(holder), true, 'a foreign live mutex is never deleted or stolen');
    const journal = journalOf(onlyRunDir());
    const entry = journal.find((row) => row.step === 'restitch' && row.address === SRC && row.status === 'failed');
    assert.ok(entry, 'the failed restitch is journalled');
    assert.equal(entry.category, 'io_error');
    assert.equal(journal.some((row) => row.step === 'restitch' && row.address === K1), false,
      'the run stopped at the first failing row');
    assert.equal(journal.some((row) => row.step === 'complete'), false, 'the run is left unfinished');
  } finally { rmSync(holder, { force: true }); }
});

test('(a) interruption BETWEEN move_cell and move_meta: cell@new, _meta@old — resume and rollback both succeed via the dual-location resolver; a UUID mismatch at an ACTUAL location refuses', () => {
  const landCellOnly = () => { // full plan: the resolver's dual-location proof, isolated
    setupTree();
    const plan = realPlan(RUN1); // clean scan BEFORE the cell lands
    renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/'))); // cell ONLY
    makeRun(RUN1, plan, [jLine('begin', 'done', SRC), jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC)]);
  };
  // RESUME: cell and _meta are located INDEPENDENTLY (cell@new, _meta@old), identities proven
  // at their ACTUAL locations, before the missing meta rename runs. ROLLBACK: same point.
  landCellOnly();
  const resumed = resumeOnce(TGT);
  assert.equal(resumed.error, null, `resume between the renames: ${resumed.error?.message}`);
  assert.ok(existsSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/'))), 'the missing meta rename was executed');
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'complete');
  landCellOnly();
  const rolled = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
  assert.equal(rolled.error, null, `rollback between the renames: ${rolled.error?.message}`);
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the cell came back from its NEW location');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false);
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'rolled_back');
  // A UUID mismatch at an ACTUAL location (node.json at the cell's NEW address) refuses both verbs pre-write.
  landCellOnly();
  writeFileSync(join(agentsRoot, ...NEW_SRC.split('/'), 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: newNodeId(), state: 'active' }, null, 2)}\n`);
  dieOf(resumeOnce(TGT), 4, 'move_apply_conflict');
  const refused = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false]);
});

test('listRuns refusal discipline: a corrupt/invalid plan in a run dir is an AMBIGUOUS state — apply AND rollback refuse move_apply_conflict, never a silent skip; a stray REGULAR FILE stays inert', () => {
  setupTree();
  mkdirSync(MOVES_ROOT, { recursive: true });
  writeFileSync(join(MOVES_ROOT, 'not-a-run'), 'stray file'); // provably inert: skipped
  makeRun(RUN1, { ...realPlan(RUN1), schema: 2 }); // structurally invalid plan
  const refused = run(apply.cmdMoveApply, { args: ['apply', SRC, TGT] });
  dieOf(refused, 4, 'move_apply_conflict');
  assert.equal(refused.machine.work_started, false, 'the ambiguous listing refuses pre-mutex');
  dieOf(run(apply.cmdMoveRollback, { args: ['rollback', SRC] }), 4, 'move_apply_conflict');
  rmSync(join(MOVES_ROOT, RUN1), { recursive: true, force: true });
  const applied = run(apply.cmdMoveApply, { args: ['apply', SRC, TGT] });
  assert.equal(applied.error, null, `the stray file never blocks a fresh apply: ${applied.error?.message}`);
  assert.ok(readdirSync(MOVES_ROOT).includes('not-a-run'), 'the stray file was not removed');
});
