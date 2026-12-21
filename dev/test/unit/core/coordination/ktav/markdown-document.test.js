import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DOCUMENT_ID_PATTERN, MARKDOWN_FORMAT, MARKDOWN_KINDS, MarkdownDocumentError,
  assignMarkdownId, createMarkdownDocument, parseMarkdownDocument,
  serializeMetadataBlock, updateMarkdownMetadata, validateMarkdownMetadata,
} from '../../../../../../skills/agent-new/assets/markdown/index.js';

const ID = 'doc-11111111-2222-4333-8444-555555555555';
const LINK = 'doc-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UNICODE_BODY = [
  '# Заголовок: память 🧠',
  '',
  'Текст с é, e\u0301 и эмодзи 🧭.',
  '',
  '```markdown',
  '## Heading inside a code example',
  '```ktav',
  'id: not-a-metadata-block',
  '```',
  '',
  'Хвост.',
  '',
].join('\n');

function metadata(overrides = {}) {
  return {
    format: MARKDOWN_FORMAT,
    id: ID,
    key: 'portable-memory',
    owner: 'coordination',
    kind: 'decision',
    links: [LINK],
    sources: ['skills/agent-new/assets/markdown/index.js'],
    superseded_by: null,
    verified: {
      at: '2026-12-21',
      revision: 'git-fb66293',
      by: 'coordination',
    },
    ...overrides,
  };
}

test('serializes one Ktav block and parses it back with the author body untouched', () => {
  for (const kind of MARKDOWN_KINDS) {
    const doc = metadata({ kind });
    const block = serializeMetadataBlock(doc);
    assert.ok(block.startsWith('```ktav agent-tree-metadata\n'));
    assert.ok(block.endsWith('\n```\n'));
    const parsed = parseMarkdownDocument(block + UNICODE_BODY);
    assert.equal(parsed.legacy, false);
    assert.equal(parsed.id, ID);
    assert.deepEqual(parsed.metadata, doc);
    assert.equal(parsed.body, UNICODE_BODY);
  }
  const unicode = metadata({
    owner: 'координация/проверка',
    links: [],
    sources: [],
    superseded_by: LINK,
  });
  assert.deepEqual(validateMarkdownMetadata(unicode), unicode);
  const parsed = parseMarkdownDocument(createMarkdownDocument(unicode, UNICODE_BODY));
  assert.equal(parsed.metadata.owner, 'координация/проверка');
  assert.equal(parsed.metadata.superseded_by, LINK);
  assert.deepEqual(parsed.metadata.links, []);
  assert.equal(parsed.body, UNICODE_BODY);
});

