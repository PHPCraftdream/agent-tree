// In-process tests for the tree format gate and `migrate` output (coordination/format.js, views/migrate.js).
// They run the functions on a temporary tree (the fixture sets the tree root before the modules load).
// The spawned-engine tests of the same behavior do not count for coverage, so these cover the rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-cover-format-');
useAgentsRoot(root);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');
const migrate = await import('../../../../skills/agent-new/assets/lib/views/migrate.js');

const TOP = format.ENGINE_FORMAT_VERSION;
const metaRoot = join(root, '_meta');
const configPath = join(metaRoot, 'config.json');
const long = '2000-01-01T00:00:00.000Z';

function reset() { rmSync(metaRoot, { recursive: true, force: true }); }
function writeFile(path, text) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); }
function writeConfig(value) { writeFile(configPath, JSON.stringify(value, null, 2) + '\n'); }
function readConfig() { return JSON.parse(readFileSync(configPath, 'utf8')); }
function node(address) {
  writeFile(join(metaRoot, ...address.split('/'), 'passport.json'), JSON.stringify({ address, children: [], sessions: {} }) + '\n');
}
function lockFile(address, session, value) {
  writeFile(join(metaRoot, ...address.split('/'), 'locks', `${session}.json`), JSON.stringify(value) + '\n');
}
const codeOf = (code) => (error) => error instanceof state.EngineDie && error.code === code;

// Captures console.log / console.error for one call.
function capture(fn) {
  const out = [];
  const err = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...parts) => out.push(parts.join(' '));
  console.error = (...parts) => err.push(parts.join(' '));
  try {
    fn();
  } finally {
    console.log = realLog;
    console.error = realError;
  }
  return { out, err };
}

test('a config that cannot be parsed, or is not an object, refuses with exit 1', () => {
  reset();
  writeFile(configPath, '{ not json');
  assert.throws(() => format.readRawConfig(), (e) => codeOf(1)(e) && /corrupt and cannot be parsed/.test(e.message));
  writeFile(configPath, '[1, 2]\n');
  assert.throws(() => format.readRawConfig(), (e) => codeOf(1)(e) && /not a JSON object/.test(e.message));
  writeFile(configPath, '5\n');
  assert.throws(() => format.readTreeFormat(), codeOf(1));
  reset();
  assert.equal(format.readRawConfig(), null);
});

test('readTreeFormat refuses a negative or non-integer format_version', () => {
  reset();
  writeConfig({ format_version: 1.5 });
  assert.throws(() => format.readTreeFormat(), (e) => codeOf(1)(e) && /non-negative integer/.test(e.message));
});

test('treeHasNodes and treeIsEmpty: a tree is empty until it has a config or a passport', () => {
  reset();
  assert.equal(format.treeHasNodes(), false);
  assert.equal(format.treeIsEmpty(), true);
  writeConfig({ depth_max: 3 });
  assert.equal(format.treeIsEmpty(), false);
  reset();
  node('alpha');
  assert.equal(format.treeHasNodes(), true);
  assert.equal(format.treeIsEmpty(), false);
});

test('treeAddresses lists every node and every locks folder once, sorted', () => {
  reset();
  node('beta');
  lockFile('alpha', 'main', { started_at: long, call: 'send', session: 'main', token: '2147483000-1' });
  assert.deepEqual(format.treeAddresses(), ['alpha', 'beta']);
});

test('stampFirstBirth stamps a fresh tree once; a stamped tree is left alone', () => {
  reset();
  format.stampFirstBirth('alpha');
  assert.equal(readConfig().format_version, TOP);
  writeConfig({ format_version: 3, depth_max: 2 });
  format.stampFirstBirth('alpha');
  assert.deepEqual(readConfig(), { format_version: 3, depth_max: 2 });
});

test('stampFirstBirth does not fail the birth when the stamp cannot be written', () => {
  reset();
  mkdirSync(configPath, { recursive: true }); // config.json is a folder: reading it fails
  const { err } = capture(() => format.stampFirstBirth('alpha'));
  assert.equal(err.length, 1);
  assert.match(err[0], /could not stamp the tree format after the first birth on alpha/);
  rmSync(configPath, { recursive: true, force: true });
});

test('wakesANode names every command that runs a backend call, and no other', () => {
  const wakes = [['new'], ['send'], ['up'], ['relay'], ['delegate', 'task'], ['compact'], ['session', 'new'], ['area', 'approve']];
  for (const [command, sub] of wakes) assert.equal(format.wakesANode(command, sub), true, command);
  for (const [command, sub] of [['session', 'list'], ['area', 'list'], ['status'], ['migrate']]) {
    assert.equal(format.wakesANode(command, sub), false, command);
  }
});

