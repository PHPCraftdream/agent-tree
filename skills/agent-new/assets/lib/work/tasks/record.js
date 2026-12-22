// Portable task/checkpoint body records (§11, #93): one bounded HTML-comment
// delimited Ktav block inside an existing Markdown document body, validated
// against the shared Ktav layer. Pure: no filesystem, clock or network access.
// The metadata block stays the §5 contract; this layer only stores the
// agent-formulated task/checkpoint meaning and preserves every author byte
// outside its managed region.
import { createHash } from 'node:crypto';
import { parseKtav, serializeKtav } from '../../../ktav/index.js';
import { DOCUMENT_ID_PATTERN } from '../../../markdown/index.js';
import { validateAreaAddresses } from '../../coordination/meta/portable-memory/collect.js';

export const TASK_START = '<!-- agent-tree-task:start -->';
export const TASK_END = '<!-- agent-tree-task:end -->';
export const CHECKPOINT_START = '<!-- agent-tree-checkpoint:start -->';
export const CHECKPOINT_END = '<!-- agent-tree-checkpoint:end -->';
export const TASK_STATUSES = Object.freeze(['planned', 'in_progress', 'blocked', 'handoff', 'review']);

export class TaskMemoryError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'TaskMemoryError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

const TEXT_LIMIT = 2000;
const ITEM_LIMIT = 500;
const LIST_LIMIT = 64;
const ATTEMPT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const BRIEF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const MARKERS = Object.freeze([TASK_START, TASK_END, CHECKPOINT_START, CHECKPOINT_END]);
const TASK_KEYS = Object.freeze(['goal', 'criteria', 'depends_on', 'status', 'next_step']);
const CHECKPOINT_KEYS = Object.freeze(['goal', 'done', 'decisions', 'blockers', 'verification', 'next_step']);
const LIST_FIELDS = new Set(['criteria', 'done', 'decisions', 'blockers']);
const TASK_REQUEST_KEYS = new Set(['address', 'brief', 'goal', 'criteria', 'depends_on', 'status', 'next_step', 'links', 'attempt', 'claim']);
const CHECKPOINT_REQUEST_KEYS = new Set(['area', 'goal', 'done', 'decisions', 'blockers', 'verification', 'next_step', 'links', 'attempt', 'claim']);

