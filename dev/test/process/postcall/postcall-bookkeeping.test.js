// Runtime tests for the round 13 defect 1 fix: a POST-call bookkeeping stall
// (the asker leg's passport-write cell mutex held fail-closed by a live
// contender AFTER the backend call already answered and was billed) must
// never be misreported as a PRE-call admission refusal. The old engine threw
// a plain EngineDie(7) from updateMeta's cell-mutex deadline and
// consultPeer() converted it into a PARTIAL result whose banner claimed
// "nothing was billed for the undelivered follow-up" — while the stub log
// shows the asker's call really ran (start+end, billed) and its passport
// bookkeeping silently vanished.
//
// The fix types the failure (MutexTimeoutError / PostCallBookkeepingError),
// gives wake()'s post-call bookkeeping ONE bounded retry — a live holder sits
// inside a millisecond-scale section that merely ran long, so a release just
// past the deadline is caught and the bookkeeping lands for real — and, if
// the retry times out too, still returns the real result with a loud honest
// warning instead of the false PARTIAL.
//
// TIMING (driven off the stub call log, never sleep-guessing): both relay
// legs run under AT_STUB_SLOW_MS=3000; the asker leg is identified by its
// "Answer from" preview. The a/_cell.mutex holder is created as soon as the
// ASKER leg's start is observed, so it is firmly in place ~2.7s before the
// passport write that must stall; the journal settle is untouched (different
// mutex file).
//
// Each case legitimately takes 35-70s — the engine's hardcoded 30s
// CELL_MUTEX_WAIT_MS fail-closed window is the point of the test and is not
// tunable from here. Never the real claude CLI: every sandbox gets the
// harness's verified stub backend.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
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

// 120s of holding comfortably outlives both fail-closed windows (first
// deadline at askerEnd+30s, the retry's at askerEnd+60s) while staying well
// inside CELL_MUTEX_STALE_MS (2min), so the holder always looks live and is
// never reclaimed mid-test. Tests stop it (kill + unlink) at the moment they
// want the mutex freed; HOLDER_MS is only a safety net.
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
const askerStarted = (sb) => starts(sb).some((r) => String(r.preview || '').startsWith('Answer from'));

