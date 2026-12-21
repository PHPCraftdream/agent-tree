// Derived Markdown index: pure full rebuild and diff-based sync over supplied relative paths and contents.
import { createHash } from 'node:crypto';
import { DOCUMENT_ID_PATTERN, parseMarkdownDocument } from './index.js';

export const MARKDOWN_INDEX_VERSION = 1;

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const ENCODED_HOME_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]--Users-[A-Za-z]/;
const RESERVED_DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;

export class MarkdownIndexError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MarkdownIndexError';
    this.code = code;
  }
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function addTo(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

function sortedIndex(map) {
  const out = {};
  for (const key of [...map.keys()].sort(compareText)) {
    Object.defineProperty(out, key, {
      value: [...map.get(key)].sort(compareText),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function isPortableDocumentPath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (CONTROL_PATTERN.test(path) || path.includes('\\') || path.includes(':') || path.startsWith('/') || path.endsWith('/') || path.includes('//') || ENCODED_HOME_PATTERN.test(path)) return false;
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
    if (segment.endsWith('.') || segment.endsWith(' ')) return false;
    if (RESERVED_DEVICE_PATTERN.test(segment)) return false;
  }
  return true;
}

function validatePath(path, position) {
  if (typeof path !== 'string') {
    throw new MarkdownIndexError('invalid_path', `documents[${position}].path must be a string`);
  }
  if (!isPortableDocumentPath(path)) {
    throw new MarkdownIndexError('invalid_path', `documents[${position}].path must be a portable relative POSIX path`);
  }
  return path;
}

function normalizeDocuments(documents) {
  if (!Array.isArray(documents)) {
    throw new MarkdownIndexError('invalid_documents', 'documents must be an array');
  }
  const entries = [];
  const seen = new Set();
  for (const [position, entry] of documents.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new MarkdownIndexError('invalid_documents', `documents[${position}] must be an object`);
    }
    const path = validatePath(entry.path, position);
    if (typeof entry.content !== 'string') {
      throw new MarkdownIndexError('invalid_documents', `documents[${position}].content must be a string`);
    }
    if (seen.has(path)) {
      throw new MarkdownIndexError('duplicate_path', `documents contain duplicate path ${path}`);
    }
    seen.add(path);
    entries.push({ path, content: entry.content });
  }
  entries.sort((left, right) => compareText(left.path, right.path));
  return entries;
}

function contentFingerprint(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function emptyRecord(path, status, contentHash) {
  return {
    path,
    status,
    ambiguous: false,
    id: null,
    key: null,
    owner: null,
    kind: null,
    links: [],
    sources: [],
    superseded_by: null,
    verified: null,
    contentHash,
  };
}

function parseRecord(entry) {
  const contentHash = contentFingerprint(entry.content);
  try {
    const parsed = parseMarkdownDocument(entry.content);
    if (parsed.legacy) {
      return { record: emptyRecord(entry.path, 'legacy', contentHash), finding: null };
    }
    const metadata = parsed.metadata;
    return {
      record: {
        path: entry.path,
        status: 'metadata',
        ambiguous: false,
        id: metadata.id,
        key: metadata.key,
        owner: metadata.owner,
        kind: metadata.kind,
        links: [...metadata.links],
        sources: [...metadata.sources],
        superseded_by: metadata.superseded_by,
        verified: metadata.verified,
        contentHash,
      },
      finding: null,
    };
  } catch (error) {
    return {
      record: emptyRecord(entry.path, 'invalid', contentHash),
      finding: { code: 'invalid_document', path: entry.path, reason: error.code },
    };
  }
}

function findingKey(finding) {
  return [finding.code, finding.path ?? '', finding.target ?? '', finding.id ?? ''].join('\u0000');
}

function buildSnapshot(entries) {
  const records = [];
  const findings = [];
  for (const entry of entries) {
    const parsed = parseRecord(entry);
    records.push(parsed.record);
    if (parsed.finding !== null) findings.push(parsed.finding);
  }

  const idPaths = new Map();
  for (const record of records) {
    if (record.id !== null) addTo(idPaths, record.id, record.path);
  }
  for (const record of records) {
    if (record.id !== null && idPaths.get(record.id).size > 1) record.ambiguous = true;
  }
  for (const [id, paths] of idPaths) {
    if (paths.size > 1) findings.push({ code: 'duplicate_id', id, paths: [...paths].sort(compareText) });
  }

  const owners = new Map();
  const sources = new Map();
  const backlinks = new Map();
  for (const record of records) {
    if (record.status !== 'metadata') continue;
    addTo(owners, record.owner, record.path);
    for (const source of record.sources) addTo(sources, source, record.path);
  }

  for (const record of records) {
    if (record.status !== 'metadata') continue;
    for (const target of [...new Set(record.links)].sort(compareText)) {
      const targets = idPaths.get(target);
      if (targets === undefined) {
        findings.push({ code: 'stale_link', path: record.path, target });
      } else if (targets.size > 1) {
        findings.push({ code: 'ambiguous_link', path: record.path, target });
      } else {
        addTo(backlinks, target, record.path);
      }
    }
    if (record.superseded_by !== null) {
      const targets = idPaths.get(record.superseded_by);
      if (targets === undefined) {
        findings.push({ code: 'stale_superseded_by', path: record.path, target: record.superseded_by });
      } else if (targets.size > 1) {
        findings.push({ code: 'ambiguous_superseded_by', path: record.path, target: record.superseded_by });
      }
    }
  }

  findings.sort((left, right) => compareText(findingKey(left), findingKey(right)));

  return {
    version: MARKDOWN_INDEX_VERSION,
    documents: records,
    ids: sortedIndex(idPaths),
    owners: sortedIndex(owners),
    sources: sortedIndex(sources),
    backlinks: sortedIndex(backlinks),
    findings,
  };
}

function assertPreviousIndex(previous) {
  if (previous === null || typeof previous !== 'object' || Array.isArray(previous)
    || previous.version !== MARKDOWN_INDEX_VERSION || !Array.isArray(previous.documents)) {
    throw new MarkdownIndexError('invalid_index', 'previous index is not a compatible snapshot');
  }
  const seen = new Set();
  for (const document of previous.documents) {
    if (document === null || typeof document !== 'object' || Array.isArray(document)) {
      throw new MarkdownIndexError('invalid_index', 'previous index contains an invalid document record');
    }
    const validId = document.id === null || (typeof document.id === 'string' && DOCUMENT_ID_PATTERN.test(document.id));
    if (
      !isPortableDocumentPath(document.path)
      || seen.has(document.path)
      || typeof document.contentHash !== 'string'
      || !CONTENT_HASH_PATTERN.test(document.contentHash)
      || !validId
    ) {
      throw new MarkdownIndexError('invalid_index', 'previous index contains an invalid document record');
    }
    seen.add(document.path);
  }
}

function changePath(change) {
  return change.kind === 'renamed' ? change.to : change.path;
}

function changeKey(change) {
  return `${changePath(change)}\u0000${change.kind}\u0000${change.id ?? ''}`;
}

function compareChanges(left, right) {
  return compareText(changeKey(left), changeKey(right));
}

function diffDocuments(previousDocuments, currentDocuments) {
  const before = new Map();
  for (const document of previousDocuments) before.set(document.path, document);
  const current = new Map();
  for (const document of currentDocuments) current.set(document.path, document);
  const oldIdPaths = new Map();
  for (const document of previousDocuments) {
    if (document.id !== null) addTo(oldIdPaths, document.id, document.path);
  }
  const newIdPaths = new Map();
  for (const document of currentDocuments) {
    if (document.id !== null) addTo(newIdPaths, document.id, document.path);
  }

  const changes = [];
  for (const document of currentDocuments) {
    const previous = before.get(document.path);
    if (previous === undefined) continue;
    if (previous.contentHash !== document.contentHash) {
      changes.push({
        kind: 'changed',
        path: document.path,
        id: document.id,
        previousId: previous.id,
      });
    }
  }

  const oldOnly = previousDocuments.filter((document) => !current.has(document.path));
  const newOnly = currentDocuments.filter((document) => !before.has(document.path));
  const handledOld = new Set();
  const handledNew = new Set();
  for (const document of newOnly) {
    if (document.id === null) continue;
    const oldPaths = oldIdPaths.get(document.id);
    if (oldPaths === undefined || oldPaths.size !== 1) continue;
    const [oldPath] = oldPaths;
    const retained = current.get(oldPath);
    if (retained !== undefined && retained.id === document.id) {
      changes.push({ kind: 'copied', from: oldPath, path: document.path, id: document.id });
      handledNew.add(document.path);
      continue;
    }
    if (retained === undefined && newIdPaths.get(document.id).size === 1) {
      const previous = before.get(oldPath);
      changes.push({
        kind: 'renamed',
        from: oldPath,
        to: document.path,
        id: document.id,
        contentChanged: previous.contentHash !== document.contentHash,
      });
      handledOld.add(oldPath);
      handledNew.add(document.path);
    }
  }
  for (const document of oldOnly) {
    if (!handledOld.has(document.path)) {
      changes.push({ kind: 'deleted', path: document.path, id: document.id });
    }
  }
  for (const document of newOnly) {
    if (!handledNew.has(document.path)) {
      changes.push({ kind: 'added', path: document.path, id: document.id });
    }
  }
  changes.sort(compareChanges);
  return changes;
}

export function buildMarkdownIndex(documents) {
  return buildSnapshot(normalizeDocuments(documents));
}

export function syncMarkdownIndex(previousIndex, documents) {
  assertPreviousIndex(previousIndex);
  const entries = normalizeDocuments(documents);
  const index = buildSnapshot(entries);
  return { index, changes: diffDocuments(previousIndex.documents, index.documents) };
}
