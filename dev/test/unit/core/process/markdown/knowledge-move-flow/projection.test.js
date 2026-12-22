// Unit tests for the §9 knowledge move projection (knowledge-command/
// projections.js) and its wiring into the backend-call result projections.
// Pure allowlist checks: no filesystem, clock or network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  projectKnowledgeMoveResult,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/projections.js';
import {
  projectKnowledgeMoveResult as moveViaIndex, cmdKnowledgeMove as moveViaCommandIndex,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-command/index.js';
import {
  cmdKnowledgeMove as moveViaWriteIndex,
} from '../../../../../../../skills/agent-new/assets/lib/coordination/meta/knowledge-write/index.js';
import {
  projectResult, machineResult,
} from '../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js';
import { ID_A, OP_ID, HEX_A, HEX_B, HEX_C } from '../knowledge-move/fixtures.js';

const FROM = { area: 'alpha', path: '.agents/alpha/notes/x.md' };
const TO = { area: 'beta', path: '.agents/beta/notes/x.md' };
const CHANGES = [
  { path: '.agents/beta/notes/x.md', action: 'create', role: 'document', revision: HEX_B },
  { path: '.agents/alpha/notes/x.md', action: 'delete', role: 'document', revision: null },
];

test('the facades re-export projectKnowledgeMoveResult and cmdKnowledgeMove', () => {
  assert.strictEqual(typeof projectKnowledgeMoveResult, 'function');
  assert.strictEqual(moveViaIndex, projectKnowledgeMoveResult);
  assert.strictEqual(moveViaCommandIndex, moveViaWriteIndex);
  assert.strictEqual(typeof moveViaWriteIndex, 'function');
});

function validPreview() {
  return {
    version: 1, operation: 'move', action: 'preview', status: 'ready', partial: false,
    operationId: null, planId: HEX_A, id: ID_A, from: FROM, to: TO,
    changes: CHANGES,
    findings: [
      { code: 'link_destination_unsupported', severity: 'error', path: '.agents/alpha/notes/x.md',
        area: 'alpha', detail: 'link destination cannot be recomputed: unrenderable_destination' },
      { code: 'same_area', severity: 'info', detail: 'the destination area is the current area; nothing to move' },
    ],
    index: null, git: null, error: null,
    extra: 1, body: 'SECRET',
  };
}

function validApply() {
  return {
    version: 1, operation: 'move', action: 'apply', status: 'published', partial: false,
    operationId: OP_ID, planId: HEX_A, id: ID_A, from: FROM, to: TO,
    changes: CHANGES, findings: [],
    index: { status: 'synced', revision: HEX_B, snapshotRevision: HEX_C, error: null },
    git: { policy: 'current', status: 'committed', reason: null,
      committed: ['.agents/beta/notes/x.md', '../x', 42] },
    error: null,
  };
}

const MOVE_APPLY = {
  version: 1, operation: 'move', action: 'apply', status: 'published', partial: false,
  operationId: OP_ID, planId: HEX_A, id: ID_A,
  from: { area: 'alpha', path: '.agents/alpha/notes/x.md' },
  to: { area: 'beta', path: '.agents/beta/notes/x.md' },
  changes: [
    { path: '.agents/beta/notes/x.md', action: 'create', role: 'document', revision: HEX_B },
    { path: '.agents/alpha/notes/x.md', action: 'delete', role: 'document', revision: null },
  ],
  findings: [],
  index: { status: 'synced', revision: HEX_B, snapshotRevision: HEX_C, error: null },
  git: { policy: 'current', status: 'committed', reason: null, committed: ['.agents/beta/notes/x.md'] },
  error: null,
};

test('a valid preview projects exactly, dropping unknown and private fields', () => {
  const out = projectKnowledgeMoveResult(validPreview());
  assert.notEqual(out, undefined);
  assert.deepStrictEqual(out, {
    version: 1, operation: 'move', action: 'preview', status: 'ready', partial: false,
    operationId: null, planId: HEX_A, id: ID_A,
    from: { area: 'alpha', path: '.agents/alpha/notes/x.md' },
    to: { area: 'beta', path: '.agents/beta/notes/x.md' },
    changes: CHANGES,
    findings: [
      { code: 'link_destination_unsupported', severity: 'error',
        detail: 'link destination cannot be recomputed: unrenderable_destination',
        path: '.agents/alpha/notes/x.md', area: 'alpha' },
      { code: 'same_area', severity: 'info',
        detail: 'the destination area is the current area; nothing to move' },
    ],
    index: null, git: null, error: null,
  });
  assert.strictEqual(JSON.stringify(out).includes('SECRET'), false);
});

test('a valid apply projects exactly and filters unsafe committed paths', () => {
  assert.deepStrictEqual(projectKnowledgeMoveResult(validApply()), MOVE_APPLY);
});

test('invalid optional fields collapse to null while the result still projects', () => {
  const bad = (patch) => projectKnowledgeMoveResult({ ...validApply(), ...patch });
  const index = bad({ index: { status: 'synced', revision: 'zz', snapshotRevision: 42,
    error: { code: 'BAD', message: 'x' } } });
  assert.notEqual(index, undefined);
  assert.strictEqual(index.index.revision, null);
  assert.strictEqual(index.index.snapshotRevision, null);
  assert.strictEqual(index.index.error, null);
  const gitReason = bad({ git: { policy: 'current', status: 'committed', reason: 'bad\u0000reason',
    committed: ['.agents/beta/notes/x.md'] } });
  assert.strictEqual(gitReason.git.reason, null);
  const gitLong = bad({ git: { policy: 'current', status: 'committed', reason: 'r'.repeat(301),
    committed: ['.agents/beta/notes/x.md'] } });
  assert.strictEqual(gitLong.git.reason, null);
  const err = bad({ error: 'nope' });
  assert.strictEqual(err.error, null);
  const errCode = bad({ error: { code: 'failed', message: '' } });
  assert.strictEqual(errCode.error, null);
});

test('minimal index and git stages project with null defaults', () => {
  const out = projectKnowledgeMoveResult({
    ...validApply(), index: { status: 'synced' }, git: { status: 'skipped', policy: null },
  });
  assert.notEqual(out, undefined);
  assert.deepStrictEqual(out.index, { status: 'synced', revision: null, snapshotRevision: null, error: null });
  assert.deepStrictEqual(out.git, { policy: null, status: 'skipped', reason: null, committed: [] });
});

test('malformed results return undefined (early returns)', () => {
  const base = validApply();
  const bad = (patch) => projectKnowledgeMoveResult({ ...base, ...patch });
  assert.strictEqual(projectKnowledgeMoveResult(null), undefined);
  assert.strictEqual(projectKnowledgeMoveResult(undefined), undefined);
  assert.strictEqual(projectKnowledgeMoveResult(42), undefined);
  assert.strictEqual(projectKnowledgeMoveResult('x'), undefined);
  assert.strictEqual(projectKnowledgeMoveResult([]), undefined);
  assert.strictEqual(bad({ version: 2 }), undefined);
  assert.strictEqual(bad({ operation: 'save' }), undefined);
  assert.strictEqual(bad({ action: 'destroy' }), undefined);
  assert.strictEqual(bad({ status: 'failed' }), undefined);
  assert.strictEqual(bad({ partial: 'no' }), undefined);
  assert.strictEqual(bad({ planId: 'zz' }), undefined);
  assert.strictEqual(bad({ planId: null }), undefined);
  assert.strictEqual(bad({ id: 'doc-bad' }), undefined);
  assert.strictEqual(bad({ id: 5 }), undefined);
  assert.strictEqual(bad({ operationId: 'not-a-uuid' }), undefined);
  assert.strictEqual(bad({ operationId: 42 }), undefined);
  for (const from of [undefined, null, [], { area: 'alpha' }, { area: 'a/../b', path: '.agents/x' },
    { area: 'alpha', path: 'a/../b' }, { area: 'alpha', path: 'a\\b' }, { area: 'alpha', path: '/abs' },
    { area: 'alpha', path: 'con' }, { area: 'alpha', path: 'a\u0000b' }, { area: '/abs', path: '.agents/x' },
    { area: '_meta', path: '.agents/x' }]) {
    assert.strictEqual(bad({ from }), undefined, `from: ${JSON.stringify(from)}`);
  }
  assert.strictEqual(bad({ to: null }), undefined);
  assert.strictEqual(bad({ to: { area: 'beta', path: 'a\\b' } }), undefined);
  assert.strictEqual(bad({ changes: 'nope' }), undefined);
  const change = (row) => bad({ changes: [row] });
  assert.strictEqual(change(null), undefined);
  assert.strictEqual(change('str'), undefined);
  assert.strictEqual(change({ path: 'a\\b', action: 'create', role: 'document', revision: null }), undefined);
  assert.strictEqual(change({ path: '.agents/x', action: 'destroy', role: 'document', revision: null }), undefined);
  assert.strictEqual(change({ path: '.agents/x', action: 'create', role: 'kind', revision: null }), undefined);
  assert.strictEqual(change({ path: '.agents/x', action: 'create', role: 'document', revision: 42 }), undefined);
  assert.strictEqual(change({ path: '.agents/x', action: 'create', role: 'document', revision: 'nope' }), undefined);
  assert.strictEqual(change({ path: '.agents/x', action: 'create', role: 'document' }), undefined);
  assert.strictEqual(bad({ findings: 'nope' }), undefined);
  const finding = (row) => bad({ findings: [row] });
  assert.strictEqual(finding(null), undefined);
  assert.strictEqual(finding('str'), undefined);
  assert.strictEqual(finding({ code: 'Bad', severity: 'info', detail: 'x' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'fatal', detail: 'x' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: '' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: 'd'.repeat(301) }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: 'd\u0000' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: 'x', path: 'a/../b' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: 'x', area: '../x' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: 'x', operation: 'not-uuid' }), undefined);
  assert.strictEqual(finding({ code: 'ok_code', severity: 'info', detail: 'x',
    operation: '22222222-2222-1222-8222-222222222222' }), undefined);
  assert.strictEqual(bad({ index: 'nope' }), undefined);
  assert.strictEqual(bad({ index: { status: 'bogus' } }), undefined);
  assert.strictEqual(bad({ git: 5 }), undefined);
  assert.strictEqual(bad({ git: { status: 'bogus' } }), undefined);
  assert.strictEqual(bad({ git: { status: 'skipped', policy: 'everywhere' } }), undefined);
});

