// In-process tests for the tree format gate and `migrate` output (coordination/format.js, views/cold/migrate.js).
// They run the functions on a temporary tree (the fixture sets the tree root before the modules load).
// The spawned-engine tests of the same behavior do not count for coverage, so these cover the rest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox } from '../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-cover-format-');
// The engine reads the subcommand once, at import: 'config set' makes cmdConfig's set path reachable here.
process.argv = [process.execPath, 'agent-tree', 'config', 'set', '--agents-root', root];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const format = await import('../../../../skills/agent-new/assets/lib/coordination/format.js');
const migrate = await import('../../../../skills/agent-new/assets/lib/views/cold/migrate.js');
const config = await import('../../../../skills/agent-new/assets/lib/views/display/config.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');

const TOP = format.ENGINE_FORMAT_VERSION;
const metaRoot = join(root, '_meta');
const configPath = join(metaRoot, 'config.json');
const ktavPath = join(root, 'config.ktav');
const localKtavPath = join(metaRoot, 'local.ktav');
const long = '2000-01-01T00:00:00.000Z';

function reset() {
  rmSync(metaRoot, { recursive: true, force: true });
  rmSync(ktavPath, { force: true });
}
function writeFile(path, text) { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); }
// LEGACY seeding: a raw old-layout config.json (format <= 6).
function writeConfig(value) { writeFile(configPath, JSON.stringify(value, null, 2) + '\n'); }
function readConfig() { return JSON.parse(readFileSync(configPath, 'utf8')); }
// The new-format fence carries ONLY the format; effective values come from meta.readConfig().
function readFence() { return JSON.parse(readFileSync(configPath, 'utf8')); }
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

test('stampFirstBirth bootstraps a fresh format-7 tree (fence + config.ktav); a legacy stamped tree is left alone', () => {
  reset();
  format.stampFirstBirth('alpha');
  assert.deepEqual(readFence(), { format_version: TOP }, 'the fence carries only the format');
  assert.equal(meta.readConfig().format_version, TOP);
  assert.equal(existsSync(ktavPath), true);
  reset();
  writeConfig({ format_version: 3, depth_max: 2 });
  format.stampFirstBirth('alpha');
  assert.deepEqual(readConfig(), { format_version: 3, depth_max: 2 }, 'legacy tree untouched');
  assert.equal(existsSync(ktavPath), false, 'no Ktav bootstrap on an already-stamped legacy tree');
});

test('stampFirstBirth does not fail the birth when the stamp cannot be written', () => {
  reset();
  mkdirSync(configPath, { recursive: true }); // config.json is a folder: reading it fails
  const { err } = capture(() => format.stampFirstBirth('alpha'));
  assert.equal(err.length, 1);
  assert.match(err[0], /could not stamp the tree format after the first birth on alpha/);
  assert.equal(existsSync(ktavPath), false, 'a failed stamp leaves no partial Ktav bootstrap');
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
  meta.writeConfig({}); // a current tree is the full Ktav layout, not a bare fence
  state.args.check = true;
  try {
    const current = capture(() => migrate.cmdMigrate());
    assert.deepEqual(current.out, [`tree format: ${TOP}`, `engine format: ${TOP}`, 'up to date: no migration needed']);

    reset();
    writeConfig({ format_version: TOP - 1 });
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /migration needed: run "migrate"/.test(e.message));
    reset();
    writeConfig({ format_version: TOP + 1 });
    assert.throws(() => migrate.cmdMigrate(), (e) => codeOf(1)(e) && /newer than this engine/.test(e.message));
  } finally {
    delete state.args.check;
  }
});

test('cmdMigrate --check diagnoses pre-existing child-name collisions read-only and leaves nodes readable', () => {
  reset();
  meta.writeConfig({});
  node('backend');
  node('backend/notes');
  node('backend/worker');
  const configBefore = readFileSync(configPath, 'utf8');
  const collidedBefore = readFileSync(join(metaRoot, 'backend', 'notes', 'passport.json'), 'utf8');
  assert.deepEqual(migrate.childPathCollisions(), [
    { address: 'backend/notes', index: 1, parent: 'backend', segment: 'notes', reserved: 'notes' },
  ]);
  state.args.check = true;
  try {
    const { out } = capture(() => assert.throws(
      () => migrate.cmdMigrate(),
      (e) => codeOf(1)(e) && /child-name collision\(s\) found: 1/.test(e.message),
    ));
    assert.ok(out.some((line) => /child-name collision: node "backend\/notes".*reserved path "backend\/notes"/.test(line)), out.join('\n'));
    assert.equal(out.some((line) => /backend\/worker/.test(line)), false);
  } finally {
    delete state.args.check;
  }
  assert.equal(readFileSync(configPath, 'utf8'), configBefore, 'config untouched');
  assert.equal(readFileSync(join(metaRoot, 'backend', 'notes', 'passport.json'), 'utf8'), collidedBefore, 'collided node not renamed or moved');
  assert.equal(existsSync(join(metaRoot, 'backend', 'worker', 'passport.json')), true, 'unaffected node still readable');
});

