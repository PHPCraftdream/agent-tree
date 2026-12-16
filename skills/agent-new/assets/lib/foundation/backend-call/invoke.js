import { mkdirSync } from 'node:fs';
import { resolveBackendModule, cellDir, projectDir, AGENTS_ROOT_GLOB, die, setBackendMalformed, clearBackendMalformed, POLICY_DEFAULTS, backendOptsForBackend } from '../state.js';
import { runEnd } from '../../coordination/meta.js';
import { systemPrompt, memorySystemPrompt } from './prompt.js';
import { observeOutcome } from './outcome.js';
import { agentEnv } from './agent-env.js';

export const callBackendDeps = { resolveBackendModule, mkdirSync, runEnd };

export function callBackend(meta, message, { resumeSessionId, fork = false, backendName = 'claude', backendOpts = {}, runId = null, policy = POLICY_DEFAULTS, memoryLaunch = false } = {}) {
  const backend = callBackendDeps.resolveBackendModule(backendName);
  clearBackendMalformed(); // the flags name THIS call's outcome only
  callBackendDeps.mkdirSync(cellDir(meta.address), { recursive: true });
  // Backends throw (rather than returning isError) for input-shape problems
  // caught before ever touching the network — a newline or a literal "%" in
  // an arg (backends/claude.js). Caught here so it surfaces as a clean die(),
  // not a raw stack trace — the caller shouldn't need to know which
  // backend-internal invariant a throw vs. an isError result corresponds to.
  // A throw is ALWAYS classified pre-call — so a backend that has already
  // spawned a process must return isError + orphanPossible:true instead of
  // throwing (round 15, backends/claude.js watchdog).
  // Only an agent allowed to run the engine gets the AGENT_TREE_* variables; under the
  // default policy the call carries no env at all, so the spawned process is unchanged.
  const env = policy.agent_engine === 'allow' ? agentEnv(meta.address) : undefined;
  let out;
  observeOutcome({ type: 'backend_started' });
  try {
    out = backend.call({
      cwd: cellDir(meta.address),
      addDir: projectDir,
      agentsRootAbs: AGENTS_ROOT_GLOB,
      model: meta.model,
      effort: meta.effort,
      // Task #37: a --memory launch uses the constrained system prompt (no
      // parent/children/contacts/charter pointer); every ordinary call keeps
      // the shipped prompt byte-for-byte.
      systemPrompt: memoryLaunch ? memorySystemPrompt(meta, policy) : systemPrompt(meta, policy),
      resumeSessionId,
      fork,
      message,
      backendOpts: backendOptsForBackend(backendOpts),
      policy,
      ...(env ? { env } : {}),
    });
  } catch (e) {
    // Book the run TERMINAL before dying, or runs.jsonl keeps a start with no
    // end and `runs` prints UNKNOWN — "the executor may still have finished"
    // — for a call that never started, sending the router to dig through the
    // cell's git history on a false alarm. `rejected`: the backend refused
    // the call itself; nothing ran, cost is 0, nothing to salvage.
    observeOutcome({ type: 'backend_refused' });
    if (runId) callBackendDeps.runEnd(meta.address, runId, { rejected: true, costUsd: 0 });
    die(`Backend "${backendName}" rejected this call: ${e.message}`, 1);
  }
  observeOutcome({ type: out?.isError === true ? 'backend_failed' : 'backend_responded', costKnown: out?.costAvailable === true || (out?.costAvailable !== false && typeof out?.costUsd === 'number') });
  // The RETURN shape is part of the contract too, not just call()'s
  // existence (loaded/validated at discovery time — see BACKENDS_DIR scan).
  // `{}`, `null`, or `isError: "no"` (a non-empty string is truthy) would
  // otherwise flow straight into the passport: a missing sessionId silently
  // erases --resume continuity with no error at all — worse than a crash,
  // since nothing ever says so.
  const costOk = out && (out.costUsd === undefined || (typeof out.costUsd === 'number' && Number.isFinite(out.costUsd) && out.costUsd >= 0));
  // An empty string passes `typeof === 'string'` but is unusable as a
  // --resume target — same silent-corruption mode as a missing sessionId,
  // just one check looser. cacheReadTokens/launchFailed/costAvailable are
  // all optional, but a WRONG type for any (a string where a number is
  // compared, e.g. `> 60000`) coerces instead of failing loudly.
  const shapeOk = out && typeof out === 'object'
    && typeof out.isError === 'boolean'
    && typeof out.result === 'string'
    && (out.isError || (typeof out.sessionId === 'string' && out.sessionId !== ''))
    && costOk
    && (out.cacheReadTokens === undefined || (typeof out.cacheReadTokens === 'number' && Number.isFinite(out.cacheReadTokens) && out.cacheReadTokens >= 0))
    && (out.launchFailed === undefined || typeof out.launchFailed === 'boolean')
    && (out.costAvailable === undefined || typeof out.costAvailable === 'boolean')
    // Round 15: a backend that lost supervision of an already-spawned
    // process (backends/claude.js watchdog) reports it with this typed
    // marker instead of a throw — a throw here books a clean pre-call
    // `rejected`, freeing the session lock while the process may still run.
    && (out.orphanPossible === undefined || typeof out.orphanPossible === 'boolean')
    // Round 15: cross-field invariants — each flag names a property of a
    // FAILED call, so `true` beside `isError: false` is semantically
    // impossible, and type-checking alone let it through as a SUCCESS
    // (freeing the lock on a response the backend never should have
    // produced). Rejected on the same malformed-response path as a wrong type.
    && !(out.orphanPossible === true && out.isError !== true)
    && !(out.launchFailed === true && out.isError !== true);
  if (!shapeOk) {
    // A malformed RETURN is the opposite case from the throw above: the
    // backend produced a value, so the call RAN — possibly for minutes,
    // possibly billed. Booking `rejected` (the pre-call contract's trusted
    // $0) would hide real spend behind a trusted zero; book `error` and mark
    // the settlement unknown — honest position is "cost unknown, taints the
    // scope" until cost unresolved / cost acknowledge resolves it. Releasing
    // the session lock is still safe when the malformed response carries no
    // orphanPossible signal (backend process exited); one that does is
    // preserved (backendMalformedRaw) so the shared release-or-mark helper
    // flags the lock suspectedOrphan instead — shape contract violated, but
    // the safety signal it carried is still real. The settlement lands
    // error/unknown in the caller's settle path via backendReturnedMalformed.
    observeOutcome({ type: 'backend_malformed', costKnown: false });
    if (runId) callBackendDeps.runEnd(meta.address, runId, { isError: true, result: `malformed response from backend "${backendName}"`, costUsd: 0 });
    setBackendMalformed(out); // out preserved for isOrphanSuspectResult's lock-safety check
    die(`Backend "${backendName}" returned a malformed response — the call itself RAN, so its cost is UNKNOWN and taints this scope until resolved via "cost unresolved" / "cost acknowledge" (need {isError: boolean, result: string, sessionId: non-empty string on success, costUsd?: finite non-negative number, cacheReadTokens?: finite non-negative number, launchFailed?: boolean, costAvailable?: boolean, orphanPossible?: boolean; launchFailed:true or orphanPossible:true requires isError:true}) — see backends/README.md. Got: ${JSON.stringify(out)}`, 1);
  }
  // isError is RETURNED, not died on: the subprocess ran and may have
  // written memory files worth salvaging (killed calls land here, with
  // empty or garbage stdout). Salvage lives in wake(), not here, since
  // cmdNew calls this too and a failed birth has nothing prior to salvage.
  return out;
}
