import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');
const migrate = await import('../../../../skills/agent-new/assets/lib/views/cold/migrate.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const schema = await import('../../../../skills/agent-new/assets/settings/schema.js');

// Every format number below is derived from the engine constant: a bump moves them together.
const TOP = format.ENGINE_FORMAT_VERSION;
const STEPS = (from) => Array.from({ length: TOP - from }, (_, v) => [from + v, from + v + 1]);

const rootKtavPath = join(root, 'config.ktav');
const metaRoot = join(root, '_meta');
const configPath = join(metaRoot, 'config.json');
const localKtavPath = join(metaRoot, 'local.ktav');
const now = new Date().toISOString();
const long = '2000-01-01T00:00:00.000Z';

function reset() {
  rmSync(metaRoot, { recursive: true, force: true });
  rmSync(rootKtavPath, { force: true });
}
function writeFile(path, text) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); }
// Raw legacy config JSON: used to seed migration fixtures only.
function writeConfig(value) { writeFile(configPath, JSON.stringify(value, null, 2) + '\n'); }
function node(address) {
  writeFile(join(metaRoot, ...address.split('/'), 'passport.json'), JSON.stringify({ address, children: [], sessions: {} }) + '\n');
}
function lockFile(address, session, value) {
  writeFile(join(metaRoot, ...address.split('/'), 'locks', `${session}.json`), JSON.stringify(value) + '\n');
}
const codeOf = (code) => (error) => error instanceof state.EngineDie && error.code === code;

test('the fixture root is the engine tree root', () => {
  assert.equal(state.AGENTS_ROOT, root);
});

test('readTreeFormat: missing file and missing field are format 0; stamped values read back', () => {
  reset();
  assert.equal(format.readTreeFormat(), 0);
  writeConfig({ depth_max: 3 });
  assert.equal(format.readTreeFormat(), 0);
  writeConfig({ depth_max: 3, format_version: 1 });
  assert.equal(format.readTreeFormat(), 1);
  writeConfig({ format_version: -1 });
  assert.throws(() => format.readTreeFormat(), codeOf(1));
  writeConfig({ format_version: '1' });
  assert.throws(() => format.readTreeFormat(), codeOf(1));
});

test('migrationPlan: ordered steps from format 0, nothing when current, refusal when newer', () => {
  assert.deepEqual(format.migrationPlan(0).map((step) => [step.from, step.to]), STEPS(0));
  assert.deepEqual(format.migrationPlan(1).map((step) => [step.from, step.to]), STEPS(1));
  assert.deepEqual(format.migrationPlan(TOP), []);
  assert.throws(() => format.migrationPlan(TOP + 1), codeOf(1));
});

test('applyMigration moves tree settings to Ktav: legacy portable keys stay private unless explicitly chosen', () => {
  reset();
  node('alpha');
  writeFile(join(metaRoot, 'alpha', 'lock.json'), '{}\n');
  writeConfig({ depth_max: 3 });
  const result = migrate.applyMigration();
  assert.deepEqual([result.from, result.to, result.steps.length], [0, TOP, TOP]);
  // config.json is now only a format fence.
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { format_version: TOP });
  const portable = schema.parseConfigKtav(readFileSync(rootKtavPath, 'utf8'), 'config.ktav');
  assert.equal(portable.format_version, TOP);
  assert.equal(Object.hasOwn(portable, 'depth_max'), false, 'legacy settings stay private without an explicit owner choice');
  assert.equal(Object.hasOwn(portable, 'prompt_retention'), false, 'private settings are never written to the tracked layer');
  assert.equal(Object.hasOwn(portable, 'policy'), false);
  assert.equal(existsSync(localKtavPath), true, 'legacy settings stay in the private local.ktav');
  const local = schema.parseLocalKtav(readFileSync(localKtavPath, 'utf8'), 'local.ktav');
  assert.equal(local.depth_max, 3);
  assert.equal(meta.readConfig().depth_max, 3);
  assert.equal(existsSync(join(metaRoot, 'alpha', 'lock.json')), false);
  assert.equal(existsSync(join(metaRoot, 'alpha', 'passport.json')), true);
});

