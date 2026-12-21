import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MARKDOWN_FORMAT, createMarkdownDocument } from '../../../../../../skills/agent-new/assets/markdown/index.js';
import { MarkdownIndexError, buildMarkdownIndex } from '../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { MarkdownIntegrityError, checkMarkdownIntegrity } from '../../../../../../skills/agent-new/assets/markdown/integrity.js';

const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
const ID_STALE = 'doc-99999999-9999-4999-8999-999999999999';

function metadata(overrides = {}) {
  return { format: MARKDOWN_FORMAT, id: ID_A, key: 'note-a', owner: 'coordination', kind: 'note', links: [], sources: [], superseded_by: null, verified: null, ...overrides };
}
function markdown(overrides, body = '# Body\n') { return createMarkdownDocument(metadata(overrides), body); }
function entry(path, content, hints = {}) { return { path, content, ...hints }; }
function expectIntegrityError(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof MarkdownIntegrityError, String(error));
    assert.equal(error.code, code);
    assert.match(error.message, pattern);
    return true;
  });
}
function expectIndexError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof MarkdownIndexError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}
function withRecordHints(snapshot, hints = {}) {
  return {
    ...snapshot,
    ...hints.top,
    documents: [...snapshot.documents].reverse().map((record) => ({ ...record, ...hints.record })),
  };
}
function codes(findings) { return findings.map((finding) => finding.code); }

test('clean documents with known owners and sources and a matching snapshot pass', () => {
  const a = markdown({ id: ID_A, owner: 'coordination', sources: ['src/a.js'] }, '# A\n');
  const b = markdown({ id: ID_B, key: 'note-b', owner: 'tests', sources: ['src/b.js'] }, '# B\n');
  const documents = [entry('notes/a.md', a), entry('notes/b.md', b)];
  const snapshot = withRecordHints(buildMarkdownIndex(documents), { top: { size: 4096, mtime: 1000 }, record: { size: 120, mtime: 900, mtimeMs: 900.5 } });
  const result = checkMarkdownIntegrity(documents, { owners: ['tests', 'coordination'], sources: ['src/b.js', 'src/a.js'], snapshot });
  assert.deepEqual(result, { ok: true, findings: [] });
  const reversed = checkMarkdownIntegrity([...documents].reverse(), { owners: ['coordination', 'tests'], sources: ['src/a.js', 'src/b.js'], snapshot });
  assert.equal(JSON.stringify(reversed), JSON.stringify(result));
  assert.equal(JSON.stringify(checkMarkdownIntegrity(documents)), JSON.stringify(result));
});

test('core findings are propagated exactly once with severity error', () => {
  const a = markdown({ id: ID_A, links: [ID_A, ID_STALE], superseded_by: ID_STALE, sources: ['src/a.js'] }, '# A\n');
  const b = markdown({ id: ID_A, key: 'note-b', owner: 'tests' }, '# B\n');
  const d = markdown({ id: ID_B, key: 'note-d', superseded_by: ID_A }, '# D\n');
  const broken = '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken\n';
  const result = checkMarkdownIntegrity([entry('notes/b.md', b), entry('notes/c.md', broken), entry('notes/a.md', a), entry('notes/d.md', d)], { owners: ['coordination', 'tests'], sources: ['src/a.js'] });
  assert.deepEqual(result.findings, [
    { code: 'ambiguous_link', severity: 'error', path: 'notes/a.md', target: ID_A },
    { code: 'ambiguous_superseded_by', severity: 'error', path: 'notes/d.md', target: ID_A },
    { code: 'duplicate_id', severity: 'error', id: ID_A, paths: ['notes/a.md', 'notes/b.md'] },
    { code: 'invalid_document', severity: 'error', path: 'notes/c.md', reason: 'invalid_metadata' },
    { code: 'stale_link', severity: 'error', path: 'notes/a.md', target: ID_STALE },
    { code: 'stale_superseded_by', severity: 'error', path: 'notes/a.md', target: ID_STALE },
  ]);
  assert.deepEqual(codes(result.findings), ['ambiguous_link', 'ambiguous_superseded_by', 'duplicate_id', 'invalid_document', 'stale_link', 'stale_superseded_by']);
  assert.equal(result.ok, false);
});

