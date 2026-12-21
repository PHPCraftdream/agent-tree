// Schema-2 result projection for the owner-only `index sync` / `index rebuild`
// commands. Mirrors the narrowing discipline of result-projections.js without
// importing it (the circular path via state.js stays one-way): only the
// validated action/status, safe area addresses, allowlisted change rows,
// sha256 revision strings, and the previous store's public status/reason pass.
// Document/profile contents, private paths and internal error prose never
// enter the envelope.
import { unsafeSegmentReason, ROOT_RESERVED_META_NAMES } from '../state.js';

const DOC_ID = /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REVISION = /^[0-9a-f]{64}$/;
const REASON = /^[a-z0-9_]{1,64}$/;
const PREVIOUS_STATUS = ['ok', 'missing', 'corrupt', 'incompatible', 'unsafe'];

function safeRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return false;
  if (value.includes('\\') || value.startsWith('/') || /^[a-z]:/i.test(value)) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return !value.split('/').includes('..');
}

function validSafeAddress(value) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('/') || value.endsWith('/')) return false;
  const segments = value.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..'
    || segment.includes('\\') || /[\u0000-\u001f\u007f]/.test(segment))) return false;
  if (segments.some((segment) => unsafeSegmentReason(segment) !== null)) return false;
  if (segments.includes('_meta')) return false;
  return !ROOT_RESERVED_META_NAMES.has(segments[0]);
}

function docId(value) {
  return typeof value === 'string' && DOC_ID.test(value) ? value : null;
}

function changeRow(row) {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined;
  const kind = row.kind;
  if (kind === 'renamed') {
    if (!safeRelativePath(row.from) || !safeRelativePath(row.to) || docId(row.id) === null
      || typeof row.contentChanged !== 'boolean') return undefined;
    return { kind, from: row.from, to: row.to, id: row.id, contentChanged: row.contentChanged };
  }
  if (kind === 'copied') {
    if (!safeRelativePath(row.from) || !safeRelativePath(row.path) || docId(row.id) === null) return undefined;
    return { kind, from: row.from, path: row.path, id: row.id };
  }
  if (kind === 'added' || kind === 'deleted') {
    if (!safeRelativePath(row.path) || (row.id !== null && docId(row.id) === null)) return undefined;
    return { kind, path: row.path, id: row.id };
  }
  if (kind === 'changed') {
    if (!safeRelativePath(row.path) || (row.id !== null && docId(row.id) === null)
      || !(row.previousId === null || docId(row.previousId) !== null)) return undefined;
    return { kind, path: row.path, id: row.id, previousId: row.previousId };
  }
  return undefined;
}

export function projectIndexResult(result) {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) return undefined;
  if (result.action !== 'sync' && result.action !== 'rebuild') return undefined;
  if (result.status !== 'published') return undefined;
  const projected = { action: result.action, status: 'published' };
  if (Array.isArray(result.areas)) projected.areas = result.areas.filter(validSafeAddress);
  if (result.action === 'sync') {
    projected.changes = (Array.isArray(result.changes) ? result.changes : [])
      .map(changeRow).filter((row) => row !== undefined);
  }
  if (typeof result.revision === 'string' && REVISION.test(result.revision)) projected.revision = result.revision;
  if (typeof result.snapshot_revision === 'string' && REVISION.test(result.snapshot_revision)) projected.snapshot_revision = result.snapshot_revision;
  const previous = result.previous;
  if (typeof previous === 'object' && previous !== null && !Array.isArray(previous)
    && PREVIOUS_STATUS.includes(previous.status)) {
    const reason = previous.reason === null || (typeof previous.reason === 'string' && REASON.test(previous.reason))
      ? previous.reason : null;
    projected.previous = { status: previous.status, reason };
  }
  return projected;
}
