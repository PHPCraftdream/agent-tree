// Integrator for knowledge publication (§8, #90): wraps the pure planners of
// knowledge-write and the portable-memory pipeline behind a mutexed, staged
// service that persists documents, refreshes navigation indexes, syncs the
// snapshot index and reports git publication per area.
import { join } from 'node:path';
import {
  MARKDOWN_FORMAT,
  MARKDOWN_KINDS,
  MarkdownDocumentError,
  validateMarkdownMetadata,
} from '../../../../markdown/index.js';
import { MarkdownIndexError, buildMarkdownIndex } from '../../../../markdown/derived-index.js';
import { readMarkdownSnapshot } from '../../../../markdown/snapshot-store.js';
import { beforeFirstWrite, openLockDirectory, withMutexAt } from '../../locks-core.js';
import { MutexTimeoutError } from '../../../foundation/state.js';
import {
  PortableMemoryError,
  collectMarkdownDocuments,
  prepareMarkdownCollection,
  validateAreaAddresses,
} from '../portable-memory/collect.js';
import { discoverAllowedAreas } from '../portable-memory/discover.js';
import { syncMarkdownMemory } from '../portable-memory/sync.js';
import {
  KnowledgeWriteError,
  planDecisionRecord,
  planKnowledgeArchive,
  planKnowledgeLink,
  planKnowledgeSave,
} from './write.js';
import { planKnowledgeNavigation } from './navigation.js';
import { publishGitChanges } from './git.js';
import {
  KnowledgePublicationError,
  ensureSafeDirectories,
  hashText,
  publishTextFile,
  readTextFile,
  requireRoot,
} from './publication.js';

export const KNOWLEDGE_PUBLICATION_VERSION = 1;
export { KnowledgePublicationError };

export const knowledgePublicationDeps = {
  buildMarkdownIndex,
  collectMarkdownDocuments,
  discoverAllowedAreas,
  ensureSafeDirectories,
  hashText,
  planDecisionRecord,
  planKnowledgeArchive,
  planKnowledgeLink,
  planKnowledgeNavigation,
  planKnowledgeSave,
  prepareMarkdownCollection,
  publishGitChanges,
  publishTextFile,
  readMarkdownSnapshot,
  readTextFile,
  requireRoot,
  syncMarkdownMemory,
  validateAreaAddresses,
  validateMarkdownMetadata,
  withMutexAt,
};

