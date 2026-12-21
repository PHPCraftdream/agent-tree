// `runs cancel` in process: each outcome with its exit code and JSON document, the rights, and the
// descriptor transitions. The tree kill is a seam (cancelDeps.killTree) and liveness is a seam
// (runsDeps.kill), so no real process is signalled here; real processes are in
// process/kill-tree/runs-cancel.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sandbox, useAgentsRoot } from '../../../helpers/lifecycle/fixture.js';

const root = sandbox();
useAgentsRoot(root);
process.argv.push('--cwd', root);
const cancel = await import('../../../../../skills/agent-new/assets/lib/lifecycle/wake/runs-cancel.js');
const runs = await import('../../../../../skills/agent-new/assets/lib/foundation/state/runs.js');
const state = await import('../../../../../skills/agent-new/assets/lib/foundation/state.js');
const locks = await import('../../../../../skills/agent-new/assets/lib/coordination/locks-core.js');
const ledger = await import('../../../../../skills/agent-new/assets/lib/coordination/meta.js');
const display = await import('../../../../../skills/agent-new/assets/lib/views/display.js');

const LIVE = 424242; // alive for the liveness seam
const DEAD = 424243; // gone for the liveness seam
const AT = '2026-12-10T10:00:00.000Z';
const realKillTree = cancel.cancelDeps.killTree;
const realKill = runs.runsDeps.kill;
const realSessionDeps = { ...locks.sessionDeps };
test.afterEach(() => {
  cancel.cancelDeps.killTree = realKillTree;
  runs.runsDeps.kill = realKill;
  Object.assign(locks.sessionDeps, realSessionDeps);
});

function setAlive(pids) {
  runs.runsDeps.kill = (pid) => {
    if (pids.includes(pid)) return true;
    throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
  };
}

let seq = 0;
function run(over = {}) {
  const id = `${process.pid}-${5000 + ++seq}`;
  const d = {
    schema: 1, run_id: id, address: 'a', session: 'main', call: 'send', caller: null, state: 'go', pid: LIVE,
    pid_fingerprint: null, started_at: AT, ended_at: null, exit: null, brief: null, dispatched: null, extra: null,
    result: null, document: null, warnings: [], error: null, ...over,
  };
  runs.writeRunDescriptor(id, d);
  return d;
}

// A session lock as the child writes it: its token carries the child's pid (v1 shape).
function holdLock(address, session, pid) {
  const p = state.lockPath(address, session);
  mkdirSync(dirname(p), { recursive: true });
  const token = `${pid}-1`;
  writeFileSync(p, JSON.stringify({ started_at: AT, call: 'send', session, token }) + '\n');
  return token;
}
const lockFile = (address, session) => state.lockPath(address, session);

// Runs fn and captures what it prints; a die() becomes { exit, message }.
function capture(fn) {
  const out = [];
  const log = console.log;
  console.log = (line) => out.push(String(line));
  try {
    fn();
    return { exit: 0, out, message: null };
  } catch (e) {
    return { exit: e.code, out, message: e.message };
  } finally {
    console.log = log;
  }
}

const cancelOf = (runId, opts = {}) => cancel.cmdRunsCancel({ runId, now: () => AT, ...opts });
const fakeKill = (result) => {
  const calls = [];
  cancel.cancelDeps.killTree = (pid) => { calls.push(pid); return result; };
  return calls;
};

test('usage: a malformed run id is refused with exit 1', () => {
  const r = capture(() => cancelOf('nope'));
  assert.equal(r.exit, 1);
  assert.match(r.message, /Usage: runs cancel <run-id>/);
});

test('an unknown run id is exit 3, as for runs wait', () => {
  const r = capture(() => cancelOf('999999-999999'));
  assert.equal(r.exit, 3);
  assert.match(r.message, /Refused: no run/);
});

test('rights: an agent that did not start the run is refused with exit 1 and nothing is touched', () => {
  const d = run({ caller: 'a' });
  const calls = fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id, { caller: { agent: 'a/b' } }));
  assert.equal(r.exit, 1);
  assert.match(r.message, /started by "a"/);
  assert.match(r.message, /may read it with runs wait or runs result/);
  assert.deepEqual(calls, []);
  assert.equal(runs.readRunDescriptor(d.run_id).cancel_requested, undefined);
});

