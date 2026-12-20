// #45 portion (review a2 rewrite): read-only `move preview <src> [new-parent]`, in-process.
// `target` is the NEW PARENT (`move preview a/b c` maps a/b -> c/b; no target makes the source
// a root). A dying run returns nothing — every refused/failed assertion below checks the REAL
// machine outcome document (outcome observer: ids/target/moves/findings), never a result
// object. Owner-map shapes, lock statuses, external links and CLI spawn contracts live in
// dev/test/e2e/portability/. The only refusal mechanisms used here are portable on every
// platform (the OS refuses lstat/readdir beneath a plain FILE ancestor) — assertions check
// the failRead refusal TEXT, never a specific errno or platform behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-move-preview-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const preview = await import('../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const scan = await import('../../../../skills/agent-new/assets/lib/views/cold/move-preview-scan.js');
const outcome = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');

const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${SRC}/kid-two`;
const TGT = 'target-home';
const OTHER = 'move-other';
const WORKER = `${OTHER}/worker`;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let nextId = 0;
const newId = () => `10000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
let nextNodeId = 0;
const newNodeId = () => `34000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
const asOwner = (fn) => { const p = process.env.AGENT_TREE_CALLER; delete process.env.AGENT_TREE_CALLER;
  try { return fn(); } finally { if (p !== undefined) process.env.AGENT_TREE_CALLER = p; } };

// One move-preview call exactly as the dispatcher drives it (args._ starts with the verb);
// stdout and the machine outcome observer are captured, operands/flags restored afterwards.
function moveOnce({ args = null, json = false, caller = null } = {}) {
  const previousArgs = state.args._, previousJson = state.args.json;
  const lines = [], events = [];
  const restoreObserver = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = args ?? ['preview', SRC, TGT];
  if (json) state.args.json = true; else delete state.args.json;
  let error = null, result = null;
  try { result = preview.cmdMovePreview({ caller: caller ? { agent: caller[0], via: caller[1] ?? 'env' } : null }); }
  catch (caught) { error = caught; }
  finally {
    console.log = realLog; restoreObserver(); state.args._ = previousArgs;
    if (previousJson === undefined) delete state.args.json; else state.args.json = previousJson;
  }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
// Findings/moves come from result on success and from the machine document on refusal: a dying
// preview returns nothing, so every refusal assertion reads the outcome-observer document.
const docOf = (run) => run.result ?? run.machine;
const findingsOf = (run) => docOf(run)?.findings ?? [];
const codesOf = (run) => findingsOf(run).map((f) => f.code);
const withCode = (run, code) => findingsOf(run).filter((f) => f.code === code);
const movesOf = (run) => docOf(run)?.moves ?? [];
const expectMoves = (run, pairs) => assert.deepEqual(movesOf(run).map((m) => [m.old, m.new]), pairs);
const dieOf = (run, code) => {
  assert.ok(run.error instanceof state.EngineDie && run.error.code === code, `dies with exit ${code}: ${run.error?.message}`);
  assert.equal(run.result, null, 'a dying preview returns nothing');
  assert.equal(run.machine?.exit_code, code === 4 ? 4 : undefined, 'the machine document carries the real exit');
  return run.error;
};
function createNode(address, { parent, children = [], id, nodeId, limits } = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  const uuid = nodeId ?? id ?? newNodeId();
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: actualParent, children, contacts: [], limits: limits ?? {},
    pending_requests: [], state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: uuid,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(join(cell, 'notes'), { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: uuid, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
  return uuid;
}
// A hand-written passport (chosen node_id, no node.json unless passed): for identity fixtures.
function rawPassport(address, extra = {}) {
  const slash = address.lastIndexOf('/');
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash), children: [], contacts: [],
    limits: {}, pending_requests: [], state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: null,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {}, ...extra,
  });
}
function writeReservation(parent, child) {
  const dir = join(agentsRoot, '_meta', ...parent.split('/'), child);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.reserving'), `${JSON.stringify({ started_at: new Date().toISOString(), token: `res-${child}` }, null, 2)}\n`);
}
// Junctions need no elevated symlink privilege on Windows; a failure is fatal so link
// coverage can never silently vanish.
function makeJunction(link, target) {
  rmSync(link, { recursive: true, force: true });
  try { symlinkSync(target, link, 'junction'); }
  catch (error) { throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`); }
}
function setupTree({ fanout = 6 } = {}) {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ depth_max: 4, fanout_max: fanout, budget_usd: null, cell_commits: 'off' });
  createNode(SRC, { children: ['kid-one', 'kid-two'] });
  createNode(K1);
  createNode(K2);
  createNode(TGT);
  createNode(OTHER, { children: ['worker'] });
  createNode(WORKER);
  writeFileSync(join(agentsRoot, SRC, 'notes', 'topic.md'), '# Notes\n');
}
const snap = (dir) => {
  const out = {};
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name), key = path.slice(dir.length + 1);
    if (entry.isDirectory() && !entry.isSymbolicLink()) Object.assign(out, snap(path)); else out[key] = HASHOUT(path);
  }
  return out;
};
const HASHOUT = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

