import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MARKDOWN_FORMAT, createMarkdownDocument } from '../../../../../../skills/agent-new/assets/markdown/index.js';
import {
  MARKDOWN_INDEX_VERSION, MarkdownIndexError, buildMarkdownIndex, syncMarkdownIndex,
} from '../../../../../../skills/agent-new/assets/markdown/derived-index.js';

const ID_A = 'doc-11111111-1111-4111-8111-111111111111';
const ID_B = 'doc-22222222-2222-4222-8222-222222222222';
const ID_C = 'doc-33333333-3333-4333-8333-333333333333';
const ID_D = 'doc-44444444-4444-4444-8444-444444444444';
const ID_STALE = 'doc-99999999-9999-4999-8999-999999999999';

function metadata(overrides = {}) {
  return { format: MARKDOWN_FORMAT, id: ID_A, key: 'note-a', owner: 'coordination', kind: 'note', links: [], sources: [], superseded_by: null, verified: null, ...overrides };
}
function markdown(overrides, body = '# Body\n') { return createMarkdownDocument(metadata(overrides), body); }
function hashOf(content) { return createHash('sha256').update(content, 'utf8').digest('hex'); }
function entry(path, content) { return { path, content }; }
function byPath(index) { return new Map(index.documents.map((document) => [document.path, document])); }
function assertSameAsRebuild(previousIndex, documents) {
  const result = syncMarkdownIndex(previousIndex, documents);
  const rebuilt = buildMarkdownIndex(documents);
  assert.deepEqual(result.index, rebuilt);
  assert.equal(JSON.stringify(result.index), JSON.stringify(rebuilt));
  return result;
}
function expectError(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof MarkdownIndexError, String(error));
    assert.equal(error.code, code);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

test('buildMarkdownIndex indexes metadata and legacy documents with canonical relations', () => {
  const verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };
  const contentA = markdown({ id: ID_A, links: [ID_B, ID_B], sources: ['dev/src/a.js', 'lib/x.js'], verified }, '# A\n');
  const contentB = markdown({ id: ID_B, key: 'note-b', owner: 'tests', kind: 'decision', sources: ['dev/src/a.js'], superseded_by: ID_A }, '# B\n');
  const contentLegacy = '# Legacy note\n';
  const documents = [entry('notes/legacy.md', contentLegacy), entry('notes/b.md', contentB), entry('notes/a.md', contentA)];
  const index = buildMarkdownIndex(documents);
  assert.equal(index.version, MARKDOWN_INDEX_VERSION);
  assert.deepEqual(index.documents.map((document) => document.path), ['notes/a.md', 'notes/b.md', 'notes/legacy.md']);
  const records = byPath(index);
  assert.deepEqual(records.get('notes/a.md'), { path: 'notes/a.md', status: 'metadata', ambiguous: false, id: ID_A, key: 'note-a', owner: 'coordination', kind: 'note', links: [ID_B, ID_B], sources: ['dev/src/a.js', 'lib/x.js'], superseded_by: null, verified, contentHash: hashOf(contentA) });
  assert.equal(records.get('notes/b.md').kind, 'decision');
  assert.equal(records.get('notes/b.md').superseded_by, ID_A);
  assert.deepEqual(records.get('notes/legacy.md'), { path: 'notes/legacy.md', status: 'legacy', ambiguous: false, id: null, key: null, owner: null, kind: null, links: [], sources: [], superseded_by: null, verified: null, contentHash: hashOf(contentLegacy) });
  assert.deepEqual(index.ids, { [ID_A]: ['notes/a.md'], [ID_B]: ['notes/b.md'] });
  assert.deepEqual(index.owners, { coordination: ['notes/a.md'], tests: ['notes/b.md'] });
  assert.deepEqual(index.sources, { 'dev/src/a.js': ['notes/a.md', 'notes/b.md'], 'lib/x.js': ['notes/a.md'] });
  assert.deepEqual(index.backlinks, { [ID_B]: ['notes/a.md'] });
  assert.deepEqual(index.findings, []);
  const reversed = buildMarkdownIndex([...documents].reverse());
  assert.deepEqual(reversed, index);
  assert.equal(JSON.stringify(reversed), JSON.stringify(index));
});

