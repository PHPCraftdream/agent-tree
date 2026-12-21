// CLI regression tests for portable-memory-integrity/command.js wiring (#87):
// `integrity check|repair` and `doctor` arg parsing, exact success/findings
// output and result shapes, every refusal mapping to machine outcomes,
// preview/apply result mapping, dispatch/authority/flag gating.
import test from 'node:test';
import {
  ID_A, ID_B, EngineDie, MarkdownSnapshotError, PortableMemoryError,
  assert, capture, cmdDoctor, cmdIntegrity, defaultDispatchDeps, dieOf,
  dispatchCommand, projectResult, refusal, validateCommandFlags,
} from './fixtures.js';
import { ownerOnlyName } from '../../../../../../../../../../skills/agent-new/assets/lib/foundation/state/caller.js';

const ID4 = 'doc-44444444-4444-4444-8444-444444444444';
const ID5 = 'doc-55555555-5555-4555-8555-555555555555';

const ID1 = ID_A;
const ID2 = ID_B;
const R1 = '1'.repeat(64);
const R2 = '2'.repeat(64);
const P1 = 'a'.repeat(64);
const P2 = 'b'.repeat(64);

const allFindings = () => [
  { code: 'duplicate_id', severity: 'error', id: ID1, paths: ['a/x.md', 'a/y.md'] },
  { code: 'path_case_conflict', severity: 'error', paths: ['a/A.md', 'a/a.md'] },
  { code: 'invalid_document', severity: 'error', path: 'a/bad.md', reason: 'invalid_metadata' },
  { code: 'stale_link', severity: 'error', path: 'a/l.md', target: ID2 },
  { code: 'ambiguous_link', severity: 'error', path: 'a/l2.md', target: ID2 },
  { code: 'stale_superseded_by', severity: 'error', path: 'a/s.md', target: ID2 },
  { code: 'ambiguous_superseded_by', severity: 'error', path: 'a/s2.md', target: ID2 },
  { code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'ghost' },
  { code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' },
  { code: 'index_mismatch', severity: 'error' },
];

const allChanges = () => [
  { kind: 'added', path: 'a/new.md', id: ID1 },
  { kind: 'added', path: 'a/newer.md', id: null },
  { kind: 'deleted', path: 'a/gone.md', id: ID1 },
  { kind: 'changed', path: 'a/ch.md', id: ID1, previousId: ID2 },
  { kind: 'renamed', from: 'a/old.md', to: 'a/new.md', id: ID4, contentChanged: true },
  { kind: 'renamed', from: 'a/o2.md', to: 'a/n2.md', id: ID4, contentChanged: false },
  { kind: 'copied', from: 'a/src.md', path: 'a/dst.md', id: ID5 },
];

test('malformed parsedArgs refuse with the usage message and a pre-call refusal envelope', () => {
  for (const parsedArgs of [{ _: [] }, { _: ['other'] }, { _: ['check', 'extra'] }, {}]) {
    let outputCalls = 0;
    const out = dieOf(() => cmdIntegrity({
      parsedArgs, output: () => { outputCalls += 1; },
      check: () => { throw new Error('check must not run for a malformed request'); },
      preview: () => { throw new Error('preview must not run'); },
      apply: () => { throw new Error('apply must not run'); },
    }));
    assert.equal(out.error.code, 1);
    assert.match(out.error.message, /Usage: integrity check\|repair/);
    assert.equal(outputCalls, 0, 'output must never run for a refused request');
    assert.deepEqual(out.machine, refusal('integrity_invalid_request', 1, 'correct_request'));
  }
});

test('doctor operands refuse with the doctor usage and envelope', () => {
  for (const parsedArgs of [{ _: ['extra'] }, { _: ['check'] }]) {
    const out = dieOf(() => cmdDoctor({
      parsedArgs, output: () => { throw new Error('output must not run'); },
      doctor: () => { throw new Error('doctor must not run'); },
    }));
    assert.equal(out.error.code, 1);
    assert.match(out.error.message, /Usage: doctor/);
    assert.deepEqual(out.machine, refusal('doctor_invalid_request', 1, 'correct_request'));
  }
  const ok = capture(() => cmdDoctor({
    parsedArgs: {}, output: () => {}, doctor: () => ({ status: 'ok', ok: true, snapshot: { status: 'ok', reason: null }, area_count: 0, document_count: 0, error_count: 0, warning_count: 0, repair_needed: false }),
  }));
  assert.equal(ok.error, undefined);
});

test('a direct --confirm on check refuses with the usage message', () => {
  const out = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['check'], confirm: P1 }, output: () => { throw new Error('output must not run'); },
    check: () => { throw new Error('check must not run'); },
  }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /Usage: integrity check\|repair/);
  assert.deepEqual(out.machine, refusal('integrity_invalid_request', 1, 'correct_request'));
});

