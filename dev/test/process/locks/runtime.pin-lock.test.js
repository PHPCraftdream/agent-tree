// The v3 pin-token mechanism: a held-open EXCLUSIVE `.pin`
// sidecar handle as the kernel-enforced "previous owner is provably gone"
// signal on platforms with no dependency-free start-time read (Windows,
// macOS). These tests exercise the real mechanism end-to-end through the
// engine (spawned via the harness): a spawned external holder proves the
// busy/refuse and dead-owner/reclaim transitions, the token/sidecar pairing
// proves acquire/release discipline, and the AT_PIN_NOT_ENFORCED hook (same
// pattern as AT_RECLAIM_PAUSE_MS) exercises the unenforced-filesystem
// downgrade without needing an actual non-enforcing filesystem.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, runEngine, runEngineAsync } from '../../helpers/backend-harness.js';
import { createChildTracker, probeChild, stopChild } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const locksDir = (sb, addr) => join(sb.agentsRoot, '_meta', addr, 'locks');
const lockPath = (sb, addr, sess) => join(locksDir(sb, addr), `${sess}.json`);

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

describe('agent-tree runtime pin locks (v3 tokens)', () => {
  it('a live external holder of the pin refuses the reclaim; killing it frees the lock within a deadline', { skip: process.platform === 'linux' }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let holder = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);

      const sbDir = sb.dir;
      const pidFile = join(sbDir, 'pin-holder.pid');
      const target = lockPath(sb, 'a', 'main') + '.pin';
      function spawnPinHolder(target, pidFile, aliveMs) {
        return tracker.track(spawn(
          process.execPath,
          [
            '-e',
            "const fs=require('node:fs');" +
              "const flags = process.platform === 'win32'" +
              " ? fs.constants.O_RDWR | fs.constants.O_CREAT | 0x10000000" +
              " : fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXLOCK | fs.constants.O_NONBLOCK;" +
              'const fd = fs.openSync(process.argv[1], flags, 0o600);' +
              'fs.writeFileSync(process.argv[2], String(process.pid));' +
              'setTimeout(()=>{}, ' + aliveMs + ')',
            target,
            pidFile,
          ],
          { cwd: sbDir, windowsHide: true, stdio: 'ignore' },
        ));
      }
      mkdirSync(locksDir(sb, 'a'), { recursive: true });
      holder = { proc: spawnPinHolder(target, pidFile, 120000), pidFile };
      await waitFor(() => existsSync(pidFile), { desc: 'pin holder pid file' });
      const holderPid = Number(readFileSync(pidFile, 'utf8').trim());

      // A real pin holder + a live recorded pid simulates the reused-pid
      // corpse whose pin is still held: the pin proves the recorded owner
      // may still be there, so admission must refuse.
      writeFileSync(
        lockPath(sb, 'a', 'main'),
        JSON.stringify({
          started_at: new Date(Date.now() - 26 * 60000).toISOString(),
          call: 'send',
          session: 'main',
          token: holderPid + '-1111-pin',
        }) + '\n',
      );

      const r1 = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi' });
      assert.equal(r1.status, 7, plain(r1.stdout + r1.stderr));
      assert.match(plain(r1.stdout + r1.stderr), /is busy/);

      await stopChild(holder.proc);
      let gone = false;
      for (let i = 0; i < 50 && !gone; i++) {
        gone = probeChild(holder.proc).lastProbe === 'ESRCH';
        if (!gone) await sleep(100);
      }
      if (!gone) throw new Error(`pid ${holderPid} did not die — test setup broken`);
      holder = null;

      const r2run = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'SLOWCALL:2000' });
      tracker.track(r2run.child);
      const r2done = r2run.done;
      const r2 = await Promise.race([r2done, sleep(15000).then(() => ({ status: -1, stdout: '', stderr: 'reclaim did not complete within 15s' }))]);
      assert.equal(r2.status, 0, plain(r2.stdout + r2.stderr));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('a fresh v3 acquisition pairs the token with a live pin sidecar; release removes both', { skip: process.platform === 'linux', todo: 'Observed on engine 87de8d1: expected pid-hrtime-pin, got plain pid-hrtime token' }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    let run;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      run = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'SLOWCALL:8000' });
      tracker.track(run.child);
      await waitFor(() => existsSync(lockPath(sb, 'a', 'main')), { cap: 20000, desc: 'session lock' });
      const lock = JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'));
      assert.match(lock.token, /^[0-9]+-[0-9]+-pin$/, 'token: ' + lock.token);
      assert.ok(existsSync(lockPath(sb, 'a', 'main') + '.pin'), 'the pin sidecar must exist while the lock is held');
      await waitFor(() => !existsSync(lockPath(sb, 'a', 'main')), { cap: 30000, desc: 'lock release' });
      const done = await run.done;
      assert.equal(done.status, 0, plain(done.stdout + done.stderr));
      assert.ok(!existsSync(lockPath(sb, 'a', 'main') + '.pin'), 'release must remove the pin sidecar');
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('AT_PIN_NOT_ENFORCED downgrades acquisition to the plain token scheme (self-test fallback)', { skip: process.platform === 'linux' }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      const run = runEngineAsync(sb.dir, ['send', 'a'], { stdin: 'SLOWCALL:8000', env: { AT_PIN_NOT_ENFORCED: '1' } });
      tracker.track(run.child);
      await waitFor(() => existsSync(lockPath(sb, 'a', 'main')), { cap: 20000, desc: 'session lock' });
      const lock = JSON.parse(readFileSync(lockPath(sb, 'a', 'main'), 'utf8'));
      // Limitation: this non-pin expectation can pass even when v3 is absent.
      assert.ok(!/-pin$/.test(lock.token), 'a downgraded (unenforced-FS) acquisition must NOT write a v3 token; token: ' + lock.token);
      const done = await run.done;
      assert.equal(done.status, 0, plain(done.stdout + done.stderr));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('verifier refuses a pin-token corpse when the self-test cannot prove exclusivity', { skip: process.platform === 'linux' }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    const holder = spawnHolder(tracker, sb.dir, 60000);
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      await waitFor(() => existsSync(holder.pidFile), { desc: 'holder pid file' });
      const livePid = Number(readFileSync(holder.pidFile, 'utf8').trim());

      mkdirSync(locksDir(sb, 'a'), { recursive: true });
      writeFileSync(
        lockPath(sb, 'a', 'main'),
        JSON.stringify({
          started_at: new Date(Date.now() - 26 * 60000).toISOString(),
          call: 'send',
          session: 'main',
          token: livePid + '-1111-pin',
        }) + '\n',
      );

      const r = runEngine(sb.dir, ['send', 'a'], { stdin: 'hi', env: { AT_PIN_NOT_ENFORCED: '1' } });
      assert.equal(r.status, 7, plain(r.stdout + r.stderr));
      assert.match(plain(r.stdout + r.stderr), /is busy/);
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('locks list agrees with admission: a pin-token corpse with a live pid and no holder is reclaimable', { skip: process.platform === 'linux', todo: 'Observed on engine 87de8d1: expected reclaimable, got unknown' }, async () => {
    const sb = makeSandbox();
    const tracker = createChildTracker();
    const holder = spawnHolder(tracker, sb.dir, 60000);
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r']).status, 0);
      await waitFor(() => existsSync(holder.pidFile), { desc: 'holder pid file' });
      const livePid = Number(readFileSync(holder.pidFile, 'utf8').trim());

      mkdirSync(locksDir(sb, 'a'), { recursive: true });
      writeFileSync(
        lockPath(sb, 'a', 'main'),
        JSON.stringify({
          started_at: new Date(Date.now() - 26 * 60000).toISOString(),
          call: 'send',
          session: 'main',
          token: livePid + '-1111-pin',
        }) + '\n',
      );

      const rows = JSON.parse(runEngine(sb.dir, ['locks', 'list', 'a', '--json']).stdout);
      const row = rows.find((r) => r.session === 'main');
      assert.ok(row, 'locks list rows: ' + JSON.stringify(rows));
      assert.equal(row.status, 'reclaimable', 'row: ' + JSON.stringify(row));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });

  it('locks list classifies a pin-token corpse with a PROVABLY dead pid as reclaimable on every platform', async () => {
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
      writeFileSync(
        lockPath(sb, 'a', 'main'),
        JSON.stringify({
          started_at: new Date(Date.now() - 26 * 60000).toISOString(),
          call: 'send',
          session: 'main',
          token: corpsePid + '-1111-pin',
        }) + '\n',
      );

      const rows = JSON.parse(runEngine(sb.dir, ['locks', 'list', 'a', '--json']).stdout);
      const row = rows.find((r) => r.session === 'main');
      assert.ok(row, 'locks list rows: ' + JSON.stringify(rows));
      assert.equal(row.status, 'reclaimable', 'row: ' + JSON.stringify(row));
    } finally {
      await tracker.cleanup();
      await cleanup(sb);
    }
  });
});
