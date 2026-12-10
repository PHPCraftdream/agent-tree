// Runtime tests for skills/agent-new/assets/lib/foundation/git.js's
// kill-confirmation machinery — findings living in the same
// gitCell()/GIT_SUPERVISOR_SRC pipeline (embedded supervisor source in
// lib/foundation/git/runner.js):
//
// 1. `taskkill` used to be spawned by its BARE name inside the embedded
//    supervisor script, resolved via PATH/cwd — cwd is the CELL directory,
//    which the agent itself can write to. A trivial no-op shim named
//    taskkill.exe planted there (or earlier on PATH) could win that search
//    and fake a confirmed kill while the real process tree kept running.
//    The fix resolves an ABSOLUTE path and never consults PATH/cwd. Proven
//    below (test "bug 1") WITHOUT needing a genuine always-exit-0 native
//    .exe (awkward to construct portably): the SAME robocopy-based shim used
//    elsewhere in this suite (proven nonzero for kill-like args) is planted
//    first on PATH; if the fix regressed back to a bare 'taskkill' spawn,
//    that shim would be picked up, fail, and the real filter descendant
//    would SURVIVE with an UNCONFIRMED report — the exact opposite of every
//    assertion below.
// 2. readGitSupervisorResult can report killConfirmed:false (the tree-kill
//    was lost, unconfirmed, or the supervisor died unreported), and nothing
//    downstream used to respect that: gitCellChecked only logged it,
//    initCellGit/commitCell kept running config/add/diff/commit right next
//    to a process that might still be alive, and the cell mutex released as
//    if nothing had happened. The fix marks the cell durably
//    git-suspected-orphan (a sidecar beside passport.json, mirroring
//    locks-core.js's markLockSuspectedOrphan shape) and refuses every
//    subsequent git-pipeline entry point until it is cleared. Proven below
//    (test "bug 2") via a TEST-ONLY patched copy of the git module's own
//    resolver (see patchGitJsResolveTaskkillPath below): a taskkill stand-in
//    that does NOT kill anything and returns nonzero.
// 3. The resolver used to trust the CALLING process's own environment — an
//    AT_TASKKILL_OVERRIDE_PATH env var read unconditionally, plus a
//    %SystemRoot%/%windir%-derived absolute path — and whatever launches the
//    engine could set either to redirect resolution at an arbitrary no-op
//    executable that exits status 0. Reproduced with a genuine,
//    always-present System32 binary (rundll32.exe) that exits 0 for
//    kill-like args without killing anything. Fixed by (a) hardcoding the
//    resolved path (no env var read at all — the AT_TASKKILL_OVERRIDE_PATH
//    seam is REMOVED, not just unused) and (b) independently re-verifying
//    the target pid is actually gone (confirmTreeGone) before ever trusting
//    a 0 exit status. Proven below (test "bug 3") with the exact rundll32.exe
//    reproduction: killConfirmed must stay false even though the stand-in
//    exits 0.
// 4. markCellGitOrphanSuspected() used to catch its own write failure, log,
//    and return — with no way for a caller to learn the marker did not
//    actually land, silently fail-open for the NEXT attempt on that cell.
//    Fixed with a checkable verdict plus a durable fallback sidecar in a
//    different failure domain (system tmpdir). Proven below (test "bug 4")
//    by forcing the PRIMARY marker write to fail (pre-creating its path as a
//    directory — a portable, deterministic way to make writeJsonAtomic's
//    rename fail with EPERM on Windows) at the same time as an unconfirmed
//    kill, then showing a SECOND git pipeline attempt on the same cell is
//    still refused via the fallback.
//
// Test-only injection mechanism (replaces the removed AT_TASKKILL_OVERRIDE_PATH
// env seam): makeSandbox({ gitRepo: true }) already copies the whole assets/ tree (including
// lib/foundation/git/runner.js) into a throwaway sandbox directory per test,
// and the engine subprocess always reads ITS OWN sandboxed copy from disk.
// patchGitJsResolveTaskkillPath() does a targeted text replacement of the
// hardcoded resolveTaskkillPath() literal in THAT SANDBOX'S OWN COPY only —
// skills/agent-new/assets (what `cah install` ships) is never touched, and no
// caller of the real, installed engine has any way to trigger this
// substitution: it requires rewriting a file on disk before the engine
// subprocess is even spawned, which only this test's own setup code does.
// This is a genuine TEST-ONLY COPY of the supervisor source, not a
// generically-reachable runtime env var.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, unlinkSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { makeSandbox, readStubCalls, runEngine } from '../../helpers/backend-harness.js';
import { trackPid, probePid, stopTrackedPid } from '../../helpers/process-cleanup.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// rmSync can transiently EPERM/ENOTEMPTY on Windows while a just-killed git
// child (its filter sh grandchild) still holds a cwd handle — same posture
// as p3-polish.test.js's identical helper.
async function cleanup(sb) {
  for (let i = 0; i < 20; i++) {
    try { sb.cleanup(); return; } catch {
      if (i === 19) throw new Error('sandbox cleanup kept failing');
      await sleep(500);
    }
  }
}

