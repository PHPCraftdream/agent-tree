// Pure, I/O-free planner for the §9 knowledge move: resolves the note
// document to move, rewrites its relative links and the incoming links of
// neighbouring documents, replans the navigation indexes and returns the
// full staged change plan with content, hashes, findings and plan digest.
// Physical publication belongs to the integrator layer.
import { buildMarkdownIndex } from '../../../../../markdown/derived-index.js';
import {
  KNOWLEDGE_MOVE_VERSION,
  KnowledgeMoveError,
  areaOfPath,
  canWriteArea,
  isDocumentId,
  knowledgeMoveDeps,
  sha256,
} from './model.js';
import { rewriteIncomingLinks, rewriteMovedDocumentLinks } from './links.js';

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareFindings(a, b) {
  return compareText(a.code, b.code)
    || compareText(a.path ?? '', b.path ?? '')
    || compareText(a.area ?? '', b.area ?? '')
    || compareText(a.operation ?? '', b.operation ?? '')
    || compareText(a.detail, b.detail);
}

export function resolveMoveTarget({ documents, areas, pathPrefix, id, sourceArea, toArea, activeOperation }) {
  if (!isDocumentId(id)) {
    throw new KnowledgeMoveError('invalid_request', 'request.id must be a document id (doc-<uuid>)');
  }
  if (typeof toArea !== 'string' || !areas.includes(toArea)) {
    throw new KnowledgeMoveError(
      'area_not_found',
      `destination area ${typeof toArea === 'string' ? toArea : 'request.to'} is not a discovered portable-memory area`,
    );
  }
  const index = buildMarkdownIndex(documents);
  const notesPrefix = `${pathPrefix}/${sourceArea}/notes/`;
  let matches = index.documents.filter((record) => record.id !== null && record.id === id);
  // An unfinished move can leave a second copy; the requested area's note stays the source.
  const unfinished = typeof activeOperation === 'string';
  if (matches.length > 1 && unfinished) {
    const own = matches.filter((record) => record.path.startsWith(notesPrefix));
    if (own.length === 1) matches = own;
  }
  // The unfinished move itself may have taken the note away from its source.
  const missing = (where) => (unfinished
    ? new KnowledgeMoveError('interrupted_operation', 'an unfinished knowledge move exists; resume or roll it back first')
    : new KnowledgeMoveError('target_not_found', `no knowledge document with this id exists in ${where}`));
  if (matches.length === 0) throw missing('the discovered areas');
  if (matches.length > 1) {
    throw new KnowledgeMoveError('ambiguous_target', 'this document id is declared by more than one path');
  }
  const record = matches[0];
  const recordArea = areaOfPath(record.path, pathPrefix, areas);
  if (record.status === 'metadata' && record.kind === 'note' && recordArea !== null
    && recordArea !== sourceArea && !record.path.startsWith(`${pathPrefix}/${sourceArea}/`)) {
    throw missing('the source area');
  }
  if (
    record.status !== 'metadata' || record.kind !== 'note'
    || !record.path.startsWith(notesPrefix) || record.path.length <= notesPrefix.length
  ) {
    throw new KnowledgeMoveError('invalid_target', 'only a note document stored under the area notes directory can be moved');
  }
  if (areaOfPath(record.path, pathPrefix, areas) !== sourceArea) {
    throw new KnowledgeMoveError('forbidden', 'the source document is outside the authorized area');
  }
  const relativePath = record.path.slice(notesPrefix.length);
  const toPath = `${pathPrefix}/${toArea}/notes/${relativePath}`;
  if (areaOfPath(toPath, pathPrefix, areas) !== toArea) {
    throw new KnowledgeMoveError('forbidden', 'the destination path is outside the destination area');
  }
  return {
    index,
    from: { area: sourceArea, path: record.path, revision: record.contentHash },
    to: { area: toArea, path: toPath },
    toPath,
    relativePath,
  };
}

// The returned planId is the sha256 digest of the canonical JSON encoding of
// the plan inputs; changes and findings are reduced to stable tuples so the
// digest stays independent of key order and extra caller fields.
export function computeMovePlanDigest({ pathPrefix, areas, actor, id, from, to, snapshotRevision, changes, findings }) {
  return sha256(JSON.stringify({
    version: KNOWLEDGE_MOVE_VERSION,
    operation: 'move',
    pathPrefix,
    areas: [...areas].sort(compareText),
    actor: actor ?? null,
    id,
    from: { area: from.area, path: from.path, revision: from.revision },
    to: { area: to.area, path: to.path },
    snapshot: snapshotRevision ?? null,
    changes: changes.map((change) => [
      change.path, change.action, change.role, change.expectedRevision ?? null, change.contentHash ?? null,
    ]),
    findings: findings.map((finding) => [
      finding.code, finding.severity, finding.path ?? '', finding.area ?? '', finding.operation ?? '', finding.detail,
    ]),
  }));
}

