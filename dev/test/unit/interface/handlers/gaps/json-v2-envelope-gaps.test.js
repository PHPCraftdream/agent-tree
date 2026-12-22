// Unit coverage of the json-v2 envelope dispatcher: lifecycle results, per-command ids,
// paid-stage ordering, refusal envelopes, error classification and the observed machine outcome.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, useAgentsRoot } from '../../../../helpers/lifecycle/fixture.js';

const root = sandbox('agent-tree-json-v2-gaps-');
useAgentsRoot(root);
const { dispatchOutputFormat } = await import('../../../../../../skills/agent-new/assets/lib/foundation/backend-call/json-v2.js');
const { observeOutcome } = await import('../../../../../../skills/agent-new/assets/lib/foundation/backend-call/outcome.js');
const { EngineDie, dieBeforeWork, preWork } = await import('../../../../../../skills/agent-new/assets/lib/foundation/state.js');

const OP = '90000000-0000-4000-8000-000000000001';

// Runs one dispatch with console captured; returns the single JSON document and what was thrown.
function run(commandName, parsedArgs, impl, { format = 'json-v2', subName } = {}) {
  const log = console.log;
  const err = console.error;
  let out = '';
  let threw = null;
  let result;
  try {
    console.log = (line) => { out += `${line}\n`; };
    console.error = () => {};
    try {
      result = dispatchOutputFormat({
        format, commandName, subName, parsedArgs, argv: ['node', 'agent-tree.js'], deps: {},
        dispatchCommand: impl, checkTreeFormat: () => {}, refuseWakeOnOldTree: () => {},
      });
    } catch (error) { threw = error; }
  } finally { console.log = log; console.error = err; }
  return { doc: JSON.parse(out), threw, result };
}
const emit = (...events) => (value) => () => { for (const event of events) observeOutcome(event); return value; };
const ev = (type, extra = {}) => ({ type, ...extra });

test('session new/close and area approve/refuse echo the safe operands', () => {
  const created = run('session', { _: ['new', 'lead', 'main'] }, () => ({}));
  assert.deepEqual(created.doc.result, { address: 'lead', status: 'created', session: 'main' });
  assert.deepEqual(created.doc.ids, { address: 'lead', session: 'main' });
  assert.deepEqual(run('session', { _: ['close', 'lead'] }, () => ({})).doc.result, { address: 'lead', status: 'closed' });
  assert.deepEqual(run('session', { _: ['close', 'lead', 'a/b'] }, () => ({})).doc.result, { address: 'lead', status: 'closed' });
  assert.deepEqual(run('area', { _: ['approve', 'lead/a'] }, () => ({})).doc.result, { address: 'lead/a', status: 'approved' });
  assert.deepEqual(run('area', { _: ['refuse', 'lead/a'] }, () => ({})).doc.result, { address: 'lead/a', status: 'refused' });
});

test('new reports the created address from the result, its meta or the operand', () => {
  assert.deepEqual(run('new', { _: ['x'] }, () => ({ address: 'lead' })).doc.result, { address: 'lead', status: 'created' });
  assert.deepEqual(run('new', { _: ['x'] }, () => ({ meta: { address: 'lead/m' } })).doc.result, { address: 'lead/m', status: 'created' });
  assert.deepEqual(run('new', { _: ['lead/o'] }, () => undefined).doc.result, { address: 'lead/o', status: 'created' });
  assert.equal('result' in run('new', { _: ['../bad'] }, () => ({})).doc, false);
});

test('runs cancel/wait/result project the run state and the saved answer', () => {
  const cancel = run('runs', { _: ['cancel', '12-34'] }, () => ({ run_id: '12-34', outcome: 'stopped' }));
  assert.deepEqual(cancel.doc.result, { run_id: '12-34', status: 'stopped' });
  assert.deepEqual(cancel.doc.ids, { run_id: '12-34' });
  assert.deepEqual(run('runs', { _: ['cancel', 'bad'] }, () => ({ run_id: 'bad', outcome: 'weird' })).doc.result, { status: 'unknown' });
  assert.deepEqual(run('runs', { _: ['wait', '12-34'] }, () => ({ exit: 0, answer: 'ok', secret: 1 })).doc.result,
    { status: 'finished', exit: 0, answer: 'ok' });
  assert.deepEqual(run('runs', { _: ['result', '12-34'] }, () => ({ exit: 'x' })).doc.result, { status: 'finished' });
  assert.equal('result' in run('runs', { _: ['wait', '12-34'] }, () => 'text').doc, false);
});

