// journal.js — the append-only cost journal (_meta/cost-journal.jsonl):
// intent/settle record pairs, the legacy-ledger one-shot migration, the
// settlement outbox (stranded-settlement retry), budget reservation, and the
// journal-derived cost-arithmetic readers (subtreeCost/subtreeHasUnknownCost).
// This is the money/concurrency-critical core — every hardening round this
// project has had touched this file.
//
// Depends on state.js (constants, die, the malformed-return flags),
// locks-core.js (withMutexAt/newLockToken/tokenPid/tokenLiveness), and
// meta.js (readMeta/walkMeta/readRootOrphanLedger, needed only by the
// one-shot legacy import). locks-core.js has no dependency back on this
// file — see its own header comment for why the two aren't circular.

import {
  mkdirSync, readFileSync, appendFileSync, truncateSync, existsSync, readdirSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  die, EngineDie, MutexTimeoutError, LOCK_STALE_MS, META_ROOT, writeJsonAtomic,
  backendReturnedMalformed, clearBackendMalformed, restoreBackendMalformedFlag,
} from './state.js';
import { withMutexAt, newLockToken, tokenPid, tokenLiveness } from './locks-core.js';
import { readMeta, walkMeta, readRootOrphanLedger } from './meta.js';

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

// ---------- cost journal ----------
/// Append-only money ledger, tree-wide: _meta/cost-journal.jsonl. ONE file
/// for the whole _meta/ tree (a failed ROOT-level birth has no address to
/// scope a per-node file to). Every billed backend call writes TWO records
/// sharing one id:
///   intent     — before the call: {j, ev:'intent', t, call, address,
///                session, parent, token}. address is the address the call
///                runs under (for a birth: the address about to be born;
///                null only for migrated root-orphan history, which has no
///                address at all).
///   settlement — after the call returns: {j, ev:'settle', t, outcome,
///                cost, unknown} referencing the SAME id. outcome mirrors
///                runs.jsonl's vocabulary: 'ok' | 'error' | 'rejected' |
///                'launch-failed' ('import' for migration records).
///                unknown: true = the backend ran but reported no usable
///                cost figure (or died mid-turn); 'rejected'/'launch-failed'
///                mean nothing ran — cost is definitionally 0 and trusted.
/// The FIRST record in the file is always the migration marker {j:
/// '__migration__', ev:'meta', t, version:1, imports:N} — proof the legacy
/// import ran, checked against file CONTENT, not file existence (see
/// ensureJournalMigratedLocked). imports certifies how many migrated import
/// records the marker was published with: the marker is COMPLETE only when
/// marker.imports equals the actual migrated-record count in the file, and
/// publication is atomic (see publishJournalLocked), so a marker can never
/// exist without its imports. A journal that can't show a complete marker
/// is treated as never-migrated and rebuilt from the legacy mirrors; once
/// the marker IS present, a structurally invalid line that isn't the
/// file's final append is corruption of live money data, and budgeted
/// admission refuses on it.
/// The structural guarantee: an intent with NO settlement (the process
/// crashed between the two writes) is BY DEFINITION an unknown-cost call —
/// no call site has to remember to increment anything; a reader just
/// notices the unpaired id. This file is the source of truth for
/// subtreeCost()/subtreeHasUnknownCost(); the passport ledgers and the two
/// legacy orphan counters are display mirrors kept in write-lockstep with it.
///
/// Appends go through one SHORT mutex: an append-only format needs no
/// read-modify-write lock, only serialization of the appendFileSync
/// itself. Records are self-contained (both shapes carry
/// address/call/parent) so a settlement whose intent line was lost is
/// still attributable.
export function journalPath() { return join(META_ROOT, 'cost-journal.jsonl'); }

// opts forwards withMutexAt's options. Only current use: cheapToken (round
// 16b, the wiring round 16a's option was waiting for) — a caller may opt
// into the cheap v1 mutex token ONLY for a section that provably never
// writes the journal — today exactly one site, the outbox replay's
// alreadySettled pre-check (a parse-only read below). Everything that can
// MUTATE keeps the full v2 token: journalIntent/journalSettle/
// reserveBudget/the cost acknowledge appends, and the read-sounding
// journalEntries() runs ensureJournalMigratedLocked(), which can fire the
// one-time legacy MIGRATION WRITE. A mid-hold death there leaves a corpse
// whose token a later reclaimer must tie to a REUSED pid (the v2
// start-time fingerprint); a cheap v1-token corpse whose pid the OS hands
// to a long-lived stranger would read "alive" and wedge the journal mutex
// past its stale ceiling for that stranger's whole lifetime — unacceptable
// for the one lock every money reader serializes on. A millisecond-scale
// parse-only read carries no such obligation: its dead token is
// reclaimable exactly like every pre-v2 token always was.
export function withJournalMutex(fn, opts = {}) {
  return withMutexAt(join(META_ROOT, 'locks', '_cost-journal.mutex'), 'cost-journal', fn, opts);
}

