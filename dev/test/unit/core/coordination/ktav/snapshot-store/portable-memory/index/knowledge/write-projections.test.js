// Unit tests for skills/agent-new/assets/lib/coordination/meta/knowledge-command/projections.js
// Pure allowlist projection (§8, #91). No filesystem, clock or network.
import test from 'node:test';
import assert from 'node:assert/strict';

// Smoke-import the facades so their re-export lines execute.
import {
  projectKnowledgePublicationResult as fromProjections,
} from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/projections.js';
import { projectKnowledgePublicationResult as fromIndex } from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/index.js';
import * as writeCommand from '../../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/command.js';

// Every module re-exports the same function reference.
test('facades re-export projectKnowledgePublicationResult', () => {
  assert.strictEqual(typeof fromProjections, 'function');
  assert.strictEqual(fromIndex, fromProjections);
  assert.strictEqual(writeCommand.projectKnowledgePublicationResult, fromProjections);
});

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);
const D = 'd'.repeat(64);
const ID = 'doc-11111111-1111-4111-8111-111111111111';
const ID2 = 'doc-22222222-2222-4222-8222-222222222222';
const ID3 = 'doc-33333333-3333-4333-8333-333333333333';
const ID4 = 'doc-44444444-4444-4444-8444-444444444444';
const ID5 = 'doc-55555555-5555-4555-8555-555555555555';
const ID6 = 'doc-66666666-6666-4666-8666-666666666666';
// Drive-letter-style bad path, built without a literal drive-letter path token.
const DRIVE_PATH = ['C', 'x'].join(':/');

function validResult() {
  return {
    version: 1,
    operation: 'save',
    status: 'published',
    partial: false,
    area: 'coord/worker',
    id: ID,
    document: { path: '.agents/coord/notes/a.md', action: 'create', changed: true, published: true, revision: A },
    navigation: {
      path: '.agents/coord/index.md', action: 'update', changed: true, published: true,
      revision: B, error: { code: 'stale_write', message: 'concurrent change detected; refresh and retry' },
    },
    index: {
      status: 'synced', revision: C, snapshotRevision: D,
      changes: [
        { kind: 'added', path: '.agents/coord/notes/new.md', id: null },
        { kind: 'added', path: '.agents/coord/notes/new2.md', id: ID6 },
        { kind: 'deleted', path: '.agents/coord/notes/old.md', id: ID2 },
        { kind: 'changed', path: '.agents/coord/notes/c.md', id: ID3, previousId: null },
        { kind: 'copied', from: '.agents/coord/notes/a.md', path: '.agents/coord/notes/b.md', id: ID4 },
        { kind: 'renamed', from: '.agents/coord/notes/r1.md', to: '.agents/coord/notes/r2.md', id: ID5, contentChanged: true },
        null,
        { kind: 'unknown' },
      ],
      error: { code: 'publication_failed', message: 'publication stage failed' },
    },
    git: { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: ['.agents/coord/notes/a.md'] },
    extra: 'LEAK',
    body: 'BODY-SECRET',
  };
}

const DOC = { path: '.agents/coord/notes/a.md', action: 'create', changed: true, published: true, revision: A };
const NAV = {
  path: '.agents/coord/index.md', action: 'update', changed: true, published: true,
  revision: B, error: { code: 'stale_write', message: 'concurrent change detected; refresh and retry' },
};
const INDEX = {
  status: 'synced', revision: C, snapshotRevision: D,
  changes: [
    { kind: 'added', path: '.agents/coord/notes/new.md', id: null },
    { kind: 'added', path: '.agents/coord/notes/new2.md', id: ID6 },
    { kind: 'deleted', path: '.agents/coord/notes/old.md', id: ID2 },
    { kind: 'changed', path: '.agents/coord/notes/c.md', id: ID3, previousId: null },
    { kind: 'copied', from: '.agents/coord/notes/a.md', path: '.agents/coord/notes/b.md', id: ID4 },
    { kind: 'renamed', from: '.agents/coord/notes/r1.md', to: '.agents/coord/notes/r2.md', id: ID5, contentChanged: true },
  ],
  error: { code: 'publication_failed', message: 'publication stage failed' },
};
const GIT = { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: ['.agents/coord/notes/a.md'] };

