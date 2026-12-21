// `move rollback` (#46) reverse execution, split from move-apply-run.js to keep every file
// under the structure limit. Import graph stays acyclic: this module imports the journal
// helpers from move-apply-run.js and the outcome emitter / verification helpers from
// move-apply-out.js; nothing imports it back.
//
// Runs INSIDE the move mutex (invoked from cmdMoveRollback in move-apply.js) and performs
// ALL verification itself before the first write: it re-lists the runs, re-reads the plan
// and journal fresh, refuses a run the concurrent apply completed
// (move_rollback_completed_refused) or already reversed, re-runs the fresh preview scan for
// plan-vs-tree drift (strict reconcilableWith allowlist), and checks active detached runs
// and session locks at the ACTUAL current addresses (old AND new roots) of every plan row.
// Reconciliation is per operation on the FILESYSTEM, not journal-only: a step counts as
// APPLIED when its journal carries `done` OR a bare `intent` AND the filesystem confirms
// the mutation landed (planned new values present); snapshot values present mean already
// restored; anything else is a foreign substitution and refuses (move_apply_conflict) —
// never a blind overwrite. Order: the cross-boundary restores first, then the rows in
// reverse plan order (rollback_restitch restores ONLY the specific re-stitched fields and
// reopens exactly the sessions this run closed), then the old-parent children[] name is
// re-inserted, then the ONE root rename pair back (move_meta, then move_cell — the exact
// reverse of the forward cell-then-meta order; a single rename brings the descendants
// back; the old root's descendants never need to pre-exist).
import { readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { args } from '../../../foundation/state.js';
import { updateMeta } from '../../../coordination/meta.js';
import { jsonRequested } from '../../json.js';
import { lockEntriesReadOnly } from '../../locks-display.js';
import { RUNS_DIR, effectiveRunState, readRunDescriptor, validRunId } from '../../../foundation/state/runs.js';
import { PROFILE_ID_PATTERN } from '../../../work/profiles/profile-schema.js';
import { cellDir, metaAt, readNodeId, rel, safePassport, statQuiet } from '../move-preview-scan.js';
import { movePreviewScan } from '../move-preview.js';
import { emitOutcome, proveForWrite, restitchVerdict, sessionVerdict, chainPlain, locationOf, verifyRowIdentity } from './move-apply-out.js';
import { journal, nameOf, stepDone, hasStep, listRuns, readJournal, reconcilableWith } from './move-apply-run.js';
import { precheckRollbackLocalSections, rollbackLocalSectionTransfers } from './move-local-sections.js';

// Lock rows that block, the same active/suspect set the preview scan uses.
const ACTIVE_LOCK_STATUSES = ['live', 'unknown', 'suspected-orphan', 'git-suspected-orphan'];

// Early refusal before any in-mutex state exists (run location failures): no write was
// even attempted, so work_started is honestly false.
function refuseConflict(src, runId, workStarted, extraIn, detail) {
  emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted, partial: workStarted,
    ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
    extra: { findings: [], ...(extraIn ?? {}), ...(detail ? { detail } : {}) } });
}

