// knowledge-command/command.js — CLI entry points for `knowledge
// save|link|archive` and `decision record` (§8, #91). The CLI layer only
// parses flags and builds a structured request; the shared handler in
// handlers.js does the publication. Refusals emit a machine_outcome envelope
// before the process dies; only the known domain errors map to refusals —
// anything else propagates unchanged. Text output carries no bodies and no
// absolute paths.
import { readFileSync } from 'node:fs';
import { AGENTS_ROOT, args, die, resolveCaller } from '../../../foundation/state.js';
import { observeOutcome } from '../../../foundation/backend-call/outcome.js';
import { MarkdownDocumentError } from '../../../../markdown/index.js';
import { MarkdownIndexError } from '../../../../markdown/derived-index.js';
import { KnowledgeWriteError } from '../knowledge-write/write.js';
import { PortableMemoryError } from '../portable-memory/collect.js';
import { KnowledgePublicationError } from '../knowledge-write/service.js';
import { handleKnowledgeWrite } from './handlers.js';

export const KNOWLEDGE_WRITE_USAGE = 'Usage: knowledge save [--area <area>] --id <doc-id> [--key <key>] [--kind <kind>] [--expected-revision <sha256|null>] [--links <list>] [--sources <list>] [--superseded-by <doc-id|null>] [--verified <json>]\n'
  + '       knowledge link [--area <area>] --source <doc-id> --target <doc-id> [--expected-revision <sha256|null>]\n'
  + '       knowledge archive [--area <area>] --id <doc-id> --superseded-by <doc-id> [--expected-revision <sha256|null>]\n'
  + 'Common flags: [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';
export const DECISION_RECORD_USAGE = 'Usage: decision record [--area <area>] --id <doc-id> --key <key> [--links <list>] [--sources <list>] [--superseded-by <doc-id|null>] [--verified <json>] [--cwd <project>] [--agents-root <tree>] [--output-format json-v2]';

const NEXT_ACTIONS = {
  stale_write: 'retry_from_start',
  revision_conflict: 'retry_from_start',
  publication_locked: 'retry_from_start',
  invalid_options: 'correct_request',
  invalid_context: 'correct_request',
  invalid_request: 'correct_request',
  invalid_scope: 'correct_request',
  invalid_root: 'correct_request',
  invalid_path: 'correct_request',
  invalid_documents: 'correct_request',
  duplicate_path: 'correct_request',
  invalid_metadata: 'correct_request',
  invalid_eol: 'correct_request',
  metadata_in_body: 'correct_request',
  self_link: 'correct_request',
  target_not_found: 'correct_request',
  ambiguous_target: 'correct_request',
  path_conflict: 'correct_request',
  supersession_cycle: 'correct_request',
  already_exists: 'correct_request',
  ambiguous_navigation_markup: 'correct_request',
};
const DOMAIN_ERRORS = [
  KnowledgePublicationError,
  KnowledgeWriteError,
  MarkdownDocumentError,
  MarkdownIndexError,
  PortableMemoryError,
];

export function readKnowledgeStdin() {
  return readFileSync(0, 'utf8');
}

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
  if (typeof value !== 'string') throw new KnowledgeWriteError('invalid_request', `--${name} requires a value`);
  return value;
}

function requireFlag(parsedArgs, name) {
  const value = flagValue(parsedArgs, name);
  if (value === undefined) throw new KnowledgeWriteError('invalid_request', `--${name} is required for this operation`);
  return value;
}

function parseList(parsedArgs, name) {
  const raw = flagValue(parsedArgs, name);
  if (raw === undefined) return undefined;
  if (raw === '') return [];
  if (!raw.startsWith('[')) return raw.split(',');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeWriteError('invalid_request', `--${name} must be a JSON array of strings or a comma-separated list`);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new KnowledgeWriteError('invalid_request', `--${name} must be a JSON array of strings or a comma-separated list`);
  }
  return parsed;
}

function parseNullableText(raw) {
  if (raw === '' || raw === 'null') return null;
  return raw;
}

// Only the literal 'null' means null; every other present string (including '')
// is passed unchanged so the planner validates it.
function parseRevisionText(raw) {
  return raw === 'null' ? null : raw;
}

function parseVerified(parsedArgs) {
  const raw = flagValue(parsedArgs, 'verified');
  if (raw === undefined) return undefined;
  if (raw === '' || raw === 'null') return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeWriteError('invalid_request', '--verified must be a JSON object or null');
  }
  if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
    throw new KnowledgeWriteError('invalid_request', '--verified must be a JSON object or null');
  }
  return parsed;
}

function setField(request, key, value) {
  if (value !== undefined) request[key] = value;
}

function bodyFromStdin(readStdin) {
  const body = readStdin();
  if (typeof body !== 'string') throw new KnowledgeWriteError('invalid_request', 'stdin body must be a string');
  return body.length > 0 ? body : undefined;
}

