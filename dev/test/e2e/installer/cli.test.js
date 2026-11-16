import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tempRoot, runInstaller } from '../../helpers/installer/fixtures.js';

const NO_DETECT = ['--no-experimental-detect-module'];

test('CLI command surface and scope guards', (t) => {
  const root = tempRoot(t);
  const noArgs = spawnSync(process.execPath, [join(ROOT, 'installer', 'bin', 'subagent-tree.js')], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(noArgs.status, 0);
  assert.match(noArgs.stdout || '', /Usage:/);

  assert.equal(runInstaller(['help', '--cwd', root], root).status, 0);
  const version = runInstaller(['version', '--cwd', root], root);
  assert.equal(version.status, 0);
  assert.match(version.stdout, /subagent-tree 0\.1\.0 skills=2/);

  const unknown = runInstaller(['frobnicate', '--cwd', root], root);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown subcommand/);

  const badFlag = runInstaller(['install', '--bogus', '--cwd', root], root);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /^subagent-tree install:/);

  const exclusive = runInstaller(['install', '--global', '--local', '--cwd', root], root);
  assert.equal(exclusive.status, 1);
  assert.match(exclusive.stderr, /mutually exclusive/);

  const globalCwd = runInstaller(['install', '--global', '--cwd', root], root);
  assert.equal(globalCwd.status, 1);

  const local = runInstaller(['install', '--local', '--cwd', root], root);
  assert.equal(local.status, 1);
  assert.match(local.stderr, /refusing to create/);
});

test('install ships bundled trees, healthy state, and byte-identical engine', (t) => {
  const root = tempRoot(t);
  const installed = runInstaller(['install', '--cwd', root], root);
  assert.equal(installed.status, 0);
  assert.match(installed.stdout, /skills: wrote 2/);

  const skills = join(root, '.claude', 'skills');
  const agent = join(skills, 'agent');
  const agentNew = join(skills, 'agent-new');
  const engine = join(agentNew, 'assets', 'agent-tree.js');
  for (const file of [
    join(agent, 'SKILL.md'),
    join(agentNew, 'SKILL.md'),
    engine,
    join(agentNew, 'assets', 'package.json'),
    join(agentNew, 'assets', 'backends', 'claude.js'),
    join(agentNew, 'assets', 'commands', 'dispatch.js'),
  ]) assert.ok(existsSync(file), `${file} should be installed`);
  assert.ok(readdirSync(join(agentNew, 'assets', 'lib')).length > 0);
  assert.doesNotThrow(() => JSON.parse(readFileSync(join(agentNew, 'assets', 'package.json'), 'utf8')));

  const bundled = readFileSync(join(ROOT, 'skills', 'agent-new', 'assets', 'agent-tree.js'));
  assert.deepEqual(readFileSync(engine), bundled);

  const probe = spawnSync(process.execPath, [...NO_DETECT, '--eval', 'process.exit(0);'], { encoding: 'utf8' });
  const strict = probe.status === 0;
  const engineRun = (extra, target = engine) => spawnSync(
    process.execPath,
    [...(strict ? NO_DETECT : []), target, ...extra],
    { encoding: 'utf8' },
  );
  const started = engineRun([]);
  assert.equal(started.status, 1);
  assert.match(String(started.stderr), /Commands: new, send/);

  const copy = tempRoot(t, 'installer-engine-copy-');
  cpSync(join(agentNew, 'assets'), join(copy, 'assets'), { recursive: true });
  rmSync(join(copy, 'assets', 'package.json'));
  const broken = engineRun([], join(copy, 'assets', 'agent-tree.js'));
  if (strict) {
    assert.ok(!String(broken.stderr).includes('Commands: new, send'));
  }

  const doctor = runInstaller(['doctor', '--cwd', root], root);
  assert.equal(doctor.status, 0);
  assert.match(doctor.stdout, /mine:/);
  rmSync(join(agentNew, 'assets', 'package.json'));
  assert.equal(runInstaller(['doctor', '--cwd', root], root).status, 1);
});

test('list supports table and JSON output', (t) => {
  const root = tempRoot(t);
  assert.equal(runInstaller(['install', '--cwd', root], root).status, 0);

  const table = runInstaller(['list', '--cwd', root], root);
  assert.equal(table.status, 0);
  assert.match(table.stdout, /NAME/);
  assert.match(table.stdout, /agent\/SKILL\.md/);

  const json = runInstaller(['list', '--cwd', root, '--json'], root);
  assert.equal(json.status, 0);
  const rows = json.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.ok('name' in row);
    assert.ok('kind' in row);
    assert.ok('state' in row);
  }
});

test('uninstall removes installed skills and fresh uninstall is a no-op', (t) => {
  const root = tempRoot(t);
  assert.equal(runInstaller(['install', '--cwd', root], root).status, 0);
  const removed = runInstaller(['uninstall', '--cwd', root], root);
  assert.equal(removed.status, 0);
  assert.match(removed.stdout, /skills: removed 2/);
  assert.equal(existsSync(join(root, '.claude', 'skills', 'agent')), false);
  assert.equal(existsSync(join(root, '.claude', 'skills', 'agent-new')), false);

  const fresh = tempRoot(t);
  const noop = runInstaller(['uninstall', '--cwd', fresh], fresh);
  assert.equal(noop.status, 0);
  assert.match(noop.stdout, /removed 0/);
});

test('doctor reports a fresh install as missing', (t) => {
  const root = tempRoot(t);
  const result = runInstaller(['doctor', '--cwd', root], root);
  assert.equal(result.status, 1);
});


test('local install succeeds when .claude already exists', (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, '.claude'));
  assert.equal(runInstaller(['install', '--local', '--cwd', root], root).status, 0);
  assert.ok(existsSync(join(root, '.claude', 'skills', 'agent', 'SKILL.md')));
  assert.ok(existsSync(join(root, '.claude', 'skills', 'agent-new', 'assets', 'agent-tree.js')));
  const listed = runInstaller(['list', '--local', '--cwd', root], root);
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, /agent\/SKILL\.md/);
  assert.equal(runInstaller(['doctor', '--local', '--cwd', root], root).status, 0);
  const removed = runInstaller(['uninstall', '--local', '--cwd', root], root);
  assert.equal(removed.status, 0);
  assert.match(removed.stdout, /skills: removed 2/);
  assert.equal(existsSync(join(root, '.claude', 'skills', 'agent')), false);
  assert.equal(existsSync(join(root, '.claude', 'skills', 'agent-new')), false);
});

test('global scope operates inside a redirected HOME', (t) => {
  const home = tempRoot(t, 'installer-home-');
  const env = { HOME: home, USERPROFILE: home };
  assert.equal(runInstaller(['doctor', '--global'], ROOT, env).status, 1);
  assert.equal(runInstaller(['install', '--global'], ROOT, env).status, 0);
  assert.ok(existsSync(join(home, '.claude', 'skills', 'agent', 'SKILL.md')));
  assert.ok(existsSync(join(home, '.claude', 'skills', 'agent-new', 'assets', 'agent-tree.js')));
  const listed = runInstaller(['list', '--global'], ROOT, env);
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, /agent\/SKILL\.md/);
  assert.equal(runInstaller(['doctor', '--global'], ROOT, env).status, 0);
  const removed = runInstaller(['uninstall', '--global'], ROOT, env);
  assert.equal(removed.status, 0);
  assert.match(removed.stdout, /skills: removed 2/);
  assert.equal(existsSync(join(home, '.claude', 'skills', 'agent')), false);
  assert.equal(runInstaller(['doctor', '--global'], ROOT, env).status, 1);
});