test('valid result projects exactly, dropping unknown fields', () => {
  const out = fromProjections(validResult());
  assert.notEqual(out, undefined);
  assert.deepStrictEqual(out, {
    version: 1,
    operation: 'save',
    status: 'published',
    partial: false,
    area: 'coord/worker',
    id: ID,
    document: { ...DOC },
    navigation: { ...NAV },
    index: {
      status: 'synced',
      revision: C,
      snapshotRevision: D,
      changes: [
        { kind: 'added', path: '.agents/coord/notes/new.md', id: null },
        { kind: 'added', path: '.agents/coord/notes/new2.md', id: ID6 },
        { kind: 'deleted', path: '.agents/coord/notes/old.md', id: ID2 },
        { kind: 'changed', path: '.agents/coord/notes/c.md', id: ID3, previousId: null },
        { kind: 'copied', from: '.agents/coord/notes/a.md', path: '.agents/coord/notes/b.md', id: ID4 },
        { kind: 'renamed', from: '.agents/coord/notes/r1.md', to: '.agents/coord/notes/r2.md', id: ID5, contentChanged: true },
      ],
      error: { code: 'publication_failed', message: 'publication stage failed' },
    },
    git: { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: ['.agents/coord/notes/a.md'] },
  });
  assert.strictEqual(JSON.stringify(out).includes('BODY-SECRET'), false);
  assert.strictEqual(JSON.stringify(out).includes('LEAK'), false);
});

test('valid result with empty/absent optional branches', () => {
  const out = fromProjections({
    version: 1,
    operation: 'decision',
    status: 'unchanged',
    partial: true,
    area: 'coord',
    id: ID,
    document: { path: '.agents/coord/notes/a.md', action: 'none', changed: false, published: false, revision: A },
    navigation: { path: '.agents/coord/index.md', action: 'none', changed: false, published: false, revision: null, error: null },
    index: { status: 'unchanged', revision: null, snapshotRevision: null, error: null },
    git: { policy: null, status: 'not_needed', reason: null, committed: [] },
  });
  assert.notEqual(out, undefined);
  assert.deepStrictEqual(out, {
    version: 1,
    operation: 'decision',
    status: 'unchanged',
    partial: true,
    area: 'coord',
    id: ID,
    document: { path: '.agents/coord/notes/a.md', action: 'none', changed: false, published: false, revision: A },
    navigation: { path: '.agents/coord/index.md', action: 'none', changed: false, published: false, revision: null, error: null },
    index: { status: 'unchanged', revision: null, snapshotRevision: null, changes: [], error: null },
    git: { policy: null, status: 'not_needed', reason: null, committed: [] },
  });
});

