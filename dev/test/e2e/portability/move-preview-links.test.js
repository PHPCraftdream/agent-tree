// #45 portion (review a2 rewrite): in-process coverage for `move preview` link, lock and
// owner-map surfaces, on a real tree. Same driver as dev/test/e2e/memory/move-preview.test.js
// (that file holds the core contracts; the memory/ directory is at its file-count limit, so
// this sibling lives in portability/). A dying run returns nothing — refusal assertions read
// the outcome-observer machine document. Fixtures use the REAL passport format (birth's
// children[] = short direct-child names, parent = full address).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const agentsRoot = sandbox('agent-tree-move-preview-links-');
useAgentsRoot(agentsRoot);
process.argv.push('--cwd', agentsRoot);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const handoff = await import('../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
const runs = await import('../../../../skills/agent-new/assets/lib/foundation/state/runs.js');
const preview = await import('../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
const outcome = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');

const SRC = 'mover';
const K1 = `${SRC}/kid-one`;
const K2 = `${SRC}/kid-two`;
const TGT = 'target-home';
const OTHER = 'move-other';
const WORKER = `${OTHER}/worker`;
const TOPIC = 'Area compatibility';
const HASH = (text) => createHash('sha256').update(text).digest('hex');
const FAKE_HASH = 'a'.repeat(64);
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
let nextId = 0;
const newId = () => `10000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
let nextNodeId = 0;
const newNodeId = () => `34000000-0000-4000-8000-${String(++nextNodeId).padStart(12, '0')}`;
const withCaller = (address, fn) => { const p = process.env.AGENT_TREE_CALLER; process.env.AGENT_TREE_CALLER = address;
  try { return fn(); } finally { if (p === undefined) delete process.env.AGENT_TREE_CALLER; else process.env.AGENT_TREE_CALLER = p; } };
const asOwner = (fn) => { const p = process.env.AGENT_TREE_CALLER; delete process.env.AGENT_TREE_CALLER;
  try { return fn(); } finally { if (p !== undefined) process.env.AGENT_TREE_CALLER = p; } };

function moveOnce({ args = null, caller = null } = {}) {
  const previousArgs = state.args._;
  const lines = [], events = [];
  const restoreObserver = outcome.setOutcomeObserver((event) => events.push(event));
  const realLog = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  state.args._ = args ?? ['preview', SRC, TGT];
  delete state.args.json;
  let error = null, result = null;
  try { result = preview.cmdMovePreview({ caller: caller ? { agent: caller[0], via: caller[1] ?? 'env' } : null }); }
  catch (caught) { error = caught; }
  finally { console.log = realLog; restoreObserver(); state.args._ = previousArgs; }
  return { lines, error, result, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}
const docOf = (run) => run.result ?? run.machine;
const findingsOf = (run) => docOf(run)?.findings ?? [];
const codesOf = (run) => findingsOf(run).map((f) => f.code);
const withCode = (run, code) => findingsOf(run).filter((f) => f.code === code); const movesOf = (run) => docOf(run)?.moves ?? [];
const dieOf = (run, code) => {
  assert.ok(run.error instanceof state.EngineDie && run.error.code === code, `dies with exit ${code}: ${run.error?.message}`);
  assert.equal(run.result, null, 'a dying preview returns nothing');
  return run.error;
};
function createNode(address, { parent, children = [], id } = {}) {
  const slash = address.lastIndexOf('/');
  const actualParent = parent === undefined ? (slash < 0 ? null : address.slice(0, slash)) : parent;
  const uuid = id ?? newNodeId();
  meta.writeMeta(address, {
    address, role: `role-${address}`, parent: actualParent, children, contacts: [], limits: {},
    pending_requests: [], state: 'live', born: `2026-12-15T00:00:00.000Z-${address}`, node_id: uuid,
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  });
  const cell = join(agentsRoot, ...address.split('/'));
  mkdirSync(join(cell, 'notes'), { recursive: true });
  writeFileSync(join(cell, 'node.json'), `${JSON.stringify({ schema_version: 1, id: uuid, role: `role-${address}`, state: 'active' }, null, 2)}\n`);
  return uuid;
}
function plan({ id = newId(), topic = TOPIC, recipient = K1, sender = SRC } = {}) {
  return {
    operation_id: id, sender, recipient, topic, overview: `Overview for ${recipient}.`, boundaries: ['API behavior only'],
    selected_notes: [{ path: 'topic.md', sha256: HASH('# Notes\n') }], first_task: 'Review the selected notes and report the compatibility risks.',
  };
}
function completeHandoff({ id = newId(), recipient = K1 } = {}) {
  assert.equal(withCaller(SRC, () => handoff.prepareHandoff(plan({ id, recipient }))).status, 'awaiting_receipt');
  assert.equal(withCaller(recipient, () => handoff.recordHandoffReceipt(id, 'accepted')).status, 'accepted');
  for (const phase of ['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent']) asOwner(() => handoff.recordHandoffPhase(id, phase));
  assert.equal(asOwner(() => handoff.finalizeHandoff(id)).progress.owner_map_done, true);
  return id;
}
// A structurally valid manifest whose integrity hash matches its own plan (like the diagnose
// tests' forgeManifest): the only way to pair a foreign sender with an in-scope recipient.
function forgeManifest({ id = newId(), sender = OTHER, recipient = K1 } = {}) {
  const input = plan({ id, sender, recipient });
  const identity = (address) => ({ address, role: `role-${address}`, token: newNodeId() });
  const stored = {
    schema_version: handoff.HANDOFF_SCHEMA_VERSION, ...input, sender_identity: identity(sender),
    recipient_identity: identity(recipient), recipient_pending: false,
    plan_sha256: handoff.handoffPlanSha256(input), created_at: new Date().toISOString(),
  };
  mkdirSync(join(agentsRoot, '_meta', 'area-handoffs'), { recursive: true });
  writeFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${id}.json`), `${JSON.stringify(stored, null, 2)}\n`);
  return id;
}
// A hand-written portable owner map in a cell's notes/area-handoffs — the two published link
// shapes (agent:<address> with encoded parts, or a relative ../../ copy link) plus a marker
// with no Specialist link at all.
function writeMap({ id = newId(), link = null, sender = SRC, name = null, label = 'x' } = {}) {
  const dir = join(agentsRoot, ...sender.split('/'), 'notes', 'area-handoffs');
  mkdirSync(dir, { recursive: true });
  const body = `<!-- area-handoff:${id}:${FAKE_HASH} -->\n# Area owner: t\n`
    + (link === null ? '' : `\nSpecialist: [${label}](${link})\n`);
  writeFileSync(join(dir, name ?? `${id}.md`), body);
  return id;
}
const agentLink = (address) => `agent:${address.split('/').map(encodeURIComponent).join('%2F')}`;
const copyLink = (address, id, sender = SRC) => `${"../".repeat(sender.split("/").length + 2)}${address}/notes/.handoff/${id}/`;
function writeLock(address, session, body) {
  const dir = join(agentsRoot, '_meta', ...address.split('/'), 'locks');
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${session}.json`), body);
}
function makeJunction(link, target) {
  rmSync(link, { recursive: true, force: true });
  try { symlinkSync(target, link, 'junction'); }
  catch (error) { throw new Error(`safe temporary junction could not be created (${error.code}): ${error.message}`); }
}
function setupTree() {
  rmSync(agentsRoot, { recursive: true, force: true });
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  createNode(SRC, { children: ['kid-one', 'kid-two'] });
  createNode(K1);
  createNode(K2);
  createNode(TGT);
  createNode(OTHER, { children: ['worker'] });
  createNode(WORKER);
  writeFileSync(join(agentsRoot, SRC, 'notes', 'topic.md'), '# Notes\n');
}

test('private manifests: terminal complete/rejected are info links, non-terminal is a blocker (outgoing and forged incoming), unsafe manifests are errors', () => {
  setupTree();
  const done = completeHandoff({});
  const rejected = newId();
  withCaller(SRC, () => handoff.prepareHandoff(plan({ id: rejected })));
  withCaller(K1, () => handoff.recordHandoffReceipt(rejected, 'rejected', 'The address would collide.'));
  const clean = moveOnce({});
  assert.equal(clean.error, null, 'terminal manifests are informational only');
  const links = withCode(clean, 'completed_handoff_link');
  assert.deepEqual(new Set(links.map((f) => f.operation_id)), new Set([done, rejected]));
  for (const link of links) {
    assert.equal(link.severity, 'info'); assert.equal(link.direction, 'outgoing');
    assert.equal(link.sender, SRC); assert.equal(link.recipient, K1);
  }
  assert.ok(links.find((f) => f.operation_id === done).detail.includes('complete'), 'owner_map_done normalization lands as terminal complete');
  const open = newId();
  withCaller(SRC, () => handoff.prepareHandoff(plan({ id: open }))); // awaiting_receipt: not terminal
  forgeManifest({}); // foreign sender, in-scope recipient: direction incoming
  const blocked = moveOnce({});
  dieOf(blocked, 4);
  const openFindings = withCode(blocked, 'open_handoff_operation');
  assert.equal(openFindings.length, 2);
  assert.deepEqual(new Set(openFindings.map((f) => f.direction)), new Set(['outgoing', 'incoming']));
  for (const f of openFindings) {
    assert.equal(f.severity, 'error');
    assert.ok(f.detail.includes('status: awaiting_receipt'));
    assert.match(f.operation_id, UUID_SHAPE);
  }
  // A manifest replaced by a junction, then by torn bytes: both are explicit unsafe_path errors.
  const linked = forgeManifest({});
  makeJunction(join(agentsRoot, '_meta', 'area-handoffs', `${linked}.json`), join(agentsRoot, '_meta', OTHER));
  const unsafe = moveOnce({});
  dieOf(unsafe, 4);
  assert.ok(withCode(unsafe, 'unsafe_path').some((f) => f.path === `_meta/area-handoffs/${linked}.json`));
  rmSync(join(agentsRoot, '_meta', 'area-handoffs', `${linked}.json`), { force: true });
  writeFileSync(join(agentsRoot, '_meta', 'area-handoffs', `${linked}.json`), '{ not json');
  const torn = moveOnce({});
  dieOf(torn, 4);
  assert.ok(withCode(torn, 'unsafe_path').some((f) => f.path === `_meta/area-handoffs/${linked}.json`));
  // A symlinked SERVICE directory: manifest checks are skipped wholesale, nothing is read.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', 'area-handoffs'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const svcLink = moveOnce({});
  dieOf(svcLink, 4);
  assert.ok(withCode(svcLink, 'unsafe_path').some((f) => f.path === '_meta/area-handoffs' && /manifest checks are skipped/.test(f.detail)));
  assert.deepEqual(withCode(svcLink, 'open_handoff_operation'), [], 'no manifest is read through the linked service dir');
});

test('children[] short names (birth format): outside parent-of-src expands onto the subtree; valid short names inside are silent; a stale name on a moved passport is a reconcile remark', () => {
  setupTree();
  // The moved passports carry SHORT direct-child names that expand INSIDE the subtree:
  // no external outgoing child link exists in the real format, so nothing fires for them.
  const run = moveOnce({});
  assert.equal(run.error, null);
  assert.deepEqual(withCode(run, 'external_child_ref'), []);
  // An outside passport (the direct parent of src) lists the SHORT name of the moved root:
  // the expansion lands inside the subtree -> external_child_ref with the expanded address.
  createNode('home', { children: ['box'] });
  createNode('home/box', { parent: 'home', children: ['crate'] });
  createNode('home/box/crate', { parent: 'home/box' });
  const incoming = moveOnce({ args: ['preview', 'home/box', OTHER] });
  assert.equal(incoming.error, null, 'warn-only findings exit 0');
  const childRefs = withCode(incoming, 'external_child_ref');
  assert.deepEqual(childRefs.map((f) => [f.address, f.ref]), [['home', 'home/box']],
    'the short name expands to the moved address; box/crate stays inside and is never reported');
  assert.match(childRefs[0].detail, /by short name; the move removes this stale entry from children\[\]/);
  assert.equal(incoming.machine.exit_code, 0);
  assert.match(incoming.lines.at(-1), /Preview complete, \d+ warning\(s\)\. The move has NOT been applied\./);
  // A stale children[] row on a MOVED passport: its expansion is NOT an inventory node.
  setupTree();
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), children: ['kid-one', 'kid-two', 'ghost-kid'] });
  const stale = moveOnce({});
  assert.equal(stale.error, null);
  const staleRefs = withCode(stale, 'external_child_ref');
  assert.deepEqual(staleRefs.map((f) => [f.address, f.ref]), [[SRC, `${SRC}/ghost-kid`]]);
  assert.match(staleRefs[0].detail, /stale children\[\] entry must be reconciled/);
});

test('outgoing links: a moved parent ref outside, a moved contact outside — all warns', () => {
  setupTree();
  meta.writeMeta(K2, { ...meta.readMeta(K2), parent: OTHER }); // outgoing parent ref
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), contacts: [{ address: OTHER, label: 'peer' }] }); // contact ref
  const run = moveOnce({});
  assert.equal(run.error, null, 'warn-only findings exit 0');
  assert.deepEqual(withCode(run, 'external_parent_ref').map((f) => [f.address, f.ref]), [[K2, OTHER]]);
  assert.match(withCode(run, 'external_parent_ref')[0].detail, /names a parent outside/);
  assert.deepEqual(withCode(run, 'contact_ref').map((f) => [f.address, f.ref]), [[SRC, OTHER]]);
  assert.match(withCode(run, 'contact_ref')[0].detail, /re-stitch this contact link/);
  for (const f of findingsOf(run)) {
    if (['external_parent_ref', 'contact_ref'].includes(f.code)) assert.equal(f.severity, 'warn');
  }
});

test('handoff_map_link: moved sender maps (agent: and copy shapes) and an outside map linking in are info; a clean clone is quiet; unsafe map paths are refused unread', () => {
  setupTree();
  assert.deepEqual(codesOf(moveOnce({})), ['rollback_plan'], 'a clean clone without owner maps is silent');
  const agentId = writeMap({ link: agentLink(K1) }); // moved sender, agent shape
  const copyId = newId(); // moved sender, relative copy-directory shape
  writeFileSync(join(agentsRoot, ...SRC.split('/'), 'notes', 'area-handoffs', `${copyId}.md`),
    `<!-- area-handoff:${copyId}:${FAKE_HASH} -->\n# Area owner: t\n\nSpecialist: [x](${copyLink(K1, copyId)})\n`);
  const markerId = writeMap({ id: newId(), link: null }); // marker only: no Specialist link
  const otherId = writeMap({ link: agentLink(K1), sender: OTHER }); // outside map linking INTO the subtree
  const insideId = writeMap({ id: newId(), link: agentLink(WORKER), sender: K1 }); // inside map to an outside node: still outgoing
  // Non-published link shapes are silently NOT maps (no finding, no traversal): a malformed
  // percent-escape, a foreign scheme, an absolute path, a backslash, a foreign relative link.
  writeMap({ id: newId(), link: 'agent:%2', name: 'bad-escape.md' });
  writeMap({ id: newId(), link: 'https://example.invalid/x', name: 'scheme.md' });
  writeMap({ id: newId(), link: '/absolute/path', name: 'absolute.md' });
  writeMap({ id: newId(), link: 'a\\b', name: 'backslash.md' });
  writeMap({ id: newId(), link: 'plain.md', name: 'foreign-relative.md' }); // foreign relative link
  writeMap({ id: newId(), link: '../../../../../../../../outside.md', name: 'escaping.md' }); // resolves outside .agents: null, never an unsafe_path
  writeMap({ id: newId(), link: './notes/.handoff/x/', name: 'dot-segment.md' }); // an empty/'.' segment: null
  writeFileSync(join(agentsRoot, ...SRC.split('/'), 'notes', 'area-handoffs', 'not-a-map.txt'), 'x'); // non-.md: skipped
  writeFileSync(join(agentsRoot, ...SRC.split('/'), 'notes', 'area-handoffs', 'bare.md'), '# no marker\n'); // no marker: not a map
  writeMap({ id: newId(), link: 'agent:..', name: 'unsafe-agent.md' }); // the address is unsafe: null, never a finding
  writeMap({ id: '00000000-0000-4000-8000-000000000000', link: '../../_meta/notes/.handoff/00000000-0000-4000-8000-000000000000/', name: 'unsafe-copy.md' }); // unsafe recipient: null
  const run = moveOnce({});
  assert.equal(run.error, null, 'handoff_map_link is informational');
  const links = withCode(run, 'handoff_map_link');
  assert.deepEqual(new Set(links.map((f) => f.operation_id)), new Set([agentId, copyId, markerId, otherId, insideId]));
  const byId = Object.fromEntries(links.map((f) => [f.operation_id, f]));
  assert.equal(byId[agentId].address, SRC); assert.equal(byId[agentId].direction, 'outgoing');
  assert.equal(byId[agentId].ref, K1); assert.equal(byId[agentId].copy, undefined, 'copy is internal, never projected');
  assert.match(byId[agentId].detail, /links "mover\/kid-one"/);
  assert.equal(byId[copyId].copy, undefined);
  assert.match(byId[copyId].detail, /notes\/\.handoff\//, 'the copy shape names the affected copy directory');
  assert.equal(byId[copyId].detail.includes('null'), false, 'the with-map copy text carries the ref, never a null placeholder');
  assert.equal('ref' in byId[markerId], false, 'a marker-only map carries no ref');
  const incoming = byId[otherId];
  assert.equal(incoming.address, OTHER); assert.equal(incoming.direction, 'incoming');
  assert.equal(incoming.ref, K1);
  const tagLine = run.lines.join('\n').match(new RegExp(`^  handoff_map_link \\(info\\) \\[address=${SRC} operation_id=${agentId} ref=mover/kid-one\\]: `, 'm'));
  assert.ok(tagLine, 'the text line tags address, operation_id and ref in the fixed order');
  // A symlinked map directory is refused without reading; a directory posing as a .md map too.
  setupTree();
  const mapDir = join(agentsRoot, ...K1.split('/'), 'notes', 'area-handoffs');
  const realDir = join(agentsRoot, ...K1.split('/'), 'notes', 'area-handoffs-real');
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, `${newId()}.md`), 'x');
  makeJunction(mapDir, realDir);
  const unsafe = moveOnce({});
  dieOf(unsafe, 4);
  const unsafePaths = withCode(unsafe, 'unsafe_path').map((f) => f.path);
  assert.equal(unsafePaths.length, 1, 'dedup: one junction is ONE finding even when several passes hit it');
  assert.equal(unsafePaths[0], `${K1}/notes/area-handoffs`);
  assert.equal(withCode(unsafe, 'handoff_map_link').length, 0, 'nothing behind the linked map directory is read or parsed');
  rmSync(mapDir, { force: true }); mkdirSync(mapDir, { recursive: true });
  mkdirSync(join(mapDir, `${newId()}.md`)); // a directory posing as a map file
  const nonFile = moveOnce({});
  dieOf(nonFile, 4);
  assert.ok(withCode(nonFile, 'unsafe_path').some((f) => f.path.endsWith('.md') && /owner-map path/.test(f.detail)));
});