const CONTEXT_PROBE_ID = 'doc-00000000-0000-4000-8000-000000000000';
const SERVICE_OPTION_KEYS = new Set(['pathPrefix']);
const CONTEXT_KEYS = new Set(['owner', 'agent']);
const SAVE_KEYS = new Set([
  'id', 'expectedRevision', 'key', 'kind', 'body', 'links', 'sources',
  'superseded_by', 'verified', 'area',
]);
const LINK_KEYS = new Set(['source', 'target', 'expectedRevision', 'area']);
const ARCHIVE_KEYS = new Set(['id', 'superseded_by', 'expectedRevision', 'area']);
const DECISION_KEYS = new Set([
  'id', 'key', 'body', 'links', 'sources', 'superseded_by', 'verified', 'area',
]);
const REQUEST_KEYS = {
  save: SAVE_KEYS,
  link: LINK_KEYS,
  archive: ARCHIVE_KEYS,
  decision: DECISION_KEYS,
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeOptions(options) {
  if (!isPlainObject(options)) {
    throw new KnowledgePublicationError('invalid_options', 'options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (!SERVICE_OPTION_KEYS.has(key)) {
      throw new KnowledgePublicationError('invalid_options', `options.${key} is not supported`);
    }
  }
  return options;
}

function normalizeContext(context) {
  if (!isPlainObject(context)) {
    throw new KnowledgePublicationError(
      'invalid_context',
      'context must be a plain object with a trusted author and scope',
    );
  }
  for (const key of Object.keys(context)) {
    if (!CONTEXT_KEYS.has(key)) {
      throw new KnowledgePublicationError('invalid_context', `context.${key} is not supported`);
    }
  }
  try {
    knowledgePublicationDeps.validateMarkdownMetadata({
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
    throw new KnowledgePublicationError(
      'invalid_context',
      'context.owner must be a portable owner address or label',
      cause,
    );
  }
  const agent = context.agent ?? null;
  if (agent !== null) {
    if (typeof agent !== 'string') {
      throw new KnowledgePublicationError('invalid_context', 'context.agent must be a specialist area address');
    }
    try {
      knowledgePublicationDeps.validateAreaAddresses([agent]);
    } catch (cause) {
      throw new KnowledgePublicationError(
        'invalid_context',
        'context.agent must be a valid specialist area address',
        cause,
      );
    }
    if (context.owner !== agent) {
      throw new KnowledgePublicationError('invalid_context', 'a specialist author must equal its own area address');
    }
  }
  return { owner: context.owner, agent };
}

function assertServiceRequest(request, allowedKeys) {
  if (!isPlainObject(request)) {
    throw new KnowledgePublicationError('invalid_request', 'request must be a plain object');
  }
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) {
      throw new KnowledgePublicationError('invalid_request', `request.${key} is not supported`);
    }
  }
}

function resolveArea(caller, request) {
  const area = request.area;
  if (area !== undefined) {
    if (typeof area !== 'string') {
      throw new KnowledgePublicationError('invalid_request', 'request.area must be a valid area address');
    }
    try {
      knowledgePublicationDeps.validateAreaAddresses([area]);
    } catch (cause) {
      throw new KnowledgePublicationError(
        'invalid_request',
        'request.area must be a valid area address',
        cause,
      );
    }
  }
  if (caller.agent !== null) {
    if (area !== undefined && area !== caller.agent) {
      throw new KnowledgePublicationError('forbidden', `specialist ${caller.agent} may write only its own area`);
    }
    return caller.agent;
  }
  if (area === undefined) {
    throw new KnowledgePublicationError('invalid_request', 'request.area is required for the tree owner');
  }
  return area;
}

function withoutArea(request) {
  const stripped = {};
  for (const key of Object.keys(request)) {
    if (key !== 'area') stripped[key] = request[key];
  }
  return stripped;
}

function matchesById(index, id) {
  return index.documents.filter((record) => record.id !== null && record.id === id);
}

function assertAreaPath(path, pathPrefix, area, areas) {
  if (areaOfPath(path, pathPrefix, areas) !== area) {
    throw new KnowledgePublicationError('forbidden', `document path is outside the authorized area ${area}`);
  }
}

function documentRepoPath(pathPrefix, area, kind, key) {
  const base = `${pathPrefix}/${area}`;
  if (kind === 'charter') return `${base}/charter.md`;
  if (kind === 'checkpoint') return `${base}/checkpoint.md`;
  if (kind === 'note') return `${base}/notes/${key}.md`;
  if (kind === 'decision') return `${base}/decisions/${key}.md`;
  if (kind === 'task') return `${base}/tasks/${key}.md`;
  throw new KnowledgePublicationError(
    'invalid_request',
    `request.kind must be one of ${MARKDOWN_KINDS.join(', ')}`,
  );
}

function documentPathForCreate(pathPrefix, area, kind, key) {
  if ((kind === 'note' || kind === 'decision' || kind === 'task') && (typeof key !== 'string' || key.length === 0)) {
    throw new KnowledgePublicationError('invalid_request', `request.key is required for a ${kind} document`);
  }
  return documentRepoPath(pathPrefix, area, kind, key);
}

function segmentsForPath(repoPath, pathPrefix) {
  return repoPath.slice(pathPrefix.length + 1).split('/');
}

function withChangedDocument(documents, change) {
  if (change === null) return documents;
  const existing = documents.find((entry) => entry.path === change.path);
  if (existing === undefined) return [...documents, { path: change.path, content: change.content }];
  return documents.map((entry) => (entry.path === change.path ? { path: entry.path, content: change.content } : entry));
}

function areaOfPath(path, pathPrefix, areas) {
  const prefix = `${pathPrefix}/`;
  let best = null;
  for (const area of areas) {
    if (path.startsWith(`${prefix}${area}/`) && (best === null || area.length > best.length)) {
      best = area;
    }
  }
  return best;
}

function documentsOfArea(documents, pathPrefix, area, areas) {
  return documents.filter((entry) => areaOfPath(entry.path, pathPrefix, areas) === area);
}

const STAGE_MESSAGES = Object.freeze({
  stale_write: 'concurrent change detected; refresh and retry',
  conflict: 'publication conflict; resolve state and retry',
  unsafe_path: 'unsafe filesystem path refused',
  invalid_content: 'invalid UTF-8 content',
  invalid_request: 'invalid publication request',
  forbidden: 'publication path is outside the authorized area',
  publication_failed: 'publication stage failed',
  publication_locked: 'publication mutex timed out',
});

function stageFailure(error) {
  const raw = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  const code = /^[a-z0-9_]{1,64}$/.test(raw) ? raw : 'publication_failed';
  return { code, message: STAGE_MESSAGES[code] ?? 'publication stage failed' };
}

function planDocumentChange(operation, request, caller, pathPrefix, area, areas, documents, index) {
  const plannerContext = { owner: caller.owner };
  const stripped = withoutArea(request);
  if (operation === 'save') {
    const matches = matchesById(index, request.id);
    if (matches.length === 1) assertAreaPath(matches[0].path, pathPrefix, area, areas);
    const path = matches.length === 1
      ? matches[0].path
      : (matches.length === 0 ? documentPathForCreate(pathPrefix, area, request.kind, request.key) : null);
    if (matches.length === 0) assertAreaPath(path, pathPrefix, area, areas);
    const plannerRequest = matches.length === 0 ? { ...stripped, path } : stripped;
    const plan = knowledgePublicationDeps.planKnowledgeSave(documents, plannerContext, plannerRequest);
    return { plan, path };
  }
  if (operation === 'link') {
    const matches = matchesById(index, request.source);
    if (matches.length === 1) assertAreaPath(matches[0].path, pathPrefix, area, areas);
    const plan = knowledgePublicationDeps.planKnowledgeLink(documents, plannerContext, stripped);
    return { plan, path: matches.length === 1 ? matches[0].path : null };
  }
  if (operation === 'archive') {
    const matches = matchesById(index, request.id);
    if (matches.length === 1) assertAreaPath(matches[0].path, pathPrefix, area, areas);
    const plan = knowledgePublicationDeps.planKnowledgeArchive(documents, plannerContext, stripped);
    return { plan, path: matches.length === 1 ? matches[0].path : null };
  }
  if (typeof request.key !== 'string' || request.key.length === 0) {
    throw new KnowledgePublicationError('invalid_request', 'request.key is required for a decision record');
  }
  const path = documentRepoPath(pathPrefix, area, 'decision', request.key);
  assertAreaPath(path, pathPrefix, area, areas);
  const plan = knowledgePublicationDeps.planDecisionRecord(documents, plannerContext, { ...stripped, path });
  return { plan, path };
}

function executeLocked(operation, root, pathPrefix, area, caller, request) {
  const current = knowledgePublicationDeps.readMarkdownSnapshot(root);
  if (current.status === 'unsafe') {
    throw new KnowledgePublicationError('unsafe_path', 'stored markdown snapshot path is unsafe; refusing to publish');
  }
  const areas = knowledgePublicationDeps.discoverAllowedAreas(root);
  if (!areas.includes(area)) {
    throw new KnowledgePublicationError('area_not_found', `area ${area} is not a discovered portable-memory area`);
  }
  const documents = knowledgePublicationDeps.collectMarkdownDocuments(root, areas, { pathPrefix });
  const navPath = `${pathPrefix}/${area}/index.md`;
  const navSegments = [...area.split('/'), 'index.md'];
  const navFile = knowledgePublicationDeps.readTextFile(root, navSegments, 'navigation index');
  const planningDocuments = navFile === null
    ? documents
    : [...documents.filter((entry) => entry.path !== navPath), { path: navPath, content: navFile.content }];
  const index = knowledgePublicationDeps.buildMarkdownIndex(documents);
  const planned = planDocumentChange(operation, request, caller, pathPrefix, area, areas, documents, index);
  const docChange = planned.plan.changes.length === 0 ? null : planned.plan.changes[0];
  if (docChange !== null) assertAreaPath(docChange.path, pathPrefix, area, areas);
  const targetPath = docChange !== null ? docChange.path : planned.path;
  const targetRevision = docChange !== null
    ? docChange.contentHash
    : (index.documents.find((record) => record.path === targetPath)?.contentHash ?? null);
  const postDocDocuments = withChangedDocument(planningDocuments, docChange);
  const postCollectedDocuments = withChangedDocument(documents, docChange);
  const navDocuments = documentsOfArea(postDocDocuments, pathPrefix, area, areas);
  const navPlan = knowledgePublicationDeps.planKnowledgeNavigation(
    navDocuments,
    { owner: caller.owner },
    { path: navPath, expectedRevision: navFile === null ? null : navFile.hash },
  );
  const navChange = navPlan.changes.length === 0 ? null : navPlan.changes[0];
  assertAreaPath(navPath, pathPrefix, area, areas);

  const writtenEntries = [];
  let documentStage;
  if (docChange !== null) {
    knowledgePublicationDeps.publishTextFile(
      root,
      segmentsForPath(docChange.path, pathPrefix),
      docChange.content,
      {
        expectedRevision: docChange.expectedRevision,
        createParent: docChange.action === 'create',
        what: 'knowledge document',
      },
    );
    writtenEntries.push({ path: docChange.path, contentHash: docChange.contentHash });
    documentStage = { path: docChange.path, action: docChange.action, changed: true, published: true, revision: docChange.contentHash };
  } else {
    documentStage = { path: targetPath, action: 'none', changed: false, published: false, revision: targetRevision };
  }

  let navigationStage;
  if (navChange !== null) {
    try {
      knowledgePublicationDeps.publishTextFile(root, navSegments, navChange.content, {
        expectedRevision: navChange.expectedRevision,
        createParent: false,
        what: 'navigation index',
      });
      writtenEntries.push({ path: navPath, contentHash: navChange.contentHash });
      navigationStage = { path: navPath, action: navChange.action, changed: true, published: true, revision: navChange.contentHash, error: null };
    } catch (error) {
      navigationStage = { path: navPath, action: navChange.action, changed: true, published: false, revision: null, error: stageFailure(error) };
    }
  } else {
    navigationStage = { path: navPath, action: 'none', changed: false, published: false, revision: navFile === null ? null : navFile.hash, error: null };
  }

  let indexStage;
  const targetIndex = knowledgePublicationDeps.buildMarkdownIndex(postCollectedDocuments);
  if (current.status === 'ok' && JSON.stringify(current.snapshot) === JSON.stringify(targetIndex)) {
    indexStage = { status: 'unchanged', revision: current.revision, snapshotRevision: knowledgePublicationDeps.hashText(JSON.stringify(current.snapshot)), changes: [], error: null };
  } else {
    try {
      const synced = knowledgePublicationDeps.syncMarkdownMemory(root, areas, {
        completeAreas: true,
        pathPrefix,
        expectedRevision: current.revision,
      });
      indexStage = { status: 'synced', revision: synced.revision, snapshotRevision: synced.snapshotRevision, changes: synced.changes, error: null };
    } catch (error) {
      indexStage = { status: 'failed', revision: current.revision, snapshotRevision: null, changes: [], error: stageFailure(error) };
    }
  }

  const documentId = operation === 'link' ? request.source : request.id;
  let gitStage;
  try {
    gitStage = knowledgePublicationDeps.publishGitChanges(
      root,
      area,
      pathPrefix,
      operation,
      documentId,
      targetPath,
      writtenEntries,
      `knowledge ${operation}: ${documentId}`,
    );
  } catch (error) {
    gitStage = { policy: null, status: 'failed', reason: stageFailure(error).message, committed: [] };
  }

  const partial = navigationStage.error !== null
    || indexStage.error !== null
    || gitStage.status === 'failed'
    || gitStage.status === 'conflict'
    || (gitStage.status === 'committed' && gitStage.reason !== null);
  const published = documentStage.published
    || navigationStage.published
    || indexStage.status === 'synced'
    || gitStage.status === 'committed';
  const status = partial ? 'partial' : published ? 'published' : 'unchanged';

  return {
    version: KNOWLEDGE_PUBLICATION_VERSION,
    operation,
    status,
    partial,
    area,
    id: documentId,
    document: documentStage,
    navigation: navigationStage,
    index: indexStage,
    git: gitStage,
  };
}

function runOperation(operation, agentsRoot, context, request, options) {
  const normalizedOptions = normalizeOptions(options);
  const caller = normalizeContext(context);
  assertServiceRequest(request, REQUEST_KEYS[operation]);
  const area = resolveArea(caller, request);
  const prepared = knowledgePublicationDeps.prepareMarkdownCollection(agentsRoot, [], normalizedOptions);
  knowledgePublicationDeps.requireRoot(prepared.root);
  const locks = join(prepared.root, '_meta', 'locks');
  const lock = (body) => {
    openLockDirectory(() => knowledgePublicationDeps.ensureSafeDirectories(prepared.root, ['_meta', 'locks'], 'publication lock directory'), locks);
    return knowledgePublicationDeps.withMutexAt(join(locks, '_knowledge-publication.mutex'), 'knowledge publication', body);
  };
  try {
    return beforeFirstWrite(lock, () => executeLocked(operation, prepared.root, prepared.pathPrefix, area, caller, request));
  } catch (error) {
    if (error instanceof MutexTimeoutError) {
      throw new KnowledgePublicationError('publication_locked', 'knowledge publication mutex timed out', error);
    }
    if (
      error.closedDirectory // already the refusal to show
      || error instanceof KnowledgePublicationError
      || error instanceof KnowledgeWriteError
      || error instanceof MarkdownDocumentError
      || error instanceof MarkdownIndexError
      || error instanceof PortableMemoryError
    ) {
      throw error;
    }
    throw new KnowledgePublicationError('publication_failed', 'knowledge publication failed', error);
  }
}

export function publishKnowledgeSave(agentsRoot, context, request, options = {}) {
  return runOperation('save', agentsRoot, context, request, options);
}

export function publishKnowledgeLink(agentsRoot, context, request, options = {}) {
  return runOperation('link', agentsRoot, context, request, options);
}

export function publishKnowledgeArchive(agentsRoot, context, request, options = {}) {
  return runOperation('archive', agentsRoot, context, request, options);
}

export function publishDecisionRecord(agentsRoot, context, request, options = {}) {
  return runOperation('decision', agentsRoot, context, request, options);
}
