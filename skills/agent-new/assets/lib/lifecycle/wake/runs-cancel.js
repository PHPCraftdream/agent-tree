// `runs cancel <run-id>`: stops a detached run (send --detach, delegate task --detach). Only the run's
// own pids are signalled (the detached child and the backend it started), never a process by name.
// Refusals come before anything is written or signalled. Exit codes:
//   0  stopped, kill confirmed: the run ends failed with exit 12 and a cancelled marker;
//   9  kill not confirmed: the session lock is flagged suspected-orphan, nothing is released;
//   11 already finished: nothing done, the final state is shown;
//   4  lost: no live pid is proven, so nothing is killed;
//   3  unknown run id; 1  usage, or neither the starter nor the owner.
// A stopped run also gets its end record in <address>/runs.jsonl (outcome cancelled), written here.
import { readFileSync } from 'node:fs';
import { die, dieBeforeWork, engineHint, lockPath } from '../../foundation/state.js';
import {
  readRunDescriptor, updateRunDescriptor, validRunId, processAlive, isTerminalRun,
  withCancelRequest, cancelledRun, RUN_CANCELLED_EXIT,
} from '../../foundation/state/runs.js';
import { tokenPid, processFingerprint, markLockSuspectedOrphan, releaseLock } from '../../coordination/locks-core.js';
import { runEnd, readRuns } from '../../coordination/meta.js';
import { killProcessTree } from '../../../backends/shared/tree-kill.js';
import { emitJson } from '../../views/json.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';

// Test seam: the tree kill (the real default is killProcessTree).
export const cancelDeps = { killTree: killProcessTree };

// The call's end record in the ledger, once: only when its start line exists and no end line does yet
// (the child writes its own end before its descriptor, so a kill can land after it). No cost is written.
function bookCancelledEnd(d, runId, result) {
  const row = readRuns(d.address, 0).find((r) => r.run === runId);
  if (!row || row.ended) return;
  runEnd(d.address, runId, { cancelled: true, isError: true, result });
}

// The run's pid is proven to be its own live process: alive and, where the platform recorded a start
// time at spawn, the same process (a reused pid reads as not proven, so nothing is signalled).
export function runProcessProven(d) {
  if (!processAlive(d.pid)) return false;
  if (typeof d.pid_fingerprint !== 'string') return true; // no start time on this platform: liveness only
  return processFingerprint(d.pid) === d.pid_fingerprint;
}

// The session lock when this run holds it (its token carries the run's pid), else null.
function lockOfRun(d) {
  try {
    const lock = JSON.parse(readFileSync(lockPath(d.address, d.session), 'utf8'));
    return lock && tokenPid(lock.token) === d.pid ? lock : null;
  } catch { return null; }
}

function cancelDoc(d, outcome, state, exit, cancelRequested) {
  return {
    run_id: d.run_id, address: d.address, session: d.session, outcome, state, exit,
    cancel_requested: cancelRequested ?? d.cancel_requested ?? null,
  };
}

// The JSON document (when asked), then the outcome: code 0 prints the text; any other code dies with it.
function conclude(json, doc, text, code) {
  const outcomes = {
    stopped: ['unknown', 'run_cancelled_cost_unknown', 'inspect_state_no_retry'],
    already_finished: ['success', 'run_already_finished', 'inspect_state_no_retry'],
    not_confirmed: ['unknown', 'run_cancel_not_confirmed', 'inspect_state_no_retry'],
    lost: ['unknown', 'run_lost', 'inspect_state_no_retry'],
  };
  const [outcome, reason_code, safe_next_action] = outcomes[doc.outcome] || ['unknown', 'run_outcome_unknown', 'inspect_state_no_retry'];
  observeOutcome({ type: 'machine_outcome', document: {
    outcome, reason_code, exit_code: code, work_started: null, partial: false, paid_stage: 'unknown',
    ids: { run_id: doc.run_id }, safe_next_action,
  } });
  if (json) emitJson(doc);
  if (code === 0) { if (!json) console.log(text); return doc; }
  die(text, code);
}