test('ids: profile and specialist search carry none; handoff scopes by address or operation', () => {
  assert.deepEqual(run('profile', { _: ['export', 'lead'] }, () => ({})).doc.ids, {});
  assert.deepEqual(run('specialist', { _: ['search', 'lead'] }, () => ({})).doc.ids, {});
  const diagnose = run('area', { _: ['handoff', 'diagnose', 'lead'] }, () => ({ scope: 'lead', findings: [] }));
  assert.deepEqual(diagnose.doc.ids, { address: 'lead' });
  assert.deepEqual(diagnose.doc.result, { scope: 'lead', findings: [] });
  assert.deepEqual(run('area', { _: ['handoff', 'diagnose', '../x'] }, () => ({})).doc.ids, {});
  assert.deepEqual(run('area', { _: ['handoff', 'status', OP] }, () => ({})).doc.ids, { operation_id: OP });
  assert.deepEqual(run('area', { _: ['handoff', 'status', 'nope'] }, () => ({})).doc.ids, {});
  assert.deepEqual(run('tree', { _: ['lead'], session: 'work' }, () => ({ nodes: [] })).doc.ids, { address: 'lead', session: 'work' });
  assert.deepEqual(run('config', { _: ['get', 'key'], session: '../x' }, () => ({})).doc.ids, {});
});

test('paid stage follows the observed backend events', () => {
  const stage = (...events) => run('send', { _: ['lead'] }, emit(...events)({ result: 'x' })).doc;
  assert.equal(stage(ev('backend_started'), ev('backend_responded', { costKnown: true })).paid_stage, 'backend_completed_cost_known');
  assert.equal(stage(ev('backend_started'), ev('backend_responded', { costKnown: false })).paid_stage, 'backend_completed_cost_unknown');
  assert.equal(stage(ev('backend_started'), ev('backend_malformed', { costKnown: true })).paid_stage, 'backend_completed_cost_unknown');
  assert.equal(stage(ev('backend_started'), ev('backend_refused')).paid_stage, 'not_started');
  assert.equal(stage(ev('backend_responded', { costKnown: true }), ev('backend_refused')).paid_stage, 'backend_completed_cost_known');
  assert.equal(stage(ev('backend_failed')).reason_code, 'backend_completed');
  const open = stage(ev('backend_started'));
  assert.equal(open.outcome, 'unknown');
  assert.equal(open.paid_stage, 'backend_started_outcome_unknown');
  assert.equal(open.reason_code, 'backend_started_outcome_unknown');
  assert.equal(open.work_started, null);
  assert.equal(run('send', { _: ['lead'] }, () => ({ result: 'x' })).doc.paid_stage, 'not_started');
});

test('detached and partial results are reported as such', () => {
  const detached = run('send', { _: ['lead'], detach: true }, () => ({ status: 'started', run_id: '12-34', address: 'lead' })).doc;
  assert.equal(detached.outcome, 'unknown');
  assert.equal(detached.reason_code, 'detached_run_started');
  assert.equal(detached.paid_stage, 'unknown');
  assert.deepEqual(detached.ids, { address: 'lead', run_id: '12-34' });
  const partial = run('send', { _: ['lead'] }, () => ({ partial: true, result: 'half' })).doc;
  assert.equal(partial.outcome, 'partial');
  assert.equal(partial.reason_code, 'partial_result');
  assert.equal(partial.safe_next_action, 'review_partial_result_no_automatic_retry');
  assert.equal(run('send', { _: ['lead'] }, emit(ev('partial_result'))({})).doc.partial, true);
});

