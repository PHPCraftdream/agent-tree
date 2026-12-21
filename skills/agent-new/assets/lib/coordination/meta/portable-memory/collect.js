// portable-memory/collect.js — safe collection of portable Markdown documents
// from explicitly listed specialist areas under an agents root (§6 of the
// portable memory design). Fail-closed by contract: any missing, unsafe or
// unreadable ingredient aborts the whole scan before anything is read or
// published, so a partial result is never returned. Only the exact addresses
// supplied by the caller are walked — nothing is discovered implicitly, and
// service/private data (`_meta/`, prompts, node.json, sibling cells) is never
// read. Files are read only through the no-follow primitives of
// markdown/snapshot-fs.js with ancestor directory identities re-verified;
// contents are always read in full, never trusted from size/mtime. Node
// builtins only; the single new mutable seam is `portableMemoryDeps`.
//
// Scope discipline: this is a SELECTIVE read — only the explicitly listed
// areas are walked and completeness is never claimed. Inside knowledge
// directories, private/service entries are skipped silently, and a directory
// carrying another cell's `charter.md` marker is never descended into
// (another specialist's cell is indexed only when its address is listed).
// In the decisions tree, a directory carrying a portable profile marker but
// no `charter.md` cell marker is refused as ambiguous rather than collected
// as parent notes (it could be another specialist's cell missing its charter).
import { isUtf8 } from 'node:buffer';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  assertSameDirectories, readRegularFileNoFollow, requireDirectory, statEntry,
} from '../../../../markdown/snapshot-fs.js';
import { MarkdownSnapshotError } from '../../../../markdown/snapshot-store.js';
import { CHILD_RESERVED_PATHS, ROOT_RESERVED_META_NAMES, unsafeSegmentReason } from '../../../foundation/state.js';

export const DEFAULT_AGENTS_PREFIX = '.agents';
export const PORTABLE_MEMORY_FILES = Object.freeze(['charter.md', 'checkpoint.md']);
export const PORTABLE_MEMORY_DIRECTORIES = Object.freeze(['notes', 'decisions', 'tasks']);

// Test seam: every directory listing resolves through this object AT CALL TIME
// so tests can inject deterministic failures; lstat/open/fstat/read/close go
// through the existing snapshotStoreDeps/snapshotFsDeps seam instead.
export const portableMemoryDeps = { readdirSync };

export class PortableMemoryError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'PortableMemoryError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;
const ENCODED_HOME_PATTERN = /(?<![A-Za-z0-9])[A-Za-z]--Users-[A-Za-z]/;
const RESERVED_DEVICE_PATTERN = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
// Root-level engine service names a first address segment must never collide
// with (engine root service files plus .git and _meta).
const ROOT_SERVICE_NAMES = new Set(['_meta', '.git', ...ROOT_RESERVED_META_NAMES]);
// Names a nested (non-first) segment must never collide with: the engine's
// CHILD_RESERVED_PATHS (a child agent may legitimately be named `decisions`,
// `checkpoints`, `checkpoint.md` or `config.json`, so those are admitted)
// plus `_meta`, which is rejected anywhere.
const NESTED_RESERVED_NAMES = new Set(['_meta', ...CHILD_RESERVED_PATHS]);
// Private/service entries inside knowledge directories: skipped silently
// (never lstat'd, read or indexed) during the recursive walk.
const PRIVATE_NESTED_NAMES = new Set([
  '_meta', 'prompts', 'prompt-journal', '.git', '.gitignore', 'node.json', 'agent.ktav', 'preamble.md',
]);
// A profile marker inside the decisions tree without charter.md is ambiguous
// (another specialist's cell missing its charter); both kinds are refused.
const PROFILE_MARKER_NAMES = new Set(['node.json', 'agent.ktav']);

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPortableRelativePath(path) {
  if (typeof path !== 'string' || path.length === 0) return false;
  if (CONTROL_PATTERN.test(path) || path.includes('\\') || path.includes(':') || path.startsWith('/') || path.endsWith('/') || path.includes('//') || ENCODED_HOME_PATTERN.test(path)) return false;
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
    if (segment.endsWith('.') || segment.endsWith(' ')) return false;
    if (RESERVED_DEVICE_PATTERN.test(segment)) return false;
  }
  return true;
}

// Translate a thrown error from the snapshot-fs primitives: a refused path is
// unsafe; every other failure means the scan cannot be completed. Exported so
// discover.js shares the same failure mapping.
export function translateFsError(what, fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof MarkdownSnapshotError && error.code === 'unsafe_path') {
      throw new PortableMemoryError('unsafe_path', error.message, error);
    }
    throw new PortableMemoryError('incomplete_scan', `${what} could not be scanned`, error);
  }
}

