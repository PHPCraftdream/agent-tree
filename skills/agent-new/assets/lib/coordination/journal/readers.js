import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCK_STALE_MS, META_ROOT, EngineDie, backendReturnedMalformed } from '../../foundation/state.js';
import { tokenPid, tokenLiveness, newLockToken } from '../locks-core.js';
import { journalPath, withJournalMutex, journalAppendLocked, ensureJournalMigratedLocked, parseJournalLocked } from './storage.js';

export const readersDeps = { withJournalMutex, journalAppendLocked, ensureJournalMigratedLocked };
export const BUDGET_RESERVE_FLOOR_USD = 0.01;
export const BUDGET_ESTIMATE_WINDOW = 8;

// Both read the COST JOURNAL (see journalPath) — not the passport ledgers,
// not the two legacy orphan counters, which are display mirrors written in
// lockstep with the journal's own settlements.
export function subtreeCost(scopeAddress, entries = journalEntries()) {
  return entries.reduce((sum, e) => {
    if (e.unknown || e.address === null) return sum; // no trusted figure to add, by definition
    if (scopeAddress && !(e.address === scopeAddress || e.address.startsWith(scopeAddress + '/'))) return sum;
    return sum + e.cost;
  }, 0);
}

// A budget cap is only as trustworthy as every call counted toward it: one
// call in scope with an unknown-cost settlement — or an unpaired intent
// (a process that died between the journal's two writes) — means the real
// total could already be higher than subtreeCost() reports, with no way to
// tell by how much.
export function subtreeHasUnknownCost(scopeAddress, entries = journalEntries()) {
  return entries.some((e) => journalEntryTaints(e, scopeAddress));
}

// An entry taints `scope` when no trusted figure exists for it AND it
// belongs to that scope: same prefix convention as the walkMeta()-based
// readers, plus two deliberate over-scopes — address === null (migrated
// root-orphan history: no address exists to blame it on) and a ROOT-level
// birth attempt (parent === null) whose cost never landed on any existing
// node, which — per the old root_orphan_ledger design — taints every scope,
// not just its own. Unsettled intents arrive here pre-resolved: pending
// (owner alive/undeterminable) entries have unknown:false and never taint;
// abandoned (owner dead) ones do.
export function journalEntryTaints(e, scope) {
  if (!e.unknown) return false;
  if (e.address === null) return true;
  if (!scope || e.address === scope || e.address.startsWith(scope + '/')) return true;
  return e.call === 'birth' && e.parent === null;
}
export function journalIntent({ call, address, session = null, parent = null }) {
  if (!existsSync(META_ROOT)) return null; // no tree — nothing has ever run here
  const id = `${process.pid}-${process.hrtime.bigint()}`;
  // Same owner token reserveBudget() writes: liveness of THIS token is
  // what splits PENDING (a real call still running) from ABANDONED
  // (writer died between intent and settlement) for an unsettled intent.
  // Omitting it made every uncapped in-flight call read as abandoned the
  // moment budget_usd was switched on mid-flight — a sibling capped call
  // then refused on a taint that wasn't one. Computed before the mutex:
  // probe cost stays outside it.
  const token = newLockToken();
  const record = { j: id, ev: 'intent', t: new Date().toISOString(), call, address, session, parent, token };
  readersDeps.withJournalMutex(() => {
    // Round 15: fail-closed, mirroring reserveBudget() which already gates
    // the SAME two failures on the capped path. The uncapped path kept the
    // old best-effort behavior: an intent that silently failed to land left
    // a billed call invisible to the journal — a hard kill mid-call
    // stranded no unpaired intent, `cost unresolved` listed nothing, and
    // the next call was admitted with no memory of the vanished
    // (potentially real) spend. The intent IS the crash-marker; when it
    // can't be written the marker guarantee is void, so refuse here,
    // before the backend is ever invoked.
    if (!readersDeps.ensureJournalMigratedLocked()) {
      throw new EngineDie(`Refused: the cost journal (${journalPath()}) could not be written while preparing this call — the migration marker/import could not land, so the durable intent every billed call requires cannot be recorded and the call is refused before any paid work. Make the journal writable and retry.`, 2);
    }
    const appended = readersDeps.journalAppendLocked(record);
    if (!appended) {
      throw new EngineDie(`Refused: the cost-journal intent for this call could not be written (${journalPath()}) — the intent does not exist, so a hard crash mid-call would stay invisible to every future budget check and the call is refused before any paid work. Make the journal writable and retry.`, 2);
    }
  });
  return id;
}