test('Unicode and spaced document paths and Cyrillic owners are indexed while sources stay strict', () => {
  assert.throws(() => markdown({ sources: ['notes/Моя заметка.md'] }, '# x\n'), /portable relative POSIX source path/);
  const owner = 'координация';
  const pathA = 'notes/Моя заметка.md';
  const pathB = 'notes/Явка.md';
  const contentA = markdown({ id: ID_A, owner, links: [ID_B], sources: ['dev/src/a.js'] }, '# Заметка\n');
  const contentB = markdown({ id: ID_B, key: 'note-b', owner, sources: [] }, '# Явка\n');
  const documents = [entry(pathB, contentB), entry(pathA, contentA)];
  const index = buildMarkdownIndex(documents);
  assert.deepEqual(index.documents.map((document) => document.path), [pathA, pathB]);
  assert.deepEqual(index.owners[owner], [pathA, pathB]);
  assert.deepEqual(index.ids, { [ID_A]: [pathA], [ID_B]: [pathB] });
  assert.deepEqual(index.backlinks, { [ID_B]: [pathA] });
  assert.deepEqual(index.findings, []);
  const synced = syncMarkdownIndex(index, documents);
  assert.deepEqual(synced.changes, []);
  assert.deepEqual(synced.index, index);
});

test('source and owner keys named __proto__ serialize as own properties and survive restoration', () => {
  const content = markdown({ id: ID_A, owner: '__proto__', sources: ['__proto__'] }, '# Proto\n');
  const index = buildMarkdownIndex([entry('notes/proto.md', content)]);
  assert.equal(Object.getPrototypeOf(index.owners), Object.prototype);
  assert.equal(Object.getPrototypeOf(index.sources), Object.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(index.owners, '__proto__'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(index.sources, '__proto__'), true);
  assert.deepEqual(index.owners['__proto__'], ['notes/proto.md']);
  assert.deepEqual(index.sources['__proto__'], ['notes/proto.md']);
  const serialized = JSON.stringify(index);
  assert.ok(serialized.includes('"owners":{"__proto__":["notes/proto.md"]}'));
  assert.ok(serialized.includes('"sources":{"__proto__":["notes/proto.md"]}'));
  const restored = JSON.parse(serialized);
  assert.equal(JSON.stringify(restored), serialized);
  assert.equal(Object.prototype.hasOwnProperty.call(restored.owners, '__proto__'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(restored.sources, '__proto__'), true);
  assert.deepEqual(restored.owners, index.owners);
  assert.deepEqual(restored.sources, index.sources);
  const result = syncMarkdownIndex(restored, [entry('notes/proto.md', content)]);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.index, index);
});

test('duplicate stable ids stay separate records and unresolved references become findings', () => {
  const contentA = markdown({ id: ID_A, links: [ID_A, ID_STALE], sources: ['shared/source.js'] }, '# A\n');
  const contentB = markdown({ id: ID_A, key: 'note-b', owner: 'tests', superseded_by: ID_STALE }, '# B\n');
  const contentC = markdown({ id: ID_C, links: [ID_A, ID_A], superseded_by: ID_A }, '# C\n');
  const index = buildMarkdownIndex([entry('notes/a.md', contentA), entry('notes/b.md', contentB), entry('notes/c.md', contentC)]);
  const records = byPath(index);
  assert.equal(records.get('notes/a.md').ambiguous, true);
  assert.equal(records.get('notes/b.md').ambiguous, true);
  assert.equal(records.get('notes/c.md').ambiguous, false);
  assert.deepEqual(records.get('notes/a.md').links, [ID_A, ID_STALE]);
  assert.deepEqual(records.get('notes/b.md').links, []);
  assert.equal(records.get('notes/b.md').owner, 'tests');
  assert.deepEqual(index.ids, { [ID_A]: ['notes/a.md', 'notes/b.md'], [ID_C]: ['notes/c.md'] });
  assert.deepEqual(index.owners, { coordination: ['notes/a.md', 'notes/c.md'], tests: ['notes/b.md'] });
  assert.deepEqual(index.sources, { 'shared/source.js': ['notes/a.md'] });
  assert.deepEqual(index.backlinks, {});
  assert.deepEqual(index.findings, [
    { code: 'ambiguous_link', path: 'notes/a.md', target: ID_A },
    { code: 'ambiguous_link', path: 'notes/c.md', target: ID_A },
    { code: 'ambiguous_superseded_by', path: 'notes/c.md', target: ID_A },
    { code: 'duplicate_id', id: ID_A, paths: ['notes/a.md', 'notes/b.md'] },
    { code: 'stale_link', path: 'notes/a.md', target: ID_STALE },
    { code: 'stale_superseded_by', path: 'notes/b.md', target: ID_STALE },
  ]);
});

test('stale links are reported and clear when the target or source changes', () => {
  const verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };
  const target = markdown({ id: ID_B, key: 'target', owner: 'tests' }, '# Target\n');
  const source = markdown({ id: ID_A, links: [ID_B], superseded_by: ID_B, verified }, '# Source\n');
  const both = assertSameAsRebuild(buildMarkdownIndex([]), [entry('notes/source.md', source), entry('notes/target.md', target)]);
  assert.deepEqual(both.changes, [{ kind: 'added', path: 'notes/source.md', id: ID_A }, { kind: 'added', path: 'notes/target.md', id: ID_B }]);
  assert.deepEqual(both.index.backlinks, { [ID_B]: ['notes/source.md'] });
  assert.deepEqual(both.index.findings, []);
  const withoutTarget = assertSameAsRebuild(both.index, [entry('notes/source.md', source)]);
  assert.deepEqual(withoutTarget.changes, [{ kind: 'deleted', path: 'notes/target.md', id: ID_B }]);
  assert.deepEqual(withoutTarget.index.backlinks, {});
  assert.deepEqual(withoutTarget.index.findings, [{ code: 'stale_link', path: 'notes/source.md', target: ID_B }, { code: 'stale_superseded_by', path: 'notes/source.md', target: ID_B }]);
  assert.deepEqual(byPath(withoutTarget.index).get('notes/source.md').verified, verified);
  const restored = assertSameAsRebuild(withoutTarget.index, [entry('notes/source.md', source), entry('notes/target.md', target)]);
  assert.deepEqual(restored.changes, [{ kind: 'added', path: 'notes/target.md', id: ID_B }]);
  assert.deepEqual(restored.index.findings, []);
  assert.deepEqual(restored.index.backlinks, { [ID_B]: ['notes/source.md'] });
  const withoutSource = assertSameAsRebuild(restored.index, [entry('notes/target.md', target)]);
  assert.deepEqual(withoutSource.changes, [{ kind: 'deleted', path: 'notes/source.md', id: ID_A }]);
  assert.deepEqual(withoutSource.index.findings, []);
  assert.deepEqual(withoutSource.index.backlinks, {});
});

