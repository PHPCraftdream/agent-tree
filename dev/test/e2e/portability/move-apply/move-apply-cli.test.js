// #46: machine contracts for `move apply` / `move rollback` refusals (in-process). Covered:
// owner gate, usage/invalid-address refusals, blocker refusal (text and --json), an unusable
// `_meta/moves` root, the fresh-apply run-conflict refusals (interrupted / already_done /
// conflict), the a7 resume-over-BEGUN-rollback refusal (detail text, zero writes) + the fresh
// interrupted twin (fixture tree undone to the old geometry so the scan reproduces the
// plan), proofs-BEFORE-plan-write (a failed identity proof leaves NO run dir), the
// hardened validatePlan refusal matrix (per-row UUID id, new_root geometry, move_run_id ===
// dir, old_parent src-only), resume ambiguity refusals, the move-mutex fail-closed refusal
// for BOTH verbs, the listRuns refusal discipline, the cross-snapshot OLD+NEW ambiguity
// guard, the per-field parent-ownership guard (scenario (i): a foreign parent edit on a
// contact-only cross passport never blocks), and the re-homed intent-descent regressions
// (a)(b)(c) on the live claim list. Success paths live in the sibling files; the spawn-level
// dispatch wiring test lives in move-apply-cli-v2.test.js. Every machine document asserts
// paid_stage: 'not_started'. UNREACHABLE here (stated, not faked): out.js lstatStrict
// non-ENOENT (move-apply-out.js:217 throw) and readdirSafe's readdir error (move-apply-out.js:246)
// — both need fs errors a single-threaded in-process test cannot produce on a real directory;
// the plain-FILE _meta/moves test below covers the null → typed-conflict contract.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

