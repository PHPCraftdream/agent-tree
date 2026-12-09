// Backend tests for skills/agent-new/assets/backends/claude.js —
// round-15 spawn watchdog. The real child runs inside a Worker that
// heartbeats into a SharedArrayBuffer; the main thread enforces two clocks:
// (a) an absolute startup deadline — if NO heartbeat ever lands the worker is
//     terminated; because Worker#terminate() is asynchronous, "never started"
//     cannot be proven, so this case returns the same typed orphanPossible
//     result as (b) (round 16b — the old clean pre-call throw claimed more
//     than a synchronous API can know);
// (b) a stall clock — once a heartbeat HAS landed the child demonstrably
//     launched, so a later silence must NOT be a clean throw; it returns a
//     typed result (EWORKERLOST, orphanPossible: true, signal SIGTERM) so
//     the caller knows an orphan is possible.
// Also covered: worker-construction failure (safe pre-call throw), passthrough
// of an orphanPossible marker from the worker's result JSON, and (Windows
// only, end to end) an unconfirmed taskkill reporting UNCONFIRMED.
// Round 16 additions: the startup-deadline TOCTOU closed for good
// (Worker#terminate() is asynchronous, so the whole no-heartbeat deadline case
// is a possible-orphan, never a clean pre-call failure) and the
// quiet-iteration stall clock (worker silence spanning a suspended wall-clock
// interval must not read as a stall).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const claudeUrl = new URL('../../../../../skills/agent-new/assets/backends/claude.js', import.meta.url);
const claude = await import(claudeUrl);

const rmQuiet = (dir) => {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows EPERM racing a just-killed child's cwd handle — cleanup must not fail the test */ }
};

