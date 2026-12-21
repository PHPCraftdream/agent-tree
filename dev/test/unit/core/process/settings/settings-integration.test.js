// Integration tests for format 7 wiring: format.js (readTreeFormat, migration
// steps, stampFirstBirth), state reservations for the new settings files, the
// move-preview safeConfig scan, and the `config` view seams.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../../../../dev/test/helpers/lifecycle/fixture.js';
import { EngineDie } from '../../../../../../skills/agent-new/assets/lib/foundation/state/errors.js';

const root = sandbox('agent-tree-ktav-integration-');
useAgentsRoot(root);

let format, meta, state, scan, configView, store, fence, args, migrateView, migrateSettings;
before(async () => {
  state = await import('../../../../../../skills/agent-new/assets/lib/foundation/state.js');
  args = await import('../../../../../../skills/agent-new/assets/lib/foundation/state/args.js');
  fence = await import('../../../../../../skills/agent-new/assets/settings/fence.js');
  store = await import('../../../../../../skills/agent-new/assets/settings/store.js');
  format = await import('../../../../../../skills/agent-new/assets/lib/coordination/format.js');
  meta = await import('../../../../../../skills/agent-new/assets/lib/coordination/meta.js');
  scan = await import('../../../../../../skills/agent-new/assets/lib/views/cold/move-preview-scan.js');
  configView = await import('../../../../../../skills/agent-new/assets/lib/views/display/config.js');
  migrateView = await import('../../../../../../skills/agent-new/assets/lib/views/cold/migrate.js');
  migrateSettings = await import('../../../../../../skills/agent-new/assets/settings/migrate.js');
});
const die1 = (fn, re) => assert.throws(fn, (e) => e instanceof EngineDie && e.code === 1 && (re ? re.test(e.message) : true));
const CK = join(root, 'config.ktav');
const LK = join(root, '_meta', 'local.ktav');
const FENCE = join(root, '_meta', 'config.json');
const reset = () => { rmSync(join(root, '_meta'), { recursive: true, force: true }); rmSync(CK, { force: true }); };
const writeLegacy = (cfg) => { reset(); mkdirSync(join(root, '_meta'), { recursive: true }); writeFileSync(FENCE, JSON.stringify(cfg, null, 2) + '\n'); };

test('format 7 constants and the final migration step', () => {
  assert.equal(format.ENGINE_FORMAT_VERSION, 7);
  assert.equal(state.TREE_KTAV_FORMAT, 7);
  const last = format.MIGRATION_STEPS.at(-1);
  assert.deepEqual([last.from, last.to, last.stamp], [6, 7, false]);
  assert.match(last.name, /Ktav/);
});

test('runMigrationStep 6->7 moves settings to Ktav and leaves only the fence', () => {
  writeLegacy({ format_version: 6, depth_max: 3, prompt_retention: 'tracked', policy: { initiative: 'free' } });
  const step = format.MIGRATION_STEPS.at(-1);
  format.runMigrationStep(step, []);
  assert.equal(existsSync(CK), true);
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  assert.equal(format.readTreeFormat(), 7);
  const cfg = meta.readConfig();
  assert.equal(cfg.depth_max, 3);
  assert.equal(cfg.prompt_retention, 'tracked');
  assert.equal(cfg.policy.initiative, 'free');
});

test('readTreeFormat reads legacy and Ktav trees and refuses inconsistent ones', () => {
  reset();
  assert.equal(format.readTreeFormat(), 0);
  writeLegacy({ format_version: 1 });
  assert.equal(format.readTreeFormat(), 1);
  writeLegacy({ format_version: -2 });
  die1(() => format.readTreeFormat(), /non-negative integer/);
  writeLegacy({ format_version: 7 });
  die1(() => format.readTreeFormat(), /format 7 fence but .*config\.ktav.* is missing/);
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(CK, 'format_version: 8\n');
  writeFileSync(FENCE, fence.fenceText(8));
  assert.equal(format.readTreeFormat(), 8); // newer layout passes through...
  die1(() => format.checkTreeFormat('status'), /newer than this engine/); // ...but the gate refuses it
  assert.equal(format.treeIsEmpty(), false);
});

