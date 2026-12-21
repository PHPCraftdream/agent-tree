// CLI regression tests for portable-memory/command.js wiring (part C1):
// `index sync|rebuild` arg parsing, success output and exact result shape,
// every refusal mapping to machine outcomes, dispatch/authority/flag gating,
// and the schema-2 result projection allowlist (no secret leakage).
// The command binds the snapshot revision BEFORE discovery: validation and
// unsafe-stored-snapshot refusals happen before discovery or sync/rebuild run.
// Deterministic race regressions cover both `index sync` and `index rebuild`
// refusing stale_write when a competitor publishes after the binding, plus the
// expectedRevision validation performed by syncMarkdownMemory/rebuildMarkdownMemory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PortableMemoryError, cmdIndex, syncMarkdownMemory, rebuildMarkdownMemory,
} from '../../../../../../../../../skills/agent-new/assets/lib/coordination/meta/portable-memory/index.js';
import {
  MarkdownSnapshotError, readMarkdownSnapshot,
} from '../../../../../../../../../skills/agent-new/assets/markdown/snapshot-store.js';
import { EngineDie } from '../../../../../../../../../skills/agent-new/assets/lib/foundation/state.js';
import { setOutcomeObserver } from '../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js';
import {
  defaultDispatchDeps, dispatchCommand, validateCommandFlags,
} from '../../../../../../../../../skills/agent-new/assets/commands/dispatch.js';
import { projectResult } from '../../../../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js';
import { tmpRoot, areaFiles } from '../fixtures.js';

const ID1 = 'doc-11111111-1111-4111-8111-111111111111';
const ID2 = 'doc-22222222-2222-4222-8222-222222222222';
const ID4 = 'doc-44444444-4444-4444-8444-444444444444';
const ID5 = 'doc-55555555-5555-4555-8555-555555555555';
const R1 = '1'.repeat(64);
const R2 = '2'.repeat(64);
const R3 = '3'.repeat(64);
const R4 = '4'.repeat(64);
const AREAS = ['coord', 'coord/worker'];

const refusal = (reason_code, exit_code, safe_next_action) => ({
  outcome: 'pre_call_refusal', reason_code, exit_code, work_started: false,
  partial: false, paid_stage: 'not_started', ids: {}, safe_next_action,
});

// Install an outcome observer, run fn, restore the observer in finally.
function capture(fn) {
  const events = [];
  const restore = setOutcomeObserver((event) => events.push(event));
  let value;
  let error;
  try { value = fn(); } catch (caught) { error = caught; } finally { restore(); }
  return { value, error, events, machine: events.find((e) => e.type === 'machine_outcome')?.document ?? null };
}

const dieOf = (fn) => {
  const out = capture(fn);
  assert.ok(out.error instanceof EngineDie, `expected EngineDie, got: ${String(out.error)}`);
  return out;
};

test('malformed parsedArgs refuse with the usage message and a pre-call refusal envelope', () => {
  for (const parsedArgs of [{ _: [] }, { _: ['other'] }, { _: ['sync', 'extra'] }, {}]) {
    let outputCalls = 0;
    const out = dieOf(() => cmdIndex({
      parsedArgs, output: () => { outputCalls += 1; },
      readSnapshot: () => { throw new Error('readSnapshot must not run for a malformed request'); },
    }));
    assert.equal(out.error.code, 1);
    assert.match(out.error.message, /Usage: index sync\|rebuild/);
    assert.equal(outputCalls, 0, 'output must never run for a refused request');
    assert.deepEqual(out.machine, refusal('index_invalid_request', 1, 'correct_request'));
  }
});

test('an unsafe stored snapshot is refused before discovery or sync/rebuild', () => {
  let discovered = 0;
  let acted = 0;
  const out = dieOf(() => cmdIndex({
    parsedArgs: { _: ['sync'] }, output: () => { throw new Error('output must not run'); },
    readSnapshot: () => ({ status: 'unsafe', reason: 'unsafe_path', revision: null }),
    discover: () => { discovered += 1; return []; },
    sync: () => { acted += 1; throw new Error('sync must not run'); },
    rebuild: () => { acted += 1; throw new Error('rebuild must not run'); },
  }));
  assert.equal(out.error.code, 1);
  assert.equal(discovered, 0);
  assert.equal(acted, 0);
  assert.match(out.error.message, /Index sync refused \(unsafe_path\)/);
  assert.deepEqual(out.machine, refusal('index_unsafe_path', 1, 'inspect_state_no_retry'));
});

