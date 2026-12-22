import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureWrites, tempRoot } from '../../helpers/installer/fixtures.js';
import { run, resolveScope } from '../../../../installer/lib/cli.js';

const output = (writes) => writes.out.join('');
const errors = (writes) => writes.err.join('');

test('run with no arguments prints usage', (t) => {
  const writes = captureWrites(t);
  assert.equal(run([]), 0);
  assert.ok(output(writes).includes('Usage:'));
});

test('help subcommands print usage', (t) => {
  const writes = captureWrites(t);
  for (const args of [['help'], ['-h'], ['--help']]) {
    assert.equal(run(args), 0);
  }
  assert.ok(output(writes).includes('Usage:'));
});

test('version prints package version and skill count', (t) => {
  const writes = captureWrites(t);
  assert.equal(run(['version']), 0);
  assert.match(output(writes), /subagent-tree 0\.1\.0 skills=3/);
});

test('unknown subcommand exits 2', (t) => {
  const writes = captureWrites(t);
  assert.equal(run(['frobnicate']), 2);
  assert.ok(errors(writes).includes('unknown subcommand "frobnicate"'));
});

for (const command of ['install', 'uninstall', 'list', 'doctor']) {
  test(`${command} rejects unknown options`, (t) => {
    const writes = captureWrites(t);
    assert.equal(run([command, '--bogus']), 2);
    assert.ok(errors(writes).startsWith(`subagent-tree ${command}:`));
  });
}

for (const command of ['install', 'uninstall', 'list', 'doctor']) {
  test(`${command} rejects mutually exclusive global and local scopes`, (t) => {
    const writes = captureWrites(t);
    assert.equal(run([command, '--global', '--local']), 1);
    assert.ok(errors(writes).includes('mutually exclusive'));
  });
}

test('install rejects global scope combined with cwd', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--global', '--cwd', cwd]), 1);
  assert.ok(errors(writes).includes('--global and --cwd'));
});

for (const command of ['install', 'uninstall', 'list', 'doctor']) {
  test(`${command} refuses local scope without an existing .claude directory`, (t) => {
    const cwd = tempRoot(t);
    const writes = captureWrites(t);
    assert.equal(run([command, '--local', '--cwd', cwd]), 1);
    assert.ok(errors(writes).includes(`subagent-tree ${command}:`));
    assert.ok(errors(writes).includes('refusing to create'));
  });
}

test('resolveScope resolves global, local, and cwd scopes and rejects conflicts', (t) => {
  const cwd = tempRoot(t);
  assert.equal(resolveScope({}).global, true);
  const local = resolveScope({ local: true });
  assert.equal(local.strict, true);
  assert.equal(local.global, false);
  const atCwd = resolveScope({ cwd });
  assert.equal(atCwd.cwd, cwd);
  assert.equal(atCwd.strict, false);
  assert.equal(atCwd.global, false);
  assert.throws(() => resolveScope({ global: true, local: true }), /mutually exclusive/);
  assert.throws(() => resolveScope({ global: true, cwd: 'x' }), /--global and --cwd/);
});

test('install writes the bundled skills into a local cwd', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  assert.ok(output(writes).includes('installing into'));
  assert.ok(output(writes).includes('skills: wrote 3'));
  assert.ok(existsSync(join(cwd, '.claude', 'skills', 'agent', 'SKILL.md')));
  assert.ok(existsSync(join(cwd, '.claude', 'skills', 'agent-memory', 'SKILL.md')));
  assert.ok(existsSync(join(cwd, '.claude', 'skills', 'agent-new', 'assets', 'agent-tree.js')));
});

test('install skips a skill with a foreign manifest', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  writeFileSync(join(cwd, '.claude', 'skills', 'agent', 'SKILL.md'), 'someone else');
  assert.equal(run(['install', '--cwd', cwd]), 1);
  assert.ok(output(writes).includes('skipped 1 (foreign)'));
  assert.ok(output(writes).includes('    agent'));
});

test('list prints a table and JSON rows for an installed cwd', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);

  writes.out.length = 0;
  assert.equal(run(['list', '--cwd', cwd]), 0);
  const table = output(writes);
  assert.ok(table.split('\n').some((line) => line.startsWith('NAME')));
  assert.ok(table.includes('agent/SKILL.md'));

  writes.out.length = 0;
  assert.equal(run(['list', '--cwd', cwd, '--json']), 0);
  const rows = output(writes).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(rows.length > 0);
  for (const row of rows) {
    assert.equal(typeof row.name, 'string');
    assert.equal(typeof row.kind, 'string');
    assert.equal(typeof row.state, 'string');
  }
});