test('a bare boolean --confirm on repair refuses with the confirm message', () => {
  const out = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['repair'], confirm: true }, output: () => { throw new Error('output must not run'); },
    preview: () => { throw new Error('preview must not run'); },
    apply: () => { throw new Error('apply must not run'); },
  }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /--confirm requires the 64-character lowercase hex plan id/);
  assert.deepEqual(out.machine, refusal('integrity_invalid_request', 1, 'correct_request'));
});

test('an injected successful check prints the exact lines, returns the result and observes integrity_ok', () => {
  const result = {
    ok: true, snapshot: { status: 'ok', reason: null },
    area_count: 2, document_count: 7, error_count: 0, warning_count: 0, findings: [],
  };
  const lines = [];
  let rootSeen = null;
  let optionsSeen = null;
  const returned = capture(() => cmdIntegrity({
    parsedArgs: { _: ['check'] }, root: 'ROOT',
    output: (line) => lines.push(line),
    check: (root, options) => { rootSeen = root; optionsSeen = options; return result; },
  }));
  assert.equal(rootSeen, 'ROOT');
  assert.deepEqual(optionsSeen, {});
  assert.equal(returned.value, result);
  assert.deepEqual(lines, [
    'Integrity check: ok (2 area(s), 7 document(s), 0 error(s), 0 warning(s))',
    '  snapshot: ok',
  ]);
  assert.deepEqual(returned.machine, {
    outcome: 'success', reason_code: 'integrity_ok', exit_code: 0, work_started: false,
    partial: false, paid_stage: 'not_started', ids: {}, safe_next_action: 'none', result,
  });
});

test('an ok check with only a warning still succeeds', () => {
  const result = {
    ok: true, snapshot: { status: 'ok', reason: null },
    area_count: 1, document_count: 4, error_count: 0, warning_count: 1,
    findings: [{ code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' }],
  };
  const lines = [];
  const out = capture(() => cmdIntegrity({
    parsedArgs: { _: ['check'] }, root: 'ROOT',
    output: (line) => lines.push(line),
    check: () => result,
  }));
  assert.equal(out.error, undefined);
  assert.deepEqual(lines, [
    'Integrity check: ok (1 area(s), 4 document(s), 0 error(s), 1 warning(s))',
    '  snapshot: ok',
    '  missing_source (warn): path=a/m.md source=src/a.js',
  ]);
});

test('a failing check prints every finding branch and dies with an empty message and exit 1', () => {
  const result = {
    ok: false, snapshot: { status: 'corrupt', reason: 'invalid_json' },
    area_count: 1, document_count: 9, error_count: 9, warning_count: 1, findings: allFindings(),
  };
  const lines = [];
  const out = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['check'] }, root: 'ROOT',
    output: (line) => lines.push(line),
    check: () => result,
  }));
  assert.equal(out.error.code, 1);
  assert.equal(out.error.message, '', 'the findings exit must carry an empty message');
  assert.deepEqual(lines, [
    'Integrity check: findings (1 area(s), 9 document(s), 9 error(s), 1 warning(s))',
    '  snapshot: corrupt (invalid_json)',
    `  duplicate_id (error): id=${ID1} paths=a/x.md,a/y.md`,
    '  path_case_conflict (error): paths=a/A.md,a/a.md',
    '  invalid_document (error): path=a/bad.md reason=invalid_metadata',
    `  stale_link (error): path=a/l.md target=${ID2}`,
    `  ambiguous_link (error): path=a/l2.md target=${ID2}`,
    `  stale_superseded_by (error): path=a/s.md target=${ID2}`,
    `  ambiguous_superseded_by (error): path=a/s2.md target=${ID2}`,
    '  unknown_owner (error): path=a/o.md owner=ghost',
    '  missing_source (warn): path=a/m.md source=src/a.js',
    '  index_mismatch (error)',
  ]);
  assert.deepEqual(out.machine, {
    outcome: 'success', reason_code: 'integrity_findings_present', exit_code: 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_findings_no_automatic_fix', result,
  });
});