test('path case conflicts are grouped with sorted paths as errors', () => {
  const a = markdown({ id: ID_A, owner: 'coordination' }, '# A\n');
  const b = markdown({ id: ID_B, key: 'note-b', owner: 'tests' }, '# B\n');
  const documents = [
    entry('other/z.md', '# Unrelated\n'),
    entry('notes/A.md', a),
    entry('notes/a.md', '# Legacy\n'),
    entry('Docs/B.md', b),
    entry('docs/b.md', '# Legacy too\n'),
  ];
  const result = checkMarkdownIntegrity(documents);
  assert.deepEqual(result.findings, [
    { code: 'path_case_conflict', severity: 'error', paths: ['Docs/B.md', 'docs/b.md'] },
    { code: 'path_case_conflict', severity: 'error', paths: ['notes/A.md', 'notes/a.md'] },
  ]);
  assert.equal(result.ok, false);
});

test('unknown owners are reported against a supplied known set and an empty set reports everyone', () => {
  const first = markdown({ id: ID_A, owner: 'ghost-one' }, '# One\n');
  const second = markdown({ id: ID_B, key: 'note-b', owner: 'ghost-two' }, '# Two\n');
  const known = markdown({ id: ID_C, key: 'note-c', owner: 'coordination' }, '# Known\n');
  const legacy = entry('notes/legacy.md', '# Legacy\n');
  const invalid = entry('notes/broken.md', '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\n');
  const documents = [legacy, invalid, entry('notes/second.md', second), entry('notes/first.md', first), entry('notes/known.md', known)];
  const result = checkMarkdownIntegrity(documents, { owners: ['coordination'] });
  assert.deepEqual(result.findings, [
    { code: 'invalid_document', severity: 'error', path: 'notes/broken.md', reason: 'invalid_metadata' },
    { code: 'unknown_owner', severity: 'error', path: 'notes/first.md', owner: 'ghost-one' },
    { code: 'unknown_owner', severity: 'error', path: 'notes/second.md', owner: 'ghost-two' },
  ]);
  assert.equal(result.ok, false);
  for (const owners of [undefined, null]) {
    assert.deepEqual(codes(checkMarkdownIntegrity(documents, { owners }).findings), ['invalid_document']);
  }
  const empty = checkMarkdownIntegrity(documents, { owners: [] });
  assert.deepEqual(empty.findings, [
    { code: 'invalid_document', severity: 'error', path: 'notes/broken.md', reason: 'invalid_metadata' },
    { code: 'unknown_owner', severity: 'error', path: 'notes/first.md', owner: 'ghost-one' },
    { code: 'unknown_owner', severity: 'error', path: 'notes/known.md', owner: 'coordination' },
    { code: 'unknown_owner', severity: 'error', path: 'notes/second.md', owner: 'ghost-two' },
  ]);
  assert.equal(empty.ok, false);
});

test('missing sources are warnings against a supplied known set and an empty set reports every source', () => {
  const doc = markdown({ id: ID_A, sources: ['src/dup.js', 'src/dup.js', 'src/known.js', 'src/missing.js'] }, '# A\n');
  const documents = [entry('notes/legacy.md', '# Legacy\n'), entry('notes/a.md', doc)];
  const result = checkMarkdownIntegrity(documents, { sources: ['src/known.js'] });
  assert.deepEqual(result.findings, [
    { code: 'missing_source', severity: 'warn', path: 'notes/a.md', source: 'src/dup.js' },
    { code: 'missing_source', severity: 'warn', path: 'notes/a.md', source: 'src/missing.js' },
  ]);
  assert.equal(result.ok, true);
  for (const sources of [undefined, null]) {
    assert.deepEqual(checkMarkdownIntegrity(documents, { sources }), { ok: true, findings: [] });
  }
  const empty = checkMarkdownIntegrity(documents, { sources: [] });
  assert.deepEqual(empty.findings, [
    { code: 'missing_source', severity: 'warn', path: 'notes/a.md', source: 'src/dup.js' },
    { code: 'missing_source', severity: 'warn', path: 'notes/a.md', source: 'src/known.js' },
    { code: 'missing_source', severity: 'warn', path: 'notes/a.md', source: 'src/missing.js' },
  ]);
  assert.equal(empty.ok, true);
});