test('doctor reports missing, healthy, and foreign install states', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['doctor', '--cwd', cwd]), 1);
  assert.ok(output(writes).includes('missing:'));

  writes.out.length = 0;
  assert.equal(run(['install', '--cwd', cwd]), 0);
  assert.equal(run(['doctor', '--cwd', cwd]), 0);
  assert.ok(output(writes).includes('mine:'));

  writeFileSync(join(cwd, '.claude', 'skills', 'agent', 'notes.md'), 'user file');
  writes.out.length = 0;
  assert.equal(run(['doctor', '--cwd', cwd]), 0);
  assert.ok(!output(writes).includes('warning:'));

  writeFileSync(join(cwd, '.claude', 'skills', 'agent', 'SKILL.md'), 'someone else');
  writes.out.length = 0;
  assert.equal(run(['doctor', '--cwd', cwd]), 2);
  assert.ok(output(writes).includes('warning:'));
});

test('doctor reports legacy manifests and the migration hint', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  writeFileSync(join(cwd, '.claude', 'skills', 'agent-new', 'SKILL.md'), '<!-- cah-agent-tree:v1 -->');
  writes.out.length = 0;
  assert.equal(run(['doctor', '--cwd', cwd]), 1);
  const report = output(writes);
  assert.match(report, /^mine: \d+, legacy: 1, foreign: 0, missing: \d+ \(out of \d+ total\)$/m);
  assert.ok(report.includes("hint: run 'subagent-tree install' to migrate legacy files to new sentinels"));
});

test('uninstall removes the installed skill directories', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  assert.equal(run(['uninstall', '--cwd', cwd]), 0);
  assert.ok(output(writes).includes('skills: removed 3'));
  assert.equal(existsSync(join(cwd, '.claude', 'skills', 'agent')), false);
  assert.equal(existsSync(join(cwd, '.claude', 'skills', 'agent-new')), false);
  assert.equal(existsSync(join(cwd, '.claude', 'skills', 'agent-memory')), false);
});

test('uninstall succeeds when no skills are installed', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['uninstall', '--cwd', cwd]), 0);
  assert.ok(output(writes).includes('skills: removed 0'));
});

test('install reports pruned orphans and kept user files', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  const skills = join(cwd, '.claude', 'skills');
  writeFileSync(join(skills, 'agent', 'notes.md'), 'user data');
  mkdirSync(join(skills, 'orphan-extra'));
  writeFileSync(join(skills, 'orphan-extra', 'SKILL.md'), '<!-- agent-tree:v1 -->');
  mkdirSync(join(skills, 'orphan-keep'));
  writeFileSync(join(skills, 'orphan-keep', 'SKILL.md'), '<!-- agent-tree:v1 -->');
  writeFileSync(join(skills, 'orphan-keep', 'extra.txt'), 'user data');
  writes.out.length = 0;
  assert.equal(run(['install', '--cwd', cwd]), 0);
  const report = output(writes);
  assert.ok(report.includes(', pruned 1 (orphan), preserved 2 (user data)'));
  assert.ok(report.includes('    kept: agent/notes.md'));
  assert.ok(report.includes('    kept: orphan-keep/ (orphan dir with user files)'));
  assert.equal(existsSync(join(skills, 'orphan-extra')), false);
});

test('doctor treats a deleted owned file as missing', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  unlinkSync(join(cwd, '.claude', 'skills', 'agent-new', 'assets', 'package.json'));
  assert.equal(run(['doctor', '--cwd', cwd]), 1);
  assert.ok(output(writes).includes('missing:'));

  writes.out.length = 0;
  const rows = run(['list', '--cwd', cwd, '--json']);
  assert.equal(rows, 0);
  const entry = output(writes).split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .find((row) => row.name === 'agent-new/assets/package.json');
  assert.equal(entry.state, 'missing');
});

test('a user file named like the old temp file survives install', (t) => {
  const cwd = tempRoot(t);
  const writes = captureWrites(t);
  assert.equal(run(['install', '--cwd', cwd]), 0);
  const legacyTemp = join(cwd, '.claude', 'skills', 'agent', 'SKILL.md.cah-tmp');
  writeFileSync(legacyTemp, 'user scratch');
  writes.out.length = 0;
  assert.equal(run(['install', '--cwd', cwd]), 0);
  assert.ok(output(writes).includes('kept: agent/SKILL.md.cah-tmp'));
  assert.equal(readFileSync(legacyTemp, 'utf8'), 'user scratch');
});