test('index sync publishes the discovered areas and prints the exact change summary', (t) => {
  const root = tmpRoot(t);
  const core = {
    status: 'published', revision: R1, snapshotRevision: R2, previous: { status: 'ok', reason: null },
    changes: [
      { kind: 'added', path: 'coord/charter.md', id: ID1 },
      { kind: 'added', path: 'coord/new.md', id: null },
      { kind: 'changed', path: 'coord/notes/a.md', id: ID2, previousId: ID1 },
      { kind: 'deleted', path: 'coord/old.md', id: null },
      { kind: 'renamed', from: 'coord/a.md', to: 'coord/b.md', id: ID4, contentChanged: true },
      { kind: 'renamed', from: 'coord/c.md', to: 'coord/d.md', id: ID4, contentChanged: false },
      { kind: 'copied', from: 'coord/src.md', path: 'coord/dst.md', id: ID5 },
    ],
  };
  const lines = [];
  const result = cmdIndex({
    parsedArgs: { _: ['sync'] },
    root,
    output: (line) => lines.push(line),
    discover: (discoveredRoot) => { assert.equal(discoveredRoot, root); return AREAS; },
    sync: (syncRoot, areas, options) => {
      assert.equal(syncRoot, root);
      assert.deepEqual(areas, AREAS);
      assert.deepEqual(options, { completeAreas: true, expectedRevision: null });
      return core;
    },
    rebuild: () => { throw new Error('rebuild must not be called during sync'); },
  });
  assert.deepEqual(result, {
    action: 'sync', status: 'published', areas: AREAS, changes: core.changes,
    revision: R1, snapshot_revision: R2, previous: { status: 'ok', reason: null },
  });
  assert.deepEqual(lines, [
    'Markdown index synced: published (2 area(s), 7 change(s))',
    '  previous: ok',
    `  revision: ${R1}`,
    `  snapshot revision: ${R2}`,
    `  added coord/charter.md (${ID1})`,
    '  added coord/new.md',
    `  changed coord/notes/a.md (${ID2})`,
    '  deleted coord/old.md',
    '  renamed coord/a.md -> coord/b.md (content changed)',
    '  renamed coord/c.md -> coord/d.md',
    '  copied coord/src.md -> coord/dst.md',
  ]);
});

test('index rebuild publishes the whole store and never carries a changes key', () => {
  const lines = [];
  const result = cmdIndex({
    parsedArgs: { _: ['rebuild'] },
    root: 'ROOT',
    output: (line) => lines.push(line),
    readSnapshot: () => ({ status: 'corrupt', reason: 'invalid_json', revision: R2 }),
    discover: () => [],
    sync: () => { throw new Error('sync must not be called during rebuild'); },
    rebuild: (root, areas, options) => {
      assert.equal(root, 'ROOT');
      assert.deepEqual(areas, []);
      assert.deepEqual(options, { completeAreas: true, expectedRevision: R2 });
      return {
        status: 'published', revision: R3, snapshotRevision: R4,
        previous: { status: 'corrupt', reason: 'invalid_json' },
      };
    },
  });
  assert.deepEqual(result, {
    action: 'rebuild', status: 'published', areas: [], revision: R3,
    snapshot_revision: R4, previous: { status: 'corrupt', reason: 'invalid_json' },
  });
  assert.ok(!('changes' in result), 'a rebuild result must not carry changes');
  assert.deepEqual(lines, [
    'Markdown index rebuilt: published (0 area(s), 0 change(s))',
    '  previous: corrupt (invalid_json)',
    `  revision: ${R3}`,
    `  snapshot revision: ${R4}`,
  ]);
});

