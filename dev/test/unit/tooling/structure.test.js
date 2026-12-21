import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkStructure, reportStructure } from '../../../scripts/structure.js';
import { discoverTests, filesUnder } from '../../../scripts/files.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-structure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('counts physical lines and folder entries at their boundaries', (t) => {
  const root = fixture(t);
  for (let i = 0; i < 7; i++) writeFileSync(join(root, `${i}.js`), '// line\n'.repeat(500));
  assert.deepEqual(checkStructure(root), []);
  writeFileSync(join(root, '0.js'), '// line\n'.repeat(500) + '// last');
  writeFileSync(join(root, 'eighth.js'), '');
  assert.deepEqual(checkStructure(root), [
    '.: 8 folders and code files (limit 7)', '0.js: 501 lines (limit 500)',
  ]);
});

test('the entry limit counts folders and code files, not docs or data files', (t) => {
  const root = fixture(t);
  for (let i = 0; i < 7; i++) mkdirSync(join(root, `dir${i}`));
  for (const name of ['README.md', 'LICENSE-MIT', 'package.json', '.gitignore', 'data.yml']) writeFileSync(join(root, name), '');
  assert.deepEqual(checkStructure(root), []);
  mkdirSync(join(root, 'dir7'));
  assert.deepEqual(checkStructure(root), ['.: 8 folders and code files (limit 7)']);
});

test('checks nested folders and ignores generated metadata', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'metadata.js'), '// line\n'.repeat(501));
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'nested', 'empty.js'), '');
  assert.deepEqual(checkStructure(root), []);
  writeFileSync(join(root, 'nested', 'large.cjs'), '// line\n'.repeat(501));
  assert.match(checkStructure(root)[0], /large\.cjs: 501 lines/);
});

test('ignores local task-runner folders only at the repository root', (t) => {
  const root = fixture(t);
  for (const name of ['.rush', 'worktrees', '.claude', '.agents', 'docs']) {
    mkdirSync(join(root, name));
    for (let i = 0; i < 8; i++) writeFileSync(join(root, name, `${i}.js`), '// line\n'.repeat(501));
  }
  assert.deepEqual(checkStructure(root), []);
  mkdirSync(join(root, 'nested', 'worktrees'), { recursive: true });
  writeFileSync(join(root, 'nested', 'worktrees', 'large.js'), '// line\n'.repeat(501));
  assert.match(checkStructure(root)[0], /nested[\\/]worktrees[\\/]large\.js: 501 lines/);
});

test('discovers nested tests deterministically', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'nested'));
  writeFileSync(join(root, 'nested', 'b.test.js'), '');
  writeFileSync(join(root, 'a.test.js'), '');
  writeFileSync(join(root, 'helper.js'), '');
  assert.equal(filesUnder(root).length, 3);
  assert.deepEqual(discoverTests(root), [join(root, 'a.test.js'), join(root, 'nested', 'b.test.js')]);
});

test('reports links without following their target', (t) => {
  const root = fixture(t);
  const outside = fixture(t);
  symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(checkStructure(root)[0], /symbolic links/);
  assert.throws(() => filesUnder(root), /Unexpected link/);
});

test('structure command returns failure for violations and success otherwise', (t) => {
  const root = fixture(t);
  const messages = [];
  const logger = { log: (message) => messages.push(message), error: (message) => messages.push(message) };
  assert.equal(reportStructure(root, logger), 0);
  assert.match(messages[0], /Structure OK/);
  writeFileSync(join(root, 'large.js'), '// line\n'.repeat(501));
  assert.equal(reportStructure(root, logger), 1);
  assert.match(messages.at(-1), /501 lines/);
});

test('third-party Ktav vendor subtree bypasses own-code limits but still reports symlinks', (t) => {
  const root = fixture(t);
  const vendor = join(root, ...'skills/agent-new/assets/ktav/vendor/ktav-0.9.0'.split('/'));
  mkdirSync(join(vendor, 'pure', 'edit'), { recursive: true });
  for (let i = 0; i < 8; i++) writeFileSync(join(vendor, `f${i}.js`), '// line\n'.repeat(501));
  writeFileSync(join(vendor, 'pure', 'edit', 'g.js'), '// line\n'.repeat(501));
  assert.deepEqual(checkStructure(root), []);

  const target = fixture(t);
  symlinkSync(target, join(vendor, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(checkStructure(root)[0], /symbolic links are not checked/);

  const sibling = join(root, 'skills', 'agent-new', 'assets', 'ktav', 'vendor', 'other');
  mkdirSync(sibling, { recursive: true });
  for (let i = 0; i < 8; i++) writeFileSync(join(sibling, `f${i}.js`), '');
  assert.ok(checkStructure(root).some((error) => (
    error.includes('vendor') && error.includes('8 folders and code files')
  )));
});
