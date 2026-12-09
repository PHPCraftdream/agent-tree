// Round-19 review P2-2: the hardcoded `C:/Windows/System32/taskkill.exe`
// literal used to be the ONLY source for resolving taskkill.exe — a Windows
// install on any other drive silently resolved to nothing, and every timeout
// degraded to the direct-child SIGKILL fallback with the kill left
// UNCONFIRMED (a supported configuration turned into a permanent refusal).
// Round 19 makes resolution two-tier: PRIMARY is the OS-loader-derived system
// directory — process.report.getReport().sharedObjects records the absolute
// paths of the modules the loader ACTUALLY loaded for this process,
// kernel32.dll among them, and the directory it was loaded from IS the real
// system directory, correct on any drive letter (memoized per process in
// __sysDir) — with the hardcoded literal demoted to LAST RESORT.
//
// Why the proof is "break the literal, keep the kill confirmed": replacing
// the literal with a nonexistent drive (Q:/Windows/System32/taskkill.exe)
// removes the last-resort branch from the equation entirely — if the kill
// still reads CONFIRMED against a REAL process tree, only the loader-derived
// primary can have produced it.
//
// Env-free property: neither tier consults SystemRoot/windir/PATH/cwd — all
// of those are set by whatever process launches the engine and were the
// round-17/18 holes; the primary reads the OS loader's own record only.
//
// No-external-helper property: the whole resolution ships zero external-tool
// dependencies beyond taskkill.exe/git/claude themselves — the primary source
// is a Node built-in (process.report) over the loader table, the last resort
// is a string literal; no helper script hosts, no WMI, no deprecated binaries.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSandbox, runEngine } from '../../helpers/backend-harness.js';
import { trackPid, probePid, stopTrackedPid } from '../../helpers/process-cleanup.js';
import { WORKER_SRC } from '../../../../skills/agent-new/assets/backends/shared/worker-src.js';

const claude = await import(new URL('../../../../skills/agent-new/assets/backends/claude.js', import.meta.url));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// Windows rmSync can transiently EPERM/ENOTEMPTY while a just-killed child
// still holds a cwd/dir handle — retries must not fail the test (same posture
// as the kill-confirmation suite's cleanup helper).
async function rmWithRetries(dir) {
  for (let i = 0; i < 20; i++) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch {
      if (i === 19) throw new Error('rmSync kept failing for ' + dir);
      await sleep(500);
    }
  }
}

async function waitForPidfile(pidfile) {
  let pid = null;
  for (let i = 0; i < 100 && !pid; i++) {
    try { pid = Number(readFileSync(pidfile, 'utf8').trim()); } catch { /* not written yet */ }
    if (!pid) await sleep(100);
  }
  return pid;
}

async function waitForDeath(ref) {
  let gone = false;
  let lastProbe = 'alive';
  for (let i = 0; i < 200 && !gone; i++) {
    ({ lastProbe } = probePid(ref));
    if (lastProbe === 'ESRCH') gone = true;
    if (!gone) await sleep(100);
  }
  return { gone, lastProbe };
}