test('a JSON round-tripped snapshot with non-null verified still matches', () => {
  const verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };
  const documents = [
    entry('notes/a.md', markdown({ id: ID_A, owner: 'coordination', sources: ['src/a.js'], verified }, '# A\n')),
    entry('notes/b.md', markdown({ id: ID_B, key: 'note-b', owner: 'tests', sources: ['src/b.js'] }, '# B\n')),
  ];
  const snapshot = buildMarkdownIndex(documents);
  const roundTripped = JSON.parse(JSON.stringify(snapshot));
  assert.notEqual(roundTripped, snapshot);
  const recordA = roundTripped.documents.find((record) => record.path === 'notes/a.md');
  assert.notEqual(recordA.verified, snapshot.documents.find((record) => record.path === 'notes/a.md').verified);
  assert.deepEqual(recordA.verified, verified);
  assert.deepEqual(checkMarkdownIntegrity(documents, { owners: ['coordination', 'tests'], sources: ['src/a.js', 'src/b.js'], snapshot: roundTripped }), { ok: true, findings: [] });
});

test('snapshot matches ignore hints and record order and stat hints never prove freshness', () => {
  const body = '# Alpha\n';
  const staleBody = '# Alphb\n';
  assert.equal(body.length, staleBody.length);
  const good = markdown({ id: ID_A, sources: ['src/a.js'] }, body);
  const hints = { size: 200, mtime: 1234, mtimeMs: 1234.5 };
  const documents = [entry('notes/a.md', good, hints), entry('notes/b.md', markdown({ id: ID_B, key: 'note-b', owner: 'tests' }, body), hints)];
  const snapshot = withRecordHints(buildMarkdownIndex(documents), { top: { size: 4096 }, record: hints });
  assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot }), { ok: true, findings: [] });
  const staleDocuments = [documents[0], entry('notes/b.md', markdown({ id: ID_B, key: 'note-b', owner: 'tests' }, staleBody), hints)];
  const mismatch = checkMarkdownIntegrity(staleDocuments, { snapshot });
  assert.deepEqual(mismatch.findings, [{ code: 'index_mismatch', severity: 'error' }]);
  assert.equal(mismatch.ok, false);
});

test('snapshot mismatches cover changed contract fields and malformed snapshots', () => {
  const documents = [
    entry('notes/a.md', markdown({ id: ID_A, sources: ['src/a.js'] }, '# A\n')),
    entry('notes/b.md', markdown({ id: ID_B, key: 'note-b', owner: 'tests' }, '# B\n')),
  ];
  const base = buildMarkdownIndex(documents);
  const hints = { size: 1, mtime: 2, mtimeMs: 3 };
  const valid = withRecordHints(base, { top: hints, record: hints });
  assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: valid }), { ok: true, findings: [] });
  assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: { ...valid, documents: [valid.documents[1], valid.documents[0]] } }), { ok: true, findings: [] });
  assert.deepEqual(codes(checkMarkdownIntegrity(documents).findings), []);
  assert.deepEqual(codes(checkMarkdownIntegrity(documents, { snapshot: null }).findings), []);
  assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: { ...valid, version: 2 } }).findings, [{ code: 'index_mismatch', severity: 'error' }]);
  assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: { ...valid, backlinks: { [ID_B]: ['notes/a.md'] } } }).findings, [{ code: 'index_mismatch', severity: 'error' }]);
  assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: { ...valid, findings: [{ code: 'stale_link', path: 'notes/a.md', target: ID_STALE }] } }).findings, [{ code: 'index_mismatch', severity: 'error' }]);
  for (const records of [
    base.documents.map((record) => ({ ...record, key: 'tampered' })),
    base.documents.map((record) => ({ ...record, contentHash: '0'.repeat(64) })),
    base.documents.map((record, index) => (index === 0 ? { ...record, path: 5 } : record)),
    base.documents.map((record, index) => (index === 0 ? null : record)),
    base.documents.map((record, index) => (index === 0 ? 5 : record)),
  ]) {
    assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: { ...valid, documents: records } }).findings, [{ code: 'index_mismatch', severity: 'error' }]);
  }
  for (const malformed of ['snapshot', 5, [], {}, { ...valid, documents: 'nope' }]) {
    assert.deepEqual(checkMarkdownIntegrity(documents, { snapshot: malformed }).findings, [{ code: 'index_mismatch', severity: 'error' }]);
  }
});

