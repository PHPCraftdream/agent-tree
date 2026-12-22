// Knowledge move test fixtures (§9, #92, chunk 5A). Plain ESM helper code —
// no test() calls. Provides document content builders, temp roots and
// save/restore seam overrides for knowledgeMoveDeps and knowledgeMoveGitDeps.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

import { serializeMetadataBlock } from '../../../../../../../skills/agent-new/assets/markdown/index.js';
import { KnowledgeMoveError, knowledgeMoveDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/model.js';
import { knowledgeMoveGitDeps } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/git.js';
import { KnowledgePublicationError } from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/publication.js';

export const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
export const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
export const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
export const ID_D = 'doc-44444444-4444-4444-8444-444444444444';

export const OP_ID = '22222222-2222-4222-8222-222222222222';

export const HEX_A = 'a'.repeat(64);
export const HEX_B = 'b'.repeat(64);
export const HEX_C = 'c'.repeat(64);

export function sha(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

export function tmpRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'knowledge-move-'));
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

export function exists(root, relPath) {
  try {
    readFileSync(join(root, ...relPath.split('/')));
    return true;
  } catch {
    return false;
  }
}

export function docContent({
  id, key, kind = 'note', owner = 'owner', body = '', links = [], sources = [],
  superseded_by = null, verified = null, eol,
}) {
  const metadata = { format: 1, id, key, owner, kind, links, sources, superseded_by, verified };
  return serializeMetadataBlock(metadata, eol ? { eol } : {}) + body;
}

// Fake `git ls-tree` answer: HEAD holds the probed path with an unrelated blob.
export const headEntry = (args) => ({ status: 0, stdout: `100644 blob ${'0'.repeat(40)}\t${args.at(-1)}\n` });
export const otherBlob = () => 'f'.repeat(40);

export function withDeps(overrides, fn) {
  const saved = { ...knowledgeMoveDeps };
  Object.assign(knowledgeMoveDeps, overrides);
  try { return fn(); } finally { Object.assign(knowledgeMoveDeps, saved); }
}

export function withGitDeps(overrides, fn) {
  const saved = { ...knowledgeMoveGitDeps };
  Object.assign(knowledgeMoveGitDeps, overrides);
  try { return fn(); } finally { Object.assign(knowledgeMoveGitDeps, saved); }
}

export function expectMoveError(fn, code) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected KnowledgeMoveError ${code}, nothing thrown`);
  assert.ok(thrown instanceof KnowledgeMoveError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.name, 'KnowledgeMoveError');
  assert.equal(thrown.code, code);
  return thrown;
}

export {
  knowledgeMoveDeps, knowledgeMoveGitDeps,
  KnowledgeMoveError, KnowledgePublicationError,
};
