// Pure, I/O-free preparation of knowledge document changes for knowledge save,
// knowledge link, knowledge archive and decision record (§8, #86). The module
// only plans document content changes over the accepted Markdown metadata,
// Ktav and derived-index contracts; physical writes, CLI, permissions, path
// substitution and index updates belong to the integrator (#66).
import { createHash } from 'node:crypto';
import { buildMarkdownIndex } from '../../../../markdown/derived-index.js';
import {
  DOCUMENT_ID_PATTERN, MARKDOWN_FORMAT, assignMarkdownId, createMarkdownDocument,
  parseMarkdownDocument, updateMarkdownMetadata, validateMarkdownMetadata,
} from '../../../../markdown/index.js';

export const KNOWLEDGE_WRITE_PLAN_VERSION = 1;

const REVISION_PATTERN = /^[0-9a-f]{64}$/;
const CONTEXT_PROBE_ID = 'doc-00000000-0000-4000-8000-000000000000';
const UPDATE_FIELDS = ['key', 'kind', 'links', 'sources', 'superseded_by', 'verified'];
const SAVE_REQUEST_KEYS = new Set([
  'id', 'path', 'expectedRevision', 'key', 'kind', 'body', 'links', 'sources',
  'superseded_by', 'verified',
]);
const LINK_REQUEST_KEYS = new Set(['source', 'target', 'expectedRevision']);
const ARCHIVE_REQUEST_KEYS = new Set(['id', 'superseded_by', 'expectedRevision']);
const DECISION_REQUEST_KEYS = new Set([
  'id', 'path', 'key', 'body', 'links', 'sources', 'superseded_by', 'verified',
]);

export class KnowledgeWriteError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'KnowledgeWriteError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function normalizeContext(context) {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) {
    throw new KnowledgeWriteError('invalid_context', 'context must be a plain object with a trusted owner');
  }
  try {
    validateMarkdownMetadata({
      format: MARKDOWN_FORMAT,
      id: CONTEXT_PROBE_ID,
      key: 'context',
      owner: context.owner,
      kind: 'note',
      links: [],
      sources: [],
      superseded_by: null,
      verified: null,
    });
  } catch (cause) {
    throw new KnowledgeWriteError('invalid_context', 'context.owner must be a portable owner address or label', cause);
  }
  return { owner: context.owner };
}

function assertRequest(request, allowedKeys) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new KnowledgeWriteError('invalid_request', 'request must be a plain object');
  }
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) {
      throw new KnowledgeWriteError('invalid_request', `request.${key} is not supported`);
    }
  }
  return request;
}

function assertDocumentId(value, field) {
  if (typeof value !== 'string' || !DOCUMENT_ID_PATTERN.test(value)) {
    throw new KnowledgeWriteError('invalid_request', `request.${field} must be a stable document id`);
  }
  return value;
}

function normalizeExpectedRevision(request) {
  const value = request.expectedRevision;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !REVISION_PATTERN.test(value)) {
    throw new KnowledgeWriteError('invalid_request', 'request.expectedRevision must be a lowercase SHA-256 hex digest or null');
  }
  return value;
}

function assertPath(path) {
  buildMarkdownIndex([{ path, content: '' }]);
  return path;
}

function validateAuthorBody(body) {
  if (typeof body !== 'string') {
    throw new KnowledgeWriteError('invalid_request', 'request.body must be a string');
  }
  let parsed;
  try {
    parsed = parseMarkdownDocument(body);
  } catch (cause) {
    throw new KnowledgeWriteError('metadata_in_body', 'author body must not start with a metadata block', cause);
  }
  if (!parsed.legacy) {
    throw new KnowledgeWriteError('metadata_in_body', 'author body must not start with a metadata block');
  }
  return body;
}

function requireAuthorBody(request) {
  if (!hasOwn(request, 'body')) {
    throw new KnowledgeWriteError('invalid_request', 'request.body is required to create a document');
  }
  return validateAuthorBody(request.body);
}

function sameValue(left, right) {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index]);
  }
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return leftKeys.length === rightKeys.length
      && leftKeys.every((key) => hasOwn(right, key) && left[key] === right[key]);
  }
  return false;
}

function metadataUpdates(metadata, request) {
  const updates = {};
  for (const field of UPDATE_FIELDS) {
    if (hasOwn(request, field) && !sameValue(metadata[field], request[field])) {
      updates[field] = request[field];
    }
  }
  return updates;
}

function replaceBody(documentText, previousBody, nextBody) {
  const prefix = documentText.slice(0, documentText.length - previousBody.length);
  if (!prefix.endsWith('\n')) {
    const eol = documentText.includes('\r\n') ? '\r\n' : '\n';
    return prefix + eol + nextBody;
  }
  return prefix + nextBody;
}

