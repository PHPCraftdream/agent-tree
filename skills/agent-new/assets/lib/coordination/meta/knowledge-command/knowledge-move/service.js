// Service orchestration for the §9 knowledge move: preview, apply, resume
// and rollback behind the shared §8 knowledge publication mutex, with
// request/context validation and error mapping to `KnowledgeMoveError`.
import { MarkdownDocumentError } from '../../../../../markdown/index.js';
import { MarkdownIndexError } from '../../../../../markdown/derived-index.js';
import { MutexTimeoutError } from '../../../../foundation/state.js';
import { KnowledgePublicationError } from '../../knowledge-write/publication.js';
import { KnowledgeWriteError } from '../../knowledge-write/write.js';
import { PortableMemoryError } from '../../portable-memory/collect.js';
import { join } from 'node:path';
import {
  KNOWLEDGE_MOVE_VERSION,
  KnowledgeMoveError,
  OPERATION_ID_PATTERN,
  PLAN_ID_PATTERN,
  assertRequestKeys,
  isDocumentId,
  isPlainObject,
  isValidArea,
  knowledgeMoveDeps,
  normalizeContext,
  normalizeOptions,
  resolveRequestArea,
  segmentsForPath,
} from './model.js';
import { planKnowledgeMove, planStatus, resolveMoveTarget } from './plan.js';
import { findActiveOperation, insideNestedCell } from './store.js';
import { applyMoveLocked, resumeMoveLocked, rollbackMoveLocked } from './lifecycle.js';

export { KNOWLEDGE_MOVE_VERSION, KnowledgeMoveError };

const PREVIEW_KEYS = new Set(['id', 'to', 'area']);
const APPLY_KEYS = new Set(['id', 'to', 'area', 'plan']);
const OPERATION_KEYS = new Set(['operation']);
const MOVE_MUTEX_LABEL = 'knowledge move';

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function wrapError(error) {
  if (error instanceof MutexTimeoutError) return new KnowledgeMoveError('publication_locked', 'knowledge move mutex timed out', error);
  if (
    error instanceof KnowledgeMoveError
    || error instanceof KnowledgePublicationError
    || error instanceof KnowledgeWriteError
    || error instanceof MarkdownDocumentError
    || error instanceof MarkdownIndexError
    || error instanceof PortableMemoryError
  ) {
    return error;
  }
  return new KnowledgeMoveError('publication_failed', 'knowledge move failed', error);
}

function requestId(request) {
  if (!isDocumentId(request.id)) throw new KnowledgeMoveError('invalid_request', 'request.id must be a document id (doc-<uuid>)');
}

function requestTo(request) {
  if (!isValidArea(request.to)) throw new KnowledgeMoveError('invalid_request', 'request.to must be a valid area address');
}

function requirePlan(request) {
  if (typeof request.plan !== 'string' || !PLAN_ID_PATTERN.test(request.plan)) {
    throw new KnowledgeMoveError('invalid_request', 'request.plan must be the 64-character lowercase hex plan id returned by knowledge move preview');
  }
}

function requireOperation(request) {
  if (typeof request.operation !== 'string' || !OPERATION_ID_PATTERN.test(request.operation)) {
    throw new KnowledgeMoveError('invalid_request', 'request.operation must be an operation id (uuid)');
  }
}

function computeMovePlan(root, pathPrefix, caller, request) {
  const sourceArea = resolveRequestArea(caller, request);
  const current = knowledgeMoveDeps.readMarkdownSnapshot(root);
  if (current.status === 'unsafe') throw new KnowledgeMoveError('unsafe_path', 'stored markdown snapshot path is unsafe; refusing to move knowledge');
  const areas = knowledgeMoveDeps.discoverAllowedAreas(root);
  if (!areas.includes(sourceArea)) throw new KnowledgeMoveError('area_not_found', `area ${sourceArea} is not a discovered portable-memory area`);
  const documents = knowledgeMoveDeps.collectMarkdownDocuments(root, areas, { pathPrefix });
  const activeOperation = findActiveOperation(root);
  const target = resolveMoveTarget({
    documents, areas, pathPrefix, id: request.id, sourceArea, toArea: request.to, activeOperation,
  });
  let destinationPresent = false;
  if (target.to.path !== target.from.path) {
    try {
      destinationPresent = knowledgeMoveDeps.readTextFile(root, segmentsForPath(target.to.path, pathPrefix), 'knowledge move destination') !== null
        || insideNestedCell(root, pathPrefix, request.to, target.to.path);
    } catch {
      destinationPresent = true;
    }
  }
  const navFiles = [];
  const navAreas = [...new Set([sourceArea, request.to])].sort(compareText);
  for (const area of navAreas) {
    const navPath = `${pathPrefix}/${area}/index.md`;
    const navFile = knowledgeMoveDeps.readTextFile(root, [...area.split('/'), 'index.md'], 'navigation index');
    navFiles.push({ area, path: navPath, content: navFile === null ? null : navFile.content, hash: navFile === null ? null : navFile.hash });
  }
  return planKnowledgeMove({
    documents,
    areas,
    pathPrefix,
    context: caller,
    sourceArea,
    toArea: request.to,
    id: request.id,
    snapshotRevision: current.revision,
    navFiles,
    activeOperation,
    destinationPresent,
  });
}

