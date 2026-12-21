// `send --detach` and `delegate task --detach`: the call runs in a second engine process and this
// process returns at once with the run id. Order of work:
//   foreground: read-only refusals (preflightSend), descriptor "starting", spawn the child, wait
//               until the child reports "admitted" (session lock held, budget reserved) or "refused";
//   child:      admission (wake: policy, lock, budget intent), then waits for "go";
//   foreground: writes the brief and the prompt-journal record, then "go" (or "abort" on failure);
//   child:      runs the backend call exactly as a foreground call would, then writes the terminal
//               descriptor (result, the --json document, exit code).
// A refusal therefore reaches the caller before any brief or prompt record is written.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { die, EngineDie, sleepMs, engineHint } from '../../foundation/state.js';
import {
  newRunId, readRunDescriptor, probeRunDescriptor, writeRunDescriptor, updateRunDescriptor, removeRunDescriptor, validRunId,
} from '../../foundation/state/runs.js';
import { readMeta, readConfig, appendDialog, admitCallPolicy } from '../../coordination/meta.js';
import { processFingerprint } from '../../coordination/locks-core.js';
import { refuseIfCellGitOrphanSuspected } from '../../foundation/git.js';
import { recordWakePrompt } from '../../work/prompts/record.js';
import { collectSendRun, sendJsonDocument, jsonRequested, emitJson } from '../../views/json.js';
import { cmdSend, preflightSend, printSendResult, setOutcomeSink } from './commands.js';
import { setDispatchedBrief } from './core.js';

// assets/agent-tree.js: the engine entry of the installation that runs this code (as agentEnv does).
const ENGINE_ENTRY = fileURLToPath(new URL('../../../agent-tree.js', import.meta.url));
const POLL_MS = 100;
// Test seams: the child spawner and the poll sleep (the shipped values are the real ones).
export const detachDeps = { spawn, sleep: sleepMs };
// Set by the starter in the child's environment to the run id. The child refuses `--run-detached`
// without it, so the switch is not a command anyone can drive by hand (guard rail, not a lock).
export const DETACHED_MARKER = 'AGENT_TREE_DETACHED_RUN';

// Test seam like AT_MUTEX_WAIT_MS: shortens both handshake waits. Unset -> the shipped budgets.
function waitBudget(fallbackMs) {
  const v = Number(process.env.AT_DETACH_WAIT_MS);
  return Number.isFinite(v) && v > 0 ? v : fallbackMs;
}

// `--detach` is a bare switch: parseArgs would otherwise take the next token as its value.
export function detachRequested(flags) {
  if (flags.detach === undefined) return false;
  if (flags.detach !== true) die('--detach takes no value: put it after the address, e.g. `send <address> --detach`.', 1);
  return true;
}

// The child re-reads this process's own argv: the same command, minus the switch, plus its run id.
function childArgv(runId) {
  return [...process.argv.slice(2).filter((a) => a !== '--detach'), '--run-detached', runId];
}

function waitForDescriptor(runId, ready, budgetMs) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const d = readRunDescriptor(runId);
    if (d && ready(d)) return d;
    if (Date.now() >= deadline) return null;
    detachDeps.sleep(POLL_MS);
  }
}

function unconfirmedStartDetail(runId) {
  const probe = probeRunDescriptor(runId);
  if (probe.status !== 'ok') return `run ${runId}, descriptor ${probe.status}`;
  const pidRecorded = Number.isInteger(probe.descriptor.pid) && probe.descriptor.pid > 0;
  return `run ${runId}, descriptor state "${probe.descriptor.state}", ${pidRecorded ? 'child pid recorded' : 'no child pid recorded'}`;
}

