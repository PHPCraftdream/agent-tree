// `runs wait <run-id>` and `runs result <run-id>`: collect a detached call (send --detach,
// delegate task --detach). Exit 10 means still running (nothing is stopped); exit 4 means lost
// (its process is gone with no end record: never resubmitted here); otherwise the exit code of the call.
import { die, sleepMs, preWork, refuseOutOfReach, engineHint } from '../../foundation/state.js';
import { readRunDescriptor, validRunId, effectiveRunState } from '../../foundation/state/runs.js';
import { emitJson } from '../../views/json.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';

export const RUN_WAIT_DEFAULT_S = 90;
export const RUN_WAIT_MAX_S = 600;
const POLL_MS = 500;

// The run's descriptor when the caller may read it: the caller started it, or it ran on a strict
// descendant of the caller (the owner may read any run). Unknown id: exit 3.
export function readRunForCaller(runId, caller, verb) {
  const d = readRunDescriptor(runId);
  if (!d) die(`Refused: no run "${runId}". Run ids are printed by send --detach and delegate task --detach; runs <address> lists them.`, 3);
  if (caller && caller.agent && d.caller !== caller.agent) {
    preWork('outside_reach', () => refuseOutOfReach(caller, { verb, address: d.address, mode: 'strict' }));
  }
  return d;
}

// `--timeout` value in whole seconds, 1 to RUN_WAIT_MAX_S. A bare flag or junk is a usage error.
export function timeoutFromFlag(raw) {
  if (raw === undefined) return RUN_WAIT_DEFAULT_S;
  const n = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > RUN_WAIT_MAX_S) {
    die(`--timeout must be a whole number of seconds from 1 to ${RUN_WAIT_MAX_S} (default ${RUN_WAIT_DEFAULT_S}).`, 1);
  }
  return n;
}

// The messages a run's exit carries (exported for the tests; the hints follow engineHint's one rule).
export function lostRunMessage(d, caller) {
  return `Lost: run ${d.run_id} on "${d.address}" has no end record and its process (pid ${d.pid}) is gone. `
    + 'Absence of a terminal record is not proof of failure: the call may have finished and committed its work. '
    + `Inspect before resubmitting: ${engineHint(`runs ${d.address}`, caller)}, ${engineHint(`log ${d.address}`, caller)}, `
    + `${engineHint('locks list', caller)}. Nothing was resubmitted.`;
}
export function stillRunningMessage(runId, address, elapsedS, caller) {
  return `Still running: run ${runId} on "${address}" has been running for ${elapsedS}s. Nothing was stopped; wait again: ${engineHint(`runs wait ${runId}`, caller)}`;
}
export function notFinishedMessage(runId, address, caller) {
  return `Not finished: run ${runId} on "${address}" is still running. Nothing was stopped; read it later: ${engineHint(`runs result ${runId}`, caller)}`;
}

// Prints a finished run the way the foreground call would have, then dies with its exit code on failure.
function emitFinished(d, json) {
  const cancelled = d.state === 'failed' && d.document?.exit === 12;
  const response = Boolean(d.document) && !cancelled;
  const outcome = cancelled ? 'unknown' : d.state === 'done' ? 'success' : d.state === 'failed' && response ? 'failure_after_work' : 'unknown';
  const costKnown = response && typeof d.document?.cost_usd === 'number';
  // The stored answer is the designated caller-facing answer of the run
  // (including a saved partial answer); it reaches the schema-2 result
  // projection. Error prose, the session id, and the raw document stay out.
  const answer = response && typeof d.document?.answer === 'string' && d.document.answer ? d.document.answer : null;
  observeOutcome({ type: 'machine_outcome', document: {
    outcome, reason_code: cancelled ? 'run_cancelled_cost_unknown' : d.state === 'done' ? 'run_completed' : d.state === 'failed' && !response ? 'run_result_unknown' : 'run_completed_failure',
    exit_code: Number.isInteger(d.exit) ? d.exit : Number.isInteger(d.document?.exit) ? d.document.exit : d.state === 'done' ? 0 : 1,
    work_started: response ? true : null, partial: false,
    paid_stage: costKnown ? 'backend_completed_cost_known' : 'unknown',
    ids: { run_id: d.run_id }, safe_next_action: outcome === 'success' || outcome === 'failure_after_work' ? 'none' : 'inspect_state_no_retry',
    ...(answer ? { answer } : {}),
  } });
  for (const line of d.warnings || []) console.error(line);
  if (json) {
    if (d.document) emitJson(d.document);
  } else if (d.state === 'done') {
    console.log(d.result ?? '');
  }
  if (d.state !== 'done') die(d.error ?? `run ${d.run_id} ${d.state}`, d.exit ?? 1);
  return d.document;
}

function finish(d, state, json, caller) {
  if (state === 'lost') {
    observeOutcome({ type: 'machine_outcome', document: { outcome: 'unknown', reason_code: 'run_lost', exit_code: 4, work_started: null, partial: false, paid_stage: 'unknown', ids: { run_id: d.run_id }, safe_next_action: 'inspect_state_no_retry' } });
    die(lostRunMessage(d, caller), 4);
  }
  return emitFinished(d, json);
}

// Waits for the run to end, up to `timeoutS` seconds. Never stops the run.
export function cmdRunsWait({ runId, timeoutS = RUN_WAIT_DEFAULT_S, json = false, caller = null, now = Date.now, sleep = sleepMs }) {
  if (!validRunId(runId)) die('Usage: runs wait <run-id> [--timeout <seconds>] [--json]', 1);
  const started = now();
  for (;;) {
    const d = readRunForCaller(runId, caller, 'runs wait');
    const state = effectiveRunState(d);
    if (state !== 'running') return finish(d, state, json, caller);
    const elapsed = now() - started;
    if (elapsed >= timeoutS * 1000) {
      observeOutcome({ type: 'machine_outcome', document: { outcome: 'unknown', reason_code: 'run_still_running', exit_code: 10, work_started: null, partial: false, paid_stage: 'unknown', ids: { run_id: runId }, safe_next_action: 'inspect_state_no_retry' } });
      die(stillRunningMessage(runId, d.address, Math.floor(elapsed / 1000), caller), 10);
    }
    sleep(Math.min(POLL_MS, timeoutS * 1000 - elapsed));
  }
}

// Reads a run without waiting: finished -> its result; still running -> exit 10.
export function cmdRunsResult({ runId, json = false, caller = null }) {
  if (!validRunId(runId)) die('Usage: runs result <run-id> [--json]', 1);
  const d = readRunForCaller(runId, caller, 'runs result');
  const state = effectiveRunState(d);
  if (state === 'running') {
    observeOutcome({ type: 'machine_outcome', document: { outcome: 'unknown', reason_code: 'run_still_running', exit_code: 10, work_started: null, partial: false, paid_stage: 'unknown', ids: { run_id: runId }, safe_next_action: 'inspect_state_no_retry' } });
    die(notFinishedMessage(runId, d.address, caller), 10);
  }
  return finish(d, state, json, caller);
}
