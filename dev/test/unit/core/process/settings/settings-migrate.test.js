// Unit tests for the reversible settings migration: preview, apply (fresh +
// resumed from an interrupted record), rollback and the migration record.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';
import { sha256 } from '../../../../../../skills/agent-new/assets/settings/files.js';

const root = sandbox('agent-tree-ktav-migrate-');
// projectDir = root (via --cwd), AGENTS_ROOT = root/.agents: set BEFORE the
// dynamic imports below, which freeze paths.js constants for this process.
process.argv = [process.execPath, 'unit', 'status', '--cwd', root, '--agents-root', join(root, '.agents')];

let migrate, store, schema, fence;
before(async () => {
  schema = await import('../../../../../../skills/agent-new/assets/settings/schema.js');
  fence = await import('../../../../../../skills/agent-new/assets/settings/fence.js');
  store = await import('../../../../../../skills/agent-new/assets/settings/store.js');
  migrate = await import('../../../../../../skills/agent-new/assets/settings/migrate.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const A = join(root, '.agents');
const CK = join(A, 'config.ktav');
const LK = join(A, '_meta', 'local.ktav');
const FENCE = join(A, '_meta', 'config.json');
const MDIR = join(A, '_meta', 'settings-migration');
const RECORD = join(MDIR, 'record.json');
const SNAPSHOT = join(MDIR, 'original-config.json');
const reset = () => {
  rmSync(A, { recursive: true, force: true });
  rmSync(CK, { force: true });
};
const restoreDeps = (saved) => { for (const [k, v] of Object.entries(saved)) migrate.settingsMigrationDeps[k] = v; };
const saveDeps = (...keys) => { const saved = {}; for (const k of keys) saved[k] = migrate.settingsMigrationDeps[k]; return saved; };
const LEGACY = { depth_max: 2, prompt_retention: 'off', policy: { agent_push: 'allow' } };
const seedLegacy = (cfg = LEGACY) => {
  reset();
  mkdirSync(join(A, '_meta'), { recursive: true });
  writeFileSync(FENCE, JSON.stringify(cfg, null, 2) + '\n');
  return JSON.stringify(cfg, null, 2) + '\n';
};
const record = () => JSON.parse(readFileSync(RECORD, 'utf8'));
const writeRecord = (value) => { mkdirSync(MDIR, { recursive: true }); writeFileSync(RECORD, JSON.stringify(value, null, 2) + '\n'); };

// --- record / preview ---------------------------------------------------------

test('readMigrationRecord returns null when absent and refuses corrupt or malformed records', () => {
  reset();
  assert.equal(migrate.readMigrationRecord(), null);
  mkdirSync(MDIR, { recursive: true });
  writeFileSync(RECORD, '{nope');
  die1(() => migrate.readMigrationRecord(), /corrupt and cannot be parsed/);
  const valid = {
    version: 1, phase: 'in_progress', from_format: 6, original_present: false,
    original_sha256: null, config_sha256: '0'.repeat(64), local_sha256: null,
    fence_sha256: '0'.repeat(64), legacy_effective: {}, effective: {},
  };
  writeRecord(valid);
  assert.deepEqual(migrate.readMigrationRecord(), valid);
  writeRecord({ ...valid, phase: 'exploded' });
  die1(() => migrate.readMigrationRecord(), /invalid shape/);
  writeRecord({ ...valid, version: 2 });
  die1(() => migrate.readMigrationRecord(), /invalid shape/);
  writeRecord({ ...valid, config_sha256: 'nothex' });
  die1(() => migrate.readMigrationRecord(), /invalid shape/);
});

test('previewSettingsMigration plans a fresh migration read-only and refuses bad inputs', () => {
  const originalText = seedLegacy();
  const beforeBytes = readFileSync(FENCE);
  const preview = migrate.previewSettingsMigration();
  assert.equal(preview.needed, true);
  assert.equal(preview.resume, false);
  assert.equal(preview.originalPresent, true);
  assert.equal(preview.from_format, 0);
  assert.equal(preview.originalHash, sha256(originalText));
  assert.equal(preview.originalText, originalText);
  assert.equal(preview.localHash !== null, true);
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(RECORD), false);
  assert.equal(readFileSync(FENCE).equals(beforeBytes), true);
  // unknown field refused
  die1(() => { seedLegacy({ ...LEGACY, sessions: 1 }); migrate.previewSettingsMigration(); }, /unsupported field\(s\) sessions/);
  // corrupt / non-object legacy file
  writeFileSync(FENCE, '{bad');
  die1(() => migrate.previewSettingsMigration(), /corrupt and cannot be parsed/);
  writeFileSync(FENCE, '[1]');
  die1(() => migrate.previewSettingsMigration(), /not a JSON object/);
  // mixed layout
  seedLegacy();
  writeFileSync(CK, 'format_version: 7\n');
  writeFileSync(FENCE, fence.fenceText(7));
  die1(() => migrate.previewSettingsMigration(), /both legacy config\.json and Ktav settings files/);
  // invalid legacy values
  die1(() => { seedLegacy({ prompt_retention: 'maybe' }); migrate.previewSettingsMigration(); }, /invalid prompt_retention/);
  die1(() => { seedLegacy({ policy: { bogus: 1 } }); migrate.previewSettingsMigration(); }, /Unknown policy key/);
  // absent legacy config
  reset();
  const empty = migrate.previewSettingsMigration();
  assert.equal(empty.originalPresent, false);
  assert.equal(empty.originalText, null);
  assert.equal(empty.localHash, null);
  assert.deepEqual(empty.stored, {});
});

test('previewSettingsMigration: complete record with a format-7 tree; resume with a verified snapshot', () => {
  reset();
  seedLegacy();
  migrate.applySettingsMigration();
  assert.deepEqual(migrate.previewSettingsMigration(), { needed: false, complete: true });
  // complete record but broken tree
  rmSync(CK, { force: true });
  rmSync(LK, { force: true });
  die1(() => migrate.previewSettingsMigration(), /record says complete but the tree is not a format 7/);
  // in_progress record resumes
  reset();
  const originalText = seedLegacy();
  const saved = saveDeps('writeConfigKtav');
  migrate.settingsMigrationDeps.writeConfigKtav = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* stopped after the record write */ } finally { restoreDeps(saved); }
  assert.equal(record().phase, 'in_progress');
  const preview = migrate.previewSettingsMigration();
  assert.equal(preview.resume, true);
  assert.equal(preview.originalPresent, true);
  assert.equal(preview.originalText, undefined); // resume derives from the snapshot, not the live file
  assert.equal(readFileSync(SNAPSHOT, 'utf8'), originalText);
  // tampered snapshot content
  writeFileSync(SNAPSHOT, `${readFileSync(SNAPSHOT, 'utf8')} `);
  die1(() => migrate.previewSettingsMigration(), /snapshot no longer matches the record/);
  // snapshot missing
  rmSync(SNAPSHOT, { force: true });
  die1(() => migrate.previewSettingsMigration(), /snapshot .* is missing/);
  // record hashes no longer matching the recomputed plan
  reset();
  seedLegacy();
  const saved2 = saveDeps('writeConfigKtav');
  migrate.settingsMigrationDeps.writeConfigKtav = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved2); }
  const tampered = record();
  tampered.config_sha256 = 'f'.repeat(64);
  writeRecord(tampered);
  die1(() => migrate.previewSettingsMigration(), /recorded migration plan no longer matches the snapshot/);
  // a resume whose config.ktav write silently no-ops refuses the post-write
  // hash check before touching local.ktav, and leaves the record in progress
  reset();
  seedLegacy({ depth_max: 2 });
  const saved3 = saveDeps('writeConfigKtav');
  try {
    migrate.settingsMigrationDeps.writeConfigKtav = () => { throw new Error('injected'); };
    try { migrate.applySettingsMigration(); } catch { /* expected */ }
    migrate.settingsMigrationDeps.writeConfigKtav = () => { /* silent no-op */ };
    die1(() => migrate.applySettingsMigration(), /config\.ktav .*was expected but is missing/);
    assert.equal(existsSync(CK), false);
    assert.equal(existsSync(LK), false);
  } finally { restoreDeps(saved3); }
});

