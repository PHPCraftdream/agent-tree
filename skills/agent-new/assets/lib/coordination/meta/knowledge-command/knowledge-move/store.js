// Private run-state store for the §9 knowledge move: plan records and the
// append-only journal live under `<agentsRoot>/_meta/knowledge-moves/<id>/`,
// a gitignored service directory. All filesystem effects go through
// `knowledgeMoveDeps` so tests can stub them.
import { join } from 'node:path';
import { NAVIGATION_END_MARKER, NAVIGATION_START_MARKER } from '../../knowledge-write/navigation.js';
import { KnowledgePublicationError } from '../../knowledge-write/publication.js';
import { rewriteIncomingLinks, rewriteMovedDocumentLinks } from './links.js';
import {
  KNOWLEDGE_MOVE_VERSION,
  KnowledgeMoveError,
  OPERATION_ID_PATTERN,
  PLAN_ID_PATTERN,
  areaOfPath,
  isDocumentId,
  isPlainObject,
  knowledgeMoveDeps,
  pathInsideArea,
  segmentsForPath,
  sha256,
} from './model.js';
import { computeMovePlanDigest } from './plan.js';

const MOVES_DIR = ['_meta', 'knowledge-moves'];
const PLAN_FILE = 'plan.json';
const JOURNAL_FILE = 'journal.jsonl';
const ROW_STATUSES = ['intent', 'done', 'failed'];
const ROW_KEYS = new Set(['step', 'status', 'path', 'role', 'area', 'note', 'revision', 'omitted']);
const PLAN_KEYS = new Set([
  'version', 'operation_id', 'plan_id', 'id', 'path_prefix', 'areas', 'actor', 'from', 'to',
  'snapshot_revision', 'findings', 'changes',
]);
const CHANGE_KEYS = new Set([
  'path', 'area', 'action', 'role', 'expected_revision', 'content_hash', 'content', 'original',
]);
const FINDING_KEYS = new Set(['code', 'severity', 'detail', 'path', 'area', 'operation']);
const FINDING_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export function readJournal(root, operationId) {
  const stored = knowledgeMoveDeps.readTextFile(root, [...MOVES_DIR, operationId, JOURNAL_FILE], 'knowledge move journal');
  if (stored === null) return [];
  const rows = [];
  for (const line of stored.content.split('\n')) {
    if (line === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw new KnowledgeMoveError('state_invalid', 'knowledge move journal is invalid');
    }
    if (!isPlainObject(row) || typeof row.step !== 'string' || row.step.length === 0
      || !ROW_STATUSES.includes(row.status)) {
      throw new KnowledgeMoveError('state_invalid', 'knowledge move journal is invalid');
    }
    for (const key of Object.keys(row)) {
      if (!ROW_KEYS.has(key)) throw new KnowledgeMoveError('state_invalid', 'knowledge move journal is invalid');
    }
    for (const key of ['path', 'role', 'area', 'note', 'revision']) {
      if (row[key] !== undefined && typeof row[key] !== 'string') {
        throw new KnowledgeMoveError('state_invalid', 'knowledge move journal is invalid');
      }
    }
    if (row.omitted !== undefined && !(Array.isArray(row.omitted) && row.omitted.every((path) => typeof path === 'string'))) {
      throw new KnowledgeMoveError('state_invalid', 'knowledge move journal is invalid');
    }
    rows.push(row);
  }
  return rows;
}

export function appendJournal(root, operationId, row) {
  try {
    const segments = [...MOVES_DIR, operationId, JOURNAL_FILE];
    const existing = knowledgeMoveDeps.readTextFile(root, segments, 'knowledge move journal');
    const next = `${existing === null ? '' : existing.content}${JSON.stringify(row)}\n`;
    knowledgeMoveDeps.publishTextFile(root, segments, next, {
      expectedRevision: existing === null ? null : existing.hash,
      createParent: false,
      what: 'knowledge move journal',
    });
  } catch (error) {
    throw new KnowledgeMoveError('state_conflict', 'knowledge move journal could not be updated', error);
  }
}

