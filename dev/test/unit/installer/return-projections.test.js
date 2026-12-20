// #47: unit coverage of the `area return` result projections (result-projections.js)
// and the json-v2 envelope integration (idsFor + machineResult + projectResult).
// Every caller-facing field passes a closed allowlist: known codes, safe addresses,
// validated UUIDs/run ids/sessions, positive counts and bounded relative paths.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-return-projections-');
useAgentsRoot(root);
const { projectReturnFinding, projectReturnNotes, projectFinding, projectResult, machineResult, safeAddress }
  = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js');
const { dispatchOutputFormat } = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/json-v2.js');
const { observeOutcome } = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const { EngineDie } = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');

const OP1 = '90000000-0000-4000-8000-000000000001';
const OP2 = '90000000-0000-4000-8000-000000000002';
const HASH = 'a'.repeat(64);
const RETURN_FINDING_CODES = ['specialist_missing', 'parent_missing', 'not_direct_parent', 'unsafe_path',
  'note_missing', 'note_changed', 'note_conflict', 'duplicate_destination', 'active_tasks',
  'unassigned_children', 'open_handoff_operation', 'active_run', 'active_lock', 'pending_request',
  'source_changed', 'map_conflict', 'operation_conflict'];

test('projectReturnFinding passes a fully valid finding with every allowed field', () => {
  const full = {
    code: 'active_tasks', severity: 'error', address: 'lead/specialist', sender: 'lead',
    recipient: 'lead/specialist', ref: 'lead/other', specialist: 'lead/specialist', parent: 'lead',
    run_id: '12-34', operation_id: OP1, session: 'main', call: 'open', count: 3,
    note: 'notes/plan.md', path: 'notes/topics.md', detail: 'still working',
  };
  assert.deepEqual(projectReturnFinding(full), full, 'every safe field survives unchanged');
  assert.deepEqual(projectReturnFinding(full), projectReturnFinding(full), 'projection is pure');
});

test('projectReturnFinding rejects null, arrays and non-objects, and unknown codes', () => {
  assert.equal(projectReturnFinding(null), null);
  assert.equal(projectReturnFinding(undefined), null);
  assert.equal(projectReturnFinding([{}]), null, 'arrays are not findings');
  assert.equal(projectReturnFinding('active_tasks'), null);
  assert.equal(projectReturnFinding(42), null);
  assert.equal(projectReturnFinding({ code: 'made_up_code' }), null, 'unknown codes are rejected');
});

test('projectReturnFinding drops unsafe fields one by one', () => {
  const base = { code: 'active_tasks', severity: 'warn' };
  assert.equal(projectReturnFinding({ ...base, address: '../outside' }).address, undefined);
  assert.equal(projectReturnFinding({ ...base, address: 'a/b/c' }).address, 'a/b/c', 'a safe address passes');
  assert.equal(projectReturnFinding({ ...base, specialist: 'x/_meta/y' }).specialist, undefined);
  assert.equal(projectReturnFinding({ ...base, parent: 'a\\b' }).parent, undefined, 'backslash addresses are dropped');
  assert.equal(projectReturnFinding({ ...base, ref: '/abs' }).ref, undefined, 'absolute addresses are dropped');
  assert.equal(projectReturnFinding({ ...base, sender: ['c', ':/abs'].join('') }).sender, undefined,
    'drive-literal addresses are dropped');
  assert.equal(projectReturnFinding({ ...base, recipient: 'lead/../lead' }).recipient, undefined,
    'traversal segments are dropped');
  assert.equal(projectReturnFinding({ ...base, run_id: 'not-a-run' }).run_id, undefined);
  assert.equal(projectReturnFinding({ ...base, run_id: '12-34' }).run_id, '12-34');
  assert.equal(projectReturnFinding({ ...base, operation_id: 'bad-uuid' }).operation_id, undefined);
  assert.equal(projectReturnFinding({ ...base, session: '../nope' }).session, undefined);
  assert.equal(projectReturnFinding({ ...base, session: 'main' }).session, 'main');
  assert.equal(projectReturnFinding({ ...base, call: 'bad/call' }).call, undefined, 'a call is a bare name');
  assert.equal(projectReturnFinding({ ...base, count: 0 }).count, undefined, 'non-positive counts are dropped');
  assert.equal(projectReturnFinding({ ...base, count: 2.5 }).count, undefined, 'non-integer counts are dropped');
  assert.equal(projectReturnFinding({ ...base, count: -1 }).count, undefined);
  assert.equal(projectReturnFinding({ ...base, count: 7 }).count, 7);
  assert.equal(projectReturnFinding({ ...base, note: '../escape.md' }).note, undefined);
  assert.equal(projectReturnFinding({ ...base, path: 'a\\b.md' }).path, undefined);
  assert.equal(projectReturnFinding({ ...base, path: ['c', ':\\abs.md'].join('') }).path, undefined);
  assert.equal(projectReturnFinding({ ...base, path: '/abs.md' }).path, undefined);
  assert.equal(projectReturnFinding({ ...base, note: 'a/'.concat('x'.repeat(300), '.md') }).note, undefined,
    'paths over 300 characters are dropped');
  assert.equal(projectReturnFinding({ ...base, detail: 'z'.repeat(301) }).detail, undefined,
    'details over 300 characters are dropped');
  assert.equal(projectReturnFinding({ ...base, detail: 'ok' }).detail, 'ok');
  assert.equal(projectReturnFinding({ ...base, _meta: 'leak' })._meta, undefined, 'unknown fields never pass');
});

