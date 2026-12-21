// Unit tests for the reversible profile migration runner: record parsing and
// pending state, preview (fresh/resume/complete/busy), fresh apply, crash
// resume via the profileMigrationDeps seams, touched-state and final-state
// refusals, and rollback (fresh, resumed, refused, verified) end to end.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, writeKtavTreeConfig } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-profile-apply-');
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let mig, schema;
before(async () => {
  mig = await import('../../../../../../skills/agent-new/assets/lib/work/profiles/profile-migrate.js');
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  // deterministic: the sandbox is not (and must not be treated as) a git repo
  mig.profileMigrationDeps.isProjectGitRepo = () => false;
  RECORD = mig.PROFILE_MIGRATION_RECORD_PATH;
  SNAPSHOT = mig.PROFILE_MIGRATION_SNAPSHOT_PATH;
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const A = join(root, '.agents');
const LK = join(A, '_meta', 'local.ktav');
const MDIR = join(A, '_meta', 'settings-migration');
let RECORD, SNAPSHOT; // set after the module import (paths come from profile-migrate.js)
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const reset = () => rmSync(A, { recursive: true, force: true });
const seed7 = (local = {}) => { reset(); writeKtavTreeConfig(A, { portable: {}, local }); };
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
const node1 = () => ({ schema_version: 1, id: UUID, role: 'worker', state: 'active' });
const SETTINGS_PASSPORT = (model = 'gpt-x') => ({
  address: 'w', children: [], model,
  limits: { depth_max: 1 }, policy: { initiative: 'free' },
  sessions: { main: { id: 's1', state: 'active', history: [], backend: 'claude', backendOpts: { timeout: 5 } } },
});
const record = () => JSON.parse(readFileSync(RECORD, 'utf8'));
const writeRecord = (value) => { mkdirSync(MDIR, { recursive: true }); writeFileSync(RECORD, JSON.stringify(value, null, 2) + '\n'); };
const HASH = (c) => (c === 'a' ? 'a'.repeat(64) : 'b'.repeat(64));
const phaseOf = (p) => (p ? p.phase : null);

// deps injection helpers; every injection registers its own restore
const restoreFns = [];
const restoreAll = () => { while (restoreFns.length) restoreFns.pop()(); };
const saveWrite = () => mig.profileMigrationDeps.writeText;
const saveRemove = () => mig.profileMigrationDeps.removeFile;
function crashOn(match) {
  const real = saveWrite();
  mig.profileMigrationDeps.writeText = (p, t, o) => {
    if (typeof match === 'function' ? match(p, t) : String(p).includes(match)) throw new Error('injected');
    return real(p, t, o);
  };
  restoreFns.push(() => { mig.profileMigrationDeps.writeText = real; });
}
function noopWrite(path) {
  const real = saveWrite();
  mig.profileMigrationDeps.writeText = (p, t, o) => (String(p) === path ? undefined : real(p, t, o));
  restoreFns.push(() => { mig.profileMigrationDeps.writeText = real; });
}
function noopRemove(path) {
  const real = saveRemove();
  mig.profileMigrationDeps.removeFile = (p, w) => (String(p) === path ? undefined : real(p, w));
  restoreFns.push(() => { mig.profileMigrationDeps.removeFile = real; });
}

// --- record --------------------------------------------------------------------

test('readProfileMigrationRecord: absent, corrupt, invalid shapes, valid; has/pending across phases', () => {
  reset();
  assert.equal(mig.readProfileMigrationRecord(), null);
  assert.equal(mig.hasProfileMigrationRecord(), false);
  assert.equal(mig.profileMigrationPending(), false);
  mkdirSync(MDIR, { recursive: true });
  writeFileSync(RECORD, '{nope');
  die1(() => mig.readProfileMigrationRecord(), /corrupt and cannot be parsed/);
  writeFileSync(RECORD, 'null');
  die1(() => mig.readProfileMigrationRecord(), /invalid shape/);
  const valid = { version: 1, phase: 'in_progress', snapshot_sha256: HASH('a'), plan_sha256: HASH('b') };
  for (const broken of [
    { ...valid, version: 2 }, { ...valid, phase: 'exploded' },
    { ...valid, snapshot_sha256: 'nothex' }, { ...valid, plan_sha256: 7 },
    { ...valid, plan_sha256: undefined }, { ...valid, snapshot_sha256: null },
  ]) {
    writeRecord(broken);
    die1(() => mig.readProfileMigrationRecord(), /invalid shape/);
  }
  writeRecord(valid);
  assert.deepEqual(mig.readProfileMigrationRecord(), valid);
  assert.equal(mig.hasProfileMigrationRecord(), true);
  assert.equal(mig.profileMigrationPending(), true);
  for (const phase of ['complete', 'rolled_back']) {
    writeRecord({ ...valid, phase });
    assert.equal(mig.profileMigrationPending(), false);
  }
  writeRecord({ ...valid, phase: 'rolling_back' });
  assert.equal(mig.profileMigrationPending(), true);
  writeFileSync(RECORD, '{nope');
  die1(() => mig.profileMigrationPending(), /corrupt and cannot be parsed/);
  rmSync(RECORD, { force: true });
});

// --- preview -------------------------------------------------------------------

test('previewProfileMigration: fresh needed/clean, resume, complete, and every refusal path', () => {
  reset();
  die1(() => mig.previewProfileMigration(), /requires a format-7 Ktav tree/);
  seed7();
  assert.deepEqual(mig.previewProfileMigration(), { needed: false });
  writeNode('w', node1());
  const fresh = mig.previewProfileMigration();
  assert.equal(fresh.needed, true);
  assert.equal(fresh.resume, false);
  assert.deepEqual(fresh.addresses, ['w']);
  // in_progress: verified snapshot + untouched files resume
  seed7();
  writeNode('w', node1());
  crashOn(agentPath('w'));
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  assert.equal(phaseOf(record()), 'in_progress');
  const resume = mig.previewProfileMigration();
  assert.deepEqual([resume.needed, resume.resume, resume.pending], [true, true, true]);
  assert.deepEqual(resume.addresses, ['w']);
  // tampered snapshot
  writeFileSync(SNAPSHOT, readFileSync(SNAPSHOT, 'utf8') + ' ');
  die1(() => mig.previewProfileMigration(), /snapshot no longer matches the record/);
  // missing snapshot
  rmSync(SNAPSHOT, { force: true });
  die1(() => mig.previewProfileMigration(), /snapshot .* is missing/);
  // plan hash in the record no longer matches the recomputed plan
  seed7();
  writeNode('w', node1());
  crashOn(agentPath('w'));
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  writeRecord({ ...record(), plan_sha256: HASH('a') });
  die1(() => mig.previewProfileMigration(), /recorded profile migration plan no longer matches the snapshot/);
  // complete record (on a clean post-migration tree: no fresh profile work)
  seed7();
  writeRecord({ version: 1, phase: 'complete', snapshot_sha256: HASH('a'), plan_sha256: HASH('b') });
  assert.deepEqual(mig.previewProfileMigration(), { needed: false, complete: true });
  // rolling_back record is busy for preview and for apply
  writeRecord({ ...record(), phase: 'rolling_back' });
  die1(() => mig.previewProfileMigration(), /rollback is in progress; run "migrate --rollback" to finish it first/);
  die1(() => mig.applyProfileMigration(), /rollback is in progress; run "migrate --rollback" to finish it;/);
});

// --- fresh apply -----------------------------------------------------------------

test('fresh apply converts node.json + passport settings + local.ktav, is idempotent, preserves tree keys', () => {
  seed7({ depth_max: 2, prompt_retention: 'off' });
  writeNode('w', { schema_version: 2, id: UUID, role: 'worker', state: 'active', competencies: ['c'], boundaries: [] });
  writeNode('plain', node1());
  writePassport('w', SETTINGS_PASSPORT());
  const result = mig.applyProfileMigration();
  assert.deepEqual(result, { migrated: true, resumed: false });
  assert.equal(phaseOf(record()), 'complete');
  assert.equal(existsSync(SNAPSHOT), true);
  assert.equal(existsSync(nodePath('w')), false);
  assert.equal(existsSync(nodePath('plain')), false);
  assert.equal(existsSync(agentPath('w')), true);
  assert.equal(existsSync(agentPath('plain')), true);
  const stripped = JSON.parse(readFileSync(passportPath('w'), 'utf8'));
  assert.equal(stripped.model, undefined);
  assert.deepEqual(stripped.sessions.main, { id: 's1', state: 'active', history: [] });
  const local = schema.parseLocalKtav(readFileSync(LK, 'utf8'), 'test');
  assert.equal(local.depth_max, 2);
  assert.equal(local.prompt_retention, 'off');
  assert.equal(local.w.model, 'gpt-x');
  assert.deepEqual(local.w.limits, { depth_max: 1 });
  assert.deepEqual(local.w.sessions.main.backend_opts, { timeout: 5 });
  assert.deepEqual(mig.applyProfileMigration(), { migrated: false, already: true });
  assert.deepEqual(mig.previewProfileMigration(), { needed: false, complete: true });
  // a clean format-7 tree needs nothing at all
  seed7();
  assert.deepEqual(mig.applyProfileMigration(), { migrated: false, needed: false });
});

test('passport-only migration creates local.ktav; node-only migration leaves it absent', () => {
  seed7();
  writePassport('po', { model: 'm', sessions: { main: { id: 's', state: 'active', backend: 'b', backendOpts: {} } } });
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: false });
  assert.equal(existsSync(LK), true);
  assert.deepEqual(JSON.parse(readFileSync(passportPath('po'), 'utf8')), { sessions: { main: { id: 's', state: 'active' } } });
  const localText = readFileSync(LK, 'utf8');
  seed7();
  writeNode('no', node1());
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: false });
  assert.equal(existsSync(LK), false); // plannedLocalText === originalLocalText: no local write
  assert.equal(existsSync(agentPath('no')), true);
  assert.equal(localText.length > 0, true);
});

