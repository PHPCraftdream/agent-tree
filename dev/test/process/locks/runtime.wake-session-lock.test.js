// Regression test for the wake() fix: the session lock must stay
// held until out.sessionId is durably written into the passport, not
// released right after the backend call returns (the old finally released
// it immediately, before postCallCellRetry's passport write even started).
//
// The race: call A gets a successful backend response carrying a NEW
// (rotated) sessionId, its session lock frees while A's passport write is
// still queued behind a busy `_cell.mutex`, a concurrent call B then
// acquires that freed lock and reads the OLD id still sitting on disk —
// silently dropping conversation continuity for a backend that rotates its
// session id every turn (the sandbox stub always does:
// `'stub-' + pid + '-' + n`, a fresh id on every call).
//
// TIMING: reuses the postcall-bookkeeping suite's `_cell.mutex` holder
// harness. Call A runs under AT_STUB_SLOW_MS=3000; the holder is started as
// soon as A's stub call is seen to start, so it is firmly in place before
// A's post-call passport write needs the cell mutex. `send B` (the
// concurrent probe) fires shortly after A's stub call ends — A's backend
// call has returned, but its passport write is still blocked on the held
// cell mutex. Pre-fix, the session lock was already free at that instant
// and B would be admitted onto the stale id; post-fix, B must be refused
// busy. Never the real claude CLI: the sandbox stub backend.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// Same holder shape as the postcall-bookkeeping suite: exclusive-create the
// cell mutex file, hold, then remove — the test stops it explicitly.
// HOLDER_MS is only a safety net; the test always stops it itself first.
const HOLDER_MS = 60000;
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

// Windows: rmSync can transiently EPERM while a just-exited child still
// holds handles. Retry a few times before giving up (same shape as the
// postcall-bookkeeping suite's helper).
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

describe('agent-tree runtime: wake() holds the session lock until the sessionId write lands', { timeout: 900000 }, () => {
  it('a concurrent send during the stalled passport write is refused busy, never resumes the stale id', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    let holder = null;
    try {
      // Patch the stub to log the ACTUAL resumeSessionId, not just a
      // boolean (same technique as the wake-fresh-id suite)
      // — needed to prove the eventual follow-up resumes the fresh id.
      const stubPath = join(sb.dir, 'assets', 'backends', 'claude.js');
      const patched = readFileSync(stubPath, 'utf8').replace(
        'resume: !!resumeSessionId,',
        'resume: !!resumeSessionId, resumeId: resumeSessionId || null,',
      );
      assert.notStrictEqual(patched, readFileSync(stubPath, 'utf8'), 'stub patch must apply');
      writeFileSync(stubPath, patched);

      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const before = statusPassport(sb.dir, 'a');
      const id0 = before.sessions.main.id;
      assert.ok(id0, 'birth must leave a session id');

      const startsBefore = starts(sb).length; // the birth's own call
      const run = runEngineAsync(sb.dir, ['send', 'a'], {
        stdin: 'first message',
        env: { AT_STUB_SLOW_MS: '3000' },
      });
      child = run.child;
      tracker.track(child);

      await waitFor(() => starts(sb).length > startsBefore, { desc: 'call A to start' });
      holder = startCellHolder(sb, 'a', tracker);
      const endsBeforeA = ends(sb).length;
      await waitFor(() => ends(sb).length > endsBeforeA, { desc: 'call A to finish', cap: 20000 });

      // Call A's backend call has returned; its passport write (s.id = the
      // NEW rotated id) is now queued behind the held cell mutex. A small
      // buffer lets wake()'s finally (release-or-mark, runEnd, journal
      // settle — none of which need the cell mutex) actually run before the
      // probe below: the pre-fix bug released the session lock right there.
      await new Promise((r) => setTimeout(r, 300));

      const during = runEngine(sb.dir, ['send', 'a'], { stdin: 'second message (concurrent)' });
      assert.equal(
        during.status, 7,
        'a concurrent send while the identity write is still stalled must be refused busy, never admitted onto the stale id: ' + plain(during.stderr),
      );
      assert.match(plain(during.stderr), /is busy/, 'busy refusal expected: ' + plain(during.stderr));
      assert.equal(starts(sb).length, startsBefore + 1, 'the refused concurrent send must never have reached the backend');

      await holder.stop();
      holder = null;

      const fin = await run.done;
      child = null; // exited on its own
      assert.equal(fin.status, 0, 'call A itself must still complete once the cell mutex frees: ' + plain(fin.stderr));

      const after = statusPassport(sb.dir, 'a');
      const id1 = after.sessions.main.id;
      assert.notEqual(id1, id0, "the passport must now hold call A's NEW rotated id");

      // A real follow-up send now resumes from the FRESH id, never the
      // stale pre-call one — the race this fix closes.
      const follow = runEngine(sb.dir, ['send', 'a'], { stdin: 'third message' });
      assert.equal(follow.status, 0, plain(follow.stderr));
      assert.equal(starts(sb).length, startsBefore + 2, 'exactly one more billed call (the follow-up)');
      const followStart = starts(sb).slice(-1)[0];
      assert.equal(followStart.resumeId, id1, 'the follow-up send must resume from the durable NEW id, never the stale one');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
