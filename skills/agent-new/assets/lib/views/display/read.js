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

let journalEntriesForDisplay = journalEntries;

export function setReadDisplayDepsForTests({ journalEntries: readJournal = journalEntries } = {}) {
  const previous = journalEntriesForDisplay;
  journalEntriesForDisplay = readJournal;
  return () => { journalEntriesForDisplay = previous; };
}

export function cmdTree() {
  // Drain the settlement outbox before the journal read below (round 16):
  // the figures this command prints are journal-derived, so a stranded
  // settlement must land first — in an unbudgeted tree nothing else
  // would ever replay it. Never throws; a failed drain leaves the
  // sidecar for the next replay point and the read below still degrades
  // safely under a live mutex.
  replayPendingSettlements();
  const root = args._[0] || null;
  const all = walkMeta().filter((a) => !root || a === root || a.startsWith(root + '/'));
  if (all.length === 0) {
    // Round 19 (review P2-4): a root-level failed birth is exactly the
    // scenario with NO passport — so an empty tree is when it is MOST
    // likely the only thing to show, and returning "(no agents yet)" before
    // reading the journal hid it completely. Report the same root-failed-
    // birth lines cmdCost() prints, then return; a project with literally
    // no journal yet skips the check entirely (existsSync guard) so a cold
    // empty tree never pays the journal-mutex-token cost for a file that
    // cannot hold anything. A SCOPED `tree <root>` keeps the plain
    // "(no agents yet)" (only the unscoped tree has a session root whose
    // failed births are reportable).
    if (!root && existsSync(journalPath())) {
      let journal = null;
      try {
        journal = journalEntriesForDisplay();
      } catch (e) {
        if (!(e instanceof MutexTimeoutError)) throw e;
        // Same degrade posture as the non-empty path below: the journal
        // mutex is held by a concurrent section — show nothing journal-
        // derived rather than failing the whole cold `tree`.
      }
      if (journal) {
        const liveAddresses = new Set(walkMeta());
        const rootFb = failedBirthKnownCost(null, journal, liveAddresses);
        if (rootFb.calls > 0) {
          console.log(`(+${rootFb.calls} root-level failed birth${rootFb.calls === 1 ? '' : 's'} priced in the journal at $${rootFb.cost.toFixed(4)} — no passport exists to attach them to)`);
        }
        const rootOrphans = rootOrphanUnknownCount(journal);
        if (rootOrphans > 0) {
          console.log(`(root-level failed births with unknown cost: ${rootOrphans} — tree-wide budget caps can no longer be trusted)`);
        }
        if (rootFb.calls > 0 || rootOrphans > 0) return;
      }
    }
    console.log('(no agents yet)');
    return;
  }
  // Display-only journal read (same reasoning as printSendResult): under
  // a live journal-mutex contender, degrade to passport-only output
  // instead of failing the whole `tree` — only the journal-derived
  // figures vanish for this render.
  let journal = null; // null = degraded: MutexTimeoutError, fall back to passport mirrors
  try {
    journal = journalEntriesForDisplay(); // one read for every node's figures + orphan flags + the root line
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw e;
    console.error("[agent-tree] couldn't read the cost journal (the journal mutex is still held by a concurrent section) — showing passport-mirror ledgers only; the per-node figures and orphan flags are temporarily journal-unavailable. The tree itself is unaffected.");
  }
  if (journalCorruption) warnJournalCorruption();
  // Round 18 (Finding 3): GLOBAL, not `all` (which is root-filtered) —
  // failedBirthKnownCost() reads absence from this set as "failed birth",
  // same reasoning as cmdCost's own liveAddresses (round 17): a live
  // sibling outside a `tree <root>` scope must never be mistaken for a
  // failed birth of that root.
  const liveAddressesAll = new Set(walkMeta());
  for (const addr of all) {
    const meta = readMeta(addr);
    const depth = segCount(addr) - (root ? segCount(root) : 0);
    const indent = '  '.repeat(Math.max(depth - (root ? 0 : 1), 0));
    // Journal-derived (see nodeLedgerFromJournal) so a cost acknowledge
    // is visible here the moment it lands; degraded mutex-timeout path
    // shows the passport mirrors instead.
    const led = journal ? nodeLedgerFromJournal(addr, journal)
      : { cost: meta.ledger.cost_usd, calls: meta.ledger.calls, unknown: meta.ledger.unknown_cost_calls || 0 };
    // Round 18 (Finding 3): fold in this node's own KNOWN-cost failed
    // child births (see meta.js's foldFailedBirthCost) — cmdCost already
    // did this; `tree` used to stop at the raw node ledger, showing
    // $0.0100/1 call for a scope `cost` correctly reported at
    // $0.2600/2 calls for the exact same known $0.25 failed birth.
    const fb = journal ? failedBirthKnownCost(addr, journal, liveAddressesAll) : { cost: 0, calls: 0 };
    const folded = foldFailedBirthCost(led, fb);
    const unknownFlag = folded.unknown > 0 ? '+?' : '';
    // orphan_unknown_cost_calls (failed birth / failed session-new —
    // never got a session entry to attach cost to) gates
    // subtreeHasUnknownCost() the same as ledger.unknown_cost_calls, but
    // wasn't shown anywhere cold — this scope could already be
    // budget-cap-untrustworthy with no visible sign why. Kept as its own
    // marker, not folded into "+?": the two mean different things (a
    // booked call with no figure vs. a call with no session at all) and
    // shouldn't read as the same warning. The count is now derived from
    // the cost journal (nodeOrphanUnknownCount), which the legacy
    // counter mirrors.
    const orphanCount = journal ? nodeOrphanUnknownCount(addr, journal) : 0;
    const orphanFlag = orphanCount > 0 ? `+orphan(${orphanCount})` : '';
    const birthFlag = folded.failedBirthCalls > 0 ? `+birth(${folded.failedBirthCalls}:$${folded.failedBirthCost.toFixed(4)})` : '';
    console.log(`${indent}${addr}  [${meta.state}, $${folded.cost.toFixed(4)}${unknownFlag}${orphanFlag}${birthFlag}, ${folded.calls} calls]${busyLabel(addr)}`);
  }
  // Round 19 (review P2-4): the non-empty tree already reported UNKNOWN-cost
  // root failed births (round 18) but silently dropped KNOWN-cost ones —
  // cmdCost reports both buckets. Same line cmdTree's empty-tree branch
  // above prints.
  const rootFb = journal ? failedBirthKnownCost(null, journal, liveAddressesAll) : { cost: 0, calls: 0 };
  if (rootFb.calls > 0) {
    console.log(`(+${rootFb.calls} root-level failed birth${rootFb.calls === 1 ? '' : 's'} priced in the journal at $${rootFb.cost.toFixed(4)} — no passport exists to attach them to)`);
  }
  const rootOrphans = journal ? rootOrphanUnknownCount(journal) : 0;
  if (rootOrphans > 0) {
    console.log(`(root-level failed births with unknown cost: ${rootOrphans} — tree-wide budget caps can no longer be trusted)`);
  }
}