test('stampFirstBirth bootstraps the Ktav layout and migrates a legacy tree; failures are logged, not thrown', (t) => {
  reset();
  let logged = [];
  const origError = console.error;
  console.error = (...parts) => logged.push(parts.join(' '));
  try {
    format.stampFirstBirth('a');
    assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
    assert.equal(existsSync(CK), true);
    // a legacy format-0 tree keeps its settings through the bootstrap
    writeLegacy({ depth_max: 2, prompt_journal: 'off' });
    format.stampFirstBirth('b');
    assert.equal(format.readTreeFormat(), 7);
    assert.equal(meta.readConfig().prompt_retention, 'off');
    // failure path: config.json unreadable (a directory) -> warning, no config.ktav
    reset();
    mkdirSync(join(root, '_meta'), { recursive: true });
    mkdirSync(FENCE);
    logged = [];
    format.stampFirstBirth('c');
    assert.ok(logged.some((line) => /could not stamp the tree format/.test(line)));
    assert.equal(existsSync(CK), false);
  } finally { console.error = origError; }
});

test('writeConfig writes the Ktav layout; writeLegacyConfig writes raw JSON', () => {
  reset();
  meta.writeConfig({ depth_max: 1, cell_commits: 'off' });
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
  assert.equal(readFileSync(CK, 'utf8').includes('cell_commits'), true);
  assert.equal(existsSync(LK), false);
  reset();
  meta.writeLegacyConfig({ format_version: 6, depth_max: 2 });
  assert.deepEqual(JSON.parse(readFileSync(FENCE, 'utf8')), { format_version: 6, depth_max: 2 });
  assert.equal(meta.readConfig().depth_max, 2);
});

test('the new settings file names are reserved cell addresses', () => {
  assert.equal(state.ROOT_RESERVED_META_NAMES.has('config.ktav'), true);
  assert.equal(state.ROOT_RESERVED_META_NAMES.has('local.ktav'), true);
  die1(() => state.assertValidAddress('config.ktav'), /reserved/);
  die1(() => state.assertValidAddress('local.ktav'), /reserved/);
  die1(() => state.assertValidBirthAddress('config.ktav'), /reserved/);
  die1(() => state.assertValidBirthAddress('a/agent.ktav'), /agent\.ktav/);
  assert.equal(state.CHILD_RESERVED_PATHS.includes('agent.ktav'), true);
});

test('move preview safeConfig refuses unsafe settings leaves and reads a clean tree', () => {
  let pushed = [];
  const push = (kind, info) => pushed.push([kind, info.path]);
  reset();
  // no config at all: defaults come back
  const defaults = scan.safeConfig(push);
  assert.equal(defaults.depth_max, 4);
  // clean new tree
  meta.writeConfig({ depth_max: 2 });
  assert.equal(scan.safeConfig(push).depth_max, 2);
  const address = 'node';
  mkdirSync(join(root, '_meta', address), { recursive: true });
  writeFileSync(join(root, '_meta', address, 'passport.json'), JSON.stringify({ address, role: 'r', state: 'live', sessions: {} }));
  assert.equal(scan.readPassport(push, address).meta.address, address);
  assert.deepEqual(pushed, []);
  rmSync(LK, { force: true });
  mkdirSync(LK);
  assert.deepEqual(scan.readPassport(push, address), { meta: null, blocked: true });
  assert.deepEqual(pushed, [['unsafe_path', '_meta/local.ktav']]);
  die1(() => meta.readMeta(address), /local\.ktav/);
  rmSync(LK, { recursive: true });
  // non-regular settings leaves (directory targets: same refusal line as symlinks)
  for (const [relPath, leafPath] of [['config.ktav', CK], ['_meta/local.ktav', LK], ['_meta/config.json', FENCE]]) {
    pushed = [];
    rmSync(leafPath, { recursive: true, force: true });
    mkdirSync(leafPath, { recursive: true });
    assert.equal(scan.safeConfig(push), null);
    assert.deepEqual(pushed.map(([, p]) => p), [relPath]);
    rmSync(leafPath, { recursive: true, force: true });
  }
  // corrupt tree -> failRead refusal
  meta.writeConfig({ depth_max: 2 });
  writeFileSync(LK, 'bogus_local: 1\n');
  die1(() => scan.safeConfig(push), /could not be read/);
});

