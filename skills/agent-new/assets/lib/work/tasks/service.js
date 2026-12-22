// Published task/checkpoint updates (§11, #93): wraps the unchanged knowledge
// publication service with the managed Markdown region and records executor/
// worktree facts only in ignored _meta state.
import { join } from 'node:path';
import { parseMarkdownDocument } from '../../../markdown/index.js';
import { buildMarkdownIndex } from '../../../markdown/derived-index.js';
import { statEntry } from '../../../markdown/snapshot-fs.js';
import { inSubtree } from '../../foundation/state.js';
import { MUTEX_TIMEOUT, beforeFirstWrite, openLockDirectory, withMutexAt } from '../../coordination/locks-core.js';
import { TaskMutexBusy } from '../tasks.js';
import {
  KnowledgePublicationError, publishKnowledgeSave,
} from '../../coordination/meta/knowledge-write/service.js';
import {
  ensureSafeDirectories, readTextFile,
} from '../../coordination/meta/knowledge-write/publication.js';
import {
  collectMarkdownDocuments, resolveRoot, validateAreaAddresses,
} from '../../coordination/meta/portable-memory/collect.js';
import { discoverAllowedAreas } from '../../coordination/meta/portable-memory/discover.js';
import {
  TaskMemoryError, applyManagedRegion, assertNoSelfDependency, deterministicDocId,
  normalizeCheckpointRequest, normalizeTaskRequest,
} from './record.js';
import { recordCheckpointAttempt, recordTaskAttempt } from './recovery/private-state.js';
import { assertAttemptOwnership } from './recovery/claim.js';

export const taskMemoryDeps = {
  publishKnowledgeSave, readTextFile, parseMarkdownDocument, withMutexAt,
  withTaskMutex: withTaskMutexAt,
  recordTaskAttempt, recordCheckpointAttempt, assertAttemptOwnership, now: () => new Date().toISOString(),
};