function gitLog(sb, address) {
  const r = spawnSync('git', ['-C', join(sb.agentsRoot, address), 'log', '--oneline'], {
    encoding: 'utf8', windowsHide: true,
  });
  return r.status === 0 ? r.stdout : '';
}

function armSlowFilter(sb, address, pidfile) {
  mkdirSync(join(sb.agentsRoot, address), { recursive: true });
  writeFileSync(join(sb.agentsRoot, address, '.gitattributes'), '* filter=slow\n');
  return {
    PIDFILE: pidfile,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'filter.slow.clean',
    // 90s, not 20s: with AT_GIT_TIMEOUT_MS bumped for contention headroom,
    // a test's total wall time can approach the low tens of seconds even on
    // a clean pass — a 20s filter sleep left too little margin (reproduced:
    // a slow run legitimately outlived the filter, which then exited ON ITS
    // OWN before the "still alive" check ran, failing a test that should
    // have passed). 90s decouples "how long we wait to detect a hang" from
    // "how long the artificial hang lasts".
    GIT_CONFIG_VALUE_0: "node -e \"const fs=require('fs');fs.writeFileSync(process.env.PIDFILE,String(process.pid));setTimeout(function(){},90000)\"",
    GIT_CONFIG_KEY_1: 'filter.slow.required',
    GIT_CONFIG_VALUE_1: 'true',
  };
}

async function waitForPidfile(pidfile) {
  let pid = null;
  for (let i = 0; i < 50 && !pid; i++) {
    try { pid = Number(readFileSync(pidfile, 'utf8').trim()); } catch { /* not scheduled yet */ }
    if (!pid) await sleep(100);
  }
  return pid;
}

async function waitForDeath(ref) {
  let gone = false;
  let lastProbe = 'alive';
  for (let i = 0; i < 50 && !gone; i++) {
    ({ lastProbe } = probePid(ref));
    if (lastProbe === 'ESRCH') gone = true;
    if (!gone) await sleep(100);
  }
  return { gone, lastProbe };
}

// Test-only injection: rewrite the SANDBOXED copy of the git module's
// resolveTaskkillPath() hardcoded literal to point at an arbitrary absolute
// path instead — see the file header for why this is not equally reachable
// by a production caller of the real, shipped engine.
// The resolver gained a loader-derived PRIMARY branch (`resolveSystemDir()`,
// then `%sysDir%/taskkill.exe` verified to exist) ahead of the last-resort
// hardcoded literal. Bugs 2 and 3 need the STAND-IN to win —
// rundll32.exe/Robocopy.exe live in System32, so the loader branch would find
// the REAL taskkill.exe and resolve to it regardless of the patched literal.
// So by default the seam ALSO disables the loader branch (rewriting
// `const sysDir = resolveSystemDir();` to `const sysDir = null;`), keeping
// the literal as the only effective source. Bug 1's test relies on the real
// loader/resolution, but does not call this seam at all.
function patchGitJsResolveTaskkillPath(sb, absolutePath, { disableLoaderResolution = true } = {}) {
  const gitJsPath = join(sb.dir, 'assets', 'lib', 'foundation', 'git', 'runner.js');
  const src = readFileSync(gitJsPath, 'utf8');
  const marker = "const p = 'C:/Windows/System32/taskkill.exe';";
  assert.ok(src.includes(marker), 'resolveTaskkillPath\'s hardcoded literal marker not found in sandboxed git.js — did the resolver source change?');
  // This whole line is itself a double-quoted JS string literal one level up
  // (an element of runner.js's own GIT_SUPERVISOR_SRC array) — the replacement
  // must stay a single-quoted inner literal (matching the original), NOT
  // JSON.stringify's double-quoted form, or the embedded `"` would terminate
  // that outer string early and break the module's own syntax.
  const forwardSlashed = String(absolutePath).replace(/\\/g, '/');
  assert.ok(!forwardSlashed.includes("'"), `test-only injected path must not contain a single quote: ${forwardSlashed}`);
  let out = src.replace(marker, `const p = '${forwardSlashed}';`);
  if (disableLoaderResolution) {
    const loaderLine = 'const sysDir = resolveSystemDir();';
    assert.equal(out.split(loaderLine).length - 1, 1,
      "expected resolveTaskkillPath's loader branch line exactly once in sandboxed git.js — did the resolver source change?");
    out = out.replace(loaderLine, 'const sysDir = null; // test-only: loader resolution disabled for this run');
  }
  writeFileSync(gitJsPath, out);
}