test('applyMigration --portable publishes only owner-selected legacy fields', () => {
  reset();
  writeConfig({ depth_max: 3, budget_usd: 5 });
  const result = migrate.applyMigration({ portableFields: ['depth_max'] });
  assert.equal(result.to, TOP);
  const portable = schema.parseConfigKtav(readFileSync(rootKtavPath, 'utf8'), 'config.ktav');
  assert.deepEqual(portable, { format_version: TOP, depth_max: 3 });
  const local = schema.parseLocalKtav(readFileSync(localKtavPath, 'utf8'), 'local.ktav');
  assert.deepEqual(local, { budget_usd: 5 });
  assert.equal(meta.readConfig().budget_usd, 5);
});

test('format 5 -> 7 migrate warns on stderr and splits settings between config.ktav and local.ktav', () => {
  reset();
  node('alpha');
  const promptPath = join(root, 'alpha', 'prompts', 'old.md');
  const privatePromptPath = join(metaRoot, 'prompts', 'alpha', 'private.md');
  writeFile(promptPath, 'legacy tracked prompt\n');
  writeFile(privatePromptPath, 'private prompt\n');
  writeConfig({ format_version: 5, depth_max: 3, prompt_journal: 'on' });
  const stderr = [];
  const stdout = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (line) => stderr.push(line);
  console.log = (line) => stdout.push(line);
  try {
    migrate.cmdMigrate();
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
  assert.equal(stderr.length, 1);
  assert.match(stderr[0], /changes only _meta\/config\.json format_version; prompt files, other configuration settings, and Git history remain untouched/);
  assert.match(stderr[0], /[Oo]ld tracked prompt copies may already exist in Git/);
  assert.doesNotMatch(stderr[0], /delete|remove|historical commits/i);
  assert.match(stdout[0], new RegExp(`^migrated tree format 5 -> ${TOP}:`));
  // config.json is now only a format fence.
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { format_version: TOP });
  const portable = schema.parseConfigKtav(readFileSync(rootKtavPath, 'utf8'), 'config.ktav');
  assert.equal(portable.format_version, TOP);
  assert.equal(Object.hasOwn(portable, 'depth_max'), false, 'legacy settings stay private without an explicit choice');
  assert.equal(Object.hasOwn(portable, 'prompt_retention'), false, 'prompt_retention stays in the private layer');
  const local = schema.parseLocalKtav(readFileSync(localKtavPath, 'utf8'), 'local.ktav');
  assert.equal(local.depth_max, 3, 'legacy depth_max stays in the private local layer');
  assert.equal(local.prompt_retention, 'local', 'legacy prompt_journal on became private local retention');
  assert.equal(Object.hasOwn(local, 'prompt_journal'), false);
  assert.equal(meta.readConfig().prompt_retention, 'local');
  assert.equal(meta.readConfig().depth_max, 3);
  assert.equal(readFileSync(promptPath, 'utf8'), 'legacy tracked prompt\n');
  assert.equal(readFileSync(privatePromptPath, 'utf8'), 'private prompt\n');
});

test('a second migrate run is a no-op that leaves config bytes unchanged', () => {
  reset();
  node('alpha');
  writeConfig({ depth_max: 3 });
  migrate.applyMigration();
  const before = {
    fence: readFileSync(configPath, 'utf8'),
    ktav: readFileSync(rootKtavPath, 'utf8'),
    local: existsSync(localKtavPath) ? readFileSync(localKtavPath, 'utf8') : null,
  };
  const again = migrate.applyMigration();
  assert.equal(again.steps.length, 0);
  assert.equal(readFileSync(configPath, 'utf8'), before.fence);
  assert.equal(readFileSync(rootKtavPath, 'utf8'), before.ktav);
  if (before.local === null) assert.equal(existsSync(localKtavPath), false);
  else assert.equal(readFileSync(localKtavPath, 'utf8'), before.local);
});

test('a live node lock refuses the whole run with exit 7 and changes nothing', () => {
  reset();
  node('beta');
  lockFile('beta', 'main', { started_at: now, call: 'send', session: 'main', token: `${process.pid}-1` });
  node('gamma');
  writeFile(join(metaRoot, 'gamma', 'lock.json'), '{}\n');
  writeConfig({ depth_max: 3 });
  assert.throws(() => migrate.applyMigration(), (error) => codeOf(7)(error) && /node lock\(s\) are live/.test(error.message));
  // The legacy config is still there untouched and no new-format files appeared.
  const raw = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(raw.format_version, undefined);
  assert.equal(raw.depth_max, 3);
  assert.equal(existsSync(rootKtavPath), false);
  assert.equal(existsSync(localKtavPath), false);
  assert.equal(existsSync(join(metaRoot, 'gamma', 'lock.json')), true);
});