test('options are passed through: absent flags -> {}, empty list -> [], split list -> array', () => {
  const seen = [];
  const run = (parsedArgs) => cmdIntegrity({
    parsedArgs, root: 'ROOT', output: () => {},
    check: (root, options) => { seen.push(options); return { ok: true, snapshot: { status: 'ok', reason: null }, area_count: 0, document_count: 0, error_count: 0, warning_count: 0, findings: [] }; },
  });
  run({ _: ['check'] });
  run({ _: ['check'], owners: '' });
  run({ _: ['check'], sources: 'a,b' });
  run({ _: ['check'], owners: 'x', sources: '' });
  assert.deepEqual(seen, [{}, { owners: [] }, { sources: ['a', 'b'] }, { owners: ['x'], sources: [] }]);
});

test('a boolean --owners value refuses integrity_invalid_request with no output', () => {
  let outputCalls = 0;
  const out = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['check'], owners: true }, root: 'ROOT',
    output: () => { outputCalls += 1; },
    check: () => { throw new Error('check must not run'); },
  }));
  assert.equal(out.error.code, 1);
  assert.match(out.error.message, /--owners requires a comma-separated list/);
  assert.equal(outputCalls, 0);
  assert.deepEqual(out.machine, refusal('integrity_invalid_request', 1, 'correct_request'));
});