export function resolveRoot(agentsRoot) {
  if (typeof agentsRoot !== 'string' || agentsRoot.length === 0 || agentsRoot.includes('\u0000')) {
    throw new PortableMemoryError('invalid_root', 'agentsRoot must be a non-empty string without NUL characters');
  }
  return resolve(agentsRoot);
}

function resolvePathPrefix(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new PortableMemoryError('invalid_scope', 'options must be a plain object when provided');
  }
  const prefix = options.pathPrefix ?? DEFAULT_AGENTS_PREFIX;
  if (!isPortableRelativePath(prefix)) {
    throw new PortableMemoryError('invalid_path', 'options.pathPrefix must be a portable relative POSIX path');
  }
  return prefix;
}

function validateAddressSegment(segment, isFirst, address) {
  if (isFirst && ROOT_SERVICE_NAMES.has(segment.toLowerCase())) {
    throw new PortableMemoryError('invalid_scope', `area address ${address} collides with a root service name in its first segment`);
  }
  if (!isFirst && NESTED_RESERVED_NAMES.has(segment.toLowerCase())) {
    throw new PortableMemoryError('invalid_scope', `area address ${address} collides with a reserved cell name in a nested segment`);
  }
}

export function validateAreaAddresses(areas) {
  if (!Array.isArray(areas)) {
    throw new PortableMemoryError('invalid_scope', 'areas must be an array of specialist addresses');
  }
  const seen = new Set();
  const addresses = [];
  for (const address of areas) {
    if (typeof address !== 'string' || address.length === 0
      || CONTROL_PATTERN.test(address) || address.includes('\\')
      || address.startsWith('/') || address.endsWith('/')) {
      throw new PortableMemoryError('invalid_scope', 'area addresses must be non-empty slash-separated strings');
    }
    const segments = address.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new PortableMemoryError('invalid_scope', `area address ${address} contains an empty or traversal segment`);
    }
    for (const [index, segment] of segments.entries()) {
      const reason = unsafeSegmentReason(segment);
      if (reason !== null) {
        throw new PortableMemoryError('invalid_scope', `area address ${address} has an unsafe segment ${segment}: ${reason}`);
      }
      validateAddressSegment(segment, index === 0, address);
    }
    const key = address.toLowerCase();
    if (seen.has(key)) {
      throw new PortableMemoryError('invalid_scope', `area address ${address} is listed more than once`);
    }
    seen.add(key);
    addresses.push(address);
  }
  return addresses;
}

// Index path for a document, validated BEFORE the file is read.
function documentPath(pathPrefix, segments) {
  const path = [pathPrefix, ...segments].join('/');
  if (!isPortableRelativePath(path)) {
    throw new PortableMemoryError('invalid_path', `collected document path ${path} is not a portable relative POSIX path`);
  }
  return path;
}

function documentFromBytes(path, bytes) {
  if (!isUtf8(bytes)) {
    throw new PortableMemoryError('invalid_content', `document ${path} is not valid UTF-8`);
  }
  return { path, content: bytes.toString('utf8') };
}

function readDocument(path, file, what, verifyPath) {
  const stored = translateFsError(what, () => readRegularFileNoFollow(file, what, verifyPath));
  if (stored === null) return null;
  return documentFromBytes(path, stored.bytes);
}

// A directory carrying any entry named `charter.md` is another specialist's
// cell; the walk must never descend into it implicitly. null = not a cell.
function isCellDirectory(absDir, what) {
  return translateFsError(what, () => statEntry(join(absDir, 'charter.md'))) !== null;
}