test('combined findings are sorted deterministically and never leak document bodies', () => {
  const secret = 'SECRET-BODY-MARKER';
  const doc = markdown({ id: ID_A, owner: 'ghost', links: [ID_STALE], sources: ['src/x.js'] }, `# ${secret}\n`);
  const documents = [entry('notes/A.md', doc), entry('comb/other.md', '# Other\n'), entry('notes/a.md', '# Legacy\n')];
  const snapshot = { ...buildMarkdownIndex([]), documents: [] };
  const options = { owners: ['real'], sources: ['src/y.js'], snapshot };
  const result = checkMarkdownIntegrity(documents, options);
  assert.deepEqual(result.findings, [
    { code: 'index_mismatch', severity: 'error' },
    { code: 'missing_source', severity: 'warn', path: 'notes/A.md', source: 'src/x.js' },
    { code: 'path_case_conflict', severity: 'error', paths: ['notes/A.md', 'notes/a.md'] },
    { code: 'stale_link', severity: 'error', path: 'notes/A.md', target: ID_STALE },
    { code: 'unknown_owner', severity: 'error', path: 'notes/A.md', owner: 'ghost' },
  ]);
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(checkMarkdownIntegrity([...documents].reverse(), { ...options, owners: ['real'], sources: ['src/y.js'], snapshot })), JSON.stringify(result));
  assert.equal(JSON.stringify(result).includes(secret), false);
  let message = '';
  try {
    checkMarkdownIntegrity(documents, 'bad');
  } catch (error) {
    message = error.message;
  }
  assert.equal(message.includes(secret), false);
});

test('invalid documents and options are refused or delegated to the core', () => {
  assert.deepEqual(checkMarkdownIntegrity([], null), { ok: true, findings: [] });
  for (const options of ['x', 5, []]) {
    expectIntegrityError(() => checkMarkdownIntegrity([], options), 'invalid_options', /options must be an object/);
  }
  for (const [name, value] of [['owners', 5], ['owners', ['ok', '']], ['owners', ['ok', 5]], ['sources', {}], ['sources', ['']], ['sources', [null]]]) {
    expectIntegrityError(() => checkMarkdownIntegrity([], { [name]: value }), 'invalid_options', new RegExp(`options\\.${name} must be an array of non-empty strings`));
  }
  expectIndexError(() => checkMarkdownIntegrity(null), 'invalid_documents');
  expectIndexError(() => checkMarkdownIntegrity([null]), 'invalid_documents');
  expectIndexError(() => checkMarkdownIntegrity([{ path: 5, content: '' }]), 'invalid_path');
  expectIndexError(() => checkMarkdownIntegrity([entry('notes/a.md', ''), entry('notes/a.md', '')]), 'duplicate_path');
  const legacy = entry('notes/legacy.md', '# Legacy\n');
  const invalid = entry('notes/broken.md', '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\n');
  const result = checkMarkdownIntegrity([legacy, invalid], { owners: ['coordination'], sources: ['src/a.js'] });
  assert.deepEqual(codes(result.findings), ['invalid_document']);
});