function notConfirmedText(d, killed, lock, flagged, caller) {
  const head = `Not confirmed: run ${d.run_id} on "${d.address}" may still be running (${killed.note}). Nothing was released. `;
  if (!lock) return `${head}This run held no session lock, so none was flagged. Confirm pid ${d.pid} and its children are gone: ${engineHint(`runs ${d.address}`, caller)}`;
  if (!flagged) {
    return `${head}The session lock of "${d.session}" could not be flagged: do not treat "${d.address}" as safe. Confirm pid ${d.pid} and its children are gone, then ${engineHint(`locks release ${d.address} ${d.session} --force`, caller)}`;
  }
  return `${head}The session lock of "${d.session}" is flagged suspected-orphan: admission refuses it until a person has confirmed pid ${d.pid} and its children are gone. `
    + `Inspect with ${engineHint('locks list', caller)}, then ${engineHint(`locks release ${d.address} ${d.session} --force`, caller)}`;
}

// `json`: one schema-1 document on stdout (emitJson). `now`: test seam for the request time.
export function cmdRunsCancel({ runId, json = false, caller = null, now = () => new Date().toISOString() }) {
  if (!validRunId(runId)) die('Usage: runs cancel <run-id> [--json]', 1);
  const d = readRunDescriptor(runId);
  if (!d) die(`Refused: no run "${runId}". Run ids are printed by send --detach and delegate task --detach; runs <address> lists them.`, 3);
  const agent = caller && caller.agent;
  if (agent && d.caller !== agent) {
    dieBeforeWork('outside_reach', `Refused: run ${runId} on "${d.address}" was started by ${d.caller ? `"${d.caller}"` : 'the owner'}. Only its starter or the owner may cancel it; "${agent}" may read it with runs wait or runs result.`, 1);
  }
  const by = agent || 'owner';

  if (isTerminalRun(d)) {
    conclude(json, cancelDoc(d, 'already_finished', d.state, 11),
      `Already finished: run ${runId} on "${d.address}" ended as ${d.state}. Nothing was stopped.`, 11);
  }
  if (!runProcessProven(d)) {
    conclude(json, cancelDoc(d, 'lost', 'lost', 4),
      `Lost: run ${runId} on "${d.address}" has no live process (pid ${d.pid}), so nothing was killed. `
      + `Inspect first: ${engineHint(`runs ${d.address}`, caller)}, ${engineHint(`log ${d.address}`, caller)}.`, 4);
  }

  // The request is on record before the first signal.
  const at = now();
  const requested = { by, at };
  updateRunDescriptor(runId, (x) => withCancelRequest(x, by, at));
  const killed = cancelDeps.killTree(d.pid);
  if (!killed.confirmed) {
    const lock = lockOfRun(d);
    const flagged = lock ? markLockSuspectedOrphan(d.address, d.session, lock.token) : false;
    conclude(json, cancelDoc(d, 'not_confirmed', 'running', 9, requested), notConfirmedText(d, killed, lock, flagged, caller), 9);
  }

  // The run may have ended on its own just before the kill landed: its own terminal record stands.
  const fresh = readRunDescriptor(runId);
  if (fresh && isTerminalRun(fresh)) {
    conclude(json, cancelDoc(fresh, 'already_finished', fresh.state, 11, requested),
      `Already finished: run ${runId} on "${d.address}" ended as ${fresh.state} just before the stop; its own record stands.`, 11);
  }

  const error = `Cancelled: run ${runId} on "${d.address}" was stopped by runs cancel (requested by ${by} at ${at}). `
    + `The call did not finish: no result was written. If it had reached the backend, its cost is unknown until acknowledged (${engineHint('cost unresolved', caller)}). `
    + 'Files it had written stay as they are.';
  // Written before the session lock is released, so a later call on this session cannot interleave.
  bookCancelledEnd(d, runId, 'stopped by runs cancel before it finished; its cost is unknown until acknowledged');
  const lock = lockOfRun(d);
  if (lock) releaseLock(d.address, d.session, lock.token);
  const runDoc = {
    run_id: runId, address: d.address, session: d.session, outcome: 'cancelled', state: 'failed',
    exit: RUN_CANCELLED_EXIT, cancel_requested: requested, error,
  };
  updateRunDescriptor(runId, (x) => cancelledRun(x, { error, document: runDoc, ended_at: now() }));
  conclude(json, cancelDoc(d, 'stopped', 'failed', 0, requested),
    `Stopped: run ${runId} on "${d.address}": its process tree is gone (confirmed). `
    + `${lock ? 'The session lock was released.' : 'This run held no session lock.'} The call did not finish. If it had reached the backend, its cost is unknown until acknowledged (${engineHint('cost unresolved', caller)}).`, 0);
}