function buildKnowledgeRequest(operation, parsedArgs, readStdin) {
  const request = {};
  if (operation === 'save') {
    request.id = requireFlag(parsedArgs, 'id');
    setField(request, 'key', flagValue(parsedArgs, 'key'));
    setField(request, 'kind', flagValue(parsedArgs, 'kind'));
  } else if (operation === 'link') {
    request.source = requireFlag(parsedArgs, 'source');
    request.target = requireFlag(parsedArgs, 'target');
  } else {
    request.id = requireFlag(parsedArgs, 'id');
    const supersededBy = flagValue(parsedArgs, 'superseded-by');
    if (supersededBy === undefined) {
      throw new KnowledgeWriteError('invalid_request', '--superseded-by is required for knowledge archive');
    }
    request.superseded_by = parseNullableText(supersededBy);
  }
  setField(request, 'area', flagValue(parsedArgs, 'area'));
  setField(request, 'expectedRevision', parseRevisionText(flagValue(parsedArgs, 'expected-revision')));
  if (operation === 'save') {
    setField(request, 'links', parseList(parsedArgs, 'links'));
    setField(request, 'sources', parseList(parsedArgs, 'sources'));
    setField(request, 'superseded_by', parseNullableText(flagValue(parsedArgs, 'superseded-by')));
    setField(request, 'verified', parseVerified(parsedArgs));
    setField(request, 'body', bodyFromStdin(readStdin));
  }
  return request;
}

function buildDecisionRequest(parsedArgs, readStdin) {
  const request = {};
  request.id = requireFlag(parsedArgs, 'id');
  request.key = requireFlag(parsedArgs, 'key');
  setField(request, 'area', flagValue(parsedArgs, 'area'));
  setField(request, 'links', parseList(parsedArgs, 'links'));
  setField(request, 'sources', parseList(parsedArgs, 'sources'));
  setField(request, 'superseded_by', parseNullableText(flagValue(parsedArgs, 'superseded-by')));
  setField(request, 'verified', parseVerified(parsedArgs));
  setField(request, 'body', bodyFromStdin(readStdin));
  return request;
}

function formatError(error) {
  return error === null ? 'none' : `${error.code}: ${error.message}`;
}

function emitSuccess(output, label, result) {
  const { document: d, navigation: n, index: i, git: g } = result;
  output(`${label}: ${result.status} (area=${result.area}, id=${result.id})`);
  output(`  document: ${d.action} ${d.path} (changed=${d.changed}, published=${d.published}, revision=${d.revision ?? 'none'})`);
  output(`  navigation: ${n.action} ${n.path} (changed=${n.changed}, published=${n.published}, revision=${n.revision ?? 'none'}, error=${formatError(n.error)})`);
  output(`  index: ${i.status} (revision=${i.revision ?? 'none'}, snapshot=${i.snapshotRevision ?? 'none'}, changes=${Array.isArray(i.changes) ? i.changes.length : 0}, error=${formatError(i.error)})`);
  output(`  git: ${g.status} (policy=${g.policy ?? 'none'}, reason=${g.reason ?? 'none'}, committed=${Array.isArray(g.committed) && g.committed.length ? g.committed.join(', ') : 'none'})`);
}

function finish(prefix, label, operation, result, output) {
  const partial = result.partial === true || result.status === 'partial';
  emitSuccess(output, label, result);
  const status = result.status;
  const reasonCode = prefix === 'decision' ? `decision_record_${status}` : `knowledge_${operation}_${status}`;
  observeOutcome({ type: 'machine_outcome', document: {
    outcome: partial ? 'partial' : 'success',
    reason_code: reasonCode,
    exit_code: partial ? 1 : 0,
    work_started: false, partial, paid_stage: 'not_started', ids: {},
    safe_next_action: partial ? 'review_partial_result_no_automatic_retry' : 'none',
    result,
  } });
  if (partial) die('', 1);
  return result;
}

function runCommand(config, deps) {
  const { parsedArgs = args, root = AGENTS_ROOT, caller = resolveCaller({ agentsRoot: root }),
    readStdin = readKnowledgeStdin, output = console.log, publish = handleKnowledgeWrite } = deps;
  const { prefix, usage, label, operands, build, serviceOperation } = config;
  const argv = Array.isArray(parsedArgs?._) ? parsedArgs._ : [];
  const operation = operands.includes(argv[0]) && argv.length === 1 ? argv[0] : null;
  if (operation === null) {
    observeRefusal(`${prefix}_invalid_request`, 1, 'correct_request');
    die(usage, 1);
  }
  try {
    const result = publish(serviceOperation[operation], root, caller, build(operation, parsedArgs, readStdin));
    return finish(prefix, label[operation], operation, result, output);
  } catch (error) {
    if (!DOMAIN_ERRORS.some((kind) => error instanceof kind)) throw error;
    const nextAction = NEXT_ACTIONS[error.code] ?? 'inspect_state_no_retry';
    observeRefusal(`${prefix}_${error.code}`, error.code === 'publication_locked' ? 7 : 1, nextAction);
    die(`${label[operation]} refused (${error.code}): ${error.message}`, error.code === 'publication_locked' ? 7 : 1);
  }
}

export function cmdKnowledgeWrite(deps = {}) {
  return runCommand({
    prefix: 'knowledge',
    usage: KNOWLEDGE_WRITE_USAGE,
    label: { save: 'Knowledge save', link: 'Knowledge link', archive: 'Knowledge archive' },
    operands: ['save', 'link', 'archive'],
    serviceOperation: { save: 'save', link: 'link', archive: 'archive' },
    build: buildKnowledgeRequest,
  }, deps);
}

export function cmdDecisionRecord(deps = {}) {
  return runCommand({
    prefix: 'decision',
    usage: DECISION_RECORD_USAGE,
    label: { record: 'Decision record' },
    operands: ['record'],
    serviceOperation: { record: 'decision' },
    build: (operation, parsedArgs, readStdin) => buildDecisionRequest(parsedArgs, readStdin),
  }, deps);
}
