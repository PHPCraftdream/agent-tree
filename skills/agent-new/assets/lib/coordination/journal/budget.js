import { EngineDie, engineHint } from '../../foundation/state.js';
import { newLockToken } from '../locks-core.js';
import { journalPath, withJournalMutex, journalAppendLocked, ensureJournalMigratedLocked } from './storage.js';
import { journalEntriesLocked, journalEntries, subtreeHasUnknownCost, subtreeCost, journalCorruption, BUDGET_RESERVE_FLOOR_USD, BUDGET_ESTIMATE_WINDOW } from './readers.js';
import { outboxReplayFailed, pendingSettlementsDir } from './outbox.js';

export const budgetDeps = { withJournalMutex, ensureJournalMigratedLocked, journalEntriesLocked, journalAppendLocked };

// The next-call stand-in a budgeted call reserves before its real cost is
// known: the AVERAGE of the last BUDGET_ESTIMATE_WINDOW trusted settled
// calls in the scope, floored at BUDGET_RESERVE_FLOOR_USD for a scope with
// no qualifying history. Two deliberate shapes:
// - 'import' settle records are EXCLUDED from the estimate entirely. A
//   legacy ledger migration (legacyImportRecordsLocked) writes a node's
//   whole accumulated history as ONE aggregate record, so under the old
//   max-of-all estimator the next-call estimate equaled the node's
//   LIFETIME spend — reserveBudget then demanded budget >= 2x
//   already-spent and refused every real (much smaller) call (reproduced:
//   passport calls=10 cost_usd=0.10, journal deleted, cap 0.15, a $0.01
//   send refused). Imports still count as SPEND via subtreeCost; only the
//   estimate ignores them.
// - Averaging over a sliding window lets a single expensive outlier (e.g.
//   a large resume after a stale cache) wash out instead of permanently
//   inflating every future admission in the scope.
// Not 0 on purpose — a $0 reservation gates nothing — and derived from the
// journal itself, so no per-call-site counter has to be kept in sync. A
// call whose real cost exceeds its estimate can still overshoot the cap
// by (actual - estimate) — the same one-call granularity the old
// whole-call mutex allowed — and a cap below the floor refuses every call
// (deliberately conservative: with headroom that small no call can be
// trusted to fit; request-limit is the way out).

export function liveReservationCostUsd(scopeAddress, entries) {
  let sum = 0;
  for (const e of entries) {
    if (e.settled || e.unknown) continue; // abandoned intents taint — they are not headroom
    if (e.address === null) continue;
    if (scopeAddress && !(e.address === scopeAddress || e.address.startsWith(scopeAddress + '/'))) continue;
    sum += e.est;
  }
  return sum;
}

// A budget cap is only as trustworthy as its estimate of the NEXT call — see
// BUDGET_RESERVE_FLOOR_USD/BUDGET_ESTIMATE_WINDOW above for the shape.
export function budgetCallEstimateUsd(scopeAddress, entries) {
  const trusted = entries.filter((e) => e.settled && !e.unknown && e.ack !== 'accepted' && e.call !== 'import'
    && (!scopeAddress || e.address === scopeAddress || (e.address && e.address.startsWith(scopeAddress + '/'))));
  if (trusted.length === 0) return BUDGET_RESERVE_FLOOR_USD;
  const window = trusted.slice(-BUDGET_ESTIMATE_WINDOW);
  const avg = window.reduce((s, e) => s + e.cost, 0) / window.length;
  return Math.max(avg, BUDGET_RESERVE_FLOOR_USD);
}

