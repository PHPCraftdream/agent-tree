// Derived Markdown snapshot store: per-tree durable copy of the derived index under <agentsRoot>/_meta.
// All filesystem access goes through the no-follow primitives in snapshot-fs.js: files are read only
// through an opened descriptor after lstat/fstat identity is proven, and directory identities are
// re-verified before every read and rename. Honest boundary: Node has no atomic compare-and-swap,
// so these rechecks narrow (but cannot eliminate) races with non-cooperating external mutation;
// the mutex serializes cooperating writers only.
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { MARKDOWN_INDEX_VERSION, buildMarkdownIndex, syncMarkdownIndex } from './derived-index.js';
import { DOCUMENT_ID_PATTERN, MARKDOWN_FORMAT, validateMarkdownMetadata } from './index.js';
import { withMutexAt } from '../lib/coordination/locks-core.js';
import { MutexTimeoutError } from '../lib/foundation/state.js';
import {
  MarkdownSnapshotError, assertSameDirectories, assertTemporarySnapshot, cleanupOwnedTemp,
  ensurePublicationDirectory, isMissingError, readRegularFileNoFollow, requireDirectory,
  snapshotFsDeps, unsafePath, writePrivateTemp,
} from './snapshot-fs.js';

export { MarkdownSnapshotError };

snapshotFsDeps.withMutexAt = withMutexAt;
export const snapshotStoreDeps = snapshotFsDeps;

export const MARKDOWN_SNAPSHOT_FORMAT = 'agent-tree-markdown-index';
export const MARKDOWN_SNAPSHOT_STORE_VERSION = 1;
export const MARKDOWN_SNAPSHOT_FILENAME = 'markdown-index.json';
export const MARKDOWN_SNAPSHOT_RELATIVE_PATH = '_meta/markdown-index.json';

