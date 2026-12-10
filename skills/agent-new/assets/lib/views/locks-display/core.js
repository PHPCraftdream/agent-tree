import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { META_ROOT, metaDir } from '../../foundation/state.js';
import { lockStaleMs, tokenLiveness, tokenPid } from '../../coordination/locks-core.js';
import { cellGitOrphanSuspected, cellGitOrphanSuspectedPath, cellGitOrphanActiveMarkerPaths } from '../../foundation/git.js';

// Scan ALL per-session locks of an address (cold read). Also disposes the
// pre-sessions `_meta/<address>/lock.json`, which locked the whole ADDRESS
// and serialized away the concurrency sessions exist for: no writer
// recreates it after an upgrade, so unlink on sight, ignore its content.
// Round 15 also surfaces what a hard kill can strand beside the locks: a
// `<lock>.reclaim` guard (claimReclaimedPath admits a no-finally kill leaves
// it forever — invisible before, so `locks list` couldn't explain a
// busy-refused reclaim) and a `<lock>.orphan-suspected` sidecar
// (markLockSuspectedOrphan's second, independent durable signal).
export function lockEntries(address) {
  const legacy = pathJoin(metaDir(address), 'lock.json');
  if (existsSync(legacy)) { try { unlinkSync(legacy); } catch { /* raced gone */ } }
  return lockEntriesReadOnly(address);
}

