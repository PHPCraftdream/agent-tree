// #46 REWORK: `move rollback` on fixture trees: refusal contracts, full reversal of a REAL
// interrupted run, --json single-document, pre-write identity/verdict refusals,
// target_children_before gating (null NEVER removes the leaf; an array lacking it filters
// it out), post-failure additions preserved, and a7 re-rollback completion (restoreRow
// writes the passport at its ACTUAL located address). Plans are FULL-SHAPE (real UUIDs,
// `was` on every row, new_root, move_run_id === dir); contact-peer exists in setupTree; a
// torn passport surfaces failRead exit 1. UNREACHABLE: unRename both-present/both-gone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';
const agentsRoot = sandbox('agent-tree-move-apply-rollback-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const preview = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const outcome = await import('../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const apply = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-apply.js');
// Direct module import for the run-location TOCTOU guards (see the last test; driven directly).
const rollbackCore = await import('../../../../../skills/agent-new/assets/lib/views/cold/move/move-apply-rollback.js');
const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${K1}/kid-two`; // NESTED: a grandchild — moves and rolls back with the root
const TGT = 'target-home';
const NEW_SRC = `${TGT}/mover`;
const NEW_K1 = `${NEW_SRC}/kid-one`;
const OUT = 'out-link';    // outside passport whose `parent` names a moved old address
const OUT2 = 'out-kids';   // outside passport with a FULL-address children row into the subtree
const OTHER = 'contact-peer';
const MOVES_ROOT = join(agentsRoot, '_meta', 'moves');
const RUN1 = '5f000000-0000-4000-8000-000000000001';
const RUN2 = '5f000000-0000-4000-8000-000000000002';
let nextNodeId = 0;
const newNodeId = () => `5d000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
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
  createNode(OTHER); // contact-peer: referenced by cross_before snapshots
}
function run(fn, { args: argv, json = false, resume } = {}) {
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const lines = [], events = [];
  const restore = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = argv;
  if (json) state.args.json = true; else delete state.args.json;
  if (resume === undefined) delete state.args.resume; else state.args.resume = resume;
  let error = null, result = null;
  try { result = fn({ caller: null }); }
  catch (caught) { error = caught; }
  finally {
    console.log = realLog; restore(); state.args._ = prevArgs;
    if (prevJson === undefined) delete state.args.json; else state.args.json = prevJson;
    if (prevResume === undefined) delete state.args.resume; else state.args.resume = prevResume;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const rollbackOnce = (argv, json = false) => run(apply.cmdMoveRollback, { args: argv, json });
const applyOnce = (argv, resume) => run(apply.cmdMoveApply, { args: argv, resume });
const onlyRunDir = () => join(MOVES_ROOT, readdirSync(MOVES_ROOT)[0]);
const journalOf = (dir) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n')
  .map((line) => JSON.parse(line));
const writeJournal = (dir, rows) => writeFileSync(join(dir, 'journal.jsonl'),
  `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
const appendLines = (dir, rows) => writeFileSync(join(dir, 'journal.jsonl'),
  readFileSync(join(dir, 'journal.jsonl'), 'utf8') + `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
function makeRun(id, plan, journalLines = []) {
  const dir = join(MOVES_ROOT, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  if (journalLines.length) writeJournal(dir, journalLines);
  return dir;
}
const scanPlan = (id, src, target) => ({ schema: 1, move_run_id: id, src, target,
  new_root: target ? `${target}/${src.split('/').pop()}` : src.split('/').pop(),
  moves: preview.movePreviewScan(src, target).moves.map(withWas) });
const jLine = (step, status, address, extra = {}) =>
  ({ at: '2026-12-15T00:00:00.000Z', step, status, ...(address ? { address } : {}), ...extra });
// The forward journal through the landed root pair + src restitch (shared fixture prefix).
const renameLines = () => [
  jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
  jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC)];
// Truthful per-field `was` snapshots (validatePlan demands one on EVERY row; absent = refusal).
const withWas = (row) => ({ ...row,
  was: { address: row.old, parent: row.old === SRC ? null : row.old === K1 ? SRC : K1, contacts: null, sessions: {} } });
function expectOutcome(ran, reason, { code = 4, workStarted = false, partial = false } = {}) {
  if (code === 0) assert.equal(ran.error, null, `${ran.error?.message}`);
  else assert.ok(ran.error instanceof state.EngineDie && ran.error.code === code, `${ran.error?.message}`);
  assert.deepEqual([ran.machine?.reason_code, ran.machine?.exit_code, ran.machine?.work_started, ran.machine?.partial],
    [reason, code, workStarted, partial]);
  assert.equal(ran.machine?.paid_stage, 'not_started', 'no paid/model stage is ever invoked');
  return ran.machine;
}
// A REAL interrupted run: a fresh apply to SUCCESS (nested subtree moved, cross links
// rewritten), then the final `complete` step is truncated off the journal.
function realInterruptedRun({ outside = false } = {}) {
  setupTree();
  if (outside) {
    createNode(OUT);
    meta.writeMeta(OUT, { ...meta.readMeta(OUT), parent: SRC });           // outside -> moved parent
    createNode(OUT2);
    meta.writeMeta(OUT2, { ...meta.readMeta(OUT2), children: [K1] });      // outside -> moved child (full-address row)
  }
  meta.writeMeta(K2, { ...meta.readMeta(K2), contacts: [{ name: 'ally', address: OTHER }] }); // moved -> outside
  const tgtChildrenBefore = meta.readMeta(TGT).children;
  const applied = applyOnce(['apply', SRC, TGT], undefined);
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  const kept = journalOf(runDir).filter((row) => row.step !== 'complete');
  writeJournal(runDir, kept);
  assert.equal(journalOf(runDir).some((row) => row.step === 'complete'), false);
  return { runDir, applied, tgtChildrenBefore };
}
test('rollback refusals: no run, completed run, already-reversed run, several runs (naming each id), usage and invalid address', () => {
  setupTree();
  expectOutcome(rollbackOnce(['rollback', SRC]), 'move_rollback_no_run');
  makeRun(RUN1, scanPlan(RUN1, SRC, TGT), [jLine('complete', 'done')]);
  expectOutcome(rollbackOnce(['rollback', SRC]), 'move_rollback_completed_refused');
  assert.deepEqual(expectOutcome(rollbackOnce(['rollback', SRC]), 'move_rollback_completed_refused').ids, { address: SRC, move_run_id: RUN1 });
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, TGT), [jLine('rolled_back', 'done')]);
  assert.deepEqual(expectOutcome(rollbackOnce(['rollback', SRC]), 'move_rollback_already_done').ids, { address: SRC, move_run_id: RUN1 });
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, null));
  makeRun(RUN2, scanPlan(RUN2, SRC, null));
  const ambiguous = rollbackOnce(['rollback', SRC]);
  assert.ok(ambiguous.error instanceof state.EngineDie && ambiguous.error.code === 1);
  assert.match(ambiguous.error.message, /several move run journals name "mover"/);
  assert.ok(ambiguous.error.message.includes(RUN1) && ambiguous.error.message.includes(RUN2));
  assert.match(rollbackOnce(['rollback']).error.message, /Usage: move rollback/);
  assert.match(rollbackOnce(['rollback', SRC, 'extra']).error.message, /Usage: move rollback/);
  assert.match(rollbackOnce(['rollback', '_meta']).error.message, /Invalid move address/);
});
test('full rollback of a real interrupted run: the nested subtree and BOTH external link directions are restored; --json is EXACTLY one document', () => {
  const { runDir, applied, tgtChildrenBefore } = realInterruptedRun({ outside: true });
  // The forward run journalled BOTH cross directions.
  const forward = journalOf(runDir);
  assert.ok(forward.some((row) => row.step === 'cross_parent' && row.address === OUT && row.status === 'done'));
  assert.ok(forward.some((row) => row.step === 'cross_child' && row.address === OUT2 && row.ref === K1 && row.status === 'done'));
  // The cross_before snapshot of OUT2 recorded the old full address (rollback maps it back).
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.cross_before.find((row) => row.address === OUT2).children, [K1]);
  const rolled = rollbackOnce(['rollback', SRC], true);
  expectOutcome(rolled, 'move_apply_rolled_back', { code: 0, workStarted: true });
  assert.equal(rolled.machine.ids.address, SRC);
  assert.equal(rolled.machine.ids.reversed, 7, '2 rollback_cross + 3 rollback_restitch (reverse plan order) + the ONE root rename pair');
  // EXACTLY one JSON document on stdout — no trailing text line, nothing to parse out.
  assert.equal(rolled.lines.length, 1, `a --json rollback prints only the document: ${rolled.lines}`);
  const document = JSON.parse(rolled.lines[0]);
  assert.deepEqual([document.schema, document.scope, document.src, document.move_run_id, document.reversed],
    [1, SRC, SRC, rolled.machine.ids.move_run_id, 7]);  // The nested subtree is back at its OLD addresses: one reverse rename per hierarchy.
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the source cell is back');
  assert.ok(existsSync(join(agentsRoot, ...K2.split('/'))), 'the grandchild came back with the root');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false, 'the new cell is gone');
  assert.equal(existsSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/'))), false);
  // Re-stitched fields restored from `was` — including the reworked `address` field.
  assert.equal(meta.readMeta(SRC).address, SRC);
  assert.equal('parent' in meta.readMeta(SRC), false, 'was.parent null removes the parent field again');
  assert.deepEqual(meta.readMeta(TGT).children, tgtChildrenBefore, 'the new parent children[] is restored from target_children_before');
  assert.equal(meta.readMeta(K1).address, K1);
  assert.equal(meta.readMeta(K1).parent, SRC);
  assert.equal(meta.readMeta(K2).parent, K1);
  // BOTH external directions restored, and the moved -> outside contact never touched.
  assert.equal(meta.readMeta(OUT).parent, SRC, 'the outside parent link points back at the old address');
  assert.deepEqual(meta.readMeta(OUT2).children, [K1], 'the outside full-address children row is mapped back');
  assert.deepEqual(meta.readMeta(K2).contacts, [{ name: 'ally', address: OTHER }], 'a contact pointing OUTSIDE the moved subtree was never rewritten, so rollback leaves it alone');
  // Journal: rollback_* intent before done, rows in reverse plan order, rolled_back closes.
  const journal = journalOf(runDir);
  assert.equal(journal.at(-1).step, 'rolled_back');
  for (const name of ['rollback_cross', 'rollback_restitch', 'rollback_move_meta', 'rollback_move_cell']) {
    for (const row of journal.filter((r) => r.step === name && r.status === 'intent')) {
      assert.ok(journal.some((r) => r.step === name && r.address === row.address && r.status === 'done'),
        `${name} intent precedes done for ${row.address}`);
    }
  }
  const restitchOrder = journal.filter((r) => r.step === 'rollback_restitch' && r.status === 'intent').map((r) => r.address);
  assert.deepEqual(restitchOrder, [K2, K1, SRC], 'rows are reversed: the last plan row is undone first');
  const crossOrder = journal.filter((r) => r.step === 'rollback_cross' && r.status === 'intent').map((r) => r.address);
  assert.deepEqual(crossOrder.sort(), [OUT, OUT2].sort());
});
test('after a rollback the run is finished history: --resume refuses move_apply_already_resolved and a FRESH apply succeeds as a new run', () => {
  const { applied } = realInterruptedRun();
  const firstRunId = applied.machine.ids.move_run_id;
  const rolled = rollbackOnce(['rollback', SRC]);
  assert.equal(rolled.error, null, `${rolled.error?.message}`);
  assert.equal(journalOf(join(MOVES_ROOT, firstRunId)).at(-1).step, 'rolled_back');
  const resumed = applyOnce(['apply', TGT], SRC);
  expectOutcome(resumed, 'move_apply_already_resolved');
  assert.deepEqual(resumed.machine.ids, { address: SRC, move_run_id: firstRunId });
  assert.equal(resumed.machine.work_started, false);
  assert.equal(resumed.machine.paid_stage, 'not_started');
  const fresh = applyOnce(['apply', SRC, TGT], undefined);
  assert.equal(fresh.error, null, `the fresh apply after a rollback must succeed: ${fresh.error?.message}`);
  assert.equal(fresh.machine.reason_code, 'move_apply_ok');
  assert.notEqual(fresh.machine.ids.move_run_id, firstRunId, 'a fresh UUID, never a re-run of the old plan');
  assert.equal(meta.readMeta(NEW_SRC).parent, TGT, 'the move applied again from the restored tree');
  assert.equal(journalOf(join(MOVES_ROOT, firstRunId)).filter((row) => row.step === 'complete').length, 0, 'the rolled-back run was never re-executed');
});
test('rows the journal never touched journal already_original done lines (no intent) and an untouched cross_before snapshot is skipped; absent root paths journal already_reversed before any intent', () => {
  setupTree();
  const scan = preview.movePreviewScan(SRC, TGT);
  const lines = renameLines();
  // Only the source row was journalled; only the ROOT pair was applied; rows carry truthful `was`.
  mkdirSync(join(agentsRoot, '_meta', ...TGT.split('/')), { recursive: true });
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT), target_children_before: [],
    cross_before: [{ address: OTHER, parent: null, children: null }], // a snapshot with NO cross steps: skipped
    moves: scan.moves.map(withWas) }, lines);
  const rolled = rollbackOnce(['rollback', SRC]);
  assert.equal(rolled.error, null, `${rolled.error?.message}`);
  assert.equal(rolled.machine.ids.reversed, 2, 'the ONE root rename pair; every journalled/landed row is original or absent — no restore step ran');
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the source cell is back');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false);
  assert.ok(existsSync(join(agentsRoot, ...K1.split('/'))), 'untouched descendants never moved on their own');
  const journal = journalOf(onlyRunDir());
  assert.equal(journal.some((row) => row.step === 'rollback_restitch' && row.status === 'intent'), false,
    'no rollback_restitch intent: the original-valued rows are journalled idempotently');
  const originals = journal.filter((row) => row.step === 'rollback_restitch' && row.address !== SRC);
  assert.equal(originals.length, 2, 'both descendant rows journal an already_original done');
  assert.ok(originals.every((row) => row.status === 'done' && row.note === 'already_original'));
  assert.equal(journal.some((row) => row.step === 'rollback_cross' && row.status === 'intent'), false, 'an untouched cross_before snapshot is skipped before any intent is journalled');
  assert.equal(journal.at(-1).step, 'rolled_back');
});
test('a PHANTOM plan row (its addresses exist nowhere) is a dual-hierarchy identity failure: the rollback refuses as move_apply_conflict BEFORE any write', () => {
  setupTree();
  const scan = preview.movePreviewScan(SRC, TGT);
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT),
    moves: [...scan.moves.map(withWas), withWas({ id: newNodeId(), old: `${SRC}/ghost`, new: `${NEW_SRC}/ghost` })] });
  const refused = rollbackOnce(['rollback', SRC]);
  expectOutcome(refused, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.match(refused.machine.detail ?? '', /ghost/);
  assert.equal(existsSync(join(onlyRunDir(), 'journal.jsonl')) && journalOf(onlyRunDir()).some((row) => row.step === 'rolled_back'), false, 'the run is not marked reversed: the identity refusal is pre-write');
});
test('a foreign directory at the OLD meta path is a dual-hierarchy COLLISION: the pre-write identity phase refuses as a conflict before any rename or journal line', () => {
  setupTree();
  const scan = preview.movePreviewScan(SRC, TGT);
  const lines = renameLines();
  mkdirSync(join(agentsRoot, '_meta', ...TGT.split('/')), { recursive: true });
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT), moves: scan.moves.map(withWas) }, lines);
  mkdirSync(join(agentsRoot, '_meta', ...SRC.split('/')), { recursive: true });
  const journalBefore = readFileSync(join(onlyRunDir(), 'journal.jsonl'), 'utf8');
  const refused = rollbackOnce(['rollback', SRC]);
  expectOutcome(refused, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.deepEqual(refused.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.equal(readFileSync(join(onlyRunDir(), 'journal.jsonl'), 'utf8'), journalBefore, 'no reverse-rename failed line: the refusal precedes ANY journal write');
});
test('an unreadable (torn) passport at a row address stops the rollback with the exit-1 failRead refusal (not a typed document, no write)', () => {
  setupTree();
  makeRun(RUN1, { schema: 1, move_run_id: RUN1, src: SRC, target: null, new_root: SRC, moves:
    [{ id: meta.readMeta(SRC).node_id, old: SRC, new: SRC, was: { address: SRC, parent: null, contacts: null, sessions: {} } }] },
  [jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC)]);
  writeFileSync(join(agentsRoot, '_meta', ...SRC.split('/'), 'passport.json'), '{ torn');
  const failed = rollbackOnce(['rollback', SRC]);
  assert.ok(failed.error instanceof state.EngineDie && failed.error.code === 1,
    `dies exit 1 (failRead): ${failed.error?.message}`);
  assert.match(failed.error.message, /could not be read/);
  assert.equal(failed.machine, null, 'failRead dies before any machine outcome document');
  const journal = journalOf(onlyRunDir());
  assert.equal(journal.some((row) => row.step === 'rollback_restitch'), false, 'no restore step ran: the fresh scan reads the passport BEFORE any write');
  assert.equal(journal.some((row) => row.step === 'rolled_back'), false, 'the run is not marked reversed');
});
test('a plan row with NO `was` snapshot is not trustworthy: the rollback refuses as move_apply_conflict BEFORE any write', () => {
  setupTree();
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), parent: TGT }); // pretend a restitch landed
  meta.writeMeta(TGT, { ...meta.readMeta(TGT), children: ['mover'] });
  const before = meta.readMeta(SRC), beforeTgt = meta.readMeta(TGT);
  makeRun(RUN1, { schema: 1, move_run_id: RUN1, src: SRC, target: TGT, new_root: NEW_SRC, target_children_before: null,
    moves: [{ id: meta.readMeta(SRC).node_id, old: SRC, new: SRC }] }, // NO `was` on the row
  [jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC)]);
  const refused = rollbackOnce(['rollback', SRC]);
  expectOutcome(refused, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.deepEqual(meta.readMeta(SRC), before, 'no `was` means nothing is rewritten — the refusal is pre-write');
  assert.deepEqual(meta.readMeta(TGT), beforeTgt);
  assert.equal(journalOf(onlyRunDir()).some((row) => row.step === 'rollback_restitch'), false, 'no rollback step was journalled: the refusal happened before any write');
});
test('target_children_before GATES the restore: the leaf is filtered back out ONLY when the recorded array lacks it; null or a pre-containing array never remove', () => {
  const was = { address: SRC, parent: TGT, contacts: null, sessions: {} };
  const lines = renameLines();
  // Land the root pair for real (the rework geometry): the moved leaf + an owner addition.
  const moveBack = () => {
    mkdirSync(join(agentsRoot, '_meta', ...TGT.split('/')), { recursive: true });
    renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
    renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
    meta.writeMeta(NEW_SRC, { ...meta.readMeta(NEW_SRC), address: NEW_SRC, parent: TGT });
    meta.writeMeta(TGT, { ...meta.readMeta(TGT), children: ['mover', 'stand-in'] });
  };
  const singleRun = (id, before) => makeRun(id, { schema: 1, move_run_id: id, src: SRC, target: TGT,
    new_root: NEW_SRC, cross_before: [], target_children_before: before, moves: [{ id: meta.readMeta(SRC).node_id, old: SRC, new: NEW_SRC, was }] }, lines);
  // 1. the recorded array LACKS the leaf: apply provably added it — filtered back out; the
  //    owner's later addition (stand-in) survives.
  setupTree();
  createNode(`${TGT}/stand-in`);
  singleRun(RUN1, ['stand-in']);
  moveBack();
  const first = rollbackOnce(['rollback', SRC]);
  assert.equal(first.error, null, `${first.error?.message}`);
  assert.equal(first.machine.ids.reversed, 3, 'rollback_restitch + the ONE root rename pair');
  assert.deepEqual(meta.readMeta(TGT).children, ['stand-in'], 'removed by FILTERING the leaf back out — never a whole-array restore');
  // 2. a snapshot CONTAINING the leaf (and null) proves apply never added it: the leaf and
  //    the foreign sibling stay exactly as the owner left them.
  rmSync(join(MOVES_ROOT, RUN1), { recursive: true, force: true }); // one run per source
  singleRun(RUN2, ['mover', 'foreign-sib']);
  moveBack();
  const second = rollbackOnce(['rollback', SRC]);
  assert.equal(second.error, null, `${second.error?.message}`);
  assert.deepEqual(meta.readMeta(TGT).children, ['mover', 'stand-in'], 'a pre-containing snapshot never removes the leaf or the foreign sibling');
  rmSync(join(MOVES_ROOT, RUN2), { recursive: true, force: true });
  singleRun(RUN1, null);
  moveBack();
  assert.equal(rollbackOnce(['rollback', SRC]).error, null, 'the null-snapshot rollback succeeds');
  assert.deepEqual(meta.readMeta(TGT).children, ['mover', 'stand-in'], 'an unusable (null) snapshot never removes');
  assert.equal(journalOf(onlyRunDir()).at(-1).step, 'rolled_back');
});
test('post-failure additions are NEVER clobbered: rollback restores only the re-stitched fields, preserving owner edits to untouched fields', () => {
  const { runDir } = realInterruptedRun({ outside: true });
  // Roll the journal back to: root renames + cross steps done + INTENT-ONLY restitch for
  // the descendants — the intent+fs proof (a bare intent AND the fs still carrying this
  // run's landed values) is what makes the descendant rows APPLIED.
  const kept = journalOf(runDir).filter((row) =>
    !(row.step === 'restitch' && row.address !== SRC && row.status === 'done') && row.step !== 'complete');
  writeJournal(runDir, kept);
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  plan.target_children_before = null; // null NEVER removes the leaf (see the gating test above)
  writeFileSync(join(runDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  // Owner edits after the failed restitch:
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), contacts: [...meta.readMeta(NEW_K1).contacts || [],
    { name: 'added-later', address: OTHER }] });                     // a NEW contact on the skipped row
  meta.writeMeta(TGT, { ...meta.readMeta(TGT), children: ['mover', 'added-later'] }); // a NEW target child
  meta.writeMeta(OUT2, { ...meta.readMeta(OUT2), children: ['added-later', NEW_K1] }); // a NEW outside row
  const rolled = rollbackOnce(['rollback', SRC]);
  assert.equal(rolled.error, null, `${rolled.error?.message}`);
  assert.equal(rolled.machine.ids.reversed, 7, '2 rollback_cross + 3 rollback_restitch (intent+fs proof) + the root rename pair');
  // The target parent keeps the owner's addition; only the source's short name is gone.
  assert.deepEqual(meta.readMeta(TGT).children, ['mover', 'added-later'], 'null never removes the leaf: the source name and the post-failure child both survive');
  // The restored row keeps its post-failure contact addition (per-entry map-back only).
  const k1 = meta.readMeta(K1);
  assert.ok(k1.contacts.some((c) => c && c.name === 'added-later'), 'the contact the owner added to the row survives the restore (per-entry contacts map-back)');
  assert.equal(k1.address, K1, 'the descendant row WAS restored (journalled intent + the fs carries this run\'s landed values = applied)');
  // The outside passport: the rewritten NEW address row is mapped back, the new row stays.
  assert.deepEqual(meta.readMeta(OUT2).children, ['added-later', K1], 'rollback maps back only this run\'s rewritten entry; the owner\'s new row is preserved');
  assert.equal(meta.readMeta(OUT).parent, SRC, 'the cross_parent restore still happens for its own rewrite');
  // The tree is back at the old addresses (root pair), carrying the preserved additions.
  assert.ok(existsSync(join(agentsRoot, ...K1.split('/'))));
  assert.equal(journalOf(runDir).at(-1).step, 'rolled_back');
});
test('rollback: the removed name already present again is journalled already_present, never re-inserted or duplicated', () => {
  const BASE = 'base';
  const S = `${BASE}/mover`; // a REAL old parent: a root src has none
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(BASE, { children: ['mover'] });
  createNode(S, { children: ['kid-one'] });
  createNode(`${S}/kid-one`);
  createNode(TGT);
  const applied = applyOnce(['apply', S, TGT], undefined);
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  writeJournal(runDir, journalOf(runDir).filter((row) => row.step !== 'complete'));
  assert.deepEqual(meta.readMeta(BASE).children, [], 'the forward run removed the short name');
  meta.writeMeta(BASE, { ...meta.readMeta(BASE), children: ['mover'] }); // re-added after removal
  expectOutcome(rollbackOnce(['rollback', S]), 'move_apply_rolled_back', { code: 0, workStarted: true });
  assert.deepEqual(meta.readMeta(BASE).children, ['mover'], 'the re-added entry is kept exactly once');
  const j = journalOf(runDir);
  assert.ok(j.some((r) => r.step === 'rollback_old_parent_children' && r.status === 'done' && r.note === 'already_present'), 'the idempotent skip is journalled done');
  assert.equal(j.some((r) => r.step === 'rollback_old_parent_children' && r.status === 'intent'), false, 'no intent: nothing was mutated for an already-present name');
});
test('rollback reconciliation: a passport gone under a claimed restitch refuses; both sides of a reverse rename gone refuses as drifted state', () => {
  // Pre-move `was` snapshots let untouched descendants verify as already_original no-ops.
  const wasPlan = (lines) => makeRun(RUN1, { schema: 1, move_run_id: RUN1, src: SRC, target: TGT,
    new_root: NEW_SRC, cross_before: [], target_children_before: null, warnings: [],
    moves: scanPlan(RUN1, SRC, TGT).moves.map((row) => ({ ...row,
      was: { address: row.old, parent: row.old === SRC ? null : row.old === K1 ? SRC : K1,
        contacts: null, sessions: {} } })) }, lines);
  // 1. the journal claims a restitch done for SRC, but its passport at the NEW address is gone:
  setupTree();
  wasPlan([
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
    jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC),
  ]);
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
  rmSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/')), { recursive: true, force: true });
  const gone = rollbackOnce(['rollback', SRC]);
  expectOutcome(gone, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.deepEqual(gone.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.equal(journalOf(onlyRunDir()).some((r) => r.step === 'rollback_restitch' && r.status === 'intent'), false, 'no intent: the refusal happened before any write');
  // 2. the source row was NEVER restitched and its _meta is gone from BOTH addresses: the
  //    dual-hierarchy identity resolver locates _meta at NEITHER old nor new — a pre-write
  //    conflict with the journal, plan and tree byte-identical (never a "not_applied" guess).
  setupTree();
  wasPlan([
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
  rmSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/')), { recursive: true, force: true });
  const journalBefore = readFileSync(join(onlyRunDir(), 'journal.jsonl'), 'utf8');
  const drifted = rollbackOnce(['rollback', SRC]);
  expectOutcome(drifted, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.deepEqual(drifted.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.match(drifted.machine.detail ?? '', /_meta dir of mover: absent at BOTH/);
  assert.equal(readFileSync(join(onlyRunDir(), 'journal.jsonl'), 'utf8'), journalBefore, 'the journal is byte-identical: the identity refusal precedes ANY rollback step');
  assert.equal(journalOf(onlyRunDir()).some((r) => r.step === 'rolled_back'), false, 'the run is not marked reversed');
});
// a7 re-rollback regressions: a REAL interrupted run, then a first rollback that progressed
// partway (hand-driven reverse renames + rollback_* journal lines) before its crash.
test('a7 (c) re-rollback after BOTH reverse renames (before rolled_back) completes: already_reversed/already_original idempotent dones, no re-execution', () => {
  const { runDir } = realInterruptedRun();
  // The first rollback restored the re-stitch fields, reversed BOTH renames, then crashed
  renameSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/')), join(agentsRoot, '_meta', ...SRC.split('/')));
  renameSync(join(agentsRoot, ...NEW_SRC.split('/')), join(agentsRoot, ...SRC.split('/')));
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), address: SRC });
  const restored = meta.readMeta(SRC); // was.parent was null (a root move): drop the field again
  delete restored.parent;
  meta.writeMeta(SRC, restored);
  meta.writeMeta(K1, { ...meta.readMeta(K1), address: K1, parent: SRC });
  meta.writeMeta(K2, { ...meta.readMeta(K2), address: K2, parent: K1 });
  const rr = (a) => [jLine('rollback_restitch', 'intent', a), jLine('rollback_restitch', 'done', a, { note: 'already_original' })];
  appendLines(runDir, [...rr(SRC), ...rr(K1), ...rr(K2),
    jLine('rollback_move_meta', 'intent', SRC), jLine('rollback_move_meta', 'done', SRC),
    jLine('rollback_move_cell', 'intent', SRC), jLine('rollback_move_cell', 'done', SRC)]);
  const rolled = rollbackOnce(['rollback', SRC]);
  assert.equal(rolled.error, null, `the re-rollback completes: ${rolled.error?.message}`);
  expectOutcome(rolled, 'move_apply_rolled_back', { code: 0, workStarted: true });
  assert.equal(journalOf(runDir).at(-1).step, 'rolled_back', 'the run is closed as reversed');
  assert.ok(journalOf(runDir).some((r) => r.step === 'rollback_move_cell' && r.status === 'done' && r.note === 'already_reversed'), 'the cell rename is recorded already_reversed, never re-executed');
  assert.ok(journalOf(runDir).some((r) => r.step === 'rollback_restitch' && r.address === K2 && r.status === 'done' && r.note === 'already_original'), 'restored rows are already_original no-ops');
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the tree is whole at the old addresses');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false);
});
test('a7 (b) re-rollback after ONLY the first reverse rename (rollback_move_meta done, cell still at NEW) completes to rolled_back per the truth table', () => {
  const { runDir } = realInterruptedRun();
  // The first rollback reversed _meta only; the cell stays at NEW and the passports (under
  // the OLD _meta path) still carry LANDED values; restoreRow writes at ACTUAL located address.
  renameSync(join(agentsRoot, '_meta', ...NEW_SRC.split('/')), join(agentsRoot, '_meta', ...SRC.split('/')));
  appendLines(runDir, [jLine('rollback_move_meta', 'intent', SRC), jLine('rollback_move_meta', 'done', SRC)]);
  const rolled = rollbackOnce(['rollback', SRC]);
  expectOutcome(rolled, 'move_apply_rolled_back', { code: 0, workStarted: true });
  assert.equal(rolled.machine.ids.reversed, 4, '3 rollback_restitch (ACTUAL old passport location) + the ONE reverse cell rename');
  assert.equal(journalOf(runDir).at(-1).step, 'rolled_back');
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'the cell came back too');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false);
});
test('rollback cross restore: a snapshot parent that DISAPPEARED and a FOREIGN parent substitution both refuse before any write', () => {
  // 1. the outside passport's parent field was deleted after the forward cross_parent:
  const { runDir } = realInterruptedRun({ outside: true });
  const deleted = meta.readMeta(OUT); delete deleted.parent;
  meta.writeMeta(OUT, deleted);
  const refusedGone = rollbackOnce(['rollback', SRC]);
  expectOutcome(refusedGone, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.equal(journalOf(runDir).some((r) => r.step === 'rollback_cross' && r.status === 'intent'), false, 'no intent: the parent restore decision is made BEFORE any write');
  // 2. a foreign writer substituted the outside parent (neither rewrite nor snapshot value):
  setupTree();
  realInterruptedRun({ outside: true });
  meta.writeMeta(OUT, { ...meta.readMeta(OUT), parent: 'foreign/place' });
  const refusedForeign = rollbackOnce(['rollback', SRC]);
  expectOutcome(refusedForeign, 'move_apply_conflict', { code: 4, workStarted: false, partial: false });
  assert.equal(meta.readMeta(OUT).parent, 'foreign/place', 'the foreign value is never overwritten');
});
test('executeRollback run-location guards: a vanished run and a plan naming a different source refuse before any verification', () => {
  setupTree();
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT), new_root: NEW_SRC }, []);
  // A run id the in-mutex re-list does not know (the CLI would never pass one, but the
  // guard is the in-mutex authority, not the CLI's pre-mutex filter):
  const vanished = run(() => rollbackCore.executeRollback({ runId: RUN2, src: SRC }), { args: ['rollback', SRC] });
  assert.ok(vanished.error instanceof state.EngineDie && vanished.error.code === 4, `${vanished.error?.message}`);
  assert.deepEqual([vanished.machine?.reason_code, vanished.machine?.work_started], ['move_apply_conflict', false]);
  assert.match(vanished.machine?.detail ?? '', /vanished while the mutex was acquired/);
  // A plan substituted between the pre-mutex src filter and the in-mutex re-read is refused.
  const foreign = run(() => rollbackCore.executeRollback({ runId: RUN1, src: 'other-address' }), { args: ['rollback', SRC] });
  assert.ok(foreign.error instanceof state.EngineDie && foreign.error.code === 4
    && foreign.machine?.reason_code === 'move_apply_conflict', `${foreign.error?.message}`);
  assert.match(foreign.machine?.detail ?? '', /names a different source/);
  assert.equal(existsSync(join(MOVES_ROOT, RUN1, 'journal.jsonl')), false, 'nothing journalled'); });