test('cmdMigrate --check diagnoses nested collisions read-only and leaves legacy nodes readable', () => {
  reset();
  meta.writeConfig({});
  node('alpha');
  node('alpha/notes');
  node('alpha/worker');
  assert.deepEqual(migrate.childPathCollisions(), [
    { address: 'alpha/notes', index: 1, parent: 'alpha', segment: 'notes', reserved: 'notes' },
  ]);
  const before = {
    config: readFileSync(configPath, 'utf8'),
    collided: readFileSync(join(metaRoot, 'alpha', 'notes', 'passport.json'), 'utf8'),
  };
  state.args.check = true;
  try {
    const { out } = capture(() => assert.throws(
      () => migrate.cmdMigrate(),
      (e) => codeOf(1)(e) && /child-name collision\(s\) found: 1/.test(e.message),
    ));
    assert.ok(out.some((line) => /child-name collision: node "alpha\/notes".*reserved path "alpha\/notes"/.test(line)), out.join('\n'));
    assert.equal(out.some((line) => /alpha\/worker/.test(line)), false, 'unaffected node not reported');
  } finally {
    delete state.args.check;
  }
  assert.equal(readFileSync(configPath, 'utf8'), before.config, 'config untouched');
  assert.equal(readFileSync(join(metaRoot, 'alpha', 'notes', 'passport.json'), 'utf8'), before.collided, 'collided node remains readable');
  assert.equal(state.passportPath('alpha/notes'), join(metaRoot, 'alpha', 'notes', 'passport.json'));
  assert.doesNotThrow(() => state.assertValidAddress('alpha/notes'));
  assert.equal(readFileSync(join(metaRoot, 'alpha', 'worker', 'passport.json'), 'utf8'), JSON.stringify({ address: 'alpha/worker', children: [], sessions: {} }) + '\n', 'unaffected node still readable');
});

test('cmdMigrate: a Ktav tree says so; an old tree with a node is migrated to 7 with the fence-only layout', () => {
  reset();
  meta.writeConfig({});
  assert.deepEqual(capture(() => migrate.cmdMigrate()).out, [`tree format is ${TOP} (engine ${TOP}): nothing to migrate`]);

  reset();
  node('alpha');
  writeConfig({ depth_max: 3 }); // legacy layout, implicit format 0
  const { out } = capture(() => migrate.cmdMigrate());
  assert.equal(out.length, 1);
  assert.match(out[0], new RegExp(`^migrated tree format 0 -> ${TOP}: `));
  assert.deepEqual(readFence(), { format_version: TOP }, 'the fence carries only the format');
  assert.equal(meta.readConfig().format_version, TOP);
  assert.equal(meta.readConfig().depth_max, 3, 'legacy settings stay private in local.ktav');
  assert.equal(existsSync(ktavPath), true);
  assert.equal(existsSync(localKtavPath), true, 'legacy settings stay in the private local.ktav');
});

test('cmdMigrate refuses with exit 7 while a node lock is live', () => {
  reset();
  node('alpha');
  writeConfig({ format_version: TOP - 1 });
  lockFile('alpha', 'main', { started_at: new Date().toISOString(), call: 'send', session: 'main', token: `${process.pid}-1` });
  assert.throws(() => migrate.cmdMigrate(), codeOf(7));
  assert.equal(readConfig().format_version, TOP - 1, 'nothing changed');
});


// cmdConfig (set path) and cmdRequestLimit, in process. The engine reads the subcommand at import: 'config set'.
test('config set: no setting is a usage error; a bad cell-commits or prompt-journal value is refused before anything is written', () => {
  reset();
  writeConfig({ depth_max: 3 });
  assert.throws(() => config.cmdConfig(), (e) => codeOf(1)(e) && /config set requires at least one of/.test(e.message));
  state.args['cell-commits'] = 'sometimes';
  assert.throws(() => config.cmdConfig(), (e) => codeOf(1)(e) && /cell-commits/.test(e.message));
  delete state.args['cell-commits'];
  state.args['prompt-journal'] = 'maybe';
  assert.throws(() => config.cmdConfig(), (e) => codeOf(1)(e) && /--prompt-journal takes legacy on or off/.test(e.message));
  delete state.args['prompt-journal'];
  assert.deepEqual(readConfig(), { depth_max: 3 }, 'nothing written');
});

test('config set refuses every setting on format 5 with nodes without changing config bytes', () => {
  for (const value of ['on', 'off']) {
    reset();
    writeConfig({ format_version: 5, prompt_journal: true, depth_max: 3 });
    node('alpha');
    const before = readFileSync(configPath);
    state.args['prompt-journal'] = value;
    assert.throws(() => config.cmdConfig(), (e) => codeOf(1)(e)
      && new RegExp(`requires an existing tree to be migrated to format ${TOP} first`).test(e.message));
    delete state.args['prompt-journal'];
    assert.deepEqual(readFileSync(configPath), before, `legacy --prompt-journal ${value} leaves config byte-for-byte unchanged`);
    assert.equal(existsSync(join(metaRoot, 'locks')), false, 'refusal does not persist a config mutex lock');
  }
});