// --- apply ---------------------------------------------------------------------

test('applySettingsMigration writes the full Ktav layout from a legacy config', () => {
  reset();
  const legacyText = JSON.stringify({ depth_max: 2, fanout_max: 3, budget_usd: null, hand_worker: 'hw', cell_commits: 'task', prompt_journal: 'on', policy: { agent_engine: 'deny', agent_push: 'deny', initiative: 'free' } }, null, 2) + '\n';
  seedLegacy(JSON.parse(legacyText));
  const out = migrate.applySettingsMigration();
  assert.deepEqual(out, { resumed: false, complete: true });
  assert.equal(existsSync(SNAPSHOT), true);
  assert.equal(readFileSync(SNAPSHOT, 'utf8'), legacyText);
  assert.equal(record().phase, 'complete');
  assert.equal(record().from_format, 0);
  assert.deepEqual(record().portable_fields, []);
  assert.equal(readFileSync(CK, 'utf8'), schema.serializeConfigObject({ format_version: 7 }));
  assert.equal(readFileSync(LK, 'utf8'), schema.serializeLocalObject({ depth_max: 2, fanout_max: 3, budget_usd: null, hand_worker: 'hw', cell_commits: 'task', policy: { agent_engine: 'deny', agent_push: 'deny', initiative: 'free' }, prompt_retention: 'local' }));
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  const eff = store.readTreeConfigSettings({});
  assert.equal(eff.depth_max, 2);
  assert.equal(eff.prompt_retention, 'local');
  assert.equal(eff.policy.initiative, 'free');
  // legacy private fields are gone from the fence
  assert.equal(readFileSync(FENCE, 'utf8').includes('prompt'), false);
  // second apply is a no-op
  assert.deepEqual(migrate.applySettingsMigration(), { resumed: false, already: true });
});

