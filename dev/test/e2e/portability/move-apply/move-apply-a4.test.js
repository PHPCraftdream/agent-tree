// #46 a4-rework coverage: (a) unrelated outside passport skipped SILENTLY; (b) resume of
// an applied cross step confirms with a bare done (NO re-mutation); (c) pre-existing NEW
// link with no snapshot = evidence only; (d) restitch→session boundary recovery on resume
// and rollback; (e) intent-only + FOREIGN substitution refuses before the write; (f)
// rollback UUID identity proof refuses pre-write; (g) PRIVACY: plan-private keys never
// emitted; (i)/(iv) ownership requires map[snap.parent] (a MOVED OLD snapshot) and owned
// drift refuses with work_started TRUE (anyMutation/journal-done honesty), journal
// byte-identical; (ii) rollback pre-write identity phase; (iii) a fully no-op run (src
// actually under the target) succeeds everywhere; (b2) missing/disagreeing ids refuse
// resume AND rollback pre-write; (h) a journal-append failure is move_apply_conflict.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

process.env.AT_MUTEX_WAIT_MS = '300'; // test seam (state/args.js): short mutex deadlines
const agentsRoot = sandbox('agent-tree-move-apply-a4-');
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
const TGT = 'target-home';
const NEW_SRC = `${TGT}/mover`;
const NEW_K1 = `${NEW_SRC}/kid-one`;
const ELSEWHERE = 'elsewhere-node';   // an unrelated outside address (never moved)
const OUT_U = 'out-unrelated';        // outside passport pointing ONLY at unrelated addresses
const OUT_P = 'out-parent';           // outside passport whose parent names a moved old address
const MOVES_ROOT = join(agentsRoot, '_meta', 'moves');
const RUN1 = '5f000000-0000-4000-8000-000000000001';
let nextNodeId = 0;
const newNodeId = () => `5c100000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
const OPEN_SESSION = { id: 'sess-a4', backend: 'claude', state: 'open' };
function createNode(address, { children = [], contacts = [], sessions = {}, parent } = {}) {
  const slash = address.lastIndexOf('/');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: parent ?? (slash < 0 ? null : address.slice(0, slash)),
    children, contacts, limits: {}, pending_requests: [], state: 'live',
    born: `2026-12-15T00:00:00.000Z-${address}`, node_id: newNodeId(),
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions,
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: meta.readMeta(address).node_id, state: 'active' }, null, 2)}\n`);
}
function writeConfig() {
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
}
function setupTree() {
  rmSync(agentsRoot, { recursive: true, force: true });
  writeConfig();
  createNode(SRC, { children: ['kid-one'] });
  createNode(K1);
  createNode(TGT);
}
function run(fn, { args: argv = null, resume, json = false } = {}) {
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const lines = [], events = [];
  const restore = outcome.setOutcomeObserver((e) => events.push(e));
  const realLog = console.log; console.log = (...p) => lines.push(p.join(' '));
  state.args._ = argv ?? ['apply', SRC, TGT];
  if (resume === undefined) delete state.args.resume; else state.args.resume = resume;
  if (json) state.args.json = true; else delete state.args.json;
  let error = null, result = null;
  try { result = fn({ caller: null }); } catch (caught) { error = caught; }
  finally {
    console.log = realLog; restore(); state.args._ = prevArgs;
    if (prevJson === undefined) delete state.args.json; else state.args.json = prevJson;
    if (prevResume === undefined) delete state.args.resume; else state.args.resume = prevResume;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const applyOnce = (options) => run(apply.cmdMoveApply, options);
const rollbackOnce = () => run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
const resumeOnce = () => run(apply.cmdMoveApply, { args: ['apply', TGT], resume: SRC });
const onlyRunDir = () => join(MOVES_ROOT, readdirSync(MOVES_ROOT)[0]);
const journalOf = (dir) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n')
  .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
const writeJournal = (dir, rows) => writeFileSync(join(dir, 'journal.jsonl'),
  `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
const jLine = (step, status, address, extra = {}) =>
  ({ at: '2026-12-15T00:00:00.000Z', step, status, ...(address ? { address } : {}), ...extra });
function dieOf(ran, code, reason) {
  assert.ok(ran.error instanceof state.EngineDie && ran.error.code === code,
    `dies with exit ${code}: ${ran.error?.message}`);
  if (reason) assert.equal(ran.machine?.reason_code, reason);
  assert.equal(ran.machine?.paid_stage, 'not_started');
  return ran.machine;
}
const okOf = (ran, reason) => {
  assert.equal(ran.error, null, `${ran.error?.message}`);
  assert.equal(ran.machine.reason_code, reason);
  return ran.machine;
};
// A REAL apply to success (optionally with pre-apply passport tweaks), then `complete`
// truncated off — the interrupted-run state resume/rollback recover.
function realRun({ sessions = {}, before } = {}) {
  setupTree();
  if (before) before();
  if (Object.keys(sessions).length) {
    meta.writeMeta(K1, { ...meta.readMeta(K1), sessions });
  }
  const applied = applyOnce({});
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'));
  return { runDir, applied, runId: applied.machine.ids.move_run_id,
    plan: JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8')) };
}
const planWrite = (runDir, plan) =>
  writeFileSync(join(runDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
// (g) helper: collect EVERY key path of a parsed document and assert none is plan-private.
const PRIVATE_KEYS = ['was', 'old_parent', 'old_parent_children_removed', 'cross_before',
  'target_children_before'];
function privateKeys(value, prefix = '', found = []) {
  if (Array.isArray(value)) {
    value.forEach((entry, i) => privateKeys(entry, `${prefix}[${i}]`, found));
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const path = `${prefix}.${key}`;
      if (PRIVATE_KEYS.includes(key)) found.push(path);
      privateKeys(entry, path, found);
    }
  }
  return found;
}
function assertPublicDocument(ran, label) {
  const documents = [];
  if (ran.lines.length) {
    const parsed = JSON.parse(ran.lines.join('\n')); // --json emits EXACTLY one document
    documents.push(parsed);
  }
  if (ran.machine) documents.push(ran.machine);
  assert.ok(documents.length >= 1, `${label}: a document was emitted`);
  for (const document of documents) {
    assert.deepEqual(privateKeys(document), [],
      `${label}: no plan-private field reaches the emitted document`);
  }
}

test('(a) an unrelated outside passport is skipped SILENTLY: apply succeeds, nothing journalled for it, no conflict, no snapshot', () => {
  setupTree();
  createNode(ELSEWHERE);
  createNode(OUT_U, { parent: ELSEWHERE });
  meta.writeMeta(OUT_U, { ...meta.readMeta(OUT_U),
    children: ['some-unrelated-kid'], contacts: [{ name: 'peer', address: ELSEWHERE }] });
  const scan = preview.movePreviewScan(SRC, TGT);
  assert.deepEqual(scan.findings.filter((f) => f.severity === 'error'), [], 'the fixture previews clean');
  const done = applyOnce({});
  okOf(done, 'move_apply_ok');
  const runDir = join(MOVES_ROOT, done.machine.ids.move_run_id);
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.cross_before, [], 'an unrelated outside passport gets NO cross_before snapshot');
  const journal = journalOf(runDir);
  for (const step of ['cross_parent', 'cross_child', 'cross_contact', 'evidence_note']) {
    assert.equal(journal.some((r) => r.address === OUT_U && r.step === step), false,
      `no ${step} journal line for the unrelated passport (skipped silently)`);
  }
  // Its values are untouched — and never nulled.
  const out = meta.readMeta(OUT_U);
  assert.deepEqual([out.parent, out.children, out.contacts.map((c) => c.address)], [ELSEWHERE, ['some-unrelated-kid'], [ELSEWHERE]]);
});

test('(b) resume of an already-applied cross step: a bare idempotent done, NO re-mutation, no null written into children/contacts', () => {
  const { runDir } = realRun({ before: () => {
    createNode(OUT_P);
    meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: SRC });
    createNode('out-kids');
    meta.writeMeta('out-kids', { ...meta.readMeta('out-kids'), children: [K1] });
  } });
  // Everything landed; only the cross `done` lines are "lost": resume CONFIRMS with a bare done under the ORIGINAL intent's ref — never a second intent or re-mutation.
  writeJournal(runDir, journalOf(runDir).filter((r) => !(r.step.startsWith('cross_') && r.status === 'done')));
  const resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  const journal = journalOf(runDir);
  assert.ok(journal.some((r) => r.step === 'cross_parent' && r.address === OUT_P && r.status === 'done'), 'confirmed with a done line');
  assert.ok(journal.some((r) => r.step === 'cross_child' && r.address === 'out-kids' && r.status === 'done'));
  assert.equal(journal.filter((r) => r.step === 'cross_parent' && r.address === OUT_P && r.status === 'done').length, 1,
    'one done per step/ref: the confirm reuses the original ref, never duplicates');
  assert.equal(journal.filter((r) => r.step === 'cross_parent' && r.status === 'intent').length, 1,
    'ONE intent total (the original apply): the resume confirmed, never re-mutated');
  assert.equal(journal.filter((r) => r.step === 'cross_child' && r.status === 'intent').length, 1);
  assert.equal(meta.readMeta(OUT_P).parent, NEW_SRC, 'the parent link is exactly the planned NEW value');
  const kids = meta.readMeta('out-kids');
  assert.deepEqual(kids.children, [NEW_K1], 'the children row is exactly the planned NEW value');
  assert.ok(Array.isArray(kids.children) && Array.isArray(meta.readMeta(OUT_P).contacts), 'no null was ever written');
});

test('(c) resume: a pre-existing outside link to a moved NEW address with NO cross_before snapshot is left alone (evidence), not a conflict, not rewritten', () => {
  const { runDir, plan } = realRun();
  // Created AFTER the apply: a pre-existing full-address row into the DESTINATION this run never rewrote.
  createNode('pre-new');
  meta.writeMeta('pre-new', { ...meta.readMeta('pre-new'), children: [NEW_K1] });
  plan.cross_before = plan.cross_before.filter((row) => row.address !== 'pre-new');
  planWrite(runDir, plan);
  writeJournal(runDir, journalOf(runDir).filter((r) => !r.step.startsWith('cross_') && r.step !== 'complete'));
  const resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  const journal = journalOf(runDir);
  assert.equal(journal.some((r) => r.step === 'cross_child' && r.address === 'pre-new'), false, 'never a cross_child step on resume');
  const note = journal.find((r) => r.step === 'evidence_note' && r.address === 'pre-new');
  assert.ok(note, 'the pre-existing link is journalled as an evidence observation');
  assert.equal(note.ref, NEW_K1);
  assert.deepEqual(meta.readMeta('pre-new').children, [NEW_K1], 'the link was not rewritten');
});

test('(d) the restitch→session boundary: mixed closed/open sessions recover on resume (landed confirms, intent-only landed completes bare, reopened re-closes) and rollback reopens ONLY this run\'s closed sessions', () => {
  // 1. resume: the done-recorded session confirms idempotently; an intent-only landed one
  //    completes bare; an intent-only still-open one re-closes (intent+done).
  const { runDir } = realRun({ sessions: { main: { ...OPEN_SESSION }, side: { ...OPEN_SESSION, id: 's2' } } });
  const sess = () => meta.readMeta(NEW_K1).sessions;
  assert.equal(sess().main.state_reason, `moved to ${NEW_K1}`, 'main was closed by the apply');
  assert.equal(sess().side.state_reason, `moved to ${NEW_K1}`, 'side was closed by the apply');
  // side: keep ONLY its intent; marking already landed → bare done, no intent.
  const kept = journalOf(runDir).filter((r) => !(r.step === 'session_invalidate' && r.ref === 'side'));
  writeJournal(runDir, [...kept, jLine('session_invalidate', 'intent', K1, { ref: 'side', was_state: 'open' })]);
  // main: keep ONLY its intent (crash between intent and mutate) and REOPEN it — resume
  // re-closes it with a second intent+done.
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), sessions: { ...sess(), main: { ...OPEN_SESSION } } });
  writeJournal(runDir, journalOf(runDir).filter((r) => !(r.step === 'session_invalidate' && r.ref === 'main'
    && r.status === 'done')));
  const resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  const journal = journalOf(runDir);
  assert.equal(journal.filter((r) => r.step === 'session_invalidate' && r.ref === 'side' && r.status === 'intent').length, 1,
    'landed intent-only completed WITHOUT a second intent (no re-mutation)');
  assert.equal(journal.filter((r) => r.step === 'session_invalidate' && r.ref === 'main' && r.status === 'intent').length, 2, 're-closed by a second intent+done');
  assert.equal(sess().main.state_reason, `moved to ${NEW_K1}`);
  assert.equal(sess().side.state_reason, `moved to ${NEW_K1}`);
  // 2. rollback reopens ONLY this run's closed sessions: `forever` was owner-closed before
  //    the move (never in was.sessions) and stays closed.
  const { runDir: dir2 } = realRun({
    sessions: { main: { ...OPEN_SESSION }, forever: { id: 's3', state: 'closed', state_reason: 'owner closed it' } } });
  assert.equal(meta.readMeta(NEW_K1).sessions.main.state, 'closed');
  assert.equal(meta.readMeta(NEW_K1).sessions.forever.state_reason, 'owner closed it');
  const rolled = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
  okOf(rolled, 'move_apply_rolled_back');
  const back = meta.readMeta(K1).sessions;
  assert.deepEqual([back.main.state, 'moved_from_state' in back.main, 'state_reason' in back.main],
    ['open', false, false], "this run's closed session reopened to its recorded state");
  assert.deepEqual([back.forever.state, back.forever.state_reason],
    ['closed', 'owner closed it'], 'a session this run never closed stays closed');
  assert.equal(journalOf(dir2).at(-1).step, 'rolled_back');
});

test('(e) an intent-only step with a FOREIGN substitution at that field refuses BEFORE the write; done+original re-runs the idempotent step', () => {
  // 1. restitch intent-only for K1; its address field was substituted: resume refuses, never rewrites.
  const { runDir, plan } = realRun();
  planWrite(runDir, plan);
  writeJournal(runDir, journalOf(runDir).filter((r) => !(r.step === 'restitch' && r.address === K1)
    && !(r.step === 'session_invalidate' && r.address === K1) && r.step !== 'complete'));
  writeJournal(runDir, [...journalOf(runDir), jLine('restitch', 'intent', K1)]);
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), address: 'foreign/placeholder' });
  const refused = resumeOnce();
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [true, true]);
  assert.equal(meta.readMeta(NEW_K1).address, 'foreign/placeholder', 'the foreign value was never rewritten');
  assert.equal(journalOf(runDir).filter((r) => r.step === 'restitch' && r.address === K1 && r.status === 'done').length, 0, 'no new done: refused pre-write');
  // 2. done-recorded but the fs carries the ORIGINAL values: resume re-runs the idempotent restitch.
  writeJournal(runDir, journalOf(runDir).filter((r) => !(r.step === 'restitch' && r.address === K1)));
  writeJournal(runDir, [...journalOf(runDir),
    jLine('restitch', 'intent', K1), jLine('restitch', 'done', K1)]);
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), address: K1, parent: SRC }); // original values
  const resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  const journal = journalOf(runDir);
  assert.equal(journal.filter((r) => r.step === 'restitch' && r.address === K1 && r.status === 'intent').length, 2, 're-run (a second intent), not journal-confirmed');
  assert.equal(meta.readMeta(NEW_K1).address, NEW_K1, 'the re-stitch landed the planned values');
  // 3. the same original-values state under rollback: already_original, nothing rewritten.
  const { runDir: dir3 } = realRun();
  const plan3 = JSON.parse(readFileSync(join(dir3, 'plan.json'), 'utf8'));
  const row3 = plan3.moves.find((r) => r.old === K1);
  writeJournal(dir3, journalOf(dir3).filter((r) => !(r.step === 'restitch' && r.address === K1)));
  writeJournal(dir3, [...journalOf(dir3), jLine('restitch', 'intent', K1), jLine('restitch', 'done', K1)]);
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), address: row3.was.address, parent: row3.was.parent });
  const rolled = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
  okOf(rolled, 'move_apply_rolled_back');
  assert.ok(journalOf(dir3).some((r) => r.step === 'rollback_restitch' && r.address === K1
    && r.status === 'done' && r.note === 'already_original'), 'rollback skips the original-valued row');
  assert.equal(meta.readMeta(K1).address, K1);
});

test('(f) the rollback UUID identity proof: a node.json/passport mismatch at the current address refuses BEFORE any write', () => {
  setupTree();
  // Scan BEFORE the renames (the scan needs the old addresses), land the root pair and the re-stitch physically, journal restitch done; SINGLE row = first write point.
  const scan = preview.movePreviewScan(SRC, TGT);
  mkdirSync(join(agentsRoot, '_meta', ...TGT.split('/')), { recursive: true });
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
  meta.writeMeta(NEW_SRC, { ...meta.readMeta(NEW_SRC), address: NEW_SRC, parent: TGT }); // landed restitch
  const srcRow = scan.moves.find((row) => row.old === SRC);
  const dir = join(MOVES_ROOT, RUN1);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.json'), `${JSON.stringify({ schema: 1, move_run_id: RUN1, src: SRC,
    target: TGT, new_root: NEW_SRC, cross_before: [], target_children_before: null, warnings: [],
    moves: [{ ...srcRow, was: { address: SRC, parent: null, contacts: null, sessions: {} } }] }, null, 2)}\n`);
  writeFileSync(join(dir, 'journal.jsonl'), `${[
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
    jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC),
  ].map((r) => JSON.stringify(r)).join('\n')}\n`);
  // A foreign node.json at the CURRENT (new) address of the source row.
  writeFileSync(join(agentsRoot, ...NEW_SRC.split('/'), 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: newNodeId(), state: 'active' }, null, 2)}\n`);
  const journalBefore = readFileSync(join(dir, 'journal.jsonl'), 'utf8');
  const planBefore = readFileSync(join(dir, 'plan.json'), 'utf8');
  const refused = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false], 'detected BEFORE any restore write');
  assert.equal(meta.readMeta(NEW_SRC).address, NEW_SRC, 'the passport was never restored over');
  assert.equal(readFileSync(join(dir, 'journal.jsonl'), 'utf8'), journalBefore, 'the journal is byte-identical');
  assert.equal(readFileSync(join(dir, 'plan.json'), 'utf8'), planBefore, 'the plan is byte-identical');
});