export function writePlan(root, operationId, record) {
  knowledgeMoveDeps.ensureSafeDirectories(root, [...MOVES_DIR, operationId], 'knowledge move state');
  knowledgeMoveDeps.publishTextFile(root, [...MOVES_DIR, operationId, PLAN_FILE], `${JSON.stringify(record)}\n`, {
    expectedRevision: null,
    createParent: false,
    what: 'knowledge move plan',
  });
}

function invalid() {
  throw new KnowledgeMoveError('state_invalid', 'knowledge move plan is invalid');
}

function isPlainPrefix(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\\') || CONTROL_PATTERN.test(value)) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function hasExactKeys(value, keys) {
  const actual = new Set(Object.keys(value));
  if (actual.size !== keys.length) return false;
  return keys.every((key) => actual.has(key));
}

function validateFinding(finding, areas) {
  if (!isPlainObject(finding)) invalid();
  for (const key of Object.keys(finding)) {
    if (!FINDING_KEYS.has(key)) invalid();
  }
  if (typeof finding.code !== 'string' || !FINDING_CODE_PATTERN.test(finding.code)) invalid();
  if (!['error', 'warn', 'info'].includes(finding.severity)) invalid();
  if (typeof finding.detail !== 'string' || finding.detail.length < 1 || finding.detail.length > 300
    || CONTROL_PATTERN.test(finding.detail)) invalid();
  if (finding.path !== undefined) {
    if (typeof finding.path !== 'string' || finding.path.length === 0 || finding.path.includes('\\')
      || CONTROL_PATTERN.test(finding.path)) invalid();
    if (finding.path.split('/').some((segment) => segment === '..')) invalid();
  }
  if (finding.area !== undefined && (typeof finding.area !== 'string' || !areas.includes(finding.area))) invalid();
  if (finding.operation !== undefined && typeof finding.operation !== 'string') invalid();
}

function validateChange(change, record) {
  if (!isPlainObject(change) || !hasExactKeys(change, [...CHANGE_KEYS])) invalid();
  if (!['create', 'update', 'delete'].includes(change.action)) invalid();
  if (!record.areas.includes(change.area)) invalid();
  if (!pathInsideArea(change.path, record.path_prefix, change.area)) invalid();
  if (change.action === 'create') {
    if ((change.role !== 'document' && change.role !== 'navigation')
      || change.expected_revision !== null || change.original !== null
      || typeof change.content !== 'string' || change.content_hash !== sha256(change.content)) invalid();
    return;
  }
  if (change.action === 'update') {
    if ((change.role !== 'link' && change.role !== 'navigation')
      || typeof change.expected_revision !== 'string' || !PLAN_ID_PATTERN.test(change.expected_revision)
      || typeof change.original !== 'string' || sha256(change.original) !== change.expected_revision
      || typeof change.content !== 'string' || change.content_hash !== sha256(change.content)) invalid();
    return;
  }
  if (change.role !== 'document' || typeof change.expected_revision !== 'string'
    || !PLAN_ID_PATTERN.test(change.expected_revision) || typeof change.original !== 'string'
    || sha256(change.original) !== change.expected_revision || change.content !== null
    || change.content_hash !== null) invalid();
}