test('owner gate: any agent caller dies with exit 1 before ANY tree read (env and cwd), leaving the tree byte-identical', () => {
  setupTree();
  rmSync(join(agentsRoot, '_meta', SRC), { recursive: true, force: true }); // no source: a read would report source_missing
  const before = snap(agentsRoot);
  const env = moveOnce({ args: ['preview', SRC, TGT], caller: [SRC, 'env'] });
  assert.match(dieOf(env, 1).message, /only to the tree owner/);
  assert.match(env.error.message, /AGENT_TREE_CALLER/);
  assert.equal(env.machine, null, 'the refusal happens before the machine outcome is observed');
  assert.match(dieOf(moveOnce({ args: ['preview', SRC, TGT], caller: [WORKER, 'cwd'] }), 1).message, /its working directory/);
  assert.deepEqual(snap(agentsRoot), before, 'the refusal happens before any tree read and writes nothing');
  const owner = moveOnce({ args: ['preview', SRC, TGT] });
  assert.ok(owner.error?.code === 4, 'the owner gets the real preview (source_missing here), never the refusal');
  assert.ok(withCode(owner, 'source_missing').length === 1);
});

test('usage errors die with exit 1: a non-preview verb, a bare verb, too many operands and invalid addresses', () => {
  setupTree();
  for (const [args, message] of [
    [['move', SRC], /Usage: move preview/], [['preview'], /Usage: move preview/],
    [['preview', SRC, TGT, 'extra'], /Usage: move preview/], [['preview', '..'], /Invalid move address/],
    [['preview', SRC, 'bad\\name'], /Invalid move address/], [['preview', SRC, '_meta'], /Invalid move address/],
  ]) assert.match(dieOf(moveOnce({ args }), 1).message, message);
  // A damaged passport is refused by the meta reader itself, never reported as partial evidence.
  writeFileSync(join(agentsRoot, '_meta', ...SRC.split('/'), 'passport.json'), '{ torn');
  assert.match(dieOf(moveOnce({ args: ['preview', SRC] }), 1).message, /passport.*could not be read/);
});

