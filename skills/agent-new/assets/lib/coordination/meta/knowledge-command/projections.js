// knowledge-command/projections.js — pure schema-2 allowlist projection of a
// knowledge publication result (§8, #91). No filesystem, clock or network:
// every field is re-validated locally against the shared bounds (versions,
// statuses, doc ids, safe relative paths, safe area addresses, safe error
// codes), so an unexpected or malformed stage collapses to null/undefined and
// unknown fields are never copied. Missing or non-array lists project to
// empty arrays; invalid revision strings collapse to null.
import { unsafeSegmentReason, ROOT_RESERVED_META_NAMES } from '../../../foundation/state.js';

const DOC_ID = /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REVISION = /^[0-9a-f]{64}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;
const OPERATIONS = ['save', 'link', 'archive', 'decision'];
const STATUSES = ['published', 'unchanged', 'partial'];
const DOC_ACTIONS = ['create', 'update', 'none'];
const INDEX_STATUSES = ['synced', 'unchanged', 'failed'];
const GIT_STATUSES = ['not_needed', 'skipped', 'deferred', 'committed', 'conflict', 'failed'];
const GIT_POLICIES = ['current', 'task', 'off'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return false;
  if (value.includes('\\') || value.startsWith('/') || /^[a-z]:/i.test(value)) return false;
  if (CONTROL_PATTERN.test(value)) return false;
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..'
      || segment.endsWith('.') || segment.endsWith(' ') || DEVICE_PATTERN.test(segment)) return false;
  }
  return true;
}

function docId(value) {
  return typeof value === 'string' && DOC_ID.test(value);
}

function revisionOrNull(value) {
  return typeof value === 'string' && REVISION.test(value) ? value : null;
}

function safeError(value) {
  if (!isPlainObject(value)) return null;
  const { code, message } = value;
  if (typeof code !== 'string' || !ERROR_CODE.test(code)) return null;
  if (typeof message !== 'string' || message.length === 0 || message.length > 300) return null;
  if (CONTROL_PATTERN.test(message)) return null;
  return { code, message };
}

// Safe area address: rejects empty/./.. segments, backslashes, control
// characters, `_meta`, root-level service names and leading/trailing slashes.
function safeArea(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
    if (segment.includes('\\') || CONTROL_PATTERN.test(segment)) return false;
    if (unsafeSegmentReason(segment) !== null) return false;
    if (segment === '_meta') return false;
  }
  if (ROOT_RESERVED_META_NAMES.has(value.split('/')[0])) return false;
  return true;
}

function safeText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 300 && !CONTROL_PATTERN.test(value);
}

// Shared document/navigation stage fields: path/action/changed/published with
// a 64-hex-or-null revision. Anything off-shape returns null (stage invalid).
function projectStage(stage) {
  if (!isPlainObject(stage) || !safeRelativePath(stage.path)) return null;
  if (!DOC_ACTIONS.includes(stage.action)) return null;
  if (typeof stage.changed !== 'boolean' || typeof stage.published !== 'boolean') return null;
  return {
    path: stage.path,
    action: stage.action,
    changed: stage.changed,
    published: stage.published,
    revision: revisionOrNull(stage.revision),
  };
}

function projectChangeRow(row) {
  if (!isPlainObject(row)) return null;
  const kind = row.kind;
  if (kind === 'added' || kind === 'deleted') {
    if (!safeRelativePath(row.path) || !(row.id === null || docId(row.id))) return null;
    return { kind, path: row.path, id: row.id };
  }
  if (kind === 'changed') {
    if (!safeRelativePath(row.path)) return null;
    if (!(row.id === null || docId(row.id)) || !(row.previousId === null || docId(row.previousId))) return null;
    return { kind, path: row.path, id: row.id, previousId: row.previousId };
  }
  if (kind === 'copied') {
    if (!safeRelativePath(row.from) || !safeRelativePath(row.path) || !docId(row.id)) return null;
    return { kind, from: row.from, path: row.path, id: row.id };
  }
  if (kind === 'renamed') {
    if (!safeRelativePath(row.from) || !safeRelativePath(row.to) || !docId(row.id)) return null;
    if (typeof row.contentChanged !== 'boolean') return null;
    return { kind, from: row.from, to: row.to, id: row.id, contentChanged: row.contentChanged };
  }
  return null;
}

function projectIndex(stage) {
  if (!isPlainObject(stage) || !INDEX_STATUSES.includes(stage.status)) return null;
  return {
    status: stage.status,
    revision: revisionOrNull(stage.revision),
    snapshotRevision: revisionOrNull(stage.snapshotRevision),
    changes: (Array.isArray(stage.changes) ? stage.changes : []).map(projectChangeRow).filter((row) => row !== null),
    error: safeError(stage.error),
  };
}

function projectGit(stage) {
  if (!isPlainObject(stage) || !GIT_STATUSES.includes(stage.status)) return null;
  const policy = stage.policy;
  if (policy !== null && !GIT_POLICIES.includes(policy)) return null;
  return {
    policy,
    status: stage.status,
    reason: stage.reason === null ? null : (safeText(stage.reason) ? stage.reason : null),
    committed: (Array.isArray(stage.committed) ? stage.committed : []).filter((path) => safeRelativePath(path)),
  };
}

export function projectKnowledgePublicationResult(result) {
  if (!isPlainObject(result)) return undefined;
  if (result.version !== 1 || !OPERATIONS.includes(result.operation) || !STATUSES.includes(result.status)) return undefined;
  if (typeof result.partial !== 'boolean' || !safeArea(result.area) || !docId(result.id)) return undefined;
  const document = projectStage(result.document);
  if (document === null) return undefined;
  const navigationStage = isPlainObject(result.navigation) ? projectStage(result.navigation) : null;
  if (navigationStage === null) return undefined;
  const navigation = { ...navigationStage, error: safeError(result.navigation.error) };
  const index = projectIndex(result.index);
  if (index === null) return undefined;
  const git = projectGit(result.git);
  if (git === null) return undefined;
  return {
    version: 1,
    operation: result.operation,
    status: result.status,
    partial: result.partial,
    area: result.area,
    id: result.id,
    document,
    navigation,
    index,
    git,
  };
}