test('domain error refusals map to integrity envelopes with the right safe_next_action', () => {
  const cases = [
    [new PortableMemoryError('incomplete_scan', 'agents root vanished'), 'integrity_incomplete_scan', 1, 'inspect_state_no_retry'],
    [new PortableMemoryError('invalid_options', 'options.owners must be an array'), 'integrity_invalid_options', 1, 'correct_request'],
    [new PortableMemoryError('invalid_request', '--owners requires a list'), 'integrity_invalid_request', 1, 'correct_request'],
    [new MarkdownSnapshotError('stale_write', 'revision changed'), 'integrity_stale_write', 1, 'retry_from_start'],
    [new MarkdownSnapshotError('snapshot_locked', 'mutex timed out'), 'integrity_snapshot_locked', 7, 'retry_from_start'],
    [new PortableMemoryError('unsafe_path', 'stored markdown snapshot path is unsafe'), 'integrity_unsafe_path', 1, 'inspect_state_no_retry'],
  ];
  for (const [error, reasonCode, exitCode, nextAction] of cases) {
    const out = dieOf(() => cmdIntegrity({
      parsedArgs: { _: ['check'] }, root: 'ROOT', output: () => { throw new Error('output must not run'); },
      check: () => { throw error; },
    }));
    assert.equal(out.error.code, exitCode, reasonCode);
    assert.match(out.error.message, new RegExp(`Integrity check refused \\(${error.code}\\): ${error.message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.deepEqual(out.machine, refusal(reasonCode, exitCode, nextAction));
  }
});

test('repair preview maps the injected core exactly and prints the plan lines', () => {
  const core = {
    planId: P1, status: 'repair', snapshot: { status: 'missing', reason: null },
    changes: allChanges(),
    findings: [
      { code: 'unknown_owner', severity: 'error', path: 'a/o.md', owner: 'ghost' },
      { code: 'missing_source', severity: 'warn', path: 'a/m.md', source: 'src/a.js' },
    ],
  };
  const lines = [];
  const result = capture(() => cmdIntegrity({
    parsedArgs: { _: ['repair'] }, root: 'ROOT',
    output: (line) => lines.push(line),
    preview: (root, options) => { assert.deepEqual(options, {}); return core; },
    apply: () => { throw new Error('apply must not run without --confirm'); },
  }));
  assert.equal(result.error, undefined);
  assert.deepEqual(result.value, {
    action: 'preview', status: 'repair', plan_id: P1,
    snapshot: { status: 'missing', reason: null },
    changes: core.changes, findings: core.findings,
  });
  assert.deepEqual(lines, [
    `Integrity repair plan: repair (plan ${P1})`,
    '  snapshot: missing',
    '  changes: 7',
    '  findings: 1 error(s), 1 warning(s)',
    `  added a/new.md (${ID1})`,
    '  added a/newer.md',
    `  deleted a/gone.md (${ID1})`,
    `  changed a/ch.md (${ID1})`,
    '  renamed a/old.md -> a/new.md (content changed)',
    '  renamed a/o2.md -> a/n2.md',
    '  copied a/src.md -> a/dst.md',
    '  unknown_owner (error): path=a/o.md owner=ghost',
    '  missing_source (warn): path=a/m.md source=src/a.js',
  ]);
});

test('a none preview with a non-null snapshot reason prints the reason', () => {
  const core = {
    planId: P2, status: 'none', snapshot: { status: 'ok', reason: null }, changes: [], findings: [],
  };
  const lines = [];
  const result = capture(() => cmdIntegrity({
    parsedArgs: { _: ['repair'] }, root: 'ROOT',
    output: (line) => lines.push(line),
    preview: () => core,
  }));
  assert.deepEqual(result.value, {
    action: 'preview', status: 'none', plan_id: P2,
    snapshot: { status: 'ok', reason: null }, changes: [], findings: [],
  });
  assert.deepEqual(lines, [
    `Integrity repair plan: none (plan ${P2})`,
    '  snapshot: ok',
    '  changes: 0',
    '  findings: 0 error(s), 0 warning(s)',
  ]);
  const reasoned = capture(() => cmdIntegrity({
    parsedArgs: { _: ['repair'] }, root: 'ROOT', output: () => {},
    preview: () => ({ ...core, snapshot: { status: 'corrupt', reason: 'invalid_json' } }),
  }));
  assert.deepEqual(reasoned.value.snapshot, { status: 'corrupt', reason: 'invalid_json' });
});

test('apply passes the confirm id and options through and maps the repaired result exactly', () => {
  const core = {
    status: 'repaired', revision: R1, snapshotRevision: R2,
    changes: [{ kind: 'added', path: 'a/new.md', id: ID1 }],
    findings: [{ code: 'index_mismatch', severity: 'error' }],
  };
  const lines = [];
  let confirmSeen = null;
  let optionsSeen = null;
  const result = capture(() => cmdIntegrity({
    parsedArgs: { _: ['repair'], confirm: P1 }, root: 'ROOT',
    output: (line) => lines.push(line),
    preview: () => { throw new Error('preview must not run with --confirm'); },
    apply: (root, planId, options) => {
      assert.equal(root, 'ROOT');
      confirmSeen = planId;
      optionsSeen = options;
      return core;
    },
  }));
  assert.equal(confirmSeen, P1);
  assert.deepEqual(optionsSeen, {});
  assert.deepEqual(result.value, {
    action: 'apply', status: 'repaired', revision: R1, snapshot_revision: R2,
    changes: core.changes, findings: core.findings,
  });
  assert.deepEqual(lines, [
    'Integrity repair: repaired (1 change(s), 1 error(s), 0 warning(s))',
    `  revision: ${R1}`,
    `  snapshot revision: ${R2}`,
    '  index_mismatch (error)',
  ]);
});

test('an unchanged apply prints zero counts and maps the unchanged result', () => {
  const core = {
    status: 'unchanged', revision: R1, snapshotRevision: R1, changes: [], findings: [],
  };
  const lines = [];
  const result = capture(() => cmdIntegrity({
    parsedArgs: { _: ['repair'], confirm: P2 }, root: 'ROOT',
    output: (line) => lines.push(line),
    apply: () => core,
  }));
  assert.deepEqual(result.value, {
    action: 'apply', status: 'unchanged', revision: R1, snapshot_revision: R1,
    changes: [], findings: [],
  });
  assert.deepEqual(lines, [
    'Integrity repair: unchanged (0 change(s), 0 error(s), 0 warning(s))',
    `  revision: ${R1}`,
    `  snapshot revision: ${R1}`,
  ]);
});

test('preview and apply domain errors are mapped to repair refusals', () => {
  const previewOut = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['repair'] }, root: 'ROOT', output: () => { throw new Error('output must not run'); },
    preview: () => { throw new PortableMemoryError('unsafe_path', 'stored markdown snapshot path is unsafe'); },
  }));
  assert.match(previewOut.error.message, /Integrity repair refused \(unsafe_path\)/);
  assert.deepEqual(previewOut.machine, refusal('integrity_unsafe_path', 1, 'inspect_state_no_retry'));
  const applyOut = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['repair'], confirm: P1 }, root: 'ROOT', output: () => { throw new Error('output must not run'); },
    apply: () => { throw new PortableMemoryError('stale_plan', 'the confirmed plan is not current'); },
  }));
  assert.match(applyOut.error.message, /Integrity repair refused \(stale_plan\)/);
  assert.deepEqual(applyOut.machine, refusal('integrity_stale_plan', 1, 'retry_from_start'));
  const invalidPlan = dieOf(() => cmdIntegrity({
    parsedArgs: { _: ['repair'], confirm: 'abc' }, root: 'ROOT', output: () => { throw new Error('output must not run'); },
    apply: () => { throw new PortableMemoryError('invalid_plan', 'planId must be 64 hex'); },
  }));
  assert.deepEqual(invalidPlan.machine, refusal('integrity_invalid_plan', 1, 'correct_request'));
});

test('an unknown error from check propagates unchanged with no observed events', () => {
  const boom = new TypeError('boom');
  const out = capture(() => cmdIntegrity({
    parsedArgs: { _: ['check'] }, root: 'ROOT', output: () => {},
    check: () => { throw boom; },
  }));
  assert.equal(out.error, boom);
  assert.ok(!(out.error instanceof EngineDie));
  assert.deepEqual(out.events, []);
});

test('cmdDoctor success prints the exact lines and observes doctor_ok / doctor_findings_present', () => {
  const healthy = {
    status: 'ok', ok: true, snapshot: { status: 'ok', reason: null },
    area_count: 2, document_count: 7, error_count: 0, warning_count: 0, repair_needed: false,
  };
  const lines = [];
  const ok = capture(() => cmdDoctor({
    parsedArgs: {}, root: 'ROOT', output: (line) => lines.push(line),
    doctor: (root, options) => { assert.equal(root, 'ROOT'); assert.deepEqual(options, {}); return healthy; },
  }));
  assert.equal(ok.value, healthy);
  assert.deepEqual(lines, [
    'Portable memory doctor: ok (2 area(s), 7 document(s))',
    '  snapshot: ok',
    '  errors: 0',
    '  warnings: 0',
    '  repair: none',
  ]);
  assert.deepEqual(ok.machine, {
    outcome: 'success', reason_code: 'doctor_ok', exit_code: 0, work_started: false,
    partial: false, paid_stage: 'not_started', ids: {}, safe_next_action: 'none', result: healthy,
  });
  const failing = {
    status: 'issues', ok: false, snapshot: { status: 'corrupt', reason: 'invalid_json' },
    area_count: 1, document_count: 4, error_count: 2, warning_count: 0, repair_needed: true,
  };
  const failingLines = [];
  const failingOut = dieOf(() => cmdDoctor({
    parsedArgs: { _: [] }, root: 'ROOT', output: (line) => failingLines.push(line),
    doctor: () => failing,
  }));
  assert.equal(failingOut.error.code, 1);
  assert.equal(failingOut.error.message, '');
  assert.deepEqual(failingLines, [
    'Portable memory doctor: issues (1 area(s), 4 document(s))',
    '  snapshot: corrupt (invalid_json)',
    '  errors: 2',
    '  warnings: 0',
    '  repair: needed',
  ]);
  assert.deepEqual(failingOut.machine, {
    outcome: 'success', reason_code: 'doctor_findings_present', exit_code: 1,
    work_started: false, partial: false, paid_stage: 'not_started', ids: {},
    safe_next_action: 'review_findings_no_automatic_fix', result: failing,
  });
});

test('cmdDoctor refusals map to doctor envelopes and unknown errors propagate', () => {
  const incomplete = dieOf(() => cmdDoctor({
    parsedArgs: {}, output: () => { throw new Error('output must not run'); },
    doctor: () => { throw new PortableMemoryError('incomplete_scan', 'agents root is missing'); },
  }));
  assert.match(incomplete.error.message, /Doctor refused \(incomplete_scan\)/);
  assert.deepEqual(incomplete.machine, refusal('doctor_incomplete_scan', 1, 'inspect_state_no_retry'));
  const locked = dieOf(() => cmdDoctor({
    parsedArgs: {}, output: () => { throw new Error('output must not run'); },
    doctor: () => { throw new MarkdownSnapshotError('snapshot_locked', 'mutex timed out'); },
  }));
  assert.equal(locked.error.code, 7);
  assert.deepEqual(locked.machine, refusal('doctor_snapshot_locked', 7, 'retry_from_start'));
  const boom = new TypeError('boom');
  const out = capture(() => cmdDoctor({
    parsedArgs: {}, output: () => {}, doctor: () => { throw boom; },
  }));
  assert.equal(out.error, boom);
  assert.deepEqual(out.events, []);
});

test('projectResult narrows the command returns for all three commands', () => {
  const check = { ok: true, snapshot: { status: 'ok', reason: null }, area_count: 1, document_count: 4, error_count: 0, warning_count: 0, findings: [], secret: 'LEAK' };
  assert.deepEqual(projectResult('integrity check', check), {
    ok: true, snapshot: { status: 'ok', reason: null }, area_count: 1, document_count: 4,
    error_count: 0, warning_count: 0, findings: [],
  });
  assert.equal(projectResult('integrity check', { ok: 1 }), undefined);
  assert.equal(projectResult('integrity repair', { action: 'sync' }), undefined);
});

test('dispatchCommand routes integrity/doctor to the deps with the parsed args only', () => {
  assert.equal(typeof defaultDispatchDeps.cmdIntegrity, 'function');
  assert.equal(typeof defaultDispatchDeps.cmdDoctor, 'function');
  for (const [command, subName, dep] of [
    ['integrity', 'check', 'cmdIntegrity'], ['integrity', 'repair', 'cmdIntegrity'], ['doctor', undefined, 'cmdDoctor'],
  ]) {
    let called = 0;
    let seen = null;
    const deps = { ...defaultDispatchDeps, [dep]: (options) => { called += 1; seen = options; return 'routed'; } };
    const routed = dispatchCommand(command, subName, { _: [command] }, { deps, caller: { agent: null, via: 'owner' }, validate: () => {} });
    assert.equal(routed, 'routed');
    assert.equal(called, 1);
    assert.deepEqual(seen, { parsedArgs: { _: [command] } });
  }
});

test('an agent caller is refused the owner-only integrity and doctor commands', () => {
  for (const [command, subName, dep] of [['integrity', 'check', 'cmdIntegrity'], ['doctor', undefined, 'cmdDoctor']]) {
    let called = 0;
    const deps = { ...defaultDispatchDeps, [dep]: () => { called += 1; return 'routed'; } };
    const out = dieOf(() => dispatchCommand(command, subName, { _: [command] }, { deps, caller: { agent: 'coord', via: 'env' }, validate: () => {} }));
    assert.equal(out.error.code, 1);
    assert.match(out.error.message, /owner-only/);
    assert.equal(called, 0, `${dep} must never run for an agent caller`);
  }
});

test('ownerOnlyName and validateCommandFlags gate the new commands', () => {
  assert.equal(ownerOnlyName('integrity', 'check', {}), 'integrity');
  assert.equal(ownerOnlyName('integrity', 'repair', {}), 'integrity');
  assert.equal(ownerOnlyName('doctor', undefined, {}), 'doctor');
  assert.deepEqual(validateCommandFlags('integrity', 'check', { _: ['check'] }), { scope: 'integrity check', ownFlags: ['owners', 'sources'] });
  assert.deepEqual(validateCommandFlags('integrity', 'repair', { _: ['repair'], confirm: P1 }), { scope: 'integrity repair', ownFlags: ['confirm', 'owners', 'sources'] });
  assert.deepEqual(validateCommandFlags('doctor', undefined, {}), { scope: 'doctor', ownFlags: ['owners', 'sources'] });
  const unknownFlag = dieOf(() => validateCommandFlags('integrity', 'check', { _: ['check'], json: true }));
  assert.equal(unknownFlag.error.code, 1);
  assert.match(unknownFlag.error.message, /Unknown flag --json/);
  assert.match(unknownFlag.error.message, /for "integrity check"/);
  const unknownSub = dieOf(() => validateCommandFlags('integrity', 'bogus', { _: ['bogus'] }));
  assert.equal(unknownSub.error.code, 1);
  assert.match(unknownSub.error.message, /Unknown subcommand "bogus"/);
});
