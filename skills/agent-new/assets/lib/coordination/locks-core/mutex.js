import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { die, MutexTimeoutError, CELL_MUTEX_WAIT_MS, CELL_MUTEX_STALE_MS, META_ROOT, metaDir, sleepMs } from '../../foundation/state.js';
import { newLockToken, tokenOwnerAlive, claimReclaimedPath, releaseTokenChecked, retryExclusiveCreate, refuseClosedDirectory } from './process.js';

export const mutexDeps = { claimReclaimedPath, mkdirSync, writeFileSync, unlinkSync };

function lockDirectory(path) {
  try { mutexDeps.mkdirSync(dirname(path), { recursive: true }); }
  catch (error) { refuseClosedDirectory(error, dirname(path)); }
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
  const p = lifecycleMutexPath(address);
  lockDirectory(p);
  const token = newLockToken();
  const body = JSON.stringify({ started_at: new Date().toISOString(), what, pid: process.pid, token }) + '\n';
  try {
    mutexDeps.writeFileSync(p, body, { flag: 'wx' });
    return token;
  } catch (e) {
    if (e.code !== 'EEXIST') refuseClosedDirectory(e, dirname(p));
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
  if (!mutexDeps.claimReclaimedPath(p, existing ? existing.token : undefined, body, !!existing)) {
    lifecycleMutexDie(address, what);
  }
  return token;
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
  lockDirectory(mutexPath);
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
      mutexDeps.writeFileSync(mutexPath, body, { flag: 'wx' }); // exclusive create — same primitive as acquireLock
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') {
        // Evidence-gated Windows transient name conflict: one immediate retry
        // after a same-directory probe succeeds; false means that retry lost
        // to EEXIST → ordinary contention below. A persistent refusal rethrows
        // the original error at once (no wait, no body, no reclaim).
        try { if (retryExclusiveCreate(mutexDeps, mutexPath, body, e)) break; }
        catch (refused) { refuseClosedDirectory(refused, dirname(mutexPath)); }
      }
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
       if (mutexDeps.claimReclaimedPath(mutexPath, holder ? holder.token : undefined, body, !!holder)) break;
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

// _meta/locks/_git.mutex — ONE per tree, not per cell: every cell commits into
// the same project repository and the same .git/index. Two cells' add/commit
// pairs would otherwise collide on index.lock, or stage each other's paths.
// Taken INSIDE withCellMutex, never the other way round (one lock order, no
// cycle). Same fail-closed timeout as the other sections.
export function withGitMutex(fn) {
  return withMutexAt(join(META_ROOT, 'locks', '_git.mutex'), 'shared git', fn);
}
