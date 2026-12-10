import test from 'node:test';
import assert from 'node:assert/strict';
import { withTempProject, runCli } from '../../helpers/interface/cli.js';
import * as display from '../../../../skills/agent-new/assets/lib/views/display.js';
import { setContactsDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/contacts.js';
import { setCostDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/cost.js';
import { setLocksDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/locks.js';
import { setReadDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/read.js';
import { setTaskDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/tasks.js';

test('display facade exposes every read-only command', () => {
  assert.deepEqual(Object.keys(display).sort(), [
    'cmdConfig', 'cmdContacts', 'cmdCost', 'cmdCostAcknowledge',
    'cmdCostUnresolved', 'cmdLimits', 'cmdLocks', 'cmdLog', 'cmdRequestLimit',
    'cmdRuns', 'cmdSession', 'cmdStatus', 'cmdSubtree', 'cmdTask', 'cmdTree',
  ]);
});

test('display dependency seams restore their production implementations', () => {
  for (const setDeps of [
    setContactsDisplayDepsForTests, setCostDisplayDepsForTests,
    setLocksDisplayDepsForTests, setReadDisplayDepsForTests, setTaskDisplayDepsForTests,
  ]) {
    const restore = setDeps({});
    assert.equal(typeof restore, 'function');
    restore();
  }
});

test('tree and config commands work against an isolated project', () => withTempProject((project) => {
  const tree = runCli(project, 'tree');
  assert.equal(tree.status, 0);
  assert.match(tree.stdout, /no agents yet/);

  const config = runCli(project, 'config get');
  assert.equal(config.status, 0);
  assert.match(config.stdout, /depth_max/);
}));

test('read commands reject invalid positional input without touching the project', () => withTempProject((project) => {
  const status = runCli(project, 'status');
  assert.notEqual(status.status, 0);
  assert.match(status.stderr, /Usage: status/);
}));