// The same scan with no side effects. Use it wherever a check must leave the
// tree untouched (migrate's refusal path).
export function lockEntriesReadOnly(address) {
  const out = [];
  // Round 18 (review P2, half): the cell-level git-suspected-orphan marker
  // (git.js's fail-closed "a git tree-kill could not be confirmed — the
  // process may still be mutating this cell") was invisible to every
  // operator surface: this function enumerated session locks, the orphan
  // sidecar, and reclaim guards, but never the marker. It is checked
  // BEFORE the locks/-dir early return below on purpose: the marker lives
  // directly in _meta/<address>/, not in locks/, and a cell can be flagged
  // with no lock file present at all. The row deliberately does NOT reuse
  // the session-level suspectedOrphan/stale:false classification:
  // stale:true keeps it out of sessionLockLive()/busy gating entirely (it
  // is not a session lock — admission itself refuses the whole cell), and
  // the dedicated gitOrphanSuspected field gets its own busyLabel/
  // sessionBusyLabel wording whose remedy is deleting the marker file,
  // never `locks release --force` (which cannot clear this marker).
  // Round 19 (review P2): the row now carries `paths` — EVERY currently-
  // active marker location (cellGitOrphanActiveMarkerPaths) — and the
  // remedy in the busy labels is the new `locks clear-git-orphan
  // <address> --force` verb instead of manual deletion (a fallback-only
  // flag has no primary marker file to delete by hand).
  if (cellGitOrphanSuspected(address)) {
    out.push({
      session: '.git-suspected-orphan',
      call: 'git-suspected-orphan-marker',
      ageMin: '?',
      pid: null,
      suspectedOrphan: false,
      stale: true,
      gitOrphanSuspected: true,
      path: cellGitOrphanSuspectedPath(address),
      // Round 19 (review P2): EVERY currently-active marker location — a
      // fallback-only flag has its marker in the OS tempdir and no primary
      // file to name, which is exactly what the old single `path` field hid.
      paths: cellGitOrphanActiveMarkerPaths(address),
      status: 'git-suspected-orphan',
    });
  }
  const dir = pathJoin(metaDir(address), 'locks');
  if (!existsSync(dir)) return out;
  const names = readdirSync(dir);
  for (const f of names) {
    if (!f.endsWith('.json')) continue;
    let lock = null;
    try { lock = JSON.parse(readFileSync(pathJoin(dir, f), 'utf8')); } catch { /* torn write under a hard kill */ }
    const startedMs = lock ? Date.parse(lock.started_at) : NaN;
    const unreadable = Number.isNaN(startedMs);
    const pastCeiling = unreadable || (Date.now() - startedMs) > lockStaleMs(lock);
    // suspectedOrphan overrides the whole classification (round 14): the
    // timeout that set the flag means the recorded pid proves nothing (the
    // killed process tree may still be running), so this lock is never
    // 'reclaimable', never "safe to ignore" (stale stays false), and shows
    // its own status until `locks release --force` clears it. The liveness
    // probe is skipped — its outcome can't change the verdict, and skipping
    // keeps `locks list` free of a ~1s external liveness probe. Round 15: the
    // `<lock>.orphan-suspected` SIDECAR counts as the same flag — written
    // independently of the whole-file rewrite, so it can be present when the
    // in-lock flag is not (a failed rewrite, a torn lock body).
    const orphan = !!(lock && lock.suspectedOrphan) || existsSync(pathJoin(dir, f + '.orphan-suspected'));
    // SAME liveness rule the real reclaim path applies: past its ceiling a
    // lock counts stale only when its owner is provably gone (dead pid, or a
    // reused pid whose start time no longer matches) — previously this was
    // purely time-based, so tree/status/session list could label a lock
    // "stale ... safe to ignore" that acquireLock still refused to take
    // because the owner is alive; display and the real reclaim decision must
    // agree. 'unknown' (undeterminable) counts as NOT stale, matching the
    // reclaim path.
    const liveness = orphan ? 'alive' : (unreadable ? 'dead' : (pastCeiling ? tokenLiveness(lock.token) : 'alive'));
    out.push({
      session: f.slice(0, -'.json'.length),
      call: (lock && lock.call) || '?',
      ageMin: unreadable ? '?' : Math.max(0, Math.floor((Date.now() - startedMs) / 60000)),
      pid: tokenPid(lock && lock.token),
      suspectedOrphan: orphan,
      status: orphan ? 'suspected-orphan' : unreadable || liveness === 'dead' ? 'reclaimable' : liveness === 'unknown' ? 'unknown' : 'live',
      stale: !orphan && (unreadable || (pastCeiling && liveness === 'dead')),
    });
  }
  // Round 15 (Finding 5), reshaped in round 16: stranded `<lock>.reclaim`
  // guards — claimReclaimedPath deletes its guard in a finally, but a HARD
  // kill inside the few-syscall guard window leaves it behind forever, and
  // every future stale-reclaim of that path busy-refuses at the guard's
  // EEXIST with nothing on screen saying why. Associate each guard with its
  // lock/session via the guard's own `target` field (claimReclaimedPath
  // writes { pid, token, target }); fall back to the guard's filename, which
  // encodes the same path. A guard on a MUTEX file (target/filename ending
  // `.mutex` — `_cell.mutex`, `_lifecycle.mutex`) is NOT a session lock: the
  // old generic row made `locks release <addr> _cell.mutex --force` look
  // like the remedy while that command built `locks/_cell.mutex.json.reclaim`
  // — a path that never exists — and exited 1 with the guard untouched.
  // Mutex guards get their own call/status so the printed command works
  // (locksRelease clears `<name>.reclaim` directly for `.mutex` names).
  // Guard rows keep stale: true — out of sessionLockLive/busy gating: a
  // stranded guard wedges RECLAIMS, it does not make a session busy.
  for (const f of names) {
    if (!f.endsWith('.reclaim')) continue;
    let guard = null;
    try { guard = JSON.parse(readFileSync(pathJoin(dir, f), 'utf8')); } catch { /* torn guard body — still residue */ }
    const target = guard && typeof guard.target === 'string' ? guard.target : null;
    const guardName = target ? target.split(/[\\/]/).pop() : f.slice(0, -'.reclaim'.length);
    const mutexGuard = guardName.endsWith('.mutex');
    out.push({
      session: mutexGuard ? guardName : guardName.replace(/\.json$/, ''),
      call: mutexGuard ? 'mutex-reclaim-guard' : 'reclaim-guard',
      ageMin: '?', // the guard body carries no timestamp
      pid: guard && typeof guard.pid === 'number' && Number.isInteger(guard.pid) && guard.pid > 0 ? guard.pid : tokenPid(guard && guard.token),
      suspectedOrphan: false,
      stale: true,
      guard: true,
      mutexGuard,
      status: mutexGuard ? 'mutex-reclaim-guard-stranded' : 'reclaim-guard-stranded',
    });
  }
  // Round 16 (P3): an `.orphan-suspected` sidecar whose lock file is GONE — a
  // kill between locksRelease's two unlinks, or a manual removal. The `.json`
  // loop above never sees it (no lock to read) and admission (acquireLock's
  // pre-create sidecar check) refuses on it, so hiding it made `locks list`
  // useless for exactly the state that blocks the session.
  for (const f of names) {
    if (!f.endsWith('.orphan-suspected')) continue;
    const lockFile = f.slice(0, -'.orphan-suspected'.length);
    if (names.includes(lockFile)) continue; // lock present — its own row already carries the flag
    let sidecar = null;
    try { sidecar = JSON.parse(readFileSync(pathJoin(dir, f), 'utf8')); } catch { /* torn sidecar — still residue */ }
    out.push({
      session: lockFile.replace(/\.json$/, ''),
      call: 'orphan-suspected-sidecar',
      ageMin: '?',
      pid: tokenPid(sidecar && sidecar.token),
      suspectedOrphan: true,
      // Round 16b: NOT stale — the same classification the in-lock-flag row
      // gets (suspectedOrphan overrides the stale/reclaimable classification;
      // see the .json loop above). stale:true here made busy labels print
      // "process likely died, safe to ignore" about a flag whose whole
      // meaning is that the killed process may STILL be running, and let
      // sessionLockLive() wave `session close`/`session new --from` through
      // beside a state admission itself refuses. Same flag, same verdict,
      // same must-be-force-cleared handling.
      stale: false,
      status: 'suspected-orphan',
    });
  }
  return out;
}

