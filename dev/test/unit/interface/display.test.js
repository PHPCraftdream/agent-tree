import test from 'node:test';
import assert from 'node:assert/strict';
import { withTempProject, runCli } from '../../helpers/interface/cli.js';
import * as display from '../../../../skills/agent-new/assets/lib/views/display.js';
import * as eventsView from '../../../../skills/agent-new/assets/lib/events/view.js';
import { COMMAND_FLAGS } from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { validateCommandFlags } from '../../../../skills/agent-new/assets/commands/dispatch.js';
import { setContactsDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/contacts.js';
import { setCostDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/cost.js';
import { setLocksDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/locks.js';
import { setReadDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/read.js';
import { setTaskDisplayDepsForTests } from '../../../../skills/agent-new/assets/lib/views/display/tasks.js';

test('display facade exposes every read-only command', () => {
  // cmdEvents lives beside the journal it reads (lib/events/view.js), not in
  // this facade — the display/ directory stays within its structure budget.
  assert.deepEqual(Object.keys(display).sort(), [
    'cmdConfig', 'cmdContacts', 'cmdCost', 'cmdCostAcknowledge',
    'cmdCostUnresolved', 'cmdLimits', 'cmdLocks', 'cmdLog', 'cmdRequestLimit',
    'cmdRuns', 'cmdSession', 'cmdStatus', 'cmdSubtree', 'cmdTask', 'cmdTree',
  ]);
});

test('events is routed by the dispatcher with its own flag allowlist', () => {
  // COMMAND_FLAGS registers the cold-read flags; the events view exposes the handler.
  assert.deepEqual(COMMAND_FLAGS.events, ['limit', 'cursor']);
  assert.equal(typeof eventsView.cmdEvents, 'function');
  assert.doesNotThrow(() => validateCommandFlags('events', undefined, { _: [], limit: '2' }));
  assert.doesNotThrow(() => validateCommandFlags('events', undefined, { _: [], cursor: 'x.y', limit: '2' }));
  // Schema-1 --json is NOT an events flag: the machine form is json-v2 only.
  assert.throws(() => validateCommandFlags('events', undefined, { _: [], json: true }), /Unknown flag/);
  assert.throws(() => validateCommandFlags('events', undefined, { _: [], bogus: '1' }), /Unknown flag/);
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