const SNAPSHOT_STORE_VERSION = MARKDOWN_SNAPSHOT_STORE_VERSION;
const TOP_KEYS = ['version', 'documents', 'ids', 'owners', 'sources', 'backlinks', 'findings'];
const RECORD_KEYS = ['path', 'status', 'ambiguous', 'id', 'key', 'owner', 'kind', 'links', 'sources', 'superseded_by', 'verified', 'contentHash'];
const PATH_FINDING_CODES = new Set(['stale_link', 'ambiguous_link', 'stale_superseded_by', 'ambiguous_superseded_by']);
const REVISION_PATTERN = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Text(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hasExactKeys(value, keys) {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function validDocId(value) {
  return typeof value === 'string' && DOCUMENT_ID_PATTERN.test(value);
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function locateRoot(agentsRoot) {
  if (typeof agentsRoot !== 'string' || agentsRoot.length === 0 || agentsRoot.includes('\u0000')) {
    throw new MarkdownSnapshotError('invalid_root', 'agentsRoot must be a non-empty string without NUL characters');
  }
  return resolve(agentsRoot);
}

export function markdownSnapshotPath(agentsRoot) {
  return join(locateRoot(agentsRoot), MARKDOWN_SNAPSHOT_RELATIVE_PATH);
}

function ascendingPresentPaths(value, knownPaths) {
  if (!Array.isArray(value) || value.length === 0) return false;
  let previous = null;
  for (const item of value) {
    if (!nonEmptyString(item) || !knownPaths.has(item)) return false;
    if (previous !== null && !(previous < item)) return false;
    previous = item;
  }
  return true;
}

function validateRelationMap(map, knownPaths, keyPattern) {
  if (!isPlainObject(map)) return false;
  for (const key of Object.keys(map)) {
    if (!keyPattern(key) || !ascendingPresentPaths(map[key], knownPaths)) return false;
  }
  return true;
}

// Metadata records must satisfy the §5 shared contract exactly (owner addresses, keys,
// source paths, superseded_by self-reference, verified dates/revisions/by labels).
function validateMetadataRecord(record) {
  try {
    validateMarkdownMetadata({
      format: MARKDOWN_FORMAT,
      id: record.id,
      key: record.key,
      owner: record.owner,
      kind: record.kind,
      links: record.links,
      sources: record.sources,
      superseded_by: record.superseded_by,
      verified: record.verified,
    });
    return true;
  } catch {
    return false;
  }
}

function validateEmptyRecord(record) {
  return record.id === null && record.key === null && record.owner === null && record.kind === null
    && record.superseded_by === null && record.verified === null
    && Array.isArray(record.links) && record.links.length === 0
    && Array.isArray(record.sources) && record.sources.length === 0;
}

function validateFinding(finding, knownPaths) {
  if (!isPlainObject(finding) || !nonEmptyString(finding.code)) return false;
  const { code } = finding;
  if (code === 'duplicate_id') {
    return hasExactKeys(finding, ['code', 'id', 'paths'])
      && validDocId(finding.id)
      && Array.isArray(finding.paths) && finding.paths.length > 1
      && ascendingPresentPaths(finding.paths, knownPaths);
  }
  if (code === 'invalid_document') {
    return hasExactKeys(finding, ['code', 'path', 'reason'])
      && knownPaths.has(finding.path)
      && (finding.reason === 'invalid_metadata' || finding.reason === 'unterminated_metadata');
  }
  if (PATH_FINDING_CODES.has(code)) {
    return hasExactKeys(finding, ['code', 'path', 'target'])
      && knownPaths.has(finding.path)
      && validDocId(finding.target);
  }
  return false;
}

export function validateMarkdownSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) return 'snapshot must be a plain object';
  try {
    syncMarkdownIndex(snapshot, []);
  } catch (error) {
    return `snapshot is not a compatible derived index: ${error.message}`;
  }
  if (!hasExactKeys(snapshot, TOP_KEYS)) return 'snapshot has unexpected top-level keys';
  const knownPaths = new Set();
  for (const record of snapshot.documents) {
    if (!isPlainObject(record) || !hasExactKeys(record, RECORD_KEYS)
      || !nonEmptyString(record.path) || knownPaths.has(record.path)) {
      return 'snapshot contains an invalid document record';
    }
    knownPaths.add(record.path);
    if (record.status === 'metadata') {
      if (typeof record.ambiguous !== 'boolean' || !validateMetadataRecord(record)) {
        return `metadata record is invalid for ${record.path}`;
      }
    } else if (
      !['legacy', 'invalid'].includes(record.status)
      || typeof record.ambiguous !== 'boolean'
      || !validateEmptyRecord(record)
    ) {
      return `non-metadata record is invalid for ${record.path}`;
    }
  }
  const idPattern = (key) => validDocId(key);
  const textPattern = (key) => nonEmptyString(key);
  if (!validateRelationMap(snapshot.ids, knownPaths, idPattern)) return 'ids map is invalid';
  if (!validateRelationMap(snapshot.owners, knownPaths, textPattern)) return 'owners map is invalid';
  if (!validateRelationMap(snapshot.sources, knownPaths, textPattern)) return 'sources map is invalid';
  if (!validateRelationMap(snapshot.backlinks, knownPaths, idPattern)) return 'backlinks map is invalid';
  for (const record of snapshot.documents) {
    if (record.status !== 'metadata') continue;
    const listed = (map, key) => Object.prototype.hasOwnProperty.call(map, key) && map[key].includes(record.path);
    if (!listed(snapshot.ids, record.id) || !listed(snapshot.owners, record.owner)) {
      return `metadata record is missing from relation maps: ${record.path}`;
    }
    for (const source of record.sources) {
      if (!listed(snapshot.sources, source)) return `metadata record is missing from sources map: ${record.path}`;
    }
  }
  if (!Array.isArray(snapshot.findings)) return 'findings must be an array';
  for (const finding of snapshot.findings) {
    if (!validateFinding(finding, knownPaths)) return 'findings contain an invalid entry';
  }
  return null;
}

function buildEnvelope(snapshot) {
  const envelope = {
    format: MARKDOWN_SNAPSHOT_FORMAT,
    storeVersion: SNAPSHOT_STORE_VERSION,
    indexVersion: MARKDOWN_INDEX_VERSION,
    revision: sha256Text(JSON.stringify(snapshot)),
    snapshot,
  };
  return { envelope, bytes: Buffer.from(JSON.stringify(envelope) + '\n', 'utf8') };
}

function parseEnvelope(bytes) {
  let envelope;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
  } catch {
    return { status: 'corrupt', reason: 'invalid_json' };
  }
  if (isPlainObject(envelope)) {
    if (typeof envelope.storeVersion === 'number' && envelope.storeVersion !== SNAPSHOT_STORE_VERSION) {
      return { status: 'incompatible', reason: 'unsupported_store_version' };
    }
    if (typeof envelope.indexVersion === 'number' && envelope.indexVersion !== MARKDOWN_INDEX_VERSION) {
      return { status: 'incompatible', reason: 'unsupported_index_version' };
    }
    const shapeOk = hasExactKeys(envelope, ['format', 'storeVersion', 'indexVersion', 'revision', 'snapshot'])
      && envelope.format === MARKDOWN_SNAPSHOT_FORMAT
      && envelope.storeVersion === SNAPSHOT_STORE_VERSION
      && envelope.indexVersion === MARKDOWN_INDEX_VERSION
      && typeof envelope.revision === 'string' && REVISION_PATTERN.test(envelope.revision)
      && isPlainObject(envelope.snapshot);
    if (!shapeOk) return { status: 'corrupt', reason: 'invalid_envelope' };
    if (sha256Text(JSON.stringify(envelope.snapshot)) !== envelope.revision) {
      return { status: 'corrupt', reason: 'integrity_mismatch' };
    }
    const problem = validateMarkdownSnapshot(envelope.snapshot);
    if (problem !== null) return { status: 'corrupt', reason: 'invalid_snapshot' };
    return { status: 'ok', snapshot: envelope.snapshot };
  }
  return { status: 'corrupt', reason: 'invalid_envelope' };
}