export function executeRollback({ runId, src }) {
  // --- in-mutex verification, before ANY write (work_started honestly false here) ---
  const runs = listRuns();
  if (runs === null) return refuseConflict(src, runId, false, {}, 'the move runs directory is unusable');
  const run = runs.find((candidate) => candidate.id === runId);
  if (!run) return refuseConflict(src, runId, false, {}, 'the run vanished while the mutex was acquired');
  const plan = run.plan;
  const runDir = run.dir;
  // The CLI pre-filters runs by plan.src, but that filter read plan.json BEFORE the mutex;
  // this in-mutex re-list re-read it. A plan substituted between the two reads (same run
  // id, different src) is refused here — never rolled back against the requested address.
  if (plan.src !== src) return refuseConflict(src, runId, false, {}, 'the run plan names a different source');
  let started = false;
  const extra = () => ({ target: plan.target, moves: plan.moves, findings: [] });
  const conflictRef = (detail, partial = started) => {
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: partial, partial,
      ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
      extra: { ...extra(), ...(detail ? { detail } : {}) } });
  }; /* node:coverage ignore next 1 */ // no-op sink for verification reads of an unsafe passport
  const refusePush = () => {}; // verification reads never downgrade an unsafe passport: conflict below
  // UUID IDENTITY proof before ANY restore write, via the shared dual-hierarchy resolver:
  // each row's cell dir and _meta dir are located at their ACTUAL addresses (old or new,
  // independently — a rollback can start at ANY interruption point: pre-rename, between
  // the renames, post-move_meta, or after partial restitch/cross/session/old-parent
  // work); the portable UUID is read at each ACTUAL location, both ids must agree with
  // each other and the plan row, the geometry must match the journal's claimed progress,
  // and the `was` snapshot must be complete for every step rollback undoes. Missing ids
  // are conflicts ("no evidence" is never "fine"); journal address strings are never
  // identity evidence.
  const assertRowIdentity = (row) => {
    const problem = verifyRowIdentity(row, rowsNow(), plan);
    if (problem) conflictRef(problem);
  };
  // Outside passports carry no plan-recorded UUID: identity = the passport's portable id
  // and the cell node.json id at the CURRENT path both resolve and AGREE (or at least
  // one resolves). Any disagreement, or total absence of both, refuses pre-write.
  const assertCrossIdentity = (address, meta) => {
    const profile = readNodeId(address);
    const raw = typeof meta?.node_id === 'string' ? meta.node_id : typeof meta?.id === 'string' ? meta.id : null;
    const passportId = raw && PROFILE_ID_PATTERN.test(raw) ? raw.toLowerCase() : null;
    const profileId = profile.id ? profile.id.toLowerCase() : null;
    if (!profileId && !passportId) conflictRef(`no node identity at ${address}`);
    if (profileId && passportId && profileId !== passportId) conflictRef(`identity disagreement at ${address}`);
  };
  const read = (address, detail) => {
    const { meta, blocked } = safePassport(refusePush, address);
    if (blocked || !meta) conflictRef(detail ?? `the passport at ${address} is unsafe or unreadable`);
    return meta;
  };
  const journalRows = readJournal(runDir, (detail) => conflictRef(detail, false));
  // BLOCKER fix (mirrored from the forward phase): THIS rollback's own journaled progress
  // (rollback_* steps via jw/step below) is mirrored into an in-memory claim list so the
  // identity/geometry verification ALWAYS sees the actual progress of the current run —
  // after the first reverse rename the checks must not conflict with what this run just
  // did. Torn-tail consistency is preserved: `live` only holds rows this run fully
  // appended; a crash discards it and resume re-reads the journal from disk.
  const live = [];
  const rowsNow = () => journalRows.concat(live);
  if (hasStep(journalRows, 'complete')) {
    // A concurrent apply completed this run while we waited on the mutex: never rolled back.
    emitOutcome({ reasonCode: 'move_rollback_completed_refused', exitCode: 4, workStarted: false,
      ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: extra() });
  }
  if (hasStep(journalRows, 'rolled_back')) {
    emitOutcome({ reasonCode: 'move_rollback_already_done', exitCode: 4, workStarted: false,
      ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: extra() });
  }
  // Plan freshness vs the current tree: a fresh full scan; error findings outside the
  // strict rename-artifact allowlist refuse with data intact.
  const fresh = movePreviewScan(plan.src, plan.target ?? null);
  const drifted = fresh.findings.filter((f) => f.severity === 'error' && !reconcilableWith(plan, f));
  if (drifted.length) {
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
      ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
      extra: { target: plan.target, moves: plan.moves, findings: fresh.findings } });
  }
  // Active state at the ACTUAL current addresses (old AND new roots of every row).
  for (const row of plan.moves) {
    for (const address of [row.old, row.new]) {
      const active = activeAt(address);
      if (active.length) conflictRef(`active state at ${address}: ${active.join('; ')}`, false);
    }
  }

  const map = {}; const revMap = {};
  // No-op rows are NOT mappings (matching the forward cross map and restitchVerdict);
  // self-entries would be harmless, but the contract excludes them here too.
  for (const row of plan.moves) { if (row.old !== row.new) { map[row.old] = row.new; revMap[row.new] = row.old; } }
  // IDENTITY of EVERY node this rollback may write, proven BEFORE THE FIRST WRITE of any
  // kind — on a mismatch the journal, plan and passports stay byte-identical (nothing
  // written; `started` is still false here). Moved rows are proven at their ACTUAL
  // located address (old or new): after the single root rename the cell dir and the
  // `_meta` passport sit under the NEW address, before it under the OLD, and
  // readNodeId/safePassport resolve both at the actual locations, never a fixed row.new.
  // Outside passports affected by cross restores are resolved at their current path;
  // data provenance (snapshot ownership) is re-derived in the cross loop below even for
  // steps recorded done/intent — journal address strings alone are never evidence.
  // EVERY row is proven (id or not): a row without a recorded id still needs its cell
  // and passport ids to agree at their actual locations.
  for (const row of plan.moves) assertRowIdentity(row);
  for (const snap of plan.cross_before ?? []) {
    const { meta } = safePassport(refusePush, snap.address);
    if (!meta) conflictRef(`the outside passport at ${snap.address} is unsafe or unreadable`);
    const journaled = journalRows.some((r) => ['cross_parent', 'cross_child', 'cross_contact'].includes(r.step)
      && r.address === snap.address && (r.status === 'done' || r.status === 'intent'));
    if (journaled || carriesRewrite(snap, meta, map, revMap)) assertCrossIdentity(snap.address, meta);
  }
  // The local.ktav precheck, BEFORE any journal write or step (started still false): both-present,
  // lost-original and other conflicts refuse with journal/plan/fs byte-identical.
  const localConflict = precheckRollbackLocalSections(plan);
  if (localConflict) conflictRef(localConflict);
  const reversedSteps = [];
  const categoryOf = (error) => error?.code === 'EUNSAFE' ? 'unsafe_path'
    : error?.code === 'ENOENT' ? 'missing_source'
    : error?.code === 'EEXIST' || error?.code === 'EPERM' ? 'destination_exists' : 'io_error';
  // Typed refusal for EVERY journal write outside step()'s intent path (and its own
  // done/failed appends): honest state, categories only — never a raw throw, no raw paths.
  const jw = (name, status, extraArg = {}) => {
    try {
      journal(runDir, name, status, extraArg);
      live.push({ step: name, status, ...extraArg });
    } catch (error) {
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { ...extra(), detail: `journal append refused (${categoryOf(error)})` } });
    }
  };
  const step = (name, row, extraArg, mutate) => {
    jw(name, 'intent', { address: row.old, ...(extraArg ?? {}) });
    started = true;
    try {
      mutate();
    } catch (error) {
      jw(name, 'failed', { address: row.old, ...(extraArg ?? {}), category: categoryOf(error) });
      emitOutcome({ reasonCode: 'move_apply_step_failed', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: extra() });
    }
    jw(name, 'done', { address: row.old, ...(extraArg ?? {}) });
    reversedSteps.push(name);
    if (!jsonRequested(args)) console.log(`  [${name}] ${row.new ?? row.old} -> ${row.old} ok`);
  };

  // --- 1. cross-boundary restores, reverse snapshot order -----------------------
  // Per-passport, per-field reconciliation: only fields whose CURRENT value is still this
  // run's rewritten one are mapped back; snapshot values are already restored; a foreign
  // substitution refuses. Applied = journalled done/intent AND the fs carries this run's
  // rewritten values (fs-only evidence counts even when the journal line was lost).
  for (const snap of [...(plan.cross_before ?? [])].reverse()) {
    const meta = read(snap.address, `the outside passport at ${snap.address} is unsafe or unreadable`);
    const journaled = journalRows.some((r) => ['cross_parent', 'cross_child', 'cross_contact'].includes(r.step)
      && r.address === snap.address && (r.status === 'done' || r.status === 'intent'));
    const carrying = carriesRewrite(snap, meta, map, revMap);
    if (!journaled && !carrying) continue;
    // Simultaneous OLD and NEW references in the ORIGINAL snapshot (a pre-existing NEW
    // link next to the moved OLD one) cannot be disambiguated from the current state —
    // refuse BEFORE mutation rather than collapse both into OLD. A NEW address ABSENT
    // from the snapshot is a side-added entry and survives untouched; a snapshot with
    // ONLY the NEW value was never rewritten by this run — mapping-back skips it
    // because its OLD form is not in the snapshot.
    for (const o of Array.isArray(snap.children) ? snap.children : []) {
      if (map[o] && snap.children.includes(map[o])) {
        conflictRef(`ambiguous children snapshot at ${snap.address}: both ${o} and ${map[o]} pre-existed`);
      }
    }
    for (const o of Array.isArray(snap.contacts) ? snap.contacts : []) {
      if (map[o] && snap.contacts.includes(map[o])) {
        conflictRef(`ambiguous contacts snapshot at ${snap.address}: both ${o} and ${map[o]} pre-existed`);
      }
    }
    // Decide the parent restore BEFORE any write (still pre-write verification here).
    // Ownership is per FIELD: a parent is restored only when THIS run actually rewrote
    // it (a recorded cross_parent step) — an unjournaled parent field with a foreign
    // edit is left alone, never confiscated; a journaled field with a foreign value
    // refuses.
    const parentJournaled = journalRows.some((r) => r.step === 'cross_parent'
      && r.address === snap.address && (r.status === 'done' || r.status === 'intent'));
    let restoreParent = null;
    if (snap.parent !== null && meta.parent === map[snap.parent]) restoreParent = snap.parent;
    else if (parentJournaled && typeof meta.parent !== 'string') {
      conflictRef(`the parent field at ${snap.address} disappeared`);
    } else if (parentJournaled && typeof meta.parent === 'string' && meta.parent !== snap.parent) {
      conflictRef(`foreign parent substitution at ${snap.address}`);
    }
    step('rollback_cross', { old: snap.address, new: snap.address }, { address: snap.address }, () => {
      proveForWrite(snap.address);
      updateMeta(snap.address, (m) => {
        if (restoreParent !== null && typeof m.parent === 'string' && m.parent === map[snap.parent]) {
          m.parent = restoreParent;
        }
        if (Array.isArray(m.children)) {
          // Only entries THIS run rewrote are mapped back: the snapshot proves which old
          // addresses the forward pass saw here; a pre-existing row pointing at a moved
          // NEW address stays exactly as-is.
          m.children = m.children.map((entry) => (typeof entry === 'string'
            && Array.isArray(snap.children) && snap.children.includes(revMap[entry] ?? '')
              ? revMap[entry] : entry));
        }
        if (Array.isArray(m.contacts)) {
          m.contacts = m.contacts.map((contact) => (contact && typeof contact.address === 'string'
            && Array.isArray(snap.contacts) && snap.contacts.includes(revMap[contact.address] ?? '')
              ? { ...contact, address: revMap[contact.address] } : contact));
        }
      });
    });
  }

  // --- 2. per-row re-stitch restores, reverse plan order ------------------------
  for (const row of [...plan.moves].reverse()) {
    const journaled = stepDone(journalRows, 'restitch', row.old)
      || journalRows.some((r) => r.step === 'restitch' && r.address === row.old && r.status === 'intent');
    // BLOCKER fix: the expected passport location is derived from the PROVEN rename state
    // (rollback progress + fs via locationOf), never from a fixed row.new assumption —
    // after a reverse rename has already landed (e.g. a re-rollback) the passport
    // legitimately sits at row.old again, which is not a conflict. Never re-executed:
    // a proven-completed step is recorded done idempotently (already_original /
    // already_reversed paths below and in unRename).
    const loc = row.old === row.new ? { at: 'old' } : locationOf(metaAt(row.old), metaAt(row.new));
    if (loc.error) conflictRef(`the _meta dir of ${row.old}: ${loc.error}`);
    const passportAt = loc.at === 'new' ? row.new : row.old;
    const probe = safePassport(refusePush, passportAt);
    if (probe.blocked || !probe.meta) { /* node:coverage ignore next 2 */ // an unsafe or unreadable passport met mid-run
      conflictRef(`the passport at ${passportAt} is unsafe or unreadable`);
    }
    const meta = probe.meta;
    // Same OLD+NEW ambiguity discipline for the row's OWN contacts snapshot: a
    // pre-existing NEW-address contact next to the moved OLD one cannot be
    // disambiguated — refuse BEFORE mutation, never collapse both into OLD.
    const wasContacts = Array.isArray(row.was?.contacts) ? row.was.contacts : [];
    for (const c of wasContacts) {
      if (c && typeof c.address === 'string' && map[c.address] /* node:coverage ignore next 1 */ // needs a contacts snapshot naming both OLD and NEW addresses
        && wasContacts.some((x) => x && x.address === map[c.address])) {
        conflictRef(`ambiguous contacts snapshot at ${row.old}: both ${c.address} and ${map[c.address]} pre-existed`);
      }
    }
    const verdict = restitchVerdict(row, plan, meta);
    if (verdict === 'original') {
      // Already restored (or the restitch never landed): record the no-op idempotently.
      jw('rollback_restitch', 'done', { address: row.old, note: 'already_original' });
      continue;
    }
    if (verdict === 'conflict'
      || (verdict === 'landed' && !journaled)) {
      // A foreign substitution — or landed values with NO journal intent at all (neither
      // this run's write nor a recorded attempt) — is never rolled back blind.
      conflictRef(`foreign substitution at ${row.new} — rollback refuses to overwrite`);
    }
    // APPLIED (journal done/intent AND the fs carries this run's planned values) → prove
    // the row's UUID identity at its ACTUAL locations, THEN restore.
    assertRowIdentity(row);
    step('rollback_restitch', row, null, () => restoreRow(row, plan, passportAt));
  }

  // --- 3. the old parent's removed children[] name -------------------------------
  const srcRow = plan.moves.find((row) => row.old === plan.src);
  if (srcRow && typeof srcRow.old_parent === 'string'
    && typeof srcRow.old_parent_children_removed === 'string') {
    const name = nameOf(plan.src);
    const journaled = stepDone(journalRows, 'old_parent_children', srcRow.old_parent, name) /* node:coverage ignore next 2 */ // needs a journalled step that the done-check missed
      || journalRows.some((r) => r.step === 'old_parent_children' && r.address === srcRow.old_parent
        && r.ref === name && (r.status === 'done' || r.status === 'intent'));
    const meta = read(srcRow.old_parent, `the old parent passport at ${srcRow.old_parent} is unsafe or unreadable`);
    const present = Array.isArray(meta.children) && meta.children.includes(name);
    if (journaled && !present) {
      // Re-INSERT exactly the removed name — never a whole-array restore; a foreign
      // re-addition (present again) is never clobbered.
      step('rollback_old_parent_children', { old: srcRow.old_parent }, { address: srcRow.old_parent, ref: name }, () => {
        proveForWrite(srcRow.old_parent);
        updateMeta(srcRow.old_parent, (m) => {
          if (Array.isArray(m.children) && !m.children.includes(name)) m.children.push(name);
        });
      });
    } else if (journaled) {
      jw('rollback_old_parent_children', 'done', { address: srcRow.old_parent, ref: name, note: 'already_present' });
    }
  }

  // --- 4. the single root rename pair back, on the source row only ---------------
  // Reverse rename with the same fs reconciliation as the forward phase: from present and
  // to absent → apply; from absent and to present → already reversed (journalled done
  // idempotently); both present is a foreign destination (refused); NEITHER present is
  // drifted state (refused — never a silent pass).
  const unRename = (name, row, from, to) => {
    // statQuiet: a transient fs error degrades to absence. The degradations stay safe:
    // both-absent is a conflict refusal, a rename over an unreadable destination surfaces
    // as step_failed, and nothing here ever degrades to a blind overwrite.
    const atFrom = statQuiet(from);
    const atTo = statQuiet(to);
    if (!atFrom && atTo) {
      jw(name, 'done', { address: row.old, path: rel(to), note: 'already_reversed' });
      return;
    }
    if (atFrom && atTo) { /* node:coverage ignore next 4 */ // both sides of a rename present: a race with another writer
      jw(name, 'failed', { address: row.old, path: rel(to), category: 'destination_exists' });
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: extra() });
    }
    if (!atFrom && !atTo) conflictRef(`both sides of the ${name} rename are gone: drifted state`, true);
    // Identity of the node being renamed back, proven at its ACTUAL locations before the write.
    assertRowIdentity(row);
    step(name, row, { path: rel(to) }, () => {
      chainPlain(from, 'dir');
      chainPlain(to, 'absent');
      renameSync(from, to);
    });
  };
  if (srcRow && srcRow.old !== srcRow.new) {
    unRename('rollback_move_meta', srcRow, metaAt(srcRow.new), metaAt(srcRow.old));
    unRename('rollback_move_cell', srcRow, cellDir(srcRow.new), cellDir(srcRow.old));
    // After both reverse renames, before `rolled_back`: the CURRENT destination section
    // (fresh edits preserved) moves back; no layer or nothing-to-move = no journal lines.
    rollbackLocalSectionTransfers({ plan, step });
  }
  jw('rolled_back', 'done');
  return reversedSteps.length;
}

