// One rush turn (backends/README.md): `rush run --json` with the message on stdin.
// Order: pre-call input checks (throw, nothing billed) -> binary lookup (launchFailed) ->
// model harness check (read-only `rush models efforts`; a local CLI harness or an unresolved
// model throws) -> session continuity check or fork (no model call; a lost continuity throws)
// -> the turn under the shared supervised worker -> envelope mapping (./envelope.js).
import { randomUUID } from 'node:crypto';
import { validateOpts, timeoutMs, TIMEOUT_DEFAULT_MS } from './opts.js';
import { runArgs, showArgs, forkArgs, dataDirOf, RUSH_EFFORTS } from './args.js';
import { parseEnvelope, mapEnvelope, costFieldsOf, cacheReadOf } from './envelope.js';
import { findExecutable } from '../shared/resolve-exe.js';
import { quoteArg } from '../shared/argv.js';
import { runViaWorker } from '../shared/run-via-worker.js';

const LABEL = 'rush backend';
const CHECK_TIMEOUT_MS = 60 * 1000; // sessions show / fork: database reads, no model call
const MAX_BUFFER = 64 * 1024 * 1024;
const newSessionId = () => `at-${randomUUID()}`;

// Model -> provider, resolved by `rush models efforts <spec>` (read-only: it prints the resolved
// "<label> - <provider>/<model>" line). Cached for the life of this process; failures are not cached.
const resolvedModels = new Map();
export function resetModelCache() { resolvedModels.clear(); }

// The provider/model pair on the first line's last token, or null when the line has no such token.
export function providerOfEffortsOutput(stdout) {
  const first = String(stdout || '').split('\n').find((line) => line.trim()) || '';
  const last = first.trim().split(/\s+/).pop() || '';
  const m = /^([a-z0-9][a-z0-9_.-]*)\/(\S+)$/i.exec(last);
  return m ? { provider: m[1].toLowerCase(), model: m[2] } : null;
}

// Everything that can be refused before anything is spawned or billed. A throw here
// is booked as `rejected` (cost 0) by the engine.
function checkRequest({ model, effort, message, systemPrompt, resumeSessionId }, platform) {
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error(`${LABEL}: the node has no model. Create it with a rush model: new <address> --backend rush --model <rush model> (rush models list). Nothing was sent.`);
  }
  if (!RUSH_EFFORTS.includes(effort)) {
    throw new Error(`${LABEL}: effort "${effort}" is not one of ${RUSH_EFFORTS.join(', ')} (rush run --effort). Other levels are dropped silently by providers. Nothing was sent.`);
  }
  if (typeof message !== 'string' || message === '') throw new Error(`${LABEL}: empty message. Nothing was sent.`);
  const argv = [model, effort, systemPrompt, resumeSessionId || ''];
  for (const a of argv) {
    if (typeof a !== 'string') continue;
    if (a.includes('\n')) throw new Error(`${LABEL}: an argument contains a newline (it would break argv). Nothing was sent. Arg: ${JSON.stringify(a)}`);
    if (platform === 'win32' && a.includes('%')) {
      throw new Error(`${LABEL}: an argument contains "%", which cmd.exe expands even inside quotes. Nothing was sent. Arg: ${JSON.stringify(a)}`);
    }
  }
}

function commandLine(exe, args) {
  return [quoteArg(exe), ...args.map((a) => quoteArg(a))].join(' ');
}

function tail(text) {
  return String(text || '').trim().slice(-400);
}

// The turn (or a pre-call step) ran but supervision was lost: the same typed verdict the
// Claude adapter gives. launchFailed is never set here.
function orphanPossibleTurn(res) {
  return {
    isError: true,
    orphanPossible: true,
    result: 'rush RAN but supervision of it was lost — the process may STILL be running and may have written files and committed.'
      + (res.error ? ` (${res.error.code}) ${res.error.message}` : '')
      + (res.stderr ? `\n${res.stderr}` : ''),
  };
}