export function cmdStatus() {
  const address = args._[0];
  if (!address) die('Usage: status <address>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  console.log(JSON.stringify(meta, null, 2));
  const busy = busyLabel(address);
  if (busy) console.log('liveness:' + busy.trim());
  if (existsSync(dialogPath(address))) {
    const tail = readFileSync(dialogPath(address), 'utf8').slice(-1500);
    console.log('\n--- tail of dialog.md ---\n' + tail);
  }
}

// `--n` for every tail-style read (log, runs), in ONE place because the two had
// drifted: `--n 0` meant "everything" in one and silently 20 in the other (0 is
// falsy). 0 is "no limit" — what someone typing it actually intends.
function tailCount(fallback = 20) {
  if (args.n === undefined || args.n === true) return fallback;
  if (typeof args.n !== 'string' || args.n.trim() === '') die('--n requires a value: --n <N> (0 = no limit)', 1);
  const n = Number(args.n);
  if (!Number.isInteger(n) || n < 0) die('--n must be a non-negative whole number (0 = no limit)', 1);
  return n;
}

export function cmdLog() {
  const address = args._[0];
  if (!address) die('Usage: log <address> [--n N]', 1);
  if (!existsSync(dialogPath(address))) die(`"${address}" has no dialog.md yet.`, 3);
  const n = tailCount();
  const entries = readFileSync(dialogPath(address), 'utf8').split(/\n---\n/).filter(Boolean);
  console.log(n === 0 ? entries.join('\n---\n') : entries.slice(-n).join('\n---\n'));
}

export function cmdRuns() {
  const addressArg = args._[0];
  // Keyed on runs.jsonl, NOT on the passport: a failed birth dies
  // before the passport is written, leaving a ledger for an address
  // that no longer appears in the tree. That's the one call class
  // where money was spent and no node exists — the most worth reading,
  // and previously unreachable by either form of this command.
  const targets = addressArg ? [addressArg] : walkMeta('', 'runs.jsonl');
  const rows = [];
  for (const addr of targets) {
    const hasNode = !!readMeta(addr);
    if (!hasNode && !existsSync(runsPath(addr))) die(`Agent "${addr}" not found, and no call ledger exists for that address.`, 3);
    // Marked rather than hidden: an address in `runs` that `tree` never
    // shows would otherwise read as a tree inconsistency instead of as
    // what it is.
    rows.push(...readRuns(addr, 0).map((r) => (hasNode ? r : { ...r, orphan: true })));
  }
  // Sorted ACROSS agents, then limited — the whole question is "what
  // ran last", and per-agent slicing answered a different one: it
  // grouped by address, so a later call could print above an earlier
  // one, and `--n 2` over three agents printed six rows.
  rows.sort((a, b) => String(a.started || '').localeCompare(String(b.started || '')));
  const n = tailCount();
  const limited = n > 0 ? rows.slice(-n) : rows;
  if (args.json) { console.log(JSON.stringify(limited, null, 2)); return; }
  if (limited.length === 0) { console.log('(no backend calls recorded yet)'); return; }
  const head = ['agent', 'started', 'call', 'session', 'brief', 'outcome'];
  const cells = limited.map((r) => [
    r.agent + (r.orphan ? ' (no node)' : ''),
    (r.started || '?').replace('T', ' ').slice(0, 16),
    r.call || '?',
    r.session || '?',
    r.brief || '—',
    r.outcome === 'unknown'
      ? 'UNKNOWN — no terminal record, the executor may still have finished'
      : `${r.outcome}${r.cost_usd ? ` ($${r.cost_usd.toFixed(4)})` : ''}`,
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}

// COLD read — zero backend calls, zero writes. Same table/column-width
// computation pattern as sessionList/contactsList.
