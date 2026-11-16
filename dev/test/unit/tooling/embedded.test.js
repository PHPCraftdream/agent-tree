import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEmbedded, checkEmbedded, targets } from '../../../scripts/check-embedded-src.js';

const anchor = 'const SRC = [';
test('embedded source parser checks syntax and allows documented splice markers', () => {
  const source = 'const SRC = [\n// comment\n"const value = 1;",\n...splice,\n"return value;",\n].join("\\n");';
  assert.equal(parseEmbedded(source, 'SRC', anchor), 'const value = 1;\nreturn value;');
  assert.equal(parseEmbedded('', 'SRC', anchor, false), null);
  assert.throws(() => parseEmbedded('', 'SRC', anchor), /not found/);
  assert.throws(() => parseEmbedded('const SRC = [', 'SRC', anchor), /does not end/);
  assert.throws(() => parseEmbedded('const SRC = [\nunknown,\n].join()', 'SRC', anchor), /unsupported/);
  assert.throws(() => parseEmbedded('const SRC = [\n"return (;"\n].join()', 'SRC', anchor), SyntaxError);
  assert.throws(() => parseEmbedded('const SRC = [\n"unterminated\n].join()', 'SRC', anchor), SyntaxError);
});

test('embedded check reports both valid targets and failures', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agent-tree-embedded-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'valid.js'), 'const SRC = [\n"return 1;"\n].join();');
  writeFileSync(join(root, 'empty.js'), '');
  const messages = [];
  const logger = { log: (message) => messages.push(message), error: (message) => messages.push(message) };
  assert.equal(checkEmbedded(root, [
    ['valid.js', 'SRC', anchor, true], ['empty.js', 'OPTIONAL', anchor, false],
  ], logger), 0);
  assert.ok(messages.some((message) => message.includes('parses OK')));
  assert.ok(messages.some((message) => message.includes('absent')));
  assert.equal(checkEmbedded(root, [['empty.js', 'SRC', anchor, true]], logger), 1);
  assert.equal(checkEmbedded(root, [['missing.js', 'SRC', anchor, true]], logger), 1);
});

test('every production embedded target is required and parses OK in the real repo', () => {
  for (const entry of targets) assert.equal(entry[3], true, `${entry[0]} must be a required target`);
  const root = fileURLToPath(new URL('../../../..', import.meta.url));
  const messages = [];
  const logger = { log: (message) => messages.push(message), error: (message) => messages.push(message) };
  assert.equal(checkEmbedded(root, targets, logger), 0);
  assert.equal(messages.length, targets.length);
  for (const message of messages) assert.ok(message.includes('parses OK'), message);
});
