import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Engine copy whose stub backend answers with an ASK line when the message asks for one.
function setup() {
  const root = sandbox('agent-tree-json-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message, backendOpts = {} }) {",
    "  const costUsd = Number(backendOpts.cost || 0);",
    "  if (message.includes('FAIL')) return { isError: true, result: 'stub failure', costUsd, costAvailable: true };",
    "  if (message.includes('THROW_REJECT')) throw new Error('isolated stub rejection');",
    "  let result = resumeSessionId ? 'stub resumed' : 'stub born';",
    "  if (message.includes('ASK_PARENT')) result = 'working\\nASK(parent): which budget?';",
    "  if (message.includes('WANT_SIBLING')) result = 'ASK_SIBLING(sib): SIBLING_TOPIC?';",
    "  if (message.includes('SIBLING_TOPIC')) result = 'sibling answer';",
    "  if (message.includes('Answer from sib:')) result = 'consult closed';",
    "  return { isError: false, result, sessionId: resumeSessionId || 'stub-session', costUsd, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project'), agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const run = (args, input = '', callerAgent = null) => spawnSync(process.execPath,
    [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
    { input, encoding: 'utf8',
      ...(callerAgent ? { env: { ...process.env, AGENT_TREE_CALLER: callerAgent } } : {}) });
  // profile restore reads its own --agents-root, so it must not be shadowed by the appended one.
  const runRaw = (args, input = '') => spawnSync(process.execPath,
    [join(engine, 'agent-tree.js'), ...args, '--cwd', project], { input, encoding: 'utf8' });
  const seedRun = (id, descriptor) => {
    const dir = join(agents, '_meta', 'runs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ caller: null, pid: 999999999, ...descriptor, run_id: id }));
  };
  const runAs = (args, input = '', callerAgent = null) => run(args, input, callerAgent);
  return { run, runAs, runRaw, seedRun, agents };
}

function document(result) {
  return JSON.parse(result.stdout);
}

test('tree, send, relay and up print one schema-1 document each with --json', () => {
  const { run } = setup();
  let out = run(['new', 'root', '--role', 'lead', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);
  out = run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']);
  assert.equal(out.status, 0, out.stderr);

  out = run(['tree', '--json']);
  assert.equal(out.status, 0, out.stderr);
  const tree = document(out);
  assert.equal(tree.schema, 1);
  const root = tree.nodes.find((node) => node.address === 'root');
  assert.deepEqual(root.children, ['root/child']);
  assert.equal(root.busy, false);

  out = run(['send', 'root/child', '--json'], 'ASK_PARENT hello');
  assert.equal(out.status, 0, out.stderr);
  const sent = document(out);
  assert.equal(sent.address, 'root/child');
  assert.equal(sent.session, 'main');
  assert.equal(sent.answer, 'working\nASK(parent): which budget?');
  assert.equal(sent.cost_usd, 0);
  assert.equal(sent.exit, 0);
  assert.deepEqual(sent.asks, [{ kind: 'ASK', name: 'parent', question: 'which budget?' }]);
  assert.equal(sent.partial, false);
  assert.equal(sent.error, null);
  assert.match(sent.cost_footer, /^\[root\/child \| session: stub-session \| cost: \$0\.0000 \| total for this node: \$/, JSON.stringify(sent));
  assert.ok(!sent.warnings.some((line) => line.includes('total for this node')), JSON.stringify(sent.warnings));
  assert.match(out.stderr, /wants to ask its parent/);

  out = run(['relay', 'root', '--to', 'child', '--json'], 'question');
  assert.equal(out.status, 0, out.stderr);
  const relayed = document(out);
  assert.equal(relayed.address, 'root');
  assert.equal(relayed.answer, 'stub resumed');
  assert.equal(relayed.exit, 0);
  assert.deepEqual(relayed.asks, []);
  assert.equal(relayed.cost_footer, null); // relay prints no cost footer (text or JSON)

  out = run(['up', 'root/child', '--json'], 'parent update');
  assert.equal(out.status, 0, out.stderr);
  const upped = document(out);
  assert.equal(upped.address, 'root/child');
  assert.equal(upped.answer, 'stub resumed');
  assert.equal(upped.exit, 0);
  assert.equal(upped.cost_footer, null); // up prints no cost footer (text or JSON)

  out = run(['up', 'root', '--json'], 'to the user');
  assert.equal(out.status, 0, out.stderr);
  const toUser = document(out);
  assert.equal(toUser.session, null);
  assert.equal(toUser.answer, 'to the user');
  assert.equal(toUser.cost_usd, 0);
  assert.deepEqual(toUser.warnings, []);
});

test('up --json follows a valid ASK_SIBLING, consults the sibling and reports the final answer', () => {
  const { run, agents } = setup();
  assert.equal(run(['new', 'root', '--role', 'lead', '--backend', 'stub']).status, 0);
  assert.equal(run(['new', 'root/child', '--role', 'worker', '--backend', 'stub']).status, 0);
  assert.equal(run(['new', 'root/sib', '--role', 'peer', '--backend', 'stub']).status, 0);
  const out = run(['up', 'root/child', '--json'], 'WANT_SIBLING please');
  assert.equal(out.status, 0, out.stderr);
  const doc = document(out);
  assert.equal(doc.address, 'root/child');
  assert.equal(doc.answer, 'consult closed');
  assert.equal(doc.exit, 0);
  assert.equal(doc.partial, false);
  assert.equal(doc.cost_usd, 0);
  assert.deepEqual(doc.asks, []);
  assert.ok(doc.warnings.some((line) => line.includes('final answer above')), JSON.stringify(doc.warnings));
  // The consulted sibling's answer reached the parent's dialog through the follow-up.
  const rootDialog = readFileSync(join(agents, '_meta', 'root', 'dialog.md'), 'utf8');
  assert.match(rootDialog, /Answer from sib: sibling answer/);
});

test('text send is unchanged: the answer alone on stdout', () => {
  const { run } = setup();
  assert.equal(run(['new', 'plain', '--role', 'worker', '--backend', 'stub']).status, 0);
  const out = run(['send', 'plain'], 'plain message');
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, 'stub resumed\n');
});

test('a failed send after a backend call still prints its document, with the same exit code', () => {
  const { run } = setup();
  assert.equal(run(['new', 'failing', '--role', 'worker', '--backend', 'stub']).status, 0);
  const out = run(['send', 'failing', '--json'], 'FAIL this turn');
  assert.equal(out.status, 4, out.stderr);
  const failed = document(out);
  assert.equal(failed.exit, 4);
  assert.equal(failed.answer, null);
  assert.match(failed.error, /stub failure/);
  assert.equal(failed.cost_usd, 0);
  assert.match(out.stderr, /returned an error/);
});

test('json-v2 is a parseable CLI contract for consumers and does not mix text on stdout', () => {
  const { run } = setup();
  const refused = run(['send', 'missing', '--output-format', 'json-v2'], 'hello');
  assert.equal(refused.status, 3);
  const refusal = JSON.parse(refused.stdout);
  assert.equal(refusal.schema, 2);
  assert.equal(refusal.command, 'send');
  assert.equal(refusal.coverage.current_command, 'send');
  assert.equal(refusal.reason_code, 'target_not_found');
  assert.equal(refusal.work_started, false);
  assert.equal(refusal.safe_next_action, 'correct_request');
  assert.deepEqual(refusal.ids, { address: 'missing' });
  assert.deepEqual(refusal.coverage.command_gaps, []);
  assert.equal(refusal.coverage.lifecycle_coverage, 'backend_phase_only');
  assert.equal(refusal.coverage.family_status.backend_calls, 'backend_phase_only');
  assert.equal(refusal.coverage.family_status.creation, 'not_instrumented');
  assert.deepEqual(refusal.coverage.lifecycle_gap_commands, [
    'new', 'delegate area', 'area approve', 'area refuse', 'area handoff', 'area return', 'subtree --knowledge',
    'events', 'session new', 'session close', 'session list',
  ]);
  assert.equal(refused.stderr, '');

  const created = run(['new', 'paid', '--role', 'worker', '--backend', 'stub']);
  assert.equal(created.status, 0, created.stderr);
  // v2 `new` success: command-return-only projection; creation lifecycle detail stays not_instrumented.
  const createdV2 = run(['new', 'fresh', '--role', 'worker', '--backend', 'stub', '--output-format', 'json-v2']);
  assert.equal(createdV2.status, 0, createdV2.stderr);
  const fresh = JSON.parse(createdV2.stdout);
  assert.equal(fresh.command, 'new');
  assert.deepEqual(fresh.result, { address: 'fresh', status: 'created' });
  assert.equal(fresh.coverage.family, 'creation');
  assert.equal(fresh.coverage.family_status.creation, 'not_instrumented');
  const successSend = run(['send', 'paid', '--output-format', 'json-v2'], 'safe');
  assert.equal(successSend.status, 0, successSend.stderr);
  const sendDoc = JSON.parse(successSend.stdout);
  assert.equal(sendDoc.command, 'send');
  assert.equal(sendDoc.result.status, 'completed');
  assert.equal(sendDoc.result.address, 'paid');
  assert.equal(sendDoc.result.session, 'main');
  assert.equal(sendDoc.result.cost_usd, 0); assert.equal(sendDoc.result.answer, 'stub resumed');
  assert.equal(successSend.stderr, '');
  const failed = run(['send', 'paid', '--output-format', 'json-v2'], 'FAIL this turn');
  assert.equal(failed.status, 4);
  const uncertain = JSON.parse(failed.stdout);
  assert.equal(uncertain.schema, 2);
  assert.equal(uncertain.command, 'send');
  assert.equal(uncertain.coverage.current_command, 'send');
  assert.equal(uncertain.reason_code, 'backend_returned_failure');
  assert.equal(uncertain.work_started, true);
  assert.deepEqual(uncertain.ids, { address: 'paid' });
  assert.equal(uncertain.safe_next_action, 'inspect_state_no_retry');
  assert.equal(uncertain.coverage.family_status.backend_calls, 'backend_phase_only');
  assert.deepEqual(uncertain.coverage.command_gaps, []);

  const rejected = run(['send', 'paid', '--output-format', 'json-v2'], 'THROW_REJECT');
  assert.equal(rejected.status, 1);
  const rejection = JSON.parse(rejected.stdout);
  assert.equal(rejection.outcome, 'pre_call_refusal');
  assert.equal(rejection.reason_code, 'backend_rejected_before_work');
  assert.equal(rejection.work_started, false);
  assert.equal(rejection.safe_next_action, 'correct_request');
  assert.equal(rejection.paid_stage, 'not_started');

  const subtreeKnowledge = run(['subtree', '--knowledge', '--output-format', 'json-v2']);
  assert.equal(subtreeKnowledge.status, 0, subtreeKnowledge.stderr);
  assert.equal(document(subtreeKnowledge).coverage.family, 'knowledge_handoff');

  const result = run(['tree', '--output-format', 'json-v2']);
  assert.equal(result.status, 0, result.stderr);
  const success = JSON.parse(result.stdout);
  assert.equal(success.command, 'tree');
  assert.equal(success.result.nodes.some((node) => node.address === 'paid'), true);
  assert.equal(success.schema, 2);
  assert.equal(success.reason_code, 'command_succeeded');
  assert.equal(success.work_started, false);
  assert.equal(success.paid_stage, 'not_started');
  assert.equal(success.coverage.family_status.cancellation, 'selected_outcomes');
  assert.equal(success.coverage.family_status.recovery, 'selected_outcomes');
  assert.deepEqual(Object.keys(success.coverage.family_status).sort(), [
    'area_decisions', 'backend_calls', 'cancellation', 'creation', 'events', 'knowledge_handoff', 'recovery', 'sessions',
  ]);
  assert.equal(success.safe_next_action, 'none');
  assert.equal(result.stderr, '');
  assert.equal((result.stdout.match(/"schema"\s*:/g) || []).length, 1);
  assert.doesNotThrow(() => JSON.parse(result.stdout));

  const sessionClose = run(['session', 'close', 'paid', 'main', '--output-format', 'json-v2']);
  assert.equal(sessionClose.status, 1);
  const closed = JSON.parse(sessionClose.stdout);
  assert.equal(closed.outcome, 'unknown');
  assert.equal(closed.work_started, null);
  assert.equal(closed.paid_stage, 'not_started');
  assert.equal(closed.safe_next_action, 'inspect_state_no_retry');
  assert.deepEqual(closed.ids, { address: 'paid', session: 'main' });
  assert.equal(closed.coverage.family, 'sessions');
  assert.equal(sessionClose.stderr, '');
  assert.equal((sessionClose.stdout.match(/"schema"\s*:/g) || []).length, 1);

  const areaRefusal = run(['area', 'approve', 'missing', '--output-format', 'json-v2']);
  assert.equal(areaRefusal.status, 3);
  const areaDoc = JSON.parse(areaRefusal.stdout);
  assert.equal(areaDoc.outcome, 'unknown');
  assert.equal(areaDoc.work_started, null);
  assert.equal(areaDoc.paid_stage, 'not_started');
  assert.equal(areaDoc.safe_next_action, 'inspect_state_no_retry');
  assert.deepEqual(areaDoc.ids, { address: 'missing' });
  assert.equal(areaDoc.coverage.family, 'area_decisions');
  assert.deepEqual(areaDoc.coverage.command_gaps, ['area approve', 'area refuse', 'area handoff', 'area return']);
  assert.equal(areaRefusal.stderr, '');
  assert.equal((areaRefusal.stdout.match(/"schema"\s*:/g) || []).length, 1);

  const cancelMissing = run(['runs', 'cancel', 'missing-run', '--output-format', 'json-v2']);
  assert.equal(cancelMissing.status, 1);
  const cancelUnknown = JSON.parse(cancelMissing.stdout);
  assert.equal(cancelUnknown.ids.run_id, undefined);
  assert.equal(cancelUnknown.coverage.current_command, 'runs cancel');
  assert.equal(cancelUnknown.outcome, 'unknown');
  assert.equal(cancelUnknown.work_started, null);
  assert.equal(cancelUnknown.paid_stage, 'unknown');
  assert.equal(cancelUnknown.safe_next_action, 'inspect_state_no_retry');

  const waitMissing = run(['runs', 'wait', 'missing-run', '--output-format', 'json-v2']);
  assert.equal(waitMissing.status, 1);
  const waitUnknown = JSON.parse(waitMissing.stdout);
  assert.equal(waitUnknown.ids.run_id, undefined);
  assert.equal(waitUnknown.coverage.current_command, 'runs wait');
  assert.equal(waitUnknown.outcome, 'unknown');
  assert.equal(waitUnknown.work_started, null);
  assert.equal(waitUnknown.paid_stage, 'unknown');
  assert.equal(waitUnknown.safe_next_action, 'inspect_state_no_retry');

  const unsupported = run(['tree', '--output-format', 'other']);
  assert.equal(unsupported.status, 1);
  assert.equal(unsupported.stderr, '');
  const unsupportedDoc = JSON.parse(unsupported.stdout);
  assert.equal(unsupportedDoc.outcome, 'pre_call_refusal');
  assert.equal(unsupportedDoc.reason_code, 'unsupported_output_format');
  assert.equal(unsupportedDoc.paid_stage, 'not_started');
  assert.equal(unsupportedDoc.safe_next_action, 'correct_request');
  assert.equal((unsupported.stdout.match(/"schema"\s*:/g) || []).length, 1);

  const conflict = run(['tree', '--json', '--output-format', 'json-v2']);
  assert.equal(conflict.status, 1);
  assert.equal(conflict.stderr, '');
  const conflictDoc = JSON.parse(conflict.stdout);
  assert.equal(conflictDoc.reason_code, 'conflicting_format_selectors');
  assert.equal((conflict.stdout.match(/"schema"\s*:/g) || []).length, 1);
});

test('json-v2 exposes detached starts, seeded run outcomes, area decisions, pending requests, sessions and profile restore', () => {
  const { run, runAs, runRaw, seedRun, agents } = setup();
  assert.equal(run(['new', 'root', '--role', 'lead', '--backend', 'stub']).status, 0, 'root birth');
  assert.equal(run(['new', 'worker', '--role', 'worker', '--backend', 'stub']).status, 0, 'worker birth');

  // Async launch: a detached send reports started with an unknown outcome, no run id fabrication.
  const detached = run(['send', 'root', '--detach', '--output-format', 'json-v2'], 'safe detached');
  if (detached.status !== 0) assert.fail(`detached send failed (status=${detached.status}, signal=${detached.signal ?? 'none'}, spawnError=${detached.error?.code ?? 'none'}, stderrBytes=${Buffer.byteLength(detached.stderr ?? '')})`);
  const started = JSON.parse(detached.stdout);
  assert.equal(started.command, 'send');
  assert.equal(started.outcome, 'unknown');
  assert.equal(started.work_started, null);
  assert.equal(started.paid_stage, 'unknown');
  assert.equal(started.reason_code, 'detached_run_started');
  assert.equal(started.safe_next_action, 'inspect_state_no_retry');
  assert.deepEqual(started.result, { run_id: started.ids.run_id, address: 'root', status: 'started' });
  assert.match(started.ids.run_id, /^\d+-\d+$/);
  assert.equal(started.coverage.family, 'backend_calls');

  // Recovery, success path: a seeded finished run reports its real exit code and cost stage.
  const okRun = '424242-1700000000000';
  seedRun(okRun, {
    address: 'root', session: 'main', state: 'done', exit: 0, result: 'stub answer',
    document: { address: 'root', answer: 'stub answer', exit: 0, cost_usd: 0 },
  });
  const resultDone = run(['runs', 'result', okRun, '--output-format', 'json-v2']);
  assert.equal(resultDone.status, 0, resultDone.stderr);
  const done = JSON.parse(resultDone.stdout);
  assert.equal(done.command, 'runs result');
  assert.equal(done.outcome, 'success');
  assert.equal(done.exit_code, 0);
  assert.equal(done.reason_code, 'run_completed');
  assert.equal(done.work_started, true);
  assert.equal(done.paid_stage, 'backend_completed_cost_known');
  assert.deepEqual(done.ids, { run_id: okRun });
  assert.deepEqual(done.result, { status: 'finished', exit: 0, answer: 'stub answer' });
  assert.equal(done.coverage.family, 'recovery');

  // Recovery, cancelled path: exit code 12 (cancelled by runs cancel), outcome stays unknown.
  const cancelledRun = '424243-1700000000001';
  seedRun(cancelledRun, {
    address: 'root', session: 'main', state: 'failed', exit: 12, cancelled: true,
    error: 'Cancelled: run stopped by runs cancel.',
    document: { exit: 12, answer: null, error: 'Cancelled: run stopped by runs cancel.', cost_usd: 0 },
  });
  const resultCancelled = run(['runs', 'wait', cancelledRun, '--output-format', 'json-v2']);
  assert.equal(resultCancelled.status, 12, resultCancelled.stderr);
  const cancelled = JSON.parse(resultCancelled.stdout);
  assert.equal(cancelled.outcome, 'unknown');
  assert.equal(cancelled.exit_code, 12);
  assert.equal(cancelled.reason_code, 'run_cancelled_cost_unknown');
  assert.equal(cancelled.work_started, null);
  assert.equal(cancelled.paid_stage, 'unknown');
  assert.equal(cancelled.safe_next_action, 'inspect_state_no_retry');
  assert.deepEqual(cancelled.ids, { run_id: cancelledRun });

  // Cancellation, already-finished branch: the CLI exits 11 while the machine outcome stays exit 11.
  const finishedRun = '424244-1700000000002';
  seedRun(finishedRun, {
    address: 'root', session: 'main', state: 'done', exit: 0, result: 'stub answer', document: { exit: 0 },
  });
  const cancelFinished = run(['runs', 'cancel', finishedRun, '--output-format', 'json-v2']);
  assert.equal(cancelFinished.status, 11, cancelFinished.stderr);
  const cancelDoc = JSON.parse(cancelFinished.stdout);
  assert.equal(cancelDoc.command, 'runs cancel');
  assert.equal(cancelDoc.outcome, 'success');
  assert.equal(cancelDoc.exit_code, 11);
  assert.equal(cancelDoc.reason_code, 'run_already_finished');
  assert.deepEqual(cancelDoc.ids, { run_id: finishedRun });
  assert.equal(cancelDoc.coverage.family, 'cancellation');
  assert.equal(cancelDoc.coverage.family_status.cancellation, 'selected_outcomes');

  // Area decisions: an agent asks for a node below itself, the owner refuses, then approves a second one.
  const pendingReq = runAs(['delegate', 'area', 'root/req', '--role', 'helper worker', '--output-format', 'json-v2'], '', 'root');
  assert.equal(pendingReq.status, 5, pendingReq.stderr);
  const pending = JSON.parse(pendingReq.stdout);
  assert.equal(pending.command, 'delegate area');
  assert.equal(pending.outcome, 'success');
  assert.equal(pending.exit_code, 5);
  assert.equal(pending.reason_code, 'area_request_pending');
  assert.equal(pending.work_started, false);
  assert.equal(pending.paid_stage, 'not_started');
  assert.deepEqual(pending.ids, { address: 'root/req' });
  assert.deepEqual(pending.result, { address: 'root/req', status: 'pending' });
  assert.equal(pending.safe_next_action, 'wait_for_senior_decision_no_retry');

  const refuse = run(['area', 'refuse', 'root/req', '--reason', 'not now', '--output-format', 'json-v2']);
  assert.equal(refuse.status, 0, refuse.stderr);
  const refuseDoc = JSON.parse(refuse.stdout);
  assert.equal(refuseDoc.command, 'area refuse');
  assert.equal(refuseDoc.outcome, 'success');
  assert.equal(refuseDoc.exit_code, 0);
  assert.deepEqual(refuseDoc.result, { address: 'root/req', status: 'refused' });
  assert.deepEqual(refuseDoc.ids, { address: 'root/req' });
  assert.equal(refuseDoc.coverage.family, 'area_decisions');

  const pendingReq2 = runAs(['delegate', 'area', 'root/ok', '--role', 'helper worker'], '', 'root');
  assert.equal(pendingReq2.status, 5, pendingReq2.stderr);
  const approve = run(['area', 'approve', 'root/ok', '--output-format', 'json-v2']);
  assert.equal(approve.status, 0, approve.stderr);
  const approved = JSON.parse(approve.stdout);
  assert.equal(approved.command, 'area approve');
  assert.equal(approved.outcome, 'success');
  assert.equal(approved.exit_code, 0);
  assert.deepEqual(approved.result, { address: 'root/ok', status: 'approved' });
  assert.deepEqual(approved.ids, { address: 'root/ok' });
  assert.equal(approved.coverage.family, 'area_decisions');

  // Sessions: create a second session, list, then close the original (one open session must remain).
  const createdSession = run(['session', 'new', 'worker', 'side', '--backend', 'stub', '--output-format', 'json-v2'], '');
  assert.equal(createdSession.status, 0, createdSession.stderr + createdSession.stdout);
  const sessionNewDoc = JSON.parse(createdSession.stdout);
  assert.equal(sessionNewDoc.command, 'session new');
  assert.equal(sessionNewDoc.outcome, 'success');
  assert.equal(sessionNewDoc.exit_code, 0);
  assert.deepEqual(sessionNewDoc.ids, { address: 'worker', session: 'side' });
  assert.deepEqual(sessionNewDoc.result, { address: 'worker', status: 'created', session: 'side' });
  assert.equal(sessionNewDoc.coverage.family, 'sessions');
  const listed = JSON.parse(run(['session', 'list', 'worker', '--output-format', 'json-v2']).stdout);
  assert.equal(listed.command, 'session list');
  assert.equal(listed.coverage.family, 'sessions');
  const closedSession = run(['session', 'close', 'worker', 'main', '--output-format', 'json-v2']);
  assert.equal(closedSession.status, 0, closedSession.stderr);
  const closedDoc = JSON.parse(closedSession.stdout);
  assert.equal(closedDoc.command, 'session close');
  assert.equal(closedDoc.outcome, 'success');
  assert.deepEqual(closedDoc.ids, { address: 'worker', session: 'main' });
  assert.deepEqual(closedDoc.result, { address: 'worker', status: 'closed', session: 'main' });

  // Profile restore check: the projection carries only dry_run and per-node address/status.
  const portable = join(agents, '..', 'portable-profile');
  mkdirSync(join(portable, 'keeper'), { recursive: true });
  writeFileSync(join(portable, 'keeper', 'node.json'),
    JSON.stringify({ schema_version: 1, id: 'a1b2c3d4-1111-4111-8111-111111111111', role: 'keeper', state: 'active' }));
  const profileCheck = runRaw(['profile', 'restore', '--check', '--agents-root', portable, '--output-format', 'json-v2']);
  assert.equal(profileCheck.status, 0, profileCheck.stderr);
  const profileDoc = JSON.parse(profileCheck.stdout);
  assert.equal(profileDoc.command, 'profile restore');
  assert.deepEqual(profileDoc.ids, {});
  assert.deepEqual(profileDoc.result, { dry_run: true, nodes: [{ address: 'keeper', status: 'would-restore-active' }] });

  // Knowledge subtree: the schema-2 projection never carries private note content.
  const knowledge = JSON.parse(run(['subtree', 'root', '--knowledge', '--output-format', 'json-v2']).stdout);
  assert.equal(knowledge.command, 'subtree');
  for (const node of knowledge.result.nodes) {
    assert.equal(typeof node.address, 'string');
    for (const key of ['charter', 'notes', 'summaries', 'open_tasks', 'prompts', 'dialog', 'tasks', 'briefs']) {
      assert.equal(node[key], undefined, `${key} leaked for ${node.address}`);
    }
  }
});

test('area handoff prepare and status expose only safe json-v2 projections', () => {
  const { run, runAs, agents } = setup();
  assert.equal(run(['new', 'worker', '--role', 'worker', '--backend', 'stub']).status, 0, 'worker birth');
  // One plain selected note under the sender's notes/ directory (no links, no URIs).
  mkdirSync(join(agents, 'worker', 'notes'), { recursive: true });
  writeFileSync(join(agents, 'worker', 'notes', 'note.md'), 'Plain shared onboarding note for the special area.\n');
  const id = 'c0ffee11-2222-4333-8444-555566667777';
  // Prepare as the sender under json-v2: pending reservation + private request; exits 5, no child yet.
  const prepared = runAs(['delegate', 'area', 'worker/special', '--handoff', '--operation', id,
    '--topic', 'Special area onboarding', '--overview', 'Hand over the shared note.',
    '--boundaries', 'Review only the selected copy', '--notes', 'note.md',
    '--role', 'specialist', '--output-format', 'json-v2'], 'Read the note and summarize it.', 'worker');
  assert.equal(prepared.status, 5, prepared.stderr);
  assert.equal(prepared.stderr, '');
  const prepareDoc = JSON.parse(prepared.stdout); // raw stdout is only this JSON document
  assert.equal(prepareDoc.schema, 2);
  assert.equal(prepareDoc.command, 'delegate area');
  assert.equal(prepareDoc.exit_code, 5);
  assert.equal(prepareDoc.reason_code, 'area_request_pending');
  assert.deepEqual(prepareDoc.ids, { address: 'worker/special', operation_id: id });
  assert.deepEqual(prepareDoc.result, { address: 'worker/special', status: 'pending', operation_id: id });
  // Status as the sender under json-v2: safe projection only.
  const statusOut = run(['area', 'handoff', 'status', id, '--output-format', 'json-v2'], '', 'worker');
  assert.equal(statusOut.status, 0, statusOut.stderr);
  assert.equal(statusOut.stderr, '');
  const doc = JSON.parse(statusOut.stdout); // raw stdout is only this JSON document
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'area handoff');
  assert.equal(doc.outcome, 'success');
  assert.deepEqual(doc.ids, { operation_id: id });
  assert.deepEqual(doc.result, { operation_id: id, status: 'awaiting_approval',
    progress: Object.fromEntries(['birth_intent', 'born', 'copy_intent', 'copied', 'task_intent', 'task_sent', 'owner_map_intent', 'owner_map_done'].map((p) => [p, false])) });
  assert.equal(doc.coverage.family, 'area_decisions');
  // No private plan or pipeline content may leak into the projection.
  for (const secret of ['Special area onboarding', 'worker', 'worker/special', 'note', 'Read the note',
    'topic', 'sender', 'recipient', 'boundaries', 'first_task', 'selected_notes', 'receipt', 'plan_sha256'])
    assert.equal(statusOut.stdout.includes(secret), false, `leaked: ${secret}`);
  // Uncovered (documented, not tested here): the full approval/transmission pipeline (approve --handoff, birth, copy,
  // delivery, receipt/finalize); also a normal return whose later paid call starts without a terminal event — the
  // stub cannot fail a consult leg (consult text is engine-composed); the catch path covers it.
});

test('a refusal before any backend call prints nothing on stdout', () => {
  const { run } = setup();
  const out = run(['send', 'missing', '--json'], 'hello');
  assert.equal(out.status, 3, out.stderr);
  assert.equal(out.stdout, '');
  assert.match(out.stderr, /not found/);
});
