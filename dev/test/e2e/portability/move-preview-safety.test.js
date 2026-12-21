// #45 portion (review a4): regression coverage for the safe-scan contract of the new
// move-preview-scan.js helpers, on a real tree in-process. Every scenario here proves a
// BLOCK is a block — an unsafe path never degrades to "absent", "no limit" or "0 children"
// — and that the dedup contract keeps every cause (`detail` = first cause, `causes[]` = all).
// Only portable fixtures are used (junctions pointing at DIRECTORIES, plain files, absence);
// no errno is ever triggered or asserted. Link/lock/CLI contracts live in the sibling tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-move-preview-safety-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const preview = await import('../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const outcome = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');

const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${SRC}/kid-two`;
const TGT = 'target-home';
const OTHER = 'move-other';
let nextNodeId = 0;
const newNodeId = () => `38000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;

function moveOnce({ args = null } = {}) {
  const previousArgs = state.args._;
  const lines = [], events = [];
  const restoreObserver = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = args ?? ['preview', SRC, TGT];
  delete state.args.json;
  let error = null, result = null;
  try { result = preview.cmdMovePreview({ caller: null }); }
  catch (caught) { error = caught; }
  finally { console.log = realLog; restoreObserver(); state.args._ = previousArgs; }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const docOf = (run) => run.result ?? run.machine;
const findingsOf = (run) => docOf(run)?.findings ?? [];
const codesOf = (run) => findingsOf(run).map((f) => f.code);
const withCode = (run, code) => findingsOf(run).filter((f) => f.code === code);
const movesOf = (run) => docOf(run)?.moves ?? [];
const dieOf = (run, code) => {
  assert.ok(run.error instanceof state.EngineDie && run.error.code === code, `dies with exit ${code}: ${run.error?.message}`);
  assert.equal(run.result, null, 'a dying preview returns nothing');
  return run.error;
};
function createNode(address, { children = [] } = {}) {
  const slash = address.lastIndexOf('/');
  const uuid = newNodeId();
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: slash < 0 ? null : address.slice(0, slash), children,
    contacts: [], limits: {}, pending_requests: [], state: 'live',
    born: `2026-12-15T00:00:00.000Z-${address}`, node_id: uuid,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(cell, { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: uuid, state: 'active' }, null, 2)}\n`);
}
function makeJunction(link, target) {
  rmSync(link, { recursive: true, force: true });
  try { symlinkSync(target, link, 'junction'); }
  catch (error) { throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`); }
}
function writeReservation(parent, child) {
  const dir = join(agentsRoot, '_meta', ...parent.split('/'), child);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.reserving'), `${JSON.stringify({ started_at: new Date().toISOString(), token: `res-${child}` }, null, 2)}\n`);
}
const writeLock = (address, session, body) => {
  const dir = join(agentsRoot, '_meta', ...address.split('/'), 'locks');
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${session}.json`), body);
};
function setupTree({ depthMax = 4, fanoutMax = 6 } = {}) {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ depth_max: depthMax, fanout_max: fanoutMax, budget_usd: null, cell_commits: 'off' });
  createNode(SRC, { children: ['kid-one', 'kid-two'] });
  createNode(K1);
  createNode(K2);
  createNode(TGT);
  createNode(OTHER);
}

test('safeConfig: a symlinked _meta/config.json is a blocker with NO limit findings; a symlinked config.ktav or _meta/local.ktav names its own path; a missing settings layout keeps the birth defaults (fanout on the default)', () => {
  setupTree();
  makeJunction(join(agentsRoot, '_meta', 'config.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const linked = moveOnce({});
  dieOf(linked, 4);
  assert.deepEqual(withCode(linked, 'unsafe_path').map((f) => f.path), ['_meta/config.json']);
  // config is null: section 4 (depth AND fanout) is skipped wholesale, not evaluated on defaults.
  assert.deepEqual(codesOf(linked), ['unsafe_path', 'rollback_plan']);
  // Missing settings layout (no config.ktav, no local.ktav, no fence) is the valid
  // no-config path: readConfig's defaults (depth_max 4, fanout_max 6) still drive the
  // checks — 6 counted children under the new parent + the moved source exceed the
  // DEFAULT fanout, proving the default chain, not silence.
  setupTree();
  rmSync(join(agentsRoot, '_meta', 'config.json'));
  rmSync(join(agentsRoot, 'config.ktav'), { force: true });
  rmSync(join(agentsRoot, '_meta', 'local.ktav'), { force: true });
  for (const name of ['c1', 'c2', 'c3', 'c4', 'c5']) createNode(`${TGT}/${name}`);
  writeReservation(TGT, 'in-flight-slot');
  const defaults = moveOnce({});
  dieOf(defaults, 4);
  const limit = withCode(defaults, 'child_limit_exceeded')[0];
  assert.match(limit.detail, /holds 6 child node\(s\)/);
  assert.match(limit.detail, /fanout_max=6/, 'the CONFIG DEFAULT binds when the settings layout is absent');

  // A Ktav tree whose fence alone is missing is a CORRUPT fence, not defaults:
  // readConfig fails and the preview stops (exit 1) instead of applying defaults.
  setupTree();
  rmSync(join(agentsRoot, '_meta', 'config.json'));
  const corrupt = moveOnce({});
  assert.ok(corrupt.error instanceof state.EngineDie && corrupt.error.code === 1,
    `a corrupt fence (config.ktav without the fence) stops the preview: ${corrupt.error?.message}`);
  assert.equal(corrupt.result, null);

  // A junctioned portable settings leaf is an unsafe_path blocker naming that leaf,
  // and the limit checks are skipped, never evaluated on defaults.
  setupTree({ fanoutMax: 0 }); // any evaluated fanout WOULD fire on this tree
  makeJunction(join(agentsRoot, 'config.ktav'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const ktavLink = moveOnce({});
  dieOf(ktavLink, 4);
  assert.ok(withCode(ktavLink, 'unsafe_path').some((f) => f.path === 'config.ktav'),
    'the blocker names the relative config.ktav path');
  assert.deepEqual(withCode(ktavLink, 'child_limit_exceeded'), [], 'limit checks are skipped');

  setupTree();
  makeJunction(join(agentsRoot, '_meta', 'local.ktav'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const localLink = moveOnce({});
  dieOf(localLink, 4);
  assert.ok(withCode(localLink, 'unsafe_path').some((f) => f.path === '_meta/local.ktav'),
    'the blocker names the relative _meta/local.ktav path');
});

test('safeResolveLimit: a symlinked passport at an ANCESTOR of the target blocks BOTH limit checks (skipped, never "no limit" / never "0 children")', () => {
  setupTree({ depthMax: 1, fanoutMax: 0 }); // any evaluated limit WOULD fire on this tree
  createNode('p');
  createNode('p/q');
  makeJunction(join(agentsRoot, '_meta', 'p', 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const run = moveOnce({ args: ['preview', SRC, 'p/q'] });
  dieOf(run, 4);
  assert.ok(withCode(run, 'unsafe_path').some((f) => f.path === '_meta/p/passport.json'));
  // The target's own passport (p/q) is clean: NO target_missing — unsafe ≠ missing.
  assert.deepEqual(withCode(run, 'target_missing'), []);
  // depth: the future chain blocks at p (relDepth 2 > depth_max 1 would fire for the kids);
  // fanout: the fan chain blocks at p (fanout_max 0 with 0 children would fire). Skipped.
  assert.deepEqual(withCode(run, 'depth_limit_exceeded'), []);
  assert.deepEqual(withCode(run, 'child_limit_exceeded'), []);
  assert.deepEqual(codesOf(run), ['unsafe_path', 'rollback_plan']);
});

test('a torn passport ON the limit chain stops the preview (readMeta\'s readable refusal), never partial depth evidence', () => {
  setupTree();
  createNode('p');
  createNode('p/q');
  writeFileSync(join(agentsRoot, '_meta', 'p', 'passport.json'), '{ torn');
  const torn = moveOnce({ args: ['preview', SRC, 'p/q'] });
  assert.match(dieOf(torn, 1).message, /passport.*could not be read/, 'the torn passport names itself and stops the run');
});

test('safeCountLiveOrReservedChildren: a junctioned child dir, child passport leaf or .reserving under the new parent blocks the fanout count; a clean reservation still counts', () => {
  const variants = [
    ['junctioned child entry', (metaDir) => makeJunction(join(metaDir, 'childa'), join(agentsRoot, '_meta', ...OTHER.split('/'))), '_meta/target-home/childa'],
    ['junctioned child passport leaf', (metaDir) => { mkdirSync(join(metaDir, 'childb')); makeJunction(join(metaDir, 'childb', 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/'))); }, '_meta/target-home/childb/passport.json'],
    ['junctioned birth-reservation marker', (metaDir) => { mkdirSync(join(metaDir, 'childc')); makeJunction(join(metaDir, 'childc', '.reserving'), join(agentsRoot, '_meta', ...OTHER.split('/'))); }, '_meta/target-home/childc/.reserving'],
  ];
  for (const [what, plant, path] of variants) {
    setupTree({ fanoutMax: 0 }); // a taken count WOULD fire (0 children + moved source > 0)
    plant(join(agentsRoot, '_meta', TGT));
    const run = moveOnce({});
    dieOf(run, 4);
    assert.ok(withCode(run, 'unsafe_path').some((f) => f.path === path), `${what}: the offending path is reported`);
    assert.deepEqual(withCode(run, 'child_limit_exceeded'), [], `${what}: the count is NOT taken (blocked, never "0 children")`);
    assert.deepEqual(codesOf(run), ['unsafe_path', 'rollback_plan']);
  }
  // A plain, live .reserving marker is birth's own count: 1 reserved child + moved source
  // exceeds fanout_max=1, with the honest "holds 1 child node(s)" wording.
  setupTree({ fanoutMax: 1 });
  writeReservation(TGT, 'live-slot');
  const clean = moveOnce({});
  dieOf(clean, 4);
  const limit = withCode(clean, 'child_limit_exceeded')[0];
  assert.match(limit.detail, /holds 1 child node\(s\)/, 'reservationLooksLive on a proven plain marker keeps the birth-equivalent count');
  assert.match(limit.detail, /fanout_max=1/);
});

test('safeLockFiles: symlinked lock entries (.json/.reclaim/.orphan-suspected) are blockers on the FILE — the lock scan is skipped; a legit lock still reports; missing locks stays clean', () => {
  for (const name of ['stale.json', 'stale.json.reclaim', 'stale.json.orphan-suspected']) {
    setupTree();
    writeLock(K1, 'main', `${JSON.stringify({ started_at: new Date().toISOString(), call: 'send' })}\n`); // legit: live
    writeLock(K2, 'stale', `${JSON.stringify({ started_at: '2000-01-01T00:00:00.000Z', call: 'old', token: '5-x' })}\n`);
    meta.writeMeta(K2, { ...meta.readMeta(K2), pending_requests: [{ id: 'req-9' }] });
    makeJunction(join(agentsRoot, '_meta', ...K2.split('/'), 'locks', name), join(agentsRoot, ...OTHER.split('/')));
    const run = moveOnce({ args: ['preview', SRC] });
    dieOf(run, 4);
    assert.ok(withCode(run, 'unsafe_path').some((f) => f.path === `_meta/${K2}/locks/${name}`), `${name}: blocker names the FILE`);
    assert.equal(withCode(run, 'active_lock').some((f) => f.address === K2), false, `${name}: lockEntriesReadOnly never runs for K2 (no read through the link)`);
    assert.equal(withCode(run, 'active_lock').some((f) => f.address === K1 && f.session === 'main'), true, `${name}: a legit lock elsewhere is still an active_lock`);
    assert.deepEqual(withCode(run, 'pending_request').map((f) => f.address), [K2], `${name}: the passport itself is still read`);
  }
  // No locks directories at all: the clean path — nothing reported, nothing skipped.
  setupTree();
  assert.deepEqual(codesOf(moveOnce({ args: ['preview', SRC] })), ['rollback_plan']);
});

test('dedup: one path, two DIFFERENT causes -> ONE finding, causes.length 2, fields merged; two identical causes -> one cause entry', () => {
  // The K2 locks junction is hit FIRST by walkMetaSafe ({path} only), then by the locks
  // chain pass ({address, path}) — the missing `address` field is MERGED into the kept
  // finding and the second cause lands in causes[].
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...K2.split('/'), 'locks'), join(agentsRoot, ...OTHER.split('/')));
  const run = moveOnce({ args: ['preview', SRC] });
  dieOf(run, 4);
  const hits = withCode(run, 'unsafe_path').filter((f) => f.path === `_meta/${K2}/locks`);
  assert.equal(hits.length, 1, 'deduped to one finding');
  const f = hits[0];
  assert.equal(f.causes.length, 2, 'two different passes -> two causes');
  assert.equal(f.detail, f.causes[0], 'detail is the FIRST observed cause');
  assert.match(f.causes[0], /moved passport hierarchy/);
  assert.match(f.causes[1], /locks path/, 'the later locks-chain cause survives in causes[]');
  assert.equal(f.address, K2, 'the field the first hit lacked is MERGED in');
  assert.deepEqual(withCode(run, 'active_lock'), [], 'no lock read through the link');
  // Identical causes collapse: the target leaf junction is pushed by readPassport(target)
  // AND by the limit chain's safePassport(target) with the SAME cause text.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', TGT, 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const same = moveOnce({});
  dieOf(same, 4);
  const leafHits = withCode(same, 'unsafe_path').filter((f2) => f2.path === `_meta/${TGT}/passport.json`);
  assert.equal(leafHits.length, 1);
  assert.equal(new Set(leafHits[0].causes).size, leafHits[0].causes.length, 'the same cause text never duplicates a causes[] entry');
  assert.deepEqual(codesOf(same), ['unsafe_path', 'rollback_plan'], 'unsafe ≠ missing: no target_missing');
});

test('safePassport on the pin chain: a symlinked pin passport INSIDE the subtree skips (blocks) that node\'s depth check — the rest of the map still resolves', () => {
  setupTree({ depthMax: 3 }); // grand at relDepth 4 WOULD exceed an evaluated depth_max=3
  createNode(`${K1}/grand`, { });
  makeJunction(join(agentsRoot, '_meta', ...K1.split('/'), 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const run = moveOnce({});
  dieOf(run, 4);
  assert.ok(withCode(run, 'unsafe_path').some((f) => f.path === `_meta/${K1}/passport.json`));
  assert.deepEqual(withCode(run, 'depth_limit_exceeded'), [], 'the pin-chain read blocked -> the depth check is skipped, not fired and not "no pin"');
  assert.deepEqual(movesOf(run).map((m) => [m.old, m.new]),
    [[SRC, `${TGT}/mover`], [`${K1}/grand`, `${TGT}/mover/kid-one/grand`], [K2, `${TGT}/mover/kid-two`]],
    'the child BEHIND the linked pin passport is still inventoried and mapped');
  assert.deepEqual(codesOf(run), ['unsafe_path', 'external_child_ref', 'rollback_plan']);
});

test('unsafe ≠ missing, compact: a symlinked SOURCE passport leaf is a blocker, never source_missing', () => {
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...SRC.split('/'), 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const run = moveOnce({});
  dieOf(run, 4);
  assert.deepEqual(codesOf(run), ['unsafe_path', 'rollback_plan']);
  assert.deepEqual(movesOf(run), [], 'the blocked operand maps nothing');
  assert.equal(existsSync(join(agentsRoot, '_meta', ...OTHER.split('/'), 'passport.json')), true, 'nothing behind the junction was touched');
});