test('active calls by STATUS: live and suspected-orphan and git-suspected-orphan block; reclaimable and stranded guards do not; runs, pending requests and cwd sessions', () => {
  setupTree();
  runs.writeRunDescriptor('41-1', { run_id: '41-1', address: K1, session: 'main', call: 'send', caller: null, state: 'starting', pid: process.pid });
  runs.writeRunDescriptor('41-2', { run_id: '41-2', address: K2, session: 'main', call: 'send', caller: null, state: 'starting', pid: 999999999 });
  runs.writeRunDescriptor('41-3', { run_id: '41-3', address: OTHER, session: 'main', call: 'send', caller: null, state: 'starting', pid: process.pid });
  writeFileSync(join(agentsRoot, '_meta', 'runs', 'junk.txt'), 'x');
  writeFileSync(join(agentsRoot, '_meta', 'runs', 'not-a-run.json'), '{}'); // invalid run id: skipped
  const NOW = `${JSON.stringify({ started_at: new Date().toISOString(), call: 'send' })}\n`;
  const ANCIENT = `${JSON.stringify({ started_at: '2000-01-01T00:00:00.000Z', call: 'old', token: '999999999-x' })}\n`;
  writeLock(K1, 'main', NOW); // fresh, provably-live owner -> status live -> blocker
  writeLock(K2, 'orphan', ANCIENT);
  writeFileSync(join(agentsRoot, '_meta', ...K2.split('/'), 'locks', 'orphan.json.orphan-suspected'), '{}\n'); // suspected-orphan -> blocker
  writeLock(K2, 'corpse', ANCIENT); // dead owner past its ceiling -> reclaimable -> NO blocker
  mkdirSync(join(agentsRoot, '_meta', ...K2.split('/'), 'locks'), { recursive: true });
  writeFileSync(join(agentsRoot, '_meta', ...K2.split('/'), 'locks', 'corpse.json.reclaim'), '{}\n'); // stranded guard -> NO blocker
  writeFileSync(join(agentsRoot, '_meta', ...K1.split('/'), '.git-suspected-orphan'), '{}\n'); // cell marker -> blocker
  writeFileSync(join(agentsRoot, '_meta', ...K2.split('/'), 'lock.json'), '{}'); // legacy file: never unlinked here
  meta.writeMeta(K1, { ...meta.readMeta(K1), pending_requests: [{ id: 'req-1', topic: 'limits' }],
    sessions: { main: { id: 'sess-live', backend: 'codex' } } }); // lock-holding session: skipped as already live
  meta.writeMeta(K2, { ...meta.readMeta(K2), sessions: { orphan: { id: 's0' }, done: { id: 's1', state: 'closed' }, open: { id: 's2' }, weird: { id: 's3', backend: '..' } } });
  const run = moveOnce({ args: ['preview', SRC] });
  dieOf(run, 4);
  const active = withCode(run, 'active_run');
  assert.deepEqual(active.map((f) => [f.run_id, f.address]), [['41-1', K1], ['41-2', K2]], 'the out-of-subtree run is skipped');
  assert.match(active[0].detail, /running/); assert.match(active[1].detail, /lost/);
  const runLine = run.lines.join('\n').match(/^  active_run \(error\) \[([^\]]+)\]: /m);
  assert.ok(runLine && runLine[1] === 'address=mover/kid-one run_id=41-1', 'address precedes run_id in the tag order');
  const lock = withCode(run, 'active_lock');
  assert.deepEqual(new Set(lock.map((f) => `${f.address}/${f.session}`)), new Set([`${K1}/main`, `${K1}/.git-suspected-orphan`, `${K2}/orphan`]),
    'live, git-suspected-orphan and suspected-orphan statuses block; the stale corpse does not');
  for (const f of lock) {
    assert.equal(f.severity, 'error');
    assert.ok(/status: (live|git-suspected-orphan|suspected-orphan)/.test(f.detail), `the detail names the real status: ${f.detail}`);
  }
  assert.equal(lock.some((f) => f.session === 'corpse'), false, 'reclaimable residue never blocks');
  assert.equal(lock.some((f) => f.call === 'reclaim-guard'), false, 'a stranded reclaim guard never blocks');
  const sessions = withCode(run, 'cwd_bound_session');
  assert.deepEqual(sessions.map((f) => [f.address, f.session]), [[K2, 'done'], [K2, 'open'], [K2, 'weird']],
    'the lock-holding session is not re-reported; the unsafe backend is omitted');
  assert.equal(sessions[0].severity, 'info'); assert.match(sessions[0].detail, /Closed or retired session/);
  assert.equal(sessions[1].severity, 'warn'); assert.match(sessions[1].detail, /never pass a resume path/);
  assert.equal('backend' in sessions[1], false); assert.equal('backend' in sessions[2], false);
  const pending = withCode(run, 'pending_request');
  assert.deepEqual(pending.map((f) => [f.address, f.count]), [[K1, 1]]);
  assert.match(pending[0].detail, /settle them before the move/);
  // Warn-only variant: the same tree minus the run/lock/marker/pending blockers exits 0,
  // and the read-only lock scan has left every residue (and the legacy lock.json) in place.
  rmSync(join(agentsRoot, '_meta', 'runs'), { recursive: true, force: true });
  rmSync(join(agentsRoot, '_meta', ...K1.split('/'), 'locks'), { recursive: true, force: true });
  rmSync(join(agentsRoot, '_meta', ...K1.split('/'), '.git-suspected-orphan'), { force: true });
  rmSync(join(agentsRoot, '_meta', ...K2.split('/'), 'locks', 'orphan.json.orphan-suspected'), { force: true });
  meta.writeMeta(K1, { ...meta.readMeta(K1), pending_requests: [] });
  const clean = moveOnce({ args: ['preview', SRC] });
  assert.equal(clean.error, null);
  assert.deepEqual(withCode(clean, 'active_lock'), []);
  assert.match(codesOf(clean).join(','), /rollback_plan/);
});

