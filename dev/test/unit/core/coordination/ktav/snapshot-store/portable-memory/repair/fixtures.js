// Shared fixtures for the portable-memory repair tests (repair.js, #84).
// Plain ESM helper code — no test() calls and no external side effects.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ID_A, ID_B, ID_C, ID_STALE, areaFiles, doc, envelopeFor, expectMemoryError,
  expectStoreError, fakeStats, fileBytes, markdownSnapshotPath, portableMemoryDeps,
  readMarkdownSnapshot, realLstat, realReaddir, sha, snapshotStoreDeps, tmpRoot,
  withOverrides, writeRawText,
} from '../fixtures.js';
import { buildMarkdownIndex, syncMarkdownIndex } from '../../../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { publishMarkdownSnapshot } from '../../../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import {
  MARKDOWN_REPAIR_PLAN_VERSION, applyMarkdownRepair, previewMarkdownRepair,
} from '../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/repair.js';
import { collectMarkdownDocuments } from '../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';

export {
  ID_A, ID_B, ID_C, ID_STALE, MARKDOWN_REPAIR_PLAN_VERSION, applyMarkdownRepair,
  areaFiles, buildMarkdownIndex, collectMarkdownDocuments, doc, envelopeFor,
  existsSync, expectMemoryError, expectStoreError, fakeStats, fileBytes, join,
  markdownSnapshotPath, mkdirSync, portableMemoryDeps, previewMarkdownRepair,
  publishMarkdownSnapshot, readFileSync, readMarkdownSnapshot, realLstat,
  realReaddir, sha, snapshotStoreDeps, syncMarkdownIndex, tmpRoot, withOverrides,
  writeFileSync, writeRawText,
};

export const COMPLETE = Object.freeze({ completeAreas: true });
export const HEX64 = /^[0-9a-f]{64}$/;

const ID_D = 'doc-44444444-4444-4444-8444-444444444444';

export const shaText = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

export function buildTree(root) {
  areaFiles(root, 'coord', {
    'charter.md': doc({ id: ID_A, key: 'charter', kind: 'charter' }, '# Charter\n'),
    'checkpoint.md': doc({ id: ID_B, key: 'checkpoint', kind: 'checkpoint' }, '# Checkpoint\n'),
    'notes/a.md': doc({ id: ID_C, key: 'note-a', kind: 'note', links: [ID_A], sources: ['src/a.js'] }, '# Note A\n'),
    'tasks/done/old.md': '# Legacy task\n',
    'prompts/p.md': 'PRIVATE-PROMPT-MARKER',
    'prompt-journal/pj.md': 'PRIVATE-JOURNAL-MARKER',
    'node.json': '{"secret":"PRIVATE-NODE-MARKER"}',
  });
}

export function buildOtherTree(root) {
  areaFiles(root, 'other', {
    'charter.md': doc({ id: ID_D, key: 'other-charter', kind: 'charter', owner: 'tests' }, '# Other\n'),
    'notes/sibling.md': '# Sibling\n',
  });
}

export function buildFullTree(root) {
  buildTree(root);
  buildOtherTree(root);
}

export function canonicalIndex(root, areas = ['coord']) {
  return buildMarkdownIndex(collectMarkdownDocuments(root, areas));
}

export function addedChanges(documents) {
  return syncMarkdownIndex(buildMarkdownIndex([]), documents).changes;
}

export function withWriteForbidden(fn) {
  const forbidden = () => { throw new Error('repair must not write'); };
  return withOverrides({
    store: {
      writeFileSync: forbidden,
      renameSync: forbidden,
      mkdirSync: forbidden,
      unlinkSync: forbidden,
    },
  }, fn);
}

export function assertNoLeak(value, forbidden) {
  const text = JSON.stringify(value);
  for (const needle of forbidden) {
    assert.equal(text.includes(needle), false, 'result exposes a forbidden value');
  }
}
