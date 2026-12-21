// Task #81 §4: profile-store (both profile kinds), meta local overlay/split,
// and the profile export/restore/update commands on a format-7 Ktav tree.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-profile-store-');
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let ps, ktavMod, schema, store, metaLocal, meta, exp, restore, updateMod;
before(async () => {
  ps = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-store.js');
  ktavMod = await import('../../../../../../skills/agent-new/assets/ktav/index.js');
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  store = await import('../../../../../../skills/agent-new/assets/settings/store.js');
  metaLocal = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta/local.js');
  meta = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta/impl.js');
  exp = await import('../../../../../../skills/agent-new/assets/lib/work/profile-export.js');
  restore = await import('../../../../../../skills/agent-new/assets/lib/work/profile-restore.js');
  updateMod = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-update.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const A = join(root, '.agents');
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const UUID2 = 'a8098c1a-f86e-42da-b3a4-0317d956ac1a';
const node1 = (over = {}) => ({ schema_version: 1, id: UUID, role: 'worker', state: 'active', ...over });
const node2 = (over = {}) => ({ schema_version: 2, id: UUID2, role: 'scout', state: 'retired', competencies: ['geo'], boundaries: ['no git'], ...over });
const seed7 = (local = {}) => { rmSync(A, { recursive: true, force: true }); writeKtavTreeConfig(A, { local }); };
const cellPath = (addr, name) => join(A, ...addr.split('/'), name);
const passportPath = (addr) => join(A, '_meta', ...addr.split('/'), 'passport.json');
const writePassport = (addr, obj) => { mkdirSync(join(passportPath(addr), '..'), { recursive: true }); writeFileSync(passportPath(addr), `${JSON.stringify(obj, null, 2)}\n`); };
const writeCellFile = (addr, name, text) => { mkdirSync(join(cellPath(addr, name), '..'), { recursive: true }); writeFileSync(cellPath(addr, name), text); };
const ktavProfileText = (profile) => ktavMod.serializeKtav(profile);
const livePassport = (addr, over = {}) => ({
  address: addr, node_id: UUID, role: 'worker', state: 'live', parent: null, children: [], contacts: [],
  limits: {}, pending_requests: [], ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 }, sessions: {}, ...over,
});
const basePassportFor = (addr, profile) => ({
  address: addr, node_id: profile.id, role: profile.role, state: profile.state === 'retired' ? 'retired' : 'live',
  model: null, effort: null, parent: addr.includes('/') ? addr.slice(0, addr.lastIndexOf('/')) : null, born: null,
  born_from: 'profile-restore', children: [], contacts: [], sessions: {}, limits: {}, pending_requests: [],
  ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 },
  restored_from_profile: true, restored_portable_state: profile.state,
  ...(profile.competencies ? { competencies: profile.competencies } : {}),
  ...(profile.boundaries ? { boundaries: profile.boundaries } : {}),
});

// --- profile-store: paths, labels, inspect ---------------------------------------

test('profilePaths and profileKindLabel map both kinds', () => {
  const pp = ps.profilePaths('a/b', A);
  assert.equal(pp.cell, join(A, 'a', 'b'));
  assert.equal(pp.legacy, join(A, 'a', 'b', 'node.json'));
  assert.equal(pp.ktav, join(A, 'a', 'b', 'agent.ktav'));
  assert.equal(ps.profileKindLabel('ktav'), 'agent.ktav');
  assert.equal(ps.profileKindLabel('legacy'), 'node.json');
  assert.equal(ps.profileKindLabel('other'), 'node.json');
});

