// `send --detach` in process: the starter (startDetachedRun) and the child (runDetachedChild). The
// child process is replaced by a fake spawn that writes the handshake the real child would write, and
// the poll sleep is a seam, so each handshake step runs in order. The backend is a fake, reached
// through callBackendDeps like the agent-env tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
process.argv.push('--cwd', root);
const detach = await import('../../../../../skills/agent-new/assets/lib/lifecycle/wake/detach.js');
const meta = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js?detach-meta-unit');
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const runs = await import('../../../../../skills/agent-new/assets/lib/foundation/state/runs.js');
const { callBackendDeps } = await import('../../../../../skills/agent-new/assets/lib/foundation/backend-call/invoke.js');
const promptLayout = await import('../../../../../skills/agent-new/assets/lib/work/prompts/layout.js');

const realSpawn = detach.detachDeps.spawn;
const realSleep = detach.detachDeps.sleep;
const realResolve = callBackendDeps.resolveBackendModule;
const realWait = process.env.AT_DETACH_WAIT_MS;
test.after(() => {
  detach.detachDeps.spawn = realSpawn;
  detach.detachDeps.sleep = realSleep;
  callBackendDeps.resolveBackendModule = realResolve;
  if (realWait === undefined) delete process.env.AT_DETACH_WAIT_MS; else process.env.AT_DETACH_WAIT_MS = realWait;
  delete process.env[detach.DETACHED_MARKER];
});

const exitOf = (fn) => { try { fn(); } catch (e) { return e; } return null; };
const quiet = (fn) => {
  const out = [];
  const log = console.log;
  console.log = (line) => out.push(String(line));
  try { fn(); } finally { console.log = log; }
  return out;
};

// A node with the given sessions (default: one open session "main").
function node(address, { sessions = { main: { id: 'm1', state: 'open', calls: 0, cost_usd: 0 } } } = {}) {
  meta.writeMeta(address, { address, role: 't', parent: null, children: [], contacts: [], ledger: {}, sessions });
  mkdirSync(state.cellDir(address), { recursive: true });
}

// The fake child: records the spawn and writes `fields` into the descriptor, as the real child would.
// The run id is the last argv of the spawned child.
function spawnWriting(fields, { pid = 4321 } = {}) {
  const seen = { argv: null, opts: null, runId: null };
  detach.detachDeps.spawn = (exe, argv, opts) => {
    seen.argv = argv; seen.opts = opts; seen.runId = argv[argv.length - 1];
    if (fields) runs.updateRunDescriptor(seen.runId, (d) => ({ ...d, ...fields }));
    return { pid, unref() {} };
  };
  return seen;
}

// A fake backend behind callBackend: `behaviour(opts)` answers each call; the calls are returned.
function fakeBackend(behaviour) {
  const calls = [];
  callBackendDeps.resolveBackendModule = () => ({
    call: (opts) => { calls.push(opts); return behaviour(opts); },
  });
  return calls;
}
const OK = (opts) => ({ isError: false, result: `answer:${opts.message}`, sessionId: 's-1', costUsd: 0, costAvailable: false });

// --- starter ----------------------------------------------------------------

test('the starter refuses an unknown node before anything is spawned', () => {
  const seen = spawnWriting(null);
  const e = exitOf(() => detach.startDetachedRun({ address: 'nobody', session: 'main', dispatch: 'x', parsedArgs: {} }));
  assert.equal(e.code, 3);
  assert.equal(seen.argv, null);
});

test('the starter refuses an empty message before anything is spawned', () => {
  node('s-empty');
  const seen = spawnWriting(null);
  const e = exitOf(() => detach.startDetachedRun({ address: 's-empty', session: 'main', dispatch: '', parsedArgs: {} }));
  assert.equal(e.code, 1);
  assert.match(e.message, /No message/);
  assert.equal(seen.argv, null);
});

