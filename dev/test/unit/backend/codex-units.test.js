// Backend tests for skills/agent-new/assets/backends/codex.js (task #44). Pure: call() is driven
// through its inject seam (findExecutable, runViaWorker) and the engine's registry checks are
// called directly; no codex process is spawned here. The fake-codex process paths (argv on a real
// spawn, resume, fork, tree kill, birth) are in dev/test/process/codex/codex-backend.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as codex from '../../../../skills/agent-new/assets/backends/codex.js';
import { execArgs, resumeArgs, CODEX_EFFORTS } from '../../../../skills/agent-new/assets/backends/codex/args.js';
import { mapStream, parseEvents, turnStarted } from '../../../../skills/agent-new/assets/backends/codex/envelope.js';
import {
  discoverBackends, assertPolicyHonored, assertRestrictionsEnforced, validateBackendOpts, resolveBackendModule,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';

const MODEL = 'gpt-6-luna';
const DEFAULT_POLICY = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' };
const BASE = { cwd: 'cell', model: MODEL, effort: 'low', systemPrompt: 'test prompt', message: 'hello', policy: DEFAULT_POLICY };
const line = (ev) => JSON.stringify(ev);
const OK_STREAM = [
  line({ type: 'thread.started', thread_id: 'T-1' }),
  line({ type: 'turn.started' }),
  line({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'PONG' } }),
  line({ type: 'turn.completed', usage: { input_tokens: 9, cached_input_tokens: 4, output_tokens: 1 } }),
].join('\n');

// A scripted runner: the response (or a function of the spawn) answers the one spawn the adapter makes.
function harness(response, { exe = 'CODEX-EXE' } = {}) {
  const calls = [];
  const runViaWorker = (cmd, opts) => {
    calls.push({ cmd, opts });
    return typeof response === 'function' ? response(cmd, opts) : response;
  };
  return { calls, inject: { runViaWorker, findExecutable: () => exe } };
}

test('contract exports: sandbox model, two relaxable keys, nothing enforced, no environment', () => {
  assert.equal(codex.name, 'codex');
  assert.equal(codex.permissionModel, 'sandbox');
  assert.deepEqual(codex.policyKeys, ['agent_push', 'initiative']);
  assert.deepEqual(codex.policyEnforced, []);
  assert.equal(codex.envKeys, undefined, 'no AGENT_TREE_* variable is declared: no live evidence');
  assert.equal(typeof codex.call, 'function');
});

test('the registry loads codex from backends/, and its checks match the export', async () => {
  await discoverBackends('new');
  const mod = resolveBackendModule('codex');
  assert.equal(mod.permissionModel, 'sandbox');
  assert.doesNotThrow(() => assertPolicyHonored('codex', { agent_engine: 'deny', agent_push: 'allow', initiative: 'free' }));
  assert.throws(() => assertPolicyHonored('codex', { ...DEFAULT_POLICY, agent_engine: 'allow' }), /does not honor tree policy agent_engine=allow/);
});

test('every restrictive default needs the operator ack (nothing enforced); the ack is accepted', () => {
  assert.throws(() => assertRestrictionsEnforced('codex', DEFAULT_POLICY, {}), (e) => {
    assert.match(e.message, /agent_engine=deny, agent_push=deny: /);
    assert.doesNotMatch(e.message, /initiative/, 'an advisory key is never named as unenforced');
    assert.match(e.message, /--backend-opt policy-unenforced=ack/);
    return true;
  });
  assert.doesNotThrow(() => assertRestrictionsEnforced('codex', DEFAULT_POLICY, { 'policy-unenforced': 'ack' }));
});

test('backend options: timeout only; the ack is engine-level and only the value "ack"', () => {
  assert.throws(() => validateBackendOpts('codex', { 'policy-unenforced': 'yes' }), /takes only the value "ack"/);
  assert.doesNotThrow(() => validateBackendOpts('codex', { 'policy-unenforced': 'ack', timeout: '5m' }));
  assert.throws(() => validateBackendOpts('codex', { model: 'x' }), /unknown --backend-opt "model"/);
  assert.throws(() => codex.validateOpts({ timeout: 'soon' }), /invalid --backend-opt timeout/);
  assert.equal(codex.timeoutMs({ timeout: '90s' }), 90000);
  assert.equal(codex.timeoutMs({}), 20 * 60 * 1000);
});

test('exec argv: json events, skip-git check, sandbox, effort, prompt as TOML, cwd, and the message only on stdin', () => {
  const args = execArgs({ cwd: '/cell', model: MODEL, effort: 'low', systemPrompt: 'say "hi" — now', networkAccess: false });
  assert.deepEqual(args.slice(0, 5), ['exec', '--json', '--skip-git-repo-check', '-m', MODEL]);
  assert.ok(args.includes('sandbox_mode="workspace-write"'));
  assert.ok(args.includes('sandbox_workspace_write.network_access=false'));
  assert.ok(args.includes('model_reasoning_effort="low"'));
  assert.ok(args.includes('developer_instructions=say "hi" — now'), 'the prompt goes raw: codex takes a non-TOML value literally');
  assert.deepEqual(args.slice(-3), ['-C', '/cell', '-'], 'the message is read from stdin (`-`)');
  assert.ok(!args.some((a) => a.includes('hello')), 'no message text in argv');
});