async function waitFor(fn, { interval = 25, cap = 30000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

// Windows: rmSync can transiently EPERM while a just-killed child still holds
// handles. Retry a few times before giving up. (Same shape as the lifecycle
// suite's helper.)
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

// Asker `a` + consult target `a/b`; each birth makes one stub call (2
// start+end pairs total after setup).
function setupDuo(sb) {
  assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
  assert.equal(runEngine(sb.dir, ['new', 'a/b', '--role', 'r'], { stdin: 'brief' }).status, 0);
}

describe('agent-tree runtime: post-call bookkeeping stalls are never misread as admission refusals', { timeout: 180000 }, () => {
  it('relay asker leg: holder frees just past the deadline — bookkeeping lands on the retry, real final answer, no PARTIAL', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    let holder = null;
    try {
      setupDuo(sb);
      const before = statusPassport(sb.dir, 'a');
      const startsBefore = starts(sb).length;
      const endsBefore = ends(sb).length;
      const run = runEngineAsync(sb.dir, ['relay', 'a', '--to', 'b'], {
        stdin: 'plain question',
        env: { AT_STUB_SLOW_MS: '3000' },
      });
      child = run.child;
      tracker.track(child);
      await waitFor(() => askerStarted(sb), { desc: 'asker leg to start' });
      holder = startCellHolder(sb, 'a', tracker);
      const endsAtAskerStart = ends(sb).length;
      await waitFor(() => ends(sb).length > endsAtAskerStart, { desc: 'asker leg to finish', cap: 20000 });

      // The first fail-closed deadline fires at askerEnd+30s while the holder
      // is alive; free it 1.5s later so the ONE bounded retry (deadline
      // askerEnd+60s) acquires the mutex and the bookkeeping lands for real.
      await new Promise((r) => setTimeout(r, 31500));
      await holder.stop();
      holder = null;

      const fin = await run.done;
      child = null; // exited on its own
      assert.equal(fin.status, 0, 'a post-call bookkeeping stall must not fail the command: ' + plain(fin.stderr));
      const out = plain(fin.stdout);
      const err = plain(fin.stderr);
      assert.ok(out.includes('STUB-OK: [from: a -> to: a/b]'), 'target answer on stdout: ' + out);
      assert.ok(out.includes('Answer from b:'), 'the asker-processed FINAL answer must be delivered: ' + out);
      assert.ok(!out.includes('PARTIAL') && !err.includes('PARTIAL'), 'a post-call stall must never be reported as PARTIAL: ' + err);
      assert.ok(!err.includes('nothing was billed'), 'the false "nothing was billed" claim must be gone: ' + err);
      assert.match(err, /retrying once before giving up/, 'the one-bounded-retry note is expected: ' + err);
      assert.ok(!err.includes('JOURNAL SETTLEMENT DID NOT LAND'), 'the journal settle was never contended here: ' + err);

      // The retry landed the bookkeeping: calls, session id, cost all updated.
      const after = statusPassport(sb.dir, 'a');
      assert.equal(after.sessions.main.calls, before.sessions.main.calls + 1, 'calls must be recorded via the retry');
      assert.notEqual(after.sessions.main.id, before.sessions.main.id, 'session id must advance');
      assert.match(after.sessions.main.id, /^stub-/);
      assert.ok(after.sessions.main.cost_usd > before.sessions.main.cost_usd, 'cost must be recorded');

      // Exactly the two relay legs were billed, nothing extra.
      assert.equal(starts(sb).length, startsBefore + 2);
      assert.equal(ends(sb).length, endsBefore + 2);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('relay asker leg: holder outlives both deadlines — result still delivered, honest loss warning, no PARTIAL', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    let holder = null;
    try {
      setupDuo(sb);
      const before = statusPassport(sb.dir, 'a');
      const startsBefore = starts(sb).length;
      const endsBefore = ends(sb).length;
      const run = runEngineAsync(sb.dir, ['relay', 'a', '--to', 'b'], {
        stdin: 'plain question',
        env: { AT_STUB_SLOW_MS: '3000' },
      });
      child = run.child;
      tracker.track(child);
      await waitFor(() => askerStarted(sb), { desc: 'asker leg to start' });
      holder = startCellHolder(sb, 'a', tracker); // never freed in-test — the wedged-holder case
      const endsAtAskerStart = ends(sb).length;
      await waitFor(() => ends(sb).length > endsAtAskerStart, { desc: 'asker leg to finish', cap: 20000 });

      // ~60s: the first deadline AND the retry's both fire against the live holder.
      const fin = await run.done;
      child = null;
      assert.equal(fin.status, 0, 'the paid answer must still be delivered: ' + plain(fin.stderr));
      const out = plain(fin.stdout);
      const err = plain(fin.stderr);
      assert.ok(out.includes('Answer from b:'), 'final answer on stdout despite the wedged holder: ' + out);
      assert.ok(!out.includes('PARTIAL') && !err.includes('PARTIAL'), 'still never PARTIAL: ' + err);
      assert.ok(!err.includes('nothing was billed'), 'no false billing claim: ' + err);
      assert.match(err, /POST-CALL BOOKKEEPING DID NOT LAND/, 'the honest loss warning is expected: ' + err);
      assert.ok(err.includes('genuinely answered'), 'the warning must keep the result\'s story straight: ' + err);

      // The honest state: the bookkeeping loss is real (this turn is absent
      // from the passport) but the CALL itself ran and is reported as such.
      const after = statusPassport(sb.dir, 'a');
      assert.equal(after.sessions.main.calls, before.sessions.main.calls, 'passport honestly unchanged — the loss is reported, not hidden');
      assert.equal(starts(sb).length, startsBefore + 2, 'both legs really ran');
      assert.equal(ends(sb).length, endsBefore + 2, 'both legs really finished');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
