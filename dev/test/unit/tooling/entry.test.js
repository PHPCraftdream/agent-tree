import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Each test file runs in its own process, and each script below is evaluated once here. The entry guard
// compares process.argv[1] with the script path, so argv is set just before the import and restored after.
async function runAsEntry(t, name, args) {
  const url = new URL(`../../../scripts/${name}`, import.meta.url);
  const savedArgv = process.argv;
  const savedExit = process.exitCode;
  const logs = [];
  const errors = [];
  t.mock.method(console, 'log', (line) => logs.push(line));
  t.mock.method(console, 'error', (line) => errors.push(line));
  process.argv = [process.execPath, fileURLToPath(url), ...args];
  try {
    await import(url.href);
    return { exitCode: process.exitCode, logs, errors };
  } finally {
    process.argv = savedArgv;
    process.exitCode = savedExit;
  }
}

test('run as a script, artifacts.js exits 0 and prints the OK line for this repository', async (t) => {
  const r = await runAsEntry(t, 'artifacts.js', []);
  assert.equal(r.exitCode, 0, r.errors.join('\n'));
  assert.deepEqual(r.logs, ['Artifacts OK: skills, docs, installer and tree format agree with the engine']);
});

test('run as a script, promote.js exits 1 on a bad option before any git call', async (t) => {
  const r = await runAsEntry(t, 'promote.js', ['--bogus']);
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.errors, ['Unknown option: --bogus']);
});
