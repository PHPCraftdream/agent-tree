// lib/display.js — read-only / display commands (tree, status, log, cost
// family, config, request-limit, limits, locks, session, contacts, task,
// runs). Split out of agent-tree.js (module split, see
// docs/plan-agent-tree.md).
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
} from './state.js';
import { withConfigMutex, tokenPid, withCellMutex } from './locks-core.js';
import { lockEntries, rootLockGuardEntries, busyLabel, sessionBusyLabel } from './locks-display.js';
import { readMeta, updateMeta, readConfig, writeConfig, segCount, walkMeta, stamp, runsPath, readRuns, foldFailedBirthCost } from './meta.js';
import {
  journalEntryTaints, withJournalMutex, journalEntries, warnJournalCorruption, journalCorruption,
  nodeOrphanUnknownCount, rootOrphanUnknownCount, failedBirthKnownCost, replayPendingSettlements,
  ensureJournalMigratedLocked, journalEntriesLocked, readCostJournalLocked, journalAppendLocked,
  nodeLedgerFromJournal, journalPath,
} from './journal.js';
import { commitCell, cellGitOrphanSuspected, cellGitOrphanActiveMarkerPaths, clearCellGitOrphanSuspected } from './git.js';
import {
  TaskBriefCollision, TaskMutexBusy, withTaskMutex,
  writeTaskBriefLocked, composeBrief, listTaskBriefs, resolveTaskFile, assertNoOpenSlugClash,
} from './tasks.js';
import { sessionNew, sessionClose } from './session-lifecycle.js';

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
        journal = journalEntries();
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
    journal = journalEntries(); // one read for every node's figures + orphan flags + the root line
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

export function cmdCost() {
  // Drain the settlement outbox before the journal read below (round 16):
  // the figures this command prints are journal-derived, so a stranded
  // settlement must land first — in an unbudgeted tree nothing else
  // would ever replay it. Never throws; a failed drain leaves the
  // sidecar for the next replay point and the read below still degrades
  // safely under a live mutex.
  replayPendingSettlements();
  const root = args._[0] || null;
  const allAddresses = walkMeta(); // unscoped — liveAddresses below needs every passport, not just this call's subtree
  const all = allAddresses.filter((a) => !root || a === root || a.startsWith(root + '/'));
  // Display-only journal read (same reasoning as printSendResult): under
  // a live journal-mutex contender, degrade to passport-only output
  // instead of failing the whole `cost` — only the journal-derived
  // figures vanish for this render.
  let journal = null; // null = degraded: MutexTimeoutError, fall back to passport mirrors
  try {
    journal = journalEntries(); // every per-node figure and orphan count below is journal-derived
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw e;
    console.error("[agent-tree] couldn't read the cost journal (the journal mutex is still held by a concurrent section) — showing passport-mirror ledgers only; the per-node figures and orphan counts are temporarily journal-unavailable.");
  }
  if (journalCorruption) warnJournalCorruption();
  let total = 0, calls = 0, unknownCostCalls = 0, orphanUnknownCostCalls = 0;
  // Global, not the scope-filtered `all`: failedBirthKnownCost() reads
  // absence from this set as "failed birth" — under `cost <address>` a
  // live sibling outside the scope would be scope-filtered out of `all`
  // and wrongly read as a failed birth of the root.
  const liveAddresses = new Set(allAddresses);
  for (const addr of all) {
    const meta = readMeta(addr);
    // Journal-derived (see nodeLedgerFromJournal) so a cost acknowledge
    // is visible here the moment it lands; degraded mutex-timeout path
    // shows the passport mirrors instead.
    const led = journal ? nodeLedgerFromJournal(addr, journal)
      : { cost: meta.ledger.cost_usd, calls: meta.ledger.calls, unknown: meta.ledger.unknown_cost_calls || 0 };
    total += led.cost;
    calls += led.calls;
    unknownCostCalls += led.unknown;
    orphanUnknownCostCalls += journal ? nodeOrphanUnknownCount(addr, journal) : 0;
    const unknownFlag = led.unknown > 0 ? ` (+${led.unknown} unreported)` : '';
    // Orphan calls (failed birth / failed session-new) never got a
    // session entry, so they're invisible in `calls`/`cost_usd` above —
    // shown separately rather than silently only gating the budget
    // check. The count now comes from the cost journal (see
    // nodeOrphanUnknownCount).
    const orphanCount = journal ? nodeOrphanUnknownCount(addr, journal) : 0;
    const orphanFlag = orphanCount > 0 ? ` (+${orphanCount} orphan unreported)` : '';
    // Round 16b: KNOWN-cost failed births parented here
    // (failedBirthKnownCost) — the journal carries the trusted figure,
    // but the address never got a passport, so the journal read above
    // (keyed by the child address) never sees it. Folded into this
    // node's line AND the total, with its own marker: the money is
    // INCLUDED here, unlike the "unreported" flags.
    let shownCost = led.cost, shownCalls = led.calls;
    let pricedBirthFlag = '';
    if (journal) {
      const fb = failedBirthKnownCost(addr, journal, liveAddresses);
      // Round 18 (Finding 3): routed through the SAME fold `tree` and the
      // send footer now use (meta.js's foldFailedBirthCost) — this was
      // the only site doing this arithmetic before; now it's one of three.
      const folded = foldFailedBirthCost(led, fb);
      if (folded.failedBirthCalls > 0) {
        shownCost = folded.cost;
        shownCalls = folded.calls;
        total += folded.failedBirthCost;
        calls += folded.failedBirthCalls;
        pricedBirthFlag = ` (+${folded.failedBirthCalls} priced failed birth${folded.failedBirthCalls === 1 ? '' : 's'}: $${folded.failedBirthCost.toFixed(4)})`;
      }
    }
    console.log(`${addr}  $${shownCost.toFixed(4)}${unknownFlag}${orphanFlag}${pricedBirthFlag}  (${shownCalls} calls)`);
  }
  // Round 16b: root-level priced failed births (no parent to attribute
  // them to) get the same treatment at the session root that
  // rootOrphanUnknownCount gives their UNKNOWN counterparts — included
  // in the total, called out on their own line. Only for the UNSCOPED
  // command: under `cost <address>` there's no session root in view, so
  // this bucket is skipped rather than pulled into an unrelated scope.
  const rootFb = (!root && journal) ? failedBirthKnownCost(null, journal, liveAddresses) : { cost: 0, calls: 0 };
  total += rootFb.cost;
  calls += rootFb.calls;
  console.log(`\ntotal: $${total.toFixed(4)}  (${calls} calls)`);
  if (unknownCostCalls > 0) {
    console.log(`Warning: ${unknownCostCalls} call(s) above reported no cost figure — this total is a floor, not the real spend.`);
  }
  if (orphanUnknownCostCalls > 0) {
    console.log(`Warning: ${orphanUnknownCostCalls} additional orphan call(s) (failed birth / failed session-new — no session existed to attach cost to) also reported no cost figure — the real spend is even further above this total, and the next budgeted call under an affected scope will refuse until the cap is raised.`);
  }
  const rootOrphans = (!root && journal) ? rootOrphanUnknownCount(journal) : 0; // same scoping as rootFb above
  if (rootOrphans > 0) {
    console.log(`Warning: ${rootOrphans} additional root-level failed birth(s) (no parent to attach the orphan cost to) also reported no cost figure — tree-wide budget caps can no longer be trusted.`);
  }
  if (rootFb.calls > 0) {
    console.log(`(+${rootFb.calls} root-level failed birth${rootFb.calls === 1 ? '' : 's'} priced in the journal at $${rootFb.cost.toFixed(4)} — included in the total above; no passport exists to attach them to)`);
  }
}