test('config set allows an empty tree and bootstraps the format-7 layout immediately; its first birth is then a no-op', () => {
  reset();
  state.args['depth-max'] = '4';
  capture(() => config.cmdConfig());
  delete state.args['depth-max'];
  assert.deepEqual(readFence(), { format_version: TOP }, 'the empty tree bootstrap writes the fence right away');
  assert.equal(meta.readConfig().depth_max, 4);
  assert.equal(meta.readConfig().format_version, TOP);
  assert.equal(existsSync(ktavPath), true);
  assert.equal(format.treeHasNodes(), false);
  format.stampFirstBirth('alpha');
  assert.deepEqual(readFence(), { format_version: TOP }, 'the first birth finds the tree already stamped');
  assert.equal(meta.readConfig().depth_max, 4);
});

test('config set: a valid set writes the settings and prints the resulting config', () => {
  reset();
  meta.writeConfig({ depth_max: 3 }); // seed a current format-7 tree
  state.args['cell-commits'] = 'off';
  state.args['prompt-journal'] = 'off';
  state.args['depth-max'] = '5';
  const { out } = capture(() => config.cmdConfig());
  delete state.args['cell-commits'];
  delete state.args['prompt-journal'];
  delete state.args['depth-max'];
  const printed = JSON.parse(out.join('\n'));
  assert.equal(printed.depth_max, 5);
  assert.equal(printed.cell_commits, 'off');
  assert.equal(printed.prompt_retention, 'off');
  assert.equal(Object.hasOwn(printed, 'prompt_journal'), false);
  assert.deepEqual(meta.readConfig(), printed, 'the printed JSON is the effective merged config');
  assert.deepEqual(readFence(), { format_version: TOP }, 'the fence still carries only the format');
  assert.equal(existsSync(localKtavPath), true, 'prompt retention is a private local-layer setting');
});

test('request-limit: refusals for missing values, an unknown field and an unknown agent; a valid request is recorded and exits 5', () => {
  reset();
  writeFile(join(metaRoot, 'lim', 'passport.json'), JSON.stringify({ address: 'lim', parent: null, children: [], sessions: {}, pending_requests: [] }) + '\n');
  state.args._ = ['lim'];
  assert.throws(() => config.cmdRequestLimit(), (e) => codeOf(1)(e) && /Usage: request-limit/.test(e.message));
  state.args.field = 'nope';
  state.args.value = '2';
  assert.throws(() => config.cmdRequestLimit(), (e) => codeOf(1)(e) && /Unknown field "nope"/.test(e.message));
  state.args._ = ['ghost'];
  state.args.field = 'depth_max';
  assert.throws(() => config.cmdRequestLimit(), codeOf(3));
  state.args._ = ['lim'];
  state.args.field = 'fanout_max';
  state.args.value = '7';
  state.args.reason = 'busy';
  const { out } = capture(() => assert.throws(() => config.cmdRequestLimit(), codeOf(5)));
  assert.match(out.join(' '), /Request recorded, limit NOT changed\. Relay this to the user/);
  const pending = JSON.parse(readFileSync(join(metaRoot, 'lim', 'passport.json'), 'utf8')).pending_requests;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].field, 'fanout_max');
  assert.equal(pending[0].value, 7);
  assert.equal(pending[0].reason, 'busy');
  for (const key of ['field', 'value', 'reason']) delete state.args[key];
});

// cmdConfig and cmdLimits with the subcommand passed explicitly (a seam; the dispatcher passes none).
test('config: get prints the config; an unknown subcommand is a usage error', () => {
  reset();
  meta.writeConfig({ depth_max: 3 });
  const { out } = capture(() => config.cmdConfig('get'));
  assert.equal(JSON.parse(out.join('\n')).depth_max, 3);
  assert.equal(JSON.parse(out.join('\n')).format_version, TOP);
  assert.throws(() => config.cmdConfig('bogus'), (e) => codeOf(1)(e) && /Usage: config get/.test(e.message));
});

test('limits approve: the limit changes and the pending request for it is cleared; another subcommand is refused', () => {
  reset();
  writeFile(join(metaRoot, 'lim2', 'passport.json'), JSON.stringify({
    address: 'lim2', parent: null, children: [], sessions: {}, limits: {}, state: 'live',
    pending_requests: [{ field: 'fanout_max', value: 9 }, { field: 'depth_max', value: 4 }],
  }) + '\n');
  state.args._ = ['limits', 'lim2'];
  state.args.field = 'fanout_max';
  state.args.value = '9';
  const { out } = capture(() => config.cmdLimits('approve'));
  assert.equal(out.join(' '), 'Approved: lim2.limits.fanout_max = 9');
  const meta = JSON.parse(readFileSync(join(metaRoot, 'lim2', 'passport.json'), 'utf8'));
  assert.equal(meta.limits.fanout_max, 9);
  assert.deepEqual(meta.pending_requests, [{ field: 'depth_max', value: 4 }]);
  assert.throws(() => config.cmdLimits('set'), (e) => codeOf(1)(e) && /Usage: limits approve/.test(e.message));
  for (const key of ['field', 'value']) delete state.args[key];
});