// --- resume after a crash --------------------------------------------------------

test('a crash at each write stage leaves an in_progress record that resumes to completion', () => {
  for (const stage of [LK, agentPath('w'), passportPath('w'), 'complete-record']) {
    seed7({ depth_max: 2 });
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    const originalNode = readFileSync(nodePath('w'), 'utf8');
    if (stage === 'complete-record') crashOn((p, t) => p === RECORD && String(t).includes('"complete"'));
    else crashOn(stage);
    assert.throws(() => mig.applyProfileMigration(), /injected/);
    restoreAll();
    assert.equal(phaseOf(record()), 'in_progress');
    const done = mig.applyProfileMigration();
    assert.deepEqual([done.migrated, done.resumed], [true, true]);
    assert.equal(phaseOf(record()), 'complete');
    assert.equal(existsSync(nodePath('w')), false);
    assert.equal(existsSync(agentPath('w')), true);
    assert.equal(schema.parseLocalKtav(readFileSync(LK, 'utf8'), 't').w.model, 'gpt-x');
    // rollback for the next iteration would be redundant; just reseed
    assert.equal(originalNode.length > 0, true);
  }
});

test('resume refuses foreign content on each touched file (local, agent, passport, node)', () => {
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  const originalPassport = readFileSync(passportPath('w'), 'utf8');
  const originalLocal = readFileSync(LK, 'utf8');
  crashOn(LK);
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  // foreign local.ktav
  writeFileSync(LK, 'depth_max: 9\n');
  die1(() => mig.applyProfileMigration(), /local\.ktav changed during an interrupted profile migration/);
  writeFileSync(LK, originalLocal); // back to the original state (allowed)
  // foreign agent.ktav
  writeFileSync(agentPath('w'), 'zzz: 1\n');
  die1(() => mig.applyProfileMigration(), /agent\.ktav at w holds foreign content/);
  rmSync(agentPath('w'), { force: true });
  // foreign passport
  writeFileSync(passportPath('w'), '{"zz":1}');
  die1(() => mig.applyProfileMigration(), /passport\.json at w holds foreign content/);
  writeFileSync(passportPath('w'), originalPassport);
  // foreign node.json
  writeFileSync(nodePath('w'), '{"zz":1}');
  die1(() => mig.applyProfileMigration(), /node\.json at w holds foreign content/);
  writeFileSync(nodePath('w'), JSON.stringify(node1(), null, 2) + '\n');
  // original states allowed: resume completes
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: true });
});

