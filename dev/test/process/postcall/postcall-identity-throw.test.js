// Round 18 (Finding 2): postCallCellRetry() (meta.js) only converts a
// MutexTimeoutError into { ok: false } — ANY other exception thrown by the
// post-call passport write (a corrupted passport.json, an ENOENT, an
// EACCES, an atomic-rename failure) used to escape wake() from the `const
// bookkeeping = postCallCellRetry(...)` call site entirely, wrapped as a
// PostCallBookkeepingError, skipping the whole release/mark decision that
// follows it in the same function. The session lock was left exactly as
// acquireLock put it — neither released nor marked — until it aged into an
// ordinary stale-corpse reclaim that knows nothing about the identity write
// it never saw, letting a LATER call resume the pre-call stale id once that
// corpse window passed.
//
// This fault-injects exactly that: corrupt passport.json to invalid JSON
// WHILE a slow backend call is in flight — well after wake()'s own
// admission-time read has already succeeded — so the post-call
// updateMeta()'s readMeta() throws a plain EngineDie (not a
// MutexTimeoutError) the instant the backend call comes back. The fix
// (wake.js's post-call region) must still make the release/mark decision
// before letting that error propagate, carrying the real out.sessionId so
// an operator can reconcile it, and must never leave the lock in an
// ambiguous state (neither released nor marked).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  readStubCalls,
  runEngine,
  runEngineAsync,
} from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

async function waitFor(fn, { interval = 25, cap = 20000, desc = 'condition' } = {}) {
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

describe('agent-tree runtime: a non-mutex-timeout post-call identity-write failure still gets an exception-safe lock decision', { timeout: 900000 }, () => {
  it('a passport corrupted mid-call throws a PostCallBookkeepingError, but the session lock is still flagged suspected-orphan, never left ambiguous', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let child = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' }).status, 0);
      const passportPath = join(sb.agentsRoot, '_meta', 'a', 'passport.json');
      const lockPath = join(sb.agentsRoot, '_meta', 'a', 'locks', 'main.json');
      const originalPassport = readFileSync(passportPath, 'utf8');
      // The setup birth above already wrote its OWN start/end pair to this
      // sandbox's shared stub log — wait for a start record BEYOND that
      // baseline, or this fires before the send's own admission even runs.
      const startsBefore = readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;

      const run = runEngineAsync(sb.dir, ['send', 'a'], {
        stdin: 'hi',
        env: { AT_STUB_SLOW_MS: '2000' },
      });
      child = run.child;
      tracker.track(child);
      // Wait for the SEND's OWN backend call to actually start — admission
      // (including wake()'s own pre-call passport reads) has already
      // succeeded by then, so corrupting the file now can only hit the
      // POST-call read/write, never the pre-call admission checks.
      await waitFor(
        () => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length > startsBefore,
        { desc: 'the send call to start' },
      );
      // Corrupt the passport WHILE the call is in flight — malformed JSON
      // is the simplest reliable stand-in for ENOENT/EACCES/a torn rename;
      // all three hit the same readMeta()/writeJsonAtomic() code paths
      // inside updateMeta(), so this exercises the SAME catch site.
      writeFileSync(passportPath, '{ this is not valid json');

      const fin = await run.done;
      child = null;
      const out = plain(fin.stdout + fin.stderr);

      // The command must die loudly — never silently succeed, never hang —
      // surfacing the underlying die() exit code (1) as the process's own.
      assert.equal(fin.status, 1, out);
      assert.match(out, /unreadable/i, 'the underlying corrupted-passport message must surface: ' + out);

      // THE POINT (Finding 2): the lock decision still ran before the
      // exception propagated out of wake() — the session lock is left
      // FLAGGED, not deleted by a clean release, and not left in whatever
      // half-acquired state acquireLock put it in.
      assert.equal(existsSync(lockPath), true, 'the session lock must survive, flagged — not deleted by a clean release: ' + out);
      const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
      assert.equal(lock.suspectedOrphan, true, 'the lock must be flagged suspected-orphan after a non-mutex-timeout identity-write failure: ' + JSON.stringify(lock));
      assert.equal(existsSync(lockPath + '.orphan-suspected'), true, 'the round-15 sidecar marker must also land');

      // Discoverable for manual reconciliation: the real session id from
      // THIS call (the one whose identity write blew up) is named in the
      // loud warning, not just swallowed with the exception.
      assert.match(out, /reconcile the real id \(stub-/, 'the real session id must be named for manual reconciliation: ' + out);

      // Repair the fault injection (NOT the lock) and confirm the LOCK
      // itself — not passport corruption — is what refuses the next call:
      // a concurrent/later send must never silently resume the stale
      // pre-call id once the passport is readable again.
      writeFileSync(passportPath, originalPassport);
      const refused = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(refused.status, 7, plain(refused.stdout + refused.stderr));
      assert.match(plain(refused.stdout + refused.stderr), /suspected-orphan/);

      // Only a human force-release hands the session back.
      const rel = runEngine(sb.dir, ['locks', 'release', 'a', 'main', '--force']);
      assert.equal(rel.status, 0, plain(rel.stdout + rel.stderr));
      const ok = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(ok.status, 0, plain(ok.stdout + ok.stderr));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
