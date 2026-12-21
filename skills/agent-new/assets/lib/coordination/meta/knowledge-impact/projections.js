// knowledge-impact/projections.js — pure schema-2 allowlist projection of the
// `knowledge impact` result. No filesystem, clock or network access: every
// field is re-validated against the shared contract (finding codes, doc ids,
// safe relative paths, portable owner labels, source paths, safe area
// addresses), so an unexpected or malformed row is dropped rather than
// echoed. Only allowlisted fields ever pass; unknown or extra fields
// (integrity, version, content, base, secrets) never do. Missing or
// non-array lists project to empty arrays.
import { unsafeSegmentReason, ROOT_RESERVED_META_NAMES } from '../../../foundation/state.js';

const DOC_ID = /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const SOURCE_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const OWNER_FORBIDDEN = /[\s\\:*?"'<>|()~{},\[\]]/;
const DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const KINDS = ['charter', 'note', 'decision', 'task', 'checkpoint'];
const CHANGE_KINDS = ['added', 'deleted', 'modified', 'renamed', 'copied'];
const LINK_CODES = ['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by'];
const INVALID_REASONS = ['invalid_metadata', 'unterminated_metadata'];
const AT_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const REVISION_PATTERN = /^git-[0-9a-f]{7,40}$/;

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

function safePathList(value) {
  return Array.isArray(value) && value.every((path) => safeRelativePath(path));
}

function docId(value) {
  return typeof value === 'string' && DOC_ID.test(value);
}

function safeOwner(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) return false;
  if (CONTROL_PATTERN.test(value) || OWNER_FORBIDDEN.test(value)) return false;
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
    if (segment.endsWith('.') || DEVICE_PATTERN.test(segment)) return false;
  }
  return true;
}

function safeSource(value) {
  return safeRelativePath(value) && value.length <= 256 && SOURCE_PATTERN.test(value);
}

// Safe area address: mirrors index-projections validSafeAddress via
// unsafeSegmentReason, with `_meta` and root-level service names excluded.
function safeAddress(value) {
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

function projectVerified(value) {
  if (!isPlainObject(value)) return null;
  if (typeof value.at !== 'string' || !AT_PATTERN.test(value.at)) return null;
  if (typeof value.revision !== 'string' || !REVISION_PATTERN.test(value.revision)) return null;
  if (!safeOwner(value.by)) return null;
  return { at: value.at, revision: value.revision, by: value.by };
}

function projectFinding(row) {
  if (!isPlainObject(row)) return null;
  const severity = row.severity;
  if (severity !== 'error' && severity !== 'warn') return null;
  const code = row.code;
  if (code === 'possibly_stale') {
    if (safeRelativePath(row.path) && safeOwner(row.owner)) {
      return { code, severity, path: row.path, owner: row.owner };
    }
    return null;
  }
  if (code === 'duplicate_id') {
    if (safePathList(row.paths) && row.paths.length > 1 && docId(row.id)) {
      return { code, severity, id: row.id, paths: row.paths };
    }
    return null;
  }
  if (code === 'path_case_conflict') {
    if (safePathList(row.paths) && row.paths.length > 1) {
      return { code, severity, paths: row.paths };
    }
    return null;
  }
  if (code === 'invalid_document') {
    if (safeRelativePath(row.path) && INVALID_REASONS.includes(row.reason)) {
      return { code, severity, path: row.path, reason: row.reason };
    }
    return null;
  }
  if (LINK_CODES.includes(code)) {
    if (safeRelativePath(row.path) && docId(row.target)) {
      return { code, severity, path: row.path, target: row.target };
    }
    return null;
  }
  if (code === 'unknown_owner') {
    if (safeRelativePath(row.path) && safeOwner(row.owner)) {
      return { code, severity, path: row.path, owner: row.owner };
    }
    return null;
  }
  if (code === 'missing_source') {
    if (safeRelativePath(row.path) && safeSource(row.source)) {
      return { code, severity, path: row.path, source: row.source };
    }
    return null;
  }
  if (code === 'index_mismatch') return { code, severity };
  return null;
}

function projectDocument(row) {
  if (!isPlainObject(row)) return null;
  if (!safeRelativePath(row.path) || !docId(row.id) || !safeOwner(row.owner)) return null;
  if (!KINDS.includes(row.kind) || typeof row.ambiguous !== 'boolean') return null;
  if (!Array.isArray(row.matchedSources) || !row.matchedSources.every((source) => safeSource(source))) return null;
  return {
    path: row.path, id: row.id, owner: row.owner, kind: row.kind,
    ambiguous: row.ambiguous, verified: projectVerified(row.verified),
    matchedSources: row.matchedSources,
  };
}

function projectChange(row) {
  if (!isPlainObject(row)) return null;
  const kind = row.kind;
  if (!CHANGE_KINDS.includes(kind) || !safeRelativePath(row.path)) return null;
  if (kind === 'renamed' || kind === 'copied') {
    if (!safeRelativePath(row.from) || row.from === row.path) return null;
  } else if (row.from !== null) {
    return null;
  }
  if (!Array.isArray(row.documents) || !row.documents.every((path) => safeRelativePath(path))) return null;
  if (!Array.isArray(row.owners) || !row.owners.every((owner) => safeOwner(owner))) return null;
  return { kind, path: row.path, from: row.from, documents: row.documents, owners: row.owners };
}

function projectedList(rows, project) {
  return (Array.isArray(rows) ? rows : []).map(project).filter((row) => row !== null);
}

export function projectKnowledgeImpactResult(result) {
  if (!isPlainObject(result) || typeof result.ok !== 'boolean') return undefined;
  return {
    ok: result.ok,
    findings: projectedList(result.findings, projectFinding),
    documents: projectedList(result.documents, projectDocument),
    owners: (Array.isArray(result.owners) ? result.owners : []).filter((owner) => safeOwner(owner)),
    changes: projectedList(result.changes, projectChange),
    unlinkedPaths: (Array.isArray(result.unlinkedPaths) ? result.unlinkedPaths : []).filter((path) => safeRelativePath(path)),
    areas: (Array.isArray(result.areas) ? result.areas : []).filter((area) => safeAddress(area)),
    ownerlessAreas: (Array.isArray(result.ownerlessAreas) ? result.ownerlessAreas : []).filter((area) => safeAddress(area)),
  };
}
