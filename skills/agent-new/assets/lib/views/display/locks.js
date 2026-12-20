import { mkdirSync, readFileSync, appendFileSync, existsSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  LIMIT_FIELDS,
  EngineDie, die, MutexTimeoutError,
  parseNumberArg, parseBudgetArg, parseLimitFieldValue, parseTaskVars,
  args, sub,
  META_ROOT,
  isSafeShortName, assertValidAddress, assertValidName, caseInsensitiveNameClash, requireFlagValue,
  tasksDir, tasksDoneDir,
  metaDir, dialogPath, lockPath, writeJsonAtomic,
} from '../../foundation/state.js';
import { withConfigMutex, tokenPid, withCellMutex } from '../../coordination/locks-core.js';
import { lockEntries, rootLockGuardEntries, busyLabel, sessionBusyLabel } from '../locks-display.js';
import { readMeta, updateMeta, readConfig, writeConfig, segCount, walkMeta, stamp, runsPath, readRuns, foldFailedBirthCost } from '../../coordination/meta.js';
import { inSubtree } from '../../foundation/state.js';
import {
  journalEntryTaints, withJournalMutex, journalEntries, warnJournalCorruption, journalCorruption,
  nodeOrphanUnknownCount, rootOrphanUnknownCount, failedBirthKnownCost, replayPendingSettlements,
  ensureJournalMigratedLocked, journalEntriesLocked, readCostJournalLocked, journalAppendLocked,
  nodeLedgerFromJournal, journalPath,
} from '../../coordination/journal.js';
import { commitCell, cellGitOrphanSuspected, cellGitOrphanActiveMarkerPaths, clearCellGitOrphanSuspected } from '../../foundation/git.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBriefLocked, composeBrief, listTaskBriefs, resolveTaskFile, assertNoOpenSlugClash,
} from '../../work/tasks.js';
import { sessionNew, sessionClose } from '../../lifecycle/session-lifecycle.js';

import { emitJson } from '../json.js';

let unlinkSyncImpl = unlinkSync;
let clearCellGitOrphanSuspectedImpl = clearCellGitOrphanSuspected;

export function setLocksDisplayDepsForTests({ unlinkSync: unlink = unlinkSync, clearCellGitOrphanSuspected: clear = clearCellGitOrphanSuspected } = {}) {
  const previous = { unlinkSync: unlinkSyncImpl, clearCellGitOrphanSuspected: clearCellGitOrphanSuspectedImpl };
  unlinkSyncImpl = unlink;
  clearCellGitOrphanSuspectedImpl = clear;
  return () => {
    unlinkSyncImpl = previous.unlinkSync;
    clearCellGitOrphanSuspectedImpl = previous.clearCellGitOrphanSuspected;
  };
}

// `scope` (an agent's own node): lists only that subtree when no address is given.
export function cmdLocks({ scope = null } = {}) {
  if (sub === 'list') return locksList(scope);
  if (sub === 'release') return locksRelease();
  if (sub === 'clear-git-orphan') return locksClearGitOrphan();
  die('Usage: locks list [address] [--json] | locks release <address> <session> --force | locks clear-git-orphan <address> --force   (a session name ending in .mutex clears that mutex\'s stranded reclaim guard; use address "(root)" for the root-level mutexes)', 1);
}

// One listed lock. JSON keys are these (see json-output.md); paths is null when the lock has none.
function lockRow(agent, e) {
  return { agent, session: e.session, call: e.call, age_min: e.ageMin, pid: e.pid ?? null, status: e.status, paths: e.paths ?? null };
}