test('malformed results return undefined (early returns)', () => {
  const base = validResult();
  const withOverride = (patch) => Object.assign({}, base, patch);

  assert.strictEqual(fromProjections(null), undefined);
  assert.strictEqual(fromProjections(undefined), undefined);
  assert.strictEqual(fromProjections(42), undefined);
  assert.strictEqual(fromProjections('x'), undefined);
  assert.strictEqual(fromProjections([]), undefined);

  assert.strictEqual(fromProjections(withOverride({ version: 2 })), undefined);
  assert.strictEqual(fromProjections(withOverride({ version: '1' })), undefined);

  assert.strictEqual(fromProjections(withOverride({ operation: 'delete' })), undefined);
  assert.strictEqual(fromProjections(withOverride({ operation: null })), undefined);

  assert.strictEqual(fromProjections(withOverride({ status: 'failed' })), undefined);
  assert.strictEqual(fromProjections(withOverride({ status: 3 })), undefined);

  assert.strictEqual(fromProjections(withOverride({ partial: 'no' })), undefined);
  assert.strictEqual(fromProjections(withOverride({ partial: 1 })), undefined);
  assert.strictEqual(fromProjections(withOverride({ partial: null })), undefined);

  // Unsafe areas (safeArea null-return branches).
  for (const area of ['../x', '_meta/x', 'config.json', '/abs', '', 'a\\b', 'a\u0000b', 'coord/', 'a/./b', 'a/../b', 'parent/x']) {
    assert.strictEqual(fromProjections(withOverride({ area })), undefined, `area: ${area}`);
  }

  for (const id of ['doc-XYZ', 'doc-11111111-1111-4111-8111-111111111111X', null, 123, '']) {
    assert.strictEqual(fromProjections(withOverride({ id })), undefined, `id: ${id}`);
  }

  // Bad document stage.
  for (const document of [null, 'str', 5, [], { path: '/abs', action: 'create', changed: true, published: true },
    { path: 'a/../b', action: 'create', changed: true, published: true },
    { path: 'a\\b', action: 'create', changed: true, published: true },
    { path: 'a/.', action: 'create', changed: true, published: true },
    { path: 'CON.md', action: 'create', changed: true, published: true },
    { path: 'x'.repeat(301), action: 'create', changed: true, published: true },
    { path: DRIVE_PATH, action: 'create', changed: true, published: true },
    { path: '.agents/a.md', action: 'destroy', changed: true, published: true },
    { path: '.agents/a.md', action: 'create', changed: 'yes', published: true },
    { path: '.agents/a.md', action: 'create', changed: true, published: 0 },
  ]) {
    assert.strictEqual(fromProjections(withOverride({ document })), undefined, `document: ${JSON.stringify(document)}`);
  }

  // Bad navigation stage.
  assert.strictEqual(fromProjections(withOverride({ navigation: null })), undefined);
  assert.strictEqual(fromProjections(withOverride({ navigation: 'str' })), undefined);
  assert.strictEqual(fromProjections(withOverride({ navigation: [] })), undefined);
  assert.strictEqual(fromProjections(withOverride({ navigation: { path: '/abs', action: 'update', changed: true, published: true } })), undefined);

  // Bad index.
  assert.strictEqual(fromProjections(withOverride({ index: null })), undefined);
  assert.strictEqual(fromProjections(withOverride({ index: 'str' })), undefined);
  assert.strictEqual(fromProjections(withOverride({ index: { status: 'bogus' } })), undefined);
  assert.strictEqual(fromProjections(withOverride({ index: { status: 9 } })), undefined);

  // Bad git.
  for (const git of [null, 'str', { status: 'bogus' }, { status: 9 },
    { status: 'skipped', policy: 'everywhere' },
    { status: 'skipped', policy: 1 },
  ]) {
    assert.strictEqual(fromProjections(withOverride({ git })), undefined, `git: ${JSON.stringify(git)}`);
  }
});

test('invalid revision strings normalize to null while stages still project', () => {
  const base = validResult();

  const docBad = Object.assign({}, base, {
    document: { ...base.document, revision: 'not-hex' },
  });
  const outDoc = fromProjections(docBad);
  assert.notEqual(outDoc, undefined);
  assert.strictEqual(outDoc.document.revision, null);
  assert.strictEqual(outDoc.document.path, DOC.path);

  const navBad = Object.assign({}, base, {
    navigation: { ...base.navigation, revision: 'zz' },
  });
  const outNav = fromProjections(navBad);
  assert.notEqual(outNav, undefined);
  assert.strictEqual(outNav.navigation.revision, null);
  assert.deepStrictEqual(outNav.navigation.error, NAV.error);

  const idxBad = Object.assign({}, base, {
    index: { ...base.index, revision: '', snapshotRevision: 42 },
  });
  const outIdx = fromProjections(idxBad);
  assert.notEqual(outIdx, undefined);
  assert.strictEqual(outIdx.index.revision, null);
  assert.strictEqual(outIdx.index.snapshotRevision, null);
  assert.strictEqual(outIdx.index.changes.length, 6);
});

test('invalid error objects collapse to null while stage remains', () => {
  const base = validResult();
  const navBad = Object.assign({}, base, {
    navigation: { ...base.navigation, error: { code: 'BAD CODE', message: 'x' } },
  });
  const outNav = fromProjections(navBad);
  assert.notEqual(outNav, undefined);
  assert.strictEqual(outNav.navigation.error, null);

  const navBad2 = Object.assign({}, base, {
    navigation: { ...base.navigation, error: 'nope' },
  });
  const outNav2 = fromProjections(navBad2);
  assert.notEqual(outNav2, undefined);
  assert.strictEqual(outNav2.navigation.error, null);

  const idxBad = Object.assign({}, base, {
    index: { ...base.index, error: { code: 'ok_code', message: '' } },
  });
  const outIdx = fromProjections(idxBad);
  assert.notEqual(outIdx, undefined);
  assert.strictEqual(outIdx.index.error, null);
  assert.strictEqual(outIdx.index.changes.length, 6);
});