test('rights: a run started by the owner is refused to every agent', () => {
  const d = run({ caller: null });
  const r = capture(() => cancelOf(d.run_id, { caller: { agent: 'a' } }));
  assert.equal(r.exit, 1);
  assert.match(r.message, /started by the owner/);
});

test('already finished: exit 11 with the final state, nothing killed, the JSON document says so', () => {
  const d = run({ state: 'done', exit: 0 });
  const calls = fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id, { json: true }));
  assert.equal(r.exit, 11);
  assert.match(r.message, /Already finished: run .* ended as done/);
  assert.deepEqual(calls, []);
  const doc = JSON.parse(r.out[0]);
  assert.equal(doc.schema, 1);
  assert.equal(doc.outcome, 'already_finished');
  assert.equal(doc.state, 'done');
  assert.equal(doc.exit, 11);
});

test('lost: a pid that is gone is exit 4 and nothing is killed or recorded', () => {
  setAlive([]);
  const d = run({ pid: DEAD });
  const calls = fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id));
  assert.equal(r.exit, 4);
  assert.match(r.message, /Lost: run .* has no live process \(pid 424243\), so nothing was killed/);
  assert.deepEqual(calls, []);
  assert.equal(runs.readRunDescriptor(d.run_id).cancel_requested, undefined);
});

test('lost: a live pid that is not the run process (start-time fingerprint differs) is not proven, so nothing is killed', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE, pid_fingerprint: 'not-this-process' });
  const calls = fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id));
  assert.equal(r.exit, 4);
  assert.deepEqual(calls, []);
});

test('runProcessProven: liveness alone decides when no fingerprint was recorded', () => {
  setAlive([LIVE]);
  assert.equal(cancel.runProcessProven(run({ pid: LIVE, pid_fingerprint: null })), true);
  assert.equal(cancel.runProcessProven(run({ pid: DEAD, pid_fingerprint: null })), false);
});

test('stopped: the run is recorded, killed by its pid, its lock released, and the run ends as cancelled', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  const token = holdLock('a', 'main', LIVE);
  const calls = fakeKill({ confirmed: true, note: 'taskkill /T /F' });
  const r = capture(() => cancelOf(d.run_id, { json: true }));
  assert.equal(r.exit, 0, r.message);
  assert.deepEqual(calls, [LIVE]);
  assert.equal(existsSync(lockFile('a', 'main')), false, 'the run held the lock: it is released');
  const doc = JSON.parse(r.out[0]);
  assert.equal(doc.outcome, 'stopped');
  assert.equal(doc.state, 'failed');
  assert.equal(doc.exit, 0);
  assert.deepEqual(doc.cancel_requested, { by: 'owner', at: AT });

  const after = runs.readRunDescriptor(d.run_id);
  assert.equal(after.state, 'failed');
  assert.equal(after.exit, runs.RUN_CANCELLED_EXIT);
  assert.equal(after.cancelled, true);
  assert.equal(after.ended_at, AT);
  assert.match(after.error, /^Cancelled: run .* was stopped by runs cancel \(requested by owner at /);
  assert.match(after.error, /cost is unknown until acknowledged/);
  assert.equal(after.document.outcome, 'cancelled');
  assert.equal(after.document.exit, 12);
  assert.ok(token);
});

test('stopped: a starter agent is recorded as the requester; no lock held means none is released', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE, caller: 'a', state: 'admitted' });
  fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id, { caller: { agent: 'a' } }));
  assert.equal(r.exit, 0, r.message);
  assert.match(r.out[0], /^Stopped: run .* on "a": its process tree is gone \(confirmed\)\./);
  assert.match(r.out[0], /This run held no session lock/);
  assert.equal(runs.readRunDescriptor(d.run_id).cancel_requested.by, 'a');
});

test('stopped: without a clock seam the request is stamped with the real time', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  fakeKill({ confirmed: true, note: 'x' });
  const before = Date.now();
  const r = capture(() => cancel.cmdRunsCancel({ runId: d.run_id, json: true }));
  assert.equal(r.exit, 0, r.message);
  const at = Date.parse(JSON.parse(r.out[0]).cancel_requested.at);
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, 'an ISO time within the call');
});

test('stopped: a lock held by another pid is not this run’s and stays in place', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  holdLock('a', 'main', 555555);
  fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id));
  assert.equal(r.exit, 0, r.message);
  assert.equal(existsSync(lockFile('a', 'main')), true);
});