// One outside snapshot: does the CURRENT passport still carry any value THIS run rewrote?
function carriesRewrite(snap, meta, map, revMap) {
  if (snap.parent !== null && typeof meta.parent === 'string' && meta.parent === map[snap.parent]) return true;
  if (Array.isArray(meta.children) && Array.isArray(snap.children)
    && meta.children.some((entry) => typeof entry === 'string' && snap.children.includes(revMap[entry] ?? ''))) return true;
  if (Array.isArray(meta.contacts) && Array.isArray(snap.contacts)
    && meta.contacts.some((c) => c && typeof c.address === 'string' && snap.contacts.includes(revMap[c.address] ?? ''))) return true;
  return false;
}

// Per-row restore: ONLY the fields the re-stitch rewrote, from the per-field `was`
// snapshots — address and parent restored exactly, contacts entries that still carry a
// moved NEW address mapped back (never whole old arrays over newer data), and every
// session this run closed reopened to its recorded previous state (additive: the entry is
// never deleted). For the source row under a target, the target's children[] has exactly
// the moved leaf's short name FILTERED back out — post-failure owner additions survive.
// The passport is written at `passportAt` — its ACTUAL located address (old after a
// reverse `move_meta` landed, new otherwise), never a fixed `row.new` assumption.
function restoreRow(row, plan, passportAt) {
  // Reverse of the forward order (passport, then target gain): the idempotent target filter
  // goes FIRST, so a crash between the two writes re-runs a still-`landed` passport restore
  // instead of reading `original` and leaving a stale leaf in the target's children[].
  const isSrc = row.old === plan.src;
  if (isSrc && plan.target && row.old !== row.new) {
    // Undo ONLY a PROVEN addition: the plan's `target_children_before` snapshot proves
    // whether apply added the leaf (apply's own `includes` guard means an ALREADY-present
    // leaf — including the whole no-op case, excluded above — was never added here). If
    // the snapshot contains the name, or is missing/unusable, rollback must NOT remove
    // it: filter-only restore of the exact added name, foreign entries never touched,
    // never a full-array restore.
    const name = nameOf(plan.src);
    const before = Array.isArray(plan.target_children_before) ? plan.target_children_before : null;
    if (before && !before.includes(name)) {
      proveForWrite(plan.target);
      updateMeta(plan.target, (parentMeta) => {
        if (Array.isArray(parentMeta.children)) {
          parentMeta.children = parentMeta.children.filter((entry) => entry !== name);
        }
      });
    }
  }
  proveForWrite(passportAt);
  updateMeta(passportAt, (meta) => {
    if (row.was) {
      meta.address = row.was.address ?? row.old;
      if (row.was.parent === null) delete meta.parent;
      else meta.parent = row.was.parent;
      if (Array.isArray(meta.contacts)) {
        const revMap = {};
        for (const r of plan.moves) revMap[r.new] = r.old;
        meta.contacts = meta.contacts.map((contact) => (contact && typeof contact.address === 'string' && revMap[contact.address]
          ? { ...contact, address: revMap[contact.address] } : contact));
      }
      // Sessions are reconciled INDIVIDUALLY (per-field, not per-passport): only entries
      // THIS run closed (its moved marking) are reopened to the recorded previous state;
      // an entry still open was never closed by this run (the restitch→session boundary
      // crash) or is already back at its snapshot state — nothing to reopen. A foreign
      // close, alteration or deletion fails the step — never a silent overwrite.
      for (const [name, wasState] of Object.entries(row.was.sessions ?? {})) {
        const s = meta.sessions?.[name];
        const v = sessionVerdict(name, row, meta);
        if (v === 'original') continue;
        if (v !== 'landed') throw new Error(`session "${name}" is in a foreign state`);
        s.state = wasState;
        delete s.moved_from_state;
        delete s.state_reason;
      }
    }
  });
}