// `cost acknowledge <journal-id> (--cost N | --unknown-accepted)` — the
// ONLY operator resolution path for an unknown-cost journal entry
// (Finding 5). The journal is append-only by design, so the fix is an
// append-only settle-override record: either a corrected known cost, or
// an explicit "the cost stays unknown but it must no longer block
// budget checks". Editing or deleting history is what the append-only
// rule exists to prevent — a taint is resolved by a NEW record that
// names the tainted entry (same j), not by rewriting the old one.
export function cmdCostAcknowledge() {
  const id = args._[1]; // args._[0] is the "acknowledge" subcommand token itself
  if (!id) die('Usage: cost acknowledge <journal-id> (--cost N | --unknown-accepted) — list unresolved ids first: cost unresolved [address] [--json].', 1);
  const hasCost = args.cost !== undefined;
  const hasUnknown = args['unknown-accepted'] === true;
  if (hasCost === hasUnknown) die('Usage: cost acknowledge <journal-id> (--cost N | --unknown-accepted) — exactly one of the two flags is required.', 1);
  let cost = null;
  if (hasCost) {
    cost = parseNumberArg(args.cost, '--cost');
    if (cost < 0) die('Invalid value for --cost: must be >= 0 (0 means "this call cost nothing").', 1);
  }
  // Drain the settlement outbox FIRST (round 16): if the target id's
  // real settlement is stranded in a sidecar, replaying it here settles
  // the entry honestly — the acknowledge below then refuses ("not an
  // unknown-cost entry") instead of stamping a blind override over a
  // figure the engine already knows. Never throws; a failed drain
  // leaves the sidecar in place.
  replayPendingSettlements();
  // Every journal write runs under the journal mutex after migration,
  // same discipline as reserveBudget/journalIntent/journalSettle: the
  // read of the entries and the append of the override must be one
  // atomic section, or a concurrent admission could admit a call
  // against the still-tainted scope between our read and our write.
  withJournalMutex(() => {
    ensureJournalMigratedLocked();
    const entries = journalEntriesLocked();
    const entry = entries.find((e) => e.id === id);
    if (!entry) die(`No journal entry "${id}" — list unresolved ids with: node agent-tree.js cost unresolved [address] [--json]`, 1);
    if (entry.pending) die(`Refused: journal entry "${id}" is still in flight (its call has not settled yet) — acknowledge it once it lands as unknown-cost.`, 1);
    if (!entry.unknown) die(`Refused: journal entry "${id}" is not an unknown-cost entry (cost is known: $${entry.cost}) — nothing to acknowledge.`, 1);
    // Fail LOUDLY on a failed append (the same bug class the boolean
    // return exists to prevent): a silent no-op here would leave the
    // taint active while telling the operator it's resolved.
    const ok = journalAppendLocked({
      j: id, ev: 'settle-override', t: new Date().toISOString(), by: 'operator',
      cost, unknownAccepted: !hasCost,
    });
    if (!ok) die(`Refused: the cost journal could not be written — the acknowledgement was NOT recorded and the unknown-cost taint on "${id}" is still active. Fix the filesystem and retry.`, 1);
    const desc = hasCost ? `cost set to $${cost}` : 'unknown cost accepted';
    if (entry.address !== null && readMeta(entry.address) !== null) {
      // Same audit-trail convention as `limits approve`: the cell's
      // dialog records the operator action. The journal record is the
      // durable one; this is the human-readable copy.
      appendFileSync(dialogPath(entry.address), `\n---\n\n**[${stamp()}] system:** cost acknowledged: journal ${id} — ${desc}\n`);
    } else {
      // No agent cell to write into: a root-orphan import has address
      // null, and a FAILED birth can carry the address it was trying to
      // claim while no passport was ever written for it. Appending to
      // the dialog file anyway would phantom-create _meta/<address>/
      // for an agent `tree` rightly reports as nonexistent. The journal
      // record is the audit trail.
      console.error(`[agent-tree] note: journal entry "${id}" has no agent cell — no dialog record written; the journal record itself is the audit trail.`);
    }
    console.log(`Acknowledged: journal ${id} — ${desc}. Budget checks for that scope are unblocked.`);
  });
}