describe('agent-tree backends/claude.js: spawn watchdog (heartbeat stall / startup deadline)', { timeout: 60000 }, () => {
  it('lost-after-spawn: a stalled worker that already heartbeated returns a typed orphanPossible result, not a throw', () => {
    const stallSrc = "const { workerData } = require('node:worker_threads'); Atomics.store(workerData.sab, 1, (Date.now() / 1000) | 0); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2147483647);";
    const res = claude.runViaWorkerForTests('noop', { cwd: '.', input: '', timeout: 1000, maxBuffer: 1024 }, { workerSrc: stallSrc, heartbeatStallMs: 1200, startupDeadlineMs: 60000 });
    assert.equal(res.orphanPossible, true);
    assert.equal(res.error.code, 'EWORKERLOST');
    assert.equal(res.status, null);
    assert.equal(res.signal, 'SIGTERM');
    assert.match(res.stderr, /may still be running/);
    assert.match(String(res.error.message), /child process may still be running/);
  });

  it('never-started: a worker that never heartbeats hits the absolute startup deadline and is reported as a possible orphan, not a clean pre-call failure', () => {
    // Round 16b: the old clean throw claimed "no child process was launched" —
    // a claim no synchronous decision can make against an asynchronous
    // terminate() (see the startup-TOCTOU test below). The whole
    // startup-deadline case now gets the conservative typed verdict.
    const silentSrc = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2147483647);";
    const res = claude.runViaWorkerForTests('noop', { cwd: '.', input: '', timeout: 1000, maxBuffer: 1024 }, { workerSrc: silentSrc, startupDeadlineMs: 600, heartbeatStallMs: 60000 });
    assert.equal(res.orphanPossible, true);
    assert.equal(res.error.code, 'EWORKERLOST');
    assert.equal(res.status, null);
    assert.equal(res.signal, 'SIGTERM');
    assert.match(res.stderr, /may still be running/);
  });

  it('worker construction failure throws the safe pre-call failure (nothing ever ran)', () => {
    class BrokenWorker { constructor() { throw new Error('no threads available'); } }
    assert.throws(
      () => claude.runViaWorkerForTests('noop', { cwd: '.', input: '', timeout: 1000, maxBuffer: 1024 }, { WorkerCtor: BrokenWorker }),
      (e) => /could not be constructed/.test(e.message) && /no child process was ever launched/.test(e.message),
    );
  });

  it('an orphanPossible marker in the worker result JSON passes through to the caller', () => {
    const reportSrc = [
      "const { workerData } = require('node:worker_threads');",
      "const { writeFileSync } = require('node:fs');",
      "Atomics.store(workerData.sab, 1, (Date.now() / 1000) | 0);",
      "writeFileSync(workerData.outPath, JSON.stringify({ status: null, signal: 'SIGTERM', stdout: '', stderr: '[claude backend] call timeout: kill UNCONFIRMED — the tree may still be running.', error: { code: 'ETIMEDOUT', message: 'claude backend: call timeout' }, orphanPossible: true }));",
      "Atomics.store(workerData.sab, 0, 1);",
      "Atomics.notify(workerData.sab, 0, 2147483647);",
    ].join('\n');
    const res = claude.runViaWorkerForTests('noop', { cwd: '.', input: '', timeout: 1000, maxBuffer: 1024 }, { workerSrc: reportSrc });
    assert.equal(res.orphanPossible, true);
    assert.equal(res.error.code, 'ETIMEDOUT');
    assert.match(res.stderr, /UNCONFIRMED/);
  });

  it('an unconfirmed taskkill (nonzero exit) reports UNCONFIRMED and sets orphanPossible, never claiming a confirmed tree kill', { skip: process.platform !== 'win32' }, () => {
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-'));
    const grandchildPath = join(fakeDir, 'grandchild.js');
    const fakePath = join(fakeDir, 'fake.js');
    const pidsPath = join(fakeDir, 'pids.json');
    const shimPath = join(fakeDir, 'taskkill.exe');
    writeFileSync(grandchildPath, `setTimeout(() => process.exit(0), 60000);\n`);
    writeFileSync(fakePath,
      `const { spawn } = require('node:child_process');\n`
      + `const fs = require('node:fs');\n`
      + `spawn('node ' + ${JSON.stringify(JSON.stringify(grandchildPath))}, { shell: true });\n`
      + `setTimeout(() => fs.writeFileSync(${JSON.stringify(pidsPath)}, JSON.stringify({ claude: process.pid })), 100);\n`
      + `setInterval(() => {}, 1000);\n`
      + `setTimeout(() => process.exit(0), 60000);\n`);
    writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0fake.js"\r\n`);
    const robocopy = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Robocopy.exe');
    if (!existsSync(robocopy)) {
      rmQuiet(fakeDir); rmQuiet(cellDir);
      return; // skip: no Robocopy to shim from (should not happen on any real Windows)
    }
    copyFileSync(robocopy, shimPath);
    // PRECONDITION: the shim must exit nonzero with kill-like args, otherwise
    // it cannot simulate an unconfirmed kill and the test would be meaningless.
    const pre = spawnSync(shimPath, ['/PID', '999999', '/T', '/F'], { encoding: 'utf8' });
    assert.notEqual(pre.status, 0,
      `shim ${robocopy} exited ${pre.status} with kill-like args — it cannot simulate a FAILED taskkill; pick another System32 exe`);
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT; // remembered, not changed
    // claude.cmd is still resolved via PATH (findClaudeExecutable() legitimately
    // searches it) — but taskkill is NOT, since the round-17 fix resolves it to
    // the absolute system binary regardless of PATH/cwd. Round 18 removed the
    // AT_TASKKILL_OVERRIDE_PATH env seam entirely (any process launching the
    // engine could set it) — the test-only injection now goes through call()'s
    // explicit `inject` parameter, built from a full TEST-ONLY copy of the
    // worker source (buildWorkerSrcForTests), never reachable from a real call.
    process.env.PATH = fakeDir + delimiter + savedPath;
    const inject = { workerSrc: claude.buildWorkerSrcForTests(shimPath) };
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '1s' },
      }, inject);
      assert.equal(r.isError, true);
      assert.equal(r.orphanPossible, true);
      assert.equal(r.launchFailed, undefined);
      assert.match(String(r.result), /UNCONFIRMED/);
      assert.doesNotMatch(String(r.result), /killed the whole process tree/);
      assert.match(String(r.result), /may STILL be running/);
      assert.match(String(r.result), /ETIMEDOUT/);
    } finally {
      process.env.PATH = savedPath;
      try {
        let pids = null;
        for (let i = 0; i < 30 && !pids; i++) {
          try { pids = JSON.parse(readFileSync(pidsPath, 'utf8')); } catch { /* not written yet */ }
          if (!pids) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
        if (pids && pids.claude) {
          spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pids.claude), '/T', '/F'], { stdio: 'ignore' });
        }
      } catch { /* cleanup must never fail the test — the fake self-exits after 60s anyway */ }
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });

  it('round 18: a no-op absolute executable that exits status 0 (rundll32.exe) is never trusted as a confirmed kill — the result is independently re-verified, not taken on the resolved binary\'s exit status alone', { skip: process.platform !== 'win32' }, () => {
    // Round-18 review finding: round 17's fix resolved an ABSOLUTE path, but
    // still trusted whatever the CALLING process's environment said that path
    // was (AT_TASKKILL_OVERRIDE_PATH, or a spoofed SystemRoot/windir) — and a
    // resolved stand-in that merely exits status 0 (no override at all
    // needed here: rundll32.exe is a genuine, always-present System32 binary
    // that does this for these exact args) used to be ENOUGH to set
    // killConfirmed:true on a tree that never actually died. The fix
    // independently re-verifies the pid is really gone (confirmTreeGone)
    // before ever trusting a 0 exit status, regardless of which binary
    // produced it.
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-noop-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-noop-'));
    const grandchildPath = join(fakeDir, 'grandchild.js');
    const fakePath = join(fakeDir, 'fake.js');
    const pidsPath = join(fakeDir, 'pids.json');
    writeFileSync(grandchildPath, `setTimeout(() => process.exit(0), 60000);\n`);
    writeFileSync(fakePath,
      `const { spawn } = require('node:child_process');\n`
      + `const fs = require('node:fs');\n`
      + `spawn('node ' + ${JSON.stringify(JSON.stringify(grandchildPath))}, { shell: true });\n`
      + `setTimeout(() => fs.writeFileSync(${JSON.stringify(pidsPath)}, JSON.stringify({ claude: process.pid })), 100);\n`
      + `setInterval(() => {}, 1000);\n`
      + `setTimeout(() => process.exit(0), 60000);\n`);
    writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0fake.js"\r\n`);
    const rundll32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
    if (!existsSync(rundll32)) {
      rmQuiet(fakeDir); rmQuiet(cellDir);
      return; // skip: no rundll32 to use as the no-op stand-in (should not happen on any real Windows)
    }
    // PRECONDITION (matches the round-18 review's own reproduction): a
    // genuine, always-present System32 binary that exits status 0 for these
    // exact kill-like args WITHOUT killing anything.
    const pre = spawnSync(rundll32, ['/PID', '999999', '/T', '/F'], { encoding: 'utf8' });
    assert.equal(pre.status, 0,
      `${rundll32} exited ${pre.status} with kill-like args — expected 0 (a genuine no-op success) for this to be a meaningful stand-in`);
    const savedPath = process.env.PATH;
    process.env.PATH = fakeDir + delimiter + savedPath;
    const inject = { workerSrc: claude.buildWorkerSrcForTests(rundll32) };
    let pids = null;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '1s' },
      }, inject);
      assert.equal(r.isError, true);
      // The no-op stand-in exits 0 — before round 18 this alone was enough
      // to set killConfirmed:true (and thus orphanPossible:false). It must
      // NOT be, here.
      assert.equal(r.orphanPossible, true);
      assert.equal(r.launchFailed, undefined);
      assert.match(String(r.result), /UNCONFIRMED/);
      assert.doesNotMatch(String(r.result), /killed the whole process tree/);
      assert.match(String(r.result), /may STILL be running/);

      // Independent, stronger proof: the fake claude process is genuinely
      // still alive — rundll32 performed no kill at all.
      for (let i = 0; i < 30 && !pids; i++) {
        try { pids = JSON.parse(readFileSync(pidsPath, 'utf8')); } catch { /* not written yet */ }
        if (!pids) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
      assert.ok(pids && pids.claude, 'fake claude process never recorded its own pid');
      try { process.kill(pids.claude, 0); } catch { assert.fail(`fake claude pid ${pids.claude} should still be alive — the no-op stand-in must not have killed it`); }
    } finally {
      process.env.PATH = savedPath;
      try {
        if (pids && pids.claude) {
          spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pids.claude), '/T', '/F'], { stdio: 'ignore' });
        }
      } catch { /* best-effort — the fake self-exits after 60s anyway */ }
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });

  it('round-P1: a no-op taskkill.exe planted in PATH is NEVER invoked — the real system binary is resolved and genuinely kills the whole tree', { skip: process.platform !== 'win32' }, () => {
    // Bug 1 regression: both supervisors used to spawn the BARE command name
    // 'taskkill', resolved via PATH/cwd — a trivial shim planted ahead of the
    // real system binary (same search order a malicious agent could exploit
    // from its own writable cell) could fake a confirmed kill by exiting 0
    // immediately while the real process tree kept running. The fix resolves
    // an ABSOLUTE path (%SystemRoot%\System32\taskkill.exe) and never
    // consults PATH/cwd at all. Proven here WITHOUT needing the shim itself
    // to exit 0 (a genuine always-exit-0 native .exe is awkward to construct
    // portably): the SAME robocopy-based shim as the test above (PROVEN
    // nonzero for these exact kill-like args) is planted first in PATH, and
    // NO AT_TASKKILL_OVERRIDE_PATH test seam is set — this exercises the real
    // production default. If the fix regressed back to a bare 'taskkill'
    // spawn, this planted shim would be picked up, it would fail (nonzero,
    // per the precondition above), and the real grandchild descendant would
    // SURVIVE with the result reporting UNCONFIRMED — the exact opposite of
    // every assertion below.
    const fakeDir = mkdtempSync(join(tmpdir(), 'fakeclaude-hijack-'));
    const cellDir = mkdtempSync(join(tmpdir(), 'cell-hijack-'));
    const grandchildPath = join(fakeDir, 'grandchild.js');
    const fakePath = join(fakeDir, 'fake.js');
    const pidsPath = join(fakeDir, 'pids.json');
    const shimPath = join(fakeDir, 'taskkill.exe');
    writeFileSync(grandchildPath, `setTimeout(() => process.exit(0), 20000);\n`);
    writeFileSync(fakePath,
      `const { spawn } = require('node:child_process');\n`
      + `const fs = require('node:fs');\n`
      + `spawn('node ' + ${JSON.stringify(JSON.stringify(grandchildPath))}, { shell: true });\n`
      + `setTimeout(() => fs.writeFileSync(${JSON.stringify(pidsPath)}, JSON.stringify({ claude: process.pid })), 100);\n`
      + `setInterval(() => {}, 1000);\n`
      + `setTimeout(() => process.exit(0), 20000);\n`);
    writeFileSync(join(fakeDir, 'claude.cmd'), `@echo off\r\nnode "%~dp0fake.js"\r\n`);
    const robocopy = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Robocopy.exe');
    if (!existsSync(robocopy)) {
      rmQuiet(fakeDir); rmQuiet(cellDir);
      return; // skip: no Robocopy to shim from (should not happen on any real Windows)
    }
    copyFileSync(robocopy, shimPath);
    // PRECONDITION: the planted shim must fail with kill-like args — same
    // check as the test above, so a pass here can only mean the REAL system
    // taskkill ran, never the planted one succeeding by coincidence.
    const pre = spawnSync(shimPath, ['/PID', '999999', '/T', '/F'], { encoding: 'utf8' });
    assert.notEqual(pre.status, 0,
      `shim ${robocopy} exited ${pre.status} with kill-like args — it cannot prove the real binary was used instead; pick another System32 exe`);
    const savedPath = process.env.PATH;
    const savedNoCwdSearch = process.env.NoDefaultCurrentDirectoryInExePath;
    delete process.env.NoDefaultCurrentDirectoryInExePath; // default Windows: cwd IS searched
    process.env.PATH = fakeDir + delimiter + savedPath;
    let pids = null;
    try {
      const r = claude.call({
        cwd: cellDir, addDir: cellDir, agentsRootAbs: cellDir,
        model: 'm', effort: 'low', systemPrompt: 's', message: 'hi',
        backendOpts: { timeout: '1s' },
      });
      assert.equal(r.isError, true);
      // A CONFIRMED kill — never the planted shim's UNCONFIRMED outcome.
      // (A confirmed kill's descriptive text lives only on the worker's
      // stderr, which this outer "ran and then died" template does not
      // surface — orphanPossible is the reliable, structured signal; the
      // pid-liveness proof below is the independent, stronger one.)
      assert.equal(r.orphanPossible, false);
      assert.ok(!r.launchFailed, 'a timeout kill RAN — launchFailed must NOT be set');
      assert.doesNotMatch(String(r.result), /UNCONFIRMED/);

      // Independent, stronger proof: the real detached grandchild — which
      // ONLY a genuine tree kill can reach — is actually dead. The planted
      // shim (robocopy) performs no such kill; if it had run instead, this
      // descendant would still be alive (it self-exits only after 20s).
      for (let i = 0; i < 30 && !pids; i++) {
        try { pids = JSON.parse(readFileSync(pidsPath, 'utf8')); } catch { /* not written yet */ }
        if (!pids) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
      assert.ok(pids && pids.claude, 'fake claude process never recorded its own pid');
      let gone = false;
      let lastProbe = 'alive';
      for (let i = 0; i < 30; i++) {
        try { process.kill(pids.claude, 0); lastProbe = 'alive'; }
        catch (e) { lastProbe = e.code; if (e.code === 'ESRCH') { gone = true; break; } }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
      assert.ok(gone, `fake claude pid ${pids.claude} is still ${lastProbe} — the planted shim was used instead of the real system taskkill`);
      pids.claude = 0; // confirmed dead: the PID may be reused, never signal it again
    } finally {
      process.env.PATH = savedPath;
      if (savedNoCwdSearch === undefined) delete process.env.NoDefaultCurrentDirectoryInExePath;
      else process.env.NoDefaultCurrentDirectoryInExePath = savedNoCwdSearch;
      try {
        if (pids && pids.claude) {
          spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(pids.claude), '/T', '/F'], { stdio: 'ignore' });
        }
      } catch { /* best-effort safety net — should already be dead */ }
      rmQuiet(fakeDir);
      rmQuiet(cellDir);
    }
  });

  it('startup TOCTOU, round 16b: terminate() is asynchronous — a worker whose first heartbeat lands only DURING termination gets no clean pre-call failure', () => {
    // Real Worker#terminate() returns a Promise and stops the thread some
    // time AFTER the call returns; a starved worker can execute its first
    // statements (heartbeat write, then spawn) inside that window. Round
    // 16a's double modeled terminate() as a SYNCHRONOUS fake that wrote the
    // heartbeat as a side effect of being called — so the fix-under-test's
    // synchronous post-terminate re-read could always see it, and the race
    // the test claimed to close was never exercised. This double returns
    // immediately and lands the heartbeat on a timer — strictly after
    // runViaWorker has returned, i.e. invisible to any synchronous re-read.
    // The engine must still not report a clean pre-call failure: "no
    // heartbeat YET" is not "never started".
    class AsyncTerminatingWorker {
      constructor(src, opts) { this.sab = opts.workerData.sab; }
      terminate() {
        setTimeout(() => { Atomics.store(this.sab, 1, (Date.now() / 1000) | 0); }, 25);
        return Promise.resolve();
      }
    }
    let res;
    let threw = null;
    try {
      res = claude.runViaWorkerForTests(
        'noop', { cwd: '.', input: '', timeout: 1000, maxBuffer: 1024 },
        { WorkerCtor: AsyncTerminatingWorker, startupDeadlineMs: 300, heartbeatStallMs: 60000 },
      );
    } catch (e) { threw = e; }
    assert.equal(threw, null, `must not book a clean pre-call failure; threw: ${threw && threw.message}`);
    assert.equal(res.orphanPossible, true);
    assert.equal(res.error.code, 'EWORKERLOST');
    assert.equal(res.signal, 'SIGTERM');
    assert.equal(res.status, null);
    assert.match(res.stderr, /may still be running/);
  });

  it('a heartbeat frozen ~1.7s that then resumes with a normal result completes normally (wall-clock silence alone is not a stall)', () => {
    // The round-16 stall clock counts quiet loop iterations, not wall-clock
    // deltas, so silence spanning a suspended interval (system sleep) with a
    // wall delta LONGER than heartbeatStallMs must not fire the watchdog as
    // long as the worker resumes within the quiet-iteration budget. Under
    // the pre-16 wall-clock check this exact worker (fresh heartbeat only
    // after 1.7s of silence against a 1.2s stall threshold) was terminated
    // at the ~1.5s sample and reported orphanPossible.
    const freezeResumeSrc = [
      "const { workerData } = require('node:worker_threads');",
      "const { writeFileSync } = require('node:fs');",
      "Atomics.store(workerData.sab, 1, (Date.now() / 1000) | 0);",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1700);",
      "Atomics.store(workerData.sab, 1, (Date.now() / 1000) | 0);",
      "writeFileSync(workerData.outPath, JSON.stringify({ status: 0, signal: null, stdout: 'ok', stderr: '', error: null }));",
      "Atomics.store(workerData.sab, 0, 1);",
      "Atomics.notify(workerData.sab, 0, 2147483647);",
    ].join('\n');
    const res = claude.runViaWorkerForTests(
      'noop', { cwd: '.', input: '', timeout: 10000, maxBuffer: 1024 },
      { workerSrc: freezeResumeSrc, heartbeatStallMs: 1200, startupDeadlineMs: 60000 },
    );
    assert.equal(res.orphanPossible, undefined);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'ok');
    assert.equal(res.error, undefined);
  });
});