// Read-only active-state probe at one address: detached-run descriptors whose address is
// this one and whose effective state is running/lost, plus active/suspect session locks.
// Any read failure is fail-closed evidence ('unreadable'), never silence.
function activeAt(address) {
  const reasons = [];
  let entries;
  // statQuiet: a transient error on the runs root degrades to absence ([] — no detached
  // runs found); the descriptor and lock reads below keep their fail-closed contract.
  try { entries = statQuiet(RUNS_DIR) ? readdirSync(RUNS_DIR) : []; }
  catch { return ['the detached-run directory is unreadable']; }
  for (const name of entries) { /* node:coverage ignore next 7 */ // detached-run records of the address: needs a live detached run
    if (!name.endsWith('.json') || !validRunId(name.slice(0, -5))) continue;
    let desc = null;
    try { desc = readRunDescriptor(name.slice(0, -5)); } catch { return ['a detached-run descriptor is unreadable']; }
    if (!desc || desc.address !== address) continue;
    const state = effectiveRunState(desc);
    if (state === 'running' || state === 'lost') reasons.push(`detached run ${desc.run_id} is ${state}`);
  }
  let locks;
  try { locks = lockEntriesReadOnly(address); }
  catch { return [...reasons, 'the session locks are unreadable']; }
  for (const row of locks) {
    if (ACTIVE_LOCK_STATUSES.includes(row.status)) reasons.push(`session lock ${row.session ?? '?'} (${row.status})`);
  }
  return reasons;
}
