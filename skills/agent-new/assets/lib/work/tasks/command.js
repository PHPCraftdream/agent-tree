// CLI entry points for `task update` and `checkpoint save` (§11, #93):
// model-free structured updates of an existing task brief / area checkpoint.
// Parse flags, build one structured request, delegate publication to
// work/tasks/service.js and report text + schema-2 machine outcomes.
import { join } from 'node:path';
import {
  AGENTS_ROOT, EngineDie, args, die, projectDir, resolveCaller,
} from '../../foundation/state.js';
import { observeOutcome } from '../../foundation/backend-call/outcome.js';
import { MarkdownDocumentError } from '../../../markdown/index.js';
import { MarkdownIndexError } from '../../../markdown/derived-index.js';
import { statEntry } from '../../../markdown/snapshot-fs.js';
import { readMeta as defaultReadMeta } from '../../coordination/meta.js';
import { knowledgeContext } from '../../coordination/meta/knowledge-command/handlers.js';
import { KnowledgePublicationError } from '../../coordination/meta/knowledge-write/service.js';
import { KnowledgeWriteError } from '../../coordination/meta/knowledge-write/write.js';
import { PortableMemoryError } from '../../coordination/meta/portable-memory/collect.js';
import { TaskMutexBusy, resolveTaskFile } from '../tasks.js';
import { TaskMemoryError, normalizeTaskAddress } from './record.js';
import { publishCheckpointSave, publishTaskUpdate } from './service.js';

export const TASK_UPDATE_USAGE = 'Usage: task update <address> <brief-name-or-slug> [--goal <text>] [--criteria <list>] [--depends-on <list>] [--status <planned|in_progress|blocked|handoff|review>] [--next-step <text>] [--links <list>] [--attempt <id>] [--claim <token>]';
export const CHECKPOINT_SAVE_USAGE = 'Usage: checkpoint save [--area <area>] [--goal <text>] [--done <list>] [--decisions <list>] [--blockers <list>] [--verification <text>] [--next-step <text>] [--links <list>] [--attempt <id>] [--claim <token>]';

const RETRY_CODES = new Set(['stale_write', 'revision_conflict', 'publication_locked', 'mutex_busy']);
const CORRECT_CODES = new Set([
  'invalid_options', 'invalid_context', 'invalid_request', 'invalid_scope', 'invalid_root', 'invalid_path', 'invalid_documents',
  'duplicate_path', 'invalid_metadata', 'invalid_eol', 'metadata_in_body', 'self_link', 'target_not_found', 'ambiguous_target',
  'path_conflict', 'supersession_cycle', 'already_exists', 'ambiguous_navigation_markup', 'ambiguous_markup', 'invalid_markup',
  'task_not_found', 'agent_not_found',
]);
const DOMAIN_ERRORS = [
  TaskMemoryError, TaskMutexBusy, KnowledgePublicationError, KnowledgeWriteError,
  MarkdownDocumentError, MarkdownIndexError, PortableMemoryError,
];