test('projectReturnFinding coerces unknown severities to warn and keeps info/warn/error', () => {
  assert.equal(projectReturnFinding({ code: 'active_tasks', severity: 'catastrophic' }).severity, 'warn');
  assert.equal(projectReturnFinding({ code: 'active_tasks' }).severity, 'warn', 'a missing severity coerces too');
  for (const severity of ['info', 'warn', 'error']) {
    assert.equal(projectReturnFinding({ code: 'active_tasks', severity }).severity, severity);
  }
});

test('every allowlisted return finding code projects through projectReturnFinding', () => {
  for (const code of RETURN_FINDING_CODES) {
    const row = projectReturnFinding({ code, severity: 'error', address: 'lead/specialist', count: 1 });
    assert.deepEqual(row, { code, severity: 'error', address: 'lead/specialist', count: 1 }, `code ${code}`);
  }
});

test('projectReturnNotes filters invalid rows and allowlists note fields', () => {
  assert.deepEqual(projectReturnNotes('not an array'), []);
  assert.deepEqual(projectReturnNotes(null), []);
  const good = { path: 'notes/plan.md', action: 'copy', destination: 'notes/plan.md', sha256: HASH };
  assert.deepEqual(projectReturnNotes([good]), [good]);
  // non-object / array / missing-or-unsafe path rows are dropped whole.
  assert.deepEqual(projectReturnNotes(['x', [good], null, {}, { path: '../escape.md' }]), []);
  // action allowlist: copy/identical/conflict/skip/blocked kept, others omitted.
  for (const action of ['copy', 'identical', 'conflict', 'skip', 'blocked']) {
    assert.equal(projectReturnNotes([{ path: 'p.md', action }])[0].action, action);
  }
  assert.deepEqual(projectReturnNotes([{ path: 'p.md', action: 'teleport' }]), [{ path: 'p.md' }]);
  // destination: null preserved, unsafe omitted, safe kept.
  assert.deepEqual(projectReturnNotes([{ path: 'p.md', destination: null }]), [{ path: 'p.md', destination: null }]);
  assert.deepEqual(projectReturnNotes([{ path: 'p.md', destination: '../bad' }]), [{ path: 'p.md' }]);
  assert.deepEqual(projectReturnNotes([{ path: 'p.md', destination: 'q.md' }]), [{ path: 'p.md', destination: 'q.md' }]);
  // sha256: 64-hex kept, anything else omitted.
  assert.equal(projectReturnNotes([{ path: 'p.md', sha256: 'zz' }])[0].sha256, undefined);
  assert.equal(projectReturnNotes([{ path: 'p.md', sha256: HASH }])[0].sha256, HASH);
  assert.deepEqual(projectReturnNotes([{ path: 'p.md', extra: 'LEAK' }]), [{ path: 'p.md' }], 'unknown fields never pass');
});

