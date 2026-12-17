// #44 phase 2: unit coverage of the `area handoff diagnose` result projections.
// projectFinding/machineResult/projectResult are the allowlist between the raw
// diagnose findings and the machine caller: only known codes/severities, safe
// addresses, validated operation IDs and bounded `.agents`-relative paths pass.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-diagnose-projections-');
useAgentsRoot(root);
mkdirSync(root, { recursive: true });
const { projectFinding, machineResult, projectResult } = await import(
  '../../../../skills/agent-new/assets/lib/foundation/backend-call/result-projections.js');

const GOOD = {
  code: 'handoff_copy_missing', severity: 'warn', sender: 'a/b', recipient: 'a/b/c',
  operation_id: '90000000-0000-4000-8000-000000000001', path: 'a/b/notes/.handoff/', detail: 'lost copies',
};

test('projectFinding passes only known codes and coerces unknown severities to warn', () => {
  assert.deepEqual(projectFinding(GOOD), GOOD);
  assert.equal(projectFinding(null), null);
  assert.equal(projectFinding('x'), null);
  assert.equal(projectFinding([GOOD]), null, 'arrays are not findings');
  assert.equal(projectFinding({ ...GOOD, code: 'made_up_code' }), null, 'unknown codes are rejected');
  assert.deepEqual(projectFinding({ ...GOOD, severity: 'catastrophic' }), { ...GOOD, severity: 'warn' },
    'an unknown severity falls back to warn');
  for (const severity of ['info', 'warn', 'error']) {
    assert.equal(projectFinding({ ...GOOD, severity }).severity, severity);
  }
});

test('projectFinding drops unsafe addresses, invalid operation ids and traversal or oversized paths', () => {
  const projected = projectFinding({
    ...GOOD, sender: '../outside', recipient: 'a/_meta/c', operation_id: 'not-a-uuid',
    path: 'a/../../etc', extra: 'raw echo',
  });
  assert.deepEqual(projected, { code: GOOD.code, severity: 'warn', detail: GOOD.detail },
    'only the safe fields remain; unknown fields never pass');
  const long = 'x'.repeat(301);
  assert.equal(projectFinding({ ...GOOD, path: `a/${long}` }).path, undefined, 'paths over 300 characters are dropped');
  // Synthetic drive-literals built at runtime: they never exist on disk and never look like a
  // real repo path, but they exercise the drive-absolute rejection (a Windows host path must
  // never ride into a finding).
  const drivePath = ['c', ':/notes'].join('');
  assert.equal(projectFinding({ ...GOOD, path: drivePath }).path, undefined, 'drive-absolute paths are dropped');
  assert.equal(projectFinding({ ...GOOD, path: ['D', ':\\abs'].join('') }).path, undefined,
    'uppercase drive-literal backslash paths are dropped');
  assert.equal(projectFinding({ ...GOOD, path: 'a\\b' }).path, undefined, 'backslash paths are dropped');
  assert.equal(projectFinding({ ...GOOD, path: '/abs' }).path, undefined, 'absolute paths are dropped');
  assert.equal(projectFinding({ ...GOOD, detail: 'y'.repeat(301) }).detail, undefined, 'details over 300 characters are dropped');
});

test('projectFinding handles scalar and array operation ids (competing_owners)', () => {
  assert.equal(projectFinding({ ...GOOD, operation_id: 'nope' }).operation_id, undefined);
  const single = projectFinding({ code: 'competing_owners', severity: 'warn',
    operation_id: ['90000000-0000-4000-8000-000000000001', 'bad'] });
  assert.equal(single.operation_id, '90000000-0000-4000-8000-000000000001',
    'one surviving id is flattened back to a scalar');
  const many = projectFinding({ code: 'competing_owners', severity: 'warn', operation_id: [
    '90000000-0000-4000-8000-000000000001', '90000000-0000-4000-8000-000000000002', 'nope',
  ] });
  assert.deepEqual(many.operation_id, ['90000000-0000-4000-8000-000000000001', '90000000-0000-4000-8000-000000000002']);
});

test('projectFinding allows a recipient array of safe addresses (competing_owners), paired with the ids', () => {
  const competing = projectFinding({ code: 'competing_owners', severity: 'warn', sender: 'a/b',
    operation_id: ['90000000-0000-4000-8000-000000000001', '90000000-0000-4000-8000-000000000002'],
    recipient: ['a/c', 'a/d'], detail: 'two owners' });
  assert.deepEqual(competing.recipient, ['a/c', 'a/d'], 'a full array of safe addresses passes');
  assert.equal(projectFinding({ ...GOOD, recipient: ['a/c', 'bad/../addr'] }).recipient, undefined,
    'one unsafe entry drops the whole array');
  assert.equal(projectFinding({ ...GOOD, recipient: [] }).recipient, undefined, 'an empty array passes nothing');
  assert.equal(projectFinding({ ...GOOD, recipient: ['a/c'] }).recipient, 'a/c',
    'a single survivor flattens back to the scalar shape');
  assert.equal(projectFinding({ ...GOOD, recipient: 42 }).recipient, undefined,
    'a non-array non-address recipient passes nothing');
});