test('(g2) rollback step failure: a live foreign cell mutex makes restoreRow throw mid-run (move_apply_step_failed, io_error, partial)', () => {
  const { runDir } = realRun();
  const lockDir = join(agentsRoot, '_meta', ...NEW_SRC.split('/'), 'locks');
  mkdirSync(lockDir, { recursive: true });
  const holder = join(lockDir, '_cell.mutex');
  writeFileSync(holder, `${JSON.stringify({ started_at: new Date().toISOString(), what: 'holder',
    pid: process.pid, token: newLockToken() })}\n`);
  try {
    const failed = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
    dieOf(failed, 4, 'move_apply_step_failed');
    assert.deepEqual([failed.machine.work_started, failed.machine.partial], [true, true]);
    const entry = journalOf(runDir).find((r) => r.step === 'rollback_restitch' && r.status === 'failed');
    assert.ok(entry, 'the failing restore is journalled failed');
    assert.equal(entry.category, 'io_error');
    assert.equal(journalOf(runDir).some((r) => r.step === 'rolled_back'), false, 'the run is not marked reversed');
    assert.equal(meta.readMeta(NEW_SRC).address, NEW_SRC, 'the landed row was not overwritten by the failure');
  } finally { rmSync(holder, { force: true }); }
});

test('(g) PRIVACY: every emitted --json document (apply and rollback, success and refusal) carries ONLY public fields', () => {
  setupTree();
  createNode(OUT_P);
  meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: SRC });
  const success = applyOnce({ json: true });
  okOf(success, 'move_apply_ok');
  assertPublicDocument(success, 'apply success --json');
  const runDir = join(MOVES_ROOT, success.machine.ids.move_run_id);
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'));
  const rolled = run(apply.cmdMoveRollback, { args: ['rollback', SRC], json: true });
  okOf(rolled, 'move_apply_rolled_back');
  assertPublicDocument(rolled, 'rollback success --json');
  // 3. apply refusal (--json): an occupied destination (address_collision blocker).
  setupTree();
  createNode(`${TGT}/mover`);
  const blocked = applyOnce({ json: true });
  dieOf(blocked, 4, 'move_apply_blockers_present');
  assertPublicDocument(blocked, 'apply refusal --json');
  // 4. rollback refusal (--json): a completed run is never rolled back.
  setupTree();
  mkdirSync(join(MOVES_ROOT, RUN1), { recursive: true });
  writeFileSync(join(MOVES_ROOT, RUN1, 'plan.json'), `${JSON.stringify({
    schema: 1, move_run_id: RUN1, src: SRC, target: TGT, new_root: NEW_SRC,
    moves: preview.movePreviewScan(SRC, TGT).moves.map((row) => ({ ...row,
      was: { address: row.old, parent: row.old.includes('/') ? row.old.slice(0, row.old.lastIndexOf('/')) : null,
        contacts: null, sessions: {} } })) })}\n`);
  writeFileSync(join(MOVES_ROOT, RUN1, 'journal.jsonl'), `${JSON.stringify(jLine('complete', 'done'))}\n`);
  const refusedRollback = run(apply.cmdMoveRollback, { args: ['rollback', SRC], json: true });
  dieOf(refusedRollback, 4, 'move_rollback_completed_refused');
  assertPublicDocument(refusedRollback, 'rollback refusal --json');
});