// `cost unresolved [address] [--json]` — listing of the cost journal's
// unknown-cost entries: the settlements and abandoned intents that taint
// a scope and block budgeted calls until acknowledged. Before this
// command the only way to learn WHICH journal id to acknowledge was
// reading _meta/cost-journal.jsonl by hand. Round 16: drains the
// settlement outbox FIRST, so an entry whose real figure sits stranded
// in a sidecar is settled (and usually disappears from this listing)
// instead of inviting a blind acknowledge — that drain is the one
// mutation this command performs, like `cost`/`tree`.
export function cmdCostUnresolved() {
  replayPendingSettlements();
  const root = args._[1] || null; // args._[0] is the "unresolved" subcommand token itself
  // No MutexTimeoutError catch here, unlike cmdCost/cmdTree: those can
  // degrade to passport-only output since their primary data is the
  // passports and the journal only feeds orphan flags. HERE the journal
  // is the entire answer — degrading to "(no unresolved cost entries)"
  // would let a router conclude a wedged scope is clean. The
  // MutexTimeoutError die (exit 7) already says the right thing:
  // transient, retry once the holder finishes. The paired rows
  // (journalEntriesLocked) deliberately omit the raw records'
  // correlation fields, so the raw lines are read here in the SAME
  // journal-mutex section and joined by journal id — two separate
  // acquisitions could straddle a concurrent append and describe
  // different journal states. t prefers the intent's (call start; the
  // runs.jsonl anchor), falling back to the settle's own t when the
  // intent line was lost; an unsettled intent has no outcome yet.
  const rows = withJournalMutex(() => {
    ensureJournalMigratedLocked();
    const entries = journalEntriesLocked();
    const byId = new Map();
    for (const r of readCostJournalLocked()) {
      const cur = byId.get(r.j) || {};
      if (r.ev === 'intent') { cur.t = r.t ?? null; cur.session = r.session ?? null; }
      else if (r.ev === 'settle') {
        cur.outcome = r.outcome ?? null;
        if (cur.t == null) cur.t = r.t ?? null;
      }
      byId.set(r.j, cur);
    }
    return entries
      .map((e) => Object.assign({}, e, byId.get(e.id) || {}))
      .filter((e) => e.unknown && (!root || journalEntryTaints(e, root)));
  });
  if (journalCorruption) warnJournalCorruption();
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) {
    console.log(root ? `(no unresolved cost entries under ${root})` : '(no unresolved cost entries)');
    return;
  }
  // session/t/outcome are APPENDED (never reordered) — operators
  // correlating against runs.jsonl/dialog.md need them to choose --cost
  // N vs --unknown-accepted (round 15 P3).
  const head = ['id', 'address', 'parent', 'call', 'count', 'est', 'session', 't', 'outcome'];
  const cells = rows.map((r) => [
    r.id, r.address ?? '-', r.parent ?? '-', r.call ?? '-', String(r.count), `$${r.est.toFixed(4)}`,
    r.session ?? '-', r.t ?? '-', r.outcome ?? '-',
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
  console.error('\nResolve each with: node agent-tree.js cost acknowledge <id> (--cost N | --unknown-accepted)');
}

export function cmdConfig() {
  if (sub === 'get') {
    console.log(JSON.stringify(readConfig(), null, 2));
    return;
  }
  if (sub === 'set') {
    // A bare positional value (`config set fanout_max 1`, forgetting the
    // `--`) matches none of these four flags and used to fall through
    // to a silent rewrite-unchanged-and-print-success —
    // indistinguishable from a config that really did apply. At least
    // one recognized flag is required. !== undefined for the three
    // numeric-ish fields, not a truthy check: `config set --depth-max
    // ""` DID pass a flag (an invalid one) — a truthy check here
    // reported "no flag given" for it instead of letting the per-field
    // check below say "requires a value", the same class of bug fixed
    // for the assignments right after. --hand-worker keeps its old
    // truthy check here on purpose, matching its own (untouched, out of
    // scope) truthy assignment guard below — switching only this one to
    // !== undefined without also fixing that assignment would let
    // `--hand-worker ""` alone pass this guard and then silently no-op.
    if (args['depth-max'] === undefined && args['fanout-max'] === undefined && args.budget === undefined && !args['hand-worker']) {
      die('config set requires at least one of: --depth-max N, --fanout-max N, --budget N|off, --hand-worker <alias>', 1);
    }
    // Read-modify-write under one mutex: two concurrent `config set`
    // calls both reading the same starting state used to let the
    // second writeConfig clobber the first's change (a lost update).
    // Pure argument-shape validation above and cosmetic output below
    // stay outside the lock on purpose.
    const cfg = withConfigMutex(() => {
      const c = readConfig();
      if (args['depth-max'] !== undefined) c.depth_max = parseLimitFieldValue('depth_max', args['depth-max'], '--depth-max');
      if (args['fanout-max'] !== undefined) c.fanout_max = parseLimitFieldValue('fanout_max', args['fanout-max'], '--fanout-max');
      if (args.budget !== undefined) c.budget_usd = parseBudgetArg(args.budget);
      if (args['hand-worker']) c.hand_worker = String(args['hand-worker']);
      writeConfig(c);
      return c;
    });
    console.log(JSON.stringify(cfg, null, 2));
    return;
  }
  die('Usage: config get | config set [--depth-max N] [--fanout-max N] [--budget N|off] [--hand-worker <alias>]  (budget is off by default)', 1);
}

// Does NOT change any limit. Only records the ask — a human (via the
// router) decides via `limits approve`. Exit code 5 signals "pending,
// relay upward" to whatever called this (plan §8.4).
export function cmdRequestLimit() {
  const address = args._[0];
  const field = args.field;
  const value = args.value;
  const reason = args.reason || '(no reason given)';
  if (!address || !field || value === undefined) {
    die('Usage: request-limit <address> --field depth_max|fanout_max|budget_usd --value N --reason "..."', 1);
  }
  if (!LIMIT_FIELDS.includes(field)) die(`Unknown field "${field}". Allowed: ${LIMIT_FIELDS.join(', ')}.`, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const request = { field, value: parseLimitFieldValue(field, value, '--value'), reason, from: address, at: new Date().toISOString() };
  updateMeta(address, (m) => { m.pending_requests.push(request); });
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** limit request: ${field}=${value} (${reason})\n`);

  const upTarget = meta.parent || 'the user (this is the tree root)';
  console.log(`Request recorded, limit NOT changed. Relay this to ${upTarget}: "${address} is asking for ${field}=${value}: ${reason}".`);
  throw new EngineDie('', 5);
}

// Agents HAVE Bash, but invoking THIS engine is denied twice over: a
// backend guard rail and system-prompt policy. Router-invoked in
// practice — a human decides every limit bump.
export function cmdLimits() {
  if (sub !== 'approve') die('Usage: limits approve <address> --field F --value V', 1);
  const address = args._[1]; // args._[0] is the "approve" subcommand token itself
  const field = args.field;
  const value = args.value;
  if (!address || !field || value === undefined) die('Usage: limits approve <address> --field F --value V', 1);
  if (!LIMIT_FIELDS.includes(field)) die(`Unknown field "${field}". Allowed: ${LIMIT_FIELDS.join(', ')}.`, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);

  const approved = parseLimitFieldValue(field, value, '--value');
  updateMeta(address, (m) => {
    m.limits[field] = approved;
    m.pending_requests = m.pending_requests.filter((r) => !(r.field === field));
  });
  appendFileSync(dialogPath(address), `\n---\n\n**[${stamp()}] system:** user approved ${field}=${value}\n`);
  console.log(`Approved: ${address}.limits.${field} = ${value}`);
}


// `locks` — operator observability over per-session lock files, plus a
// manual override. Live-but-stuck owners are deliberately never
// auto-reclaimed (a slow-but-alive holder is refused as busy instead),
// so a human who has CONFIRMED the holder is really gone — or chooses to
// accept the risk — needs a way to see what is held and force it loose.
export function cmdLocks() {
  if (sub === 'list') return locksList();
  if (sub === 'release') return locksRelease();
  if (sub === 'clear-git-orphan') return locksClearGitOrphan();
  die('Usage: locks list [address] [--json] | locks release <address> <session> --force | locks clear-git-orphan <address> --force   (a session name ending in .mutex clears that mutex\'s stranded reclaim guard; use address "(root)" for the root-level mutexes)', 1);
}

// Same table convention as taskList/sessionList: two-space-padded
// columns. status is the 4-state answer of the SAME liveness rule the
// reclaim path applies — 'live' (held by its owner, in flight or past
// ceiling with the owner still the same live process), 'reclaimable'
// (torn, or past ceiling with the owner provably gone), 'unknown'
// (owner liveness undeterminable — the engine will NOT reclaim these on
// its own).
function locksList() {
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
  const targets = addressArg && !rootOnly ? [addressArg] : [...new Set([...walkMeta(), ...walkMeta('', 'locks')])].sort();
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
    for (const e of entries) {
      const row = { agent: addr, session: e.session, call: e.call, ageMin: e.ageMin, pid: e.pid, status: e.status };
      if (e.paths) row.paths = e.paths;
      rows.push(row);
    }
  }
  // Round 16 (P2): root-level `_meta/locks/` guards, under the
  // pseudo-address `(root)` — the same address `locks release (root)
  // <mutex> --force` takes.
  if (!addressArg || rootOnly) {
    for (const e of rootLockGuardEntries()) {
      rows.push({ agent: '(root)', session: e.session, call: e.call, ageMin: e.ageMin, pid: e.pid, status: e.status });
    }
  }
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) { console.log('(no locks present)'); return; }
  const head = ['agent', 'session', 'call', 'age(min)', 'pid', 'status'];
  const cells = rows.map((r) => [r.agent, r.session, r.call, String(r.ageMin), r.pid == null ? '-' : String(r.pid), r.status]);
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
    clearCellGitOrphanSuspected(address);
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
    unlinkSync(p);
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
  try { unlinkSync(guardPath); removedGuard = true; } catch { /* not present */ }
  try { unlinkSync(sidecarPath); removedSidecar = true; } catch { /* not present */ }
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
    try { unlinkSync(guardPath); } catch (e) {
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
export function cmdSession() {
  if (sub === 'list') return sessionList();
  if (sub === 'new') return sessionNew();
  if (sub === 'close') return sessionClose();
  die('Usage: session list [address] | session new <address> <name> [--from <existing-session>] [--title "..."] [--backend <name>] [--backend-opt key=value] | session close <address> <name>', 1);
}

// COLD read — zero backend calls; the ONLY mutation allowed here is
// lockEntries()' legacy single-lock disposal.
function sessionList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    const meta = readMeta(addr); // migration-on-read only; nothing persisted here
    if (!meta) die(`Agent "${addr}" not found.`, 3);
    for (const name of Object.keys(meta.sessions)) {
      const s = meta.sessions[name];
      const le = lockEntries(addr).find((x) => x.session === name);
      rows.push({
        agent: addr,
        session: name,
        title: s.title || '',
        state: s.state || 'open',
        backend: s.backend || 'claude',
        calls: s.calls || 0,
        cost_usd: s.cost_usd || 0,
        last_used: s.last_used || '',
        forked_from: s.forked_from,
        lock: le ? (le.stale ? { stale: true, call: le.call } : { live: true, call: le.call }) : null,
        _label: sessionBusyLabel(addr, name),
      });
    }
  }
  // Deterministic: agent asc; 'main' first within an agent; then name asc.
  rows.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    if ((a.session === 'main') !== (b.session === 'main')) return a.session === 'main' ? -1 : 1;
    return a.session < b.session ? -1 : a.session > b.session ? 1 : 0;
  });
  if (args.json) {
    // Built field-by-field so forked_from stays OMITTED when absent.
    console.log(JSON.stringify(rows.map((r) => {
      const o = {
        agent: r.agent, session: r.session, title: r.title, state: r.state,
        backend: r.backend,
        calls: r.calls, cost_usd: r.cost_usd, last_used: r.last_used,
      };
      if (r.forked_from) o.forked_from = r.forked_from;
      o.lock = r.lock;
      return o;
    }), null, 2));
    return;
  }
  if (rows.length === 0) { console.log('(no agents yet)'); return; }
  const fmtLastUsed = (iso) => (iso ? iso.replace('T', ' ').slice(0, 16) : '(never)');
  const head = ['agent', 'session', 'state', 'backend', 'calls', 'cost', 'last used'];
  const cells = rows.map((r) => [
    r.agent, r.session, r.state, r.backend, String(r.calls), `$${r.cost_usd.toFixed(4)}`, fmtLastUsed(r.last_used),
  ]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  rows.forEach((r, i) => console.log(cells[i].map((v, j) => v.padEnd(w[j])).join('  ') + r._label));
}


