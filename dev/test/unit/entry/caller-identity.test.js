// Caller identity (state/caller.js) and the owner-only refusals the dispatcher applies.
// Guard rail, not a security boundary: these tests pin the engine's own decisions only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  EngineDie, resolveCaller, ownerOnlyName, refuseAgentOwnerCommand, CALLER_ENV,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { dispatchCommand, defaultDispatchDeps } from '../../../../skills/agent-new/assets/commands/dispatch.js';

// Tree: cells "a" and "a/b" (each with a passport), and a bare folder a/c that is not a cell.
function makeTree() {
  const root = mkdtempSync(join(tmpdir(), 'caller-tree-'));
  const agents = join(root, '.agents');
  for (const address of ['a', 'a/b']) {
    const meta = join(agents, '_meta', ...address.split('/'));
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, 'passport.json'), '{}');
    mkdirSync(join(agents, ...address.split('/'), 'notes'), { recursive: true });
  }
  mkdirSync(join(agents, 'a', 'c'), { recursive: true });
  return { agents, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const OWNER = { agent: null, via: 'owner' };
const AGENT_A = { agent: 'a', via: 'cwd' };

test('cwd inside a cell names that agent; the deepest cell wins; the agents root and outside are the owner', () => {
  const { agents, cleanup } = makeTree();
  try {
    assert.deepEqual(resolveCaller({ env: {}, cwd: join(agents, 'a', 'c'), agentsRoot: agents }), { agent: 'a', via: 'cwd' });
    assert.deepEqual(resolveCaller({ env: {}, cwd: join(agents, 'a', 'b', 'notes'), agentsRoot: agents }), { agent: 'a/b', via: 'cwd' });
    assert.deepEqual(resolveCaller({ env: {}, cwd: agents, agentsRoot: agents }), OWNER);
    assert.deepEqual(resolveCaller({ env: {}, cwd: join(agents, 'a', 'c', '..', '..'), agentsRoot: agents }), OWNER);
    assert.deepEqual(resolveCaller({ env: {}, cwd: tmpdir(), agentsRoot: agents }), OWNER);
  } finally { cleanup(); }
});

test('AGENT_TREE_CALLER names an existing agent and wins over the working directory', () => {
  const { agents, cleanup } = makeTree();
  try {
    assert.deepEqual(resolveCaller({ env: { [CALLER_ENV]: 'a/b' }, cwd: tmpdir(), agentsRoot: agents }), { agent: 'a/b', via: 'env' });
    assert.deepEqual(resolveCaller({ env: { [CALLER_ENV]: 'a' }, cwd: join(agents, 'a', 'b'), agentsRoot: agents }), { agent: 'a', via: 'env' });
  } finally { cleanup(); }
});

test('a forged or stale AGENT_TREE_CALLER is refused with exit 1, never taken for the owner', () => {
  const { agents, cleanup } = makeTree();
  try {
    for (const value of ['ghost', '', 'a/ghost', '_meta', 'a/_meta', '../a', 'a/..', ' a', '.']) {
      assert.throws(
        () => resolveCaller({ env: { [CALLER_ENV]: value }, cwd: agents, agentsRoot: agents }),
        (error) => error instanceof EngineDie && error.code === 1 && error.message.includes(CALLER_ENV),
        `value "${value}"`,
      );
    }
  } finally { cleanup(); }
});

test('a forged AGENT_TREE_CALLER stops every command in the dispatcher before it runs', () => {
  const previous = process.env[CALLER_ENV];
  process.env[CALLER_ENV] = 'no-such-node';
  try {
    let ran = 0;
    const deps = { ...defaultDispatchDeps, cmdTree: () => { ran++; } };
    assert.throws(() => dispatchCommand('tree', undefined, { _: [] }, { deps }), (error) => error instanceof EngineDie && error.code === 1);
    assert.equal(ran, 0);
  } finally {
    if (previous === undefined) delete process.env[CALLER_ENV];
    else process.env[CALLER_ENV] = previous;
  }
});

test('owner-only commands are named for an agent; the rest, request-limit included, stay open', () => {
  const owner = [
    ['config', 'set', {}, 'config set'],
    ['limits', 'approve', {}, 'limits approve'],
    ['migrate', undefined, {}, 'migrate'],
    ['locks', 'release', {}, 'locks release'],
    ['locks', 'clear-git-orphan', {}, 'locks clear-git-orphan'],
    ['cost', 'acknowledge', {}, 'cost acknowledge'],
    ['new', undefined, {}, 'new'],
    ['new', undefined, { budget: '5' }, 'new'],
    ['new', undefined, { 'depth-max': '2', 'fanout-max': '3' }, 'new'],
    ['new', undefined, { policy: 'agent_engine=allow' }, 'new'],
    ['config', 'set', { policy: 'agent_push=allow' }, 'config set'],
    ['config', 'set', { budget: '5' }, 'config set'],
  ];
  for (const [command, sub, parsed, name] of owner) assert.equal(ownerOnlyName(command, sub, parsed), name, `${command} ${sub ?? ''}`);
  const open = [
    ['migrate', '--check', { check: true }],
    ['config', 'get', {}],
    ['limits', undefined, {}],
    ['locks', 'list', {}],
    ['cost', 'unresolved', {}],
    ['cost', undefined, {}],
    ['request-limit', undefined, { field: 'depth_max' }],
    ['session', 'new', { backend: 'claude' }],
    ['send', undefined, {}],
    ['up', undefined, {}],
    ['relay', undefined, {}],
    ['compact', undefined, {}],
    ['retire', undefined, {}],
    ['tree', undefined, {}],
  ];
  for (const [command, sub, parsed] of open) assert.equal(ownerOnlyName(command, sub, parsed), null, `${command} ${sub ?? ''}`);
});

test('an agent is refused owner-only commands with exit 1; the owner and open commands pass', () => {
  assert.throws(
    () => refuseAgentOwnerCommand('config', 'set', {}, AGENT_A),
    (error) => error instanceof EngineDie && error.code === 1 && /owner-only/.test(error.message) && /request-limit/.test(error.message),
  );
  assert.doesNotThrow(() => refuseAgentOwnerCommand('config', 'set', {}, OWNER));
  assert.doesNotThrow(() => refuseAgentOwnerCommand('request-limit', undefined, { field: 'depth_max' }, AGENT_A));
  assert.doesNotThrow(() => refuseAgentOwnerCommand('migrate', '--check', { check: true }, AGENT_A));
});

test('an agent calling new is refused with or without limit flags, and told creation goes through delegation', () => {
  for (const parsed of [{}, { budget: '5' }, { 'depth-max': '2', 'fanout-max': '3' }]) {
    assert.throws(
      () => refuseAgentOwnerCommand('new', undefined, parsed, AGENT_A),
      (error) => error instanceof EngineDie && error.code === 1 && /delegation, not directly/.test(error.message),
      JSON.stringify(parsed),
    );
  }
  assert.doesNotThrow(() => refuseAgentOwnerCommand('new', undefined, {}, OWNER));
});

test('dispatch: an agent running an owner-only command runs nothing; request-limit and the owner go through', () => {
  const ran = [];
  const deps = {
    ...defaultDispatchDeps,
    cmdConfig: () => ran.push('config'),
    cmdLimits: () => ran.push('limits'),
    cmdMigrate: () => ran.push('migrate'),
    cmdLocks: () => ran.push('locks'),
    cmdCostAcknowledge: () => ran.push('cost acknowledge'),
    cmdNew: () => ran.push('new'),
    cmdRequestLimit: () => ran.push('request-limit'),
    cmdSession: () => ran.push('session'),
  };
  const refused = [
    ['config', 'set', {}],
    ['config', 'set', { budget: '5' }],
    ['limits', 'approve', {}],
    ['migrate', undefined, {}],
    ['locks', 'release', {}],
    ['cost', 'acknowledge', {}],
    ['new', undefined, {}],
    ['new', undefined, { budget: '5', 'depth-max': '2' }],
    ['new', undefined, { policy: 'agent_engine=allow' }],
  ];
  for (const [command, sub, parsed] of refused) {
    assert.throws(() => dispatchCommand(command, sub, { _: [], ...parsed }, { deps, caller: AGENT_A }), (error) => error.code === 1, command);
  }
  assert.deepEqual(ran, []);
  dispatchCommand('request-limit', undefined, { _: ['a'], field: 'depth_max', value: '2', reason: 'growth' }, { deps, caller: AGENT_A });
  dispatchCommand('migrate', undefined, { _: [], check: true }, { deps, caller: AGENT_A });
  // argv as parsed: the subcommand is the first positional, so the node is _[1] (own node for AGENT_A).
  dispatchCommand('session', 'new', { _: ['new', 'a', 'side'] }, { deps, caller: AGENT_A });
  dispatchCommand('config', 'set', { _: [] }, { deps, caller: OWNER });
  dispatchCommand('new', undefined, { _: [], budget: '5' }, { deps, caller: OWNER });
  assert.deepEqual(ran, ['request-limit', 'migrate', 'session', 'config', 'new']);
});