process.env.AT_MUTEX_WAIT_MS = '300'; // test seam (state/args.js): short withMutexAt deadline
const agentsRoot = sandbox('agent-tree-move-apply-cli-');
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
const K2 = `${SRC}/kid-two`;
const TGT = 'target-home';
const OTHER = 'move-other';
const MOVES_ROOT = join(agentsRoot, '_meta', 'moves');
const RUN1 = '5f000000-0000-4000-8000-000000000001';
const RUN2 = '5f000000-0000-4000-8000-000000000002';
let nextNodeId = 0;
const newNodeId = () => `5b000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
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
    `${JSON.stringify({ schema_version: 1, id: meta.readMeta(address).node_id, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
}
function setupTree() {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(SRC, { children: ['kid-one', 'kid-two'] });
  createNode(K1);
  createNode(K2);
  createNode(TGT);
  createNode(OTHER);
}
// One apply/rollback call exactly as the dispatcher drives it (args._ starts with the verb);
// stdout and the machine outcome observer are captured, flags restored afterwards.
function run(fn, { args: argv = null, resume, json = false, caller = null } = {}) {
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const lines = [], events = [];
  const restore = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = argv ?? ['apply', SRC, TGT];
  if (resume === undefined) delete state.args.resume; else state.args.resume = resume;
  if (json) state.args.json = true; else delete state.args.json;
  let error = null, result = null;
  try { result = fn({ caller: caller ? { agent: caller[0], via: caller[1] ?? 'env' } : null }); }
  catch (caught) { error = caught; }
  finally {
    console.log = realLog; restore(); state.args._ = prevArgs;
    if (prevJson === undefined) delete state.args.json; else state.args.json = prevJson;
    if (prevResume === undefined) delete state.args.resume; else state.args.resume = prevResume;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const applyOnce = (options) => run(apply.cmdMoveApply, options);
const rollbackOnce = (options) => run(apply.cmdMoveRollback, options);
const dieOf = (ran, code) => {
  assert.ok(ran.error instanceof state.EngineDie && ran.error.code === code,
    `dies with exit ${code}: ${ran.error?.message}`);
  assert.equal(ran.result, null, 'a refused call returns nothing');
  return ran.error;
};
// A usable run directory: plan.json (schema 1, safe src, FULL-shape rows incl. `was`) plus
// optional journal lines. validatePlan demands a `was` snapshot on every row.
const jLine = (step, status, address, extra = {}) =>
  ({ at: '2026-12-15T00:00:00.000Z', step, status, ...(address ? { address } : {}), ...extra });
const wasOf = (row) => ({ address: row.old,
  parent: row.old.includes('/') ? row.old.slice(0, row.old.lastIndexOf('/')) : null,
  contacts: null, sessions: {} });
function makeRun(id, plan, journalLines = []) {
  const dir = join(MOVES_ROOT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  if (journalLines.length) writeFileSync(join(dir, 'journal.jsonl'),
    `${journalLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return dir;
}
const appendJournal = (dir, lines) => writeFileSync(join(dir, 'journal.jsonl'),
  readFileSync(join(dir, 'journal.jsonl'), 'utf8') + `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
const scanPlan = (id, src, target) => ({ schema: 1, move_run_id: id, src, target,
  new_root: target ? `${target}/${src.split('/').pop()}` : src.split('/').pop(),
  moves: preview.movePreviewScan(src, target).moves.map((row) => ({ ...row, was: wasOf(row) }) ) });
// A live holder on the move mutex (parseable body, fresh start, our own liveness): the
// fail-closed deadline must fire, never a corpse reclaim.
function holdMoveMutex() {
  const path = join(agentsRoot, '_meta', 'locks', '_move.mutex');
  mkdirSync(join(agentsRoot, '_meta', 'locks'), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ started_at: new Date().toISOString(), what: 'holder', pid: process.pid, token: newLockToken() })}\n`);
  return path;
}
test('owner gate: agent callers (env and cwd) are refused exit 1 by apply AND rollback before any tree read', () => {
  setupTree();
  rmSync(join(agentsRoot, '_meta', SRC), { recursive: true, force: true }); // a read would report source_missing
  const snap = (dir) => readdirSync(dir).join(',');
  const before = snap(agentsRoot);
  const env = applyOnce({ caller: [SRC, 'env'] });
  assert.match(dieOf(env, 1).message, /only to the tree owner/);
  assert.match(env.error.message, /AGENT_TREE_CALLER/);
  assert.equal(env.machine, null, 'the refusal happens before any machine outcome');
  assert.match(dieOf(applyOnce({ caller: [K1, 'cwd'] }), 1).message, /its working directory/);
  assert.match(dieOf(rollbackOnce({ args: ['rollback', SRC], caller: [SRC, 'env'] }), 1).message, /only to the tree owner/);
  assert.equal(snap(agentsRoot), before, 'nothing was read into being: the tree is untouched');
});
test('usage refusals exit 1: wrong verb, bare verb, extra operand (both resume spellings), invalid addresses', () => {
  setupTree();
  assert.match(dieOf(applyOnce({ args: ['rollback', SRC] }), 1).message, /Usage: move apply/);
  assert.match(dieOf(applyOnce({ args: ['apply'] }), 1).message, /Usage: move apply/);
  assert.match(dieOf(applyOnce({ args: ['apply', SRC, TGT, 'extra'] }), 1).message, /Usage: move apply/);
  assert.match(dieOf(applyOnce({ args: ['apply', 'x', 'extra'], resume: SRC }), 1).message,
    /Usage: move apply/, 'the inline `--resume <src>` form refuses a second extra operand');
  assert.match(dieOf(applyOnce({ args: ['apply', '..'] }), 1).message, /Invalid move address/);
  assert.match(dieOf(applyOnce({ args: ['apply', SRC, '_meta'] }), 1).message, /Invalid move address/);
  assert.match(dieOf(rollbackOnce({ args: ['apply', SRC] }), 1).message, /Usage: move rollback/);
  assert.match(dieOf(rollbackOnce({ args: ['rollback'] }), 1).message, /Usage: move rollback/);
  assert.match(dieOf(rollbackOnce({ args: ['rollback', SRC, 'extra'] }), 1).message, /Usage: move rollback/);
  assert.match(dieOf(rollbackOnce({ args: ['rollback', 'bad\\name'] }), 1).message, /Invalid move address/);
  const usageText = dieOf(applyOnce({ args: ['apply'] }), 1).message;
  assert.match(usageText, /DOES change the tree/, 'usage states the command changes the tree');
});
test('blockers present: exit 4 move_apply_blockers_present, work_started false, text sections (Sessions included) and the schema-1 --json document', () => {
  setupTree();
  createNode(`${TGT}/mover`); // occupied new address: address_collision error
  // A cwd-bound session on a moved node rides along as a warn finding: the Sessions text
  // section must print even during a refusal (the session itself is never touched).
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), sessions: { main: { id: 'sess-1', backend: 'claude' } } });
  const text = applyOnce({});
  dieOf(text, 4);
  assert.equal(text.machine.reason_code, 'move_apply_blockers_present');
  assert.equal(text.machine.exit_code, 4);
  assert.equal(text.machine.work_started, false);
  assert.equal(text.machine.partial, false);
  assert.equal(text.machine.paid_stage, 'not_started');
  assert.equal(text.machine.safe_next_action, 'resolve_blockers_no_automatic_move');
  assert.deepEqual(text.machine.ids, { address: SRC });
  const joined = text.lines.join('\n');
  assert.ok(joined.includes('Moves (stable UUID: old -> new)'));
  assert.ok(joined.includes('address_collision (error)'));
  assert.ok(joined.includes('Sessions'), 'the Sessions section prints during a refusal too');
  assert.ok(joined.includes('session=main'), 'the session entry names the session and backend');
  assert.ok(joined.includes('backend=claude'));
  assert.ok(joined.includes('move apply: blocked by 1 blocker(s); nothing was moved.'));
  // The single-emission refusal line from emitOutcome (TEXT mode only): reason, top error
  // findings, honest work_started, the safe next action.
  assert.ok(joined.includes('Refused: move_apply_blockers_present (address_collision [address=target-home/mover])'),
    `the text refusal line names the reason, the blocker and its address tag: ${joined}`);
  assert.ok(joined.includes('work_started: false'));
  assert.ok(joined.includes('Next: resolve_blockers_no_automatic_move.'));
  assert.equal(existsSync(MOVES_ROOT), false, 'a refused apply writes no run directory');
  const json = applyOnce({ json: true });
  dieOf(json, 4);
  const document = JSON.parse(json.lines.join('\n'));
  assert.deepEqual([document.schema, document.scope, document.src, document.target], [1, SRC, SRC, TGT]);
  assert.equal(document.refusal, 'move_apply_blockers_present',
    'the --json refusal is ONE schema-1 document carrying the reason in `refusal`');
  assert.equal(document.findings.some((f) => f.code === 'address_collision'), true);
  assert.equal(document.findings.some((f) => f.code === 'cwd_bound_session' && f.session === 'main' && f.backend === 'claude'),
    true, 'the session finding passes the machine allowlist with its session/backend fields');
});
test('an unusable _meta/moves root (a plain file) is a conflict for apply and rollback, never a crash', () => {
  setupTree();
  rmSync(MOVES_ROOT, { recursive: true, force: true });
  writeFileSync(MOVES_ROOT, 'not a directory');
  const applied = applyOnce({});
  dieOf(applied, 4);
  assert.deepEqual([applied.machine.reason_code, applied.machine.exit_code, applied.machine.work_started],
    ['move_apply_conflict', 4, false]);
  assert.equal(applied.machine.target, TGT, 'the runs-null refusal carries the target observation like every other refusal');
  assert.ok(Array.isArray(applied.machine.moves), 'the runs-null refusal carries the moves observation');
  assert.ok(Array.isArray(applied.machine.findings), 'the runs-null refusal carries the findings observation');
  const rolled = rollbackOnce({ args: ['rollback', SRC] });
  dieOf(rolled, 4);
  assert.equal(rolled.machine.reason_code, 'move_apply_conflict');
  assert.equal(rolled.machine.paid_stage, 'not_started');
});
test('run conflicts for a fresh apply: unfinished matching run -> interrupted; complete matching run -> already_done; mismatched unfinished run -> conflict', () => {
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, TGT), [jLine('move_cell', 'intent', SRC)]);
  const interrupted = applyOnce({});
  dieOf(interrupted, 4);
  assert.deepEqual([interrupted.machine.reason_code, interrupted.machine.exit_code, interrupted.machine.work_started],
    ['move_apply_interrupted', 4, false]);
  assert.deepEqual(interrupted.machine.ids, { address: SRC, move_run_id: RUN1 });
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, TGT), [jLine('complete', 'done')]);
  const done = applyOnce({});
  dieOf(done, 4);
  assert.deepEqual([done.machine.reason_code, done.machine.work_started], ['move_apply_already_done', false]);
  assert.deepEqual(done.machine.ids, { address: SRC, move_run_id: RUN1 });
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, OTHER), [jLine('move_cell', 'intent', SRC)]);
  const conflict = applyOnce({});
  dieOf(conflict, 4);
  assert.deepEqual([conflict.machine.reason_code, conflict.machine.work_started], ['move_apply_conflict', false]);
  assert.equal(readdirSync(MOVES_ROOT).length, 1, 'the refusal never wrote a second run');
});
test('listRuns refusal discipline: a corrupt or invalid plan.json in a run dir is an AMBIGUOUS state — apply AND rollback refuse move_apply_conflict, never skip silently; only a stray REGULAR FILE is inert', () => {
  setupTree();
  mkdirSync(MOVES_ROOT, { recursive: true });
  writeFileSync(join(MOVES_ROOT, 'not-a-run'), 'stray file'); // provably inert: skipped
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT), schema: 2 }); // structurally invalid plan
  const refused = applyOnce({});
  dieOf(refused, 4);
  assert.deepEqual([refused.machine.reason_code, refused.machine.work_started], ['move_apply_conflict', false],
    'a corrupt run is a conflict refusal, not a skipped entry');
  const rolled = rollbackOnce({ args: ['rollback', SRC] });
  dieOf(rolled, 4);
  assert.deepEqual([rolled.machine.reason_code, rolled.machine.work_started], ['move_apply_conflict', false]);
  rmSync(join(MOVES_ROOT, RUN1), { recursive: true, force: true });
  const applied = applyOnce({});
  assert.equal(applied.error, null, `the stray file never blocks a fresh apply: ${applied.error?.message}`);
  assert.ok(readdirSync(MOVES_ROOT).includes('not-a-run'), 'the stray file was not removed');
});
test('cross-snapshot ambiguity guard: a snapshot holding BOTH the old and the new link value refuses rollback BEFORE any mutation; a snapshot with ONLY the new value is preserved and side-added entries survive', () => {
  const makeCrossRun = (snapChildren, journal) => {
    setupTree();
    createNode('out-kids');
    meta.writeMeta('out-kids', { ...meta.readMeta('out-kids'), children: snapChildren });
    const plan = scanPlan(RUN1, SRC, TGT);
    plan.cross_before = [{ address: 'out-kids', parent: null, children: snapChildren, contacts: null }];
    makeRun(RUN1, plan, journal);
  };
  const crossDone = [jLine('cross_child', 'intent', 'out-kids', { ref: K1 }),
    jLine('cross_child', 'done', 'out-kids', { ref: K1 })];
  // 1. BOTH values pre-existed in the snapshot: the restore cannot disambiguate — refuse
  //    BEFORE any write (journal byte-identical, the ambiguous passport untouched).
  makeCrossRun([K1, `${TGT}/mover/kid-one`], crossDone);
  const before = readFileSync(join(MOVES_ROOT, RUN1, 'journal.jsonl'), 'utf8');
  const refused = rollbackOnce({ args: ['rollback', SRC] });
  dieOf(refused, 4);
  assert.deepEqual([refused.machine.reason_code, refused.machine.work_started, refused.machine.partial],
    ['move_apply_conflict', false, false], 'the ambiguity is resolved pre-mutation');
  assert.match(refused.machine.detail ?? '', /ambiguous children snapshot/);
  assert.deepEqual(meta.readMeta('out-kids').children, [K1, `${TGT}/mover/kid-one`], 'never collapsed');
  assert.equal(readFileSync(join(MOVES_ROOT, RUN1, 'journal.jsonl'), 'utf8'), before, 'journal byte-identical');
  // 2. ONLY the NEW value was snapshotted (a pre-existing new-address link this run never
  //    rewrote): rollback succeeds, the link is preserved and the side-added entry survives.
  makeCrossRun([`${TGT}/mover/kid-one`], []);
  meta.writeMeta('out-kids', { ...meta.readMeta('out-kids'),
    children: [`${TGT}/mover/kid-one`, 'side-added'] });
  const rolled = rollbackOnce({ args: ['rollback', SRC] });
  assert.equal(rolled.error, null, `snapshot-only-NEW rolls back cleanly: ${rolled.error?.message}`);
  assert.deepEqual(meta.readMeta('out-kids').children, [`${TGT}/mover/kid-one`, 'side-added'],
    'the pre-existing NEW link and the side-added entry both survive untouched');
});
test('per-field parent ownership: a FOREIGN parent edit on an outside passport whose plan touches only its contacts is not blocked and the parent survives rollback', () => {
  setupTree();
  createNode('foreign-place');
  createNode('out-contact');
  meta.writeMeta('out-contact', { ...meta.readMeta('out-contact'),
    contacts: [{ name: 'peer', address: K1 }], parent: 'foreign-place' });
  const done = applyOnce({});
  assert.equal(done.error, null, `apply is not blocked by the foreign parent: ${done.error?.message}`);
  assert.deepEqual(meta.readMeta('out-contact').contacts, [{ name: 'peer', address: `${TGT}/mover/kid-one` }],
    'only the contact field was rewritten by the cross pass');
  const runDir = join(MOVES_ROOT, done.machine.ids.move_run_id);
  writeFileSync(join(runDir, 'journal.jsonl'), readFileSync(join(runDir, 'journal.jsonl'), 'utf8')
    .split('\n').filter((line) => !line.includes('"complete"')).join('\n') + '\n');
  const rolled = rollbackOnce({ args: ['rollback', SRC] });  assert.equal(rolled.error, null, `rollback succeeds: ${rolled.error?.message}`);
  assert.equal(meta.readMeta('out-contact').parent, 'foreign-place',
    'the unjournaled foreign parent edit is untouched — never confiscated');
  assert.deepEqual(meta.readMeta('out-contact').contacts, [{ name: 'peer', address: K1 }],
    'the owned contact field IS mapped back');
});
test('resume refusals exit 1: no run journal for the source; several run journals name the same source', () => {
  setupTree();
  const none = applyOnce({ args: ['apply'], resume: SRC });
  assert.ok(none.error instanceof state.EngineDie && none.error.code === 1);
  assert.match(none.error.message, /no move run journal for "mover"/);
  makeRun(RUN1, scanPlan(RUN1, SRC, null));
  makeRun(RUN2, scanPlan(RUN2, SRC, null));
  const several = applyOnce({ args: ['apply'], resume: SRC });
  assert.ok(several.error instanceof state.EngineDie && several.error.code === 1);
  assert.match(several.error.message, /several move run journals name "mover"/);
  assert.ok(several.error.message.includes(RUN1) && several.error.message.includes(RUN2),
    'the ambiguity names every run id');
});
test('move_apply_locked: a live holder on _meta/locks/_move.mutex fails apply and rollback closed (exit 4, work_started false)', () => {
  setupTree();
  // The run-conflict scan runs BEFORE the mutex, so the apply-side fixture must present no
  // candidate for THIS source: a run whose plan names another source passes the scan and
  // dies on the mutex. A fresh apply on a matching rolled_back run would also pass, but the
  // OTHER-source run exercises the same withMutexAt refusal in one fixture.
  makeRun(RUN1, { schema: 1, move_run_id: RUN1, src: OTHER, target: TGT,
    new_root: `${TGT}/move-other`, moves: [
    { id: meta.readMeta(OTHER).node_id, old: OTHER, new: `${TGT}/move-other`, was: wasOf({ old: OTHER }) } ] });
  const holder = holdMoveMutex();
  try {
    const applied = applyOnce({});
    dieOf(applied, 4);
    assert.deepEqual([applied.machine.reason_code, applied.machine.work_started], ['move_apply_locked', false]);
    assert.equal(applied.machine.paid_stage, 'not_started');
    assert.match(applied.machine.ids.move_run_id, /^[0-9a-f-]{36}$/,
      'the fresh apply allocates a new run id before the mutex refuses');
    assert.equal(applied.error.message, '', 'the refusal is the machine outcome only (the timeout label is not echoed)');
    // Rollback matches candidates on plan.src only (complete/rolled_back gates): an ordinary
    // unfinished run for THIS source reaches the mutex and fails closed the same way.
    makeRun(RUN2, scanPlan(RUN2, SRC, TGT), []);
    const rolled = rollbackOnce({ args: ['rollback', SRC] });
    dieOf(rolled, 4);
    assert.deepEqual([rolled.machine.reason_code, rolled.machine.work_started], ['move_apply_locked', false]);
    assert.equal(existsSync(holder), true, 'a foreign live mutex is never deleted or stolen');
  } finally { rmSync(holder, { force: true }); }
});
test('a7: a forward --resume over a BEGUN rollback refuses move_apply_conflict ("a rollback is in progress on this run") with ZERO writes; a fresh apply over the same state refuses move_apply_interrupted', () => {
  setupTree();
  const applied = applyOnce({});
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  writeFileSync(join(runDir, 'journal.jsonl'), readFileSync(join(runDir, 'journal.jsonl'), 'utf8')
    .split('\n').filter((line) => !line.includes('"complete"')).join('\n') + '\n');
  // The rollback BEGAN over the old geometry (its first reverse rename is journalled
  // intent; the crash hit before the mutate, so the scan reproduces the plan): undo the
  // forward root pair physically first.
  renameSync(join(agentsRoot, ...NEW_SRC.split('/')), join(agentsRoot, ...SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/')), join(agentsRoot, '_meta', ...SRC.split('/')));
  appendJournal(runDir, [jLine('rollback_move_meta', 'intent', SRC)]);
  const before = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
  const resumed = applyOnce({ args: ['apply', TGT], resume: SRC });
  dieOf(resumed, 4);
  assert.equal(resumed.machine.reason_code, 'move_apply_conflict');
  assert.equal(resumed.machine.work_started, false, 'the refusal happens before anything runs');
  assert.match(resumed.machine.detail ?? '', /a rollback is in progress on this run/);
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), before,
    'ZERO writes: the journal is byte-identical');
  const fresh = applyOnce({});
  dieOf(fresh, 4);
  assert.equal(fresh.machine.reason_code, 'move_apply_interrupted',
    'a fresh apply over a begun rollback refuses interrupted, never runs over it');
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), before, 'still byte-identical');
});
test('a7: a failed per-row identity proof leaves NO run directory (proofs run BEFORE mkdirSync/plan.json)', () => {
  setupTree();
  // K1's passport loses its portable id: the uuidProblem proof refuses; nothing was created.
  const p = join(agentsRoot, '_meta', ...K1.split('/'), 'passport.json');
  const passport = JSON.parse(readFileSync(p, 'utf8'));
  delete passport.node_id;
  writeFileSync(p, `${JSON.stringify(passport, null, 2)}\n`);
  const refused = applyOnce({});
  dieOf(refused, 4);
  assert.ok(['move_apply_conflict', 'move_apply_blockers_present'].includes(refused.machine.reason_code),
    `a typed refusal: ${refused.machine.reason_code}`);
  assert.equal(refused.machine.work_started, false);
  assert.equal(existsSync(MOVES_ROOT), false, 'NO _meta/moves entry: the failed-proof apply leaves zero footprint');
});
test('a7 hardened validatePlan: EVERY refusal rule fires typed (per-row UUID id, new_root geometry, move_run_id === dir name, old_parent src-only); the intact plan itself is accepted', () => {
  const violations = {
    'a row without an id': (p) => delete p.moves[1].id,
    'a new_root that is not the re-stitch geometry': (p) => { p.new_root = 'wrong-root'; },
    'a move_run_id differing from the run dir': (p) => { p.move_run_id = RUN2; },
    'old_parent on a non-src row': (p) => { p.moves[1].old_parent = TGT; },
  };
  for (const [label, mutate] of Object.entries(violations)) {
    setupTree();
    const plan = scanPlan(RUN1, SRC, TGT);
    mutate(plan);
    makeRun(RUN1, plan, [jLine('move_cell', 'intent', SRC)]);
    const refused = applyOnce({});
    dieOf(refused, 4);
    assert.deepEqual([refused.machine.reason_code, refused.machine.work_started],
      ['move_apply_conflict', false], `${label}: the invalid plan is an ambiguous runs state, refused`);
  }
  // Positive control: the SAME plan without the mutation is structurally VALID — the fresh
  // apply gets past listRuns and refuses (only) as interrupted on the journalled intent.
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, TGT), [jLine('move_cell', 'intent', SRC)]);
  assert.equal(applyOnce({}).machine.reason_code, 'move_apply_interrupted',
    'the intact fixture passes the hardened validation');
});
// Re-homed from move-apply-intent-descent.test.js (#46 audit-fix regressions, the CORRECTED
// geometry-vs-journal truth table in move/move-apply-out.js): (a) a bare `intent` is the
// claimed rename state when the FILESYSTEM confirms the rename landed (crash between the
// mutate and the `done` append); (b) descendant rows never journal move_cell/move_meta (the
// renames run on the source row only): they inherit the SOURCE row's progress — this used to
// be a false geometry-vs-journal conflict on the first descendant row of EVERY real
// non-no-op run; (c) a descendant dir physically moved OUTSIDE both of its expected
// locations is drift → move_apply_conflict, pre-write, journal byte-identical.
const NEW_SRC = `${TGT}/mover`;
const NEW_K1 = `${NEW_SRC}/kid-one`;
const onlyRunDir = () => join(MOVES_ROOT, RUN1);
const journalOf = (dir) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n')
  .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
const okOf = (ran, reason) => {
  assert.equal(ran.error, null, `${ran.error?.message}`);
  assert.equal(ran.machine.reason_code, reason);
  return ran.machine;
};
const resumeOnce = () => applyOnce({ args: ['apply', TGT], resume: SRC });
const landCell = () =>
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
const landRoot = () => {
  landCell();
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
};
test('(a) intent-only move_cell with the rename physically LANDED (full plan): resume AND rollback both succeed', () => {
  setupTree();
  const plan = scanPlan(RUN1, SRC, TGT); // scan BEFORE landing (the three-node tree needs all rows)
  const journal = [jLine('begin', 'done', SRC), jLine('move_cell', 'intent', SRC)]; // done append lost
  landCell(); // the cell rename landed; the _meta rename never started
  makeRun(RUN1, plan, journal);
  okOf(resumeOnce(), 'move_apply_resumed_ok');
  assert.ok(existsSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/'))), 'the missing meta rename was executed');
  assert.equal(meta.readMeta(NEW_SRC).parent, TGT);
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'complete');
  // Same interruption point under ROLLBACK: the intent + landed fs proof reconciles too.
  setupTree();
  const rollbackPlan = scanPlan(RUN1, SRC, TGT);
  landCell();
  makeRun(RUN1, rollbackPlan, journal);
  okOf(rollbackOnce({ args: ['rollback', SRC] }), 'move_apply_rolled_back');
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the landed cell came back');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false);
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'rolled_back');
});
test('(b) MULTI-ROW plan (src + two descendants) interrupted after move_meta (intent-only): resume AND rollback succeed, descendant UUID proven at its inherited actual location', () => {
  setupTree();
  const plan = scanPlan(RUN1, SRC, TGT); // scan BEFORE landing
  const journal = [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), // crash between the mutate and the done append
  ];
  landRoot(); // ONE root pair moved the whole subtree — the descendant has NO renames of its own
  makeRun(RUN1, plan, journal);
  okOf(resumeOnce(), 'move_apply_resumed_ok');
  // The descendant inherited the source's progress: its UUID is proven at the NEW address.
  const appliedPlan = JSON.parse(readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8'));
  assert.equal(meta.readMeta(NEW_K1).node_id, appliedPlan.moves.find((r) => r.old === K1).id,
    'the descendant row id matches the passport at its inherited (new) actual location');
  assert.equal(meta.readMeta(NEW_K1).parent, NEW_SRC, 'the descendant was re-stitched at the new address');
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'complete');
  // ROLLBACK at the same point: the descendant inherits again; its UUID is proven at the
  // inherited OLD location once the subtree returns whole.
  setupTree();
  const rollbackPlan = scanPlan(RUN1, SRC, TGT); // fresh scan: fresh UUIDs in the new tree
  landRoot();
  makeRun(RUN1, rollbackPlan, journal);
  okOf(rollbackOnce({ args: ['rollback', SRC] }), 'move_apply_rolled_back');
  assert.ok(existsSync(join(agentsRoot, ...K1.split('/'))), 'the descendant came back with the root');
  assert.equal(meta.readMeta(K1).node_id, rollbackPlan.moves.find((r) => r.old === K1).id,
    'the descendant row id matches the passport at the restored old location');
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'rolled_back');
});
test('(c) descendant cell dir displaced OUTSIDE both expected locations is drift: resume AND rollback refuse move_apply_conflict pre-write, journal byte-identical', () => {
  for (const verb of ['resume', 'rollback']) {
    setupTree();
    const plan = scanPlan(RUN1, SRC, TGT); // scan BEFORE landing
    landRoot();
    makeRun(RUN1, plan, [
      jLine('begin', 'done', SRC),
      jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
      jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
    ]);
    // Physically displace the descendant's CELL dir: at neither its old nor its new address.
    renameSync(join(agentsRoot, ...NEW_K1.split('/')), join(agentsRoot, '_meta', 'stray-descendant-cell'));
    const before = readFileSync(join(onlyRunDir(), 'journal.jsonl'), 'utf8');
    const refused = verb === 'resume' ? resumeOnce() : rollbackOnce({ args: ['rollback', SRC] });
    dieOf(refused, 4);
    assert.equal(refused.machine.reason_code, 'move_apply_conflict');
    assert.deepEqual([refused.machine.work_started, refused.machine.partial, refused.machine.paid_stage],
      [false, false, 'not_started'], `${verb}: the descendant-drift refusal is pre-write`);
    assert.match(refused.machine.detail ?? '', /cell dir of mover\/kid-one/, `${verb}: the drift names the descendant`);
    assert.equal(readFileSync(join(onlyRunDir(), 'journal.jsonl'), 'utf8'), before,
      `${verb}: the journal is byte-identical — no step was journalled past the refusal`);
  }
});