test('inspectProfile reports missing/present(legacy+ktav)/unsafe/conflict and reads text', () => {
  seed7();
  assert.deepEqual(ps.inspectProfile('x', { root: A }), { state: 'missing' });
  writeCellFile('x', 'node.json', `${JSON.stringify(node1(), null, 2)}\n`);
  const legacy = ps.inspectProfile('x', { root: A });
  assert.equal(legacy.state, 'present');
  assert.equal(legacy.kind, 'legacy');
  assert.ok(legacy.text.includes('"worker"'));
  assert.equal(ps.inspectProfile('x', { root: A, read: false }).text, undefined);
  writeCellFile('y', 'agent.ktav', ktavProfileText(node1({ id: UUID2, role: 'scout' })));
  const ktav = ps.inspectProfile('y', { root: A });
  assert.equal(ktav.kind, 'ktav');
  assert.ok(ktav.text.includes('scout'));
  mkdirSync(cellPath('z', 'agent.ktav'), { recursive: true });
  assert.equal(ps.inspectProfile('z', { root: A, read: false }).state, 'unsafe'); // directory leaf
  writeCellFile('c', 'node.json', 'x');
  writeCellFile('c', 'agent.ktav', 'y');
  const conflict = ps.inspectProfile('c', { root: A });
  assert.equal(conflict.state, 'conflict');
  assert.equal(conflict.paths.ktav, cellPath('c', 'agent.ktav'));
  rmSync(join(A, 'z', 'agent.ktav'), { recursive: true });
  symlinkSync(join(A, 'x', 'node.json'), cellPath('z', 'agent.ktav'), 'file');
  const unsafe = ps.inspectProfile('z', { root: A, read: false });
  assert.equal(unsafe.state, 'unsafe');
  assert.equal(unsafe.kind, 'ktav');
});

test('parseProfileText/serializeProfileText handle both kinds and refuse corrupt input', () => {
  assert.deepEqual(ps.parseProfileText(JSON.stringify(node1()), 'legacy', 'a'), node1());
  assert.equal(ps.parseProfileText(ktavProfileText(node1({ id: UUID2, role: 'sc' })), 'ktav', 'a').role, 'sc');
  die1(() => ps.parseProfileText('{bad', 'legacy', 'a'), /Unparseable node.json/);
  die1(() => ps.parseProfileText(JSON.stringify(node1({ id: 'bad' })), 'legacy', 'a'), /Unknown node.json schema/);
  die1(() => ps.parseProfileText('oops [', 'ktav', 'a'), /Invalid Ktav profile/);
  assert.ok(ps.serializeProfileText(node1(), 'legacy').startsWith('{'));
  assert.ok(ps.serializeProfileText(node1(), 'ktav').includes('worker'));
});

test('readProfileFileAt/readProfileAtDirectory: null, present, unsafe, conflict', () => {
  seed7();
  assert.equal(ps.readProfileFileAt('x', { root: A }), null);
  writeCellFile('x', 'agent.ktav', ktavProfileText(node1()));
  assert.equal(ps.readProfileFileAt('x', { root: A }).kind, 'ktav');
  assert.equal(ps.readProfileAtDirectory(join(A, 'x'), 'x').kind, 'ktav');
  mkdirSync(join(A, 'y'), { recursive: true });
  symlinkSync(cellPath('x', 'agent.ktav'), cellPath('y', 'agent.ktav'), 'file');
  die1(() => ps.readProfileAtDirectory(join(A, 'y'), 'y'), /Refused linked or non-file agent.ktav/);
  writeCellFile('c', 'node.json', 'x');
  writeCellFile('c', 'agent.ktav', 'y');
  die1(() => ps.readProfileFileAt('c', { root: A }), /refusing to choose a winner/);
});

test('readPortableIdAt: missing/unsafe/conflict/invalid-id/valid legacy/valid ktav', () => {
  seed7();
  assert.deepEqual(ps.readPortableIdAt('none', { root: A }), { id: null, problem: null, path: null, kind: null });
  assert.throws(() => ps.pathStat('bad\0path'), (error) => error.code !== 'ENOENT'); // non-ENOENT errors propagate, never read as absence
  mkdirSync(cellPath('d', 'agent.ktav'), { recursive: true });
  assert.equal(ps.readPortableIdAt('d', { root: A }).problem, 'unreadable'); // directory leaf
  writeCellFile('c', 'node.json', 'x');
  writeCellFile('c', 'agent.ktav', 'y');
  const conflict = ps.readPortableIdAt('c', { root: A });
  assert.equal(conflict.problem, 'conflict');
  assert.equal(conflict.path, cellPath('c', 'agent.ktav'));
  assert.equal(conflict.kind, 'ktav');
  writeCellFile('bad', 'node.json', JSON.stringify(node1({ id: 'not-a-uuid' })));
  assert.equal(ps.readPortableIdAt('bad', { root: A }).problem, 'unreadable');
  writeCellFile('leg', 'node.json', `${JSON.stringify(node1(), null, 2)}\n`);
  const leg = ps.readPortableIdAt('leg', { root: A });
  assert.equal(leg.id, UUID);
  assert.equal(leg.problem, null);
  writeCellFile('kt', 'agent.ktav', ktavProfileText(node1({ id: UUID2, role: 'sc' })));
  assert.equal(ps.readPortableIdAt('kt', { root: A }).id, UUID2);
  // minimal legacy profile (no role/schema) still yields its id for move identity
  writeCellFile('min', 'node.json', `${JSON.stringify({ schema_version: 1, id: UUID2, state: 'active' }, null, 2)}\n`);
  const min = ps.readPortableIdAt('min', { root: A });
  assert.deepEqual({ id: min.id, problem: min.problem, kind: min.kind }, { id: UUID2, problem: null, kind: 'legacy' });
});

