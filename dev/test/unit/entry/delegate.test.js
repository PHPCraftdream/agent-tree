// Delegation (`delegate task`), agent node reach (state/caller.js) and the prompt provenance.
// Fake dispatcher deps: nothing is read from or written to a real tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EngineDie, parseArgs, reachOf, refuseOnOwnChain, refuseOutOfReach, COMMAND_FLAGS,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';
import {
  dispatchCommand, defaultDispatchDeps, validateCommandFlags,
} from '../../../../skills/agent-new/assets/commands/dispatch.js';
import { promptHeader } from '../../../../skills/agent-new/assets/lib/work/prompts/record.js';
import { timeoutFromFlag } from '../../../../skills/agent-new/assets/lib/lifecycle/wake/runs-wait.js';
import { systemPrompt } from '../../../../skills/agent-new/assets/lib/foundation/backend-call/prompt.js';

const KNOWN = new Set(['a', 'a/b', 'a/b/x', 'a/c', 'a/bc']);
const AGENT = { agent: 'a/b', via: 'cwd' };
const OWNER = { agent: null, via: 'owner' };

function world({ flags = {}, busy = false, stdin = 'brief body' } = {}) {
  const calls = [];
  const deps = {
    ...defaultDispatchDeps,
    readMeta: (address) => (KNOWN.has(address)
      ? { children: [], contacts: [{ name: 'peer', address: 'x/peer' }], sessions: { main: { state: 'open' } } }
      : null),
    readStdin: () => stdin,
    resolveSessionFlag: () => 'main',
    assertValidName: () => {},
    requireFlagValue: (name) => flags[name],
    parseTaskVars: () => ({}),
    preflightSend: (address) => {
      calls.push(['preflight', address]);
      if (!KNOWN.has(address)) throw new EngineDie(`Agent "${address}" not found.`, 3);
      if (busy) throw new EngineDie(`Session "main" of "${address}" is busy (send).`, 7);
    },
    assertNoOpenSlugClash: () => {},
    composeBrief: (address, message) => message,
    writeTaskBrief: (address, slug, body) => { calls.push(['write', address, slug, body]); return `tasks/0100-${slug}.md`; },
    setDispatchedBrief: () => {},
    cmdSend: (address, payload, kind, session, prompt) => {
      const text = typeof payload === 'function' ? payload() : payload;
      calls.push(['send', address, text, prompt]);
      return { result: 'ok', sessionId: 's', costUsd: 0, costAvailable: true };
    },
    appendDialog: () => {},
    printSendResult: () => {},
    cmdUp: () => { calls.push(['up']); return { result: 'ok' }; },
    cmdRelay: () => { calls.push(['relay']); return { result: 'ok' }; },
    cmdStatus: () => calls.push(['status']),
    cmdTask: () => calls.push(['task']),
    cmdSession: () => calls.push(['session']),
    cmdCompact: () => calls.push(['compact']),
    cmdRetire: () => calls.push(['retire']),
    cmdTree: (...args) => calls.push(['tree', ...args]),
    cmdLog: (...args) => calls.push(['log', ...args]),
    cmdRuns: (...args) => calls.push(['runs', ...args]),
    cmdCost: (...args) => calls.push(['cost', ...args]),
    cmdCostUnresolved: (...args) => calls.push(['costUnresolved', ...args]),
    cmdLocks: (...args) => calls.push(['locks', ...args]),
    cmdContacts: (...args) => calls.push(['contacts', ...args]),
    cmdRequestLimit: () => calls.push(['request-limit']),
  };
  return { deps, calls };
}

// One dispatch. `code` is 0 when the command ran, else the refusal's exit code.
function attempt(commandName, subName, positional, { caller = OWNER, flags = {}, busy = false, stdin } = {}) {
  const { deps, calls } = world({ flags, busy, stdin });
  try {
    dispatchCommand(commandName, subName, { _: positional, ...flags }, {
      argv: ['node', 'agent-tree.js', commandName, subName ?? ''], deps, caller, validate: () => {},
    });
    return { code: 0, calls };
  } catch (error) {
    if (!(error instanceof EngineDie)) throw error;
    return { code: error.code, message: error.message, calls };
  }
}

