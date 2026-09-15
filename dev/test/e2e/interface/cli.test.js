import test from 'node:test';
import assert from 'node:assert/strict';
import { withTempProject, runCli } from '../../helpers/interface/cli.js';

test('CLI read-only surfaces remain usable in a fresh project', () => withTempProject((project) => {
  for (const command of ['tree', 'config get', 'locks list', 'session list', 'runs']) {
    const result = runCli(project, command);
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  }
}));

test('CLI validation reports unknown display subcommands', () => withTempProject((project) => {
  const result = runCli(project, 'cost invalid-subcommand');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown subcommand/);
}));
