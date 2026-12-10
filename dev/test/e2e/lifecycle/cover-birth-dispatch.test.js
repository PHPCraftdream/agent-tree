// In-process tests for the birth slot refusals (lifecycle/birth/impl.js, through its reservation seam) and the
// dispatcher branches the other tests do not reach in process (commands/dispatch.js). No engine is spawned here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-cover-birth-');
useAgentsRoot(root);
// The project is the sandbox too: the engine keeps the project's .gitignore up to date when a cell is made.
process.argv.push('--cwd', root);
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const birth = await import('../../../../skills/agent-new/assets/lib/lifecycle/birth.js');
const dispatch = await import('../../../../skills/agent-new/assets/commands/dispatch.js');

const agents = root;

function passport(address) {
  const parts = address.split('/');
  const dir = join(agents, '_meta', ...parts);
  mkdirSync(dir, { recursive: true });
  const parent = parts.length > 1 ? parts.slice(0, -1).join('/') : null;
  writeFileSync(join(dir, 'passport.json'), JSON.stringify({ address, parent, role: address, children: [], sessions: {}, pending_requests: [], state: 'live' }) + '\n');
}
function exitOf(fn) {
  try { fn(); } catch (error) { return { code: error.code, message: error.message }; }
  return null;
}
function capture(fn) {
  const out = [];
  const err = [];
  const log = console.log;
  const errorLog = console.error;
  console.log = (...parts) => out.push(parts.join(' '));
  console.error = (...parts) => err.push(parts.join(' '));
  try {
    fn();
  } finally {
    console.log = log;
    console.error = errorLog;
  }
  return { out, err };
}
const spec = (address) => ({
  address, role: 'r', model: 'claude-haiku-4-5', effort: 'low', forkFrom: null,
  backendName: 'claude', backendOpts: {}, limits: {},
});

test('a birth whose slot reservation is refused stops with the refusal of that reason, before any call', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(join(agents, '_meta'), { recursive: true });
  passport('root');
  let calls = 0;
  const refuse = (reserve) => birth.setBirthDeps({ backendCall: () => { calls += 1; throw new Error('the backend must not run'); }, reserve });
  try {
    refuse(() => ({ ok: false, reason: 'dup' }));
    assert.deepEqual(exitOf(() => birth.birthNode(spec('root/kid'))), {
      code: 1, message: 'Agent "root/kid" already exists, or is being created by another process right now.',
    });
    refuse(() => ({ ok: false, reason: 'mutex-busy' }));
    assert.equal(exitOf(() => birth.birthNode(spec('root/kid')))?.code, 7);
    refuse(() => ({ ok: false, reason: 'fanout', count: 3, fanoutMax: 3 }));
    const full = exitOf(() => birth.birthNode(spec('root/kid')));
    assert.equal(full.code, 2);
    assert.match(full.message, /root" already has 3 children \(live or in flight\), fanout_max=3/);
  } finally {
    refuse(undefined); // the real slot reservation again; the backend stays a stub that throws
  }
  assert.equal(calls, 0, 'nothing was billed');
});

// The dispatcher, in process: the --json send document, the brief function the wake layer calls, the default
// stderr writer, and the default exit of handleCliError (the process exit is replaced for the test).
test('send --json through the dispatcher prints one document; a plain send carries no brief', () => {
  const deps = {
    ...dispatch.defaultDispatchDeps,
    readMeta: (address) => (address === 'root' ? { children: [], contacts: [], parent: null } : null),
    readStdin: () => 'hello there',
    resolveSessionFlag: () => 'main',
    assertValidName: () => {},
    preflightSend: () => {},
    setDispatchedBrief: () => {},
    appendDialog: () => {},
    printSendResult: () => {},
    cmdSend: (address, message, command, session, prompt) => {
      const brief = prompt.brief();
      assert.equal(brief, null, 'a plain send has no brief');
      return { result: 'an answer', sessionId: 's1', costUsd: 0.2, costAvailable: true, session: 'main' };
    },
  };
  const out = capture(() => dispatch.dispatchCommand('send', undefined, { _: ['root'], json: true }, { deps, caller: { agent: null, via: 'owner' } }));
  const doc = JSON.parse(out.out.join('\n'));
  assert.equal(doc.schema, 1);
  assert.equal(doc.address, 'root');
  assert.equal(doc.answer, 'an answer');
  assert.equal(doc.exit, 0);
});

test('the default stderr writer and the default exit of handleCliError', async () => {
  const seen = capture(() => dispatch.defaultDispatchDeps.writeError('a line for stderr'));
  assert.deepEqual(seen.err, ['a line for stderr']);

  const realExit = process.exit;
  const exits = [];
  process.exit = (code) => { exits.push(code); };
  try {
    dispatch.handleCliError(new state.EngineDie('refused here', 4));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.exit = realExit;
  }
  assert.deepEqual(exits, [4]);
});