test('projectResult projects the diagnose result with a validated scope', () => {
  const result = { scope: 'a/b', findings: [GOOD, { code: 'nope' }, null] };
  assert.deepEqual(projectResult('area handoff', result, {}), { scope: 'a/b', findings: [GOOD] },
    'unprojectable findings are dropped, the scope survives');
  assert.deepEqual(projectResult('area handoff', { scope: '../x', findings: [GOOD] }, {}),
    { scope: null, findings: [GOOD] }, 'an unsafe scope becomes null');
  assert.deepEqual(projectResult('area handoff', { scope: null, findings: [] }, {}), { scope: null, findings: [] },
    'a clean diagnose still projects an explicit empty findings list');
  assert.equal(projectResult('area handoff', 'not an object', {}), undefined);
});

test('machineResult re-applies the finding allowlist when diagnose died with its findings', () => {
  const machine = { reason_code: 'diagnostics_findings_present', exit_code: 4, ids: { address: 'a/b' },
    findings: [GOOD, { code: 'made_up_code' }] };
  assert.deepEqual(machineResult('area handoff', machine), { scope: 'a/b', findings: [GOOD] });
  assert.deepEqual(machineResult('area handoff',
    { reason_code: 'diagnostics_findings_present', ids: {}, findings: [GOOD] }),
  { scope: null, findings: [GOOD] }, 'an absent address keeps the scope null');
  assert.equal(machineResult('area handoff', { reason_code: 'diagnostics_findings_present' }), undefined,
    'a findings reason code without findings projects nothing');
  assert.equal(machineResult('area handoff', { reason_code: 'diagnostics_ok' }), undefined,
    'the ok reason code has no dying-call projection');
});

// #44 phase 4 (review a2) regressions for the diagnose projection shapes introduced by the
// scope/absence/consistency fixes: redacted findings, the absent-vs-invalid distinction and
// the ID-mismatch finding all reach the machine caller through the same closed allowlist.
const ABSENT_ID = '90000000-0000-4000-8000-000000000002';
const INVALID_PATH = '_meta/area-handoffs/90000000-0000-4000-8000-000000000003.json';

test('2c redaction: findings with an out-of-scope participant omitted project field-by-field', () => {
  // The diagnose layer omits the foreign address (field absent, never a placeholder); the
  // projection must pass such a finding through untouched, redacting nothing further.
  const redacted = projectFinding({ code: 'handoff_incomplete', severity: 'warn',
    recipient: 'a/b/c', operation_id: ABSENT_ID, detail: 'not terminal' });
  assert.deepEqual(redacted, { code: 'handoff_incomplete', severity: 'warn', recipient: 'a/b/c',
    operation_id: ABSENT_ID, detail: 'not terminal' }, 'no sender field is invented or required');
  // A placeholder or foreign value never rides in either direction.
  assert.equal(projectFinding({ ...GOOD, sender: '../outside' }).sender, undefined,
    'a foreign sender is dropped even when the recipient stays');
  assert.equal(projectFinding({ ...GOOD, recipient: 'x/_meta/y' }).recipient, undefined,
    'an out-of-scope-looking recipient is dropped');
  const redactedMachine = machineResult('area handoff', { reason_code: 'diagnostics_findings_present',
    ids: { address: 'a/b' }, findings: [{ code: 'handoff_copy_missing', severity: 'warn',
      recipient: 'a/b/c', operation_id: ABSENT_ID, path: 'a/b/c/notes/.handoff/', detail: 'lost copies' }] });
  assert.equal(redactedMachine.findings[0].sender, undefined, 'redacted findings stay redacted in the machine outcome');
});

test('2d absent vs invalid: private_state_absent stays info and an invalid manifest is an error finding', () => {
  const absent = projectFinding({ code: 'private_state_absent', severity: 'info', sender: 'a/b',
    operation_id: ABSENT_ID, path: 'a/b/notes/area-handoffs/x.md', detail: 'absence is not staleness' });
  assert.equal(absent.severity, 'info', 'absence of private state keeps its informational severity');
  const invalid = projectFinding({ code: 'unsafe_path', severity: 'error', path: INVALID_PATH,
    detail: 'private handoff state is unreadable, invalid, or changed while read.' });
  assert.deepEqual(invalid, { code: 'unsafe_path', severity: 'error', path: INVALID_PATH,
    detail: 'private handoff state is unreadable, invalid, or changed while read.' },
    'an invalid manifest behind an in-scope map projects as an explicit error, path only');
  assert.equal(projectFinding({ ...GOOD, code: 'private_state_absent', severity: 'error' }).severity, 'error',
    'severities are carried, never coerced away from the diagnose layer');
});

test('2e ID mismatch: the inconsistency finding carries the map path only and survives projection', () => {
  const mismatch = projectFinding({ code: 'unsafe_path', severity: 'error',
    path: 'a/b/notes/area-handoffs/x.md',
    detail: 'owner map is inconsistent with its own evidence: the copy link targets a different operation ID than the map marker.' });
  assert.deepEqual(Object.keys(mismatch).filter((k) => !['code', 'severity', 'path', 'detail'].includes(k)), [],
    'no sender, recipient or operation id is invented for the mismatch finding');
  assert.equal(projectFinding({ ...GOOD, sender: ['a/b', 'bad/../addr'] }).sender, undefined,
    'a partly unsafe sender array is dropped whole (paired fields never leak one side)');
});
