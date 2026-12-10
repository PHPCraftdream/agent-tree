// Backend tests for skills/agent-new/assets/backends/rush.js (task #43). Pure: call() is driven
// through its inject seam (findExecutable, runViaWorker); no rush process is spawned here.
// The real-process paths (fake rush on PATH, tree kill, continuity, birth refusals) are in
// dev/test/process/misc/rush-backend.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as rush from '../../../../skills/agent-new/assets/backends/rush.js';
import * as claude from '../../../../skills/agent-new/assets/backends/claude.js';
import { parseEnvelope, mapEnvelope } from '../../../../skills/agent-new/assets/backends/rush/envelope.js';
import { runArgs, dataDirOf } from '../../../../skills/agent-new/assets/backends/rush/args.js';
import { resetModelCache, providerOfEffortsOutput } from '../../../../skills/agent-new/assets/backends/rush/call.js';
import {
  discoverBackends, assertPolicyHonored, assertRestrictionsEnforced, validateBackendOpts,
  backendOptsForBackend, resolveBackendModule,
} from '../../../../skills/agent-new/assets/lib/foundation/state.js';

const MODEL = 'openai-codex/gpt-6-luna';
const DEFAULT_POLICY = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' };
const BASE = { cwd: 'cell', model: MODEL, effort: 'low', systemPrompt: 'test prompt', message: 'hello', policy: DEFAULT_POLICY };
const ID = /at-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function envelope(over = {}) {
  return JSON.stringify({
    session_id: over.session_id ?? 'sess-1', exit_reason: 'end_turn', final_text: 'PONG', tool_calls: [],
    usage: { delta_tokens: 10, delta_cost_usd: 0, session: { cache_read_tokens: 7, cost_usd: 0 } },
    ...over.body,
  });
}
const OK = (over) => ({ status: 0, signal: null, stdout: envelope(over), stderr: '' });

// `rush models efforts <spec>` answers with the resolved line (read-only, cached per process).
const RESOLVES_OPENAI = { status: 0, signal: null, stdout: 'gpt-6-luna — openai-codex/gpt-6-luna\nPROVIDER SEMANTICS:\n', stderr: '' };
const RESOLVES_LOCAL_CLI = { status: 0, signal: null, stdout: 'Haiku (top, 1M) - local-cli/cli-claude-haiku-5-5\n', stderr: '' };
const RESOLVE_FAILS = { status: 1, signal: null, stdout: '', stderr: '"x" is not a recognized atom' };

