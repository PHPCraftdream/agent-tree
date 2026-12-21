// portable-memory-integrity/projections.js — pure schema-2 allowlist
// projections for the integrity check/doctor/repair results. No imports and no
// filesystem access: every field is re-validated against the shared contract
// (finding codes, doc ids, safe relative paths, portable owner labels, source
// paths), so an unexpected or malformed row is dropped rather than echoed.
// Only allowlisted fields ever pass; unknown or extra fields never do.
const DOC_ID = /^doc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const REASON_PATTERN = /^[a-z0-9_]{1,64}$/;
const SOURCE_PATTERN = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const OWNER_FORBIDDEN = /[\s\\:*?"'<>|()~{},\[\]]/;
const DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const LINK_CODES = ['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by'];
const INVALID_REASONS = ['invalid_metadata', 'unterminated_metadata'];
const SNAPSHOT_STATUSES = ['ok', 'missing', 'corrupt', 'incompatible', 'unsafe'];
const CHANGE_KINDS = ['added', 'deleted', 'changed', 'renamed', 'copied'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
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

function projectFinding(row) {
  if (!isPlainObject(row)) return null;
  const severity = row.severity;
  if (severity !== 'error' && severity !== 'warn') return null;
  const code = row.code;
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

function projectFindings(rows) {
  return (Array.isArray(rows) ? rows : []).map(projectFinding).filter((row) => row !== null);
}

function projectChange(row) {
  if (!isPlainObject(row)) return null;
  const kind = row.kind;
  if (!CHANGE_KINDS.includes(kind)) return null;
  if (kind === 'renamed') {
    if (safeRelativePath(row.from) && safeRelativePath(row.to) && docId(row.id)
      && typeof row.contentChanged === 'boolean') {
      return { kind, from: row.from, to: row.to, id: row.id, contentChanged: row.contentChanged };
    }
    return null;
  }
  if (kind === 'copied') {
    if (safeRelativePath(row.from) && safeRelativePath(row.path) && docId(row.id)) {
      return { kind, from: row.from, path: row.path, id: row.id };
    }
    return null;
  }
  if (kind === 'changed') {
    if (safeRelativePath(row.path) && (row.id === null || docId(row.id))
      && (row.previousId === null || docId(row.previousId))) {
      return { kind, path: row.path, id: row.id, previousId: row.previousId };
    }
    return null;
  }
  if (safeRelativePath(row.path) && (row.id === null || docId(row.id))) {
    return { kind, path: row.path, id: row.id };
  }
  return null;
}

function projectChanges(rows) {
  return (Array.isArray(rows) ? rows : []).map(projectChange).filter((row) => row !== null);
}

function projectSnapshotInfo(snapshot) {
  if (!isPlainObject(snapshot)) return null;
  if (!SNAPSHOT_STATUSES.includes(snapshot.status)) return null;
  const reason = snapshot.reason;
  return {
    status: snapshot.status,
    reason: typeof reason === 'string' && REASON_PATTERN.test(reason) ? reason : null,
  };
}

function optionalSnapshot(out, result) {
  const projected = projectSnapshotInfo(result?.snapshot);
  if (projected !== null) out.snapshot = projected;
}

function optionalCounts(out, result, names) {
  for (const name of names) {
    if (nonNegativeInteger(result?.[name])) out[name] = result[name];
  }
}

export function projectIntegrityResult(kind, result) {
  if (!isPlainObject(result)) return undefined;
  if (kind === 'check') {
    if (typeof result.ok !== 'boolean') return undefined;
    const out = { ok: result.ok };
    optionalSnapshot(out, result);
    optionalCounts(out, result, ['area_count', 'document_count', 'error_count', 'warning_count']);
    out.findings = projectFindings(result.findings);
    return out;
  }
  if (kind === 'doctor') {
    if (typeof result.ok !== 'boolean') return undefined;
    const out = { ok: result.ok };
    if (result.status === 'ok' || result.status === 'issues') out.status = result.status;
    optionalSnapshot(out, result);
    optionalCounts(out, result, ['area_count', 'document_count', 'error_count', 'warning_count']);
    if (typeof result.repair_needed === 'boolean') out.repair_needed = result.repair_needed;
    return out;
  }
  if (kind !== 'repair') return undefined;
  if (result.action === 'preview') {
    if (result.status !== 'repair' && result.status !== 'none') return undefined;
    const out = { action: 'preview', status: result.status };
    if (typeof result.plan_id === 'string' && HEX64.test(result.plan_id)) out.plan_id = result.plan_id;
    optionalSnapshot(out, result);
    out.changes = projectChanges(result.changes);
    out.findings = projectFindings(result.findings);
    return out;
  }
  if (result.action === 'apply') {
    if (result.status !== 'repaired' && result.status !== 'unchanged') return undefined;
    const out = { action: 'apply', status: result.status };
    if (typeof result.revision === 'string' && HEX64.test(result.revision)) out.revision = result.revision;
    if (typeof result.snapshot_revision === 'string' && HEX64.test(result.snapshot_revision)) {
      out.snapshot_revision = result.snapshot_revision;
    }
    out.changes = projectChanges(result.changes);
    out.findings = projectFindings(result.findings);
    return out;
  }
  return undefined;
}