// [command, subcommand, positional builder, flags]: strict descendants only for an agent.
const STRICT = [
  ['send', undefined, (a) => [a], {}],
  ['relay', undefined, (a) => [a], { to: 'kid' }],
  ['delegate', 'task', (a) => ['task', a], { task: 'schema' }],
  ['task', 'open', (a) => ['open', a], {}],
  ['task', 'done', (a) => ['done', a], {}],
  ['task', 'resolve', (a) => ['resolve', a], {}],
  ['retire', undefined, (a) => [a], {}],
];

// Own node and descendants: an agent's own sessions and its own compact.
const OWN_OR_BELOW = [
  ['compact', undefined, (a) => [a], {}],
  ['session', 'new', (a) => ['new', a, 'name'], {}],
  ['session', 'close', (a) => ['close', a, 'name'], {}],
  ['session', 'list', (a) => ['list', a], {}],
  ['task', 'list', (a) => ['list', a], {}],
];

const OUTSIDE = ['a', 'a/c', 'a/bc'];

test('reachOf names the node each command acts on, its mode, and null for the commands outside reach', () => {
  assert.deepEqual(reachOf('send', undefined, { _: ['a/b'] }), { verb: 'send', address: 'a/b', mode: 'strict' });
  assert.deepEqual(reachOf('delegate', 'task', { _: ['task', 'a/b'] }), { verb: 'delegate task', address: 'a/b', mode: 'strict' });
  assert.deepEqual(reachOf('task', 'list', { _: ['list'] }), { verb: 'task list', address: null, mode: 'own', required: true });
  assert.deepEqual(reachOf('task', 'done', { _: ['done', 'a/b'] }), { verb: 'task done', address: 'a/b', mode: 'strict' });
  assert.deepEqual(reachOf('session', 'new', { _: ['new', 'a/b', 'n'] }), { verb: 'session new', address: 'a/b', mode: 'own', required: false });
  assert.deepEqual(reachOf('compact', undefined, { _: ['a/b'] }), { verb: 'compact', address: 'a/b', mode: 'own' });
  assert.deepEqual(reachOf('up', undefined, { _: ['a/b'] }), { verb: 'up', address: 'a/b', mode: 'self' });
  assert.deepEqual(reachOf('request-limit', undefined, { _: ['a/b'] }), { verb: 'request-limit', address: 'a/b', mode: 'self' });
  assert.deepEqual(reachOf('status', undefined, { _: ['a/b'] }), { verb: 'status', address: 'a/b', mode: 'read' });
  assert.deepEqual(reachOf('cost', 'unresolved', { _: ['unresolved', 'a/b'] }), { verb: 'cost unresolved', address: 'a/b', mode: 'read' });
  assert.deepEqual(reachOf('locks', 'list', { _: ['list'] }), { verb: 'locks list', address: null, mode: 'read' });
  assert.equal(reachOf('cost', 'acknowledge', { _: ['acknowledge'] }), null);
  assert.equal(reachOf('contacts', 'add', { _: ['add', 'a/b'] }), null, 'owner-only, refused before reach');
  assert.deepEqual(reachOf('delegate', 'area', { _: ['area', 'a/b'] }), { verb: 'delegate area', address: 'a/b', mode: 'strict' });
  assert.deepEqual(reachOf('area', 'list', { _: ['list', 'a/b'] }), { verb: 'area list', address: 'a/b', mode: 'self' });
  assert.deepEqual(reachOf('area', 'list', { _: ['list'] }), { verb: 'area list', address: null, mode: 'self' });
  assert.deepEqual(reachOf('area', 'approve', { _: ['approve', 'a/b/x'] }), { verb: 'area approve', address: 'a/b/x', mode: 'strict', required: true });
  assert.deepEqual(reachOf('area', 'refuse', { _: ['refuse', 'a/b/x'] }), { verb: 'area refuse', address: 'a/b/x', mode: 'strict', required: true });
  assert.equal(reachOf('area', 'bogus', { _: ['bogus', 'a/b'] }), null);
});

