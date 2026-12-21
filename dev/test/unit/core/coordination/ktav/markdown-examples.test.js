import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DOCUMENT_ID_PATTERN, MARKDOWN_KINDS, parseMarkdownDocument,
} from '../../../../../../skills/agent-new/assets/markdown/index.js';

test('published examples cover every kind, parse and resolve their links', () => {
  const docs = new Map();
  for (const kind of MARKDOWN_KINDS) {
    const url = new URL(`../../../../../../dev/docs/examples/markdown/${kind}.md`, import.meta.url);
    const source = readFileSync(fileURLToPath(url), 'utf8');
    const parsed = parseMarkdownDocument(source);
    assert.equal(parsed.legacy, false, kind);
    assert.equal(parsed.metadata.kind, kind);
    assert.match(parsed.id, DOCUMENT_ID_PATTERN);
    assert.equal(parsed.metadata.id, parsed.id);
    assert.ok(parsed.body.includes('# '), `${kind} example body should have a heading`);
    docs.set(parsed.id, parsed);
  }
  assert.equal(docs.size, MARKDOWN_KINDS.length);
  for (const doc of docs.values()) {
    for (const link of doc.metadata.links) {
      assert.ok(docs.has(link), `link ${link} does not resolve to an example`);
    }
    if (doc.metadata.superseded_by !== null) {
      assert.ok(docs.has(doc.metadata.superseded_by), 'superseded_by must resolve');
    }
  }
});
