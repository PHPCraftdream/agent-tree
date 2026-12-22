// Private task/checkpoint execution state (§11, #93): ignored _meta tree data
// holding executor and worktree facts separated from published Markdown.
import {
  ensureSafeDirectories, publishTextFile, readTextFile,
} from '../../../coordination/meta/knowledge-write/publication.js';
import { TaskMemoryError } from '../record.js';

export const privateStateDeps = { ensureSafeDirectories, publishTextFile, readTextFile };
const STATE_VERSION = 1;

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function emptyState() {
  return { version: STATE_VERSION, tasks: {}, checkpoints: {} };
}
function stateSegments(address) {
  return ['_meta', ...address.split('/'), 'task-memory.json'];
}
function parseState(stored) {
  if (stored === null) return emptyState();
  let parsed;
  try { parsed = JSON.parse(stored.content); }
  catch (error) { throw new TaskMemoryError('private_state_invalid', 'private task memory state is not valid JSON', error); }
  if (!isPlain(parsed) || parsed.version !== STATE_VERSION || !isPlain(parsed.tasks) || !isPlain(parsed.checkpoints)
    || (parsed.claims !== undefined && !isPlain(parsed.claims))) { // claims: optional, absent in earlier state
    throw new TaskMemoryError('private_state_invalid', 'private task memory state has an unsupported shape');
  }
  return parsed;
}
export function readTaskMemoryState(root, address) {
  let stored;
  try { stored = privateStateDeps.readTextFile(root, stateSegments(address), 'private task memory state'); }
  catch (error) { throw new TaskMemoryError('private_state_invalid', 'private task memory state is unreadable', error); }
  return { stored, state: parseState(stored) };
}
export function writeTaskMemoryState(root, address, state, stored) {
  const content = `${JSON.stringify(state, null, 2)}\n`;
  if (stored !== null && stored.content === content) return 'unchanged';
  privateStateDeps.ensureSafeDirectories(root, ['_meta', ...address.split('/')], 'private task memory directory');
  privateStateDeps.publishTextFile(root, stateSegments(address), content, {
    expectedRevision: stored === null ? null : stored.hash,
    what: 'private task memory state',
  });
  return 'stored';
}
function entryAttempts(state, section, id, base) {
  const current = state[section][id];
  if (!isPlain(current) || !isPlain(current.attempts)) {
    const created = { ...base, attempts: {} };
    state[section][id] = created;
    return created;
  }
  return current;
}
function recordAttempt(root, address, section, id, base, input, at) {
  const { stored, state } = readTaskMemoryState(root, address);
  const entry = entryAttempts(state, section, id, base);
  const previous = entry.attempts[input.attempt];
  const sameRunner = isPlain(previous) && previous.executor === input.executor && previous.worktree === input.worktree;
  if (!(sameRunner && input.changed === false)) {
    entry.attempts[input.attempt] = { executor: input.executor, worktree: input.worktree, at };
  }
  return writeTaskMemoryState(root, address, state, stored);
}
export function recordTaskAttempt(root, address, input) {
  return recordAttempt(root, address, 'tasks', input.taskId, { brief: input.brief }, input, input.at);
}
export function recordCheckpointAttempt(root, address, input) {
  return recordAttempt(root, address, 'checkpoints', input.checkpointId, { area: input.area }, input, input.at);
}