// --- backend-call result projections -----------------------------------------

const PUBLICATION = {
  version: 1, operation: 'save', status: 'published', partial: false, area: 'coord', id: ID_A,
  document: { path: '.agents/coord/notes/a.md', action: 'create', changed: true, published: true, revision: HEX_A },
  navigation: { path: '.agents/coord/index.md', action: 'none', changed: false, published: false,
    revision: null, error: null },
  index: { status: 'synced', revision: HEX_B, snapshotRevision: HEX_C, changes: [], error: null },
  git: { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: ['.agents/coord/notes/a.md'] },
};

test('projectResult and machineResult route the move projection by command name', () => {
  assert.deepStrictEqual(projectResult('knowledge move', validApply()), MOVE_APPLY);
  assert.deepStrictEqual(machineResult('knowledge move', { result: validApply() }), MOVE_APPLY);
  assert.strictEqual(machineResult('knowledge move', {}), undefined);
  assert.strictEqual(projectResult('other', validApply()), undefined);
  assert.strictEqual(machineResult('other', {}), undefined);
  const saved = projectKnowledgeMoveResult(validApply());
  assert.strictEqual(JSON.stringify(saved).includes('SECRET'), false);
});

test('the publication false branch still projects knowledge save results', () => {
  const out = projectResult('knowledge save', PUBLICATION);
  assert.notEqual(out, undefined);
  assert.deepStrictEqual(out, {
    version: 1, operation: 'save', status: 'published', partial: false, area: 'coord', id: ID_A,
    document: { path: '.agents/coord/notes/a.md', action: 'create', changed: true, published: true,
      revision: HEX_A },
    navigation: { path: '.agents/coord/index.md', action: 'none', changed: false, published: false,
      revision: null, error: null },
    index: { status: 'synced', revision: HEX_B, snapshotRevision: HEX_C, changes: [], error: null },
    git: { policy: 'off', status: 'skipped', reason: 'cell_commits=off', committed: ['.agents/coord/notes/a.md'] },
  });
  assert.deepStrictEqual(machineResult('knowledge save', { result: PUBLICATION }), out);
  assert.deepStrictEqual(machineResult('decision record', { result: PUBLICATION }), out);
});
