// Runtime test for the Finding 4 (P3) wake() fix: the backend resume id must
// come from the FRESH passport read taken under the session lock (freshSess),
// not from the caller's pre-lock snapshot (sess/meta). If a compact lands
// between the caller's snapshot read and wake()'s fresh read, the session id
// is rewritten — resuming the stale id and writing the backend's echo back
// would silently undo the compaction bookkeeping (same reasoning as
// sessionNew's freshSrc.id).
//
// RACE SIMULATION: the engine is a spawned CLI, so the window is simulated
// with acquireLock()'s own behavior — an unparseable lock file is polled for
// up to ~220ms before being reclaimed, and the caller's snapshot read in
// cmdSend happens BEFORE that wait while wake()'s fresh read (freshPre)
// happens AFTER it. Timing rationale: the send process boots (~50-150ms),
// reads its snapshot, hits the garbage lock and polls it for up to ~220ms,
// reclaims, THEN does the fresh read — so the 150ms rewrite lands between
// snapshot and fresh read on any normally-fast machine. If the machine is
// pathologically slow and boots past 150ms, the snapshot itself sees the
// rewritten id and the test loses its discriminating power — but it can
// never false-fail, because then both old and new code resume the rewritten
// id. Never the real claude CLI: the sandbox stub backend.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

// Same shape as the engine's own writeJsonAtomic (temp sibling + rename): the
// mid-flight passport rewrite below races the engine's OWN concurrent reads
// of the SAME file (the `send a` process is actively running), and a plain
// writeFileSync can be caught by the engine mid-write on a slow/contended
// machine, producing a "torn write" die() that has nothing to do with the
// resume-id behavior under test. Writing atomically closes that race outright
// instead of just narrowing its window.
function writeJsonAtomicTest(p, text) {
  const tmp = `${p}.tmp-test-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, p);
}
import {
  makeSandbox,
  readStubCalls,
  runEngine,
  runEngineAsync,
} from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('wake(): resume id from the fresh (under-lock) passport read', { timeout: 180000 }, () => {
  it('resumes the session id rewritten between snapshot and fresh read', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      // Patch the sandbox stub so the log record carries the ACTUAL resume id
      // (byte-identical to the harness STUB_SOURCE except that field).
      const stubPath = join(sb.dir, 'assets', 'backends', 'claude.js');
      const patched = readFileSync(stubPath, 'utf8').replace(
        'resume: !!resumeSessionId, preview:',
        'resume: !!resumeSessionId, resumeId: resumeSessionId || null, preview:',
      );
      assert.notStrictEqual(patched, readFileSync(stubPath, 'utf8'), 'stub patch must apply');
      writeFileSync(stubPath, patched);

      // Birth: `new a` writes the passport with the stub's first session id.
      const birth = runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: 'brief' });
      assert.strictEqual(birth.status, 0, birth.stderr);
      const passportPath = join(sb.agentsRoot, '_meta', 'a', 'passport.json');
      const staleId = JSON.parse(readFileSync(passportPath, 'utf8')).sessions.main.id;
      assert.ok(staleId, 'birth passport must hold a session id');

      // Confirmed lock path in the engine: metaDir(address) = <agentsRoot>/_meta/<address>,
      // lockPath(address, session) = <metaDir>/locks/<session>.json.
      const lockPath = join(sb.agentsRoot, '_meta', 'a', 'locks', 'main.json');
      // Garbage lock: acquireLock() polls it (~220ms of unparseable reads),
      // then reclaims — the deterministic-in-order window.
      writeFileSync(lockPath, 'definitely-not-json');

      // Send: boots, takes its snapshot, blocks on the garbage lock...
      const run = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'hi' });
      tracker.track(run.child);
      // ...and while it polls, rewrite the session id (simulated compaction).
      // Slow startup past this rewrite delays the snapshot too, allowing a false pass.
      await sleep(150);
      const mid = JSON.parse(readFileSync(passportPath, 'utf8'));
      mid.sessions.main.id = 'rewritten-after-snapshot';
      writeJsonAtomicTest(passportPath, JSON.stringify(mid, null, 2) + '\n');

      const fin = await run.done;
      assert.strictEqual(fin.status, 0, fin.stderr);

      // The SEND's stub 'start' record (the last of two: birth + send) must
      // resume the REWRITTEN id — the fresh read's id — not the stale
      // snapshot id. The old code resumed staleId whenever the process
      // booted faster than the 150ms rewrite (the normal case).
      const starts = readStubCalls(sb.dir).filter((r) => r.ev === 'start');
      assert.strictEqual(starts.length, 2, `expected birth+send start records, got ${JSON.stringify(starts)}`);
      assert.strictEqual(starts[0].resumeId, null, 'birth call must not resume');
      assert.strictEqual(
        starts[1].resumeId,
        'rewritten-after-snapshot',
        `send must resume the fresh (rewritten) id, not the stale snapshot id ${staleId}`,
      );

      // Bookkeeping intact: wake's post-call updateMeta overwrote the
      // rewritten id with the stub's NEW session id (echo of the resumed id).
      const after = JSON.parse(readFileSync(passportPath, 'utf8')).sessions.main.id;
      assert.notStrictEqual(after, 'rewritten-after-snapshot');
      assert.match(after, /^stub-/, 'bookkeeping must overwrite with the stub NEW session id');
    } finally {
      await tracker.cleanup();
      sb.cleanup();
    }
  });
});