test('a stale lock whose owner is gone does not block migration', () => {
  reset();
  node('delta');
  lockFile('delta', 'main', { started_at: long, call: 'send', session: 'main', token: '2147483000-1' });
  writeConfig({});
  assert.equal(migrate.applyMigration().steps.length, TOP);
  assert.equal(existsSync(join(metaRoot, 'delta', 'locks', 'main.json')), true);
});

test('a session named "lock" is never taken for the legacy cell lock.json', () => {
  reset();
  node('zeta');
  lockFile('zeta', 'lock', { started_at: long, call: 'send', session: 'lock', token: '2147483000-1' });
  writeConfig({});
  migrate.applyMigration();
  assert.equal(existsSync(join(metaRoot, 'zeta', 'locks', 'lock.json')), true);
});

test('a tree newer than the engine is refused by migrate and left untouched', () => {
  reset();
  node('eta');
  writeConfig({ format_version: TOP + 1 });
  const before = readFileSync(configPath, 'utf8');
  assert.throws(() => migrate.applyMigration(), (error) => codeOf(1)(error) && /newer than this engine/.test(error.message));
  assert.equal(readFileSync(configPath, 'utf8'), before);
  assert.equal(existsSync(rootKtavPath), false);
});

test('cmdMigrate --portable: bare switch, rollback conflict, portable apply, unknown field', () => {
  reset();
  writeConfig({ depth_max: 3, budget_usd: 5 });
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    state.args.portable = true;
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /--portable requires a comma-separated list/.test(e.message));
    state.args.portable = 'depth_max';
    state.args.rollback = true;
    assert.throws(() => migrate.cmdMigrate(), /--portable is only valid for migrate and migrate --check/);
    state.args.rollback = undefined;
    migrate.cmdMigrate();
    const portable = schema.parseConfigKtav(readFileSync(rootKtavPath, 'utf8'), 'config.ktav');
    assert.equal(portable.depth_max, 3, 'the chosen portable field is published to config.ktav');
    assert.equal(Object.hasOwn(schema.parseLocalKtav(readFileSync(localKtavPath, 'utf8'), 'local.ktav'), 'depth_max'), false);
    reset();
    writeConfig({ depth_max: 3 });
    state.args.portable = 'bogus';
    assert.throws(() => migrate.cmdMigrate(), /unknown or duplicate portable field/);
  } finally {
    console.log = log;
    console.error = err;
    delete state.args.check;
    delete state.args.rollback;
    delete state.args.portable;
  }
});

test('a torn (unparseable) lock file is not live: format 5 migrates to the engine format and the file is left byte-identical', () => {
  reset();
  node('theta');
  const tornPath = join(metaRoot, 'theta', 'locks', 'main.json');
  writeFile(tornPath, '{"started_at": "2000-01-01T00:00');
  const before = readFileSync(tornPath);
  writeConfig({ format_version: 5, depth_max: 3 });
  const result = migrate.applyMigration();
  assert.equal(result.from, 5);
  assert.equal(result.to, TOP);
  assert.deepEqual(result.steps.map((step) => [step.from, step.to]), STEPS(5));
  assert.equal(readFileSync(configPath, 'utf8').includes(`"format_version": ${TOP}`), true);
  assert.deepEqual(readFileSync(tornPath), before, 'the torn lock file must be left byte-identical');
});

test('cmdMigrate --check reports child-name and path-name collisions and a newer tree', () => {
  const log = console.log;
  const err = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    reset();
    meta.writeConfig({});
    node('alpha');
    node('alpha/notes');
    state.args.check = true;
    assert.deepEqual(migrate.childPathCollisions()[0].address, 'alpha/notes');
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /child-name collision\(s\) found: 1/.test(e.message));
    reset();
    meta.writeConfig({});
    writeFile(join(metaRoot, '_META', 'passport.json'), JSON.stringify({ address: '_META', children: [], sessions: {} }) + '\n');
    state.args.check = true;
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /path-name collision\(s\) found: 1/.test(e.message));
    reset();
    writeConfig({ format_version: TOP + 1 });
    state.args.check = true;
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /newer than this engine/.test(e.message));
  } finally {
    console.log = log;
    console.error = err;
    delete state.args.check;
    delete state.args.rollback;
    delete state.args.portable;
  }
});