function interpret(res, sessionId, timeoutRaw) {
  if (res.orphanPossible) return orphanPossibleTurn(res);
  if (res.status === 75) {
    // rush's stop refusal exits before run setup: nothing started, nothing billed.
    return { isError: true, launchFailed: true, result: `rush refused to start the run (stop refusal, exit 75): nothing ran and nothing was spent. ${tail(res.stderr)}` };
  }
  if (res.error && res.status === null && res.signal === null) {
    return { isError: true, launchFailed: true, result: `rush never started (child not spawned; ${res.error.code}): ${res.error.message}` };
  }
  const env = parseEnvelope(res.stdout);
  if (!res.error && !res.signal && res.status !== 0 && env && typeof env.exit_reason === 'string') {
    // rush's own failure exit (e.g. --timeout: status 1, exit_reason "timeout") still
    // carries the envelope: a turn that did not finish, with its partial answer.
    const out = { ...mapEnvelope(env, sessionId), isError: true };
    delete out.sessionId;
    return out;
  }
  if (res.error || res.signal || res.status !== 0) {
    // The process ran and was killed (our timeout) or exited abnormally: it may have
    // written files and committed. A confirmed tree kill is the explicit orphanPossible:false.
    const killed = res.error && res.signal === 'SIGTERM';
    const out = {
      isError: true,
      result: killed
        ? `rush RAN and then died — it may have written files and committed. Killed by the call timeout (--backend-opt timeout=${timeoutRaw}).`
          + (env && env.exit_reason ? ` rush exit_reason=${env.exit_reason}.` : '')
        : `rush exited abnormally (status=${res.status}, signal=${res.signal}) — it may have written files and committed.`
          + `\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      ...costFieldsOf(env),
      cacheReadTokens: cacheReadOf(env),
    };
    if (res.killConfirmed === true) out.orphanPossible = false;
    return out;
  }
  if (!env) {
    return { isError: true, result: `Could not parse JSON response:\n${res.stdout}\n${res.stderr}`, costAvailable: false };
  }
  return mapEnvelope(env, sessionId);
}

// `inject` is test-only, as in backends/claude/call.js: findExecutable and runViaWorker.
export function call({ cwd, model, effort, systemPrompt, resumeSessionId, fork = false, message, backendOpts = {}, policy = {}, env }, inject = {}) {
  validateOpts(backendOpts);
  const timeout = timeoutMs(backendOpts);
  const timeoutRaw = backendOpts.timeout === undefined ? `${TIMEOUT_DEFAULT_MS / 60000}m` : String(backendOpts.timeout);
  checkRequest({ model, effort, message, systemPrompt, resumeSessionId }, inject.platform || process.platform);

  const find = inject.findExecutable || ((name) => findExecutable(name));
  const exe = find('rush');
  if (!exe) {
    return {
      isError: true,
      launchFailed: true,
      result: 'rush binary not found on PATH (looked for rush.com/.exe/.bat/.cmd) — the process never started, so nothing ran and nothing was spent.'
        + ' Install rush or fix PATH, then retry.',
    };
  }
  const runner = inject.runViaWorker || runViaWorker;
  // agent_engine=allow: the four AGENT_TREE_* variables merge over the environment (envKeys).
  const spawnEnv = env ? { ...process.env, ...env } : undefined;
  const run = (args, input, budgetMs) => runner(commandLine(exe, args), {
    cwd, input, timeout: budgetMs, maxBuffer: MAX_BUFFER, label: LABEL, env: spawnEnv,
  }, inject);

  // The harness behind the model: a local CLI harness runs with its permission bypass, so it is refused.
  // Read-only and cached per process; an unresolved model is refused (fail closed).
  let resolved = resolvedModels.get(model);
  if (!resolved) {
    const r = run(['models', 'efforts', model, '--cwd', cwd], '', CHECK_TIMEOUT_MS);
    if (r.orphanPossible) return orphanPossibleTurn(r);
    resolved = r.status === 0 && !r.error ? providerOfEffortsOutput(r.stdout) : null;
    if (!resolved) {
      const why = r.error ? `${r.error.code || 'error'}: ${r.error.message}` : `exit ${r.status}, signal ${r.signal}`;
      throw new Error(`${LABEL}: model "${model}" did not resolve with rush models efforts (${why}): ${tail(r.stderr || r.stdout)} Refusing: the harness behind it is unknown. Nothing was sent.`);
    }
    resolvedModels.set(model, resolved);
  }
  if (resolved.provider === 'local-cli') {
    throw new Error(`${LABEL}: model "${model}" resolves to ${resolved.provider}/${resolved.model}, a local CLI harness that rush runs with its permission-bypass flag. Nothing was sent. Use an API-provider model (rush models list).`);
  }

  let sessionId;
  if (resumeSessionId) {
    if (fork) {
      sessionId = newSessionId();
      const r = run(forkArgs(cwd, resumeSessionId, sessionId), '', CHECK_TIMEOUT_MS);
      if (r.orphanPossible) return orphanPossibleTurn(r);
      if (r.status !== 0 || r.error) {
        throw new Error(`${LABEL}: could not fork session "${resumeSessionId}" in ${dataDirOf(cwd)} (exit ${r.status}): ${tail(r.stderr || r.stdout)} Nothing was sent.`);
      }
    } else {
      const r = run(showArgs(cwd, resumeSessionId), '', CHECK_TIMEOUT_MS);
      if (r.orphanPossible) return orphanPossibleTurn(r);
      let shown = null;
      try { shown = r.status === 0 ? JSON.parse(r.stdout) : null; } catch { shown = null; }
      if (!shown || shown.id !== resumeSessionId) {
        // rush run --session with an unknown id would silently START A NEW session: its
        // reply would answer from a blank slate. Refuse instead.
        throw new Error(`${LABEL}: session "${resumeSessionId}" is not in ${dataDirOf(cwd)} — continuity lost. `
          + 'Not calling rush: rush run --session would start a new session with this id and ignore the node history. Nothing was sent.');
      }
      sessionId = resumeSessionId;
    }
  } else {
    sessionId = newSessionId();
  }

  const timeoutS = Math.max(1, Math.floor(timeout / 1000));
  const res = run(runArgs({ cwd, sessionId, model, effort, systemPrompt, timeoutS }), message, timeout);
  return interpret(res, sessionId, timeoutRaw);
}