// Recursively collect `.md` documents under one real knowledge directory.
// Optional (top-level notes/decisions/tasks) directories may be absent and
// contribute nothing; directories discovered inside a walk are required — a
// vanished one fails the whole scan. A candidate directory that is another
// cell (see checkCell) is skipped, never indexed implicitly. Everything else
// fails closed. Always returns an array.
function collectDirectoryDocuments(absDir, ancestors, segments, pathPrefix, what, optional, checkCell, decisionsTree = false) {
  const entry = translateFsError(what, () => requireDirectory(absDir, what));
  if (entry === null) {
    if (optional) return [];
    throw new PortableMemoryError('incomplete_scan', `knowledge directory ${what} vanished after listing`);
  }
  if (checkCell && isCellDirectory(absDir, what)) return [];
  const chain = [...ancestors, [absDir, entry, what]];
  let names;
  try {
    names = portableMemoryDeps.readdirSync(absDir);
  } catch (error) {
    throw new PortableMemoryError('incomplete_scan', `${what} could not be listed`, error);
  }
  names.sort(compareText);
  translateFsError(what, () => assertSameDirectories(chain));
  // A decisions-tree directory carrying a portable profile marker but no
  // charter.md cell marker is ambiguous (another specialist's cell missing its
  // charter); refuse it instead of silently collecting it as parent notes.
  if (decisionsTree && names.some((name) => PROFILE_MARKER_NAMES.has(name.toLowerCase()))) {
    throw new PortableMemoryError('conflict', `decisions directory ${what} carries a portable profile marker without a charter.md cell marker (ambiguous cell or notes); refusing to treat it as parent notes`);
  }
  const documents = [];
  for (const name of names) {
    // Private/service entries are excluded silently, before any probe.
    if (PRIVATE_NESTED_NAMES.has(name.toLowerCase())) continue;
    const childPath = join(absDir, name);
    const child = translateFsError(`${what}/${name}`, () => statEntry(childPath));
    if (child === null) {
      throw new PortableMemoryError('incomplete_scan', `entry ${name} of ${what} vanished after listing`);
    }
    if (child.isSymbolicLink() || (!child.isDirectory() && !child.isFile())) {
      throw new PortableMemoryError('unsafe_path', `entry ${name} of ${what} is a symlink or special file`);
    }
    if (child.isDirectory()) {
      documents.push(...collectDirectoryDocuments(childPath, chain, [...segments, name], pathPrefix, `${what}/${name}`, false, true, decisionsTree));
      continue;
    }
    if (!name.endsWith('.md')) continue;
    const path = documentPath(pathPrefix, [...segments, name]);
    const document = readDocument(path, childPath, name, () => assertSameDirectories(chain));
    if (document === null) {
      throw new PortableMemoryError('incomplete_scan', `document ${name} of ${what} vanished after listing`);
    }
    documents.push(document);
  }
  return documents;
}

function collectCellDocuments(root, rootEntry, address, pathPrefix) {
  const segments = address.split('/');
  let cellPath = root;
  const ancestors = [[root, rootEntry, 'agents root']];
  for (const [index, segment] of segments.entries()) {
    cellPath = join(cellPath, segment);
    const what = segments.slice(0, index + 1).join('/');
    const entry = translateFsError(what, () => requireDirectory(cellPath, segment));
    if (entry === null) {
      throw new PortableMemoryError('incomplete_scan', `area address ${address} is missing from the agents root`);
    }
    ancestors.push([cellPath, entry, what]);
  }
  const verifyAncestors = () => assertSameDirectories(ancestors);
  const documents = [];
  for (const name of PORTABLE_MEMORY_FILES) {
    const path = documentPath(pathPrefix, [...segments, name]);
    const document = readDocument(path, join(cellPath, name), name, verifyAncestors);
    if (document !== null) documents.push(document);
  }
  for (const name of PORTABLE_MEMORY_DIRECTORIES) {
    // `decisions` is a legitimate child agent name, so a top-level decisions
    // directory may itself be another cell; notes/tasks are child-reserved and
    // a charter.md inside them is just a note file.
    documents.push(...collectDirectoryDocuments(join(cellPath, name), ancestors, [...segments, name], pathPrefix, [address, name].join('/'), true, name === 'decisions', name === 'decisions'));
  }
  return documents;
}

// Pure preparation: validate root, options and addresses with NO filesystem
// access, so callers can bind other decisions (snapshot revisions, scope
// confirmation) between validation and traversal.
export function prepareMarkdownCollection(agentsRoot, areas, options = {}) {
  const root = resolveRoot(agentsRoot);
  const pathPrefix = resolvePathPrefix(options);
  const addresses = validateAreaAddresses(areas);
  return { root, pathPrefix, addresses };
}

// Walk the prepared plan against the filesystem. Fail-closed: any unsafe or
// incomplete ingredient throws before anything is published; the result is a
// deterministic `{ path, content }` array sorted by path. Selective by
// contract: only the explicitly listed areas are read, completeness is never
// claimed here.
export function collectPreparedMarkdownDocuments(plan) {
  const rootEntry = translateFsError('agents root', () => requireDirectory(plan.root, 'agents root'));
  if (rootEntry === null) {
    throw new PortableMemoryError('incomplete_scan', 'agents root is missing from the filesystem');
  }
  const documents = [];
  for (const address of plan.addresses) {
    documents.push(...collectCellDocuments(plan.root, rootEntry, address, plan.pathPrefix));
  }
  documents.sort((left, right) => compareText(left.path, right.path));
  return documents;
}

// Selective read of the explicitly listed areas. Never publishes and never
// claims completeness — for publication use sync/rebuild with a confirmed
// complete area list.
export function collectMarkdownDocuments(agentsRoot, areas, options = {}) {
  return collectPreparedMarkdownDocuments(prepareMarkdownCollection(agentsRoot, areas, options));
}