test('createMarkdownDocument keeps LF or CRLF and rejects non-string bodies', () => {
  const lf = createMarkdownDocument(metadata(), '# One\n');
  assert.ok(lf.startsWith('```ktav agent-tree-metadata\n'));
  assert.ok(lf.endsWith('```\n# One\n'));
  const crlf = createMarkdownDocument(metadata(), '# One\r\n');
  assert.ok(crlf.startsWith('```ktav agent-tree-metadata\r\n'));
  assert.ok(crlf.endsWith('```\r\n# One\r\n'));
  const explicit = createMarkdownDocument(metadata(), '# One\n', { eol: '\r\n' });
  assert.ok(explicit.startsWith('```ktav agent-tree-metadata\r\n'));
  assert.throws(() => createMarkdownDocument(metadata(), 5), /Markdown document body must be a string/);
  assert.throws(() => createMarkdownDocument(metadata(), '# One\n', { eol: '\r' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_eol'
  ));
});

test('CRLF, BOM, comments and body bytes survive service-field edits', () => {
  const doc = metadata();
  const body = '# Заметка 🧠\r\n\r\n```markdown\r\n## heading in code\r\n```\r\n\r\nТекст.\r\n';
  let block = serializeMetadataBlock(doc, { eol: '\r\n' });
  block = block.replace(
    '```ktav agent-tree-metadata\r\n',
    '```ktav agent-tree-metadata\r\n## комментарий\r\n',
  );
  const source = '\uFEFF' + block + body;
  const parsed = parseMarkdownDocument(source);
  assert.equal(parsed.legacy, false);
  assert.deepEqual(parsed.metadata, doc);
  assert.equal(parsed.body, body);

  assert.equal(updateMarkdownMetadata(source, { owner: 'coordination' }), source);
  assert.equal(updateMarkdownMetadata(source, {}), source);

  const ownerUpdated = updateMarkdownMetadata(source, { owner: 'tests' });
  assert.ok(ownerUpdated.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  assert.ok(ownerUpdated.includes('owner: tests\r\n'));
  assert.equal(ownerUpdated.endsWith(body), true);
  assert.equal(parseMarkdownDocument(ownerUpdated).metadata.owner, 'tests');

  const updated = updateMarkdownMetadata(source, {
    links: [],
    sources: ['dev/docs/knowledge/markdown.md'],
    superseded_by: LINK,
    verified: { at: '2026-12-22', revision: 'git-1234567', by: 'tests' },
    kind: 'note',
  });
  assert.equal(updated.endsWith(body), true);
  assert.ok(updated.startsWith('\uFEFF```ktav agent-tree-metadata\r\n## комментарий\r\n'));
  const reparsed = parseMarkdownDocument(updated);
  assert.deepEqual(reparsed.metadata.links, []);
  assert.deepEqual(reparsed.metadata.sources, ['dev/docs/knowledge/markdown.md']);
  assert.equal(reparsed.metadata.superseded_by, LINK);
  assert.equal(reparsed.metadata.kind, 'note');
  assert.deepEqual(reparsed.metadata.verified, {
    at: '2026-12-22', revision: 'git-1234567', by: 'tests',
  });
});

test('legacy documents read without an id and assign an id only on an explicit operation', () => {
  const legacy = '\uFEFF# Старая заметка\r\n\r\n```md\r\n## не заголовок\r\n```\r\n';
  const parsed = parseMarkdownDocument(legacy);
  assert.deepEqual(parsed, { legacy: true, metadata: null, body: legacy, id: null });
  assert.throws(() => updateMarkdownMetadata(legacy, { owner: 'tests' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'legacy_document'
  ));

  const assigned = assignMarkdownId(legacy, {
    key: 'old-note', owner: 'coordination', kind: 'note',
  }, { id: ID });
  assert.ok(assigned.startsWith('\uFEFF```ktav agent-tree-metadata\r\n'));
  assert.ok(assigned.endsWith('```\r\n' + legacy.slice(1)));
  const after = parseMarkdownDocument(assigned);
  assert.equal(after.legacy, false);
  assert.equal(after.id, ID);
  assert.deepEqual(after.metadata, metadata({
    key: 'old-note', owner: 'coordination', kind: 'note',
    links: [], sources: [], superseded_by: null, verified: null,
  }));
  assert.equal(after.body, legacy.slice(1));
  assert.throws(() => assignMarkdownId(assigned, { key: 'x', owner: 'tests', kind: 'note' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'already_has_metadata'
  ));

  const generated = assignMarkdownId('# Note\n', { key: 'note', owner: 'tests', kind: 'note' });
  const generatedDoc = parseMarkdownDocument(generated);
  assert.match(generatedDoc.id, DOCUMENT_ID_PATTERN);
  assert.notEqual(generatedDoc.id, ID);
  assert.deepEqual(validateMarkdownMetadata(generatedDoc.metadata), generatedDoc.metadata);
});

test('an ordinary ktav example at the top is legacy, readable and can receive an id', () => {
  const legacy = [
    '```ktav',
    'settings: {',
    '    port: 8080',
    '}',
    '```',
    '',
    '# Old settings note',
    '',
    'Body stays byte-for-byte.',
    '',
  ].join('\n');
  assert.deepEqual(parseMarkdownDocument(legacy), {
    legacy: true, metadata: null, body: legacy, id: null,
  });
  assert.throws(() => updateMarkdownMetadata(legacy, { owner: 'tests' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'legacy_document'
  ));
  const assigned = assignMarkdownId(legacy, {
    key: 'old-settings', owner: 'tests', kind: 'note',
  }, { id: ID });
  assert.ok(assigned.startsWith('```ktav agent-tree-metadata\n'));
  assert.ok(assigned.endsWith('```\n' + legacy));
  const after = parseMarkdownDocument(assigned);
  assert.equal(after.legacy, false);
  assert.equal(after.id, ID);
  assert.equal(after.body, legacy);
});

test('the stable id is content metadata, survives field edits and cannot be reassigned', () => {
  const source = createMarkdownDocument(metadata(), '# Body\n');
  const original = parseMarkdownDocument(source);
  assert.equal(original.id, ID);
  const updated = updateMarkdownMetadata(source, { owner: 'tests', verified: null });
  assert.equal(parseMarkdownDocument(updated).id, ID);
  assert.throws(() => updateMarkdownMetadata(source, { id: LINK }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'immutable_id'
  ));
  assert.throws(() => parseMarkdownDocument(Buffer.from('# Old')), /Markdown document source must be a string/);
  assert.throws(() => updateMarkdownMetadata(5, {}), /Markdown document source must be a string/);
  assert.throws(() => assignMarkdownId(5, {}), /Markdown document source must be a string/);
});