const CONTEXT_KEYS = new Set(['owner', 'agent', 'worktree']);
const COLLISION_PREFIX = '.task-memory-id-check';

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function withTaskMutexAt(root, address, fn) {
  const resolved = resolveRoot(root);
  const parts = ['_meta', ...address.split('/'), 'locks'];
  const mutexPath = join(resolved, ...parts, '_cell.mutex');
  return beforeFirstWrite((body) => {
    openLockDirectory(() => ensureSafeDirectories(resolved, parts, 'task lock directory'), join(resolved, ...parts));
    const entry = statEntry(mutexPath);
    if (entry !== null && (entry.isSymbolicLink() || !entry.isFile())) {
      throw new KnowledgePublicationError('unsafe_path', 'task mutex path is a symbolic link or not a regular file');
    }
    const result = taskMemoryDeps.withMutexAt(mutexPath, `${address}, task`, body, { failClosed: true });
    if (result === MUTEX_TIMEOUT) {
      throw new TaskMutexBusy(`"${address}" is busy handling another task-file operation right now — retry shortly.`);
    }
    return result;
  }, fn);
}
function normalizeTrustedContext(context) {
  if (!isPlain(context)) throw new KnowledgePublicationError('invalid_context', 'context must be a plain object with a trusted owner, agent and worktree');
  for (const key of Object.keys(context)) {
    if (!CONTEXT_KEYS.has(key)) throw new KnowledgePublicationError('invalid_context', `context.${key} is not supported`);
  }
  if (typeof context.owner !== 'string' || context.owner.length === 0) {
    throw new KnowledgePublicationError('invalid_context', 'context.owner must be a portable owner address or label');
  }
  if (!Object.prototype.hasOwnProperty.call(context, 'agent')) {
    throw new KnowledgePublicationError('invalid_context', 'context.agent must be explicitly null (tree owner) or a specialist area address');
  }
  const agent = context.agent;
  if (agent !== null) {
    if (typeof agent !== 'string') throw new KnowledgePublicationError('invalid_context', 'context.agent must be a specialist area address');
    try { validateAreaAddresses([agent]); } catch (cause) {
      throw new KnowledgePublicationError('invalid_context', 'context.agent must be a valid specialist area address', cause);
    }
    if (context.owner !== agent) throw new KnowledgePublicationError('invalid_context', 'a specialist author must equal its own area address');
  }
  if (typeof context.worktree !== 'string' || context.worktree.length === 0 || context.worktree.length > 4096 || context.worktree.includes('\u0000')) {
    throw new KnowledgePublicationError('invalid_context', 'context.worktree must be a non-empty worktree path');
  }
  return { owner: context.owner, agent, worktree: context.worktree };
}
function assertTaskAuthority(trusted, address) {
  if (trusted.agent === null) return;
  if (inSubtree(trusted.agent, address)) return;
  throw new KnowledgePublicationError('forbidden', `specialist ${trusted.agent} may update only its own node or a descendant`);
}
function resolveCheckpointArea(trusted, area) {
  if (trusted.agent !== null) {
    if (area !== undefined && area !== trusted.agent) throw new KnowledgePublicationError('forbidden', `specialist ${trusted.agent} may write only its own area`);
    return trusted.agent;
  }
  if (area === undefined) throw new KnowledgePublicationError('invalid_request', 'request.area is required for the tree owner');
  return area;
}
function knowledgeAuthor(trusted, address) {
  if (trusted.agent !== null && address === trusted.agent) return { owner: trusted.owner, agent: trusted.agent };
  return { owner: trusted.owner };
}
function assertTargetIdAvailable(root, area, id, expectedSuffix) {
  const areas = discoverAllowedAreas(root);
  if (!areas.includes(area)) {
    throw new KnowledgePublicationError('area_not_found', `area ${area} is not a discovered portable-memory area`);
  }
  const documents = collectMarkdownDocuments(root, areas, { pathPrefix: COLLISION_PREFIX });
  const index = buildMarkdownIndex(documents);
  const expectedPath = `${COLLISION_PREFIX}/${expectedSuffix}`;
  const foreign = index.documents.find((record) => record.id === id && record.path !== expectedPath);
  if (foreign !== undefined) {
    throw new TaskMemoryError('id_conflict', `document id ${id} already belongs to ${foreign.path}; refusing to use it for ${expectedPath}`);
  }
}
function expectedRepoPath(options, suffix) {
  const prefix = isPlain(options) && typeof options.pathPrefix === 'string' ? options.pathPrefix : '.agents';
  return `${prefix}/${suffix}`;
}
function assertPublishedTarget(publication, options, expectedSuffix) {
  const expected = expectedRepoPath(options, expectedSuffix);
  if (publication.document.path !== expected) {
    throw new TaskMemoryError('id_conflict', `knowledge publication resolved ${publication.document.path}, not ${expected}; refusing to record it`);
  }
}
function recordPrivate(fn) {
  try { return { status: fn() }; }
  catch { return { status: 'failed' }; }
}
function wrapResult(operation, publication, privateStatus) {
  const failed = privateStatus === 'failed';
  return {
    ...publication,
    operation,
    status: failed ? 'partial' : publication.status,
    partial: failed ? true : publication.partial === true,
    privateState: privateStatus,
  };
}
function executeTaskLocked(root, trusted, normalized, options) {
  const { address, brief, key, fields: patch, links, attempt } = normalized;
  const segments = [...address.split('/'), 'tasks', brief];
  const expectedSuffix = segments.join('/');
  const current = taskMemoryDeps.readTextFile(root, segments, 'task brief');
  if (current === null) throw new TaskMemoryError('target_not_found', `open task brief ${brief} was not found for ${address}`);
  const parsed = taskMemoryDeps.parseMarkdownDocument(current.content);
  const legacy = parsed.legacy;
  if (!legacy && parsed.metadata.kind !== 'task') {
    throw new TaskMemoryError('invalid_request', `task brief ${brief} is not a task document`);
  }
  const id = legacy ? deterministicDocId('agent-tree-task', address, key) : parsed.id;
  const baseBody = legacy
    ? (current.content.startsWith('\uFEFF') ? current.content.slice(1) : current.content)
    : parsed.body;
  const managed = applyManagedRegion(baseBody, 'task', patch);
  assertNoSelfDependency(managed.fields, id);
  assertTargetIdAvailable(root, address, id, expectedSuffix);
  const request = { area: address, id, expectedRevision: current.hash };
  if (legacy) { request.kind = 'task'; request.key = key; }
  if (links !== undefined) request.links = links;
  if (managed.body !== baseBody) request.body = managed.body;
  const publication = taskMemoryDeps.publishKnowledgeSave(root, knowledgeAuthor(trusted, address), request, options);
  assertPublishedTarget(publication, options, expectedSuffix);
  const privateResult = recordPrivate(() => taskMemoryDeps.recordTaskAttempt(root, address, {
    taskId: id, brief, attempt, executor: trusted.owner, worktree: trusted.worktree,
    changed: publication.document.changed === true, at: taskMemoryDeps.now(),
  }));
  return wrapResult('task update', publication, privateResult.status);
}
function executeCheckpointLocked(root, trusted, normalized, area, options) {
  const segments = [...area.split('/'), 'checkpoint.md'];
  const expectedSuffix = segments.join('/');
  const current = taskMemoryDeps.readTextFile(root, segments, 'checkpoint document');
  let id;
  let legacy;
  let baseBody;
  if (current === null) {
    id = deterministicDocId('agent-tree-checkpoint', area, 'checkpoint');
    legacy = true;
    baseBody = '';
  } else {
    const parsed = taskMemoryDeps.parseMarkdownDocument(current.content);
    legacy = parsed.legacy;
    if (!legacy && parsed.metadata.kind !== 'checkpoint') {
      throw new TaskMemoryError('invalid_request', `checkpoint document for ${area} is not a checkpoint document`);
    }
    id = legacy ? deterministicDocId('agent-tree-checkpoint', area, 'checkpoint') : parsed.id;
    baseBody = legacy
      ? (current.content.startsWith('\uFEFF') ? current.content.slice(1) : current.content)
      : parsed.body;
  }
  const managed = applyManagedRegion(baseBody, 'checkpoint', normalized.fields);
  assertTargetIdAvailable(root, area, id, expectedSuffix);
  const request = { area, id, expectedRevision: current === null ? null : current.hash };
  if (legacy) { request.kind = 'checkpoint'; request.key = 'checkpoint'; }
  if (normalized.links !== undefined) request.links = normalized.links;
  if (current === null || managed.body !== baseBody) request.body = managed.body;
  const publication = taskMemoryDeps.publishKnowledgeSave(root, knowledgeAuthor(trusted, area), request, options);
  assertPublishedTarget(publication, options, expectedSuffix);
  const privateResult = recordPrivate(() => taskMemoryDeps.recordCheckpointAttempt(root, area, {
    checkpointId: id, area, attempt: normalized.attempt, executor: trusted.owner, worktree: trusted.worktree,
    changed: publication.document.changed === true, at: taskMemoryDeps.now(),
  }));
  return wrapResult('checkpoint save', publication, privateResult.status);
}