// scope = the same {call, address, session, parent} the intent recorded —
// the settlement repeats it so the record stands alone even if its intent
// line was lost (and so migration imports, which write one shape only,
// scope right).
export function journalSettle(id, scope, outcome, cost, unknown) {
  withJournalMutex(() => {
    // A settle replayed from the outbox can be the FIRST write to a
    // fresh/reset journal; if it lands before the migration marker, every
    // later ensureJournalMigratedLocked() check reads the journal as
    // already-initialized, stamps `imports: 0`, and the passport's legacy
    // spend silently vanishes from budget accounting. (Safe: the migration
    // never calls back into journalSettle, so there's no recursion.)
    ensureJournalMigratedLocked();
    // Round 15: the settle is IDEMPOTENT AT THE APPEND. The outbox
    // replay's alreadySettled pre-check (replayPendingSettlements) runs
    // under a SEPARATE journal-mutex acquisition from this append, so two
    // concurrent replayers can both observe "not settled" and both append
    // — the deduplicating Map in journalEntriesLocked collapsed the cost,
    // but the append-only FILE carried two identical settle lines for one
    // journal id. Re-checking here, as the first thing under the append's
    // own mutex, closes that window for every settle caller at any
    // interleaving. A duplicate is a no-op, not an error: both replayers
    // wanted the same settlement landed, and the loser's sidecar unlink
    // must stay a success.
    // Round 16: only a REAL settle deduplicates. A settle-override (the
    // operator's cost acknowledge — possibly made blind while the real
    // figure sat stranded in the settlement outbox) must not swallow the
    // underlying settlement: the override keeps winning at read time
    // (journalEntriesLocked applies it last), but the real number still
    // has to land in history.
    const alreadySettledHere = readCostJournalLocked().some((e) => e.j === id && e.ev === 'settle');
    if (alreadySettledHere) return;
    // A failed append must THROW, not vanish: a settlement that never
    // lands leaves its intent permanently unpaired (unknown cost,
    // fail-closed scope), and the outbox sidecar is written only by the
    // settle catches — which fire on exceptions exactly as they already do
    // for a mutex timeout. Swallowing here would silently bypass that
    // recovery path.
    const ok = journalAppendLocked({
      j: id, ev: 'settle', t: new Date().toISOString(),
      outcome, cost: cost || 0, unknown: unknown === true,
      call: scope.call, address: scope.address, session: scope.session ?? null, parent: scope.parent ?? null,
    });
    if (!ok) throw new Error(`cost-journal append failed for settlement ${id} — routing the stranded settlement to the outbox`);
  });
}

