// Pure compute-contract tests for the knowledge impact mapper (impact.js).
// Covers only computeKnowledgeImpact: exact result shape, deterministic
// ordering, rename (both endpoints) and copy (destination-only) coverage,
// ambiguous IDs, integrity propagation and
// options pass-through, prototype-name safety, unusual git names, empty
// baselines and the full invalid_changes validation matrix. No git, no fs,
// no seams — pure inputs only. Git adapter tests live in impact-git.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeKnowledgeImpact, KnowledgeImpactError } from
  '../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/impact.js';
import { MarkdownIndexError } from '../../../../../../../../skills/agent-new/assets/markdown/derived-index.js';
import { MarkdownIntegrityError, checkMarkdownIntegrity } from '../../../../../../../../skills/agent-new/assets/markdown/integrity.js';
import { ID_A, ID_B, ID_C, doc } from './fixtures.js';

const VERIFIED_A = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };
const VERIFIED_B = { at: '2026-12-01', revision: 'git-abc1234', by: 'backend' };

function expectChangesError(fn, position) {
  let thrown;
  try { fn(); } catch (error) { thrown = error; }
  assert.ok(thrown, `expected KnowledgeImpactError, nothing thrown`);
  assert.ok(thrown instanceof KnowledgeImpactError, `wrong error type: ${String(thrown)}`);
  assert.equal(thrown.name, 'KnowledgeImpactError');
  assert.equal(thrown.code, 'invalid_changes');
  if (position !== undefined) assert.ok(thrown.message.includes(`changes[${position}]`), thrown.message);
  return thrown;
}

test('core mapping contract: exact deterministic result over unsorted mixed changes', () => {
  const documents = () => [
    { path: 'notes/legacy.md', content: '# Legacy note\n' },
    { path: 'notes/c.md', content: doc({ id: ID_C, key: 'note-c', owner: 'backend', kind: 'decision', sources: ['src/c.js'] }, '# C\n') },
    { path: 'notes/a.md', content: doc({ id: ID_A, key: 'note-a', owner: 'coordination', sources: ['src/a.js'], verified: VERIFIED_A }, '# A\n') },
    { path: 'notes/b.md', content: doc({ id: ID_B, key: 'note-b', owner: 'backend', sources: ['src/b.js', 'src/a.js'], verified: VERIFIED_B }, '# B\n') },
  ];
  const changes = () => [
    { kind: 'added', path: 'src/d.js', from: null },
    { kind: 'modified', path: 'src/a.js', from: null },
    { kind: 'renamed', path: 'src/new.js', from: 'src/old.js' },
    { kind: 'deleted', path: 'src/c.js', from: null },
    { kind: 'modified', path: 'src/a.js', from: null },
  ];
  const docs = documents();
  const listed = changes();
  const docsJson = JSON.stringify(docs);
  const changesJson = JSON.stringify(listed);
  const result = computeKnowledgeImpact(docs, listed);

  assert.equal(result.version, 1);
  assert.equal(result.ok, true);
  assert.deepEqual(result.integrity, { ok: true, findings: [] });
  assert.deepEqual(result.documents, [
    { path: 'notes/a.md', id: ID_A, owner: 'coordination', kind: 'note', ambiguous: false, verified: VERIFIED_A, matchedSources: ['src/a.js'] },
    { path: 'notes/b.md', id: ID_B, owner: 'backend', kind: 'note', ambiguous: false, verified: VERIFIED_B, matchedSources: ['src/a.js'] },
    { path: 'notes/c.md', id: ID_C, owner: 'backend', kind: 'decision', ambiguous: false, verified: null, matchedSources: ['src/c.js'] },
  ]);
  assert.deepEqual(result.owners, ['backend', 'coordination']);
  assert.deepEqual(result.changes, [
    { kind: 'modified', path: 'src/a.js', from: null, documents: ['notes/a.md', 'notes/b.md'], owners: ['backend', 'coordination'] },
    { kind: 'deleted', path: 'src/c.js', from: null, documents: ['notes/c.md'], owners: ['backend'] },
    { kind: 'added', path: 'src/d.js', from: null, documents: [], owners: [] },
    { kind: 'renamed', path: 'src/new.js', from: 'src/old.js', documents: [], owners: [] },
  ]);
  assert.deepEqual(result.unlinkedPaths, ['src/d.js', 'src/new.js', 'src/old.js']);
  assert.deepEqual(result.findings, [
    { code: 'possibly_stale', severity: 'warn', path: 'notes/a.md', owner: 'coordination' },
    { code: 'possibly_stale', severity: 'warn', path: 'notes/b.md', owner: 'backend' },
    { code: 'possibly_stale', severity: 'warn', path: 'notes/c.md', owner: 'backend' },
  ]);

  // Inputs are never mutated.
  assert.equal(JSON.stringify(docs), docsJson);
  assert.equal(JSON.stringify(listed), changesJson);
  assert.equal(JSON.stringify(result.documents[0].verified), JSON.stringify(VERIFIED_A));
  // Deterministic under input order reversal.
  const reversed = computeKnowledgeImpact(documents().reverse(), changes().reverse());
  assert.equal(JSON.stringify(reversed), JSON.stringify(result));
});

