// `move apply` mutation machinery (#46); the CLI entry is ../move-apply.js, shared helpers
// in ./move-apply-out.js, the reverse phase in ./move-apply-rollback.js (acyclic imports).
//
// Geometry: TWO renames total (the source row's cell dir and `_meta` passport dir — the
// whole subtree moves with them); per-row work is ONLY re-stitching current-address fields
// (`address`, `parent`, `contacts[].address`), the target children[] gain and old parent's
// loss, plus terminal `moved to <new>` closing of every OPEN session of each moved row.
// Journal steps: `begin`, `move_cell` + `move_meta`, `move_local` per moved section,
// `restitch` per row, `session_invalidate` per moved open session, `old_parent_children`,
// `cross_parent`/`cross_child`/`cross_contact` per OUTSIDE passport, `evidence_note`,
// `complete`; every mutating step: `intent` BEFORE, `done` AFTER, `failed` on failure.
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { args, writeJsonAtomic } from '../../../foundation/state.js';
import { updateMeta } from '../../../coordination/meta.js';
import { jsonRequested } from '../../json.js';
import { safeAddress, safeName, OP } from '../../../foundation/backend-call/result-projections.js';
import {
  cellDir, metaAt, previewAddresses, rel, safePassport, stat, statQuiet,
} from '../move-preview-scan.js';
import { movePreviewScan } from '../move-preview.js';
import {
  MOVES_ROOT, MOVE_MUTEX, emitOutcome, refuseBlockers, chainPlain, proveForWrite, restitchVerdict,
  sessionVerdict, crossVerdict, publicMoves, verifyRowIdentity,
  journal, stepDone, hasStep, readJournal, readPlan, listRuns, planMatches, reconcilableWith,
  refuseOnRunConflicts, passportOrRefuse,
} from './move-apply-out.js';
import {
  snapshotLocalSections, precheckApplyLocalSections, applyLocalSectionTransfers,
} from './move-local-sections.js';

export {
  MOVES_ROOT, MOVE_MUTEX, journal, stepDone, hasStep, readJournal, readPlan, listRuns, planMatches,
  reconcilableWith, refuseOnRunConflicts, passportOrRefuse,
};

export function nameOf(address) { return address.split('/').pop(); }
function parentOf(address) {
  const i = address.lastIndexOf('/');
  return i === -1 ? null : address.slice(0, i);
}

// Per-row re-stitch: ONLY current-address fields of the node's own CURRENT passport
// (`address`, `parent`, contacts[].address INSIDE the subtree) plus the source's leaf
// name ADDED to the target parent's `children[]`; updateMeta after an lstat proof.
function restitchRow(row, plan) {
  const isSrc = row.old === plan.src;
  proveForWrite(row.new);
  updateMeta(row.new, (meta) => {
    meta.address = row.new;
    if (isSrc) {
      if (plan.target) meta.parent = plan.target;
      else delete meta.parent;
    } else if (typeof meta.parent === 'string') {
      const moved = plan.moves.find((r) => r.old === meta.parent);
      if (moved) meta.parent = moved.new;
    }
    for (const contact of meta.contacts || []) {
      if (contact && typeof contact.address === 'string') {
        const moved = plan.moves.find((r) => r.old === contact.address);
        if (moved) contact.address = moved.new;
      }
    }
  });
  if (isSrc && plan.target) {
    proveForWrite(plan.target);
    updateMeta(plan.target, (parentMeta) => {
      parentMeta.children = Array.isArray(parentMeta.children) ? parentMeta.children : [];
      if (!parentMeta.children.includes(nameOf(plan.src))) parentMeta.children.push(nameOf(plan.src));
    });
  }
}