test('manual edits update records and relations without confirming verification', () => {
  const verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };
  const target = markdown({ id: ID_B, key: 'target', owner: 'tests' }, '# Target\n');
  const original = markdown({ id: ID_A, links: [ID_B], sources: ['dev/src/a.js'], verified }, '# Original\n');
  const initial = assertSameAsRebuild(buildMarkdownIndex([]), [entry('notes/a.md', original), entry('notes/b.md', target)]);
  const editedBody = markdown({ id: ID_A, links: [ID_B], sources: ['dev/src/a.js'], verified }, '# Edited body\n');
  const bodySync = assertSameAsRebuild(initial.index, [entry('notes/a.md', editedBody), entry('notes/b.md', target)]);
  assert.deepEqual(bodySync.changes, [{ kind: 'changed', path: 'notes/a.md', id: ID_A, previousId: ID_A }]);
  assert.deepEqual(byPath(bodySync.index).get('notes/a.md').verified, verified);
  assert.deepEqual(bodySync.index.backlinks, { [ID_B]: ['notes/a.md'] });
  const editedMetadata = markdown({ id: ID_A, key: 'note-a', owner: 'tests', kind: 'decision', links: [], sources: ['dev/src/b.js'], verified }, '# Edited body\n');
  const metadataSync = assertSameAsRebuild(bodySync.index, [entry('notes/a.md', editedMetadata), entry('notes/b.md', target)]);
  assert.deepEqual(metadataSync.changes, [{ kind: 'changed', path: 'notes/a.md', id: ID_A, previousId: ID_A }]);
  assert.deepEqual(metadataSync.index.owners, { tests: ['notes/a.md', 'notes/b.md'] });
  assert.deepEqual(metadataSync.index.sources, { 'dev/src/b.js': ['notes/a.md'] });
  assert.deepEqual(metadataSync.index.backlinks, {});
  assert.deepEqual(byPath(metadataSync.index).get('notes/a.md').verified, verified);
  const editedId = markdown({ id: ID_C, key: 'note-a', owner: 'tests', kind: 'decision', links: [], sources: ['dev/src/b.js'], verified }, '# Edited body\n');
  const idSync = assertSameAsRebuild(metadataSync.index, [entry('notes/a.md', editedId), entry('notes/b.md', target)]);
  assert.deepEqual(idSync.changes, [{ kind: 'changed', path: 'notes/a.md', id: ID_C, previousId: ID_A }]);
  assert.deepEqual(idSync.index.ids, { [ID_B]: ['notes/b.md'], [ID_C]: ['notes/a.md'] });
  assert.deepEqual(byPath(idSync.index).get('notes/a.md').verified, verified);
  const noChanges = assertSameAsRebuild(idSync.index, [entry('notes/a.md', editedId), entry('notes/b.md', target)]);
  assert.deepEqual(noChanges.changes, []);
  assert.deepEqual(noChanges.index, idSync.index);
});