// `contacts` — the router-managed per-agent peer list. The tree is
// strictly parent/child, but real coordination graphs are many-to-many
// (two coordinators needing one specialist), which one parent per node
// can't express. Contacts overlay that: an agent may ASK anyone the
// router named for it, regardless of tree position. Router-only, same
// posture as config set/limits approve — an agent must never grant
// itself reach. Directional on purpose: giving A a contact at B says
// nothing about B; mutual reach is two explicit adds.
export function cmdContacts() {
  if (sub === 'add') return contactsAdd();
  if (sub === 'remove') return contactsRemove();
  if (sub === 'list') return contactsList();
  die('Usage: contacts add <address> --name <alias> --peer <peerAddress> | contacts remove <address> --name <alias> | contacts list [address] [--json]', 1);
}

// Plain metadata write: no call, no lock, no budget check. The peer must
// already exist — a contact pointing at an unborn address would strand
// every ASK suggestion at relay time.
function contactsAdd() {
  const address = args._[1];
  const name = args.name;
  const peer = args.peer;
  if (!address || typeof name !== 'string' || typeof peer !== 'string') {
    die('Usage: contacts add <address> --name <alias> --peer <peerAddress>', 1);
  }
  // Same segment rule as a session name, same choke point — the alias
  // becomes a systemPrompt line and an ASK(...)/relay --to resolution key.
  assertValidName(name, 'contact alias');
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  if (peer === address) die(`Cannot add "${address}" as a contact of itself — a contact is another agent.`, 1);
  if (!readMeta(peer)) die(`Cannot add contact — "${peer}" does not exist.`, 3);
  // Unique per agent, same reasoning as session names: a duplicate
  // alias would make ASK(<alias>) resolve to two different peers.
  // Checked here as a cheap preflight AND again inside updateMeta
  // below — this snapshot can be stale by the time the mutex is
  // acquired, and two concurrent `contacts add` of the same alias both
  // passing this check would both push, landing two entries for one name.
  if ((meta.contacts || []).some((c) => c.name === name)) {
    die(`Contact "${name}" already exists on "${address}" — aliases are unique per agent.`, 1);
  }
  // Also unique CASE-INSENSITIVELY (see caseInsensitiveNameClash), same
  // rule as session names: ASK(<alias>): and relay --to resolve by
  // name, and a case-variant pair is indistinguishable to a reader of
  // the systemPrompt.
  const aliasCaseClash = caseInsensitiveNameClash((meta.contacts || []).map((c) => c.name), name);
  if (aliasCaseClash) {
    die(`Contact alias "${name}" collides with existing alias "${aliasCaseClash}" on "${address}" — aliases must differ beyond case: ASK(<alias>): and relay --to resolve by name.`, 1);
  }
  let duplicate = null;
  updateMeta(address, (m) => {
    m.contacts = m.contacts || [];
    if (m.contacts.some((c) => c.name === name)) { duplicate = name; return; }
    const freshCaseClash = caseInsensitiveNameClash(m.contacts.map((c) => c.name), name);
    if (freshCaseClash) { duplicate = freshCaseClash; return; }
    m.contacts.push({ name, address: peer });
  });
  if (duplicate) die(`Contact "${name}" already exists on "${address}" — aliases are unique per agent.`, 1);
  console.log(`Contact added: ${address} knows "${name}" -> ${peer}`);
  console.error(`[directional: ${peer} gets no contact back — add the reverse yourself if reach should be mutual]`);
}

