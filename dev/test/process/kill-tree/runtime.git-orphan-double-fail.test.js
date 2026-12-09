// Runtime regression test for the round-19 review's Finding 2 (double
// marker-write failure is fail-open for the NEXT process): when
// markCellGitOrphanSuspected returns { ok: false } (primary AND fallback
// both failed), haltIfKillUnconfirmed throws GitOrphanMarkerUnrecordedError,
// commitCell rethrows it, and postCallCellRetry (meta.js) wraps ANY
// non-MutexTimeoutError throw as a PostCallBookkeepingError whose `.cause` is
// the original error. Before the fix, wake() released the session lock
// BEFORE the commit section ran, so when this error propagated the process
// exited with exit 4 but NOTHING durable remained: the next process was
// admitted normally right beside a possibly-live orphan process. An
// exception in a dying process protects nobody after it.
//
// Fix under test: the session lock stays held through the whole git
// pipeline; on a git-pipeline failure the STILL-HELD lock is transitioned
// into the manual-recovery state via markLockSuspectedOrphan (the lock file
// is a known working durable-write path in the common case), then the error
// is rethrown so the current command still fails loudly.
//
// Fault injection: the SANDBOX'S OWN COPY of lib/foundation/git/orphan.js
// (skills/agent-new/assets is never touched) is text-patched so that BOTH
// marker writes throw — simulating EACCES in both failure domains WITHOUT
// creating any file or directory at either marker path — and so the
// unconfirmed-kill trigger fires on every consumed git command (a
// deterministic stand-in for a real unconfirmed tree-kill; no slow filter
// process is needed here). Nothing is created at either marker path, so the
// next process has no accidental gate — the ONLY fail-closed gate left
// behind must be the suspected-orphan-flagged session lock.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeSandbox, readStubCalls, runEngine } from '../../helpers/backend-harness.js';

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// AGENTS_ROOT (state.js) is resolved from process.argv ONCE at module
// evaluation — set the override ONCE at module scope, BEFORE the import
// (the established pattern of git-orphan-admission.test.js). ONE sandbox
// serves both the in-process git.js path helpers and the engine under
// test, so the marker-path assertions below genuinely observe the same
// tree the engine wrote to.
const sb = makeSandbox({ gitRepo: true });
process.argv = [process.execPath, 'git-orphan-double-fail.test.js', 'status', 'x', '--agents-root', sb.agentsRoot];
const git = await import(new URL('../../../../skills/agent-new/assets/lib/foundation/git.js', import.meta.url));
after(() => {
  try { sb.cleanup(); } catch { /* best effort — tmpdir anyway */ }
});

// Text-patch the SANDBOX copy (asserting each anchor is found exactly once)
// — the established pattern of lib-git.kill-confirmation.test.js's
// patchGitJsResolveTaskkillPath.
function patchOnce(src, anchor, replacement, what) {
  const parts = src.split(anchor);
  assert.equal(parts.length, 2, `anchor for ${what} must appear exactly once in the sandboxed orphan.js (found ${parts.length - 1} times)`);
  return parts.join(replacement);
}

