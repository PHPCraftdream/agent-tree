// Shared fixtures for the knowledge-write plan tests. Plain ESM helpers only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  KNOWLEDGE_WRITE_PLAN_VERSION, KnowledgeWriteError,
  planDecisionRecord, planKnowledgeArchive, planKnowledgeLink, planKnowledgeSave,
} from '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/index.js';
import {
  MarkdownDocumentError, createMarkdownDocument, parseMarkdownDocument, serializeMetadataBlock,
} from '../../../../../../../../skills/agent-new/assets/markdown/index.js';
import { MarkdownIndexError } from '../../../../../../../../skills/agent-new/assets/markdown/derived-index.js';

export const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
export const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
export const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
export const ID_D = 'doc-44444444-4444-4444-8444-444444444444';
export const CONTEXT = { owner: 'coordination' };
export const VERIFIED = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };

export function sha(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function metadata(overrides = {}) {
  return {
    format: 1,
    id: ID_A,
    key: 'note-a',
    owner: 'coordination',
    kind: 'note',
    links: [],
    sources: [],
    superseded_by: null,
    verified: null,
    ...overrides,
  };
}

export function doc(overrides = {}, body = '# A\n') {
  return createMarkdownDocument(metadata(overrides), body);
}

export function richDoc(overrides = {}, body = null) {
  const text = body ?? '# Заголовок 🧭\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n';
  let block = serializeMetadataBlock(metadata(overrides), { eol: '\r\n' });
  block = block.replace('```ktav agent-tree-metadata\r\n', '```ktav agent-tree-metadata\r\n## комментарий\r\n');
  return '\uFEFF' + block + text;
}

export function entry(path, content) {
  return { path, content };
}

export function expectWriteError(fn, code, { cause = false } = {}) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected KnowledgeWriteError ${code}, nothing thrown`);
  assert.ok(thrown instanceof KnowledgeWriteError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.name, 'KnowledgeWriteError');
  assert.equal(thrown.code, code);
  if (cause) assert.ok(thrown.cause !== undefined, 'expected a cause');
  else assert.equal(thrown.cause, undefined, 'expected no cause');
  return thrown;
}

export function expectCode(fn, ErrorClass, code) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected ${ErrorClass.name} ${code}, nothing thrown`);
  assert.ok(thrown instanceof ErrorClass, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.code, code);
  return thrown;
}

export {
  KNOWLEDGE_WRITE_PLAN_VERSION, KnowledgeWriteError, MarkdownDocumentError, MarkdownIndexError,
  parseMarkdownDocument, planDecisionRecord, planKnowledgeArchive, planKnowledgeLink, planKnowledgeSave,
};
