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

// Every format number below is derived from the engine constant: a bump moves them together.
const TOP = format.ENGINE_FORMAT_VERSION;
const STEPS = (from) => Array.from({ length: TOP - from }, (_, v) => [from + v, from + v + 1]);

const metaRoot = join(root, '_meta');
const configPath = join(metaRoot, 'config.json');
const now = new Date().toISOString();
const long = '2000-01-01T00:00:00.000Z';

function reset() { rmSync(metaRoot, { recursive: true, force: true }); }
function writeFile(path, text) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); }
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

test('applyMigration stamps the engine format, removes legacy cell lock.json, keeps other config keys', () => {
  reset();
  node('alpha');
  writeFile(join(metaRoot, 'alpha', 'lock.json'), '{}\n');
  writeConfig({ depth_max: 3 });
  const result = migrate.applyMigration();
  assert.deepEqual([result.from, result.to, result.steps.length], [0, TOP, TOP]);
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(config.format_version, TOP);
  assert.equal(config.depth_max, 3);
  assert.equal(existsSync(join(metaRoot, 'alpha', 'lock.json')), false);
  assert.equal(existsSync(join(metaRoot, 'alpha', 'passport.json')), true);
});

test('format 5 -> 6 migrate warns on stderr and changes only the format stamp', () => {
  reset();
  node('alpha');
  const promptPath = join(root, 'alpha', 'prompts', 'old.md');
  const privatePromptPath = join(metaRoot, 'prompts', 'alpha', 'private.md');
  writeFile(promptPath, 'legacy tracked prompt\n');
  writeFile(privatePromptPath, 'private prompt\n');
  writeConfig({ format_version: 5, depth_max: 3, prompt_journal: 'on' });
  const configBefore = JSON.parse(readFileSync(configPath, 'utf8'));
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
  assert.match(stdout[0], /^migrated tree format 5 -> 6:/);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { ...configBefore, format_version: 6 });
  assert.equal(readFileSync(promptPath, 'utf8'), 'legacy tracked prompt\n');
  assert.equal(readFileSync(privatePromptPath, 'utf8'), 'private prompt\n');
});

test('a second migrate run is a no-op that leaves config bytes unchanged', () => {
  reset();
  node('alpha');
  writeConfig({ depth_max: 3 });
  migrate.applyMigration();
  const before = readFileSync(configPath, 'utf8');
  const again = migrate.applyMigration();
  assert.equal(again.steps.length, 0);
  assert.equal(readFileSync(configPath, 'utf8'), before);
});

test('a live node lock refuses the whole run with exit 7 and changes nothing', () => {
  reset();
  node('beta');
  lockFile('beta', 'main', { started_at: now, call: 'send', session: 'main', token: `${process.pid}-1` });
  node('gamma');
  writeFile(join(metaRoot, 'gamma', 'lock.json'), '{}\n');
  writeConfig({ depth_max: 3 });
  assert.throws(() => migrate.applyMigration(), (error) => codeOf(7)(error) && /node lock\(s\) are live/.test(error.message));
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).format_version, undefined);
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
});