export function planKnowledgeMove({
  documents, areas, pathPrefix, context, sourceArea, toArea,
  id, snapshotRevision, navFiles, activeOperation, destinationPresent,
}) {
  const { index, from, to } = resolveMoveTarget({
    documents, areas, pathPrefix, id, sourceArea, toArea, activeOperation,
  });
  const findings = [];
  const actor = context.agent ?? null;
  if (to.path === from.path) {
    findings.push({
      code: 'same_area',
      severity: 'info',
      area: to.area,
      path: from.path,
      detail: 'the destination area is the current area; nothing to move',
    });
    return {
      version: KNOWLEDGE_MOVE_VERSION,
      operation: 'move',
      id,
      planId: computeMovePlanDigest({ pathPrefix, areas, actor, id, from, to, snapshotRevision, changes: [], findings }),
      changed: false,
      pathPrefix,
      areas: [...areas],
      actor,
      from,
      to,
      snapshotRevision: snapshotRevision ?? null,
      findings,
      changes: [],
    };
  }
  const sourceContent = documents.find((entry) => entry.path === from.path).content;
  if (!canWriteArea(context, to.area)) {
    findings.push({
      code: 'destination_forbidden',
      severity: 'error',
      area: to.area,
      detail: `caller is not authorized to write the destination area ${to.area}`,
    });
  }
  if (destinationPresent === true || index.documents.some((record) => record.path === to.path)) {
    findings.push({
      code: 'destination_conflict',
      severity: 'error',
      path: to.path,
      area: to.area,
      detail: 'the destination path is already occupied',
    });
  }
  if (typeof activeOperation === 'string') {
    findings.push({
      code: 'operation_in_progress',
      severity: 'error',
      operation: activeOperation,
      detail: 'an unfinished knowledge move exists; resume or roll it back first',
    });
  }
  const moved = rewriteMovedDocumentLinks(sourceContent, from.path, to.path);
  for (const item of moved.unsupported) {
    findings.push({
      code: 'link_destination_unsupported',
      severity: 'error',
      path: from.path,
      area: from.area,
      detail: `link destination cannot be recomputed: ${item.reason}`,
    });
  }
  const destChange = {
    path: to.path,
    area: to.area,
    action: 'create',
    role: 'document',
    expectedRevision: null,
    content: moved.content,
    contentHash: sha256(moved.content),
    original: null,
  };
  // Neither end of the move is a neighbour; an occupied destination is already a blocker.
  const neighbours = documents.filter((entry) => entry.path !== from.path && entry.path !== to.path);
  const linkChanges = [];
  for (const entry of neighbours) {
    const record = index.documents.find((candidate) => candidate.path === entry.path);
    if (record.status === 'invalid') continue;
    const rewritten = rewriteIncomingLinks(entry.content, entry.path, from.path, to.path);
    if (!rewritten.changed) continue;
    const docArea = areaOfPath(entry.path, pathPrefix, areas);
    if (docArea === null) continue;
    if (!canWriteArea(context, docArea)) {
      findings.push({
        code: 'incoming_link_forbidden',
        severity: 'error',
        path: entry.path,
        area: docArea,
        detail: `caller is not authorized to edit the incoming link in area ${docArea}`,
      });
      continue;
    }
    linkChanges.push({
      path: entry.path,
      area: docArea,
      action: 'update',
      role: 'link',
      expectedRevision: record.contentHash,
      content: rewritten.content,
      contentHash: sha256(rewritten.content),
      original: entry.content,
    });
  }
  linkChanges.sort((a, b) => compareText(a.path, b.path));
  const linkContentByPath = new Map(linkChanges.map((change) => [change.path, change.content]));
  const postDocuments = neighbours.map((entry) => (
    { path: entry.path, content: linkContentByPath.get(entry.path) ?? entry.content }));
  postDocuments.push({ path: to.path, content: moved.content });
  const navChanges = [];
  for (const navFile of navFiles) {
    const areaDocs = postDocuments.filter((entry) => areaOfPath(entry.path, pathPrefix, areas) === navFile.area);
    if (navFile.content === null && areaDocs.length === 0) continue;
    const plannerDocuments = navFile.content === null
      ? areaDocs
      : [...areaDocs, { path: navFile.path, content: navFile.content }];
    const navPlan = knowledgeMoveDeps.planKnowledgeNavigation(
      plannerDocuments,
      { owner: context.owner },
      { path: navFile.path, expectedRevision: navFile.content === null ? null : navFile.hash },
    );
    if (navPlan.changes.length === 0) continue;
    const change = navPlan.changes[0];
    navChanges.push({
      path: navFile.path,
      area: navFile.area,
      action: change.action,
      role: 'navigation',
      expectedRevision: change.expectedRevision,
      content: change.content,
      contentHash: change.contentHash,
      original: navFile.content,
    });
  }
  navChanges.sort((a, b) => compareText(a.path, b.path));
  const deleteChange = {
    path: from.path,
    area: from.area,
    action: 'delete',
    role: 'document',
    expectedRevision: from.revision,
    content: null,
    contentHash: null,
    original: sourceContent,
  };
  const changes = [destChange, ...linkChanges, ...navChanges, deleteChange];
  findings.sort(compareFindings);
  return {
    version: KNOWLEDGE_MOVE_VERSION,
    operation: 'move',
    id,
    planId: computeMovePlanDigest({ pathPrefix, areas, actor, id, from, to, snapshotRevision, changes, findings }),
    changed: changes.length > 0,
    pathPrefix,
    areas: [...areas],
    actor,
    from,
    to,
    snapshotRevision: snapshotRevision ?? null,
    findings,
    changes,
  };
}

export function planStatus(plan) {
  if (plan.findings.some((finding) => finding.severity === 'error')) return 'blocked';
  if (plan.changed) return 'ready';
  return 'unchanged';
}
