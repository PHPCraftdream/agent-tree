// `move apply <src-address> [new-parent-address] [--json | --resume]` and
// `move rollback <src-address> [--json]` (#46): the resumable application of a verified
// `move preview` plan, and the minimal owner-driven rollback of an UNCOMPLETED apply run
// (move rollback ships with #46; the standalone AREA rollback feature is #47 — a completed
// move is never rolled back here).
//
// Owner-only, exactly like preview: the command dies before ANY tree read when the caller
// is an agent. Every address operand goes through the same safety discipline as preview:
// the ENTIRE preview scan (movePreviewScan, shared verbatim with the read-only command) is
// re-run in-process as a cheap read-only diagnostics pass, and then AGAIN inside the mutex
// as the authoritative verification (executeApply in move-apply-run.js). On a FRESH apply
// any error-severity finding refuses the move (exit 4, `move_apply_blockers_present`)
// BEFORE the tree is touched. On `--resume` the scan runs FIRST for blocker detection, but
// findings that only exist because the half-moved state is mid-flight are reconciled
// against THIS run's plan (reconcilableWith — a strict rename-artifact allowlist) instead
// of refusing; any blocker OUTSIDE that allowlist still refuses.
//
// Crash safety: each apply attempt writes `_meta/moves/<move-run-id>/plan.json` (once,
// via writeJsonAtomic, before the first mutation) and appends one JSON line per step event
// to `journal.jsonl` — `intent` BEFORE each mutation, `done` AFTER it, `failed` with an
// error category on failure. Resume (`move apply --resume`) reconciles the journal against
// the filesystem step by step before acting and never re-executes a run whose `complete`
// step exists. Historical and SIGNED evidence — handoff manifests, `.handoff` copy
// directories, area-handoff owner-map .md files with their signed markers, run descriptors,
// dialog/history and every append-only record — is NEVER rewritten; each operation still
// referencing old addresses is recorded as an informational `evidence_note` journal step so
// the owner knows what evidence remains. Cwd-bound sessions are never resumed or rewritten
// as records: apply marks every OPEN session of the moved rows terminally closed with a
// `moved to <new address>` reason, so an incompatible native resume/send/fork through the
// old session refuses by construction while history stays intact and a NEW session can
// still start from the cell memory at the new location; a no-op move disables nothing.
//
// Concurrency: the whole mutation phase runs under the tree's own mutex machinery
// (withMutexAt, locks-core/mutex.js — the same primitive that guards births and passport
// rewrites) on ONE fixed move-scoped path, `_meta/locks/_move.mutex`. It is invisible to
// lockEntries (only reads `*.json`) so it can never collide with a session lock, and a
// parallel apply of the same (or any) subtree blocks on the same file and fails closed
// (MutexTimeoutError → `move_apply_locked`, exit 4) rather than ever proceeding unlocked.
// A foreign lock is never deleted or stolen: withMutexAt only ever reclaims a PROVEN corpse
// (unparseable or past-ceiling with a dead owner token) through claimReclaimedPath, the same
// rule every other mutex in the tree uses. No legacy `lock.json` is ever unlinked.
//
// No model call anywhere: apply/rollback are pure filesystem and passport operations.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { args, die, dieBeforeWork, MutexTimeoutError } from '../../foundation/state.js';
import { withMutexAt } from '../../coordination/locks-core.js';
import { jsonRequested, emitJson } from '../json.js';
import { safeAddress } from '../../foundation/backend-call/result-projections.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';
import { checkTreeRoot } from './move-preview-scan.js';
import { movePreviewScan } from './move-preview.js';
import {
  MOVES_ROOT, MOVE_MUTEX, SESSIONS_NOTE, executeApply, listRuns, planMatches,
  reconcilableWith, refuseOnRunConflicts,
} from './move/move-apply-run.js';
import { executeRollback } from './move/move-apply-rollback.js';
import { emitOutcome, refuseBlockers } from './move/move-apply-out.js';

const APPLY_USAGE = 'Usage: move apply <src-address> [new-parent-address] [--json] | move apply --resume <src-address> [new-parent-address] [--json]   (this command DOES change the tree and is owner-only)';
const ROLLBACK_USAGE = 'Usage: move rollback <src-address> [--json]   (this command DOES change the tree and is owner-only)';
// Test seam: cmdMoveRollback's executor is injectable so an EUNSAFE error can propagate deterministically to the CLI boundary.
export const moveApplyDeps = { executeRollback };