test('cmdConfig set uses the configViewDeps seam for layout decisions and writes', (t) => {
  const deps = configView.configViewDeps;
  const saved = { ...deps };
  const baseArgv = () => { process.argv = [process.execPath, 'unit', 'config', 'set']; };
  const newTree = () => { reset(); meta.writeConfig({ depth_max: 2 }); };
  const origLog = console.log;
  const origError = console.error;
  let logs = [];
  let errors = [];
  console.log = (...p) => logs.push(p.join(' '));
  console.error = (...p) => errors.push(p.join(' '));
  try {
    baseArgv(); args.args['depth-max'] = '1';
    // precheck legacy refusal before any mutex/lock file appears
    reset();
    deps.classifySettingsTree = () => 'legacy';
    die1(() => configView.cmdConfig('set'), /migrated to format 7 first/);
    assert.equal(existsSync(join(root, '_meta')), false);
    // inside-mutex legacy layout refusal via a queued classify sequence
    let seq = ['empty', 'legacy'];
    deps.classifySettingsTree = () => seq.shift();
    die1(() => configView.cmdConfig('set'), /migrated to format 7 first/);
    // empty tree bootstraps through applySettingsMigration then applyConfigChanges
    seq = ['empty', 'empty'];
    const calls = [];
    deps.applySettingsMigration = () => calls.push('migrate');
    deps.applyConfigChanges = (changes) => { calls.push(['changes', changes]); };
    deps.readConfig = () => ({ depth_max: 1, seam: true });
    logs = [];
    configView.cmdConfig('set');
    assert.deepEqual(calls[0], 'migrate');
    assert.deepEqual(calls[1][0], 'changes');
    assert.equal(logs.some((l) => l.includes('"seam": true')), true);
    // restore the real read/write seams; keep a stub classify for the layout
    for (const k of ['applySettingsMigration', 'applyConfigChanges', 'readConfig', 'assertPolicyFormat']) deps[k] = saved[k];
    deps.classifySettingsTree = () => 'ktav';
    // legacy --prompt-journal mapping warning on a ktav tree
    newTree();
    baseArgv(); process.argv = [process.execPath, 'unit', 'config', 'set', '--prompt-journal', 'on'];
    args.args['depth-max'] = undefined; args.args['prompt-journal'] = 'on';
    errors = [];
    configView.cmdConfig('set');
    assert.ok(errors.some((e) => /--prompt-journal is deprecated/.test(e)));
    assert.equal(store.readTreeConfigSettings({}).prompt_retention, 'local');
    // policy path goes through assertPolicyFormat via the seam
    baseArgv(); process.argv = [process.execPath, 'unit', 'config', 'set', '--policy', 'agent_push=allow'];
    args.args['depth-max'] = undefined; args.args['prompt-journal'] = undefined; args.args.policy = 'agent_push=allow';
    let policyChecked = 0;
    deps.assertPolicyFormat = () => { policyChecked++; };
    configView.cmdConfig('set');
    assert.equal(policyChecked, 1);
    assert.equal(store.readTreeConfigSettings({}).policy.agent_push, 'allow');
    // config get prints the effective settings
    args.args.policy = undefined;
    logs = [];
    console.log = origLog; console.error = origError;
    console.log = (...p) => logs.push(p.join(' '));
    configView.cmdConfig('get');
    assert.ok(logs.some((l) => l.includes('agent_push')));
  } finally {
    for (const [k, v] of Object.entries(saved)) deps[k] = v;
    console.log = origLog; console.error = origError;
  }
});

// --- `migrate` command view over the settings migration ------------------------

