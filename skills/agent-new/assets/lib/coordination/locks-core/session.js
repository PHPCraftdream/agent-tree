import { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { die, META_ROOT, metaDir, lockPath, sleepMs, writeJsonAtomic, backendReturnedMalformed, backendMalformedRaw, engineHint } from '../../foundation/state.js';
import { lockStaleMs, newLockToken, tokenOwnerAlive, claimReclaimedPath, releaseTokenChecked, refuseClosedDirectory } from './process.js';

export const sessionDeps = { mkdirSync, readFileSync, writeFileSync, unlinkSync, existsSync, writeJsonAtomic, claimReclaimedPath };

export function acquireLock(address, session, call, timeoutMs = null) {
  const locks = join(metaDir(address), 'locks');
  try { sessionDeps.mkdirSync(locks, { recursive: true }); }
  catch (error) { refuseClosedDirectory(error, locks); }
  const p = lockPath(address, session);
  // Round 16 (P3): the `.orphan-suspected` sidecar is a durable signal
  // independent of the lock file — survives when the lock itself is deleted
  // (a kill between locksRelease's two unlinks, or a manual removal). The
  // check used to live only on the EEXIST path below, so with the lock gone a
  // brand-new acquisition sailed through beside the surviving sidecar —
  // exactly the two-writers race the flag exists to prevent (observed:
  // sidecar with no main.json → `locks list` empty, `send` exit 0, sidecar
  // left forever). Checked BEFORE the exclusive create: mere existence
  // refuses admission, like the in-lock flag. The EEXIST-path check below
  // stays for the window where the sidecar lands after this one.
  if (sessionDeps.existsSync(p + '.orphan-suspected')) {
    let flagged = null;
    try { flagged = JSON.parse(sessionDeps.readFileSync(p, 'utf8')); } catch { /* lock gone or torn */ }
    if (!flagged) {
      try { flagged = JSON.parse(sessionDeps.readFileSync(p + '.orphan-suspected', 'utf8')); } catch { /* torn sidecar */ }
    }
    suspectedOrphanDie(address, session, flagged);
  }
  const token = newLockToken();
  const body = JSON.stringify({ started_at: new Date().toISOString(), call, session, timeout_ms: timeoutMs || undefined, token }) + '\n';
  // Exclusive create ('wx') is THE point: a plain write lets two engine
  // processes both believe they hold the same session — hit in production,
  // one process had to be killed by hand.
  try {
    sessionDeps.writeFileSync(p, body, { flag: 'wx' });
    return token;
  } catch (e) {
    if (e.code !== 'EEXIST') refuseClosedDirectory(e, locks);
  }
  // Lost the create: a live sibling holds this session, or a dead one left a
  // corpse. Unreadable (torn write under a hard kill) or past its own ceiling
  // => reclaimable: claim the corpse atomically (claimReclaimedPath below)
  // and retry the create ONCE. Losing the claim at any step => another
  // reclaimer won; fresh => genuinely live. Busy, exit 7.
  //
  // Unreadable is AMBIGUOUS, so re-read before believing it — same window
  // withCellMutex documents: `wx` creates the file and writes content in two
  // steps, so a loser can read it empty microseconds after the winner
  // created it. Treating that as a corpse deletes a LIVE session lock and
  // lets two processes drive one conversation — exactly the race this
  // exclusive create prevents. A real hard-kill remnant never becomes
  // parseable.
  let existing = null;
  for (let waited = 0; waited <= 200 && !existing; waited += 20) {
    if (waited) sleepMs(20);
    try { existing = JSON.parse(sessionDeps.readFileSync(p, 'utf8')); } catch { /* not parseable yet, or a corpse */ }
  }
  // suspectedOrphan short-circuits EVERY classification below (round 14): the
  // flag says the last call on this session was killed by the backend call
  // timeout, so the underlying process may still be running even though its
  // wrapper gave up — age and pid liveness prove nothing about that orphan,
  // and handing the session out again is exactly the two-writers race the
  // lock layer exists to prevent. Only a manual `locks release --force`
  // clears the way. Round 15: the sidecar marker
  // (markLockSuspectedOrphan's separate-failure-domain signal) is honored
  // like the in-lock flag — mere existence refuses admission, including when
  // the in-lock rewrite itself failed.
  if (existing && existing.suspectedOrphan) suspectedOrphanDie(address, session, existing);
  if (sessionDeps.existsSync(p + '.orphan-suspected')) suspectedOrphanDie(address, session, existing);
  const startedMs = existing ? Date.parse(existing.started_at) : NaN;
  const torn = Number.isNaN(startedMs);
  const pastCeiling = torn || (Date.now() - startedMs) > lockStaleMs(existing);
  const staleOrTorn = torn || (pastCeiling && !tokenOwnerAlive(existing.token));
  if (!staleOrTorn) sessionBusyDie(address, session, call);
  // Atomic claim instead of unlink-then-create (see claimReclaimedPath):
  // losing at ANY step is the same busy refusal the old "lost the re-claim
  // race" EEXIST path produced.
  if (!sessionDeps.claimReclaimedPath(p, existing ? existing.token : undefined, body, !!existing)) {
    sessionBusyDie(address, session, call);
  }
  return token;
}

// Exit 8, distinct from exit 3: the ADDRESS exists but this session NAME
// doesn't — materially different from "no such agent" for a script deciding
// what to do next (a missing agent is unrecoverable here; a missing session
// is exactly the case for creating one). Before this split both cases died
// with the same code and a caller had to grep stderr to tell them apart —
// same reasoning that gives busy (7), retired (6) and a pending limit ask
// (5) their own codes instead of overloading exit 1.
export function dieNoSession(address, session) {
  die(`Agent "${address}" has no session "${session}" — see: ${engineHint(`session list ${address}`)}`, 8);
}

// Exit 7 is neither 2 nor 6 on purpose: 2 is a LIMIT refusal (answered with
// request-limit, meaningless here), 6 is retired — permanent. Busy is
// TRANSIENT, and a calling script must tell it from both.
export function sessionBusyDie(address, session, call) {
  let startedMs = NaN;
  try { startedMs = Date.parse(JSON.parse(sessionDeps.readFileSync(lockPath(address, session), 'utf8')).started_at); } catch { /* torn */ }
  const mins = Number.isNaN(startedMs) ? '?' : Math.max(0, Math.floor((Date.now() - startedMs) / 60000));
  die(`Session "${session}" of "${address}" is busy (${call}, started ${mins}m ago) — wait for the in-flight call to finish before waking the same session again.`, 7);
}

// The suspectedOrphan refusal (round 14): still classed busy (exit 7 —
// clearable by a human), but its own message, since the remedy isn't "wait"
// — it's confirm the orphaned process is really gone, then
// `locks release --force`.
export function suspectedOrphanDie(address, session, lock) {
  let startedMs = NaN;
  try { startedMs = Date.parse(lock.started_at); } catch { /* torn */ }
  const mins = Number.isNaN(startedMs) ? '?' : Math.max(0, Math.floor((Date.now() - startedMs) / 60000));
  die(`Session "${session}" of "${address}" is flagged suspected-orphan (its last call, started ${mins}m ago, was killed by the backend call timeout) — the underlying process may still be running against this session, so the engine will not hand it out again automatically. If you have confirmed the orphaned process is really gone, release it manually: ${engineHint(`locks release ${address} ${session} --force`)}`, 7);
}

export function releaseLock(address, session, token) {
  if (token == null) { try { sessionDeps.unlinkSync(lockPath(address, session)); } catch { /* ENOENT: already gone — fine */ } return; }
  // Token-checked: a second release on an already-released path (explicit
  // release plus the caller's finally) is a no-op instead of deleting
  // whatever DIFFERENT acquisition now owns the file (see
  // releaseTokenChecked below).
  releaseTokenChecked(lockPath(address, session), token);
}

// Matches the timeout-classified failure text a backend returns when IT
// killed the call at its own ceiling (claude.js: "Killed by the N-minute
// call timeout, or exited abnormally"). Matched on the message only as a
// FALLBACK for backends predating the contract's typed `orphanPossible`
// field (backends/README.md) — a backend that returns the field gets its
// explicit verdict honored instead (see isOrphanSuspectResult). Any OTHER
// isError (model error, parse error, abnormal exit) is a cleanly finished
// turn: the child is provably gone, normal release is correct.
export function isTimeoutKilledResult(resultText) {
  return typeof resultText === 'string' && /Killed by the \d+-minute call timeout/.test(resultText);
}

// wake()'s timeout half of the round-14 fix (the other half is the
// process-tree kill in backends/claude.js): a timed-out call is the one
// outcome where the engine CANNOT know whether the process is really gone,
// so the session lock must not be released as cleanly free — that would
// invite the classic two-processes-on-one-session race the lock layer
// exists to prevent. Instead the STILL-HELD lock is rewritten in place,
// flagged `suspectedOrphan: true`, every original field (started_at, call,
// session, timeout_ms, token) preserved: admission refuses it (acquireLock's
// suspectedOrphan gate), `locks list` shows its own status, and
// `locks release --force` clears it unchanged. Token-checked: if the lock is
// no longer ours (force-released mid-call), there's nothing to flag.
//
// Round 15: the mark is TWO independent durable signals, written in order —
// (1) a sidecar file `<lockPath>.orphan-suspected`, exclusive-`wx`-created
// (cheap, a separate failure domain from the whole-file rewrite below; mere
// existence is honored by admission and lockEntries like the in-lock flag),
// then (2) the JSON rewrite setting `suspectedOrphan` in the lock itself.
// Returns true when at least ONE landed (durably marked, every reader
// honors it), false only when NEITHER could be written — the caller must
// then report honestly that the scope is NOT confirmed safe. A false here
// must never mask the real backend error, and must never cause a release
// either (see releaseLockOrMarkSuspectedOrphan): losing the durable mark
// degrades the lock to an ordinary-looking one, which the honest warning
// says out loud.
export function markLockSuspectedOrphan(address, session, token) {
  const p = lockPath(address, session);
  let cur = null;
  try { cur = JSON.parse(sessionDeps.readFileSync(p, 'utf8')); } catch { /* gone or unreadable — nothing of ours to flag */ }
  if (!cur || cur.token !== token) return false;
  let sidecarOk = false;
  try {
    sessionDeps.writeFileSync(p + '.orphan-suspected', JSON.stringify({ flagged_at: new Date().toISOString(), token }) + '\n', { flag: 'wx' });
    sidecarOk = true;
  } catch (e) {
    if (e && e.code === 'EEXIST') sidecarOk = true; // already marked — a prior attempt landed it
    // else: fall through — the in-lock rewrite below is the second chance.
  }
  cur.suspectedOrphan = true;
  try {
    sessionDeps.writeJsonAtomic(p, JSON.stringify(cur) + '\n');
    return true;
  } catch (e) {
    const why = e && e.message ? e.message : e;
    if (sidecarOk) {
      console.error(`[agent-tree] could not rewrite the session lock with the suspectedOrphan flag (${p}): ${why} — the in-lock flag did NOT land, but the sidecar marker <lock>.orphan-suspected IS in place, and admission and \`locks list\` honor it.`);
      return true;
    }
    console.error(`[agent-tree] could not durably mark the session lock as suspected-orphan (${p}): ${why} — NEITHER the in-lock flag NOR the sidecar marker could be written. The lock is left in place unreleased, but on disk it no longer proves it is orphan-suspect: do not treat this scope as safe — before its next use, confirm the killed process is really gone, then run \`locks release --force\`.`);
    return false;
  }
}

// Round 15 (Findings 1+2): the ONE classification for "this backend outcome
// says the process may still be alive, so the session lock must not be
// released as cleanly free". Two sources feed it: the round-15 typed
// `orphanPossible` field a backend returns when it lost supervision of an
// ALREADY-SPAWNED process (a dead spawn worker, an unconfirmed tree kill —
// backends/README.md), and — ONLY when the field is entirely absent (an
// older/third-party backend predating it) — the round-14 text match on the
// backend's own timeout-kill sentence (isTimeoutKilledResult). An explicit
// `orphanPossible: false` from a backend that CONFIRMED its tree kill always
// wins: falling back to the text heuristic there would re-wedge every
// ordinary confirmed timeout behind a manual `locks release --force`. A
// throw can never carry this classification: callBackend treats every throw
// as pre-call, which is why a backend that has spawned must return this
// typed result instead of throwing. Round 16b: a MALFORMED RETURN can —
// callBackend preserves the raw response it rejected (backendMalformedRaw),
// and an undefined out on that one path re-derives the verdict from it;
// every other undefined out (a pre-call throw) stays clean.
export function isOrphanSuspectResult(out) {
  if (!out) {
    // Round 16b: the one undefined-out death where the backend DID answer —
    // a malformed return rejected by callBackend's shape-check. The raw
    // response is preserved exactly for this (backendMalformedRaw, cleared
    // wherever backendReturnedMalformed is): a contract-violating response
    // that still carries the typed orphanPossible signal must not read as a
    // clean outcome, or the lock releases for a process that may genuinely
    // still be running. The cost side is unchanged — error/unknown via
    // backendReturnedMalformed.
    return backendReturnedMalformed === true && backendMalformedRaw?.orphanPossible === true;
  }
  if (!out.isError) return false;
  if (out.orphanPossible !== undefined) return out.orphanPossible === true;
  return isTimeoutKilledResult(out.result);
}

// Round 15 (Finding 2): the shared release-or-mark decision every
// backend-call-then-lock-release site makes. wake() owned this inline (round
// 14); cmdNew's birth site and sessionNew's post-call site kept releasing
// unconditionally, so a timeout/orphan-classified failure there freed the
// lock for a SECOND paid call against a possibly-still-running process —
// exactly the two-writers race suspectedOrphan exists to prevent. Returns
// true when the outcome is orphan-suspect (lock still held and still ours —
// a caller with a second, outer cleanup release must skip it or it would
// delete the flag), false when released. Fail-safe (round 15): an
// orphan-suspect outcome NEVER releases, even when markLockSuspectedOrphan
// wrote neither durable signal — releasing then would be the same
// two-writers race; the honest warning about the unprovable state is
// emitted instead, and the lock is left for a human to inspect and
// force-release.
export function releaseLockOrMarkSuspectedOrphan(address, session, token, out) {
  if (!isOrphanSuspectResult(out)) {
    releaseLock(address, session, token);
    return false;
  }
  const marked = markLockSuspectedOrphan(address, session, token);
  if (!marked) {
    console.error(`[agent-tree] orphan-suspect outcome on session "${session}" of "${address}", but the flag write failed — the lock could not be durably marked; do not treat this scope as safe. The lock is deliberately left unreleased (releasing it is the two-writers race this flag exists to prevent): confirm the possibly-orphaned process is really gone, then run \`locks release ${address} ${session} --force\`.`);
  }
  return true;
}