test('a non-json-v2 format or a json selector is refused before any dispatch', () => {
  let dispatched = false;
  const unsupported = run('send', { _: ['lead'] }, () => { dispatched = true; }, { format: 'xml' });
  assert.equal(dispatched, false);
  assert.equal(unsupported.doc.reason_code, 'unsupported_output_format');
  assert.equal(unsupported.doc.outcome, 'pre_call_refusal');
  assert.ok(unsupported.threw instanceof EngineDie);
  assert.equal(unsupported.threw.outputFormatV2, true);
  const conflict = run('send', { _: ['lead'], json: true }, () => { dispatched = true; });
  assert.equal(dispatched, false);
  assert.equal(conflict.doc.reason_code, 'conflicting_format_selectors');
  assert.equal(conflict.threw.code, 1);
});

test('a die without an observed machine outcome is classified from the backend events', () => {
  const fail = (command, parsedArgs, events, code = 1) => run(command, parsedArgs,
    () => { for (const e of events) observeOutcome(e); throw new EngineDie('boom', code); });
  const none = fail('send', { _: ['lead'] }, []).doc;
  assert.deepEqual([none.outcome, none.reason_code, none.work_started, none.exit_code],
    ['unknown', 'command_failure_outcome_unknown', null, 1]);
  const noTarget = fail('send', { _: ['lead'] }, [ev('admission_refusal')], 3).doc;
  assert.deepEqual([noTarget.outcome, noTarget.reason_code, noTarget.work_started, noTarget.exit_code, noTarget.safe_next_action],
    ['pre_call_refusal', 'target_not_found', false, 3, 'correct_request']);
  const rejected = fail('send', { _: ['lead'] }, [ev('backend_started'), ev('backend_refused')]).doc;
  assert.deepEqual([rejected.outcome, rejected.reason_code], ['pre_call_refusal', 'backend_rejected_before_work']);
  const after = fail('send', { _: ['lead'] }, [ev('backend_responded', { costKnown: true })]).doc;
  assert.deepEqual([after.outcome, after.reason_code, after.work_started], ['failure_after_work', 'post_backend_command_failure', true]);
  const failed = fail('send', { _: ['lead'] }, [ev('backend_failed')]).doc;
  assert.equal(failed.reason_code, 'backend_returned_failure');
  const partial = fail('send', { _: ['lead'] }, [ev('partial_result')]).doc;
  assert.deepEqual([partial.outcome, partial.reason_code, partial.safe_next_action],
    ['partial', 'partial_result', 'review_partial_result_no_automatic_retry']);
  const open = fail('send', { _: ['lead'] }, [ev('backend_started')]).doc;
  assert.deepEqual([open.outcome, open.paid_stage, open.safe_next_action],
    ['unknown', 'backend_started_outcome_unknown', 'inspect_state_no_retry']);
  assert.equal(fail('runs', { _: ['wait', '12-34'] }, []).doc.paid_stage, 'unknown');
  assert.equal(fail('runs', { _: ['wait', '12-34'] }, [ev('admission_refusal')]).doc.paid_stage, 'unknown');
  assert.equal(fail('runs', { _: ['wait', '12-34'] }, []).doc.ids.run_id, '12-34');
  const noInteger = run('send', { _: ['lead'] }, () => { throw new EngineDie('boom', 'x'); });
  assert.equal(noInteger.doc.exit_code, 1);
});

