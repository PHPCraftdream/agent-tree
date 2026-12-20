import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sandbox, assetsRoot } from '../../helpers/lifecycle/fixture.js';

// Consumer-contract harness: the stub backend answers with a UNIQUE caller
// sentinel derived from the message and carries a private backend session
// secret that must never reach the schema-2 envelope.
function setup() {
  const root = sandbox('agent-tree-json-v2-');
  const engine = join(root, 'engine');
  cpSync(assetsRoot(), engine, { recursive: true });
  writeFileSync(join(engine, 'backends', 'stub.js'), [
    "export const name = 'stub';",
    "export const permissionModel = 'sandbox'; export const policyEnforced = ['agent_engine', 'agent_push'];",
    "export function timeoutMs() { return 5000; }",
    "export function validateOpts(opts) {",
    "  for (const key of Object.keys(opts)) if (!['cost', 'mode'].includes(key)) throw new Error('unknown stub option');",
    "}",
    "export function call({ resumeSessionId, message }) {",
    "  const marker = message.split('SENTINEL:')[1];",
    "  const result = marker ? `SENTINEL-ANSWER:${marker.trim().split(/\\s+/)[0]}` : 'stub born';",
    "  return { isError: false, result, sessionId: 'stub-session-PRIVATE-tok', costUsd: 0, costAvailable: true };",
    "}",
  ].join('\n'));
  const project = join(root, 'project'), agents = join(project, '.agents');
  mkdirSync(project, { recursive: true });
  const run = (args, input = '') => spawnSync(process.execPath,
    [join(engine, 'agent-tree.js'), ...args, '--cwd', project, '--agents-root', agents],
    { input, encoding: 'utf8' });
  // profile export reads its own --agents-root; do not shadow it with the appended flag.
  const runRaw = (args, input = '') => spawnSync(process.execPath,
    [join(engine, 'agent-tree.js'), ...args, '--cwd', project], { input, encoding: 'utf8' });
  return { run, runRaw, agents };
}

test('synchronous send returns the unique caller-facing answer and no session secret or prompt', () => {
  const { run } = setup();
  assert.equal(run(['new', 'paid', '--role', 'worker', '--backend', 'stub']).status, 0);
  const token = 'tok-7f3a91';
  const out = run(['send', 'paid', '--output-format', 'json-v2'], `SENTINEL:${token} PROMPT-ONLY-zz`);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, '');
  const doc = JSON.parse(out.stdout);
  assert.equal(doc.schema, 2);
  assert.equal(doc.command, 'send');
  assert.equal(doc.outcome, 'success');
  assert.equal(doc.work_started, true);
  assert.equal(doc.result.answer, `SENTINEL-ANSWER:${token}`);
  assert.equal(doc.result.status, 'completed');
  assert.equal(doc.result.address, 'paid');
  assert.equal(doc.ids.address, 'paid');
  assert.ok(!out.stdout.includes('stub-session-PRIVATE-tok'), 'backend session id leaked');
  assert.ok(!out.stdout.includes('PROMPT-ONLY-zz'), 'prompt text leaked');
  assert.ok(!out.stdout.includes('error'), 'internal error text leaked');
  assert.equal((out.stdout.match(/"schema"\s*:/g) || []).length, 1);
});

