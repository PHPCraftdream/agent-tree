// Runtime lock tests for legacy pin-token compatibility and native process identity.
// Historical bd7721f locks-core.js:78-143,158-187 is the current v1/v2 implementation; it has no v3 pin mechanism.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine, runEngineAsync, readStubCalls } from '../../helpers/backend-harness.js';
import { createChildTracker, probeChild, stopChild } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const locksDir = (sb, addr) => join(sb.agentsRoot, '_meta', addr, 'locks');
const lockPath = (sb, addr, sess) => join(locksDir(sb, addr), `${sess}.json`);
const pinPath = (sb, addr, sess) => lockPath(sb, addr, sess) + '.pin';
const startCalls = (sb) => readStubCalls(sb.dir).filter((r) => r.ev === 'start').length;
const legacyPinLock = (pid) => JSON.stringify({
  started_at: new Date(Date.now() - 26 * 60000).toISOString(),
  call: 'send',
  session: 'main',
  token: `${pid}-1111-pin`,
}) + '\n';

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

describe('agent-tree runtime locks: legacy pin-token compatibility and native process identity', () => {
  it('a live legacy pin-token owner stays busy on platforms without a start fingerprint; death permits reclaim', {
    skip: process.platform === 'linux' && 'Linux can compare /proc start fingerprints; this exercises the non-Linux unknown-owner fallback',
  }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let holder = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      // Ordinary live process: the old token is compatibility data, not a claimed .pin handle.
      holder = spawnHolder(tracker, sb.dir, 120000);
      await waitFor(() => existsSync(holder.pidFile), { desc: 'holder pid file' });
      const holderPid = Number(readFileSync(holder.pidFile, 'utf8').trim());
      const lockBody = legacyPinLock(holderPid);
      mkdirSync(locksDir(sb, 'a'), { recursive: true });
      writeFileSync(lockPath(sb, 'a', 'main'), lockBody);
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false);

      const before = startCalls(sb);
      const busy = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(busy.status, 7, plain(busy.stdout + busy.stderr));
      assert.match(plain(busy.stdout + busy.stderr), /is busy/);
      assert.equal(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'), lockBody);
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false);
      assert.equal(startCalls(sb), before, 'busy refusal must not call the backend');

      await stopChild(holder.proc);
      let gone = false;
      for (let i = 0; i < 50 && !gone; i++) {
        gone = probeChild(holder.proc).lastProbe === 'ESRCH';
        if (!gone) await sleep(100);
      }
      if (!gone) throw new Error(`pid ${holderPid} did not die — test setup broken`);
      holder = null;

      const reclaim = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'SLOWCALL:2000' });
      tracker.track(reclaim.child);
      const result = await Promise.race([
        reclaim.done,
        sleep(15000).then(() => ({ status: -1, stdout: '', stderr: 'reclaim did not complete within 15s' })),
      ]);
      assert.equal(result.status, 0, plain(result.stdout + result.stderr));
      await waitFor(() => !existsSync(lockPath(sb, 'a', 'main')), { desc: 'reclaimed lock release' });
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('a fresh lock uses native v1/v2 process identity without a pin sidecar', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      const run = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'SLOWCALL:8000' });
      tracker.track(run.child);
      const path = lockPath(sb, 'a', 'main');
      await waitFor(() => existsSync(path), { cap: 20000, desc: 'session lock' });
      const lock = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(String(lock.token).split('-')[0], String(run.child.pid), 'token PID must be the engine child PID');
      if (process.platform === 'linux') {
        assert.match(lock.token, /^\d+-\d+-\d+$/, 'Linux v2 token: ' + lock.token);
        const stat = readFileSync(`/proc/${run.child.pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/);
        assert.equal(lock.token.split('-').slice(2).join('-'), fields[19], 'token suffix must match /proc start-time field 22');
      } else {
        assert.match(lock.token, /^\d+-\d+$/, 'non-Linux v1 token: ' + lock.token);
      }
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false, 'native lock must not create a .pin sidecar');

      const done = await run.done;
      assert.equal(done.status, 0, plain(done.stdout + done.stderr));
      await waitFor(() => !existsSync(path), { cap: 5000, desc: 'lock release' });
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false, 'release must leave no .pin sidecar');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  // bd7721f already treats unavailable start fingerprints as unknown, never reclaimable.
  it('locks list reports a live legacy pin token as unknown where start fingerprints are unavailable', {
    skip: process.platform === 'linux' && 'Linux compares the legacy suffix as a start fingerprint; this covers the non-Linux unknown-owner fallback',
  }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      const holder = spawnHolder(tracker, sb.dir, 60000);
      await waitFor(() => existsSync(holder.pidFile), { desc: 'holder pid file' });
      const livePid = Number(readFileSync(holder.pidFile, 'utf8').trim());
      mkdirSync(locksDir(sb, 'a'), { recursive: true });
      const lockBody = legacyPinLock(livePid);
      writeFileSync(lockPath(sb, 'a', 'main'), lockBody);
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false);

      const before = startCalls(sb);
      const listed = runEngine(sb.dir, ['locks', 'list', 'a', '--json']);
      assert.equal(listed.status, 0, plain(listed.stdout + listed.stderr));
      const rows = JSON.parse(listed.stdout);
      const row = rows.find((r) => r.session === 'main');
      assert.ok(row, 'locks list rows: ' + JSON.stringify(rows));
      assert.equal(row.status, 'unknown', 'row: ' + JSON.stringify(row));

      const busy = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(busy.status, 7, plain(busy.stdout + busy.stderr));
      assert.match(plain(busy.stdout + busy.stderr), /is busy/);
      assert.equal(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'), lockBody);
      assert.equal(existsSync(pinPath(sb, 'a', 'main')), false);
      assert.equal(startCalls(sb), before, 'list and busy refusal must not call the backend');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('locks list classifies a legacy pin-token corpse with a provably dead PID as reclaimable on every platform', async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      const { proc, pidFile } = spawnHolder(tracker, sb.dir, 60000);
      await waitFor(() => existsSync(pidFile), { desc: 'holder pid file' });
      const corpsePid = Number(readFileSync(pidFile, 'utf8').trim());
      await stopChild(proc);
      let gone = false;
      for (let i = 0; i < 50 && !gone; i++) {
        gone = probeChild(proc).lastProbe === 'ESRCH';
        if (!gone) await sleep(100);
      }
      if (!gone) throw new Error(`pid ${corpsePid} did not die — test setup broken`);

      mkdirSync(locksDir(sb, 'a'), { recursive: true });
      writeFileSync(lockPath(sb, 'a', 'main'), legacyPinLock(corpsePid));

      const listed = runEngine(sb.dir, ['locks', 'list', 'a', '--json']);
      assert.equal(listed.status, 0, plain(listed.stdout + listed.stderr));
      const rows = JSON.parse(listed.stdout);
      const row = rows.find((r) => r.session === 'main');
      assert.ok(row, 'locks list rows: ' + JSON.stringify(rows));
      assert.equal(row.status, 'reclaimable', 'row: ' + JSON.stringify(row));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