test('migrate --check reports, refuses and demands the settings move', (t) => {
  const origLog = console.log;
  const origError = console.error;
  let logs = [];
  console.log = (...p) => logs.push(p.join(' '));
  console.error = () => {};
  args.args.check = true; args.args.rollback = undefined;
  try {
    reset();
    die1(() => migrateView.cmdMigrate(), /migration needed/); // format 0: legacy move planned
    writeLegacy({ format_version: 6, depth_max: 2 });
    die1(() => migrateView.cmdMigrate(), /migration needed.*move tree settings to Ktav/);
    reset();
    meta.writeConfig({ depth_max: 2 }); // format 7, no record: up to date
    migrateView.cmdMigrate();
    assert.ok(logs.some((l) => /up to date/.test(l)));
    // format 7 with a pending record demands the resume
    reset();
    seedLegacyTree();
    crashAfterFenceWrite();
    logs = [];
    die1(() => migrateView.cmdMigrate(), /interrupted settings migration record is still in progress/);
    // rollback branch on a complete record
    args.args.check = undefined; args.args.rollback = true;
    migrateSettings.applySettingsMigration(); // finish the pending record first
    logs = [];
    migrateView.cmdMigrate();
    assert.ok(logs.some((l) => /rolled back settings migration/.test(l)));
    logs = [];
    migrateView.cmdMigrate();
    assert.ok(logs.some((l) => /already complete/.test(l)));
    // flag misuse
    args.args.check = true;
    die1(() => migrateView.cmdMigrate(), /Usage: migrate/);
  } finally {
    args.args.check = undefined; args.args.rollback = undefined;
    console.log = origLog; console.error = origError;
  }
});

test('migrate (apply) finishes an interrupted settings migration and a legacy tree end to end', (t) => {
  const origLog = console.log;
  const origError = console.error;
  let logs = [];
  console.log = (...p) => logs.push(p.join(' '));
  console.error = (...p) => logs.push(`err: ${p.join(' ')}`);
  args.args.check = undefined; args.args.rollback = undefined;
  try {
    // resume the pending record left by the previous test's crash
    reset();
    seedLegacyTree();
    crashAfterFenceWrite();
    logs = [];
    const resumed = migrateView.applyMigration();
    assert.equal(resumed.resumed, true);
    assert.equal(format.readTreeFormat(), 7);
    // bare cmdMigrate reports the resume and refreshes the gitignore (a no-op here)
    reset();
    seedLegacyTree();
    crashAfterFenceWrite();
    logs = [];
    migrateView.cmdMigrate();
    assert.ok(logs.some((l) => /completed interrupted settings migration/.test(l)));
    // format-7 tree without a pending record: nothing to migrate
    logs = [];
    const noop = migrateView.applyMigration();
    assert.deepEqual([noop.from, noop.to, noop.steps.length], [7, 7, 0]);
    logs = [];
    migrateView.cmdMigrate();
    assert.ok(logs.some((l) => /nothing to migrate/.test(l)));
    // full legacy tree migrates through every step (0 -> 7)
    reset();
    writeLegacy({ format_version: 0, depth_max: 3, prompt_journal: 'off' });
    logs = [];
    const full = migrateView.applyMigration();
    assert.equal(full.to, 7);
    assert.ok(full.steps.some((s) => s.from === 5 && s.to === 6));
    assert.equal(format.readTreeFormat(), 7);
    assert.equal(meta.readConfig().depth_max, 3);
    // the settings step warns only when applied through the view (not applyMigration)
    reset();
    writeLegacy({ format_version: 0, depth_max: 3, prompt_journal: 'off' });
    logs = [];
    migrateView.cmdMigrate();
    assert.ok(logs.some((l) => /format 5 -> 6 migration/.test(l)));
    assert.equal(format.readTreeFormat(), 7);
  } finally {
    console.log = origLog; console.error = origError;
  }
});

test('migrate --rollback refuses with exit 7 while a node lock is live and changes nothing', () => {
  const origLog = console.log;
  const origError = console.error;
  console.log = () => {};
  console.error = () => {};
  args.args.check = undefined;
  args.args.rollback = true;
  try {
    reset();
    seedLegacyTree();
    migrateSettings.applySettingsMigration();
    mkdirSync(join(root, '_meta', 'busy', 'locks'), { recursive: true });
    writeFileSync(join(root, '_meta', 'busy', 'passport.json'), JSON.stringify({ address: 'busy', children: [], sessions: {} }) + '\n');
    writeFileSync(join(root, '_meta', 'busy', 'locks', 'main.json'), JSON.stringify({
      started_at: new Date().toISOString(), call: 'send', session: 'main', token: `${process.pid}-1`,
    }) + '\n');
    const before = readFileSync(join(root, '_meta', 'config.json'), 'utf8');
    assert.throws(() => migrateView.cmdMigrate(), (e) => e instanceof EngineDie && e.code === 7 && /node lock\(s\) are live/.test(e.message));
    assert.equal(readFileSync(join(root, '_meta', 'config.json'), 'utf8'), before);
    assert.equal(existsSync(CK), true);
  } finally {
    args.args.rollback = undefined;
    console.log = origLog; console.error = origError;
  }
});