function previewResult(plan) {
  return {
    version: KNOWLEDGE_MOVE_VERSION,
    operation: 'move',
    action: 'preview',
    status: planStatus(plan),
    partial: false,
    operationId: null,
    planId: plan.planId,
    id: plan.id,
    from: { area: plan.from.area, path: plan.from.path },
    to: { area: plan.to.area, path: plan.to.path },
    changes: plan.changes.map((c) => ({ path: c.path, action: c.action, role: c.role, revision: c.contentHash })),
    findings: plan.findings.map((f) => ({ ...f })),
    index: null,
    git: null,
    error: null,
  };
}

function runWithLock(agentsRoot, normalizedOptions, caller, request, execute) {
  const prepared = knowledgeMoveDeps.prepareMarkdownCollection(agentsRoot, [], normalizedOptions);
  knowledgeMoveDeps.requireRoot(prepared.root);
  knowledgeMoveDeps.ensureSafeDirectories(prepared.root, ['_meta', 'locks'], 'knowledge move lock directory');
  try {
    return knowledgeMoveDeps.withMutexAt(
      join(prepared.root, '_meta', 'locks', '_knowledge-publication.mutex'),
      MOVE_MUTEX_LABEL,
      () => execute({ root: prepared.root, pathPrefix: prepared.pathPrefix, caller, request }),
    );
  } catch (error) {
    throw wrapError(error);
  }
}

export function previewKnowledgeMove(agentsRoot, context, request, options = {}) {
  const normalizedOptions = normalizeOptions(options);
  const caller = normalizeContext(context);
  assertRequestKeys(request, PREVIEW_KEYS);
  requestId(request);
  requestTo(request);
  const prepared = knowledgeMoveDeps.prepareMarkdownCollection(agentsRoot, [], normalizedOptions);
  knowledgeMoveDeps.requireRoot(prepared.root);
  try {
    return previewResult(computeMovePlan(prepared.root, prepared.pathPrefix, caller, request));
  } catch (error) {
    throw wrapError(error);
  }
}

export function applyKnowledgeMove(agentsRoot, context, request, options = {}) {
  const normalizedOptions = normalizeOptions(options);
  const caller = normalizeContext(context);
  assertRequestKeys(request, APPLY_KEYS);
  requestId(request);
  requestTo(request);
  requirePlan(request);
  resolveRequestArea(caller, request);
  return runWithLock(agentsRoot, normalizedOptions, caller, request, (ctx) => applyMoveLocked({
    ...ctx,
    computePlan: (planCaller, planRequest) => computeMovePlan(ctx.root, ctx.pathPrefix, planCaller, planRequest),
  }));
}

export function resumeKnowledgeMove(agentsRoot, context, request, options = {}) {
  const normalizedOptions = normalizeOptions(options);
  const caller = normalizeContext(context);
  assertRequestKeys(request, OPERATION_KEYS);
  requireOperation(request);
  return runWithLock(agentsRoot, normalizedOptions, caller, request, (ctx) => resumeMoveLocked(ctx));
}

export function rollbackKnowledgeMove(agentsRoot, context, request, options = {}) {
  const normalizedOptions = normalizeOptions(options);
  const caller = normalizeContext(context);
  assertRequestKeys(request, OPERATION_KEYS);
  requireOperation(request);
  return runWithLock(agentsRoot, normalizedOptions, caller, request, (ctx) => rollbackMoveLocked(ctx));
}

export function knowledgeMoveContext(caller) {
  if (!isPlainObject(caller)) throw new KnowledgeMoveError('invalid_context', 'caller must be a plain object with a trusted agent field');
  const agent = Object.hasOwn(caller, 'agent') ? caller.agent : undefined;
  if (agent === null) return { owner: 'owner' };
  if (typeof agent !== 'string' || agent.length === 0) {
    throw new KnowledgeMoveError('invalid_context', 'caller.agent must be a specialist area address or null');
  }
  return { owner: agent, agent };
}

export function handleKnowledgeMove(action, agentsRoot, caller, request, options = {}) {
  const context = knowledgeMoveContext(caller);
  if (action === 'preview') return previewKnowledgeMove(agentsRoot, context, request, options);
  if (action === 'apply') return applyKnowledgeMove(agentsRoot, context, request, options);
  if (action === 'resume') return resumeKnowledgeMove(agentsRoot, context, request, options);
  if (action === 'rollback') return rollbackKnowledgeMove(agentsRoot, context, request, options);
  throw new KnowledgeMoveError('invalid_request', 'unsupported knowledge move action');
}
