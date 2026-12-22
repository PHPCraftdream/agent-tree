import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_SKILLS, bundledSource } from '../../../../installer/lib/source.js';
import { tempRoot } from '../../helpers/installer/fixtures.js';

test('declares the bundled skill names', () => {
  assert.deepEqual(ALL_SKILLS, ['agent', 'agent-memory', 'agent-new']);
});

test('bundled skills include expected files as portable byte buffers', () => {
  const source = bundledSource();
  assert.match(source.root, /skills$/);
  const agent = source.skillTree('agent');
  const agentNew = source.skillTree('agent-new');
  assert.ok(agent.some((entry) => entry.relPath === 'SKILL.md'));
  for (const relPath of ['SKILL.md', 'assets/agent-tree.js', 'assets/package.json']) {
    assert.ok(agentNew.some((entry) => entry.relPath === relPath), `missing ${relPath}`);
  }
  for (const entry of [...agent, ...agentNew]) {
    assert.ok(Buffer.isBuffer(entry.bytes));
    assert.equal(entry.relPath.includes('\\'), false);
  }
});

test('rejects unknown skills and missing bundled directories', (t) => {
  assert.throws(() => bundledSource().skillTree('nope'), /unknown skill/);
  const missing = join(tempRoot(t), 'missing');
  assert.throws(() => bundledSource(missing).skillTree('agent'), /not found under/);
});

test('loads every file and exact bytes from a custom root', (t) => {
  const root = tempRoot(t);
  const skill = join(root, 'agent');
  mkdirSync(join(skill, 'sub'), { recursive: true });
  const manifest = Buffer.from('fixture manifest\n');
  const script = Buffer.from([0, 3, 9, 255]);
  writeFileSync(join(skill, 'SKILL.md'), manifest);
  writeFileSync(join(skill, 'sub', 'a.js'), script);

  const tree = bundledSource(root).skillTree('agent');
  assert.deepEqual(tree.map((entry) => entry.relPath).sort(), ['SKILL.md', 'sub/a.js']);
  const byPath = new Map(tree.map((entry) => [entry.relPath, entry.bytes]));
  assert.deepEqual(byPath.get('SKILL.md'), manifest);
  assert.deepEqual(byPath.get('sub/a.js'), script);
  assert.ok(tree.every((entry) => Buffer.isBuffer(entry.bytes)));
});