test('agent_push=allow turns the sandbox network on; the default keeps it off', () => {
  assert.ok(execArgs({ cwd: 'c', model: MODEL, effort: 'low', systemPrompt: 's', networkAccess: true })
    .includes('sandbox_workspace_write.network_access=true'));
});

test('resume and fork argv: the session id sits before the stdin marker; fork is a different subcommand', () => {
  const resume = resumeArgs({ model: MODEL, effort: 'low', systemPrompt: 's', networkAccess: false, sessionId: 'S-1', fork: false });
  assert.deepEqual(resume.slice(0, 2), ['exec', 'resume']);
  assert.deepEqual(resume.slice(-2), ['S-1', '-']);
  const fork = resumeArgs({ model: MODEL, effort: 'low', systemPrompt: 's', networkAccess: false, sessionId: 'S-1', fork: true });
  assert.deepEqual(fork.slice(0, 2), ['exec', 'fork']);
});

test('refusals before anything is spawned: no model, unknown effort, empty message, newline, percent', () => {
  const h = harness('never');
  assert.throws(() => codex.call({ ...BASE, model: '' }, h.inject), /the node has no model/);
  assert.throws(() => codex.call({ ...BASE, effort: 'minimal' }, h.inject), /effort "minimal" is not one of/);
  assert.throws(() => codex.call({ ...BASE, message: '' }, h.inject), /empty message/);
  assert.throws(() => codex.call({ ...BASE, systemPrompt: 'a\nb' }, h.inject), /contains a newline/);
  assert.throws(() => codex.call({ ...BASE, systemPrompt: '"quoted" first' }, h.inject), /must start with a bare word/);
  // The Windows-only refusals run through the injected platform, so every host covers them.
  const win = { ...h.inject, platform: 'win32' };
  assert.throws(() => codex.call({ ...BASE, systemPrompt: 'You are 100% sure' }, win), /contains "%"/);
  assert.throws(() => codex.call({ ...BASE, systemPrompt: 'odd "quote here' }, win), /unbalanced double quote/);
  assert.throws(() => codex.call({ ...BASE, model: 'm%1' }, win), /contains "%"/);
  assert.equal(h.calls.length, 0, 'nothing was spawned');
  assert.ok(CODEX_EFFORTS.includes('low'));
});

test('a missing codex binary is launchFailed, with the cost known to be nothing', () => {
  const h = harness('never');
  const out = codex.call(BASE, { ...h.inject, findExecutable: () => null });
  assert.equal(out.launchFailed, true);
  assert.equal(out.isError, true);
  assert.equal(out.costAvailable, false);
  assert.equal(h.calls.length, 0);
});

test('the supervised call receives the resolved exe, the message on stdin and the timeout', () => {
  const h = harness({ status: 0, signal: null, stdout: OK_STREAM, stderr: '' }, { exe: '/npm/codex.cmd' });
  const out = codex.call({ ...BASE, backendOpts: { timeout: '3m' } }, { ...h.inject, platform: 'win32' });
  assert.equal(out.isError, false);
  const spawned = h.calls[0];
  assert.ok(spawned.cmd.startsWith('"/npm/codex.cmd"'), spawned.cmd);
  assert.equal(spawned.opts.input, 'hello');
  assert.equal(spawned.opts.timeout, 180000);
  assert.equal(spawned.opts.cwd, 'cell');
  assert.equal(spawned.opts.env, undefined, 'no env option under the default policy');
});

test('agent_push=allow reaches the argv of the spawn; the default does not', () => {
  const on = harness({ status: 0, signal: null, stdout: OK_STREAM, stderr: '' });
  codex.call({ ...BASE, policy: { ...DEFAULT_POLICY, agent_push: 'allow' } }, on.inject);
  assert.ok(on.calls[0].cmd.includes('network_access=true'));
  const off = harness({ status: 0, signal: null, stdout: OK_STREAM, stderr: '' });
  codex.call(BASE, off.inject);
  assert.ok(off.calls[0].cmd.includes('network_access=false'));
});

test('a successful stream: the answer, the thread id as session, cost not trusted, cache read kept', () => {
  const out = mapStream(OK_STREAM, 'fallback');
  assert.deepEqual(out, { isError: false, result: 'PONG', sessionId: 'T-1', costAvailable: false, cacheReadTokens: 4 });
});

test('the last agent message wins; a missing thread id falls back to the resumed session id', () => {
  const two = [
    line({ type: 'item.completed', item: { type: 'agent_message', text: 'first' } }),
    line({ type: 'item.completed', item: { type: 'agent_message', text: 'final' } }),
    line({ type: 'turn.completed', usage: {} }),
  ].join('\n');
  const out = mapStream(two, 'S-9');
  assert.equal(out.result, 'final');
  assert.equal(out.sessionId, 'S-9');
});

