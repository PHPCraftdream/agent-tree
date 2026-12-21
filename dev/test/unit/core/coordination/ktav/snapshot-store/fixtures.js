// Derived Markdown snapshot store test fixtures (split from the former
// markdown-snapshot-store.test.js so the ktav directory stays under its
// 7-entry limit). Plain ESM helper code — no test() calls.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { MARKDOWN_FORMAT, createMarkdownDocument } from '../../../../../../../skills/agent-new/assets/markdown/index.js';
import { MARKDOWN_INDEX_VERSION, buildMarkdownIndex } from '../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import {
  MARKDOWN_SNAPSHOT_FILENAME, MARKDOWN_SNAPSHOT_FORMAT, MARKDOWN_SNAPSHOT_STORE_VERSION,
  MarkdownSnapshotError, snapshotStoreDeps,
} from '../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';

export const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
export const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
export const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
export const ID_STALE = 'doc-99999999-9999-4999-8999-999999999999';
export const HEX = /^[0-9a-f]{64}$/;

export function doc(overrides = {}, body = '# Note\n') {
  return createMarkdownDocument({ format: MARKDOWN_FORMAT, id: ID_A, key: 'note-a', owner: 'coordination', kind: 'note', links: [], sources: [], superseded_by: null, verified: null, ...overrides }, body);
}

export function richDocuments() {
  return [
    { path: 'notes/legacy.md', content: '# Legacy\n' },
    { path: 'notes/broken.md', content: '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken\n' },
    { path: 'notes/x.md', content: doc({ id: ID_C, links: [ID_A, ID_STALE], superseded_by: ID_A, sources: ['src/x.js'], verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' } }) },
    { path: 'notes/y.md', content: doc({ id: ID_A, key: 'note-y', owner: '__proto__', kind: 'decision', sources: ['__proto__'] }, '# Y\n') },
    { path: 'notes/z.md', content: doc({ id: ID_A, key: 'note-z', owner: 'tests', superseded_by: ID_STALE }, '# Z\n') },
  ];
}

export const richSnapshot = () => buildMarkdownIndex(richDocuments());

export const rich2Documents = () => richDocuments().map((entry) => entry.path === 'notes/z.md' ? { path: entry.path, content: entry.content.replace('# Z', '# Z2') } : entry);

export const rich2Snapshot = () => buildMarkdownIndex(rich2Documents());

export function sha(text) { return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'); }

export function shaBytes(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

export const fileBytes = (file) => readFileSync(file);

export const envelopeFor = (snapshot) => ({ format: MARKDOWN_SNAPSHOT_FORMAT, storeVersion: MARKDOWN_SNAPSHOT_STORE_VERSION, indexVersion: MARKDOWN_INDEX_VERSION, revision: sha(JSON.stringify(snapshot)), snapshot });

export function tmpRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'ktav-snap-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function writeRawText(root, text) {
  const dir = join(root, '_meta');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, MARKDOWN_SNAPSHOT_FILENAME);
  writeFileSync(file, text);
  return file;
}

export function withDeps(overrides, fn) {
  const saved = { ...snapshotStoreDeps };
  Object.assign(snapshotStoreDeps, overrides);
  try { return fn(); } finally { Object.assign(snapshotStoreDeps, saved); }
}

export function expectSnapshotError(fn, code, { cause } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected MarkdownSnapshotError ${code}, nothing thrown`);
  assert.ok(thrown instanceof MarkdownSnapshotError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, `expected cause, message: ${thrown.message}`);
  else assert.equal(thrown.cause, undefined, `expected no cause, got: ${String(thrown.cause)}`);
  return thrown;
}

export function fakeStats({ kind = 'file', dev = 1, ino = 1, size = 0 } = {}) {
  return {
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isSymbolicLink: () => kind === 'symlink',
    dev,
    ino,
    size,
  };
}
