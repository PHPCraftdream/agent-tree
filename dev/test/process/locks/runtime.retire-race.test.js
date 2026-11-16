// Real-concurrency race tests: `retire` vs a mid-flight `session new`, on
// skills/agent-new/assets/agent-tree.js spawned for real against a
// STUB backend inside a throwaway sandbox (never the real claude CLI).
//
// The defect: cmdRetire() built its session list from a passport snapshot that
// could not see a `session new` whose lock was held and backend call in flight
// but whose name was not yet written into the passport (updateMeta lands only
// after the response). Retire flipped the state to 'retired', then
// sessionNew's updateMeta added the new session to the now-retired passport
// unopposed. The fix is a per-agent lifecycle mutex
// (<agentsRoot>/_meta/<addr>/locks/_lifecycle.mutex, taken FIRST and released
// LAST by exactly retire and session new), so the two commands serialize:
// retire either refuses a create in flight (exit 7) or sees its durable
// passport write.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  runEngineAsync,
  readStubCalls,
  statusPassport,
} from '../../helpers/backend-harness.js';
import { createChildTracker } from '../../helpers/process-cleanup.js';

// Current home of the lifecycle lock: locks-core/mutex.js lifecycleMutexPath()
// (formerly locks/__lifecycle__.json — moved to a .mutex sidecar).
const LIFECYCLE_MUTEX = '_lifecycle.mutex';
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;
const lifecycleLockPath = (sb, addr) => join(sb.agentsRoot, '_meta', addr, 'locks', LIFECYCLE_MUTEX);

// Windows: rmSync can transiently EPERM while a just-killed child still holds
// handles. Retry a few times before giving up.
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

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { interval = 50, cap = 15000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await sleep(interval);
  }
}

describe('agent-tree runtime retire/session-new race', () => {
  it('retire refuses against a mid-flight session new; the create then completes unpoisoned', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      const baseline = startCalls(sb);

      // Launch `session new` async with the stub slowed: the backend call is
      // genuinely in flight (lock held, passport not yet updated) while we
      // drive retire against the agent.
      const slowMs = 7000;
      const run = runEngineAsync(
        sb.dir,
        ['session', 'new', 'a', 'newbie'],
        { env: { AT_STUB_SLOW_MS: String(slowMs) } },
      );
      tracker.track(run.child);
      const newDone = run.done;
      await waitFor(() => startCalls(sb) > baseline, { desc: 'session-new backend call to start' });

      // Retire must busy-refuse (exit 7) — the lifecycle mutex is held by the
      // in-flight create — and the passport must NOT be flipped.
      const r1 = runEngine(sb.dir, ['retire', 'a']);
      assert.equal(r1.status, 7);
      assert.match(plain(r1.stderr), /in flight/i);
      assert.notEqual(statusPassport(sb.dir, 'a').state, 'retired');

      // The create completes normally...
      const newRes = await newDone;
      assert.equal(newRes.status, 0);
      const afterCreate = statusPassport(sb.dir, 'a');
      assert.ok(afterCreate.sessions.newbie, 'passport must contain sessions.newbie');
      assert.notEqual(afterCreate.state, 'retired', 'create must not be retroactively poisoned');

      // ...and a retire that no longer races it succeeds.
      const r2 = runEngine(sb.dir, ['retire', 'a']);
      assert.equal(r2.status, 0);
      assert.equal(statusPassport(sb.dir, 'a').state, 'retired');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('a legitimate lifecycle-lock holder busy-refuses both session new and retire; both succeed once released', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let holder = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'b', '--role', 'r']).status, 0);

      // Holder: a real live process that writes the SAME lock-file format
      // acquireLifecycleMutex uses (v1 token "<pid>-<hrtime>" — treated as
      // live while the pid is alive and the lock is within its ceiling),
      // holds it a few seconds, then removes it on exit so the test never
      // leaves a corpse.
      // Long enough to outlast BOTH refusal commands (engine startup plus the
      // liveness probe shell-outs are slow on Windows).
      const aliveMs = 60000;
      holder = tracker.track(spawn(
        process.execPath,
        ['-e', `
          const fs = require('node:fs');
          const path = require('node:path');
          const p = process.argv[1];
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, JSON.stringify({
            started_at: new Date().toISOString(),
            what: 'retire',
            pid: process.pid,
            token: process.pid + '-123456789',
          }) + '\\n');
          fs.writeFileSync(p + '.holder-pid', String(process.pid));
          process.on('exit', () => { try { fs.unlinkSync(p); } catch {} });
          setTimeout(() => {}, ${aliveMs});
        `, lifecycleLockPath(sb, 'b')],
        { cwd: sb.dir, windowsHide: true, stdio: 'ignore' },
      ));
      const holderExited = new Promise((resolve) => holder.once('close', resolve));
      await waitFor(() => existsSync(lifecycleLockPath(sb, 'b')), { desc: 'holder lifecycle lock' });

      // Both commands must busy-refuse (exit 7) against the live holder.
      const rNew = runEngine(sb.dir, ['session', 'new', 'b', 'newbie']);
      assert.equal(rNew.status, 7);
      assert.match(plain(rNew.stderr), /in flight/i);
      const rRetire = runEngine(sb.dir, ['retire', 'b']);
      assert.equal(rRetire.status, 7);
      assert.match(plain(rRetire.stderr), /in flight/i);
      assert.notEqual(statusPassport(sb.dir, 'b').state, 'retired');

      // Holder exits and removes its lock...
      await holderExited;
      holder = null;
      await waitFor(() => !existsSync(lifecycleLockPath(sb, 'b')), { desc: 'holder lock removal' });

      // ...then retire succeeds (exit 0, state flipped)...
      const r2 = runEngine(sb.dir, ['retire', 'b']);
      assert.equal(r2.status, 0);
      assert.equal(statusPassport(sb.dir, 'b').state, 'retired');
      // ...and session new must now hit the retired refusal (exit 6).
      const r3 = runEngine(sb.dir, ['session', 'new', 'b', 'newbie']);
      assert.equal(r3.status, 6);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