// Settle from a callBackend() result. out === undefined means callBackend
// died before returning a result: a backend THROW (pre-call by contract)
// books the trusted 'rejected', cost 0; a malformed RETURN (the
// shape-check failed on a value the backend actually produced) books
// 'error', cost 0, unknown: true — the call may have run and cost money.
export function journalSettleFromOut(id, out, scope) {
  if (!out) {
    if (backendReturnedMalformed) { journalSettle(id, scope, 'error', 0, true); return; }
    journalSettle(id, scope, 'rejected', 0, false);
    return;
  }
  // Same rule as wake()/cmdNew()/sessionNew(): known iff the backend
  // vouched for it, or said nothing about costAvailable but returned a
  // real number.
  const costKnown = out.costAvailable === true
    || (out.costAvailable !== false && typeof out.costUsd === 'number');
  const outcome = out.rejected ? 'rejected'
    : out.launchFailed ? 'launch-failed'
      : out.isError ? 'error'
        : 'ok';
  // Nothing ran (rejected/launch-failed) -> cost definitionally 0, trusted.
  // An error turn is unknown ONLY when the backend didn't report a figure
  // for it — round 16: claude.js's `is_error` JSON branch now carries
  // `total_cost_usd` when the CLI itself priced the failed turn, so a
  // died-but-priced call is trusted like any other known-cost settlement
  // instead of unconditionally taxed as unknown (the backend-side fix had
  // no effect on the engine until this line stopped overriding costKnown
  // for every isError).
  const unknown = out.rejected || out.launchFailed ? false : !costKnown;
  journalSettle(id, scope, outcome, (costKnown && typeof out.costUsd === 'number') ? out.costUsd : 0, unknown);
}

// Mid-file corruption found by the MOST RECENT readCostJournalLocked() in
// this process, or null. Set and consumed only inside withJournalMutex
// sections (every reader/consumer runs under one), so there's no
// cross-section visibility to get wrong.
export let journalCorruption = null;

// Raw paired read — caller MUST hold the journal mutex. Sets journalCorruption.
export function readCostJournalLocked() {
  const { records, corruption } = parseJournalLocked();
  journalCorruption = corruption;
  return records.filter((e) => e.ev === 'intent' || e.ev === 'settle' || e.ev === 'settle-override'); // markers pair with nothing; a settle-override pairs with the entry whose j it carries
}

// PENDING vs ABANDONED for an intent with no settlement yet — the `pending`
// field of journalEntriesLocked. Round 14: a token-carrying intent whose
// timestamp is YOUNGER than LOCK_STALE_MS is classified with the CHEAP
// half of the liveness check only — process.kill(pid, 0), microseconds,
// no subprocess. The expensive half (the start-time verification, needed
// only to unmask a REUSED pid — since round 19 a file read on Linux and a
// no-op elsewhere; the SKIP is what keeps cold commands fast either way) is
// what made one
// admission's journal-mutex hold grow with N in-flight reservations: N
// sequential ~1s spawns while every other money reader/writer waited on
// the same mutex (observed: ~10 in-flight calls pushed a single hold to
// 10-20s, past other waiters' 30s deadlines). Semantics are unchanged
// where it matters: a young intent whose owner pid is GONE resolves
// ABANDONED immediately (a crash must taint the scope at once, not
// LOCK_STALE_MS later — the killed call may have burned tokens that will
// never be recorded), and EPERM (alive but unsignalable) stays PENDING
// exactly like the full check's 'unknown'. The one tolerated gap — a
// REUSED pid masquerading as a live young owner — self-corrects: once the
// intent ages past LOCK_STALE_MS the full v2 check runs and resolves it.
// An intent OLDER than LOCK_STALE_MS is a reclaim candidate and gets the
// full check, start-time verification included. Legacy tokenless intents
// keep the pre-token verdict (tokenLiveness(undefined) === 'dead').
function journalIntentPendingLocked(intent) {
  const token = intent ? intent.token : undefined;
  const pid = tokenPid(token);
  if (pid != null) {
    const t = Date.parse(intent.t);
    if (!Number.isNaN(t) && Date.now() - t < LOCK_STALE_MS) {
      try { process.kill(pid, 0); return true; } // alive — pending, no start-time probe
      catch (e) { return e && e.code === 'ESRCH' ? false : true; } // gone — abandoned now
    }
  }
  return tokenLiveness(token) !== 'dead';
}

