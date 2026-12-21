// `runs cancel` with real processes. A detached call runs against the STUB backend; AT_STUB_SLOW_MS keeps
// its stub call blocked, so the detached child is alive when the cancel arrives. The cancel kills that
// child's process tree by its own pid; nothing is killed by name. Every run is ended before its sandbox
// goes away (the retrying cleanup waits for the child to exit).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupSandbox, makeSandbox, readStubCalls, runEngine } from '../../helpers/backend-harness.js';

const STARTED = /^run (\d+-\d+) started on (\S+)\n$/;
const sandboxRuns = (sb) => join(sb.agentsRoot, '_meta', 'runs');
const descriptorOf = (sb, id) => JSON.parse(readFileSync(join(sandboxRuns(sb), `${id}.json`), 'utf8'));
const stubCount = (sb, ev) => readStubCalls(sb.dir).filter((c) => c.ev === ev).length;
const lockFileOf = (sb, address, session) => join(sb.agentsRoot, '_meta', address, 'locks', `${session}.json`);
const TERMINAL = new Set(['done', 'failed', 'refused']);

// Diagnostic-safe descriptor summary: state words and booleans only; no paths, pids, ids, message text.
function summarizeDescriptor(d) {
  if (!d || typeof d !== 'object') return null;
  return {
    state: typeof d.state === 'string' ? d.state : 'invalid',
    has_pid: Number.isInteger(d.pid) && d.pid > 0,
    has_fingerprint: typeof d.pid_fingerprint === 'string',
    terminal: TERMINAL.has(d.state),
    cancel_requested: Boolean(d.cancel_requested),
  };
}