function contactsRemove() {
  const address = args._[1];
  const name = args.name;
  if (!address || typeof name !== 'string') die('Usage: contacts remove <address> --name <alias>', 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Preflight on the snapshot; the die stays outside the cell mutex on
  // purpose (see updateMeta). The delta itself lands on a fresh passport.
  if (!(meta.contacts || []).some((c) => c.name === name)) {
    die(`Agent "${address}" has no contact "${name}" — see: node agent-tree.js contacts list ${address}`, 3);
  }
  updateMeta(address, (m) => {
    m.contacts = (m.contacts || []).filter((c) => c.name !== name);
  });
  console.log(`Contact removed: "${name}" no longer reachable from ${address}`);
}

// COLD read — zero backend calls, zero writes (readMeta's migration is
// read-only). Same table/column-width computation pattern as sessionList.
function contactsList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    const meta = readMeta(addr);
    if (!meta) die(`Agent "${addr}" not found.`, 3);
    for (const c of meta.contacts || []) rows.push({ agent: addr, alias: c.name, peer: c.address });
  }
  // Deterministic: agent asc, then alias asc.
  rows.sort((a, b) => {
    if (a.agent !== b.agent) return a.agent < b.agent ? -1 : 1;
    return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
  });
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) { console.log('(no contacts yet)'); return; }
  const head = ['agent', 'alias', 'peer'];
  const cells = rows.map((r) => [r.agent, r.alias, r.peer]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}