export function validatePlanRecord(value) {
  if (!isPlainObject(value)) invalid();
  if (!hasExactKeys(value, [...PLAN_KEYS])) invalid();
  if (value.version !== KNOWLEDGE_MOVE_VERSION) invalid();
  if (typeof value.operation_id !== 'string' || !OPERATION_ID_PATTERN.test(value.operation_id)) invalid();
  if (typeof value.plan_id !== 'string' || !PLAN_ID_PATTERN.test(value.plan_id)) invalid();
  if (!isDocumentId(value.id)) invalid();
  if (!isPlainPrefix(value.path_prefix)) invalid();
  if (!Array.isArray(value.areas) || value.areas.length === 0 || !value.areas.every((area) => typeof area === 'string')) invalid();
  try {
    knowledgeMoveDeps.validateAreaAddresses(value.areas);
  } catch {
    invalid();
  }
  if (value.actor !== null && (typeof value.actor !== 'string' || value.actor.length === 0)) invalid();
  const from = value.from;
  if (!isPlainObject(from) || !hasExactKeys(from, ['area', 'path', 'revision'])) invalid();
  if (!value.areas.includes(from.area)) invalid();
  if (!pathInsideArea(from.path, value.path_prefix, from.area)) invalid();
  if (typeof from.revision !== 'string' || !PLAN_ID_PATTERN.test(from.revision)) invalid();
  const to = value.to;
  if (!isPlainObject(to) || !hasExactKeys(to, ['area', 'path'])) invalid();
  if (!value.areas.includes(to.area)) invalid();
  if (!pathInsideArea(to.path, value.path_prefix, to.area)) invalid();
  if (value.snapshot_revision !== null
    && (typeof value.snapshot_revision !== 'string' || !PLAN_ID_PATTERN.test(value.snapshot_revision))) invalid();
  if (!Array.isArray(value.findings)) invalid();
  for (const finding of value.findings) validateFinding(finding, value.areas);
  if (!Array.isArray(value.changes)) invalid();
  for (const change of value.changes) validateChange(change, value);
  const planId = computeMovePlanDigest({
    pathPrefix: value.path_prefix,
    areas: value.areas,
    actor: value.actor,
    id: value.id,
    from: { area: from.area, path: from.path, revision: from.revision },
    to: { area: to.area, path: to.path },
    snapshotRevision: value.snapshot_revision,
    changes: value.changes.map((change) => ({
      path: change.path,
      action: change.action,
      role: change.role,
      expectedRevision: change.expected_revision,
      contentHash: change.content_hash,
    })),
    findings: value.findings,
  });
  if (planId !== value.plan_id) invalid();
  return value;
}

// charter.md in a sub-directory of notes/ marks another specialist's cell.
export function insideNestedCell(root, pathPrefix, area, path) {
  const segments = segmentsForPath(path, pathPrefix);
  for (let end = area.split('/').length + 2; end < segments.length; end += 1) {
    const marker = [...segments.slice(0, end), 'charter.md'];
    if (knowledgeMoveDeps.readTextFile(root, marker, 'nested cell marker') !== null) return true;
  }
  return false;
}

function targetsChanged() {
  throw new KnowledgeMoveError('state_conflict', 'knowledge move targets no longer match the tree; refusing to continue');
}

const hasNavigationMarker = (content) => content.includes(NAVIGATION_START_MARKER)
  || content.includes(NAVIGATION_END_MARKER);

// The authored text before and after the single managed navigation block.
function splitNavigation(content) {
  const starts = content.split(NAVIGATION_START_MARKER);
  const ends = content.split(NAVIGATION_END_MARKER);
  if (starts.length !== 2 || ends.length !== 2 || starts[0].length > ends[0].length) invalid();
  return [starts[0], ends[1]];
}

function keepsAuthoredText(original, content) {
  const [before, after] = splitNavigation(content);
  const base = original ?? '';
  // Without a block yet, the planner appends one, adding a line break if needed.
  if (!hasNavigationMarker(base)) {
    return [base, `${base}\n`, `${base}\r\n`].includes(before) && (after === '\n' || after === '\r\n');
  }
  const [head, tail] = splitNavigation(base);
  return before === head && after === tail;
}

// Note and link contents must be what links.js derives from the stored
// originals; navigation may differ only inside its managed block.
function assertPlanContents(record) {
  const { from, to, changes } = record;
  const source = changes.find((change) => change.action === 'delete').original;
  const matches = (change) => {
    if (change.role === 'navigation') return keepsAuthoredText(change.original, change.content);
    if (change.action === 'delete') return true;
    const derived = change.action === 'create'
      ? rewriteMovedDocumentLinks(source, from.path, to.path)
      : rewriteIncomingLinks(change.original, change.path, from.path, to.path);
    return change.content === derived.content;
  };
  try {
    if (!changes.every(matches)) invalid();
  } catch {
    invalid(); // includes an original that cannot be parsed
  }
}

