// Unit coverage of the json-v2 result projections that no installed-copy e2e run
// counts: profile/session/status/events/handoff/tree/send projections, the move
// refusal outcomes and the unsafe_path cause allowlist. Every caller-facing field
// passes a closed allowlist, so each case asserts both what passes and what drops.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, useAgentsRoot } from '../../../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-projection-gaps-');
useAgentsRoot(root);
const { projectResult, machineResult, projectMoveFinding }
  = await import('../../../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js');

const OP = '90000000-0000-4000-8000-000000000001';
const RUN_UUID = '90000000-0000-4000-8000-000000000002';

test('profile restore/export keep only safe node rows; export also reports the source format', () => {
  const report = {
    dry_run: true, source_format: 5,
    nodes: [{ address: 'lead', status: 'migrated', path: 'x' }, { address: '../bad', status: 'ok' },
      { address: 'lead/a', status: 'BAD STATUS' }, null],
  };
  assert.deepEqual(projectResult('profile restore', report), { dry_run: true, nodes: [{ address: 'lead', status: 'migrated' }] });
  assert.deepEqual(projectResult('profile export', report), { source_format: 5, dry_run: true, nodes: [{ address: 'lead', status: 'migrated' }] });
  assert.deepEqual(projectResult('profile export', { source_format: null, nodes: 'x' }), { source_format: null, dry_run: false, nodes: [] });
  assert.deepEqual(projectResult('profile export', { source_format: 'x', dry_run: 1 }), { dry_run: false, nodes: [] });
  assert.equal(projectResult('profile export', 'text'), undefined);
});

test('session list projects only typed fields and drops unsafe rows', () => {
  const out = projectResult('session list', {
    scope: 'lead',
    sessions: [
      { agent: 'lead', session: 'main', title: 'T', state: 'idle', backend: 'claude', calls: 3, cost_usd: 1.5,
        last_used: '2026-01-01T00:00:00Z', forked_from: 'old', lock: { live: true, stale: 0, pid: 9 }, prompt: 'secret' },
      { agent: 'lead', session: 'min', title: 5, state: 5, backend: 5, calls: 1.5, cost_usd: Infinity, last_used: 5, forked_from: '../x', lock: 'x' },
      { agent: '../bad', session: 'main' },
      { agent: 'lead', session: 'a/b' },
      null,
    ],
  });
  assert.equal(out.scope, 'lead');
  assert.deepEqual(out.sessions, [
    { agent: 'lead', session: 'main', title: 'T', state: 'idle', backend: 'claude', calls: 3, cost_usd: 1.5,
      last_used: '2026-01-01T00:00:00Z', forked_from: 'old', lock: { live: true, stale: false } },
    { agent: 'lead', session: 'min' },
  ]);
  assert.deepEqual(projectResult('session list', { scope: '../x', sessions: 'no' }), { scope: null, sessions: [] });
});

test('status exposes only address, state and busy', () => {
  assert.deepEqual(projectResult('status', { address: 'lead', state: 'idle', busy: false, role: 'secret' }),
    { address: 'lead', state: 'idle', busy: false });
  assert.deepEqual(projectResult('status', { address: '../x', state: 5, busy: 'yes' }), {});
  assert.deepEqual(projectResult('status', { busy: true }), { busy: true });
});

const EVENT = { id: 'evt-1-abcdef12', kind: 'area_request', t: '2026-01-01T00:00:00Z', requester: 'lead', address: 'lead/a', status: 'pending', prompt: 'secret' };

test('events re-project each row and pass only a well-formed cursor', () => {
  const out = projectResult('events', {
    scope: 'lead', has_more: true, next_cursor: `abc-1.${'0'.repeat(32)}`,
    events: [EVENT, { ...EVENT, id: 'bad-id' }, { ...EVENT, id: 'evt-2-abcdef12', kind: 'nope' }, null, []],
  });
  assert.equal(out.scope, 'lead');
  assert.equal(out.count, 1);
  assert.equal(out.has_more, true);
  assert.equal(out.next_cursor, `abc-1.${'0'.repeat(32)}`);
  assert.deepEqual(out.events, [{ id: 'evt-1-abcdef12', kind: 'area_request', t: '2026-01-01T00:00:00Z', requester: 'lead', address: 'lead/a', status: 'pending' }]);
  const bare = projectResult('events', { scope: '../x', next_cursor: 'garbage', events: [] });
  assert.deepEqual(bare, { scope: null, count: 0, has_more: false, next_cursor: null, events: [] });
  assert.equal(projectResult('events', { events: 'x' }), undefined);
});