function hashContent(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function contentByPath(documents) {
  return new Map(documents.map((entry) => [entry.path, entry.content]));
}

function findById(index, id) {
  const matches = index.documents.filter((record) => record.id === id);
  if (matches.length > 1) {
    throw new KnowledgeWriteError('ambiguous_target', `document id ${id} is declared by multiple paths`);
  }
  return matches.length === 0 ? null : matches[0];
}

function findByPath(index, path) {
  return index.documents.find((record) => record.path === path) ?? null;
}

function assertRevision(expectedRevision, record) {
  if (expectedRevision !== record.contentHash) {
    throw new KnowledgeWriteError('revision_conflict', `expected revision does not match current content of ${record.path}`);
  }
}

function assertNoSupersessionCycle(index, sourceId, replacementId) {
  const seen = new Set();
  let current = replacementId;
  while (current !== null) {
    if (current === sourceId || seen.has(current)) {
      throw new KnowledgeWriteError('supersession_cycle', `archiving ${sourceId} under ${replacementId} would create a supersession cycle`);
    }
    seen.add(current);
    const record = findById(index, current);
    current = record === null ? null : record.superseded_by;
  }
}

function buildPlan(operation, change) {
  const changes = change === null ? [] : [{
    path: change.path,
    action: change.action,
    id: change.id,
    content: change.content,
    expectedRevision: change.expectedRevision,
    contentHash: hashContent(change.content),
  }];
  return {
    version: KNOWLEDGE_WRITE_PLAN_VERSION,
    operation,
    changed: change !== null,
    changes,
  };
}

function createFields(context, request, kind) {
  return {
    key: request.key,
    owner: context.owner,
    kind,
    links: hasOwn(request, 'links') ? request.links : [],
    sources: hasOwn(request, 'sources') ? request.sources : [],
    superseded_by: hasOwn(request, 'superseded_by') ? request.superseded_by : null,
    verified: hasOwn(request, 'verified') ? request.verified : null,
  };
}

function createMetadata(id, fields) {
  return { format: MARKDOWN_FORMAT, id, ...fields };
}

export function planKnowledgeSave(documents, context, request) {
  const trusted = normalizeContext(context);
  assertRequest(request, SAVE_REQUEST_KEYS);
  const id = assertDocumentId(request.id, 'id');
  const expectedRevision = normalizeExpectedRevision(request);
  const index = buildMarkdownIndex(documents);
  const contents = contentByPath(documents);
  const existing = findById(index, id);
  if (request.superseded_by != null && request.superseded_by !== id && request.superseded_by !== existing?.superseded_by) {
    assertNoSupersessionCycle(index, id, request.superseded_by);
  }
  if (existing !== null) {
    if (request.path !== undefined) {
      const path = assertPath(request.path);
      if (path !== existing.path) {
        throw new KnowledgeWriteError('path_conflict', 'knowledge save cannot move a document to another path');
      }
    }
    const source = contents.get(existing.path);
    const parsed = parseMarkdownDocument(source);
    const updates = metadataUpdates(parsed.metadata, request);
    let nextBody = parsed.body;
    let bodyChanged = false;
    if (hasOwn(request, 'body')) {
      nextBody = validateAuthorBody(request.body);
      bodyChanged = nextBody !== parsed.body;
    }
    if ((bodyChanged || hasOwn(updates, 'sources')) && !hasOwn(request, 'verified') && parsed.metadata.verified !== null) {
      updates.verified = null;
    }
    let content = updateMarkdownMetadata(source, updates);
    if (bodyChanged) {
      content = replaceBody(content, parsed.body, nextBody);
    }
    if (content === source) return buildPlan('save', null);
    assertRevision(expectedRevision, existing);
    return buildPlan('save', {
      path: existing.path,
      action: 'update',
      id,
      content,
      expectedRevision: existing.contentHash,
    });
  }
  if (request.path === undefined) {
    throw new KnowledgeWriteError('invalid_request', 'request.path is required when creating a document');
  }
  const path = assertPath(request.path);
  const occupant = findByPath(index, path);
  if (occupant !== null) {
    if (occupant.status !== 'legacy') {
      throw new KnowledgeWriteError('path_conflict', `path ${path} is already occupied by another document`);
    }
    const source = contents.get(path);
    assertRevision(expectedRevision, occupant);
    const fields = createFields(trusted, request, request.kind);
    validateMarkdownMetadata(createMetadata(id, fields));
    let content = assignMarkdownId(source, fields, { id });
    if (hasOwn(request, 'body')) {
      const nextBody = validateAuthorBody(request.body);
      const assignedBody = parseMarkdownDocument(content).body;
      content = replaceBody(content, assignedBody, nextBody);
    }
    return buildPlan('save', {
      path,
      action: 'update',
      id,
      content,
      expectedRevision: occupant.contentHash,
    });
  }
  if (expectedRevision !== null) {
    throw new KnowledgeWriteError('revision_conflict', 'expectedRevision must be null when creating a document');
  }
  const body = requireAuthorBody(request);
  const metadata = createMetadata(id, createFields(trusted, request, request.kind));
  const content = createMarkdownDocument(metadata, body);
  return buildPlan('save', {
    path,
    action: 'create',
    id,
    content,
    expectedRevision: null,
  });
}

export function planKnowledgeLink(documents, context, request) {
  normalizeContext(context);
  assertRequest(request, LINK_REQUEST_KEYS);
  const sourceId = assertDocumentId(request.source, 'source');
  const targetId = assertDocumentId(request.target, 'target');
  const expectedRevision = normalizeExpectedRevision(request);
  const index = buildMarkdownIndex(documents);
  const contents = contentByPath(documents);
  const sourceRecord = findById(index, sourceId);
  if (sourceRecord === null) {
    throw new KnowledgeWriteError('target_not_found', `source document ${sourceId} was not found`);
  }
  const targetRecord = findById(index, targetId);
  if (targetRecord === null) {
    throw new KnowledgeWriteError('target_not_found', `target document ${targetId} was not found`);
  }
  if (sourceId === targetId) {
    throw new KnowledgeWriteError('self_link', 'a document cannot link to itself');
  }
  const source = contents.get(sourceRecord.path);
  const parsed = parseMarkdownDocument(source);
  if (parsed.metadata.links.includes(targetId)) return buildPlan('link', null);
  assertRevision(expectedRevision, sourceRecord);
  const content = updateMarkdownMetadata(source, {
    links: [...parsed.metadata.links, targetId],
  });
  return buildPlan('link', {
    path: sourceRecord.path,
    action: 'update',
    id: sourceId,
    content,
    expectedRevision: sourceRecord.contentHash,
  });
}

export function planKnowledgeArchive(documents, context, request) {
  normalizeContext(context);
  assertRequest(request, ARCHIVE_REQUEST_KEYS);
  const id = assertDocumentId(request.id, 'id');
  const replacementId = assertDocumentId(request.superseded_by, 'superseded_by');
  const expectedRevision = normalizeExpectedRevision(request);
  const index = buildMarkdownIndex(documents);
  const contents = contentByPath(documents);
  const sourceRecord = findById(index, id);
  if (sourceRecord === null) {
    throw new KnowledgeWriteError('target_not_found', `document ${id} was not found`);
  }
  const replacementRecord = findById(index, replacementId);
  if (replacementRecord === null) {
    throw new KnowledgeWriteError('target_not_found', `replacement document ${replacementId} was not found`);
  }
  const source = contents.get(sourceRecord.path);
  const parsed = parseMarkdownDocument(source);
  if (parsed.metadata.superseded_by === replacementId) return buildPlan('archive', null);
  if (id !== replacementId) assertNoSupersessionCycle(index, id, replacementId);
  assertRevision(expectedRevision, sourceRecord);
  const content = updateMarkdownMetadata(source, { superseded_by: replacementId });
  return buildPlan('archive', {
    path: sourceRecord.path,
    action: 'update',
    id,
    content,
    expectedRevision: sourceRecord.contentHash,
  });
}

export function planDecisionRecord(documents, context, request) {
  const trusted = normalizeContext(context);
  assertRequest(request, DECISION_REQUEST_KEYS);
  const id = assertDocumentId(request.id, 'id');
  if (request.path === undefined) {
    throw new KnowledgeWriteError('invalid_request', 'request.path is required for a decision record');
  }
  const path = assertPath(request.path);
  const index = buildMarkdownIndex(documents);
  const contents = contentByPath(documents);
  const body = requireAuthorBody(request);
  const metadata = createMetadata(id, createFields(trusted, request, 'decision'));
  const content = createMarkdownDocument(metadata, body);
  const existing = findById(index, id);
  if (existing !== null) {
    const existingContent = contents.get(existing.path);
    if (existing.path === path && existingContent === content) return buildPlan('decision', null);
    throw new KnowledgeWriteError('already_exists', `decision ${id} already exists with different content or path`);
  }
  const occupant = findByPath(index, path);
  if (occupant !== null) {
    throw new KnowledgeWriteError('path_conflict', `path ${path} is already occupied by another document`);
  }
  if (metadata.superseded_by !== null) assertNoSupersessionCycle(index, id, metadata.superseded_by);
  return buildPlan('decision', {
    path,
    action: 'create',
    id,
    content,
    expectedRevision: null,
  });
}