test('rename involves both paths; copy affects only the destination path', () => {
  const documents = [
    { path: 'notes/old.md', content: doc({ id: ID_A, key: 'note-old', owner: 'old-owner', sources: ['src/old.js'] }, '# Old\n') },
    { path: 'notes/keep.md', content: doc({ id: ID_B, key: 'note-keep', owner: 'keep-owner', sources: ['src/keep.js'] }, '# Keep\n') },
    { path: 'notes/copy.md', content: doc({ id: ID_C, key: 'note-copy', owner: 'copy-owner', sources: ['src/copy-src.js'] }, '# Copy\n') },
  ];
  const result = computeKnowledgeImpact(documents, [
    { kind: 'copied', path: 'src/keep-copy.js', from: 'src/keep.js' },
    { kind: 'renamed', path: 'src/new.js', from: 'src/old.js' },
    { kind: 'copied', path: 'src/copy-dest.js', from: 'src/copy-src.js' },
    { kind: 'copied', path: 'src/uncited-copy.js', from: 'src/uncited-src.js' },
    { kind: 'modified', path: 'src/keep.js' },
    { kind: 'deleted', path: 'src/unlinked.js' },
  ]);
  assert.equal(result.ok, true);
  // A copy alone never stales the citing document; the separate `modified`
  // of src/keep.js is what pulls notes/keep.md in (and only via that source).
  // notes/copy.md is not affected: its cited source is only a copy source.
  assert.deepEqual(result.documents, [
    { path: 'notes/keep.md', id: ID_B, owner: 'keep-owner', kind: 'note', ambiguous: false, verified: null, matchedSources: ['src/keep.js'] },
    { path: 'notes/old.md', id: ID_A, owner: 'old-owner', kind: 'note', ambiguous: false, verified: null, matchedSources: ['src/old.js'] },
  ]);
  assert.deepEqual(result.owners, ['keep-owner', 'old-owner']);
  const byPath = new Map(result.changes.map((change) => [change.path, change]));
  assert.deepEqual(byPath.get('src/copy-dest.js'),
    { kind: 'copied', path: 'src/copy-dest.js', from: 'src/copy-src.js', documents: [], owners: [] });
  assert.deepEqual(byPath.get('src/keep-copy.js'),
    { kind: 'copied', path: 'src/keep-copy.js', from: 'src/keep.js', documents: [], owners: [] });
  assert.deepEqual(byPath.get('src/uncited-copy.js'),
    { kind: 'copied', path: 'src/uncited-copy.js', from: 'src/uncited-src.js', documents: [], owners: [] });
  assert.deepEqual(byPath.get('src/keep.js'),
    { kind: 'modified', path: 'src/keep.js', from: null, documents: ['notes/keep.md'], owners: ['keep-owner'] });
  assert.deepEqual(byPath.get('src/new.js'),
    { kind: 'renamed', path: 'src/new.js', from: 'src/old.js', documents: ['notes/old.md'], owners: ['old-owner'] });
  assert.deepEqual(byPath.get('src/unlinked.js'),
    { kind: 'deleted', path: 'src/unlinked.js', from: null, documents: [], owners: [] });
  // Copy sources never enter unlinkedPaths through the copy itself.
  assert.deepEqual(result.unlinkedPaths,
    ['src/copy-dest.js', 'src/keep-copy.js', 'src/new.js', 'src/uncited-copy.js', 'src/unlinked.js']);
  for (const source of ['src/copy-src.js', 'src/uncited-src.js', 'src/keep.js']) {
    assert.equal(result.unlinkedPaths.includes(source), false, `${source} must not be unlinked`);
  }
  assert.deepEqual(result.findings, [
    { code: 'possibly_stale', severity: 'warn', path: 'notes/keep.md', owner: 'keep-owner' },
    { code: 'possibly_stale', severity: 'warn', path: 'notes/old.md', owner: 'old-owner' },
  ]);
});

