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
import { inSubtree, engineHint } from '../../foundation/state.js';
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
import { jsonRequested, emitJson } from '../json.js';

let journalEntriesForDisplay = journalEntries;

export function setCostDisplayDepsForTests({ journalEntries: readJournal = journalEntries } = {}) {
  const previous = journalEntriesForDisplay;
  journalEntriesForDisplay = readJournal;
  return () => { journalEntriesForDisplay = previous; };
}

// `scope` (an agent's own node): the subtree total when no address is given (dispatcher sets it).
export function cmdCost({ scope = null } = {}) {
  const json = jsonRequested(args);
  const say = json ? () => {} : (line) => console.log(line);
  let degraded = false;
  // Drain the settlement outbox before the journal read below (round 16):
  // the figures this command prints are journal-derived, so a stranded
  // settlement must land first — in an unbudgeted tree nothing else
  // would ever replay it. Never throws; a failed drain leaves the
  // sidecar for the next replay point and the read below still degrades
  // safely under a live mutex.
  replayPendingSettlements();
  const root = scope || args._[0] || null;
  const allAddresses = walkMeta(); // unscoped — liveAddresses below needs every passport, not just this call's subtree
  const all = allAddresses.filter((a) => !root || a === root || a.startsWith(root + '/'));
  // Display-only journal read (same reasoning as printSendResult): under
  // a live journal-mutex contender, degrade to passport-only output
  // instead of failing the whole `cost` — only the journal-derived
  // figures vanish for this render.
  let journal = null; // null = degraded: MutexTimeoutError, fall back to passport mirrors
  try {
    journal = journalEntriesForDisplay(); // every per-node figure and orphan count below is journal-derived
  } catch (e) {
    if (!(e instanceof MutexTimeoutError)) throw e;
    degraded = true;
    console.error("[agent-tree] couldn't read the cost journal (the journal mutex is still held by a concurrent section) — showing passport-mirror ledgers only; the per-node figures and orphan counts are temporarily journal-unavailable.");
  }
  if (journalCorruption) warnJournalCorruption();
  let total = 0, calls = 0, unknownCostCalls = 0, orphanUnknownCostCalls = 0;
  const nodes = [];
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
    let priced = { calls: 0, cost: 0 };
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
        priced = { calls: folded.failedBirthCalls, cost: folded.failedBirthCost };
        pricedBirthFlag = ` (+${folded.failedBirthCalls} priced failed birth${folded.failedBirthCalls === 1 ? '' : 's'}: $${folded.failedBirthCost.toFixed(4)})`;
      }
    }
    say(`${addr}  $${shownCost.toFixed(4)}${unknownFlag}${orphanFlag}${pricedBirthFlag}  (${shownCalls} calls)`);
    nodes.push({
      address: addr,
      cost_usd: shownCost,
      calls: shownCalls,
      unknown_cost_calls: led.unknown,
      orphan_unknown_cost_calls: orphanCount,
      failed_birth_calls: priced.calls,
      failed_birth_cost_usd: priced.cost,
    });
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
  say(`\ntotal: $${total.toFixed(4)}  (${calls} calls)`);
  if (unknownCostCalls > 0) {
    say(`Warning: ${unknownCostCalls} call(s) above reported no cost figure — this total is a floor, not the real spend.`);
  }
  if (orphanUnknownCostCalls > 0) {
    say(`Warning: ${orphanUnknownCostCalls} additional orphan call(s) (failed birth / failed session-new — no session existed to attach cost to) also reported no cost figure — the real spend is even further above this total, and the next budgeted call under an affected scope will refuse until the cap is raised.`);
  }
  const rootOrphans = (!root && journal) ? rootOrphanUnknownCount(journal) : 0; // same scoping as rootFb above
  if (rootOrphans > 0) {
    say(`Warning: ${rootOrphans} additional root-level failed birth(s) (no parent to attach the orphan cost to) also reported no cost figure — tree-wide budget caps can no longer be trusted.`);
  }
  if (rootFb.calls > 0) {
    say(`(+${rootFb.calls} root-level failed birth${rootFb.calls === 1 ? '' : 's'} priced in the journal at $${rootFb.cost.toFixed(4)} — included in the total above; no passport exists to attach them to)`);
  }
  if (json) {
    emitJson({
      root,
      nodes,
      total: { cost_usd: total, calls },
      unknown_cost_calls: unknownCostCalls,
      orphan_unknown_cost_calls: orphanUnknownCostCalls,
      root_unknown_orphans: rootOrphans,
      root_failed_births: { calls: rootFb.calls, cost_usd: rootFb.cost },
      journal_degraded: degraded,
    });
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
    if (!entry) die(`No journal entry "${id}" — list unresolved ids with: ${engineHint('cost unresolved [address] [--json]')}`, 1);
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

export function cmdCostUnresolved({ scope = null } = {}) {
  replayPendingSettlements();
  const root = scope || args._[1] || null; // args._[0] is the "unresolved" subcommand token itself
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
      .map((e) => Object.assign({ session: null, t: null, outcome: null }, e, byId.get(e.id) || {}))
      .filter((e) => e.unknown && (!root || journalEntryTaints(e, root)));
  });
  if (journalCorruption) warnJournalCorruption();
  if (args.json) { emitJson({ scope: root, entries: rows }); return; }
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
  console.error(`\nResolve each with: ${engineHint('cost acknowledge <id> (--cost N | --unknown-accepted)')}`);
}
