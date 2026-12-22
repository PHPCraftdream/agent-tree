// Store tests for knowledge-move/store.js (§9, #92 chunk 5A): plan record
// validation tamper matrix, operation read/write, journal appends and
// active-operation discovery, plus removeTextFile revision semantics — real
// temp fs with targeted knowledgeMoveDeps seam overrides.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  appendJournal, findActiveOperation, readJournal, readOperation,
  removeTextFile, validatePlanRecord, writePlan,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/store.js';
import {
  computeMovePlanDigest,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/knowledge-move/plan.js';
import {
  expectMoveError, exists, HEX_A, ID_A, KnowledgePublicationError,
  OP_ID, readFile, sha, tmpRoot, withDeps, writeFile,
} from './fixtures.js';

const PREFIX = '.agents';
const NEW_CONTENT = 'moved note body\n';
const LINK_ORIG = 'original y\n';
const LINK_NEW = 'updated y\n';
const NAV_ORIG = '# Alpha\n<!-- agent-tree-navigation:start -->\n<!-- agent-tree-navigation:end -->\n';
const NAV_NEW = NAV_ORIG.replace('<!-- agent-tree-navigation:end -->', '- [x](beta/notes/x.md)\n<!-- agent-tree-navigation:end -->');
const DELETE_ORIG = 'source note body\n';
const OP_B = '33333333-3333-4333-8333-333333333333';

function baseChanges() {
  return [
    {
      path: `${PREFIX}/beta/notes/x.md`, area: 'beta', action: 'create', role: 'document',
      expected_revision: null, content: NEW_CONTENT, content_hash: sha(NEW_CONTENT), original: null,
    },
    {
      path: `${PREFIX}/alpha/notes/y.md`, area: 'alpha', action: 'update', role: 'link',
      expected_revision: sha(LINK_ORIG), content: LINK_NEW, content_hash: sha(LINK_NEW), original: LINK_ORIG,
    },
    {
      path: `${PREFIX}/alpha/index.md`, area: 'alpha', action: 'update', role: 'navigation',
      expected_revision: sha(NAV_ORIG), content: NAV_NEW, content_hash: sha(NAV_NEW), original: NAV_ORIG,
    },
    {
      path: `${PREFIX}/alpha/notes/x.md`, area: 'alpha', action: 'delete', role: 'document',
      expected_revision: sha(DELETE_ORIG), content: null, content_hash: null, original: DELETE_ORIG,
    },
  ];
}

function validRecord(overrides = {}) {
  const record = {
    version: 1,
    operation_id: OP_ID,
    plan_id: null,
    id: ID_A,
    path_prefix: PREFIX,
    areas: ['alpha', 'beta'],
    actor: null,
    from: { area: 'alpha', path: `${PREFIX}/alpha/notes/x.md`, revision: sha(DELETE_ORIG) },
    to: { area: 'beta', path: `${PREFIX}/beta/notes/x.md` },
    snapshot_revision: null,
    findings: [],
    changes: baseChanges(),
    ...overrides,
  };
  record.plan_id = computeMovePlanDigest({
    pathPrefix: record.path_prefix,
    areas: record.areas,
    actor: record.actor,
    id: record.id,
    from: { area: record.from.area, path: record.from.path, revision: record.from.revision },
    to: { area: record.to.area, path: record.to.path },
    snapshotRevision: record.snapshot_revision,
    changes: record.changes.map((change) => ({
      path: change.path, action: change.action, role: change.role,
      expectedRevision: change.expected_revision, contentHash: change.content_hash,
    })),
    findings: record.findings,
  });
  return record;
}

function moveDir(root, id = OP_ID) {
  mkdirSync(join(root, '_meta', 'knowledge-moves', id), { recursive: true });
}

test('writePlan stores the plan record and readOperation returns it with an empty journal', (t) => {
  const root = tmpRoot(t);
  const record = validRecord();
  writePlan(root, OP_ID, record);
  assert.equal(exists(root, `_meta/knowledge-moves/${OP_ID}/plan.json`), true);
  const { record: read, rows } = readOperation(root, OP_ID, PREFIX);
  assert.deepEqual(read, record);
  assert.deepEqual(rows, []);
});

test('readOperation reports unknown operations and corrupt plan files', (t) => {
  const root = tmpRoot(t);
  expectMoveError(() => readOperation(root, OP_ID, PREFIX), 'unknown_operation');
  moveDir(root);
  writeFile(root, `_meta/knowledge-moves/${OP_ID}/plan.json`, '{not json');
  expectMoveError(() => readOperation(root, OP_ID, PREFIX), 'state_invalid');
});

test('validatePlanRecord accepts a fully populated valid record', () => {
  const record = validRecord({
    findings: [{
      code: 'same_area', severity: 'info', detail: 'nothing to do',
      path: `${PREFIX}/alpha/notes/x.md`, area: 'alpha', operation: OP_ID,
    }],
    snapshot_revision: sha('snapshot'),
  });
  assert.equal(validatePlanRecord(record), record);
});

test('validatePlanRecord rejects structural tampering of the record envelope', () => {
  const cases = [
    (r) => { delete r.actor; },
    (r) => { r.extra = 1; },
    (r) => { r.version = 2; },
    (r) => { r.operation_id = 'nope'; },
    (r) => { r.plan_id = 'z'.repeat(64); },
    (r) => { r.id = 'nope'; },
    (r) => { r.path_prefix = 42; },
    (r) => { r.path_prefix = ''; },
    (r) => { r.path_prefix = 'a\\b'; },
    (r) => { r.path_prefix = 'a\u0001b'; },
    (r) => { r.path_prefix = '/abs'; },
    (r) => { r.path_prefix = 'trailing/'; },
    (r) => { r.path_prefix = '.hidden'; },
    (r) => { r.path_prefix = 'a//b'; },
    (r) => { r.path_prefix = 'a/../b'; },
    (r) => { r.areas = 42; },
    (r) => { r.areas = []; },
    (r) => { r.areas = ['alpha', 42]; },
    (r) => { r.areas = ['bad:area']; },
    (r) => { r.actor = 42; },
    (r) => { r.actor = ''; },
    (r) => { r.from = 42; },
    (r) => { delete r.from.revision; },
    (r) => { r.from.extra = 1; },
    (r) => { r.from.area = 'gamma'; },
    (r) => { r.from.path = `${PREFIX}/gamma/notes/x.md`; },
    (r) => { r.from.revision = 'nope'; },
    (r) => { r.to = 42; },
    (r) => { r.to.area = 'gamma'; },
    (r) => { r.to.path = `${PREFIX}/gamma/notes/x.md`; },
    (r) => { r.snapshot_revision = 'nope'; },
    (r) => { r.snapshot_revision = 42; },
    (r) => { r.findings = 42; },
    (r) => { r.changes = 42; },
    (r) => { r.actor = 'alpha'; },
  ];
  for (const value of [42, null, []]) {
    expectMoveError(() => validatePlanRecord(value), 'state_invalid');
  }
  for (const mutate of cases) {
    const record = validRecord();
    mutate(record);
    expectMoveError(() => validatePlanRecord(record), 'state_invalid');
  }
});

test('validatePlanRecord rejects malformed findings', () => {
  const mutations = [
    (r) => { r.findings[0] = 42; },
    (r) => { r.findings[0].extra = 1; },
    (r) => { r.findings[0].code = 'Bad'; },
    (r) => { r.findings[0].severity = 'nope'; },
    (r) => { r.findings[0].detail = ''; },
    (r) => { r.findings[0].detail = 'x'.repeat(301); },
    (r) => { r.findings[0].detail = 'line\nbreak'; },
    (r) => { r.findings[0].path = ''; },
    (r) => { r.findings[0].path = 'a\\b'; },
    (r) => { r.findings[0].path = 'a\nb'; },
    (r) => { r.findings[0].path = 'a/../b'; },
    (r) => { r.findings[0].area = 'gamma'; },
    (r) => { r.findings[0].operation = 42; },
  ];
  for (const mutate of mutations) {
    const record = validRecord({
      findings: [{ code: 'same_area', severity: 'info', detail: 'nothing to do' }],
    });
    mutate(record);
    expectMoveError(() => validatePlanRecord(record), 'state_invalid');
  }
});

test('validatePlanRecord rejects malformed changes per action', () => {
  const structural = [
    (r) => { r.changes[0] = 42; },
    (r) => { r.changes[0].extra = 1; },
    (r) => { delete r.changes[0].role; },
    (r) => { r.changes[0].action = 'nope'; },
    (r) => { r.changes[0].area = 'gamma'; },
    (r) => { r.changes[0].path = `${PREFIX}/gamma/notes/x.md`; },
    (r) => { r.changes[0].role = 'link'; },
    (r) => { r.changes[0].expected_revision = HEX_A; },
    (r) => { r.changes[0].original = 'stale'; },
    (r) => { r.changes[0].content = 42; },
    (r) => { r.changes[0].content_hash = HEX_A; },
    (r) => { r.changes[1].role = 'document'; },
    (r) => { r.changes[1].expected_revision = 'nope'; },
    (r) => { r.changes[1].original = 42; },
    (r) => { r.changes[1].original = 'tampered\n'; },
    (r) => { r.changes[1].content = 42; },
    (r) => { r.changes[1].content_hash = sha('other\n'); },
    (r) => { r.changes[3].role = 'link'; },
    (r) => { r.changes[3].expected_revision = 'nope'; },
    (r) => { r.changes[3].original = 42; },
    (r) => { r.changes[3].content = 'not null'; },
    (r) => { r.changes[3].content_hash = HEX_A; },
  ];
  for (const mutate of structural) {
    const record = validRecord();
    mutate(record);
    expectMoveError(() => validatePlanRecord(record), 'state_invalid');
  }
  const digestTampered = validRecord();
  digestTampered.actor = 'alpha';
  expectMoveError(() => validatePlanRecord(digestTampered), 'state_invalid');
});

test('readJournal returns appended rows in order and tolerates blank lines', (t) => {
  const root = tmpRoot(t);
  moveDir(root);
  assert.deepEqual(readJournal(root, OP_ID), []);
  appendJournal(root, OP_ID, { step: 'begin', status: 'done' });
  appendJournal(root, OP_ID, { step: 'write', status: 'intent', path: `${PREFIX}/beta/notes/x.md`, role: 'document', area: 'beta', revision: sha(NEW_CONTENT) });
  appendJournal(root, OP_ID, { step: 'write', status: 'done', note: 'ok' });
  appendJournal(root, OP_ID, { step: 'delete', status: 'intent', area: 'alpha' });
  appendJournal(root, OP_ID, { step: 'index', status: 'done' });
  appendJournal(root, OP_ID, { step: 'git', status: 'done', area: 'beta', note: 'committed' });
  appendJournal(root, OP_ID, { step: 'complete', status: 'done' });
  const rows = readJournal(root, OP_ID);
  assert.equal(rows.length, 7);
  assert.equal(rows[0].step, 'begin');
  assert.equal(rows[6].step, 'complete');
  assert.deepEqual(rows, readJournal(root, OP_ID));

  moveDir(root, OP_B);
  writeFile(root, `_meta/knowledge-moves/${OP_B}/journal.jsonl`, '{"step":"begin","status":"done"}\n\n{"step":"complete","status":"done"}\n');
  assert.deepEqual(readJournal(root, OP_B).map((row) => row.step), ['begin', 'complete']);
});

test('readJournal rejects corrupt journal files and rows', (t) => {
  const root = tmpRoot(t);
  moveDir(root);
  const rel = `_meta/knowledge-moves/${OP_ID}/journal.jsonl`;
  const bad = [
    'not json\n',
    '[]\n',
    '{"step":"","status":"done"}\n',
    '{"step":"begin","status":"nope"}\n',
    '{"step":"begin","status":"done","extra":1}\n',
    '{"step":"begin","status":"done","note":42}\n',
    '{"step":"git","status":"intent","omitted":42}\n',
    '{"step":"git","status":"intent","omitted":[42]}\n',
    '42\n',
  ];
  for (const content of bad) {
    writeFile(root, rel, content);
    expectMoveError(() => readJournal(root, OP_ID), 'state_invalid');
  }
});

test('appendJournal wraps publication failures into state_conflict with a cause', (t) => {
  const root = tmpRoot(t);
  moveDir(root);
  const error = withDeps({
    publishTextFile: () => { throw new Error('boom'); },
  }, () => {
    let thrown;
    try { appendJournal(root, OP_ID, { step: 'begin', status: 'done' }); } catch (caught) { thrown = caught; }
    return thrown;
  });
  assert.ok(error instanceof Error, 'expected a KnowledgeMoveError');
  assert.equal(error.code, 'state_conflict');
  assert.ok(error.cause !== undefined);
});

test('findActiveOperation discovers, skips and resolves active operations', (t) => {
  const root = tmpRoot(t);
  assert.equal(findActiveOperation(root), null);
  moveDir(root);
  assert.equal(findActiveOperation(root), OP_ID, 'a plan directory without a journal is active');
  writeFile(root, '_meta/knowledge-moves/stray.txt', 'x');
  mkdirSync(join(root, '_meta', 'knowledge-moves', 'not-a-uuid'), { recursive: true });
  assert.equal(findActiveOperation(root), OP_ID);
  appendJournal(root, OP_ID, { step: 'complete', status: 'done' });
  assert.equal(findActiveOperation(root), null);

  moveDir(root, OP_B);
  appendJournal(root, OP_B, { step: 'complete', status: 'done' });
  assert.equal(findActiveOperation(root), null);
  writeFile(root, `_meta/knowledge-moves/${OP_B}/journal.jsonl`, '{"step":"rolled_back","status":"done"}\n');
  assert.equal(findActiveOperation(root), null);

  writeFile(root, `_meta/knowledge-moves/${OP_ID}/journal.jsonl`, '{"step":"begin","status":"done"}\n');
  assert.equal(findActiveOperation(root), OP_ID);
  assert.equal(readFile(root, `_meta/knowledge-moves/${OP_ID}/journal.jsonl`).includes('begin'), true);

  appendJournal(root, OP_ID, { step: 'complete', status: 'done' });
  mkdirSync(join(root, '_meta', 'knowledge-moves', '44444444-4444-4444-8444-444444444444'), { recursive: true });
  writeFile(root, '_meta/knowledge-moves/44444444-4444-4444-8444-444444444444/journal.jsonl', '{"step":"begin","status":"done"}\n');
  assert.equal(findActiveOperation(root), '44444444-4444-4444-8444-444444444444');
});

test('findActiveOperation maps seam failures to unsafe_path and state_invalid', (t) => {
  const root = tmpRoot(t);
  withDeps({ requireDirectory: () => { throw new Error('x'); } }, () => {
    expectMoveError(() => findActiveOperation(root), 'unsafe_path');
  });
  moveDir(root);
  withDeps({ readdirSync: () => { throw new Error('x'); } }, () => {
    expectMoveError(() => findActiveOperation(root), 'state_invalid');
  });
});

test('removeTextFile removes matching files and tolerates absent files with null revision', (t) => {
  const root = tmpRoot(t);
  removeTextFile(root, ['alpha', 'notes', 'x.md'], null, 'note file');
  writeFile(root, 'alpha/notes/x.md', 'body\n');
  removeTextFile(root, ['alpha', 'notes', 'x.md'], sha('body\n'), 'note file');
  assert.equal(exists(root, 'alpha/notes/x.md'), false);
});

test('removeTextFile refuses stale revisions and read races', (t) => {
  const root = tmpRoot(t);
  const segments = ['alpha', 'notes', 'x.md'];
  let thrown = (() => {
    try {
      removeTextFile(root, segments, HEX_A, 'note file');
      return null;
    } catch (error) { return error; }
  })();
  assert.ok(thrown instanceof KnowledgePublicationError);
  assert.equal(thrown.code, 'stale_write');

  writeFile(root, 'alpha/notes/x.md', 'body\n');
  try { removeTextFile(root, segments, HEX_A, 'note file'); assert.fail('expected stale_write'); } catch (error) {
    assert.equal(error.code, 'stale_write');
  }

  let calls = 0;
  withDeps({
    readTextFile: () => {
      calls += 1;
      return calls === 1 ? { content: 'body\n', hash: sha('body\n') } : { content: 'other\n', hash: sha('other\n') };
    },
  }, () => {
    try { removeTextFile(root, segments, sha('body\n'), 'note file'); assert.fail('expected stale_write'); } catch (error) {
      assert.equal(error.code, 'stale_write');
      assert.ok(error.message.includes('changed before removal'));
    }
  });

  withDeps({ unlinkSync: () => { throw new Error('nope'); } }, () => {
    try { removeTextFile(root, segments, sha('body\n'), 'note file'); assert.fail('expected publication_failed'); } catch (error) {
      assert.ok(error instanceof KnowledgePublicationError);
      assert.equal(error.code, 'publication_failed');
      assert.ok(error.cause !== undefined);
    }
  });
});