test('(h) rollback journal-append failure mid-run refuses TYPED as move_apply_conflict (partial), never a raw throw', () => {
  const { runDir } = realRun();
  const journalPath = join(runDir, 'journal.jsonl');
  chmodSync(journalPath, 0o444); // the first rollback intent append now throws (EPERM)
  try {
    const failed = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
    dieOf(failed, 4, 'move_apply_conflict');
    assert.deepEqual([failed.machine.work_started, failed.machine.partial], [true, true],
      'the typed refusal reports the run as started and partial');
    assert.ok(String(failed.machine.detail || '').includes('journal append refused'),
      'the refusal carries the journal-append detail');
    assert.equal(journalOf(runDir).some((r) => r.step === 'rolled_back'), false,
      'the run is never marked reversed after a failed intent append');
    assert.equal(meta.readMeta(NEW_SRC).address, NEW_SRC, 'no restore landed past the failed append');
  } finally { chmodSync(journalPath, 0o666); }
});

test('(i) cross ownership-first: an unowned coincidental match is an evidence note (value unchanged); an OWNED field with a foreign substitution refuses before any write', () => {
  // 1. fresh apply: an outside children row ALREADY at the new address with NO snapshot
  //    (unowned, coincidental revMap match) — evidence_note only.
  setupTree();
  createNode('pre-new');
  meta.writeMeta('pre-new', { ...meta.readMeta('pre-new'), children: [NEW_K1] });
  const fresh = applyOnce({});
  okOf(fresh, 'move_apply_ok');
  assert.ok(journalOf(join(MOVES_ROOT, fresh.machine.ids.move_run_id))
    .some((r) => r.step === 'evidence_note' && r.address === 'pre-new' && r.ref === NEW_K1),
    'the unowned coincidental match is journalled as evidence only');
  assert.deepEqual(meta.readMeta('pre-new').children, [NEW_K1], 'the value is never rewritten');
  // 2. OWNED drift: the snapshot's parent is a moved OLD address (SRC -> map[SRC]); the
  //    CURRENT value is another row's moved OLD address (K1): owned but foreign.
  const { runDir } = realRun({ before: () => {
    createNode(OUT_P);
    meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: SRC });
  } });
  meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: K1 });
  const refused = resumeOnce();
  dieOf(refused, 4, 'move_apply_conflict');
  assert.equal(meta.readMeta(OUT_P).parent, K1, 'the substituted value is never overwritten');
  assert.equal(journalOf(runDir).filter((r) => r.step === 'cross_parent' && r.address === OUT_P).length, 2, 'owned drift refuses before any new journal line');
});

