import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeAgent, runCli, withTempProject, writeJson, writeLock } from '../../helpers/interface/cli.js';

const now = new Date().toISOString();
const configOf = (project) => join(project, '.agents', '_meta', 'config.json');
const readConfig = (project) => JSON.parse(readFileSync(configOf(project), 'utf8'));

test('an older tree: commands warn once, migrate --check reports, migrate stamps, re-run is a no-op', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeJson(configOf(project), { depth_max: 3 });

  const tree = runCli(project, 'tree');
  assert.equal(tree.status, 0);
  assert.equal(tree.stderr.trim().split('\n').length, 1);
  assert.match(tree.stderr, /older than this engine.*migrate/);

  const check = runCli(project, 'migrate --check');
  assert.equal(check.status, 1);
  assert.match(check.stdout, /tree format: 0/);
  assert.match(check.stdout, /engine format: 1/);
  assert.match(check.stderr, /migration needed/);

  const migrated = runCli(project, 'migrate');
  assert.equal(migrated.status, 0);
  assert.match(migrated.stdout, /migrated tree format 0 -> 1/);
  assert.deepEqual(readConfig(project), { depth_max: 3, format_version: 1 });

  assert.equal(runCli(project, 'migrate --check').status, 0);
  const again = runCli(project, 'migrate');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /nothing to migrate/);
  assert.doesNotMatch(runCli(project, 'tree').stderr, /migrate/);
}));

test('a newer tree: every command refuses with exit 1 and migrate changes nothing', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeJson(configOf(project), { format_version: 2 });
  const before = readFileSync(configOf(project), 'utf8');
  for (const command of ['tree', 'migrate --check', 'migrate']) {
    const result = runCli(project, command);
    assert.equal(result.status, 1, command);
    assert.match(result.stderr, /newer than this engine/, command);
  }
  assert.equal(readFileSync(configOf(project), 'utf8'), before);
}));

test('a live node lock refuses migrate with exit 7 and writes no config', () => withTempProject((project) => {
  makeAgent(project, 'root');
  writeLock(project, 'root', 'main', { started_at: now, call: 'send', session: 'main', token: `${process.pid}-1` });
  const result = runCli(project, 'migrate');
  assert.equal(result.status, 7);
  assert.match(result.stderr, /node lock\(s\) are live/);
  assert.equal(existsSync(configOf(project)), false);
}));