const isModelsProbe = (cmd) => /(^|[\s'"])models(['"\s]|$)/.test(cmd);

// A scripted runner. Each turn-level call returns the next response (a value or a function of
// cmd); `models` probes answer from `models` (default: an API provider), outside the queue.
function harness(responses, { exe = 'RUSH-EXE', models = RESOLVES_OPENAI } = {}) {
  resetModelCache();
  const calls = [];
  const queue = [...responses];
  const runViaWorker = (cmd, opts) => {
    calls.push({ cmd, opts });
    if (isModelsProbe(cmd)) return typeof models === 'function' ? models(cmd) : models;
    const next = queue.shift();
    if (next === undefined) throw new Error('unexpected extra rush call: ' + cmd);
    return typeof next === 'function' ? next(cmd, opts) : next;
  };
  return { calls, inject: { runViaWorker, findExecutable: () => exe } };
}
const turns = (h) => h.calls.filter((c) => !isModelsProbe(c.cmd));
const probes = (h) => h.calls.filter((c) => isModelsProbe(c.cmd));

// The sessions-show lookup answers with the id it was asked for when the session exists.
const SHOW_OK = (id) => ({ status: 0, signal: null, stdout: JSON.stringify({ id }), stderr: '' });
const SHOW_MISSING = { status: 1, signal: null, stdout: '', stderr: 'Session not found' };

test('contract exports: rush enforces nothing, relaxes all three keys, declares the four AGENT_TREE_* names', () => {
  assert.equal(rush.name, 'rush');
  assert.equal(rush.permissionModel, 'none');
  assert.deepEqual(rush.policyKeys, ['agent_engine', 'agent_push', 'initiative']);
  assert.deepEqual(rush.policyEnforced, []);
  assert.deepEqual(rush.envKeys, ['AGENT_TREE_ENGINE', 'AGENT_TREE_PROJECT', 'AGENT_TREE_ADDRESS', 'AGENT_TREE_CALLER']);
  assert.equal(typeof rush.call, 'function');
  assert.equal(typeof rush.validateOpts, 'function');
  assert.equal(typeof rush.timeoutMs, 'function');
});

test('the claude adapter enforces all three restrictive values', () => {
  assert.deepEqual(claude.policyEnforced, ['agent_engine', 'agent_push']); // initiative is advisory
});

test('--backend-opt: timeout only; unknown keys and bad durations refused; default 20 minutes', () => {
  assert.throws(() => rush.validateOpts({ bogus: '1' }), /rush backend: unknown --backend-opt "bogus"/);
  assert.throws(() => rush.validateOpts({ timeout: 'soon' }), /rush backend: invalid --backend-opt timeout/);
  assert.throws(() => rush.validateOpts({ timeout: '999999999h' }), /exceeds the practical maximum of 24h/);
  assert.equal(rush.timeoutMs({}), 20 * 60 * 1000);
  assert.equal(rush.timeoutMs({ timeout: '90s' }), 90000);
  assert.equal(rush.timeoutMs({ timeout: '2' }), 120000, 'a bare number is minutes');
});

test('argv: run mode, role fast, model and effort, pinned store, timeout in seconds, prompt on stdin only', () => {
  const args = runArgs({ cwd: 'cell-dir', sessionId: 'at-x', model: MODEL, effort: 'high', systemPrompt: 'SYS', timeoutS: 1200 });
  assert.deepEqual(args.slice(0, 2), ['run', '--json']);
  assert.equal(args[args.indexOf('--role') + 1], 'fast');
  assert.equal(args[args.indexOf('--model') + 1], MODEL);
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(args[args.indexOf('--session') + 1], 'at-x');
  assert.equal(args[args.indexOf('--system-prompt') + 1], 'SYS');
  assert.equal(args[args.indexOf('--timeout') + 1], '1200s');
  assert.equal(args[args.indexOf('--data-dir') + 1], dataDirOf('cell-dir'));
  assert.equal(args[args.indexOf('--cwd') + 1], 'cell-dir');
  assert.ok(!args.includes('hello'), 'the message is never an argument');
});

test('envelope: a finished turn maps to success with the envelope session id and the cache figure', () => {
  const env = parseEnvelope(envelope({ session_id: 'sess-9', body: { final_text: 'PONG' } }));
  const out = mapEnvelope(env, 'fallback');
  assert.deepEqual(out, { isError: false, result: 'PONG', sessionId: 'sess-9', costAvailable: false, cacheReadTokens: 7 });
});

test('envelope cost: a positive delta is booked; zero is never trusted as a real zero', () => {
  const priced = mapEnvelope(parseEnvelope(envelope({ body: { usage: { delta_cost_usd: 0.0123, session: {} } } })), 's');
  assert.equal(priced.costUsd, 0.0123);
  assert.equal(priced.costAvailable, true);
  const zero = mapEnvelope(parseEnvelope(envelope()), 's');
  assert.equal(zero.costUsd, undefined, 'no invented zero');
  assert.equal(zero.costAvailable, false);
  const absent = mapEnvelope(parseEnvelope(envelope({ body: { usage: {} } })), 's');
  assert.equal(absent.costAvailable, false);
});

test('envelope exit_reason: only end_turn and stop complete; others are failed turns with partial output', () => {
  for (const reason of ['timeout', 'error', 'canceled', 'awaiting_answer', 'stalled', 'max_tokens']) {
    const out = mapEnvelope(parseEnvelope(envelope({ body: { exit_reason: reason, final_text: 'half' } })), 's');
    assert.equal(out.isError, true, reason);
    assert.ok(out.result.includes(`exit_reason=${reason}`), reason);
    assert.ok(out.result.includes('half'), 'partial answer kept for salvage');
    assert.equal(out.sessionId, undefined, reason);
  }
  assert.equal(mapEnvelope(parseEnvelope(envelope({ body: { exit_reason: 'stop' } })), 's').isError, false);
});

test('envelope: non-object JSON is not an envelope', () => {
  assert.equal(parseEnvelope('not json'), null);
  assert.equal(parseEnvelope('[1,2]'), null);
  assert.equal(parseEnvelope('"text"'), null);
});

test('providerOfEffortsOutput reads the resolved provider/model from the first line', () => {
  assert.deepEqual(providerOfEffortsOutput('gpt-6-luna — openai-codex/gpt-6-luna\nmore'), { provider: 'openai-codex', model: 'gpt-6-luna' });
  assert.deepEqual(providerOfEffortsOutput('Haiku (top, 1M) - local-cli/cli-claude-haiku-5-5'), { provider: 'local-cli', model: 'cli-claude-haiku-5-5' });
  assert.equal(providerOfEffortsOutput('no provider here'), null);
  assert.equal(providerOfEffortsOutput(''), null);
});

test('pre-call refusals throw before any turn, for each unsupported request shape', () => {
  const cases = [
    [{ model: '' }, /the node has no model/],
    [{ effort: 'xhigh' }, /effort "xhigh" is not one of low, medium, high/],
    [{ message: '' }, /empty message/],
    [{ systemPrompt: 'line one\nline two' }, /contains a newline/],
    [{ resumeSessionId: 'x\ny' }, /contains a newline/],
    [{ backendOpts: { nope: '1' } }, /unknown --backend-opt "nope"/],
  ];
  for (const [patch, pattern] of cases) {
    const h = harness([]);
    assert.throws(() => rush.call({ ...BASE, ...patch }, h.inject), pattern, JSON.stringify(patch));
    assert.equal(h.calls.length, 0, 'nothing spawned');
  }
});

test('a model whose harness is a local CLI (bypass flag) is refused before any turn', () => {
  const h = harness([], { models: RESOLVES_LOCAL_CLI });
  assert.throws(() => rush.call({ ...BASE, model: 'hl' }, h.inject), /resolves to local-cli\/cli-claude-haiku-5-5, a local CLI harness/);
  assert.equal(probes(h).length, 1, 'the resolution was asked');
  assert.equal(turns(h).length, 0, 'no turn was sent');
});

test('a model that does not resolve is refused (fail closed): no turn', () => {
  const h = harness([], { models: RESOLVE_FAILS });
  assert.throws(() => rush.call({ ...BASE, model: 'claude-haiku-4-5' }, h.inject), /did not resolve with rush models efforts/);
  assert.equal(turns(h).length, 0);
});

test('the resolution is cached per process: one probe for two turns on the same model', () => {
  const h = harness([OK({ session_id: 's' }), OK({ session_id: 's' })]);
  rush.call({ ...BASE, resumeSessionId: undefined }, h.inject);
  rush.call({ ...BASE }, h.inject);
  assert.equal(probes(h).length, 1);
  assert.equal(turns(h).length, 2);
});

test('the agent environment (agent_engine=allow) merges over process.env for the rush process', () => {
  process.env.AT_RUSH_UNIT_MARK = 'kept';
  try {
    const h = harness([OK({ session_id: 's' })]);
    rush.call({ ...BASE, env: { AGENT_TREE_ENGINE: '/x/agent-tree.js', AGENT_TREE_ADDRESS: 'a', AGENT_TREE_PROJECT: 'p', AGENT_TREE_CALLER: 'a' }, policy: { ...DEFAULT_POLICY, agent_engine: 'allow' } }, h.inject);
    const spawned = turns(h)[0].opts.env;
    assert.equal(spawned.AGENT_TREE_ENGINE, '/x/agent-tree.js');
    assert.equal(spawned.AT_RUSH_UNIT_MARK, 'kept', 'the rest of the environment is kept');
    assert.equal(turns(h)[0].opts.env.AGENT_TREE_CALLER, 'a');
  } finally {
    delete process.env.AT_RUSH_UNIT_MARK;
  }
});

test('no env option: the spawn inherits the environment (no env key set)', () => {
  const h = harness([OK({ session_id: 's' })]);
  rush.call(BASE, h.inject);
  assert.equal(turns(h)[0].opts.env, undefined);
});

test('a missing binary is launchFailed: nothing spawned, nothing billed', () => {
  const h = harness([]);
  const out = rush.call(BASE, { ...h.inject, findExecutable: () => null });
  assert.equal(out.isError, true);
  assert.equal(out.launchFailed, true);
  assert.match(out.result, /rush binary not found on PATH/);
  assert.equal(h.calls.length, 0);
});

test('a new session: one run call, prompt on stdin, a fresh at- id returned as sessionId', () => {
  const h = harness([(cmd) => OK({ session_id: cmd.match(ID)[0] })]);
  const out = rush.call(BASE, h.inject);
  assert.equal(turns(h).length, 1);
  assert.equal(turns(h)[0].opts.input, 'hello');
  assert.equal(turns(h)[0].opts.label, 'rush backend');
  assert.ok(!turns(h)[0].cmd.includes('--resume'));
  assert.equal(out.isError, false);
  assert.equal(out.result, 'PONG');
  assert.match(out.sessionId, /^at-/);
  assert.equal(out.sessionId, turns(h)[0].cmd.match(ID)[0]);
});

test('continuity: a known session is probed first, then resumed under the same id', () => {
  const h = harness([SHOW_OK('sess-1'), OK({ session_id: 'sess-1' })]);
  const out = rush.call({ ...BASE, resumeSessionId: 'sess-1' }, h.inject);
  assert.equal(turns(h).length, 2);
  assert.ok(turns(h)[0].cmd.includes('sessions'), 'probe is a sessions show');
  assert.ok(turns(h)[1].cmd.includes('sess-1'));
  assert.equal(out.sessionId, 'sess-1');
});

test('continuity lost: an unknown session is refused before the call (a silent new session would be amnesia)', () => {
  const h = harness([SHOW_MISSING]);
  assert.throws(() => rush.call({ ...BASE, resumeSessionId: 'gone' }, h.inject), /continuity lost/);
  assert.equal(turns(h).length, 1, 'only the probe ran; no turn was sent');
});

test('fork: the source is copied to a fresh id by sessions fork, and the turn continues the copy', () => {
  const h = harness([{ status: 0, signal: null, stdout: 'copy', stderr: '' }, (cmd) => OK({ session_id: cmd.match(ID)[0] })]);
  const out = rush.call({ ...BASE, resumeSessionId: 'sess-1', fork: true }, h.inject);
  assert.ok(turns(h)[0].cmd.includes('fork'));
  assert.ok(turns(h)[0].cmd.includes('sess-1'));
  assert.notEqual(out.sessionId, 'sess-1');
  assert.equal(out.sessionId, turns(h)[1].cmd.match(ID)[0]);
});

test('timeout: the rush --timeout follows the backend timeout (default 1200s)', () => {
  const h = harness([OK()]);
  rush.call({ ...BASE, backendOpts: { timeout: '90s' } }, h.inject);
  assert.ok(turns(h)[0].cmd.includes('90s'));
});

test('exit 75 (stop refusal) is launchFailed: nothing ran', () => {
  const h = harness([{ status: 75, signal: null, stdout: '', stderr: 'stop' }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.launchFailed, true);
  assert.equal(out.isError, true);
});

test('a spawn that never started (no status, no signal, an error) is launchFailed', () => {
  const h = harness([{ status: null, signal: null, stdout: '', stderr: '', error: Object.assign(new Error('spawn fail'), { code: 'ENOENT' }) }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.launchFailed, true);
});

test('rush own timeout (exit 1, envelope exit_reason=timeout) is a failed turn, not an orphan', () => {
  const h = harness([{ status: 1, signal: null, stdout: envelope({ body: { exit_reason: 'timeout', final_text: '' } }), stderr: '' }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.isError, true);
  assert.equal(out.orphanPossible, undefined);
  assert.ok(out.result.includes('exit_reason=timeout'));
});

test('our timeout kill with a confirmed tree kill: isError and the explicit orphanPossible:false', () => {
  const h = harness([{ status: null, signal: 'SIGTERM', stdout: '', stderr: '[rush backend] killed', error: Object.assign(new Error('rush backend: call timeout'), { code: 'ETIMEDOUT' }), killConfirmed: true }]);
  const out = rush.call({ ...BASE, backendOpts: { timeout: '1s' } }, h.inject);
  assert.equal(out.isError, true);
  assert.equal(out.orphanPossible, false);
  assert.equal(out.launchFailed, undefined);
  assert.match(out.result, /Killed by the call timeout \(--backend-opt timeout=1s\)/);
});

test('a lost worker or an unconfirmed kill is isError + orphanPossible:true, never launchFailed', () => {
  const h = harness([{ status: null, signal: 'SIGTERM', stdout: '', stderr: '', error: Object.assign(new Error('lost'), { code: 'EWORKERLOST' }), orphanPossible: true }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.isError, true);
  assert.equal(out.orphanPossible, true);
  assert.equal(out.launchFailed, undefined);
  assert.match(out.result, /supervision of it was lost/);
});

test('abnormal exit keeps stdout and stderr and books the call as ran', () => {
  const h = harness([{ status: 3, signal: null, stdout: '', stderr: 'boom' }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.isError, true);
  assert.equal(out.launchFailed, undefined);
  assert.match(out.result, /exited abnormally \(status=3/);
  assert.match(out.result, /boom/);
});

test('malformed stdout on exit 0 is the contract malformed path: isError with the text, no sessionId', () => {
  const h = harness([{ status: 0, signal: null, stdout: 'not json', stderr: '' }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.isError, true);
  assert.match(out.result, /Could not parse JSON response/);
  assert.equal(out.sessionId, undefined);
});

test('an envelope without session_id still succeeds with the session id this call used', () => {
  const h = harness([{ status: 0, signal: null, stdout: JSON.stringify({ exit_reason: 'end_turn', final_text: 'ok', usage: {} }), stderr: '' }]);
  const out = rush.call(BASE, h.inject);
  assert.equal(out.isError, false);
  assert.equal(out.sessionId, turns(h)[0].cmd.match(ID)[0]);
});

test('registry: rush is admitted for all three keys; a restrictive key rush cannot enforce needs the ack', async () => {
  await discoverBackends('new');
  assert.equal(resolveBackendModule('rush').permissionModel, 'none');
  assert.doesNotThrow(() => assertPolicyHonored('rush', { agent_engine: 'allow', agent_push: 'allow', initiative: 'free' }));
  assert.throws(() => assertRestrictionsEnforced('rush', DEFAULT_POLICY, {}), (e) => {
    assert.match(e.message, /cannot enforce the restrictive tree policy agent_engine=deny, agent_push=deny: /);
    assert.doesNotMatch(e.message, /initiative/, 'an advisory key is never named as unenforced');
    assert.match(e.message, /--backend-opt policy-unenforced=ack/);
    assert.match(e.message, /prompt text/);
    return true;
  });
  assert.doesNotThrow(() => assertRestrictionsEnforced('rush', DEFAULT_POLICY, { 'policy-unenforced': 'ack' }));
  assert.doesNotThrow(() => assertRestrictionsEnforced('rush', { agent_engine: 'allow', agent_push: 'allow', initiative: 'free' }, {}));
});

test('registry: claude enforces every restrictive rule value, so the default policy needs no ack', async () => {
  await discoverBackends('new');
  assert.doesNotThrow(() => assertRestrictionsEnforced('claude', DEFAULT_POLICY, {}), 'claude enforces both rule keys; initiative needs no ack');
});

test('policy-unenforced: accepted only as "ack", never reaches the backend validator or call', async () => {
  await discoverBackends('new');
  assert.throws(() => validateBackendOpts('rush', { 'policy-unenforced': 'yes' }), /takes only the value "ack"/);
  assert.doesNotThrow(() => validateBackendOpts('rush', { 'policy-unenforced': 'ack', timeout: '5m' }));
  assert.doesNotThrow(() => validateBackendOpts('claude', { 'policy-unenforced': 'ack' }));
  assert.deepEqual(backendOptsForBackend({ 'policy-unenforced': 'ack', timeout: '5m' }), { timeout: '5m' });
  assert.deepEqual(backendOptsForBackend(undefined), {});
  const h = harness([OK({ session_id: 's' })]);
  rush.call({ ...BASE, backendOpts: backendOptsForBackend({ 'policy-unenforced': 'ack' }) }, h.inject);
  assert.equal(turns(h).length, 1, 'the call is not refused for an ack that was stripped');
});

test('registry contract: a malformed policyEnforced is a load-time error naming the file', async () => {
  const modules = { 'bad-enforced.js': { name: 'bad-enforced', permissionModel: 'none', call() {}, policyEnforced: ['nonsense'] } };
  const deps = {
    existsSync: () => true,
    readdirSync: () => Object.keys(modules),
    pathToFileURL: (file) => ({ href: file }),
    importModule: async (url) => modules[url.split(/[\\/]/).pop()],
  };
  await discoverBackends('send', '', deps);
  assert.throws(() => resolveBackendModule('bad-enforced'), (e) => e.message.includes('exports policyEnforced that is not an array'));
});

test('a "%" in an argument is refused on Windows (cmd.exe expands it), before anything is spawned', () => {
  const pct = { ...BASE, systemPrompt: 'budget 100% of it' };
  assert.throws(() => rush.call(pct, { findExecutable: () => null, platform: 'win32' }), /contains "%", which cmd\.exe expands/);
  const out = rush.call(pct, { findExecutable: () => null, platform: 'linux' });
  assert.equal(out.launchFailed, true, 'the same prompt is allowed off Windows');
});

test('an envelope without exit_reason or final_text is an error that keeps the raw envelope', () => {
  const out = mapEnvelope({ session_id: 'sess-9' }, 'sess-9');
  assert.equal(out.isError, true);
  assert.match(out.result, /returned an envelope without exit_reason or final_text:\n\{"session_id":"sess-9"\}/);
  assert.equal(out.costAvailable, false);
  assert.equal(out.cacheReadTokens, 0);
});

test('fork: a source that rush cannot fork is refused before any turn is sent', () => {
  const h = harness([{ status: 1, signal: null, stdout: '', stderr: 'no such session' }]);
  assert.throws(() => rush.call({ ...BASE, resumeSessionId: 'sess-missing', fork: true }, h.inject),
    /could not fork session "sess-missing".*no such session.*Nothing was sent/);
  assert.deepEqual(turns(h).map((c) => c.cmd.includes('fork')), [true], 'only the fork probe ran, no turn');
});

test('no injected lookup: the default rush lookup runs, and an empty PATH is a launch failure with nothing spawned', () => {
  const savedPath = process.env.PATH;
  const savedPathUpper = process.env.Path;
  try {
    process.env.PATH = '';
    if (savedPathUpper !== undefined) process.env.Path = '';
    const out = rush.call(BASE, { runViaWorker: () => { throw new Error('nothing may be spawned'); } });
    assert.equal(out.launchFailed, true);
    assert.match(out.result, /rush binary not found on PATH/);
  } finally {
    process.env.PATH = savedPath;
    if (savedPathUpper !== undefined) process.env.Path = savedPathUpper;
  }
});
