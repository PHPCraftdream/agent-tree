import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { makeAgent, runCli, withTempProject, writeJson, writeLock } from '../../helpers/interface/cli.js';
import { ENGINE_FORMAT_VERSION } from '../../../../skills/agent-new/assets/lib/coordination/format.js';

// Format numbers come from the engine constant, so a bump changes no expectation here.
const NEWER = ENGINE_FORMAT_VERSION + 1;

const now = new Date().toISOString();
const configOf = (project) => join(project, '.agents', '_meta', 'config.json');
const ktavOf = (project) => join(project, '.agents', 'config.ktav');
const localKtavOf = (project) => join(project, '.agents', '_meta', 'local.ktav');
const fenceOf = (project) => JSON.parse(readFileSync(configOf(project), 'utf8'));

// Demote a helper-made (format 7) tree to a raw legacy layout: the fence becomes
// the whole config and the Ktav layers are removed, so the engine reads format 0/6.
function writeLegacyTreeConfig(project, value) {
  rmSync(ktavOf(project), { force: true });
  rmSync(localKtavOf(project), { force: true });
  writeJson(configOf(project), value);
}

test('an older tree: commands warn once, migrate --check reports, migrate stamps, re-run is a no-op', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLegacyTreeConfig(project, { depth_max: 3 });

  const tree = runCli(project, 'tree');
  assert.equal(tree.status, 0);
  assert.equal(tree.stderr.trim().split('\n').length, 1);
  assert.match(tree.stderr, /older than this engine.*migrate/);

  const check = runCli(project, 'migrate --check');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /tree format: 0/);
  assert.ok(check.stdout.includes(`engine format: ${ENGINE_FORMAT_VERSION}`), check.stdout);
  assert.match(check.stderr, /migration needed/);

  const migrated = runCli(project, 'migrate');
  assert.equal(migrated.status, 0);
  assert.ok(migrated.stdout.includes(`migrated tree format 0 -> ${ENGINE_FORMAT_VERSION}`), migrated.stdout);
  assert.deepEqual(fenceOf(project), { format_version: ENGINE_FORMAT_VERSION }, 'the fence carries only the format');
  assert.equal(existsSync(ktavOf(project)), true, 'portable settings moved to config.ktav');
  const effective = JSON.parse(runCli(project, 'config get').stdout);
  assert.equal(effective.depth_max, 3, 'the legacy depth_max survives the settings move');
  assert.equal(effective.format_version, ENGINE_FORMAT_VERSION);
  assert.equal(readFileSync(ktavOf(project), 'utf8').includes('depth_max'), false, 'legacy settings are not silently published');
  assert.equal(existsSync(localKtavOf(project)), true, 'legacy settings stay in the private local.ktav');
  assert.match(readFileSync(localKtavOf(project), 'utf8'), /depth_max: 3/);

  assert.equal(runCli(project, 'migrate --check').status, 0);
  const again = runCli(project, 'migrate');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /nothing to migrate/);
  assert.doesNotMatch(runCli(project, 'tree').stderr, /migrate/);
}));

test('a newer tree: every command refuses with exit 1 and migrate changes nothing', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLegacyTreeConfig(project, { format_version: NEWER });
  const before = readFileSync(configOf(project), 'utf8');
  for (const command of ['tree', 'migrate --check', 'migrate']) {
    const result = runCli(project, command);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /newer than this engine/, command);
  }
  assert.equal(readFileSync(configOf(project), 'utf8'), before);
}));

test('a live node lock refuses a legacy-tree migrate with exit 7 and writes nothing', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLegacyTreeConfig(project, { format_version: ENGINE_FORMAT_VERSION - 1 });
  const before = readFileSync(configOf(project), 'utf8');
  writeLock(project, 'root', 'main', { started_at: now, call: 'send', session: 'main', token: `${process.pid}-1` });
  const result = runCli(project, 'migrate');
  assert.equal(result.status, 7);
  assert.match(result.stderr, /node lock\(s\) are live/);
  assert.equal(readFileSync(configOf(project), 'utf8'), before, 'the legacy config is untouched');
}));

test('migrate --rollback refuses for Git reasons before it changes profiles or settings', () => withTempProject((project) => {
  makeAgent(project, 'root');
  const passport = join(project, '.agents', '_meta', 'root', 'passport.json');
  writeLegacyTreeConfig(project, { format_version: ENGINE_FORMAT_VERSION - 1 });
  writeJson(passport, { ...JSON.parse(readFileSync(passport, 'utf8')), model: 'm1', effort: 'low' });
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: project }).status, 0);
  const migrated = runCli(project, 'migrate');
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /migrated portable profiles and local activation/);

  const bytes = () => [passport, localKtavOf(project), ktavOf(project), configOf(project)].map((path) => readFileSync(path, 'utf8'));
  const before = bytes();
  const refused = runCli(project, 'migrate --rollback');
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /is not ignored by the project git/);
  assert.deepEqual(bytes(), before);
}));

test('migrate --rollback restores the legacy config bytes; a second rollback is a no-op; config set refuses the rolled-back legacy tree', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLegacyTreeConfig(project, { format_version: ENGINE_FORMAT_VERSION - 1, depth_max: 3, prompt_retention: 'off' });
  const legacyBytes = readFileSync(configOf(project), 'utf8');

  assert.equal(runCli(project, 'migrate').status, 0);
  assert.deepEqual(fenceOf(project), { format_version: ENGINE_FORMAT_VERSION });
  assert.notEqual(readFileSync(configOf(project), 'utf8'), legacyBytes);

  const back = runCli(project, 'migrate --rollback');
  assert.equal(back.status, 0);
  assert.match(back.stdout, /rolled back settings migration/);
  assert.equal(readFileSync(configOf(project), 'utf8'), legacyBytes, 'rollback restores the original legacy bytes exactly');

  const again = runCli(project, 'migrate --rollback');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /settings rollback is already complete/);
  assert.equal(readFileSync(configOf(project), 'utf8'), legacyBytes);

  const refused = runCli(project, 'config set --depth-max 5');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, new RegExp(`migrated to format ${ENGINE_FORMAT_VERSION} first`));
  assert.equal(readFileSync(configOf(project), 'utf8'), legacyBytes, 'the refusal writes nothing');
}));

test('migrate --portable publishes only the owner-selected legacy fields', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLegacyTreeConfig(project, { depth_max: 3, budget_usd: 5 });
  const migrated = runCli(project, 'migrate --portable depth_max');
  assert.equal(migrated.status, 0, migrated.stderr);
  const portable = readFileSync(ktavOf(project), 'utf8');
  assert.match(portable, /depth_max: 3/);
  assert.equal(portable.includes('budget_usd'), false);
  const local = readFileSync(localKtavOf(project), 'utf8');
  assert.match(local, /budget_usd: 5/);
  const effective = JSON.parse(runCli(project, 'config get').stdout);
  assert.equal(effective.depth_max, 3);
  assert.equal(effective.budget_usd, 5);
  const bad = runCli(project, 'migrate --portable nope');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /unknown or duplicate portable field/);
  const missing = runCli(project, 'migrate --portable');
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /--portable requires a comma-separated list/);
  const combo = runCli(project, 'migrate --rollback --portable depth_max');
  assert.equal(combo.status, 1);
  assert.match(combo.stderr, /--portable is only valid for migrate and migrate --check/);
}));