test('applySettingsMigration publishes only fields the owner explicitly chose as portable', () => {
  reset();
  seedLegacy({ depth_max: 2, budget_usd: 5, hand_worker: 'hw', cell_commits: 'task', prompt_retention: 'off' });
  assert.deepEqual(migrate.applySettingsMigration({ portableFields: ['depth_max', 'budget_usd'] }), { resumed: false, complete: true });
  assert.deepEqual(record().portable_fields, ['depth_max', 'budget_usd']);
  assert.equal(readFileSync(CK, 'utf8'), schema.serializeConfigObject({ format_version: 7, depth_max: 2, budget_usd: 5 }));
  assert.deepEqual(schema.parseLocalKtav(readFileSync(LK, 'utf8'), 'local.ktav'), { hand_worker: 'hw', cell_commits: 'task', prompt_retention: 'off' });
});

test('applySettingsMigration bootstraps an empty tree with a format-7 Ktav layout and no local layer', () => {
  reset();
  const out = migrate.applySettingsMigration();
  assert.deepEqual(out, { resumed: false, complete: true });
  assert.equal(readFileSync(CK, 'utf8'), schema.serializeConfigObject({ format_version: 7 }));
  assert.equal(existsSync(LK), false);
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  assert.deepEqual(migrate.applySettingsMigration(), { resumed: false, already: true });
  // stale snapshot is removed when the original was absent
  reset();
  mkdirSync(MDIR, { recursive: true });
  writeFileSync(SNAPSHOT, '{"stale":true}');
  migrate.applySettingsMigration();
  assert.equal(existsSync(LK), false);
  assert.equal(existsSync(SNAPSHOT), false);
});