export function readMarkdownSnapshot(agentsRoot) {
  const root = locateRoot(agentsRoot);
  const missing = { status: 'missing', reason: null, revision: null, snapshot: null };
  let bytes;
  try {
    const rootEntry = requireDirectory(root, 'agents root');
    if (rootEntry === null) return missing;
    const metaPath = join(root, '_meta');
    const metaEntry = requireDirectory(metaPath, '_meta');
    if (metaEntry === null) return missing;
    const stored = readRegularFileNoFollow(join(metaPath, MARKDOWN_SNAPSHOT_FILENAME), 'snapshot path', () => assertSameDirectories([[root, rootEntry, 'agents root'], [metaPath, metaEntry, '_meta']]));
    if (stored === null) return missing;
    bytes = stored.bytes;
  } catch (error) {
    if (error instanceof MarkdownSnapshotError) {
      return { status: 'unsafe', reason: 'unsafe_path', revision: null, snapshot: null };
    }
    if (isMissingError(error)) return missing;
    return { status: 'corrupt', reason: 'unreadable', revision: null, snapshot: null };
  }
  const revision = sha256Bytes(bytes);
  const parsed = parseEnvelope(bytes);
  if (parsed.status === 'ok') return { status: 'ok', reason: null, revision, snapshot: parsed.snapshot };
  return { status: parsed.status, reason: parsed.reason, revision, snapshot: null };
}

export function publishMarkdownSnapshot(agentsRoot, snapshot, options = {}) {
  const root = locateRoot(agentsRoot);
  if (!isPlainObject(options)) throw new MarkdownSnapshotError('invalid_request', 'options must be an object when provided');
  const expectedRevision = options.expectedRevision ?? null;
  if (!(expectedRevision === null || (typeof expectedRevision === 'string' && REVISION_PATTERN.test(expectedRevision)))) {
    throw new MarkdownSnapshotError('invalid_request', 'expectedRevision must be null or a lowercase sha256 hex string');
  }
  const documents = options.documents;
  if (documents !== undefined && !Array.isArray(documents)) {
    throw new MarkdownSnapshotError('invalid_request', 'documents must be an array when provided');
  }
  if (documents !== undefined) {
    let expected;
    try {
      expected = buildMarkdownIndex(documents);
    } catch (error) {
      throw new MarkdownSnapshotError('invalid_snapshot', 'documents could not be built into a derived index', error);
    }
    if (!isPlainObject(snapshot) || JSON.stringify(expected) !== JSON.stringify(snapshot)) {
      throw new MarkdownSnapshotError('invalid_snapshot', 'snapshot does not canonically match the supplied documents');
    }
  } else {
    const problem = validateMarkdownSnapshot(snapshot);
    if (problem !== null) throw new MarkdownSnapshotError('invalid_snapshot', problem);
  }
  const { bytes } = buildEnvelope(snapshot);
  const revision = sha256Bytes(bytes);
  const snapshotRevision = sha256Text(JSON.stringify(snapshot));
  const metaPath = join(root, '_meta');
  const locksPath = join(metaPath, 'locks');
  const file = join(metaPath, MARKDOWN_SNAPSHOT_FILENAME);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const directories = [
      [root, ensurePublicationDirectory(root, true), 'agents root'],
      [metaPath, ensurePublicationDirectory(metaPath, false), '_meta'],
      [locksPath, ensurePublicationDirectory(locksPath, false), 'snapshot lock directory'],
    ];
    return snapshotStoreDeps.withMutexAt(join(locksPath, '_markdown-index.mutex'), 'markdown index', () => {
      const verifyParents = () => assertSameDirectories(directories);
      const inspect = () => {
        const stored = readRegularFileNoFollow(file, 'snapshot path', verifyParents);
        return stored === null ? null : { revision: sha256Bytes(stored.bytes), identity: stored.identity };
      };
      verifyParents();
      const initial = inspect();
      if ((initial === null ? null : initial.revision) !== expectedRevision) {
        throw new MarkdownSnapshotError('stale_write', 'snapshot was changed by another writer; refresh expectedRevision and retry');
      }
      let ownedTemp = null;
      try {
        ownedTemp = writePrivateTemp(temp, bytes);
        verifyParents();
        const current = inspect();
        if ((current === null ? null : current.revision) !== expectedRevision) {
          throw new MarkdownSnapshotError('stale_write', 'snapshot was changed before publication; refresh expectedRevision and retry');
        }
        if (initial !== null && !snapshotStoreDeps.identityProven(initial.identity, current.identity, false)) {
          throw unsafePath('snapshot path identity changed before publication');
        }
        assertTemporarySnapshot(temp, ownedTemp, bytes.length);
        snapshotStoreDeps.renameSync(temp, file);
        ownedTemp = null;
      } catch (error) {
        if (ownedTemp !== null) cleanupOwnedTemp(temp, ownedTemp);
        throw error;
      }
      return { status: 'published', revision, snapshotRevision };
    });
  } catch (error) {
    if (error instanceof MarkdownSnapshotError) throw error;
    if (error instanceof MutexTimeoutError) {
      throw new MarkdownSnapshotError('snapshot_locked', 'snapshot publication mutex timed out', error);
    }
    throw new MarkdownSnapshotError('publication_failed', 'markdown snapshot publication failed', error);
  }
}