test('area handoff state projection keeps a validated operation id, a known status and boolean progress', () => {
  assert.deepEqual(projectResult('area handoff', { operation_id: OP, status: 'accepted', progress: { a: true, b: 1, c: false } }),
    { operation_id: OP, status: 'accepted', progress: { a: true, c: false } });
  assert.deepEqual(projectResult('area handoff', { operation_id: 'nope', status: 'weird' }), { progress: {} });
});

test('tree and subtree keep allowlisted node fields for safe addresses only', () => {
  const doc = { nodes: [{ address: 'lead', parent: null, children: ['a'], role: 'r', state: 'idle', busy: false, secret: 'x' },
    { address: '../bad', role: 'x' }, null] };
  assert.deepEqual(projectResult('tree', doc), { nodes: [{ address: 'lead', parent: null, children: ['a'], role: 'r', state: 'idle', busy: false }] });
  assert.deepEqual(projectResult('subtree', doc), projectResult('tree', doc));
  assert.equal(projectResult('tree', { nodes: 'x' }), undefined);
});

test('send family: detached runs, completed answers, failures and address fallbacks', () => {
  assert.deepEqual(projectResult('send', { status: 'started', run_id: '12-34', address: 'lead' }, {}),
    { run_id: '12-34', address: 'lead', status: 'started' });
  assert.deepEqual(projectResult('up', { run_id: 'bad', address: '../x' }, { detach: true }), { status: 'started' });
  assert.deepEqual(projectResult('send', { result: 'hello', costUsd: 0.25 }, { _: ['lead'], session: 'work' }),
    { status: 'completed', answer: 'hello', address: 'lead', session: 'work', cost_usd: 0.25 });
  assert.deepEqual(projectResult('delegate task', { result: 'done', cost_usd: 1, address: 'lead/a' }, { _: ['x', 'lead/b'] }),
    { status: 'completed', answer: 'done', address: 'lead/a', session: 'main', cost_usd: 1 });
  assert.deepEqual(projectResult('delegate task', { result: 'x' }, { _: ['x', 'lead/b'], session: 5 }),
    { status: 'completed', answer: 'x', address: 'lead/b' });
  assert.deepEqual(projectResult('relay', { isError: true, result: 'internal prose', costUsd: -1 }, { _: ['../bad'], session: 'a/b' }),
    { status: 'failed' });
  assert.deepEqual(projectResult('send', { result: 'x' }, {}), { status: 'completed', answer: 'x', session: 'main' });
});

test('projectResult returns undefined for non-objects and unknown commands', () => {
  assert.equal(projectResult('send', null, {}), undefined);
  assert.equal(projectResult('send', 'text', {}), undefined);
  assert.equal(projectResult('unknown', {}, {}), undefined);
});

test('unsafe_path finding keeps only bounded string causes', () => {
  const row = projectMoveFinding({ code: 'unsafe_path', severity: 'error', causes: ['reserved', '', 5, 'x'.repeat(301), 'ok'] });
  assert.deepEqual(row.causes, ['reserved', 'ok']);
  assert.equal(projectMoveFinding({ code: 'source_missing' }).causes, undefined);
});

