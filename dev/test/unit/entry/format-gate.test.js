import test from 'node:test';
import assert from 'node:assert/strict';
import { EngineDie } from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { checkTreeFormat, ENGINE_FORMAT_VERSION, newerTreeMessage } from '../../../../skills/agent-new/assets/lib/coordination/format.js';
import { dispatch } from '../../../../skills/agent-new/assets/commands/dispatch.js';

// Every tree-format value here is derived from the engine constant, so a format bump cannot flip a case.
const NEWER = ENGINE_FORMAT_VERSION + 1;

test('a tree newer than the engine refuses every command with exit 1, except migrate', () => {
  for (const command of ['tree', 'send', 'config', 'locks']) {
    assert.throws(() => checkTreeFormat(command, { readFormat: () => NEWER, writeError: () => assert.fail('no stderr') }),
      (error) => error instanceof EngineDie && error.code === 1 && /newer than this engine/.test(error.message));
  }
  assert.doesNotThrow(() => checkTreeFormat('migrate', { readFormat: () => NEWER }));
});

test('a format-6 tree refuses with the compatibility message when format 7 is current', () => {
  assert.equal(ENGINE_FORMAT_VERSION, 7);
  const OLD = ENGINE_FORMAT_VERSION - 1;
  assert.equal(newerTreeMessage(OLD, OLD - 1), `Refused: the agent tree is format ${OLD}, newer than this engine (format ${OLD - 1}). Upgrade the engine; an older engine must not read or write a newer tree.`);
});

test('a tree older than the engine runs with one stderr line pointing to migrate', () => {
  const lines = [];
  assert.doesNotThrow(() => checkTreeFormat('tree', {
    readFormat: () => 0, isEmpty: () => false, writeError: (line) => lines.push(line),
  }));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /older than this engine/);
  assert.match(lines[0], /migrate/);
});

test('an empty project with format 0 prints nothing from the gate', () => {
  const lines = [];
  checkTreeFormat('tree', { readFormat: () => 0, isEmpty: () => true, writeError: (line) => lines.push(line) });
  assert.deepEqual(lines, []);
});

test('a current tree and the migrate command stay silent', () => {
  const lines = [];
  checkTreeFormat('tree', { readFormat: () => ENGINE_FORMAT_VERSION, isEmpty: () => false, writeError: (line) => lines.push(line) });
  checkTreeFormat('migrate', { readFormat: () => 0, writeError: (line) => lines.push(line) });
  assert.deepEqual(lines, []);
});

test('dispatch runs the format gate before the command', () => {
  let ran = 0;
  assert.throws(() => dispatch({
    commandName: 'tree',
    parsedArgs: { _: [] },
    deps: {
      checkTreeFormat: () => { throw new EngineDie('gate refused', 1); },
      cmdTree: () => { ran++; },
    },
  }), (error) => error instanceof EngineDie && error.message === 'gate refused');
  assert.equal(ran, 0);
});
