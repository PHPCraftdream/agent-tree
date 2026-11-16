import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

const root = sandbox();
const originalArgv = [...process.argv];
useAgentsRoot(root);
process.argv.push('--cwd', root);
const lifecycle = await import('../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle/sessions.js?session-bookkeeping-regression');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js?session-bookkeeping-regression');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');

test.after(() => { process.argv = originalArgv; });

function seed(address) {
  meta.writeMeta(address, {
    address, role: 'test', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'main-id', state: 'open', calls: 0, cost_usd: 0 } },
  });
}

function saveArgs() {
  const snapshot = { ...state.args, _: [...state.args._] };
  return () => {
    for (const key of Object.keys(state.args)) delete state.args[key];
    Object.assign(state.args, snapshot);
  };
}

function codeIs(code) {
  return (error) => error instanceof state.EngineDie && error.code === code;
}

test('session new identity-write failure keeps the paid warning and admits a retry', () => {
  const address = 'session-identity-write-failure';
  const name = 'recoverable';
  seed(address);
  const restoreArgs = saveArgs();
  const originalError = console.error;
  const warnings = [];
  let backendCalls = 0;
  let commitCalls = 0;
  try {
    lifecycle.setSessionDeps({
      backendCall: () => {
        backendCalls++;
        return {
          isError: false, result: `paid result ${backendCalls}`, sessionId: `remote-${backendCalls}`,
          costUsd: backendCalls === 1 ? 0.25 : 0.5, costAvailable: true,
        };
      },
      postCall: (_target, what, fn) => {
        if (what === 'the post-call session-identity write' && backendCalls === 1) {
          return { ok: false, cause: new state.MutexTimeoutError('identity write') };
        }
        return { ok: true, value: fn() };
      },
      commit: () => { commitCalls++; return undefined; },
    });
    console.error = (...parts) => warnings.push(parts.map(String).join(' '));
    state.args._ = ['new', address, name];
    delete state.args.from;
    delete state.args.title;

    assert.throws(() => lifecycle.sessionNew(), (error) => codeIs(9)(error) && /identity NOT recorded/i.test(error.message));
    assert.equal(meta.readMeta(address).sessions[name], undefined);
    assert.equal(backendCalls, 1);
    const firstWarning = warnings.join('\n');
    assert.match(firstWarning, /backend call.*answered/i);
    assert.match(firstWarning, /identity.*NOT recorded/i);
    assert.match(firstWarning, /paid session id.*recoverable|paid.*cost.*journal|journal.*paid/i);
    assert.match(firstWarning, /retry .*same name.*PAY AGAIN/i);

    lifecycle.sessionNew();
    assert.equal(backendCalls, 2);
    assert.equal(commitCalls, 1);
    assert.equal(meta.readMeta(address).sessions[name].id, 'remote-2');
  } finally {
    console.error = originalError;
    lifecycle.setSessionDeps();
    restoreArgs();
  }
});

test('session new commit timeout reports the persisted session and refuses a duplicate retry', () => {
  const address = 'session-commit-timeout';
  const name = 'committed-identity';
  seed(address);
  const restoreArgs = saveArgs();
  const originalError = console.error;
  const warnings = [];
  let backendCalls = 0;
  let commitCalls = 0;
  try {
    lifecycle.setSessionDeps({
      backendCall: () => {
        backendCalls++;
        return {
          isError: false, result: 'paid commit result', sessionId: 'persisted-remote-id',
          costUsd: 0.37, costAvailable: true,
        };
      },
      commit: () => { commitCalls++; throw new state.MutexTimeoutError('cell commit'); },
    });
    console.error = (...parts) => warnings.push(parts.map(String).join(' '));
    state.args._ = ['new', address, name];
    delete state.args.from;
    delete state.args.title;

    assert.throws(() => lifecycle.sessionNew(), (error) => codeIs(9)(error) && /identity recorded/i.test(error.message) && !/identity NOT recorded/i.test(error.message));
    const persisted = meta.readMeta(address).sessions[name];
    assert.equal(persisted.id, 'persisted-remote-id');
    assert.equal(persisted.calls, 1);
    assert.equal(persisted.cost_usd, 0.37);
    assert.equal(commitCalls, 2);
    const warning = warnings.join('\n');
    assert.match(warning, /session.{0,80}already exists|already exists.{0,80}session/i);
    assert.match(warning, new RegExp(name));
    assert.match(warning, /paid.*result.*(?:kept|preserved|retained)|(?:result|answer).*IS kept/i);
    assert.match(warning, /cell git commit.*timed out/i);
    assert.match(warning, /work with the existing session/i);
    assert.doesNotMatch(warning, /identity\s+NOT recorded/i);

    assert.throws(() => lifecycle.sessionNew(), (error) => codeIs(1)(error) && /already exists/i.test(error.message));
    assert.equal(backendCalls, 1);
    assert.equal(meta.readMeta(address).sessions[name].id, 'persisted-remote-id');
  } finally {
    console.error = originalError;
    lifecycle.setSessionDeps();
    restoreArgs();
  }
});