test('projectResult("area return") projects the preview document', () => {
  const finding = { code: 'active_tasks', severity: 'warn', address: 'lead/specialist', count: 2 };
  const preview = { scope: 'lead/specialist', specialist: 'lead/specialist', parent: 'lead',
    notes: [{ path: 'topic.md', action: 'copy' }], findings: [finding, { code: 'nope' }, null] };
  assert.deepEqual(projectResult('area return', preview, {}), {
    scope: 'lead/specialist', specialist: 'lead/specialist', parent: 'lead',
    notes: [{ path: 'topic.md', action: 'copy' }], findings: [finding],
  }, 'notes and findings are re-projected; unprojectable findings drop');
  assert.deepEqual(projectResult('area return', { findings: [], scope: '../bad', parent: 'a\\b' }, {}),
    { scope: null, parent: null, notes: [], findings: [] }, 'unsafe scope/parent become null');
  assert.equal('specialist' in projectResult('area return', { findings: [] }, {}), false,
    'an unsafe/missing specialist is omitted');
});

test('projectResult("area return") folds state documents through the state allowlist', () => {
  const state = { operation_id: OP1, status: 'complete', progress: { complete: true, map_done: true, junk: 'x' },
    specialist: 'lead/specialist', parent: 'lead', notes: [{ path: 'p.md' }], created: true, applied: true, reversed: 2 };
  assert.deepEqual(projectResult('area return', state, {}), {
    operation_id: OP1, status: 'complete', progress: { complete: true, map_done: true },
    specialist: 'lead/specialist', parent: 'lead', notes: [{ path: 'p.md' }],
    created: true, applied: true, reversed: 2,
  }, 'progress keeps only boolean entries');
  const invalid = { operation_id: 'bad', status: 'complete', progress: {}, specialist: '../x', parent: 'y', notes: [], created: 'yes', applied: 1, reversed: -2 };
  assert.equal(projectResult('area return', invalid, {}), undefined, 'an invalid operation id drops the whole state document');
  const minimal = { operation_id: OP2, status: 'not-a-status', progress: 'junk', specialist: '../x', parent: '/abs', created: false, reversed: 0 };
  assert.deepEqual(projectResult('area return', minimal, {}),
    { operation_id: OP2, created: false, reversed: 0 }, 'invalid fields are omitted; reversed stays when >= 0');
  assert.equal(projectResult('area return', 'nope', {}), undefined, 'non-object results are undefined');
  assert.equal(projectResult('area return', [state], {}), undefined, 'arrays are not documents');
  assert.equal(projectResult('area return', null, {}), undefined);
});

test('projectResult("area return") with a bad operation id returns undefined', () => {
  assert.equal(projectResult('area return', { operation_id: 'bad' }, {}), undefined);
});

test('projectFinding carries the #47 return codes and safe specialist/parent, dropping unsafe ones', () => {
  for (const code of ['return_incomplete', 'return_map_missing', 'return_notes_missing']) {
    const row = projectFinding({ code, severity: 'warn', specialist: 'lead/specialist', parent: 'lead', detail: 'd' });
    assert.deepEqual(row, { code, severity: 'warn', specialist: 'lead/specialist', parent: 'lead', detail: 'd' }, `code ${code}`);
  }
  assert.equal(projectFinding({ code: 'return_incomplete', specialist: '../x', parent: 'a\\b' }).specialist, undefined);
  assert.equal(projectFinding({ code: 'return_incomplete', specialist: '../x', parent: 'a\\b' }).parent, undefined);
  // Existing diagnose codes behave unchanged.
  assert.deepEqual(projectFinding({ code: 'competing_owners', severity: 'info' }),
    { code: 'competing_owners', severity: 'info' }, 'a bare competing_owners without recipients still projects');
  assert.equal(projectFinding({ code: 'handoff_copy_missing', sender: 'a/b' }).sender, 'a/b');
});

test('safeAddress rejects verbs, traversal, _meta and reserved roots but keeps plain addresses', () => {
  assert.equal(safeAddress('lead/specialist'), true);
  assert.equal(safeAddress('lead'), true);
  assert.equal(safeAddress('../lead'), false);
  assert.equal(safeAddress('lead/'), false);
  assert.equal(safeAddress('_meta/x'), false);
  assert.equal(safeAddress(''), false);
});