test('migrate resume refuses with exit 7 while a node lock is live and keeps the record pending', () => {
  const origLog = console.log;
  const origError = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    reset();
    seedLegacyTree();
    crashAfterFenceWrite();
    mkdirSync(join(root, '_meta', 'busy', 'locks'), { recursive: true });
    writeFileSync(join(root, '_meta', 'busy', 'passport.json'), JSON.stringify({ address: 'busy', children: [], sessions: {} }) + '\n');
    writeFileSync(join(root, '_meta', 'busy', 'locks', 'main.json'), JSON.stringify({
      started_at: new Date().toISOString(), call: 'send', session: 'main', token: `${process.pid}-1`,
    }) + '\n');
    assert.throws(() => migrateView.applyMigration(), (e) => e instanceof EngineDie && e.code === 7 && /node lock\(s\) are live/.test(e.message));
    assert.equal(migrateSettings.settingsMigrationPending(), true);
    assert.equal(existsSync(CK), true);
  } finally {
    console.log = origLog; console.error = origError;
  }
});

test('rollback resumes a persisted rolling_back phase and blocks forward migration over it', () => {
  reset();
  writeLegacy({ depth_max: 2, prompt_retention: 'off' });
  const original = JSON.stringify({ depth_max: 2, prompt_retention: 'off' }, null, 2) + '\n';
  migrateSettings.applySettingsMigration();
  const recordPath = join(root, '_meta', 'settings-migration', 'record.json');
  const deps = migrateSettings.settingsMigrationDeps;
  const saved = { ...deps };
  const realWriteRecord = deps.writeRecord;
  let recordWrites = 0;
  try {
    deps.writeRecord = (value) => {
      recordWrites++;
      if (recordWrites === 1) return realWriteRecord(value);
      throw new Error('injected final record failure');
    };
    assert.throws(() => migrateSettings.rollbackSettingsMigration(), /injected final record failure/);
  } finally {
    for (const [k, v] of Object.entries(saved)) deps[k] = v;
  }
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).phase, 'rolling_back');
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).rollback_switched, true);
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(LK), false);
  assert.equal(readFileSync(FENCE, 'utf8'), original);
  writeFileSync(FENCE, 'changed-during-rollback');
  die1(() => migrateSettings.rollbackSettingsMigration(), /format fence changed during an interrupted rollback/);
  writeFileSync(FENCE, original);
  die1(() => migrateSettings.applySettingsMigration(), /rollback is in progress/);
  die1(() => migrateSettings.previewSettingsMigration(), /rollback is in progress/);
  assert.equal(migrateSettings.settingsMigrationPending(), true);
  const done = migrateSettings.rollbackSettingsMigration();
  assert.equal(done.rolled_back, true);
  assert.equal(done.switched, true);
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).phase, 'rolled_back');
  assert.equal(migrateSettings.settingsMigrationPending(), false);
  assert.deepEqual(migrateSettings.applySettingsMigration(), { resumed: false, complete: true });
});

test('rollback restores the original legacy config with private permissions', () => {
  reset();
  writeLegacy({ depth_max: 2 });
  migrateSettings.applySettingsMigration();
  migrateSettings.rollbackSettingsMigration();
  if (process.platform !== 'win32') assert.equal(statSync(FENCE).mode & 0o777, 0o600);
});