function journalLineParse(line) {
  try { return JSON.parse(line); } catch { return null; }
}
// The exact validity rule parseJournalLocked enforces, shared with the
// tail repair below so writer and reader can never drift apart.
// 'settle-override' is the operator's append-only cost acknowledgement
// (see cmdCostAcknowledge): a complete, self-contained record like a
// settle, so both the parser and the tail repair must accept it — an
// unknown ev here would be judged corruption and fail-close every later
// budget check.
function journalRecordValid(e) {
  return !!e && typeof e.j === 'string' && (e.ev === 'intent' || e.ev === 'settle' || e.ev === 'settle-override'
    || (e.ev === 'meta' && e.j === JOURNAL_MIGRATION_ID));
}

// Caller MUST hold the journal mutex. Best-effort for INTENT records, same
// rule as runsAppend: a call must never fail because its own bookkeeping
// couldn't be written. A lost INTENT line is the one non-conservative
// direction (the call goes unrecorded); accepted because a filesystem this
// broken fails the call itself far earlier. A lost SETTLE line is the
// opposite: it strands the intent unpaired forever (unknown cost,
// fail-closed scope), so this returns true/false instead of swallowing —
// settlement callers (see journalSettle) escalate a false into the
// settlement-outbox path.
export function journalAppendLocked(record) {
  try {
    mkdirSync(META_ROOT, { recursive: true });
    // Normalize a torn tail BEFORE appending: appending onto an
    // unterminated torn line would fuse this record into that garbage —
    // one invalid line where two records belong. Worse for an intent: a
    // live reservation a concurrent admission can't see and may wrongly
    // admit over the cap; and once the settlement lands after the fused
    // line, the reader's torn-final tolerance is gone and every later
    // budgeted call refuses on what is now mid-file corruption.
    const repair = journalTailRepairLocked();
    if (repair && typeof repair.truncateAt === 'number') truncateSync(journalPath(), repair.truncateAt);
    if (repair && repair.terminate) appendFileSync(journalPath(), '\n' + JSON.stringify(record) + '\n');
    else appendFileSync(journalPath(), JSON.stringify(record) + '\n');
    return true;
  } catch (err) {
    console.error(`[agent-tree] WARNING: cost-journal append failed (${err && err.message ? err.message : err}) — the ${record && record.ev === 'settle' ? 'settlement' : 'record'} was NOT written.`);
    return false;
  }
}

// Caller MUST hold the journal mutex. Decides what (if anything) must be
// repaired before the next append so the new record lands on its OWN line:
//   null                  — file missing, empty, ends in '\n', or ends in
//                           blank bytes: nothing torn, append as-is
//   { truncateAt: N }     — file ends in an unterminated GARBAGE chunk (a
//                           hard kill mid-append): drop via
//                           fs.truncateSync, then append normally
//   { terminate: true }   — the unterminated chunk is a COMPLETE valid
//                           record that lost only its final newline (tear
//                           landed between '}' and '\n'): keep it,
//                           re-terminate by prefixing '\n' to the next append
// Truncating an invalid TERMINATED line is deliberately NOT done: the
// reader treats that as corruption and fails closed — dropping it here
// could erase real history (a glued line can contain fused record bytes)
// and turn a loud refusal into silent under-counting.
function journalTailRepairLocked() {
  const p = journalPath();
  let buf;
  try { buf = readFileSync(p); } catch { return null; } // no journal yet — appendFileSync creates it
  let lastNl = -1;
  for (let i = buf.length - 1; i >= 0; i--) { if (buf[i] === 0x0a) { lastNl = i; break; } }
  if (lastNl === buf.length - 1) return null; // ends with '\n' — fast path, nothing torn
  const tail = buf.toString('utf8', lastNl + 1);
  if (!tail.trim()) return null; // blank trailing bytes are formatting, not damage
  if (journalRecordValid(journalLineParse(tail))) return { terminate: true };
  return { truncateAt: lastNl + 1 }; // torn garbage — drop the unrecoverable chunk
}