export function journalEntriesLocked() {
  const byId = new Map();
  for (const e of readCostJournalLocked()) {
    const cur = byId.get(e.j) || { id: e.j };
    if (e.ev === 'intent') cur.intent = e;
    else if (e.ev === 'settle-override') cur.override = e;
    else cur.settle = e;
    byId.set(e.j, cur);
  }
  return [...byId.values()].map((cur) => {
    // Records are self-contained, so a settlement whose intent line was
    // lost (or a migration import, which writes one shape only) still
    // scopes right.
    const src = cur.settle || cur.intent || {};
    // PENDING vs ABANDONED for an intent with no settlement yet, decided
    // by the same liveness machinery lock reclaim uses: the intent
    // carries the writer's lock token; alive-or-undeterminable means a
    // real call is genuinely still running (PENDING — no taint, but its
    // recorded estimate counts against budget headroom via
    // liveReservationCostUsd); confirmed dead means the process died
    // between the intent write and the settlement write (ABANDONED —
    // unknown cost, taints the scope exactly as any unpaired intent
    // always has). A legacy intent with no token resolves 'dead',
    // matching the pre-token behavior where ANY unpaired intent was unknown.
    const pending = !cur.settle && !cur.override && journalIntentPendingLocked(cur.intent);
    // An operator settle-override (cmdCostAcknowledge) is APPEND-ONLY:
    // history is never edited, the override simply wins over the
    // underlying records because it's read last. Records are
    // self-contained, so the override still scopes right via src (=
    // settle || intent); the override itself carries no scope fields.
    // unknown->false un-taints subtreeHasUnknownCost; a --cost override
    // feeds subtreeCost; an --unknown-accepted override does NOT (its
    // true cost stays unknown, so the estimator skips it).
    const ack = cur.override;
    let unknown = cur.settle ? cur.settle.unknown === true : !pending;
    let cost = cur.settle && cur.settle.unknown !== true ? (Number(cur.settle.cost) || 0) : 0;
    if (ack) {
      unknown = false;
      if (typeof ack.cost === 'number') cost = ack.cost;
    }
    return {
      id: cur.id,
      address: src.address ?? null,
      parent: src.parent ?? null,
      call: src.call || null,
      count: src.count || 1,
      settled: !!cur.settle || !!cur.override, // an acknowledged ABANDONED intent is resolved — not a live reservation
      pending,
      unknown,
      cost,
      ack: ack ? (typeof ack.cost === 'number' ? 'cost' : 'accepted') : null,
      est: cur.intent && typeof cur.intent.est === 'number' && cur.intent.est > 0 ? cur.intent.est : BUDGET_RESERVE_FLOOR_USD,
    };
  });
}

export function journalEntries() {
  return withJournalMutex(() => {
    ensureJournalMigratedLocked();
    return journalEntriesLocked();
  });
}

// Read-only counterpart for `subtree`: no migration, no append. Returns null when
// ensureJournalMigratedLocked would write (no marker, or an import not yet
// certified); the caller then degrades instead of writing. Mirrors its branches.
export function journalEntriesReadOnly() {
  if (!existsSync(journalPath())) return [];
  return withJournalMutex(() => {
    const { records, marker } = parseJournalLocked();
    if (!marker) return null;
    const migrated = records.filter((r) => r.migrated === true).length;
    const certified = typeof marker.imports === 'number' && marker.imports === migrated;
    const trustedLive = records.some((r) => r.migrated !== true && r.ev !== 'meta');
    if (!certified && !trustedLive) return null;
    return journalEntriesLocked();
  });
}

// Display reads don't gate a spend decision, but they must not LAUNDER
// corruption either: say loudly that the figures printed may under-count.
export function warnJournalCorruption() {
  console.error(`WARNING: the cost journal (${journalPath()}) is corrupted at line ${journalCorruption.line} ("${journalCorruption.snippet}") — these cost figures may under-count real spend; repair the file before trusting any budget cap.`);
}

