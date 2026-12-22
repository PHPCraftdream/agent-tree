// knowledge-command/move-command.js — CLI entry point for `knowledge move
// preview|apply|resume|rollback` (§9, #92). The CLI layer only parses flags
// and builds a structured request; knowledge-move/service.js does the move
// under the shared publication mutex. Refusals emit a machine_outcome
// envelope before the process dies; only the known domain errors map to
// refusals — anything else propagates unchanged. Text output carries no
// document bodies and no absolute paths.
import { AGENTS_ROOT, GLOBAL_FLAGS, args, die, resolveCaller } from '../../../foundation/state.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { MarkdownDocumentError } from '../../../../markdown/index.js';
import { MarkdownIndexError } from '../../../../markdown/derived-index.js';
import { KnowledgeWriteError } from '../knowledge-write/write.js';
import { PortableMemoryError } from '../portable-memory/collect.js';
import { KnowledgePublicationError } from '../knowledge-write/service.js';
import { KnowledgeMoveError, handleKnowledgeMove } from './knowledge-move/service.js';

export const KNOWLEDGE_MOVE_USAGE = 'Usage: knowledge move preview --id <doc-id> --to <area> [--area <area>]\n'
  + '       knowledge move apply --id <doc-id> --to <area> --plan <sha256> [--area <area>]\n'
  + '       knowledge move resume --operation <uuid>\n'
  + '       knowledge move rollback --operation <uuid>\n'
  + 'Common flags: [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';

const ACTIONS = ['preview', 'apply', 'resume', 'rollback'];
const ACTION_FLAGS = {
  preview: ['area', 'id', 'to'],
  apply: ['area', 'id', 'to', 'plan'],
  resume: ['operation'],
  rollback: ['operation'],
};
const NEXT_ACTIONS = {
  stale_plan: 'retry_from_start',
  stale_write: 'retry_from_start',
  publication_locked: 'retry_from_start',
  revision_conflict: 'retry_from_start',
  invalid_options: 'correct_request',
  invalid_context: 'correct_request',
  invalid_request: 'correct_request',
  invalid_scope: 'correct_request',
  invalid_root: 'correct_request',
  invalid_path: 'correct_request',
  invalid_documents: 'correct_request',
  invalid_content: 'correct_request',
  invalid_metadata: 'correct_request',
  invalid_eol: 'correct_request',
  metadata_in_body: 'correct_request',
  duplicate_path: 'correct_request',
  ambiguous_navigation_markup: 'correct_request',
  target_not_found: 'correct_request',
  ambiguous_target: 'correct_request',
  invalid_target: 'correct_request',
  area_not_found: 'correct_request',
  blockers_present: 'resolve_blockers_no_automatic_move',
};
const DOMAIN_ERRORS = [
  KnowledgeMoveError,
  KnowledgePublicationError,
  KnowledgeWriteError,
  MarkdownDocumentError,
  MarkdownIndexError,
  PortableMemoryError,
];

function observeRefusal(reasonCode, exitCode, nextAction) {
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'pre_call_refusal', reason_code: reasonCode, exit_code: exitCode,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: nextAction,
  } });
}