// One-shot import of pre-journal history, COMPUTED but not written: returns
// the records; the caller decides how they land (publishJournalLocked for a
// fresh journal, completeLegacyImportLocked for a legacy one) — under the
// journal mutex so two processes can't double-import. Orphan counters fold
// in as synthetic UNPAIRED intent records (unpaired = unknown cost, the
// journal's own definition — no separate outcome word needed; `count`
// carries the old counter's magnitude); session ledgers fold in as one
// settled 'import' record per address so historical spend AND unknown-cost
// taint survive the switch. Records are derived READ-ONLY from the legacy
// mirrors — the old files are never deleted or mutated by migration; they
// stay as history and as the display mirror's source. Each record's j key
// is deterministic per source ('migrate-root-orphan',
// 'migrate-ledger-${addr}', 'migrate-orphan-${addr}'), and that
// determinism is exactly what makes keyed re-import idempotent (see
// completeLegacyImportLocked): re-running after a human deletes the
// journal re-imports the CURRENT counters/ledgers, so counts stay exact
// rather than doubling.
function legacyImportRecordsLocked() {
  const t = new Date().toISOString();
  const records = [];
  const rootOrphans = readRootOrphanLedger();
  if (rootOrphans > 0) {
    records.push({ j: 'migrate-root-orphan', ev: 'intent', t, migrated: true, call: 'orphan-import', address: null, session: null, parent: null, count: rootOrphans });
  }
  for (const addr of walkMeta()) {
    const m = readMeta(addr);
    if (!m) continue;
    const led = m.ledger || {};
    const calls = led.calls || 0, costUsd = led.cost_usd || 0;
    const unknownCalls = led.unknown_cost_calls || 0, failed = led.failed_calls || 0;
    if (calls > 0 || costUsd > 0 || unknownCalls > 0 || failed > 0) {
      // Round 15: the KNOWN spend and the UNKNOWN-cost calls are now TWO
      // records. The old single record packed cost_usd into a settle with
      // unknown:true whenever unknown_cost_calls > 0 — journalEntriesLocked
      // zeroes unknown settlements' cost, so the historical KNOWN spend was
      // invisible to budget admission, and a later `cost acknowledge <id>
      // --unknown-accepted` untainted the record while leaving cost at 0:
      // the known money silently and permanently vanished from the model.
      // Now the trusted 'ok' settle carries the known cost alone (never
      // unknown, so acknowledges can't touch it), and the unknown half is
      // its own unpaired intent record — same shape family as
      // migrate-orphan-${addr} below (an unpaired intent IS unknown cost by
      // the journal's own definition; count carries the magnitude), so it
      // taints subtreeHasUnknownCost, shows in `cost unresolved` with its
      // count, and is acknowledged on its own without touching known spend.
      // Deliberately uses its own call label, 'unknown-import', not
      // 'orphan-import': nodeOrphanUnknownCount folds 'orphan-import'
      // records into a node's failed-birth/failed-session-new display
      // count, and a ledger unknown_cost_call is a call that RAN with no
      // reported figure — a different species the tree display must not
      // conflate (taint, unresolved, and acknowledge are label-agnostic).
      records.push({
        j: `migrate-ledger-${addr}`, ev: 'settle', t, migrated: true,
        call: 'import', address: addr, session: null, parent: m.parent ?? null,
        outcome: 'ok',
        cost: costUsd, unknown: false,
        calls, failed_calls: failed,
      });
    }
    if (unknownCalls > 0) {
      // Key stays deterministic (re-import idempotency, see
      // completeLegacyImportLocked) and disjoint from the old single
      // `migrate-ledger-${addr}` key. Forward-only note: a journal already
      // migrated by an OLDER engine carries the old mixed record under
      // `migrate-ledger-${addr}` and a COMPLETE marker, so
      // ensureJournalMigratedLocked short-circuits and never re-imports —
      // no retroactive unknown-half record is owed to it. The one exposure
      // is a cross-version PARTIAL import (old-engine crash tail completed
      // by this engine): the old key counts as "already imported", so the
      // trusted known-cost settle isn't re-appended and that address's
      // known spend stays hidden until the documented journal-reset
      // recovery. Accepted for this pre-1.0 internal tool: no upgrade
      // migration path exists or is tested for old-shape journals.
      records.push({ j: `migrate-ledger-unknown-${addr}`, ev: 'intent', t, migrated: true, call: 'unknown-import', address: addr, session: null, parent: m.parent ?? null, count: unknownCalls });
    }
    const orphans = m.orphan_unknown_cost_calls || 0;
    if (orphans > 0) {
      records.push({ j: `migrate-orphan-${addr}`, ev: 'intent', t, migrated: true, call: 'orphan-import', address: addr, session: null, parent: m.parent ?? null, count: orphans });
    }
  }
  return records;
}