// Display counts — the journal-derived equivalents of the legacy
// per-passport orphan_unknown_cost_calls counter (failed births PARENTED at
// this address + failed `session new` at this address) and of the
// tree-wide root orphan ledger (failed root-level births + migrated
// root-orphan history).
export function nodeOrphanUnknownCount(address, entries = journalEntries()) {
  return entries.reduce((n, e) => n + (e.unknown && (
    (e.call === 'session-new' && e.address === address)
    || (e.call === 'birth' && e.parent === address)
    || (e.call === 'orphan-import' && e.address === address)
  ) ? e.count : 0), 0);
}

export function rootOrphanUnknownCount(entries = journalEntries()) {
  return entries.reduce((n, e) => n + (e.unknown && (
    (e.call === 'birth' && e.parent === null && e.address !== null)
    || (e.call === 'orphan-import' && e.address === null)
  ) ? e.count : 0), 0);
}

// Per-node display figures for ONE address's OWN cost-journal entries — the
// journal-derived replacement for the passport ledger mirrors
// (meta.ledger.cost_usd / unknown_cost_calls / calls) in the display paths
// (printSendResult / cmdTree / cmdCost). The mirrors are written once at
// call time and never revisited, so an operator settle-override (`cost
// acknowledge`) corrected budget admission while these displays kept
// reporting the pre-acknowledge figures — contradicting the budget gate on
// the same render. Reading the journal here makes display and admission
// agree by construction (round 15 P1: the journal is the single source
// for cold reads and the post-send summary).
//
// Selection, matched to what each figure meant in the passport ledger:
// - cost: every non-pending own entry with a trusted figure — settled
//   known costs, migration 'import' history, and `--cost`-acknowledged
//   entries; an `--unknown-accepted` entry has no figure by definition
//   and adds 0.
// - calls/unknown: own entries minus the orphan-shaped unknowns (failed
//   session-new / orphan-import) — nodeOrphanUnknownCount() owns those
//   and they surface as the separate `+orphan` flag, never inside ledger
//   figures. Unlike the passport mirror (which counted only turns that
//   returned a response), a settled error turn and an abandoned intent
//   count as the call attempts they are: both taint budget, and hiding
//   either from the denominator would reintroduce the display/admission
//   contradiction.
// - pending (owner alive, call in flight) entries are skipped: no settled
//   call, no figure — busyLabel() already shows the activity.
// Known drift vs the old mirrors, accepted by design: a migration
// 'import' entry counts as one call (its historical per-node count isn't
// in the journal's paired rows), and a migrated tree's historical
// unknown-call count shows as 1 unreported entry (the journal records
// the taint, not the old magnitude). The journal is the source of truth
// now; exact mirror parity is explicitly not a goal.
export function nodeLedgerFromJournal(address, entries = journalEntries()) {
  let cost = 0, calls = 0, unknown = 0;
  for (const e of entries) {
    if (e.pending || e.address !== address) continue;
    if (e.unknown && (e.call === 'session-new' || e.call === 'orphan-import')) continue; // +orphan flag's territory (see nodeOrphanUnknownCount)
    if (e.unknown) { unknown += e.count; calls += 1; continue; }
    cost += e.cost;
    calls += 1;
  }
  return { cost, calls, unknown };
}

// Round 16b: the KNOWN-cost counterpart of the orphan counts above — a
// failed birth whose turn the backend DID price. Its settlement is trusted
// in the journal, but the address never got a passport (never came
// alive), so the walkMeta()-keyed per-node reads never see it. Sums
// settled, non-unknown, non-pending `birth` entries parented at `parent`
// whose address is not a live passport (`parent === null` = root-level,
// same convention as rootOrphanUnknownCount). A live birth's cost shows
// on its own node line — excluded here by liveAddresses, never
// double-counted.
export function failedBirthKnownCost(parent, entries, liveAddresses) {
  let cost = 0, calls = 0;
  for (const e of entries) {
    if (e.pending || e.unknown || e.call !== 'birth' || e.parent !== parent) continue;
    if (e.address === null || liveAddresses.has(e.address)) continue;
    cost += e.cost;
    calls += 1;
  }
  return { cost, calls };
}