test('renames preserve stable ids while copies remain separate ambiguous records', () => {
  const verified = { at: '2026-12-21', revision: 'git-fb66293', by: 'coordination' };
  const linker = markdown({ id: ID_D, key: 'linker', owner: 'tests', links: [ID_A] }, '# Linker\n');
  const original = markdown({ id: ID_A, links: [ID_D], sources: ['dev/src/a.js'], verified }, '# Original\n');
  const initial = assertSameAsRebuild(buildMarkdownIndex([]), [entry('notes/a.md', original), entry('notes/d.md', linker)]);
  assert.deepEqual(initial.index.backlinks, { [ID_A]: ['notes/d.md'], [ID_D]: ['notes/a.md'] });
  const renameEqual = assertSameAsRebuild(initial.index, [entry('notes/moved.md', original), entry('notes/d.md', linker)]);
  assert.deepEqual(renameEqual.changes, [{ kind: 'renamed', from: 'notes/a.md', to: 'notes/moved.md', id: ID_A, contentChanged: false }]);
  assert.equal(byPath(renameEqual.index).has('notes/a.md'), false);
  assert.equal(byPath(renameEqual.index).get('notes/moved.md').id, ID_A);
  assert.deepEqual(renameEqual.index.ids, { [ID_A]: ['notes/moved.md'], [ID_D]: ['notes/d.md'] });
  assert.deepEqual(renameEqual.index.owners, { coordination: ['notes/moved.md'], tests: ['notes/d.md'] });
  assert.deepEqual(renameEqual.index.sources, { 'dev/src/a.js': ['notes/moved.md'] });
  assert.deepEqual(renameEqual.index.backlinks, { [ID_A]: ['notes/d.md'], [ID_D]: ['notes/moved.md'] });
  assert.deepEqual(byPath(renameEqual.index).get('notes/moved.md').verified, verified);
  const movedEdited = markdown({ id: ID_A, links: [ID_D], sources: ['dev/src/a.js'], verified }, '# Moved and edited\n');
  const renameChanged = assertSameAsRebuild(renameEqual.index, [entry('notes/final.md', movedEdited), entry('notes/d.md', linker)]);
  assert.deepEqual(renameChanged.changes, [{ kind: 'renamed', from: 'notes/moved.md', to: 'notes/final.md', id: ID_A, contentChanged: true }]);
  assert.deepEqual(byPath(renameChanged.index).get('notes/final.md').verified, verified);
  const copy = assertSameAsRebuild(renameChanged.index, [entry('notes/final.md', movedEdited), entry('notes/d.md', linker), entry('notes/copy.md', movedEdited)]);
  assert.deepEqual(copy.changes, [{ kind: 'copied', from: 'notes/final.md', path: 'notes/copy.md', id: ID_A }]);
  assert.equal(byPath(copy.index).get('notes/final.md').ambiguous, true);
  assert.equal(byPath(copy.index).get('notes/copy.md').ambiguous, true);
  assert.deepEqual(copy.index.ids[ID_A], ['notes/copy.md', 'notes/final.md']);
  assert.deepEqual(copy.index.backlinks, { [ID_D]: ['notes/copy.md', 'notes/final.md'] });
  assert.deepEqual(copy.index.findings, [{ code: 'ambiguous_link', path: 'notes/d.md', target: ID_A }, { code: 'duplicate_id', id: ID_A, paths: ['notes/copy.md', 'notes/final.md'] }]);
  const third = assertSameAsRebuild(copy.index, [entry('notes/final.md', movedEdited), entry('notes/d.md', linker), entry('notes/copy.md', movedEdited), entry('notes/second-copy.md', movedEdited)]);
  assert.deepEqual(third.changes, [{ kind: 'added', path: 'notes/second-copy.md', id: ID_A }]);
  assert.deepEqual(third.index.findings, [{ code: 'ambiguous_link', path: 'notes/d.md', target: ID_A }, { code: 'duplicate_id', id: ID_A, paths: ['notes/copy.md', 'notes/final.md', 'notes/second-copy.md'] }]);
  const ambiguousMove = assertSameAsRebuild(copy.index, [entry('notes/d.md', linker), entry('notes/only.md', movedEdited)]);
  assert.deepEqual(ambiguousMove.changes, [{ kind: 'deleted', path: 'notes/copy.md', id: ID_A }, { kind: 'deleted', path: 'notes/final.md', id: ID_A }, { kind: 'added', path: 'notes/only.md', id: ID_A }]);
  assert.deepEqual(ambiguousMove.index.findings, []);
  assert.deepEqual(ambiguousMove.index.ids[ID_A], ['notes/only.md']);
  const split = assertSameAsRebuild(ambiguousMove.index, [entry('notes/d.md', linker), entry('notes/x.md', movedEdited), entry('notes/y.md', movedEdited)]);
  assert.deepEqual(split.changes, [{ kind: 'deleted', path: 'notes/only.md', id: ID_A }, { kind: 'added', path: 'notes/x.md', id: ID_A }, { kind: 'added', path: 'notes/y.md', id: ID_A }]);
  assert.deepEqual(byPath(split.index).get('notes/x.md').ambiguous, true);
  assert.deepEqual(byPath(split.index).get('notes/y.md').ambiguous, true);
});

