// Detached calls, real processes: `send --detach` starts a second engine process that runs the
// call against the STUB backend (AT_STUB_SLOW_MS makes it long); `runs wait` and `runs result`
// collect it. Every run is waited for before its sandbox is removed, so no detached child outlives
// its test. No process is killed; the "lost" case rewrites the run descriptor to a pid that is gone.
// Stub counts are taken after each birth, because `new` also calls the stub.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, readStubCalls, runEngine } from '../../helpers/backend-harness.js';

const STARTED = /^run (\d+-\d+) started on (\S+)\n$/;
const sandboxRuns = (sb) => join(sb.agentsRoot, '_meta', 'runs');
const descriptorOf = (sb, id) => JSON.parse(readFileSync(join(sandboxRuns(sb), `${id}.json`), 'utf8'));
const stubCount = (sb, ev) => readStubCalls(sb.dir).filter((c) => c.ev === ev).length;

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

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

function startDetached(sb, args, { stdin = 'hello', env = {} } = {}) {
  const r = runEngine(sb.dir, [...args, '--detach'], { stdin, env });
  assert.equal(r.status, 0, r.stderr);
  const m = STARTED.exec(r.stdout);
  assert.ok(m, `unexpected start line: ${r.stdout}`);
  return m[1];
}

// The collecting command, run to the end so the child is finished before cleanup.
function waitFor(sb, id, { env = {}, timeout = 60, json = false } = {}) {
  return runEngine(sb.dir, ['runs', 'wait', id, '--timeout', String(timeout), ...(json ? ['--json'] : [])], { env });
}

