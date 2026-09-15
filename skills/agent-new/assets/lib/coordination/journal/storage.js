import { mkdirSync, readFileSync, appendFileSync, truncateSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { die, EngineDie, META_ROOT, writeJsonAtomic } from '../../foundation/state.js';
import { withMutexAt, newLockToken } from '../locks-core.js';
import { readMeta, walkMeta, readRootOrphanLedger } from '../meta.js';

export const storageDeps = { writeJsonAtomic, walkMeta, readMeta, readRootOrphanLedger };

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
  const rootOrphans = storageDeps.readRootOrphanLedger();
  if (rootOrphans > 0) {
    records.push({ j: 'migrate-root-orphan', ev: 'intent', t, migrated: true, call: 'orphan-import', address: null, session: null, parent: null, count: rootOrphans });
  }
  for (const addr of storageDeps.walkMeta()) {
    const m = storageDeps.readMeta(addr);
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
    storageDeps.writeJsonAtomic(journalPath(), records.map((r) => JSON.stringify(r) + '\n').join(''));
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
export function parseJournalLocked() {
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