test('applySettingsMigration resumes after failures between steps', () => {
  // crash after the record write (config.ktav never written)
  reset();
  seedLegacy();
  let saved = saveDeps('writeConfigKtav');
  migrate.settingsMigrationDeps.writeConfigKtav = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved); }
  assert.equal(record().phase, 'in_progress');
  assert.equal(existsSync(CK), false);
  const resumed = migrate.applySettingsMigration();
  assert.deepEqual(resumed, { resumed: true, complete: true });
  assert.equal(record().phase, 'complete');
  assert.equal(store.readTreeConfigSettings({}).depth_max, 2);

  // crash after config.ktav write (local + fence missing)
  reset();
  seedLegacy();
  saved = saveDeps('writeLocalKtav');
  migrate.settingsMigrationDeps.writeLocalKtav = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved); }
  assert.equal(existsSync(CK), true);
  assert.equal(readFileSync(FENCE, 'utf8'), JSON.stringify(LEGACY, null, 2) + '\n'); // fence untouched
  assert.deepEqual(migrate.applySettingsMigration(), { resumed: true, complete: true });
  assert.equal(record().phase, 'complete');

  // crash after the fence write (record write throws on its second call)
  reset();
  seedLegacy();
  saved = saveDeps('writeRecord');
  let recordCalls = 0;
  const realWriteRecord = migrate.settingsMigrationDeps.writeRecord;
  try {
    migrate.settingsMigrationDeps.writeRecord = (value) => {
      recordCalls++;
      if (recordCalls === 1) return realWriteRecord(value);
      throw new Error('injected');
    };
    try { migrate.applySettingsMigration(); } catch { /* expected */ }
  } finally { restoreDeps(saved); }
  assert.equal(record().phase, 'in_progress');
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  assert.equal(migrate.settingsMigrationPending(), true);
  // resume sees the switched fence, verifies existing files and completes
  assert.deepEqual(migrate.applySettingsMigration(), { resumed: true, complete: true });
  assert.equal(migrate.settingsMigrationPending(), false);

  // resume writes only what is missing
  reset();
  seedLegacy();
  saved = saveDeps('writeConfigKtav', 'writeLocalKtav', 'writeFence');
  const calls = { config: 0, local: 0, fence: 0 };
  try {
    migrate.settingsMigrationDeps.writeConfigKtav = () => { calls.config++; throw new Error('injected'); };
    try { migrate.applySettingsMigration(); } catch { /* expected */ }
  } finally { restoreDeps(saved); }
  migrate.applySettingsMigration();
  assert.deepEqual(calls, { config: 1, local: 0, fence: 0 });
});

test('resume refuses inconsistent intermediate states', () => {
  const crashAfterRecord = () => {
    reset();
    seedLegacy();
    const saved = saveDeps('writeConfigKtav');
    migrate.settingsMigrationDeps.writeConfigKtav = () => { throw new Error('injected'); };
    try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved); }
  };
  // config.ktav exists with wrong bytes
  crashAfterRecord();
  writeFileSync(CK, 'format_version: 7\nbogus: 1\n');
  die1(() => migrate.applySettingsMigration(), /config\.ktav .* changed since it was written/);
  // unexpected local.ktav when none planned (plan has no local: bootstrap path)
  reset();
  const saved0 = saveDeps('writeRecord');
  let recordWrites = 0;
  const realWrite = migrate.settingsMigrationDeps.writeRecord;
  try {
    migrate.settingsMigrationDeps.writeRecord = (v) => { recordWrites++; if (recordWrites === 1) return realWrite(v); throw new Error('stop'); };
    try { migrate.applySettingsMigration(); } catch { /* expected */ }
  } finally { restoreDeps(saved0); }
  mkdirSync(join(A, '_meta'), { recursive: true });
  writeFileSync(LK, 'prompt_retention: off\n');
  die1(() => migrate.applySettingsMigration(), /unexpected local\.ktav exists but the recorded migration planned none/);
  // local.ktav wrong bytes
  reset();
  seedLegacy();
  const saved = saveDeps('writeFence');
  migrate.settingsMigrationDeps.writeFence = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved); }
  writeFileSync(LK, 'prompt_retention: tracked\n');
  die1(() => migrate.applySettingsMigration(), /local\.ktav .* changed since it was written/);
  // fence changed to arbitrary bytes
  rmSync(LK, { force: true });
  writeFileSync(FENCE, '{"format_version":6}');
  die1(() => migrate.applySettingsMigration(), /format fence changed during an interrupted migration/);
  // tampered record.legacy_effective detected by verifySwitchedTree
  writeFileSync(FENCE, fence.fenceText(7));
  const rec = record();
  rec.legacy_effective.depth_max = 99;
  writeRecord(rec);
  die1(() => migrate.applySettingsMigration(), /does not read back as the legacy settings/);
  // complete record with a disagreeing tree
  reset();
  seedLegacy();
  migrate.applySettingsMigration();
  rmSync(CK, { force: true });
  rmSync(LK, { force: true });
  die1(() => migrate.applySettingsMigration(), /record says complete but the current files disagree/);
});

// --- rollback --------------------------------------------------------------------

