// Runtime tests for the round 14 extension of the round-13 post-call cell
// retry: the same ONE bounded postCallCellRetry wrapper that wake() already
// uses must protect the post-call bookkeeping of `new` (failed-birth orphan
// counter + the birth record in the parent passport), `session new` (the
// session-identity write + cell commit), and `compact` (the rebirth history
// archive). A cell-mutex timeout there used to throw a bare MutexTimeoutError
// — exit 7 "transient, retry" — even though the backend call had ALREADY run
// and been paid for, so the suggested retry would double-pay.
//
// Harness and timing discipline are copied verbatim in spirit from
// test/agent-tree.runtime.postcall-bookkeeping.test.js: the cell-mutex
// fail-closed window is a hardcoded ~30s (not tunable), so each case is
// genuinely slow. Launch the engine command async under AT_STUB_SLOW_MS=3000,
// poll the stub call log for the TARGET call's start record (identified by a
// distinctive preview substring), start a _cell.mutex holder then, wait for
// that call's end, and free the holder ~1.5s after the first fail-closed
// deadline so the single retry lands the bookkeeping for real.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  readStubCalls,
  runEngine,
  runEngineAsync,
  statusPassport,
} from '../../helpers/backend-harness.js';
import { createChildTracker, stopChild } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const HOLDER_MS = 120000;

const HOLDER_SOURCE = `// Mutex holder: exclusive-create a mutex file, hold, then remove.
const fs = require('node:fs');
const path = require('node:path');
const mutexPath = process.argv[2];
fs.mkdirSync(path.dirname(mutexPath), { recursive: true });
try {
  fs.writeFileSync(
    mutexPath,
    JSON.stringify({ started_at: new Date().toISOString(), what: 'test-holder', pid: process.pid, token: 'test' }) + '\\n',
    { flag: 'wx' },
  );
} catch (e) {
  if (e.code !== 'EEXIST') throw e;
  process.exit(3); // someone else holds it — the test would be meaningless
}
const unlink = () => { try { fs.unlinkSync(mutexPath); } catch {} };
process.on('exit', unlink);
setTimeout(unlink, ${HOLDER_MS});
setTimeout(() => process.exit(0), ${HOLDER_MS});
`;

function startCellHolder(sb, address, tracker) {
  const mutexPath = join(sb.agentsRoot, '_meta', address, 'locks', '_cell.mutex');
  const holderPath = join(sb.dir, 'cell-mutex-holder.cjs');
  writeFileSync(holderPath, HOLDER_SOURCE);
  const child = tracker.track(spawn(process.execPath, [holderPath, mutexPath], { stdio: 'ignore' }));
  const stop = async () => {
    await stopChild(child);
    rmSync(mutexPath, { force: true });
  };
  return { child, mutexPath, stop };
}

const starts = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start');
const ends = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'end');