test('malformed or incomplete streams are failed turns, never a success: no usage, no answer, junk', () => {
  const noUsage = [line({ type: 'thread.started', thread_id: 'T' }), line({ type: 'item.completed', item: { type: 'agent_message', text: 'x' } })].join('\n');
  for (const stdout of [noUsage, 'not json at all', '', '[1,2]']) {
    const out = mapStream(stdout, 'S');
    assert.equal(out.isError, true, JSON.stringify(stdout));
    assert.equal(out.sessionId, undefined);
    assert.equal(out.costAvailable, false);
  }
  assert.equal(parseEvents('junk\n{"type":"x"}\n').malformed, 1);
});

test('a failed turn (turn.failed) is an isError with the message and no cost claim', () => {
  const failed = [line({ type: 'thread.started', thread_id: 'T' }), line({ type: 'turn.started' }),
    line({ type: 'turn.failed', error: { message: 'model_not_found' } })].join('\n');
  const out = mapStream(failed, 'S');
  assert.equal(out.isError, true);
  assert.match(out.result, /model_not_found/);
  assert.equal(out.costAvailable, false);
});

test('turnStarted tells a refusal before any model turn from one that began', () => {
  assert.equal(turnStarted(OK_STREAM), true);
  assert.equal(turnStarted(line({ type: 'thread.started', thread_id: 'T' })), false);
});

test('a spawn that never started is launchFailed; the cost is not invented', () => {
  const h = harness({ status: null, signal: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: 'spawn' } });
  const out = codex.call(BASE, h.inject);
  assert.equal(out.launchFailed, true);
  assert.equal(out.costAvailable, false);
});

test('exit before any turn (an unknown resume id): nothing billed, a known zero, not launchFailed', () => {
  const h = harness({ status: 1, signal: null, stdout: '', stderr: 'Error: no rollout found for thread id X' });
  const out = codex.call({ ...BASE, resumeSessionId: 'X' }, h.inject);
  assert.equal(out.isError, true);
  assert.equal(out.launchFailed, undefined);
  assert.equal(out.costUsd, 0);
  assert.equal(out.costAvailable, true);
  assert.match(out.result, /before any turn started/);
});

test('an abnormal exit after a turn began ran: isError, cost unknown, not launchFailed', () => {
  const started = line({ type: 'turn.started' });
  const h = harness({ status: 3, signal: null, stdout: started, stderr: 'boom' });
  const out = codex.call(BASE, h.inject);
  assert.equal(out.isError, true);
  assert.equal(out.launchFailed, undefined);
  assert.equal(out.costAvailable, false);
  assert.match(out.result, /exited abnormally \(status=3/);
});

test('a timeout kill: the confirmed kill is the explicit orphanPossible:false; unconfirmed stays orphanPossible', () => {
  const killed = (confirmed) => ({
    status: null, signal: 'SIGTERM', stdout: '', stderr: 'tree killed',
    error: Object.assign(new Error('codex backend: call timeout'), { code: 'ETIMEDOUT' }),
    killConfirmed: confirmed,
    ...(confirmed ? {} : { orphanPossible: true }),
  });
  const confirmedOut = codex.call({ ...BASE, backendOpts: { timeout: '3s' } }, harness(killed(true)).inject);
  assert.equal(confirmedOut.isError, true);
  assert.equal(confirmedOut.orphanPossible, false);
  assert.match(confirmedOut.result, /Killed by the call timeout \(--backend-opt timeout=3s\)/);
  assert.equal(confirmedOut.launchFailed, undefined);
  const lost = codex.call(BASE, harness(killed(false)).inject);
  assert.equal(lost.orphanPossible, true);
});

test('a worker that lost supervision is returned as orphanPossible, never thrown', () => {
  const out = codex.call(BASE, harness({ status: null, signal: 'SIGTERM', stdout: '', stderr: 'lost', error: { code: 'EWORKERLOST', message: 'lost' }, orphanPossible: true }).inject);
  assert.equal(out.isError, true);
  assert.equal(out.orphanPossible, true);
  assert.equal(out.launchFailed, undefined);
});

test('the cost is only a number where the stream proves it: a turn that began is unknown, no turn is a known zero', () => {
  const ran = codex.call(BASE, harness({ status: 3, signal: null, stdout: line({ type: 'turn.started' }), stderr: '' }).inject);
  assert.equal(ran.costAvailable, false);
  assert.equal(ran.costUsd, undefined);
  const notRan = codex.call(BASE, harness({ status: 3, signal: null, stdout: '', stderr: '' }).inject);
  assert.equal(notRan.costAvailable, true);
  assert.equal(notRan.costUsd, 0, 'no turn.started: no model call, nothing billed');
  const ok = codex.call(BASE, harness({ status: 0, signal: null, stdout: OK_STREAM, stderr: '' }).inject);
  assert.equal(ok.costAvailable, false, 'codex reports tokens, not a price');
  assert.equal(ok.costUsd, undefined);
});