// --- machineResult ----------------------------------------------------------

function returnPreviewMachine(overrides = {}) {
  return {
    outcome: 'success', reason_code: 'area_return_preview_ok', exit_code: 0,
    ids: { address: 'lead/specialist' },
    specialist: 'lead/specialist', parent: 'lead',
    notes: [{ path: 'topic.md', action: 'copy', destination: 'topic.md', sha256: HASH }, { path: '../bad' }],
    findings: [{ code: 'active_tasks', severity: 'warn', address: 'lead/specialist', count: 1 }, { code: 'nope' }],
    ...overrides,
  };
}

test('machineResult("area return") projects the ok preview machine', () => {
  const result = machineResult('area return', returnPreviewMachine());
  assert.deepEqual(result, {
    scope: 'lead/specialist', specialist: 'lead/specialist', parent: 'lead',
    notes: [{ path: 'topic.md', action: 'copy', destination: 'topic.md', sha256: HASH }],
    findings: [{ code: 'active_tasks', severity: 'warn', address: 'lead/specialist', count: 1 }],
  }, 'findings and notes are re-projected, unsafe rows drop');
});

test('machineResult("area return") keeps the preview scope null-safe and merges state fields', () => {
  const blocked = machineResult('area return', returnPreviewMachine({
    reason_code: 'area_return_preview_blockers_present', ids: { address: '../bad', operation_id: OP1 },
    status: 'rejected', progress: { complete: false }, created: false, applied: false, reversed: 0,
  }));
  assert.equal(blocked.scope, null, 'an unsafe ids.address becomes scope null');
  assert.equal(blocked.operation_id, OP1, 'a valid operation id folds the state fields in');
  assert.deepEqual(blocked.progress, { complete: false });
  assert.equal(blocked.status, 'rejected');
  const clean = machineResult('area return', returnPreviewMachine({ ids: { address: 'lead' }, notes: [], findings: [] }));
  assert.deepEqual(clean, { scope: 'lead', specialist: 'lead/specialist', parent: 'lead', notes: [] },
    'empty findings arrays are omitted; notes stay a present array');
});

test('machineResult("area return") projects state-shaped machines through the state allowlist', () => {
  const state = machineResult('area return', {
    reason_code: 'area_return_status_ok', exit_code: 0, ids: { operation_id: OP1 }, status: 'complete',
    progress: { complete: true, note: 'junk' }, specialist: 'lead/specialist', parent: 'lead',
    notes: [{ path: 'p.md' }], created: true, applied: true, reversed: 3,
  });
  assert.deepEqual(state, { operation_id: OP1, status: 'complete', progress: { complete: true },
    specialist: 'lead/specialist', parent: 'lead', notes: [{ path: 'p.md' }], created: true, applied: true, reversed: 3 });
  for (const reason of ['area_return_requested', 'area_return_complete', 'area_return_conflict', 'area_return_blockers_present']) {
    const bare = machineResult('area return', { reason_code: reason, ids: {} });
    assert.equal(bare, undefined, `a ${reason} machine without fields projects nothing`);
  }
  const noIds = machineResult('area return', {
    reason_code: 'area_return_status_ok', ids: {}, status: 'complete', specialist: 'lead/specialist', parent: 'lead',
  });
  assert.deepEqual(noIds, { specialist: 'lead/specialist', parent: 'lead' },
    'without a valid operation id the state core drops but safe identity fields remain');
  assert.equal(machineResult('area return', {
    reason_code: 'area_return_pending', ids: { operation_id: 'bad' }, status: 'awaiting_approval',
  }), undefined, 'an invalid operation id with nothing else safe is undefined');
});

test('machineResult falls through for other commands and non-area_return reasons', () => {
  assert.equal(machineResult('area return', { reason_code: 'unrelated_reason', ids: {} }), undefined);
  assert.equal(machineResult('area list', { reason_code: 'area_return_status_ok', ids: {} }), undefined);
  assert.equal(machineResult('area return', {}), undefined);
  assert.equal(machineResult('area return', null), undefined);
  // Existing commands are untouched.
  assert.equal(machineResult('runs wait', { outcome: 'success', exit_code: 0, answer: 'done' }).answer, 'done');
  assert.equal(machineResult('delegate area', { reason_code: 'area_request_pending', ids: { address: 'a/b', operation_id: OP1 } }).status, 'pending');
});

