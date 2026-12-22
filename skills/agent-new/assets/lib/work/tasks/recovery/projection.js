// Safe json-v2 projection of `recovery show|release` (§13): facts only — no prose, holder,
// executor, worktree path, claim token or native session id.
import { safeAddress, safeName } from '../../../foundation/backend-call/result-projections.js';
import { DOCUMENT_ID_PATTERN } from '../../../../markdown/index.js';

const BRIEF = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const oneOf = (value, allowed) => (allowed.includes(value) ? value : 'unknown');
const LIST_LIMIT = 40;
const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
const token = (value) => (typeof value === 'string' && /^[A-Za-z0-9._/-]{1,128}$/.test(value) ? value : null);
const target = (value) => value === 'checkpoint' || BRIEF.test(value ?? '');
const documentPath = (value) => typeof value === 'string' && value.endsWith('.md') && safeAddress(value);

// What the relative paths below start at, seen from --cwd; null when the agents root is outside it.
function pathBase(base, address) {
  if (typeof base !== 'string' || /[\x00-\x1F\x7F:]/.test(base) || base.startsWith('/') || base.split('/').includes('..')) {
    return { documents: null, listings: null };
  }
  return { documents: base || '.', listings: base ? `${base}/${address}` : address };
}

function document(value) {
  return {
    path: documentPath(value.path) ? value.path : null,
    id: typeof value.id === 'string' && DOCUMENT_ID_PATTERN.test(value.id) ? value.id : null,
    links: value.links.filter((link) => DOCUMENT_ID_PATTERN.test(link)),
    error: token(value.error),
  };
}
// Paths relative to the area; `total` shows what the limit or an unsafe name left out.
function listing(folder, files = [], cut = false) {
  const paths = files.map((file) => `${folder}/${file}`).filter(documentPath).slice(0, LIST_LIMIT);
  return { total: files.length, paths, more_in_subfolders: cut };
}
function git(value) {
  if (value?.available !== true) return { available: false };
  return {
    available: true,
    branch: token(value.branch),
    head: token(value.head),
    dirty: count(value.dirty),
    documents: value.documents.filter((row) => documentPath(row.path)).map((row) => ({
      path: row.path,
      commit: token(row.committed?.commit),
      modified: row.modified === true,
      commits_since: count(row.commitsSince),
    })),
  };
}
function executors(value) {
  return {
    status: oneOf(value.status, ['idle', 'active', 'unknown', 'unavailable']),
    sessions: value.sessions.filter((row) => safeAddress(row.address) && safeName(row.name)).map((row) => ({
      address: row.address,
      session: row.name,
      backend: token(row.backend),
      state: oneOf(row.state, ['open', 'closed']),
      call: oneOf(row.call, ['none', 'live', 'reclaimable', 'suspected-orphan']),
    })),
    runs: value.runs.filter((row) => /^\d+-\d+$/.test(row.run_id) && safeAddress(row.address)).map((row) => ({
      run_id: row.run_id, address: row.address, state: oneOf(row.state, ['running', 'lost']),
    })),
  };
}

export function projectRecoveryResult(command, result) {
  if (command !== 'recovery show' && command !== 'recovery release') return undefined;
  if (result?.version !== 1 || result.operation !== command || !safeAddress(result.address ?? '')) return undefined;
  const head = { version: 1, operation: command, address: result.address };
  if (command === 'recovery release') {
    return target(result.target) ? { ...head, target: result.target, epoch: count(result.epoch) } : undefined;
  }
  const { published } = result;
  return {
    ...head,
    path_base: pathBase(result.agentsBase, result.address),
    local_state: oneOf(result.local_state, ['available', 'unavailable', 'partial', 'restored']),
    history: oneOf(result.history, ['available', 'absent', 'invalid']),
    checkpoint: published.checkpoint === null ? null : document(published.checkpoint),
    tasks: published.tasks.map((task) => ({
      ...document(task),
      status: typeof task.fields.status === 'string' ? token(task.fields.status) : null,
    })),
    tasks_total: count(published.tasksTotal),
    decisions: listing('decisions', published.decisions, published.decisionsCut),
    notes: listing('notes', published.notes, published.notesCut),
    claims: result.claims.filter((row) => target(row.target))
      .map((row) => ({ target: row.target, epoch: count(row.epoch), active: row.active === true })),
    attempts: result.attempts.filter((row) => target(row.target))
      .map((row) => ({ target: row.target, count: count(row.count) })),
    git: git(result.git),
    executors: executors(result.executors),
    next_action: oneOf(result.safe_next_action, ['none', 'inspect_state_no_retry']),
  };
}