function errorCode(error) {
  return error instanceof TaskMutexBusy ? 'mutex_busy' : error.code;
}
function exitCodeFor(code) {
  if (code === 'publication_locked' || code === 'mutex_busy') return 7;
  if (code === 'agent_not_found') return 3;
  if (code === 'task_not_found') return 2;
  return 1;
}
function nextActionFor(code) {
  if (RETRY_CODES.has(code)) return 'retry_from_start';
  if (CORRECT_CODES.has(code)) return 'correct_request';
  return 'inspect_state_no_retry';
}
function flagText(parsedArgs, name) {
  const value = parsedArgs[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new TaskMemoryError('invalid_request', `--${name} requires a value`);
  return value;
}
function flagList(parsedArgs, name) {
  const raw = flagText(parsedArgs, name);
  if (raw === undefined) return undefined;
  if (raw === '') return [];
  if (!/^\s*[\[{]/.test(raw)) return raw.split(',');
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new TaskMemoryError('invalid_request', `--${name} must be a JSON array of strings or a comma-separated list`); }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new TaskMemoryError('invalid_request', `--${name} must be a JSON array of strings or a comma-separated list`);
  }
  return parsed;
}
function setField(request, key, value) {
  if (value !== undefined) request[key] = value;
}
export function assertSafeDirectoryChain(base, parts, what) {
  let current = base;
  let entry = statEntry(current);
  for (const part of [null, ...parts]) {
    if (part !== null) {
      current = join(current, part);
      entry = statEntry(current);
    }
    if (entry === null) return;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new TaskMemoryError('unsafe_path', `${what} is a symbolic link or not a directory`);
    }
  }
}
export function resolveBriefSafely(address, reference, root) {
  assertSafeDirectoryChain(root, [...address.split('/'), 'tasks', 'done'], 'task brief directory');
  return resolveTaskFile(address, reference);
}
function buildTaskRequest(parsedArgs, brief) {
  const request = { address: parsedArgs._[1], brief };
  setField(request, 'goal', flagText(parsedArgs, 'goal'));
  setField(request, 'criteria', flagList(parsedArgs, 'criteria'));
  setField(request, 'depends_on', flagList(parsedArgs, 'depends-on'));
  setField(request, 'status', flagText(parsedArgs, 'status'));
  setField(request, 'next_step', flagText(parsedArgs, 'next-step'));
  setField(request, 'links', flagList(parsedArgs, 'links'));
  setField(request, 'attempt', flagText(parsedArgs, 'attempt'));
  setField(request, 'claim', flagText(parsedArgs, 'claim'));
  return request;
}
function buildCheckpointRequest(parsedArgs) {
  const request = {};
  setField(request, 'area', flagText(parsedArgs, 'area'));
  setField(request, 'goal', flagText(parsedArgs, 'goal'));
  setField(request, 'done', flagList(parsedArgs, 'done'));
  setField(request, 'decisions', flagList(parsedArgs, 'decisions'));
  setField(request, 'blockers', flagList(parsedArgs, 'blockers'));
  setField(request, 'verification', flagText(parsedArgs, 'verification'));
  setField(request, 'next_step', flagText(parsedArgs, 'next-step'));
  setField(request, 'links', flagList(parsedArgs, 'links'));
  setField(request, 'attempt', flagText(parsedArgs, 'attempt'));
  setField(request, 'claim', flagText(parsedArgs, 'claim'));
  return request;
}
function formatError(error) {
  return error === null || error === undefined ? 'none' : `${error.code}: ${error.message}`;
}
function emitStages(output, label, result) {
  output(`${label}: ${result.status} (area=${result.area}, id=${result.id})`);
  const document = result.document;
  output(`  document: ${document.action} ${document.path} (changed=${document.changed}, published=${document.published}, revision=${document.revision ?? 'none'})`);
  const navigation = result.navigation;
  output(`  navigation: ${navigation.action} ${navigation.path} (changed=${navigation.changed}, published=${navigation.published}, revision=${navigation.revision ?? 'none'}, error=${formatError(navigation.error)})`);
  const index = result.index;
  output(`  index: ${index.status} (revision=${index.revision ?? 'none'}, snapshot=${index.snapshotRevision ?? 'none'}, changes=${Array.isArray(index.changes) ? index.changes.length : 0}, error=${formatError(index.error)})`);
  const git = result.git;
  output(`  git: ${git.status} (policy=${git.policy ?? 'none'}, reason=${git.reason ?? 'none'}, committed=${Array.isArray(git.committed) && git.committed.length ? git.committed.join(', ') : 'none'})`);
  output(`  private: ${result.privateState}`);
}
function finish(prefix, label, result, output) {
  const partial = result.partial === true || result.status === 'partial';
  emitStages(output, label, result);
  const reasonCode = `${prefix}_${result.status}`;
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: partial ? 'partial' : 'success', reason_code: reasonCode, exit_code: partial ? 1 : 0,
    work_started: false, partial, paid_stage: 'not_started', ids: {},
    safe_next_action: partial ? 'review_partial_result_no_automatic_retry' : 'none', result,
  } });
  if (partial) die('', 1);
  return result;
}
function refuse(prefix, label, error) {
  const code = errorCode(error);
  const exitCode = exitCodeFor(code);
  const nextAction = nextActionFor(code);
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'pre_call_refusal', reason_code: `${prefix}_${code}`, exit_code: exitCode,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: nextAction,
  } });
  die(`${label} refused (${code}): ${error.message}`, exitCode);
}
function usageRefusal(reasonCode, usage) {
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'pre_call_refusal', reason_code: reasonCode, exit_code: 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'correct_request',
  } });
  die(usage, 1);
}
function runUpdate(deps) {
  const parsedArgs = deps.parsedArgs ?? args;
  const root = deps.root ?? AGENTS_ROOT;
  const caller = deps.caller ?? resolveCaller({ agentsRoot: root });
  const readMeta = deps.readMeta ?? defaultReadMeta;
  const resolveBrief = deps.resolveBrief ?? resolveBriefSafely;
  const worktree = deps.worktree ?? projectDir;
  const publish = deps.publish ?? publishTaskUpdate;
  const output = deps.output ?? console.log;
  const operands = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  if (operands.length !== 3 || operands[0] !== 'update') usageRefusal('task_update_invalid_request', TASK_UPDATE_USAGE);
  const address = operands[1];
  const reference = operands[2];
  try {
    normalizeTaskAddress(address);
    const metaParts = ['_meta', ...address.split('/')];
    assertSafeDirectoryChain(root, metaParts, 'passport directory');
    const passport = statEntry(join(root, ...metaParts, 'passport.json'));
    if (passport && (passport.isSymbolicLink() || !passport.isFile())) {
      throw new TaskMemoryError('unsafe_path', 'passport is a symbolic link or not a regular file');
    }
    if (!readMeta(address)) throw new TaskMemoryError('agent_not_found', `Agent "${address}" not found.`);
    let brief;
    try { brief = resolveBrief(address, reference, root); }
    catch (error) {
      if (error instanceof EngineDie && error.code === 2) throw new TaskMemoryError('task_not_found', error.message);
      throw error;
    }
    const context = knowledgeContext(caller);
    const request = buildTaskRequest(parsedArgs, brief);
    const result = publish(root, { ...context, agent: context.agent ?? null, worktree }, request);
    return finish('task_update', 'Task update', result, output);
  } catch (error) {
    if (error instanceof EngineDie) throw error;
    if (!DOMAIN_ERRORS.some((kind) => error instanceof kind)) throw error;
    refuse('task_update', 'Task update', error);
  }
}
function runCheckpointSave(deps) {
  const parsedArgs = deps.parsedArgs ?? args;
  const root = deps.root ?? AGENTS_ROOT;
  const caller = deps.caller ?? resolveCaller({ agentsRoot: root });
  const worktree = deps.worktree ?? projectDir;
  const publish = deps.publish ?? publishCheckpointSave;
  const output = deps.output ?? console.log;
  const operands = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  if (operands.length !== 1 || operands[0] !== 'save') usageRefusal('checkpoint_save_invalid_request', CHECKPOINT_SAVE_USAGE);
  try {
    const context = knowledgeContext(caller);
    const request = buildCheckpointRequest(parsedArgs);
    const result = publish(root, { ...context, agent: context.agent ?? null, worktree }, request);
    return finish('checkpoint_save', 'Checkpoint save', result, output);
  } catch (error) {
    if (error instanceof EngineDie) throw error;
    if (!DOMAIN_ERRORS.some((kind) => error instanceof kind)) throw error;
    refuse('checkpoint_save', 'Checkpoint save', error);
  }
}

export function cmdTaskUpdate(deps = {}) {
  return runUpdate(deps);
}
export function cmdCheckpointSave(deps = {}) {
  return runCheckpointSave(deps);
}