/// Closing half of `send --task`: moves the brief to tasks/done/,
/// appends the report from stdin, commits the cell.
///
/// The router does this, not the agent: tasks/ is read-only from the
/// agent's side, and — the substantive reason — the agent can't know
/// the half that matters most. It reports what it claims; only the
/// router knows what independent verification found and whether the
/// work was merged. Both halves in one file is the artifact worth
/// having a month later.
const TASK_USAGE = 'Usage: task list [address] [--json] '
  + '| task open <address> --slug <slug> [--task-var k=v ...]   (brief body comes from stdin) '
  + '| task resolve <address> <brief-name-or-slug> '
  + '| task done <address> <brief-name-or-slug>   (report comes from stdin)';

/// COLD: print the one open brief a name-or-fragment refers to, and
/// nothing else.
///
/// Resolution used to be reachable only by USING a brief (--task-file,
/// --task-resume, task done), so anything that merely needed the path —
/// an external tool feeding the brief to something that isn't a
/// backend, a human checking which file a slug means — had to
/// reimplement the rule: substring match, ambiguity is an error, and a
/// hit under tasks/done/ reports differently from a miss.
/// Reimplementing it elsewhere means two rules that drift; exposing it
/// costs nothing, since every refusal is already written.
function taskResolve() {
  const address = args._[1];
  const needle = args._[2];
  if (!address || !needle) die(TASK_USAGE, 1);
  if (!readMeta(address)) die(`Agent "${address}" not found.`, 3);
  console.log(`tasks/${resolveTaskFile(address, needle)}`);
}