const TEXT_SCHEMA = { type: 'string', minLength: 1, maxLength: TEXT_LIMIT };
const ITEM_SCHEMA = { type: 'string', minLength: 1, maxLength: ITEM_LIMIT };
const LIST_SCHEMA = { type: 'array', maxItems: LIST_LIMIT, items: ITEM_SCHEMA };
const ID_LIST_SCHEMA = { type: 'array', maxItems: LIST_LIMIT, items: { type: 'string', minLength: 40, maxLength: 40 } };
const TASK_SCHEMA = {
  type: 'object', required: [], additional: false,
  fields: {
    goal: TEXT_SCHEMA, criteria: LIST_SCHEMA, depends_on: ID_LIST_SCHEMA,
    status: { type: 'string', oneOf: TASK_STATUSES }, next_step: TEXT_SCHEMA,
  },
};
const CHECKPOINT_SCHEMA = {
  type: 'object', required: [], additional: false,
  fields: {
    goal: TEXT_SCHEMA, done: LIST_SCHEMA, decisions: LIST_SCHEMA, blockers: LIST_SCHEMA,
    verification: TEXT_SCHEMA, next_step: TEXT_SCHEMA,
  },
};
const SPECS = Object.freeze({
  task: Object.freeze({ kind: 'task', label: 'task', start: TASK_START, end: TASK_END, keys: TASK_KEYS, schema: TASK_SCHEMA }),
  checkpoint: Object.freeze({ kind: 'checkpoint', label: 'checkpoint', start: CHECKPOINT_START, end: CHECKPOINT_END, keys: CHECKPOINT_KEYS, schema: CHECKPOINT_SCHEMA }),
});

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}
function fail(code, message, cause) {
  throw new TaskMemoryError(code, message, cause);
}
function containsMarker(value) {
  return MARKERS.some((marker) => value.includes(marker));
}
function normalizeText(value, name) {
  if (typeof value !== 'string') fail('invalid_request', `request.${name} must be a string`);
  if (value.includes('\u0000')) fail('invalid_request', `request.${name} must not contain NUL characters`);
  const text = value.trim();
  if (text.length > TEXT_LIMIT) fail('invalid_request', `request.${name} must be at most ${TEXT_LIMIT} characters`);
  if (containsMarker(text)) fail('invalid_request', `request.${name} must not contain task memory marker text`);
  return text === '' ? null : text;
}
function normalizeTextList(value, name) {
  if (!Array.isArray(value)) fail('invalid_request', `request.${name} must be an array of strings`);
  if (value.length > LIST_LIMIT) fail('invalid_request', `request.${name} must contain at most ${LIST_LIMIT} entries`);
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') fail('invalid_request', `request.${name} must be an array of strings`);
    if (item.includes('\u0000')) fail('invalid_request', `request.${name} entries must not contain NUL characters`);
    const text = item.trim();
    if (text === '') fail('invalid_request', `request.${name} entries must not be empty`);
    if (text.length > ITEM_LIMIT) fail('invalid_request', `request.${name} entries must be at most ${ITEM_LIMIT} characters`);
    if (containsMarker(text)) fail('invalid_request', `request.${name} entries must not contain task memory marker text`);
    out.push(text);
  }
  return out;
}
function normalizeIdList(value, name) {
  if (!Array.isArray(value)) fail('invalid_request', `request.${name} must be an array of document ids`);
  if (value.length > LIST_LIMIT) fail('invalid_request', `request.${name} must contain at most ${LIST_LIMIT} ids`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !DOCUMENT_ID_PATTERN.test(item)) fail('invalid_request', `request.${name} must contain only stable document ids`);
    if (seen.has(item)) fail('invalid_request', `request.${name} must not contain duplicate ids`);
    seen.add(item);
    out.push(item);
  }
  return out;
}
export function normalizeAttempt(value) {
  if (value === undefined) return 'main';
  if (typeof value !== 'string' || !ATTEMPT_PATTERN.test(value.trim())) {
    fail('invalid_request', 'request.attempt must be a lowercase identifier (letters, digits, ".", "_", "-")');
  }
  return value.trim();
}
// Present only when given; ownership itself is judged by recovery/claim.js.
function claimPart(request) {
  if (!hasOwn(request, 'claim')) return {};
  if (typeof request.claim !== 'string' || request.claim === '') fail('invalid_request', 'request.claim must be a claim token');
  return { claim: request.claim };
}
function normalizeField(key, value) {
  if (key === 'status') {
    if (typeof value !== 'string' || !TASK_STATUSES.includes(value.trim())) fail('invalid_request', `request.status must be one of: ${TASK_STATUSES.join(', ')}`);
    return value.trim();
  }
  if (key === 'depends_on') return normalizeIdList(value, key);
  if (LIST_FIELDS.has(key)) return normalizeTextList(value, key);
  return normalizeText(value, key);
}
function normalizePatchFields(keys, request) {
  const fields = {};
  for (const key of keys) {
    if (hasOwn(request, key)) fields[key] = normalizeField(key, request[key]);
  }
  return fields;
}
function assertRequestObject(request, allowed, subject) {
  if (!isPlain(request)) fail('invalid_request', `${subject} request must be a plain object`);
  for (const key of Object.keys(request)) {
    if (!allowed.has(key)) fail('invalid_request', `request.${key} is not supported`);
  }
}

export function normalizeTaskAddress(address) {
  if (typeof address !== 'string' || address.length === 0) fail('invalid_request', 'request.address is required for task update');
  try { validateAreaAddresses([address]); } catch (cause) { fail('invalid_request', 'request.address must be a valid agent address', cause); }
  return address;
}
export function normalizeTaskRequest(request) {
  assertRequestObject(request, TASK_REQUEST_KEYS, 'task update');
  const address = normalizeTaskAddress(request.address);
  if (typeof request.brief !== 'string' || !BRIEF_PATTERN.test(request.brief)) fail('invalid_request', 'request.brief must be a task brief filename ending with .md');
  const key = request.brief.slice(0, -3);
  if (!KEY_PATTERN.test(key)) fail('invalid_request', 'request.brief must map to a lowercase portable key');
  const fields = normalizePatchFields(TASK_KEYS, request);
  const links = hasOwn(request, 'links') ? normalizeIdList(request.links, 'links') : undefined;
  const attempt = normalizeAttempt(request.attempt);
  if (Object.keys(fields).length === 0 && links === undefined) fail('invalid_request', 'task update requires at least one field or links');
  return { address, brief: request.brief, key, fields, links, attempt, ...claimPart(request) };
}

export function normalizeCheckpointRequest(request) {
  assertRequestObject(request, CHECKPOINT_REQUEST_KEYS, 'checkpoint save');
  let area;
  if (hasOwn(request, 'area')) {
    if (typeof request.area !== 'string' || request.area.length === 0) fail('invalid_request', 'request.area must be a valid area address');
    try { validateAreaAddresses([request.area]); } catch (cause) { fail('invalid_request', 'request.area must be a valid area address', cause); }
    area = request.area;
  }
  const fields = normalizePatchFields(CHECKPOINT_KEYS, request);
  const links = hasOwn(request, 'links') ? normalizeIdList(request.links, 'links') : undefined;
  const attempt = normalizeAttempt(request.attempt);
  if (Object.keys(fields).length === 0 && links === undefined) fail('invalid_request', 'checkpoint save requires at least one field or links');
  return { area, fields, links, attempt, ...claimPart(request) };
}