test('invalid git reason collapses to null; committed filters unsafe paths; non-array becomes []', () => {
  const base = validResult();

  const reasonBad = Object.assign({}, base, {
    git: { ...base.git, reason: 'bad\u0000reason' },
  });
  const out = fromProjections(reasonBad);
  assert.notEqual(out, undefined);
  assert.strictEqual(out.git.reason, null);
  assert.strictEqual(out.git.status, 'skipped');

  const reasonLong = Object.assign({}, base, {
    git: { ...base.git, reason: 'r'.repeat(301) },
  });
  const outLong = fromProjections(reasonLong);
  assert.notEqual(outLong, undefined);
  assert.strictEqual(outLong.git.reason, null);

  const committedBad = Object.assign({}, base, {
    git: { ...base.git, committed: ['/abs', 'a\\b', 'CON.md', '../x', 'ok.md', 42, null, ''] },
  });
  const outBad = fromProjections(committedBad);
  assert.notEqual(outBad, undefined);
  assert.deepStrictEqual(outBad.git.committed, ['ok.md']);

  const committedNonArray = Object.assign({}, base, {
    git: { ...base.git, committed: 'nope' },
  });
  const outNon = fromProjections(committedNonArray);
  assert.notEqual(outNon, undefined);
  assert.deepStrictEqual(outNon.git.committed, []);

  const changesNonArray = Object.assign({}, base, {
    index: { ...base.index, changes: 'nope' },
  });
  const outChanges = fromProjections(changesNonArray);
  assert.notEqual(outChanges, undefined);
  assert.deepStrictEqual(outChanges.index.changes, []);
});

test('malformed change rows are dropped', () => {
  const base = validResult();
  const rows = [
    null,
    'str',
    { kind: 'bogus' },
    { kind: 'added', path: '/abs', id: null },
    { kind: 'added', path: '.agents/x.md', id: 'doc-bad' },
    { kind: 'deleted', path: '.agents/x.md', id: 5 },
    { kind: 'changed', path: '.agents/x.md', id: null, previousId: 'nope' },
    { kind: 'changed', path: DRIVE_PATH, id: null, previousId: null },
    { kind: 'copied', from: 'a\\b', path: '.agents/b.md', id: ID4 },
    { kind: 'copied', from: '.agents/a.md', path: 'a/', id: ID4 },
    { kind: 'renamed', from: '.agents/r1.md', to: '.agents/r2.md', id: ID5, contentChanged: 'yes' },
    { kind: 'renamed', from: 'CON.md', to: '.agents/r2.md', id: ID5, contentChanged: true },
  ];
  const out = fromProjections(Object.assign({}, base, { index: { ...base.index, changes: rows } }));
  assert.notEqual(out, undefined);
  assert.deepStrictEqual(out.index.changes, []);
});

test('every change-row kind projects validly', () => {
  const base = validResult();
  const out = fromProjections(base);
  assert.deepStrictEqual(out.index.changes, [
    { kind: 'added', path: '.agents/coord/notes/new.md', id: null },
    { kind: 'added', path: '.agents/coord/notes/new2.md', id: ID6 },
    { kind: 'deleted', path: '.agents/coord/notes/old.md', id: ID2 },
    { kind: 'changed', path: '.agents/coord/notes/c.md', id: ID3, previousId: null },
    { kind: 'copied', from: '.agents/coord/notes/a.md', path: '.agents/coord/notes/b.md', id: ID4 },
    { kind: 'renamed', from: '.agents/coord/notes/r1.md', to: '.agents/coord/notes/r2.md', id: ID5, contentChanged: true },
  ]);
  // changed row with a real previousId also projects.
  const changed = Object.assign({}, base, {
    index: {
      ...base.index,
      changes: [{ kind: 'changed', path: '.agents/coord/notes/c.md', id: ID3, previousId: ID2 }],
    },
  });
  const outChanged = fromProjections(changed);
  assert.notEqual(outChanged, undefined);
  assert.deepStrictEqual(outChanged.index.changes, [
    { kind: 'changed', path: '.agents/coord/notes/c.md', id: ID3, previousId: ID2 },
  ]);
});