test('target semantics: new-parent mapping, root move, no-op without false collisions, inside-subtree cycle, missing passports', () => {
  setupTree();
  const run = moveOnce({ args: ['preview', SRC, TGT] });
  assert.equal(run.error, null);
  expectMoves(run, [[SRC, `${TGT}/mover`], [K1, `${TGT}/mover/kid-one`], [K2, `${TGT}/mover/kid-two`]]);
  assert.deepEqual(withCode(run, 'address_collision'), [], 'the existing target itself is never a false collision');
  assert.deepEqual(withCode(run, 'target_inside_subtree'), []);
  const rootless = moveOnce({ args: ['preview', SRC] });
  assert.equal(rootless.error, null, 'a root move (no target) exits clean on this tree');
  expectMoves(rootless, [[SRC, 'mover'], [K1, 'mover/kid-one'], [K2, 'mover/kid-two']]);
  assert.equal(rootless.result.target, null);
  assert.equal(rootless.machine.target, undefined, 'a null target is omitted from the machine document');
  // A no-op (the new parent is already the current one) maps every node onto itself.
  createNode('home');
  createNode('home/box', { children: ['crate'] });
  createNode('home/box/crate');
  const noop = moveOnce({ args: ['preview', 'home/box', 'home'] });
  assert.equal(noop.error, null, 'a no-op move exits 0');
  expectMoves(noop, [['home/box', 'home/box'], ['home/box/crate', 'home/box/crate']]);
  // Contract (a3): a no-op skips collision/limits but STILL reports ACTUAL links (box's parent "home" is outside).
  assert.deepEqual(codesOf(noop), ['external_parent_ref', 'rollback_plan']);
  assert.deepEqual(withCode(noop, 'external_parent_ref').map((f) => [f.address, f.ref]), [['home/box', 'home']]);
  const rootNoop = moveOnce({ args: ['preview', 'home'] }); // root moved to the root: the same no-op
  expectMoves(rootNoop, [['home', 'home'], ['home/box', 'home/box'], ['home/box/crate', 'home/box/crate']]);
  assert.deepEqual(codesOf(rootNoop), ['rollback_plan'], 'the full subtree of home is inventoried, limits stay silent');
  const cycle = moveOnce({ args: ['preview', SRC, K1] });
  dieOf(cycle, 4);
  assert.deepEqual(withCode(cycle, 'target_inside_subtree').map((f) => f.address), [K1]);
  assert.match(withCode(cycle, 'target_inside_subtree')[0].detail, /cycle/);
  assert.ok(movesOf(cycle).length === 3, 'the machine document keeps the moves map beside the blocker');
  const self = moveOnce({ args: ['preview', SRC, SRC] });
  dieOf(self, 4);
  assert.deepEqual(withCode(self, 'target_inside_subtree').map((f) => f.address), [SRC]);
  // BOTH operands missing: fixture-consistent — an existing target must never report target_missing.
  const missing = moveOnce({ args: ['preview', 'ghost-node', 'ghost-target'] });
  dieOf(missing, 4);
  assert.deepEqual(codesOf(missing), ['source_missing', 'target_missing', 'rollback_plan']);
  assert.deepEqual(movesOf(missing), []);
  assert.deepEqual(missing.machine.ids, { address: 'ghost-node' });
  assert.equal(missing.machine.target, 'ghost-target', 'the blocker document keeps the (missing) target');
  // An existing target with a missing source: NO target_missing (the review-a2 false fixture).
  const existing = moveOnce({ args: ['preview', 'ghost-node', TGT] });
  dieOf(existing, 4);
  assert.deepEqual(codesOf(existing), ['source_missing', 'rollback_plan']);
  const ghostTarget = moveOnce({ args: ['preview', SRC, 'ghost-target'] });
  dieOf(ghostTarget, 4);
  assert.ok(codesOf(ghostTarget).includes('target_missing'));
  assert.equal(movesOf(ghostTarget).length, 3, 'the source subtree is still mapped');
});