test('move/handoff machine outcomes re-apply the finding and move allowlists', () => {
  const moves = [{ id: OP, old: 'lead/a', new: 'lead/b', extra: 1 }, { id: 'bad', old: 'x', new: 'y' }, null];
  const findings = [{ code: 'active_lock', severity: 'error', address: 'lead/a' }, { code: 'bogus' }];
  const kept = [{ id: OP, old: 'lead/a', new: 'lead/b' }];
  const base = { ids: { address: 'lead/a' }, target: 'lead/b', moves, findings };
  assert.deepEqual(machineResult('move apply', { ...base, reason_code: 'move_apply_blockers_present' }), {
    src: 'lead/a', target: 'lead/b', moves: kept, findings: [{ code: 'active_lock', severity: 'error', address: 'lead/a' }],
  });
  assert.deepEqual(machineResult('move preview', { ...base, reason_code: 'move_preview_blockers_present' }), {
    scope: 'lead/a', src: 'lead/a', target: 'lead/b', moves: kept, findings: [{ code: 'active_lock', severity: 'error', address: 'lead/a' }],
  });
  assert.deepEqual(machineResult('move preview', { reason_code: 'move_preview_blockers_present', ids: {}, findings: [] }),
    { src: null, findings: [] });
  assert.deepEqual(machineResult('area handoff', { reason_code: 'diagnostics_findings_present', ids: { address: 'lead' },
    findings: [{ code: 'handoff_incomplete', severity: 'warn', sender: 'lead' }, { code: 'bogus' }] }),
  { scope: 'lead', findings: [{ code: 'handoff_incomplete', severity: 'warn', sender: 'lead' }] });
  assert.deepEqual(machineResult('delegate area', { reason_code: 'area_request_pending', ids: { address: 'lead/a', operation_id: OP } }),
    { address: 'lead/a', status: 'pending', operation_id: OP });
  assert.deepEqual(machineResult('delegate area', { reason_code: 'area_request_pending', ids: { address: 'lead/a' } }),
    { address: 'lead/a', status: 'pending' });
  assert.equal(machineResult('runs wait', { outcome: 'failure_before_work' }), undefined);
  assert.deepEqual(machineResult('runs result', { outcome: 'failure_after_work', exit_code: 1, answer: 'partial' }),
    { status: 'failed', exit: 1, answer: 'partial' });
});

test('specialist search keeps only positive integer explanation indexes', () => {
  const out = projectResult('specialist search', {
    scope: 'lead', status: 'one_match',
    matches: [
      { address: 'lead/a', explanation: { role: true, competencies: [1, 0, 'x', 3], boundaries: [2, -1] } },
      { address: '../bad', explanation: {} },
      { address: 'lead/b', explanation: { role: 1, competencies: 'no', boundaries: null } },
      { address: 'lead/c' },
    ],
  });
  assert.deepEqual(out, {
    scope: 'lead', status: 'one_match', selected: null,
    matches: [
      { address: 'lead/a', explanation: { role: true, competencies: [1, 3], boundaries: [2] } },
      { address: 'lead/b', explanation: { role: false, competencies: [], boundaries: [] } },
    ],
  });
  assert.deepEqual(projectResult('specialist search', { status: 'weird' }),
    { scope: null, status: 'no_match', selected: null, matches: [] });
});

test('move apply/rollback refusal outcomes keep identity, target, moves and findings', () => {
  const machine = {
    reason_code: 'move_apply_locked',
    ids: { address: 'lead/a', move_run_id: RUN_UUID },
    target: 'lead/b',
    moves: [{ id: OP, old: 'lead/a', new: 'lead/b', extra: 1 }, { id: 'bad', old: 'x', new: 'y' }, null],
    findings: [{ code: 'active_lock', severity: 'error', address: 'lead/a' }, { code: 'bogus' }],
  };
  const expected = {
    src: 'lead/a', move_run_id: RUN_UUID, target: 'lead/b',
    moves: [{ id: OP, old: 'lead/a', new: 'lead/b' }],
    findings: [{ code: 'active_lock', severity: 'error', address: 'lead/a' }],
  };
  for (const code of ['move_apply_locked', 'move_apply_interrupted', 'move_apply_conflict', 'move_apply_already_done',
    'move_apply_already_resolved', 'move_apply_step_failed']) {
    assert.deepEqual(machineResult('move apply', { ...machine, reason_code: code }), expected, code);
  }
  assert.deepEqual(machineResult('move apply', { reason_code: 'move_apply_blockers_present', ids: { address: 'lead/a' } }), { src: 'lead/a' });
  assert.deepEqual(machineResult('move rollback', { ...machine, reason_code: 'move_rollback_no_run' }), expected);
  assert.deepEqual(machineResult('move rollback', { reason_code: 'move_apply_conflict' }), {});
  assert.equal(machineResult('move rollback', { reason_code: 'other' }), undefined);
  assert.equal(machineResult('move apply', { reason_code: 'other' }), undefined);
});
