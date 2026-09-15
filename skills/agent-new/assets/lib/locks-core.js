// locks-core.js — process-identity tokens, session locks, the lifecycle
// mutex, the generic withMutexAt primitive (and its withCellMutex/
// withRootMutex/withConfigMutex wrappers), address reservations, and the
// birth-in-flight marker. Depends only on state.js — no cycle with journal.js
// (journal.js imports withMutexAt/newLockToken from here; nothing here needs
// journal.js) or meta.js (nothing here needs passport I/O).
//
// lockEntries/rootLockGuardEntries/busyLabel/sessionLockLive/sessionBusyLabel
// (the display-oriented readers over lock state) live in the sibling
// locks-display.js instead, to keep this file under the ~1000-line budget.

import { mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import {
  die, MutexTimeoutError,
  CELL_MUTEX_WAIT_MS, CELL_MUTEX_STALE_MS, LOCK_STALE_GRACE_MS, LOCK_STALE_MS,
  META_ROOT, metaDir, lockPath, shortName, sleepMs, writeJsonAtomic,
  backendReturnedMalformed, backendMalformedRaw,
} from './state.js';

// PER SESSION, not per address: two sessions of one agent may legally run in
// parallel, and an address-wide lock would serialize away that concurrency.
// Engine-written only — a liveness signal for cold reads ("a call is in
// flight on this session"), which passport.json can't give (reflects only
// the last COMPLETED call).
// A lock records its own call's ceiling because staleness must be judged
// against THAT, not a constant: a fixed 25min rule would declare a 90min call
// (--backend-opt timeout=90m) dead at 25 and let another process take its
// session mid-flight — the exact race the exclusive create prevents.
export function lockStaleMs(lock) {
  const t = lock && Number(lock.timeout_ms);
  return Number.isFinite(t) && t > 0 ? t + LOCK_STALE_GRACE_MS : LOCK_STALE_MS;
}

// ---------- process identity (v2 tokens) ----------
// A lock/mutex/reservation token records WHO holds it: "<pid>-<hrtime>" (v1),
// "<pid>-<hrtime>-<start-time fingerprint>" (v2). v1's weakness is PID reuse:
// once the owner dies and the OS hands its pid to an unrelated process, a
// kill(pid, 0) probe mistakes the stranger for the owner and a legitimate
// reclaim is refused as long as that pid stays occupied. v2 closes this: a
// process's OS-level start time is immutable and independently queryable
// (not self-reported), so "same pid" becomes verifiable as "same process" —
// a live pid whose current start time differs from the recorded one is a
// REUSED pid, i.e. the original owner is dead and the lock is reclaimable.
//
// Round 19: the fingerprint is dependency-free. On Linux the start time is a
// pure read of /proc/<pid>/stat (no subprocess at all); on Windows and any
// other platform Node has NO dependency-free way to read another process's
// start time, so nothing is recorded and tokens fall back to the v1 shape —
// the floor the v2 design always documented. Any failure to determine a start
// time (untested platform, access denied, parse trouble) degrades to the
// shipped pure-PID-liveness behavior — v2 must never make recovery from a
// genuinely dead process WORSE than before it.
//
// Tri-state: a comparable start-time fingerprint string, null (the process
// definitively does not exist), or undefined (undeterminable — never treated
// as "dead").
//   Linux (exercised by the dev suite): /proc/<pid>/stat field 22 — a pure
//   file read; ENOENT means no such process, EACCES (hidepid mounts) or any
//   other error is undeterminable, not dead.
//   Windows and other platforms: undeterminable — v1 fallback everywhere.
// Round 14: per-invocation memo over processStartTimeUncached. One CLI
// invocation only ever needs a pid's start time ONCE (identity can't change
// mid-invocation), but stale-lock reclaims under contention re-probed the
// same pid every attempt. The probe is now a cheap file read on Linux (and a
// no-op elsewhere), so the cache is pure micro-optimization — but it is still
// correct and free, so it stays. undefined collapses to null like
// ownProcessStartTime's cache — no consumer distinguishes the two.
const PROC_START_TIME_CACHE = new Map();

function processStartTime(pid) {
  if (PROC_START_TIME_CACHE.has(pid)) return PROC_START_TIME_CACHE.get(pid);
  const v = processStartTimeUncached(pid) ?? null;
  PROC_START_TIME_CACHE.set(pid, v);
  return v;
}

function processStartTimeUncached(pid) {
  // Round 19: the start-time fingerprint is dependency-free now — the
  // previous implementation shelled out to a heavyweight helper on Windows
  // (a ~1-3s subprocess per probe) and to `ps` on POSIX, and this project
  // ships zero external-tool dependencies beyond the programs it actually
  // orchestrates (taskkill.exe/git/claude). What remains:
  //   Linux: /proc/<pid>/stat field 22 (starttime, clock ticks since boot) —
  //     a pure file read, no subprocess at all, so v2 tokens keep working
  //     there and got FASTER (the old `ps` spawn is gone).
  //   Windows and other platforms: Node has NO dependency-free way to read
  //     another process's start time, so this returns undefined and the
  //     engine degrades to the v1 token shape (pid + hrtime) — the exact
  //     fallback the v2 design always documented as the floor ("v2 must
  //     never make recovery from a genuinely dead process WORSE"). The
  //     consequence is narrow and fail-SAFE: a genuinely dead owner is
  //     still provably dead via kill(pid,0) ESRCH and its lock is
  //     reclaimable exactly as before; only the rarer "pid still alive but
  //     REUSED" case now reads 'unknown' (treated as alive -> busy refusal)
  //     instead of 'dead', which is the pre-v2 behavior this file shipped
  //     with for months.
  if (process.platform === 'linux') {
    try {
      // /proc/<pid>/stat's second field (comm) may contain spaces and
      // parentheses — parse everything after its CLOSING paren, then split:
      // field 3 (state) is index 0 there, so field 22 (starttime) is 19.
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const starttime = fields[19];
      return /^\d+$/.test(starttime) ? starttime : undefined;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null; // no such process — definitively gone
      return undefined; // EACCES (hidepid mounts), ESRCH-by-race, anything else: undeterminable, never "dead"
    }
  }
  return undefined;
}

// OWN_START_TIME_KNOWN, not "OWN_START_TIME === undefined", is the
// have-we-probed test: processStartTime() resolves to undefined when the
// platform cannot determine a start time, and caching THAT as
// not-yet-computed would
// re-run the probe on every token write for the process's whole life.
// Collapsing undeterminable to null (and caching the collapse) keeps the
// probe at one shot per process; newLockToken() treats null like undefined
// (v1 fallback), so no caller can tell the collapse happened.
let OWN_START_TIME = null; // null = not yet computed OR undeterminable; string = fingerprint
let OWN_START_TIME_KNOWN = false;

function ownProcessStartTime() {
  if (!OWN_START_TIME_KNOWN) {
    OWN_START_TIME = processStartTime(process.pid) ?? null;
    OWN_START_TIME_KNOWN = true;
  }
  return OWN_START_TIME; // string, or null when it could not be determined
}

// Every token the engine writes. Falls back to the v1 shape when this process
// couldn't determine its own start time — checkers treat that like a
// pre-upgrade v1 token (pure PID liveness), so an unsupported platform
// behaves exactly as before this change.
export function newLockToken() {
  const start = ownProcessStartTime();
  return start == null
    ? `${process.pid}-${process.hrtime.bigint()}`
    : `${process.pid}-${process.hrtime.bigint()}-${start}`;
}

// The pid recorded in a token, or null when the token carries no parseable one.
export function tokenPid(token) {
  if (typeof token !== 'string') return null;
  const pid = Number(token.split('-')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// Tri-state liveness of a token's recorded owner: 'alive' — same live process
// still runs; 'dead' — provably not (no such pid, or a REUSED pid whose
// current start time differs from the recorded one); 'unknown' — cannot be
// determined, treated as alive by every caller: reclaiming against an
// 'unknown' would risk the double-writer the exclusive create exists to
// prevent.
export function tokenLiveness(token) {
  if (typeof token !== 'string') return 'dead';
  const pid = tokenPid(token);
  if (pid == null) return 'dead';
  // kill(pid, 0) throws ESRCH for a nonexistent pid — definitively gone. It
  // throws EPERM when the process EXISTS but isn't signalable (another user
  // account, a different integrity level, a protected system process like
  // pid 4 on Windows). Folding EPERM into 'dead' let the engine reclaim locks
  // held by LIVE but inaccessible owners (reproduced: token "4-..." showed
  // reclaimable, a send stole it). EPERM is 'unknown' — every consumer
  // (tokenOwnerAlive, lockEntries, the journal intent check) treats 'unknown'
  // as NOT dead, so an inaccessible owner is refused as busy, never robbed.
  try { process.kill(pid, 0); } catch (e) { return e && e.code === 'ESRCH' ? 'dead' : 'unknown'; }
  const parts = token.split('-');
  const recordedStart = parts.length >= 3 ? parts.slice(2).join('-') : null;
  if (recordedStart == null) return 'alive'; // v1 token — shipped pure-PID-liveness fallback
  const current = processStartTime(pid); // reached only when the pid is confirmed alive
  if (typeof current !== 'string') return 'unknown'; // fall back; never reclaim blind
  return current === recordedStart ? 'alive' : 'dead'; // mismatch = reused pid = owner is gone
}

// True iff the pid embedded in a lock/mutex/reservation token belongs to the
// SAME live process that wrote it. process.kill(pid, 0) sends no signal —
// it's the standard cross-platform "does this PID exist" probe (throws if
// not; works on Windows via a liveness check, not an actual POSIX signal). A
// lock past its ceiling is reclaimed only once this returns false — a
// live-but-slow owner is never reclaimed from under itself; a waiter refuses
// busy instead and retries. Malformed/missing token -> false.
export function tokenOwnerAlive(token) {
  return tokenLiveness(token) !== 'dead';
}

// Corpse removal + exclusive re-create under a per-path reclaim guard (round
// 15), shared by acquireLock / acquireLifecycleMutex / withMutexAt. Every
// mechanism here was paid for by a reproduced race.
//
// The ORIGINAL reclaim — judge stale, unlinkSync unconditionally,
// exclusive-create — was not compare-and-swap: nothing checked between
// verdict and unlink that the file was STILL the judged corpse. A second
// concurrent reclaimer could delete the corpse and write its OWN lock in
// that window; the first reclaimer's unconditional unlink then deleted that
// fresh lock too, and both exclusive creates succeeded: two holders of one
// lock. The window wasn't microscopic — a v2 token's start-time
// verification (the v2 probe of the time) ran BEFORE the verdict, all inside
// the vulnerable window
// window (reproduced: corpse with a live-but-reused pid, 8 parallel sends, 7
// believed they held the session).
//
// Round 14 moved the content verification to immediately before the unlink —
// shrank the window to microseconds but didn't close it: two processes can
// both pass verification against the SAME corpse (same pre-unlink snapshot).
// A unlinks and exclusive-creates; B — still running its already-passed
// verification — unlinks A's fresh lock and creates on the now-empty path.
// Both believe they hold it: `wx` only serializes the two CREATEs, not the
// two verdicts behind them. Proven reachable for the session lock, the
// lifecycle mutex and the cell mutex — every caller of this helper.
//
// The round-15 fix serializes the ENTIRE reclaim (verify → unlink → create)
// behind a guard file `<path>.reclaim`, exclusive-`wx`-created — only one
// process can ever be mid-reclaim for a given corpse. A loser's EEXIST is the
// same busy outcome as losing the create race. The guard's winner does NOT
// trust the read behind the stale verdict (acquiring the guard took real
// time, so it's stale by definition) — it re-reads fresh UNDER the guard and
// compares against the ORIGINAL corpse token; any mismatch releases the
// guard and refuses untouched. On a match it unlinks, exclusive-creates, then
// deletes the guard — the whole section is try/finally so an exception
// mid-reclaim can't strand the guard and permanently block future reclaims.
// Residual accepted risk, same class as a torn corpse: a HARD kill inside the
// few-syscall guard window strands `<path>.reclaim`, busy-refusing reclaim
// until deleted by hand — microseconds of exposure versus the minutes-long
// corpse states this file already requires manual cleanup for.
//
// A rename-based claim (rename the corpse aside, verify the copy) was tried
// first and is WORSE on Windows: concurrent renameSync on one source can ALL
// report success while the bytes land in only one destination — other claim
// files read back EMPTY, verification had to be skipped, live locks got
// renamed into orphaned claim files (reproduced: 2-4 of 8 parallel
// reclaimers admitted). Only exclusive-create + content comparison are used.
//
// corpseParsed: whether the stale verdict was made on parseable content. An
// unparseable (torn) corpse has no token to re-verify — reaching that verdict
// already required the callers' re-read window (a live holder's content
// lands in microseconds, never 200ms), so what's unlinked here can't be a
// live lock caught mid-write. For a torn corpse the fresh under-guard check
// is "is it STILL unparseable or absent", not a token comparison.
//
// Returns true when THIS caller claimed the path (`body` is now its
// content), false on any loss (guard lost, fresh read no longer the judged
// corpse, final create hit EEXIST) — caller must busy-refuse (or, for
// withMutexAt, retry its acquire loop).
export function claimReclaimedPath(p, corpseToken, body, corpseParsed) {
  const guardPath = p + '.reclaim';
  const guardBody = JSON.stringify({ pid: process.pid, token: newLockToken(), target: p }) + '\n';
  let held = false;
  try {
    try {
      writeFileSync(guardPath, guardBody, { flag: 'wx' });
      held = true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      // Round 16: guard already exists. Before refusing, judge it — a HARD
      // kill inside the guarded section (the residual risk documented above)
      // strands the guard FOREVER, since its owner never runs the finally,
      // and every future reclaim then busy-refuses at this EEXIST. A guard
      // whose recorded owner is PROVABLY dead is that remnant — steal it and
      // retry the create once. Losing the steal (live/undeterminable owner,
      // or a sibling thief) or the retry is the same busy outcome as before.
      if (!stealStaleGuard(guardPath, p)) return false;
      try {
        writeFileSync(guardPath, guardBody, { flag: 'wx' });
        held = true;
      } catch (e2) {
        if (e2.code === 'EEXIST') return false; // another claimant created its guard first — it won
        throw e2;
      }
    }
    // Fresh re-read UNDER the guard: the earlier read is stale by definition
    // now (acquiring the guard took real time) — a sibling reclaimer may have
    // fully reclaimed in that window.
    let cur = null;
    try { cur = JSON.parse(readFileSync(p, 'utf8')); } catch { /* ENOENT or still torn */ }
    if (corpseParsed) {
      // No longer the corpse we judged (fresh acquisition, or path gone
      // between reclaimers): never touch what's there now — busy.
      if (!cur || cur.token !== corpseToken) return false;
    } else if (cur) {
      // Expected a torn corpse; it parses now, so it's someone's lock.
      return false;
    }
    // TEST HOOK (deterministic reclaim-race tests): park with the guard held,
    // the corpse verified, and the unlink not yet attempted, so a concurrent
    // reclaimer's whole verification runs against the same untouched corpse.
    // Unset outside tests; costs one env lookup when absent.
    const reclaimPauseMs = Number(process.env.AT_RECLAIM_PAUSE_MS);
    if (reclaimPauseMs > 0) sleepMs(reclaimPauseMs);
    try { unlinkSync(p); } catch { /* raced away — the exclusive create below decides */ }
    try {
      writeFileSync(p, body, { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      return false; // lost the create race — not the holder
    }
    return true;
  } finally {
    // Released on EVERY path (normal, refusal, throw) — but only if THIS
    // caller held the guard: returning false on the EEXIST steal path leaves
    // someone else's guard untouched.
    if (held) {
      try { unlinkSync(guardPath); } catch { /* already gone */ }
    }
  }
}

// Is the owner recorded in a `.reclaim` guard body PROVABLY gone? The first
// half of tokenLiveness's signal, deliberately WITHOUT the start-time
// re-verification: that verification would put a real (at the time ~1s)
// liveness probe into every
// lost guard race, and a guard exists only for the microseconds of one
// reclaim, so a plain "no such pid" is proof enough. A pid that answers —
// including EPERM's exists-but-not-signalable — is live or undeterminable:
// never touched, refused as busy. No parseable pid, no steal.
function guardOwnerDead(token) {
  const pid = tokenPid(token);
  if (pid == null) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return !!(e && e.code === 'ESRCH'); }
}

// Round 16: take a STRANDED `.reclaim` guard out of the way so its path can
// be reclaimed again — closes the root cause of the round-15 wedge (a hard
// kill strands the guard; every future reclaim busy-refuses at its EEXIST
// forever). Judge, take, verify:
//   judge — the guard body must parse, name THIS path as its target, and
//     record a PROVABLY dead owner (guardOwnerDead). A guard still
//     unparseable after the same 200ms re-read window every corpse judgment
//     here applies has no owner to prove anything and is left for the manual
//     path (`locks list` + `locks release`) — a live writer's body lands in
//     microseconds, so refusing on it is always safe.
//   take — rename the guard aside to `<guard>.steal`. Atomic on POSIX; on
//     Windows concurrent renames of ONE source can all report success while
//     the bytes land in only one destination (reproduced in the round-15
//     rename experiment), so the take is verified by content: a thief whose
//     stolen copy is empty or a DIFFERENT guard has lost and refuses
//     (best-effort restore first, so a live owner's guard never vanishes).
//   serialize — the caller's exclusive create right after a WINNING steal
//     serializes against every fresh claimant the usual way (EEXIST): at most
//     one process holds the guard path, so at most one reclaim proceeds.
// Returns true when the guard path is now FREE and this caller won the right
// to create its own guard; false when the existing guard stands.
function stealStaleGuard(guardPath, p) {
  let guard = null;
  for (let waited = 0; waited <= 200 && !guard; waited += 20) {
    if (waited) sleepMs(20);
    try { guard = JSON.parse(readFileSync(guardPath, 'utf8')); } catch { /* torn, or not yet written */ }
  }
  if (!guard || guard.target !== p || !guardOwnerDead(guard.token)) return false;
  const stolenPath = guardPath + '.steal';
  try { renameSync(guardPath, stolenPath); } catch { return false; } // another thief took it first
  let stolen = null;
  try { stolen = JSON.parse(readFileSync(stolenPath, 'utf8')); } catch { /* empty/short copy — the bytes went elsewhere */ }
  if (!stolen || stolen.token !== guard.token || stolen.target !== guard.target) {
    // Bytes taken aren't the guard we judged — either we lost the Windows
    // concurrent-rename lottery (empty copy) or the content changed between
    // judgment and take. Best-effort repair: put the taken bytes back (a
    // live owner's guard must not stay vanished), unless they're an empty
    // copy — restoring that would park junk ON the guard path and wedge the
    // next claimant's exclusive create.
    if (stolen) {
      try { renameSync(stolenPath, guardPath); } catch { /* nothing safe to restore */ }
    } else {
      try { unlinkSync(stolenPath); } catch { /* already gone */ }
    }
    return false;
  }
  try { unlinkSync(stolenPath); } catch { /* junk at worst — the guard PATH is what mattered */ }
  return true;
}

export function acquireLock(address, session, call, timeoutMs = null) {
  mkdirSync(join(metaDir(address), 'locks'), { recursive: true });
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
  if (existsSync(p + '.orphan-suspected')) {
    let flagged = null;
    try { flagged = JSON.parse(readFileSync(p, 'utf8')); } catch { /* lock gone or torn */ }
    if (!flagged) {
      try { flagged = JSON.parse(readFileSync(p + '.orphan-suspected', 'utf8')); } catch { /* torn sidecar */ }
    }
    suspectedOrphanDie(address, session, flagged);
  }
  const token = newLockToken();
  const body = JSON.stringify({ started_at: new Date().toISOString(), call, session, timeout_ms: timeoutMs || undefined, token }) + '\n';
  // Exclusive create ('wx') is THE point: a plain write lets two engine
  // processes both believe they hold the same session — hit in production,
  // one process had to be killed by hand.
  try {
    writeFileSync(p, body, { flag: 'wx' });
    return token;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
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
    try { existing = JSON.parse(readFileSync(p, 'utf8')); } catch { /* not parseable yet, or a corpse */ }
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
  if (existsSync(p + '.orphan-suspected')) suspectedOrphanDie(address, session, existing);
  const startedMs = existing ? Date.parse(existing.started_at) : NaN;
  const torn = Number.isNaN(startedMs);
  const pastCeiling = torn || (Date.now() - startedMs) > lockStaleMs(existing);
  const staleOrTorn = torn || (pastCeiling && !tokenOwnerAlive(existing.token));
  if (!staleOrTorn) sessionBusyDie(address, session, call);
  // Atomic claim instead of unlink-then-create (see claimReclaimedPath):
  // losing at ANY step is the same busy refusal the old "lost the re-claim
  // race" EEXIST path produced.
  if (!claimReclaimedPath(p, existing ? existing.token : undefined, body, !!existing)) {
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
  die(`Agent "${address}" has no session "${session}" — see: node agent-tree.js session list ${address}`, 8);
}

// Exit 7 is neither 2 nor 6 on purpose: 2 is a LIMIT refusal (answered with
// request-limit, meaningless here), 6 is retired — permanent. Busy is
// TRANSIENT, and a calling script must tell it from both.
export function sessionBusyDie(address, session, call) {
  let startedMs = NaN;
  try { startedMs = Date.parse(JSON.parse(readFileSync(lockPath(address, session), 'utf8')).started_at); } catch { /* torn */ }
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
  die(`Session "${session}" of "${address}" is flagged suspected-orphan (its last call, started ${mins}m ago, was killed by the backend call timeout) — the underlying process may still be running against this session, so the engine will not hand it out again automatically. If you have confirmed the orphaned process is really gone, release it manually: node agent-tree.js locks release ${address} ${session} --force`, 7);
}

export function releaseLock(address, session, token) {
  if (token == null) { try { unlinkSync(lockPath(address, session)); } catch { /* ENOENT: already gone — fine */ } return; }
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
  try { cur = JSON.parse(readFileSync(p, 'utf8')); } catch { /* gone or unreadable — nothing of ours to flag */ }
  if (!cur || cur.token !== token) return false;
  let sidecarOk = false;
  try {
    writeFileSync(p + '.orphan-suspected', JSON.stringify({ flagged_at: new Date().toISOString(), token }) + '\n', { flag: 'wx' });
    sidecarOk = true;
  } catch (e) {
    if (e && e.code === 'EEXIST') sidecarOk = true; // already marked — a prior attempt landed it
    // else: fall through — the in-lock rewrite below is the second chance.
  }
  cur.suspectedOrphan = true;
  try {
    writeJsonAtomic(p, JSON.stringify(cur) + '\n');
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

// --- Lifecycle mutex (retire / session-new serialization) -------------------
//
// `.mutex`, NOT a pseudo-session `<name>.json` lock (same reasoning as the
// `_cell.mutex` block below): the lifecycle lock used to live at
// `locks/__lifecycle__.json`, but `__lifecycle__` passes assertValidName() —
// so a legacy tree can hold a REAL open session literally named
// `__lifecycle__`, whose session lock is the SAME file. The lifecycle holder
// then collided with itself (acquire → find the real session in the snapshot
// → acquire the same file again): false-busy exit 7 forever, on both retire
// and `session new <addr> __lifecycle__`. `.mutex` files are invisible to
// lockEntries() (only reads `*.json`) and can never collide with any session
// name.
//
// Standalone acquire (NOT withMutexAt): these call sites must busy-refuse
// IMMEDIATELY (exit 7, no 30s wait) and HOLD the mutex across several
// subsequent session-lock acquisitions — acquire → work → release in the
// caller's finally. acquireLock itself is left untouched.

export function lifecycleMutexPath(address) {
  return join(metaDir(address), 'locks', '_lifecycle.mutex');
}

// Same semantics as sessionLockLive, against the fixed mutex file: unreadable
// -> not live (reclaimable); within CELL_MUTEX_STALE_MS of started_at ->
// live; past ceiling -> live iff the owner process is alive.
export function lifecycleMutexLive(address) {
  let startedMs = NaN, token = null;
  try {
    const h = JSON.parse(readFileSync(lifecycleMutexPath(address), 'utf8'));
    startedMs = Date.parse(h.started_at);
    token = h.token;
  } catch { return false; }
  if (Number.isNaN(startedMs)) return false;
  if (Date.now() - startedMs <= CELL_MUTEX_STALE_MS) return true;
  return tokenOwnerAlive(token);
}

// Immediate busy-refuse (exit 7, no waiting) — distinct messages per caller.
export function lifecycleMutexDie(address, what) {
  if (what === 'retire') {
    die(`Agent "${address}" has a session create/retire in flight — retry when it finishes.`, 7);
  }
  die(`A retire or another session create is in flight on "${address}" — retry when it finishes.`, 7);
}

// Exclusive-create loop against the fixed `_lifecycle.mutex` path, mirroring
// acquireLock's algorithm (torn-write re-read window, reclaim-only-proven
// corpses) but with the withMutexAt body shape ({ started_at, what, pid,
// token }) for uniformity with sibling mutexes, and busy-refusing IMMEDIATELY
// instead of waiting.
export function acquireLifecycleMutex(address, what) {
  mkdirSync(join(metaDir(address), 'locks'), { recursive: true });
  const p = lifecycleMutexPath(address);
  const token = newLockToken();
  const body = JSON.stringify({ started_at: new Date().toISOString(), what, pid: process.pid, token }) + '\n';
  try {
    writeFileSync(p, body, { flag: 'wx' });
    return token;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  // Lost the create: same ambiguity rule as acquireLock — a loser can read
  // the file in the window between the winner's wx-create and its content
  // landing, so re-read briefly before believing it's a corpse.
  let existing = null;
  for (let waited = 0; waited <= 200 && !existing; waited += 20) {
    if (waited) sleepMs(20);
    try { existing = JSON.parse(readFileSync(p, 'utf8')); } catch { /* not parseable yet, or a corpse */ }
  }
  const startedMs = existing ? Date.parse(existing.started_at) : NaN;
  const torn = Number.isNaN(startedMs);
  const pastCeiling = torn || Date.now() - startedMs > CELL_MUTEX_STALE_MS;
  const staleOrTorn = torn || (pastCeiling && !tokenOwnerAlive(existing.token));
  if (!staleOrTorn) lifecycleMutexDie(address, what);
  // Same atomic corpse claim as acquireLock (see claimReclaimedPath) — an
  // unconditional unlink here had the identical two-reclaimers-become-holders
  // race, with a tokenLiveness verification inside the window.
  if (!claimReclaimedPath(p, existing ? existing.token : undefined, body, !!existing)) {
    lifecycleMutexDie(address, what);
  }
  return token;
}

export function releaseTokenChecked(p, token) {
  let cur = null;
  try { cur = JSON.parse(readFileSync(p, 'utf8')); } catch { return; } // gone or unreadable — nothing of ours to release
  if (cur.token !== token) return; // someone else's acquisition now — not ours to touch
  try { unlinkSync(p); } catch { /* raced away — fine, that's the outcome we wanted anyway */ }
}

// Short mutex over the cell's SHARED state — passport.json and the cell's
// git repo — unlike acquireLock, which guards ONE session's conversation.
//
// Conflating the two granularities is what broke: parallel sessions hold
// different session locks (correctly — different conversations) and then
// both mutate one passport and run `git add -A && git commit` in one repo.
// Observed in one evening: lost session entries, and `git commit FAILED
// after retries` when two turns of a cell committed at once.
//
// WAITS instead of refusing, unlike sessionBusyDie: concurrent sessions are
// supported, not a user error, and these sections are milliseconds long.
//
// `.mutex`, NOT `.json`: shares a directory with `<session>.json` locks, and
// the namespaces must not touch. Under a `.json` name this file was BOTH a
// phantom session in lockEntries() ("[busy: ?/_cell]") AND on a collision
// course with a session legitimately named `_cell` — a sibling's mutex would
// judge that live lock stale after CELL_MUTEX_STALE_MS and DELETE it,
// disarming sessionBusyDie for a call still in flight (both reproduced).
// lockEntries() already skips non-`.json` files.
//
// Factored out of withCellMutex so a mutex can also be taken at a path with
// no address of its own (root-level births share no cell to lock) — the
// algorithm doesn't care what it's protecting, only withCellMutex does.
// Sentinel returned by withMutexAt when failClosed gave up without ever
// running fn — distinguishable from any real fn() result (reserveChildSlot's
// attempt() only ever returns plain objects, never this).
export const MUTEX_TIMEOUT = Symbol('agent-tree-mutex-timeout');

export function withMutexAt(mutexPath, label, fn, { failClosed = false, cheapToken = false } = {}) {
  mkdirSync(dirname(mutexPath), { recursive: true });
  // cheapToken (round 16, P3): a caller that only READS under this mutex (the
  // journal-mutex readers: cost/tree/cost unresolved) doesn't need the
  // start-time fingerprint newLockToken() embeds — the token here is judged
  // solely for holder liveness over a millisecond-scale section, which a v1
  // (pid + hrtime) token carries. Since round 19 the probe newLockToken()
  // pays is a cheap file read on Linux and a no-op elsewhere, but the
  // cheapToken option stays: read-only sections still don't need the v2
  // fingerprint, and keeping the option documents that distinction for any
  // future probe cost. Money-path writers keep the full token.
  const token = cheapToken ? `${process.pid}-${process.hrtime.bigint()}` : newLockToken();
  const body = JSON.stringify({ started_at: new Date().toISOString(), what: label, pid: process.pid, token }) + '\n';
  const guardPath = mutexPath + '.reclaim';
  const deadline = Date.now() + CELL_MUTEX_WAIT_MS;
  for (;;) {
    // Round 16 (P1): the deadline check used to sit BELOW the stale-corpse
    // branch, whose lost-claim `continue` jumped straight back to the top —
    // a reclaim this loop can never win (a stranded `<path>.reclaim` guard,
    // or a final create race lost every iteration, incl. a silently failed
    // unlinkSync from Windows EPERM/AV) therefore NEVER reached it. The loop
    // spun forever instead of failing closed: observed, a torn
    // `_cost-journal.mutex` plus a stranded guard kept `cost unresolved`
    // alive for 274s (a hot 100%-CPU spin on a parseable corpse whose cached
    // liveness verdict skips the sleep below). Checked FIRST now, so EVERY
    // iteration — lost-claim included — respects the same
    // CELL_MUTEX_WAIT_MS/failClosed contract every other refusal path
    // already had.
    if (Date.now() > deadline) {
      // Name the guard file when present: after a deadline lost to the
      // reclaim race at it, it's both the explanation and the one artifact
      // a human may need to clear.
      const guardPresent = existsSync(guardPath);
      if (failClosed) {
        // A check-then-reserve gate (reserveChildSlot) must not run its check
        // without the mutex: "proceed anyway" is exactly the race the mutex
        // exists to close, unlike a passport/git write where a lost update
        // is the accepted, documented risk. Refuse instead of reserving blind.
        console.error(`[agent-tree] withMutexAt(${label}): waited ${CELL_MUTEX_WAIT_MS}ms — refusing to proceed without the lock (fail-closed).${guardPresent ? ` The reclaim guard file ${guardPath} is present — it refused every reclaim attempt this wait made; once the process that wrote it is confirmed gone, clear it (see \`locks list\`) and retry.` : ''}`);
        return MUTEX_TIMEOUT;
      }
      // Fail CLOSED on timeout — the default. "Proceed anyway" accepted a
      // lost update, the one remaining correctness risk in the file, and on
      // the salvage path (wake()'s failed-turn bookkeeping via
      // updateMeta/commitCell) the unguarded write races a live holder's
      // whole-file passport rewrite, so the paid-call record it exists to
      // protect could be silently swallowed anyway — proceeding no longer
      // even guarantees the work lands. Refusing is loud, transient (exit
      // 7 = sessionBusyDie's busy code; retry later), and never corrupts
      // the holder. The salvage dialog line ([TURN FAILED: ...]) is appended
      // BEFORE this mutex section and lands regardless. TYPED
      // (MutexTimeoutError, not a plain EngineDie): callers that must tell a
      // mutex deadline apart from a session-busy refusal — same exit code 7
      // — need more than the numeric code (round 13: consultPeer's PARTIAL
      // classification, wake's post-call retry).
      throw new MutexTimeoutError(label, guardPresent ? guardPath : null);
    }
    try {
      writeFileSync(mutexPath, body, { flag: 'wx' }); // exclusive create — same primitive as acquireLock
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let holder = null;
    try { holder = JSON.parse(readFileSync(mutexPath, 'utf8')); } catch { /* not parseable YET, or a corpse */ }
    // An unreadable file is AMBIGUOUS, not necessarily a corpse: the wx
    // create above is a plain write, so a waiter can read it empty in the
    // window between the holder's create and its content landing — calling
    // that "stale" deleted a LIVE mutex and let two processes into the
    // section (observed: six parallel births, 1 round in 10, a child
    // registered nowhere — its passport written, the parent's children[]
    // update lost to the double entry). Re-read briefly before declaring a
    // corpse: a live holder's content lands in microseconds, a real
    // hard-kill remnant never becomes parseable and is reclaimed below
    // exactly as before.
    if (!holder) {
      for (let waited = 0; waited < 200 && !holder; waited += 20) {
        sleepMs(20);
        try { holder = JSON.parse(readFileSync(mutexPath, 'utf8')); } catch { /* still not parseable */ }
      }
    }
    const startedMs = holder ? Date.parse(holder.started_at) : NaN;
    // A corpse would otherwise block this cell forever; the window is huge
    // relative to the real (millisecond) sections, so a live holder is safe.
    const torn = Number.isNaN(startedMs);
    const pastCeiling = torn || Date.now() - startedMs > CELL_MUTEX_STALE_MS;
    if (torn || (pastCeiling && !tokenOwnerAlive(holder.token))) {
      // Atomic corpse claim (see claimReclaimedPath) — an unconditional
      // unlink here could delete a fresh lock a faster reclaimer already
      // wrote, putting two processes into the section. On a lost claim,
      // loop: the winner's fresh lock (or an empty path) is re-judged from a
      // fresh read, and the deadline at the TOP of the loop bounds the wait
      // even when the claim is lost every iteration (round 16: it used to
      // sit below this `continue` and was never reached on this path).
      if (claimReclaimedPath(mutexPath, holder ? holder.token : undefined, body, !!holder)) break;
      continue;
    }
    sleepMs(50);
  }
  try { return fn(); } finally {
    releaseTokenChecked(mutexPath, token);
  }
}

export function withCellMutex(address, what, fn, opts) {
  return withMutexAt(join(metaDir(address), 'locks', '_cell.mutex'), `${address}, ${what}`, fn, opts);
}

// Root-level births (no parent) share no cell to lock, but their
// check-then-reserve step (reserveChildSlot) still has to be atomic against
// each other. One fixed file under META_ROOT plays that role.
export function withRootMutex(what, fn, opts) {
  return withMutexAt(join(META_ROOT, 'locks', '_root.mutex'), `(root), ${what}`, fn, opts);
}

// _meta/locks/_config.mutex — config.json is tree-wide (no cell to scope it
// to), same reasoning as _root.mutex: one fixed path, short hold,
// read-modify-write under it so two `config set` calls can't lose one's
// change to the other's overwrite.
export function withConfigMutex(fn) {
  return withMutexAt(join(META_ROOT, 'locks', '_config.mutex'), 'config', fn);
}

export function reservationPath(address) { return join(metaDir(address), '.reserving'); }

// `.reserving` is what a LATER arrival sees even after the mutex that
// created it is long released (reserveChildSlot below holds that mutex only
// for the check-and-mark, never for the birth call itself) — so it needs its
// own staleness rule, same shape as a session lock: a crashed birth's marker
// must eventually free the address for retry, but a live one (which can
// legitimately run as long as the backend's own timeout) must not be
// mistaken for a corpse.
//
// Unlike acquireLock/withMutexAt, this file is ALWAYS read and written under
// the same parent mutex (reserveChildSlot's own withCellMutex/withRootMutex)
// — a concurrent WRITER can never be mid-`writeFileSync` while a reader
// observes it, since the writer holds the identical mutex the reader must
// also hold to run this check. So an unparseable file here is never a live
// holder caught mid-write; it can only be a genuine hard-kill remnant (died
// between the 'wx' create and the content landing) — reclaimable
// immediately, no retry-read window needed. Treating it as "live forever"
// (the previous behavior) left an address permanently unbirthable after
// exactly that kind of crash.
export function reservationLooksLive(address) {
  const p = reservationPath(address);
  if (!existsSync(p)) return false;
  let r = null;
  try { r = JSON.parse(readFileSync(p, 'utf8')); } catch { return false; } // hard-kill remnant — reclaim, never "live forever"
  const startedMs = Date.parse(r.started_at);
  if (Number.isNaN(startedMs)) return false; // corrupt content — reclaim
  if ((Date.now() - startedMs) <= lockStaleMs(r)) return true; // within its own ceiling — live regardless of PID
  return tokenOwnerAlive(r.token); // past ceiling — live only if the owning process is confirmed still running
}

// Token-checked (see releaseTokenChecked below): on a FAILED birth (release,
// then die() a few lines later) a retrying process can legitimately
// re-reserve the same address in that gap — an unconditional unlink here
// would delete THAT fresh reservation out from under it.
export function releaseAddressReservation(address, token) {
  const p = reservationPath(address);
  let cur = null;
  try { cur = JSON.parse(readFileSync(p, 'utf8')); } catch { return; } // gone or unreadable — nothing of ours to release
  if (cur.token !== token) return; // someone else's reservation now — not ours to touch
  try { unlinkSync(p); } catch { /* raced away — fine */ }
}

// --- Birth-in-flight marker (retire vs mid-flight child birth) --------------
//
// `new parent/child` used to check the parent's `state !== 'retired'` exactly
// once, before the billed birth call: a parent could retire WHILE the
// child's backend call was in flight, and the completing birth would then
// write a live, paid child under a permanently retired parent — every `up`
// from that child structurally refused forever (retirement is one-way). The
// `.reserving` marker only serializes slot allocation under the cell mutex;
// it says nothing about the parent's lifecycle staying stable for the
// DURATION of the birth.
//
// The fix mirrors the lifecycle-mutex shape already used by retire/session
// new: the birth takes the PARENT's lifecycle mutex for a brief critical
// section (re-verify the parent is live, exclusive-create a marker file in
// the PARENT's locks/ dir), releases the mutex, and runs the whole billed
// call with NO lifecycle lock held — retire, running under that same mutex,
// refuses (busy, exit 7, transient) while any LIVE marker exists. The birth
// removes its own marker in its finally; a hard-killed birth's marker
// self-heals via the same staleness rule as reservationLooksLive (within its
// own timeout ceiling -> live; past it -> live only if the owner is
// confirmed alive; torn/unparseable -> reclaimable), so a crash can never
// wedge retire permanently. Sibling births stay fully parallel — each child
// address gets its own marker file, and only the millisecond-scale create
// step is ever serialized, never the calls.

export function birthInFlightPath(parentAddress, childAddress) {
  return join(metaDir(parentAddress), 'locks', `_birth-${shortName(childAddress)}.mutex`);
}

// Same staleness rule as reservationLooksLive, applied to an already-parsed
// marker record (the marker lives under the PARENT's locks/ dir — no child
// address to re-derive).
export function birthInFlightRecordLive(r) {
  const startedMs = Date.parse(r && r.started_at);
  if (Number.isNaN(startedMs)) return false; // corrupt content — reclaim
  if ((Date.now() - startedMs) <= lockStaleMs(r)) return true; // within its own ceiling — live regardless of PID
  return tokenOwnerAlive(r.token); // past ceiling — live only if the owning process is confirmed still running
}

// True iff the parent's locks/ dir holds at least one LIVE `_birth-*.mutex`
// marker (see birthInFlightRecordLive). Read-only: dead/torn markers are
// ignored here; only the next birth of the SAME child address evicts them.
export function parentHasLiveBirthInFlight(parentAddress) {
  const dir = join(metaDir(parentAddress), 'locks');
  let names;
  try { names = readdirSync(dir); } catch { return false; } // no locks dir — nothing can be in flight
  return names.some((n) => {
    if (!n.startsWith('_birth-') || !n.endsWith('.mutex')) return false;
    try { return birthInFlightRecordLive(JSON.parse(readFileSync(join(dir, n), 'utf8'))); }
    catch { return false; } // raced an unlink, or a torn hard-kill remnant — not live
  });
}
