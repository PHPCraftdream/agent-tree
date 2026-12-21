// Unit tests for the read-only profile migration planner (task #81 §4):
// canonicalJson, profilePaths, address admission, node.json -> agent.ktav
// conversion, passport local-settings split, merge compatibility, refusals,
// and planFromSnapshot shape/plan verification.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-profile-plan-');
// projectDir = root, AGENTS_ROOT = root/.agents: set BEFORE the dynamic
// imports below, which freeze paths.js constants for this process.
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let plan, ktavProfile, schema;
before(async () => {
  plan = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-migrate-plan.js');
  ktavProfile = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-ktav.js');
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const A = join(root, '.agents');
const LK = join(A, '_meta', 'local.ktav');
const reset = () => rmSync(A, { recursive: true, force: true });
const seed7 = (local = {}) => { reset(); writeKtavTreeConfig(A, { portable: {}, local }); };
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const UUID2 = 'a8098c1a-f86e-42da-b3a4-0317d956ac1a';
const node1 = (over = {}) => ({ schema_version: 1, id: UUID, role: 'worker', state: 'active', ...over });
const node2 = (over = {}) => ({ schema_version: 2, id: UUID2, role: 'scout', state: 'retired', competencies: ['geo'], boundaries: ['no git'], ...over });
const nodePath = (addr) => join(A, ...addr.split('/'), 'node.json');
const agentPath = (addr) => join(A, ...addr.split('/'), 'agent.ktav');
const passportPath = (addr) => join(A, '_meta', ...addr.split('/'), 'passport.json');
const writeNode = (addr, data) => {
  mkdirSync(join(A, ...addr.split('/')), { recursive: true });
  writeFileSync(nodePath(addr), JSON.stringify(data, null, 2) + '\n');
};
const writePassport = (addr, obj) => {
  mkdirSync(join(A, '_meta', ...addr.split('/')), { recursive: true });
  writeFileSync(passportPath(addr), JSON.stringify(obj, null, 2) + '\n');
};

// --- pure helpers ---------------------------------------------------------------

test('canonicalJson sorts object keys recursively and stringifies scalars and arrays', () => {
  assert.equal(plan.canonicalJson({ b: 2, a: { z: true, y: null } }), plan.canonicalJson({ a: { y: null, z: true }, b: 2 }));
  assert.equal(plan.canonicalJson([3, 1, 2]), '[3,1,2]');
  assert.equal(plan.canonicalJson(null), 'null');
  assert.equal(plan.canonicalJson(undefined), 'null');
  assert.equal(plan.canonicalJson('x'), '"x"');
  assert.equal(plan.canonicalJson(5), '5');
  assert.equal(plan.canonicalJson(false), 'false');
  assert.equal(plan.canonicalJson({ k: 'v' }), '{"k":"v"}');
});

test('profilePaths maps an address to its node/agent/passport files', () => {
  const pp = plan.profilePaths('p/q');
  assert.equal(pp.node, join(A, 'p', 'q', 'node.json'));
  assert.equal(pp.agent, join(A, 'p', 'q', 'agent.ktav'));
  assert.equal(pp.passport, join(A, '_meta', 'p', 'q', 'passport.json'));
  assert.equal(plan.profilePaths('root').node, join(A, 'root', 'node.json'));
});

// --- fresh planning ---------------------------------------------------------------

test('buildFreshPlan refuses a non-format-7 tree and reports a clean tree as not needed', () => {
  reset();
  die1(() => plan.buildFreshPlan(), /requires a format-7 Ktav tree/);
  seed7();
  const clean = plan.buildFreshPlan();
  assert.equal(clean.needed, false);
  assert.deepEqual(clean.addresses, []);
  assert.equal(clean.snapshotText, JSON.stringify({ version: 1, entries: [], local_text: null }, null, 2) + '\n');
  assert.equal(clean.originalLocalText, null);
});

test('buildFreshPlan converts schema 1 and schema 2 node.json and round-trips through planFromSnapshot', () => {
  seed7();
  writeNode('one', node1());
  writeNode('two', node2());
  const fresh = plan.buildFreshPlan();
  assert.equal(fresh.needed, true);
  assert.deepEqual(fresh.addresses, ['one', 'two']);
  assert.equal(fresh.snapshotSha, plan.planFromSnapshot(fresh.snapshotText).snapshotSha);
  const parsedOne = ktavProfile.parseProfileKtav(fresh.agentTexts.one, 'agent.ktav at one');
  assert.deepEqual(parsedOne, node1());
  const parsedTwo = ktavProfile.parseProfileKtav(fresh.agentTexts.two, 'agent.ktav at two');
  assert.deepEqual(parsedTwo, node2());
  const fromSnapshot = plan.planFromSnapshot(fresh.snapshotText);
  assert.deepEqual(fromSnapshot.addresses, fresh.addresses);
  assert.equal(fromSnapshot.planSha, fresh.planSha);
  assert.deepEqual(fromSnapshot.agentTexts, fresh.agentTexts);
  assert.equal(fromSnapshot.originalLocalText, null);
});

test('node.json is skipped when null; an agent.ktav without node.json needs nothing; a passport-only entry plans local settings', () => {
  seed7();
  writePassport('po', { address: 'po', model: 'm-1', sessions: { main: { id: 's', state: 'active', backend: 'b' } } });
  mkdirSync(join(A, 'idle'), { recursive: true }); // parent cell for the stray agent.ktav
  writeFileSync(agentPath('idle'), 'schema_version: 1\n');
  const fresh = plan.buildFreshPlan();
  assert.equal(fresh.needed, true);
  assert.deepEqual(fresh.addresses, ['po']); // 'idle' holds agent.ktav only: nothing to migrate
  assert.deepEqual(Object.keys(fresh.agentTexts), []);
  assert.equal(fresh.plannedLocalText.includes('m-1'), true);
  const snap = JSON.parse(fresh.snapshotText);
  assert.equal(snap.entries[0].node_text, null);
  assert.equal(snap.entries[0].agent_text, null);
  assert.equal(snap.entries[0].planned_passport_text !== null, true);
});

test('a node-only entry with a settings-free passport keeps the passport unchanged', () => {
  seed7();
  writeNode('n1', node1());
  writePassport('n1', { address: 'n1', children: [], sessions: { main: { id: 's1', state: 'active' } } });
  const fresh = plan.buildFreshPlan();
  assert.deepEqual(fresh.addresses, ['n1']);
  assert.deepEqual(Object.keys(fresh.passportTexts), []); // plannedPassport === null branch
  const snap = JSON.parse(fresh.snapshotText);
  assert.equal(snap.entries[0].planned_passport_text, null);
  assert.equal(snap.entries[0].passport_text !== null, true);
});

test('conflicts and corruption refuse before anything is planned', () => {
  seed7();
  writeNode('both', node1());
  writeFileSync(agentPath('both'), 'schema_version: 1\n');
  die1(() => plan.buildFreshPlan(), /both node\.json and agent\.ktav exist at both/);
  seed7();
  writeNode('corrupt', node1());
  writeFileSync(nodePath('corrupt'), '{nope');
  die1(() => plan.buildFreshPlan(), /node\.json at corrupt is corrupt and cannot be parsed/);
  writeFileSync(nodePath('corrupt'), '[1]');
  die1(() => plan.buildFreshPlan(), /node\.json at corrupt is not a JSON object/);
  writeFileSync(nodePath('corrupt'), JSON.stringify({ schema_version: 1, id: 'nope', role: 'r', state: 'active' }));
  die1(() => plan.buildFreshPlan(), /Unknown node\.json schema at corrupt/);
  // node.json that is not a regular file (same refusal line as a symlink)
  seed7();
  mkdirSync(join(A, 'dirn'), { recursive: true });
  mkdirSync(nodePath('dirn'));
  die1(() => plan.buildFreshPlan(), /node\.json at dirn is a symbolic link or not a regular file/);
});

test('a symlinked cell directory refuses the whole plan', () => {
  seed7();
  mkdirSync(join(A, 'real'), { recursive: true });
  writeFileSync(join(A, 'real', 'node.json'), JSON.stringify(node1()));
  symlinkSync(join(A, 'real'), join(A, 'linked'), 'junction');
  try {
    die1(() => plan.buildFreshPlan(), /symbolic link directory at .*linked/);
  } finally {
    rmSync(join(A, 'linked'), { force: true });
  }
});

test('root memory cells are planned, nested memory dirs are skipped', () => {
  seed7();
  writeNode('notes', node1());
  writeNode('a', node1());
  for (const mem of ['notes', 'tasks', 'prompts', 'prompt-journal']) {
    mkdirSync(join(A, 'a', mem, 'child'), { recursive: true });
    writeFileSync(join(A, 'a', mem, 'child', 'node.json'), JSON.stringify(node1()));
  }
  const fresh = plan.buildFreshPlan();
  assert.deepEqual(fresh.addresses, ['a', 'notes']);
});

test('invalid or hidden addresses under _meta are skipped via addressReadable', () => {
  seed7();
  writePassport('parent', { address: 'parent' }); // dir literally named _meta/parent
  mkdirSync(join(A, '_meta', '_meta'), { recursive: true });
  writeFileSync(join(A, '_meta', '_meta', 'passport.json'), '{}\n');
  mkdirSync(join(A, '_meta', 'config.ktav'), { recursive: true });
  writeFileSync(join(A, '_meta', 'config.ktav', 'passport.json'), '{}\n');
  writeFileSync(join(A, '_meta', 'local.ktav'), 'depth_max: 2\n');
  const fresh = plan.buildFreshPlan();
  assert.deepEqual(fresh.addresses, []); // none of the three addresses are readable
  assert.equal(fresh.needed, false); // nothing readable holds anything to migrate
  const again = plan.buildFreshPlan();
  assert.equal(again.plannedLocalText, again.originalLocalText);
});

// --- passport local-settings split -------------------------------------------------

const FULL_PASSPORT = {
  address: 'full', children: [], preamble: 'keep me',
  model: 'gpt-x', effort: null,
  limits: { depth_max: 0, fanout_max: 2, budget_usd: null },
  policy: { initiative: 'free', agent_push: 'allow' },
  local_activation: { backend: 'b1', model: 'm1', budget_usd: 0 },
  restored_from_profile: true, restored_portable_state: 'retired',
  sessions: {
    main: { id: 's1', state: 'active', history: ['h'], backend: 'claude', backendOpts: { timeout: 5 }, extra: 'kept' },
  },
};

test('passport local settings split into local.ktav; the passport keeps its runtime fields', () => {
  seed7();
  writeNode('full', node1());
  writePassport('full', FULL_PASSPORT);
  const fresh = plan.buildFreshPlan();
  assert.deepEqual(fresh.addresses, ['full']);
  const planned = plan.planFromSnapshot(fresh.snapshotText);
  const sectionText = planned.plannedLocalText;
  assert.equal(sectionText.includes('gpt-x'), true);
  assert.equal(sectionText.includes('backend_opts'), true); // backendOpts -> canonical backend_opts
  assert.equal(sectionText.includes('backendOpts'), false);
  const stripped = JSON.parse(planned.passportTexts.full);
  assert.equal(stripped.model, undefined);
  assert.equal(stripped.effort, undefined);
  assert.equal(stripped.limits, undefined);
  assert.equal(stripped.policy, undefined);
  assert.equal(stripped.local_activation, undefined);
  assert.equal(stripped.restored_from_profile, undefined);
  assert.equal(stripped.restored_portable_state, undefined);
  assert.equal(stripped.preamble, 'keep me');
  assert.deepEqual(stripped.sessions.main, { id: 's1', state: 'active', history: ['h'], extra: 'kept' });
});

test('planned local sections read back equivalent through applyLocalSection', async () => {
  const localSettings = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/local-settings.js');
  seed7();
  writeNode('full', node1());
  writePassport('full', FULL_PASSPORT);
  const planned = plan.planFromSnapshot(plan.buildFreshPlan().snapshotText);
  const parsed = (await import('../../../../../../skills/agent-new/assets/settings/schema.js')).parseLocalKtav(planned.plannedLocalText, 'test');
  const section = parsed.full;
  assert.equal(section.model, 'gpt-x');
  assert.equal(section.effort, null);
  assert.deepEqual(section.limits, { depth_max: 0, fanout_max: 2, budget_usd: null });
  assert.deepEqual(section.policy, { initiative: 'free', agent_push: 'allow' });
  assert.deepEqual(section.local_activation, FULL_PASSPORT.local_activation);
  assert.equal(section.restored_from_profile, true);
  assert.equal(section.restored_portable_state, 'retired');
  assert.deepEqual(section.sessions.main.backend_opts, { timeout: 5 });
  // round-trip equivalence: applying the section to the stripped passport restores the original
  const back = localSettings.applyLocalSection(JSON.parse(planned.passportTexts.full), section, 'full');
  assert.equal(back.model, FULL_PASSPORT.model);
  assert.deepEqual(back.sessions.main.backendOpts, { timeout: 5 });
  assert.equal(back.preamble, 'keep me');
});

test('an existing local.ktav section merges compatibly; tree keys are preserved', () => {
  seed7({ depth_max: 2, prompt_retention: 'off', al: { model: 'm', sessions: { main: { backend: 'a', backend_opts: { timeout: 1 } } } } });
  writePassport('al', { model: 'm', limits: { depth_max: 3 }, sessions: { main: { backend: 'a', backendOpts: { timeout: 1 } } } });
  const fresh = plan.buildFreshPlan();
  assert.equal(fresh.needed, true);
  assert.equal(fresh.plannedLocalText.includes('prompt_retention'), true);
  const local = schema.parseLocalKtav(fresh.plannedLocalText, 'test');
  assert.equal(local.depth_max, 2); // tree key untouched
  assert.equal(local.al.model, 'm'); // compatible scalar agreed
  assert.deepEqual(local.al.limits, { depth_max: 3 }); // merged from the passport
  assert.deepEqual(local.al.sessions.main.backend_opts, { timeout: 1 }); // compatible opts agreed
});

test('disagreements between local.ktav and the passport refuse fail-closed', () => {
  const seedLocal = (local) => seed7({ al: local });
  seedLocal({ model: 'm' });
  writePassport('al', { model: 'other' });
  die1(() => plan.buildFreshPlan(), /local\.ktav and the passport disagree for al on model/);
  seedLocal({ limits: { depth_max: 2 } });
  writePassport('al', { limits: { depth_max: 3 } });
  die1(() => plan.buildFreshPlan(), /disagree for al on limits/);
  seedLocal({ policy: { initiative: 'free' } });
  writePassport('al', { policy: { initiative: 'reactive' } });
  die1(() => plan.buildFreshPlan(), /disagree for al on policy/);
  seedLocal({ sessions: { main: { backend: 'a' } } });
  writePassport('al', { sessions: { main: { backend: 'b' } } });
  die1(() => plan.buildFreshPlan(), /disagree for al on sessions\.main\.backend/);
  seedLocal({ sessions: { main: { backend_opts: { timeout: 1 } } } });
  writePassport('al', { sessions: { main: { backendOpts: { timeout: 2 } } } });
  die1(() => plan.buildFreshPlan(), /disagree for al on sessions\.main\.backend_opts/);
});

test('an address colliding with a local.ktav tree key refuses; corrupt passports refuse', () => {
  seed7();
  writePassport('policy', { model: 'm' });
  die1(() => plan.buildFreshPlan(), /collides with a tree setting name in local\.ktav/);
  seed7();
  writeNode('cp', node1());
  mkdirSync(join(A, '_meta', 'cp'), { recursive: true });
  writeFileSync(passportPath('cp'), '{bad');
  die1(() => plan.buildFreshPlan(), /passport\.json at cp is corrupt and cannot be parsed/);
  writeFileSync(passportPath('cp'), '[1]');
  die1(() => plan.buildFreshPlan(), /passport\.json at cp is not a JSON object/);
});

test('a passport holding only moved fields still plans cleanly (strip yields an empty object)', () => {
  seed7();
  writeNode('bare', node1());
  writePassport('bare', { model: 'only-moved' });
  const fresh = plan.buildFreshPlan();
  assert.deepEqual(fresh.addresses, ['bare']);
  assert.equal(fresh.plannedLocalText.includes('only-moved'), true);
  assert.deepEqual(JSON.parse(fresh.passportTexts.bare), {});
});

// --- planFromSnapshot shape and plan verification ---------------------------------

test('planFromSnapshot refuses invalid snapshot shapes', () => {
  seed7();
  die1(() => plan.planFromSnapshot('{nope'), /snapshot.*corrupt and cannot be parsed/);
  const base = () => JSON.parse(plan.buildFreshPlan().snapshotText);
  writeNode('sx', node1());
  const good = base();
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, version: 2 })), /invalid shape/);
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, entries: {} })), /invalid shape/);
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, local_text: 5 })), /invalid shape/);
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, entries: [{ address: 'sx' }] })), /invalid shape/);
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, entries: [{ address: '../x', node_text: null, passport_text: null, agent_text: null, planned_passport_text: null }] })), /invalid shape/);
  const entry = (address) => ({ address, node_text: null, passport_text: null, agent_text: null, planned_passport_text: null });
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, entries: [entry('svc/_meta')] })), /invalid shape/); // reserved _meta segment
  die1(() => plan.planFromSnapshot(JSON.stringify({ ...good, entries: [entry('config.json/x')] })), /invalid shape/); // reserved root name
  die1(() => plan.planFromSnapshot(JSON.stringify({
    ...good, entries: [{ address: 'ok', node_text: null, passport_text: null, agent_text: null, planned_passport_text: null }],
  })), /neither node\.json nor passport text/);
});

test('planFromSnapshot recomputes the plan and dies when it no longer matches', () => {
  seed7();
  writeNode('sx', node1());
  const snap = JSON.parse(plan.buildFreshPlan().snapshotText);
  const drifted = { ...snap, entries: [{ ...snap.entries[0], agent_text: 'drifted' }] };
  die1(() => plan.planFromSnapshot(JSON.stringify(drifted)), /recorded profile migration plan no longer matches the snapshot/);
  writePassport('sx', { model: 'm' });
  const snap2 = JSON.parse(plan.buildFreshPlan().snapshotText);
  const drifted2 = { ...snap2, entries: [{ ...snap2.entries[0], planned_passport_text: 'drifted' }] };
  die1(() => plan.planFromSnapshot(JSON.stringify(drifted2)), /recorded profile migration plan no longer matches the snapshot/);
  // a faithful snapshot still verifies
  assert.equal(existsSync(LK), false);
  assert.equal(plan.planFromSnapshot(JSON.stringify(snap2)).addresses.length, 1);
});
