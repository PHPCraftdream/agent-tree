// Pure constants, validation helpers and the dependency seam for the §9
// knowledge move command: shared request/context normalization, area/path
// math and safe stage-failure mapping. All effects are injected through
// `knowledgeMoveDeps` so later tests can stub them.
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { DOCUMENT_ID_PATTERN, validateMarkdownMetadata } from '../../../../../markdown/index.js';
import { readMarkdownSnapshot } from '../../../../../markdown/snapshot-store.js';
import { requireDirectory, snapshotFsDeps } from '../../../../../markdown/snapshot-fs.js';
import {
  hashText,
  publishTextFile,
  readTextFile,
  requireRoot,
  ensureSafeDirectories,
} from '../../knowledge-write/publication.js';
import { planKnowledgeNavigation } from '../../knowledge-write/navigation.js';
import {
  collectMarkdownDocuments,
  prepareMarkdownCollection,
  validateAreaAddresses,
} from '../../portable-memory/collect.js';
import { discoverAllowedAreas } from '../../portable-memory/discover.js';
import { syncMarkdownMemory } from '../../portable-memory/sync.js';
import { withMutexAt } from '../../../locks-core.js';

export const KNOWLEDGE_MOVE_VERSION = 1;
export const PLAN_ID_PATTERN = /^[0-9a-f]{64}$/;
export const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class KnowledgeMoveError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'KnowledgeMoveError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export const knowledgeMoveDeps = {
  collectMarkdownDocuments,
  discoverAllowedAreas,
  ensureSafeDirectories,
  hashText,
  planKnowledgeNavigation,
  prepareMarkdownCollection,
  publishTextFile,
  randomUUID,
  readMarkdownSnapshot,
  readTextFile,
  readdirSync,
  requireDirectory,
  requireRoot,
  syncMarkdownMemory,
  unlinkSync: (path) => snapshotFsDeps.unlinkSync(path),
  validateAreaAddresses,
  validateMarkdownMetadata,
  withMutexAt,
};

const CONTEXT_PROBE_ID = 'doc-00000000-0000-4000-8000-000000000000';
const MOVE_OPTION_KEYS = new Set(['pathPrefix']);
const CONTEXT_KEYS = new Set(['owner', 'agent']);
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeOptions(options) {
  if (!isPlainObject(options)) {
    throw new KnowledgeMoveError('invalid_options', 'options must be a plain object');
  }
  for (const key of Object.keys(options)) {
    if (!MOVE_OPTION_KEYS.has(key)) {
      throw new KnowledgeMoveError('invalid_options', `options.${key} is not supported`);
    }
  }
  return options;
}

export function normalizeContext(context) {
  if (!isPlainObject(context)) {
    throw new KnowledgeMoveError(
      'invalid_context',
      'context must be a plain object with a trusted author and scope',
    );
  }
  for (const key of Object.keys(context)) {
    if (!CONTEXT_KEYS.has(key)) {
      throw new KnowledgeMoveError('invalid_context', `context.${key} is not supported`);
    }
  }
  try {
    knowledgeMoveDeps.validateMarkdownMetadata({
      format: 1,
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
    throw new KnowledgeMoveError(
      'invalid_context',
      'context.owner must be a portable owner address or label',
      cause,
    );
  }
  const agent = context.agent ?? null;
  if (agent !== null) {
    if (typeof agent !== 'string') {
      throw new KnowledgeMoveError('invalid_context', 'context.agent must be a specialist area address');
    }
    try {
      knowledgeMoveDeps.validateAreaAddresses([agent]);
    } catch (cause) {
      throw new KnowledgeMoveError(
        'invalid_context',
        'context.agent must be a valid specialist area address',
        cause,
      );
    }
    if (context.owner !== agent) {
      throw new KnowledgeMoveError('invalid_context', 'a specialist author must equal its own area address');
    }
  }
  return { owner: context.owner, agent };
}

export function resolveRequestArea(caller, request) {
  const area = request.area;
  if (area !== undefined) {
    if (typeof area !== 'string') {
      throw new KnowledgeMoveError('invalid_request', 'request.area must be a valid area address');
    }
    try {
      knowledgeMoveDeps.validateAreaAddresses([area]);
    } catch (cause) {
      throw new KnowledgeMoveError(
        'invalid_request',
        'request.area must be a valid area address',
        cause,
      );
    }
  }
  if (caller.agent !== null) {
    if (area !== undefined && area !== caller.agent) {
      throw new KnowledgeMoveError('forbidden', `specialist ${caller.agent} may only act in its own area`);
    }
    return caller.agent;
  }
  if (area === undefined) {
    throw new KnowledgeMoveError('invalid_request', 'request.area is required for the tree owner');
  }
  return area;
}

export function assertRequestKeys(request, allowedKeys) {
  if (!isPlainObject(request)) {
    throw new KnowledgeMoveError('invalid_request', 'request must be a plain object');
  }
  for (const key of Object.keys(request)) {
    if (!allowedKeys.has(key)) {
      throw new KnowledgeMoveError('invalid_request', `request.${key} is not supported`);
    }
  }
}

export function isValidArea(area) {
  if (typeof area !== 'string') return false;
  try {
    knowledgeMoveDeps.validateAreaAddresses([area]);
    return true;
  } catch {
    return false;
  }
}

// §8: a specialist writes only its own area; cross-area moves are the owner's.
export function canWriteArea(context, area) {
  return context.agent === null || area === context.agent;
}

export function areaOfPath(path, pathPrefix, areas) {
  const prefix = `${pathPrefix}/`;
  let best = null;
  for (const area of areas) {
    if (path.startsWith(`${prefix}${area}/`) && (best === null || area.length > best.length)) {
      best = area;
    }
  }
  return best;
}

export function segmentsForPath(repoPath, pathPrefix) {
  return repoPath.slice(pathPrefix.length + 1).split('/');
}

export function sha256(text) {
  return knowledgeMoveDeps.hashText(text);
}

const STAGE_MESSAGES = Object.freeze({
  stale_write: 'concurrent change detected; refresh and retry',
  conflict: 'publication conflict; resolve state and retry',
  unsafe_path: 'unsafe filesystem path refused',
  invalid_content: 'invalid UTF-8 content',
  invalid_request: 'invalid knowledge move request',
  forbidden: 'path is outside the authorized area',
  publication_failed: 'knowledge move stage failed',
  publication_locked: 'knowledge move mutex timed out',
  state_conflict: 'knowledge move state changed; inspect and retry',
});

export function stageFailure(error) {
  const raw = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  const code = /^[a-z0-9_]{1,64}$/.test(raw) ? raw : 'publication_failed';
  return { code, message: STAGE_MESSAGES[code] ?? 'knowledge move stage failed' };
}

export function isDocumentId(value) {
  return typeof value === 'string' && DOCUMENT_ID_PATTERN.test(value);
}

export function pathInsideArea(path, pathPrefix, area) {
  if (typeof path !== 'string') return false;
  const root = `${pathPrefix}/${area}/`;
  if (!path.startsWith(root) || path.length <= root.length) return false;
  for (const segment of path.slice(pathPrefix.length + 1).split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..' || segment === '_meta') return false;
    if (segment.includes('\\') || CONTROL_PATTERN.test(segment)) return false;
  }
  return true;
}
