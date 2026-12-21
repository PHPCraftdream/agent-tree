// Shared fixtures for the portable-memory collect/sync tests. Plain ESM
// helper code — no test() calls. Real fs bindings are captured at module
// load, BEFORE any test overrides the snapshot-store/portable-memory seams.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  DEFAULT_AGENTS_PREFIX, PORTABLE_MEMORY_DIRECTORIES, PORTABLE_MEMORY_FILES,
  PortableMemoryError, collectMarkdownDocuments, portableMemoryDeps,
  rebuildMarkdownMemory, syncMarkdownMemory,
} from '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';
import {
  MarkdownSnapshotError, markdownSnapshotPath, readMarkdownSnapshot, snapshotStoreDeps,
} from '../../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  ID_A, ID_B, ID_C, ID_STALE, doc, envelopeFor, expectSnapshotError, fakeStats,
  fileBytes, sha, tmpRoot, writeRawText,
} from '../fixtures.js';

export {
  DEFAULT_AGENTS_PREFIX, ID_A, ID_B, ID_C, ID_STALE, PORTABLE_MEMORY_DIRECTORIES,
  PORTABLE_MEMORY_FILES, PortableMemoryError, MarkdownSnapshotError,
  collectMarkdownDocuments, doc, envelopeFor, fakeStats, fileBytes, join,
  markdownSnapshotPath, portableMemoryDeps, readMarkdownSnapshot, rebuildMarkdownMemory,
  sha, snapshotStoreDeps, syncMarkdownMemory, tmpRoot, writeRawText,
};
// expectSnapshotError is re-exported under a distinct name so memory tests
// never confuse it with expectMemoryError below.
export { expectSnapshotError as expectStoreError };

// Real bindings captured before any seam override, so wrappers can delegate.
export const realLstat = snapshotStoreDeps.lstatSync;
export const realOpen = snapshotStoreDeps.openSync;
export const realReaddir = portableMemoryDeps.readdirSync;
export const realWithMutexAt = snapshotStoreDeps.withMutexAt;

export function expectMemoryError(fn, code, { cause } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected PortableMemoryError ${code}, nothing thrown`);
  assert.ok(thrown instanceof PortableMemoryError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.name, 'PortableMemoryError');
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, `expected cause, message: ${thrown.message}`);
  else assert.equal(thrown.cause, undefined, `expected no cause, got: ${String(thrown.cause)}`);
  return thrown;
}

// Write a { posixRelativePath: string|Buffer } map under base (mkdir -p).
export function writeTree(base, files) {
  mkdirSync(base, { recursive: true });
  for (const [relative, content] of Object.entries(files)) {
    const segments = relative.split('/');
    mkdirSync(join(base, ...segments.slice(0, -1)), { recursive: true });
    writeFileSync(join(base, ...segments), content);
  }
  return base;
}

export const areaFiles = (root, address, files) => writeTree(join(root, ...address.split('/')), files);

// Override both seams for the duration of fn, restoring saved copies (which
// keep identityProven/withMutexAt) afterwards.
export function withOverrides({ store = {}, memory = {} }, fn) {
  const savedStore = { ...snapshotStoreDeps };
  const savedMemory = { ...portableMemoryDeps };
  Object.assign(snapshotStoreDeps, store);
  Object.assign(portableMemoryDeps, memory);
  try { return fn(); } finally {
    Object.assign(snapshotStoreDeps, savedStore);
    Object.assign(portableMemoryDeps, savedMemory);
  }
}