describe('agent-tree runtime: git-orphan marker double-failure fails CLOSED for the next process (round 19 review, Finding 2)', { timeout: 900000 }, () => {
  it('a marker-unrecorded commit failure leaves the still-held session lock durably flagged suspected-orphan, and a fresh process is refused with zero backend starts', async () => {
    // Born agent FIRST — birth's initCellGit pipeline must stay clean, so
    // the fault injection below is written only after `new` has succeeded.
    assert.equal(runEngine(sb.dir, ['new', 'a', '--role', 'tester'], { stdin: '' }).status, 0);

    // Patch the sandbox's own orphan.js copy BEFORE the send under test runs:
    // (1) the primary marker write throws...
    const gitJsPath = join(sb.dir, 'assets', 'lib', 'foundation', 'git', 'orphan.js');
    // A Windows checkout with autocrlf has CRLF sources; the anchors below use LF.
    let src = readFileSync(gitJsPath, 'utf8').replace(/\r\n/g, '\n');
    src = patchOnce(src,
      '    orphanDeps.writeJsonAtomic(p, body);',
      "    throw new Error('simulated EACCES: primary marker unavailable (test fault injection)');",
      'the primary marker write');
    // (2) ...and the fallback marker write throws too (nothing is created
    //     at either path — no pre-created-directory trick).
    src = patchOnce(src,
      '    const fp = cellGitOrphanFallbackPath(address);\n    try {',
      '    const fp = cellGitOrphanFallbackPath(address);\n    try {\n      throw new Error(\'simulated EACCES: fallback marker unavailable (test fault injection)\');',
      'the fallback marker write');
    // (3) deterministically force the unconfirmed-kill trigger on every
    //     consumed git command (a stand-in for a real unconfirmed tree-kill).
    src = patchOnce(src,
      '  if (res.killConfirmed !== false) return;',
      '  // test fault injection: force the unconfirmed-kill trigger on every git command (round-19 Finding 2 test)',
      'the unconfirmed-kill trigger guard');
    writeFileSync(gitJsPath, src);

    // The billed send: the backend call runs (plain stub, fast), then the
    // commit pipeline hits the forced unconfirmed-kill trigger, BOTH
    // marker writes fail, and the GitOrphanMarkerUnrecordedError must
    // fail the command loudly (exit 4) — WITHOUT leaving the cell
    // admitted for the next process.
    const r = runEngine(sb.dir, ['send', 'a', 'hello'], { stdin: 'body' });
    assert.equal(r.status, 4, `expected the FATAL marker-unrecorded failure (exit 4), got ${r.status}:\n${r.stdout}\n${r.stderr}`);
    assert.match(plain(r.stderr), /could NOT be durably recorded anywhere/,
      `expected markCellGitOrphanSuspected's double-fail line on stderr:\n${r.stderr}`);
    assert.match(plain(r.stderr), /FATAL/,
      `expected the GitOrphanMarkerUnrecordedError message on stderr:\n${r.stderr}`);

    // NOTHING was created at either marker path — no accidental gate for
    // the next process; the only gate left behind must be the lock.
    assert.equal(existsSync(git.cellGitOrphanSuspectedPath('a')), false,
      'no primary marker file/directory may exist at ' + git.cellGitOrphanSuspectedPath('a'));
    assert.equal(existsSync(git.cellGitOrphanFallbackPath('a')), false,
      'no fallback marker file/directory may exist at ' + git.cellGitOrphanFallbackPath('a'));

    // The FAIL-CLOSED gate the fix leaves behind: the still-held session
    // lock, durably flagged suspected-orphan (in-lock flag or sidecar).
    const lockPath = join(sb.agentsRoot, '_meta', 'a', 'locks', 'main.json');
    const sidecarPath = lockPath + '.orphan-suspected';
    const lockFlagged = existsSync(lockPath)
      && (() => { try { return JSON.parse(readFileSync(lockPath, 'utf8')).suspectedOrphan === true; } catch { return false; } })();
    assert.ok(lockFlagged || existsSync(sidecarPath),
      `expected the session lock durably flagged suspectedOrphan (${lockPath} with suspectedOrphan:true, or sidecar ${sidecarPath})`);

    // A second, freshly-started process must NOT be admitted: the
    // suspected-orphan lock refuses it (exit 7) and no backend call may
    // start.
    const startsBefore = readStubCalls(sb.dir).filter((c) => c.ev === 'start').length;
    const r2 = runEngine(sb.dir, ['send', 'a', 'again'], { stdin: 'body2' });
    assert.equal(r2.status, 7, `expected the suspected-orphan refusal (exit 7), got ${r2.status}:\n${r2.stdout}\n${r2.stderr}`);
    assert.match(plain(r2.stderr), /suspected-orphan/);
    assert.equal(readStubCalls(sb.dir).filter((c) => c.ev === 'start').length, startsBefore,
      'a backend call MUST NOT have started for a turn refused by the suspected-orphan gate');
  });
});
