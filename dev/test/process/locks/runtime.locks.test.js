// Lock-handling tests for skills/agent-new/assets/agent-tree.js
// (spawned for real against a stub backend inside a throwaway sandbox).
// Lock file: <agentsRoot>/_meta/<addr>/locks/<session>.json
//   body: { started_at, call, session, timeout_ms?, token }, token = "<pid>-<hrtime>"
// Staleness: torn → reclaim immediately; past ceiling ((timeout_ms||25min)+5min grace)
// AND token-PID dead → reclaim; past ceiling but PID alive → busy (exit 7).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  makeSandbox,
  runEngine,
  readStubCalls,
} from '../../helpers/backend-harness.js';
import { assertChildAlive, createChildTracker, probeChild, stopChild } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;
const lockPath = (sb, addr, sess) => join(sb.agentsRoot, '_meta', addr, 'locks', `${sess}.json`);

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

async function waitFor(fn, { interval = 50, cap = 5000, desc = 'condition' } = {}) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > cap) throw new Error(`timed out waiting for ${desc}`);
    await sleep(interval);
  }
}

// Spawns a real live holder process that writes its own OS pid to pidFile and
// stays alive for `aliveMs`. Returns { proc, pidFile }.
function spawnHolder(tracker, sbDir, aliveMs) {
  const pidFile = join(sbDir, 'holder.pid');
  const proc = tracker.track(spawn(
    process.execPath,
    [
      '-e',
      'const fs=require("node:fs");fs.writeFileSync(process.argv[1], String(process.pid));setTimeout(()=>{},' + aliveMs + ')',
      pidFile,
    ],
    { cwd: sbDir, windowsHide: true, stdio: 'ignore' },
  ));
  return { proc, pidFile };
}

describe('agent-tree runtime locks', () => {
  it('refuses to steal a stale-but-live lock, reclaims it once the owner dies', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let pid = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      // Real live holder process
      const { proc, pidFile } = spawnHolder(tracker, sb.dir, 60000);
      await waitFor(() => existsSync(pidFile), { desc: 'holder pid file' });
      pid = Number(readFileSync(pidFile, 'utf8').trim());
      assert.ok(pid > 0);
      assert.doesNotThrow(() => assertChildAlive(proc), 'holder should be alive');

      // Hand-write a lock: 7min old, 60s timeout → past ceiling (1+5min), owner alive
      mkdirSync(join(sb.agentsRoot, '_meta', 'a', 'locks'), { recursive: true });
      const stolen = {
        started_at: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
        call: 'send',
        session: 'main',
        timeout_ms: 60000,
        token: pid + '-123456789',
      };
      writeFileSync(lockPath(sb, 'a', 'main'), JSON.stringify(stolen) + '\n');

      // Engine must refuse: owner PID is still alive
      const r1 = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(r1.status, 7);
      assert.match(plain(r1.stderr), /Session "main" of "a" is busy/);
      // Lock untouched — engine must not steal from a live owner
      assert.equal(existsSync(lockPath(sb, 'a', 'main')), true);
      let onDisk = null;
      for (let i = 0; i < 10 && onDisk === null; i++) {
        try { onDisk = JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8')); }
        catch { await sleep(100); } // transient AV/indexer race on Windows
      }
      assert.deepEqual(onDisk, stolen);
      assert.doesNotThrow(() => assertChildAlive(proc), 'holder must still be alive');

      // Kill the owner and wait until the OS really reaps it
      await stopChild(proc);
      try {
        await waitFor(() => probeChild(proc).lastProbe === 'ESRCH',
          { desc: 'holder process to die' });
      } catch { /* handled by the assert below */ }
      assert.throws(() => assertChildAlive(proc), 'holder should be gone');
      pid = null;

      // Same lock is now reclaimed
      const r2 = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(r2.status, 0);
      assert.equal(startCalls(sb), 2);
      // The engine releases (unlinks) the session lock when the send finishes,
      // so the file is normally gone afterwards; if anything still holds it,
      // it must at least be a different acquisition than our hand-written one.
      let released = false;
      for (let i = 0; i < 10 && !released; i++) {
        released = !existsSync(lockPath(sb, 'a', 'main'));
        if (!released) await sleep(100);
      }
      if (!released) {
        const newLock = JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'));
        assert.notEqual(newLock.token, stolen.token);
      }
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('reclaims a torn (unparseable) lock immediately regardless of timing', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 't', '--role', 'r']).status, 0);
      mkdirSync(join(sb.agentsRoot, '_meta', 't', 'locks'), { recursive: true });
      writeFileSync(lockPath(sb, 't', 'main'), '<<<not json at all>>>');
      const r = runEngine(sb.dir, ['send', 't'], { stdin: 'hi' });
      assert.equal(r.status, 0);
      assert.equal(startCalls(sb), 2);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('reclaims a stale lock whose owner PID is dead (no live holder)', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let proc = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      // Holder writes its pid then exits almost immediately
      const { proc: p, pidFile } = spawnHolder(tracker, sb.dir, 50);
      proc = p;
      const holderClosed = new Promise((resolve) => proc.once('close', resolve));
      await waitFor(() => existsSync(pidFile), { desc: 'holder pid file' });
      const deadPid = Number(readFileSync(pidFile, 'utf8').trim());
      await holderClosed;
      proc = null;
      try { assertChildAlive(p); assert.fail('holder should have exited'); } catch { /* gone */ }

      // Hand-write the stale lock pointing at the now-dead pid
      mkdirSync(join(sb.agentsRoot, '_meta', 'a', 'locks'), { recursive: true });
      writeFileSync(
        lockPath(sb, 'a', 'main'),
        JSON.stringify({
          started_at: new Date(Date.now() - 7 * 60 * 1000).toISOString(),
          call: 'send',
          session: 'main',
          timeout_ms: 60000,
          token: deadPid + '-123456789',
        }) + '\n',
      );

      const r = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(r.status, 0);
      assert.equal(startCalls(sb), 2);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