describe('send --detach and runs wait / runs result', { timeout: 600000 }, () => {
  it('returns at once; runs wait exits 10 while running, then the answer and exit 0', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      const ends = stubCount(sb, 'end');
      const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '6000' } });
      assert.equal(stubCount(sb, 'end'), ends, 'the call is still running when the foreground returns');
      const early = runEngine(sb.dir, ['runs', 'wait', id, '--timeout', '1']);
      assert.equal(early.status, 10, early.stderr);
      assert.match(early.stderr, /Still running: run/);
      const done = waitFor(sb, id);
      assert.equal(done.status, 0, done.stderr);
      assert.equal(done.stdout, 'STUB-OK: hello\n');
      const result = runEngine(sb.dir, ['runs', 'result', id]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'STUB-OK: hello\n');
      const d = descriptorOf(sb, id);
      assert.equal(d.state, 'done');
      assert.equal(d.exit, 0);
      assert.equal(d.caller, null);
      assert.ok(d.started_at && d.ended_at && Number.isInteger(d.pid));
      assert.match(runEngine(sb.dir, ['runs', 'a']).stdout, /send/, 'the run is one ledger line like any call');
    } finally {
      sb.cleanup();
    }
  });

  it('--json: the start document, then the call document from runs wait --json', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      const start = runEngine(sb.dir, ['send', 'a', '--detach', '--json'], { stdin: 'json body' });
      assert.equal(start.status, 0, start.stderr);
      const doc = JSON.parse(start.stdout);
      assert.equal(doc.schema, 1);
      assert.equal(doc.status, 'started');
      assert.equal(doc.address, 'a');
      assert.equal(doc.session, 'main');
      assert.match(doc.run_id, /^\d+-\d+$/);
      const done = waitFor(sb, doc.run_id, { json: true });
      assert.equal(done.status, 0, done.stderr);
      const answer = JSON.parse(done.stdout);
      assert.equal(answer.schema, 1);
      assert.equal(answer.answer, 'STUB-OK: json body');
      assert.equal(answer.exit, 0);
      assert.equal(answer.address, 'a');
    } finally {
      sb.cleanup();
    }
  });

  it('a second --detach to a busy session is refused in the foreground with exit 7 and writes nothing', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '6000' } });
      waitForLock(sb, 'a', 'main');
      const second = runEngine(sb.dir, ['send', 'a', '--detach'], { stdin: 'again' });
      assert.equal(second.status, 7, second.stderr);
      assert.match(second.stderr, /busy/);
      assert.deepEqual(readdirSync(sandboxRuns(sb)), [`${id}.json`]);
      assert.equal(waitFor(sb, id).status, 0);
    } finally {
      sb.cleanup();
    }
  });

  it('an unknown target is refused with exit 3 before anything is written', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      const calls = stubCount(sb, 'start');
      const r = runEngine(sb.dir, ['send', 'zz', '--detach'], { stdin: 'x' });
      assert.equal(r.status, 3, r.stderr);
      assert.equal(existsSync(sandboxRuns(sb)), false);
      assert.equal(stubCount(sb, 'start'), calls, 'no backend call was started');
    } finally {
      sb.cleanup();
    }
  });

  it('a run whose process is gone without an end record is lost (exit 4) and nothing is resubmitted', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      const starts = stubCount(sb, 'start');
      const ends = stubCount(sb, 'end');
      const id = startDetached(sb, ['send', 'a'], { env: { AT_STUB_SLOW_MS: '2000' } });
      // The real child must be inside its stub call before the descriptor is rewritten: under a CPU cap it can still be waiting for its go.
      for (let i = 0; i < 600 && stubCount(sb, 'start') <= starts; i++) sleepSync(100);
      const path = join(sandboxRuns(sb), `${id}.json`);
      const d = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...d, state: 'started', pid: 2147483646 }, null, 2) + '\n');
      const lost = runEngine(sb.dir, ['runs', 'result', id]);
      assert.equal(lost.status, 4, lost.stderr);
      assert.match(lost.stderr, /Lost: run/);
      assert.match(lost.stderr, /not proof of failure/);
      assert.match(lost.stderr, /Nothing was resubmitted/);
      // The real child still owns the sandbox: let its 2 s stub call end before cleanup.
      for (let i = 0; i < 600 && stubCount(sb, 'end') <= ends; i++) sleepSync(100);
      assert.equal(stubCount(sb, 'start') - starts, 1, 'no second call was started');
      // The stub call is over, but the child process may still be exiting and hold the sandbox (Windows: EBUSY on cleanup).
      const childPid = d.pid;
      for (let i = 0; i < 600; i++) {
        try { process.kill(childPid, 0); } catch { break; }
        sleepSync(100);
      }
    } finally {
      sb.cleanup();
    }
  });

  it('reach: an agent collects runs it started and runs on its strict descendants; the owner any', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      birth(sb, 'a/b');
      const agentA = { AGENT_TREE_CALLER: 'a' };
      const agentB = { AGENT_TREE_CALLER: 'a/b' };
      const ownerRun = startDetached(sb, ['send', 'a/b']);
      assert.equal(runEngine(sb.dir, ['runs', 'wait', ownerRun, '--timeout', '60'], { env: agentA }).status, 0, 'a reads a run on its descendant');
      const denied = runEngine(sb.dir, ['runs', 'wait', ownerRun, '--timeout', '1'], { env: agentB });
      assert.equal(denied.status, 1);
      assert.match(denied.stderr, /outside your reach/);
      const ownRun = startDetached(sb, ['send', 'a/b'], { env: { ...agentA, AT_STUB_SLOW_MS: '4000' } });
      assert.equal(runEngine(sb.dir, ['runs', 'result', ownRun], { env: agentA }).status, 10, 'a started it: readable while running');
      assert.equal(waitFor(sb, ownRun, { env: agentA }).status, 0, 'a collects its own run');
      assert.equal(waitFor(sb, ownerRun).status, 0, 'the owner collects any run');
    } finally {
      sb.cleanup();
    }
  });

  it('the internal child switch is refused without the starter\'s marker', () => {
    const sb = makeSandbox();
    try {
      birth(sb, 'a');
      const starts = stubCount(sb, 'start');
      const r = runEngine(sb.dir, ['send', 'a', '--run-detached', '41237-1765301234567'], { stdin: 'x' });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /internal to send --detach/);
      assert.equal(stubCount(sb, 'start'), starts, 'no backend call was started');
    } finally {
      sb.cleanup();
    }
  });
});