test('legacy documents stay unverified and change only by path or explicit metadata', () => {
  const legacy = '# Legacy\r\n\r\nBody.\r\n';
  const initial = assertSameAsRebuild(buildMarkdownIndex([]), [entry('notes/old.md', legacy)]);
  assert.deepEqual(initial.changes, [{ kind: 'added', path: 'notes/old.md', id: null }]);
  assert.deepEqual(byPath(initial.index).get('notes/old.md'), { path: 'notes/old.md', status: 'legacy', ambiguous: false, id: null, key: null, owner: null, kind: null, links: [], sources: [], superseded_by: null, verified: null, contentHash: hashOf(legacy) });
  assert.deepEqual(initial.index.ids, {});
  assert.deepEqual(initial.index.owners, {});
  assert.deepEqual(initial.index.sources, {});
  assert.deepEqual(initial.index.backlinks, {});
  assert.deepEqual(initial.index.findings, []);
  assert.deepEqual(assertSameAsRebuild(initial.index, [entry('notes/old.md', legacy)]).changes, []);
  const edited = '# Legacy edited\n';
  const changed = assertSameAsRebuild(initial.index, [entry('notes/old.md', edited)]);
  assert.deepEqual(changed.changes, [{ kind: 'changed', path: 'notes/old.md', id: null, previousId: null }]);
  assert.equal(byPath(changed.index).get('notes/old.md').verified, null);
  const moved = assertSameAsRebuild(changed.index, [entry('notes/new.md', edited)]);
  assert.deepEqual(moved.changes, [{ kind: 'added', path: 'notes/new.md', id: null }, { kind: 'deleted', path: 'notes/old.md', id: null }]);
  const assigned = markdown({ id: ID_A, key: 'legacy-note', owner: 'tests' }, edited);
  const assignedSync = assertSameAsRebuild(moved.index, [entry('notes/new.md', assigned)]);
  assert.deepEqual(assignedSync.changes, [{ kind: 'changed', path: 'notes/new.md', id: ID_A, previousId: null }]);
  assert.equal(byPath(assignedSync.index).get('notes/new.md').status, 'metadata');
  assert.equal(byPath(assignedSync.index).get('notes/new.md').verified, null);
  const removed = assertSameAsRebuild(assignedSync.index, []);
  assert.deepEqual(removed.changes, [{ kind: 'deleted', path: 'notes/new.md', id: ID_A }]);
});