test('a proven pre-work refusal is classified by its raise site, never over a backend event', () => {
  const fail = (events, raise) => run('send', { _: ['lead'] }, () => { emit(...events)()(); raise(); }).doc;
  const marked = () => dieBeforeWork('owner_only', 'boom', 1);
  const facts = (doc) => [doc.outcome, doc.reason_code, doc.work_started, doc.safe_next_action];
  assert.deepEqual(facts(fail([], marked)), ['pre_call_refusal', 'owner_only', false, 'correct_request']);
  assert.deepEqual(facts(fail([], () => dieBeforeWork('busy', 'boom', 7, 'retry_from_start'))),
    ['pre_call_refusal', 'busy', false, 'retry_from_start']);
  for (const event of ['backend_started', 'backend_responded', 'backend_failed', 'partial_result']) {
    const doc = fail([ev(event)], marked);
    assert.notEqual(doc.outcome, 'pre_call_refusal', event);
    assert.notEqual(doc.reason_code, 'owner_only', event);
  }
  assert.deepEqual(facts(fail([ev('backend_started')], marked)),
    ['unknown', 'backend_started_outcome_unknown', null, 'inspect_state_no_retry']);
  // Only an engine refusal is marked: any other error keeps the honest unknown.
  const bug = fail([], () => preWork('owner_only', () => { throw new Error('bug'); }));
  assert.deepEqual(facts(bug), ['unknown', 'command_failure_outcome_unknown', null, 'inspect_state_no_retry']);
});

test('a die that already carries an outcome keeps it', () => {
  const outcome = { outcome: 'unknown', reason_code: 'custom', exit_code: 7, work_started: null, partial: null,
    paid_stage: 'unknown', ids: {}, safe_next_action: 'inspect_state_no_retry' };
  const { doc, threw } = run('send', { _: ['lead'] }, () => { throw Object.assign(new EngineDie('boom', 7), { outcome }); });
  assert.equal(doc.reason_code, 'custom');
  assert.equal(threw.outcome, outcome);
  assert.equal(threw.commandContext.commandName, 'send');
});

test('an unexpected exception becomes a generic unknown outcome', () => {
  const { doc, threw } = run('send', { _: ['lead'] }, () => { throw new Error('internal /secret/path'); });
  assert.deepEqual([doc.outcome, doc.reason_code, doc.work_started, doc.exit_code], ['unknown', 'command_failure_outcome_unknown', null, 1]);
  assert.ok(threw instanceof EngineDie);
  assert.equal(threw.message, 'Command failed.');
  assert.doesNotMatch(JSON.stringify(doc), /secret/);
  const worked = run('send', { _: ['lead'] }, () => {
    observeOutcome(ev('backend_responded', { costKnown: true }));
    throw new Error('late');
  });
  assert.equal(worked.doc.work_started, true);
  assert.equal(worked.doc.paid_stage, 'backend_completed_cost_known');
});

test('an observed machine outcome wins on success and on die', () => {
  const machine = { outcome: 'success', reason_code: 'ok', exit_code: 0, work_started: true, partial: false,
    paid_stage: 'backend_completed_cost_known', ids: { run_id: '12-34' }, safe_next_action: 'none', extra: 'dropped' };
  const ok = run('runs', { _: ['wait', '12-34'] }, emit(ev('machine_outcome', { document: machine }))({ exit: 0 })).doc;
  assert.equal(ok.reason_code, 'ok');
  assert.deepEqual(ok.ids, { run_id: '12-34' });
  const died = run('runs', { _: ['result', '12-34'] }, () => {
    observeOutcome(ev('machine_outcome', { document: { ...machine, exit_code: 4, answer: 'saved' } }));
    throw new EngineDie('', 1);
  });
  assert.equal(died.doc.exit_code, 4);
  assert.equal(died.doc.extra, undefined);
  assert.deepEqual(died.doc.result, { status: 'finished', exit: 4, answer: 'saved' });
  assert.equal(died.threw.code, 4);
  const kept = run('send', { _: ['lead'] }, () => {
    observeOutcome(ev('machine_outcome', { document: { ...machine, exit_code: 'x' } }));
    throw new EngineDie('', 9);
  });
  assert.equal(kept.threw.code, 9);
  assert.equal('result' in kept.doc, false);
});

test('console writes inside the dispatch are suppressed: stdout stays one schema-2 document', () => {
  const { doc } = run('send', { _: ['lead'] }, () => {
    console.log('TEXT-LOG');
    console.error('TEXT-ERR');
    return { result: 'ok' };
  });
  assert.equal(doc.outcome, 'success');
  assert.equal(JSON.stringify(doc).includes('TEXT-LOG'), false);
  assert.equal(JSON.stringify(doc).includes('TEXT-ERR'), false);
});