// The journal's FIRST record once the legacy migration has run: {j:
// '__migration__', ev:'meta', t, version:1, imports:N}. Migration
// completion is a fact about the journal's CONTENT, so the marker lives in
// the journal itself — mere file existence proved nothing: a file zeroed
// by an operator (instead of deleted) or gutted by a disk issue still
// "existed", so the one-shot legacy import never re-ran and the journal
// silently read as zero history — a budget cap that real prior spend
// should already have tripped stayed armed against an empty ledger.
const JOURNAL_MIGRATION_ID = '__migration__';

function journalMigrationMarker(imports) {
  return { j: JOURNAL_MIGRATION_ID, ev: 'meta', t: new Date().toISOString(), version: 1, imports };
}

// Caller MUST hold the journal mutex. Publishes a COMPLETE journal —
// marker PLUS every synthetic import record — as one filesystem operation:
// write all records to the writeJsonAtomic temp sibling, then rename over
// the journal. A reader can therefore never observe a marker without its
// imports: the marker a crash could previously strand alone
// (writeJournalMarkerFirstLocked returned, migrateLegacyCostLedgersLocked
// never ran) meant "migration done" to every future check while the
// legacy history it certified was silently gone — a cap real spend should
// have tripped stayed armed against $0.
// No fsync: writeFileSync+rename is the atomic-durability bar every other
// money-adjacent write here already uses (passports, config); adding
// fsync only here would buy nothing the surrounding design relies on.
function publishJournalLocked(records) {
  mkdirSync(META_ROOT, { recursive: true });
  try {
    writeJsonAtomic(journalPath(), records.map((r) => JSON.stringify(r) + '\n').join(''));
    return true;
  } catch (err) {
    // Unwritable meta root — same rule as journalAppendLocked, but a
    // caller that needs the publication to have happened (reserveBudget
    // via ensureJournalMigratedLocked) must be able to SEE the failure, so
    // this returns true/false instead of swallowing it.
    console.error(`[agent-tree] WARNING: cost-journal publish failed (${err && err.message ? err.message : err}) — the migration marker + its import records were NOT written.`);
    return false;
  }
}

// Caller MUST hold the journal mutex. Finishes a possibly-incomplete
// legacy import WITHOUT double-counting: an import record is appended
// only when no record with its deterministic j key is already present. A
// complete legacy import appends nothing; the crash window (marker, zero
// imports) appends the full set; a partial one appends exactly the
// missing tail. Safe because the legacy sources are read-only and the
// keys are deterministic.
function completeLegacyImportLocked(records) {
  const have = new Set(records.filter((r) => r.migrated === true).map((r) => r.j));
  let ok = true;
  for (const rec of legacyImportRecordsLocked()) {
    // A failed append means the import is INCOMPLETE, not best-effort:
    // the caller (ensureJournalMigratedLocked) reports the journal as not
    // yet trustworthy and the budget gate refuses. Non-gate callers
    // ignore the return exactly as they always ignored append failures.
    if (!have.has(rec.j) && !journalAppendLocked(rec)) ok = false;
  }
  return ok;
}

// Structural parse + validation of the journal, shared by the migration
// check and the money readers. Caller MUST hold the journal mutex. Returns:
//   records    — every structurally valid record (intent / settle / marker)
//   marker     — the migration-marker record, or null
//   corruption — {line, snippet} for the FIRST structurally invalid line
//                that is NOT the file's last non-blank line, or null
// A blank line is formatting, not damage. An invalid LAST line is the torn
// final append a hard kill leaves behind — tolerated exactly as readRuns()
// tolerates its own. Appends are serialized under the journal mutex, so an
// invalid line with valid lines AFTER it can't be a torn append: it's real
// corruption, and whatever record it destroyed is money history this file
// no longer has.
function parseJournalLocked() {
  const p = journalPath();
  if (!existsSync(p)) return { records: [], marker: null, corruption: null };
  const lines = readFileSync(p, 'utf8').split('\n');
  let last = -1;
  for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].trim()) { last = i; break; } }
  const records = [];
  let marker = null;
  let corruption = null;
  for (let i = 0; i <= last; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const e = journalLineParse(line);
    const valid = journalRecordValid(e);
    if (!valid) {
      if (i === last) continue; // torn final line after a hard kill — same tolerance as readRuns()
      if (!corruption) corruption = { line: i + 1, snippet: line.slice(0, 120) };
      continue;
    }
    records.push(e);
    if (e.ev === 'meta' && !marker) marker = e;
  }
  return { records, marker, corruption };
}

