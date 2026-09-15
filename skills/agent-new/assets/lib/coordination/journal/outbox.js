import { mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { META_ROOT, backendReturnedMalformed, clearBackendMalformed, restoreBackendMalformedFlag, writeJsonAtomic } from '../../foundation/state.js';
import { MutexTimeoutError } from '../../foundation/state.js';
import { withJournalMutex } from './storage.js';
import { readCostJournalLocked, journalSettleFromOut } from './readers.js';

export const outboxDeps = { withJournalMutex, readCostJournalLocked, journalSettleFromOut, writeJsonAtomic };

// ---------- settlement outbox (round 13) ----------
// A settlement whose journal write failed (the cost-journal mutex held
// fail-closed past CELL_MUTEX_WAIT_MS by a live contender, or a disk
// error) leaves its intent permanently unpaired. Once the writer exits,
// that intent reads as abandoned (owner-dead, unknown cost) and taints the
// scope — every later budgeted call there refuses with "the cap can no
// longer be trusted", forever, since nothing ever retries that specific
// settlement. The outbox is the retry: a SEPARATE sidecar directory —
// never the cost-journal file itself — holding everything a later journal
// touch needs to replay the settlement verbatim. Recording is best-effort
// in the same conservative direction as the catch it serves: if even the
// sidecar can't be written, warn — the unpaired intent still fail-closes
// the scope (safe), it just stays a manual repair.

export function pendingSettlementsDir() { return join(META_ROOT, 'pending-settlements'); }

export function pendingSettlementPath(id) {
  // Journal ids are "<pid>-<hrtime>" — filename-safe already; sanitize anyway
  // so a hand-edited or foreign id can never escape the directory.
  const safe = String(id).replace(/[^A-Za-z0-9._-]/g, '_');
  return join(pendingSettlementsDir(), `${safe}.json`);
}

// Called from every settlement catch (wake / cmdNew / sessionNew) after
// the real settlement write failed. `out` is preserved exactly as
// journalSettleFromOut would have seen it — including `undefined`,
// encoded via outPresent: false so the replay passes undefined through,
// not null. The malformed-return flag rides along so a replayed sidecar
// settles the same way the live death would have (round 16).
export function recordPendingSettlement(journalId, out, scope) {
  try {
    mkdirSync(pendingSettlementsDir(), { recursive: true });
    outboxDeps.writeJsonAtomic(pendingSettlementPath(journalId), JSON.stringify({
      j: journalId,
      t: new Date().toISOString(),
      pid: process.pid,
      scope,
      out: out === undefined ? null : out,
      outPresent: out !== undefined,
      malformedReturn: backendReturnedMalformed === true,
    }, null, 2) + '\n');
    console.error(`[agent-tree] stranded settlement for ${journalId} recorded to ${pendingSettlementPath(journalId)} — it will be replayed automatically at the next admission (budgeted or not) or the next cost command.`);
    return true;
  } catch (sidecarErr) {
    console.error(`[agent-tree] could not even record the stranded-settlement sidecar for ${journalId}: ${sidecarErr && sidecarErr.message ? sidecarErr.message : sidecarErr} — the scope stays fail-closed for budgeted calls until the journal is settled by hand.`);
    return false;
  }
}

// Replay every sidecar settlement whose journal id is still unpaired.
// Called before every admission — budgeted (the gate is about to trust
// the journal) and uncapped alike since round 16 (an unbudgeted tree's
// outbox used to sit permanently stranded on the display) — and by the
// cost commands (`cost`, `tree`, `cost unresolved`, `cost acknowledge`,
// and send's display footer), which would otherwise invite an operator to
// acknowledge blindly a figure the engine already knows from the sidecar.
// Anything stranded in the outbox settles first, which is precisely what
// un-taints a scope an earlier settlement failure poisoned. Never throws,
// and since round 15 RETURNS the outcome: true when the outbox is empty
// or every entry resolved, false when at least one replay failed —
// reserveBudget() consumes that outcome and refuses the budgeted
// admission instead of trusting a journal missing a settlement it should
// contain (before round 15 a failed replay was silently tolerated and
// the gate admitted anyway). One journalSettleFromOut call per record —
// each takes the journal mutex itself, so this must never run while
// already holding it. Round 16b: a MutexTimeoutError aborts the whole
// pass (see the catch below) — the journal mutex won't be freer for the
// next sidecar, and re-paying the deadline per sidecar turned N stranded
// settlements into N x CELL_MUTEX_WAIT_MS of dead waiting.
// Round 15: set when the most recent replayPendingSettlements() run in
// this process failed to land at least one stranded settlement. Consumed
// by reserveBudget(), which wake()/cmdNew()/sessionNew() run immediately
// after their replay, so the budget gate fails CLOSED on an incomplete
// journal — same set-at-the-replay / consume-at-the-gate shape as
// journalCorruption.
export let outboxReplayFailed = false;

export function replayPendingSettlements() {
  outboxReplayFailed = false;
  clearBackendMalformed(); // a replay is never a live malformed-return death; same rule — a replay never sees a live call's raw response
  let names;
  try { names = readdirSync(pendingSettlementsDir()); } catch { return true; } // no outbox — nothing ever stranded
  let ok = true;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const p = join(pendingSettlementsDir(), name);
    let rec = null;
    try { rec = JSON.parse(readFileSync(p, 'utf8')); } catch { continue; } // torn sidecar — next pass
    if (!rec || typeof rec.j !== 'string' || !rec.scope || typeof rec.scope !== 'object') continue;
    try {
      // Round 16: only a REAL settle counts as already-settled — a bare
      // settle-override (an operator acknowledge made blind while the
      // real figure sat stranded here) must not suppress the replay. Read
      // raw, not through journalEntriesLocked: the settle-only check
      // needs no pairing, liveness probing, or override logic.
      // cheapToken (round 16b): this section is a PARSE-ONLY read — never
      // appends, never runs ensureJournalMigratedLocked — so the cold
      // process skips the ownProcessStartTime() probe here. The settle
      // below takes its own full-token acquisition, since it writes.
      const alreadySettled = outboxDeps.withJournalMutex(() =>
        outboxDeps.readCostJournalLocked().some((e) => e.j === rec.j && e.ev === 'settle'), { cheapToken: true });
      restoreBackendMalformedFlag(rec.malformedReturn === true); // restore the sidecar's own marking
      if (!alreadySettled) {
        outboxDeps.journalSettleFromOut(rec.j, rec.outPresent === false ? undefined : rec.out, rec.scope);
      }
      clearBackendMalformed();
      try { unlinkSync(p); } catch { /* raced away — the outcome we wanted anyway */ }
    } catch (replayErr) {
      clearBackendMalformed();
      ok = false;
      // Round 16b: a MutexTimeoutError means the journal mutex is held by
      // a live contender for longer than CELL_MUTEX_WAIT_MS — and each
      // sidecar used to wait out that full deadline INDEPENDENTLY (this
      // pre-check, then the settle's own acquisition), so N stranded
      // sidecars turned the fail-fast bound into N x the deadline
      // (observed: ~47s for ONE sidecar at the 30s default). The mutex
      // won't be freer for the next sidecar, so the FIRST timeout aborts
      // the whole pass; every remaining sidecar stays untouched for the
      // next replay point — the exact state the last sidecar's failure
      // used to leave, minus the N-fold wait. Non-timeout failures (a
      // refused append, a torn journal tail) keep the per-sidecar
      // continue: one bad sidecar must not block the others, which
      // settle independently.
      if (replayErr instanceof MutexTimeoutError) {
        console.error(`[agent-tree] could not replay the stranded settlement ${rec.j} (${name}): ${replayErr && replayErr.message ? replayErr.message : replayErr} — the journal mutex is still held, so this replay pass stops here; this and any remaining stranded settlements stay in the outbox for the next admission.`);
        break;
      }
      console.error(`[agent-tree] could not replay the stranded settlement ${rec.j} (${name}): ${replayErr && replayErr.message ? replayErr.message : replayErr} — left in the outbox for the next admission.`);
    }
  }
  outboxReplayFailed = !ok;
  return ok;
}