test('verifyFinalState failures leave the record in progress: local, agent, passport, node removal', () => {
  // local write silently no-ops
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  const originalLocal = readFileSync(LK, 'utf8');
  crashOn(LK);
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  noopWrite(LK);
  die1(() => mig.applyProfileMigration(), /local\.ktav does not read back as the migrated plan/);
  restoreAll();
  writeFileSync(LK, originalLocal);
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: true });

  // agent write silently no-ops
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  crashOn(agentPath('w'));
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  noopWrite(agentPath('w'));
  die1(() => mig.applyProfileMigration(), /agent\.ktav at w does not read back as the migrated plan/);
  restoreAll();
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: true });

  // passport write silently no-ops (passport-only migration: no node.json
  // exists, so the passport mismatch is the first verification to fail)
  seed7();
  writePassport('po', { model: 'm', sessions: { main: { id: 's', state: 'active', backend: 'b', backendOpts: {} } } });
  const originalPassportPo = readFileSync(passportPath('po'), 'utf8');
  crashOn(passportPath('po'));
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  noopWrite(passportPath('po'));
  die1(() => mig.applyProfileMigration(), /passport\.json at po does not read back as the migrated plan/);
  restoreAll();
  assert.equal(readFileSync(passportPath('po'), 'utf8'), originalPassportPo);
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: true });

  // node removal silently no-ops
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  crashOn(passportPath('w'));
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  noopRemove(nodePath('w'));
  die1(() => mig.applyProfileMigration(), /node\.json at w still exists after the migration/);
  restoreAll();
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: true });
  assert.equal(lstatSync(nodePath('w'), { throwIfNoEntry: false }) ?? null, null);
});