test('refuseWakeOnOldTree: a wake on an old tree that has nodes is refused, with the command named', () => {
  const old = { readFormat: () => TOP - 1, hasNodes: () => true };
  assert.throws(() => format.refuseWakeOnOldTree('send', undefined, old), (e) => codeOf(1)(e) && /"send" wakes a node/.test(e.message));
  assert.throws(() => format.refuseWakeOnOldTree('session', 'new', old), (e) => codeOf(1)(e) && /"session new" wakes a node/.test(e.message));
  assert.equal(format.refuseWakeOnOldTree('status', undefined, old), undefined);
  assert.equal(format.refuseWakeOnOldTree('send', undefined, { readFormat: () => TOP, hasNodes: () => true }), undefined);
  assert.equal(format.refuseWakeOnOldTree('send', undefined, { readFormat: () => 0, hasNodes: () => false }), undefined);
});

test('checkTreeFormat: a newer tree is refused; an older non-empty tree warns once; a migrate command is never gated', () => {
  const lines = [];
  const writeError = (line) => lines.push(line);
  assert.throws(() => format.checkTreeFormat('send', { readFormat: () => TOP + 1, writeError }), (e) => codeOf(1)(e) && /newer than this engine/.test(e.message));
  format.checkTreeFormat('send', { readFormat: () => TOP - 1, isEmpty: () => false, writeError });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /older than this engine.*migrate --check/);
  format.checkTreeFormat('send', { readFormat: () => TOP - 1, isEmpty: () => true, writeError });
  format.checkTreeFormat('migrate', { readFormat: () => TOP + 1, writeError });
  format.checkTreeFormat('send', { readFormat: () => TOP, writeError });
  assert.equal(lines.length, 1, 'no warning for an empty tree, a migrate, or a current tree');
});

test('migrationPlan: an unknown step is refused; runMigrationStep stamps the step target last', () => {
  assert.throws(() => format.migrationPlan(0, TOP + 1), (e) => codeOf(1)(e) && /No migration step from format \d+ to \d+/.test(e.message));
  reset();
  const seen = [];
  format.runMigrationStep({ to: 3, run: (addresses) => seen.push(addresses) }, ['alpha']);
  assert.deepEqual(seen, [['alpha']]);
  assert.equal(readConfig().format_version, 3);
});

test('the legacy cell lock step removes only the old lock.json files', () => {
  reset();
  node('alpha');
  writeFile(join(metaRoot, 'alpha', 'lock.json'), '{}\n');
  format.MIGRATION_STEPS[0].run(['alpha', 'beta']);
  assert.equal(existsSync(join(metaRoot, 'alpha', 'lock.json')), false);
  assert.equal(existsSync(join(metaRoot, 'alpha', 'passport.json')), true);
});

test('newerTreeMessage names both formats and says what to do', () => {
  assert.match(format.newerTreeMessage(9), /format 9, newer than this engine \(format \d+\)/);
});

test('cmdMigrate --check: a current tree is up to date; an older one names the steps; a newer one is refused', () => {
  reset();
  writeConfig({ format_version: TOP });
  state.args.check = true;
  try {
    const current = capture(() => migrate.cmdMigrate());
    assert.deepEqual(current.out, [`tree format: ${TOP}`, `engine format: ${TOP}`, 'up to date: no migration needed']);

    writeConfig({ format_version: TOP - 1 });
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /migration needed: run "migrate"/.test(e.message));
    writeConfig({ format_version: TOP + 1 });
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /newer than this engine/.test(e.message));
  } finally {
    delete state.args.check;
  }
});

test('cmdMigrate: a tree already at the engine format says so; an old tree with a node is migrated and reports the steps', () => {
  reset();
  writeConfig({ format_version: TOP });
  assert.deepEqual(capture(() => migrate.cmdMigrate()).out, [`tree format is ${TOP} (engine ${TOP}): nothing to migrate`]);

  reset();
  node('alpha');
  writeConfig({ depth_max: 3 });
  const { out } = capture(() => migrate.cmdMigrate());
  assert.equal(out.length, 1);
  assert.match(out[0], new RegExp(`^migrated tree format 0 -> ${TOP}: `));
  assert.equal(readConfig().format_version, TOP);
  assert.equal(readConfig().depth_max, 3);
});

test('cmdMigrate refuses with exit 7 while a node lock is live', () => {
  reset();
  node('alpha');
  writeConfig({ format_version: TOP - 1 });
  lockFile('alpha', 'main', { started_at: new Date().toISOString(), call: 'send', session: 'main', token: `${process.pid}-1` });
  assert.throws(() => migrate.cmdMigrate(), codeOf(7));
  assert.equal(readConfig().format_version, TOP - 1, 'nothing changed');
});