test('the child is spawned detached with the run marker; a refusal at admission removes the descriptor', () => {
  node('s-refused');
  const seen = spawnWriting({ state: 'refused', error: 'Session busy.', exit: 7 });
  const e = exitOf(() => detach.startDetachedRun({ address: 's-refused', session: 'main', dispatch: 'hi', parsedArgs: {} }));
  assert.equal(e.code, 7);
  assert.equal(e.message, 'Session busy.');
  assert.equal(seen.opts.detached, true);
  assert.equal(seen.opts.stdio, 'ignore');
  assert.equal(seen.opts.env[detach.DETACHED_MARKER], seen.runId);
  assert.equal(seen.argv.at(-2), '--run-detached');
  assert.equal(existsSync(runs.runDescriptorPath(seen.runId)), false, 'the refused descriptor is removed');
});

test('a child that never reports back is "not confirmed" (exit 4) when the handshake budget runs out', () => {
  node('s-silent');
  process.env.AT_DETACH_WAIT_MS = '30';
  const seen = spawnWriting(null);
  const e = exitOf(() => detach.startDetachedRun({ address: 's-silent', session: 'main', dispatch: 'hi', parsedArgs: {} }));
  delete process.env.AT_DETACH_WAIT_MS;
  assert.equal(e.code, 4);
  assert.match(e.message, /Not confirmed: the detached child for "s-silent" did not report back/);
  assert.match(e.message, new RegExp(`\\(run ${seen.runId}, descriptor state "starting", no child pid recorded\\)`));
  assert.ok(existsSync(runs.runDescriptorPath(seen.runId)), 'the starting descriptor stays for inspection');
});

test('an unconfirmed start names the recorded child pid stage', () => {
  node('s-silent-pid');
  const seen = spawnWriting({ pid: 5050 });
  process.env.AT_DETACH_WAIT_MS = '30';
  const e = exitOf(() => detach.startDetachedRun({ address: 's-silent-pid', session: 'main', dispatch: 'hi', parsedArgs: {} }));
  delete process.env.AT_DETACH_WAIT_MS;
  assert.equal(e.code, 4);
  assert.match(e.message, new RegExp(`\\(run ${seen.runId}, descriptor state "starting", child pid recorded\\)`));
});

test('an unconfirmed start reports a non-ok descriptor status with the run id', () => {
  node('s-silent-corrupt');
  const seen = spawnWriting(null);
  const clock = freezeClock();
  const realWait = process.env.AT_DETACH_WAIT_MS;
  const realSleepNow = detach.detachDeps.sleep;
  process.env.AT_DETACH_WAIT_MS = '30';
  detach.detachDeps.sleep = () => { writeFileSync(runs.runDescriptorPath(seen.runId), '{corrupt'); clock.advance(60); };
  let e;
  try {
    e = exitOf(() => detach.startDetachedRun({ address: 's-silent-corrupt', session: 'main', dispatch: 'hi', parsedArgs: {} }));
  } finally {
    detach.detachDeps.sleep = realSleepNow;
    if (realWait === undefined) delete process.env.AT_DETACH_WAIT_MS; else process.env.AT_DETACH_WAIT_MS = realWait;
    clock.restore();
  }
  assert.equal(e.code, 4);
  assert.match(e.message, new RegExp(`\\(run ${seen.runId}, descriptor invalid\\)`));
});

test('a child that cannot be spawned removes its descriptor and exits 4', () => {
  node('s-nospawn');
  const seen = spawnWriting(null, { pid: null });
  const e = exitOf(() => detach.startDetachedRun({ address: 's-nospawn', session: 'main', dispatch: 'hi', parsedArgs: {} }));
  assert.equal(e.code, 4);
  assert.match(e.message, /Could not start the detached child process for "s-nospawn"/);
  assert.equal(existsSync(runs.runDescriptorPath(seen.runId)), false);
});

test('a dispatch that throws after admission aborts the child and rethrows the error', () => {
  node('s-abort');
  const seen = spawnWriting({ state: 'admitted' });
  const e = exitOf(() => detach.startDetachedRun({
    address: 's-abort', session: 'main', dispatch: () => { throw new state.EngineDie('brief failed', 5); }, parsedArgs: {},
  }));
  assert.equal(e.code, 5);
  assert.equal(e.message, 'brief failed');
  const d = runs.readRunDescriptor(seen.runId);
  assert.equal(d.state, 'abort');
  assert.equal(d.error, 'brief failed');
  assert.equal(d.exit, 5);
});