// The ONE atomic reservation for a paid call: check every trust gate, then
// APPEND THE INTENT — all inside one journal-mutex hold, so a concurrent
// admission on the same scope either fully precedes or fully follows this
// one. Before this, fanout_max/budget_usd were checked, then the call
// ran, then the journal was updated — two concurrent calls both passed
// the check against the SAME pre-call snapshot, and the journal only
// reflected the design's crash record did. An interleaved caller can't
// pass a stale snapshot: its admission reads the journal inside the same
// mutex and sees this intent. This is the exact race the old whole-call
// mutex closed (reproduced: cap $0.02, two parallel $0.01 calls landed at
// $0.04), closed now without serializing the calls themselves.
// scope = the intent's scope fields {call, address, session, parent}.
export function reserveBudget(scope, { scopeAddress, budget, scopeLabel, limitHint, suffix = '' }) {
  return budgetDeps.withJournalMutex(() => {
    // Round 15: migration/publish is part of the gate. A journal whose
    // migration marker + imports could not be WRITTEN (read-only file,
    // dead disk) isn't one whose history can be trusted — proceeding here
    // used to admit a paid call on an unpublished/unmigrated journal:
    // fail-open exactly when the bookkeeping is untrustworthy.
    if (!budgetDeps.ensureJournalMigratedLocked()) {
      throw new EngineDie(`Refused: the cost journal (${journalPath()}) could not be written while preparing this admission — the migration marker/import could not land, so budget bookkeeping for ${scopeLabel} can no longer be trusted right now and the call is refused before any paid work. Make the journal writable and retry.${suffix}`, 2);
    }
    // Round 15: a stranded settlement whose replay just failed (the
    // outbox drain wake()/cmdNew()/sessionNew() run right before this
    // gate) means the journal is missing a settlement it's supposed to
    // contain. Trusting it would count spend over an incomplete history;
    // refusing keeps the gate closed until the stranded settlement lands.
    if (outboxReplayFailed) {
      throw new EngineDie(`Refused: a stranded settlement could not be replayed from the outbox (${pendingSettlementsDir()}) before this admission — the journal is missing a settlement it should contain, so budget_usd for ${scopeLabel} can no longer be trusted right now. Make the journal writable / resolve the stranded settlement and retry.${suffix}`, 2);
    }
    const entries = budgetDeps.journalEntriesLocked();
    // Corruption of live money data fails CLOSED: a budget admission
    // computed over a journal we can't fully read could under-count real
    // spend, so refuse and name exactly where the file is broken.
    if (journalCorruption) {
      throw new EngineDie(`Refused: the cost journal (${journalPath()}) is corrupted at line ${journalCorruption.line} ("${journalCorruption.snippet}") — history cannot be read in full, so budget_usd for ${scopeLabel} can no longer be trusted and no further calls are allowed under it. Repair or restore the journal before calling again.${suffix}`, 2);
    }
    // Refusing an already-untrustworthy cap isn't this check's job alone:
    // an ABANDONED (owner-dead) unsettled intent or an unknown-cost
    // settlement in scope means the real spend could already be over
    // budget with no way to tell by how much. A PENDING (owner-alive)
    // sibling is NOT a taint — it's counted below, through its
    // reservation estimate.
    if (subtreeHasUnknownCost(scopeAddress, entries)) {
      throw new EngineDie(`Refused: budget_usd is set for ${scopeLabel}, but an earlier call there reported no cost figure — the cap can no longer be trusted, so no further calls are allowed under it.${suffix}`, 2);
    }
    const spent = subtreeCost(scopeAddress, entries);
    const reserved = liveReservationCostUsd(scopeAddress, entries);
    const est = budgetCallEstimateUsd(scopeAddress, entries);
    if (spent + reserved + est > budget) {
      throw new EngineDie(`${budgetGuard(scopeLabel, spent + reserved, budget)}\nTo ask for more: ${engineHint(`request-limit ${limitHint} --field budget_usd --value <N> --reason "..."`)}${suffix}`, 2);
    }
    const id = `${process.pid}-${process.hrtime.bigint()}`;
    // Round 15: the reservation IS this append. journalAppendLocked
    // returns false when the write failed; returning `id` anyway made
    // the budget gate fail OPEN precisely when its own bookkeeping
    // couldn't be trusted — the backend call ran and cost money while
    // nothing was recorded against the cap (reproduced: read-only
    // journal, budgeted send, exit 0, backend started, journal line
    // count unchanged). Fail CLOSED instead: refuse before the backend
    // is ever invoked.
    const appended = budgetDeps.journalAppendLocked({
      j: id, ev: 'intent', t: new Date().toISOString(),
      call: scope.call, address: scope.address, session: scope.session ?? null, parent: scope.parent ?? null,
      token: newLockToken(), est,
    });
    if (!appended) {
      throw new EngineDie(`Refused: the budget reservation for this call could not be written to the cost journal (${journalPath()}) — the reservation does not exist, so budget_usd for ${scopeLabel} can no longer be trusted right now and the call is refused before any paid work. Make the journal writable and retry.${suffix}`, 2);
    }
    return id;
  });
}

// A trivial string formatter, but its only call site (above) is inside
// reserveBudget — hosted here (not backend-call.js, where it originally
// sat next to callBackend) since backend-call.js is extracted after
// journal.js and would otherwise force a forward reference into a module
// that doesn't exist yet at this point in the extraction order.
export function budgetGuard(scopeLabel, spent, budget) {
  return `Refused: branch budget for ${scopeLabel} exhausted ($${spent.toFixed(4)} / $${budget}).`;
}
