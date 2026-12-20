// #46 REWORK: `move apply` success path and `move apply --resume` on fixture trees
// (in-process). Covered here: the no-op sole-subtree success (outcome document, plan.json
// shape with the REWORK's per-field `was: { address, parent, contacts, sessions }`
// snapshots, journal intent-before-done ordering, no-op rows' idempotent rename dones,
// evidence notes, sessions note), the REAL move of a NESTED subtree under a target, the
// cross pass in BOTH directions, recovery/preview at the new address, journal-state resume
// reconciliation (truncate/torn, missing journal, intent-without-done reconciled with the
// filesystem — landed intent = applied, done without landed = drift —, torn-tail repair,
// substituted non-file journal), already_done, pre-mutex plan-mismatch
// conflict, a plan whose rows lack `was` (structurally invalid → listRuns null → refusal
// BEFORE the first rename, tree and journal byte-identical), and a passport BLOCKED at its
// new address caught by the initial pre-write identity proof (work_started false, no
// journal writes). Rollback and per-interruption-point fixtures live in the sibling files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-move-apply-resume-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const preview = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const outcome = await import('../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const apply = await import('../../../../../skills/agent-new/assets/lib/views/cold/move-apply.js');

const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${K1}/kid-two`; // NESTED: a grandchild — the rework's real subtree shape
const TGT = 'target-home';
const NEW_SRC = `${TGT}/mover`;
const NEW_K1 = `${NEW_SRC}/kid-one`;
const NEW_K2 = `${NEW_K1}/kid-two`;
const OUT_PARENT = 'out-link';    // outside passport whose `parent` names a moved old address
const OUT_CHILDREN = 'out-kids';  // outside passport with a FULL-ADDRESS child row into the subtree
const OTHER = 'contact-peer';
const MOVES_ROOT = join(agentsRoot, '_meta', 'moves');
const RUN1 = '5f000000-0000-4000-8000-000000000001';
let nextNodeId = 0;
const newNodeId = () => `5c000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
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
function writeConfig() {
  meta.writeConfig({ format_version: 6, depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
}
function setupSole() { // ONLY the moved subtree: every previewed address is a moved address
  rmSync(agentsRoot, { recursive: true, force: true });
  writeConfig();
  createNode(SRC, { children: ['kid-one'] });
  createNode(K1, { children: ['kid-two'] });
  createNode(K2);
}
function setupTree() {
  setupSole();
  createNode(TGT);
}
// A portable owner map in the source's cell (signed marker + agent: link, as publishOwnerMap writes).
function writeOwnerMap(id) {
  const dir = join(agentsRoot, ...SRC.split('/'), 'notes', 'area-handoffs');
  mkdirSync(dir, { recursive: true });
  const encoded = K1.split('/').map(encodeURIComponent).join('%2F');
  writeFileSync(join(dir, `${id}.md`),
    `<!-- area-handoff:${id}:${'a'.repeat(64)} -->\n# Area owner: t\n\nSpecialist: [x](agent:${encoded})\n`);
  return join(dir, `${id}.md`);
}
const hashOf = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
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
const runDirOf = (id) => join(MOVES_ROOT, id);
const journalOf = (dir) => readFileSync(join(dir, 'journal.jsonl'), 'utf8').trim().split('\n')
  .map((line) => { try { return JSON.parse(line); } catch { return null; } })
  .filter((row) => row && typeof row === 'object');
function makeRun(id, plan, journalLines = []) {
  const dir = runDirOf(id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
  if (journalLines.length) writeFileSync(join(dir, 'journal.jsonl'),
    `${journalLines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return dir;
}
// A usable plan fixture: FULL-shape per the hardened validatePlan (real row UUIDs, `was`
// on every row, new_root equal to the exact re-stitch geometry, move_run_id === dir).
const scanPlan = (id, src, target) => ({ schema: 1, move_run_id: id, src, target,
  new_root: target ? `${target}/${src.split('/').pop()}` : src.split('/').pop(),
  moves: preview.movePreviewScan(src, target).moves.map((row) => ({ ...row,
    was: { address: row.old,
      parent: row.old.includes('/') ? row.old.slice(0, row.old.lastIndexOf('/')) : null,
      contacts: null, sessions: {} } })) });
const jLine = (step, status, address, extra = {}) =>
  ({ at: '2026-12-15T00:00:00.000Z', step, status, ...(address ? { address } : {}), ...extra });
function dieOnce(ran, code, reason) {
  assert.ok(ran.error instanceof state.EngineDie && ran.error.code === code,
    `dies with exit ${code}: ${ran.error?.message}`);
  assert.equal(ran.machine?.reason_code, reason);
  assert.equal(ran.machine?.paid_stage, 'not_started');
  return ran.error;
}
// The rework's physical rename: ONE root pair moves the whole nested subtree.
function landRoot() {
  renameSync(join(agentsRoot, ...SRC.split('/')), join(agentsRoot, ...NEW_SRC.split('/')));
  renameSync(join(agentsRoot, '_meta', ...SRC.split('/')), join(agentsRoot, '_meta', ...NEW_SRC.split('/')));
}

test('no-op success on a sole-subtree tree: move_apply_ok, plan.json shape (was: address/parent/contacts), journal ordering, evidence notes, sessions note', () => {
  setupSole();
  const mapPath = writeOwnerMap('5e000000-0000-4000-8000-00000000000b');
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), sessions: { main: { id: 'sess-1', backend: 'claude' } } }); // cwd_bound_session warn
  meta.writeMeta(K2, { ...meta.readMeta(K2), contacts: [{ name: 'peer', address: K1 }] }); // in-subtree contact
  const done = applyOnce({ args: ['apply', SRC] });
  assert.equal(done.error, null, `${done.error?.message}`);
  assert.equal(done.result.moved, 3);
  assert.deepEqual([done.machine.reason_code, done.machine.exit_code], ['move_apply_ok', 0]);
  assert.deepEqual([done.machine.work_started, done.machine.partial, done.machine.paid_stage], [true, false, 'not_started']);
  assert.equal(done.machine.safe_next_action, 'none');
  assert.equal(done.machine.ids.address, SRC);
  assert.match(done.machine.ids.move_run_id, /^[0-9a-f-]{36}$/);
  // plan.json: written once, before the first mutation, with the REWORK's read-only `was` fields — `address`, `parent`, a deep copy of `contacts`. NO `was.children` any more.
  const plan = JSON.parse(readFileSync(join(runDirOf(done.machine.ids.move_run_id), 'plan.json'), 'utf8'));
  assert.deepEqual([plan.schema, plan.src, plan.target, plan.new_root], [1, SRC, null, 'mover']);
  assert.match(plan.started_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(plan.moves.map((row) => [row.old, row.new]),
    [[SRC, SRC], [K1, K1], [K2, K2]]);
  for (const row of plan.moves) {
    const slash = row.old.lastIndexOf('/');
    assert.deepEqual(row.was, { address: row.old,
      parent: slash < 0 ? null : row.old.slice(0, slash),
      contacts: row.old === K2 ? [{ name: 'peer', address: K1 }] : [],
      sessions: {} }, 'was carries the open-session snapshot too (a no-op row: empty; empty contacts stay [])');
  }
  assert.deepEqual(plan.cross_before, [], 'a sole-subtree tree touches no outside passport');
  assert.deepEqual(plan.target_children_before, null);
  assert.deepEqual(plan.warnings, ['handoff_map_link', 'cwd_bound_session'],
    'non-error finding codes are echoed into warnings (finding order); the info-severity rollback_plan note is apply machinery, not an observed condition, and never enters warnings');
  // journal.jsonl: append-only, intent BEFORE done, a final `complete` step. A no-op root
  // move (new parent already current) journals NO rename INTENTS: the rename steps are
  // recorded as idempotent dones only (nothing was renamed, nothing disabled).
  const journal = journalOf(runDirOf(done.machine.ids.move_run_id));
  assert.equal(journal.at(0).step, 'begin');
  for (const name of ['move_cell', 'move_meta']) {
    assert.equal(journal.filter((row) => row.step === name && row.status === 'intent').length, 0,
      `a no-op row journals no ${name} intent`);
    assert.equal(journal.filter((row) => row.step === name && row.status === 'done').length, 1,
      `the no-op ${name} is recorded as exactly ONE idempotent done (no intent, no rename)`);
  }
  assert.equal(journal.at(-1).step, 'complete');
  assert.equal(journal.at(-1).status, 'done');
  const restitchIntent = journal.findIndex((row) => row.step === 'restitch' && row.address === SRC && row.status === 'intent');
  const restitchDone = journal.findIndex((row) => row.step === 'restitch' && row.address === SRC && row.status === 'done');
  assert.ok(restitchIntent >= 0 && restitchDone > restitchIntent, 'restitch intent precedes done');
  const evidence = journal.filter((row) => row.step === 'evidence_note');
  assert.ok(evidence.some((row) => row.address === SRC && row.session === 'main'), 'the cwd-bound session is recorded as evidence, never rewritten');
  assert.ok(evidence.some((row) => row.address === SRC && row.operation_id === '5e000000-0000-4000-8000-00000000000b'),
    'the signed owner map is recorded as evidence');
  // Passport re-stitch: the root's parent field is removed; the in-subtree contact is unchanged.
  assert.equal('parent' in meta.readMeta(SRC), false, 'a root move removes the parent field');
  assert.equal(meta.readMeta(K2).contacts[0].address, K1);
  assert.equal(meta.readMeta(K1).parent, SRC);
  // Historical/signed evidence byte-identical; the text output names the sessions note.
  assert.ok(done.lines.includes('Evidence notes'));
  assert.ok(done.lines.some((line) => line.includes('Sessions recorded in the moved passports are marked closed')));
  assert.ok(done.lines.some((line) => line.includes('move apply: 3 move(s) applied.')));
  assert.match(hashOf(mapPath), /^[0-9a-f]{64}$/, 'the signed owner map still reads');
});

test('real move of a nested subtree under a target: two renames, per-row restitch (address included) and BOTH cross directions land (move_apply_ok)', () => {
  setupTree();
  const mapPath = writeOwnerMap('5e000000-0000-4000-8000-00000000000c');
  const mapHash = hashOf(mapPath);
  const tgtChildrenBefore = meta.readMeta(TGT).children;
  // Outside links that only WARN: the cross-boundary pass is the thing that rewrites them.
  createNode(OTHER);
  createNode(OUT_PARENT);
  meta.writeMeta(OUT_PARENT, { ...meta.readMeta(OUT_PARENT), parent: SRC }); // external_parent_ref (warn)
  createNode(OUT_CHILDREN);
  meta.writeMeta(OUT_CHILDREN, { ...meta.readMeta(OUT_CHILDREN), children: [K1] }); // full-address child row
  meta.writeMeta(K2, { ...meta.readMeta(K2), contacts: [{ name: 'ally', address: OTHER }] }); // moved -> outside (contact_ref warn)
  const scan = preview.movePreviewScan(SRC, TGT);
  assert.deepEqual(scan.findings.filter((f) => f.severity === 'error'), [], 'the fixture previews clean');
  assert.ok(scan.findings.some((f) => f.code === 'external_parent_ref'));
  assert.ok(scan.findings.some((f) => f.code === 'contact_ref'));
  const done = applyOnce({});
  assert.equal(done.error, null, `the cross-boundary pass must not crash: ${done.error?.message}`);
  assert.deepEqual([done.machine.reason_code, done.machine.exit_code, done.machine.work_started, done.machine.partial],
    ['move_apply_ok', 0, true, false]);
  assert.equal(done.machine.ids.moved, 3);
  assert.match(done.machine.ids.move_run_id, /^[0-9a-f-]{36}$/);
  // The whole nested subtree moved with ONE root pair; every row re-stitched at its new address.
  assert.equal(existsSync(join(agentsRoot, ...SRC.split('/'))), false);
  assert.ok(existsSync(join(agentsRoot, ...NEW_K2.split('/'))));
  assert.equal(meta.readMeta(NEW_SRC).address, NEW_SRC, 'the restitch rewrites the passport address field too');
  assert.equal(meta.readMeta(NEW_SRC).parent, TGT);
  assert.equal(meta.readMeta(NEW_K1).address, NEW_K1);
  assert.equal(meta.readMeta(NEW_K1).parent, NEW_SRC);
  assert.equal(meta.readMeta(NEW_K2).parent, NEW_K1);
  assert.deepEqual(meta.readMeta(K2.replace(SRC, NEW_SRC)).contacts, [{ name: 'ally', address: OTHER }],
    'a contact pointing OUTSIDE the subtree keeps its address');
  // Cross-boundary contract: children[] holds SHORT names; the source's freshly added short
  // leaf name 'mover' is NEVER rewritten by the pass.
  assert.deepEqual(meta.readMeta(TGT).children, ['mover']);
  assert.deepEqual(tgtChildrenBefore, [], 'the target started with no children');
  // Cross-boundary rewrites in BOTH directions.
  assert.equal(meta.readMeta(OUT_PARENT).parent, NEW_SRC, 'an outside passport parent naming a moved old address is rewritten');
  assert.deepEqual(meta.readMeta(OUT_CHILDREN).children, [NEW_K1], 'an outside full-address children row is rewritten');
  // plan.json: the cross_before snapshots of the touched outside passports.
  const plan = JSON.parse(readFileSync(join(runDirOf(done.machine.ids.move_run_id), 'plan.json'), 'utf8'));
  assert.deepEqual([plan.schema, plan.src, plan.target, plan.new_root], [1, SRC, TGT, `${TGT}/mover`]);
  assert.equal(plan.moves.find((row) => row.old === SRC).was.parent, null);
  assert.deepEqual(plan.target_children_before, tgtChildrenBefore);
  assert.deepEqual(plan.cross_before.map((row) => row.address).sort(), [OUT_CHILDREN, OUT_PARENT].sort());
  const outSnap = plan.cross_before.find((row) => row.address === OUT_PARENT);
  assert.deepEqual(outSnap, { address: OUT_PARENT, parent: SRC, children: [], contacts: [] });
  // journal.jsonl: begin + the two renames (source row only) + three restitches + the cross
  // steps + evidence notes + complete.
  const runDir = runDirOf(done.machine.ids.move_run_id);
  const journal = journalOf(runDir);
  for (const name of ['move_cell', 'move_meta']) {
    const addresses = journal.filter((row) => row.step === name && row.status === 'intent').map((row) => row.address);
    assert.deepEqual(addresses, [SRC], `${name} runs ONCE, on the source row only`);
  }
  for (const address of [SRC, K1, K2]) {
    const intent = journal.findIndex((row) => row.step === 'restitch' && row.address === address && row.status === 'intent');
    const doneLine = journal.findIndex((row) => row.step === 'restitch' && row.address === address && row.status === 'done');
    assert.ok(intent >= 0 && doneLine > intent, `restitch intent precedes done for ${address}`);
  }
  assert.ok(journal.some((row) => row.step === 'cross_parent' && row.address === OUT_PARENT && row.status === 'done'));
  assert.ok(journal.some((row) => row.step === 'cross_child' && row.address === OUT_CHILDREN && row.ref === K1 && row.status === 'done'));
  assert.equal(journal.at(-1).step, 'complete', 'the run completed');
  // Historical/signed evidence moved with the cell, byte-identical at the new path.
  assert.equal(hashOf(join(agentsRoot, ...NEW_SRC.split('/'), 'notes', 'area-handoffs', '5e000000-0000-4000-8000-00000000000c.md')), mapHash);
});

test('old parent children[]: apply REMOVES the stale SHORT entry of the moved root (old_parent_children step), snapshotting exactly that name', () => {
  rmSync(agentsRoot, { recursive: true, force: true });
  writeConfig();
  const S = 'base/mover';
  const BASE = 'base';
  createNode(BASE, { children: ['mover'] }); // the previous parent's stale children row
  createNode(S, { children: ['kid-one'] });
  createNode(`${S}/kid-one`);
  createNode(TGT);
  const done = applyOnce({ args: ['apply', S, TGT] });
  assert.equal(done.error, null, `${done.error?.message}`);
  assert.deepEqual([done.machine.reason_code, done.machine.exit_code], ['move_apply_ok', 0]);
  // The short name would keep resolving expansion base/mover — no longer the moved node —
  // forever: apply removes EXACTLY that entry (snapshot + old_parent_children step).
  assert.deepEqual(meta.readMeta(BASE).children, [], 'the stale short row was REMOVED by apply');
  assert.equal(meta.readMeta(`${TGT}/mover`).parent, TGT);
  const plan = JSON.parse(readFileSync(join(runDirOf(done.machine.ids.move_run_id), 'plan.json'), 'utf8'));
  const srcRow = plan.moves.find((row) => row.old === S);
  assert.equal(srcRow.old_parent, BASE);
  assert.equal(srcRow.old_parent_children_removed, 'mover', 'ONLY the removed name is snapshotted');
  const journal = journalOf(runDirOf(done.machine.ids.move_run_id));
  const intent = journal.findIndex((row) => row.step === 'old_parent_children' && row.status === 'intent');
  const doneLine = journal.findIndex((row) => row.step === 'old_parent_children' && row.status === 'done');
  assert.ok(intent >= 0 && doneLine > intent, 'old_parent_children intent precedes done');
  assert.equal(journal.find((row) => row.step === 'old_parent_children' && row.status === 'done').ref, 'mover');
});

test('resume with fully landed renames completes: mid-flight scan findings are reconciled and the landed `moved` short-circuit finishes the run', () => {
  setupTree();
  // reconcilableWith's landed-rename PROOF needs the plan's `new_root`; the fixture carries
  // it like every plan the implementation writes.
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT), new_root: `${TGT}/mover` }, [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), // only the intents survived the crash —
    jLine('move_meta', 'intent', SRC), // the renames themselves LANDED (see landRoot below)
  ]);
  // Physically land the ROOT PAIR only: the subtree is now at the new addresses (rework
  // geometry); the fresh scan reports source_missing/collisions — a rename that already
  // happened — which this run's own landed rows make reconcilable.
  landRoot();
  const resumed = applyOnce({ args: ['apply', TGT], resume: SRC });
  assert.equal(resumed.error, null, `${resumed.error?.message}`);
  assert.deepEqual([resumed.machine.reason_code, resumed.machine.exit_code, resumed.machine.work_started, resumed.machine.partial],
    ['move_apply_resumed_ok', 0, true, false]);
  assert.deepEqual(resumed.machine.ids, { address: SRC, move_run_id: RUN1, moved: 3 });
  assert.equal(existsSync(join(agentsRoot, ...SRC.split('/'))), false);
  assert.equal(meta.readMeta(NEW_SRC).parent, TGT);
  assert.equal(meta.readMeta(NEW_K2).address, NEW_K2);
  assert.deepEqual(meta.readMeta(TGT).children, ['mover'], 'children[] keeps the SHORT name on resume too');
  const journal = journalOf(runDirOf(RUN1));
  assert.equal(journal.at(-1).step, 'complete');
  // The landed renames were NOT re-executed: doRename saw state 'moved' and returned —
  // each step's fixture intent is reconciled with the filesystem (intent + landed = applied).
  assert.equal(journal.filter((row) => row.step === 'move_cell' && row.status === 'intent').length, 1, 'the landed rename was recognized from the filesystem alone');
  for (const a of [SRC, K1, K2]) {
    assert.ok(journal.some((row) => row.step === 'restitch' && row.address === a && row.status === 'done'), `the restitch of ${a} ran`);
  }
});

test('cross-boundary: an outside full-address children row ALREADY pointing at a moved NEW address is evidence, never a done rewrite', () => {
  rmSync(agentsRoot, { recursive: true, force: true });
  writeConfig();
  const S = 'mover';
  createNode(S, { children: ['kid-one'] });
  createNode(`${S}/kid-one`);
  createNode(TGT);
  // A pre-existing full-address row into the DESTINATION (this run never rewrote it: at
  // plan time it already pointed at the new address, so no cross_before snapshot exists).
  const OUT = 'pre-new';
  createNode(OUT);
  meta.writeMeta(OUT, { ...meta.readMeta(OUT), children: [`${TGT}/${S}`] });
  const done = applyOnce({ args: ['apply', S, TGT] });
  assert.equal(done.error, null, `${done.error?.message}`);
  assert.equal(done.machine.reason_code, 'move_apply_ok');
  // The row is untouched and journalled as an evidence observation — never a cross_child
  // done rewrite step, so rollback's cross_before restore never maps it back.
  assert.deepEqual(meta.readMeta(OUT).children, [`${TGT}/${S}`], 'the pre-existing row was not rewritten');
  const journal = journalOf(runDirOf(done.machine.ids.move_run_id));
  assert.equal(journal.some((row) => row.step === 'cross_child' && row.address === OUT), false, 'no cross_child step for a row this run never rewrote');
  const note = journal.find((row) => row.step === 'evidence_note' && row.address === OUT);
  assert.ok(note, 'the untouched row is journalled as an evidence observation');
  assert.equal(note.ref, `${TGT}/${S}`);
});

test('resume: a row passport BLOCKED at its new address is refused by the pre-write identity proof as move_apply_conflict (work never started, journal byte-identical)', () => {
  setupTree();
  makeRun(RUN1, { ...scanPlan(RUN1, SRC, TGT), new_root: `${TGT}/mover` }, [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  landRoot();
  // AFTER the landed rename: the descendant K1's passport leaf is replaced by a directory.
  // The fresh scan reads passports only along proven chains (the old _meta/<src> subtree is
  // gone; the fanout probe lstats only _meta/<TGT>'s own children), so no unsafe_path
  // blocker is pushed — the pre-write identity proof at the ACTUAL new addresses catches it.
  rmSync(join(agentsRoot, '_meta', ...NEW_K1.split('/'), 'passport.json'));
  mkdirSync(join(agentsRoot, '_meta', ...NEW_K1.split('/'), 'passport.json'), { recursive: true });
  const journalBefore = readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8');
  const refused = applyOnce({ args: ['apply', TGT], resume: SRC });
  dieOnce(refused, 4, 'move_apply_blockers_present');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial, refused.machine.paid_stage],
    [false, false, 'not_started']);
  assert.deepEqual(refused.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.ok((refused.machine.findings ?? []).some((finding) => finding.code === 'unsafe_path' && finding.path.endsWith('passport.json')), 'the blocked passport leaf is reported as unsafe_path');
  assert.equal(refused.machine.target, TGT, 'the target/moves/findings observation rides in extra');
  assert.ok(Array.isArray(refused.machine.moves) && Array.isArray(refused.machine.findings));
  const journal = journalOf(runDirOf(RUN1));
  assert.equal(journal.some((row) => row.step === 'restitch'), false, 'no row was restitched: the refusal precedes every write');
  assert.equal(journal.some((row) => row.step === 'complete'), false, 'the run is left unfinished');
  assert.equal(readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8'), journalBefore, 'journal byte-identical');
});

test('recovery at the new path: preview there reports no source_missing and the tree resolves the moved node', () => {
  setupTree();
  const done = applyOnce({});
  assert.equal(done.error, null, `${done.error?.message}`);
  const rescanned = preview.movePreviewScan(NEW_SRC, null);
  assert.deepEqual(rescanned.findings.filter((f) => f.code === 'source_missing'), [],
    'the moved node previews cleanly at its new address');
  // A target-less preview of the moved subtree plans the move back to the .agents root.
  assert.deepEqual(rescanned.moves.map((row) => row.old),
    [NEW_SRC, NEW_K1, NEW_K2]);
  assert.equal(meta.readMeta(NEW_SRC).node_id, JSON.parse(readFileSync(join(agentsRoot, ...NEW_SRC.split('/'), 'node.json'), 'utf8')).id);
});

test('resume of a fixture journal whose torn line sits INTERIOR refuses typed before anything runs (only a torn TRAILING tail is skippable)', () => {
  setupSole();
  makeRun(RUN1, scanPlan(RUN1, SRC, null), [
    jLine('restitch', 'intent', SRC),
    '{ torn journal line', // interior (writeJournal closes with a newline): NOT skippable
  ]);
  const before = readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8');
  const refused = applyOnce({ args: ['apply'], resume: SRC, json: true });
  dieOnce(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.ids],
    [false, { address: SRC, move_run_id: RUN1 }]);
  assert.equal(readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8'), before,
    'an unreadable interior line is never appended over');
});

test('resume with no journal file at all runs the run from the top and completes it', () => {
  setupSole();
  makeRun(RUN1, scanPlan(RUN1, SRC, null)); // plan only
  const resumed = applyOnce({ args: ['apply'], resume: SRC });
  assert.deepEqual([resumed.error, resumed.machine.reason_code, journalOf(runDirOf(RUN1)).at(-1).step],
    [null, 'move_apply_resumed_ok', 'complete']);
});

test('torn-tail repair: a torn trailing fragment is rewritten as ONE skippable torn_tail non-event before the next append; a substituted journal leaf refuses typed', () => {
  setupSole();
  const rows = preview.movePreviewScan(SRC, null).moves.map((row) => ({ ...row,
    was: { address: row.old, parent: row.old === SRC ? null : row.old.slice(0, row.old.lastIndexOf('/')),
      contacts: null, sessions: {} } }));
  makeRun(RUN1, { schema: 1, move_run_id: RUN1, src: SRC, target: null, new_root: SRC, moves: rows }, [
    jLine('restitch', 'intent', SRC), jLine('restitch', 'done', SRC), jLine('restitch', 'intent', K1)]);
  const journalPath = join(runDirOf(RUN1), 'journal.jsonl');
  writeFileSync(journalPath, `${readFileSync(journalPath, 'utf8')}${JSON.stringify(jLine('restitch', 'intent', K1)).slice(0, 12)}`); // a crash mid-append: no trailing newline
  const resumed = applyOnce({ args: ['apply'], resume: SRC });
  assert.deepEqual([resumed.error, resumed.machine.reason_code], [null, 'move_apply_resumed_ok']);
  // EVERY line parses now; the repaired tail is the reserved torn_tail/skipped non-event
  // (readJournal skips it) — never an interior undecodable line.
  const parsed = readFileSync(journalPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(parsed.some((row) => row.step === 'torn_tail' && row.status === 'skipped'), 'tail repaired as a non-event');
  assert.equal(parsed.at(-1).step, 'complete');
  assert.equal(parsed.filter((r) => r.step === 'restitch' && r.address === K1 && r.status === 'intent').length, 2,
    'the intent-only row was re-executed (the tail was repaired before the append)');
  // Non-ENOENT journal read failure: a substituted NON-FILE leaf is a typed conflict refusal.
  setupSole();
  makeRun(RUN1, scanPlan(RUN1, SRC, null));
  rmSync(join(runDirOf(RUN1), 'journal.jsonl'), { force: true }); mkdirSync(join(runDirOf(RUN1), 'journal.jsonl'));
  const refused = applyOnce({ args: ['apply'], resume: SRC });
  dieOnce(refused, 4, 'move_apply_conflict');
  assert.equal(refused.machine.work_started, false);
});

test('a plan whose rows lack `was` is STRUCTURALLY INVALID: resume refuses as move_apply_conflict BEFORE the mutex and before any rename (tree and journal byte-identical)', () => {
  setupTree();
  const plan = scanPlan(RUN1, SRC, TGT);
  delete plan.moves.find((row) => row.old === SRC).was; // incomplete evidence → validatePlan rejects
  makeRun(RUN1, plan, [jLine('restitch', 'intent', SRC)]);
  const journalBefore = readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8');
  const refused = applyOnce({ args: ['apply', TGT], resume: SRC });
  dieOnce(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.ids, refused.machine.work_started, refused.machine.partial],
    [{ address: SRC }, false, false],
    'the listRuns-null refusal is pre-mutex: the src only, work never started');
  assert.equal(existsSync(join(agentsRoot, ...SRC.split('/'))), true, 'nothing was renamed');
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false);
  assert.equal(readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8'), journalBefore,
    'the journal is byte-identical: nothing was written before the refusal');
  assert.equal(journalOf(runDirOf(RUN1)).some((row) => row.step === 'restitch' && row.status === 'done'), false,
    'no step completed: the refusal precedes any write');
});

test('idempotent re-run: a completed run refuses a fresh apply AND a resume with move_apply_already_done', () => {
  setupSole();
  makeRun(RUN1, scanPlan(RUN1, SRC, null), [jLine('complete', 'done')]);
  const fresh = applyOnce({ args: ['apply', SRC] });
  dieOnce(fresh, 4, 'move_apply_already_done');
  const resumed = applyOnce({ args: ['apply'], resume: SRC });
  dieOnce(resumed, 4, 'move_apply_already_done');
  assert.deepEqual(resumed.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.equal(resumed.machine.work_started, false);
});

test('a run whose plan no longer matches the verification is a conflict for resume, never guessed around', () => {
  setupTree();
  makeRun(RUN1, scanPlan(RUN1, SRC, 'move-other'), [jLine('move_cell', 'intent', SRC)]);
  const mismatched = applyOnce({ args: ['apply', TGT], resume: SRC });
  dieOnce(mismatched, 4, 'move_apply_conflict');
  assert.deepEqual(mismatched.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.equal(existsSync(join(agentsRoot, ...NEW_SRC.split('/'))), false, 'nothing was mutated');
  assert.equal(mismatched.machine.work_started, false);
});

test('resume: a journal claiming `done` the filesystem never saw is DRIFT — the geometry-vs-journal check refuses pre-write with the journal byte-identical', () => {
  setupTree();
  // The journal claims the renames are done; nothing ever landed: done-without-landed is
  // drift (only a bare INTENT is reconciled with the fs) — the identity pass refuses pre-write.
  makeRun(RUN1, scanPlan(RUN1, SRC, TGT), [
    jLine('begin', 'done', SRC),
    jLine('move_cell', 'intent', SRC), jLine('move_cell', 'done', SRC),
    jLine('move_meta', 'intent', SRC), jLine('move_meta', 'done', SRC),
  ]);
  assert.ok(existsSync(join(agentsRoot, ...SRC.split('/'))), 'fixture: the old source is still in place');
  const journalBefore = readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8');
  const refused = applyOnce({ args: ['apply', TGT], resume: SRC });
  dieOnce(refused, 4, 'move_apply_conflict');
  assert.deepEqual([refused.machine.work_started, refused.machine.partial, refused.machine.paid_stage],
    [false, false, 'not_started'], 'the drift refusal is pre-write');
  assert.deepEqual(refused.machine.ids, { address: SRC, move_run_id: RUN1 });
  assert.match(refused.machine.detail ?? '', /journal claims otherwise/);
  assert.equal(readFileSync(join(runDirOf(RUN1), 'journal.jsonl'), 'utf8'), journalBefore,
    'byte-identical: the refusal precedes any write');
});