test('ambiguous duplicate IDs stay separate and force ok:false via integrity, not staleness', () => {
  const documents = [
    { path: 'notes/p.md', content: doc({ id: ID_A, key: 'note-p', owner: 'frontend', sources: ['src/dup.js'] }, '# P\n') },
    { path: 'notes/q.md', content: doc({ id: ID_A, key: 'note-q', owner: 'backend', sources: ['src/dup.js'] }, '# Q\n') },
  ];
  const result = computeKnowledgeImpact(documents, [{ kind: 'modified', path: 'src/dup.js' }]);
  assert.equal(result.documents.length, 2);
  assert.deepEqual(result.documents.map((record) => record.path), ['notes/p.md', 'notes/q.md']);
  for (const record of result.documents) {
    assert.equal(record.ambiguous, true);
    assert.equal(record.id, ID_A);
    assert.deepEqual(record.matchedSources, ['src/dup.js']);
  }
  assert.deepEqual(result.owners, ['backend', 'frontend']);
  const duplicate = result.integrity.findings.find((finding) => finding.code === 'duplicate_id');
  assert.ok(duplicate, 'duplicate_id finding expected');
  assert.equal(duplicate.severity, 'error');
  assert.deepEqual(duplicate.paths, ['notes/p.md', 'notes/q.md']);
  assert.equal(result.integrity.ok, false);
  assert.equal(result.ok, false);
  assert.deepEqual(result.findings.filter((finding) => finding.code === 'possibly_stale'), [
    { code: 'possibly_stale', severity: 'warn', path: 'notes/p.md', owner: 'frontend' },
    { code: 'possibly_stale', severity: 'warn', path: 'notes/q.md', owner: 'backend' },
  ]);
});

test('integrity warnings vs structural errors, options pass-through and input validation', () => {
  const documents = [
    { path: 'notes/g.md', content: doc({ id: ID_A, key: 'note-g', owner: 'ghost', sources: ['src/missing.js'] }, '# G\n') },
  ];
  const strict = computeKnowledgeImpact(documents, [{ kind: 'modified', path: 'src/missing.js' }],
    { owners: ['backend'], sources: ['src/a.js'] });
  const expectedIntegrity = checkMarkdownIntegrity(documents, { owners: ['backend'], sources: ['src/a.js'] });
  assert.deepEqual(strict.integrity, expectedIntegrity);
  assert.equal(strict.integrity.ok, false);
  assert.equal(strict.ok, false);
  assert.deepEqual(strict.findings, [
    { code: 'missing_source', severity: 'warn', path: 'notes/g.md', source: 'src/missing.js' },
    { code: 'possibly_stale', severity: 'warn', path: 'notes/g.md', owner: 'ghost' },
    { code: 'unknown_owner', severity: 'error', path: 'notes/g.md', owner: 'ghost' },
  ]);

  const known = computeKnowledgeImpact(documents, [{ kind: 'modified', path: 'src/missing.js' }],
    { owners: ['ghost'], sources: ['src/missing.js'] });
  assert.deepEqual(known.integrity, checkMarkdownIntegrity(documents, { owners: ['ghost'], sources: ['src/missing.js'] }));
  assert.equal(known.integrity.ok, true);
  assert.equal(known.ok, true);
  assert.deepEqual(known.findings,
    [{ code: 'possibly_stale', severity: 'warn', path: 'notes/g.md', owner: 'ghost' }]);

  assert.throws(() => computeKnowledgeImpact(documents, [], { owners: 'backend' }), (error) => {
    assert.ok(error instanceof MarkdownIntegrityError);
    assert.equal(error.code, 'invalid_options');
    return true;
  });
  assert.throws(() => computeKnowledgeImpact(documents, [], { sources: [42] }), (error) => {
    assert.ok(error instanceof MarkdownIntegrityError);
    assert.equal(error.code, 'invalid_options');
    return true;
  });
  assert.throws(() => computeKnowledgeImpact('not-an-array', []), (error) => {
    assert.ok(error instanceof MarkdownIndexError);
    assert.equal(error.code, 'invalid_documents');
    return true;
  });
});