describe('agent-tree lib/git.js: taskkill resolution + kill-confirmation pipeline', { timeout: 900000 }, () => {
  it('bug 1 (P1): a no-op taskkill.exe planted on PATH is never invoked — the real system binary is resolved and genuinely kills the hung filter', { skip: process.platform !== 'win32' }, async () => {
    const sb = makeSandbox({ gitRepo: true });
    let filterPid = null;
    let filterRef = null;
    const pidfile = join(sb.dir, 'filter-pid.txt');
    let shimDir = null;
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);

      const robocopy = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Robocopy.exe');
      if (!existsSync(robocopy)) { await cleanup(sb); return; } // skip: no Robocopy to shim from
      shimDir = mkdtempSync(join(tmpdir(), 'fake-taskkill-path-'));
      const shimPath = join(shimDir, 'taskkill.exe');
      copyFileSync(robocopy, shimPath);
      // PRECONDITION: the planted shim must fail with kill-like args — a
      // pass below can then only mean the REAL system taskkill ran.
      const pre = spawnSync(shimPath, ['/PID', '999999', '/T', '/F'], { encoding: 'utf8' });
      assert.notEqual(pre.status, 0,
        `shim ${robocopy} exited ${pre.status} with kill-like args — it cannot prove the real binary was used instead; pick another System32 exe`);

      const env = {
        PATH: shimDir + delimiter + process.env.PATH,
        AT_GIT_TIMEOUT_MS: '20000',
        ...armSlowFilter(sb, 'a', pidfile),
      };
      const send = runEngine(sb.dir, ['send', 'a', 'hello'], { stdin: 'body', env });
      // Read the pid BEFORE any assertion, including the status one: the
      // pidfile is written by the time send returns, and a failing assertion
      // otherwise leaves filterPid null, so the finally can't kill the 90s
      // filter and cleanup's retries fail — masking the real assertion error
      // with 'sandbox cleanup kept failing'.
      filterPid = await waitForPidfile(pidfile);
      filterRef = trackPid(filterPid);
      assert.equal(send.status, 0, send.stderr);
      assert.ok(filterPid, 'filter never wrote its pid — the slow-filter setup did not engage');

      // CONFIRMED, not the planted shim's UNCONFIRMED outcome.
      assert.match(plain(send.stderr), /killed the whole process tree/);
      assert.doesNotMatch(plain(send.stderr), /kill UNCONFIRMED/);
      assert.doesNotMatch(plain(send.stderr), /git-suspected-orphan/);

      const { gone, lastProbe } = await waitForDeath(filterRef);
      assert.ok(gone, `filter descendant pid ${filterPid} is still ${lastProbe} — the planted shim was used instead of the real system taskkill`);
      filterPid = null; // confirmed dead: never taskkill this pid again, Windows reuses pids fast
    } finally {
      if (!filterRef) {
        try { filterRef = trackPid(Number(readFileSync(pidfile, 'utf8').trim())); } catch { /* no fixture pid */ }
      }
      await stopTrackedPid(filterRef);
      if (shimDir) rmSync(shimDir, { recursive: true, force: true });
      await cleanup(sb);
    }
  });

  it('bug 2 (P1): an unconfirmed tree-kill flags the cell git-suspected-orphan, halts the pipeline immediately, and blocks the next attempt', { skip: process.platform !== 'win32' }, async () => {
    const sb = makeSandbox({ gitRepo: true });
    let filterPid = null;
    let filterRef = null;
    const pidfile = join(sb.dir, 'filter-pid.txt');
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);

      const robocopy = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'Robocopy.exe');
      if (!existsSync(robocopy)) { await cleanup(sb); return; } // skip: no Robocopy to shim from
      const shimPath = join(sb.dir, 'fake-taskkill.exe');
      copyFileSync(robocopy, shimPath);
      const pre = spawnSync(shimPath, ['/PID', '999999', '/T', '/F'], { encoding: 'utf8' });
      assert.notEqual(pre.status, 0,
        `shim ${robocopy} exited ${pre.status} with kill-like args — it cannot simulate a FAILED taskkill; pick another System32 exe`);
      // Test-only injection: patch THIS SANDBOX's own copy of the git module
      // so resolveTaskkillPath() returns the stand-in above — see
      // patchGitJsResolveTaskkillPath's doc for why this replaces the
      // removed AT_TASKKILL_OVERRIDE_PATH env seam safely.
      patchGitJsResolveTaskkillPath(sb, shimPath);

      const env = {
        AT_GIT_TIMEOUT_MS: '20000',
        ...armSlowFilter(sb, 'a', pidfile),
      };
      const before = gitLog(sb, 'a');

      const send1 = runEngine(sb.dir, ['send', 'a', 'hello'], { stdin: 'body', env });
      filterPid = await waitForPidfile(pidfile);
      filterRef = trackPid(filterPid);
      // The turn's answer must still reach its caller even though bookkeeping refused.
      assert.equal(send1.status, 0, send1.stderr);
      assert.match(plain(send1.stderr), /could NOT be confirmed/);
      assert.match(plain(send1.stderr), /git-suspected-orphan/);
      assert.doesNotMatch(plain(send1.stderr), /killed the whole process tree/);

      // (a) durable, cell-scoped fail-closed marker exists beside the passport.
      const markerPath = join(sb.dir, '.agents', '_meta', 'a', '.git-suspected-orphan');
      assert.ok(existsSync(markerPath), `expected the git-suspected-orphan marker at ${markerPath}`);

      // No new commit actually landed for the blocked turn (diff/commit
      // never ran after the unconfirmed add).
      assert.equal(gitLog(sb, 'a'), before, 'no new commit should have landed after an unconfirmed kill');

      assert.ok(filterPid, 'filter never wrote its pid — the slow-filter setup did not engage');
      // The real filter process is genuinely still alive — the stand-in
      // performed no kill at all (this is the actual danger bug 2 guards
      // against: a live process next to fresh git commands).
      if (!probePid(filterRef).alive) assert.fail(`filter pid ${filterPid} should still be alive — the taskkill stand-in must not have killed it`);

      // (b) a LATER attempt on this cell is refused at PRE-CALL admission
      // (the marker gates the WRITER — wake()'s admission region — not just
      // the next git command), so exit is the typed refusal code 4 and no
      // backend call may start; no git command is attempted either (fast:
      // the slow filter is still armed and would otherwise hang ~30s),
      // regardless of taskkill's own behavior this time (no injection
      // needed: the durable marker alone must gate it).
      const startsBefore = readStubCalls(sb.dir).filter((c) => c.ev === 'start').length;
      const t0 = Date.now();
      const send2 = runEngine(sb.dir, ['send', 'a', 'again'], { stdin: 'body2' });
      const dt = Date.now() - t0;
      assert.equal(send2.status, 4, send2.stderr);
      assert.match(plain(send2.stderr), /git-suspected-orphan/);
      assert.match(plain(send2.stderr), /Refused/);
      assert.equal(readStubCalls(sb.dir).filter((c) => c.ev === 'start').length, startsBefore,
        'a backend call MUST NOT have started for a turn refused at admission');
      assert.ok(dt < 10000, `blocked send took ${dt}ms — a real git command must not have been attempted`);
      assert.equal(gitLog(sb, 'a'), before, 'still no new commit after the blocked second attempt');
    } finally {
      if (!filterRef) {
        try { filterRef = trackPid(Number(readFileSync(pidfile, 'utf8').trim())); } catch { /* no fixture pid */ }
      }
      await stopTrackedPid(filterRef);
      await cleanup(sb);
    }
  });

  it('bug 3 (P1, round 18): a no-op absolute executable that exits status 0 (rundll32.exe) is never trusted as a confirmed kill — the result is independently re-verified, not taken on the resolved binary\'s exit status alone', { skip: process.platform !== 'win32' }, async () => {
    const sb = makeSandbox({ gitRepo: true });
    let filterPid = null;
    let filterRef = null;
    const pidfile = join(sb.dir, 'filter-pid.txt');
    try {
      assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'r'], { stdin: '' }).status, 0);

      const rundll32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'rundll32.exe');
      if (!existsSync(rundll32)) { await cleanup(sb); return; } // skip: no rundll32 to use as the no-op stand-in
      // PRECONDITION (matches the round-18 review's own reproduction): a
      // genuine, always-present System32 binary that exits status 0 for
      // these exact kill-like args WITHOUT killing anything — proves the
      // attack surface was real, not hypothetical.
      const pre = spawnSync(rundll32, ['/PID', '999999', '/T', '/F'], { encoding: 'utf8' });
      assert.equal(pre.status, 0,
        `${rundll32} exited ${pre.status} with kill-like args — expected 0 (a genuine no-op success) for this to be a meaningful stand-in; pick another always-present System32 exe`);

      // Test-only injection: patch THIS SANDBOX's own copy of the git module
      // so resolveTaskkillPath() returns rundll32.exe instead of the real
      // taskkill.exe. This is what replaces the removed
      // AT_TASKKILL_OVERRIDE_PATH env seam — see the file header.
      patchGitJsResolveTaskkillPath(sb, rundll32);

      const env = {
        AT_GIT_TIMEOUT_MS: '20000',
        ...armSlowFilter(sb, 'a', pidfile),
      };
      const before = gitLog(sb, 'a');

      const send1 = runEngine(sb.dir, ['send', 'a', 'hello'], { stdin: 'body', env });
      filterPid = await waitForPidfile(pidfile);
      filterRef = trackPid(filterPid);
      assert.equal(send1.status, 0, send1.stderr);
      // Before the fix, a bare `tk.status === 0` was ENOUGH to set
      // killConfirmed:true. confirmTreeGone's independent liveness check
      // must catch that the target is still alive and keep this UNCONFIRMED.
      assert.match(plain(send1.stderr), /could NOT be confirmed/);
      assert.match(plain(send1.stderr), /git-suspected-orphan/);
      assert.doesNotMatch(plain(send1.stderr), /killed the whole process tree/);

      const markerPath = join(sb.dir, '.agents', '_meta', 'a', '.git-suspected-orphan');
      assert.ok(existsSync(markerPath), `expected the git-suspected-orphan marker at ${markerPath}`);
      assert.equal(gitLog(sb, 'a'), before, 'no new commit should have landed after an unconfirmed kill');

      assert.ok(filterPid, 'filter never wrote its pid — the slow-filter setup did not engage');
      // The real filter process is genuinely still alive — rundll32
      // performed no kill at all, exactly the danger this fix closes.
      if (!probePid(filterRef).alive) assert.fail(`filter pid ${filterPid} should still be alive — the no-op stand-in must not have killed it`);
    } finally {
      if (!filterRef) {
        try { filterRef = trackPid(Number(readFileSync(pidfile, 'utf8').trim())); } catch { /* no fixture pid */ }
      }
      await stopTrackedPid(filterRef);
      await cleanup(sb);
    }
  });

});

