// rush argv builders. Every value here becomes one argv element; the message goes on
// stdin, never argv (backends/README.md). Verified options: `rush run --help`,
// `rush sessions --help`, and the live probes recorded in dev/docs/knowledge/backend.md.
import { join } from 'node:path';

// `fast` is the cheap built-in slot. `--role smart` would be orchestrator mode when a
// worker model is configured: smart loses its write/edit tools. --model overrides the
// slot's model (probe: `--role fast --model openai-codex/gpt-6.2-sol` billed gpt-6.2-sol).
export const RUSH_ROLE = 'fast';
export const RUSH_EFFORTS = ['low', 'medium', 'high'];

// The session store is pinned to the cell, not to whatever cwd rush would derive:
// a session id is only findable in the store that wrote it (probe: same id from
// another --cwd is "Session not found" to `sessions show`, and a silently NEW
// session to `run --session`).
export function dataDirOf(cwd) {
  return join(cwd, '.rush');
}

function storeArgs(cwd) {
  return ['--cwd', cwd, '--data-dir', dataDirOf(cwd)];
}

export function runArgs({ cwd, sessionId, model, effort, systemPrompt, timeoutS }) {
  return [
    'run', '--json', '--quiet', '--role', RUSH_ROLE,
    '--model', model, '--effort', effort,
    '--session', sessionId, '--system-prompt', systemPrompt,
    '--timeout', `${timeoutS}s`,
    ...storeArgs(cwd),
  ];
}

export function showArgs(cwd, sessionId) {
  return ['sessions', 'show', sessionId, '--json', ...storeArgs(cwd)];
}

export function forkArgs(cwd, sourceId, newId) {
  return ['sessions', 'fork', sourceId, '--session', newId, ...storeArgs(cwd)];
}
