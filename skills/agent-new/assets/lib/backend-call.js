// backend-call.js — the backend contract boundary: builds the flattened
// system prompt every backend receives, and callBackend, which invokes the
// selected backend module, validates its return shape, and books the
// malformed-return flags/terminal run record on a contract violation.
// Depends on state.js (resolveBackendModule, cellDir, paths, die, the
// malformed-return setter/clear) and meta.js (runEnd).

import { mkdirSync } from 'node:fs';
import {
  resolveBackendModule, cellDir, projectDir, AGENTS_ROOT_GLOB, die,
  setBackendMalformed, clearBackendMalformed,
} from './state.js';
import { runEnd } from './meta.js';

// Must return a SINGLE LINE — see backends/claude.js for why (cmd.exe/
// shell:true mangles multi-line args; the lesson generalizes, so every
// backend gets a flattened prompt regardless of whether it strictly needs it).
export function systemPrompt(meta) {
  const parent = meta.parent ? meta.parent : '(no parent — your "up" is addressed to the user directly)';
  const children = (meta.children || []).length ? meta.children.join(', ') : '(none yet)';
  const contactsLine = (meta.contacts || []).length ? meta.contacts.map((c) => `${c.name} (${c.address})`).join(', ') : '(none)';
  const text = `You are an agent for the layer "${meta.role}". Your address in the tree: ${meta.address}.
Your memory: charter.md (your contract and children map) and notes/ — both in
your working directory, both yours to write. Beside them, tasks/ holds dated
briefs written FOR you: read-only reference, and worth rereading, since a brief
outlives the conversation that delivered it. Your real project files are
reachable through your added directory — a separate place, not your memory.

Parent: ${parent}. Anything outside your layer goes to them.
Your children: ${children}. You have no direct channel to siblings (your parent's other children besides you).
Your contacts: ${contactsLine}. Contacts are agents the router named as reachable
for you, independent of tree position.

If your child X asks you for something belonging to a DIFFERENT child Y, and you
don't know the answer from memory or charter.md — reply with ONLY one line:
ASK_SIBLING(Y): <question for Y>, where Y is the short name of the OTHER child,
never the one who just wrote to you: naming the sender is a direction error. If
you do know the answer, just answer as plain text and wake nobody.

The same escape hatch exists when YOU are asked directly: if the answer lives
with one of your children, your parent, or a contact, and you don't know it
yourself, reply with a line ASK(<name>): <question>, where <name> is that child's
short name, the contact's alias, or the literal word "parent". A last resort
too — knowing the answer means answering it. Several ASK lines in one reply are
fine when you genuinely need them.

Hold onto three things: what your layer promises outward; your children's names
and promises (not their implementation); your own decisions and why. Write
conclusions, not raw material — raw material lives with whoever produced it.
Keep charter.md CURRENT rather than appended-to: when something there turns out
wrong, rewrite that part instead of leaving both claims side by side. Every
version is kept outside your view, so editing freely loses nothing.

At a real checkpoint, commit your own work: git add and git commit with a
message saying what and why. Not on every trivial edit — the engine commits
after each of your turns anyway, so nothing is lost if you skip it; your own
commits exist so the history carries your reasoning, not just timestamps.

You do not act on your own initiative: you respond to an incoming message and
then stop.`;
  return text.replace(/\s+/g, ' ').trim();
}

// backendName defaults so an indifferent caller stays on the shipped default;
// backendOpts is the per-session --backend-opt bag, passed through
// untouched — interpreting/validating it is the backend's job, not ours.
export function callBackend(meta, message, { resumeSessionId, fork = false, backendName = 'claude', backendOpts = {}, runId = null } = {}) {
  const backend = resolveBackendModule(backendName);
  clearBackendMalformed(); // the flags name THIS call's outcome only
  mkdirSync(cellDir(meta.address), { recursive: true });
  // Backends throw (rather than returning isError) for input-shape problems
  // caught before ever touching the network — a newline or a literal "%" in
  // an arg (backends/claude.js). Caught here so it surfaces as a clean die(),
  // not a raw stack trace — the caller shouldn't need to know which
  // backend-internal invariant a throw vs. an isError result corresponds to.
  // A throw is ALWAYS classified pre-call — so a backend that has already
  // spawned a process must return isError + orphanPossible:true instead of
  // throwing (round 15, backends/claude.js watchdog).
  let out;
  try {
    out = backend.call({
      cwd: cellDir(meta.address),
      addDir: projectDir,
      agentsRootAbs: AGENTS_ROOT_GLOB,
      model: meta.model,
      effort: meta.effort,
      systemPrompt: systemPrompt(meta),
      resumeSessionId,
      fork,
      message,
      backendOpts,
    });
  } catch (e) {
    // Book the run TERMINAL before dying, or runs.jsonl keeps a start with no
    // end and `runs` prints UNKNOWN — "the executor may still have finished"
    // — for a call that never started, sending the router to dig through the
    // cell's git history on a false alarm. `rejected`: the backend refused
    // the call itself; nothing ran, cost is 0, nothing to salvage.
    if (runId) runEnd(meta.address, runId, { rejected: true, costUsd: 0 });
    die(`Backend "${backendName}" rejected this call: ${e.message}`, 1);
  }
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
    if (runId) runEnd(meta.address, runId, { isError: true, result: `malformed response from backend "${backendName}"`, costUsd: 0 });
    setBackendMalformed(out); // out preserved for isOrphanSuspectResult's lock-safety check
    die(`Backend "${backendName}" returned a malformed response — the call itself RAN, so its cost is UNKNOWN and taints this scope until resolved via "cost unresolved" / "cost acknowledge" (need {isError: boolean, result: string, sessionId: non-empty string on success, costUsd?: finite non-negative number, cacheReadTokens?: finite non-negative number, launchFailed?: boolean, costAvailable?: boolean, orphanPossible?: boolean; launchFailed:true or orphanPossible:true requires isError:true}) — see backends/README.md. Got: ${JSON.stringify(out)}`, 1);
  }
  // isError is RETURNED, not died on: the subprocess ran and may have
  // written memory files worth salvaging (killed calls land here, with
  // empty or garbage stdout). Salvage lives in wake(), not here, since
  // cmdNew calls this too and a failed birth has nothing prior to salvage.
  return out;
}