// Finding 2: markCellGitOrphanSuspected() used to catch its own write
// failure, log, and return — with no checkable verdict, and nothing durable
// left behind for the NEXT attempt on that cell if the primary write
// genuinely failed. (… see above)
//
// The fallback sidecar's name is keyed by the first 32 hex of
// sha256(AGENTS_ROOT + '\0' + address), so it is project-scoped, and tests
// compute it via the exported cellGitOrphanFallbackPath() rather than
// hardcoding a global name. AGENTS_ROOT/META_ROOT (state.js) are plain
// module-level `const`s resolved from process.argv ONCE, the first time
// state.js is evaluated — reassigning process.argv before a LATER dynamic
// import of the same (ESM-cached) git.js/state.js module has NO effect on
// already-computed bindings (reproduced: a second per-test argv override was
// silently ignored, and metaDir() kept resolving into the FIRST test's
// already-deleted temp root). So process.argv is set, and git.js imported,
// exactly ONCE for this whole describe block (synchronously, at registration
// time, before either `it` runs) — both tests share one AGENTS_ROOT and use
// DIFFERENT addresses to stay isolated from each other. Each test FILE still
// runs in its own process under `node --test` (Node's default
// `--test-isolation=process`), so this process.argv override cannot leak
// into any OTHER test file.
const gitUnitTempRoot = mkdtempSync(join(tmpdir(), 'agent-tree-git-unit-'));
const gitUnitAgentsRoot = join(gitUnitTempRoot, '.agents');
process.argv = [process.execPath, 'git-unit-test.js', 'status', 'x', '--agents-root', gitUnitAgentsRoot];
const gitUnitModule = await import(new URL('../../../../skills/agent-new/assets/lib/foundation/git.js', import.meta.url));

