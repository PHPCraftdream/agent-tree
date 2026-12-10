// `runs wait <run-id>` and `runs result <run-id>`: collect a detached call (send --detach,
// delegate task --detach). Exit 10 means still running (nothing is stopped); exit 4 means lost
// (its process is gone with no end record: never resubmitted here); otherwise the exit code of the call.
import { die, sleepMs, refuseOutOfReach, engineHint } from '../../foundation/state.js';
import { readRunDescriptor, validRunId, effectiveRunState } from '../../foundation/state/runs.js';
import { emitJson } from '../../views/json.js';

export const RUN_WAIT_DEFAULT_S = 90;
export const RUN_WAIT_MAX_S = 600;
const POLL_MS = 500;

// The run's descriptor when the caller may read it: the caller started it, or it ran on a strict
// descendant of the caller (the owner may read any run). Unknown id: exit 3.
export function readRunForCaller(runId, caller, verb) {
  const d = readRunDescriptor(runId);
  if (!d) die(`Refused: no run "${runId}". Run ids are printed by send --detach and delegate task --detach; runs <address> lists them.`, 3);
  if (caller && caller.agent && d.caller !== caller.agent) {
    refuseOutOfReach(caller, { verb, address: d.address, mode: 'strict' });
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
  for (const line of d.warnings || []) console.error(line);
  if (json) {
    if (d.document) emitJson(d.document);
  } else if (d.state === 'done') {
    console.log(d.result ?? '');
  }
  if (d.state !== 'done') die(d.error ?? `run ${d.run_id} ${d.state}`, d.exit ?? 1);
}

function finish(d, state, json, caller) {
  if (state === 'lost') die(lostRunMessage(d, caller), 4);
  emitFinished(d, json);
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
    if (elapsed >= timeoutS * 1000) die(stillRunningMessage(runId, d.address, Math.floor(elapsed / 1000), caller), 10);
    sleep(Math.min(POLL_MS, timeoutS * 1000 - elapsed));
  }
}

// Reads a run without waiting: finished -> its result; still running -> exit 10.
export function cmdRunsResult({ runId, json = false, caller = null }) {
  if (!validRunId(runId)) die('Usage: runs result <run-id> [--json]', 1);
  const d = readRunForCaller(runId, caller, 'runs result');
  const state = effectiveRunState(d);
  if (state === 'running') die(notFinishedMessage(runId, d.address, caller), 10);
  return finish(d, state, json, caller);
}