test('__proto__ own keys link safely; unusual unlinked git names are accepted and sorted', () => {
  const documents = [
    { path: 'notes/proto.md', content: doc({ id: ID_A, key: 'note-proto', owner: '__proto__', sources: ['__proto__'] }, '# Proto\n') },
  ];
  const result = computeKnowledgeImpact(documents, [{ kind: 'modified', path: '__proto__' }]);
  assert.deepEqual(result.documents, [{
    path: 'notes/proto.md', id: ID_A, owner: '__proto__', kind: 'note',
    ambiguous: false, verified: null, matchedSources: ['__proto__'],
  }]);
  assert.deepEqual(result.owners, ['__proto__']);
  assert.deepEqual(result.unlinkedPaths, []);
  assert.deepEqual(result.changes, [{
    kind: 'modified', path: '__proto__', from: null,
    documents: ['notes/proto.md'], owners: ['__proto__'],
  }]);
  assert.equal(({}).polluted, undefined);
  assert.equal(JSON.parse(JSON.stringify({})).polluted, undefined);

  const oddPaths = ['with space.js', 'docs/кириллица.md', 'quoted"file.js', 'multi\nline.js', '-leading-dash.js'];
  const odd = computeKnowledgeImpact([], oddPaths.map((path) => ({ kind: 'added', path })));
  assert.deepEqual(odd.unlinkedPaths, [...oddPaths].sort());
  assert.deepEqual(odd.findings, []);
  assert.equal(odd.ok, true);
  const again = computeKnowledgeImpact([], oddPaths.slice().reverse().map((path) => ({ kind: 'added', path })));
  assert.equal(JSON.stringify(again), JSON.stringify(odd));
});

test('empty baselines produce exact empty results', () => {
  assert.deepEqual(computeKnowledgeImpact([], []), {
    version: 1, ok: true, findings: [], integrity: { ok: true, findings: [] },
    documents: [], owners: [], changes: [], unlinkedPaths: [],
  });
  const deleted = computeKnowledgeImpact([], [{ kind: 'deleted', path: 'src/x.js' }]);
  assert.equal(deleted.ok, true);
  assert.deepEqual(deleted.owners, []);
  assert.deepEqual(deleted.documents, []);
  assert.deepEqual(deleted.findings, []);
  assert.deepEqual(deleted.changes,
    [{ kind: 'deleted', path: 'src/x.js', from: null, documents: [], owners: [] }]);
  assert.deepEqual(deleted.unlinkedPaths, ['src/x.js']);
});

test('invalid_changes validation matrix refuses every malformed shape', () => {
  expectChangesError(() => computeKnowledgeImpact([], 'renamed'), undefined);
  expectChangesError(() => computeKnowledgeImpact([], [null]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [['modified', 'src/a.js']]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [42]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ path: 'src/a.js' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'touched', path: 'src/a.js' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'modified', path: 'src/a.js', from: 'src/old.js' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'renamed', path: 'src/a.js' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'copied', path: 'src/a.js', from: '' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'renamed', path: 'src/a.js', from: 'a\u0000b' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'renamed', path: 'src/a.js', from: 'src/a.js' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'added', path: '' }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'deleted', path: 42 }]), 0);
  expectChangesError(() => computeKnowledgeImpact([], [{ kind: 'modified', path: 'a\u0000b' }]), 0);
  // A valid non-rename entry may omit `from` (normalised to null) — deduped exact duplicate.
  const result = computeKnowledgeImpact([], [{ kind: 'modified', path: 'src/a.js', from: null }, { kind: 'modified', path: 'src/a.js' }]);
  assert.deepEqual(result.changes, [{ kind: 'modified', path: 'src/a.js', from: null, documents: [], owners: [] }]);
  assert.deepEqual(result.unlinkedPaths, ['src/a.js']);
});