test('a start that is admitted writes "go" with the brief and the message, and prints the start line', () => {
  node('s-go');
  const seen = spawnWriting({ state: 'admitted' });
  const prompt = { kind: 'send', from: null, caller: null };
  let returned = null;
  const printed = quiet(() => { returned = detach.startDetachedRun({ address: 's-go', session: 'main', dispatch: 'hello there', parsedArgs: {}, prompt }); });
  assert.deepEqual(printed, [`run ${seen.runId} started on s-go`]);
  assert.deepEqual(returned, { run_id: seen.runId, address: 's-go', session: 'main', status: 'started' });
  const d = runs.readRunDescriptor(seen.runId);
  assert.equal(d.state, 'go');
  assert.equal(d.dispatched, 'hello there');
  assert.equal(d.brief, null);
  assert.equal(promptLayout.listPromptFiles('s-go').length, 1, 'detached foreground records its prompt via readConfig');
});

test('--json: the start is one JSON document; the brief named by the prompt is stored in the descriptor', () => {
  node('s-json');
  const seen = spawnWriting({ state: 'admitted' });
  const prompt = { brief: () => 'brief-1.md', kind: 'send' };
  const printed = quiet(() => detach.startDetachedRun({ address: 's-json', session: 'main', dispatch: 'json body', parsedArgs: { json: true }, prompt }));
  const doc = JSON.parse(printed.join('\n'));
  assert.deepEqual(doc, { schema: 1, run_id: seen.runId, address: 's-json', session: 'main', status: 'started' });
  assert.equal(runs.readRunDescriptor(seen.runId).brief, 'brief-1.md');
});

// --- child ------------------------------------------------------------------

test('the child refuses to run without the marker, or for a run that is not waiting on this node', () => {
  const e1 = exitOf(() => detach.runDetachedChild('555-5', { address: 'c-none' }));
  assert.equal(e1.code, 1);
  assert.match(e1.message, /--run-detached is internal to send --detach/);
  node('c-other');
  runs.writeRunDescriptor('555-6', { run_id: '555-6', address: 'c-other', session: 'main', state: 'starting' });
  process.env[detach.DETACHED_MARKER] = '555-6';
  const e2 = exitOf(() => detach.runDetachedChild('555-6', { address: 'elsewhere' }));
  delete process.env[detach.DETACHED_MARKER];
  assert.equal(e2.code, 1);
  assert.match(e2.message, /is not waiting to start on "elsewhere"/);
});

// A starting descriptor and the marker, so runDetachedChild may start the call for `address`.
function childRun(runId, address, session = 'main') {
  runs.writeRunDescriptor(runId, { run_id: runId, address, session, state: 'starting', caller: null, extra: null });
  process.env[detach.DETACHED_MARKER] = runId;
}

test('the child is refused before admission when its session is closed: state refused, exit code kept', () => {
  node('c-closed', { sessions: { closed: { id: 'c1', state: 'closed', calls: 0, cost_usd: 0 } } });
  childRun('601-1', 'c-closed', 'closed');
  const calls = fakeBackend(OK);
  const e = exitOf(() => quiet(() => detach.runDetachedChild('601-1', { address: 'c-closed', onAnswer() {} })));
  delete process.env[detach.DETACHED_MARKER];
  assert.ok(e, 'the child failed');
  assert.equal(calls.length, 0, 'no backend call was made');
  const d = runs.readRunDescriptor('601-1');
  assert.equal(d.state, 'refused');
  assert.equal(d.exit, e.code);
});

test('an admitted child that gets "go" runs the call and writes "done" with the answer, the document and the exit', () => {
  node('c-ok');
  childRun('602-1', 'c-ok');
  const calls = fakeBackend(OK);
  let answered = null;
  detach.detachDeps.sleep = () => {
    runs.updateRunDescriptor('602-1', (d) => ({ ...d, state: 'go', brief: null, dispatched: 'the message' }));
  };
  const out = quiet(() => detach.runDetachedChild('602-1', { address: 'c-ok', onAnswer: (o) => { answered = o; } }));
  delete process.env[detach.DETACHED_MARKER];
  assert.equal(out.length, 0, 'the answer goes through the collector, not stdout');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message, 'the message');
  assert.equal(answered.result, 'answer:the message');
  const d = runs.readRunDescriptor('602-1');
  assert.equal(d.state, 'done');
  assert.equal(d.exit, 0);
  assert.equal(d.result, 'answer:the message');
  assert.equal(d.error, null);
  assert.equal(typeof d.ended_at, 'string');
  assert.equal(d.document.answer, 'answer:the message');
});

