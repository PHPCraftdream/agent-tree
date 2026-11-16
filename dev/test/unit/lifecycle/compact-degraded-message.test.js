import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandbox, useAgentsRoot } from '../../helpers/lifecycle/fixture.js';

useAgentsRoot(sandbox());
process.argv.push('--cwd', sandbox());
const lifecycle = await import('../../../../skills/agent-new/assets/lib/lifecycle/session-lifecycle.js?compact-degraded-message');
const state = await import('../../../../skills/agent-new/assets/lib/foundation/state.js');
const meta = await import('../../../../skills/agent-new/assets/lib/coordination/meta.js?compact-degraded-message-meta');

// Runs compact with a failing history write and a lock that cannot be marked,
// and returns what was printed to stderr.
function runDegraded(address, identity) {
  meta.writeMeta(address, {
    address, role: 't', parent: null, children: [], contacts: [], ledger: {},
    sessions: { main: { id: 'old', state: 'open', calls: 0, cost_usd: 0, history: [] } },
  });
  const previousArgs = state.args._;
  const previousSession = state.args.session;
  const originalError = console.error;
  const printed = [];
  let call = 0;
  try {
    console.error = (...parts) => { printed.push(parts.join(' ')); };
    lifecycle.setCompactDeps({
      wakeImpl: (_address, _meta, _message, options) => {
        const out = { isError: false, result: 'paid', sessionId: `s-${++call}`, costUsd: 0, costAvailable: true };
        options.onBackendOutcome(out, { ...identity, sessionId: out.sessionId });
        return out;
      },
      postCall: () => ({ ok: false, cause: new Error('history failed') }),
      markLock: () => false,
    });
    state.args._ = [address];
    state.args.session = 'main';
    assert.throws(() => lifecycle.cmdCompact(), (error) => error instanceof state.EngineDie && error.code === 9);
  } finally {
    console.error = originalError;
    lifecycle.setCompactDeps();
    state.args._ = previousArgs;
    if (previousSession === undefined) delete state.args.session;
    else state.args.session = previousSession;
  }
  return printed.find((line) => line.includes('could not durably hold session')) || '';
}

test('compact blames the identity write when that is what failed to land', () => {
  const warning = runDegraded('compact-msg-identity', { identityPersisted: false });
  assert.match(warning, /after compact's identity write failed to land/);
  assert.match(warning, /resume from a stale id/);
  assert.doesNotMatch(warning, /git orphan marker/);
});

test('compact blames the git orphan marker, not the identity write, when that failed', () => {
  const warning = runDegraded('compact-msg-git', { identityPersisted: true, gitOrphanUnrecorded: true });
  assert.match(warning, /compact's git orphan marker could not be recorded/);
  assert.match(warning, /git state is uncertain/);
  assert.doesNotMatch(warning, /identity write failed to land/);
  assert.doesNotMatch(warning, /stale id/);
});