test('profileKindForCreate: empty -> ktav, legacy fence -> legacy, format 7 -> ktav', () => {
  const empty = join(root, 'empty-root');
  mkdirSync(empty, { recursive: true });
  assert.equal(ps.profileKindForCreate(empty), 'ktav');
  const legacyRoot = join(root, 'legacy-root');
  mkdirSync(join(legacyRoot, '_meta'), { recursive: true });
  writeFileSync(join(legacyRoot, '_meta', 'config.json'), JSON.stringify({ format_version: 6 }));
  assert.equal(ps.profileKindForCreate(legacyRoot), 'legacy');
  seed7();
  assert.equal(ps.profileKindForCreate(A), 'ktav');
});

test('profileFor: null paths, state mapping, address mismatch, invalid id, legacy vs current shape', () => {
  const passport = { role: 'worker', state: 'live', node_id: UUID, address: 'w', competencies: ['a'], boundaries: [] };
  assert.equal(ps.profileFor('w', null), null);
  assert.equal(ps.profileFor('w', { role: '  ' }), null);
  assert.equal(ps.profileFor('w', { role: 'x', state: 'zombie' }), null);
  die1(() => ps.profileFor('other', passport), /does not match/);
  die1(() => ps.profileFor('w', { ...passport, node_id: 'bad', id: undefined }), /invalid node.json identity/);
  const retired = ps.profileFor('w', { ...passport, state: 'retired' });
  assert.equal(retired.state, 'retired');
  assert.equal(retired.schema_version, 2);
  const legacyCurrent = ps.profileFor('w', passport, node1());
  assert.deepEqual(legacyCurrent, { schema_version: 1, id: UUID, role: 'worker', state: 'active' });
  const current = ps.profileFor('w', passport, node2());
  assert.deepEqual(current.competencies, ['geo']); // current fields win without usePassportFields
});

test('writeProfileFileAt: no-root die, ktav create, createOnly refusals, lifecycle state update', () => {
  seed7();
  die1(() => ps.writeProfileFileAt('w', livePassport('w'), { root: undefined }), /requires an explicit agents root/);
  const created = ps.writeProfileFileAt('w', livePassport('w'), { root: A });
  assert.equal(created.id, UUID);
  assert.ok(existsSync(cellPath('w', 'agent.ktav')));
  die1(() => ps.writeProfileFileAt('w', livePassport('w'), { root: A, createOnly: true }), /agent.ktav already exists/);
  const retired = ps.writeProfileFileAt('w', livePassport('w', { state: 'retired', restored_portable_state: 'retired' }), { root: A, lifecycle: true });
  assert.equal(retired.state, 'retired');
  assert.ok(readFileSync(cellPath('w', 'agent.ktav'), 'utf8').includes('retired'));
  const same = ps.writeProfileFileAt('w', livePassport('w', { state: 'retired' }), { root: A, lifecycle: true });
  assert.equal(same.state, 'retired'); // no change: existing returned
  // No-op lifecycle write of identical content returns the existing profile.
  const unchanged = ps.writeProfileFileAt('w', livePassport('w', { state: 'retired' }), { root: A });
  assert.equal(unchanged.state, 'retired');
  assert.equal(unchanged.role, 'worker');
});