for (const [command, sub, positional, flags] of STRICT) {
  const label = `${command}${sub ? ` ${sub}` : ''}`;
  test(`agent reach: ${label} takes strict descendants only, nothing read or written on refusal`, () => {
    for (const address of [...OUTSIDE, 'a/b']) {
      const refused = attempt(command, sub, positional(address), { caller: AGENT, flags });
      assert.equal(refused.code, 1, `${label} ${address}`);
      const own = command === 'task' && address === 'a/b';
      assert.match(refused.message, own ? /may not name your own node "a\/b"/ : /outside your reach/, `${label} ${address}`);
      assert.deepEqual(refused.calls, [], `${label} ${address}`);
    }
    const allowed = attempt(command, sub, positional('a/b/x'), { caller: AGENT, flags });
    assert.equal(allowed.code, 0, `${label}: ${allowed.message}`);
    assert.notEqual(allowed.calls.length, 0);
  });
}

for (const [command, sub, positional, flags] of OWN_OR_BELOW) {
  const label = `${command}${sub ? ` ${sub}` : ''}`;
  test(`agent reach: ${label} takes its own node and below, refuses above and beside`, () => {
    for (const address of OUTSIDE) {
      const refused = attempt(command, sub, positional(address), { caller: AGENT, flags });
      assert.equal(refused.code, 1, `${label} ${address}`);
      assert.match(refused.message, /outside your reach/, `${label} ${address}`);
    }
    for (const address of ['a/b', 'a/b/x']) {
      const allowed = attempt(command, sub, positional(address), { caller: AGENT, flags });
      assert.equal(allowed.code, 0, `${label} ${address}: ${allowed.message}`);
    }
  });
}

test('owner reach: every command in both tables runs on every known node', () => {
  for (const [command, sub, positional, flags] of [...STRICT, ...OWN_OR_BELOW]) {
    for (const address of ['a', 'a/b', 'a/b/x']) {
      const r = attempt(command, sub, positional(address), { caller: OWNER, flags });
      assert.equal(r.code, 0, `${command} ${sub ?? ''} ${address}: ${r.message}`);
    }
  }
});

test('agent reach: up and request-limit name only the agent itself; the owner is not restricted', () => {
  assert.equal(attempt('up', undefined, ['a/b'], { caller: AGENT }).code, 0);
  for (const address of ['a', 'a/b/x']) {
    const refused = attempt('up', undefined, [address], { caller: AGENT });
    assert.equal(refused.code, 1, address);
    assert.match(refused.message, /may name only itself/, address);
    assert.deepEqual(refused.calls, [], address);
  }
  const limits = { field: 'depth_max', value: '2', reason: 'growth' };
  assert.equal(attempt('request-limit', undefined, ['a/b'], { caller: AGENT, flags: limits }).code, 0);
  assert.equal(attempt('request-limit', undefined, ['a/b/x'], { caller: AGENT, flags: limits }).code, 1);
  assert.equal(attempt('up', undefined, ['a/b/x'], { caller: OWNER }).code, 0);
});

const READS = [
  ['status', undefined, (a) => [a]],
  ['log', undefined, (a) => [a]],
  ['runs', undefined, (a) => [a]],
  ['tree', undefined, (a) => [a]],
  ['cost', undefined, (a) => [a]],
  ['cost', 'unresolved', (a) => ['unresolved', a]],
  ['locks', 'list', (a) => ['list', a]],
  ['contacts', 'list', (a) => ['list', a]],
];

for (const [command, sub, positional] of READS) {
  const label = `${command}${sub ? ` ${sub}` : ''}`;
  test(`agent reads: ${label} takes its own node and below, refused with the subtree message`, () => {
    for (const address of ['a', 'a/c', 'a/bc']) {
      const refused = attempt(command, sub, positional(address), { caller: AGENT });
      assert.equal(refused.code, 1, `${label} ${address}`);
      assert.match(refused.message, /is outside your subtree/, `${label} ${address}`);
      assert.deepEqual(refused.calls, [], `${label} ${address}`);
    }
    for (const address of ['a/b', 'a/b/x']) {
      const ok = attempt(command, sub, positional(address), { caller: AGENT });
      assert.equal(ok.code, 0, `${label} ${address}: ${ok.message}`);
    }
  });
}

