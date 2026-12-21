// Task #81 §4: consumers of agent.ktav — specialist search, move preview
// identity reads, area handoff identity, area-return identity, and
// writeNewTreeConfig's local address-section preservation.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-profile-consumers-');
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let specialist, scan, preview, areaScan, handoff, store, schema, ktav, meta;
before(async () => {
  specialist = await import('../../../../../../skills/agent-new/assets/lib/views/cold/specialist.js');
  scan = await import('../../../../../../skills/agent-new/assets/lib/views/cold/move-preview-scan.js');
  preview = await import('../../../../../../skills/agent-new/assets/lib/views/cold/move-preview.js');
  areaScan = await import('../../../../../../skills/agent-new/assets/lib/area-return/scan.js');
  handoff = await import('../../../../../../skills/agent-new/assets/lib/lifecycle/area/handoff.js');
  store = await import('../../../../../../skills/agent-new/assets/settings/store.js');
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  ktav = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  meta = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta/impl.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const A = join(root, '.agents');
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const UUID2 = 'a8098c1a-f86e-42da-b3a4-0317d956ac1a';
const seed7 = (local = {}) => { rmSync(A, { recursive: true, force: true }); writeKtavTreeConfig(A, { local }); };
const cellFile = (addr, name, text) => {
  const cell = join(A, ...addr.split('/'));
  const dir = join(cell, ...name.split('/').slice(0, -1));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(cell, name), text);
};
const ktavProfile = (over = {}) => ktav.serializeKtav({ schema_version: 1, id: UUID, role: 'worker', state: 'active', ...over });
const writePassport = (addr, obj) => {
  mkdirSync(join(A, '_meta', ...addr.split('/')), { recursive: true });
  writeFileSync(join(A, '_meta', ...addr.split('/'), 'passport.json'), `${JSON.stringify(obj, null, 2)}\n`);
};
const livePassport = (addr, id = UUID, role = 'worker') => ({
  address: addr, node_id: id, role, state: 'live', parent: null, children: [], contacts: [], limits: {},
  pending_requests: [], ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {},
  born: `2026-12-20T00:00:00.000Z-${addr}`,
});

// --- specialist search -----------------------------------------------------------

test('specialist search: active agent.ktav profile visible; missing profile skipped', () => {
  seed7();
  writePassport('w', livePassport('w'));
  const none = specialist.specialistSearch({ parsedArgs: { _: ['search', 'worker'] }, caller: null });
  assert.equal(none.status, 'no_match'); // no profile file yet
  cellFile('w', 'agent.ktav', ktavProfile());
  const one = specialist.specialistSearch({ parsedArgs: { _: ['search', 'worker'] }, caller: null });
  assert.equal(one.status, 'one_match');
  assert.deepEqual(one.matches, [{ address: 'w', explanation: { role: true, competencies: [], boundaries: [] } }]);
  // schema 2 profile: competency and boundary hits render
  cellFile('w2', 'agent.ktav', ktav.serializeKtav({ schema_version: 2, id: UUID2, role: 'mapper', state: 'active', competencies: ['geo mapping'], boundaries: ['no deploys'] }));
  writePassport('w2', livePassport('w2', UUID2, 'mapper'));
  const two = specialist.specialistSearch({ parsedArgs: { _: ['search', 'mapping'] }, caller: null });
  assert.equal(two.status, 'one_match');
  assert.ok(two.matches.some((m) => m.address === 'w2' && m.explanation.competencies.includes(1)));
});

test('specialist search refusals: conflict, unsafe directory, symlink, invalid content', () => {
  cellFile('w', 'node.json', 'x');
  die1(() => specialist.specialistSearch({ parsedArgs: { _: ['search', 'worker'] }, caller: null }), /refusing to choose a winner/);
  rmSync(join(A, 'w', 'node.json'));
  rmSync(join(A, 'w', 'agent.ktav'));
  mkdirSync(join(A, 'w', 'agent.ktav'));
  die1(() => specialist.specialistSearch({ parsedArgs: { _: ['search', 'worker'] }, caller: null }), /Refused linked or non-file agent.ktav at/);
  rmSync(join(A, 'w', 'agent.ktav'), { recursive: true });
  symlinkSync(join(A, 'w', 'agent.ktav.target'), join(A, 'w', 'agent.ktav'), 'file');
  die1(() => specialist.specialistSearch({ parsedArgs: { _: ['search', 'worker'] }, caller: null }), /Refused linked specialist search path below w/);
  rmSync(join(A, 'w', 'agent.ktav'), { force: true });
  cellFile('w', 'agent.ktav', 'totally: [not ktav');
  die1(() => specialist.specialistSearch({ parsedArgs: { _: ['search', 'worker'] }, caller: null }), /Invalid agent.ktav at w/);
});

// --- move-preview-scan.readNodeId ---------------------------------------------------

test('readNodeId: valid ktav id, missing, conflict, invalid/unreadable, symlink leaf, unsafe ancestor', () => {
  seed7();
  assert.deepEqual(scan.readNodeId('gone'), { id: null, problem: null });
  cellFile('v', 'agent.ktav', ktavProfile({ id: UUID2, role: 'scout' }));
  const ok = scan.readNodeId('v');
  assert.equal(ok.id, UUID2);
  assert.equal(ok.problem, null);
  assert.equal(ok.kind, 'ktav');
  assert.ok(ok.path.endsWith('agent.ktav'));
  cellFile('c', 'node.json', 'x');
  cellFile('c', 'agent.ktav', 'y');
  const conflict = scan.readNodeId('c');
  assert.equal(conflict.problem, 'conflict');
  assert.ok(conflict.path.endsWith('agent.ktav'));
  assert.equal(conflict.kind, 'ktav');
  cellFile('bad', 'agent.ktav', 'broken: [');
  assert.equal(scan.readNodeId('bad').problem, 'unreadable');
  mkdirSync(join(A, 'dir', 'agent.ktav'), { recursive: true });
  assert.equal(scan.readNodeId('dir').problem, 'unreadable');
  mkdirSync(join(A, 'sl'), { recursive: true });
  symlinkSync(join(A, 'v', 'agent.ktav'), join(A, 'sl', 'agent.ktav'), 'file');
  assert.equal(scan.readNodeId('sl').problem, 'unreadable');
  cellFile('ok', 'agent.ktav', ktavProfile());
  symlinkSync(join(A, 'ok'), join(A, 'linked-cell'), 'junction');
  const unsafe = scan.readNodeId('linked-cell');
  assert.equal(unsafe.problem, 'unsafe');
  assert.ok(unsafe.unsafe.endsWith('linked-cell'));
});

test('movePreviewScan reports node_id_conflict with the new path for both profile files', () => {
  seed7();
  writePassport('m', livePassport('m'));
  writePassport('t', livePassport('t', UUID2, 'parent'));
  cellFile('m', 'node.json', 'x');
  cellFile('m', 'agent.ktav', ktavProfile());
  const result = preview.movePreviewScan('m', 't');
  const finding = result.findings.find((f) => f.code === 'node_id_conflict');
  assert.ok(finding, 'expected a node_id_conflict finding');
  assert.equal(finding.address, 'm');
  assert.ok(finding.path.endsWith('agent.ktav'));
  // Duplicate UUIDs across two moved nodes also conflict.
  rmSync(join(A, 'm', 'node.json'));
  writePassport('m/child', livePassport('m/child'));
  cellFile('m/child', 'agent.ktav', ktavProfile()); // same UUID as m
  const dup = preview.movePreviewScan('m', 't');
  const dupFinding = dup.findings.find((f) => f.code === 'node_id_conflict' && f.ref === 'm');
  assert.ok(dupFinding, 'expected a shared-UUID node_id_conflict');
  assert.equal(dupFinding.address, 'm/child');
});

// --- area-return readReturnIdentity ---------------------------------------------

test('readReturnIdentity: ktav identity, both conflicting, unsafe leaf, invalid, passport fallback', () => {
  seed7();
  writePassport('w', livePassport('w'));
  const ok = areaScan.readReturnIdentity('w'); // no profile file: passport node_id is the identity
  assert.equal(ok.problem, null);
  assert.equal(ok.identity.token, UUID);
  assert.equal(ok.identity.role, 'worker');
  cellFile('w', 'agent.ktav', ktavProfile());
  const withProfile = areaScan.readReturnIdentity('w');
  assert.equal(withProfile.identity.token, UUID);
  cellFile('w', 'node.json', 'x');
  const both = areaScan.readReturnIdentity('w');
  assert.equal(both.problem, 'conflicting');
  assert.equal(both.detail, 'conflicting portable identity.');
  rmSync(join(A, 'w', 'node.json'));
  rmSync(join(A, 'w', 'agent.ktav'), { force: true });
  mkdirSync(join(A, 'w', 'agent.ktav'));
  const unsafe = areaScan.readReturnIdentity('w');
  assert.equal(unsafe.problem, 'unsafe');
  assert.ok(unsafe.unsafePath.endsWith('agent.ktav'));
  rmSync(join(A, 'w', 'agent.ktav'), { recursive: true });
  symlinkSync(join(A, 'w', 'elsewhere.ktav'), join(A, 'w', 'agent.ktav'), 'file');
  assert.ok(areaScan.readReturnIdentity('w').unsafePath.endsWith('agent.ktav'));
  rmSync(join(A, 'w', 'agent.ktav'), { force: true });
  cellFile('w', 'agent.ktav', 'broken: [');
  const invalid = areaScan.readReturnIdentity('w');
  assert.equal(invalid.problem, 'conflicting');
  rmSync(join(A, 'w', 'agent.ktav'));
  cellFile('w', 'agent.ktav', ktavProfile({ id: UUID2 })); // disagrees with passport
  assert.equal(areaScan.readReturnIdentity('w').problem, 'conflicting');
  rmSync(join(A, 'w', 'agent.ktav'));
  cellFile('w', 'agent.ktav', ktavProfile({ state: 'retired' })); // not active
  assert.equal(areaScan.readReturnIdentity('w').problem, 'conflicting');
  rmSync(join(A, 'w', 'agent.ktav'));
  // Passport without node_id/id falls back to born:<ts>
  writePassport('born', { address: 'born', role: 'worker', state: 'live', born: '2026-12-20T00:00:00.000Z', children: [] });
  const fallback = areaScan.readReturnIdentity('born');
  assert.equal(fallback.problem, null);
  assert.equal(fallback.identity.token, 'born:2026-12-20T00:00:00.000Z');
  // No born either: no_identity
  writePassport('nob', { address: 'nob', role: 'worker', state: 'live', children: [] });
  assert.equal(areaScan.readReturnIdentity('nob').problem, 'no_identity');
});

// --- handoff prepareHandoff ------------------------------------------------------

const LEAD = 'hand-lead';
const CHILD = `${LEAD}/specialist`;
const HASH = (text) => createHash('sha256').update(text).digest('hex');
function withCaller(address, fn) {
  const previous = process.env.AGENT_TREE_CALLER;
  process.env.AGENT_TREE_CALLER = address;
  try { return fn(); }
  finally {
    if (previous === undefined) delete process.env.AGENT_TREE_CALLER;
    else process.env.AGENT_TREE_CALLER = previous;
  }
}
function handoffPlan(id) {
  cellFile(LEAD, 'notes/topic.md', '# Topic\n');
  return {
    operation_id: id, sender: LEAD, recipient: CHILD, topic: 'Topic', overview: 'Overview text.',
    boundaries: ['Scope only'], selected_notes: [{ path: 'topic.md', sha256: HASH('# Topic\n') }],
    first_task: 'Do the review.',
  };
}

test('prepareHandoff: agent.ktav identities succeed; both files conflict; invalid unreadable; passport fallback', () => {
  seed7();
  meta.writeMeta(LEAD, { ...livePassport(LEAD, UUID), children: ['specialist'] });
  meta.writeMeta(CHILD, { ...livePassport(CHILD, UUID2), parent: LEAD });
  cellFile(LEAD, 'agent.ktav', ktavProfile({ id: UUID }));
  cellFile(CHILD, 'agent.ktav', ktavProfile({ id: UUID2, role: 'worker' }));
  const st = withCaller(LEAD, () => handoff.prepareHandoff(handoffPlan('10000000-0000-4000-8000-00000000aa01')));
  assert.equal(st.status, 'awaiting_receipt');
  assert.equal(st.sender_identity.token, UUID);
  assert.equal(st.recipient_identity.token, UUID2);
  // Both portable kinds at the recipient: conflicting identity.
  cellFile(CHILD, 'node.json', 'x');
  die1(() => withCaller(LEAD, () => handoff.prepareHandoff(handoffPlan('10000000-0000-4000-8000-00000000aa02'))),
    /conflicting portable identity/);
  rmSync(join(A, ...CHILD.split('/'), 'node.json'));
  // Invalid agent.ktav content: unreadable portable identity.
  rmSync(join(A, ...CHILD.split('/'), 'agent.ktav'));
  cellFile(CHILD, 'agent.ktav', 'nonsense: [');
  die1(() => withCaller(LEAD, () => handoff.prepareHandoff(handoffPlan('10000000-0000-4000-8000-00000000aa03'))),
    /unreadable portable identity/);
  rmSync(join(A, ...CHILD.split('/'), 'agent.ktav'));
  // Absent profile: passport node_id covers the identity.
  const st2 = withCaller(LEAD, () => handoff.prepareHandoff(handoffPlan('10000000-0000-4000-8000-00000000aa04')));
  assert.equal(st2.recipient_identity.token, UUID2);
});

// --- writeNewTreeConfig section preservation ---------------------------------------

test('writeNewTreeConfig preserves local.ktav address sections across a rewrite', () => {
  seed7();
  writeFileSync(join(A, '_meta', 'local.ktav'),
    schema.serializeLocalObject({ depth_max: 3, 'w': { model: 'm', sessions: { main: { backend: 'claude', backend_opts: { timeout: 2 } } } } }));
  store.writeNewTreeConfig({ depth_max: 1, policy: { agent_push: 'allow' }, prompt_retention: 'local' });
  const portable = schema.parseConfigKtav(readFileSync(join(A, 'config.ktav'), 'utf8'), 'x');
  assert.equal(portable.depth_max, 1);
  const parsed = schema.parseLocalKtav(readFileSync(join(A, '_meta', 'local.ktav'), 'utf8'), 'x');
  assert.equal(parsed.depth_max, undefined);
  assert.deepEqual(parsed.policy, { agent_push: 'allow' });
  assert.deepEqual(parsed.w, { model: 'm', sessions: { main: { backend: 'claude', backend_opts: { timeout: 2 } } } });
  assert.equal(parsed.prompt_retention, 'local');
  // With no address section and no local fields the local.ktav file is removed.
  rmSync(join(A, '_meta', 'local.ktav'));
  store.writeNewTreeConfig({ depth_max: 2 });
  const tree = store.readKtavTreeAt(A);
  assert.equal(tree.localSource, null);
  assert.deepEqual(tree.local, {});
});
