// locks-core.js — process-identity tokens, session locks, the lifecycle
// mutex, the generic withMutexAt primitive (and its withCellMutex/
// withRootMutex/withConfigMutex wrappers), address reservations, and the
// birth-in-flight marker. Depends only on state.js — no cycle with journal.js
// (journal.js imports withMutexAt/newLockToken from here; nothing here needs
// journal.js) or meta.js (nothing here needs passport I/O).
//
// lockEntries/rootLockGuardEntries/busyLabel/sessionLockLive/sessionBusyLabel
// (the display-oriented readers over lock state) live in the sibling
// locks-display.js instead.

import { mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, renameSync, existsSync } from 'node:fs';
import { join, dirname, relative, isAbsolute, sep } from 'node:path';
import {
  die, MutexTimeoutError,
  CELL_MUTEX_WAIT_MS, CELL_MUTEX_STALE_MS, LOCK_STALE_GRACE_MS, LOCK_STALE_MS,
  META_ROOT, metaDir, lockPath, shortName, sleepMs, writeJsonAtomic, projectDir, AGENTS_ROOT,
  backendReturnedMalformed, backendMalformedRaw,
} from '../../foundation/state.js';

export const processDeps = {
  readFileSync, writeFileSync, unlinkSync, renameSync,
  platform: process.platform,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: sleepMs,
};

let probeSeq = 0;

// Windows only, evidence-gated: CREATE_NEW can report a permission-class code
// (EPERM/EACCES/EBUSY) while the previous lock/guard name is pending deletion:
// it frees up only when its last reader closes, and nothing signals that.
// The state is NOT assumed from the error code: a unique probe file must be
// exclusively created and removed in the same directory, so the refusal is
// about this name only. Then the SAME exclusive create is repeated, at once
// and every NAME_RETRY_STEP_MS, for at most NAME_RETRY_MS. Returns true when it
// created the file, false when it lost to EEXIST (ordinary contention). Every
// other case rethrows the ORIGINAL error: no reclaim, no section entry.
const NAME_REFUSED = new Set(['EPERM', 'EACCES', 'EBUSY']);
const NAME_RETRY_MS = 2000;
const NAME_RETRY_STEP_MS = 20;
export function retryExclusiveCreate(deps, path, body, error) {
  if (processDeps.platform !== 'win32' || !NAME_REFUSED.has(error?.code)) throw error;
  const probe = `${path}.probe-${process.pid}-${++probeSeq}`;
  try {
    deps.writeFileSync(probe, '', { flag: 'wx' });
  } catch {
    throw error; // the directory refuses creates: a persistent access failure
  }
  try { deps.unlinkSync(probe); } catch { /* best-effort cleanup; a probe name is never a lock */ }
  for (let waited = 0; ; waited += NAME_RETRY_STEP_MS) {
    try {
      deps.writeFileSync(path, body, { flag: 'wx' });
      return true;
    } catch (again) {
      if (again?.code === 'EEXIST') return false;
      if (!NAME_REFUSED.has(again?.code) || waited >= NAME_RETRY_MS) throw error;
    }
    processDeps.sleep(NAME_RETRY_STEP_MS);
  }
}

const DENIED = new Set(['EPERM', 'EACCES', 'EROFS']);

// Never an absolute path: relative to the project, else named from the agents root.
function shownDirectory(dir) {
  const inside = relative(projectDir, dir);
  const outside = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  return (outside ? join('<agents-root>', relative(AGENTS_ROOT, dir)) : inside || '.').split(sep).join('/');
}

// A lock could not be created. Only a directory that also refuses a probe file is closed
// (a sandbox, permissions); anything else, a name pending deletion on Windows included,
// rethrows the error unchanged. Always throws.
export function refuseClosedDirectory(error, directory) {
  if (!DENIED.has(error?.code)) throw error;
  let existing = directory;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const probe = join(existing, `.write-probe-${process.pid}-${++probeSeq}`);
  try {
    processDeps.writeFileSync(probe, '', { flag: 'wx' });
  } catch (refused) {
    if (!DENIED.has(refused?.code)) throw error;
    try {
      die(`Refused: writing in "${shownDirectory(existing)}" is denied (${error.code}), so no lock can be taken there. `
        + 'This is usually a harness sandbox (Codex keeps .agents read-only): see "Codex" in the agent skill\'s '
        + 'references/integration.md, or check the permissions of the directory.', 1);
    } catch (refusal) {
      throw Object.assign(refusal, { closedDirectory: true, cause: error });
    }
  }
  try { processDeps.unlinkSync(probe); } catch { /* a probe name is never a lock */ }
  throw error;
}

// The lock directory made by a checked walk that wraps the file error as `cause`.
export function openLockDirectory(ensure, directory) {
  try { ensure(); }
  catch (error) {
    try { if (error.cause) refuseClosedDirectory(error.cause, directory); }
    catch (refusal) { if (refusal.closedDirectory) throw refusal; }
    throw error;
  }
}