function readDescriptorSafe(sb, id) {
  try { return descriptorOf(sb, id); } catch { return null; }
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
// Bounded polls, never a fixed sleep: an observable effect, or the test fails with its name.
function waitUntil(what, cond, polls = 300) {
  for (let i = 0; i < polls; i++) {
    if (cond()) return;
    sleepSync(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

// Per-test fixture with failure-only diagnostics and owner-cleanup so a cleanup error can never mask
// the primary failure and no live child process survives the test.
function withFixture(t, fn) {
  const sb = makeSandbox();
  const active = new Set();
  const startedAt = Date.now();
  const phases = [];
  let currentPhase = 'setup';
  let beforeSubstitution = null;
  let observed = null;
  let failureCleanup = null;
  let primary = null;
  const trace = {
    phase(name) { currentPhase = name; phases.push({ name, ms: Date.now() - startedAt }); },
    observe(d) { observed = summarizeDescriptor(d); },
    beforeSubstitution(d) { beforeSubstitution = summarizeDescriptor(d); },
    onFailure(fnCleanup) { failureCleanup = fnCleanup; },
  };
  const diagnostic = () => JSON.stringify({
    marker: 'runs-cancel-flake',
    elapsed_ms: Date.now() - startedAt,
    phase: currentPhase,
    phases,
    starts: stubCount(sb, 'start'),
    ends: stubCount(sb, 'end'),
    active_runs: active.size,
    observed_state: observed,
    state_before_substitution: beforeSubstitution,
  });
  try {
    return fn({ sb, active, trace });
  } catch (error) {
    primary = error;
    t.diagnostic(diagnostic());
    throw error;
  } finally {
    if (primary && failureCleanup) {
      try { failureCleanup(); } catch { phases.push({ name: 'restore-error', ms: Date.now() - startedAt }); }
    }
    const failures = cleanupSandbox(sb, [...active]);
    if (failures.length > 0) {
      if (primary) t.diagnostic('runs-cancel-cleanup ' + failures.join(','));
      else {
        t.diagnostic('runs-cancel-cleanup ' + failures.join(','));
        throw new Error('runs-cancel cleanup failed: ' + failures.join(','));
      }
    }
  }
}

function birth(sb, address) {
  const r = runEngine(sb.dir, ['new', address, '--role', 'r'], { stdin: 'brief' });
  assert.equal(r.status, 0, r.stderr);
}

function startDetached(sb, args, { stdin = 'hello', env = {} } = {}) {
  const r = runEngine(sb.dir, [...args, '--detach'], { stdin, env });
  assert.equal(r.status, 0, r.stderr);
  const m = STARTED.exec(r.stdout);
  assert.ok(m, `unexpected start line: ${r.stdout}`);
  return m[1];
}

// Waits until the detached child started after `startsBefore` stub calls and holds the session lock.
// The count is taken just before the detached start: `new` also calls the stub.
function waitInCall(sb, address, id, startsBefore, session = 'main', trace = null) {
  waitUntil('the detached child to enter its stub call', () => stubCount(sb, 'start') > startsBefore && existsSync(lockFileOf(sb, address, session)));
  const d = descriptorOf(sb, id);
  if (trace) trace.observe(d);
  return d.pid;
}

describe('runs cancel: real processes', { timeout: 600000 }, () => {
  it('stops the detached child tree by its pid: exit 0, the run ends cancelled, the lock is released', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    const starts = stubCount(sb, 'start');
    const ends = stubCount(sb, 'end');
    trace.phase('start');
    const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '60000' } });
    active.add(id);
    trace.phase('wait');
    const pid = waitInCall(sb, 'a', id, starts, 'main', trace);
    assert.ok(alive(pid), 'the child is running before the cancel');

    trace.phase('cancel');
    const r = runEngine(sb.dir, ['runs', 'cancel', id, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.schema, 1);
    assert.equal(doc.outcome, 'stopped');
    assert.equal(doc.state, 'failed');
    assert.equal(doc.exit, 0);
    assert.equal(doc.cancel_requested.by, 'owner');
    trace.phase('verify');
    assert.equal(alive(pid), false, 'the child process is gone');
    assert.equal(existsSync(lockFileOf(sb, 'a', 'main')), false, 'the lock the child held is released');

    const d = descriptorOf(sb, id);
    assert.equal(d.state, 'failed');
    assert.equal(d.exit, 12);
    assert.equal(d.cancelled, true);
    assert.equal(stubCount(sb, 'end'), ends, 'the stub call never finished');
    const row = JSON.parse(runEngine(sb.dir, ['runs', 'a', '--json']).stdout).runs.find((x) => x.run === id);
    assert.equal(row.outcome, 'cancelled', 'the ledger end is written by the cancel: not UNKNOWN');
    assert.equal(row.cost_usd, undefined, 'the cost of the stopped call is not invented');

    const waited = runEngine(sb.dir, ['runs', 'wait', id, '--timeout', '5']);
    assert.equal(waited.status, 12, waited.stderr);
    assert.match(waited.stderr, /Cancelled: run .* was stopped by runs cancel/);
    const result = runEngine(sb.dir, ['runs', 'result', id, '--json']);
    assert.equal(result.status, 12, result.stderr);
    assert.equal(JSON.parse(result.stdout).outcome, 'cancelled');

    const again = runEngine(sb.dir, ['runs', 'cancel', id]);
    assert.equal(again.status, 11, again.stderr);
    assert.match(again.stderr, /Already finished/);
    active.delete(id);
  }));

  it('rights: an agent above the run or the run node cannot cancel a run it did not start; its starter and the owner can', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    birth(sb, 'a/b');
    const agentA = { AGENT_TREE_CALLER: 'a' };
    const agentB = { AGENT_TREE_CALLER: 'a/b' };
    const starts = stubCount(sb, 'start');
    trace.phase('start');
    const ownerRun = startDetached(sb, ['send', 'a/b'], { env: { AT_STUB_SLOW_MS: '60000' } });
    active.add(ownerRun);
    trace.phase('wait-in-call');
    waitInCall(sb, 'a/b', ownerRun, starts, 'main', trace);

    trace.phase('cancel');
    const byAncestor = runEngine(sb.dir, ['runs', 'cancel', ownerRun], { env: agentA });
    assert.equal(byAncestor.status, 1, byAncestor.stderr);
    assert.match(byAncestor.stderr, /started by the owner/);
    const byNode = runEngine(sb.dir, ['runs', 'cancel', ownerRun], { env: agentB });
    assert.equal(byNode.status, 1, byNode.stderr);
    assert.equal(descriptorOf(sb, ownerRun).cancelled, undefined, 'a refused cancel changes nothing');

    assert.equal(runEngine(sb.dir, ['runs', 'wait', ownerRun, '--timeout', '1'], { env: agentA }).status, 10, 'an ancestor may still read the run');
    assert.equal(runEngine(sb.dir, ['runs', 'cancel', ownerRun]).status, 0, 'the owner may cancel any run');
    active.delete(ownerRun);
    assert.equal(alive(descriptorOf(sb, ownerRun).pid), false);

    const startsAgain = stubCount(sb, 'start');
    const agentRunId = startDetached(sb, ['send', 'a/b'], { env: { ...agentA, AT_STUB_SLOW_MS: '60000' } });
    active.add(agentRunId);
    waitInCall(sb, 'a/b', agentRunId, startsAgain, 'main', trace);
    assert.equal(runEngine(sb.dir, ['runs', 'cancel', agentRunId], { env: agentB }).status, 1, 'the node itself is not the starter');
    const own = runEngine(sb.dir, ['runs', 'cancel', agentRunId], { env: agentA });
    assert.equal(own.status, 0, own.stderr);
    assert.match(own.stdout, /Stopped: run/);
    assert.equal(descriptorOf(sb, agentRunId).cancel_requested.by, 'a', 'the starter is recorded');
    active.delete(agentRunId);
  }));

  it('lost: a run whose pid is gone is exit 4, nothing is killed, and the real child still finishes', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    const starts = stubCount(sb, 'start');
    const ends = stubCount(sb, 'end');
    trace.phase('start');
    const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '2000' } });
    active.add(id);
    trace.phase('wait-in-call');
    const realPid = waitInCall(sb, 'a', id, starts, 'main', trace);
    const path = join(sandboxRuns(sb), `${id}.json`);
    const original = JSON.parse(readFileSync(path, 'utf8'));
    trace.beforeSubstitution(original);
    // On failure while the real child may still run: restore the real descriptor so the owner
    // `runs cancel` cleanup can prove and kill it through the run record; never kill by raw pid.
    trace.onFailure(() => {
      if (!active.has(id)) return;
      const current = readDescriptorSafe(sb, id);
      if (current && TERMINAL.has(current.state)) return;
      writeFileSync(path, JSON.stringify(original, null, 2) + '\n');
    });
    // The descriptor's pid is rewritten to one that does not exist (the assumption the lost test in detach-runs makes).
    trace.phase('lost');
    writeFileSync(path, JSON.stringify({ ...original, pid: 2147483646, pid_fingerprint: null }, null, 2) + '\n');
    const lost = runEngine(sb.dir, ['runs', 'cancel', id]);
    assert.equal(lost.status, 4, lost.stderr);
    assert.match(lost.stderr, /Lost: run .* nothing was killed/);
    assert.equal(descriptorOf(sb, id).cancel_requested, undefined, 'a lost run records no request');

    // При подменённом PID конец вызова заглушки ещё не означает публикацию результата.
    trace.phase('wait-terminal');
    waitUntil('the real child to publish its terminal record', () => {
      const d = readDescriptorSafe(sb, id);
      if (!d) return false;
      trace.observe(d);
      return TERMINAL.has(d.state);
    }, 600);
    trace.observe(descriptorOf(sb, id));
    assert.ok(stubCount(sb, 'end') > ends, 'the real child finished its stub call');
    const waited = runEngine(sb.dir, ['runs', 'wait', id, '--timeout', '60']);
    assert.equal(waited.status, 0, waited.stderr);
    assert.equal(waited.stdout, 'STUB-OK: hello\n');

    trace.phase('wait-exit');
    waitUntil('the real child process to exit', () => !alive(realPid), 600);
    active.delete(id);
  }));
});