export function deterministicDocId(namespace, ...parts) {
  const digest = createHash('sha256').update([namespace, ...parts].join('\u0000'), 'utf8').digest('hex');
  return `doc-${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
}

export function assertNoSelfDependency(fields, id) {
  if (Array.isArray(fields.depends_on) && fields.depends_on.includes(id)) fail('invalid_request', 'a task must not depend on itself');
}

function specFor(kind) {
  if (kind === 'task' || kind === 'checkpoint') return SPECS[kind];
  return fail('invalid_request', `unsupported managed document kind: ${kind}`);
}
function linesOf(body) {
  const lines = [];
  let start = 0;
  while (start < body.length) {
    const newline = body.indexOf('\n', start);
    const next = newline === -1 ? body.length : newline + 1;
    const raw = body.slice(start, newline === -1 ? body.length : newline);
    lines.push({ text: raw.endsWith('\r') ? raw.slice(0, -1) : raw, start, next });
    start = next;
  }
  return lines;
}
function closesFence(fence, text) {
  const trimmed = text.replace(/^[ \t]{0,3}/, '');
  const run = fence.char.repeat(fence.length);
  if (!trimmed.startsWith(run)) return false;
  return [...trimmed.slice(fence.length)].every((char) => char === fence.char || char === ' ' || char === '\t');
}
function scanRegion(body, spec) {
  let fence = null;
  let startLine = null;
  let endLine = null;
  let inside = false;
  for (const line of linesOf(body)) {
    if (inside) {
      if (line.text === spec.start) fail('ambiguous_markup', `${spec.label} record has a nested start marker`);
      if (line.text === spec.end) { endLine = line; inside = false; }
      continue;
    }
    if (fence !== null) {
      if (line.text === spec.start || line.text === spec.end) fail('ambiguous_markup', `${spec.label} marker appears inside a fenced code block`);
      if (closesFence(fence, line.text)) fence = null;
      continue;
    }
    if (line.text === spec.start) {
      if (startLine !== null) fail('ambiguous_markup', `${spec.label} record has more than one start marker`);
      startLine = line;
      inside = true;
      continue;
    }
    if (line.text === spec.end) fail('ambiguous_markup', `${spec.label} record has an end marker without a start marker`);
    const opened = FENCE_OPEN.exec(line.text);
    if (opened !== null && (opened[1][0] === '`' ? !opened[2].includes('`') : true)) fence = { char: opened[1][0], length: opened[1].length };
  }
  if (inside) fail('ambiguous_markup', `${spec.label} record start marker has no end marker`);
  if (startLine === null) return null;
  return { start: startLine.start, end: endLine.next, content: body.slice(startLine.next, endLine.start) };
}
function orderFields(value, keys) {
  const ordered = {};
  for (const key of keys) {
    if (hasOwn(value, key)) ordered[key] = Array.isArray(value[key]) ? [...value[key]] : value[key];
  }
  return ordered;
}
function parseRegionFields(region, spec) {
  const source = region.content.replaceAll('\r\n', '\n');
  let value;
  try {
    value = parseKtav(source, { strict: true, schema: spec.schema });
  } catch (error) {
    fail('invalid_markup', `${spec.label} record is not valid Ktav: ${error.message}`, error);
  }
  if (spec.kind === 'task' && Array.isArray(value.depends_on) && !value.depends_on.every((id) => DOCUMENT_ID_PATTERN.test(id))) {
    fail('invalid_markup', 'task record depends_on must contain stable document ids');
  }
  return orderFields(value, spec.keys);
}
function sameFields(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}
function mergedFields(existing, patch, keys) {
  const next = orderFields(existing, keys);
  for (const key of keys) {
    if (!hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null || (Array.isArray(value) && value.length === 0)) delete next[key];
    else next[key] = Array.isArray(value) ? [...value] : value;
  }
  return orderFields(next, keys);
}
function renderRegion(fields, spec, eol) {
  const content = serializeKtav(orderFields(fields, spec.keys)).replaceAll('\n', eol);
  return `${spec.start}${eol}${content}${spec.end}${eol}`;
}

export function applyManagedRegion(body, kind, patch) {
  if (typeof body !== 'string') fail('invalid_request', 'document body must be a string');
  const spec = specFor(kind);
  const region = scanRegion(body, spec);
  const existing = region === null ? {} : parseRegionFields(region, spec);
  const next = mergedFields(existing, patch, spec.keys);
  if (region !== null && sameFields(existing, next)) return { fields: next, body };
  if (Object.keys(next).length === 0) {
    return { fields: next, body: region === null ? body : body.slice(0, region.start) + body.slice(region.end) };
  }
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const rendered = renderRegion(next, spec, eol);
  const nextBody = region === null ? rendered + body : body.slice(0, region.start) + rendered + body.slice(region.end);
  return { fields: next, body: nextBody };
}