// For a command whose first write is this lock: a closed directory then proves nothing was written.
export function beforeFirstWrite(lock, body) {
  let entered = false;
  try {
    return lock(() => { entered = true; return body(); });
  } catch (error) {
    if (!entered && error.closedDirectory) error.preWork ??= { reason: 'directory_not_writable', next: 'correct_request' };
    throw error;
  }
}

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
  if (processDeps.platform === 'linux') {
    try {
      // /proc/<pid>/stat's second field (comm) may contain spaces and
      // parentheses — parse everything after its CLOSING paren, then split:
      // field 3 (state) is index 0 there, so field 22 (starttime) is 19.
      const stat = processDeps.readFileSync(`/proc/${pid}/stat`, 'utf8');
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

// The start-time fingerprint of any pid: a string, null when no such process, undefined when this
// platform cannot tell. `runs cancel` compares it with the one recorded at spawn before it signals.
export function processFingerprint(pid) {
  return processStartTimeUncached(pid);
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
  try { processDeps.kill(pid, 0); } catch (e) { return e && e.code === 'ESRCH' ? 'dead' : 'unknown'; }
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
// Residual risk: a HARD kill inside the few-syscall guard window strands
// `<path>.reclaim`. stealStaleGuard (below) takes such a guard over when its
// recorded owner is provably dead (ESRCH) and it names this path. Manual
// removal of the guard file is still needed when the owner is live or
// undeterminable (EPERM, or a reused pid that still answers), or when the
// guard body stays unparseable or names another path: those are refused as busy.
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
// corpse, final create hit EEXIST — including a Windows transient name
// conflict whose evidence-gated retry still lost) — caller must busy-refuse
// (or, for withMutexAt, retry its acquire loop).
export function claimReclaimedPath(p, corpseToken, body, corpseParsed) {
  const guardPath = p + '.reclaim';
  const guardBody = JSON.stringify({ pid: process.pid, token: newLockToken(), target: p }) + '\n';
  let held = false;
  try {
    try {
      processDeps.writeFileSync(guardPath, guardBody, { flag: 'wx' });
      held = true;
    } catch (e) {
      if (e.code !== 'EEXIST') {
        // Evidence-gated Windows transient name conflict: retried briefly after a
        // successful directory probe; false means the retry lost to EEXIST and
        // the guard is therefore occupied (handled identically below). Any
        // persistent failure rethrows the original error.
        if (retryExclusiveCreate(processDeps, guardPath, guardBody, e)) held = true;
      }
      if (!held) {
        // Round 16: guard already exists. Before refusing, judge it — a HARD
        // kill inside the guarded section (the residual risk documented above)
        // strands the guard FOREVER, since its owner never runs the finally,
        // and every future reclaim then busy-refuses at this EEXIST. A guard
        // whose recorded owner is PROVABLY dead is that remnant — steal it and
        // retry the create once. Losing the steal (live/undeterminable owner,
        // or a sibling thief) or the retry is the same busy outcome as before.
        if (!stealStaleGuard(guardPath, p)) return false;
        try {
          processDeps.writeFileSync(guardPath, guardBody, { flag: 'wx' });
          held = true;
        } catch (e2) {
          if (e2.code === 'EEXIST') return false; // another claimant created its guard first — it won
          if (retryExclusiveCreate(processDeps, guardPath, guardBody, e2)) held = true;
          else return false; // the evidence-gated retry lost to EEXIST — another claimant won
        }
      }
    }
    // Fresh re-read UNDER the guard: the earlier read is stale by definition
    // now (acquiring the guard took real time) — a sibling reclaimer may have
    // fully reclaimed in that window.
    let cur = null;
    try { cur = JSON.parse(processDeps.readFileSync(p, 'utf8')); } catch { /* ENOENT or still torn */ }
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
    if (reclaimPauseMs > 0) processDeps.sleep(reclaimPauseMs);
    try { processDeps.unlinkSync(p); } catch { /* raced away — the exclusive create below decides */ }
    try {
      processDeps.writeFileSync(p, body, { flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') return false; // lost the create race — not the holder
      if (!retryExclusiveCreate(processDeps, p, body, e)) return false; // the evidence-gated retry lost to EEXIST — not the holder
    }
    return true;
  } finally {
    // Released on EVERY path (normal, refusal, throw) — but only if THIS
    // caller held the guard: returning false on the EEXIST steal path leaves
    // someone else's guard untouched.
    if (held) {
      try { processDeps.unlinkSync(guardPath); } catch { /* already gone */ }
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
  try { processDeps.kill(pid, 0); return false; } catch (e) { return !!(e && e.code === 'ESRCH'); }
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
    if (waited) processDeps.sleep(20);
    try { guard = JSON.parse(processDeps.readFileSync(guardPath, 'utf8')); } catch { /* torn, or not yet written */ }
  }
  if (!guard || guard.target !== p || !guardOwnerDead(guard.token)) return false;
  const stolenPath = guardPath + '.steal';
  try { processDeps.renameSync(guardPath, stolenPath); } catch { return false; } // another thief took it first
  let stolen = null;
  try { stolen = JSON.parse(processDeps.readFileSync(stolenPath, 'utf8')); } catch { /* empty/short copy — the bytes went elsewhere */ }
  if (!stolen || stolen.token !== guard.token || stolen.target !== guard.target) {
    // Bytes taken aren't the guard we judged — either we lost the Windows
    // concurrent-rename lottery (empty copy) or the content changed between
    // judgment and take. Best-effort repair: put the taken bytes back (a
    // live owner's guard must not stay vanished), unless they're an empty
    // copy — restoring that would park junk ON the guard path and wedge the
    // next claimant's exclusive create.
    if (stolen) {
      try { processDeps.renameSync(stolenPath, guardPath); } catch { /* nothing safe to restore */ }
    } else {
      try { processDeps.unlinkSync(stolenPath); } catch { /* already gone */ }
    }
    return false;
  }
  try { processDeps.unlinkSync(stolenPath); } catch { /* junk at worst — the guard PATH is what mattered */ }
  return true;
}

export function releaseTokenChecked(p, token) {
  let cur = null;
  try { cur = JSON.parse(processDeps.readFileSync(p, 'utf8')); } catch { return; }
  if (cur.token !== token) return;
  try { processDeps.unlinkSync(p); } catch { /* raced away */ }
}

// A long-lived process (the MCP server) drops the memo between calls: pids are reused.
export function forgetProcessStartTimes() {
  PROC_START_TIME_CACHE.clear();
}