test('not confirmed: nothing released, the session lock flagged suspected-orphan, exit 9 with what to inspect', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  holdLock('a', 'main', LIVE);
  fakeKill({ confirmed: false, note: 'root pid still alive after 10 s' });
  const r = capture(() => cancelOf(d.run_id, { json: true }));
  assert.equal(r.exit, 9);
  assert.match(r.message, /Not confirmed: run .* may still be running \(root pid still alive after 10 s\)\. Nothing was released/);
  assert.match(r.message, /flagged suspected-orphan/);
  assert.match(r.message, /locks release/);
  const lock = JSON.parse(readFileSync(lockFile('a', 'main'), 'utf8'));
  assert.equal(lock.suspectedOrphan, true, 'the lock is still held and flagged');
  const doc = JSON.parse(r.out[0]);
  assert.equal(doc.outcome, 'not_confirmed');
  assert.equal(doc.state, 'running');
  const after = runs.readRunDescriptor(d.run_id);
  assert.equal(after.state, 'go', 'the descriptor keeps the run as it was');
  assert.deepEqual(after.cancel_requested, { by: 'owner', at: AT });
});

test('not confirmed: a flag that cannot be written is said plainly; the lock stays', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  holdLock('a', 'main', LIVE);
  locks.sessionDeps.writeFileSync = () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
  locks.sessionDeps.writeJsonAtomic = () => { throw new Error('disk'); };
  const errors = [];
  const err = console.error;
  console.error = (line) => errors.push(String(line));
  try {
    fakeKill({ confirmed: false, note: 'stuck' });
    const r = capture(() => cancelOf(d.run_id));
    assert.equal(r.exit, 9);
    assert.match(r.message, /could not be flagged: do not treat "a" as safe/);
  } finally {
    console.error = err;
  }
  assert.ok(errors.some((line) => /could not durably mark/.test(line)));
  assert.equal(existsSync(lockFile('a', 'main')), true);
});

test('not confirmed without a lock of its own: exit 9, and no session is flagged', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  holdLock('a', 'main', 555555);
  fakeKill({ confirmed: false, note: 'stuck' });
  const r = capture(() => cancelOf(d.run_id));
  assert.equal(r.exit, 9);
  assert.match(r.message, /held no session lock, so none was flagged/);
  assert.equal(JSON.parse(readFileSync(lockFile('a', 'main'), 'utf8')).suspectedOrphan, undefined);
});

test('a run that ended on its own just before the kill keeps its own terminal record: exit 11', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  cancel.cancelDeps.killTree = () => {
    runs.updateRunDescriptor(d.run_id, (x) => ({ ...x, state: 'done', exit: 0, result: 'ok' }));
    return { confirmed: true, note: 'x' };
  };
  const r = capture(() => cancelOf(d.run_id, { json: true }));
  assert.equal(r.exit, 11);
  assert.match(r.message, /just before the stop; its own record stands/);
  assert.equal(JSON.parse(r.out[0]).outcome, 'already_finished');
  const after = runs.readRunDescriptor(d.run_id);
  assert.equal(after.state, 'done');
  assert.equal(after.cancelled, undefined);
});

test('a session lock file that is not readable is not this run’s', () => {
  setAlive([LIVE]);
  const d = run({ pid: LIVE });
  mkdirSync(dirname(lockFile('a', 'main')), { recursive: true });
  writeFileSync(lockFile('a', 'main'), 'not json');
  fakeKill({ confirmed: true, note: 'x' });
  assert.equal(capture(() => cancelOf(d.run_id)).exit, 0);
});

test('descriptor transitions: terminal states, the request record, and the cancelled end', () => {
  assert.equal(runs.isTerminalRun({ state: 'done' }), true);
  assert.equal(runs.isTerminalRun({ state: 'failed' }), true);
  assert.equal(runs.isTerminalRun({ state: 'refused' }), true);
  assert.equal(runs.isTerminalRun({ state: 'go' }), false);
  assert.equal(runs.effectiveRunState({ state: 'refused' }), 'refused');

  const asked = runs.withCancelRequest({ run_id: '1-2', state: 'go' }, 'owner', AT);
  assert.deepEqual(asked.cancel_requested, { by: 'owner', at: AT });
  assert.equal(asked.state, 'go', 'a request alone changes no state');

  const ended = runs.cancelledRun(asked, { error: 'Cancelled: x', document: { outcome: 'cancelled' }, ended_at: AT });
  assert.equal(ended.state, 'failed');
  assert.equal(ended.exit, 12);
  assert.equal(ended.cancelled, true);
  assert.equal(ended.result, null);
  assert.equal(runs.effectiveRunState(ended), 'failed');
});