// Foreground side. `dispatch` is the brief writer from taskDispatch (or the message itself for a
// plain send); `prompt` is the prompt-journal description, whose `brief()` names the brief written.
// Read-only refusals run before anything is written or spawned: the target, its session, a busy
// session, the tree policy and a suspected-orphan git cell. Only the budget gate (which must write
// its intent) runs in the child, before the brief is written.
export function startDetachedRun({
  address, session, dispatch, prompt, parsedArgs, call = 'send', extra = null, caller = null, preflight = preflightSend,
}) {
  const json = jsonRequested(parsedArgs);
  preflight(address, session);
  if (typeof dispatch === 'string' && !dispatch) die('No message (stdin was empty).', 1);
  const meta = readMeta(address);
  admitCallPolicy((meta.sessions[session] && meta.sessions[session].backend) || 'claude', address, readConfig());
  refuseIfCellGitOrphanSuspected(address);

  const runId = newRunId();
  writeRunDescriptor(runId, {
    schema: 1, run_id: runId, address, session, call, caller: caller?.agent ?? null,
    state: 'starting', pid: null, pid_fingerprint: null, started_at: new Date().toISOString(), ended_at: null, exit: null,
    brief: null, dispatched: null, extra, result: null, document: null, warnings: [], error: null,
  });
  const child = detachDeps.spawn(process.execPath, [ENGINE_ENTRY, ...childArgv(runId)], {
    cwd: process.cwd(), env: { ...process.env, [DETACHED_MARKER]: runId }, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  if (!child.pid) {
    removeRunDescriptor(runId);
    die(`Could not start the detached child process for "${address}"; nothing was sent.`, 4);
  }
  // The starter never writes pid: the child is the sole writer of its own pid/admitted state (no
  // starter/child read-modify-write race). The starter only moves admitted -> go/abort.

  const admission = waitForDescriptor(runId, (d) => d.state !== 'starting', waitBudget(30 * 1000));
  if (!admission) {
    die(`Not confirmed: the detached child for "${address}" did not report back (${unconfirmedStartDetail(runId)}), so nothing was sent. `
      + `It may still start on its own: inspect with ${engineHint(`runs ${address}`)}`, 4);
  }
  if (admission.state !== 'admitted') {
    removeRunDescriptor(runId);
    die(admission.error ?? `Refused: the detached child for "${address}" stopped before dispatch.`, admission.exit ?? 1);
  }

  let message;
  let brief = null;
  try {
    message = typeof dispatch === 'function' ? dispatch() : dispatch;
    brief = prompt && prompt.brief ? prompt.brief() : null;
    if (prompt) recordWakePrompt(address, prompt, message, { enabled: true, session });
  } catch (error) {
    try {
      updateRunDescriptor(runId, (d) => ({ ...d, state: 'abort', error: error.message, exit: error instanceof EngineDie ? error.code : 1 }), { expectedStates: ['admitted'] });
    } catch { /* descriptor write failed: keep the original dispatch error primary */ }
    throw error;
  }
  try {
    updateRunDescriptor(runId, (d) => ({ ...d, state: 'go', brief, dispatched: message }), { expectedStates: ['admitted'] });
  } catch {
    die(`Not confirmed: the detached child for "${address}" is no longer waiting for its brief, so nothing was sent. `
      + `Inspect with ${engineHint(`runs ${address}`)}`, 4);
  }

  if (json) emitJson({ run_id: runId, address, session, status: 'started' });
  else console.log(`run ${runId} started on ${address}`);
  return { run_id: runId, address, session, status: 'started' };
}

// Child side: wait for the starter's "go" (or its "abort"). Runs inside wake's message thunk,
// with the session lock already held.
function awaitDispatch(runId) {
  const deadline = Date.now() + waitBudget(60 * 1000);
  for (;;) {
    const read = probeRunDescriptor(runId);
    const d = read.status === 'ok' ? read.descriptor : null;
    if (d && d.state === 'go') return d;
    if (d && d.state === 'abort') {
      throw new EngineDie(`Refused: the detached start on "${d.address}" was abandoned before its call: ${d.error}`, d.exit ?? 1);
    }
    if (read.status === 'missing') {
      throw new EngineDie(`Refused: no brief arrived for detached run ${runId}; its starter went away first. Nothing was sent.`, 1);
    }
    if (Date.now() >= deadline) {
      if (d) {
        throw new EngineDie(`Refused: no brief arrived for detached run ${runId}; its state stayed "${d.state}" instead of "go" or "abort". Nothing was sent.`, 1);
      }
      throw new EngineDie(`Refused: no brief arrived for detached run ${runId}; its descriptor could not be read (${read.status}). Nothing was sent.`, 1);
    }
    // Invalid/unreadable descriptors keep polling: not a disappearance.
    detachDeps.sleep(POLL_MS);
  }
}

// Child side (`--run-detached <run-id>`, internal). `onAnswer(out, meta)` is the reply handling the
// foreground send does after the call (ASK lines); it lives in the dispatcher.
export function runDetachedChild(runId, { address, onAnswer, awaitGo = awaitDispatch }) { // awaitGo: a test seam (default: poll the descriptor)
  const desc = validRunId(runId) ? readRunDescriptor(runId) : null;
  if (process.env[DETACHED_MARKER] !== runId || !desc || desc.state !== 'starting' || desc.address !== address) {
    die(`Refused: run "${runId}" is not waiting to start on "${address}". --run-detached is internal to send --detach.`, 1);
  }
  // The child owns pid from its first write; it then admits only from 'starting'. The starter never writes pid.
  updateRunDescriptor(runId, (d) => ({ ...d, pid: process.pid, pid_fingerprint: processFingerprint(process.pid) ?? null }), { expectedStates: ['starting'] });
  let admitted = false;
  let sent = null;
  const collected = collectSendRun({
    flags: { session: desc.session },
    setOutcomeSink,
    run: () => {
      const out = cmdSend(address, () => {
        // Admit only from 'starting'; the pid fields were already written by the child's first write.
        updateRunDescriptor(runId, (d) => ({ ...d, state: 'admitted', pid: process.pid, pid_fingerprint: processFingerprint(process.pid) ?? null }), { expectedStates: ['starting'] });
        admitted = true;
        const go = awaitGo(runId);
        setDispatchedBrief(go.brief);
        sent = go.dispatched;
        return sent;
      }, 'send', desc.session, null, { runId });
      const meta = readMeta(address);
      appendDialog(address, 'router', address, sent, out.result);
      printSendResult(out, address, meta, desc.session);
      onAnswer(out, meta);
      return { ...out, session: desc.session };
    },
  });
  const failure = collected.failure;
  const state = !failure ? 'done' : (admitted ? 'failed' : 'refused');
  const finish = () => updateRunDescriptor(runId, (d) => ({
    ...d,
    state,
    ended_at: new Date().toISOString(),
    exit: failure ? (failure.code ?? 1) : 0,
    result: failure ? null : collected.result.result,
    document: sendJsonDocument({ address, collected, extra: desc.extra }),
    warnings: collected.stderr, // full stderr, footer included: `runs wait` replays it
    error: failure ? failure.message : null,
  }), { expectedStates: ['starting', 'admitted', 'go', 'abort'] });
  if (failure) {
    try { finish(); } catch { /* a missing/unreadable/terminal descriptor must not mask the failure */ }
    throw failure;
  }
  finish();
  return collected.result;
}
