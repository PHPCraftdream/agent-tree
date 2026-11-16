import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, tempRoot, runInstaller } from '../../helpers/installer/fixtures.js';

function installFresh(root) {
  const result = runInstaller(['install', '--cwd', root], root);
  assert.equal(result.status, 0);
  return result;
}

test('install migrates a legacy manifest to the current sentinel', (t) => {
  const root = tempRoot(t);
  installFresh(root);
  const manifest = join(root, '.claude', 'skills', 'agent', 'SKILL.md');
  writeFileSync(manifest, 'junk\n<!-- cah-agent-tree:v1 -->\n');

  const result = runInstaller(['install', '--cwd', root], root);
  assert.equal(result.status, 0);
  const content = readFileSync(manifest, 'utf8');
  assert.ok(content.includes('<!-- agent-tree:v1 -->'));
  assert.ok(!content.includes('<!-- cah-agent-tree:v1 -->'));
});

test('a foreign manifest blocks install without changing bytes', (t) => {
  const root = tempRoot(t);
  installFresh(root);
  const manifest = join(root, '.claude', 'skills', 'agent', 'SKILL.md');
  const foreign = Buffer.from('personal notes');
  writeFileSync(manifest, foreign);

  const result = runInstaller(['install', '--cwd', root], root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /skipped 1 \(foreign\)/);
  assert.deepEqual(readFileSync(manifest), foreign);
  assert.equal(runInstaller(['doctor', '--cwd', root], root).status, 2);
});

test('owned files are overwritten without comparing their current bytes', (t) => {
  const root = tempRoot(t);
  installFresh(root);
  const engine = join(root, '.claude', 'skills', 'agent-new', 'assets', 'agent-tree.js');
  writeFileSync(engine, 'corrupted');

  const result = runInstaller(['install', '--cwd', root], root);
  assert.equal(result.status, 0);
  assert.deepEqual(
    readFileSync(engine),
    readFileSync(join(ROOT, 'skills', 'agent-new', 'assets', 'agent-tree.js')),
  );
});

test('user files survive install and are exposed in JSON listing', (t) => {
  const root = tempRoot(t);
  installFresh(root);
  const notes = join(root, '.claude', 'skills', 'agent', 'notes.md');
  writeFileSync(notes, 'personal notes\n');

  const result = runInstaller(['install', '--cwd', root], root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /kept: agent\/notes\.md/);
  assert.equal(readFileSync(notes, 'utf8'), 'personal notes\n');
  assert.equal(runInstaller(['doctor', '--cwd', root], root).status, 0);

  const listed = runInstaller(['list', '--cwd', root, '--json'], root);
  assert.equal(listed.status, 0);
  const rows = listed.stdout.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(rows.some((row) => row.name === 'agent/notes.md'
    && row.kind === 'user-file' && row.state === 'user'));
});

test('install prunes empty owned orphans and preserves orphan user data', (t) => {
  const root = tempRoot(t);
  installFresh(root);
  const skills = join(root, '.claude', 'skills');
  const pruneDir = join(skills, 'orphan-a');
  mkdirSync(pruneDir);
  writeFileSync(join(pruneDir, 'SKILL.md'), '<!-- agent-tree:v1 -->');

  const pruned = runInstaller(['install', '--cwd', root], root);
  assert.equal(pruned.status, 0);
  assert.match(pruned.stdout, /pruned 1/);
  assert.equal(existsSync(pruneDir), false);

  const keepDir = join(skills, 'orphan-b');
  mkdirSync(keepDir);
  const manifest = join(keepDir, 'SKILL.md');
  const extra = join(keepDir, 'extra.txt');
  writeFileSync(manifest, '<!-- agent-tree:v1 -->');
  writeFileSync(extra, 'user data');

  const kept = runInstaller(['install', '--cwd', root], root);
  assert.equal(kept.status, 0);
  assert.match(kept.stdout, /orphan dir with user files/);
  assert.ok(existsSync(manifest));
  assert.ok(existsSync(extra));
});

test('uninstall removes owned files but keeps user files and their directory', (t) => {
  const root = tempRoot(t);
  installFresh(root);
  const agent = join(root, '.claude', 'skills', 'agent');
  const manifest = join(agent, 'SKILL.md');
  const notes = join(agent, 'notes.md');
  writeFileSync(notes, 'personal notes\n');

  const result = runInstaller(['uninstall', '--cwd', root], root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /preserved 1 \(user data\)/);
  assert.equal(existsSync(manifest), false);
  assert.equal(readFileSync(notes, 'utf8'), 'personal notes\n');
  assert.ok(existsSync(agent));
});