test('processFingerprint: a pid that does not exist has no fingerprint', () => {
  assert.equal(locks.processFingerprint(2147483646) ?? null, null);
});

// The ledger (<address>/runs.jsonl) of a stopped run: one end record, outcome cancelled, no cost written.
const LEDGER = 'led';
const ledgerEnds = (runId) => (existsSync(ledger.runsPath(LEDGER)) ? readFileSync(ledger.runsPath(LEDGER), 'utf8').split('\n')
  .filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((e) => e.run === runId && e.ev === 'end') : []);
const ledgerRow = (runId) => ledger.readRuns(LEDGER, 0).find((r) => r.run === runId);

test('ledger: a stopped run gets one end record, outcome cancelled, with no cost invented', () => {
  setAlive([LIVE]);
  const d = run({ address: LEDGER, pid: LIVE });
  ledger.runStart(LEDGER, { call: 'send', session: 'main', id: d.run_id });
  fakeKill({ confirmed: true, note: 'x' });
  const r = capture(() => cancelOf(d.run_id));
  assert.equal(r.exit, 0, r.message);
  const ends = ledgerEnds(d.run_id);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].outcome, 'cancelled');
  assert.equal('cost_usd' in ends[0], false, 'the stopped call cost is unknown: nothing is written');
  assert.match(ends[0].error, /stopped by runs cancel/);
  assert.equal(ledgerRow(d.run_id).outcome, 'cancelled');
  assert.equal(ledgerRow(d.run_id).cost_usd, undefined);
});

test('ledger: a call that wrote its own end record before the kill is not written twice', () => {
  setAlive([LIVE]);
  const d = run({ address: LEDGER, pid: LIVE });
  ledger.runStart(LEDGER, { call: 'send', session: 'main', id: d.run_id });
  ledger.runEnd(LEDGER, d.run_id, { isError: true, result: 'boom', costUsd: 0.5 });
  fakeKill({ confirmed: true, note: 'x' });
  assert.equal(capture(() => cancelOf(d.run_id)).exit, 0);
  const ends = ledgerEnds(d.run_id);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].outcome, 'error');
  assert.equal(ends[0].cost_usd, 0.5, 'the call’s own record stands');
});

test('ledger: a run with no start line gets no end line (nothing to pair with)', () => {
  setAlive([LIVE]);
  const d = run({ address: 'led-nostart', pid: LIVE });
  fakeKill({ confirmed: true, note: 'x' });
  assert.equal(capture(() => cancelOf(d.run_id)).exit, 0);
  assert.equal(existsSync(ledger.runsPath('led-nostart')), false);
});

test('ledger: an unconfirmed stop writes no end record (the run is not known to have ended)', () => {
  setAlive([LIVE]);
  const d = run({ address: LEDGER, pid: LIVE });
  ledger.runStart(LEDGER, { call: 'send', session: 'main', id: d.run_id });
  fakeKill({ confirmed: false, note: 'stuck' });
  assert.equal(capture(() => cancelOf(d.run_id)).exit, 9);
  assert.equal(ledgerEnds(d.run_id).length, 0);
  assert.equal(ledgerRow(d.run_id).outcome, 'unknown');
});

test('ledger: runs <address> and its JSON show cancelled, not UNKNOWN', () => {
  setAlive([LIVE]);
  const d = run({ address: 'led-view', pid: LIVE });
  ledger.runStart('led-view', { call: 'send', session: 'main', id: d.run_id });
  fakeKill({ confirmed: true, note: 'x' });
  assert.equal(capture(() => cancelOf(d.run_id)).exit, 0);

  state.args._ = ['led-view'];
  const text = capture(() => display.cmdRuns()).out.join('\n');
  assert.match(text, /\bcancelled\b/);
  assert.doesNotMatch(text, /UNKNOWN/);

  state.args.json = true;
  try {
    const doc = JSON.parse(capture(() => display.cmdRuns()).out[0]);
    const row = doc.runs.find((x) => x.run === d.run_id);
    assert.equal(row.outcome, 'cancelled');
    assert.equal(row.cost_usd, undefined);
    assert.ok(row.ended);
  } finally {
    delete state.args.json;
    state.args._ = [];
  }
});