/// Opening half of a two-phase dispatch: write the brief, commit it,
/// print its path — and make NO backend call.
///
/// `send --task` fuses the two — right for a one-shot, wrong for real
/// work. Preparing a brief is fast and worth reading before it goes
/// out; the dispatch runs in the background for minutes to hours.
/// Fused, the router can't see the path or the rendered preamble until
/// the call it already committed to finishes. So callers split it
/// outside the engine, and once they own a brief-writing step they stop
/// using tasks/ as the engine defines it. Splitting it here keeps one
/// writer, one naming rule, one collision check.
function taskOpen() {
  const address = args._[1];
  if (!address) die(TASK_USAGE, 1);
  const meta = readMeta(address);
  if (!meta) die(`Agent "${address}" not found.`, 3);
  // Same guard and exit code as cmdSend: a brief for a retired agent
  // can never be dispatched, hence never closed, and would sit in
  // `task list` open forever — a phantom work item created by a
  // command that reported success.
  if (meta.state === 'retired') die(`Agent "${address}" is retired — it cannot be woken, so a brief for it could never be dispatched or closed.`, 6);
  const slug = requireFlagValue('slug', '--slug requires a value: --slug <slug>');
  if (slug === undefined) die('task open requires --slug <slug>', 1);
  const body = readFileSync(0, 'utf8').trim();
  if (!body) die('refusing to open an empty brief — pipe the brief body on stdin', 1);

  let rel;
  try {
    // The slug-clash check runs UNDER the same task mutex that
    // serializes brief writes — it used to run cold, outside, so two
    // concurrent `task open` calls of one slug whose filename
    // computations landed in different clock minutes both passed
    // (neither saw the other's not-yet-written file) and both created
    // an OPEN brief with the same slug, after which --task-resume
    // <slug> was ambiguous. Check-then-write under one hold of the
    // mutex makes the second opener see the first's file (the clash
    // check is substring-based, so ANY earlier brief with the slug is
    // seen, not just the identical HHMM name).
    rel = withTaskMutex(address, () => {
      assertNoOpenSlugClash(address, slug);
      return writeTaskBriefLocked(address, slug, composeBrief(address, body, parseTaskVars(process.argv)));
    });
  } catch (e) {
    if (e instanceof TaskBriefCollision) die(e.message, 2);
    if (e instanceof TaskMutexBusy) die(e.message, 7);
    throw e;
  }
  commitCell(address, `task open: ${rel.slice('tasks/'.length)}`);
  console.log(rel);
  console.error(`[task open: ${address} | ${rel} | 0 backend calls — dispatch with: send ${address} --task-file ${rel}]`);
}

