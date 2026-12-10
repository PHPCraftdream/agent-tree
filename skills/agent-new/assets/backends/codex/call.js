// One codex turn (backends/README.md): `codex exec --json` (or `exec resume` / `exec fork`) with
// the message on stdin, under the shared supervised worker. Order: pre-call input checks (throw,
// nothing spawned) -> binary lookup (launchFailed) -> spawn -> verdict mapping (./envelope.js).
// Argv: ./args.js. Mapping and evidence: dev/docs/knowledge/backend.md (codex section).
import { validateOpts, timeoutMs, TIMEOUT_DEFAULT_MS } from './opts.js';
import { CODEX_EFFORTS, execArgs, resumeArgs, commandLine } from './args.js';
import { mapStream, turnStarted } from './envelope.js';
import { findExecutable } from '../shared/resolve-exe.js';
import { runViaWorker } from '../shared/run-via-worker.js';

const LABEL = 'codex backend';
const MAX_BUFFER = 64 * 1024 * 1024;

// Everything refused before anything is spawned. A throw is booked as `rejected` (cost 0).
function checkRequest({ model, effort, message, systemPrompt }, platform) {
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error(`${LABEL}: the node has no model. Create it with a codex model: new <address> --backend codex --model <codex model> (codex debug models). Nothing was sent.`);
  }
  if (!CODEX_EFFORTS.includes(effort)) {
    throw new Error(`${LABEL}: effort "${effort}" is not one of ${CODEX_EFFORTS.join(', ')} (model_reasoning_effort). Nothing was sent.`);
  }
  if (typeof message !== 'string' || message === '') throw new Error(`${LABEL}: empty message. Nothing was sent.`);
  // The prompt goes raw into -c (args.js). It must not parse as TOML (a bare word, then a space),
  // and on Windows its double quotes must pair up, or cmd.exe mis-reads the quoted argument.
  if (typeof systemPrompt === 'string' && !/^[A-Za-z][^\s"'[\]{}=]*\s/.test(systemPrompt)) {
    throw new Error(`${LABEL}: the system prompt must start with a bare word and a space (codex reads a value that parses as TOML, not as text). Nothing was sent.`);
  }
  if (platform === 'win32' && typeof systemPrompt === 'string' && (systemPrompt.split('"').length - 1) % 2 !== 0) {
    throw new Error(`${LABEL}: the system prompt has an unbalanced double quote, which cmd.exe mis-reads. Nothing was sent.`);
  }
  for (const a of [model, effort, systemPrompt]) {
    if (typeof a !== 'string') continue;
    if (a.includes('\n')) throw new Error(`${LABEL}: an argument contains a newline (it would break argv). Nothing was sent. Arg: ${JSON.stringify(a)}`);
    if (platform === 'win32' && a.includes('%')) {
      throw new Error(`${LABEL}: an argument contains "%", which cmd.exe expands even inside quotes. Nothing was sent. Arg: ${JSON.stringify(a)}`);
    }
  }
}

// The process ran and its supervision was lost: the typed verdict, never launchFailed.
function orphanPossibleTurn(res) {
  return {
    isError: true,
    orphanPossible: true,
    result: 'codex RAN but supervision of it was lost — the process may STILL be running and may have written files.'
      + (res.error ? ` (${res.error.code}) ${res.error.message}` : '')
      + (res.stderr ? `\n${res.stderr}` : ''),
    costAvailable: false,
  };
}

function interpret(res, resumeSessionId, timeoutRaw) {
  if (res.orphanPossible) return orphanPossibleTurn(res);
  if (res.error && res.status === null && res.signal === null) {
    return { isError: true, launchFailed: true, result: `codex never started (child not spawned; ${res.error.code}): ${res.error.message}`, costAvailable: false };
  }
  if (!res.error && !res.signal && res.status !== 0 && !turnStarted(res.stdout)) {
    // Exited before any model turn (probe P9: unknown resume id, stderr only): nothing billed, a known zero.
    return {
      isError: true,
      result: `codex exited (status=${res.status}) before any turn started — nothing ran and nothing was billed.
${String(res.stderr || "").trim().slice(-400)}`,
      costUsd: 0,
      costAvailable: true,
    };
  }
  if (res.error || res.signal || res.status !== 0) {
    // The process ran and was killed (our timeout) or exited abnormally: it may have written files.
    const killed = res.error && res.signal === 'SIGTERM';
    const out = {
      isError: true,
      result: killed
        ? `codex RAN and then died — it may have written files. Killed by the call timeout (--backend-opt timeout=${timeoutRaw}).`
        : `codex exited abnormally (status=${res.status}, signal=${res.signal}) — it may have written files.\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
      costAvailable: false,
    };
    if (res.killConfirmed === true) out.orphanPossible = false;
    return out;
  }
  return mapStream(res.stdout, resumeSessionId);
}

// `inject` is test-only, as in backends/rush/call.js: findExecutable and runViaWorker.
export function call({ cwd, model, effort, systemPrompt, resumeSessionId, fork = false, message, backendOpts = {}, policy = {}, env }, inject = {}) {
  validateOpts(backendOpts);
  const timeout = timeoutMs(backendOpts);
  const timeoutRaw = backendOpts.timeout === undefined ? `${TIMEOUT_DEFAULT_MS / 60000}m` : String(backendOpts.timeout);
  const platform = inject.platform || process.platform;
  checkRequest({ model, effort, message, systemPrompt }, platform);

  const find = inject.findExecutable || ((name) => findExecutable(name));
  const exe = find('codex');
  if (!exe) {
    return {
      isError: true,
      launchFailed: true,
      result: 'codex binary not found on PATH (looked for codex.com/.exe/.bat/.cmd) — the process never started, so nothing ran and nothing was spent.'
        + ' Install the Codex CLI (npm install -g @openai/codex) or fix PATH, then retry.',
      costAvailable: false,
    };
  }
  // Only push=allow changes the sandbox (network); the rest of the policy is prompt text.
  const networkAccess = policy.agent_push === 'allow';
  const args = resumeSessionId
    ? resumeArgs({ model, effort, systemPrompt, networkAccess, sessionId: resumeSessionId, fork })
    : execArgs({ cwd, model, effort, systemPrompt, networkAccess });
  const runner = inject.runViaWorker || runViaWorker;
  const spawnEnv = env ? { ...process.env, ...env } : undefined;
  const res = runner(commandLine(exe, args, platform), { cwd, input: message, timeout, maxBuffer: MAX_BUFFER, label: LABEL, env: spawnEnv }, inject);
  return interpret(res, resumeSessionId, timeoutRaw);
}
