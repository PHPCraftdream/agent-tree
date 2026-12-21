import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MARKDOWN_FORMAT, MarkdownDocumentError, assignMarkdownId, createMarkdownDocument,
  parseMarkdownDocument, serializeMetadataBlock, updateMarkdownMetadata, validateMarkdownMetadata,
} from '../../../../../../skills/agent-new/assets/markdown/index.js';

const ID = 'doc-11111111-2222-4333-8444-555555555555';
const LINK = 'doc-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const DRIVE = ['C', ':', '\\', 'work', '\\', 'note.md'].join('');
const HOME = ['/', 'home', '/', 'alice', '/work'].join('');
const ENCODED = ['C', '--Users-', 'alice'].join('');
const UNC = ['\\\\', 'server', '\\', 'share'].join('');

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

function expectInvalid(overrides, message) {
  assert.throws(() => validateMarkdownMetadata(metadata(overrides)), (error) => {
    assert.ok(error instanceof MarkdownDocumentError, String(error));
    assert.equal(error.code, 'invalid_metadata');
    if (message !== undefined) assert.match(error.message, message);
    return true;
  });
}

test('validateMarkdownMetadata rejects malformed fields and private metadata values', () => {
  expectInvalid({ format: 2 }, /format/);
  expectInvalid({ id: `doc-${'z'.repeat(36)}` }, /stable document id/);
  expectInvalid({ key: 'Bad Key' }, /lowercase key/);
  expectInvalid({ links: [`doc-${'z'.repeat(36)}`] }, /stable document id/);
  expectInvalid({ sources: ['/abs/path'] }, /relative POSIX source path/);
  expectInvalid({ sources: ['skills/../secret'] }, /\. or \.\./);
  expectInvalid({ sources: ['skills/./file'] }, /\. or \.\./);
  expectInvalid({ sources: [ENCODED] }, /machine-specific path/);
  expectInvalid({ superseded_by: `doc-${'z'.repeat(36)}` }, /stable document id/);
  expectInvalid({ superseded_by: ID }, /document itself/);
  const invalidLabels = [
    ['line\nbreak', /control characters/],
    [DRIVE, /machine-specific path/],
    [HOME, /machine-specific path/],
    [ENCODED, /machine-specific path/],
    [UNC, /portable address or label/],
    ['team lead', /portable address or label/],
    ['../outside', /relative address/],
    ['/tmp/private', /relative address/],
    ['trailing.', /relative address/],
    ['CON', /reserved Windows device/],
    ['team/_meta', /_meta/],
  ];
  for (const [bad, pattern] of invalidLabels) {
    expectInvalid({ owner: bad }, pattern);
    expectInvalid({ verified: { at: '2026-12-21', revision: 'git-fb66293', by: bad } }, pattern);
  }
  for (const at of [
    '2026/12/21', '2026-02-31', '2025-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '0000-01-01',
  ]) {
    expectInvalid({ verified: { at, revision: 'git-fb66293', by: 'coordination' } }, /YYYY-MM-DD/);
  }
  expectInvalid({ verified: { at: '2026-12-21', revision: 'git-zzzzzzz', by: 'coordination' } }, /git-<7-40/);
  expectInvalid({ prompt: 'raw request text' });
  expectInvalid({ verified: { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination', prompt: 'x' } });
  const missing = metadata();
  delete missing.key;
  assert.throws(() => validateMarkdownMetadata(missing), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_metadata' && error.cause instanceof Error
  ));
  assert.throws(() => validateMarkdownMetadata(null), (error) => error.code === 'invalid_metadata');
  const nested = metadata({
    owner: 'координация/проверка',
    verified: { at: '2024-02-29', revision: 'git-fb66293', by: 'coordination/worker' },
  });
  assert.deepEqual(validateMarkdownMetadata(nested), nested);
  const valid = metadata();
  assert.equal(validateMarkdownMetadata(valid), valid);
});

test('malformed and unterminated service blocks refuse while plain ktav stays legacy', () => {
  const withBlock = (content) => '```ktav agent-tree-metadata\n' + content + '```\nbody\n';
  assert.throws(() => parseMarkdownDocument('```ktav agent-tree-metadata\nformat: 1\n'), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'unterminated_metadata'
  ));
  assert.throws(() => parseMarkdownDocument('```ktav agent-tree-metadata'), (error) => (
    error.code === 'unterminated_metadata'
  ));
  assert.throws(() => parseMarkdownDocument(withBlock('format: 1\nid: [\n')), (error) => {
    assert.equal(error.code, 'invalid_metadata');
    assert.ok(error.cause instanceof Error);
    assert.match(error.message, /not valid Ktav/);
    return true;
  });
  assert.throws(() => parseMarkdownDocument(withBlock('format: +1\n')), (error) => (
    error.code === 'invalid_metadata' && error.cause?.error === 'LossyScalar'
  ));
  assert.throws(() => parseMarkdownDocument(withBlock('format: 1\n')), (error) => (
    error.code === 'invalid_metadata' && error.cause instanceof Error
  ));
  const ordinary = '```ktav\nformat: +1\n```\nbody\n';
  assert.deepEqual(parseMarkdownDocument(ordinary), {
    legacy: true, metadata: null, body: ordinary, id: null,
  });
  const legacy = '# Old note\n\n```ktav\nid: fake\n```\n';
  assert.deepEqual(parseMarkdownDocument(legacy), {
    legacy: true, metadata: null, body: legacy, id: null,
  });
  const base = serializeMetadataBlock(metadata());
  const padded = base
    .replace('```ktav agent-tree-metadata\n', '```ktav agent-tree-metadata  \n')
    .replace('```\n', '```  \n') + 'body\n';
  const parsed = parseMarkdownDocument(padded);
  assert.equal(parsed.legacy, false);
  assert.equal(parsed.body, 'body\n');
});

test('service updates refuse invalid values and unsafe compound edits without touching the document', () => {
  const source = createMarkdownDocument(metadata(), '# Body\n');
  assert.throws(() => updateMarkdownMetadata(source, null), /metadata updates must be an object/);
  assert.throws(() => updateMarkdownMetadata(source, []), /metadata updates must be an object/);
  assert.throws(() => updateMarkdownMetadata(source, { kind: 'diary' }), (error) => (
    error instanceof MarkdownDocumentError
    && error.code === 'invalid_metadata'
    && error.cause instanceof Error
  ));
  assert.throws(() => updateMarkdownMetadata(source, { unknown: 1 }), (error) => (
    error.code === 'invalid_metadata' && error.cause instanceof Error
  ));
  assert.throws(() => updateMarkdownMetadata(source, { superseded_by: ID }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_metadata'
  ));

  const manual = [
    '```ktav agent-tree-metadata',
    'format: 1',
    `id: ${ID}`,
    'key: manual-doc',
    'owner: coordination',
    'kind: note',
    'links: []',
    'sources: []',
    'superseded_by: null',
    'verified: {',
    '    ## keep inside',
    '    at: 2026-12-21',
    '    revision: git-fb66293',
    '    by: coordination',
    '}',
    '```',
    '',
    '# Body',
    '',
  ].join('\n');
  assert.equal(parseMarkdownDocument(manual).id, ID);
  assert.throws(() => updateMarkdownMetadata(manual, {
    verified: { at: '2026-12-22', revision: 'git-1234567', by: 'tests' },
  }), (error) => {
    assert.ok(error instanceof MarkdownDocumentError);
    assert.equal(error.code, 'unsafe_metadata_edit');
    assert.ok(error.cause instanceof Error);
    return true;
  });

  assert.throws(() => serializeMetadataBlock(metadata({ format: 2 })), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_metadata'
  ));
  assert.throws(() => serializeMetadataBlock(metadata(), { eol: '\r' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_eol'
  ));
});

test('assignMarkdownId validates its arguments and new metadata', () => {
  assert.throws(() => assignMarkdownId('# Note\n', null), /document fields must be an object/);
  assert.throws(() => assignMarkdownId('# Note\n', []), /document fields must be an object/);
  assert.throws(() => assignMarkdownId('# Note\n', { key: 'note', owner: 'tests', kind: 'diary' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_metadata'
  ));
  assert.throws(() => assignMarkdownId('# Note\n', { key: 'note', owner: 'tests', kind: 'note' }, { id: 'bad' }), (error) => (
    error instanceof MarkdownDocumentError && error.code === 'invalid_metadata'
  ));
});