test('stable IDs: real UUIDs; non-UUID passport ids vs node.json; duplicated and absent identities; UUIDs are never created', () => {
  setupTree();
  assert.match(meta.readMeta(SRC).node_id, UUID_SHAPE, 'fixtures use real UUIDv4-shaped ids');
  const run = moveOnce({});
  assert.equal(run.error, null);
  for (const move of run.result.moves) assert.match(move.id, UUID_SHAPE);
  // A non-UUID passport id beside a VALID node.json: schema conflict (not mere absence).
  const k1ProfileId = meta.readMeta(K1).node_id;
  meta.writeMeta(K1, { ...meta.readMeta(K1), node_id: 'not-a-uuid' });
  const wrongSchema = moveOnce({});
  dieOf(wrongSchema, 4);
  assert.ok(withCode(wrongSchema, 'node_id_conflict').some((f) => f.address === K1 && /schemas disagree/.test(f.detail)));
  // The same non-UUID passport id with NO node.json: identity missing, no id in the row.
  rmSync(join(agentsRoot, ...K1.split('/'), 'node.json'));
  const noIdentity = moveOnce({});
  dieOf(noIdentity, 4);
  const missing = withCode(noIdentity, 'node_identity_missing').filter((f) => f.address === K1);
  assert.equal(missing.length, 1, 'one combined finding, not one per source');
  assert.match(missing[0].detail, /not a portable UUID and node.json carries no usable/);
  assert.equal('id' in movesOf(noIdentity).find((m) => m.old === K1), false, 'no invented id');
  createNode(K1, { nodeId: k1ProfileId }); // restore
  // Case-insensitive equality of two VALID UUIDs is NOT a conflict (casefolded before comparison);
  // two genuinely DIFFERENT valid UUIDs (all-digit shapes) ARE a conflict, solo, without a ref.
  meta.writeMeta(K1, { ...meta.readMeta(K1), node_id: k1ProfileId.toUpperCase() });
  const caseFold = moveOnce({});
  assert.equal(caseFold.error, null, 'an uppercase passport id matching its lowercase profile is not a conflict');
  assert.deepEqual(withCode(caseFold, 'node_id_conflict'), []);
  meta.writeMeta(K1, { ...meta.readMeta(K1), node_id: '11111111-1111-4111-8111-111111111111' });
  const digits = moveOnce({});
  dieOf(digits, 4);
  assert.ok(withCode(digits, 'node_id_conflict').some((f) => f.address === K1 && !('ref' in f)));
  meta.writeMeta(K1, { ...meta.readMeta(K1), node_id: k1ProfileId });
  // Two nodes sharing one portable UUID: the second names the first as ref.
  const k2ProfileId = meta.readMeta(K2).node_id;
  meta.writeMeta(K2, { ...meta.readMeta(K2), node_id: k1ProfileId });
  writeFileSync(join(agentsRoot, ...K2.split('/'), 'node.json'), JSON.stringify({ schema_version: 1, id: k1ProfileId, state: 'active' }));
  const dup = moveOnce({});
  dieOf(dup, 4);
  assert.equal(withCode(dup, 'node_id_conflict').find((f) => f.ref === K1)?.address, K2);
  meta.writeMeta(K2, { ...meta.readMeta(K2), node_id: k2ProfileId });
  writeFileSync(join(agentsRoot, ...K2.split('/'), 'node.json'), JSON.stringify({ schema_version: 1, id: k2ProfileId, state: 'active' }));
  // node.json unreadable but the passport covers the identity: one finding, row keeps an id.
  writeFileSync(join(agentsRoot, ...K1.split('/'), 'node.json'), '{ torn');
  const tornProfile = moveOnce({});
  dieOf(tornProfile, 4);
  assert.match(withCode(tornProfile, 'node_identity_missing').find((f) => f.address === K1)?.path ?? '', /node\.json$/);
  assert.ok(movesOf(tornProfile).find((m) => m.old === K1).id, 'the passport node_id still keys the row');
  // A node.json DIRECTORY (not a file) and an id outside PROFILE_ID_PATTERN: both unusable.
  rmSync(join(agentsRoot, ...K1.split('/'), 'node.json'));
  mkdirSync(join(agentsRoot, ...K1.split('/'), 'node.json'));
  const dirProfile = moveOnce({});
  dieOf(dirProfile, 4);
  assert.ok(withCode(dirProfile, 'node_identity_missing').some((f) => f.address === K1));
  rmSync(join(agentsRoot, ...K1.split('/'), 'node.json'), { recursive: true });
  writeFileSync(join(agentsRoot, ...K1.split('/'), 'node.json'), JSON.stringify({ schema_version: 1, id: 'short-id', state: 'active' }));
  const offPattern = moveOnce({});
  dieOf(offPattern, 4);
  assert.ok(withCode(offPattern, 'node_identity_missing').some((f) => f.address === K1 && f.path.endsWith('node.json')),
    'an id outside PROFILE_ID_PATTERN is an unusable profile');
  createNode(K1, { nodeId: k1ProfileId });
  // Neither source carries a usable UUID: a finding and a moves row WITHOUT id.
  rmSync(join(agentsRoot, ...K2.split('/'), 'node.json'));
  rawPassport(K2, { node_id: null });
  const absent = moveOnce({});
  dieOf(absent, 4);
  assert.equal(withCode(absent, 'node_identity_missing').filter((f) => f.address === K2).length, 1,
    'an absent node.json is absence, not unreadable identity');
  assert.deepEqual(movesOf(absent).find((m) => m.old === K2), { old: K2, new: `${TGT}/mover/kid-two` });
});

