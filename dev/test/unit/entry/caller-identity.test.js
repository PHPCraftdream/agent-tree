// Caller identity (state/caller.js) and the owner-only refusals the dispatcher applies.
// Guard rail, not a security boundary: these tests pin the engine's own decisions only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  EngineDie, resolveCaller, ownerOnlyName, refuseAgentOwnerCommand, CALLER_ENV, engineHint,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import { dispatchCommand, dispatchAskReplies, defaultDispatchDeps } from '../../../../skills/agent-new/assets/commands/dispatch.js';
import { lostRunMessage, stillRunningMessage, notFinishedMessage } from '../../../../skills/agent-new/assets/lib/lifecycle/wake/runs-wait.js';
import { fanoutRefusal } from '../../../../skills/agent-new/assets/lib/lifecycle/birth/preflight.js';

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
  assert.equal(ownerOnlyName('profile', 'restore', { apply: true }), 'profile restore --apply');
  assert.equal(ownerOnlyName('profile', 'export', { apply: true }), 'profile export --apply');
  assert.equal(ownerOnlyName('profile', 'export', {}), null);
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

test('an agent calling new is refused with or without limit flags, and pointed at delegate area', () => {
  for (const parsed of [{}, { budget: '5' }, { 'depth-max': '2', 'fanout-max': '3' }]) {
    assert.throws(
      () => refuseAgentOwnerCommand('new', undefined, parsed, AGENT_A),
      (error) => error instanceof EngineDie && error.code === 1 && /delegate area/.test(error.message),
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
    cmdProfile: () => ran.push('profile'),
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
    ['profile', 'configure', {}],
    ['profile', 'update', {}],
    ['profile', 'export', { apply: true }],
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
  assert.throws(() => dispatchCommand('profile', 'update', { _: ['update', 'a'], apply: true }, { deps, caller: AGENT_A, validate: () => {} }),
    (error) => error.code === 1 && /--apply is only valid/.test(error.message));
  assert.throws(() => dispatchCommand('profile', 'update', { _: ['update', 'a'], 'confirm-root': '/tmp/tree' }, { deps, caller: AGENT_A, validate: () => {} }),
    (error) => error.code === 1 && /--confirm-root is only valid/.test(error.message));
  dispatchCommand('request-limit', undefined, { _: ['a'], field: 'depth_max', value: '2', reason: 'growth' }, { deps, caller: AGENT_A });
  dispatchCommand('migrate', undefined, { _: [], check: true }, { deps, caller: AGENT_A });
  // argv as parsed: the subcommand is the first positional, so the node is _[1] (own node for AGENT_A).
  dispatchCommand('session', 'new', { _: ['new', 'a', 'side'] }, { deps, caller: AGENT_A });
  dispatchCommand('config', 'set', { _: [] }, { deps, caller: OWNER });
  dispatchCommand('new', undefined, { _: [], budget: '5' }, { deps, caller: OWNER });
  dispatchCommand('profile', 'export', { _: ['export'] }, { deps, caller: OWNER });
  assert.deepEqual(ran, ['request-limit', 'migrate', 'session', 'config', 'new', 'profile']);
});

// engineHint: the one rule for every hint that names the engine (foundation/hint.js).
const AGENT_FORM = (command) => `node "$AGENT_TREE_ENGINE" ${command} --cwd "$AGENT_TREE_PROJECT"`;
const OWNER_FORM = (command) => `node "<ENGINE>" ${command} --cwd "<PROJECT>"`;

test('engineHint: an agent gets the variables form; the owner and a missing caller get placeholders', () => {
  assert.equal(engineHint('up root/a', { agent: 'root/a', via: 'env' }), AGENT_FORM('up root/a'));
  assert.equal(engineHint('up root/a', { agent: null, via: 'owner' }), OWNER_FORM('up root/a'));
  assert.equal(engineHint('up root/a', null), OWNER_FORM('up root/a'));
  for (const hint of [engineHint('x', null), engineHint('x', { agent: 'r', via: 'env' })]) {
    assert.doesNotMatch(hint, /agent-tree\.js/, 'no made-up program name');
  }
});

test('engineHint with no caller argument reads the process caller (the owner here: no variable, no cell)', () => {
  const saved = process.env[CALLER_ENV];
  delete process.env[CALLER_ENV];
  try {
    assert.equal(engineHint('cost unresolved [address] [--json]'), OWNER_FORM('cost unresolved [address] [--json]'));
  } finally {
    if (saved !== undefined) process.env[CALLER_ENV] = saved;
  }
});

test('the ASK hint of a relay family follows the same rule (the process caller decides the form)', () => {
  const lines = [];
  const deps = { ...defaultDispatchDeps, writeError: (line) => lines.push(line), isSafeShortName: () => true, readMeta: () => null };
  dispatchAskReplies('ASK(parent): q', 'root/a', { children: [], contacts: [] }, deps);
  assert.match(lines[0], /run: node "(<ENGINE>|\$AGENT_TREE_ENGINE)" up root\/a --cwd "(<PROJECT>|\$AGENT_TREE_PROJECT)"\]$/);
  assert.doesNotMatch(lines[0], /agent-tree\.js/);
});

test('the run and birth hints follow the same rule as the other families', () => {
  const agent = { agent: 'root', via: 'env' };
  assert.match(lostRunMessage({ run_id: 'r1', address: 'root/a', pid: 9 }, agent), new RegExp(escape(AGENT_FORM('runs root/a'))));
  assert.match(lostRunMessage({ run_id: 'r1', address: 'root/a', pid: 9 }, null), new RegExp(escape(OWNER_FORM('log root/a'))));
  assert.match(stillRunningMessage('r1', 'root/a', 12, agent), new RegExp(escape(AGENT_FORM('runs wait r1'))));
  assert.match(notFinishedMessage('r1', 'root/a', null), new RegExp(escape(OWNER_FORM('runs result r1'))));
  assert.doesNotMatch(fanoutRefusal('root', 2, 2).message, /agent-tree\.js/);
  assert.match(fanoutRefusal('root', 2, 2).message, /request-limit root --field fanout_max/);
});

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

test('resolveCaller: a working directory under the agents root with no cell above it is the owner', () => {
  const agentsRoot = mkdtempSync(join(tmpdir(), 'caller-bare-'));
  mkdirSync(join(agentsRoot, 'loose', 'folder'), { recursive: true });
  try {
    assert.deepEqual(resolveCaller({ env: {}, cwd: join(agentsRoot, 'loose', 'folder'), agentsRoot }), { agent: null, via: 'owner' });
  } finally {
    rmSync(agentsRoot, { recursive: true, force: true });
  }
});

// Task #37: an explicitly selected backend on `session new --memory` is an
// executor change for a fresh session — owner-only. Without the flag, a memory
// launch stays on the node's default/configured backend and stays open.
test('session new --memory --backend is owner-only; either flag alone stays open', () => {
  assert.equal(ownerOnlyName('session', 'new', { memory: true, backend: 'beta' }), 'session new --memory --backend');
  assert.equal(ownerOnlyName('session', 'new', { memory: true }), null);
  assert.equal(ownerOnlyName('session', 'new', { backend: 'beta' }), null);
  assert.equal(ownerOnlyName('session', 'list', { memory: true, backend: 'beta' }), null);
  assert.throws(
    () => refuseAgentOwnerCommand('session', 'new', { memory: true, backend: 'beta' }, AGENT_A),
    (error) => error instanceof EngineDie && error.code === 1 && /owner-only/.test(error.message) && /session new --memory --backend/.test(error.message),
  );
  assert.doesNotThrow(() => refuseAgentOwnerCommand('session', 'new', { memory: true, backend: 'beta' }, OWNER));
  assert.doesNotThrow(() => refuseAgentOwnerCommand('session', 'new', { memory: true }, AGENT_A));
});

test('dispatch: an agent is refused an explicit backend memory launch before any backend call; the owner goes through', () => {
  const ran = [];
  const deps = { ...defaultDispatchDeps, cmdSession: () => ran.push('session') };
  assert.throws(
    () => dispatchCommand('session', 'new', { _: ['new', 'a', 'fresh'], memory: true, backend: 'beta' }, { deps, caller: AGENT_A }),
    (error) => error.code === 1 && /owner-only/.test(error.message),
  );
  assert.deepEqual(ran, [], 'the refusal must land before the session command runs any backend work');
  dispatchCommand('session', 'new', { _: ['new', 'a', 'fresh'], memory: true, backend: 'beta' }, { deps, caller: OWNER });
  dispatchCommand('session', 'new', { _: ['new', 'a', 'fresh'], memory: true }, { deps, caller: AGENT_A });
  assert.deepEqual(ran, ['session', 'session']);
});