test('agent reads without a node hand the command its own subtree as scope; the owner gets no argument', () => {
  const scope = { scope: 'a/b' };
  assert.deepEqual(attempt('tree', undefined, [], { caller: AGENT }).calls, [['tree', scope]]);
  assert.deepEqual(attempt('tree', undefined, [], { caller: OWNER }).calls, [['tree']]);
  assert.deepEqual(attempt('runs', undefined, [], { caller: AGENT }).calls, [['runs', scope]]);
  assert.deepEqual(attempt('cost', undefined, [], { caller: AGENT }).calls, [['cost', scope]]);
  assert.deepEqual(attempt('cost', 'unresolved', ['unresolved'], { caller: AGENT }).calls, [['costUnresolved', scope]]);
  assert.deepEqual(attempt('locks', 'list', ['list'], { caller: AGENT }).calls, [['locks', scope]]);
  assert.deepEqual(attempt('contacts', 'list', ['list'], { caller: AGENT }).calls, [['contacts', scope]]);
});

test('contacts add and remove are owner-only', () => {
  const add = attempt('contacts', 'add', ['add', 'a/b/x'], { caller: AGENT, flags: { name: 'p', peer: 'a/c' } });
  assert.equal(add.code, 1);
  assert.match(add.message, /"contacts add" is owner-only/);
  assert.equal(attempt('contacts', 'remove', ['remove', 'a/b/x'], { caller: AGENT }).code, 1);
  assert.equal(attempt('contacts', 'add', ['add', 'a/b/x'], { caller: OWNER, flags: { name: 'p', peer: 'a/c' } }).code, 0);
});

test('agent reach: task list and session list need an address', () => {
  for (const command of ['task', 'session']) {
    const refused = attempt(command, 'list', ['list'], { caller: AGENT });
    assert.equal(refused.code, 1);
    assert.match(refused.message, /needs a node it may reach: \w+ list <address>, where <address> is "a\/b" or a node below it\.$/);
  }
});

test('agent reach: the refusal of a missing address names what each mode accepts', () => {
  const accepted = {
    strict: 'a node below "a/b" ("a/b/...")',
    own: '"a/b" or a node below it',
    read: '"a/b" or a node below it',
    self: '"a/b" only',
  };
  for (const [mode, text] of Object.entries(accepted)) {
    assert.throws(() => refuseOutOfReach(AGENT, { verb: 'v', address: null, mode, required: true }),
      (error) => error instanceof EngineDie && error.message.endsWith(`<address> is ${text}.`), mode);
  }
  assert.match(attempt('area', 'approve', ['approve'], { caller: AGENT }).message, /is a node below "a\/b"/);
});

test('agent reach: task open, done and resolve on the own node name who accepts and what to do', () => {
  for (const verb of ['open', 'done', 'resolve']) {
    const { message } = attempt('task', verb, [verb, 'a/b'], { caller: AGENT });
    for (const part of [`"task ${verb}" may not name your own node`, 'the owner or the parent',
      'checkpoint save --verification <text> --next-step <text>', 'report', 'task list a/b']) {
      assert.ok(message.includes(part), `${verb}: ${part} in ${message}`);
    }
    assert.doesNotMatch(message, /outside your reach/);
  }
});

test('agent reach: a relay to a contact outside its reach is refused; a child is not', () => {
  const contact = attempt('relay', undefined, ['a/b/x'], { caller: AGENT, flags: { to: 'peer' } });
  assert.equal(contact.code, 1);
  assert.match(contact.message, /"x\/peer" is outside your reach/);
  assert.deepEqual(contact.calls.filter(([name]) => name === 'relay'), []);
  assert.equal(attempt('relay', undefined, ['a/b/x'], { caller: OWNER, flags: { to: 'peer' } }).code, 0);
});

test('delegation: the brief names the agent delegator and the chain, the prompt record says delegate', () => {
  const r = attempt('delegate', 'task', ['task', 'a/b/x'], { caller: AGENT, flags: { task: 'schema' }, stdin: 'do the schema' });
  assert.equal(r.code, 0, r.message);
  const write = r.calls.find(([name]) => name === 'write');
  assert.equal(write[1], 'a/b/x');
  assert.equal(write[2], 'schema');
  assert.equal(write[3], 'Delegated by a/b (chain: a/b -> a/b/x).\n\ndo the schema');
  const send = r.calls.find(([name]) => name === 'send');
  assert.ok(send[2].startsWith(`${write[3]}\n\n---\n`), 'the dispatched message carries the same brief body');
  assert.equal(send[3].kind, 'delegate');
  assert.equal(send[3].from, 'a/b');
  assert.equal(send[3].delegatedBy, 'a/b');
});

