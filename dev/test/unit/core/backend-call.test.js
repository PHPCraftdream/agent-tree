import test from 'node:test';
import assert from 'node:assert/strict';

process.argv = ['node', 'backend-call', 'status'];
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const backendCall = await import('../../../../skills/agent-new/assets/lib/foundation/backend-call.js');

const meta = { address: 'a', role: 'worker', model: 'model', effort: 'low', parent: null, children: [], contacts: [] };

test('callBackend forwards contract inputs and accepts success and typed errors', () => {
  const seen = [];
  const deps = backendCall.callBackendDeps;
  const old = { ...deps };
  deps.resolveBackendModule = () => ({ call: (input) => { seen.push(input); return { isError: false, result: 'done', sessionId: 's1', costUsd: 0.2 }; } });
  deps.mkdirSync = () => {};
  try {
    const out = backendCall.callBackend(meta, 'hello', { resumeSessionId: 'old', fork: true, backendName: 'mock', backendOpts: { x: '1' } });
    assert.equal(out.sessionId, 's1');
    assert.equal(seen[0].message, 'hello');
    assert.equal(seen[0].resumeSessionId, 'old');
    assert.equal(seen[0].fork, true);
    assert.match(seen[0].systemPrompt, /worker/);
    deps.resolveBackendModule = () => ({ call: () => ({ isError: true, result: 'failed' }) });
    assert.equal(backendCall.callBackend(meta, 'error').isError, true);
  } finally {
    Object.assign(deps, old);
  }
});

test('callBackend books backend throws as rejected and malformed values as unknown', () => {
  const deps = backendCall.callBackendDeps;
  const old = { ...deps };
  const ends = [];
  deps.mkdirSync = () => {};
  deps.runEnd = (...args) => ends.push(args);
  try {
    deps.resolveBackendModule = () => ({ call: () => { throw new Error('bad input'); } });
    assert.throws(() => backendCall.callBackend(meta, 'throw', { runId: 'r1' }), (e) => e instanceof state.EngineDie && e.code === 1);
    assert.equal(ends.at(-1)[2].rejected, true);
    deps.resolveBackendModule = () => ({ call: () => ({ isError: false, result: 'bad' }) });
    assert.throws(() => backendCall.callBackend(meta, 'malformed', { runId: 'r2' }), (e) => e instanceof state.EngineDie);
    assert.equal(ends.at(-1)[2].isError, true);
    assert.equal(state.backendReturnedMalformed, true);
  } finally {
    state.clearBackendMalformed();
    Object.assign(deps, old);
  }
});
