import { validateOpts, timeoutMs, TIMEOUT_DEFAULT_MS } from './opts.js';
import { findClaudeExecutable } from './resolve-exe.js';
import { quoteArg, assertSingleLineArgs, sleepSync } from '../shared/argv.js';
import { runViaWorker } from '../shared/run-via-worker.js';

// Round 15: the engine-facing shape for "the turn RAN but we could not confirm
// its death". isError (it must NOT be treated as never-having-run) plus the
// typed marker callBackend/wake recognize. launchFailed is NEVER set here: that
// flag claims nothing ran, and the engine would skip salvage AND release the
// session lock cleanly — the exact bug shape this marker exists to prevent.
function orphanPossibleTurn(res) {
  return {
    isError: true,
    orphanPossible: true,
    result: `claude RAN but supervision of it was lost — the process may STILL be running and may have written files and committed.`
      + (res.error ? ` (${res.error.code}) ${res.error.message}` : '')
      + (res.stderr ? `\n${res.stderr}` : ''),
  };
}

// `inject` (round 18): test-only seam, forwarded verbatim to runViaWorker (see
// runViaWorkerForTests). Production callers always invoke call() with a single
// argument, so every default below is the real implementation.
// policy (the resolved tree policy, see lib/foundation/state/policy.js) decides only
// which accident guard rails below are dropped; a missing key keeps the default.
// env (agent_engine=allow only) is merged over process.env for the spawned process;
// absent means the child inherits the environment exactly as before.
export function call({ cwd, addDir, agentsRootAbs, model, effort, systemPrompt, resumeSessionId, fork, message, backendOpts = {}, policy = {}, env }, inject = {}) {
  const {
    runViaWorker: runWorker = runViaWorker,
    sleep = sleepSync,
    findClaudeExecutable: resolveExe = findClaudeExecutable,
    platform = process.platform,
  } = inject;
  validateOpts(backendOpts);
  const timeout = timeoutMs(backendOpts);
  // Round 16: echoed verbatim in the timeout-kill verdict. Math.round printed
  // "0-minute" for every sub-minute ceiling — the configured string IS the
  // truth; only the default has no caller-supplied spelling.
  const timeoutRaw = backendOpts.timeout === undefined ? `${TIMEOUT_DEFAULT_MS / 60000}m` : String(backendOpts.timeout);
  // Classify the missing-binary case BEFORE spending a spawn: the shell would
  // exit 9009/127 with `is not recognized`, which the old code read as a turn
  // that RAN and failed — salvage-committing a cell nothing touched and booking
  // an unknown-cost call that poisons the budget scope.
  const claudeExe = resolveExe();
  if (!claudeExe) {
    return {
      isError: true,
      launchFailed: true,
      result: 'claude binary not found on PATH'
        + (platform === 'win32' ? ' (looked for claude.com/.exe/.bat/.cmd)' : '')
        + ' — the process never started, so nothing ran and nothing was spent.'
        + ' Install the Claude Code CLI (npm install -g @anthropic-ai/claude-code) or fix PATH, then retry.',
    };
  }
  const metaGlob = `${agentsRootAbs}/_meta/**`;
  // Engine invocation and `git push` are denied by default: an agent never wakes
  // another agent, and may commit in its own cell but never publish. Textual
  // matching of a free-form command line is best-effort, so these are accident
  // guard rails, not a boundary; the authoritative rules are system-prompt policy.
  const engineDenies = policy.agent_engine === 'allow' ? [] : ['Bash(node agent-tree.js:*)', 'Bash(*agent-tree.js*)'];
  const pushDenies = policy.agent_push === 'allow' ? [] : ['Bash(git push)', 'Bash(git push:*)'];
  const claudeArgs = [
    '-p', '--output-format', 'json',
    '--model', model, '--effort', effort,
    '--append-system-prompt', systemPrompt,
    '--add-dir', addDir,
    '--allowedTools', 'Read', 'Glob', 'Grep',
    // Listed explicitly so intent is visible — though with any deny present
    // this list is not what gates Bash anyway (see header).
    'Bash',
    'Write(charter.md)', 'Edit(charter.md)',
    'Write(notes/**)', 'Edit(notes/**)',
    '--disallowedTools', `Read(${metaGlob})`, `Glob(${metaGlob})`, `Grep(${metaGlob})`,
    ...engineDenies, ...pushDenies,
  ];
  if (resumeSessionId) {
    claudeArgs.push('--resume', resumeSessionId);
    if (fork) claudeArgs.push('--fork-session');
  }
  assertSingleLineArgs(claudeArgs);

  // Pass ONE command string, not a separate args array: Node's bare-join
  // {shell:true} escaping is exactly what DEP0190 warns about, which is why
  // every arg is quoted ourselves above. Round 15 P0: the exe itself must be
  // the RESOLVED absolute path — a bare name lets cmd.exe (shell:true) re-run
  // its own search, which checks the cwd BEFORE PATH, so a claude.cmd planted
  // in the agent's cell would win the next spawn.
  const cmd = quoteArg(claudeExe, platform) + ' ' + claudeArgs.map((a) => quoteArg(a, platform)).join(' ');
  if (process.env.AGENT_TREE_DEBUG) {
    console.error('DEBUG cwd=' + cwd);
    console.error('DEBUG cmd=' + cmd);
  }
  const spawnOpts = { cwd, input: message, timeout, maxBuffer: 64 * 1024 * 1024, label: 'claude backend' };
  if (env) spawnOpts.env = { ...process.env, ...env };
  let res = runWorker(cmd, spawnOpts, inject);
  // Round 15 (Findings 1/3): a lost spawn worker or unconfirmed tree kill comes
  // back as a typed orphanPossible result, not a throw — a throw would book a
  // clean rejected and release the lock while the child may still run, and the
  // early return is NEVER retried: a second spawn against a possibly-live
  // orphan is the two-processes-on-one-session race.
  if (res.orphanPossible) return orphanPossibleTurn(res);
  // ETIMEDOUT is ambiguous: retry ONLY status-null && signal-null && code
  // ETIMEDOUT/EAGAIN (a launch failure — nothing existed, no side effects). A
  // killed call carries SIGTERM and is never retried; ENOENT is futile.
  for (
    let retry = 1;
    res.error && res.status === null && res.signal === null &&
      (res.error.code === 'ETIMEDOUT' || res.error.code === 'EAGAIN') &&
      retry <= 3;
    retry++
  ) {
    sleep(500 * 2 ** (retry - 1));
    res = runWorker(cmd, spawnOpts, inject);
    if (res.orphanPossible) return orphanPossibleTurn(res); // never retried either — see above
  }
  if (res.error) {
    // True only when the child never started: the engine then skips salvage and
    // failed-call bookkeeping for a turn that never ran.
    const launchFailed = res.status === null && res.signal === null;
    // The two cases MUST NOT share a sentence (production incident: a
    // 20-minute-killed turn read as "never started", the router merged an
    // intermediate commit and found the real output afterwards). The
    // discriminator belongs in the text too — the flag is read by code, the
    // text is what a human acts on.
    const out = {
      isError: true,
      result: launchFailed
        ? `claude never started (child not spawned; ${res.error.code}): ${res.error.message}`
        : `claude RAN and then died — it may have written files and committed. `
          + `Killed by the call timeout (--backend-opt timeout=${timeoutRaw}), or exited abnormally `
          + `(${res.error.code}, signal=${res.signal}, status=${res.status}): ${res.error.message}`,
      launchFailed,
    };
    // Round 16 (P1): a CONFIRMED tree kill returns the contract's explicit
    // typed verdict — the engine honors the field over its legacy text
    // fallback, so a confirmed timeout no longer wedges the lock behind a
    // manual `locks release --force`. Deliberately ABSENT (not false) when no
    // kill was involved: a spawn-level launch failure orphans nothing, and
    // launchFailed already says "never started".
    if (res.killConfirmed === true) out.orphanPossible = false;
    return out;
  }
  // An ordinary abnormal EXIT (non-zero status, or killed by a signal outside
  // our own timeout) leaves res.error undefined — falling straight into
  // JSON.parse would declare success on partial stdout. The process DID run,
  // so this is the "may have written files" case, never launchFailed.
  if (res.status !== 0 || res.signal) {
    return {
      isError: true,
      result: `claude exited abnormally (status=${res.status}, signal=${res.signal}) — it may have written files and committed.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    };
  }
  let out;
  try { out = JSON.parse(res.stdout); }
  catch { return { isError: true, result: `Could not parse JSON response:\n${res.stdout}\n${res.stderr}` }; }
  // Round 16: an error turn the CLI DID price is booked with its figure —
  // discarding total_cost_usd made every known-cost error turn unknown to the
  // engine, blocking budgeted scopes until a manual acknowledge. Mirrors the
  // success branch's cost fields exactly.
  if (out.is_error) {
    return {
      isError: true,
      result: out.result,
      costUsd: out.total_cost_usd || 0,
      costAvailable: typeof out.total_cost_usd === 'number',
    };
  }
  return {
    isError: false,
    result: out.result,
    sessionId: out.session_id,
    costUsd: out.total_cost_usd || 0,
    // Distinguishes "reported zero" from "field absent" — a flat-rate/
    // subscription CLI can genuinely emit a structural 0 for a call that cost
    // real capacity (backends/README.md due-diligence item 3).
    costAvailable: typeof out.total_cost_usd === 'number',
    cacheReadTokens: out.usage?.cache_read_input_tokens || 0,
  };
}