// Round 16 (P2): stranded `<mutex>.reclaim` guards in the ROOT `_meta/locks/`
// dir — `_root.mutex`/`_config.mutex`/`_cost-journal.mutex` live there, and
// walkMeta('', 'locks') never yields the root itself (no prefix), so a
// stranded guard there was invisible everywhere. Same residue lockEntries()
// surfaces for per-address locks/, at a path with no address of its own.
// Only guards are surfaced: the mutex files themselves are ordinary
// transient state, not residue.
export function rootLockGuardEntries() {
  const dir = pathJoin(META_ROOT, 'locks');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.reclaim')) continue;
    let guard = null;
    try { guard = JSON.parse(readFileSync(pathJoin(dir, f), 'utf8')); } catch { /* torn guard body — still residue */ }
    const mutexName = guard && typeof guard.target === 'string' ? guard.target.split(/[\\/]/).pop() : f.slice(0, -'.reclaim'.length);
    out.push({
      session: mutexName,
      call: 'mutex-reclaim-guard',
      ageMin: '?',
      pid: guard && typeof guard.pid === 'number' && Number.isInteger(guard.pid) && guard.pid > 0 ? guard.pid : tokenPid(guard && guard.token),
      status: 'mutex-reclaim-guard-stranded',
    });
  }
  return out;
}

// Node annotation for tree/status: ALL in-flight sessions in ONE bracket,
// e.g. ' [busy: send/main, started 2m ago; up/task-a, started 1m ago]'. A
// stranded reclaim guard (round 15) gets its own honest wording — not a
// stale lock, NOT "safe to ignore": it wedges future reclaims until
// force-cleared. Round 16b: an orphan-suspect row (in-lock flag or
// sidecar-only) is checked BEFORE stale, whatever stale says — its meaning
// is that the killed call's process may STILL be running, so it must never
// fall through to the generic "stale ... safe to ignore" corpse wording; it
// gets the same force-clear-to-recover wording suspectedOrphanDie uses.
// Round 18: a gitOrphanSuspected row (the cell-level git-suspected-orphan
// marker) is checked FIRST — its remedy is deleting the marker file, never
// `locks release --force`, which cannot clear it. `entries` defaults to the
// listing that deletes legacy lock.json; read-only callers pass lockEntriesReadOnly().
export function busyLabel(address, entries = lockEntries(address)) {
  const parts = entries.map((e) => e.gitOrphanSuspected
    ? `git-suspected-orphan cell: an earlier git supervisor tree-kill could not be confirmed — a process may still be mutating this cell's files, and every send/up/relay/compact/session new on it is refused (active marker${e.paths.length === 1 ? '' : 's'}: ${e.paths.join(', ')}); clear (only after confirming it is really gone): locks clear-git-orphan ${address} --force`
    : e.guard
    ? `stranded reclaim guard on ${e.session} (pid ${e.pid == null ? '?' : e.pid}) — wedges reclaims of this path; clear: locks release ${address} ${e.session} --force`
    : e.suspectedOrphan
      ? `suspected-orphan lock: ${e.call}/${e.session} — the killed call's process may still be running; if you have confirmed it is really gone, clear: locks release ${address} ${e.session} --force`
      : e.stale
        ? `stale lock: ${e.call}/${e.session}, started ${e.ageMin}m ago — process likely died, safe to ignore`
        : `${e.call}/${e.session}, started ${e.ageMin}m ago`);
  return parts.length ? ` [busy: ${parts.join('; ')}]` : '';
}

// True only while THIS session holds a parseable, not-stale lock — gates
// `session close` and `session new --from`, where racing a running call's
// completion write (or copying a mid-append transcript) must be refused.
export function sessionLockLive(address, session) {
  return lockEntries(address).some((e) => e.session === session && !e.stale);
}

// Per-session counterpart of busyLabel for `session list` rows. Round 16b:
// suspectedOrphan is checked before stale, same as busyLabel — an
// orphan-suspect row is never described as a "safe to ignore" corpse.
// Round 18: a gitOrphanSuspected row (cell-level marker) gets the
// marker-deletion wording, same first-priority check.
export function sessionBusyLabel(address, session) {
  const e = lockEntries(address).find((x) => x.session === session);
  if (!e) return '';
  if (e.gitOrphanSuspected) return ` [git-suspected-orphan cell: a git tree-kill could not be confirmed — a process may still be mutating this cell's files (active marker${e.paths.length === 1 ? '' : 's'}: ${e.paths.join(', ')}); clear (only after confirming it is really gone): locks clear-git-orphan ${address} --force]`;
  if (e.guard) return ` [stranded reclaim guard — wedges reclaims of "${session}"; clear: locks release ${address} ${session} --force]`;
  if (e.suspectedOrphan) return ` [suspected-orphan lock: ${e.call} — the killed call's process may still be running; if you have confirmed it is really gone, clear: locks release ${address} ${session} --force]`;
  return e.stale
    ? ` [stale lock: ${e.call}, started ${e.ageMin}m ago — process likely died, safe to ignore]`
    : ` [busy: ${e.call}, started ${e.ageMin}m ago]`;
}
