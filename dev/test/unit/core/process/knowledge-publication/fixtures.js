// Knowledge publication test fixtures (§8, #90). Plain ESM helper code —
// no test() calls. Provides temp roots, seam overrides for snapshotFsDeps and
// knowledgePublicationDeps, and error expectations shared by the publication
// and git test files. No default global seam overrides happen at import time.
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { KnowledgePublicationError } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js';
import {
  knowledgePublicationDeps, publishDecisionRecord,
  publishKnowledgeArchive,
  publishKnowledgeLink,
  publishKnowledgeSave,
} from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/service.js';
import { knowledgeGitDeps } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/git.js';
import { repositoryDeps } from '../../../../../../skills/agent-new/assets/lib/foundation/git/repository.js';
import { MutexTimeoutError } from '../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { PortableMemoryError } from '../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/collect.js';
import { MarkdownSnapshotError, snapshotFsDeps } from '../../../../../../skills/agent-new/assets/markdown/snapshot-fs.js';

export const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
export const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
export const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
export const ID_D = 'doc-44444444-4444-4444-8444-444444444444';

export function sha(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

export function tmpRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-pub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function areaDir(root, area) {
  const dir = join(root, ...area.split('/'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function writeFile(root, relPath, content) {
  const file = join(root, ...relPath.split('/'));
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
  return file;
}

export function readFile(root, relPath) {
  return readFileSync(join(root, ...relPath.split('/')), 'utf8');
}

export function expectPubError(fn, code, { cause } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected KnowledgePublicationError ${code}, nothing thrown`);
  assert.ok(thrown instanceof KnowledgePublicationError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.name, 'KnowledgePublicationError');
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, `expected cause, message: ${thrown.message}`);
  else assert.equal(thrown.cause, undefined, `expected no cause, got: ${String(thrown.cause)}`);
  return thrown;
}

// Capture the production bindings publication.js resolves through the
// snapshotFsDeps seam so tests can delegate to the real fs inside overrides.
export function captureRealFs() {
  const fsReal = {};
  for (const key of [
    'lstatSync', 'openSync', 'readFileSync', 'writeFileSync', 'renameSync',
    'linkSync', 'unlinkSync', 'mkdirSync', 'fstatSync', 'closeSync', 'identityProven',
  ]) fsReal[key] = snapshotFsDeps[key];
  return fsReal;
}

export function withFsOverrides(overrides, fn) {
  const saved = { ...snapshotFsDeps };
  Object.assign(snapshotFsDeps, overrides);
  try { return fn(); } finally { Object.assign(snapshotFsDeps, saved); }
}

export function withServiceDeps(overrides, fn) {
  const saved = { ...knowledgePublicationDeps };
  Object.assign(knowledgePublicationDeps, overrides);
  try { return fn(); } finally { Object.assign(knowledgePublicationDeps, saved); }
}

export {
  knowledgePublicationDeps, knowledgeGitDeps, repositoryDeps,
  publishKnowledgeSave, publishKnowledgeLink, publishKnowledgeArchive,
  publishDecisionRecord,
  KnowledgePublicationError, MutexTimeoutError, PortableMemoryError,
  MarkdownSnapshotError, snapshotFsDeps, existsSync,
};
