import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { removeSandbox } from '../../helpers/backend-harness.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  createChildTracker, probeChild, probePid, stopChild, stopTrackedPid, trackPid,
} from '../../helpers/process-cleanup.js';

const lifetime = 'setTimeout(() => {}, 60000);';
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
// Unlike events.once(child, 'close'), this also waits through a spawn error.
const whenClosed = (child) => new Promise((resolve) => child.once('close', resolve));

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'process-cleanup-'));
  const tracker = createChildTracker();
  return {
    dir,
    tracker,
    start(code = lifetime) {
      return tracker.track(spawn(process.execPath, ['-e', code], {
        cwd: dir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }));
    },
    async cleanup() {
      await tracker.cleanup();
      removeSandbox(dir);
    },
  };
}

// These tests temporarily instrument global process.kill, so keep them serial.
describe('owned process cleanup helper', { concurrency: false, timeout: 20000 }, () => {
  it('early tracker cleanup stops a live child and resolves only after close', async () => {
    const f = fixture();
    try {
      const child = f.start();
      let closed = false;
      child.once('close', () => { closed = true; });
      // No spawn/readiness wait: registration and cleanup happen immediately.
      await f.tracker.cleanup();
      assert.equal(closed, true);
      assert.ok(child.exitCode !== null || child.signalCode !== null);
      await f.tracker.cleanup();
    } finally {
      await f.cleanup();
    }
  });

  it('retains exited handles until close, including late registration in the exit handler', async () => {
    const f = fixture();
    let cleanup;
    let observed;
    try {
      const child = f.start('process.stdout.write("fixture output"); process.exit(0);');
      let closed = false;
      const settled = [false, false, false];
      const close = new Promise((resolve) => child.once('close', () => {
        closed = true;
        resolve([...settled]);
      }));
      const originalKill = child.kill;
      let signals = 0;
      child.kill = function (...args) {
        signals++;
        return originalKill.apply(this, args);
      };
      // Register synchronously during the real exit event: close always follows
      // exit, but may precede an await continuation on Windows. No inherited
      // pipe, descendant, or artificial delay is needed to enter this window.
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', () => {
          try {
            assert.equal(closed, false, 'exit is observed before close');
            const lateTracker = createChildTracker();
            lateTracker.track(child);
            cleanup = Promise.all([
              f.tracker.cleanup(), lateTracker.cleanup(), stopChild(child),
            ].map(async (pending, index) => {
              await pending;
              assert.equal(closed, true, 'cleanup must not resolve before close');
              settled[index] = true;
            }));
            // Handle rejection immediately, including when an assertion fails.
            observed = cleanup.then(() => {}, () => {});
            assert.deepEqual(settled, [false, false, false]);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
      assert.deepEqual(await close, [false, false, false],
        'neither tracker nor stopChild may settle in a microtask before close');
      await cleanup;
      await observed;
      assert.deepEqual(settled, [true, true, true]);
      assert.equal(signals, 0, 'an exited handle must never be signalled');
    } finally {
      try { if (cleanup) await cleanup; } finally { await f.cleanup(); }
    }
  });

  it('stopChild twice after confirmed close never calls child.kill again, including natural close', async () => {
    const f = fixture();
    try {
      const child = f.start();
      const originalKill = child.kill;
      let signals = 0;
      child.kill = function (...args) {
        signals++;
        return originalKill.apply(this, args);
      };
      let closed = false;
      child.once('close', () => { closed = true; });
      await stopChild(child);
      assert.equal(closed, true);
      assert.equal(signals, 1);
      await stopChild(child);
      await stopChild(child);
      assert.equal(signals, 1);

      // Track this separate handle immediately, then stop only after natural close.
      const late = f.start('process.exit(0);');
      const lateClose = whenClosed(late);
      const lateKill = late.kill;
      let lateSignals = 0;
      late.kill = function (...args) {
        lateSignals++;
        return lateKill.apply(this, args);
      };
      try {
        await lateClose;
        await stopChild(late);
        await stopChild(late);
        assert.equal(lateSignals, 0);
      } finally {
        await stopChild(late);
      }
    } finally {
      await f.cleanup();
    }
  });

  it('failed spawn cleanup is handled without an unhandled rejection', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'process-cleanup-failed-'));
    const tracker = createChildTracker();
    const unhandled = [];
    const onUnhandled = (error) => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);
    let close;
    try {
      const child = tracker.track(spawn(join(dir, 'missing-node-executable'), [], { cwd: dir }));
      close = whenClosed(child);
      await assert.rejects(tracker.cleanup(), { code: 'ENOENT' });
      await close;
      await tracker.cleanup();
      await nextTurn();
      assert.deepEqual(unhandled, []);
    } finally {
      try {
        if (close) await close;
      } finally {
        process.removeListener('unhandledRejection', onUnhandled);
        removeSandbox(dir);
      }
    }
  });

  it('ESRCH forgets an owned dead PID and repeated stops never probe or signal a reused target', async () => {
    const f = fixture();
    const originalKill = process.kill;
    try {
      const child = f.start();
      await once(child, 'spawn');
      const pid = child.pid;
      await stopChild(child);
      // Confirm death from the owned handle's close state, without a PID syscall.
      assert.deepEqual(probeChild(child), { alive: false, lastProbe: 'ESRCH' });
      const deadError = Object.assign(new Error('Simulated ESRCH'), { code: 'ESRCH' });
      // This ref exercises simulated ESRCH only; intercept every call for its PID.
      const ref = trackPid(child.pid);
      const attempts = [];
      process.kill = function (target, signal) {
        if (target !== pid) return originalKill.call(this, target, signal);
        attempts.push(signal);
        // No real signal can hit a PID reused after confirmed death. After
        // consumption this would simulate a live reused target, if called.
        if (ref.pid === null) return true;
        throw deadError;
      };
      assert.deepEqual(probePid(ref), { alive: false, lastProbe: 'ESRCH' });
      assert.equal(ref.pid, null);
      assert.deepEqual(attempts, [0]);
      await stopTrackedPid(ref);
      await stopTrackedPid(ref);
      assert.deepEqual(probePid(ref), { alive: false, lastProbe: 'ESRCH' });
      assert.deepEqual(attempts, [0], 'no zero-probe or signal after ref.pid becomes null');
    } finally {
      process.kill = originalKill;
      await f.cleanup();
    }
  });

  it('an alive owned tracked PID is consumed by one termination attempt', async () => {
    const f = fixture();
    const originalKill = process.kill;
    try {
      const child = f.start();
      const close = whenClosed(child);
      await once(child, 'spawn');
      const pid = child.pid;
      const ref = trackPid(pid);
      assert.deepEqual(probePid(ref), { alive: true, lastProbe: 'alive' });
      const attempts = [];
      process.kill = function (target, signal) {
        if (target === pid) {
          attempts.push(signal);
          if (signal !== 0) assert.equal(ref.pid, null, 'consume before signalling');
        }
        return originalKill.call(this, target, signal);
      };
      await Promise.all([stopTrackedPid(ref), stopTrackedPid(ref)]);
      await close;
      assert.equal(ref.pid, null);
      // Windows uses real taskkill, not process.kill, for the termination.
      // Do not monkeypatch spawnSync: close and the consumed ref are observed.
      assert.deepEqual(attempts.filter((signal) => signal !== 0),
        process.platform === 'win32' ? [] : ['SIGKILL']);
      const completedAttempts = [...attempts];
      await stopTrackedPid(ref);
      await stopTrackedPid(ref);
      assert.deepEqual(attempts, completedAttempts, 'repeated stops do not even probe again');
    } finally {
      process.kill = originalKill;
      await f.cleanup();
    }
  });
});