// The detached child (`--run-detached`), in process: the descriptor is "starting", the starter's marker is set,
// the brief arrives through the awaitGo seam, the call runs on a fake backend, and the answer is handed to the
// dispatcher's onAnswer (its ASK line is reported on stderr), then the terminal descriptor is written.
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js');
const NOW = new Date('2026-12-10T09:00:00.000Z');
const runs = await import('../../../../skills/agent-new/assets/lib/foundation/state/runs.js');

const FAKE_POLICY = ['agent_engine', 'agent_push', 'initiative'];
const fakeBackend = {
  name: 'fake',
  permissionModel: 'none',
  policyKeys: FAKE_POLICY,
  policyEnforced: FAKE_POLICY,
  envKeys: [],
  timeoutMs: () => 5000,
  validateOpts: () => {},
  call: ({ message }) => ({
    isError: false, result: `FAKE: ${message}\nASK(parent): is it ready?`, sessionId: 'fake-session', costUsd: 0, costAvailable: true,
  }),
};

test('the detached child: admitted, the call runs on the backend, onAnswer reports the ASK line, and the terminal descriptor is written', () => {
  rmSync(agents, { recursive: true, force: true });
  mkdirSync(agents, { recursive: true });
  meta.writeConfig({ depth_max: 4, fanout_max: 6, budget_usd: null, cell_commits: 'off' });
  meta.writeMeta('dt', {
    address: 'dt', role: 'detached', parent: null, children: [], contacts: [], limits: {}, pending_requests: [], state: 'live',
    ledger: { calls: 0, cost_usd: 0, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0 },
    sessions: { main: { id: 'fake-session', title: 'main', backend: 'fake', created: NOW.toISOString(), last_used: NOW.toISOString(), calls: 0, cost_usd: 0, unknown_cost_calls: 0, last_cache_read_tokens: 0, failed_calls: 0, history: [], state: 'open' } },
  });
  const runId = '4242-1765000000000';
  runs.writeRunDescriptor(runId, { run_id: runId, address: 'dt', session: 'main', state: 'starting', caller: null, started_at: NOW.toISOString(), pid: process.pid });

  state.backendRegistry.fake = fakeBackend;
  const savedMarker = process.env.AGENT_TREE_DETACHED_RUN;
  process.env.AGENT_TREE_DETACHED_RUN = runId;
  const seen = [];
  const deps = {
    ...dispatch.defaultDispatchDeps,
    writeError: (line) => seen.push(line),
    // The starter's go: the brief it would have written, handed over without a poll of the descriptor.
    awaitGo: () => ({ state: 'go', brief: null, dispatched: 'hello from the starter' }),
  };
  try {
    const result = dispatch.dispatchCommand('send', undefined, { _: ['dt'], 'run-detached': runId }, { deps, caller: { agent: null, via: 'owner' } });
    assert.equal(result.result, 'FAKE: hello from the starter\nASK(parent): is it ready?');
    assert.equal(result.session, 'main');
    assert.ok(seen.some((line) => /dt wants to ask its parent: "is it ready\?"/.test(line)), JSON.stringify(seen));
  } finally {
    if (savedMarker === undefined) delete process.env.AGENT_TREE_DETACHED_RUN;
    else process.env.AGENT_TREE_DETACHED_RUN = savedMarker;
    delete state.backendRegistry.fake;
  }
  const done = runs.readRunDescriptor(runId);
  assert.equal(done.state, 'done');
  assert.equal(done.exit, 0);
  assert.match(done.result, /^FAKE: hello from the starter/);
  assert.equal(done.document.address, 'dt');
  assert.equal(done.document.exit, 0);
  runs.removeRunDescriptor(runId);
});

test('the detached child refuses a bare invocation: no marker, or a marker for another run, is not a start', () => {
  const runId = '4242-1765000000001';
  runs.writeRunDescriptor(runId, { run_id: runId, address: 'dt', session: 'main', state: 'starting', caller: null, started_at: NOW.toISOString(), pid: process.pid });
  const savedMarker = process.env.AGENT_TREE_DETACHED_RUN;
  delete process.env.AGENT_TREE_DETACHED_RUN;
  try {
    assert.throws(() => dispatch.dispatchCommand('send', undefined, { _: ['dt'], 'run-detached': runId }, { deps: { ...dispatch.defaultDispatchDeps }, caller: { agent: null, via: 'owner' } }),
      (e) => e.code === 1 && /is not waiting to start on "dt"/.test(e.message));
  } finally {
    if (savedMarker !== undefined) process.env.AGENT_TREE_DETACHED_RUN = savedMarker;
  }
  runs.removeRunDescriptor(runId);
});