test('a discover conflict refuses as index_conflict with inspect_state_no_retry', () => {
  const out = dieOf(() => cmdIndex({
    parsedArgs: { _: ['sync'] }, output: () => { throw new Error('output must not run'); },
    readSnapshot: () => ({ status: 'ok', reason: null, revision: R1 }),
    discover: () => { throw new PortableMemoryError('conflict', 'Both node.json and agent.ktav exist at coord; refusing to choose a winner'); },
  }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /Index sync refused \(conflict\)/);
  assert.deepEqual(out.machine, refusal('index_conflict', 1, 'inspect_state_no_retry'));
});

test('an incomplete_scope sync refusal maps to correct_request', () => {
  const out = dieOf(() => cmdIndex({
    parsedArgs: { _: ['sync'] }, output: () => { throw new Error('output must not run'); },
    readSnapshot: () => ({ status: 'ok', reason: null, revision: R1 }),
    discover: () => [],
    sync: (root, areas, options) => {
      assert.deepEqual(options, { completeAreas: true, expectedRevision: R1 });
      throw new PortableMemoryError('incomplete_scope', 'needs complete list');
    },
  }));
  assert.equal(out.error.code, 1);
  assert.deepEqual(out.machine, refusal('index_incomplete_scope', 1, 'correct_request'));
});

test('a stale_write snapshot refusal maps to retry_from_start', () => {
  const out = dieOf(() => cmdIndex({
    parsedArgs: { _: ['sync'] }, output: () => { throw new Error('output must not run'); },
    readSnapshot: () => ({ status: 'ok', reason: null, revision: R1 }),
    discover: () => [],
    sync: (root, areas, options) => {
      assert.deepEqual(options, { completeAreas: true, expectedRevision: R1 });
      throw new MarkdownSnapshotError('stale_write', 'snapshot was changed by another writer');
    },
  }));
  assert.equal(out.error.code, 1);
  assert.deepEqual(out.machine, refusal('index_stale_write', 1, 'retry_from_start'));
});

test('a snapshot_locked refusal dies with exit code 7', () => {
  const out = dieOf(() => cmdIndex({
    parsedArgs: { _: ['sync'] }, output: () => { throw new Error('output must not run'); },
    readSnapshot: () => ({ status: 'ok', reason: null, revision: R1 }),
    discover: () => [],
    sync: (root, areas, options) => {
      assert.deepEqual(options, { completeAreas: true, expectedRevision: R1 });
      throw new MarkdownSnapshotError('snapshot_locked', 'snapshot publication mutex timed out');
    },
  }));
  assert.equal(out.error.code, 7);
  assert.deepEqual(out.machine, refusal('index_snapshot_locked', 7, 'retry_from_start'));
});

test('an unsafe_path rebuild refusal keeps inspect_state_no_retry', () => {
  const out = dieOf(() => cmdIndex({
    parsedArgs: { _: ['rebuild'] }, output: () => { throw new Error('output must not run'); },
    readSnapshot: () => ({ status: 'ok', reason: null, revision: R1 }),
    discover: () => [],
    rebuild: (root, areas, options) => {
      assert.deepEqual(options, { completeAreas: true, expectedRevision: R1 });
      throw new PortableMemoryError('unsafe_path', 'stored markdown snapshot path is unsafe');
    },
  }));
  assert.match(out.error.message, /Index rebuild refused \(unsafe_path\)/);
  assert.deepEqual(out.machine, refusal('index_unsafe_path', 1, 'inspect_state_no_retry'));
});

test('an unknown error from sync propagates unchanged with no observed events', () => {
  const boom = new TypeError('boom');
  const out = capture(() => cmdIndex({
    parsedArgs: { _: ['sync'] }, output: () => {}, discover: () => [],
    readSnapshot: () => ({ status: 'ok', reason: null, revision: R1 }),
    sync: (root, areas, options) => {
      assert.deepEqual(options, { completeAreas: true, expectedRevision: R1 });
      throw boom;
    },
  }));
  assert.equal(out.error, boom);
  assert.ok(!(out.error instanceof EngineDie));
  assert.deepEqual(out.events, []);
});

test('dispatchCommand routes index to deps.cmdIndex with the parsed args only', () => {
  assert.equal(typeof defaultDispatchDeps.cmdIndex, 'function');
  let called = 0;
  let seen = null;
  const deps = { ...defaultDispatchDeps, cmdIndex: (options) => { called += 1; seen = options; return 'routed'; } };
  const routed = dispatchCommand('index', 'sync', { _: ['sync'] }, { deps, caller: { agent: null, via: 'owner' }, validate: () => {} });
  assert.equal(routed, 'routed');
  assert.equal(called, 1);
  assert.deepEqual(seen, { parsedArgs: { _: ['sync'] } });
});

test('an agent caller is refused the owner-only index command', () => {
  let called = 0;
  const deps = { ...defaultDispatchDeps, cmdIndex: () => { called += 1; return 'routed'; } };
  const out = dieOf(() => dispatchCommand('index', 'sync', { _: ['sync'] }, { deps, caller: { agent: 'coord', via: 'env' }, validate: () => {} }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /owner-only/);
  assert.equal(called, 0, 'cmdIndex must never run for an agent caller');
});

test('validateCommandFlags gates the index scope and unknown flags', () => {
  assert.deepEqual(validateCommandFlags('index', 'sync', { _: ['sync'] }), { scope: 'index sync', ownFlags: [] });
  assert.deepEqual(validateCommandFlags('index', 'rebuild', { _: ['rebuild'], 'output-format': 'json-v2' }),
    { scope: 'index rebuild', ownFlags: [] });
  const out = dieOf(() => validateCommandFlags('index', 'sync', { _: ['sync'], json: true }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /Unknown flag --json/);
});

test('sync and rebuild refuse stale_write when a competitor adds an area after the revision is bound (both commands)', (t) => {
  for (const action of ['sync', 'rebuild']) {
    const root = tmpRoot(t);
    areaFiles(root, 'old', { 'charter.md': '# Old\n', 'notes/a.md': '# A\n' });
    const initial = syncMarkdownMemory(root, ['old'], { completeAreas: true });
    assert.equal(initial.status, 'published');
    areaFiles(root, 'brandnew', { 'charter.md': '# New\n', 'notes/b.md': '# B\n' });
    let competitor = null;
    const out = capture(() => cmdIndex({
      parsedArgs: { _: [action] }, root,
      output: () => { throw new Error('output must not run on refusal'); },
      discover: () => {
        // The competitor publishes a snapshot that includes the newly added
        // area after cmdIndex bound the earlier revision but before this
        // command's stale list reaches sync/rebuild.
        competitor = syncMarkdownMemory(root, ['old', 'brandnew'], { completeAreas: true });
        return ['old'];
      },
    }));
    assert.ok(out.error instanceof EngineDie, `expected EngineDie, got ${String(out.error)}`);
    assert.equal(out.error.code, 1);
    assert.match(out.error.message, new RegExp(`Index ${action} refused \\(stale_write\\)`));
    assert.deepEqual(out.machine, refusal('index_stale_write', 1, 'retry_from_start'));
    assert.equal(competitor.status, 'published');
    const after = readMarkdownSnapshot(root);
    assert.equal(after.status, 'ok');
    assert.equal(after.revision, competitor.revision, 'the competitor snapshot must remain current');
    const paths = after.snapshot.documents.map((record) => record.path);
    for (const expected of [
      '.agents/brandnew/charter.md', '.agents/brandnew/notes/b.md',
      '.agents/old/charter.md', '.agents/old/notes/a.md',
    ]) {
      assert.ok(paths.includes(expected), `newer snapshot lost ${expected}`);
    }
  }
});

test('sync and rebuild validate a bound expectedRevision before reading or writing the snapshot', (t) => {
  for (const publish of [syncMarkdownMemory, rebuildMarkdownMemory]) {
    const root = tmpRoot(t);
    areaFiles(root, 'old', { 'charter.md': '# Old\n', 'notes/a.md': '# A\n' });
    for (const bad of ['XYZ', 5, true, R1.slice(1)]) {
      assert.throws(() => publish(root, ['old'], { completeAreas: true, expectedRevision: bad }),
        (error) => error instanceof MarkdownSnapshotError && error.code === 'invalid_request');
    }
    const published = publish(root, ['old'], { completeAreas: true, expectedRevision: null });
    assert.equal(published.status, 'published');
    assert.throws(() => publish(root, ['old'], { completeAreas: true, expectedRevision: '0'.repeat(64) }),
      (error) => error instanceof MarkdownSnapshotError && error.code === 'stale_write');
  }
});

const LEAKY_PAYLOAD = {
  action: 'sync', status: 'published',
  areas: ['coord', 'coord/worker', '../bad', '_meta', '/abs', '', 'a//b', 'a\\b', 5, 'ok-area'],
  changes: [
    { kind: 'added', path: 'coord/new.md', id: ID1 },
    { kind: 'added', path: '/abs', id: ID1 },
    { kind: 'added', path: 'coord/b.md', id: 'nope' },
    { kind: 'added', path: null, id: ID1 },
    { kind: 'added', path: 'a\\b', id: ID1 },
    { kind: 'added', path: ['C', ':/x'].join(''), id: ID1 },
    { kind: 'added', path: 'ctl\u0000x', id: ID1 },
    { kind: 'added', path: 'up/../down', id: ID1 },
    { kind: 'added', path: 'x'.repeat(301), id: ID1 },
    { kind: 'changed', path: 'coord/ch.md', id: ID1, previousId: ID2 },
    { kind: 'changed', path: 'coord/ch2.md', id: ID1, previousId: null },
    { kind: 'changed', path: 'coord/ch3.md', id: ID1, previousId: 'bad-id' },
    { kind: 'changed', path: 'coord/ch4.md', id: ID1 },
    { kind: 'deleted', path: 'coord/del.md', id: null },
    { kind: 'deleted', path: 'coord/del2.md', id: ID1 },
    { kind: 'renamed', from: 'a.md', to: 'b.md', id: ID1, contentChanged: true },
    { kind: 'renamed', from: 'c.md', to: 'd.md', id: ID1, contentChanged: false },
    { kind: 'renamed', from: 'e.md', to: 'f.md', id: ID1, contentChanged: 'yes' },
    { kind: 'copied', from: 'g.md', path: 'h.md', id: ID1 },
    { kind: 'copied', from: 'i.md', path: 'j.md', id: null },
    { kind: 'unknown', path: 'x' },
    'string row',
    ['array row'],
  ],
  revision: R1, snapshot_revision: R2, previous: { status: 'ok', reason: null },
  secrets: 'LEAK', document_content: 'LEAK',
};

test('projectResult allowlists the sync payload exactly and leaks nothing', () => {
  const projected = projectResult('index sync', LEAKY_PAYLOAD);
  assert.deepEqual(projected, {
    action: 'sync', status: 'published',
    areas: ['coord', 'coord/worker', 'ok-area'],
    changes: [
      { kind: 'added', path: 'coord/new.md', id: ID1 },
      { kind: 'changed', path: 'coord/ch.md', id: ID1, previousId: ID2 },
      { kind: 'changed', path: 'coord/ch2.md', id: ID1, previousId: null },
      { kind: 'deleted', path: 'coord/del.md', id: null },
      { kind: 'deleted', path: 'coord/del2.md', id: ID1 },
      { kind: 'renamed', from: 'a.md', to: 'b.md', id: ID1, contentChanged: true },
      { kind: 'renamed', from: 'c.md', to: 'd.md', id: ID1, contentChanged: false },
      { kind: 'copied', from: 'g.md', path: 'h.md', id: ID1 },
    ],
    revision: R1, snapshot_revision: R2, previous: { status: 'ok', reason: null },
  });
  assert.ok(!JSON.stringify(projected).includes('LEAK'), 'no secret field may reach the projection');
});

test('projectIndexResult drops malformed fields on the sync branch', () => {
  assert.equal(projectResult('index sync', { action: 'other', status: 'published' }), undefined);
  assert.equal(projectResult('index sync', { action: 'sync', status: 'draft' }), undefined);
  const weak = projectResult('index sync', {
    action: 'sync', status: 'published', areas: 'no', changes: 'no',
    revision: 'XYZ', snapshot_revision: 5, previous: { status: 'nope', reason: 'x' },
  });
  assert.deepEqual(weak, { action: 'sync', status: 'published', changes: [] });
  const reasonSpaced = projectResult('index sync', {
    action: 'sync', status: 'published', previous: { status: 'corrupt', reason: 'bad reason with spaces' },
  });
  assert.deepEqual(reasonSpaced.previous, { status: 'corrupt', reason: null });
  const reasonLong = projectResult('index sync', {
    action: 'sync', status: 'published', previous: { status: 'ok', reason: 'x'.repeat(65) },
  });
  assert.deepEqual(reasonLong.previous, { status: 'ok', reason: null });
  const reasonKept = projectResult('index sync', {
    action: 'sync', status: 'published', previous: { status: 'incompatible', reason: 'unsupported_store_version' },
  });
  assert.deepEqual(reasonKept.previous, { status: 'incompatible', reason: 'unsupported_store_version' });
  assert.equal('previous' in projectResult('index sync', { action: 'sync', status: 'published', previous: null }), false);
  assert.equal('previous' in projectResult('index sync', { action: 'sync', status: 'published' }), false);
});

test('projectResult projects a valid rebuild payload without a changes key', () => {
  const projected = projectResult('index rebuild', {
    action: 'rebuild', status: 'published', areas: ['coord', 'coord/worker'],
    revision: R3, snapshot_revision: R4, changes: 'LEAK', secrets: 'LEAK', document_content: 'LEAK',
  });
  assert.deepEqual(projected, {
    action: 'rebuild', status: 'published', areas: ['coord', 'coord/worker'],
    revision: R3, snapshot_revision: R4,
  });
  assert.ok(!('changes' in projected));
  assert.ok(!JSON.stringify(projected).includes('LEAK'));
});

test('non-object results and null return undefined for index commands', () => {
  assert.equal(projectResult('index sync', null), undefined);
  assert.equal(projectResult('index sync', 'x'), undefined);
  assert.equal(projectResult('index rebuild', []), undefined);
});