test('a backend failure after admission ends the run "failed" with the error, and is rethrown', () => {
  node('c-fail');
  childRun('603-1', 'c-fail');
  fakeBackend(() => ({ isError: true, result: 'backend said no', costUsd: 0, costAvailable: false }));
  detach.detachDeps.sleep = () => {
    runs.updateRunDescriptor('603-1', (d) => ({ ...d, state: 'go', brief: null, dispatched: 'x' }));
  };
  const e = exitOf(() => quiet(() => detach.runDetachedChild('603-1', { address: 'c-fail', onAnswer() {} })));
  delete process.env[detach.DETACHED_MARKER];
  assert.ok(e, 'the failure is rethrown');
  const d = runs.readRunDescriptor('603-1');
  assert.equal(d.state, 'failed');
  assert.equal(d.exit, e.code ?? 1);
  assert.equal(d.error, e.message);
});

test('a starter that aborts is seen by the child: state failed, the abandoned message, the starter exit code', () => {
  node('c-abandon');
  childRun('604-1', 'c-abandon');
  fakeBackend(OK);
  detach.detachDeps.sleep = () => {
    runs.updateRunDescriptor('604-1', (d) => ({ ...d, state: 'abort', error: 'brief failed', exit: 5 }));
  };
  const e = exitOf(() => quiet(() => detach.runDetachedChild('604-1', { address: 'c-abandon', onAnswer() {} })));
  delete process.env[detach.DETACHED_MARKER];
  assert.match(e.message, /was abandoned before its call: brief failed/);
  assert.equal(e.code, 5);
  assert.equal(runs.readRunDescriptor('604-1').state, 'failed');
});

test('a child whose starter vanished (no descriptor) gives up with "no brief arrived"', () => {
  node('c-vanish');
  childRun('605-1', 'c-vanish');
  fakeBackend(OK);
  detach.detachDeps.sleep = () => {
    runs.removeRunDescriptor('605-1');
  };
  const e = exitOf(() => quiet(() => detach.runDetachedChild('605-1', { address: 'c-vanish', onAnswer() {} })));
  delete process.env[detach.DETACHED_MARKER];
  assert.match(e.message, /no brief arrived for detached run 605-1/);
});

// --- regression: starter never rewrites the child-owned descriptor ---------------------------

function freezeClock() { const realNow = Date.now; let t = realNow(); Date.now = () => t; return { advance(ms) { t += ms; }, restore() { Date.now = realNow; } }; }

test("the starter keeps the child's admitted pid; it never rewrites the child-owned descriptor after spawn", () => {
  node('s-admitted-pid');
  const seen = spawnWriting({ state: 'admitted', pid: 5050 });
  const printed = quiet(() => detach.startDetachedRun({ address: 's-admitted-pid', session: 'main', parsedArgs: {}, dispatch: 'hi' }));
  assert.equal(printed.length, 1);
  const d = runs.readRunDescriptor(seen.runId);
  assert.equal(d.state, 'go');
  assert.equal(d.pid, 5050);
});

test('a child that fails before admission is refused with its error and the descriptor is removed', () => {
  node('s-early-fail');
  const seen = spawnWriting({ state: 'failed', pid: null, error: 'child failed before admission', exit: 5 });
  const e = exitOf(() => detach.startDetachedRun({ address: 's-early-fail', session: 'main', parsedArgs: {}, dispatch: 'hi' }));
  assert.equal(e.code, 5);
  assert.equal(e.message, 'child failed before admission');
  assert.equal(existsSync(runs.runDescriptorPath(seen.runId)), false);
});