// --- rollback --------------------------------------------------------------------

test('rollback: no record refuses; a completed migration restores exact original bytes; idempotent', () => {
  reset();
  die1(() => mig.rollbackProfileMigration(), /no profile migration record exists to roll back/);
  seed7({ depth_max: 2, hand_worker: 'hw' });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT('original-model'));
  const originalNode = readFileSync(nodePath('w'), 'utf8');
  const originalPassport = readFileSync(passportPath('w'), 'utf8');
  const originalLocal = readFileSync(LK, 'utf8');
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: false });
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(readFileSync(nodePath('w'), 'utf8'), originalNode);
  assert.equal(readFileSync(passportPath('w'), 'utf8'), originalPassport);
  assert.equal(readFileSync(LK, 'utf8'), originalLocal);
  assert.equal(existsSync(agentPath('w')), false);
  assert.equal(phaseOf(record()), 'rolled_back');
  assert.deepEqual(mig.previewProfileMigration(), { needed: true, resume: false, addresses: ['w'] });
  assert.deepEqual(mig.rollbackProfileMigration(), { already: true, rolled_back: true });
});

test('rollback restores a passport-only migration and removes the created local.ktav', () => {
  seed7();
  writePassport('po', { model: 'm', sessions: { main: { id: 's', state: 'active', backend: 'b', backendOpts: {} } } });
  const originalPassport = readFileSync(passportPath('po'), 'utf8');
  mig.applyProfileMigration();
  assert.equal(existsSync(LK), true);
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(existsSync(LK), false); // originalLocalText null -> local.ktav removed
  assert.equal(readFileSync(passportPath('po'), 'utf8'), originalPassport);
  assert.equal(existsSync(agentPath('po')), false);
  // node-only migration restores node.json bytes with no passport touched
  seed7();
  writeNode('no', node1());
  const originalNode = readFileSync(nodePath('no'), 'utf8');
  mig.applyProfileMigration();
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(readFileSync(nodePath('no'), 'utf8'), originalNode);
  assert.equal(existsSync(passportPath('no')), false);
});

test('rollback refuses newer changes on each file and leaves the complete record untouched', () => {
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  mig.applyProfileMigration();
  const plannedAgent = readFileSync(agentPath('w'), 'utf8');
  const plannedPassport = readFileSync(passportPath('w'), 'utf8');
  const plannedLocal = readFileSync(LK, 'utf8');
  writeFileSync(LK, 'depth_max: 9\n');
  die1(() => mig.rollbackProfileMigration(), /local\.ktav no longer matches the migration plan/);
  writeFileSync(LK, plannedLocal);
  writeFileSync(agentPath('w'), 'zzz\n');
  die1(() => mig.rollbackProfileMigration(), /agent\.ktav at w no longer matches the migration plan/);
  writeFileSync(agentPath('w'), plannedAgent);
  writeNode('w', node1());
  die1(() => mig.rollbackProfileMigration(), /node\.json at w reappeared/);
  rmSync(nodePath('w'), { force: true });
  writeFileSync(passportPath('w'), '{"zz":1}');
  die1(() => mig.rollbackProfileMigration(), /passport\.json at w no longer matches the migration plan/);
  writeFileSync(passportPath('w'), plannedPassport);
  assert.equal(phaseOf(record()), 'complete'); // refusals never touched the record
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.deepEqual(schema.parseLocalKtav(readFileSync(LK, 'utf8'), 't'), { depth_max: 2 });
});

