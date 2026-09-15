import test from 'node:test';
import assert from 'node:assert/strict';
import * as claude from '../../../../skills/agent-new/assets/backends/claude.js';

const base = {
  cwd: 'cell', addDir: 'project', agentsRootAbs: 'project/.agents',
  model: 'test-model', effort: 'low', systemPrompt: 'test prompt', message: 'hello',
};

test('Claude backend validates options and parses durations', () => {
  claude.validateOpts({ timeout: '2s' });
  assert.equal(claude.timeoutMs({ timeout: '2s' }), 2000);
  assert.equal(claude.timeoutMs({ timeout: 3 }), 180000);
  assert.equal(claude.timeoutMs(), 1200000);
  assert.throws(() => claude.validateOpts({ typo: 'x' }), /unknown --backend-opt/);
  assert.throws(() => claude.timeoutMs({ timeout: '0s' }), /greater than zero/);
  assert.throws(() => claude.timeoutMs({ timeout: 'bad' }), /invalid --backend-opt/);
  assert.throws(() => claude.setSpawnSyncForTests(null), /spawn seam/);
});

test('successful call maps response, usage, and resume/fork arguments', () => {
  const calls = [];
  const oldDebug = process.env.AGENT_TREE_DEBUG;
  const oldError = console.error;
  process.env.AGENT_TREE_DEBUG = '1';
  console.error = () => {};
  const restore = claude.setSpawnSyncForTests((command, options) => {
    calls.push({ command, options });
    return { status: 0, signal: null, stdout: JSON.stringify({
      is_error: false, result: 'ok', session_id: 'session-2', total_cost_usd: 0.25,
      usage: { cache_read_input_tokens: 3 },
    }), stderr: '' };
  });
  try {
    const out = claude.call({ ...base, resumeSessionId: 'session-1', fork: true, backendOpts: { timeout: '5s' } });
    assert.deepEqual(out, {
      isError: false, result: 'ok', sessionId: 'session-2', costUsd: 0.25,
      costAvailable: true, cacheReadTokens: 3,
    });
    assert.equal(calls.length, 1);
    assert.match(calls[0].command, /--resume session-1/);
    assert.match(calls[0].command, /--fork-session/);
    assert.match(calls[0].command, /--model test-model/);
    assert.equal(calls[0].options.cwd, 'cell');
    assert.equal(calls[0].options.input, 'hello');
  } finally {
    restore(); console.error = oldError;
    if (oldDebug === undefined) delete process.env.AGENT_TREE_DEBUG; else process.env.AGENT_TREE_DEBUG = oldDebug;
  }
});

test('backend errors preserve whether a child started', () => {
  const launchRestore = claude.setSpawnSyncForTests(() => ({
    status: null, signal: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }),
  }));
  try {
    const out = claude.call(base);
    assert.equal(out.isError, true); assert.equal(out.launchFailed, true); assert.match(out.result, /never started/);
  } finally { launchRestore(); }

  const runRestore = claude.setSpawnSyncForTests(() => ({
    status: null, signal: 'SIGTERM', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
  }));
  try {
    const out = claude.call(base);
    assert.equal(out.isError, true); assert.equal(out.launchFailed, false); assert.match(out.result, /RAN and then died/);
  } finally { runRestore(); }
});

test('launch-only timeout retries three times, while ordinary exit does not parse partial JSON', () => {
  const calls = [];
  const restore = claude.setSpawnSyncForTests(() => {
    calls.push(true);
    return { status: null, signal: null, error: Object.assign(new Error('busy'), { code: 'EAGAIN' }) };
  });
  try {
    const out = claude.call(base);
    assert.equal(out.launchFailed, true); assert.equal(calls.length, 4);
  } finally { restore(); }

  const abnormal = claude.setSpawnSyncForTests(() => ({ status: 2, signal: null, stdout: '{', stderr: 'bad' }));
  try { assert.match(claude.call(base).result, /exited abnormally/); } finally { abnormal(); }
});

test('JSON and contract edge cases are returned for engine validation', () => {
  const scenarios = [
    [{ is_error: true, result: 'failed' }, /failed/],
    [{ is_error: false, result: 'no id', total_cost_usd: 0 }, /no id/],
  ];
  for (const [payload, expected] of scenarios) {
    const restore = claude.setSpawnSyncForTests(() => ({ status: 0, signal: null, stdout: JSON.stringify(payload), stderr: '' }));
    try {
      const out = claude.call(base);
      assert.match(out.result, expected);
      if (payload.total_cost_usd === 0) assert.equal(out.costAvailable, true);
    } finally { restore(); }
  }
  const malformed = claude.setSpawnSyncForTests(() => ({ status: 0, signal: null, stdout: 'not-json', stderr: 'warning' }));
  try { assert.match(claude.call(base).result, /Could not parse JSON/); } finally { malformed(); }
});

test('unsafe arguments are rejected before process execution', () => {
  let spawned = false;
  const restore = claude.setSpawnSyncForTests(() => { spawned = true; return {}; });
  try {
    assert.throws(() => claude.call({ ...base, model: 'bad%model' }), /contains "%"/);
    assert.throws(() => claude.call({ ...base, systemPrompt: 'line\nbreak' }), /contains a newline/);
    assert.equal(spawned, false);
  } finally { restore(); }
});
