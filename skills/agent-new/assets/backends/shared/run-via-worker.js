import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKER_SRC } from './worker-src.js';

// Round 15 watchdog budgets: the worker's heartbeat (its FIRST statement, then
// every 250ms) is written BEFORE the spawn, so heartbeat > 0 proves the child
// was spawned — losing the worker then orphans a REAL process; heartbeat still
// 0 after the startup budget proves nothing (terminate() is asynchronous —
// round 16b), so that case also returns the typed possible-orphan result.
// Round 16: both clocks count QUIET LOOP ITERATIONS, not wall-clock deltas —
// a wall delta advances across system sleep and misreads sleep as worker
// silence.
const WORKER_HEARTBEAT_STALL_MS = 10 * 1000; // ~40 missed 250ms heartbeats
const WORKER_STARTUP_DEADLINE_MS = 10 * 1000; // seconds are plenty for a first heartbeat; bounded beats forever

// The typed runViaWorker-level result for a worker we gave up on after the
// child demonstrably (or possibly) launched. status is null but signal is
// deliberately non-null so it can NEVER classify as launchFailed; the
// orphanPossible marker rides to the engine.
function lostWorkerResult(note, label) {
  return {
    status: null,
    signal: 'SIGTERM',
    stdout: '',
    stderr: `[${label}] ${note} — the child process may still be running.`,
    error: Object.assign(new Error(`${label}: ${note} — the child process may still be running.`), { code: 'EWORKERLOST' }),
    orphanPossible: true,
  };
}

// `label` names the calling backend in messages ("claude backend", "rush backend").
export function runViaWorker(cmd, { cwd, input, timeout, maxBuffer, env, label = 'backend' }, inject = {}) {
  // The inject seam (round 15): the two watchdog failure modes cannot be
  // produced against a live worker — the suite injects worker source and a
  // throwing Worker constructor; production never passes it.
  const {
    workerSrc = WORKER_SRC,
    WorkerCtor = Worker,
    heartbeatStallMs = WORKER_HEARTBEAT_STALL_MS,
    startupDeadlineMs = WORKER_STARTUP_DEADLINE_MS,
  } = inject;
  const sab = new Int32Array(new SharedArrayBuffer(16)); // [0] = done flag, [1] = worker heartbeat
  const outPath = join(tmpdir(), `backend-call-${randomUUID()}.json`);
  let worker;
  try {
    worker = new WorkerCtor(workerSrc, {
      eval: true,
      workerData: { cmd, cwd, input, timeout, maxBuffer, outPath, sab, env, label },
    });
  } catch (e) {
    // Construction failure is the one clean pre-call throw: no thread was ever
    // scheduled, provable synchronously — nothing ever ran.
    throw new Error(`${label}: spawn worker could not be constructed (${e.message}) — no child process was ever launched.`, { cause: e });
  }
  // Round 16: quiet-iteration clocks — N quiet iterations are N real intervals
  // of worker silence (LOOP_MS each). The heartbeat VALUE is integer seconds,
  // so both thresholds keep >=4x headroom over that granularity.
  const LOOP_MS = 500;
  const stallIterations = Math.max(2, Math.ceil(heartbeatStallMs / LOOP_MS));
  const startupIterations = Math.max(2, Math.ceil(startupDeadlineMs / LOOP_MS));
  let everBeat = false; // a non-zero heartbeat proves the worker started executing
  let lastHb = 0;
  let quiet = 0; // consecutive iterations whose heartbeat did not change
  try {
    for (;;) {
      const woken = Atomics.wait(sab, 0, 0, LOOP_MS);
      const hb = Atomics.load(sab, 1);
      if (hb !== 0) everBeat = true;
      if (hb !== lastHb) { lastHb = hb; quiet = 0; } else quiet++;
      // Done-flag checked FIRST: a worker reporting on this tick is normal
      // completion even with a stale last heartbeat.
      if (woken === 'not-equal' || Atomics.load(sab, 0) === 1) break;
      if (everBeat) {
        if (quiet >= stallIterations) {
          // LOST AFTER SPAWN: not a throw — a throw books a clean rejected and
          // releases the session lock while the child may still be running
          // (round-15 Finding 1). Typed possible-orphan result instead.
          worker.terminate();
          return lostWorkerResult('spawn worker lost after spawn: heartbeat stalled without a result', label);
        }
      } else if (quiet >= startupIterations) {
        // STARTUP DEADLINE (round 16b): terminate() is asynchronous, so "not
        // yet started" is not "never started" — a synchronous heartbeat re-read
        // proves nothing. Typed possible-orphan verdict, the conservative
        // direction; only the construction-failure throw above stays a clean
        // pre-call failure.
        worker.terminate();
        return lostWorkerResult(`spawn worker never reported a first heartbeat within ${Math.round(startupDeadlineMs / 1000)}s — terminate() is asynchronous, so whether the worker reached its spawn cannot be proven and the child is treated as possibly launched`, label);
      }
    }
    const r = JSON.parse(readFileSync(outPath, 'utf8'));
    const res = { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr };
    if (r.error) res.error = Object.assign(new Error(r.error.message), { code: r.error.code });
    // Round 15 (Finding 3): an UNCONFIRMED tree kill rides out of the worker's
    // JSON as orphanPossible — the engine must treat it like a lost worker.
    if (r.orphanPossible) res.orphanPossible = true;
    // Round 16: killConfirmed rides out with the result (present only for
    // kills); call() turns it into the contract's typed orphanPossible:false.
    if (r.killConfirmed !== undefined) res.killConfirmed = r.killConfirmed === true;
    return res;
  } finally {
    try { worker.terminate(); } catch { /* already dead */ }
    try { unlinkSync(outPath); } catch { /* best effort */ }
  }
}

// Test seam (round 15) — see runViaWorker's inject doc. The installed-file
// contract is unchanged: the engine imports only call/name/permissionModel/
// validateOpts/timeoutMs.
export function runViaWorkerForTests(cmd, opts, inject) {
  return runViaWorker(cmd, opts, inject);
}