test('detached send reports a validated run id and runs wait/result return the stored answer', () => {
  const { run } = setup();
  assert.equal(run(['new', 'root', '--role', 'lead', '--backend', 'stub']).status, 0);
  const token = 'tok-d4c2e0';
  const started = run(['send', 'root', '--detach', '--output-format', 'json-v2'], `SENTINEL:${token}`);
  assert.equal(started.status, 0, started.stderr);
  const start = JSON.parse(started.stdout);
  assert.equal(start.outcome, 'unknown');
  assert.equal(start.paid_stage, 'unknown');
  assert.equal(start.safe_next_action, 'inspect_state_no_retry');
  assert.match(start.ids.run_id, /^\d+-\d+$/);
  assert.deepEqual(start.result, { run_id: start.ids.run_id, address: 'root', status: 'started' });

  const waited = run(['runs', 'wait', start.ids.run_id, '--timeout', '60', '--output-format', 'json-v2']);
  assert.equal(waited.status, 0, waited.stderr);
  const wait = JSON.parse(waited.stdout);
  assert.equal(wait.command, 'runs wait');
  assert.equal(wait.outcome, 'success');
  assert.equal(wait.exit_code, 0);
  assert.equal(wait.work_started, true);
  assert.equal(wait.paid_stage, 'backend_completed_cost_known');
  assert.deepEqual(wait.ids, { run_id: start.ids.run_id });
  assert.equal(wait.result.answer, `SENTINEL-ANSWER:${token}`);
  assert.equal(wait.result.exit, 0);
  assert.ok(!waited.stdout.includes('stub-session-PRIVATE-tok'), 'backend session id leaked');

  const result = run(['runs', 'result', start.ids.run_id, '--output-format', 'json-v2']);
  assert.equal(result.status, 0, result.stderr);
  const res = JSON.parse(result.stdout);
  assert.equal(res.command, 'runs result');
  assert.equal(res.outcome, 'success');
  assert.equal(res.result.answer, `SENTINEL-ANSWER:${token}`);
  assert.ok(!('address' in res.result), 'full schema-1 document leaked through runs result');
  assert.ok(!res.result.prompt && !res.result.dialog && !res.result.session, 'internal document fields leaked');
});

test('failed run with a saved partial answer projects only status/exit/answer, never internal fields', () => {
  const { run, agents } = setup();
  assert.equal(run(['new', 'root', '--role', 'lead', '--backend', 'stub']).status, 0);
  // Seeded terminal descriptor of a run that did paid work, saved its partial
  // answer, then failed in a post-backend step (unique markers, private
  // session id and internal error prose that must never reach the envelope).
  const runId = `${process.pid}-${Date.now() + 4242}`;
  const answer = 'SENTINEL-ANSWER:partial-tok-9e41d7';
  const runsDir = join(agents, '_meta', 'runs');
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(join(runsDir, `${runId}.json`), JSON.stringify({
    run_id: runId, address: 'root', session: 'main',
    state: 'failed', exit: 3, ended_at: new Date().toISOString(), pid: 999999,
    result: null,
    error: 'INTERNAL-ERROR-PROSE-SEED-9e41d7: post-backend step crashed',
    document: {
      schema: 1, address: 'root', answer, exit: 3, cost_usd: 0.02,
      session: 'PRIVATE-SESSION-SEED-9e41d7',
    },
    warnings: [],
  }, null, 2) + '\n');

  const waited = run(['runs', 'wait', runId, '--timeout', '5', '--output-format', 'json-v2']);
  assert.equal(waited.status, 3, waited.stderr);
  const wait = JSON.parse(waited.stdout);
  assert.equal(wait.command, 'runs wait');
  assert.equal(wait.outcome, 'failure_after_work');
  assert.equal(wait.exit_code, 3);
  assert.equal(wait.work_started, true);
  assert.equal(wait.safe_next_action, 'none');
  assert.deepEqual(wait.result, { status: 'failed', exit: 3, answer });
  assert.ok(!waited.stdout.includes('PRIVATE-SESSION-SEED-9e41d7'), 'backend session id leaked');
  assert.ok(!waited.stdout.includes('INTERNAL-ERROR-PROSE-SEED-9e41d7'), 'internal error prose leaked');

  const result = run(['runs', 'result', runId, '--output-format', 'json-v2']);
  assert.equal(result.status, 3, result.stderr);
  const res = JSON.parse(result.stdout);
  assert.equal(res.command, 'runs result');
  assert.equal(res.outcome, 'failure_after_work');
  assert.deepEqual(res.result, { status: 'failed', exit: 3, answer });
  assert.ok(!('session' in res.result) && !('error' in res.result), 'internal document fields leaked');
});