// Same table convention as taskList/sessionList: two-space-padded
// columns. status is the 4-state answer of the SAME liveness rule the
// reclaim path applies — 'live' (held by its owner, in flight or past
// ceiling with the owner still the same live process), 'reclaimable'
// (torn, or past ceiling with the owner provably gone), 'unknown'
// (owner liveness undeterminable — the engine will NOT reclaim these on
// its own).
function locksList(scope = null) {
  const addressArg = args._[1];
  // Round 15: also walk addresses that have a locks/ dir but no
  // passport — a suspected-orphan BIRTH (Finding 2) leaves exactly that
  // state: the passport was never written, and the whole point of the
  // surviving lock is that `locks list` / `locks release --force` can
  // still see and clear it. (walkMeta's marker check is a plain
  // existsSync, so 'locks' matches the per-address locks/ DIRECTORY;
  // the _meta/locks root dir itself is never pushed since the root
  // carries no prefix.)
  const rootOnly = addressArg === '(root)';
  const targets = (addressArg && !rootOnly ? [addressArg] : [...new Set([...walkMeta(), ...walkMeta('', 'locks')])].sort())
    .filter((a) => !scope || inSubtree(scope, a));
  const rows = [];
  for (const addr of targets) {
    const entries = lockEntries(addr);
    // Round 15: a passport is no longer required to LIST an address
    // that has lock entries (the failed-birth orphan case above).
    // Everything else stays as it was: an explicitly-named unknown
    // address dies (3); a walked directory with a leftover empty
    // locks/ dir and no passport is nothing listable and is skipped.
    if (!readMeta(addr) && entries.length === 0) {
      if (addressArg && !rootOnly) die(`Agent "${addr}" not found.`, 3);
      continue;
    }
    for (const e of entries) rows.push(lockRow(addr, e));
  }
  // Round 16 (P2): root-level `_meta/locks/` guards, under the
  // pseudo-address `(root)` — the same address `locks release (root)
  // <mutex> --force` takes.
  if (!scope && (!addressArg || rootOnly)) {
    for (const e of rootLockGuardEntries()) rows.push(lockRow('(root)', e));
  }
  if (args.json) { emitJson({ scope: addressArg ?? scope ?? null, locks: rows }); return; }
  if (rows.length === 0) { console.log('(no locks present)'); return; }
  const head = ['agent', 'session', 'call', 'age(min)', 'pid', 'status'];
  const cells = rows.map((r) => [r.agent, r.session, r.call, String(r.age_min), r.pid == null ? '-' : String(r.pid), r.status]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}

// Round 19 (review P2): the documented recovery for a git-suspected-orphan
// cell used to be "delete the marker file" — but a fallback-only flag has
// its marker in the OS tempdir (the refusal text named the primary path),
// and there was no CLI verb at all, so a fallback-only cell had no
// documented recovery path. This verb clears EXACTLY the currently-active
// marker locations (cellGitOrphanActiveMarkerPaths), under the cell mutex,
// and refuses without --force: clearing re-admits a cell whose git process
// may still be alive — the operator's confirmation is the whole point of
// the flag.
function locksClearGitOrphan() {
  const address = args._[1]; // args._[0] is the "clear-git-orphan" subcommand token itself
  if (!address) die('Usage: locks clear-git-orphan <address> --force', 1);
  assertValidAddress(address);
  if (args.force !== true) {
    die('Refusing: clearing a git-suspected-orphan flag re-admits a cell whose git process may still be alive and mutating its files — confirming it is really gone is the whole point of the flag. Re-run with --force only after you have confirmed the process is gone.', 1);
  }
  if (!cellGitOrphanSuspected(address)) {
    die(`"${address}" is not flagged git-suspected-orphan — nothing to clear.`, 1);
  }
  const before = cellGitOrphanActiveMarkerPaths(address);
  withCellMutex(address, 'locks clear-git-orphan', () => {
    clearCellGitOrphanSuspectedImpl(address);
  });
  const after = cellGitOrphanActiveMarkerPaths(address);
  if (after.length > 0) {
    // Never report success on a failed clear: the flag's whole meaning is
    // that admission is blocked until a human confirms safety — a silent
    // no-op here would tell the operator the cell is re-admitted while
    // every next call is still refused.
    die(`FAILED: "${address}" is still flagged git-suspected-orphan after the clear — still active: ${after.join(', ')}. The flag write/delete did not stick (filesystem error or a concurrent re-flag); fix and retry.`, 1);
  }
  console.log(`Cleared git-suspected-orphan for "${address}" — removed ${before.length === 1 ? 'marker' : 'markers'}:`);
  for (const p of before) console.log(`  ${p}`);
}

function locksRelease() {
  const address = args._[1];
  const name = args._[2];
  if (!address || !name) die('Usage: locks release <address> <session> --force', 1);
  // A name becomes a filename (locks/<name>.json) — same rules as one
  // address segment.
  assertValidName(name);
  if (args.force !== true) {
    die('Refusing: locks release is a manual override of the engine\'s own ownership tracking — it deletes a lock file with NO liveness or token check. Re-run with --force only once you are sure the holder is really gone.', 1);
  }
  // Round 16 (P2): a `.mutex` name is a MUTEX file (`_cell.mutex`,
  // `_lifecycle.mutex`, or a root-level `_root.mutex` / `_config.mutex`
  // / `_cost-journal.mutex` with address "(root)"), not a session — the
  // generic path below built `locks/<name>.json.reclaim`, a file that
  // never exists for a mutex guard, and died "nothing to release" with
  // the real guard (`locks/<name>.reclaim`) untouched. The guard is the
  // wedge; clear it.
  if (name.endsWith('.mutex')) return releaseMutexGuard(address, name);
  // lockPath validates the address shape (path safety) but the
  // passport is deliberately NOT required to exist: cleaning up an
  // orphaned lock after the agent itself is gone is exactly one of
  // this command's jobs.
  const p = lockPath(address, name);
  // Round 15 (Finding 5): the exact residue that can sit beside the
  // lock — claimReclaimedPath's `<lock>.reclaim` guard (a hard kill
  // mid-reclaim strands it, and every future stale-reclaim of this
  // path then wedges on its EEXIST) and markLockSuspectedOrphan's
  // `<lock>.orphan-suspected` sidecar. Force-releasing the lock deletes
  // BOTH with it — the documented manual cleaner must not leave the
  // wedging residue behind.
  const guardPath = p + '.reclaim';
  const sidecarPath = p + '.orphan-suspected';
  let holder = null;
  try { holder = JSON.parse(readFileSync(p, 'utf8')); } catch { /* torn or gone — still deletable */ }
  const holderPid = tokenPid(holder && holder.token);
  let lockWasPresent = true;
  try {
    unlinkSyncImpl(p);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    lockWasPresent = false;
    // The lock is gone, but the strandings survive independently of
    // it: removing them is a real release, not a no-op — only a path
    // with NOTHING on it has nothing to release.
    if (!existsSync(guardPath) && !existsSync(sidecarPath)) {
      die(`No lock file for session "${name}" of "${address}" — nothing to release.`, 1);
    }
  }
  let removedGuard = false;
  let removedSidecar = false;
  try { unlinkSyncImpl(guardPath); removedGuard = true; } catch { /* not present */ }
  try { unlinkSyncImpl(sidecarPath); removedSidecar = true; } catch { /* not present */ }
  console.error(`[agent-tree] WARNING: lock file ${p} was DELETED by manual override (--force), bypassing the engine's ownership checks.`
    + (lockWasPresent ? '' : ' The lock file itself was already gone; only the stranded residue beside it was removed.')
    + (removedGuard ? ' The stranded <lock>.reclaim guard was removed with it.' : '')
    + (removedSidecar ? ' The <lock>.orphan-suspected sidecar marker was removed with it.' : '')
    + (holderPid != null
      ? ` If process ${holderPid} is still running and mid-call, it will race whatever acquires "${name}" next — writes may be lost or duplicated.`
      : ` If the original holder is still running, it will race whatever acquires "${name}" next.`));
  console.log(`Released lock "${name}" of "${address}".`);
}

// Round 16 (P2): the working cleanup for a stranded `.reclaim` guard on
// a MUTEX file. Clears ONLY the guard — the mutex file itself is
// ordinary transient state the engine reclaims on its own once the
// guard is gone (claimReclaimedPath's dead-owner steal, or
// withMutexAt's deadline-bounded loop), and deleting a possibly LIVE
// mutex by hand is not this command's job.
function releaseMutexGuard(address, name) {
  assertValidName(name);
  if (address !== '(root)') assertValidAddress(address);
  const dir = address === '(root)' ? join(META_ROOT, 'locks') : join(metaDir(address), 'locks');
  const mutexPath = join(dir, name);
  const guardPath = mutexPath + '.reclaim';
  const hadGuard = existsSync(guardPath);
  const hadMutex = existsSync(mutexPath);
  if (!hadGuard && !hadMutex) {
    die(`No reclaim guard or mutex file for "${name}" of "${address}" — nothing to release.`, 1);
  }
  if (hadGuard) {
    try { unlinkSyncImpl(guardPath); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    console.log(`Removed reclaim guard ${guardPath}.`);
  } else {
    console.log(`No reclaim guard on ${mutexPath}.`);
  }
  if (!hadMutex) console.log(`The mutex file ${mutexPath} itself is not present.`);
  else console.log(`The mutex file ${mutexPath} was left in place — the engine reclaims it on its own once the guard is gone.`);
}

// `session` — manage an agent's named sessions. Subcommand is
// process.argv[3] (== `sub`, like config/limits); operands land in
// args._[1]/args._[2], since args._[0] is the subcommand token itself.