test('rollbackSettingsMigration restores the original legacy bytes exactly', () => {
  reset();
  const originalText = seedLegacy({ ...LEGACY, prompt_journal: 'off' });
  migrate.applySettingsMigration();
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  const out = migrate.rollbackSettingsMigration();
  assert.equal(out.rolled_back, true);
  assert.equal(out.switched, true);
  assert.equal(readFileSync(FENCE, 'utf8'), originalText);
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(LK), false);
  assert.equal(record().phase, 'rolled_back');
  assert.equal(store.readTreeConfigSettings({}).prompt_retention, 'off');
  assert.deepEqual(store.classifySettingsTree(), 'legacy');
  // already rolled back
  assert.deepEqual(migrate.rollbackSettingsMigration(), { already: true });
  // second migration after a rollback starts fresh
  const again = migrate.previewSettingsMigration();
  assert.equal(again.needed, true);
  assert.equal(again.resume, false);
  // revision tampering refuses with nothing changed
  migrate.applySettingsMigration();
  writeFileSync(CK, `${readFileSync(CK, 'utf8')}x\n`);
  die1(() => migrate.rollbackSettingsMigration(), /config\.ktav .* changed since it was written/);
  writeFileSync(CK, schema.serializeConfigObject({ format_version: 7 }));
  writeFileSync(LK, 'bogus: 1\n');
  die1(() => migrate.rollbackSettingsMigration(), /local\.ktav .* changed since it was written/);
  writeFileSync(LK, schema.serializeLocalObject({ depth_max: 2, policy: { agent_push: 'allow' }, prompt_retention: 'off' }));
  // unexpected local when none planned (a legacy config with no local fields)
  reset();
  seedLegacy({});
  const saved = saveDeps('writeFence');
  migrate.settingsMigrationDeps.writeFence = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved); }
  migrate.applySettingsMigration(); // resume completes; no local layer planned
  writeFileSync(LK, 'prompt_retention: off\n');
  die1(() => migrate.rollbackSettingsMigration(), /unexpected local\.ktav exists but the migration planned none/);
  rmSync(LK, { force: true });
  // config.ktav missing on complete
  rmSync(CK, { force: true });
  die1(() => migrate.rollbackSettingsMigration(), /config\.ktav .* was expected but is missing/);
  writeFileSync(CK, schema.serializeConfigObject({ format_version: 7 }));
  // fence replaced by arbitrary bytes
  writeFileSync(FENCE, 'other-bytes');
  die1(() => migrate.rollbackSettingsMigration(), /format fence changed during an interrupted migration/);
  writeFileSync(FENCE, fence.fenceText(7));
  // restore-write failure: fence readback mismatch keeps the record unresolved
  const saved2 = saveDeps('writeFence');
  try {
    migrate.settingsMigrationDeps.writeFence = () => { /* no-op */ };
    die1(() => migrate.rollbackSettingsMigration(), /byte-for-byte/);
  } finally { restoreDeps(saved2); }
  assert.equal(record().phase, 'rolling_back');
  // the failed rollback already removed the new files; a retry still works
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(LK), false);
  assert.equal(migrate.rollbackSettingsMigration().rolled_back, true);
  assert.equal(readFileSync(FENCE, 'utf8'), JSON.stringify({}, null, 2) + '\n');
});

test('rollback refuses when the recorded legacy settings no longer match the snapshot plan', () => {
  reset();
  seedLegacy();
  migrate.applySettingsMigration();
  const rec = record();
  rec.legacy_effective.depth_max = 99;
  writeRecord(rec);
  die1(() => migrate.rollbackSettingsMigration(), /recorded migration plan does not match the recorded legacy settings/);
  assert.equal(existsSync(CK), true);
  assert.equal(record().phase, 'complete');
});