function ownerGate(caller, verb) {
  if (caller?.agent) {
    dieBeforeWork('owner_only', `Refused: ${verb} is available only to the tree owner. "${caller.agent}" is an agent (identified by `
      + `${caller.via === 'env' ? 'AGENT_TREE_CALLER' : 'its working directory'}); ask the tree owner to run it.`, 1);
  }
}

export function cmdMoveApply({ caller } = {}) {
  ownerGate(caller, 'move apply');
  const resume = args.resume !== undefined;
  // `--resume` is a bare switch, but parseArgs hands a switch the next token as its value —
  // `move apply --resume a/b` lands the address IN args.resume. Both spellings are accepted:
  // the value form (`move apply --resume <src>`) and the preview-style trailing switch
  // (`move apply <src> [new-parent] --resume`).
  const inlineSrc = typeof args.resume === 'string' ? args.resume : null;
  const src = inlineSrc ?? args._[1];
  const target = inlineSrc ? (args._[1] ?? null) : (args._[2] ?? null);
  const extraOperand = inlineSrc ? args._[2] : args._[3];
  if (args._[0] !== 'apply' || !src || extraOperand !== undefined) die(APPLY_USAGE, 1);
  if (!safeAddress(src) || (target !== null && !safeAddress(target))) die('Invalid move address.', 1);
  checkTreeRoot();
  const verb = resume ? 'move apply --resume' : 'move apply';

  // Cheap READ-ONLY diagnostics pass BEFORE the mutex: the same full scan, used only to
  // fail fast on obvious blockers and to detect resume ambiguity early. The AUTHORITATIVE
  // verdict is the fresh scan re-run inside the mutex (executeApply): it re-checks
  // blockers, plan match, occupancy of both hierarchies at both roots and the run list,
  // and refuses on ANY drift before the first rename.
  const scan = movePreviewScan(src, target);

  // Existing runs for this source: an unfinished journal whose plan matches this exact
  // verification means the previous attempt was interrupted; one that does NOT match is an
  // ambiguity (addresses changed, new blockers) that is never guessed around; a COMPLETE
  // journal means the move was already applied and is never re-executed.
  const runs = listRuns();
  if (runs === null) {
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
      ids: { address: src }, nextAction: 'inspect_state_no_retry',
      extra: { target, moves: scan.moves, findings: scan.findings } });
  }
  const candidates = runs.filter((run) => run.plan.src === src);
  if (resume) {
    if (!candidates.length) die(`Refused: no move run journal for "${src}" — nothing to resume.`, 1);
    if (candidates.length > 1) {
      die(`Refused: several move run journals name "${src}": ${candidates.map((r) => r.id).join(', ')} — resume refuses to guess which run is meant; resolve the stale runs first.`, 1);
    }
  }
  // On resume the run's OWN plan is authoritative for the moves map: a half-moved tree no
  // longer yields the full scan map (a landed source is source_missing). While the source
  // is still in place the fresh verification must reproduce the plan EXACTLY — any drift
  // (addresses changed, rows added since) is an ambiguity refused before anything else.
  const runPlan = resume ? candidates[0].plan : null;
  if (resume && scan.moves.length && !planMatches(runPlan, src, target, scan.moves)) {
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
      ids: { address: src, move_run_id: candidates[0].id }, nextAction: 'inspect_state_no_retry',
      extra: { target, moves: runPlan.moves, findings: scan.findings } });
  }
  // Blockers, after resume reconciliation: on `--resume` mid-flight findings covered by the
  // strict rename-artifact allowlist (reconcilableWith) are not blockers; everything else is.
  const blockers = scan.findings.filter((f) => f.severity === 'error'
    && !(resume && reconcilableWith(runPlan, f)));
  if (blockers.length) refuseBlockers(src, target, scan, verb);
  refuseOnRunConflicts(runs, src, target, resume ? runPlan.moves : scan.moves, resume);

  // The run to execute: on a fresh apply a new UUID; on a resume the one matched run.
  const runId = resume ? candidates[0].id : randomUUID();
  const runDir = join(MOVES_ROOT, runId);

  // Every mutation below — plan write included — happens under the move mutex.
  let result;
  try {
    result = withMutexAt(MOVE_MUTEX, `move apply ${src}`, () =>
      executeApply({ runId, runDir, resume, src, target, scan, plan: runPlan, verb }));
  } catch (error) {
    if (error instanceof MutexTimeoutError) {
      // The timeout fired before ANY mutation: this process wrote nothing under an
      // unacquired mutex, so work_started is honestly false.
      emitOutcome({ reasonCode: 'move_apply_locked', exitCode: 4, workStarted: false,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { target, moves: resume ? runPlan.moves : scan.moves, findings: scan.findings } });
    }
    if (error?.code === 'EUNSAFE') {
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { target, moves: scan.moves, findings: scan.findings,
          detail: `unsafe write target: ${error.unsafePath ?? '(unknown)'}` } });
    }
    throw error;
  }
  const { moved, findings } = result;
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success', reason_code: resume ? 'move_apply_resumed_ok' : 'move_apply_ok', exit_code: 0,
    work_started: true, partial: false, paid_stage: 'not_started',
    ids: { address: src, move_run_id: runId, moved }, safe_next_action: 'none' } });
  if (jsonRequested(args)) emitJson({ schema: 1, scope: src, src, target, move_run_id: runId, moved, findings });
  else {
    console.log('Evidence notes');
    console.log(`  ${SESSIONS_NOTE}`);
    console.log(`${verb}: ${moved} move(s) applied.`);
  }
  return { src, target, move_run_id: runId, moved, findings };
}

