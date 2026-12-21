// Markdown integrity checks: pure independent verification over the derived Markdown index.
import { isDeepStrictEqual } from 'node:util';
import { buildMarkdownIndex } from './derived-index.js';

export class MarkdownIntegrityError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MarkdownIntegrityError';
    this.code = code;
  }
}

const CONTRACT_FIELDS = ['version', 'documents', 'ids', 'owners', 'sources', 'backlinks', 'findings'];
const RECORD_FIELDS = ['path', 'status', 'ambiguous', 'id', 'key', 'owner', 'kind', 'links', 'sources', 'superseded_by', 'verified', 'contentHash'];

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function knownSet(value, name) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new MarkdownIntegrityError('invalid_options', `options.${name} must be an array of non-empty strings`);
  }
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      throw new MarkdownIntegrityError('invalid_options', `options.${name} must be an array of non-empty strings`);
    }
  }
  return new Set(value);
}

function pathCaseConflicts(paths) {
  const groups = new Map();
  for (const path of paths) {
    const key = path.toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(path);
  }
  const conflicts = [];
  for (const group of groups.values()) {
    if (group.length > 1) conflicts.push([...group].sort(compareText));
  }
  conflicts.sort((left, right) => compareText(left.join('\u0000'), right.join('\u0000')));
  return conflicts;
}

function unknownOwnerFindings(records, owners) {
  const findings = [];
  if (owners === null) return findings;
  for (const record of records) {
    if (record.status !== 'metadata') continue;
    if (!owners.has(record.owner)) {
      findings.push({ code: 'unknown_owner', severity: 'error', path: record.path, owner: record.owner });
    }
  }
  return findings;
}

function missingSourceFindings(records, sources) {
  const findings = [];
  if (sources === null) return findings;
  for (const record of records) {
    if (record.status !== 'metadata') continue;
    for (const source of [...new Set(record.sources)].sort(compareText)) {
      if (!sources.has(source)) {
        findings.push({ code: 'missing_source', severity: 'warn', path: record.path, source });
      }
    }
  }
  return findings;
}

function projectDocument(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return record;
  const projected = {};
  for (const field of RECORD_FIELDS) projected[field] = record[field];
  return projected;
}

function documentPath(record) {
  return record !== null && typeof record === 'object' && !Array.isArray(record) && typeof record.path === 'string'
    ? record.path
    : '';
}

function projectSnapshot(snapshot) {
  const projected = {};
  for (const field of CONTRACT_FIELDS) {
    projected[field] = field === 'documents' && Array.isArray(snapshot.documents)
      ? snapshot.documents.map(projectDocument).sort((left, right) => compareText(documentPath(left), documentPath(right)))
      : snapshot[field];
  }
  return projected;
}

function snapshotMatches(snapshot, rebuilt) {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  return isDeepStrictEqual(projectSnapshot(snapshot), rebuilt);
}

function indexMismatchFindings(snapshot, rebuilt) {
  if (snapshot === null || snapshotMatches(snapshot, rebuilt)) return [];
  return [{ code: 'index_mismatch', severity: 'error' }];
}

function coreFindings(rebuilt) {
  return rebuilt.findings.map((finding) => ({ ...finding, severity: 'error' }));
}

function findingKey(finding) {
  return [
    finding.code,
    finding.path ?? '',
    finding.target ?? '',
    finding.id ?? '',
    finding.owner ?? '',
    finding.source ?? '',
    finding.reason ?? '',
    Array.isArray(finding.paths) ? finding.paths.join('\u0000') : '',
  ].join('\u0000');
}

function compareFindings(left, right) {
  return compareText(findingKey(left), findingKey(right));
}

export function checkMarkdownIntegrity(documents, options = {}) {
  if (options === null) {
    options = {};
  } else if (typeof options !== 'object' || Array.isArray(options)) {
    throw new MarkdownIntegrityError('invalid_options', 'options must be an object');
  }
  const owners = knownSet(options.owners, 'owners');
  const sources = knownSet(options.sources, 'sources');
  const snapshot = options.snapshot === undefined || options.snapshot === null ? null : options.snapshot;
  const rebuilt = buildMarkdownIndex(documents);
  const findings = [
    ...coreFindings(rebuilt),
    ...pathCaseConflicts(rebuilt.documents.map((record) => record.path))
      .map((paths) => ({ code: 'path_case_conflict', severity: 'error', paths })),
    ...unknownOwnerFindings(rebuilt.documents, owners),
    ...missingSourceFindings(rebuilt.documents, sources),
    ...indexMismatchFindings(snapshot, rebuilt),
  ];
  findings.sort(compareFindings);
  return { ok: findings.every((finding) => finding.severity !== 'error'), findings };
}