test('rollback before the fence switch refuses a foreign local.ktav without deleting it', () => {
  reset();
  writeLegacy({});
  const deps = migrateSettings.settingsMigrationDeps;
  const saved = { ...deps };
  try {
    deps.writeFence = () => { throw new Error('injected fence failure'); };
    assert.throws(() => migrateSettings.applySettingsMigration(), /injected fence failure/);
  } finally {
    for (const [k, v] of Object.entries(saved)) deps[k] = v;
  }
  assert.equal(existsSync(CK), true);
  writeFileSync(LK, 'prompt_retention: off\n');
  die1(() => migrateSettings.rollbackSettingsMigration(), /unexpected local\.ktav exists but the migration planned none/);
  assert.equal(readFileSync(LK, 'utf8'), 'prompt_retention: off\n');
  assert.equal(existsSync(CK), true);
});

test('an interrupted migration rejects a conflicting portable-owner selection', () => {
  reset();
  writeLegacy({ depth_max: 2, budget_usd: 5 });
  const deps = migrateSettings.settingsMigrationDeps;
  const saved = { ...deps };
  deps.writeConfigKtav = () => { throw new Error('injected'); };
  try {
    assert.throws(() => migrateSettings.applySettingsMigration({ portableFields: ['depth_max'] }), /injected/);
  } finally {
    for (const [k, v] of Object.entries(saved)) deps[k] = v;
  }
  die1(() => migrateSettings.previewSettingsMigration({ portableFields: ['budget_usd'] }), /portable fields conflict/);
  die1(() => migrateSettings.applySettingsMigration({ portableFields: ['budget_usd'] }), /portable fields conflict/);
  assert.deepEqual(migrateSettings.applySettingsMigration({ portableFields: ['depth_max'] }), { resumed: true, complete: true });
});

test('a fresh migration whose config.ktav disappears after its write refuses and stays in progress', () => {
  reset();
  const deps = migrateSettings.settingsMigrationDeps;
  const saved = { ...deps };
  const realWriteFence = deps.writeFence;
  try {
    deps.writeFence = (text, mode) => {
      realWriteFence(text, mode);
      rmSync(CK, { force: true });
    };
    die1(() => migrateSettings.applySettingsMigration(), /after the settings migration the tree is not a readable format 7/);
  } finally {
    for (const [k, v] of Object.entries(saved)) deps[k] = v;
  }
  assert.equal(migrateSettings.settingsMigrationPending(), true);
  assert.equal(JSON.parse(readFileSync(join(root, '_meta', 'settings-migration', 'record.json'), 'utf8')).phase, 'in_progress');
  assert.equal(existsSync(CK), false);
  assert.equal(existsSync(LK), false);
  assert.equal(readFileSync(FENCE, 'utf8'), fence.fenceText(7));
});

test('rollback of a complete migration refuses when the format fence was restored to the legacy bytes', () => {
  reset();
  writeLegacy({ depth_max: 2, prompt_retention: 'off' });
  const original = JSON.stringify({ depth_max: 2, prompt_retention: 'off' }, null, 2) + '\n';
  migrateSettings.applySettingsMigration();
  const recordPath = join(root, '_meta', 'settings-migration', 'record.json');
  const beforeConfig = readFileSync(CK, 'utf8');
  writeFileSync(FENCE, original);
  die1(() => migrateSettings.rollbackSettingsMigration(), /the format fence no longer matches the completed migration; refusing to roll back\./);
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).phase, 'complete');
  assert.equal(readFileSync(CK, 'utf8'), beforeConfig);
  assert.equal(existsSync(LK), true);
  assert.equal(migrateSettings.settingsMigrationPending(), false);
});

// helpers shared by the migrate-view tests
function seedLegacyTree() {
  reset();
  mkdirSync(join(root, '_meta'), { recursive: true });
  writeFileSync(FENCE, JSON.stringify({ depth_max: 2, prompt_retention: 'off' }, null, 2) + '\n');
}
function crashAfterFenceWrite() {
  let writes = 0;
  const saved = { ...migrateSettings.settingsMigrationDeps };
  const realWriteRecord = migrateSettings.settingsMigrationDeps.writeRecord;
  try {
    migrateSettings.settingsMigrationDeps.writeRecord = (value) => {
      writes++;
      if (writes === 1) return realWriteRecord(value);
      throw new Error('injected');
    };
    try { migrateSettings.applySettingsMigration(); } catch { /* expected */ }
  } finally {
    for (const [k, v] of Object.entries(saved)) migrateSettings.settingsMigrationDeps[k] = v;
  }
}
