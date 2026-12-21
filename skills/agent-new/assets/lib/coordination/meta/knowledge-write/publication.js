// Physical publication of knowledge document files inside the agents root
// (§8, #90): no-follow ancestor verification, UTF-8 reads with content hash,
// and stale-write-guarded atomic rename publication. Error mapping and the
// invalid-request surface live here; git publication lives in git.js.
import { createHash, randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import { linkSync as realLinkSync } from 'node:fs';
import {
  MarkdownSnapshotError, assertSameDirectories, assertTemporarySnapshot,
  cleanupOwnedTemp, readRegularFileNoFollow, requireDirectory,
  snapshotFsDeps, writePrivateTemp,
} from '../../../../markdown/snapshot-fs.js';

if (typeof snapshotFsDeps.linkSync !== 'function') snapshotFsDeps.linkSync = realLinkSync;

const REVISION_PATTERN = /^[0-9a-f]{64}$/;

export class KnowledgePublicationError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'KnowledgePublicationError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

export function hashText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new KnowledgePublicationError('invalid_path', 'path segments must be a non-empty array');
  }
  for (const segment of segments) {
    if (
      typeof segment !== 'string' || segment.length === 0 || segment === '.'
      || segment === '..' || segment.includes('/') || segment.includes('\\')
      || segment.includes('\u0000')
    ) {
      throw new KnowledgePublicationError('invalid_path', `invalid path segment: ${JSON.stringify(segment)}`);
    }
  }
}

function toPublicationError(error, what) {
  if (error instanceof KnowledgePublicationError) return error;
  if (error instanceof MarkdownSnapshotError && error.code === 'unsafe_path') {
    return new KnowledgePublicationError('unsafe_path', error.message, error);
  }
  return new KnowledgePublicationError('publication_failed', `could not access ${what}`, error);
}

function collectAncestors(root, dirSegments, what, createParent) {
  const rootEntry = requireDirectory(root, 'agents root');
  if (rootEntry === null) return null;
  const directories = [[root, rootEntry, 'agents root']];
  let current = root;
  for (let index = 0; index < dirSegments.length; index += 1) {
    current = join(current, dirSegments[index]);
    let entry = requireDirectory(current, what);
    if (entry === null && index === dirSegments.length - 1 && createParent) {
      try {
        snapshotFsDeps.mkdirSync(current);
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
      }
      entry = requireDirectory(current, what);
    }
    if (entry === null) return null;
    directories.push([current, entry, what]);
  }
  return directories;
}

export function requireRoot(root) {
  try {
    const entry = requireDirectory(root, 'agents root');
    if (entry === null) {
      throw new KnowledgePublicationError('invalid_root', 'agents root is missing or is not a real directory');
    }
    return entry;
  } catch (error) {
    throw toPublicationError(error, 'agents root');
  }
}

export function readTextFile(root, segments, what) {
  assertSegments(segments);
  try {
    const directories = collectAncestors(root, segments.slice(0, -1), what, false);
    if (directories === null) return null;
    const stored = readRegularFileNoFollow(join(root, ...segments), what, () => assertSameDirectories(directories));
    if (stored === null) return null;
    if (!isUtf8(stored.bytes)) {
      throw new KnowledgePublicationError('invalid_content', `${what} is not valid UTF-8`);
    }
    const content = stored.bytes.toString('utf8');
    return { content, hash: hashText(content) };
  } catch (error) {
    throw toPublicationError(error, what);
  }
}

export function ensureSafeDirectories(root, segments, what = 'directory') {
  assertSegments(segments);
  requireRoot(root);
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let entry;
    try {
      entry = requireDirectory(current, what);
    } catch (error) {
      throw toPublicationError(error, what);
    }
    if (entry === null) {
      try {
        snapshotFsDeps.mkdirSync(current);
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw toPublicationError(error, what);
      }
      try {
        entry = requireDirectory(current, what);
      } catch (error) {
        throw toPublicationError(error, what);
      }
      if (entry === null) {
        throw new KnowledgePublicationError('publication_failed', `${what} directory is missing after creation`);
      }
    }
  }
}

export function publishTextFile(root, segments, content, options = {}) {
  assertSegments(segments);
  if (typeof content !== 'string') {
    throw new KnowledgePublicationError('invalid_request', 'content must be a string');
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new KnowledgePublicationError('invalid_request', 'options must be an object');
  }
  const expectedRevision = options.expectedRevision ?? null;
  if (!(expectedRevision === null || (typeof expectedRevision === 'string' && REVISION_PATTERN.test(expectedRevision)))) {
    throw new KnowledgePublicationError('invalid_request', 'expectedRevision must be null or a 64-hex sha256 revision');
  }
  const createParent = options.createParent === true;
  const what = options.what ?? 'file';
  const bytes = Buffer.from(content, 'utf8');
  const contentHash = hashText(content);
  const file = join(root, ...segments);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const directories = collectAncestors(root, segments.slice(0, -1), what, createParent);
    if (directories === null) {
      if (expectedRevision === null) {
        throw new KnowledgePublicationError('publication_failed', `parent directory for ${what} is missing`);
      }
      throw new KnowledgePublicationError('stale_write', `${what} was changed by another writer; refresh expectedRevision and retry`);
    }
    const verifyParents = () => assertSameDirectories(directories);
    const initial = readRegularFileNoFollow(file, what, verifyParents);
    const currentRevision = initial === null ? null : sha256Bytes(initial.bytes);
    if (expectedRevision !== currentRevision) {
      throw new KnowledgePublicationError('stale_write', `${what} was changed by another writer; refresh expectedRevision and retry`);
    }
    let ownedTemp = null;
    try {
      ownedTemp = writePrivateTemp(temp, bytes);
      verifyParents();
      const current = readRegularFileNoFollow(file, what, verifyParents);
      const revision = current === null ? null : sha256Bytes(current.bytes);
      if (revision !== expectedRevision) {
        throw new KnowledgePublicationError('stale_write', `${what} was changed before publication; refresh expectedRevision and retry`);
      }
      assertTemporarySnapshot(temp, ownedTemp, bytes.length);
      if (expectedRevision === null) {
        try {
          snapshotFsDeps.linkSync(temp, file);
        } catch (error) {
          if (error && error.code === 'EEXIST') {
            throw new KnowledgePublicationError(
              'stale_write',
              `${what} appeared before publication; refresh expectedRevision and retry`,
            );
          }
          throw error;
        }
        cleanupOwnedTemp(temp, ownedTemp);
        ownedTemp = null;
      } else {
        snapshotFsDeps.renameSync(temp, file);
        ownedTemp = null;
      }
    } catch (error) {
      if (ownedTemp !== null) cleanupOwnedTemp(temp, ownedTemp);
      throw error;
    }
    return { action: expectedRevision === null ? 'create' : 'update', contentHash };
  } catch (error) {
    throw toPublicationError(error, what);
  }
}