test('delegation by the owner is recorded as user, with the chain from the top node down', () => {
  const r = attempt('delegate', 'task', ['task', 'a/b/x'], { caller: OWNER, flags: { task: 'schema' }, stdin: 'go' });
  assert.equal(r.code, 0, r.message);
  const write = r.calls.find(([name]) => name === 'write');
  assert.equal(write[3], 'Delegated by user (chain: a -> a/b -> a/b/x).\n\ngo');
  assert.equal(r.calls.find(([name]) => name === 'send')[3].delegatedBy, 'user');
});

test('delegation: a busy target answers exit 7 before any brief is written', () => {
  const r = attempt('delegate', 'task', ['task', 'a/b/x'], { caller: AGENT, flags: { task: 'schema' }, busy: true });
  assert.equal(r.code, 7);
  assert.deepEqual(r.calls.filter(([name]) => name === 'write' || name === 'send'), []);
});

test('delegation: an unknown addressee inside the subtree is exit 3 and writes nothing', () => {
  const r = attempt('delegate', 'task', ['task', 'a/b/nobody'], { caller: AGENT, flags: { task: 'schema' } });
  assert.equal(r.code, 3);
  assert.deepEqual(r.calls.filter(([name]) => name === 'write' || name === 'send'), []);
});

test('delegation needs a node and a --task slug', () => {
  assert.equal(attempt('delegate', 'task', ['task'], { caller: OWNER, flags: { task: 'schema' } }).code, 1);
  const noSlug = attempt('delegate', 'task', ['task', 'a/b/x'], { caller: AGENT });
  assert.equal(noSlug.code, 1);
  assert.match(noSlug.message, /needs --task <slug>/);
});

test('a delegation never targets the caller or a node above it', () => {
  assert.throws(() => refuseOnOwnChain(AGENT, 'a'), /own chain upward/);
  assert.throws(() => refuseOnOwnChain(AGENT, 'a/b'), /own chain upward/);
  assert.doesNotThrow(() => refuseOnOwnChain(AGENT, 'a/b/x'));
  assert.doesNotThrow(() => refuseOnOwnChain(AGENT, 'a/bc'));
  assert.doesNotThrow(() => refuseOnOwnChain(OWNER, 'a'));
});

test('delegate flags: task, task-var, session, json, detach and the internal run-detached only; unknown subcommands are named', () => {
  assert.deepEqual(COMMAND_FLAGS.delegate.task, ['task', 'task-var', 'session', 'json', 'detach', 'run-detached']);
  assert.doesNotThrow(() => validateCommandFlags('delegate', 'task', parseArgs(['task', 'a', '--task', 's', '--json'])));
  assert.throws(() => validateCommandFlags('delegate', 'task', parseArgs(['task', 'a', '--reason', 'x'])), /Unknown flag --reason/);
  assert.throws(() => validateCommandFlags('delegate', 'bogus', parseArgs(['bogus', 'a'])), /Unknown subcommand "bogus" for "delegate"/);
  assert.doesNotThrow(() => validateCommandFlags('delegate', 'area', parseArgs(['area', 'a', '--role', 'r', '--reason', 'x'])));
  assert.doesNotThrow(() => validateCommandFlags('delegate', 'area', parseArgs(['area', 'a', '--json'])));
  assert.throws(() => validateCommandFlags('delegate', 'area', parseArgs(['area', 'a', '--task', 's'])), /Unknown flag --task/);
});