test('junctions and both hierarchies: swept links, early operand refusal keeps rollback_plan in text AND machine, collisions', () => {
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...K2.split('/')), join(agentsRoot, '_meta', OTHER));
  const metaLink = moveOnce({});
  dieOf(metaLink, 4);
  assert.ok(withCode(metaLink, 'unsafe_path').some((f) => f.path === `_meta/${K2}`));
  assert.deepEqual(movesOf(metaLink).map((m) => m.old), [SRC, K1], 'the junction is reported, never traversed or hidden');
  assert.equal(metaLink.lines.join('\n').includes('session='), false, 'nothing behind the junction is read');
  setupTree();
  makeJunction(join(agentsRoot, ...K2.split('/')), join(agentsRoot, ...OTHER.split('/')));
  const cellLink = moveOnce({});
  dieOf(cellLink, 4);
  assert.ok(withCode(cellLink, 'unsafe_path').some((f) => f.path === K2 && /cell hierarchy/.test(f.detail)),
    'a junction in the cell hierarchy is its own finding');
  assert.equal(withCode(cellLink, 'unsafe_path').some((f) => f.path.startsWith('_meta/')), false);
  // A junction ON an operand short-circuits before the inventory: moves stay empty and the
  // rollback plan is still reported BOTH in the text output and in the machine document.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', SRC), join(agentsRoot, '_meta', OTHER));
  const earlyMeta = moveOnce({});
  dieOf(earlyMeta, 4);
  assert.deepEqual(movesOf(earlyMeta), [], 'the unsafe source path returns before any inventory');
  assert.deepEqual(codesOf(earlyMeta), ['unsafe_path', 'rollback_plan']);
  assert.ok(earlyMeta.machine.findings.some((f) => f.code === 'rollback_plan'), 'rollback_plan is in the machine document too');
  assert.ok(earlyMeta.lines.join('\n').includes('Rollback plan'), 'and in the text output');
  setupTree();
  makeJunction(join(agentsRoot, SRC), join(agentsRoot, OTHER));
  const earlyCell = moveOnce({});
  dieOf(earlyCell, 4);
  assert.deepEqual(codesOf(earlyCell), ['unsafe_path', 'rollback_plan']);
  assert.deepEqual(movesOf(earlyCell), []);
  // An unsafe NEW-path ancestor is reported per move row with its address and path.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', TGT), join(agentsRoot, '_meta', OTHER));
  makeJunction(join(agentsRoot, TGT), join(agentsRoot, OTHER));
  const unsafeNew = moveOnce({});
  dieOf(unsafeNew, 4);
  assert.deepEqual(withCode(unsafeNew, 'unsafe_path').map((f) => f.path).sort(), [`_meta/${TGT}`, TGT].sort());
  assert.deepEqual(withCode(unsafeNew, 'address_collision'), [], 'no collision probe ever touches the refused operands');
  setupTree();
  createNode(`${TGT}/mover`); // occupied new address of the source itself
  mkdirSync(join(agentsRoot, TGT, 'mover', 'kid-one'), { recursive: true }); // occupied cell dir, no passport
  const collision = moveOnce({});
  dieOf(collision, 4);
  assert.deepEqual(withCode(collision, 'address_collision').map((f) => f.address).sort(),
    [`${TGT}/mover`, `${TGT}/mover/kid-one`].sort(), 'both occupied new addresses');
  for (const f of withCode(collision, 'address_collision')) assert.match(f.detail, /already exists/);
});

