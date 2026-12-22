import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const engine = join(root, 'skills', 'agent-new', 'assets');

function jsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(path);
    return entry.isFile() && entry.name.endsWith('.js') ? [path] : [];
  });
}

test('engine and default backend exist', () => {
  assert.ok(existsSync(join(engine, 'agent-tree.js')));
  assert.ok(existsSync(join(engine, 'backends', 'claude.js')));
  assert.ok(existsSync(join(root, 'skills', 'agent', 'SKILL.md')));
  assert.ok(existsSync(join(root, 'skills', 'agent-memory', 'SKILL.md')));
  assert.ok(existsSync(join(root, 'skills', 'agent-new', 'SKILL.md')));
});

test('all project JavaScript parses', () => {
  const files = [...jsFiles(join(root, 'skills')), ...jsFiles(join(root, 'dev', 'scripts'))];
  assert.ok(files.length > 0);
  for (const file of files) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${relative(root, file)}: ${result.stderr}`);
  }
});

test('static relative JavaScript imports resolve', () => {
  for (const file of jsFiles(join(root, 'skills'))) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+\.js)['"]/g)) {
      const target = resolve(dirname(file), match[1]);
      assert.ok(existsSync(target), `${relative(root, file)} imports missing ${match[1]}`);
    }
  }
});

test('engine modules initialize independently without import cycles', (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'agent-tree-module-load-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  for (const file of jsFiles(engine).filter((path) => path !== join(engine, 'agent-tree.js'))) {
    const source = `await import(${JSON.stringify(pathToFileURL(file).href)})`;
    const result = spawnSync(process.execPath, [
      '--input-type=module', '-e', source, 'smoke', 'status', '--agents-root', sandbox,
    ], { cwd: sandbox, encoding: 'utf8' });
    assert.equal(result.status, 0, `${relative(root, file)}: ${result.stderr}`);
  }
});