describe('agent-tree round 19 P2-2: loader-derived system directory resolves taskkill without the hardcoded literal', { timeout: 900000 }, () => {
  it('claude worker: with the last-resort literal sabotaged to a nonexistent drive, a real timeout tree-kill is still CONFIRMED (loader-derived resolution)', async () => {
    const prod = WORKER_SRC;
    // The shipped worker must carry the loader branch and exactly one
    // last-resort literal — the anchor this sabotage keys on.
    assert.ok(prod.includes('function resolveSystemDir() {'),
      'WORKER_SRC must include the loader-derived resolveSystemDir()');
    assert.equal(prod.split("C:/Windows/System32/taskkill.exe").length - 1, 1,
      'expected exactly one occurrence of the hardcoded literal in the prod worker source');
    const literal = "const p = 'C:/Windows/System32/taskkill.exe';";
    const sabotagedLiteral = "const p = 'Q:/Windows/System32/taskkill.exe';";
    const patched = prod.replace(literal, sabotagedLiteral);
    assert.notEqual(patched, prod, 'the literal sabotage must actually change the source');
    assert.ok(patched.includes("'Q:/Windows/System32/taskkill.exe'"),
      'patched source must contain the sabotaged literal');
    assert.ok(patched.includes('function resolveSystemDir() {'),
      'the loader branch must survive the sabotage — that is the whole point');

    // Real child + real grandchild, mirroring the timeout-kill harness: the
    // child writes its pid, detaches a long-lived grandchild that writes its
    // OWN pid, then both sleep far past the timeout we impose below.
    const workdir = mkdtempSync(join(tmpdir(), 'sysdir-resolution-'));
    let childPid = null;
    let grandchildPid = null;
    let childRef = null;
    let grandchildRef = null;
    const childPidfile = join(workdir, 'child-pid.txt');
    const grandchildPidfile = join(workdir, 'grandchild-pid.txt');
    try {
      const childPath = join(workdir, 'child.js');
      const grandchildPath = join(workdir, 'grandchild.js');
      writeFileSync(grandchildPath,
        `require('node:fs').writeFileSync(process.argv[2], String(process.pid));\n` +
        `setTimeout(() => {}, 60000);\n`);
      const fw = (p) => JSON.stringify(String(p).replace(/\\/g, '/'));
      writeFileSync(childPath,
        `const { spawn } = require('node:child_process');\n` +
        `const fs = require('node:fs');\n` +
        `fs.writeFileSync(process.argv[2], String(process.pid));\n` +
        `spawn(${fw(process.execPath)}, [${fw(grandchildPath)}, ${fw(grandchildPidfile)}]);\n` +
        `setTimeout(() => {}, 60000);\n`);
      const cmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(childPath)} ${JSON.stringify(childPidfile)}`;

      const res = claude.runViaWorkerForTests(
        cmd,
        { cwd: workdir, input: '', timeout: 2500, maxBuffer: 1024 * 1024 },
        { workerSrc: patched },
      );
      childPid = await waitForPidfile(childPidfile);
      childRef = trackPid(childPid);
      grandchildPid = await waitForPidfile(grandchildPidfile);
      grandchildRef = trackPid(grandchildPid);
      assert.ok(childPid, 'child never wrote its pid — the harness did not engage');
      assert.ok(grandchildPid, 'grandchild never wrote its pid — the harness did not engage');

      assert.equal(res.error && res.error.code, 'ETIMEDOUT',
        'the kill must be a genuine timeout kill, not an early exit');
      assert.equal(res.killConfirmed, true,
        'with the last-resort literal sabotaged to a nonexistent drive, only the '
        + 'loader-derived resolution can confirm a real tree kill — got stderr: '
        + String(res.stderr));

      const death = await waitForDeath(childRef);
      assert.ok(death.gone, `child pid ${childPid} is still ${death.lastProbe} after a CONFIRMED kill`);
      childPid = null;
    } finally {
      // Each one-shot capture is independent; cleared refs must never be re-adopted.
      if (!childRef) {
        try { childRef = trackPid(Number(readFileSync(childPidfile, 'utf8').trim())); } catch { /* no child pid */ }
      }
      if (!grandchildRef) {
        try { grandchildRef = trackPid(Number(readFileSync(grandchildPidfile, 'utf8').trim())); } catch { /* no grandchild pid */ }
      }
      const stopped = await Promise.allSettled([childRef, grandchildRef].map((ref) => stopTrackedPid(ref)));
      const failed = stopped.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
      await rmWithRetries(workdir);
    }
  });

  it('git supervisor: with the last-resort literal sabotaged, the slow filter still dies and the kill reads CONFIRMED (loader-derived resolution)', { skip: process.platform !== 'win32' }, async () => {
    const sb = makeSandbox({ gitRepo: true });
    let filterPid = null;
    let filterRef = null;
    const pidfile = join(sb.dir, 'filter-pid.txt');
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);

      // LOCAL text patch of THIS SANDBOX's own copy of the git module
      // (lib/foundation/git/runner.js): sabotage ONLY the last-resort literal
      // to a nonexistent drive; deliberately do NOT touch
      // `const sysDir = resolveSystemDir();` — the loader branch stays live.
      // skills/agent-new/assets is never touched; no production caller can
      // reach this.
      const gitJsPath = join(sb.dir, 'assets', 'lib', 'foundation', 'git', 'runner.js');
      const src = readFileSync(gitJsPath, 'utf8').replace(/\r\n/g, '\n');
      const literal = "const p = 'C:/Windows/System32/taskkill.exe';";
      assert.equal(src.split(literal).length - 1, 1,
        'expected exactly one hardcoded-literal occurrence in sandboxed git.js');
      assert.ok(src.includes('const sysDir = resolveSystemDir();'),
        "sandboxed git.js must carry the loader branch's `const sysDir = resolveSystemDir();`");
      assert.ok(src.includes('function resolveSystemDir() {'),
        'sandboxed git.js must still include the loader-derived resolveSystemDir()');
      writeFileSync(gitJsPath, src.replace(literal, "const p = 'Q:/Windows/System32/taskkill.exe';"));

      // Arm the slow filter exactly like lib-git.kill-confirmation's bug 1 test.
      const cell = join(sb.agentsRoot, 'a');
      writeFileSync(join(cell, '.gitattributes'), '* filter=slow\n');
      const env = {
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'filter.slow.clean',
        GIT_CONFIG_VALUE_0: "node -e \"const fs=require('fs');fs.writeFileSync(process.env.PIDFILE,String(process.pid));setTimeout(function(){},90000)\"",
        GIT_CONFIG_KEY_1: 'filter.slow.required',
        GIT_CONFIG_VALUE_1: 'true',
        AT_GIT_TIMEOUT_MS: '20000',
        PIDFILE: pidfile,
      };
      const send = runEngine(sb.dir, ['send', 'a', 'hello'], { stdin: 'body', env });
      // Pid first, every assertion second — see the same note in
      // lib-git.kill-confirmation.test.js: otherwise a failing assertion
      // leaves the 90s filter alive and cleanup's failure masks the real
      // error.
      filterPid = await waitForPidfile(pidfile);
      filterRef = trackPid(filterPid);
      assert.equal(send.status, 0, send.stderr);
      assert.ok(filterPid, 'filter never wrote its pid — the slow-filter setup did not engage');

      assert.match(plain(send.stderr), /killed the whole process tree/);
      assert.doesNotMatch(plain(send.stderr), /kill UNCONFIRMED/);
      assert.doesNotMatch(plain(send.stderr), /git-suspected-orphan/);

      const death = await waitForDeath(filterRef);
      assert.ok(death.gone,
        `filter descendant pid ${filterPid} is still ${death.lastProbe} — with the literal sabotaged to Q:, only the loader-derived taskkill could have killed it, and apparently did not`);
      filterPid = null; // confirmed dead: never taskkill this pid again, Windows reuses pids fast
    } finally {
      if (!filterRef) {
        try { filterRef = trackPid(Number(readFileSync(pidfile, 'utf8').trim())); } catch { /* no fixture pid */ }
      }
      await stopTrackedPid(filterRef);
      for (let i = 0; i < 20; i++) {
        try { sb.cleanup(); break; } catch {
          if (i === 19) throw new Error('sandbox cleanup kept failing');
          await sleep(500);
        }
      }
    }
  });
});