test('writeProfileFileAt: updateContent rewrite, conflict refusal, unsafe, corrupt existing', () => {
  seed7();
  ps.writeProfileFileAt('u', livePassport('u', { role: 'scout', node_id: UUID2 }), { root: A });
  const updated = ps.writeProfileFileAt('u', livePassport('u', { role: 'scout', node_id: UUID2, competencies: ['x'], boundaries: [] }),
    { root: A, updateContent: true });
  assert.deepEqual(updated.competencies, ['x']);
  assert.ok(readFileSync(cellPath('u', 'agent.ktav'), 'utf8').includes('x'));
  die1(() => ps.writeProfileFileAt('u', livePassport('u', { role: 'other' }), { root: A }), /conflicts with passport/);
  // conflict both files
  writeCellFile('c', 'node.json', 'x');
  writeCellFile('c', 'agent.ktav', 'y');
  die1(() => ps.writeProfileFileAt('c', livePassport('c'), { root: A }), /refusing to choose a winner/);
  // unsafe leaf
  mkdirSync(join(A, 'unsafe'), { recursive: true });
  mkdirSync(cellPath('unsafe', 'agent.ktav'));
  die1(() => ps.writeProfileFileAt('unsafe', livePassport('unsafe'), { root: A }), /Refused linked or non-file/);
  // corrupt existing on update
  writeCellFile('corrupt', 'agent.ktav', 'junk: [');
  die1(() => ps.writeProfileFileAt('corrupt', livePassport('corrupt'), { root: A }), /Invalid Ktav profile/);
  // legacy create path on a legacy-marked root
  const legacyRoot = join(root, 'legacy-create');
  mkdirSync(join(legacyRoot, '_meta'), { recursive: true });
  writeFileSync(join(legacyRoot, '_meta', 'config.json'), '{}');
  const made = ps.writeProfileFileAt('lw', livePassport('lw', { role: 'scout', node_id: UUID2 }), { root: legacyRoot });
  assert.ok(existsSync(join(legacyRoot, 'lw', 'node.json')));
  die1(() => ps.writeProfileFileAt('lw', livePassport('lw', { role: 'scout', node_id: UUID2 }), { root: legacyRoot, createOnly: true }),
    /node.json already exists/);
  assert.equal(made.role, 'scout');
});

test('capture/rollback/remove: capture, prior-same rollback, publishedState unlink, full restore, remove', () => {
  seed7();
  die1(() => ps.captureProfileAt('w', { root: undefined }), /capture requires/);
  assert.deepEqual(ps.captureProfileAt('gone', { root: A }), { exists: false });
  ps.writeProfileFileAt('w', livePassport('w', { role: 'scout', node_id: UUID2 }), { root: A });
  const cap = ps.captureProfileAt('w', { root: A });
  assert.equal(cap.kind, 'ktav');
  assert.deepEqual(ps.rollbackProfileAt('w', cap.profile, cap, cap, { root: A }), true); // prior bytes still published
  // publishedState path with no prior: unlink the published file
  const published = { dev: cap.dev, ino: cap.ino, bytes: cap.bytes };
  assert.deepEqual(ps.rollbackProfileAt('w', cap.profile, { exists: false }, published, { root: A }), true);
  assert.equal(existsSync(cap.path), false);
  // full restore flow: publish NEW bytes by direct write, then restore the prior profile
  ps.writeProfileFileAt('w', livePassport('w', { role: 'scout', node_id: UUID2, state: 'retired', restored_portable_state: 'retired' }), { root: A });
  const cap2 = ps.captureProfileAt('w', { root: A });
  const modified = { ...cap2.profile, role: 'changed' };
  writeFileSync(cap2.path, ps.serializeProfileText(modified, 'ktav'));
  const published2 = ps.captureProfileAt('w', { root: A });
  assert.equal(published2.profile.role, 'changed');
  assert.deepEqual(ps.rollbackProfileAt('w', modified, cap2, published2, { root: A }), true);
  assert.ok(readFileSync(cap2.path, 'utf8').includes('scout'));
  // remove: mismatch false, match true, missing false, conflict die
  assert.equal(ps.removeProfileAt('w', node1({ id: UUID2, role: 'other', state: 'retired' }), { root: A }), false);
  assert.equal(ps.removeProfileAt('w', { ...cap2.profile, role: 'scout' }, { root: A }), true);
  assert.equal(ps.removeProfileAt('w', cap2.profile, { root: A }), false);
  die1(() => ps.removeProfileAt('w', cap2.profile, { root: undefined }), /removal requires/);
  writeCellFile('c', 'node.json', 'x');
  writeCellFile('c', 'agent.ktav', 'y');
  die1(() => ps.captureProfileAt('c', { root: A }), /refusing to choose a winner/);
  die1(() => ps.rollbackProfileAt('c', node1(), { exists: false }, null, { root: A }), /refusing to choose a winner/);
  die1(() => ps.removeProfileAt('c', node1(), { root: A }), /refusing to choose a winner/);
});