test('promptHeader names the delegator only when there is one', () => {
  const base = {
    kind: 'delegate', from: 'a/b', to: 'a/b/x', session: 'main', iso: '2026-12-09T10:00:00+00:00',
    chain: ['a/b', 'a/b/x'], brief: '0100-schema.md', slug: 'schema', caller: AGENT, missing: [],
  };
  const delegated = promptHeader({ ...base, delegatedBy: 'a/b' });
  assert.match(delegated, /^- kind: delegate$/m);
  assert.match(delegated, /^- delegated by: a\/b$/m);
  assert.match(delegated, /^- chain: a\/b, a\/b\/x$/m);
  assert.doesNotMatch(promptHeader(base), /delegated by/);
});

test('the engine paragraph names delegation and the refusal outside the subtree, only under agent_engine=allow', () => {
  const meta = { role: 'worker', address: 'a/b', parent: 'a', children: ['x'], contacts: [] };
  const allow = systemPrompt(meta, { agent_engine: 'allow' });
  assert.match(allow, /Look at your subtree with the subtree command/);
  assert.match(allow, /delegate task <address> --task <slug> --cwd "\$AGENT_TREE_PROJECT"/);
  assert.match(allow, /Ask your parent with up/);
  assert.match(allow, /Nodes outside your subtree are refused/);
  const deny = systemPrompt(meta, { agent_engine: 'deny' });
  assert.doesNotMatch(deny, /delegate task|AGENT_TREE_|subtree/);
});

// Detached calls (`--detach`, `runs wait|result`): only the refusals and the pure checks run here;
// a detached child is spawned only by the process test (dev/test/process/misc/detach-runs.test.js).
test('--detach refusals come back before any brief, prompt record or spawn', () => {
  const busy = attempt('send', undefined, ['a/b'], { flags: { detach: true }, busy: true });
  assert.equal(busy.code, 7);
  assert.ok(!busy.calls.some(([kind]) => kind === 'send' || kind === 'write'));
  const delegated = attempt('delegate', 'task', ['task', 'a/b'], { flags: { detach: true, task: 'schema' }, busy: true });
  assert.equal(delegated.code, 7);
  assert.ok(!delegated.calls.some(([kind]) => kind === 'write' || kind === 'send'));
  assert.equal(attempt('send', undefined, ['zz'], { flags: { detach: true } }).code, 3);
  assert.equal(attempt('send', undefined, ['a/b'], { flags: { detach: 'a/b' } }).code, 1);
});

test('the internal child switch is refused without the starter\'s marker, and --timeout belongs to runs wait', () => {
  assert.equal(attempt('send', undefined, ['a/b'], { flags: { 'run-detached': '41237-1765301234567' } }).code, 1);
  assert.equal(attempt('runs', undefined, ['a'], { flags: { timeout: '5' } }).code, 1);
  assert.ok(COMMAND_FLAGS.send.includes('detach'));
  assert.ok(COMMAND_FLAGS.delegate.task.includes('detach'));
  assert.ok(COMMAND_FLAGS.runs.includes('timeout'));
});

test('runs wait and runs result name a run, so no node reach applies; a malformed run id dies before any read', () => {
  assert.equal(reachOf('runs', 'wait', { _: ['wait', '41237-1765301234567'] }), null);
  assert.equal(reachOf('runs', 'result', { _: ['result', '41237-1765301234567'] }), null);
  assert.deepEqual(reachOf('runs', undefined, { _: ['a/b'] }), { verb: 'runs', address: 'a/b', mode: 'read' });
  assert.equal(attempt('runs', 'wait', ['wait', '../x']).code, 1);
  assert.equal(attempt('runs', 'result', ['result', '']).code, 1);
});

test('runs wait --timeout takes whole seconds from 1 to 600 (default 90)', () => {
  assert.equal(timeoutFromFlag(undefined), 90);
  assert.equal(timeoutFromFlag('600'), 600);
  for (const bad of ['0', '601', '1.5', 'soon', true]) {
    assert.throws(() => timeoutFromFlag(bad), (error) => error.code === 1, String(bad));
  }
});

test('the detach sentence reaches the agent_engine=allow prompt only', () => {
  const meta = { role: 'worker', address: 'a/b', parent: 'a', children: [], contacts: [] };
  assert.doesNotMatch(systemPrompt(meta, {}), /--detach|runs wait/);
  assert.match(systemPrompt(meta, { agent_engine: 'allow' }), /add --detach to send or delegate task.*runs wait <id>.*runs result <id>/);
});