describe('agent-tree lib/git.js: markCellGitOrphanSuspected durable fallback (round 18, Finding 2)', () => {
  after(() => {
    try { rmSync(gitUnitTempRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('a failed primary marker write falls back to a durable tmpdir sidecar, and refuseIfCellGitOrphanSuspected still blocks the next attempt', () => {
    const git = gitUnitModule;
    const address = 'a';
    const fallbackPath = git.cellGitOrphanFallbackPath(address);
    try { unlinkSync(fallbackPath); } catch { /* start clean */ }
    try {
      const metaA = join(gitUnitAgentsRoot, '_meta', address);
      mkdirSync(metaA, { recursive: true });
      const markerPath = join(metaA, '.git-suspected-orphan');
      assert.equal(markerPath, git.cellGitOrphanSuspectedPath(address), 'sanity: computed marker path must match the module\'s own');

      // Fault injection: pre-create the PRIMARY marker path AS A DIRECTORY.
      // writeJsonAtomic's rename(tmp, p) then fails with EPERM on Windows
      // when p already exists as a directory (verified) — a portable,
      // deterministic way to force the primary write to fail without any
      // ACL/chmod manipulation, and without touching any OTHER file in the
      // same directory (passport.json, locks/ are left completely alone).
      mkdirSync(markerPath, { recursive: true });

      const verdict = git.markCellGitOrphanSuspected(address, { step: 'unit-test', stderr: 'fault injection' });
      assert.equal(verdict.ok, true, 'expected the fallback write to succeed even though the primary failed');
      assert.equal(verdict.fallback, true);
      assert.equal(verdict.path, fallbackPath);

      assert.ok(existsSync(fallbackPath), `expected the durable fallback marker at ${fallbackPath}`);
      const body = JSON.parse(readFileSync(fallbackPath, 'utf8'));
      assert.equal(body.primaryWriteFailed, true);
      assert.equal(body.primaryPath, markerPath);
      // The fallback body must record project ownership, so the shared-
      // tempdir file can be proven to belong to THIS project+address.
      assert.equal(body.agentsRoot, gitUnitAgentsRoot);
      assert.equal(body.address, address);

      // cellGitOrphanSuspected must see the fallback even though the primary
      // path never received a real marker file (it is still a directory).
      assert.equal(git.cellGitOrphanSuspected(address), true);

      // The NEXT git pipeline attempt on this cell — gitCellChecked/
      // initCellGit/commitCell all call this exact guard first, before
      // touching anything else — must still refuse.
      assert.throws(
        () => git.refuseIfCellGitOrphanSuspected(address),
        (e) => e instanceof git.GitTreeKillUnconfirmedError && /git-suspected-orphan/.test(e.message),
      );

      // clearCellGitOrphanSuspected clears BOTH locations — the fallback
      // sidecar disappears (the primary directory, not a file this module
      // ever wrote, is left for a human to clean up by hand).
      git.clearCellGitOrphanSuspected(address);
      assert.equal(existsSync(fallbackPath), false);
    } finally {
      try { unlinkSync(fallbackPath); } catch { /* best effort */ }
    }
  });

  it('when BOTH the primary and fallback marker writes fail, markCellGitOrphanSuspected honestly reports failure instead of a false ok', () => {
    const git = gitUnitModule;
    const address = 'b'; // distinct from the test above — shares gitUnitAgentsRoot
    const fallbackPath = git.cellGitOrphanFallbackPath(address);
    try { rmSync(fallbackPath, { recursive: true, force: true }); } catch { /* start clean */ }
    try {
      const metaB = join(gitUnitAgentsRoot, '_meta', address);
      mkdirSync(metaB, { recursive: true });
      const markerPath = join(metaB, '.git-suspected-orphan');
      // Both the primary marker path AND the fallback sidecar path are
      // pre-occupied as directories — every write this function can attempt
      // must fail.
      mkdirSync(markerPath, { recursive: true });
      mkdirSync(fallbackPath, { recursive: true });

      const verdict = git.markCellGitOrphanSuspected(address, { step: 'unit-test', stderr: 'double fault injection' });
      assert.equal(verdict.ok, false, 'must not report ok when neither the primary nor the fallback write landed');
      assert.ok(verdict.error, 'must carry the fallback error for the caller to act on');
    } finally {
      try { rmSync(fallbackPath, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
});