// --- meta/local.js direct ---------------------------------------------------------

test('overlayLocalSettings: no section, applied, conflict', () => {
  seed7();
  const meta0 = { address: 'w', role: 'r', model: 'm' };
  assert.equal(metaLocal.overlayLocalSettings('w', meta0), meta0);
  writeFileSync(join(A, '_meta', 'local.ktav'), schema.serializeLocalObject({ w: { model: 'm', limits: { depth_max: 1 } } }));
  const overlaid = metaLocal.overlayLocalSettings('w', { address: 'w', role: 'r' });
  assert.equal(overlaid.model, 'm');
  assert.deepEqual(overlaid.limits, { depth_max: 1 });
  die1(() => metaLocal.overlayLocalSettings('w', { address: 'w', model: 'other' }), /disagree for w on model/);
});

test('preparePassportWrite: passthrough, restored split, unchanged existing, changed existing, proto branch', () => {
  seed7();
  const plain = { address: 'w', role: 'r', state: 'live', model: 'm' };
  assert.deepEqual(metaLocal.preparePassportWrite('w', plain), { passport: plain, section: null, changed: false });
  const restored = { ...plain, restored_from_profile: true, restored_portable_state: 'active', sessions: {} };
  const split = metaLocal.preparePassportWrite('w', restored);
  assert.equal(split.changed, true);
  assert.deepEqual(split.section, { model: 'm', restored_from_profile: true, restored_portable_state: 'active' });
  assert.equal(split.passport.model, undefined);
  // Persist it, then a write of the same content is unchanged (changed false).
  meta.writeMeta('w', restored);
  const stripped = meta.readMeta('w');
  const again = metaLocal.preparePassportWrite('w', stripped);
  assert.equal(again.changed, false);
  assert.equal(again.section, null);
  // Incoming change on top of the existing section merges and reports changed.
  const changed = metaLocal.preparePassportWrite('w', { ...stripped, model: 'other' });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.section, { model: 'other', restored_from_profile: true, restored_portable_state: 'active' });
  // Prototype-restored passport with no own moved fields: incoming null, existing null.
  const proto = Object.assign(Object.create({ restored_from_profile: true }), { sessions: {}, address: 'proto' });
  assert.deepEqual(metaLocal.preparePassportWrite('proto', proto), { passport: proto, section: null, changed: false });
});

// --- meta integration on a format-7 tree -------------------------------------------

test('writeMeta/readMeta split and overlay; duplicate conflict dies; legacy tree does not split', () => {
  seed7();
  const meta1 = {
    address: 'n1', role: 'worker', state: 'live', node_id: UUID, restored_from_profile: true,
    restored_portable_state: 'active', model: 'claude', limits: { depth_max: 2 },
    local_activation: { backend: 'claude', model: 'claude', depth_max: 2, fanout_max: 3, budget_usd: 5 },
    sessions: { main: { id: 's1', backend: 'claude', backendOpts: { timeout: 4 } } },
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, failed_calls: 0 },
  };
  meta.writeMeta('n1', meta1);
  const onDisk = JSON.parse(readFileSync(passportPath('n1'), 'utf8'));
  assert.equal(onDisk.model, undefined); // passport keeps runtime only
  assert.equal(onDisk.restored_from_profile, undefined);
  assert.equal(onDisk.sessions.main.id, 's1');
  assert.equal(onDisk.sessions.main.backend, undefined);
  const localText = readFileSync(join(A, '_meta', 'local.ktav'), 'utf8');
  const section = schema.parseLocalKtav(localText, 'x').n1;
  assert.equal(section.model, 'claude');
  assert.deepEqual(section.limits, { depth_max: 2 });
  assert.deepEqual(section.local_activation, { backend: 'claude', model: 'claude', depth_max: 2, fanout_max: 3, budget_usd: 5 });
  assert.deepEqual(section.sessions.main, { backend: 'claude', backend_opts: { timeout: 4 } });
  const back = meta.readMeta('n1');
  assert.equal(back.model, 'claude');
  assert.deepEqual(back.limits, { depth_max: 2 });
  assert.deepEqual(back.sessions.main.backendOpts, { timeout: 4 });
  // A duplicate in the passport next to the section is refused on read.
  writeFileSync(passportPath('n1'), `${JSON.stringify({ ...onDisk, model: 'other' }, null, 2)}\n`);
  die1(() => meta.readMeta('n1'), /disagree for n1 on model/);
  writeFileSync(passportPath('n1'), `${JSON.stringify(onDisk, null, 2)}\n`);
  // updateMeta: change model + limits + session backend; local updates, passport keeps runtime.
  meta.updateMeta('n1', (m) => {
    m.model = 'next';
    m.limits.depth_max = 4;
    m.sessions.main.backend = 'other';
  });
  const section2 = schema.parseLocalKtav(readFileSync(join(A, '_meta', 'local.ktav'), 'utf8'), 'x').n1;
  assert.equal(section2.model, 'next');
  assert.equal(section2.limits.depth_max, 4);
  assert.deepEqual(section2.sessions.main, { backend: 'other', backend_opts: { timeout: 4 } });
  const disk2 = JSON.parse(readFileSync(passportPath('n1'), 'utf8'));
  assert.equal(disk2.model, undefined);
  assert.equal(disk2.sessions.main.id, 's1');
  // NOTE: the legacy-tree "no split" branch of preparePassportWrite needs a
  // process whose frozen AGENTS_ROOT points at a legacy tree; it is exercised
  // by the legacy-tree suites and cannot be reached from this sandbox.
});