test('unsafe leaves refuse reads: symlinked passports (src/target/inventory/external), a symlinked locks dir, the runs root and a symlinked run descriptor', () => {
  // A symlinked SRC passport leaf: the operand pass refuses before ANY read (no inventory).
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...SRC.split('/'), 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const srcLeaf = moveOnce({});
  dieOf(srcLeaf, 4);
  // unsafe ≠ missing: the blocked leaf pushes ONLY its unsafe_path blocker (+ the plan).
  assert.deepEqual(codesOf(srcLeaf), ['unsafe_path', 'rollback_plan']);
  assert.deepEqual(movesOf(srcLeaf), []);
  // A symlinked TARGET passport leaf: the same early refusal, the target path named.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...TGT.split('/'), 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const targetLeaf = moveOnce({});
  dieOf(targetLeaf, 4);
  assert.ok(withCode(targetLeaf, 'unsafe_path').some((f) => f.path === `_meta/${TGT}/passport.json`));
  // Exact prod order (review a4): the unsafe target leaf blocks EVERYTHING downstream —
  // no target_missing (unsafe ≠ missing); both limit passes come out BLOCKED, never
  // "no limit" (safePassport blocks on the same leaf). Only the blocker remains.
  assert.deepEqual(codesOf(targetLeaf), ['unsafe_path', 'rollback_plan']);
  assert.deepEqual(withCode(targetLeaf, 'child_limit_exceeded'), []);
  // An inventory passport leaf symlinked: node.json still keys the move row, the passport
  // is never read through (the same safe readPassport covers every pin-chain ancestor read).
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...K2.split('/'), 'passport.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  meta.writeMeta(OTHER, { ...meta.readMeta(OTHER), sessions: { linked: { id: 'sess-x' } } });
  const invLeaf = moveOnce({});
  dieOf(invLeaf, 4);
  assert.ok(withCode(invLeaf, 'unsafe_path').some((f) => f.path === `_meta/${K2}/passport.json`), 'the linked passport leaf is reported, never read');
  assert.equal(movesOf(invLeaf).some((m) => m.old === K2), false, 'the node behind the linked passport is not inventoried');
  assert.equal(withCode(invLeaf, 'cwd_bound_session').some((f) => f.address === K2), false, 'nothing behind the link leaks');
  // An EXTERNAL passport leaf symlinked: reported by path, no links inferred from it.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...OTHER.split('/'), 'passport.json'), join(agentsRoot, '_meta', ...TGT.split('/')));
  const extLeaf = moveOnce({});
  dieOf(extLeaf, 4);
  assert.ok(withCode(extLeaf, 'unsafe_path').some((f) => f.path === `_meta/${OTHER}/passport.json`));
  assert.deepEqual(withCode(extLeaf, 'external_parent_ref'), []);
  // A symlinked locks dir: lockEntriesReadOnly is never called for the node, but the
  // passport's own pending requests and sessions are still reported.
  setupTree();
  writeLock(K2, 'stale', `${JSON.stringify({ started_at: '2000-01-01T00:00:00.000Z', call: 'old', token: '5-x' })}\n`);
  meta.writeMeta(K2, { ...meta.readMeta(K2), pending_requests: [{ id: 'req-9' }], sessions: { open: { id: 's9' } } });
  makeJunction(join(agentsRoot, '_meta', ...K2.split('/'), 'locks'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const lockLink = moveOnce({ args: ['preview', SRC] });
  dieOf(lockLink, 4);
  // Dedup contract (review a4): the first-pushed cause is `detail`; deduped hits live in causes[].
  const lockHit = withCode(lockLink, 'unsafe_path').find((f) => f.path === `_meta/${K2}/locks`);
  assert.ok(lockHit, 'the junctioned locks directory is one deduped finding');
  assert.match(`${lockHit.detail} ${lockHit.causes.join(' ')}`, /lock scan is skipped/);
  assert.deepEqual(withCode(lockLink, 'active_lock'), [], 'the lock behind the link is never read');
  assert.deepEqual(withCode(lockLink, 'pending_request').map((f) => [f.address, f.count]), [[K2, 1]]);
  assert.ok(withCode(lockLink, 'cwd_bound_session').some((f) => f.address === K2 && f.session === 'open'));
  // A symlinked `_meta/runs` root: the run scan is skipped entirely; a symlinked run
  // DESCRIPTOR is reported unread; a plain running descriptor stays an active_run.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', 'runs'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const runsLink = moveOnce({});
  dieOf(runsLink, 4);
  assert.deepEqual(withCode(runsLink, 'unsafe_path').map((f) => f.path), ['_meta/runs']);
  assert.deepEqual(withCode(runsLink, 'active_run'), []);
  // The junction is REMOVED before the real dir is created: never write THROUGH a planted
  // link; fixture junctions point at a DIRECTORY, as Windows junctions must.
  rmSync(join(agentsRoot, '_meta', 'runs'), { recursive: true, force: true });
  mkdirSync(join(agentsRoot, '_meta', 'runs'), { recursive: true });
  runs.writeRunDescriptor('42-1', { run_id: '42-1', address: K1, session: 'main', call: 'send', caller: null, state: 'starting', pid: process.pid });
  makeJunction(join(agentsRoot, '_meta', 'runs', '42-2.json'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const descLink = moveOnce({});
  dieOf(descLink, 4);
  assert.ok(withCode(descLink, 'unsafe_path').some((f) => f.path === '_meta/runs/42-2.json' && /descriptor/.test(f.detail)));
  assert.deepEqual(withCode(descLink, 'active_run').map((f) => f.run_id), ['42-1'], 'the plain running descriptor still reports');
});

test('pin gluing: a pin AT src governs its descendants but never src itself; the pin scope re-stitches onto the new root', () => {
  setupTree();
  meta.writeMeta(SRC, { ...meta.readMeta(SRC), limits: { depth_max: 0 } });
  const pinned = moveOnce({});
  dieOf(pinned, 4);
  assert.deepEqual(withCode(pinned, 'depth_limit_exceeded').map((f) => f.address).sort(),
    [`${TGT}/mover/kid-one`, `${TGT}/mover/kid-two`].sort(),
    'src itself resolves from the future parent chain and stays legal at depth 1');
  assert.match(withCode(pinned, 'depth_limit_exceeded')[0].detail, /depth_max=0 bound at "target-home\/mover"/,
    'the pin at src travels with the move and binds its descendants at the new root');
});

test('parseMapFile copy shape: the marker id must equal the linked copy UUID; copy dirs of a moved cell are info findings with or without a surviving map (deduped to one)', () => {
  setupTree();
  const mismatch = newId(), other = newId();
  mkdirSync(join(agentsRoot, ...SRC.split('/'), 'notes', 'area-handoffs'), { recursive: true });
  writeFileSync(join(agentsRoot, ...SRC.split('/'), 'notes', 'area-handoffs', `${mismatch}.md`),
    `<!-- area-handoff:${mismatch}:${FAKE_HASH} -->\n# Area owner: t\n\nSpecialist: [x](${copyLink(K1, other)})\n`);
  // marker id !== the copy directory's UUID: a damaged map, not a published shape — no finding.
  const noHit = moveOnce({});
  assert.equal(noHit.error, null);
  assert.deepEqual(withCode(noHit, 'handoff_map_link'), []);
  // The copy directory itself, no surviving map: one informational finding (address + operation_id).
  mkdirSync(join(agentsRoot, ...SRC.split('/'), 'notes', '.handoff', other), { recursive: true });
  const copyOnly = moveOnce({});
  assert.equal(copyOnly.error, null);
  const only = withCode(copyOnly, 'handoff_map_link');
  assert.deepEqual(only.map((f) => [f.address, f.operation_id, f.direction]), [[SRC, other, 'outgoing']]);
  assert.equal('ref' in only[0], false, 'fields are address + operation_id (+ direction) only');
  assert.match(only[0].detail, /notes\/\.handoff\/.*no surviving owner-map reference/s,
    'the no-map copy row honestly names the copy dir and says no map survives');
  assert.equal(only[0].detail.includes('null'), false);
  // A surviving map of the SAME cell linking the SAME id: still exactly ONE finding.
  writeMap({ id: other, link: copyLink(SRC, other) });
  const both = moveOnce({});
  assert.equal(both.error, null);
  assert.deepEqual(withCode(both, 'handoff_map_link').map((f) => f.operation_id), [other], 'map row and copy-dir row collapse into one');
  // A junction posing as a copy-directory entry is refused unread.
  setupTree();
  const copyDir = join(agentsRoot, ...SRC.split('/'), 'notes', '.handoff');
  mkdirSync(copyDir, { recursive: true });
  mkdirSync(join(copyDir, 'not-a-uuid')); // a non-UUID entry: skipped by the filter
  const linkEntryId = newId();
  makeJunction(join(copyDir, linkEntryId), join(agentsRoot, ...OTHER.split('/')));
  const linkEntry = moveOnce({});
  dieOf(linkEntry, 4);
  // Dedup contract (review a4): scanCellLinks sweeps the CELL hierarchy first (its cause is
  // `detail`); the copy sweep's cause survives in causes[]. Assert the cause wherever landed.
  const copyHit = withCode(linkEntry, 'unsafe_path').find((f) => f.path === `${SRC}/notes/.handoff/${linkEntryId}`);
  assert.ok(copyHit, 'the junctioned copy entry is one deduped finding');
  assert.match(copyHit.detail, /moved cell hierarchy/);
  assert.ok(copyHit.causes.some((c) => /handoff-copy path\./.test(c)), 'the copy-sweep cause survives dedup in causes[]');
  assert.deepEqual(withCode(linkEntry, 'handoff_map_link'), [], 'nothing behind the linked copy entry is read');
  // A non-directory `notes/.handoff` root of a moved cell: the copy sweep refuses it.
  setupTree();
  mkdirSync(join(agentsRoot, ...K2.split('/'), 'notes'), { recursive: true });
  writeFileSync(join(agentsRoot, ...K2.split('/'), 'notes', '.handoff'), 'x');
  assert.ok(withCode(moveOnce({}), 'unsafe_path').some((f) => f.path === `${K2}/notes/.handoff` && /handoff-copy directory/.test(f.detail)));
});

test('dedup: one junction visible to two passes (the inventory walk and the owner-map sweep) is ONE unsafe_path finding', () => {
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...K2.split('/')), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const run = moveOnce({});
  dieOf(run, 4);
  const paths = withCode(run, 'unsafe_path').map((f) => f.path);
  assert.ok(paths.includes(`_meta/${K2}`));
  assert.equal(paths.filter((p) => p === `_meta/${K2}`).length, 1, 'the same offending path is never emitted twice');
  // One notes-ancestor junction hit by BOTH the map sweep and (deduped) the inventory walk.
  setupTree();
  makeJunction(join(agentsRoot, '_meta', ...K1.split('/'), 'notes'), join(agentsRoot, '_meta', ...OTHER.split('/')));
  const notesLink = moveOnce({});
  dieOf(notesLink, 4);
  const notePaths = withCode(notesLink, 'unsafe_path').map((f) => f.path);
  assert.equal(notePaths.filter((p) => p === `_meta/${K1}/notes`).length, 1, 'the shared ancestor is one finding for both sweeps');
  assert.deepEqual(withCode(notesLink, 'handoff_map_link'), [], 'the map and copy sweeps are skipped behind the ancestor');
});