test('invalid metadata documents are indexed as findings without aborting', () => {
  const valid = markdown({ id: ID_A, owner: 'coordination' }, '# Valid\n');
  const broken = '```ktav agent-tree-metadata\nformat: 1\nid: [\n```\nBroken body\n';
  const unterminated = '```ktav agent-tree-metadata\nformat: 1\n';
  const index = buildMarkdownIndex([entry('notes/valid.md', valid), entry('notes/broken.md', broken), entry('notes/unterminated.md', unterminated)]);
  assert.deepEqual(index.documents.map((document) => document.path), ['notes/broken.md', 'notes/unterminated.md', 'notes/valid.md']);
  const records = byPath(index);
  assert.equal(records.get('notes/broken.md').status, 'invalid');
  assert.equal(records.get('notes/broken.md').id, null);
  assert.equal(records.get('notes/broken.md').contentHash, hashOf(broken));
  assert.equal(records.get('notes/unterminated.md').status, 'invalid');
  assert.equal(records.get('notes/valid.md').status, 'metadata');
  assert.deepEqual(index.ids, { [ID_A]: ['notes/valid.md'] });
  assert.deepEqual(index.owners, { coordination: ['notes/valid.md'] });
  assert.deepEqual(index.findings, [{ code: 'invalid_document', path: 'notes/broken.md', reason: 'invalid_metadata' }, { code: 'invalid_document', path: 'notes/unterminated.md', reason: 'unterminated_metadata' }]);
  const fromEmpty = assertSameAsRebuild(buildMarkdownIndex([]), [entry('notes/valid.md', valid), entry('notes/broken.md', broken)]);
  assert.deepEqual(fromEmpty.changes, [{ kind: 'added', path: 'notes/broken.md', id: null }, { kind: 'added', path: 'notes/valid.md', id: ID_A }]);
  assert.deepEqual(fromEmpty.index.findings, [{ code: 'invalid_document', path: 'notes/broken.md', reason: 'invalid_metadata' }]);
  const fixed = markdown({ id: ID_B, key: 'fixed', owner: 'tests' }, '# Fixed\n');
  const repaired = assertSameAsRebuild(fromEmpty.index, [entry('notes/valid.md', valid), entry('notes/broken.md', fixed)]);
  assert.deepEqual(repaired.changes, [{ kind: 'changed', path: 'notes/broken.md', id: ID_B, previousId: null }]);
  assert.deepEqual(repaired.index.findings, []);
});