async function waitFor(fn, { interval = 25, cap = 30000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

async function cleanup(sb) {
  for (let i = 0; i < 5; i++) {
    try {
      sb.cleanup();
      return;
    } catch (e) {
      if (i === 4) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// timeout: the three sub-tests run sequentially and each holds a real ~30s
// cell-mutex fail-closed deadline (cmdNew/sessionNew ~45s margin each,
// cmdCompact ~100s for its two sequential wake() calls) — their isolated sum
// already sits within milliseconds of the old 180000ms ceiling, and one
// sub-test's own margin bump (see the sleep(45000) comments below) plus
// ordinary full-suite CPU/IO contention pushed the whole describe block over
// it, cancelling cmdCompact mid-run. 300000ms leaves real headroom instead of
// racing the ceiling on every run.
describe('agent-tree runtime: birth/session-new/compact post-call bookkeeping retries once, never double-pays', { timeout: 300000 }, () => {
  it('cmdNew: parent-passport birth record hits the cell-mutex deadline once, lands on the retry — exit 0, parent updated, no orphan', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    let holder = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'p', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const startsBefore = starts(sb).length;
      const run = runEngineAsync(sb.dir, ['new', 'p/c', '--role', 'r'], {
        stdin: 'brief',
        env: { AT_STUB_SLOW_MS: '3000' },
      });
      child = run.child;
      tracker.track(child);
      await waitFor(
        () => starts(sb).some((r) => String(r.preview || '').includes('born from a clean slate under address p/c')),
        { desc: 'birth call for p/c to start' },
      );
      holder = startCellHolder(sb, 'p', tracker);
      const endsAtBirthStart = ends(sb).length;
      await waitFor(() => ends(sb).length > endsAtBirthStart, { desc: 'birth call to finish', cap: 20000 });

      // First fail-closed deadline at birthEnd+30s; free the holder into the
      // retry window so the birth record lands for real. Margin past 30s
      // raised 1.5s -> 4s -> 15s: under full-suite CPU/IO contention the real
      // withMutexAt acquisition attempt can start meaningfully later than the
      // stub's own end-of-call log entry (scheduling delay between "backend
      // answered" and "bookkeeping reaches its mutex acquisition"), so a
      // too-tight margin releases the holder BEFORE the real deadline fires —
      // the birth then succeeds on the first try with no retry to observe
      // (observed at both 1.5s and, this session, again at 4s under heavier
      // contention). The describe block's own 300000ms ceiling leaves ample
      // room for a 15s margin plus the retry's own ~30s window.
      await sleep(45000);
      await holder.stop();
      holder = null;

      const fin = await run.done;
      child = null;
      assert.equal(fin.status, 0, 'a post-call bookkeeping stall must not fail the birth: ' + plain(fin.stderr));
      const err = plain(fin.stderr);
      assert.match(err, /retrying once before giving up/, 'the one-bounded-retry note is expected: ' + err);
      assert.match(err, /the birth record in the parent passport/, 'the warning must name the stalled section: ' + err);
      assert.ok(!err.includes('JOURNAL SETTLEMENT DID NOT LAND'), 'the journal settle was never contended here: ' + err);
      assert.ok(plain(fin.stdout).length > 0, 'the birth greeting must be on stdout: ' + plain(fin.stdout));

      // The retried write landed: the parent knows the child.
      const parent = statusPassport(sb.dir, 'p');
      assert.ok(parent.children.includes('c'), 'parent passport children must contain c: ' + JSON.stringify(parent.children));

      // Exactly one paid birth call — no duplicate.
      assert.equal(starts(sb).length, startsBefore + 1, 'no duplicate birth call may be paid: ' + JSON.stringify(starts(sb).map((r) => r.preview)));

      // Clean refusal on retry: the first call reported success and recorded
      // the child, so there is no orphaned half-state to collide with.
      const again = runEngine(sb.dir, ['new', 'p/c', '--role', 'r'], { stdin: 'brief' });
      assert.equal(again.status, 1, 're-birthing a live address must refuse: ' + plain(again.stderr));
      assert.match(plain(again.stderr), /already exists/, 'the refusal must say the address already exists: ' + plain(again.stderr));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('sessionNew: identity write times out once, lands on the retry — exit 0, session recorded, a retry does NOT pay again', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    let holder = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const startsBefore = starts(sb).length;
      const run = runEngineAsync(sb.dir, ['session', 'new', 'a', 'w1'], {
        stdin: 'brief',
        env: { AT_STUB_SLOW_MS: '3000' },
      });
      child = run.child;
      tracker.track(child);
      // The session-new wake message: "You have just been woken in a
      // brand-new session "w1" ..." — unique to this call, not the birth.
      await waitFor(
        () => starts(sb).some((r) => String(r.preview || '').includes('brand-new session "w1"')),
        { desc: 'session-new call to start' },
      );
      holder = startCellHolder(sb, 'a', tracker);
      const endsAtStart = ends(sb).length;
      await waitFor(() => ends(sb).length > endsAtStart, { desc: 'session-new call to finish', cap: 20000 });

      // Same margin as the cmdNew case above (raised 1.5s -> 4s -> 15s), same
      // reason: a too-tight buffer past the 30s deadline can release the
      // holder before the real fail-closed timeout fires under contention,
      // letting the call succeed on the first try with no retry to observe.
      await sleep(45000);
      await holder.stop();
      holder = null;

      const fin = await run.done;
      child = null;
      assert.equal(fin.status, 0, 'a post-call bookkeeping stall must not fail session new: ' + plain(fin.stderr));
      const err = plain(fin.stderr);
      assert.match(err, /retrying once before giving up/, 'the one-bounded-retry note is expected: ' + err);
      assert.match(err, /session-identity write/, 'the warning must name the stalled section: ' + err);
      assert.ok(!err.includes('JOURNAL SETTLEMENT DID NOT LAND'), 'the journal settle was never contended here: ' + err);

      const passport = statusPassport(sb.dir, 'a');
      assert.ok(passport.sessions.w1, 'the session must be recorded in the passport: ' + JSON.stringify(Object.keys(passport.sessions)));
      assert.match(passport.sessions.w1.id, /^stub-/);
      assert.equal(passport.sessions.w1.calls, 1, 'exactly the one paid call recorded');

      // A retry of session new with the same name must be refused (the
      // identity WAS durably recorded) — no second payment.
      const startCountBefore = starts(sb).length;
      const again = runEngine(sb.dir, ['session', 'new', 'a', 'w1'], { stdin: 'brief' });
      assert.equal(again.status, 1, 'recreating an existing session name must refuse: ' + plain(again.stderr));
      assert.match(plain(again.stderr), /already/, 'the refusal must mention the existing name: ' + plain(again.stderr));
      assert.equal(starts(sb).length, startCountBefore, 'the refused retry must not pay for a call');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('cmdCompact: history retry succeeds but rebirth identity failure degrades — exit 9, old id archived, no duplicate compact pair', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    let holder = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const startsBefore = starts(sb).length; // === 1
      const run = runEngineAsync(sb.dir, ['compact', 'a'], {
        env: { AT_STUB_SLOW_MS: '3000' },
      });
      child = run.child;
      tracker.track(child);
      // compact makes TWO calls: the squeeze, then the rebirth. Stake out the
      // REBIRTH's start record and hold the cell mutex from that moment.
      await waitFor(
        () => starts(sb).some((r) => String(r.preview || '').startsWith('You are being reborn on a new session')),
        { desc: 'rebirth call to start', cap: 60000 },
      );
      holder = startCellHolder(sb, 'a', tracker);
      const endsAtRebirthStart = ends(sb).length;
      await waitFor(() => ends(sb).length > endsAtRebirthStart, { desc: 'rebirth call to finish', cap: 20000 });

      // Three-deadline timeline after the rebirth stub call ends (T0):
      // - wake()'s OWN internal post-call bookkeeping for the rebirth burns its
      //   two deadlines at T0+30s and T0+60s and degrades (expected, fine);
      // - only then (~T0+60) does cmdCompact's own rebirth-record write begin,
      //   its FIRST deadline firing at ~T0+90 — that is the "retrying once ...
      //   the rebirth history record" warning this test asserts on;
      // - free the holder ~1.5s into that retry (T0+91.5s) so the retry
      //   acquires the mutex and lands the history record.
      await sleep(91500);
      await holder.stop();
      holder = null;

      const fin = await run.done;
      child = null;
      // The prior exit-0 expectation predates bd7721f's session-lifecycle.js
      // behavior: it exits 9 when rebirth identity persistence fails.
      assert.equal(fin.status, 9, 'compact must report degraded when rebirth identity was not durably recorded: ' + plain(fin.stderr));
      const err = plain(fin.stderr);
      assert.match(err, /the rebirth history record hit the 30s cell-mutex deadline.*retrying once before giving up/, 'history warning must explain the bounded retry: ' + err);
      assert.ok(!err.includes('history archive write timed out twice'), 'the history retry must land: ' + err);
      assert.match(err, /passport write timed out twice against a live mutex holder/i, 'rebirth identity persistence must report both timeouts: ' + err);
      assert.match(err, /\[compact: DEGRADED.*rebirth leg's session identity was never durably recorded/, 'stderr must identify the degraded identity failure: ' + err);
      assert.ok(!err.includes('JOURNAL SETTLEMENT DID NOT LAND'), 'the journal settle was never contended here: ' + err);
      assert.ok(plain(fin.stdout).length > 0, 'the rebirth result must be on stdout: ' + plain(fin.stdout));

      // Only squeeze+rebirth were paid — no second compact pair.
      assert.equal(starts(sb).length, startsBefore + 2, 'exactly squeeze+rebirth may be paid: ' + JSON.stringify(starts(sb).map((r) => r.preview)));

      // The retried write landed: the old id was archived into history even
      // though wake()'s internal identity write timed out twice.
      const passport = statusPassport(sb.dir, 'a');
      const footer = /\[compact a \| old session: ([^ |]+) \| new: ([^ \]]+)/.exec(err);
      assert.ok(footer, 'compact stderr must include both session ids: ' + err);
      const [, oldId, rebirthId] = footer;
      assert.notEqual(oldId, rebirthId, 'rebirth must return a distinct session id');
      assert.ok(passport.sessions.main.history.includes(oldId), 'the exact old session id must be archived: ' + JSON.stringify(passport.sessions.main.history));
      assert.equal(passport.sessions.main.id, oldId, 'failed identity persistence leaves the old id current in the passport');

      // The rebirth's own identity write timed out twice: the passport keeps
      // the old id despite the distinct paid rebirth id. The suspected-orphan
      // lock must prevent a follow-up send from silently resuming that stale id.
      const lockFile = join(sb.agentsRoot, '_meta', 'a', 'locks', 'main.json');
      assert.equal(existsSync(lockFile), true, 'the session lock must survive, flagged — not deleted by a clean release');
      const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
      assert.equal(lock.suspectedOrphan, true, 'the lock must be flagged suspected-orphan after a rebirth whose identity write never landed: ' + JSON.stringify(lock));

      const refused = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(refused.status, 7, 'a follow-up send must be refused, never silently resuming the stale pre-rebirth id: ' + plain(refused.stdout + refused.stderr));
      assert.match(plain(refused.stdout + refused.stderr), /suspected-orphan/);
      assert.equal(starts(sb).length, startsBefore + 2, 'the refused follow-up must not pay for another call');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