// The mutation phase, INSIDE the move mutex. Authoritative verification first — a FRESH full
// movePreviewScan, blockers verdict, plan match, run-conflict re-check: ANY drift refuses.
export function executeApply({ runId, runDir, resume, src, target, scan: preScan, plan: planIn, verb }) {
  const fresh = movePreviewScan(src, target);
  const findings = fresh.findings;
  if (resume) {
    if (fresh.moves.length && !planMatches(planIn, src, target, fresh.moves)) {
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { target, moves: publicMoves(planIn.moves), findings } });
    }
  } else if (!planMatches({ src, target, moves: preScan.moves }, src, target, fresh.moves)) { /* node:coverage ignore next 4 */ // plan drift between preview and apply: a race
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
      ids: { address: src }, nextAction: 'inspect_state_no_retry',
      extra: { target, moves: publicMoves(fresh.moves), findings } });
  }
  const blockers = findings.filter((f) => f.severity === 'error'
    && !(resume && reconcilableWith(planIn, f)));
  if (blockers.length) refuseBlockers(src, target, fresh, verb);
  // Fail-closed twin of the pre-mutex run-conflict re-check: a degraded root → null.
  const freshRuns = listRuns();
  if (freshRuns === null) { /* node:coverage ignore next 4 */ // run directory unreadable: an OS failure
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false, partial: false,
      ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
      extra: { target, moves: publicMoves(resume ? planIn.moves : fresh.moves), findings } });
  }
  refuseOnRunConflicts(freshRuns ?? [], src, target, resume ? planIn.moves : fresh.moves, resume); /* node:coverage ignore next 2 */ // finding sinks used only for an unsafe or unreadable passport
  const push = (code, fields, detail, severity) => findings.push({ code, severity: severity ?? 'info', ...fields, detail });
  const refusePush = (code, fields, detail) => findings.push({ code, severity: 'error', ...fields, detail });
  const progress = (step, row) => { if (!jsonRequested(args)) console.log(`  [${step}] ${row.old} -> ${row.new} ok`); };
  const docExtra = () => ({ target: plan.target, moves: publicMoves(plan.moves), findings });
  const conflict = (workStarted) => emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4,
    workStarted, partial: workStarted, ids: { address: src, move_run_id: runId },
    nextAction: 'inspect_state_no_retry', extra: docExtra() });
  // Journal-corruption refusal: work had started when the renames already landed. /* node:coverage ignore next 7 */ // journal corruption refusal: needs a hand-corrupted journal
  const journalConflict = (detail) => {
    const landed = !statQuiet(cellDir(plan?.src ?? src)) && Boolean(statQuiet(cellDir(planIn?.new_root ?? '')));
    const begun = resume ? (landed || anyMutation) : anyMutation;
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: begun,
      partial: begun, ids: { address: src, move_run_id: runId },
      nextAction: 'inspect_state_no_retry', extra: { detail, target, moves: publicMoves(planIn?.moves), findings } });
  };

  const map = {};
  for (const row of (resume ? planIn.moves : fresh.moves)) {
    if (row.old !== row.new) map[row.old] = row.new; // no-op rows never enter the cross map
  }

  let plan;
  if (resume) {
    plan = planIn;
  } else {
    // Fresh plan: snapshot each moved address's local.ktav section FIRST — a section
    // already at a destination refuses BEFORE the run directory exists.
    const localSnap = snapshotLocalSections(fresh.moves);
    if (localSnap.conflict) emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false, partial: false, ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: { detail: localSnap.conflict, target, moves: publicMoves(fresh.moves), findings } });
    // `was` fields (read-only at verify time) give rollback its per-field restore values
    // (address, parent, contacts deep copy, OPEN session names — no-op rows: empty).
    const rows = (resume ? planIn.moves : fresh.moves).map((row, i) => {
      const meta = passportOrRefuse(refusePush, row.old, src);
      const openSessions = {};
      if (row.old !== row.new) {
        for (const [name, sess] of Object.entries(meta.sessions ?? {})) {
          if (sess && sess.state === 'open' && safeName(name)) openSessions[name] = 'open';
        }
      }
      return { ...row, ...(localSnap.snapshots[i] !== null ? { local_section: localSnap.snapshots[i] } : {}), was: {
        address: row.old,
        parent: typeof meta.parent === 'string' ? meta.parent : null,
        contacts: Array.isArray(meta.contacts) ? JSON.parse(JSON.stringify(meta.contacts)) : null,
        sessions: openSessions,
      } };
    });
    const targetMeta = target ? passportOrRefuse(refusePush, target, src) : null;
    const movedNew = new Set(rows.flatMap((row) => [row.old, row.new]));
    const crossBefore = [];
    for (const address of previewAddresses()) {
      if (movedNew.has(address) || !safeAddress(address)) continue;
      const { meta, blocked } = safePassport(refusePush, address);
      if (blocked || !meta) continue;
      const touches = (typeof meta.parent === 'string' && map[meta.parent])
        || (meta.children || []).some((child) => typeof child === 'string' && child.includes('/') && map[child])
        || (meta.contacts || []).some((c) => c && typeof c.address === 'string' && map[c.address]);
      if (!touches) continue;
      crossBefore.push({ address,
        parent: typeof meta.parent === 'string' ? meta.parent : null,
        children: Array.isArray(meta.children) ? [...meta.children] : null,
        contacts: Array.isArray(meta.contacts)
          ? meta.contacts.map((c) => (c && typeof c.address === 'string' ? c.address : null)) : null });
    }
    // Snapshot ONLY what will be removed from the old parent's children[] (never a whole-array restore).
    const srcRow0 = rows.find((row) => row.old === src);
    const srcNoOp = srcRow0 && srcRow0.old === srcRow0.new;
    const oldParent = !srcNoOp ? parentOf(src) : null;
    let removedName = null;
    if (srcRow0 && !srcNoOp && oldParent) {
      const parentMeta = passportOrRefuse(refusePush, oldParent, src);
      if (Array.isArray(parentMeta.children) && parentMeta.children.includes(nameOf(src))) removedName = nameOf(src);
      srcRow0.old_parent = oldParent;
      srcRow0.old_parent_children_removed = removedName;
    }
    plan = { schema: 1, move_run_id: runId, src, target, new_root: target ? `${target}/${nameOf(src)}` : nameOf(src),
      started_at: new Date().toISOString(),
      moves: rows, cross_before: crossBefore,
      target_children_before: targetMeta && Array.isArray(targetMeta.children) ? [...targetMeta.children] : null,
      warnings: [...new Set(findings.filter((f) => f.severity !== 'error' && f.code !== 'rollback_plan')
        .map((f) => f.code))] };
  }
  // The local.ktav precheck: fresh plans pass; a resume over a changed/new/conflicting section refuses BEFORE any write.
  const localProblem = precheckApplyLocalSections(plan);
  if (localProblem) emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false, partial: false, ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: { detail: localProblem, target: plan.target, moves: publicMoves(plan.moves), findings } });
  // Honesty counter for work_started: set by every SUCCESSFUL mutation of THIS run; declared BEFORE readJournal.
  let anyMutation = false;
  const journalRows = readJournal(runDir, journalConflict);
  // BLOCKER fix (stale journal snapshot): the CURRENT run's own jw/step writes go only to
  // disk, so verification after the two renames merges this run's journaled progress into
  // an in-memory claim list. `live` holds only rows this run fully appended (a crash
  // discards it; resume re-reads from disk) — torn-tail consistency and no-self-conflict
  // stay intact; `journalRows` alone is only valid BEFORE the first append.
  const live = [];
  const rowsNow = () => journalRows.concat(live);
  // BLOCKER: run ALL proofs (reversibility, per-row identity incl. UUID presence) BEFORE
  // creating `_meta/moves/<id>/` or writing plan.json — a failed proof leaves NO run dir.
  for (const row of plan.moves) {
    const problem = verifyRowIdentity(row, rowsNow(), plan);
    if (problem) {
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false, partial: false,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { detail: problem, target, moves: publicMoves(plan.moves), findings } });
    }
  }
  if (!resume) {
    // The service directory is created ONLY after every proof passed (above).
    mkdirSync(runDir, { recursive: true });
    chainPlain(runDir, 'dir');
    chainPlain(join(runDir, 'plan.json'), 'absent');
    writeJsonAtomic(join(runDir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
  }
  // One mutation step: `intent` BEFORE, `done` AFTER; a failure appends `failed` with a category and refuses; targets are lstat-proven first.
  const categoryOf = (error) => error?.code === 'EUNSAFE' ? 'unsafe_path'
    : error?.code === 'ENOENT' ? 'missing_source'
    : error?.code === 'EEXIST' || error?.code === 'EPERM' ? 'destination_exists' : 'io_error';
  const jw = (name, status, extra = {}) => {
    try {
      journal(runDir, name, status, extra);
      live.push({ step: name, status, ...extra }); // mirror into the live claim list
    } catch (error) { /* node:coverage ignore next 4 */ // journal append failure: an OS write failure
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { ...docExtra(), detail: `journal append refused (${categoryOf(error)})` } });
    }
  };
  const step = (name, row, extra, mutate) => {
    jw(name, 'intent', { address: row.old, ...(extra ?? {}) });
    try {
      mutate();
      anyMutation = true;
    } catch (error) {
      jw(name, 'failed', { address: row.old, ...(extra ?? {}), category: categoryOf(error) });
      emitOutcome({ reasonCode: 'move_apply_step_failed', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: docExtra() });
    }
    jw(name, 'done', { address: row.old, ...(extra ?? {}) });
    progress(name, row);
  };

  // Resume reconciliation: the rename already happened when the source path is gone
  // (even with only an `intent`); both present = a foreign destination.
  const renameState = (from, to) => {
    const atFrom = stat(from);
    const atTo = stat(to);
    if (atFrom && atTo) return 'both';
    return atFrom ? 'source' : 'moved';
  };
  const doRename = (name, row, from, to) => {
    const state = renameState(from, to);
    if (state === 'moved') return; // the rename already happened (with or without a recorded done)
    if (state === 'both') { /* node:coverage ignore next 4 */ // destination appeared during the rename: a race
      jw(name, 'failed', { address: row.old, path: rel(to), category: 'destination_exists' });
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry', extra: docExtra() });
    }
    step(name, row, { path: rel(to) }, () => {
      chainPlain(from, 'dir');
      chainPlain(to, 'absent');
      renameSync(from, to);
    });
  };

  // Identity: the shared dual-hierarchy resolver proves each row's UUID at the ACTUAL
  // cell/_meta locations (old or new, per geometry + journal); it sees THIS run's live
  // progress via rowsNow(), so it never conflicts with its own just-done renames.
  const assertIdentity = (row) => {
    const problem = verifyRowIdentity(row, rowsNow(), plan);
    if (problem) { /* node:coverage ignore next 3 */ // identity drift of a moved row: a race
      jw('identity', 'failed', { address: row.old, ...(row.id ? { ref: row.id } : {}), category: 'identity_mismatch' });
      conflict(true);
    }
  };

  for (const row of plan.moves) {
    const isSrc = row.old === plan.src;
    const restitched = stepDone(rowsNow(), 'restitch', row.old);
    const restitchIntended = !restitched && rowsNow().some((r) => r.step === 'restitch'
      && r.address === row.old && r.status === 'intent');
    if (isSrc) {
      // THE two renames of the whole run; descendants move with them.
      if (!restitched && !restitchIntended) jw('begin', 'done', { address: row.old });
      if (row.old === row.new) {
        // A no-op row: nothing renamed, NOTHING disabled or removed — idempotent re-stitch only.
        jw('move_cell', 'done', { address: row.old, path: rel(cellDir(row.new)) });
        jw('move_meta', 'done', { address: row.old, path: rel(metaAt(row.new)) });
        progress('move_cell', row); progress('move_meta', row);
      } else {
        doRename('move_cell', row, cellDir(row.old), cellDir(row.new));
        doRename('move_meta', row, metaAt(row.old), metaAt(row.new));
        // AFTER the renames, BEFORE restitch/updateMeta: restitch sees the moved overlay
        // and migrated passports stay stripped; on resume it reconciles landed sections.
        applyLocalSectionTransfers({ plan, rowsNow, jw, step });
      }
    }
    if (restitched || restitchIntended) {
      // The CURRENT passport must equal what THIS plan wrote (landed) or its `was` values
      // (original) before anything runs; landed+done skips, intent-only re-stitches, `original` re-runs.
      const { meta, blocked } = safePassport(refusePush, row.new);
      if (blocked || !meta) conflict(true);
      const verdict = restitchVerdict(row, plan, meta);
      if (verdict === 'conflict') conflict(true); // foreign drift on a recorded step: never rewritten
      if (restitched && verdict === 'landed') {
        // A `landed` skip is NOT an identity exemption: the row's UUID identity is still
        // proven before skipping — a substituted node is a conflict, never a silent skip.
        assertIdentity(row);
        continue;
      }
    }
    if (resume) {
      passportOrRefuse(refusePush, row.new, src, true, true, docExtra());
    }
    assertIdentity(row);
    step('restitch', row, null, () => restitchRow(row, plan));
  }

  // Session invalidation: every OPEN session entry of every moved row is marked terminally
  // closed with moved evidence (enforced in lifecycle/wake/core.js and sessions.js).
  for (const row of plan.moves) {
    for (const name of Object.keys(row.was?.sessions ?? {})) {
      const invalidate = () => {
        proveForWrite(row.new);
        updateMeta(row.new, (m) => {
          const s = m.sessions?.[name];
          if (!s || s.state !== 'open') return;
          s.state = 'closed';
          s.moved_from_state = 'open';
          s.state_reason = `moved to ${row.new}`;
        });
      };
      const sessDone = stepDone(rowsNow(), 'session_invalidate', row.old, name);
      const sessIntended = !sessDone && rowsNow().some((r) => r.step === 'session_invalidate'
        && r.address === row.old && r.ref === name && r.status === 'intent');
      if (sessDone || sessIntended) {
        const { meta, blocked } = safePassport(refusePush, row.new);
        if (blocked || !meta) conflict(true);
        // landed → this run's own invalidation, confirm idempotently; original → re-run;
        // other → foreign drift on a recorded step → refuse. Intent-only landed marking
        // completes with a bare done — no re-mutate.
        const v = sessionVerdict(name, row, meta);
        if (v === 'conflict') conflict(true);
        if (v === 'landed') {
          if (sessDone) continue;
          jw('session_invalidate', 'done', { address: row.old, ref: name, was_state: 'open' });
          continue;
        }
        step('session_invalidate', row, { ref: name, was_state: 'open' }, invalidate);
        continue;
      }
      step('session_invalidate', row, { ref: name, was_state: 'open' }, invalidate);
    }
  }

  // The OLD parent's stale children[] entry: remove exactly the snapshot-recorded name.
  const srcRow = plan.moves.find((row) => row.old === plan.src);
  if (srcRow && srcRow.old !== srcRow.new && typeof srcRow.old_parent === 'string') {
    const oldParent = srcRow.old_parent;
    const name = nameOf(plan.src);
    const applied = typeof srcRow.old_parent_children_removed === 'string';
    const { meta: parentMeta, blocked } = safePassport(refusePush, oldParent);
    if (blocked || !parentMeta) conflict(true);
    const still = Array.isArray(parentMeta.children) && parentMeta.children.includes(name);
    // A `done` proves the removal landed this run; intent-only = removal unfinished.
    const removedDone = applied && stepDone(rowsNow(), 'old_parent_children', oldParent, name);
    if (!still) {
      // Already removed (or nothing to remove): done idempotently.
      jw('old_parent_children', 'done', { address: oldParent, ref: name,
        ...(applied ? {} : { note: 'nothing_to_remove' }) });
    } else if (!applied || removedDone) {
      // No snapshot-recorded removal, OR this run's done removal with the name present
      // AGAIN (foreign RE-addition): evidence, never removed.
      jw('evidence_note', 'done', { address: oldParent, ref: name });
    } else {
      // Present and this run's own unfinished removal (snapshot + no done line): remove
      // exactly the snapshotted name.
      step('old_parent_children', { old: oldParent }, { address: oldParent, ref: name }, () => {
        proveForWrite(oldParent);
        updateMeta(oldParent, (m) => {
          if (Array.isArray(m.children)) m.children = m.children.filter((entry) => entry !== name);
        });
      });
    }
  }

  // Cross-boundary pass, AFTER all rows moved. OWNERSHIP first: a field is OWNED only when
  // cross_before recorded this exact field/entry; unowned matches are NEVER modified.
  const revMap = {};
  for (const row of plan.moves) { if (row.old !== row.new) revMap[row.new] = row.old; }
  const snapOf = (address) => (plan.cross_before ?? []).find((row) => row.address === address);
  const ownedDrift = (name, address, ref) => anyMutation || stepDone(rowsNow(), name, address, ref);
  const crossField = (name, address, ref, owned, stale, landed, mutate) => {
    const extra = { address, ...(ref !== undefined ? { ref } : {}) };
    if (!owned) { jw('evidence_note', 'done', extra); return; } // unowned: never rewritten
    const verdict = crossVerdict(true, Boolean(stale), Boolean(landed));
    if (verdict === 'apply') { step(name, { old: address }, extra, mutate); return; }
    if (verdict === 'confirm' && !stepDone(rowsNow(), name, address, ref)) {
      jw(name, 'done', extra); // same ref/key as the original step; only a lost done re-appends
    } else if (verdict === 'conflict') { /* node:coverage ignore next 2 */ // owned drift found while resuming: a race
      conflict(ownedDrift(name, address, ref)); // owned drift: journal untouched
    }
  };
  const movedNew = new Set(plan.moves.map((row) => row.new));
  for (const address of previewAddresses()) {
    if (movedNew.has(address) || !safeAddress(address)) continue;
    const { meta, blocked } = safePassport(push, address);
    if (blocked || !meta) continue; // unsafe outside passports are never rewritten blind
    const snap = snapOf(address);
    // OWNED parent ONLY when the plan maps the snapshotted parent (per-field ownership):
    // a passport this run touches ONLY via contacts has NO owned parent field — an
    // unrelated/foreign parent change is skipped WITHOUT a conflict; owned fields judge
    // the CURRENT value against the field's OWN snapshot pair.
    if (snap && typeof snap.parent === 'string' && map[snap.parent]) {
      const target = map[snap.parent];
      const stale = meta.parent === snap.parent;
      if (stale) {
        step('cross_parent', { old: address }, { address }, () => {
          proveForWrite(address);
          updateMeta(address, (m) => {
            if (typeof m.parent === 'string' && m.parent === snap.parent) m.parent = target;
          });
        });
      } else if (meta.parent === target) {
        if (!stepDone(rowsNow(), 'cross_parent', address)) jw('cross_parent', 'done', { address });
      } else {
        conflict(ownedDrift('cross_parent', address)); // owned drift: never rewritten
      }
    } else if (typeof meta.parent === 'string' && (map[meta.parent] || revMap[meta.parent])) { /* node:coverage ignore next 2 */ // unowned coincidental parent match
      jw('evidence_note', 'done', { address }); // unowned coincidental match: evidence only
    }
    const kids = Array.isArray(meta.children) ? meta.children : [];
    const childIn = (v) => Boolean(snap) && Array.isArray(snap.children) && snap.children.includes(v);
    // OWNED children drift FIRST (no journal line may precede a refusal): snapshot-recorded entries must be their original or THIS plan's target.
    for (const o of Array.isArray(snap?.children) ? snap.children : []) {
      if (map[o] && !kids.includes(o) && !kids.includes(map[o])) {
        conflict(ownedDrift('cross_child', address, o));
      }
    }
    for (const child of kids) {
      if (typeof child !== 'string' || !child.includes('/')) continue; // FULL addresses only
      const rewriteChild = () => {
        proveForWrite(address);
        updateMeta(address, (m) => {
          m.children = (m.children || []).map((entry) => (entry === child ? map[child] : entry));
        });
      };
      if (map[child] && childIn(child)) {
        crossField('cross_child', address, child, true, true, false, rewriteChild);
      } else if (revMap[child] && childIn(revMap[child])) { // landed: child === map[revMap[child]]
        crossField('cross_child', address, revMap[child], true, false, true, rewriteChild);
      } else if (map[child] || revMap[child]) {
        crossField('cross_child', address, child, false, false, false, rewriteChild);
      } else if (map[`${address}/${child}`]) {
        jw('evidence_note', 'done', { address, ref: `${address}/${child}` });
      }
    }
    const contactAddresses = () => (meta.contacts || [])
      .filter((c) => c && typeof c.address === 'string').map((c) => c.address);
    const contactIn = (v) => Boolean(snap) && Array.isArray(snap.contacts) && snap.contacts.includes(v);
    // OWNED contacts drift, checked before any per-entry journal line (see children).
    for (const o of Array.isArray(snap?.contacts) ? snap.contacts : []) {
      if (map[o] && !contactAddresses().includes(o) && !contactAddresses().includes(map[o])) {
        conflict(ownedDrift('cross_contact', address, o));
      }
    }
    for (const contact of meta.contacts || []) {
      if (!contact || typeof contact.address !== 'string') continue;
      const rewriteContact = (from) => () => {
        proveForWrite(address);
        updateMeta(address, (m) => {
          for (const c of m.contacts || []) if (c && c.address === from) c.address = map[from];
        });
      };
      if (map[contact.address] && contactIn(contact.address)) {
        crossField('cross_contact', address, contact.address, true, true, false,
          rewriteContact(contact.address));
      } else if (revMap[contact.address] && contactIn(revMap[contact.address])) {
        const o = revMap[contact.address]; // landed: contact.address === map[o]
        crossField('cross_contact', address, o, true, false, true, rewriteContact(o));
      } else if (map[contact.address] || revMap[contact.address]) {
        crossField('cross_contact', address, contact.address, false, false, false,
          rewriteContact(contact.address));
      }
    }
  }

  // Evidence notes: historical/signed records still naming old addresses are NEVER rewritten.
  for (const f of findings) {
    if (!['completed_handoff_link', 'handoff_map_link', 'cwd_bound_session'].includes(f.code)) continue;
    jw('evidence_note', 'done', {
      ...(safeAddress(f.address ?? f.sender ?? f.recipient ?? '') ? { address: f.address ?? f.sender ?? f.recipient } : {}),
      ...(safeAddress(f.ref ?? '') ? { ref: f.ref } : {}),
      ...(OP.test(f.operation_id ?? '') ? { operation_id: f.operation_id } : {}),
      ...(safeName(f.session ?? '') ? { session: f.session } : {}),
    });
  }
  jw('complete', 'done');
  return { moved: plan.moves.length, findings };
}

// Shared note text for the success emission (cmdMoveApply prints it).
export const SESSIONS_NOTE = 'Sessions recorded in the moved passports are marked closed ("moved to <new address>"): native resume, send and fork through the old session refuse; history is preserved and a NEW session can still start from the cell memory (charter.md, notes, tasks) at the new location.';