test('session list, profile export, and status project safe rows only', () => {
  const { run, runRaw, agents } = setup();
  assert.equal(run(['new', 'root', '--role', 'lead', '--backend', 'stub']).status, 0);
  assert.equal(run(['new', 'root/MiXeD.Case', '--role', 'worker', '--backend', 'stub']).status, 0);

  const listOut = run(['session', 'list', 'root', '--output-format', 'json-v2']);
  assert.equal(listOut.status, 0, listOut.stderr);
  const list = JSON.parse(listOut.stdout);
  assert.deepEqual(list.ids, { address: 'root' });
  assert.equal(list.coverage.family, 'sessions');
  assert.ok(Array.isArray(list.result.sessions) && list.result.sessions.length >= 1);
  const row = list.result.sessions.find((s) => s.agent === 'root');
  assert.equal(row.session, 'main');
  assert.equal(row.state, 'open');
  assert.equal(row.backend, 'stub');
  assert.ok(!('backend_opts' in row), 'backend_opts leaked');
  assert.ok(!row.lock || !('call' in row.lock), 'lock process/run handle leaked');

  const treeOut = run(['tree', '--output-format', 'json-v2']);
  const tree = JSON.parse(treeOut.stdout);
  assert.equal(treeOut.status, 0, treeOut.stderr);
  assert.ok(tree.result.nodes.some((n) => n.address === 'root/MiXeD.Case'), 'mixed-case address dropped');

  const exportOut = runRaw(['profile', 'export', '--agents-root', agents, '--output-format', 'json-v2']);
  assert.equal(exportOut.status, 0, exportOut.stderr);
  const exp = JSON.parse(exportOut.stdout);
  assert.equal(exp.command, 'profile export');
  assert.equal(exp.outcome, 'success');
  assert.deepEqual(exp.ids, {});
  assert.equal(exp.result.dry_run, true);
  assert.ok(exp.result.source_format === null || Number.isInteger(exp.result.source_format));
  const exported = exp.result.nodes.find((n) => n.address === 'root');
  assert.ok(exported, 'root row missing from profile export');
  assert.match(exported.status, /^(would-create|unchanged|owner-confirmation-required)$/);
  assert.ok(!('root' in exp.result), 'absolute root path leaked');
  assert.ok(exp.result.nodes.every((n) => Object.keys(n).every((k) => ['address', 'status'].includes(k))), 'raw profile fields leaked');

  const statusOut = run(['status', 'root', '--output-format', 'json-v2']);
  assert.equal(statusOut.status, 0, statusOut.stderr);
  const status = JSON.parse(statusOut.stdout);
  assert.deepEqual(status.result, { address: 'root', state: status.result.state, busy: false });
  assert.ok(typeof status.result.state === 'string');
  assert.ok(!('passport' in status.result), 'passport leaked');
  assert.ok(!('exchanges' in status.result), 'raw dialog leaked');
  assert.ok(!statusOut.stdout.includes('backend_opts'), 'private session options leaked');
});

test('ids never takes a verb operand as an address; profile subcommands carry no address id', () => {
  const { runRaw, agents } = setup();
  const bad = runRaw(['profile', 'export', '--apply', '--agents-root', join(agents, 'missing'), '--output-format', 'json-v2']);
  assert.equal(bad.status, 1);
  const badDoc = JSON.parse(bad.stdout);
  assert.equal(badDoc.outcome, 'unknown');
  assert.deepEqual(badDoc.ids, {});
  assert.equal(badDoc.safe_next_action, 'inspect_state_no_retry');

  const missing = runRaw(['profile', 'configure', 'not-an-address', '--output-format', 'json-v2']);
  assert.equal(missing.status, 1);
  assert.deepEqual(JSON.parse(missing.stdout).ids, {});
});