// --- dispatchOutputFormat end-to-end (json-v2 envelope for `area return`) ----

function runEnvelope({ parsedArgs, impl }) {
  const originalLog = console.log;
  const originalError = console.error;
  let stdout = '';
  let threw = null;
  try {
    console.log = (line) => { stdout += `${line}\n`; };
    console.error = () => {};
    try {
      dispatchOutputFormat({
        format: 'json-v2', commandName: 'area', subName: 'return', parsedArgs,
        argv: ['node', 'agent-tree.js'], deps: {}, dispatchCommand: impl,
        checkTreeFormat: () => {}, refuseWakeOnOldTree: () => {},
      });
    } catch (error) {
      threw = error;
    }
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return { document: JSON.parse(stdout), stdout, threw };
}

const PREVIEW_MACHINE = { outcome: 'success', reason_code: 'area_return_preview_ok', exit_code: 0,
  work_started: false, partial: false, paid_stage: 'not_started', ids: { address: 'lead/specialist' },
  safe_next_action: 'none' };
const PREVIEW_RESULT = { scope: 'lead/specialist', specialist: 'lead/specialist', parent: 'lead',
  notes: [{ path: 'topic.md', action: 'copy', destination: 'topic.md', sha256: HASH }],
  findings: [{ code: 'active_tasks', severity: 'error', address: 'lead/specialist', count: 1, detail: 'x' }] };

test('envelope: success preview carries the preview result, ids and coverage', () => {
  const { document, threw } = runEnvelope({
    parsedArgs: { _: ['return', 'preview', 'lead/specialist'] },
    impl: () => { observeOutcome({ type: 'machine_outcome', document: PREVIEW_MACHINE }); return PREVIEW_RESULT; },
  });
  assert.equal(threw, null);
  assert.equal(document.schema, 2);
  assert.equal(document.command, 'area return');
  assert.deepEqual(document.ids, { address: 'lead/specialist' });
  assert.equal(document.outcome, 'success');
  assert.deepEqual(document.result, PREVIEW_RESULT, 'the success result rides through projectResult');
  assert.equal(document.coverage.family, 'area_decisions');
  assert.ok(document.coverage.command_gaps.includes('area return'), 'area return is a covered command gap');
});

test('envelope: success state verb carries the projected state result', () => {
  const stateResult = { operation_id: OP1, status: 'complete', progress: { complete: true, map_done: true },
    specialist: 'lead/specialist', parent: 'lead', notes: [], created: false, applied: true, reversed: 2 };
  const { document, threw } = runEnvelope({
    parsedArgs: { _: ['return', 'status', OP1] },
    impl: () => {
      observeOutcome({ type: 'machine_outcome', document: { ...PREVIEW_MACHINE, reason_code: 'area_return_status_ok', ids: { operation_id: OP1 } } });
      return stateResult;
    },
  });
  assert.equal(threw, null);
  assert.deepEqual(document.result, stateResult, 'the state document folds through the state allowlist');
  assert.equal(document.reason_code, 'area_return_status_ok');
  assert.deepEqual(document.ids, { operation_id: OP1 }, 'state verbs name an operation id operand');
});

test('envelope: pending exit 5 dies with the machine outcome and its result projection', () => {
  const { document, threw } = runEnvelope({
    parsedArgs: { _: ['return', 'request', 'lead/specialist'] },
    impl: () => {
      observeOutcome({ type: 'machine_outcome', document: { ...PREVIEW_MACHINE, reason_code: 'area_return_requested', exit_code: 5,
        ids: { address: 'lead/specialist', operation_id: OP1 }, status: 'awaiting_approval', progress: {},
        specialist: 'lead/specialist', parent: 'lead', notes: [], created: true } });
      throw new EngineDie('', 5);
    },
  });
  assert.equal(document.schema, 2);
  assert.equal(document.command, 'area return');
  assert.equal(document.outcome, 'success', 'the observed machine outcome is authoritative');
  assert.equal(document.reason_code, 'area_return_requested');
  assert.equal(document.exit_code, 5);
  assert.deepEqual(document.result, { operation_id: OP1, status: 'awaiting_approval', progress: {},
    specialist: 'lead/specialist', parent: 'lead', notes: [], created: true },
  'machineResult supplies the pending result');
  assert.ok(threw instanceof EngineDie);
  assert.equal(threw.code, 5);
});

test('envelope: blockers refusal exit 4 carries the projected findings', () => {
  const { document, threw } = runEnvelope({
    parsedArgs: { _: ['return', 'prepare', 'lead/specialist'] },
    impl: () => {
      observeOutcome({ type: 'machine_outcome', document: { ...PREVIEW_MACHINE, reason_code: 'area_return_blockers_present', exit_code: 4,
        ids: { operation_id: OP1 },
        findings: [{ code: 'active_tasks', severity: 'error', address: 'lead/specialist', count: 1, detail: 'x' }, { code: 'nope' }],
        specialist: 'lead/specialist', parent: 'lead' } });
      throw new EngineDie('', 4);
    },
  });
  assert.equal(document.reason_code, 'area_return_blockers_present');
  assert.equal(document.exit_code, 4);
  assert.deepEqual(document.result.findings,
    [{ code: 'active_tasks', severity: 'error', address: 'lead/specialist', count: 1, detail: 'x' }],
    'only allowlisted findings reach the envelope');
  assert.equal(document.result.specialist, 'lead/specialist');
  assert.ok(threw instanceof EngineDie);
});

test('envelope: classify-path errors use idsFor for `area return` verbs', () => {
  const die = () => { throw new EngineDie('Refused', 1); };
  // State verbs: a valid UUID operand becomes operation_id; an invalid one is dropped.
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'status', OP1] }, impl: die }).document.ids, { operation_id: OP1 });
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'status', 'bad'] }, impl: die }).document.ids, {});
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'apply', OP1] }, impl: die }).document.ids, { operation_id: OP1 });
  // Preview/request verbs: a safe address operand becomes address; --operation adds an id.
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'preview', 'lead/specialist'] }, impl: die }).document.ids,
    { address: 'lead/specialist' });
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'prepare', 'lead/specialist'], operation: OP1 }, impl: die }).document.ids,
    { address: 'lead/specialist', operation_id: OP1 });
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'propose', '../bad'], operation: 'bad' }, impl: die }).document.ids, {});
  // Shorthand: `area return <address>` (no verb) treats the first operand as the address.
  assert.deepEqual(runEnvelope({ parsedArgs: { _: ['return', 'lead/specialist'] }, impl: die }).document.ids,
    { address: 'lead/specialist' });
  for (const { parsedArgs } of [{ parsedArgs: { _: ['return', 'status', OP1] } },
    { parsedArgs: { _: ['return', 'preview', 'lead/specialist'] } }]) {
    const { document } = runEnvelope({ parsedArgs, impl: die });
    assert.equal(document.outcome, 'unknown', 'classify without events yields unknown');
    assert.equal(document.reason_code, 'command_failure_outcome_unknown');
    assert.equal(document.exit_code, 1);
    assert.equal(document.coverage.family, 'area_decisions');
  }
});

test('projectResult("area return") keeps visible request findings on the state result', () => {
  const finding = { code: 'active_lock', severity: 'error', address: 'lead/specialist', session: 'main', detail: 'busy' };
  assert.deepEqual(projectResult('area return', { operation_id: OP1, status: 'awaiting_approval',
    progress: { copy_intent: false }, specialist: 'lead/specialist', parent: 'lead',
    notes: [{ path: 'topic.md', destination: 'topic.md' }], created: true, findings: [finding, { code: 'nope' }, null] }, {}), {
    operation_id: OP1, status: 'awaiting_approval', progress: { copy_intent: false },
    specialist: 'lead/specialist', parent: 'lead', notes: [{ path: 'topic.md', destination: 'topic.md' }],
    created: true, findings: [finding],
  });
  assert.deepEqual(machineResult('area return', { reason_code: 'area_return_requested', exit_code: 5,
    ids: { address: 'lead/specialist', operation_id: OP1 }, status: 'awaiting_approval', progress: {},
    specialist: 'lead/specialist', parent: 'lead', notes: [], created: true, findings: [finding, { code: 'nope' }] }).findings, [finding]);
});