// `move rollback <src-address> [--json]`: reverse the COMPLETED steps of an UNCOMPLETED
// apply run, in reverse journal order, with every verification inside the move mutex. A
// completed move is refused (move rollback ships with #46 and never touches a completed
// move; the standalone AREA rollback is #47); a run already rolled back is refused too.
// Each reverse step is journalled as `rollback_*` intent/done in the SAME journal.jsonl.
export function cmdMoveRollback({ caller } = {}) {
  ownerGate(caller, 'move rollback');
  const src = args._[1];
  if (args._[0] !== 'rollback' || !src || args._[2] !== undefined) die(ROLLBACK_USAGE, 1);
  if (!safeAddress(src)) die('Invalid move address.', 1);
  checkTreeRoot();
  const runs = listRuns();
  if (runs === null) {
    emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: false,
      ids: { address: src }, nextAction: 'inspect_state_no_retry',
      // No plan exists yet and rollback runs no scan, so findings is the observation piece
      // available: the refusal envelope still carries it (moveRefusalResult re-projects).
      extra: { findings: [] } });
  }
  const candidates = runs.filter((run) => run.plan.src === src);
  if (!candidates.length) {
    emitOutcome({ reasonCode: 'move_rollback_no_run', exitCode: 4, workStarted: false,
      ids: safeAddress(src) ? { address: src } : {}, nextAction: 'inspect_state_no_retry' });
  }
  if (candidates.length > 1) {
    die(`Refused: several move run journals name "${src}": ${candidates.map((r) => r.id).join(', ')} — resolve the stale runs first; rollback refuses to guess.`, 1);
  }
  const runId = candidates[0].id;
  // Pre-mutex work above is read-only run LOCATION. ALL verification — plan freshness vs
  // the current tree, journal integrity, the run directory identity, the actual state of
  // every affected path in BOTH hierarchies (including post-rename addresses), active
  // locks/runs at the ACTUAL current addresses, and per-operation fs+plan reconciliation —
  // happens INSIDE withMutexAt in executeRollback, before the first write, so a concurrent
  // completion of the apply is never rolled back (move_rollback_completed_refused) and a
  // drifted tree is refused with data intact.
  let reversed = 0;
  try {
    reversed = withMutexAt(MOVE_MUTEX, `move rollback ${src}`, () =>
      moveApplyDeps.executeRollback({ runId, src }));
  } catch (error) {
    if (error instanceof MutexTimeoutError) {
      emitOutcome({ reasonCode: 'move_apply_locked', exitCode: 4, workStarted: false,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { findings: [] } });
    }
    if (error?.code === 'EUNSAFE') {
      // A write target became unsafe (symlink/junction) mid-run: refused before anything
      // was written through it; earlier journalled steps may already have mutated.
      emitOutcome({ reasonCode: 'move_apply_conflict', exitCode: 4, workStarted: true, partial: true,
        ids: { address: src, move_run_id: runId }, nextAction: 'inspect_state_no_retry',
        extra: { findings: [], detail: `unsafe write target: ${error.unsafePath ?? '(unknown)'}` } });
    }
    throw error;
  }
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success', reason_code: 'move_apply_rolled_back', exit_code: 0,
    work_started: true, partial: false, paid_stage: 'not_started',
    ids: { address: src, move_run_id: runId, reversed }, safe_next_action: 'none' } });
  // A --json invocation emits EXACTLY one JSON document — no trailing console line.
  if (jsonRequested(args)) emitJson({ schema: 1, scope: src, src, move_run_id: runId, reversed });
  else console.log(`move rollback: ${reversed} step(s) reversed.`);
  return { src, move_run_id: runId, reversed };
}