test('limits: birth-equivalent fanout at the target, pin gluing (src, src/rest), the future parent pin, an outside pin ignored, root move has no fanout check', () => {
  setupTree();
  for (const child of ['c1', 'c2', 'c3', 'c4', 'c5']) createNode(`${TGT}/${child}`);
  writeReservation(TGT, 'in-flight-slot'); // 5 live children + 1 live reservation
  const fanout = moveOnce({});
  dieOf(fanout, 4);
  const limit = withCode(fanout, 'child_limit_exceeded')[0];
  assert.equal(limit.address, TGT);
  assert.match(limit.detail, /holds 6 child node\(s\)/, 'the birth-equivalent counter includes the reservation');
  assert.match(limit.detail, /fanout_max=6/);
  assert.deepEqual(withCode(fanout, 'depth_limit_exceeded'), [], 'depth_max=4 is not exceeded at depth 3');
  // A pin INSIDE the subtree travels with it: scope re-stitched as `${newRoot}/rest`.
  setupTree();
  createNode(`${K1}/grand`, { parent: K1 });
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), children: ['kid-one', 'kid-two'] });
  meta.writeMeta(K1, { ...meta.readMeta(K1), limits: { depth_max: 0 } });
  const glued = moveOnce({});
  dieOf(glued, 4);
  const gluedFindings = withCode(glued, 'depth_limit_exceeded');
  assert.deepEqual(gluedFindings.map((f) => f.address), [`${TGT}/mover/kid-one/grand`],
    'the pinned node itself sits at relative depth 0; only its child overflows');
  assert.match(gluedFindings[0].detail, /depth_max=0 bound at "target-home\/mover\/kid-one"/,
    'the pin scope is re-stitched onto the new root (the canonical detail wording, no parens)');
  // A pin on the FUTURE parent (target) and its external ancestors applies as-is; a pin on an
  // unrelated outside node is ignored.
  setupTree();
  meta.writeMeta(TGT, { ...meta.readMeta(TGT), limits: { depth_max: 0 } });
  const future = moveOnce({});
  dieOf(future, 4);
  assert.deepEqual(withCode(future, 'depth_limit_exceeded').map((f) => f.address).sort(),
    [`${TGT}/mover`, `${TGT}/mover/kid-one`, `${TGT}/mover/kid-two`].sort());
  for (const f of withCode(future, 'depth_limit_exceeded')) assert.match(f.detail, /bound at "target-home"/);
  setupTree();
  meta.writeMeta(OTHER, { ...meta.readMeta(OTHER), limits: { depth_max: 0 } });
  assert.equal(moveOnce({}).error, null, 'a pin on an unrelated outside node never binds the move');
  // A REAL root move (nested subtree to the root): depth from the config default, fanout NEVER checked.
  setupTree();
  for (const name of ['r1', 'r2', 'r3', 'r4', 'r5']) createNode(name); // 9 top-level nodes total
  meta.writeConfig({ depth_max: 1, fanout_max: 2, budget_usd: null, cell_commits: 'off' });
  createNode(`${K1}/grand`, { parent: K1 });
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), children: ['kid-one', 'kid-two'] });
  const root = moveOnce({ args: ['preview', K1] }); // kid-one really leaves mover and becomes a root
  dieOf(root, 4);
  assert.deepEqual(withCode(root, 'child_limit_exceeded'), [], 'no child_limit_exceeded on a root move, ever');
  const rootDepth = withCode(root, 'depth_limit_exceeded');
  assert.deepEqual(rootDepth.map((f) => f.address), ['kid-one/grand'], 'the moved root itself stays legal at relative depth 1');
  assert.ok(rootDepth.every((f) => /depth_max=1 from config/.test(f.detail)), 'no pin anywhere: the config default binds');
  expectMoves(root, [[K1, 'kid-one'], [`${K1}/grand`, 'kid-one/grand']]);
  // A top-level source moved to the root is the no-op case: nothing but the plan.
  const atRoot = moveOnce({ args: ['preview', SRC] });
  assert.equal(atRoot.error, null);
  expectMoves(atRoot, [[SRC, 'mover'], [K1, 'mover/kid-one'], [`${K1}/grand`, 'mover/kid-one/grand'], [K2, 'mover/kid-two']]);
  assert.deepEqual(codesOf(atRoot), ['rollback_plan'], 'mover is already at the root: a no-op, no limit findings');
});