test('the starter refuses go if the child stopped waiting (failed before brief) and does not overwrite the terminal state', () => {
  node('s-go-lost');
  const seen = spawnWriting({ state: 'admitted' });
  let e;
  const printed = quiet(() => { e = exitOf(() => detach.startDetachedRun({
    address: 's-go-lost', session: 'main', parsedArgs: {},
    dispatch: () => { runs.updateRunDescriptor(seen.runId, (d) => ({ ...d, state: 'failed', error: 'child ended', exit: 8 })); return 'hello'; },
  })); });
  assert.deepEqual(printed, []);
  assert.equal(e.code, 4);
  assert.match(e.message, /no longer waiting for its brief/);
  const d = runs.readRunDescriptor(seen.runId);
  assert.equal(d.state, 'failed');
  assert.equal(d.error, 'child ended');
  assert.equal(d.exit, 8);
});

test('a dispatch failure stays primary when the descriptor cannot be marked abort', () => {
  node('s-abort-lost');
  const seen = spawnWriting({ state: 'admitted' });
  let e;
  const printed = quiet(() => { e = exitOf(() => detach.startDetachedRun({
    address: 's-abort-lost', session: 'main', parsedArgs: {},
    dispatch: () => { runs.removeRunDescriptor(seen.runId); throw new state.EngineDie('brief failed', 5); },
  })); });
  assert.deepEqual(printed, []);
  assert.equal(e.code, 5);
  assert.equal(e.message, 'brief failed');
  assert.equal(existsSync(runs.runDescriptorPath(seen.runId)), false, 'the abort update must not recreate the descriptor');
});

test('awaitDispatch polls a valid admitted descriptor until the deadline', () => {
  node('c-wait-deadline');
  childRun('606-1', 'c-wait-deadline');
  const calls = fakeBackend(OK);
  const realWait = process.env.AT_DETACH_WAIT_MS;
  process.env.AT_DETACH_WAIT_MS = '50';
  const clock = freezeClock();
  detach.detachDeps.sleep = () => clock.advance(60);
  let e;
  try {
    const printed = quiet(() => { e = exitOf(() => detach.runDetachedChild('606-1', { address: 'c-wait-deadline', onAnswer() {} })); });
    assert.equal(printed.length, 0);
  } finally {
    detach.detachDeps.sleep = realSleep;
    if (realWait === undefined) delete process.env.AT_DETACH_WAIT_MS; else process.env.AT_DETACH_WAIT_MS = realWait;
    delete process.env[detach.DETACHED_MARKER];
    clock.restore();
  }
  assert.ok(e);
  assert.match(e.message, /no brief arrived/);
  assert.match(e.message, /state stayed "admitted"/);
  assert.equal(calls.length, 0, 'no backend call was made');
  assert.equal(runs.readRunDescriptor('606-1').state, 'failed');
  assert.equal(runs.readRunDescriptor('606-1').exit, 1);
});

test('awaitDispatch does not treat an invalid/corrupt descriptor as a vanished starter; it reaches the deadline', () => {
  node('c-wait-corrupt');
  childRun('607-1', 'c-wait-corrupt');
  const calls = fakeBackend(OK);
  const corruptPath = runs.runDescriptorPath('607-1');
  const realWait = process.env.AT_DETACH_WAIT_MS;
  process.env.AT_DETACH_WAIT_MS = '50';
  const clock = freezeClock();
  detach.detachDeps.sleep = () => { writeFileSync(corruptPath, '{corrupt'); clock.advance(60); };
  let e;
  try {
    const printed = quiet(() => { e = exitOf(() => detach.runDetachedChild('607-1', { address: 'c-wait-corrupt', onAnswer() {} })); });
    assert.equal(printed.length, 0);
  } finally {
    detach.detachDeps.sleep = realSleep;
    if (realWait === undefined) delete process.env.AT_DETACH_WAIT_MS; else process.env.AT_DETACH_WAIT_MS = realWait;
    delete process.env[detach.DETACHED_MARKER];
    clock.restore();
  }
  assert.ok(e);
  assert.match(e.message, /descriptor could not be read \(invalid\)/);
  assert.equal(calls.length, 0, 'no backend call was made');
});

test('--detach is a bare switch: absent is false, a value is a usage error', () => {
  assert.equal(detach.detachRequested({}), false);
  assert.equal(detach.detachRequested({ detach: true }), true);
  const e = exitOf(() => detach.detachRequested({ detach: 'yes' }));
  assert.equal(e.code, 1);
  assert.match(e.message, /--detach takes no value/);
});
