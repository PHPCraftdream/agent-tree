// Detached calls, real processes: `send --detach` starts a second engine process that runs the
// call against the STUB backend (AT_STUB_SLOW_MS makes it long); `runs wait` and `runs result`
// collect it. Every run is waited for before its sandbox is removed, so no detached child outlives
// its test. Normal runs are waited for before their sandbox is removed. On failure, owned active
// runs are stopped via owner `runs cancel` (descriptor-proven pid) before cleanup; no process is
// killed by raw pid or name. The "lost" case rewrites the run descriptor to a pid that is gone.
// Stub counts are taken after each birth, because `new` also calls the stub.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupSandbox, makeSandbox, readStubCalls, runEngine } from '../../helpers/backend-harness.js';

const STARTED = /^run (\d+-\d+) started on (\S+)\n$/;
const sandboxRuns = (sb) => join(sb.agentsRoot, '_meta', 'runs');
const descriptorOf = (sb, id) => JSON.parse(readFileSync(join(sandboxRuns(sb), `${id}.json`), 'utf8'));
const stubCount = (sb, ev) => readStubCalls(sb.dir).filter((c) => c.ev === ev).length;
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

function probeDescriptorSafe(sb, id) {
  let text;
  try {
    text = readFileSync(join(sandboxRuns(sb), `${id}.json`), 'utf8');
  } catch (error) {
    return { status: error && error.code === 'ENOENT' ? 'missing' : 'unreadable', descriptor: null };
  }
  try {
    return { status: 'ok', descriptor: JSON.parse(text) };
  } catch {
    return { status: 'invalid', descriptor: null };
  }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Bounded polls, never a fixed sleep: an observable effect, or the test fails with its name.
function waitUntil(what, cond, polls = 600) {
  for (let i = 0; i < polls; i++) {
    if (cond()) return;
    sleepSync(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}

function birth(sb, address) {
  const r = runEngine(sb.dir, ['new', address, '--role', 'r'], { stdin: 'brief' });
  assert.equal(r.status, 0, r.stderr);
}

// The session lock file of a node: the fact a second send --detach must see before it is refused busy.
const lockFileOf = (sb, address, session) => join(sb.agentsRoot, '_meta', address, 'locks', `${session}.json`);

// Waits (generous deadline, short polls) until the first child holds the session lock.
function waitForLock(sb, address, session, deadlineMs = 30000) {
  const until = Date.now() + deadlineMs;
  while (!existsSync(lockFileOf(sb, address, session))) {
    if (Date.now() >= until) assert.fail(`no session lock for ${address}/${session} within ${deadlineMs}ms`);
    sleepSync(50);
  }
}

function startDetached(sb, args, { stdin = 'hello', env = {}, trace = null } = {}) {
  const r = runEngine(sb.dir, [...args, '--detach'], { stdin, env });
  if (r.status !== 0 && trace) trace.startFailed(sb, r);
  assert.equal(r.status, 0, r.stderr);
  const m = STARTED.exec(r.stdout);
  assert.ok(m, `unexpected start line`);
  return m[1];
}

// The collecting command, run to the end so the child is finished before cleanup.
function waitFor(sb, id, { env = {}, timeout = 60, json = false } = {}) {
  return runEngine(sb.dir, ['runs', 'wait', id, '--timeout', String(timeout), ...(json ? ['--json'] : [])], { env });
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
  const failedStarts = new Set();
  let unconfirmed = null;
  const trace = {
    phase(name) { currentPhase = name; phases.push({ name, ms: Date.now() - startedAt }); },
    observe(d) { observed = summarizeDescriptor(d); },
    beforeSubstitution(d) { beforeSubstitution = summarizeDescriptor(d); },
    onFailure(fnCleanup) { failureCleanup = fnCleanup; },
    startFailed(sbOfStart, result) {
      const match = /\(run (\d+-\d+),/.exec(result.stderr);
      if (!match) return;
      failedStarts.add(match[1]);
      const probe = probeDescriptorSafe(sbOfStart, match[1]);
      unconfirmed = {
        run_id: match[1],
        exit_code: result.status,
        descriptor_status: probe.status,
        descriptor: summarizeDescriptor(probe.descriptor),
      };
    },
  };
  const diagnostic = () => JSON.stringify({
    marker: 'detach-runs-flake',
    elapsed_ms: Date.now() - startedAt,
    phase: currentPhase,
    phases,
    starts: stubCount(sb, 'start'),
    ends: stubCount(sb, 'end'),
    active_runs: active.size,
    observed_state: observed,
    state_before_substitution: beforeSubstitution,
    unconfirmed_start: unconfirmed,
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
    const failures = cleanupSandbox(sb, [...active, ...failedStarts]);
    if (failures.length > 0) {
      if (primary) t.diagnostic('detach-runs-cleanup ' + failures.join(','));
      else {
        t.diagnostic('detach-runs-cleanup ' + failures.join(','));
        throw new Error('detach-runs cleanup failed: ' + failures.join(','));
      }
    }
  }
}

describe('send --detach and runs wait / runs result', { timeout: 600000 }, () => {
  it('returns at once; runs wait exits 10 while running, then the answer and exit 0', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    const ends = stubCount(sb, 'end');
    trace.phase('start');
    const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '6000' }, trace });
    active.add(id);
    assert.equal(stubCount(sb, 'end'), ends, 'the call is still running when the foreground returns');
    trace.phase('early-wait');
    const early = runEngine(sb.dir, ['runs', 'wait', id, '--timeout', '1']);
    assert.equal(early.status, 10, early.stderr);
    assert.match(early.stderr, /Still running: run/);
    trace.phase('wait');
    const done = waitFor(sb, id);
    assert.equal(done.status, 0, done.stderr);
    assert.equal(done.stdout, 'STUB-OK: hello\n');
    trace.phase('result');
    const result = runEngine(sb.dir, ['runs', 'result', id]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'STUB-OK: hello\n');
    const d = descriptorOf(sb, id);
    assert.equal(d.state, 'done');
    assert.equal(d.exit, 0);
    assert.equal(d.caller, null);
    assert.ok(d.started_at && d.ended_at && Number.isInteger(d.pid));
    assert.match(runEngine(sb.dir, ['runs', 'a']).stdout, /send/, 'the run is one ledger line like any call');
    active.delete(id);
  }));

  it('--json: the start document, then the call document from runs wait --json', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    trace.phase('start');
    const start = runEngine(sb.dir, ['send', 'a', '--detach', '--json'], { stdin: 'json body' });
    assert.equal(start.status, 0, start.stderr);
    const doc = JSON.parse(start.stdout);
    active.add(doc.run_id);
    assert.equal(doc.schema, 1);
    assert.equal(doc.status, 'started');
    assert.equal(doc.address, 'a');
    assert.equal(doc.session, 'main');
    assert.match(doc.run_id, /^\d+-\d+$/);
    trace.phase('wait');
    const done = waitFor(sb, doc.run_id, { json: true });
    assert.equal(done.status, 0, done.stderr);
    const answer = JSON.parse(done.stdout);
    assert.equal(answer.schema, 1);
    assert.equal(answer.answer, 'STUB-OK: json body');
    assert.equal(answer.exit, 0);
    assert.equal(answer.address, 'a');
    active.delete(doc.run_id);
  }));

  it('a second --detach to a busy session is refused in the foreground with exit 7 and writes nothing', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    trace.phase('start');
    const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '6000' }, trace });
    active.add(id);
    trace.phase('wait-lock');
    waitForLock(sb, 'a', 'main');
    trace.phase('refuse');
    const second = runEngine(sb.dir, ['send', 'a', '--detach'], { stdin: 'again' });
    assert.equal(second.status, 7, second.stderr);
    assert.match(second.stderr, /busy/);
    assert.deepEqual(readdirSync(sandboxRuns(sb)), [`${id}.json`]);
    trace.phase('wait');
    assert.equal(waitFor(sb, id).status, 0);
    active.delete(id);
  }));

  it('an unknown target is refused with exit 3 before anything is written', (t) => withFixture(t, ({ sb, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    const calls = stubCount(sb, 'start');
    trace.phase('refuse');
    const r = runEngine(sb.dir, ['send', 'zz', '--detach'], { stdin: 'x' });
    assert.equal(r.status, 3, r.stderr);
    assert.equal(existsSync(sandboxRuns(sb)), false);
    assert.equal(stubCount(sb, 'start'), calls, 'no backend call was started');
  }));

  it('a run whose process is gone without an end record is lost (exit 4) and nothing is resubmitted', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    const starts = stubCount(sb, 'start');
    const ends = stubCount(sb, 'end');
    trace.phase('start');
    const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '2000' }, trace });
    active.add(id);
    // The real child must be inside its stub call before the descriptor is rewritten: under a CPU cap
    // it can still be waiting for its go. This is an observed fact, not a sleep.
    trace.phase('wait-in-call');
    waitUntil('the detached child to enter its stub call', () => stubCount(sb, 'start') > starts, 600);
    const path = join(sandboxRuns(sb), `${id}.json`);
    const original = JSON.parse(readFileSync(path, 'utf8'));
    trace.beforeSubstitution(original);
    const childPid = original.pid;
    assert.ok(Number.isInteger(childPid) && childPid > 0, 'the descriptor records a real child pid');
    assert.equal(original.state, 'go', 'the child is running its call when the stub has started');
    // On failure while the real child may still run: restore the real descriptor so the owner
    // `runs cancel` cleanup can prove and stop it through the run record; never kill by raw pid.
    trace.onFailure(() => {
      if (!active.has(id)) return;
      const current = readDescriptorSafe(sb, id);
      if (current && TERMINAL.has(current.state)) return;
      writeFileSync(path, JSON.stringify(original, null, 2) + '\n');
    });
    // Substitute the pid but preserve the protocol state the real child wrote.
    trace.phase('lost');
    writeFileSync(path, JSON.stringify({ ...original, pid: 2147483646, pid_fingerprint: null }, null, 2) + '\n');
    const lost = runEngine(sb.dir, ['runs', 'result', id]);
    assert.equal(lost.status, 4, lost.stderr);
    assert.match(lost.stderr, /Lost: run/);
    assert.match(lost.stderr, /not proof of failure/);
    assert.match(lost.stderr, /Nothing was resubmitted/);
    trace.phase('wait-terminal');
    waitUntil('the real child to publish its terminal record', () => {
      const d = readDescriptorSafe(sb, id);
      if (d) trace.observe(d);
      return d !== null && TERMINAL.has(d.state);
    }, 600);
    assert.equal(stubCount(sb, 'start') - starts, 1, 'no second call was started');
    assert.ok(stubCount(sb, 'end') > ends, 'the real child finished its stub call');
    // The stub call is over, but the child process may still be exiting and hold the sandbox
    // (Windows: EBUSY on cleanup), so wait for its actual exit before releasing the run.
    trace.phase('wait-exit');
    waitUntil('the real child process to exit', () => !pidAlive(childPid), 600);
    active.delete(id);
  }));

  it('reach: an agent collects runs it started and runs on its strict descendants; the owner any', (t) => withFixture(t, ({ sb, active, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    birth(sb, 'a/b');
    const agentA = { AGENT_TREE_CALLER: 'a' };
    const agentB = { AGENT_TREE_CALLER: 'a/b' };
    trace.phase('start');
    const ownerRun = startDetached(sb, ['send', 'a/b'], { trace });
    active.add(ownerRun);
    assert.equal(runEngine(sb.dir, ['runs', 'wait', ownerRun, '--timeout', '60'], { env: agentA }).status, 0, 'a reads a run on its descendant');
    const denied = runEngine(sb.dir, ['runs', 'wait', ownerRun, '--timeout', '1'], { env: agentB });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /outside your reach/);
    const ownRun = startDetached(sb, ['send', 'a/b'], { env: { ...agentA, AT_STUB_SLOW_MS: '4000' }, trace });
    active.add(ownRun);
    assert.equal(runEngine(sb.dir, ['runs', 'result', ownRun], { env: agentA }).status, 10, 'a started it: readable while running');
    trace.phase('wait');
    assert.equal(waitFor(sb, ownRun, { env: agentA }).status, 0, 'a collects its own run');
    active.delete(ownRun);
    assert.equal(waitFor(sb, ownerRun).status, 0, 'the owner collects any run');
    active.delete(ownerRun);
  }));

  it('the internal child switch is refused without the starter\'s marker', (t) => withFixture(t, ({ sb, trace }) => {
    trace.phase('birth');
    birth(sb, 'a');
    const starts = stubCount(sb, 'start');
    trace.phase('refuse');
    const r = runEngine(sb.dir, ['send', 'a', '--run-detached', '41237-1765301234567'], { stdin: 'x' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /internal to send --detach/);
    assert.equal(stubCount(sb, 'start'), starts, 'no backend call was started');
  }));
});