function flagValue(parsedArgs, name) {
  const value = parsedArgs?.[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new KnowledgeMoveError('invalid_request', `--${name} requires a value`);
  return value;
}

function requireFlag(parsedArgs, name) {
  const value = flagValue(parsedArgs, name);
  if (value === undefined) throw new KnowledgeMoveError('invalid_request', `--${name} is required for this operation`);
  return value;
}

function setField(request, key, value) {
  if (value !== undefined) request[key] = value;
}

function assertActionFlags(parsedArgs, action) {
  const allowed = new Set([...ACTION_FLAGS[action], ...GLOBAL_FLAGS]);
  for (const key of Object.keys(parsedArgs ?? {})) {
    if (key !== '_' && !allowed.has(key)) throw new KnowledgeMoveError('invalid_request', `--${key} is not supported for knowledge move ${action}`);
  }
}

function buildRequest(action, parsedArgs) {
  if (action === 'resume' || action === 'rollback') return { operation: requireFlag(parsedArgs, 'operation') };
  const request = {};
  setField(request, 'area', flagValue(parsedArgs, 'area'));
  request.id = requireFlag(parsedArgs, 'id');
  request.to = requireFlag(parsedArgs, 'to');
  if (action === 'apply') request.plan = requireFlag(parsedArgs, 'plan');
  return request;
}

function formatError(error) {
  return error === null || error === undefined ? 'none' : `${error.code}: ${error.message}`;
}

function findingText(f) {
  return `${f.code} (${f.severity})${f.path ? ` path=${f.path}` : ''}${f.area ? ` area=${f.area}` : ''}${f.operation ? ` operation=${f.operation}` : ''}: ${f.detail}`;
}

function changeLine(change) {
  return `  change: ${change.action} ${change.role} ${change.path} (revision=${change.revision ?? 'none'})`;
}

function emitPreview(output, result) {
  output(`Knowledge move preview: ${result.status} (id=${result.id}, from=${result.from.area}, to=${result.to.area}, plan=${result.planId})`);
  output(`  path: ${result.from.path} -> ${result.to.path}`);
  for (const change of result.changes) output(changeLine(change));
  for (const finding of result.findings) output(`  finding: ${findingText(finding)}`);
  output(`  changes: ${result.changes.length}, findings: ${result.findings.length}`);
}

function mutationLabel(action) {
  return action === 'apply' ? 'Knowledge move' : action === 'resume' ? 'Knowledge move resume' : 'Knowledge move rollback';
}

function emitMutation(output, label, result) {
  output(`${label}: ${result.status} (operation=${result.operationId}, id=${result.id}, from=${result.from.area}, to=${result.to.area})`);
  for (const change of result.changes) output(changeLine(change));
  if (result.index !== null) output(`  index: ${result.index.status} (revision=${result.index.revision ?? 'none'}, snapshot=${result.index.snapshotRevision ?? 'none'}, error=${formatError(result.index.error)})`);
  if (result.git !== null) output(`  git: ${result.git.status} (policy=${result.git.policy ?? 'none'}, reason=${result.git.reason ?? 'none'}, committed=${result.git.committed.length ? result.git.committed.join(', ') : 'none'})`);
  if (result.error !== null) output(`  error: ${result.error.code}: ${result.error.message}`);
}

function finishPreview(output, result) {
  emitPreview(output, result);
  const blocked = result.status === 'blocked';
  const reason = result.status === 'ready' ? 'knowledge_move_preview_ready'
    : blocked ? 'knowledge_move_preview_blocked' : 'knowledge_move_preview_unchanged';
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: 'success', reason_code: reason, exit_code: blocked ? 1 : 0,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: blocked ? 'resolve_blockers_no_automatic_move' : 'none',
    result,
  } });
  if (blocked) die('', 1);
  return result;
}

function finishMutation(action, output, result) {
  emitMutation(output, mutationLabel(action), result);
  const partial = result.partial === true || result.status === 'partial';
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: partial ? 'partial' : 'success',
    reason_code: `knowledge_move_${action}_${result.status}`,
    exit_code: partial ? 1 : 0,
    work_started: false, partial, paid_stage: 'not_started', ids: {},
    safe_next_action: partial ? 'review_partial_result_no_automatic_retry' : 'none',
    result,
  } });
  if (partial) die('', 1);
  return result;
}

export function cmdKnowledgeMove({ parsedArgs = args, root = AGENTS_ROOT,
  caller = resolveCaller({ agentsRoot: root }), output = console.log, handle = handleKnowledgeMove } = {}) {
  const argv = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  const action = argv[0] === 'move' && argv.length === 2 && ACTIONS.includes(argv[1]) ? argv[1] : null;
  if (action === null) {
    observeRefusal('knowledge_move_invalid_request', 1, 'correct_request');
    die(KNOWLEDGE_MOVE_USAGE, 1);
  }
  try {
    assertActionFlags(parsedArgs, action);
    const request = buildRequest(action, parsedArgs);
    const result = handle(action, root, caller, request);
    return action === 'preview' ? finishPreview(output, result) : finishMutation(action, output, result);
  } catch (error) {
    if (!DOMAIN_ERRORS.some((kind) => error instanceof kind)) throw error;
    const exitCode = error.code === 'publication_locked' ? 7 : 1;
    const nextAction = NEXT_ACTIONS[error.code] ?? 'inspect_state_no_retry';
    observeRefusal(`knowledge_move_${error.code}`, exitCode, nextAction);
    die(`Knowledge move refused (${error.code}): ${error.message}`, exitCode);
  }
}