test('rollbackSettingsMigration removes planned new files while the fence is untouched (in_progress)', () => {
  reset();
  const originalText = seedLegacy();
  const saved = saveDeps('writeFence');
  migrate.settingsMigrationDeps.writeFence = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved); }
  assert.equal(readFileSync(FENCE, 'utf8'), originalText); // fence still original
  const out = migrate.rollbackSettingsMigration();
  assert.deepEqual(out, { rolled_back: true, switched: false });
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(LK), false);
  assert.equal(readFileSync(FENCE, 'utf8'), originalText);
  assert.equal(record().phase, 'rolled_back');
  // a stop after the local write leaves BOTH new files present; the
  // not-switched rollback hash-checks and removes them both
  reset();
  seedLegacy();
  const savedFence = saveDeps('writeFence');
  migrate.settingsMigrationDeps.writeFence = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(savedFence); }
  assert.equal(existsSync(LK), true);
  const out2 = migrate.rollbackSettingsMigration();
  assert.deepEqual(out2, { rolled_back: true, switched: false });
  assert.equal(existsSync(LK), false);
  // in_progress with a wrong config.ktav hash refuses
  const saved2 = saveDeps('writeConfigKtav');
  migrate.settingsMigrationDeps.writeConfigKtav = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(saved2); }
  writeFileSync(CK, 'format_version: 7\nwrong: 1\n');
  die1(() => migrate.rollbackSettingsMigration(), /config\.ktav .* changed since it was written/);
});

test('rollbackSettingsMigration refuses without a record and honors the original-absent path', () => {
  reset();
  die1(() => migrate.rollbackSettingsMigration(), /no settings migration record exists/);
  // original_present false: rollback removes the fence and restores an empty tree
  migrate.applySettingsMigration();
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  const out = migrate.rollbackSettingsMigration();
  assert.equal(out.switched, true);
  assert.equal(existsSync(FENCE), false);
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(LK), false);
  assert.equal(store.isKtavTreeLayout(), false);
});

test('rollback privacy preconditions run through the injectable git seams', () => {
  reset();
  seedLegacy();
  migrate.applySettingsMigration();
  const deps = migrate.settingsMigrationDeps;
  const saved = saveDeps('isProjectGitRepo', 'gitTracked', 'gitIgnored', 'spawnSync');
  try {
    deps.isProjectGitRepo = () => true;
    deps.gitTracked = (rel) => rel.endsWith('config.ktav');
    die1(() => migrate.rollbackSettingsMigration(), /config\.ktav is tracked in Git/);
    deps.gitTracked = (rel) => !rel.endsWith('config.ktav');
    die1(() => migrate.rollbackSettingsMigration(), /format fence is tracked in Git/);
    deps.gitTracked = () => false;
    deps.gitIgnored = () => false;
    die1(() => migrate.rollbackSettingsMigration(), /is not ignored by the project git/);
    deps.gitIgnored = () => true;
    assert.equal(migrate.rollbackSettingsMigration().rolled_back, true);
    // originalPresent false skips the ignore check entirely
    reset();
    migrate.applySettingsMigration();
    deps.gitIgnored = () => { throw new Error('must not be asked'); };
    assert.equal(migrate.rollbackSettingsMigration().rolled_back, true);
    // git could not answer
    migrate.settingsMigrationDeps.isProjectGitRepo = saved.isProjectGitRepo;
    migrate.settingsMigrationDeps.gitTracked = saved.gitTracked;
    migrate.settingsMigrationDeps.gitIgnored = saved.gitIgnored;
    reset();
    seedLegacy();
    migrate.applySettingsMigration();
    deps.isProjectGitRepo = () => true;
    deps.gitTracked = saved.gitTracked; // default (gitQuery-backed)
    deps.spawnSync = () => ({ error: new Error('no git'), status: null });
    die1(() => migrate.rollbackSettingsMigration(), /git could not answer/);
  } finally {
    restoreDeps(saved);
  }
});

test('rollback before the fence switch refuses a tracked config.ktav before deleting files', () => {
  reset();
  seedLegacy({});
  const fenceSaved = saveDeps('writeFence');
  migrate.settingsMigrationDeps.writeFence = () => { throw new Error('injected'); };
  try { migrate.applySettingsMigration(); } catch { /* expected */ } finally { restoreDeps(fenceSaved); }
  const gitSaved = saveDeps('isProjectGitRepo', 'gitTracked', 'gitIgnored');
  try {
    migrate.settingsMigrationDeps.isProjectGitRepo = () => true;
    migrate.settingsMigrationDeps.gitTracked = (rel) => rel.endsWith('config.ktav');
    migrate.settingsMigrationDeps.gitIgnored = () => true;
    die1(() => migrate.rollbackSettingsMigration(), /config\.ktav is tracked in Git/);
    assert.equal(existsSync(CK), true);
  } finally {
    restoreDeps(gitSaved);
  }
});