export function cmdTask() {
  const sub = args._[0];
  if (sub === 'list') return taskList();
  if (sub === 'open') return taskOpen();
  if (sub === 'resolve') return taskResolve();
  if (sub !== 'done') die(TASK_USAGE, 1);
  const address = args._[1];
  const needle = args._[2];
  if (!address || !needle) die(TASK_USAGE, 1);
  // An address typo must read as "Agent not found" (exit 3, same as
  // task list) — not as "<address> has no tasks" from resolveTaskFile,
  // which sends the router hunting for briefs that were never the problem.
  if (!readMeta(address)) die(`Agent "${address}" not found.`, 3);

  const name = resolveTaskFile(address, needle);
  const report = readFileSync(0, 'utf8').trim();
  if (!report) die('refusing to close a task with an empty report — pipe the report on stdin', 1);

  // Same mutex as writeTaskBrief/appendTaskFollowup: a plain
  // existsSync-then-write-then-rename let a concurrent --task-resume
  // see the brief mid-move (ENOENT) or race the report write outright,
  // and a crash between the write and the rename left a half-migrated
  // file with no record of which state it was in. writeJsonAtomic makes
  // the report write itself crash-safe even if the process dies before
  // the rename runs.
  try {
    withTaskMutex(address, () => {
      const src = join(tasksDir(address), name);
      mkdirSync(tasksDoneDir(address), { recursive: true });
      const dstPath = join(tasksDoneDir(address), name);
      // resolveTaskFile() ran BEFORE this mutex — a second concurrent
      // `task done` (or `send --task-resume`) that resolved the same
      // open brief first, and already moved it to done/ while this
      // call waited for the mutex, leaves `src` gone. Without this
      // check, the readFileSync below throws a raw, unhandled ENOENT
      // instead of a clean refusal.
      if (!existsSync(src)) {
        if (existsSync(dstPath)) {
          throw new TaskBriefCollision(`${address}/tasks/${name} was already closed by a concurrent \`task done\` — see ${address}/tasks/done/${name}`);
        }
        throw new TaskBriefCollision(`${address}/tasks/${name} no longer exists — it may have just been closed or removed by another process`);
      }
      if (existsSync(dstPath)) {
        throw new TaskBriefCollision(`${address}/tasks/done/${name} already exists — refusing to overwrite a closed brief`);
      }
      const body = readFileSync(src, 'utf8').replace(/\s+$/, '');
      // Crash between the write below and the rename left the report
      // already appended in tasks/: a retry must move the file, not
      // stack a second report on top of the first. Requires the FULL
      // structural trailer this write below actually produces (blank
      // line, "---", blank line, the heading, blank line) — not a bare
      // "\n## Report (" substring test on just the heading fragment.
      // The brief, a follow-up, or the report text itself is
      // user-authored and could plausibly contain that one heading
      // line in prose; reproducing this exact five-part sequence by
      // accident is a far narrower, unrealistic coincidence.
      if (!/\n\n---\n\n## Report \([^)\n]*\)\n\n/.test(body)) {
        writeJsonAtomic(src, `${body}\n\n---\n\n## Report (${stamp()})\n\n${report}\n`);
      }
      renameSync(src, dstPath);
    });
  } catch (e) {
    if (e instanceof TaskBriefCollision) die(e.message, 2);
    if (e instanceof TaskMutexBusy) die(e.message, 7);
    throw e;
  }
  commitCell(address, `task done: ${name}`);
  console.log(`tasks/done/${name}`);
  console.error(`[task done: ${address} | ${name} | committed to the cell's own git]`);
}

/// COLD read of the call ledger — "did that dispatch finish?", answered
/// from the engine's own records instead of by cross-referencing a
/// background job's exit status, a commit that may be an intermediate
/// one, and a `git status` that says nothing about whether anything is
/// still thinking.
///
/// `unknown` is the row that matters: the wrapper died without writing
/// an end line, so this process cannot say whether the executor did
/// anything. Kept as a distinct state, never folded into "error", which
/// would assert something the engine doesn't know.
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
function taskList() {
  const addressArg = args._[1];
  const targets = addressArg ? [addressArg] : walkMeta();
  const rows = [];
  for (const addr of targets) {
    if (!readMeta(addr)) die(`Agent "${addr}" not found.`, 3);
    rows.push(...listTaskBriefs(addr));
  }
  if (args.json) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) { console.log('(no task briefs yet)'); return; }
  const head = ['agent', 'brief', 'state', 'follow-ups'];
  const cells = rows.map((r) => [r.agent, r.brief, r.state, String(r.followups)]);
  const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  console.log(head.map((h, i) => h.padEnd(w[i])).join('  '));
  cells.forEach((c) => console.log(c.map((v, j) => v.padEnd(w[j])).join('  ')));
}