// --- profile-export ----------------------------------------------------------------

test('readPortableNodeProfileFile: null missing, ktav by filename, legacy by filename', () => {
  seed7();
  assert.equal(exp.readPortableNodeProfileFile(cellPath('q', 'agent.ktav'), 'q'), null);
  writeCellFile('q', 'agent.ktav', ktavProfileText(node1()));
  assert.equal(exp.readPortableNodeProfileFile(cellPath('q', 'agent.ktav'), 'q').id, UUID);
  writeCellFile('q2', 'node.json', `${JSON.stringify(node1(), null, 2)}\n`);
  assert.equal(exp.readPortableNodeProfileFile(cellPath('q2', 'node.json'), 'q2').id, UUID);
  assert.equal(exp.readNodeProfile('q', { root: A }).id, UUID);
  assert.equal(exp.readNodeProfile('absent', { root: A }), null);
  die1(() => exp.readNodeProfile('q', {}), /requires an explicit agents root/);
});

test('cmdProfile: dry-run would-create, apply creates agent.ktav, unchanged rows, conflicts', () => {
  seed7();
  writePassport('w', { address: 'w', role: 'worker', state: 'live' });
  mkdirSync(join(A, 'w'), { recursive: true });
  const dry = exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } });
  assert.deepEqual(dry.nodes, [{ address: 'w', status: 'would-create' }]);
  assert.equal(dry.source_format, 7);
  exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A, apply: true, 'confirm-root': A } });
  assert.ok(existsSync(cellPath('w', 'agent.ktav')));
  const after = exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } });
  assert.deepEqual(after.nodes, [{ address: 'w', status: 'unchanged' }]);
  // legacy node.json on a format-7 tree is a valid unchanged row too
  writePassport('lg', { address: 'lg', role: 'worker', state: 'live', node_id: UUID2 });
  writeCellFile('lg', 'node.json', `${JSON.stringify(node1({ id: UUID2, role: 'worker' }), null, 2)}\n`);
  const withLegacy = exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } });
  assert.ok(withLegacy.nodes.some((n) => n.address === 'lg' && n.status === 'unchanged'));
  // both files conflict
  writePassport('c', { address: 'c', role: 'worker', state: 'live' });
  writeCellFile('c', 'node.json', 'x');
  writeCellFile('c', 'agent.ktav', 'y');
  die1(() => exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } }), /refusing to choose a winner/);
  rmSync(join(A, 'c'), { recursive: true, force: true }); rmSync(passportPath('c'), { force: true });
  // symlinked agent.ktav
  writePassport('s', { address: 's', role: 'worker', state: 'live' });
  mkdirSync(join(A, 's'), { recursive: true });
  symlinkSync(cellPath('w', 'agent.ktav'), cellPath('s', 'agent.ktav'), 'file');
  die1(() => exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } }), /Refused linked or non-file agent.ktav/);
  rmSync(join(A, 's'), { recursive: true, force: true }); rmSync(passportPath('s'), { force: true });
  // duplicate id through visitCells: a cell profile with no passport
  const wId = ps.readProfileFileAt('w', { root: A }).profile.id;
  writeCellFile('dup', 'agent.ktav', ktavProfileText(node1({ id: wId })));
  die1(() => exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } }), /Duplicate agent.ktav identity shared by w and dup/);
  rmSync(join(A, 'dup'), { recursive: true, force: true });
  // missing passport role -> owner confirmation
  writePassport('ocr', { address: 'ocr' });
  const ocr = exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A } });
  assert.ok(ocr.nodes.some((n) => n.address === 'ocr' && n.status === 'owner-confirmation-required'));
});