test('sync output is independent of document order and equals a rebuild after drops', () => {
  const a = markdown({ id: ID_A, links: [ID_B], sources: ['src/shared.js'] }, '# A\n');
  const b = markdown({ id: ID_B, owner: 'tests' }, '# B\n');
  const legacy = '# Legacy\n';
  const documents = [entry('notes/a.md', a), entry('notes/b.md', b), entry('notes/legacy.md', legacy)];
  const first = syncMarkdownIndex(buildMarkdownIndex([]), documents);
  const second = syncMarkdownIndex(buildMarkdownIndex([]), [...documents].reverse());
  assert.deepEqual(second, first);
  assert.equal(JSON.stringify(second), JSON.stringify(first));
  assert.deepEqual(first.index, buildMarkdownIndex([...documents].reverse()));
  assert.deepEqual(first.changes, [{ kind: 'added', path: 'notes/a.md', id: ID_A }, { kind: 'added', path: 'notes/b.md', id: ID_B }, { kind: 'added', path: 'notes/legacy.md', id: null }]);
  const afterDrop = syncMarkdownIndex(first.index, [documents[0], documents[2]]);
  assert.deepEqual(afterDrop.index, buildMarkdownIndex([documents[0], documents[2]]));
  assert.deepEqual(afterDrop.changes, [{ kind: 'deleted', path: 'notes/b.md', id: ID_B }]);
  assert.deepEqual(afterDrop.index.findings, [{ code: 'stale_link', path: 'notes/a.md', target: ID_B }]);
});

test('invalid documents, paths and previous indexes are refused', () => {
  expectError(() => buildMarkdownIndex(null), 'invalid_documents', /documents must be an array/);
  expectError(() => buildMarkdownIndex({}), 'invalid_documents', /documents must be an array/);
  expectError(() => buildMarkdownIndex([null]), 'invalid_documents', /documents\[0\] must be an object/);
  expectError(() => buildMarkdownIndex([[]]), 'invalid_documents', /documents\[0\] must be an object/);
  expectError(() => buildMarkdownIndex([{ path: 5, content: '' }]), 'invalid_path', /path must be a string/);
  expectError(() => buildMarkdownIndex([{ path: '', content: '' }]), 'invalid_path', /portable relative POSIX path/);
  const drivePath = ['C', ':', '/x.md'].join('');
  const encodedHome = ['C', '--Users-', 'alice/note.md'].join('');
  for (const bad of [
    '/abs.md', 'a\\b.md', drivePath, 'a//b.md', 'a/../b.md', 'a/./b.md', '.', '..', 'notes/a.md/',
    'notes/CON.md', 'notes/dir./note.md', 'notes/file /note.md', 'notes/a:b.md', encodedHome, 'notes/a\u0000b.md',
  ]) {
    expectError(() => buildMarkdownIndex([entry(bad, '')]), 'invalid_path', /portable relative POSIX path/);
  }
  expectError(() => buildMarkdownIndex([{ path: 'notes/a.md', content: 5 }]), 'invalid_documents', /content must be a string/);
  expectError(() => buildMarkdownIndex([entry('notes/a.md', ''), entry('notes/a.md', '')]), 'duplicate_path', /duplicate path notes\/a\.md/);
  const valid = buildMarkdownIndex([entry('notes/a.md', '# A\n')]);
  const syncWith = (previous) => syncMarkdownIndex(previous, [entry('notes/a.md', '# A\n')]);
  const validHash = '0'.repeat(64);
  expectError(() => syncWith(null), 'invalid_index', /not a compatible snapshot/);
  expectError(() => syncWith([]), 'invalid_index', /not a compatible snapshot/);
  expectError(() => syncWith({ ...valid, version: 2 }), 'invalid_index', /not a compatible snapshot/);
  expectError(() => syncWith({ ...valid, documents: null }), 'invalid_index', /not a compatible snapshot/);
  expectError(() => syncWith({ ...valid, documents: [null] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [[]] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 5, contentHash: validHash, id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: '../outside.md', contentHash: validHash, id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: '/abs.md', contentHash: validHash, id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: drivePath, contentHash: validHash, id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 'notes/a.md', contentHash: 'x', id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 'notes/a.md', contentHash: 'A'.repeat(64), id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 'notes/a.md', contentHash: 5, id: null }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 'notes/a.md', contentHash: validHash, id: 'not-a-stable-id' }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 'notes/a.md', contentHash: validHash, id: 5 }] }), 'invalid_index', /invalid document record/);
  expectError(() => syncWith({ ...valid, documents: [{ path: 'notes/a.md', contentHash: validHash, id: null }, { path: 'notes/a.md', contentHash: validHash, id: null }] }), 'invalid_index', /invalid document record/);
});
