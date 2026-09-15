import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../../../..', import.meta.url));

test('development command entrypoints invoke their checked implementations', () => {
  for (const [file, args, expected] of [
    ['check-embedded-src.js', [], /parses OK/],
    ['structure.js', [], /Structure OK/],
    ['tests.js', ['--list'], /dev\/test\/unit\//],
  ]) {
    const result = spawnSync(process.execPath, [join(root, 'dev', 'scripts', file), ...args], {
      cwd: root, encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  }
});
