// #46 a3-rework coverage: `old_parent_children` (forward removal, root/no-op skips, resume
// idempotency, foreign re-addition as evidence, rollback re-insertion incl. `already_present`),
// `cross_contact`, `session_invalidate` (closed with `moved_from_state: 'open'` +
// `state_reason: 'moved to <new>'`; only the state shape is driven — native enforcement
// needs a backend harness), rollback reopen (a foreign close fails the step), readJournal
// hardening (substituted/symlinked journal, undecodable NON-trailing line), rollback
// verification under the move mutex, per-operation reconciliation verdicts, resume
// re-verification of `session_invalidate`, old-parent re-addition vs unfinished removal,
// INCOMPLETE `was` (never best-effort), junction run-dir listRuns-null refusal, and the
// pre-write all-row identity proof (work_started false, no identity line).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

process.env.AT_MUTEX_WAIT_MS = '300';
const agentsRoot = sandbox('agent-tree-move-apply-a3-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const preview = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const outcome = await import('../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const { newLockToken } = await import('../../../../../skills/agent-new/assets/lib/coordination/locks-core/process.js');
const apply = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-apply.js');

const BASE = 'base';
const SRC = `${BASE}/mover`;      // the moved root UNDER an old parent
const K1 = `${SRC}/kid-one`;
const TGT = 'target-home';
const NEW_SRC = `${TGT}/mover`;
const NEW_K1 = `${NEW_SRC}/kid-one`;
const SOLE = 'sole';              // a root for root-move / no-op fixtures
const OUT = 'out-contact';        // outside passport holding a contact into the subtree
const MOVES_ROOT = join(agentsRoot, '_meta', 'moves');
const RUN1 = '5f000000-0000-4000-8000-000000000001';
let nextNodeId = 0;
const newNodeId = () => `5a000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
const OPEN_SESSION = { id: 'sess-a3', backend: 'claude', state: 'open' };
function createNode(address, { children = [], contacts = [], sessions = {} } = {}) {
  const slash = address.lastIndexOf('/');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash), children,
    contacts, limits: {}, pending_requests: [], state: 'live',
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
function setupTree() { // the moved root sits UNDER an old parent: the old_parent_children fixture
  rmSync(agentsRoot, { recursive: true, force: true });
  writeConfig();
  createNode(BASE, { children: ['mover'] });
  createNode(SRC, { children: ['kid-one'] });
  createNode(K1);
  createNode(TGT);
}
function run(fn, { args: argv = null, resume, json = false } = {}) {
  const prevArgs = state.args._, prevJson = state.args.json, prevResume = state.args.resume;
  const events = [];
  const restore = outcome.setOutcomeObserver((e) => events.push(e));
  const realLog = console.log; console.log = () => {};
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
  return { error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const applyOnce = (options) => run(apply.cmdMoveApply, options);
const rollbackOnce = () => run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
const resumeOnce = () => run(apply.cmdMoveApply, { args: ['apply', TGT], resume: SRC });
const onlyRunDir = () => join(MOVES_ROOT, readdirSync(MOVES_ROOT)[0]);
const journalOf = (dir) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n')
  .map((line) => { try { return JSON.parse(line); } catch { return null; } })
  .filter((r) => r && typeof r === 'object');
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
// A REAL interrupted run: apply to success, then strip the final `complete` step.
function realInterruptedRun({ sessions = false, outside = false } = {}) {
  setupTree();
  if (sessions) meta.writeMeta(K1, { ...meta.readMeta(K1), sessions: { main: { ...OPEN_SESSION } } });
  if (outside) {
    createNode(OUT);
    meta.writeMeta(OUT, { ...meta.readMeta(OUT), contacts: [{ name: 'peer', address: K1 }] });
  }
  const applied = applyOnce({});
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'));
  return { runDir, applied, plan: JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8')) };
}

test('old_parent_children: apply removes the moved leaf SHORT name from the OLD parent children[], records the snapshot, journals the step', () => {
  setupTree();
  assert.deepEqual(meta.readMeta(BASE).children, ['mover']);
  const done = applyOnce({});
  okOf(done, 'move_apply_ok');
  assert.deepEqual(meta.readMeta(BASE).children, [], 'the stale short-name entry is REMOVED by apply');
  assert.deepEqual(meta.readMeta(TGT).children, ['mover']);
  const runDir = onlyRunDir();
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  const srcRow = plan.moves.find((r) => r.old === SRC);
  assert.equal(srcRow.old_parent, BASE);
  assert.equal(srcRow.old_parent_children_removed, 'mover', 'ONLY the removed name is snapshotted');
  const journal = journalOf(runDir);
  const intent = journal.findIndex((r) => r.step === 'old_parent_children' && r.status === 'intent');
  const doneLine = journal.findIndex((r) => r.step === 'old_parent_children' && r.status === 'done');
  assert.ok(intent >= 0 && doneLine > intent, 'old_parent_children intent precedes done');
  assert.equal(journal.find((r) => r.step === 'old_parent_children' && r.status === 'done').ref, 'mover');
});

test('root moves and no-op moves skip old_parent_children entirely (no old_parent snapshot, no step, nothing closed)', () => {
  // 1. root move: no old parent exists.
  rmSync(agentsRoot, { recursive: true, force: true }); writeConfig();
  createNode(SOLE, { children: ['kid'], sessions: { main: { ...OPEN_SESSION } } });
  createNode(`${SOLE}/kid`);
  const root = applyOnce({ args: ['apply', SOLE] });
  okOf(root, 'move_apply_ok');
  const rootPlan = JSON.parse(readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8'));
  assert.equal('old_parent' in rootPlan.moves[0], false, 'a root move records no old_parent');
  assert.equal(journalOf(onlyRunDir()).some((r) => r.step === 'old_parent_children'), false);
  // 2. no-op move: NOTHING is removed and the open session of the no-op row stays open.
  rmSync(agentsRoot, { recursive: true, force: true }); writeConfig();
  createNode(SOLE, { children: ['kid'], sessions: { main: { ...OPEN_SESSION } } });
  createNode(`${SOLE}/kid`);
  const noop = applyOnce({ args: ['apply', SOLE] });
  okOf(noop, 'move_apply_ok');
  const noopPlan = JSON.parse(readFileSync(join(onlyRunDir(), 'plan.json'), 'utf8'));
  assert.equal('old_parent' in noopPlan.moves[0], false);
  assert.deepEqual(noopPlan.moves[0].was.sessions, {}, 'a no-op row snapshots NO sessions');
  assert.equal(meta.readMeta(SOLE).sessions.main.state, 'open', 'a no-op move never closes a session');
  assert.equal(journalOf(onlyRunDir()).some((r) => r.step === 'old_parent_children'), false);
  assert.equal(journalOf(onlyRunDir()).some((r) => r.step === 'session_invalidate'), false);
});

test('resume idempotency: an already-absent entry is done WITHOUT a new intent; a FOREIGN re-addition after removal is evidence, never removed', () => {
  setupTree();
  const applied = applyOnce({});
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  // Case 1: entry already absent (this run removed it), journal step lines stripped —
  // resume journals done idempotently and does NOT touch base's children.
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'old_parent_children' && r.step !== 'complete'));
  const resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  let journal = journalOf(runDir);
  assert.ok(journal.some((r) => r.step === 'old_parent_children' && r.status === 'done'),
    'the absent entry is recorded done');
  assert.equal(journal.some((r) => r.step === 'old_parent_children' && r.status === 'intent'), false,
    'no intent: nothing was mutated for an already-absent entry');
  assert.deepEqual(meta.readMeta(BASE).children, []);
  // Case 2: a name PRESENT in the old parent while the plan never snapshot-recorded a
  // removal: evidence_note only — NEVER removed blind.
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'old_parent_children' && r.step !== 'complete'));
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  delete plan.moves.find((r) => r.old === SRC).old_parent_children_removed;
  writeFileSync(join(runDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  meta.writeMeta(BASE, { ...meta.readMeta(BASE), children: ['mover'] });
  const resumed2 = resumeOnce();
  okOf(resumed2, 'move_apply_resumed_ok');
  journal = journalOf(runDir);
  const note = journal.find((r) => r.step === 'evidence_note' && r.address === BASE && r.ref === 'mover');
  assert.ok(note, 'the un-snapshotted present name is journalled as evidence');
  assert.equal(journal.some((r) => r.step === 'old_parent_children' && r.status === 'intent'), false,
    'no intent: the foreign name is never removed blind');
  assert.deepEqual(meta.readMeta(BASE).children, ['mover'], 'the foreign entry is NEVER removed');
  // Case 3: a CURRENT-round plan with the removal snapshot-recorded AND this run's removal
  // already journalled done — a foreign RE-addition between apply and resume is evidence.
  const plan3 = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  plan3.moves.find((r) => r.old === SRC).old_parent_children_removed = 'mover';
  writeFileSync(join(runDir, 'plan.json'), `${JSON.stringify(plan3, null, 2)}\n`);
  const keep = (r) => r.step !== 'old_parent_children' && r.step !== 'complete';
  writeJournal(runDir, [...journalOf(runDir).filter(keep),
    jLine('old_parent_children', 'intent', BASE, { ref: 'mover' }),
    jLine('old_parent_children', 'done', BASE, { ref: 'mover' })]);
  meta.writeMeta(BASE, { ...meta.readMeta(BASE), children: ['mover'] }); // re-added after removal
  okOf(resumeOnce(), 'move_apply_resumed_ok');
  journal = journalOf(runDir);
  assert.ok(journal.some((r) => r.step === 'evidence_note' && r.address === BASE && r.ref === 'mover'),
    'the foreign re-addition is journalled as evidence');
  assert.equal(journal.filter((r) => r.step === 'old_parent_children' && r.status === 'intent').length, 1,
    'no new intent: a foreign re-addition is never removed again (only the fixture history remains)');
  assert.deepEqual(meta.readMeta(BASE).children, ['mover'], 'the re-added entry SURVIVES the resume');
  // Case 4: only the INTENT is journalled (crash between intent and mutate): THIS run's own
  // unfinished removal IS completed.
  writeJournal(runDir, [...journalOf(runDir).filter(keep),
    jLine('old_parent_children', 'intent', BASE, { ref: 'mover' })]);
  okOf(resumeOnce(), 'move_apply_resumed_ok');
  assert.deepEqual(meta.readMeta(BASE).children, [], 'this run\'s own removal was completed');
  assert.ok(journalOf(runDir).some((r) => r.step === 'old_parent_children' && r.status === 'done'),
    'the completed removal is journalled done');
});

test('rollback re-inserts EXACTLY the removed name into the old parent children[]; foreign additions survive', () => {
  const { runDir } = realInterruptedRun();
  meta.writeMeta(BASE, { ...meta.readMeta(BASE), children: ['added-later'] }); // foreign addition only
  const rolled = rollbackOnce();
  okOf(rolled, 'move_apply_rolled_back');
  assert.deepEqual(meta.readMeta(BASE).children, ['added-later', 'mover'],
    'the removed name is re-inserted; the owner\'s later addition is never clobbered');
  const journal = journalOf(runDir);
  const step = journal.find((r) => r.step === 'rollback_old_parent_children' && r.status === 'done');
  assert.ok(step, 'the re-insertion is journalled done');
  assert.equal(step.ref, 'mover');
  assert.equal('note' in step, false, 'a truly re-inserted name carries no already_present note');
  assert.equal(journal.some((r) => r.step === 'rollback_old_parent_children' && r.status === 'intent'), true,
    're-insertion journals an intent before its done');
});

test('cross_contact: an outside passport contact pointing into the subtree is re-stitched, previewed as external_contact_ref, snapshotted and journalled', () => {
  setupTree();
  createNode(OUT);
  meta.writeMeta(OUT, { ...meta.readMeta(OUT), contacts: [{ name: 'peer', address: K1 }] });
  const scan = preview.movePreviewScan(SRC, TGT);
  const finding = scan.findings.find((f) => f.code === 'external_contact_ref');
  assert.ok(finding, 'preview reports the incoming contact as external_contact_ref (warn)');
  assert.equal([finding.address, finding.ref, finding.severity].join('|'), `${OUT}|${K1}|warn`);
  const done = applyOnce({});
  okOf(done, 'move_apply_ok');
  assert.deepEqual(meta.readMeta(OUT).contacts, [{ name: 'peer', address: NEW_K1 }],
    'the contact now points at the moved NEW address');
  const runDir = onlyRunDir();
  const plan = JSON.parse(readFileSync(join(runDir, 'plan.json'), 'utf8'));
  assert.deepEqual(plan.cross_before.find((r) => r.address === OUT),
    { address: OUT, parent: null, children: [], contacts: [K1] });
  const journal = journalOf(runDir);
  const step = journal.find((r) => r.step === 'cross_contact' && r.address === OUT);
  assert.ok(step, 'the re-stitch is journalled as cross_contact');
  assert.equal(step.ref, K1, 'the journal names the OLD contact address');
  const intent = journal.findIndex((r) => r.step === 'cross_contact' && r.status === 'intent');
  assert.ok(journal.some((r) => r.step === 'cross_contact' && r.status === 'done') && intent >= 0);
});

test('session_invalidate: a moved open session is terminally closed (moved_from_state open, reason "moved to <new>"), history intact; no-op untouched', () => {
  const { applied } = realInterruptedRun({ sessions: true });
  const sess = meta.readMeta(NEW_K1).sessions.main;
  assert.deepEqual([sess.state, sess.moved_from_state, sess.state_reason],
    ['closed', 'open', `moved to ${NEW_K1}`],
    'closed + moved_from_state + state_reason — the shape wake/core.js:37,64 and '
    + 'session-lifecycle/sessions.js:108,183 refuse on (native resume/send/fork-from)');
  assert.equal(sess.id, OPEN_SESSION.id, 'the session entry (history) is preserved, never deleted');
  assert.equal(sess.backend, OPEN_SESSION.backend);
  const journal = journalOf(join(MOVES_ROOT, applied.machine.ids.move_run_id));
  const step = journal.find((r) => r.step === 'session_invalidate' && r.address === K1 && r.status === 'done');
  assert.ok(step, 'the invalidation is journalled per moved open session');
  assert.equal(step.ref, 'main');
  // Rollback restores the session to exactly its previous open state.
  const rolled = rollbackOnce();
  okOf(rolled, 'move_apply_rolled_back');
  const restored = meta.readMeta(K1).sessions.main;
  assert.deepEqual([restored.state, 'moved_from_state' in restored, 'state_reason' in restored],
    ['open', false, false], 'rollback reopens EXACTLY the closed-by-move sessions, additively');
});

test('rollback: a FOREIGN close (closed without this run\'s moved marking) fails the step, never silently overwritten', () => {
  const { runDir } = realInterruptedRun({ sessions: true });
  meta.writeMeta(NEW_K1, { // a foreign writer closed the session their own way
    ...meta.readMeta(NEW_K1),
    sessions: { main: { ...OPEN_SESSION, state: 'closed', state_reason: 'owner closed it' } },
  });
  const rolled = rollbackOnce();
  dieOf(rolled, 4, 'move_apply_step_failed');
  assert.deepEqual([rolled.machine.work_started, rolled.machine.partial], [true, true]);
  const failed = journalOf(runDir).find((r) => r.step === 'rollback_restitch' && r.status === 'failed');
  assert.ok(failed, 'the failing restore is journalled failed');
  assert.equal(journalOf(runDir).some((r) => r.step === 'rolled_back'), false, 'the run is not marked reversed');
  assert.equal(meta.readMeta(NEW_K1).sessions.main.state_reason, 'owner closed it', 'the foreign close survives');
});

test('readJournal hardening: a substituted non-file journal, a symlinked journal and an undecodable NON-trailing line refuse; a torn trailing line stays fine', () => {
  // 1. journal.jsonl replaced by a DIRECTORY: never read through, never appended through.
  const runDir1 = setupJournalFixture();
  rmSync(join(runDir1, 'journal.jsonl'));
  mkdirSync(join(runDir1, 'journal.jsonl'));
  const refusedSub = rollbackOnce();
  dieOf(refusedSub, 4, 'move_apply_conflict');
  assert.equal(refusedSub.machine.work_started, false, 'refused before any write');
  // 2. a symlinked journal: the same lstat guard. File symlinks need privileges on some
  //    Windows setups — when the OS refuses, the non-file case already covers the branch.
  const runDir2 = setupJournalFixture();
  const journalPath = join(runDir2, 'journal.jsonl');
  let linked = true;
  try { symlinkSync(join(runDir2, 'plan.json'), `${journalPath}.lnk`, 'file'); }
  catch { linked = false; }
  if (linked) {
    rmSync(journalPath);
    renameSync(`${journalPath}.lnk`, journalPath); // the journal LEAF is now a link
    dieOf(rollbackOnce(), 4, 'move_apply_conflict');
  }
  // 3. an undecodable NON-trailing line is a conflict...
  const runDir3 = setupJournalFixture();
  writeFileSync(join(runDir3, 'journal.jsonl'),
    `${JSON.stringify(jLine('restitch', 'intent', SRC))}\n{ broken non-trailing\n${JSON.stringify(jLine('restitch', 'done', SRC))}\n`);
  dieOf(rollbackOnce(), 4, 'move_apply_conflict');
  // ...while a torn TRAILING append stays skippable and the rollback completes.
  const runDir4 = setupJournalFixture();
  writeFileSync(join(runDir4, 'journal.jsonl'),
    `${readFileSync(join(runDir4, 'journal.jsonl'), 'utf8').replace(/\n$/, '')}\n{ torn trailing`);
  const fine = rollbackOnce();
  assert.equal(fine.error, null, `a torn TRAILING line is skippable: ${fine.error?.message}`);
});

test('rollback verification under the move mutex: active state at the POST-RENAME address blocks; pre-write drift refuses with tree bytes unchanged', () => {
  const { runDir } = realInterruptedRun();
  const beforePlan = readFileSync(join(runDir, 'plan.json'), 'utf8');
  const beforeJournal = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
  // 1. a live session lock at the CURRENT (post-rename) address: only the in-mutex
  //    activeAt check catches it (the fresh scan sees no inventory at the gone old root).
  const lockDir = join(agentsRoot, '_meta', ...NEW_SRC.split('/'), 'locks');
  mkdirSync(lockDir, { recursive: true });
  const lockPath = join(lockDir, 'main.json');
  writeFileSync(lockPath, `${JSON.stringify({ started_at: new Date().toISOString(), call: 'send', token: newLockToken() })}\n`);
  const blocked = rollbackOnce();
  dieOf(blocked, 4, 'move_apply_conflict');
  assert.deepEqual([blocked.machine.work_started, blocked.machine.partial], [false, false],
    'the refusal happened before ANY write');
  assert.equal(existsSync(lockPath), true, 'a foreign live lock is never deleted');
  // 2. drift: the plan's target passport vanished (target_missing, never forgivable) —
  //    refused with plan.json and journal.jsonl byte-identical.
  rmSync(join(agentsRoot, '_meta', ...TGT.split('/'), 'passport.json'));
  const drifted = rollbackOnce();
  dieOf(drifted, 4, 'move_apply_conflict');
  assert.ok(drifted.machine.findings.some((f) => f.code === 'target_missing'));
  assert.equal(readFileSync(join(runDir, 'plan.json'), 'utf8'), beforePlan, 'tree bytes unchanged');
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), beforeJournal, 'tree bytes unchanged');
  // 3. concurrent completion (the journal gains `complete` between the read-only location
  //    pass and the in-mutex verification): never rolled back.
  writeFileSync(join(runDir, 'journal.jsonl'), `${beforeJournal}${JSON.stringify(jLine('complete', 'done'))}\n`);
  dieOf(rollbackOnce(), 4, 'move_rollback_completed_refused');
});

test('a junction run-directory leaf is an AMBIGUOUS runs state: listRuns returns null and resume refuses move_apply_conflict BEFORE the mutex (work never started, never a silent skip)', () => {
  setupTree();
  const applied = applyOnce({});
  assert.equal(applied.error, null);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  const real = `${runDir}.real`;
  renameSync(runDir, real);
  symlinkSync(real, runDir, 'junction'); // the run dir leaf is now a link
  writeJournal(real, journalOf(real).filter((r) => r.step !== 'complete'));
  const refused = resumeOnce();
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false],
    'an ambiguous runs listing refuses before anything runs — no landed state is ever guessed around');
  assert.deepEqual(refused.machine.ids, { address: SRC },
    'the pre-mutex listRuns refusal carries the src only (no run id is resolved)');
  rmSync(runDir, { recursive: true, force: true }); // removes the junction LINK only (later tests re-setup)
});

test('an INCOMPLETE `was` snapshot (sessions dropped while session_invalidate progress is claimed) refuses resume AND rollback — never best-effort', () => {
  for (const verb of ['resume', 'rollback']) {
    const { runDir, plan } = realInterruptedRun({ sessions: true });
    delete plan.moves.find((r) => r.old === K1).was.sessions; // the completeness blocker
    writeFileSync(join(runDir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
    const journalBefore = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
    const refused = verb === 'resume' ? resumeOnce()
      : run(apply.cmdMoveRollback, { args: ['rollback', SRC] });
    dieOf(refused, 4, 'move_apply_conflict');
    assert.equal(refused.machine.work_started, false, `${verb}: refuses before any write`);
    assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), journalBefore,
      `${verb}: journal byte-identical — absence of evidence is never evidence of absence`);
  }
});

test('pre-write identity proof on resume: a profile-vs-passport disagreement INSIDE the node refuses as move_apply_conflict BEFORE any write (work_started false)', () => {
  setupTree();
  const applied = applyOnce({});
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  const foreignId = newNodeId();
  writeFileSync(join(agentsRoot, ...NEW_K1.split('/'), 'node.json'),
    `${JSON.stringify({ schema_version: 1, id: foreignId, state: 'active' }, null, 2)}\n`);
  const passportId = meta.readMeta(NEW_K1).node_id;
  assert.notEqual(passportId.toLowerCase(), foreignId.toLowerCase());
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'
    && !(r.step === 'restitch' && r.address === K1)));
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), address: K1, parent: SRC }); // restitch never landed
  const journalBefore = readFileSync(join(runDir, 'journal.jsonl'), 'utf8');
  const refused = resumeOnce();
  dieOf(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial], [false, false]);
  assert.ok((refused.machine.detail ?? '').includes(`cell/passport identity disagreement for ${K1}`));
  assert.equal(readFileSync(join(runDir, 'journal.jsonl'), 'utf8'), journalBefore, 'refused before any write: journal byte-identical');
  assert.equal(journalOf(runDir).some((r) => r.step === 'identity'), false, 'the pre-write proof emits no identity journal line');
});

test('rollback per-operation reconciliation: a journal claiming done over a FOREIGN substitution refuses without overwriting; an original-value row is already_original', () => {
  setupTree();
  const srcId = meta.readMeta(SRC).node_id, k1Id = meta.readMeta(K1).node_id;
  meta.writeMeta(K1, { ...meta.readMeta(K1), address: 'foreign/placeholder' }); // neither landed nor original
  const plan = {
    schema: 1, move_run_id: RUN1, src: SRC, target: TGT, new_root: NEW_SRC,
    moves: [
      { id: srcId, old: SRC, new: NEW_SRC,
        was: { address: SRC, parent: BASE, contacts: null, sessions: {} },
        old_parent: BASE, old_parent_children_removed: 'mover' },
      { id: k1Id, old: K1, new: NEW_K1,
        was: { address: K1, parent: SRC, contacts: null, sessions: {} } },
    ],
    cross_before: [], target_children_before: null, warnings: [],
  };
  mkdirSync(join(agentsRoot, '_meta', ...TGT.split('/')), { recursive: true });
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
  meta.writeMeta(BASE, { ...meta.readMeta(BASE), children: [] }); // the journalled removal matches the disk
  mkdirSync(join(MOVES_ROOT, RUN1), { recursive: true });
  writeFileSync(join(MOVES_ROOT, RUN1, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  writeJournal(join(MOVES_ROOT, RUN1), [
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
    jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC),
    jLine('restitch', 'intent', K1), jLine('restitch', 'done', K1),
    jLine('old_parent_children', 'intent', BASE, { ref: 'mover' }),
    jLine('old_parent_children', 'done', BASE, { ref: 'mover' }),
  ]);
  const refused = rollbackOnce();
  dieOf(refused, 4, 'move_apply_conflict');
  assert.equal(refused.machine.work_started, false, 'the foreign row is detected BEFORE any write');
  assert.equal(meta.readMeta(NEW_K1).address, 'foreign/placeholder', 'never overwritten');
  // The 'original' branch: the row's passport at its ACTUAL NEW location carries the
  // snapshot values — recorded done idempotently (already_original), nothing rewritten.
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), address: K1, parent: SRC });
  const rolled = rollbackOnce();
  okOf(rolled, 'move_apply_rolled_back');
  const journal = journalOf(join(MOVES_ROOT, RUN1));
  assert.ok(journal.some((r) => r.step === 'rollback_restitch' && r.address === K1
    && r.status === 'done' && r.note === 'already_original'), 'the original row is a no-op done');
  assert.ok(journal.some((r) => r.step === 'rollback_old_parent_children' && r.status === 'done'),
    'the old parent name is re-inserted');
  assert.deepEqual(meta.readMeta(BASE).children, ['mover']);
});

test('resume re-verifies session_invalidate: an intact marking is skipped idempotently; a session reopened after the done line is re-closed; stripped done lines re-run the idempotent close', () => {
  // 1. journal done + marking intact: no second intent, the session is not touched again.
  let { runDir } = realInterruptedRun({ sessions: true });
  let resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  let journal = journalOf(runDir);
  assert.equal(journal.filter((r) => r.step === 'session_invalidate' && r.status === 'intent').length, 1,
    'no second intent: the done + intact marking is skipped idempotently');
  assert.equal(meta.readMeta(NEW_K1).sessions.main.state_reason, `moved to ${NEW_K1}`);
  // 2. the done line stands but a foreign writer REOPENED the session after it: resume
  //    re-closes it with a second intent+done (sessionVerdict sees 'original').
  ({ runDir } = realInterruptedRun({ sessions: true }));
  meta.writeMeta(NEW_K1, { ...meta.readMeta(NEW_K1), sessions: { main: { ...OPEN_SESSION } } });
  resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  journal = journalOf(runDir);
  assert.equal(journal.filter((r) => r.step === 'session_invalidate' && r.status === 'intent').length, 2,
    'the reopened session was re-closed by a second intent+done');
  const sess = meta.readMeta(NEW_K1).sessions.main;
  assert.deepEqual([sess.state, sess.moved_from_state, sess.state_reason],
    ['closed', 'open', `moved to ${NEW_K1}`], 'the reopened session carries this run\'s marking again');
  // 3. the session_invalidate lines are stripped while the passport session is
  //    already closed: the step re-runs (its mutate is a no-op for a non-open entry) and
  //    journals one fresh intent+done — never assumed from the passport alone.
  ({ runDir } = realInterruptedRun({ sessions: true }));
  writeJournal(runDir, journalOf(runDir).filter((r) => !(r.step === 'session_invalidate') && r.step !== 'complete'));
  resumed = resumeOnce();
  okOf(resumed, 'move_apply_resumed_ok');
  journal = journalOf(runDir);
  assert.equal(journal.filter((r) => r.step === 'session_invalidate' && r.status === 'intent').length, 1,
    'the stripped step was re-executed with a fresh intent, not guessed from the closed state');
  assert.equal(journal.at(-1).step, 'complete');
});

// --- fixture helpers for the journal-hardening / mutex tests ----------------
function setupJournalFixture() {
  setupTree();
  const applied = applyOnce({});
  assert.equal(applied.error, null, `${applied.error?.message}`);
  const runDir = join(MOVES_ROOT, applied.machine.ids.move_run_id);
  writeJournal(runDir, journalOf(runDir).filter((r) => r.step !== 'complete'));
  return runDir;
}