// A digest-valid record is still untrusted: bound every writable path by the
// move's own shape and by the tree as it is now, then re-derive the contents.
export function assertPlanTargets(root, pathPrefix, record) {
  const { from, to, changes } = record;
  const notes = `${pathPrefix}/${from.area}/notes/`;
  if (from.area === to.area || !from.path.startsWith(notes) || !from.path.endsWith('.md')
    || to.path !== `${pathPrefix}/${to.area}/notes/${from.path.slice(notes.length)}`) invalid();
  const seen = new Set();
  const documentActions = [];
  for (const change of changes) {
    const { area, path, role, action } = change;
    if (seen.has(path.toLowerCase())) invalid();
    seen.add(path.toLowerCase());
    if (role === 'document') {
      const end = action === 'create' ? to : from;
      if (path !== end.path || area !== end.area) invalid();
      if (action === 'delete' && change.expected_revision !== from.revision) invalid();
      documentActions.push(action);
    } else if (role === 'navigation') {
      if ((area !== from.area && area !== to.area) || path !== `${pathPrefix}/${area}/index.md`) invalid();
    } else if (path === from.path || path === to.path) invalid();
  }
  if (documentActions.sort().join() !== 'create,delete') invalid();
  const areas = knowledgeMoveDeps.discoverAllowedAreas(root);
  const documents = new Set(knowledgeMoveDeps.collectMarkdownDocuments(root, areas, { pathPrefix })
    .map((entry) => entry.path));
  for (const change of changes) {
    if (areaOfPath(change.path, pathPrefix, areas) !== change.area) targetsChanged();
    if (change.role === 'link' && !documents.has(change.path)) targetsChanged();
  }
  // One end of the note must still be a portable document; both share the sub-path.
  if (!documents.has(from.path) && !documents.has(to.path)) targetsChanged();
  for (const end of [from, to]) {
    if (insideNestedCell(root, pathPrefix, end.area, end.path)) targetsChanged();
  }
  assertPlanContents(record);
}

export function readOperation(root, operationId, pathPrefix) {
  const stored = knowledgeMoveDeps.readTextFile(root, [...MOVES_DIR, operationId, PLAN_FILE], 'knowledge move plan');
  if (stored === null) throw new KnowledgeMoveError('unknown_operation', 'no knowledge move operation exists for this operation id');
  let parsed;
  try {
    parsed = JSON.parse(stored.content);
  } catch {
    throw new KnowledgeMoveError('state_invalid', 'knowledge move plan is invalid');
  }
  const record = validatePlanRecord(parsed);
  if (record.operation_id !== operationId || record.path_prefix !== pathPrefix) invalid();
  const rows = readJournal(root, operationId);
  return { record, rows };
}

function hasRow(rows, step, status) {
  return rows.some((row) => row.step === step && row.status === status);
}

export function findActiveOperation(root) {
  const dir = join(root, ...MOVES_DIR);
  let entry;
  try {
    entry = knowledgeMoveDeps.requireDirectory(dir, 'knowledge move state');
  } catch {
    throw new KnowledgeMoveError('unsafe_path', 'knowledge move state path is unsafe');
  }
  if (entry === null) return null;
  let names;
  try {
    names = knowledgeMoveDeps.readdirSync(dir);
  } catch {
    throw new KnowledgeMoveError('state_invalid', 'knowledge move state could not be read');
  }
  const sorted = [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of sorted) {
    if (!OPERATION_ID_PATTERN.test(name)) continue;
    const rows = readJournal(root, name);
    if (!hasRow(rows, 'complete', 'done') && !hasRow(rows, 'rolled_back', 'done')) return name;
  }
  return null;
}

export function removeTextFile(root, segments, expectedRevision, what) {
  const stored = knowledgeMoveDeps.readTextFile(root, segments, what);
  if (stored === null) {
    if (expectedRevision === null) return;
    throw new KnowledgePublicationError('stale_write', `${what} was changed by another writer; refresh expectedRevision and retry`);
  }
  if (stored.hash !== expectedRevision) {
    throw new KnowledgePublicationError('stale_write', `${what} was changed by another writer; refresh expectedRevision and retry`);
  }
  const current = knowledgeMoveDeps.readTextFile(root, segments, what);
  if (current === null || current.hash !== expectedRevision) {
    throw new KnowledgePublicationError('stale_write', `${what} was changed before removal; refresh expectedRevision and retry`);
  }
  try {
    knowledgeMoveDeps.unlinkSync(join(root, ...segments));
  } catch (error) {
    throw new KnowledgePublicationError('publication_failed', `could not remove ${what}`, error);
  }
}