// Under the address mutex: a claimed target accepts only its holder's token, and the
// write is recorded under the claimed attempt.
function fenced(root, trusted, target, normalized, explicitAttempt) {
  const owned = taskMemoryDeps.assertAttemptOwnership(root, target, trusted, normalized.claim);
  if (!owned.claimed) return normalized;
  if (explicitAttempt && normalized.attempt !== owned.attempt) {
    throw new TaskMemoryError('claim_mismatch', `the claim owns attempt ${owned.attempt}, not ${normalized.attempt}`);
  }
  return { ...normalized, attempt: owned.attempt };
}
export function publishTaskUpdate(agentsRoot, context, request, options = {}) {
  const trusted = normalizeTrustedContext(context);
  const normalized = normalizeTaskRequest(request);
  const { address, brief } = normalized;
  assertTaskAuthority(trusted, address);
  return taskMemoryDeps.withTaskMutex(agentsRoot, address, () => executeTaskLocked(agentsRoot, trusted,
    fenced(agentsRoot, trusted, { address, brief }, normalized, request.attempt !== undefined), options));
}
export function publishCheckpointSave(agentsRoot, context, request, options = {}) {
  const trusted = normalizeTrustedContext(context);
  const normalized = normalizeCheckpointRequest(request);
  const area = resolveCheckpointArea(trusted, normalized.area);
  return taskMemoryDeps.withTaskMutex(agentsRoot, area, () => executeCheckpointLocked(agentsRoot, trusted,
    fenced(agentsRoot, trusted, { address: area, brief: null }, normalized, request.attempt !== undefined), area, options));
}