test('cmdProfile refuses agent.ktav on a legacy format 5/6 tree', () => {
  const legacyRoot = join(root, 'legacy-export');
  rmSync(legacyRoot, { recursive: true, force: true });
  mkdirSync(join(legacyRoot, '_meta'), { recursive: true });
  writeFileSync(join(legacyRoot, '_meta', 'config.json'), JSON.stringify({ format_version: 6 }, null, 2));
  mkdirSync(join(legacyRoot, '_meta', 'w'), { recursive: true });
  writeFileSync(join(legacyRoot, '_meta', 'w', 'passport.json'), `${JSON.stringify({ address: 'w', role: 'worker', state: 'live', node_id: UUID }, null, 2)}\n`);
  mkdirSync(join(legacyRoot, 'w'), { recursive: true });
  writeFileSync(join(legacyRoot, 'w', 'agent.ktav'), ktavProfileText(node1()));
  die1(() => exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': legacyRoot } }), /not supported on a legacy format 6 tree/);
  rmSync(join(A, 'ocr'), { recursive: true, force: true });
});
// --- profile-restore + configure + update ------------------------------------------

function seedRestorable(profile, addr = 'one') {
  seed7();
  writeCellFile(addr, 'agent.ktav', ktavProfileText(profile));
  return addr;
}

test('profile restore --apply restores an agent.ktav profile on a format-7 tree', () => {
  const addr = seedRestorable(node2({ role: 'scout', state: 'active' }));
  const plan = restore.cmdProfileRestore({ 'agents-root': A }, () => {});
  assert.equal(plan.dry_run, true);
  assert.equal(plan.nodes[0].status, 'would-restore-active');
  const applied = restore.cmdProfileRestore({ 'agents-root': A, apply: true, 'confirm-root': A }, () => {});
  assert.equal(applied.nodes[0].status, 'restored-active');
  const passport = JSON.parse(readFileSync(passportPath(addr), 'utf8'));
  assert.equal(passport.restored_from_profile, true);
  assert.equal(passport.node_id, UUID2);
  assert.equal(passport.role, 'scout');
  assert.deepEqual(passport.competencies, ['geo']);
  assert.equal(passport.local_activation, undefined);
});

test('profile restore refusals: both files, stray root agent.ktav, service _meta agent.ktav, symlink leaf', () => {
  seedRestorable(node1());
  writeCellFile('one', 'node.json', 'x');
  die1(() => restore.cmdProfileRestore({ 'agents-root': A }, () => {}), /Both node.json and agent.ktav exist at one/);
  seedRestorable(node1());
  writeFileSync(join(A, 'agent.ktav'), ktavProfileText(node1())); // stray root-level profile
  die1(() => restore.cmdProfileRestore({ 'agents-root': A }, () => {}), /must be inside a cell directory/);
  seedRestorable(node1());
  mkdirSync(join(A, '_meta', 'svc'), { recursive: true });
  writeFileSync(join(A, '_meta', 'svc', 'agent.ktav'), 'x');
  die1(() => restore.cmdProfileRestore({ 'agents-root': A }, () => {}), /service storage/);
  rmSync(join(A, '_meta', 'svc'), { recursive: true, force: true });
  seedRestorable(node1());
  mkdirSync(join(A, 'two'), { recursive: true });
  symlinkSync(cellPath('one', 'agent.ktav'), cellPath('two', 'agent.ktav'), 'file');
  die1(() => restore.cmdProfileRestore({ 'agents-root': A }, () => {}), /Refused linked or non-file agent.ktav/);
});

test('profile configure splits local_activation into local.ktav; profile update edits portable fields only', () => {
  const addr = seedRestorable(node2({ role: 'scout', state: 'active', competencies: ['geo'], boundaries: ['no git'] }));
  restore.cmdProfileRestore({ 'agents-root': A, apply: true, 'confirm-root': A }, () => {});
  // Configure exactly like cmdProfileConfigure's updateMeta mutation (its argv
  // parsing is frozen at process start; the split itself lives in writeMeta).
  meta.updateMeta(addr, (m) => {
    m.model = 'claude-haiku';
    m.effort = 'low';
    m.local_activation = { backend: 'claude', model: 'claude-haiku', depth_max: 2, fanout_max: 3, budget_usd: 1 };
    m.limits = { depth_max: 2, fanout_max: 3, budget_usd: 1 };
  });
  const section = schema.parseLocalKtav(readFileSync(join(A, '_meta', 'local.ktav'), 'utf8'), 'x')[addr];
  assert.deepEqual(section.local_activation, { backend: 'claude', model: 'claude-haiku', depth_max: 2, fanout_max: 3, budget_usd: 1 });
  assert.equal(section.model, 'claude-haiku');
  const passport = JSON.parse(readFileSync(passportPath(addr), 'utf8'));
  assert.equal(passport.local_activation, undefined);
  assert.equal(passport.role, 'scout'); // identity/role preserved
  assert.equal(passport.node_id, UUID2);
  // profile update: competencies change only portable fields; kind stays agent.ktav
  const result = updateMod.cmdProfileUpdate({
    parsedArgs: { _: ['update', addr], competencies: 'mapping; geo', boundaries: 'no git' },
    output: () => {},
    root: A,
    update: exp.writeNodeProfile,
  });
  assert.equal(result.status, 'updated');
  const ktavProfile = exp.readPortableNodeProfileFile(cellPath(addr, 'agent.ktav'), addr);
  assert.deepEqual(ktavProfile.competencies, ['mapping', 'geo']);
  assert.ok(existsSync(cellPath(addr, 'agent.ktav'))); // kind preserved
  assert.ok(!existsSync(cellPath(addr, 'node.json')));
  const passport2 = JSON.parse(readFileSync(passportPath(addr), 'utf8'));
  assert.deepEqual(passport2.competencies, ['mapping', 'geo']);
  assert.equal(passport2.node_id.toLowerCase(), UUID2);
});

test('acceptance: export --apply then restore on a clean clone rebuilds passports without local fields', () => {
  seed7();
  const passport = basePassportFor('flow', node1({ role: 'worker' }));
  passport.state = 'live';
  delete passport.node_id; // a passport id without a profile is refused by export fail-closed
  mkdirSync(join(A, 'flow'), { recursive: true }); writePassport('flow', passport);
  exp.cmdProfile({ parsedArgs: { _: ['export'], 'agents-root': A, apply: true, 'confirm-root': A } });
  assert.ok(existsSync(cellPath('flow', 'agent.ktav')));
  const exported = readFileSync(cellPath('flow', 'agent.ktav'), 'utf8');
  assert.ok(!exported.includes('limits')); // no local/private fields in the portable profile
  // clean clone: keep tracked files (config.ktav, fence, agent.ktav), drop _meta
  const clone = join(root, 'clone-root');
  rmSync(clone, { recursive: true, force: true });
  mkdirSync(join(clone, '_meta'), { recursive: true });
  writeFileSync(join(clone, 'config.ktav'), readFileSync(join(A, 'config.ktav')));
  writeFileSync(join(clone, '_meta', 'config.json'), readFileSync(join(A, '_meta', 'config.json')));
  mkdirSync(join(clone, 'flow'), { recursive: true });
  writeFileSync(join(clone, 'flow', 'agent.ktav'), exported);
  const rebuilt = restore.cmdProfileRestore({ 'agents-root': clone, apply: true, 'confirm-root': clone }, () => {});
  assert.equal(rebuilt.nodes[0].status, 'restored-active');
  const clonePassport = JSON.parse(readFileSync(join(clone, '_meta', 'flow', 'passport.json'), 'utf8'));
  assert.equal(clonePassport.node_id, ps.readProfileFileAt('flow', { root: A }).profile.id);
  assert.equal(clonePassport.model, null);
  assert.equal(clonePassport.local_activation, undefined);
});