/// Caller MUST hold the journal mutex. Returns whether the journal is
/// certified ready (migration complete AND writable): reserveBudget treats
/// false as a fail-closed refusal; other callers ignore the return, unchanged.
export function ensureJournalMigratedLocked() {
  const { records, marker } = parseJournalLocked();
  if (marker) {
    const migratedCount = records.filter((r) => r.migrated === true).length;
    // Certified complete: the marker's own imports count matches the file.
    if (typeof marker.imports === 'number' && marker.imports === migratedCount) return true;
    // A legacy (imports-less) marker followed by LIVE (non-migrated)
    // records: traffic ran after the marker was trusted, so any missing
    // legacy history is entangled with post-marker spend inside the grown
    // mirrors — keyed completion from them could double-count live spend.
    // Trust the marker; the entangled remainder stays visible in the
    // legacy display mirrors.
    if (records.some((r) => r.migrated !== true && r.ev !== 'meta')) return true;
    // Legacy marker with no live traffic: finish the import by key — this
    // is exactly the crash window (marker alone, or a partial import tail).
    return completeLegacyImportLocked(records);
  }
  if (records.length > 0) {
    // Valid records but no marker: a PRE-MARKER journal (written by an
    // older engine). Its first record could only have followed a completed
    // migration, so the history is live — stamp the marker WITHOUT
    // re-importing, which would double-count that history.
    return journalAppendLocked(journalMigrationMarker(0));
  }
  // No file / 0 bytes / no parseable record: a fresh or RESET journal.
  // Publish marker + full import ATOMICALLY (see publishJournalLocked) —
  // the marker is the literal first record and certifies the import that
  // ships with it.
  const imports = legacyImportRecordsLocked();
  return publishJournalLocked([journalMigrationMarker(imports.length), ...imports]);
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
  withJournalMutex(() => {
    // Round 15: fail-closed, mirroring reserveBudget() which already gates
    // the SAME two failures on the capped path. The uncapped path kept the
    // old best-effort behavior: an intent that silently failed to land left
    // a billed call invisible to the journal — a hard kill mid-call
    // stranded no unpaired intent, `cost unresolved` listed nothing, and
    // the next call was admitted with no memory of the vanished
    // (potentially real) spend. The intent IS the crash-marker; when it
    // can't be written the marker guarantee is void, so refuse here,
    // before the backend is ever invoked.
    if (!ensureJournalMigratedLocked()) {
      throw new EngineDie(`Refused: the cost journal (${journalPath()}) could not be written while preparing this call — the migration marker/import could not land, so the durable intent every billed call requires cannot be recorded and the call is refused before any paid work. Make the journal writable and retry.`, 2);
    }
    const appended = journalAppendLocked(record);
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
    writeJsonAtomic(pendingSettlementPath(journalId), JSON.stringify({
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
      const alreadySettled = withJournalMutex(() =>
        readCostJournalLocked().some((e) => e.j === rec.j && e.ev === 'settle'), { cheapToken: true });
      restoreBackendMalformedFlag(rec.malformedReturn === true); // restore the sidecar's own marking
      if (!alreadySettled) {
        journalSettleFromOut(rec.j, rec.outPresent === false ? undefined : rec.out, rec.scope);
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
export const BUDGET_RESERVE_FLOOR_USD = 0.01;
// How many recent trusted settled calls the next-call estimate averages
// over. A window (not the historical max) so one outlier ages out of the
// estimate after 8 subsequent calls instead of raising the bar forever.
export const BUDGET_ESTIMATE_WINDOW = 8;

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
  const trusted = entries.filter((e) => e.settled && !e.unknown && e.call !== 'import'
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
  return withJournalMutex(() => {
    // Round 15: migration/publish is part of the gate. A journal whose
    // migration marker + imports could not be WRITTEN (read-only file,
    // dead disk) isn't one whose history can be trusted — proceeding here
    // used to admit a paid call on an unpublished/unmigrated journal:
    // fail-open exactly when the bookkeeping is untrustworthy.
    if (!ensureJournalMigratedLocked()) {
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
    const entries = journalEntriesLocked();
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
      throw new EngineDie(`${budgetGuard(scopeLabel, spent + reserved, budget)}\nTo ask for more: node agent-tree.js request-limit ${limitHint} --field budget_usd --value <N> --reason "..."${suffix}`, 2);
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
    const appended = journalAppendLocked({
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