test('(iv) OWNED cross_parent drift: a substitution equal to ANOTHER row\'s NEW address (the old revMap-derived ownership read it as "landed" and kept it) or an arbitrary third value (silently skipped before) refuses as move_apply_conflict — journal byte-identical, value untouched', () => {
  for (const foreign of [NEW_K1, 'foreign/elsewhere']) {
    const { runDir } = realRun({ before: () => {
      createNode(OUT_P);
      meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: SRC });
    } });
    meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: foreign });
    const before = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
    dieOf(resumeOnce(), 4, 'move_apply_conflict');
    assert.equal(meta.readMeta(OUT_P).parent, foreign, 'the substituted value is untouched');
    assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), before,
      'the journal is byte-identical: the refusal happened before any new journal line');
  }
});

test('(ii) rollback identity BEFORE ANY write: a substituted LAST descendant under a non-empty cross_before refuses with journal, plan and passports byte-identical', () => {
  const { runDir } = realRun({ before: () => {
    createNode(OUT_P);
    meta.writeMeta(OUT_P, { ...meta.readMeta(OUT_P), parent: SRC }); // non-empty cross_before
  } });
  writeFileSync(join(agentsRoot, ...NEW_K1.split('/'), 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: newNodeId(), state: 'active' }, null, 2)}\n`);
  const journalBefore = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
  const planBefore = readFileSync(join(runDir, 'plan.json'), 'utf8');
  const outBefore = readFileSync(join(agentsRoot, '_meta', ...OUT_P.split('/'), 'passport.json'), 'utf8');
  const refused = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false], 'identity runs before ANY write');
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), journalBefore, 'the journal is byte-identical');
  assert.equal(readFileSync(join(runDir, 'plan.json'), 'utf8'), planBefore, 'the plan is byte-identical');
  assert.equal(readFileSync(join(agentsRoot, '_meta', ...OUT_P.split('/'), 'passport.json'), 'utf8'), outBefore, 'never restored over');
  assert.equal(meta.readMeta(NEW_K1).address, NEW_K1, 'the substituted node was never touched');
});

test('(iii) a fully no-op run (src already under the target): apply, resume and rollback all succeed; identity contacts never read as drift; a pre-contained target leaf is never added or removed', () => {
  setupTree();
  const S = `${TGT}/mover`; // a REAL no-op: the source address is under the target already
  const K = `${S}/kid-one`;
  createNode(TGT, { children: ['mover', 'sib'] }); // the target ALREADY holds the leaf
  createNode(S, { children: ['kid-one'] });
  createNode(K);
  meta.writeMeta(S, { ...meta.readMeta(S), contacts: [{ name: 'peer', address: K }] });
  const applied = run(apply.cmdMoveApply, { args: ['apply', S, TGT] });
  okOf(applied, 'move_apply_ok');
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'));
  const resumed = run(apply.cmdMoveApply, { args: ['apply', TGT], resume: S });
  okOf(resumed, 'move_apply_resumed_ok');
  // The in-subtree contact (S -> K) is an IDENTITY mapping (excluded from the drift maps).
  assert.deepEqual(meta.readMeta(S).contacts, [{ name: 'peer', address: K }]);
  assert.deepEqual(meta.readMeta(TGT).children, ['mover', 'sib'], 'the pre-contained leaf was never added');
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'));
  const rolled = run(apply.cmdMoveRollback, { args: ['rollback', S] });
  okOf(rolled, 'move_apply_rolled_back');
  assert.equal(rolled.machine.ids.reversed, 2, 'each no-op row: ONE landed+journalled rollback_restitch done (nothing renamed)');
  assert.equal(journalOf(runDir).filter((r) => r.step === 'rollback_restitch' && r.status === 'done').length, 2);
  assert.deepEqual(meta.readMeta(TGT).children, ['mover', 'sib'], 'rollback never removes a pre-contained leaf');
  assert.deepEqual(meta.readMeta(S).contacts, [{ name: 'peer', address: K }], 'contacts survive both directions');
});
test('(b2) a MISSING node.json id, a MISSING passport id or an id DISAGREEMENT at a row actual location refuse resume AND rollback pre-write (journal byte-identical)', () => {
  const breakAndAssert = (mutate, label) => {
    const { runDir } = realRun();
    const before = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
    mutate();
    dieOf(resumeOnce(), 4, 'move_apply_conflict');
    const refused = run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
    dieOf(refused, 4, 'move_apply_conflict');
    assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false],
      `${label}: the identity refusal is pre-write on rollback too`);
    assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), before,
      `${label}: journal byte-identical — a missing id is a conflict, never "no evidence = fine"`);
  };
  breakAndAssert(() => rmSync(join(agentsRoot, ...NEW_K1.split('/'), 'node.json')), 'node.json id missing');
  breakAndAssert(() => { // passport id missing (node.json at the _meta's actual location intact)
    const p = join(agentsRoot, '_meta', ...NEW_K1.split('/'), 'passport.json');
    const passport = JSON.parse(readFileSync(p, 'utf8'));
    delete passport.node_id;
    writeFileSync(p, `${JSON.stringify(passport, null, 2)}\n`);
  }, 'passport id missing');
  breakAndAssert(() => writeFileSync(join(agentsRoot, ...NEW_K1.split('/'), 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: newNodeId(), state: 'active' }, null, 2)}\n`), 'ids disagree');
});