// The fail-closed descriptor probe/update contract in foundation/state/runs.js: every non-'ok'
// probe status refuses an update without touching the file, and the write happens only after the
// change callback returns. Unique ids ('777-…') so nothing else in this file touches these files.
test('probe/update: every non-ok classification fails closed and a valid probe covers the happy paths', () => {
  mkdirSync(runs.RUNS_DIR, { recursive: true });

  // A malformed id classifies as missing without touching the filesystem.
  assert.deepEqual(runs.probeRunDescriptor('not-an-id'), { status: 'missing', descriptor: null });

  // A well-formed id with no file: missing, and update refuses without creating the file.
  const absent = '777-1';
  assert.deepEqual(runs.probeRunDescriptor(absent), { status: 'missing', descriptor: null });
  assert.throws(() => runs.updateRunDescriptor(absent, () => ({})), /Cannot update run descriptor .*: missing/);
  assert.equal(existsSync(runs.runDescriptorPath(absent)), false);

  // Invalid JSON at the descriptor path: invalid, update refuses, bytes unchanged.
  const corrupt = '777-2';
  writeFileSync(runs.runDescriptorPath(corrupt), 'not json\n');
  assert.deepEqual(runs.probeRunDescriptor(corrupt), { status: 'invalid', descriptor: null });
  const corruptBytes = readFileSync(runs.runDescriptorPath(corrupt));
  assert.throws(() => runs.updateRunDescriptor(corrupt, () => ({})), /invalid/);
  assert.deepEqual(readFileSync(runs.runDescriptorPath(corrupt)), corruptBytes);

  // JSON whose run_id belongs to another run: invalid too, probe and refusal alike.
  const foreign = '777-3';
  writeFileSync(runs.runDescriptorPath(foreign), JSON.stringify({ run_id: 'other' }) + '\n');
  assert.deepEqual(runs.probeRunDescriptor(foreign), { status: 'invalid', descriptor: null });
  const foreignBytes = readFileSync(runs.runDescriptorPath(foreign));
  assert.throws(() => runs.updateRunDescriptor(foreign, () => ({})), /invalid/);
  assert.deepEqual(readFileSync(runs.runDescriptorPath(foreign)), foreignBytes);

  // A directory where the file should be: unreadable, update refuses, the directory remains.
  const unreadable = '777-4';
  mkdirSync(runs.runDescriptorPath(unreadable), { recursive: true });
  assert.deepEqual(runs.probeRunDescriptor(unreadable), { status: 'unreadable', descriptor: null });
  assert.throws(() => runs.updateRunDescriptor(unreadable, () => ({})), /unreadable/);
  assert.equal(existsSync(runs.runDescriptorPath(unreadable)), true);

  // A valid descriptor: ok with exactly what was written; expectedStates gate the transition.
  const good = '777-5';
  const desc = { run_id: good, state: 'starting' };
  runs.writeRunDescriptor(good, desc);
  const probe = runs.probeRunDescriptor(good);
  assert.equal(probe.status, 'ok');
  assert.deepEqual(probe.descriptor, desc);
  assert.throws(
    () => runs.updateRunDescriptor(good, () => ({ ...desc, state: 'admitted' }), { expectedStates: ['admitted'] }),
    /from state starting/,
  );
  assert.equal(runs.readRunDescriptor(good).state, 'starting', 'a failed gate writes nothing');
  runs.updateRunDescriptor(good, (x) => ({ ...x, state: 'admitted' }), { expectedStates: ['starting'] });
  assert.equal(runs.readRunDescriptor(good).state, 'admitted');
  runs.updateRunDescriptor(good, (x) => ({ ...x, exit: 0 }));
  assert.equal(runs.readRunDescriptor(good).exit, 0);

  // A change callback that throws must leave the descriptor unchanged: the write happens only
  // after change returns.
  const throwing = '777-6';
  runs.writeRunDescriptor(throwing, { run_id: throwing, state: 'starting' });
  assert.throws(
    () => runs.updateRunDescriptor(throwing, () => { throw new Error('change failed'); }),
    /change failed/,
  );
  assert.equal(runs.readRunDescriptor(throwing).state, 'starting');
});