test('an in_progress migration can roll back; a rolling_back record resumes to rolled_back', () => {
  // crash before the complete record: everything applied, record in_progress
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  const originalNode = readFileSync(nodePath('w'), 'utf8');
  crashOn((p, t) => p === RECORD && String(t).includes('"complete"'));
  assert.throws(() => mig.applyProfileMigration(), /injected/);
  restoreAll();
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(readFileSync(nodePath('w'), 'utf8'), originalNode);
  assert.equal(phaseOf(record()), 'rolled_back');
  // crash during restore: rolling_back record persists, retry finishes it
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  mig.applyProfileMigration();
  crashOn(passportPath('w'));
  assert.throws(() => mig.rollbackProfileMigration(), /injected/);
  restoreAll();
  assert.equal(phaseOf(record()), 'rolling_back');
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(phaseOf(record()), 'rolled_back');
  assert.equal(existsSync(agentPath('w')), false);
  assert.equal(JSON.parse(readFileSync(passportPath('w'), 'utf8')).model, 'gpt-x');
});

test('verifyRestoredState failures keep the rolling_back record and a retry finishes', () => {
  const setup = () => {
    seed7({ depth_max: 2 });
    writeNode('w', node1());
    writePassport('w', SETTINGS_PASSPORT());
    mig.applyProfileMigration();
  };
  // local restore no-ops
  setup();
  noopWrite(LK);
  die1(() => mig.rollbackProfileMigration(), /local\.ktav could not be restored byte-for-byte/);
  restoreAll();
  assert.equal(phaseOf(record()), 'rolling_back');
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  // node restore no-ops
  setup();
  noopWrite(nodePath('w'));
  die1(() => mig.rollbackProfileMigration(), /node\.json at w could not be restored byte-for-byte/);
  restoreAll();
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  // passport restore no-ops
  setup();
  noopWrite(passportPath('w'));
  die1(() => mig.rollbackProfileMigration(), /passport\.json at w could not be restored byte-for-byte/);
  restoreAll();
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  // agent removal no-ops
  setup();
  noopRemove(agentPath('w'));
  die1(() => mig.rollbackProfileMigration(), /agent\.ktav at w could not be removed during the restore/);
  restoreAll();
  assert.equal(phaseOf(record()), 'rolling_back');
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(existsSync(agentPath('w')), false);
});

test('a completed record refuses fresh profile work (new node.json, passport local fields) and recovers via rollback', () => {
  // new legacy node.json at a new address after a completed migration
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: false });
  writeNode('new', node1());
  const newNode = readFileSync(nodePath('new'), 'utf8');
  die1(() => mig.previewProfileMigration(), /completed profile migration record exists, but new legacy profiles/);
  die1(() => mig.applyProfileMigration(), /completed profile migration record exists, but new legacy profiles/);
  assert.equal(phaseOf(record()), 'complete');
  assert.equal(readFileSync(nodePath('new'), 'utf8'), newNode);
  assert.equal(existsSync(agentPath('new')), false);
  // recovery: the new address is outside the old plan, so rollback succeeds
  assert.deepEqual(mig.rollbackProfileMigration(), { rolled_back: true });
  assert.equal(phaseOf(record()), 'rolled_back');
  assert.equal(existsSync(nodePath('new')), true);
  const done = mig.applyProfileMigration();
  assert.deepEqual(done, { migrated: true, resumed: false });
  assert.equal(existsSync(agentPath('new')), true);
  assert.equal(existsSync(nodePath('new')), false);
  // a moved local field rewritten back into a passport after completion
  // (same value as the migrated local.ktav section, so the fresh plan
  // sees real profile work, not an internal local/passport disagreement)
  seed7({ depth_max: 2 });
  writeNode('w', node1());
  writePassport('w', SETTINGS_PASSPORT());
  assert.deepEqual(mig.applyProfileMigration(), { migrated: true, resumed: false });
  const stripped = JSON.parse(readFileSync(passportPath('w'), 'utf8'));
  writeFileSync(passportPath('w'), JSON.stringify({ ...stripped, model: 'gpt-x' }, null, 2) + '\n');
  die1(() => mig.previewProfileMigration(), /completed profile migration record exists, but new legacy profiles/);
  die1(() => mig.applyProfileMigration(), /completed profile migration record exists, but new legacy profiles/);
  assert.equal(phaseOf(record()), 'complete');
  assert.equal(JSON.parse(readFileSync(passportPath('w'), 'utf8')).model, 'gpt-x');
});