test('output and schema-1 --json: map and rollback plan print ALWAYS, blockers die 4, finding tags parse in fixed order, deepEqual document', () => {
  setupTree();
  const clean = moveOnce({});
  assert.equal(clean.error, null);
  assert.ok(clean.lines.includes('Moves (stable UUID: old -> new)'), 'no "No move findings." stub: the map always prints');
  assert.ok(clean.lines.some((line) => line === `  ${meta.readMeta(SRC).node_id}: ${SRC} -> ${TGT}/mover`));
  assert.ok(clean.lines.includes('Rollback plan'));
  assert.ok(clean.lines.at(-2).includes('move preview: 3 move(s), 1 finding(s): rollback_plan=1.'));
  assert.ok(clean.lines.at(-1).includes('Preview complete, 0 warning(s).'),
    'warnings are warn-severity only: the info rollback_plan is never counted');
  assert.equal(JSON.stringify(clean.lines).includes('No move findings'), false);
  // Blockers: the text form prints sections and suppresses the completion footer.
  createNode(`${TGT}/mover`);
  const blocked = moveOnce({});
  dieOf(blocked, 4);
  const text = blocked.lines.join('\n');
  assert.ok(text.includes('Blockers'));
  assert.ok(text.includes('address_collision (error)'));
  assert.ok(text.includes('Rollback plan'), 'the rollback plan prints even on the blocker path');
  assert.equal(text.includes('Preview complete'), false);
  assert.equal(blocked.machine.exit_code, 4);
  assert.equal(blocked.machine.reason_code, 'move_preview_blockers_present');
  assert.equal(blocked.machine.safe_next_action, 'resolve_blockers_no_automatic_move');
  assert.equal(blocked.machine.outcome, 'success');
  assert.equal(blocked.machine.work_started, false);
  assert.equal(blocked.machine.paid_stage, 'not_started');
  // Finding tags: fixed order [address … operation_id … ref … path … run_id], only present fields.
  setupTree();
  mkdirSync(join(agentsRoot, '_meta', TGT, 'mover'), { recursive: true }); // the link's parent chain
  makeJunction(join(agentsRoot, '_meta', TGT, 'mover'), join(agentsRoot, '_meta', OTHER));
  const unsafeNew = moveOnce({});
  dieOf(unsafeNew, 4);
  const unsafeLine = unsafeNew.lines.join('\n').match(/^  unsafe_path \(error\) \[([^\]]+)\]: unsafe or symlinked target path ancestor/m);
  assert.ok(unsafeLine, 'the target-path finding prints with its tag block');
  assert.equal(unsafeLine[1], 'address=target-home/mover path=_meta/target-home/mover',
    'address precedes path; both fields present in the fixed order');
  assert.deepEqual(withCode(unsafeNew, 'unsafe_path').map((f) => f.path), ['_meta/target-home/mover']); // deduped across passes
  assert.deepEqual(withCode(unsafeNew, 'address_collision'), [], 'the collision stat is skipped on a proven-unsafe new address');
  setupTree();
  // An OUTSIDE passport reaches a moved node only through its DIRECT parent's children[]:
  // birth stores SHORT names, so the parent of src holds nameOf(src) and the expansion IS src.
  createNode('home', { children: ['box'] });
  createNode('home/box', { parent: 'home', children: ['crate'] });
  createNode('home/box/crate', { parent: 'home/box' });
  const child = moveOnce({ args: ['preview', 'home/box', OTHER] });
  assert.equal(child.error, null, 'warn-only findings exit 0');
  const childLine = child.lines.join('\n').match(/^  external_child_ref \(warn\) \[([^\]]+)\]: /m);
  assert.ok(childLine && childLine[1] === 'address=home ref=home/box',
    'address precedes ref: the expanded short name names the moved subtree root');
  assert.ok(child.machine.findings.at(-1).code === 'rollback_plan', 'rollback_plan sorts last; external refs precede it');
  // Findings sort by code, then by address for ties.
  setupTree();
  meta.writeMeta(OTHER, { ...meta.readMeta(OTHER), parent: SRC });
  meta.writeMeta(WORKER, { ...meta.readMeta(WORKER), parent: SRC });
  assert.deepEqual(withCode(moveOnce({}), 'external_parent_ref').map((f) => f.address), [OTHER, WORKER].sort());
  // schema-1 --json deepEquals { schema, scope, src, target, moves, findings } on an ISOLATED fixture.
  setupTree();
  const json = moveOnce({ json: true });
  assert.equal(json.error, null);
  const document = JSON.parse(json.lines.join('\n'));
  assert.deepEqual(document, { schema: 1, scope: SRC, src: SRC, target: TGT, moves: json.machine.moves, findings: json.machine.findings });
  assert.equal(document.findings.length, 1);
  assert.equal(document.findings[0].code, 'rollback_plan');
  const ghost = moveOnce({ args: ['preview', 'ghost-node', 'ghost-target'], json: true });
  dieOf(ghost, 4);
  const torn = JSON.parse(ghost.lines.join('\n'));
  assert.deepEqual([torn.schema, torn.src, torn.target], [1, 'ghost-node', 'ghost-target']);
  assert.deepEqual(torn.moves, []);
});

test('byte-identity: several calls (clean, blocker, agent refusal, usage, --json) never write and never touch the legacy lock.json', () => {
  setupTree();
  writeFileSync(join(agentsRoot, '_meta', ...K1.split('/'), 'lock.json'), '{}'); // legacy lock.json
  meta.writeMeta(K1, { ...meta.readMeta(K1), sessions: { main: { id: 'sess-1' } } });
  meta.writeMeta(OTHER, { ...meta.readMeta(OTHER), parent: SRC });
  writeFileSync(join(agentsRoot, '_meta', ...K2.split('/'), 'lock.json'), '{}');
  const before = snap(agentsRoot);
  assert.equal(moveOnce({}).error, null);
  dieOf(moveOnce({ args: ['preview', SRC, `${TGT}/x`] }), 4); // target_missing blocker (die('', 4): no message)
  assert.match(dieOf(moveOnce({ args: ['preview', SRC, TGT], caller: [WORKER] }), 1).message, /tree owner/);
  assert.match(dieOf(moveOnce({ args: ['preview', '..', 'x'] }), 1).message, /Invalid move address/);
  const json = moveOnce({ args: ['preview', 'ghost-node', 'ghost-target'], json: true });
  assert.ok(json.error instanceof state.EngineDie && json.error.code === 4, 'blockers keep the --json exit at 4');
  assert.deepEqual(snap(agentsRoot), before, 'the tree gained and lost nothing (no .mutex, no journal, no passport write)');
  assert.equal(existsSync(join(agentsRoot, '_meta', ...K1.split('/'), 'lock.json')), true, 'the read-only scan never unlinks a legacy lock.json');
  assert.equal(Object.keys(before).some((key) => key.endsWith('.mutex')), false);
});

test('scan helpers: refusals use only portable OS failures (a FILE ancestor refuses lstat/readdir); tree-root guards cover absence and links', () => {
  setupTree();
  writeFileSync(join(agentsRoot, '_meta', ...SRC.split('/'), 'passport.json'), 'null'); // parses to null: no usable object
  const notObject = moveOnce({});
  dieOf(notObject, 4);
  assert.ok(withCode(notObject, 'unsafe_path').some((f) => f.path === `_meta/${SRC}/passport.json` && /no usable object/.test(f.detail)));
  setupTree();
  assert.throws(() => scan.stat(join(metaAt(SRC), 'invalid' + String.fromCharCode(0))),
    (error) => error instanceof state.EngineDie && error.code === 1 && /could not be read/.test(error.message));
  // readdir on a FILE: the same OS refusal drives listEntries's failRead contract.
  assert.throws(() => scan.walkMetaSafe(() => {}, `${SRC}/passport.json`),
    (error) => error instanceof state.EngineDie && error.code === 1 && /could not be read/.test(error.message),
    'the inventory walk refuses an unreadable directory (readdirSync on a file) rather than reporting partial evidence');
  function metaAt(address) { return join(agentsRoot, '_meta', ...address.split('/')); }
  // unsafeAncestor: plain absence is null (not unsafe); a symlinked ancestor and a non-directory
  // intermediate are the offending relative path.
  assert.equal(scan.unsafeAncestor(['_meta', SRC, 'kid-one', 'no-such-child']), null);
  assert.equal(scan.unsafeAncestor(['_meta', SRC]), null, 'a plain chain is safe');
  assert.equal(scan.unsafeAncestor(['no-such-root-part']), null);
  assert.equal(scan.unsafeAncestor(['_meta', SRC, 'passport.json', 'deeper']), `_meta/${SRC}/passport.json`,
    'a non-directory intermediate is unsafe at the offending ancestor');
  // A missing agents root is plain absence (the root walk returns), not an unsafe-root refusal.
  rmSync(agentsRoot, { recursive: true, force: true });
  assert.match(dieOf(moveOnce({ args: ['preview', SRC] }), 4).message ?? '', /^$/, 'a missing root dies with the preview findings, not the root guard');
  const realRoot = join(agentsRoot, '..', 'move-preview-real-root');
  mkdirSync(realRoot, { recursive: true });
  makeJunction(agentsRoot, realRoot); // a symlinked agents root is refused before any read
  assert.match(dieOf(moveOnce({ args: ['preview', SRC] }), 1).message, /unsafe tree root/);
  rmSync(agentsRoot, { recursive: true, force: true });
  writeFileSync(agentsRoot, 'not a directory');
  assert.match(dieOf(moveOnce({ args: ['preview', SRC] }), 1).message, /unsafe tree root/, 'a non-directory agents root is refused too');
});
